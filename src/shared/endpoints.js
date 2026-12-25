import { CAPABILITY_MODES } from './constants.js';

export function isOfficialBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'fofa.info' || host.endsWith('.fofa.info');
  } catch {
    return false;
  }
}

/** A hidden relay endpoint must never override the official account URL. */
export function relayOptions(baseUrl, accountEndpoint, capabilities) {
  const relay = !isOfficialBaseUrl(baseUrl);
  const mode = (value) => relay && CAPABILITY_MODES.includes(value) ? value : 'auto';
  return {
    accountEndpoint: relay && typeof accountEndpoint === 'string' ? accountEndpoint.trim() : '',
    capabilities: { host: mode(capabilities?.host), stats: mode(capabilities?.stats) },
  };
}
