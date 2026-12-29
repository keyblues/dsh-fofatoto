/**
 * Same-origin REST routes powering the DSH Plugins manager control center.
 * Requires the custom non-simple `x-dsh-fofatoto-plugin: 1` guard header.
 */

import {
  CAPABILITY_MODES,
  DEFAULT_BASE_URL,
  DEFAULT_FIELDS,
  FIELD_PRESETS,
  GUARD_HEADER,
  ROUTE_PREFIX,
} from '../shared/constants.js';
import { relayOptions } from '../shared/endpoints.js';
import { allocateCredentialRef, normalizeBaseUrl, normalizeProfile, sanitizeProfileId, text } from './config.js';
import { resolveProfileKey, resolveStoredProfileKey, writeProfileKey } from './credentials.js';
import { apiErrorDetail, FofaApiError, redactKey } from './fofa-client.js';
import { detectAccountEndpoint, expandAccountEndpoint } from './membership.js';

function allocateUniqueProfileId(existingProfiles, preferredName) {
  const used = new Set(existingProfiles.map((p) => p.id));
  const slug = sanitizeProfileId(preferredName, '');
  if (slug !== '' && !used.has(slug)) return slug;
  const base = slug || 'profile';
  let index = slug !== '' ? 2 : existingProfiles.length + 1;
  while (used.has(`${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

const MAX_BODY_BYTES = 64 * 1024;
const INVALID_BASE_URL_MESSAGE = '接口地址不合法，请输入完整的 HTTP 或 HTTPS 地址。';

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function optionalNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finishReject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') return finishResolve({});
      try {
        const parsed = JSON.parse(raw);
        finishResolve(parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch {
        finishReject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', finishReject);
  });
}

async function buildUiState(ctx, store) {
  const config = store.get();
  const editable = store.canPersist();
  const profiles = [];
  for (const profile of config.profiles) {
    const resolved = await resolveProfileKey(ctx, profile);
    profiles.push({
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl,
      credentialRef: profile.credentialRef,
      apiKeyEnv: profile.apiKeyEnv,
      accountEndpoint: profile.accountEndpoint,
      fofatotoConfigPath: profile.fofatotoConfigPath,
      capabilities: { ...profile.capabilities },
      configured: resolved.key !== '',
      source: resolved.source,
      hint: resolved.hint,
      availableSources: resolved.availableSources,
      overriddenBy: resolved.overriddenByCredential,
      active: profile.id === config.activeProfile,
    });
  }
  const active = profiles.find((p) => p.active) ?? profiles[0];
  return {
    ok: true,
    editable,
    activeProfile: config.activeProfile,
    configured: active?.configured === true,
    source: active?.source ?? 'none',
    hint: active?.hint ?? '',
    baseUrl: active?.baseUrl ?? DEFAULT_BASE_URL,
    profiles,
    policy: { ...config.policy },
  };
}

async function updateProfile(ctx, store, client, body) {
  const action = text(body.action, 'save');
  const config = store.get();
  const target = text(body.id);
  const existing = config.profiles.find((profile) => profile.id === target);

  if (action === 'activate' || action === 'delete') {
    if (!existing) return { ok: false, error: '配置源 "' + target + '" 不存在。' };
    if (action === 'activate') {
      const result = await store.update((draft) => ({ ...draft, activeProfile: target }));
      client.invalidateScope(target);
      return { ...(await buildUiState(ctx, store)), saved: true, reconfigApplied: result.persisted };
    }
    if (config.profiles.length <= 1) return { ok: false, error: '至少保留一个配置源。' };

    const result = await store.update((draft) => {
      const remaining = draft.profiles.filter((profile) => profile.id !== target);
      return {
        ...draft,
        activeProfile: draft.activeProfile === target ? remaining[0].id : draft.activeProfile,
        profiles: remaining,
      };
    });
    if (result.persisted && !result.config.profiles.some((profile) => profile.credentialRef === existing.credentialRef)) {
      await writeProfileKey(ctx, existing, '').catch(() => {});
    }
    client.invalidateScope(target);
    return { ...(await buildUiState(ctx, store)), deleted: true, reconfigApplied: result.persisted };
  }

  if (action === 'clearKey') {
    const profile = store.getProfile(target || config.activeProfile);
    await writeProfileKey(ctx, profile, '');
    client.invalidateScope(profile.id);
    return { ...(await buildUiState(ctx, store)), cleared: true };
  }

  const id = existing?.id ?? allocateUniqueProfileId(config.profiles, target || body.name);
  const baseUrl = normalizeBaseUrl(body.baseUrl ?? existing?.baseUrl ?? DEFAULT_BASE_URL, '');
  if (baseUrl === '') return { ok: false, error: INVALID_BASE_URL_MESSAGE };
  const usedRefs = new Set(config.profiles.map((candidate) => candidate.credentialRef));
  const profile = normalizeProfile({
    ...existing,
    id,
    name: text(body.name, existing?.name ?? id),
    baseUrl,
    credentialRef: existing?.credentialRef ?? allocateCredentialRef(id, usedRefs),
    accountEndpoint: typeof body.accountEndpoint === 'string' ? body.accountEndpoint.trim() : existing?.accountEndpoint,
    capabilities: {
      host: CAPABILITY_MODES.includes(body.capabilities?.host) ? body.capabilities.host : existing?.capabilities.host,
      stats: CAPABILITY_MODES.includes(body.capabilities?.stats) ? body.capabilities.stats : existing?.capabilities.stats,
    },
  });

  if (profile.accountEndpoint !== '') {
    expandAccountEndpoint({ template: profile.accountEndpoint }, baseUrl, 'redacted');
  }

  const apiKey = text(body.apiKey);
  let previousKey = '';
  if (apiKey !== '') {
    previousKey = await resolveStoredProfileKey(ctx, profile);
    await writeProfileKey(ctx, profile, apiKey);
  }

  let result;
  try {
    result = await store.update((draft) => ({
      ...draft,
      activeProfile: body.activate === true ? id : draft.activeProfile,
      profiles: existing
        ? draft.profiles.map((candidate) => candidate.id === id ? profile : candidate)
        : [...draft.profiles, profile],
    }));
  } catch (error) {
    if (apiKey !== '') await writeProfileKey(ctx, profile, previousKey).catch(() => {});
    throw error;
  }
  client.invalidateScope(id);
  return { ...(await buildUiState(ctx, store)), saved: true, reconfigApplied: result.persisted };
}

export function registerRoutes({ ctx, webServer, store, client }) {
  let profileUpdates = Promise.resolve();
  const handler = async (req, res) => {
    if (req.headers[GUARD_HEADER] !== '1') {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid url' });
      return;
    }
    const sub = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) : '';
    let requestSecret = '';

    try {
      if (req.method === 'GET' && sub === '/state') {
        sendJson(res, 200, await buildUiState(ctx, store));
        return;
      }

      if (req.method === 'POST' && sub === '/profile') {
        const body = await readJsonBody(req);
        requestSecret = text(body.apiKey);
        const update = profileUpdates.then(() => updateProfile(ctx, store, client, body));
        profileUpdates = update.catch(() => {});
        sendJson(res, 200, await update);
        return;
      }

      if (req.method === 'POST' && sub === '/policy') {
        const body = await readJsonBody(req);
        const result = await store.update(
          (draft) => ({
            ...draft,
            policy: {
              ...draft.policy,
              defaultPreset: Object.hasOwn(FIELD_PRESETS, body.defaultPreset) ? body.defaultPreset : draft.policy.defaultPreset,
              defaultFields: typeof body.defaultFields === 'string' ? (body.defaultFields.trim() || DEFAULT_FIELDS) : draft.policy.defaultFields,
              outputDir: typeof body.outputDir === 'string' ? body.outputDir.trim() : draft.policy.outputDir,
              maxCollectRows: optionalNumber(body.maxCollectRows, draft.policy.maxCollectRows),
              maxCollectSeconds: optionalNumber(body.maxCollectSeconds, draft.policy.maxCollectSeconds),
              rateLimitSeconds: optionalNumber(body.rateLimitSeconds, draft.policy.rateLimitSeconds),
              cacheTtlSeconds: optionalNumber(body.cacheTtlSeconds, draft.policy.cacheTtlSeconds),
              allowFullHistory: typeof body.allowFullHistory === 'boolean' ? body.allowFullHistory : draft.policy.allowFullHistory,
              allowHighTierFields: typeof body.allowHighTierFields === 'boolean' ? body.allowHighTierFields : draft.policy.allowHighTierFields,
            },
          }),
          { persist: store.canPersist() },
        );
        sendJson(res, 200, {
          ...(await buildUiState(ctx, store)),
          saved: true,
          reconfigApplied: result.persisted,
        });
        return;
      }

      if (req.method === 'POST' && sub === '/test') {
        const body = await readJsonBody(req);
        const config = store.get();
        const rawId = text(body.id);
        const overrideKey = text(body.apiKey);
        if (overrideKey !== '') requestSecret = overrideKey;
        const isDraftNew = body.creatingNew === true || (rawId === '' && overrideKey !== '' && text(body.baseUrl) !== '');
        const baseProfile = isDraftNew
          ? normalizeProfile({
              id: '__draft__',
              name: 'draft',
              baseUrl: body.baseUrl,
              accountEndpoint: body.accountEndpoint,
              capabilities: body.capabilities,
            })
          : store.getProfile(rawId || config.activeProfile);
        const baseUrl = isDraftNew
          ? normalizeBaseUrl(body.baseUrl, '')
          : normalizeBaseUrl(text(body.baseUrl, baseProfile.baseUrl), '');
        const accountEndpoint = typeof body.accountEndpoint === 'string' ? body.accountEndpoint.trim() : baseProfile.accountEndpoint;
        const testCaps = {
          host: CAPABILITY_MODES.includes(body.capabilities?.host) ? body.capabilities.host : baseProfile.capabilities.host,
          stats: CAPABILITY_MODES.includes(body.capabilities?.stats) ? body.capabilities.stats : baseProfile.capabilities.stats,
        };
        const testProfile = { ...baseProfile, baseUrl, ...relayOptions(baseUrl, accountEndpoint, testCaps) };

        const failure = {
          ok: false,
          httpStatus: 0,
          apiCode: null,
          latencyMs: 0,
          account: null,
          capabilities: null,
        };

        if (baseUrl === '') {
          sendJson(res, 200, { ...failure, msg: INVALID_BASE_URL_MESSAGE, source: overrideKey ? 'input' : 'none' });
          return;
        }

        const resolved = overrideKey !== '' ? { key: overrideKey, source: 'input' } : await resolveProfileKey(ctx, testProfile);
        if (resolved.key !== '') requestSecret = resolved.key;
        if (resolved.key === '') {
          sendJson(res, 200, { ...failure, msg: '尚未配置 API Key。', source: resolved.source });
          return;
        }

        const startedAt = Date.now();
        try {
          const { account, httpStatus } = await client.getAccount({
            profile: testProfile,
            key: resolved.key,
            policy: config.policy,
            skipCache: true,
            cacheResult: false,
          });
          const caps = client.describeCapabilities({ profile: testProfile, key: resolved.key, account });
          // Custom templates can put {key} in the hostname. Keep it out of the receipt.
          const displayUrl = expandAccountEndpoint(detectAccountEndpoint(testProfile), baseUrl, 'redacted');
          sendJson(res, 200, {
            ok: account.valid === true,
            httpStatus,
            apiCode: null,
            msg: account.valid === true ? '连接正常' : 'API Key 无效。',
            latencyMs: Date.now() - startedAt,
            source: resolved.source,
            account,
            accountHost: new URL(displayUrl).host,
            capabilities: {
              isOfficial: caps.isOfficial,
              host: caps.host,
              stats: caps.stats,
              pageLock: 1,
            },
          });
        } catch (error) {
          sendJson(res, 200, {
            ...failure,
            httpStatus: error instanceof FofaApiError ? error.httpStatus : 0,
            apiCode: error instanceof FofaApiError ? error.apiCode : null,
            msg: redactKey(apiErrorDetail(error), requestSecret),
            latencyMs: Date.now() - startedAt,
            source: resolved.source,
          });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      sendJson(res, 200, {
        ok: false,
        error: redactKey(error instanceof Error ? error.message : String(error), requestSecret),
      });
    }
  };

  return webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, auth: 'required', handler });
}
