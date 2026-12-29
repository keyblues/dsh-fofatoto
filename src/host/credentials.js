/**
 * Multi-source API key resolution and Harness credential store management.
 * Supports direct config, Harness credentials, environment variables, and
 * fofatoto config.toml / config.json reuse. Never echoes or logs raw keys.
 */

import { readFile } from 'node:fs/promises';
import { text } from './config.js';

export const MISSING_KEY_MESSAGE = '尚未配置 FOFA API Key。请在 dsh-fofatoto 插件页保存 Key。';

/** Mask all characters except the last 4 so the UI can show a safe hint. */
export function maskKey(key) {
  const value = typeof key === 'string' ? key.trim() : '';
  if (value === '') return '';
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}

/** Extract FOFA API key from a local fofatoto `config.json` or `config.toml` file (zero deps). */
export async function readFofatotoKey(path) {
  const target = text(path);
  if (target === '') return '';
  let raw;
  try {
    raw = await readFile(target, 'utf8');
  } catch {
    return '';
  }

  // Try JSON first.
  const trimmed = raw.replace(/^\uFEFF/u, '').trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const direct = text(parsed?.key);
      if (direct !== '') return direct;
      if (Array.isArray(parsed?.accounts)) {
        const hit = parsed.accounts.find((acc) => (!acc?.provider || acc.provider === 'fofa') && text(acc?.key) !== '');
        if (hit) return text(hit.key);
      }
    } catch {
      return '';
    }
  }

  // Minimal TOML scanner for fofatoto `config.toml`: finds `key = "..."` in top-level or FOFA `[[accounts]]`.
  const lines = raw.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  let section = 'root';
  let candidateProvider = 'fofa';
  let candidateKey = '';
  for (const line of lines) {
    const trimmedLine = line.trim();
    if (trimmedLine === '' || trimmedLine.startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/u.exec(trimmedLine);
    if (kv) {
      const k = kv[1].toLowerCase();
      const v = text(kv[2] ?? kv[3]);
      if (section === 'root' && k === 'key' && v !== '') return v;
      if (section.includes('accounts')) {
        if (k === 'provider') candidateProvider = v.toLowerCase();
        if (k === 'key') candidateKey = v;
      }
      continue;
    }
    const clean = trimmedLine.replace(/#.*$/u, '').trim();
    if (clean === '') continue;
    if (clean.startsWith('[[')) {
      if (candidateProvider === 'fofa' && candidateKey !== '') return candidateKey;
      section = clean.toLowerCase();
      candidateProvider = 'fofa';
      candidateKey = '';
      continue;
    }
    if (clean.startsWith('[')) {
      if (candidateProvider === 'fofa' && candidateKey !== '') return candidateKey;
      section = clean.toLowerCase();
      candidateProvider = '';
      candidateKey = '';
      continue;
    }
  }
  if (candidateProvider === 'fofa' && candidateKey !== '') return candidateKey;
  return '';
}

export async function resolveStoredProfileKey(ctx, profile) {
  const credentials = ctx?.get?.('credentials');
  if (typeof credentials?.resolve !== 'function' || !profile.credentialRef) return '';
  const resolved = await credentials.resolve(profile.credentialRef);
  return text(typeof resolved === 'string' ? resolved : resolved?.value);
}

/** Resolve key across all configured sources for one profile and report precedence diagnostics. */
export async function resolveProfileKey(ctx, profile) {
  const credKey = await resolveStoredProfileKey(ctx, profile).catch(() => '');
  const configKey = text(profile.apiKey);
  const envKey = profile.apiKeyEnv ? text(process.env[profile.apiKeyEnv]) : '';
  const fileKey = await readFofatotoKey(profile.fofatotoConfigPath);

  const candidates = [
    { source: 'config', key: configKey },
    { source: 'credential', key: credKey },
    { source: 'env', key: envKey },
    { source: 'file', key: fileKey },
  ];
  const winner = candidates.find((c) => c.key !== '') ?? { source: 'none', key: '' };
  const availableSources = candidates.filter((c) => c.key !== '').map((c) => c.source);

  return {
    key: winner.key,
    source: winner.source,
    hint: maskKey(winner.key),
    availableSources,
    overriddenByCredential:
      winner.source === 'config' && credKey !== '' ? 'config' : null,
  };
}

/** Validate FOFA API key length bounds. */
export function validateApiKey(apiKey) {
  const value = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (value.length < 6 || value.length > 512) {
    throw new Error('API Key 长度应为 6–512 个字符。');
  }
  return value;
}

/** Save or clear a profile's API key inside Harness credentials. */
export async function writeProfileKey(ctx, profile, apiKey) {
  const credentials = ctx?.get?.('credentials');
  if (typeof credentials?.set !== 'function') {
    throw new Error('Harness 凭据库不可用。可用环境变量或配置直接提供 Key。');
  }
  const ref = profile.credentialRef;
  if (apiKey === '') {
    if (typeof credentials.unset !== 'function') {
      throw new Error('Harness 凭据库不支持清除 API Key。');
    }
    await credentials.unset(ref);
    return;
  }
  const validated = validateApiKey(apiKey);
  await credentials.set(ref, validated);
}
