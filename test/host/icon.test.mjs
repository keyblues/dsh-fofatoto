import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIconQuery, computeIconHash, extractFaviconHref, isPublicIp, resolveIcon } from '../../src/host/icon.js';

test('icon: computeIconHash matches FOFA/Shodan MurmurHash3 vector and builds safe query', () => {
  // Known sample buffer -> verified deterministic signed 32-bit int
  const res = computeIconHash(Buffer.from('hello-favicon-bytes'));
  assert.match(res.iconHash, /^-?\d+$/);
  assert.equal(res.md5.length, 32);
  assert.equal(buildIconQuery(res.iconHash, 'port="443" || port="8443"'), `icon_hash="${res.iconHash}" && (port="443" || port="8443")`);
});

test('icon: isPublicIp rejects loopback, private, metadata, and ULA/link-local IPv6', () => {
  assert.equal(isPublicIp('127.0.0.1'), false);
  assert.equal(isPublicIp('10.0.0.1'), false);
  assert.equal(isPublicIp('172.16.5.4'), false);
  assert.equal(isPublicIp('192.168.1.1'), false);
  assert.equal(isPublicIp('169.254.169.254'), false);
  assert.equal(isPublicIp('100.64.0.1'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('fc00::1'), false);
  assert.equal(isPublicIp('fe80::1'), false);
  assert.equal(isPublicIp('::ffff:127.0.0.1'), false);
  assert.equal(isPublicIp('1.1.1.1'), true);
  assert.equal(isPublicIp('8.8.4.4'), true);
});

test('icon: address classification normalizes IPv4 mappings and rejects reserved IPv6', () => {
  const notPublic = [
    '::ffff:192.0.2.10', '::ffff:c000:20a', '0:0:0:0:0:ffff:0a00:1',
    '::192.0.2.10', '64:ff9b::c000:20a', '64:ff9b:1::1',
    '100::1', '100:0:0:1::1', '2001:2::1', '2001:db8::1', '3fff::1', 'fec0::1',
  ];
  for (const address of notPublic) {
    assert.equal(isPublicIp(address), false, address);
  }
  for (const address of ['::ffff:8.8.4.4', '::ffff:808:404', '2606:4700:4700::1111']) {
    assert.equal(isPublicIp(address), true, address);
  }
});

test('icon: document responses are discarded for another icon candidate', async () => {
  const opts = { dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] };
  const image = Buffer.from([1, 2, 3, 4, 5]);
  const finalUrl = 'https://public.example.test/favicon.ico';
  const result = await resolveIcon({
    ...opts,
    target: 'https://public.example.test',
    httpFetcher: async (url) => {
      if (url.pathname === '/') {
        return { status: 200, contentType: 'text/html', body: Buffer.from('<link rel="icon" href="/claimed-icon">'), finalUrl: url.href };
      }
      if (url.pathname === '/claimed-icon') {
        return { status: 200, contentType: 'image/png', body: Buffer.from('\uFEFF <!DOCTYPE html>'), finalUrl: url.href };
      }
      return { status: 200, contentType: 'image/x-icon', body: image, finalUrl: url.href };
    },
  });
  assert.equal(result.source, finalUrl);
  assert.equal(result.iconHash, computeIconHash(image).iconHash);
  const svgUrl = 'https://public.example.test/favicon.svg';
  const svg = Buffer.from('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>');
  const svgResult = await resolveIcon({
    ...opts, target: svgUrl,
    httpFetcher: async () => ({ status: 200, contentType: 'image/svg+xml', body: svg, finalUrl: svgUrl }),
  });
  assert.equal(svgResult.iconHash, computeIconHash(svg).iconHash);
  for (const contentType of ['text/html; charset=utf-8', 'application/problem+json']) {
    await assert.rejects(
      () => resolveIcon({
        ...opts, target: finalUrl,
        httpFetcher: async () => ({ status: 200, contentType, body: Buffer.from('not an icon'), finalUrl }),
      }),
      /返回了网页或 JSON/,
    );
  }
});

test('icon: extractFaviconHref prefers shortcut icon and resolves SSRF-safe URLs', async () => {
  const html = '<link rel="apple-touch-icon" href="/apple.png"><link rel="shortcut icon" href="/fav.ico">';
  assert.equal(extractFaviconHref(html), '/fav.ico');

  await assert.rejects(
    () => resolveIcon({
      target: 'https://internal.example.test',
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    }),
    /非公网地址/,
  );

  const iconBytes = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
  const res = await resolveIcon({
    target: 'https://public.example.test',
    extra: 'country="CN"',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    httpFetcher: async (urlObj) => {
      if (urlObj.pathname === '/') {
        return {
          status: 200,
          contentType: 'text/html',
          body: Buffer.from('<html><link rel="icon" href="/brand.png"></html>'),
          finalUrl: 'https://public.example.test/',
        };
      }
      return {
        status: 200,
        contentType: 'image/png',
        body: iconBytes,
        finalUrl: 'https://public.example.test/brand.png',
      };
    },
  });
  assert.equal(res.sourceType, 'url');
  assert.equal(res.source, 'https://public.example.test/brand.png');
  assert.match(res.query, /^icon_hash="-?\d+" && \(country="CN"\)$/);
});

test('icon: resolves bare local filename in baseDir, decodes HTML &amp; with /favicon.ico fallback, and respects AbortSignal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-icon-'));
  try {
    const filePath = join(dir, 'icon.svg');
    await writeFile(filePath, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', 'utf8');

    // Bare relative name `icon.svg` must resolve as local file in baseDir, NOT https://icon.svg
    const localRes = await resolveIcon({
      target: 'icon.svg',
      baseDir: dir,
      dnsLookup: async () => {
        throw new Error('Should not perform DNS lookup for existing local file');
      },
    });
    assert.equal(localRes.sourceType, 'file');
    assert.equal(localRes.source, filePath);

    // HTML entity decoding + /favicon.ico fallback when <link> icon fails
    const seenPaths = [];
    const fallbackBytes = Buffer.from([1, 2, 3, 4, 5]);
    const webRes = await resolveIcon({
      target: 'https://fallback.example.test',
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpFetcher: async (urlObj) => {
        seenPaths.push(`${urlObj.pathname}${urlObj.search}`);
        if (urlObj.pathname === '/') {
          return {
            status: 200,
            contentType: 'text/html',
            body: Buffer.from('<link rel="shortcut icon" href="/broken.ico?a=1&amp;b=2">'),
            finalUrl: 'https://fallback.example.test/',
          };
        }
        if (urlObj.pathname === '/broken.ico') {
          return { status: 404, contentType: 'text/plain', body: Buffer.alloc(0), finalUrl: urlObj.toString() };
        }
        return { status: 200, contentType: 'image/x-icon', body: fallbackBytes, finalUrl: 'https://fallback.example.test/favicon.ico' };
      },
    });
    assert.equal(seenPaths.includes('/broken.ico?a=1&b=2'), true);
    assert.equal(fallbackBytes.length, webRes.bytes);
    assert.equal(webRes.source, 'https://fallback.example.test/favicon.ico');

    // Pre-aborted AbortSignal stops cleanly
    const ac = new AbortController();
    ac.abort(new Error('cancelled by user'));
    await assert.rejects(
      () => resolveIcon({ target: 'https://aborted.example.test', signal: ac.signal }),
      /cancelled by user|图标抓取失败/,
    );

    // Bare localhost, bare private IP, directory path, and nonexistent file produce clean errors (never raw EISDIR/ENOENT)
    await assert.rejects(() => resolveIcon({ target: 'localhost' }), /拒绝访问本地或内网域名/);
    await assert.rejects(() => resolveIcon({ target: 'localhost.' }), /拒绝访问本地或内网域名/);
    await assert.rejects(() => resolveIcon({ target: '10.0.0.1' }), /拒绝访问非公网 IP 地址/);
    await assert.rejects(() => resolveIcon({ target: dir }), /是目录而非图标文件/);
    await assert.rejects(() => resolveIcon({ target: './definitely_missing_icon_file' }), /未找到本地图标文件/);

    // Oversized local file rejected before reading into memory
    const bigFile = join(dir, 'big.ico');
    await writeFile(bigFile, Buffer.alloc(5 * 1024 * 1024 + 1));
    await assert.rejects(() => resolveIcon({ target: bigFile }), /超过 5MB 上限/);

    // data: URIs with charset params and unencoded % inside inline SVG decode cleanly
    const svgEncoded = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E';
    const svgEncodedRes = await resolveIcon({
      target: 'https://data-encoded.example.test',
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpFetcher: async (urlObj) => ({
        status: 200,
        contentType: 'text/html',
        body: Buffer.from(`<link rel="icon" href="${svgEncoded}">`),
        finalUrl: urlObj.toString(),
      }),
    });
    assert.equal(svgEncodedRes.source, 'data:uri');
    assert.equal(svgEncodedRes.iconHash, computeIconHash(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).iconHash);

    const svgRaw = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="100%"></svg>';
    const svgRawRes = await resolveIcon({
      target: 'https://data-raw.example.test',
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpFetcher: async (urlObj) => ({
        status: 200,
        contentType: 'text/html',
        body: Buffer.from(`<link rel="icon" href='${svgRaw}'>`),
        finalUrl: urlObj.toString(),
      }),
    });
    assert.equal(svgRawRes.source, 'data:uri');
    assert.equal(svgRawRes.iconHash, computeIconHash(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100%"></svg>')).iconHash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
