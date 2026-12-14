/**
 * FOFA membership capability matrix, official vs relay detection,
 * and account payload normalization.
 */

export const RELAY_INFO_APIS = Object.freeze({
  'fafaapi.info': '{base_url}/fofaapi/v1/validate-key?key={key}',
});

/**
 * Exact discrete `vip_level` mapping aligned with https://fofa.info/api and https://fofa.info/vip.
 * NEVER use numeric range comparisons: vip_level=22 (Education) has Personal-tier privileges
 * (host=true, stats=false), not Business/Enterprise.
 */
export const MEMBERSHIPS = Object.freeze({
  0: Object.freeze({
    vipLevel: 0,
    name: '注册用户',
    nameEn: 'Registered',
    fieldTier: null,
    hostApi: false,
    statsApi: false,
    requestsPerSecond: 1,
  }),
  1: Object.freeze({
    vipLevel: 1,
    name: '普通会员',
    nameEn: 'Personal',
    fieldTier: 'personal',
    hostApi: true,
    statsApi: false,
    requestsPerSecond: 1,
  }),
  2: Object.freeze({
    vipLevel: 2,
    name: '高级会员',
    nameEn: 'Professional',
    fieldTier: 'professional',
    hostApi: true,
    statsApi: true,
    requestsPerSecond: 1,
  }),
  5: Object.freeze({
    vipLevel: 5,
    name: '标准企业版',
    nameEn: 'Enterprise',
    fieldTier: 'enterprise',
    hostApi: true,
    statsApi: true,
    requestsPerSecond: 5,
  }),
  11: Object.freeze({
    vipLevel: 11,
    name: '订阅个人版',
    nameEn: 'Personal plan',
    fieldTier: 'personal',
    hostApi: true,
    statsApi: false,
    requestsPerSecond: 1,
  }),
  12: Object.freeze({
    vipLevel: 12,
    name: '订阅专业版',
    nameEn: 'Professional plan',
    fieldTier: 'professional',
    hostApi: true,
    statsApi: true,
    requestsPerSecond: 1,
  }),
  13: Object.freeze({
    vipLevel: 13,
    name: '订阅商业版',
    nameEn: 'Business plan',
    fieldTier: 'business',
    hostApi: true,
    statsApi: true,
    requestsPerSecond: 2,
  }),
  22: Object.freeze({
    vipLevel: 22,
    name: '教育账户',
    nameEn: 'Education',
    fieldTier: 'personal',
    hostApi: true,
    statsApi: false,
    requestsPerSecond: 1,
  }),
});

/** Parse vip_level to integer or null. */
export function parseVipLevel(value) {
  if (value === null || value === undefined || value === '' || value === '-' || value === 'unknown') {
    return null;
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isInteger(n) ? n : null;
}

/** Exact discrete lookup in MEMBERSHIPS; returns null when unmapped. */
export function membershipFor(vipLevel) {
  const level = parseVipLevel(vipLevel);
  if (level === null) return null;
  return Object.hasOwn(MEMBERSHIPS, level) ? MEMBERSHIPS[level] : null;
}

/** Whether a base URL points to official FOFA (`fofa.info` or `*.fofa.info`). */
export function isOfficialBaseUrl(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname.toLowerCase();
    return host === 'fofa.info' || host.endsWith('.fofa.info');
  } catch {
    return false;
  }
}

export async function resolveOfficialFieldTier({ client, profile, key, policy, signal }) {
  if (!isOfficialBaseUrl(profile.baseUrl)) return { tier: undefined, warning: '' };
  try {
    const { account } = await client.getAccount({ profile, key, policy, signal });
    const membership = account.valid === false ? null : membershipFor(account.vipLevel);
    if (membership) return { tier: membership.fieldTier, warning: '' };
  } catch (error) {
    if (signal?.aborted || error?.fpointTripped) throw error;
  }
  return { tier: null, warning: '无法核验官方会员等级，本次仅允许基础字段。' };
}

/**
 * Detect the account-info endpoint for a profile.
 * Precedence: custom `accountEndpoint` -> `RELAY_INFO_APIS` suffix match -> `/api/v1/info/my`.
 * @returns {{ kind: 'official' | 'relay', template: string, relayDomain?: string }}
 */
export function detectAccountEndpoint(profileOrUrl) {
  const isObj = profileOrUrl !== null && typeof profileOrUrl === 'object';
  const baseUrl = isObj ? String(profileOrUrl.baseUrl || '') : String(profileOrUrl || '');
  const custom = isObj && typeof profileOrUrl.accountEndpoint === 'string' ? profileOrUrl.accountEndpoint.trim() : '';
  const official = isOfficialBaseUrl(baseUrl);

  if (custom !== '') {
    return { kind: official ? 'official' : 'relay', template: custom };
  }

  let hostname = '';
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    hostname = '';
  }
  if (hostname !== '') {
    for (const [domain, template] of Object.entries(RELAY_INFO_APIS)) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        return { kind: 'relay', template, relayDomain: domain };
      }
    }
  }
  return {
    kind: official ? 'official' : 'relay',
    template: '{base_url}/api/v1/info/my?key={key}',
  };
}

/** Expand an account endpoint template with real baseUrl and URL-encoded key. */
export function expandAccountEndpoint(target, baseUrl, key) {
  const template = String(target.template).replaceAll('{base_url}', baseUrl).replaceAll('{base}', baseUrl);
  const hasPlaceholder = template.includes('{key}');
  const filled = hasPlaceholder ? template.replaceAll('{key}', encodeURIComponent(key)) : template;
  let url;
  try {
    url = new URL(filled);
  } catch {
    throw new Error(`账号信息接口模板不合法（需要完整 http(s) 地址）：${template}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('账号信息接口模板必须是 http(s) 地址');
  }
  if (!hasPlaceholder) url.searchParams.set('key', key);
  return url.toString();
}

function pickField(source, names) {
  for (const name of names) {
    if (Object.hasOwn(source, name)) {
      const value = source[name];
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}

export function scalarOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  return null;
}

export function textOrEmpty(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function toBool(value, fallback = false) {
  if (value === true || value === 1 || value === 'true') return true;
  if (value === false || value === 0 || value === 'false') return false;
  return fallback;
}

/**
 * Normalize account payload across official FOFA, `fafaapi.info`, `fofa.xiaomochen.tech`,
 * and custom FOFA-compatible relays.
 */
export function normalizeAccountPayload(payload, { baseUrl, endpointKind }) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('账号信息接口返回了无法解析的数据');
  }
  if (payload.error === true || payload.success === false) {
    const err = new Error(String(payload.errmsg ?? payload.msg ?? payload.message ?? '账号信息接口返回失败'));
    err.apiCode = payload.errorCode ?? payload.code ?? null;
    throw err;
  }

  const source =
    payload.data !== null && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? { ...payload, ...payload.data }
      : payload;

  const accountFields = [
    'valid', 'status', 'isvip', 'is_vip', 'vip', 'vip_level', 'vipLevel', 'level', 'username',
    'dailyRemaining', 'todayRemaining', 'today_remaining', 'todayRemain', 'today_left', 'dailyLimit', 'daily_limit',
    'totalRemaining', 'remain_api_query', 'remainApiQuery', 'remaining', 'left', 'remain_api_data', 'remainApiData',
    'fofa_point', 'fofaPoint', 'remain_free_point', 'remainFreePoint', 'fcoin', 'fofa_server',
    'maxExportRows', 'ratePerMinute', 'expireTime', 'expiration', 'expire_time', 'expireAt',
  ];
  if (source.error !== false && !accountFields.some((field) => Object.hasOwn(source, field) && scalarOrNull(source[field]) !== null)) {
    throw new Error('账号信息接口响应缺少可识别的账号字段');
  }

  const isRelay =
    !isOfficialBaseUrl(baseUrl) ||
    endpointKind === 'relay' ||
    source.source === 'platform' ||
    source.dailyLimit !== undefined;

  let valid = true;
  if (Object.hasOwn(source, 'valid') && source.valid !== null && source.valid !== undefined) {
    valid = toBool(source.valid, false);
  } else if (typeof source.status === 'string') {
    valid = !['disabled', 'expired', 'revoked', 'inactive', 'invalid'].includes(source.status.toLowerCase());
  } else if (payload.error === false) {
    valid = true;
  }

  const vipRaw = pickField(source, ['isvip', 'is_vip', 'vip']);
  const vipLevel = parseVipLevel(pickField(source, ['vip_level', 'vipLevel', 'level']));
  const membership = !isRelay ? membershipFor(vipLevel) : null;
  const vip = vipRaw !== null ? toBool(vipRaw, false) : vipLevel !== null ? vipLevel > 0 : valid;

  return {
    type: isRelay ? 'relay' : 'standard',
    valid,
    vip,
    vipLevel,
    membershipName: membership ? membership.name : textOrEmpty(pickField(source, ['plan', 'category'])),
    username: textOrEmpty(pickField(source, ['username', 'name'])),
    todayRemaining: scalarOrNull(
      pickField(source, ['dailyRemaining', 'todayRemaining', 'today_remaining', 'todayRemain', 'today_left']),
    ),
    dailyLimit: scalarOrNull(pickField(source, ['dailyLimit', 'daily_limit'])),
    remainApiQuery: scalarOrNull(
      pickField(source, ['totalRemaining', 'remain_api_query', 'remainApiQuery', 'remaining', 'left']),
    ),
    remainApiData: scalarOrNull(pickField(source, ['remain_api_data', 'remainApiData'])),
    fofaPoint: scalarOrNull(pickField(source, ['fofa_point', 'fofaPoint'])),
    remainFreePoint: scalarOrNull(pickField(source, ['remain_free_point', 'remainFreePoint'])),
    fcoin: scalarOrNull(pickField(source, ['fcoin'])),
    maxExportRows: scalarOrNull(pickField(source, ['maxExportRows'])),
    ratePerMinute: scalarOrNull(pickField(source, ['ratePerMinute'])),
    expiration: textOrEmpty(pickField(source, ['expireTime', 'expiration', 'expire_time', 'expireAt'])),
    firstUsed: textOrEmpty(pickField(source, ['firstUsedAt', 'first_used', 'firstUsed'])),
    server: scalarOrNull(pickField(source, ['fofa_server'])),
    baseUrl,
  };
}
