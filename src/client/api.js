/** Guarded same-origin HTTP helpers for plugin settings routes. */

import { GUARD_HEADER, ROUTE_PREFIX } from '../shared/constants.js';

export const ROUTE_STATE = `${ROUTE_PREFIX}/state`;
export const ROUTE_PROFILE = `${ROUTE_PREFIX}/profile`;
export const ROUTE_POLICY = `${ROUTE_PREFIX}/policy`;
export const ROUTE_TEST = `${ROUTE_PREFIX}/test`;

export function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export async function requestJson(path, body, signal) {
  const request = {
    signal,
    cache: 'no-store',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { accept: 'application/json', [GUARD_HEADER]: '1' },
  };
  if (body !== undefined) {
    request.method = 'POST';
    request.headers['content-type'] = 'application/json';
    request.body = JSON.stringify(body);
  }
  const response = await fetch(path, request);
  // The DSH connection layer can reject the request before the JSON handler runs.
  if (response.status === 401 || response.status === 403) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) {
    const message = asText(payload?.error) || asText(payload?.msg) || `HTTP ${response.status}`;
    const code = payload?.apiCode;
    throw new Error(code === null || code === undefined ? message : `${message} (${code})`);
  }
  return payload;
}
