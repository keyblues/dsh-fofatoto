/**
 * Unified zero-F-point FOFA HTTP client:
 * - Hard-locks `/api/v1/search/all` to `page=1` (never exposes `page`, never calls `/api/v1/search/next`).
 * - Enforces discrete official VIP gates and adaptive `'auto'` relay capability probing for `host`/`stats`.
 * - Applies per-endpoint rate limiters, bounded timeouts, retry backoff honoring relay wait hints,
 *   short-lived TTL query caching, honest F-point receipts, and a runtime F-point Tripwire.
 */

import { createHash } from 'node:crypto';
import {
  STATS_FIELDS,
  USER_AGENT,
} from '../shared/constants.js';
import {
  apiFieldsFor,
  clampSizeForFields,
  extractHttpStatus,
  inferDomainFromHost,
  isIpLiteral,
  parseFieldList,
  buildUrl,
  validateStatsFields,
} from '../shared/fields.js';
import { text } from './config.js';
import {
  detectAccountEndpoint,
  expandAccountEndpoint,
  isOfficialBaseUrl,
  membershipFor,
  normalizeAccountPayload,
  scalarOrNull,
} from './membership.js';

const ACCOUNT_CACHE_TTL_MS = 300_000;

export class FofaApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'FofaApiError';
    this.httpStatus = typeof options.httpStatus === 'number' ? options.httpStatus : 0;
    const apiCode = Number(options.apiCode ?? NaN);
    this.apiCode = Number.isFinite(apiCode) ? apiCode : null;
    this.fofaError = typeof options.fofaError === 'string' ? options.fofaError : '';
    this.code = typeof options.code === 'string' ? options.code : '';
    this.costReceipt = options.costReceipt ?? null;
    this.fpointTripped = this.costReceipt?.fpointTripped === true;
    this.retryAfterSeconds =
      typeof options.retryAfterSeconds === 'number' && Number.isFinite(options.retryAfterSeconds)
        ? options.retryAfterSeconds
        : null;
  }
}

export class CapabilityUnsupportedError extends Error {
  constructor(capability, reason, { canFallback = true } = {}) {
    super(reason);
    this.name = 'CapabilityUnsupportedError';
    this.code = 'capability_unsupported';
    this.capability = capability;
    this.canFallback = canFallback;
  }
}

export function combineSignals(signals) {
  const list = signals.filter((signal) => signal !== undefined && signal !== null);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('已取消'));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error('已取消'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function isRetryableApiError(message) {
  const lowered = String(message).toLowerCase();
  return [
    '[-501]',
    '[-702]',
    '服务错误',
    '稍候重试',
    '过于频繁',
    '频率',
    'too many',
    '时间间隔',
    '429',
    'timeout',
    'timed out',
    'temporar',
    'try again',
  ].some((marker) => lowered.includes(marker));
}

function parseRetryAfter(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (trimmed === '') return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(30, Math.max(1, Math.ceil(secs)));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const deltaSecs = Math.ceil((targetMs - Date.now()) / 1000);
    return Math.min(30, Math.max(1, deltaSecs));
  }
  return null;
}

export function retrySleepSeconds(error, attempt) {
  if (error instanceof FofaApiError && error.retryAfterSeconds !== null) {
    return Math.min(30, Math.max(1, error.retryAfterSeconds));
  }
  const raw = error instanceof Error ? error.message : String(error);
  const combined = error instanceof FofaApiError && error.fofaError !== '' ? `${raw} ${error.fofaError}` : raw;
  const hint = /(\d+)\s*秒/u.exec(combined);
  if (hint !== null) return Math.min(30, Math.max(1, Number(hint[1]) + 1));
  return isRetryableApiError(combined) ? Math.min(10 * attempt, 30) : Math.min(2 * attempt, 8);
}

function isRetryableError(error) {
  if (!(error instanceof FofaApiError)) return true;
  if (error.fpointTripped) return false;
  if (error.httpStatus === 0) return true;
  if (error.httpStatus >= 500) return true;
  return isRetryableApiError(`${error.message} ${error.fofaError}`);
}

export function redactKey(raw, key = '') {
  const value = typeof raw === 'string' ? raw : String(raw || '');
  if (!key) return value;
  return value.replaceAll(key, '<REDACTED>').replaceAll(encodeURIComponent(key), '<REDACTED>');
}

export function apiErrorDetail(error) {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof FofaApiError && error.fofaError !== '' ? `${message} · ${error.fofaError}` : message;
}

export function explainApiError(error, key = '') {
  const detail = redactKey(apiErrorDetail(error), key);
  if (!(error instanceof FofaApiError)) return detail;
  if (error.fpointTripped) {
    return detail + '\n接口报告消耗 ' + error.costReceipt.reportedConsumedFpoint + ' F 点，已停止自动请求。';
  }
  if (error.httpStatus === 429 || /过于频繁|频率|too many|429/iu.test(detail)) {
    return `${detail}\n请求过于频繁，请稍后重试。`;
  }
  if (/key|密钥|账号|账户|无效|未授权|unauthorized|auth/iu.test(detail)) {
    return `${detail}\n请检查 API Key 和接口地址。`;
  }
  if (/额度|次数|限制|quota|余额|超出|exceed/iu.test(detail)) {
    return `${detail}\n请检查账号额度和请求条数。`;
  }
  if (/参数|语法|syntax|query|换行/iu.test(detail)) {
    return `${detail}\n请检查 FOFA 查询语句和字段。`;
  }
  return detail;
}

/** Turn raw FOFA rows into objects aligned with display fields. */
export function parseRows(rawResults, apiFieldList, displayFields) {
  const wantDomain = displayFields.includes('domain');
  const wantUrl = displayFields.includes('url');
  const rows = [];
  for (const item of rawResults) {
    const values = Array.isArray(item) ? item : [item];
    const row = {};
    apiFieldList.forEach((field, index) => {
      const value = index < values.length ? values[index] : '';
      row[field] = value === null || value === undefined ? '' : value;
    });
    if (wantDomain && row.host !== '' && (row.domain === undefined || row.domain === '')) {
      row.domain = inferDomainFromHost(row.host);
    }
    if ((!row.status_code || row.status_code === '') && typeof row.header === 'string' && row.header !== '') {
      const code = extractHttpStatus(row.header);
      if (code !== '') row.status_code = code;
    }
    if (wantUrl) row.url = buildUrl(row);
    rows.push(row);
  }
  return rows;
}

function finiteNumber(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) return null;
  const points = Number(raw);
  return Number.isFinite(points) ? points : null;
}

/** Extract honest F-point receipt fields from any FOFA JSON response. */
export function extractCostReceipt(payload, { requests = 1, fetched = 0, returned = 0 } = {}) {
  const consumed = finiteNumber(payload?.consumed_fpoint ?? payload?.consumed);
  const required = finiteNumber(payload?.required_fpoints ?? payload?.required);
  return {
    requests,
    recordsFetched: fetched,
    recordsReturned: returned,
    reportedConsumedFpoint: consumed,
    reportedRequiredFpoints: required,
    chargeSource: consumed !== null || required !== null ? 'api_response' : 'not_reported',
    fpointTripped: consumed !== null && consumed > 0,
  };
}

export function normalizeHostTarget(host) {
  let target = String(host || '').trim();
  if (
    target.length >= 2 &&
    ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'")))
  ) {
    target = target.slice(1, -1).trim();
  }
  if (
    target === '' ||
    target === '.' ||
    target === '..' ||
    /["'\\/?#@\s&|()=\u0000-\u001f]/u.test(target)
  ) {
    throw new FofaApiError('主机参数必须是合法的 IP 或域名。');
  }
  if (target.startsWith('[') || target.endsWith(']')) {
    if (!target.startsWith('[') || !target.endsWith(']')) {
      throw new FofaApiError('主机参数必须是合法的 IP 或域名。');
    }
    const unwrapped = target.slice(1, -1);
    if (!unwrapped.includes(':') || !isIpLiteral(unwrapped)) {
      throw new FofaApiError('主机参数必须是合法的 IP 或域名。');
    }
    return unwrapped;
  }
  return target;
}

/** Simple async mutex + minimum interval rate limiter. */
class EndpointLimiter {
  constructor(minIntervalMs) {
    this.minIntervalMs = minIntervalMs;
    this.nextAt = 0;
    this.queue = Promise.resolve();
  }

  async wait(signal) {
    const task = this.queue.then(async () => {
      if (this.minIntervalMs <= 0) return;
      const now = Date.now();
      const waitMs = Math.max(0, this.nextAt - now);
      if (waitMs > 0) await sleep(waitMs, signal);
      this.nextAt = Date.now() + this.minIntervalMs;
    });
    this.queue = task.catch(() => {});
    return task;
  }
}

function hashSecret(value) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

/**
 * Create one FofaClient runtime shared across tools and settings routes.
 * Inject `fetchImpl` only for unit tests.
 */
export function createFofaClient({ fetchImpl = globalThis.fetch } = {}) {
  const limiters = new Map();
  const queryCache = new Map();
  const accountCache = new Map();
  const probeCache = new Map();
  const MAX_CACHE_ENTRIES = 100;

  function scopeKey(profile, key) {
    return `${profile?.id || 'default'}|${profile?.baseUrl || ''}|${hashSecret(key)}`;
  }

  function getLimiter(scope, endpoint, intervalMs) {
    const k = `${scope}|${endpoint}`;
    const existing = limiters.get(k);
    if (existing) {
      existing.minIntervalMs = intervalMs;
      return existing;
    }
    const created = new EndpointLimiter(intervalMs);
    limiters.set(k, created);
    return created;
  }

  function resolveSearchIntervalMs(profile, key) {
    const cachedAcc = readCache(accountCache, scopeKey(profile, key), ACCOUNT_CACHE_TTL_MS)?.account;
    if (isOfficialBaseUrl(profile.baseUrl) && cachedAcc) {
      const membership = membershipFor(cachedAcc.vipLevel);
      if (membership?.requestsPerSecond > 0) {
        return Math.max(200, Math.ceil(1000 / membership.requestsPerSecond));
      }
    }
    const ratePerMinute = finiteNumber(cachedAcc?.ratePerMinute);
    if (!isOfficialBaseUrl(profile.baseUrl) && ratePerMinute !== null && ratePerMinute > 0) {
      return Math.max(1000, Math.ceil(60_000 / ratePerMinute));
    }
    return 1000;
  }

  function getRecommendedIntervalMs({ profile, key }) {
    const cachedAcc = readCache(accountCache, scopeKey(profile, key), ACCOUNT_CACHE_TTL_MS)?.account;
    const ratePerMinute = finiteNumber(cachedAcc?.ratePerMinute);
    if (!isOfficialBaseUrl(profile.baseUrl) && ratePerMinute !== null && ratePerMinute > 0) {
      return Math.ceil(60_000 / ratePerMinute);
    }
    return 0;
  }

  function getCachedMaxExportRows({ profile, key }) {
    const cached = readCache(accountCache, scopeKey(profile, key), ACCOUNT_CACHE_TTL_MS);
    const limit = finiteNumber(cached?.account?.maxExportRows);
    return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  }

  function readCache(cacheMap, key, ttlMs) {
    if (ttlMs <= 0) return null;
    const entry = cacheMap.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > ttlMs) {
      cacheMap.delete(key);
      return null;
    }
    // Refresh LRU order
    cacheMap.delete(key);
    cacheMap.set(key, entry);
    return structuredClone(entry.value);
  }

  function writeCache(cacheMap, key, value, ttlMs) {
    if (ttlMs <= 0) return;
    if (cacheMap.has(key)) cacheMap.delete(key);
    cacheMap.set(key, { ts: Date.now(), value: structuredClone(value) });
    while (cacheMap.size > MAX_CACHE_ENTRIES) {
      const oldest = cacheMap.keys().next().value;
      cacheMap.delete(oldest);
    }
  }

  function readQueryCache(cacheKey, ttlMs) {
    const cached = readCache(queryCache, cacheKey, ttlMs);
    if (!cached) return null;
    cached.cached = true;
    if (Object.hasOwn(cached, 'attempts')) cached.attempts = 0;
    cached.costReceipt.requests = 0;
    cached.costReceipt.recordsFetched = 0;
    return cached;
  }

  function invalidateScope(profileId) {
    for (const [k] of queryCache) {
      if (k.startsWith(`${profileId}|`)) queryCache.delete(k);
    }
    for (const [k] of accountCache) {
      if (k.startsWith(`${profileId}|`)) accountCache.delete(k);
    }
    for (const [k] of probeCache) {
      if (k.startsWith(`${profileId}|`)) probeCache.delete(k);
    }
  }

  async function fetchJson(url, { timeoutMs, signal, what }) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`${what}请求超时（${timeoutMs}ms）`));
    }, timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: controller.signal,
      });
      const raw = await response.text();
      let payload;
      try {
        payload = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        payload = undefined;
      }
      if (!response.ok) {
        throw new FofaApiError(`${what} HTTP ${response.status}`, {
          httpStatus: response.status,
          apiCode: payload?.errorCode ?? null,
          code: text(payload?.code),
          fofaError: text(payload?.errmsg ?? payload?.message),
          retryAfterSeconds: parseRetryAfter(response.headers?.get?.('retry-after')),
          costReceipt: extractCostReceipt(payload),
        });
      }
      if (payload === undefined || payload === null || typeof payload !== 'object') {
        throw new FofaApiError(`${what}响应格式无效`, { httpStatus: response.status });
      }
      return { payload, httpStatus: response.status };
    } catch (error) {
      if (error instanceof FofaApiError) throw error;
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      throw new FofaApiError(`${what}请求失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  async function withRetry(policy, signal, operation) {
    let lastError = null;
    const retries = clampPositive(policy?.retries, 2, 1, 4);
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (error instanceof FofaApiError && error.costReceipt) error.costReceipt.requests = attempt;
        if (signal?.aborted) throw error;
        if (!isRetryableError(error) || attempt >= retries) break;
        await sleep(retrySleepSeconds(error, attempt) * 1000, signal);
      }
    }
    throw lastError ?? new FofaApiError('FOFA 请求失败');
  }

  async function getAccount({ profile, key, policy, signal, skipCache = false, cacheResult = true }) {
    const scope = scopeKey(profile, key);
    if (!skipCache) {
      const cached = readCache(accountCache, scope, ACCOUNT_CACHE_TTL_MS);
      if (cached) return { ...cached, cached: true };
    }
    const target = detectAccountEndpoint(profile);
    const url = expandAccountEndpoint(target, profile.baseUrl, key);
    const result = await withRetry(policy, signal, async () => {
      const { payload, httpStatus } = await fetchJson(url, {
        timeoutMs: policy.timeoutMs,
        signal,
        what: target.kind === 'official' ? 'FOFA 账户信息' : '中转账户信息',
      });
      const costReceipt = extractCostReceipt(payload);
      if (costReceipt.fpointTripped) {
        throw new FofaApiError('FOFA 账号信息接口触发 F 点熔断', { httpStatus, costReceipt });
      }
      try {
        const account = normalizeAccountPayload(payload, {
          baseUrl: profile.baseUrl,
          endpointKind: target.kind,
        });
        return { httpStatus, account };
      } catch (err) {
        throw new FofaApiError(err instanceof Error ? err.message : String(err), {
          httpStatus,
          apiCode: err?.apiCode ?? null,
          fofaError: String(payload?.errmsg ?? payload?.msg ?? ''),
          costReceipt,
        });
      }
    });
    if (cacheResult) writeCache(accountCache, scope, result, ACCOUNT_CACHE_TTL_MS);
    return { ...result, cached: false };
  }

  function getCachedProbe(profile, key) {
    return probeCache.get(scopeKey(profile, key)) || {};
  }

  function setProbeResult(profile, key, capability, supported) {
    const k = scopeKey(profile, key);
    const current = probeCache.get(k) || {};
    probeCache.set(k, { ...current, [capability]: supported });
  }

  function getCursorPrecision({ profile, key }) {
    const precision = getCachedProbe(profile, key).cursorPrecision;
    return precision === 'second' || precision === 'hour' ? precision : null;
  }

  function setCursorPrecision({ profile, key, precision }) {
    if (precision !== 'second' && precision !== 'hour') return;
    setProbeResult(profile, key, 'cursorPrecision', precision);
  }

  /**
   * Resolve runtime capability summary for `host` and `stats`.
   * - Official accounts use exact discrete MEMBERSHIPS table.
   * - Relays respect profile.capabilities.{host,stats} ('auto' | 'enabled' | 'disabled') + probe cache.
   */
  function describeCapabilities({ profile, key, account }) {
    const official = isOfficialBaseUrl(profile.baseUrl);
    if (official) {
      const membership = account ? membershipFor(account.vipLevel) : null;
      return {
        isOfficial: true,
        host: membership ? (membership.hostApi ? 'supported' : 'unsupported') : 'unknown',
        stats: membership ? (membership.statsApi ? 'supported' : 'unsupported') : 'unknown',
        membership,
      };
    }
    const probed = getCachedProbe(profile, key);
    const resolveRelayMode = (mode, cachedBool) => {
      if (mode === 'disabled') return 'disabled';
      if (mode === 'enabled') return 'enabled';
      if (cachedBool === true) return 'supported';
      if (cachedBool === false) return 'unsupported';
      return 'auto';
    };
    return {
      isOfficial: false,
      host: resolveRelayMode(profile?.capabilities?.host || 'auto', probed.host),
      stats: resolveRelayMode(profile?.capabilities?.stats || 'auto', probed.stats),
      membership: null,
    };
  }

  /**
   * Single search request against `/api/v1/search/all`.
   * HARD LOCK: always sends `page=1`. Never exposes `page` and never touches `/api/v1/search/next`.
   */
  async function searchPage({ profile, key, policy, query, size = 50, fields, full = false, signal, skipCache = false }) {
    const requestedFields = parseFieldList(fields);
    const apiFields = apiFieldsFor(requestedFields);
    const apiFieldList = parseFieldList(apiFields);
    const safeSize = clampSizeForFields(size, apiFieldList);
    const useFull = policy?.allowFullHistory === true && full === true;

    const scope = scopeKey(profile, key);
    const projection = JSON.stringify([query, apiFields, requestedFields, safeSize, useFull]);
    const cacheKey = `${scope}|search|${hashSecret(projection)}`;
    const ttlMs = (policy?.cacheTtlSeconds ?? 120) * 1000;
    if (!skipCache) {
      const cached = readQueryCache(cacheKey, ttlMs);
      if (cached) return cached;
    }

    const qbase64 = Buffer.from(query, 'utf8').toString('base64');
    const url = new URL(`${profile.baseUrl}/api/v1/search/all`);
    url.searchParams.set('key', key);
    url.searchParams.set('qbase64', qbase64);
    url.searchParams.set('size', String(safeSize));
    url.searchParams.set('page', '1'); // HARD LOCK: NEVER send page > 1
    url.searchParams.set('fields', apiFields);
    if (useFull) url.searchParams.set('full', 'true');

    let attempts = 0;
    const limiter = getLimiter(scope, 'search', resolveSearchIntervalMs(profile, key));
    const out = await withRetry(policy, signal, async () => {
      attempts += 1;
      await limiter.wait(signal);
      const { payload, httpStatus } = await fetchJson(url.toString(), {
        timeoutMs: policy.timeoutMs,
        signal,
        what: 'FOFA 搜索接口',
      });
      if (payload.error) {
        throw new FofaApiError('FOFA 搜索接口返回失败', {
          httpStatus,
          apiCode: payload.errorCode ?? null,
          code: text(payload.code),
          fofaError: text(payload.errmsg ?? payload.message, '未知错误'),
          costReceipt: extractCostReceipt(payload),
        });
      }
      const rows = parseRows(Array.isArray(payload.results) ? payload.results : [], apiFieldList, requestedFields);
      const costReceipt = extractCostReceipt(payload, {
        requests: attempts,
        fetched: rows.length,
        returned: rows.length,
      });
      const reportedTotal = finiteNumber(payload.size);
      return {
        total: reportedTotal ?? rows.length,
        totalReported: reportedTotal !== null,
        size: safeSize,
        rows,
        httpStatus,
        attempts,
        costReceipt,
        fpointTripped: costReceipt.fpointTripped,
      };
    });

    if (!out.fpointTripped) {
      writeCache(queryCache, cacheKey, out, ttlMs);
    }
    return { ...out, cached: false };
  }

  /**
   * Ensure capability gate passes before calling `/api/v1/search/stats` or `/api/v1/host/{host}`.
   * For official hosts, fetches/uses account vip_level and checks exact discrete MEMBERSHIPS table.
   * For relays, honors profile.capabilities and cached 404 probe state.
   */
  async function assertCapability({ profile, key, policy, capability, signal }) {
    const official = isOfficialBaseUrl(profile.baseUrl);
    if (official) {
      const { account } = await getAccount({ profile, key, policy, signal });
      const membership = membershipFor(account.vipLevel);
      if (membership === null) {
        throw new CapabilityUnsupportedError(
          capability,
          `未识别的官方会员等级（vip_level=${account.vipLevel}），为防止越级扣 F 点已拦截 ${capability} 接口。`,
        );
      }
      if (capability === 'host' && !membership.hostApi) {
        throw new CapabilityUnsupportedError(
          'host',
          `${membership.name}（vip_level=${membership.vipLevel}）不包含主机聚合 API 权限，已自动拦截以防扣 F 点。`,
        );
      }
      if (capability === 'stats' && !membership.statsApi) {
        throw new CapabilityUnsupportedError(
          'stats',
          `${membership.name}（vip_level=${membership.vipLevel}）不包含统计聚合 API 权限，已自动拦截以防扣 F 点。`,
        );
      }
      return { official: true, membership };
    }

    const mode = profile?.capabilities?.[capability] || 'auto';
    if (mode === 'disabled') {
      throw new CapabilityUnsupportedError(
        capability,
        `当前配置源 "${profile.name}" 已在设置中禁用 ${capability} 接口。`,
      );
    }
    const probed = getCachedProbe(profile, key);
    if (mode === 'auto' && probed[capability] === false) {
      throw new CapabilityUnsupportedError(
        capability,
        `已缓存：中转站 "${profile.baseUrl}" 不支持 /api/v1/${capability === 'stats' ? 'search/stats' : 'host'} 接口。`,
      );
    }
    return { official: false, mode };
  }

  function isUnsupportedEndpointError(error) {
    if (!(error instanceof FofaApiError) || error.fpointTripped) return false;
    if ([404, 405, 501].includes(error.httpStatus)) return true;
    if (error.code === 'not_found') return true;
    return /路径不存在|not found|unsupported|未开放/iu.test(error.fofaError || error.message);
  }

  async function fetchStats({ profile, key, policy, query, fields, signal, skipCache = false }) {
    const check = validateStatsFields(fields);
    if (check.invalid.length > 0) {
      throw new FofaApiError(`不支持的统计聚合字段：${check.invalid.join(', ')}。仅支持：${STATS_FIELDS.join(', ')}`);
    }
    const gate = await assertCapability({ profile, key, policy, capability: 'stats', signal });
    const scope = scopeKey(profile, key);
    const dimString = check.valid.join(',');
    const cacheKey = `${scope}|stats|${hashSecret(`${query}|${dimString}`)}`;
    const ttlMs = (policy?.cacheTtlSeconds ?? 120) * 1000;
    if (!skipCache) {
      const cached = readQueryCache(cacheKey, ttlMs);
      if (cached) return cached;
    }

    const qbase64 = Buffer.from(query, 'utf8').toString('base64');
    const url = new URL(`${profile.baseUrl}/api/v1/search/stats`);
    url.searchParams.set('key', key);
    url.searchParams.set('qbase64', qbase64);
    url.searchParams.set('fields', dimString);

    const limiter = getLimiter(scope, 'stats', 5000);
    let attempts = 0;
    let out;
    try {
      out = await withRetry(policy, signal, async () => {
        attempts += 1;
        await limiter.wait(signal);
        const { payload, httpStatus } = await fetchJson(url.toString(), {
          timeoutMs: policy.timeoutMs,
          signal,
          what: 'FOFA 统计聚合接口',
        });
        if (payload.error) {
          throw new FofaApiError('FOFA 统计聚合返回失败', {
            httpStatus,
            apiCode: payload.errorCode ?? null,
            code: text(payload.code),
            fofaError: text(payload.errmsg ?? payload.message, '未知错误'),
            costReceipt: extractCostReceipt(payload),
          });
        }
        const costReceipt = extractCostReceipt(payload, { requests: attempts, fetched: 0, returned: 0 });
        return {
          httpStatus,
          total: Number.isFinite(Number(payload.size)) ? Number(payload.size) : 0,
          distinct: payload.distinct && typeof payload.distinct === 'object' ? payload.distinct : {},
          aggs: payload.aggs && typeof payload.aggs === 'object' ? payload.aggs : {},
          lastupdatetime: text(payload.lastupdatetime),
          costReceipt,
          fpointTripped: costReceipt.fpointTripped,
        };
      });
      if (!gate.official && gate.mode === 'auto') setProbeResult(profile, key, 'stats', true);
    } catch (error) {
      if (!gate.official && gate.mode === 'auto' && isUnsupportedEndpointError(error)) {
        setProbeResult(profile, key, 'stats', false);
        throw new CapabilityUnsupportedError('stats', `中转站不支持统计聚合接口：${apiErrorDetail(error)}`);
      }
      throw error;
    }

    if (!out.fpointTripped) writeCache(queryCache, cacheKey, out, ttlMs);
    return { ...out, cached: false };
  }

  async function fetchHost({ profile, key, policy, host, detail = true, signal, skipCache = false }) {
    const target = normalizeHostTarget(host);
    const gate = await assertCapability({ profile, key, policy, capability: 'host', signal });
    const scope = scopeKey(profile, key);
    const cacheKey = `${scope}|host|${hashSecret(`${target}|${detail === true}`)}`;
    const ttlMs = (policy?.cacheTtlSeconds ?? 120) * 1000;
    if (!skipCache) {
      const cached = readQueryCache(cacheKey, ttlMs);
      if (cached) return cached;
    }

    const url = new URL(`${profile.baseUrl}/api/v1/host/${encodeURIComponent(target)}`);
    url.searchParams.set('key', key);
    url.searchParams.set('detail', detail === true ? 'true' : 'false');

    const limiter = getLimiter(scope, 'host', 1000);
    let attempts = 0;
    let out;
    try {
      out = await withRetry(policy, signal, async () => {
        attempts += 1;
        await limiter.wait(signal);
        const { payload, httpStatus } = await fetchJson(url.toString(), {
          timeoutMs: policy.timeoutMs,
          signal,
          what: 'FOFA 主机聚合接口',
        });
        if (payload.error) {
          throw new FofaApiError('FOFA 主机聚合返回失败', {
            httpStatus,
            apiCode: payload.errorCode ?? null,
            code: text(payload.code),
            fofaError: text(payload.errmsg ?? payload.message, '未知错误'),
            costReceipt: extractCostReceipt(payload),
          });
        }
        const costReceipt = extractCostReceipt(payload, { requests: attempts, fetched: 1, returned: 1 });
        return {
          httpStatus,
          host: text(payload.host, target),
          ip: text(payload.ip),
          asn: scalarOrNull(payload.asn),
          org: text(payload.org),
          countryName: text(payload.country_name),
          countryCode: text(payload.country_code),
          domains: toStringList(payload.domain),
          protocols: toStringList(payload.protocol),
          ports: toIntList(payload.port),
          portDetails: toPlainObjectList(payload.ports),
          categories: toStringList(payload.category),
          products: toStringList(payload.product),
          updateTime: text(payload.update_time),
          costReceipt,
          fpointTripped: costReceipt.fpointTripped,
        };
      });
      if (!gate.official && gate.mode === 'auto') setProbeResult(profile, key, 'host', true);
    } catch (error) {
      if (!gate.official && gate.mode === 'auto' && isUnsupportedEndpointError(error)) {
        setProbeResult(profile, key, 'host', false);
        throw new CapabilityUnsupportedError('host', `中转站不支持主机聚合接口：${apiErrorDetail(error)}`);
      }
      throw error;
    }

    if (!out.fpointTripped) writeCache(queryCache, cacheKey, out, ttlMs);
    return { ...out, cached: false };
  }

  return {
    getAccount,
    searchPage,
    fetchStats,
    fetchHost,
    describeCapabilities,
    getRecommendedIntervalMs,
    getCachedMaxExportRows,
    getCursorPrecision,
    setCursorPrecision,
    invalidateScope,
  };
}

function toStringList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (s !== '') out.push(s);
  }
  return out;
}

function toIntList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (item === null || item === undefined || item === '') continue;
    const n = typeof item === 'number' ? item : Number(String(item).trim());
    if (Number.isInteger(n) && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function toPlainObjectList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const clean = {};
    for (const [k, v] of Object.entries(item)) {
      if (v !== undefined) clean[k] = v;
    }
    out.push(clean);
  }
  return out;
}

function clampPositive(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
