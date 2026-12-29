/**
 * Zero-dependency FOFA/Shodan `icon_hash` calculator (MurmurHash3 x86_32)
 * and SSRF-hardened website favicon extractor.
 */

import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isAbsolute, resolve as resolvePath } from 'node:path';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ICON_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/** Pure JS MurmurHash3 x86_32 matching Python `mmh3.hash()` signed 32-bit integer output. */
export function murmur3_32(buffer, seed = 0) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h1 = seed >>> 0;
  const nblocks = data.length & ~3;

  for (let i = 0; i < nblocks; i += 4) {
    let k1 = data.readUInt32LE(i);
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
    k1 = Math.imul(k1, c2) >>> 0;

    h1 = (h1 ^ k1) >>> 0;
    h1 = ((h1 << 13) | (h1 >>> 19)) >>> 0;
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }

  let k1 = 0;
  const tail = data.length - nblocks;
  if (tail >= 3) k1 ^= data[nblocks + 2] << 16;
  if (tail >= 2) k1 ^= data[nblocks + 1] << 8;
  if (tail >= 1) {
    k1 ^= data[nblocks];
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
    k1 = Math.imul(k1, c2) >>> 0;
    h1 = (h1 ^ k1) >>> 0;
  }

  h1 = (h1 ^ data.length) >>> 0;
  h1 = (h1 ^ (h1 >>> 16)) >>> 0;
  h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
  h1 = (h1 ^ (h1 >>> 13)) >>> 0;
  h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
  h1 = (h1 ^ (h1 >>> 16)) >>> 0;

  return h1 | 0;
}

/** Format raw icon bytes with Python `base64.encodebytes` layout (76-col wrap + trailing `\n`). */
export function encodeBase64Lines(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length === 0) return Buffer.alloc(0);
  const raw = buf.toString('base64');
  const lines = [];
  for (let i = 0; i < raw.length; i += 76) {
    lines.push(raw.slice(i, i + 76));
  }
  return Buffer.from(`${lines.join('\n')}\n`, 'ascii');
}

/** Compute FOFA `icon_hash` (signed 32-bit integer string) and MD5. */
export function computeIconHash(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length === 0) throw new Error('图标内容为空。');
  const encoded = encodeBase64Lines(buf);
  const hash = String(murmur3_32(encoded, 0));
  const md5 = createHash('md5').update(buf).digest('hex');
  return { iconHash: hash, md5, bytes: buf.length };
}

/** Build `icon_hash="..."` query string, safely wrapping any extra filter expression. */
export function buildIconQuery(iconHash, extra = '') {
  const base = `icon_hash="${iconHash}"`;
  const trimmed = typeof extra === 'string' ? extra.trim() : '';
  return trimmed === '' ? base : `${base} && (${trimmed})`;
}

/** Return true if an IPv4/IPv6 address is global/public (not loopback, private, link-local, metadata, or reserved). */
export function isPublicIp(ip) {
  const clean = String(ip || '').trim().replace(/^\[|\]$/gu, '').split('%')[0];
  const version = isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
    if (a === 198 && b === 51 && parts[2] === 100) return false;
    if (a === 203 && b === 0 && parts[2] === 113) return false;
    if (a >= 224) return false; // Multicast & reserved
    return true;
  }
  if (version === 6) {
    const words = expandIpv6(clean);
    const [first, second, third, , , mapped, high, low] = words;
    if (mapped === 0xffff && words.slice(0, 5).every((word) => word === 0)) {
      return isPublicIp([high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.'));
    }

    // Outside allocated global unicast space, including compatible IPv4,
    // NAT64, discard-only, unique-local, link-local and multicast ranges.
    if ((first & 0xe000) !== 0x2000) return false;
    if (first === 0x2001 && (second === 0 || second === 0x0db8 || (second === 2 && third === 0))) return false;
    if (first === 0x2002 || first === 0x3ffe || (first === 0x3fff && (second & 0xf000) === 0)) return false;
    return true;
  }
  return false;
}

function expandIpv6(ip) {
  // isIP has already validated the address. Normalize dotted tails to words.
  if (ip.includes('.')) {
    const split = ip.lastIndexOf(':') + 1;
    const [a, b, c, d] = ip.slice(split).split('.').map(Number);
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    ip = ip.slice(0, split) + high + ':' + low;
  }
  const halves = ip.split('::');
  const parseGroup = (str) => (str === '' ? [] : str.split(':').map((g) => parseInt(g, 16)));
  const left = parseGroup(halves[0]);
  const right = halves.length === 2 ? parseGroup(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/** Resolve hostname via DNS and return pinned public IP `{ address, family }`, blocking private/SSRF targets. */
async function resolvePinnedPublicAddress(hostname, dnsLookup) {
  const cleanHost = hostname.replace(/^\[|\]$/gu, '').replace(/\.+$/u, '').toLowerCase();
  if (cleanHost === 'localhost' || cleanHost.endsWith('.localhost') || cleanHost.endsWith('.local') || cleanHost.endsWith('.internal')) {
    throw new Error('拒绝访问本地或内网域名。');
  }
  if (isIP(cleanHost) !== 0) {
    if (!isPublicIp(cleanHost)) throw new Error('拒绝访问非公网 IP 地址。');
    return { address: cleanHost, family: isIP(cleanHost) };
  }
  const records = await dnsLookup(cleanHost, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`无法解析域名：${cleanHost}`);
  }
  for (const rec of records) {
    if (!isPublicIp(rec.address)) {
      throw new Error('目标域名解析到非公网地址，已拒绝抓取。');
    }
  }
  return records[0];
}

function requestPinnedUrl(urlObj, pinned, maxBytes, timeoutMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('图标抓取已取消'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const cleanup = () => {
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error('图标抓取已取消');
      if (req) req.destroy(err);
      finishReject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const transport = urlObj.protocol === 'https:' ? https : http;
    const cleanHost = urlObj.hostname.replace(/^\[|\]$/gu, '');
    req = transport.request(
      {
        protocol: urlObj.protocol,
        hostname: pinned.address,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'GET',
        servername: isIP(cleanHost) === 0 ? cleanHost : undefined,
        headers: {
          host: urlObj.host,
          'user-agent': 'dsh-fofatoto/1.0',
          'accept-encoding': 'identity',
          accept: '*/*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          finishResolve({ redirect: res.headers.location, status });
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('error', finishReject);
        res.on('close', () => {
          if (!res.complete) finishReject(new Error('响应连接提前中断'));
        });
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error(`响应体超过限制（>${maxBytes} bytes）`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finishResolve({
            status,
            contentType: String(res.headers['content-type'] || '').toLowerCase(),
            body: Buffer.concat(chunks),
            finalUrl: urlObj.toString(),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('抓取图标超时')));
    req.on('error', finishReject);
    req.end();
  });
}

async function fetchSafeUrl(startUrl, maxBytes, timeoutMs, dnsLookup, httpFetcher, signal) {
  let current = new URL(startUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('图标抓取已取消');
    }
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error('仅支持 http/https 协议抓取图标。');
    }
    const pinned = await resolvePinnedPublicAddress(current.hostname, dnsLookup);
    const res = await httpFetcher(current, pinned, maxBytes, timeoutMs, signal);
    if (res.redirect) {
      current = new URL(res.redirect, current);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res;
  }
  throw new Error('重定向次数过多。');
}

/** Extract highest-priority `<link rel=...icon... href=...>` from HTML. */
export function extractFaviconHref(html) {
  const links = [...String(html || '').matchAll(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])+)>/giu)];
  let bestHref = '';
  let bestRank = Infinity;
  for (const match of links) {
    const attrs = match[1];
    let relValue;
    let hrefValue;
    const attrPattern = /\b([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
    for (const attrMatch of attrs.matchAll(attrPattern)) {
      const name = attrMatch[1].toLowerCase();
      const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      if (name === 'rel' && relValue === undefined) relValue = val;
      else if (name === 'href' && hrefValue === undefined) hrefValue = val;
    }
    if (relValue === undefined || hrefValue === undefined) continue;
    const rel = relValue.toLowerCase().split(/\s+/u);
    const rawHref = hrefValue.trim();
    const href = rawHref
      .replace(/&amp;/giu, '&')
      .replace(/&#38;/giu, '&')
      .replace(/&#x0*26;/giu, '&');
    if (!href) continue;
    let rank = Infinity;
    if (rel.includes('icon')) rank = rel.includes('shortcut') ? 0 : 1;
    else if (rel.includes('apple-touch-icon-precomposed')) rank = 2;
    else if (rel.includes('apple-touch-icon')) rank = 3;
    if (rank < bestRank) {
      bestRank = rank;
      bestHref = href;
    }
  }
  return bestHref;
}

function decodeDataUri(uri) {
  const match = /^data:([^,]*),(.*)$/su.exec(uri);
  if (!match) throw new Error('无效的 data URI 图标');
  const parts = match[1].split(';').map((part) => part.trim().toLowerCase());
  const isBase64 = parts.slice(1).includes('base64');
  const payload = match[2];
  if (payload.length > MAX_ICON_BYTES * 3) throw new Error('图标超过大小限制');
  let buf;
  if (isBase64) {
    buf = Buffer.from(payload, 'base64');
  } else {
    let decoded = payload;
    try {
      decoded = decodeURIComponent(payload);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
    buf = Buffer.from(decoded, 'utf8');
  }
  if (buf.length > MAX_ICON_BYTES) throw new Error('图标超过大小限制');
  return buf;
}

function assertIconBody(body, contentType = '') {
  const mime = contentType.toLowerCase().split(';', 1)[0].trim();
  if (
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    /^\s*(?:<!doctype\s+html\b|<html\b)/iu.test(body.subarray(0, 512).toString('utf8'))
  ) {
    throw new Error('图标地址返回了网页或 JSON，无法计算图标指纹。');
  }
  if (body.length === 0) throw new Error('图标内容为空。');
}

function looksLikeNetworkTarget(clean) {
  if (/^https?:\/\//iu.test(clean)) return true;
  if (clean.includes('\\') || clean.startsWith('.') || clean.startsWith('/')) return false;
  const hostAndPort = clean.split('/')[0];
  if (isIP(hostAndPort) !== 0) return true;
  let hostPart = hostAndPort;
  if (hostPart.startsWith('[')) {
    const close = hostPart.indexOf(']');
    hostPart = close > 0 ? hostPart.slice(1, close) : hostPart;
  } else {
    const colon = hostPart.lastIndexOf(':');
    if (colon > 0 && /^\d+$/u.test(hostPart.slice(colon + 1))) {
      hostPart = hostPart.slice(0, colon);
    }
  }
  if (isIP(hostPart) !== 0) return true;
  const lowered = hostPart.replace(/\.+$/u, '').toLowerCase();
  if (
    lowered === 'localhost' ||
    lowered.endsWith('.localhost') ||
    lowered.endsWith('.local') ||
    lowered.endsWith('.internal')
  ) {
    return true;
  }
  return /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:\/.*)?$/iu.test(clean);
}

/**
 * Resolve an icon target (hash integer, local file path, or http(s) URL)
 * into `{ iconHash, md5, query, sourceType, sourceUrl, bytes }`.
 */
export async function resolveIcon({
  target,
  extra = '',
  baseDir = '',
  signal,
  timeoutMs = 15000,
  dnsLookup = dns.lookup,
  httpFetcher = requestPinnedUrl,
} = {}) {
  const clean = String(target || '').trim();
  if (clean === '') throw new Error('请提供网站 URL、本地图标文件路径或已知 icon_hash。');

  // 1. Direct integer hash
  if (/^-?\d+$/u.test(clean)) {
    return {
      iconHash: clean,
      md5: '',
      bytes: 0,
      sourceType: 'hash',
      source: clean,
      query: buildIconQuery(clean, extra),
    };
  }

  // 2. Check existing local path (resolved against session baseDir) before network heuristic
  const isExplicitHttp = /^https?:\/\//iu.test(clean);
  const candidatePath = !isExplicitHttp && baseDir && !isAbsolute(clean) ? resolvePath(baseDir, clean) : clean;
  if (!isExplicitHttp) {
    let st = null;
    try {
      st = await stat(candidatePath);
    } catch {
      st = null;
    }
    if (st?.isDirectory()) {
      throw new Error(`目标 "${clean}" 是目录而非图标文件，请指定具体的图标文件路径。`);
    }
    if (st?.isFile()) {
      if (st.size > MAX_ICON_BYTES) throw new Error('本地图标文件超过 5MB 上限。');
      const buf = await readFile(candidatePath);
      if (buf.length > MAX_ICON_BYTES) throw new Error('本地图标文件超过 5MB 上限。');
      const hashed = computeIconHash(buf);
      return {
        ...hashed,
        sourceType: 'file',
        source: candidatePath,
        query: buildIconQuery(hashed.iconHash, extra),
      };
    }
  }

  // 3. HTTP(S) URL, bare domain, bare IP literal, or localhost
  if (looksLikeNetworkTarget(clean)) {
    const hostForUrl = isIP(clean) === 6 ? `[${clean}]` : clean;
    const candidates = isExplicitHttp ? [clean] : [`https://${hostForUrl}`, `http://${hostForUrl}`];
    let lastError = null;
    for (const candidateUrl of candidates) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('图标抓取已取消');
      }
      try {
        const res = await fetchSafeUrl(candidateUrl, MAX_HTML_BYTES, timeoutMs, dnsLookup, httpFetcher, signal);
        if (res.contentType.startsWith('image/') || /\.(?:ico|png|svg|jpg|jpeg|webp)(?:\?.*)?$/iu.test(res.finalUrl)) {
          assertIconBody(res.body, res.contentType);
          const hashed = computeIconHash(res.body);
          return {
            ...hashed,
            sourceType: 'url',
            source: res.finalUrl,
            query: buildIconQuery(hashed.iconHash, extra),
          };
        }
        const html = res.body.toString('utf8');
        const extracted = extractFaviconHref(html);
        const iconHrefs = extracted && extracted !== '/favicon.ico' ? [extracted, '/favicon.ico'] : ['/favicon.ico'];
        let iconBuffer = null;
        let iconSource = res.finalUrl;
        let iconErr = null;
        for (const href of iconHrefs) {
          try {
            let candidateBody;
            let candidateSource;
            let contentType;
            if (/^data:/iu.test(href)) {
              candidateBody = decodeDataUri(href);
              candidateSource = 'data:uri';
              contentType = href.slice(5).split(/[;,]/u, 1)[0];
            } else {
              const iconUrl = new URL(href, res.finalUrl).toString();
              const iconRes = await fetchSafeUrl(iconUrl, MAX_ICON_BYTES, timeoutMs, dnsLookup, httpFetcher, signal);
              candidateBody = iconRes.body;
              candidateSource = iconRes.finalUrl;
              contentType = iconRes.contentType;
            }
            assertIconBody(candidateBody, contentType);
            iconBuffer = candidateBody;
            iconSource = candidateSource;
            break;
          } catch (err) {
            iconErr = err;
            if (signal?.aborted) throw err;
          }
        }
        if (iconBuffer === null) throw iconErr ?? new Error('无法获取有效图标');
        const hashed = computeIconHash(iconBuffer);
        return {
          ...hashed,
          sourceType: 'url',
          source: iconSource,
          query: buildIconQuery(hashed.iconHash, extra),
        };
      } catch (err) {
        lastError = err;
        if (signal?.aborted) throw err;
      }
    }
    throw new Error(`图标抓取失败：${lastError instanceof Error ? lastError.message : '未知错误'}`);
  }

  // 4. Local file path fallback with clean error messages
  let buf;
  try {
    buf = await readFile(candidatePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`未找到本地图标文件 "${clean}"，且输入不是合法的网站 URL 或 icon_hash。`);
    }
    if (err?.code === 'EISDIR') {
      throw new Error(`目标 "${clean}" 是目录而非图标文件。`);
    }
    throw err;
  }
  if (buf.length > MAX_ICON_BYTES) throw new Error('本地图标文件超过 5MB 上限。');
  const hashed = computeIconHash(buf);
  return {
    ...hashed,
    sourceType: 'file',
    source: candidatePath,
    query: buildIconQuery(hashed.iconHash, extra),
  };
}
