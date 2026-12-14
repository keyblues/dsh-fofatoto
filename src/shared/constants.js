/** Shared constants across Host and Client (zero Node-only imports). */

export const PLUGIN_ROW_ID = 'fofatoto';
export const PLUGIN_MODULE = 'dsh-fofatoto';
export const ROUTE_PREFIX = '/plugins/dsh-fofatoto';
export const GUARD_HEADER = 'x-dsh-fofatoto-plugin';
export const PROJECT_URL = 'https://github.com/keyblues/fofatoto';
export const REPO_URL = 'https://github.com/keyblues/dsh-fofatoto';
export const USER_AGENT = 'dsh-fofatoto/1.0';

export const DEFAULT_BASE_URL = 'https://fofa.info';
export const DEFAULT_CREDENTIAL_REF = 'FOFA_API_KEY';
export const DEFAULT_API_KEY_ENV = 'FOFA_KEY';
export const DEFAULT_PROFILE_ID = 'default';

export const DEFAULT_TIMEOUT_MS = 45000;
export const MIN_TIMEOUT_MS = 5000;
export const MAX_TIMEOUT_MS = 180000;
export const DEFAULT_RETRIES = 2;
export const MIN_RETRIES = 1;
export const MAX_RETRIES = 4;

export const MAX_SEARCH_SIZE = 10000;
export const MAX_COLLECT_ROWS_CAP = 200000;
export const MAX_SCOUT_COUNT_QUERIES = 10;

export const TOOL_NAMES = Object.freeze([
  'fofa_status',
  'fofa_scout',
  'fofa_query',
  'fofa_collect',
  'fofa_icon',
]);

export const FIELD_PRESETS = Object.freeze({
  web: ['host', 'ip', 'port', 'protocol', 'domain', 'title', 'server', 'status_code'],
  infra: ['host', 'ip', 'port', 'protocol', 'base_protocol', 'asn', 'org', 'country', 'city'],
  cert: ['host', 'ip', 'port', 'domain', 'cert.subject.cn', 'cert.subject.org', 'cert.issuer.org', 'cert.not_after', 'jarm'],
  fingerprint: ['host', 'ip', 'port', 'protocol', 'title', 'server', 'os', 'product', 'version', 'jarm'],
  minimal: ['host', 'ip', 'port', 'protocol', 'title'],
});

export const DEFAULT_PRESET = 'minimal';
export const DEFAULT_FIELD_LIST = FIELD_PRESETS.minimal;
export const DEFAULT_FIELDS = DEFAULT_FIELD_LIST.join(',');

/** Official /api/v1/search/stats aggregation dimensions (11 supported fields; `fid` returns 820027). */
export const STATS_FIELDS = Object.freeze([
  'protocol',
  'domain',
  'port',
  'title',
  'os',
  'server',
  'country',
  'asn',
  'org',
  'asset_type',
  'icp',
]);

export const STOP_REASONS = Object.freeze([
  'complete',
  'limit',
  'exhausted',
  'empty',
  'time-budget',
  'batch-cap',
  'cursor-stalled',
  'cursor-boundary',
  'dedup-saturated',
  'tier-limit',
  'fpoint-guard',
  'upstream-error',
]);

export const CAPABILITY_MODES = Object.freeze(['auto', 'enabled', 'disabled']);
export const COLLECT_FORMATS = Object.freeze(['csv', 'jsonl', 'json', 'txt']);
