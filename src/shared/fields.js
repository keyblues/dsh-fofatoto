/**
 * Shared FOFA field catalog, tier validation, URL synthesis, and size clamping.
 * Must stay free of Node built-ins so both Host and browser Client can import it.
 */

import { DEFAULT_FIELDS, FIELD_PRESETS, MAX_SEARCH_SIZE, STATS_FIELDS } from './constants.js';

/** Base fields accessible across registered and paid FOFA tiers. */
export const BASE_FIELDS = Object.freeze([
  'ip',
  'port',
  'protocol',
  'country',
  'country_name',
  'region',
  'city',
  'longitude',
  'latitude',
  'asn',
  'org',
  'host',
  'domain',
  'os',
  'server',
  'icp',
  'title',
  'jarm',
  'header',
  'banner',
  'cert',
  'base_protocol',
  'link',
  'cert.issuer.org',
  'cert.issuer.cn',
  'cert.subject.org',
  'cert.subject.cn',
  'tls.ja3s',
  'tls.version',
  'cert.sn',
  'cert.not_before',
  'cert.not_after',
  'cert.domain',
  'status_code',
]);

/** Additional fields unlocked per official membership tier. */
export const TIER_FIELDS = Object.freeze({
  personal: Object.freeze(['header_hash', 'banner_hash', 'banner_fid']),
  professional: Object.freeze(['cname', 'lastupdatetime', 'product', 'product_category', 'version']),
  business: Object.freeze(['product.version', 'icon_hash', 'cert.is_valid', 'cname_domain', 'body', 'cert.is_match', 'cert.is_equal']),
  enterprise: Object.freeze(['icon', 'fidv2', 'fid', 'structinfo']),
});

/** Compat / historical aliases still accepted in FOFA API v1 or relays. */
export const COMPAT_FIELDS = Object.freeze(['asset_type']);

/** Tool-local synthesized column; stripped before calling FOFA API. */
export const CUSTOM_FIELDS = Object.freeze(['url']);

/** Heavy fields that lower FOFA's max per-page size or carry high payload weight. */
export const HEAVY_2000_FIELDS = new Set(['cert', 'banner', 'header']);
export const HEAVY_500_FIELDS = new Set(['body']);
export const HIGH_TIER_CAUTION_FIELDS = new Set(['body', 'icon', 'fidv2', 'structinfo']);

export const ALL_API_FIELDS = Object.freeze([
  ...BASE_FIELDS,
  ...TIER_FIELDS.personal,
  ...TIER_FIELDS.professional,
  ...TIER_FIELDS.business,
  ...TIER_FIELDS.enterprise,
  ...COMPAT_FIELDS,
]);

export const ALL_SELECTABLE_FIELDS = Object.freeze([...ALL_API_FIELDS, ...CUSTOM_FIELDS]);

const ALL_SELECTABLE_SET = new Set(ALL_SELECTABLE_FIELDS);
const STATS_FIELD_SET = new Set(STATS_FIELDS);
const TIER_ORDER = ['personal', 'professional', 'business', 'enterprise'];

/** Parse a comma-separated string or array into trimmed non-empty field names. */
export function parseFieldList(input) {
  if (Array.isArray(input)) {
    return input
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '');
  }
  if (typeof input !== 'string') return [];
  return input
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** Deduplicate field list preserving first-seen order. */
export function uniqueFields(fields) {
  const seen = new Set();
  const out = [];
  for (const field of fields) {
    if (!seen.has(field)) {
      seen.add(field);
      out.push(field);
    }
  }
  return out;
}

/** Return the set of API fields allowed for an official membership tier (`null` = registered). */
export function allowedApiFieldsForTier(tierName) {
  const allowed = new Set([...BASE_FIELDS, ...COMPAT_FIELDS]);
  const index = TIER_ORDER.indexOf(tierName);
  if (index >= 0) {
    for (const tier of TIER_ORDER.slice(0, index + 1)) {
      for (const field of TIER_FIELDS[tier]) allowed.add(field);
    }
  }
  return allowed;
}

/** Levenshtein edit distance for helpful field typo suggestions. */
function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/** Suggest closest known field name for an unknown token. */
export function suggestField(unknown) {
  const lowered = String(unknown || '').toLowerCase();
  const aliases = {
    as_org: 'org',
    as_organization: 'org',
    province: 'region',
    certs_valid: 'cert.is_valid',
    certs_subject_org: 'cert.subject.org',
    certs_issuer_org: 'cert.issuer.org',
    product_version: 'product.version',
    updated_at: 'lastupdatetime',
  };
  if (aliases[lowered]) return aliases[lowered];
  let best = '';
  let bestScore = Infinity;
  for (const candidate of ALL_SELECTABLE_FIELDS) {
    const score = editDistance(lowered, candidate.toLowerCase());
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return bestScore <= 4 ? best : '';
}

/**
 * Resolve and validate requested fields against preset, known fields, and optional official tier.
 * @param {object} options
 * @param {string|string[]} [options.fields]
 * @param {string} [options.preset]
 * @param {string} [options.defaultPreset]
 * @param {string|string[]} [options.defaultFields]
 * @param {string|null} [options.tier] - official field tier; `undefined` skips tier restriction (e.g. relay)
 * @param {boolean} [options.allowHighTier] - allow `body`/`icon`/`fidv2`/`structinfo`
 */
export function resolveRequestedFields({
  fields,
  preset,
  defaultPreset,
  defaultFields = FIELD_PRESETS.minimal,
  tier = undefined,
  allowHighTier = false,
} = {}) {
  let list = parseFieldList(fields);
  if (list.length === 0 && Object.hasOwn(FIELD_PRESETS, preset)) {
    list = [...FIELD_PRESETS[preset]];
  }
  if (list.length === 0) {
    list = parseFieldList(defaultFields);
    if (Object.hasOwn(FIELD_PRESETS, defaultPreset) && (list.length === 0 || list.join(',') === DEFAULT_FIELDS)) {
      list = [...FIELD_PRESETS[defaultPreset]];
    }
  }
  if (list.length === 0) {
    list = [...FIELD_PRESETS.minimal];
  }
  list = uniqueFields(list);

  const unknown = [];
  const blockedHighRisk = [];
  const tierDenied = [];
  const tierAllowed = tier === undefined ? null : allowedApiFieldsForTier(tier);

  for (const field of list) {
    if (!ALL_SELECTABLE_SET.has(field)) {
      const hint = suggestField(field);
      unknown.push(hint ? `${field}（建议: ${hint}）` : field);
      continue;
    }
    if (field === 'url') continue;
    if (!allowHighTier && HIGH_TIER_CAUTION_FIELDS.has(field)) {
      blockedHighRisk.push(field);
      continue;
    }
    if (tierAllowed !== null && !tierAllowed.has(field)) {
      tierDenied.push(field);
    }
  }

  return {
    fields: list,
    valid: unknown.length === 0 && blockedHighRisk.length === 0 && tierDenied.length === 0,
    unknown,
    blockedHighRisk,
    tierDenied,
  };
}

/** Validate `/api/v1/search/stats` dimensions strictly against the 11 supported dimensions. */
export function validateStatsFields(fields) {
  const parsed = uniqueFields(parseFieldList(fields));
  const list = parsed.length > 0 ? parsed : ['port', 'protocol', 'title'];
  const valid = [];
  const invalid = [];
  for (const f of list) {
    if (STATS_FIELD_SET.has(f)) valid.push(f);
    else invalid.push(f);
  }
  return { valid, invalid };
}

/** Append missing fields to an array or comma-separated list without duplicates. */
export function appendMissingFields(fields, required) {
  const list = parseFieldList(fields);
  const present = new Set(list);
  for (const item of required) {
    if (!present.has(item)) {
      present.add(item);
      list.push(item);
    }
  }
  return list.join(',');
}

/** Map display columns onto API fields (strips local `url` and ensures its inputs). */
export function apiFieldsFor(fields) {
  const list = parseFieldList(fields);
  if (!list.includes('url')) return list.join(',');
  const withoutUrl = list.filter((f) => f !== 'url');
  return appendMissingFields(withoutUrl, ['host', 'ip', 'port', 'protocol']);
}

/** Enforce FOFA's official per-page size limits for heavy fields (`body` <= 500, `cert`/`banner`/`header` <= 2000). */
export function clampSizeForFields(requestedSize, fields) {
  const list = parseFieldList(fields);
  const set = new Set(list);
  let cap = MAX_SEARCH_SIZE;
  if (set.has('body')) cap = 500;
  else if (set.has('cert') || set.has('banner') || set.has('header')) cap = 2000;
  const n = Number(requestedSize);
  const safe = Number.isFinite(n) && n >= 1 ? Math.round(n) : 50;
  return Math.min(cap, Math.max(1, safe));
}

/** Pure-JS IPv4/IPv6 literal check (no node:net dependency). */
export function isIpLiteral(hostname) {
  const s = String(hostname || '').trim().replace(/^\[|\]$/gu, '');
  if (s === '') return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(s)) {
    return s.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  if (!s.includes(':')) return false;
  try {
    new URL(`http://[${s}]`);
    return true;
  } catch {
    return false;
  }
}

/** Infer a domain/hostname from `host` when FOFA returns an empty `domain` column (IP literals return `''`). */
export function inferDomainFromHost(host) {
  const value = typeof host === 'string' ? host.trim() : '';
  if (value === '') return '';
  try {
    const parsed = new URL(value.startsWith('http://') || value.startsWith('https://') ? value : `http://${value}`);
    const hostname = parsed.hostname;
    if (hostname === '') return '';
    return isIpLiteral(hostname) ? '' : hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Synthesize a full HTTP/HTTPS/protocol URL from row columns. */
export function buildUrl(row) {
  if (row === null || typeof row !== 'object') return '';
  if (typeof row.url === 'string' && row.url.trim() !== '') return row.url.trim();
  const host = row.host === undefined || row.host === null ? '' : String(row.host).trim();
  if (host === '') return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(host)) return host;
  let formattedHost = host;
  let hostHasPort = false;
  if (host.includes(':') && !host.startsWith('[') && isIpLiteral(host)) {
    formattedHost = `[${host}]`;
  } else {
    try {
      hostHasPort = new URL(`http://${formattedHost}`).port !== '' || new URL(`https://${formattedHost}`).port !== '';
    } catch {
      hostHasPort = false;
    }
  }
  const port = row.port === undefined || row.port === null ? '' : String(row.port).trim();
  let protocol = row.protocol === undefined || row.protocol === null ? '' : String(row.protocol).trim().toLowerCase();
  if (protocol === '') protocol = ['443', '8443', '4443'].includes(port) ? 'https' : 'http';
  if (protocol.includes(',')) protocol = protocol.split(',')[0].trim();
  if (!hostHasPort && port !== '') {
    if ((protocol === 'http' && port === '80') || (protocol === 'https' && port === '443')) {
      return `${protocol}://${formattedHost}`;
    }
    return `${protocol}://${formattedHost}:${port}`;
  }
  return `${protocol}://${formattedHost}`;
}

/** Extract final HTTP status code from raw response header (skipping interim 1xx status lines). */
export function extractHttpStatus(headerText) {
  if (typeof headerText !== 'string' || headerText === '') return '';
  const matches = [...headerText.matchAll(/^HTTP\/[\d.]+ (\d{3})\b/gmu)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const code = Number(matches[i][1]);
    if (code >= 200) return String(code);
  }
  return matches.length > 0 ? matches[0][1] : '';
}
