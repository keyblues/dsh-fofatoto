/**
 * Multi-profile & policy configuration store with live updates,
 * legacy v0.1.x config migration, and DSH configEditor persistence.
 */

import {
  CAPABILITY_MODES,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_CREDENTIAL_REF,
  DEFAULT_FIELDS,
  DEFAULT_PRESET,
  DEFAULT_PROFILE_ID,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  FIELD_PRESETS,
  MAX_COLLECT_ROWS_CAP,
  MAX_RETRIES,
  MAX_TIMEOUT_MS,
  MIN_RETRIES,
  MIN_TIMEOUT_MS,
  PLUGIN_MODULE,
  PLUGIN_ROW_ID,
} from '../shared/constants.js';

export const ENDPOINT_UNEDITABLE_MESSAGE = `此环境不支持在插件页保存配置。请修改 cordis.patch.yml 中 ${PLUGIN_ROW_ID} 的 config。`;

export function text(value, fallback = '') {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || fallback;
}

export function clampNumber(value, fallback, min, max) {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeBaseUrl(value, fallback = '') {
  const raw = text(value, fallback).replace(/\/+$/u, '');
  if (raw === '') return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return raw;
  } catch {
    // Invalid URL falls through to fallback.
  }
  return fallback;
}

/** Sanitize a profile id to safe lowercase slug characters. */
export function sanitizeProfileId(rawId, fallback = DEFAULT_PROFILE_ID) {
  const cleaned = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return cleaned || fallback;
}

function normalizeCapability(value, fallback = 'auto') {
  return CAPABILITY_MODES.includes(value) ? value : fallback;
}

function defaultCredentialRef(id) {
  return id === DEFAULT_PROFILE_ID
    ? DEFAULT_CREDENTIAL_REF
    : DEFAULT_CREDENTIAL_REF + '_' + id.toUpperCase().replace(/[^A-Z0-9]+/gu, '_');
}

export function allocateCredentialRef(id, used) {
  const base = defaultCredentialRef(id);
  let ref = base;
  for (let suffix = 2; used.has(ref); suffix += 1) {
    ref = base + '_' + suffix;
  }
  return ref;
}

/** Normalize one connection profile. */
export function normalizeProfile(raw, index = 0) {
  const src = raw !== null && typeof raw === 'object' ? raw : {};
  const fallbackId = index === 0 ? DEFAULT_PROFILE_ID : `profile-${index + 1}`;
  const id = sanitizeProfileId(src.id, fallbackId);
  const caps = src.capabilities !== null && typeof src.capabilities === 'object' ? src.capabilities : {};

  return {
    id,
    name: text(src.name, id === DEFAULT_PROFILE_ID ? '默认源' : id),
    baseUrl: normalizeBaseUrl(src.baseUrl, DEFAULT_BASE_URL),
    credentialRef: text(src.credentialRef, defaultCredentialRef(id)),
    apiKeyEnv: text(src.apiKeyEnv, id === DEFAULT_PROFILE_ID ? DEFAULT_API_KEY_ENV : ''),
    apiKey: text(src.apiKey),
    accountEndpoint: text(src.accountEndpoint),
    fofatotoConfigPath: text(src.fofatotoConfigPath),
    capabilities: {
      host: normalizeCapability(caps.host, 'auto'),
      stats: normalizeCapability(caps.stats, 'auto'),
    },
  };
}

/** Normalize global safety, cache, and collection policy settings. */
export function normalizePolicy(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {};
  const defaultPreset = Object.hasOwn(FIELD_PRESETS, src.defaultPreset) ? src.defaultPreset : DEFAULT_PRESET;
  return {
    defaultPreset,
    defaultFields: text(src.defaultFields, DEFAULT_FIELDS),
    outputDir: text(src.outputDir),
    maxCollectRows: clampNumber(src.maxCollectRows ?? src.maxExportRows, 50000, 1, MAX_COLLECT_ROWS_CAP),
    maxCollectSeconds: clampNumber(src.maxCollectSeconds ?? src.maxExportSeconds, 240, 5, 540),
    rateLimitSeconds: clampNumber(src.rateLimitSeconds, 5, 0, 60),
    timeoutMs: clampNumber(src.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    retries: clampNumber(src.retries, DEFAULT_RETRIES, MIN_RETRIES, MAX_RETRIES),
    cacheTtlSeconds: clampNumber(src.cacheTtlSeconds, 120, 0, 3600),
    allowFullHistory: src.allowFullHistory === true,
    allowHighTierFields: src.allowHighTierFields === true,
  };
}

/**
 * Normalize either v1.0 multi-profile config or legacy v0.1.x flat config into
 * `{ activeProfile, profiles, policy }`.
 */
export function normalizeConfig(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {};
  let rawProfiles = Array.isArray(src.profiles) ? src.profiles : [];
  if (rawProfiles.length === 0) {
    // Migrate legacy flat profile fields seamlessly.
    rawProfiles = [
      {
        id: DEFAULT_PROFILE_ID,
        name: '默认源',
        baseUrl: src.baseUrl,
        credentialRef: src.credentialRef,
        apiKeyEnv: src.apiKeyEnv,
        apiKey: src.apiKey,
        accountEndpoint: src.accountEndpoint,
        fofatotoConfigPath: src.fofatotoConfigPath,
        capabilities: src.capabilities,
      },
    ];
  }

  const profiles = [];
  const seenIds = new Set();
  const credentialRefs = new Set(rawProfiles.map((profile) => text(profile?.credentialRef)).filter(Boolean));
  rawProfiles.forEach((item, index) => {
    const normalized = normalizeProfile(item, index);
    if (!seenIds.has(normalized.id)) {
      if (!text(item?.credentialRef)) {
        normalized.credentialRef = allocateCredentialRef(normalized.id, credentialRefs);
        credentialRefs.add(normalized.credentialRef);
      }
      seenIds.add(normalized.id);
      profiles.push(normalized);
    }
  });
  if (profiles.length === 0) {
    profiles.push(normalizeProfile({}, 0));
  }

  const requestedActive = sanitizeProfileId(src.activeProfile, profiles[0].id);
  const activeProfile = profiles.some((p) => p.id === requestedActive) ? requestedActive : profiles[0].id;
  const policySource = src.policy !== null && typeof src.policy === 'object' ? { ...src, ...src.policy } : src;

  return {
    activeProfile,
    profiles,
    policy: normalizePolicy(policySource),
  };
}

/** Strip empty/runtime-only secrets before writing back to configEditor. */
export function serializeConfigForEditor(config) {
  return {
    activeProfile: config.activeProfile,
    profiles: config.profiles.map((profile) => {
      const entry = {
        id: profile.id,
        name: profile.name,
        baseUrl: profile.baseUrl,
        credentialRef: profile.credentialRef,
        capabilities: { ...profile.capabilities },
      };
      if (profile.apiKeyEnv) entry.apiKeyEnv = profile.apiKeyEnv;
      if (profile.apiKey) entry.apiKey = profile.apiKey;
      if (profile.accountEndpoint) entry.accountEndpoint = profile.accountEndpoint;
      if (profile.fofatotoConfigPath) entry.fofatotoConfigPath = profile.fofatotoConfigPath;
      return entry;
    }),
    policy: { ...config.policy },
  };
}

export function canEditConfig(ctx) {
  return typeof ctx?.get === 'function' && typeof ctx.get('configEditor')?.edit === 'function';
}

export async function persistConfigToEditor(ctx, config) {
  const editor = ctx?.get?.('configEditor');
  if (typeof editor?.edit !== 'function') {
    throw new Error(ENDPOINT_UNEDITABLE_MESSAGE);
  }
  const entries = typeof editor.entries === 'function' ? editor.entries() : [];
  const entry = entries.find((candidate) => candidate?.options?.id === PLUGIN_ROW_ID)
    ?? entries.find((candidate) => candidate?.options?.name === PLUGIN_MODULE);
  if (entry === undefined) {
    throw new Error(`找不到本插件的配置行（${PLUGIN_ROW_ID}），请检查 cordis.patch.yml。`);
  }
  const serialized = serializeConfigForEditor(config);
  await editor.edit(entry, () => serialized);
}

/** Create a mutable live config store for one plugin lifecycle. */
export function createConfigStore(ctx, rawConfig) {
  let current = normalizeConfig(rawConfig);
  let updates = Promise.resolve();

  return {
    get() {
      return current;
    },
    getPolicy() {
      return current.policy;
    },
    getActiveProfile() {
      return current.profiles.find((p) => p.id === current.activeProfile) ?? current.profiles[0];
    },
    getProfile(input) {
      const selector = text(input);
      if (selector === '') return this.getActiveProfile();
      const byId = current.profiles.find((p) => p.id === selector);
      if (byId) return byId;
      const byName = current.profiles.filter((p) => p.name.toLowerCase() === selector.toLowerCase());
      if (byName.length === 1) return byName[0];
      if (byName.length > 1) {
        throw new Error('配置源名称 "' + selector + '" 不唯一，请使用 ID：' + byName.map((p) => p.id).join(', '));
      }
      throw new Error('未找到配置源 "' + selector + '"。可用配置源：' + current.profiles.map((p) => p.id).join(', '));
    },
    canPersist() {
      return canEditConfig(ctx);
    },
    update(mutator, { persist = true } = {}) {
      const task = updates.then(async () => {
        const next = normalizeConfig(mutator(structuredClone(current)));
        const persisted = persist && canEditConfig(ctx);
        if (persisted) await persistConfigToEditor(ctx, next);
        current = next;
        return { config: current, persisted };
      });
      updates = task.catch(() => {});
      return task;
    },
  };
}
