import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CapabilityUnsupportedError, createFofaClient, FofaApiError, retrySleepSeconds } from '../../src/host/fofa-client.js';

const BASE_POLICY = {
  timeoutMs: 5000,
  retries: 1,
  cacheTtlSeconds: 120,
  allowFullHistory: false,
  allowHighTierFields: false,
};

test('0-F-point invariants: searchPage hard-locks page=1, never calls search/next, and clamps heavy fields', async () => {
  const seenUrls = [];
  const client = createFofaClient({
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(
        JSON.stringify({
          error: false,
          size: 2,
          consumed_fpoint: 0,
          required_fpoints: 0,
          results: [['a.example.com', '1.2.3.4', '443', 'cert-blob']],
        }),
        { status: 200 },
      );
    },
  });

  const profile = { id: 'default', name: 'official', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
  const res = await client.searchPage({
    profile,
    key: 'test-key-123456',
    policy: BASE_POLICY,
    query: 'domain="example.com"',
    size: 9000,
    fields: 'host,ip,port,cert',
  });

  assert.equal(seenUrls.length, 1);
  const parsed = new URL(seenUrls[0]);
  assert.equal(parsed.pathname, '/api/v1/search/all');
  assert.equal(parsed.searchParams.get('page'), '1');
  assert.equal(parsed.searchParams.get('size'), '2000'); // Clamped for cert!
  assert.equal(res.fpointTripped, false);
  assert.equal(res.costReceipt.reportedConsumedFpoint, 0);

  // Second identical call hits TTL cache with 0 additional HTTP requests!
  const cachedRes = await client.searchPage({
    profile,
    key: 'test-key-123456',
    policy: BASE_POLICY,
    query: 'domain="example.com"',
    size: 9000,
    fields: 'host,ip,port,cert',
  });
  assert.equal(cachedRes.cached, true);
  assert.equal(seenUrls.length, 1);
});

test('fofa-client: charged errors are surfaced without a retry or capability downgrade', async () => {
  for (const status of [200, 429, 404]) {
    let count = 0;
    const client = createFofaClient({
      fetchImpl: async () => {
        count += 1;
        return Response.json(
          { error: true, errmsg: 'try again', consumed_fpoint: '3' },
          { status, headers: { 'retry-after': '1' } },
        );
      },
    });
    const request = {
      profile: { id: 'relay', baseUrl: 'https://relay.example.test', capabilities: { stats: 'auto' } },
      policy: { ...BASE_POLICY, retries: 2 }, key: 'fixture-key', query: 'title="fixture"', fields: 'port',
    };
    const execute = status === 404 ? client.fetchStats : client.searchPage;
    await assert.rejects(() => execute(request), (error) => {
      assert.ok(error instanceof FofaApiError);
      assert.equal(error.fpointTripped, true);
      assert.equal(error.costReceipt.reportedConsumedFpoint, 3);
      assert.equal(error.costReceipt.requests, 1);
      return true;
    });
    assert.equal(count, 1);
  }
});

test('fofa-client: cache distinguishes local projections and reports no new requests', async () => {
  const upstreamFields = [];
  const client = createFofaClient({
    fetchImpl: async (request) => {
      const url = new URL(request);
      upstreamFields.push(url.searchParams.get('fields'));
      return Response.json({
        size: 1, results: [['www.example.test', '192.0.2.33', 443, 'https']], consumed_fpoint: 0,
      });
    },
  });
  const common = { profile: { baseUrl: 'https://relay.example.test' }, key: 'fixture-key', policy: BASE_POLICY, query: 'title="fixture"' };
  await client.searchPage({ ...common, fields: 'host,ip,port,protocol' });
  const synthesized = await client.searchPage({ ...common, fields: 'url' });
  const cached = await client.searchPage({ ...common, fields: 'url' });
  assert.equal(synthesized.cached, false);
  assert.equal(cached.cached, true);
  assert.equal(cached.rows[0].url, 'https://www.example.test');
  assert.equal(cached.attempts, 0);
  assert.equal(cached.costReceipt.requests, 0);
  assert.equal(cached.costReceipt.recordsFetched, 0);
  assert.equal(cached.costReceipt.recordsReturned, 1);
  assert.deepEqual(upstreamFields, ['host,ip,port,protocol', 'host,ip,port,protocol']);
});

test('capability gate: official vip_level=22 allows host but blocks stats without network call', async () => {
  const seenPaths = [];
  const client = createFofaClient({
    fetchImpl: async (url) => {
      const p = new URL(String(url)).pathname;
      seenPaths.push(p);
      if (p === '/api/v1/info/my') {
        return new Response(JSON.stringify({ error: false, isvip: true, vip_level: 22 }), { status: 200 });
      }
      if (p.startsWith('/api/v1/host/')) {
        return new Response(
          JSON.stringify({ error: false, host: '1.1.1.1', ip: '1.1.1.1', port: [80, 443], consumed_fpoint: 0 }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected path: ${p}`);
    },
  });

  const profile = { id: 'edu', name: 'Edu', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
  const hostRes = await client.fetchHost({
    profile,
    key: 'test-key-123456',
    policy: BASE_POLICY,
    host: '1.1.1.1',
  });
  assert.deepEqual(hostRes.ports, [80, 443]);

  await assert.rejects(
    () => client.fetchStats({ profile, key: 'test-key-123456', policy: BASE_POLICY, query: 'ip="1.1.1.1"', fields: 'port' }),
    (err) => err instanceof CapabilityUnsupportedError && err.capability === 'stats',
  );
  // /api/v1/search/stats must NEVER have been sent!
  assert.equal(seenPaths.includes('/api/v1/search/stats'), false);
});

test('capability gate: relay auto-mode allows working host/stats and caches 404 unsupported relays', async () => {
  // Relay 1: returns 404 on stats -> caches unsupported, second call does not hit network
  let statsCalls404 = 0;
  const client404 = createFofaClient({
    fetchImpl: async () => {
      statsCalls404 += 1;
      return new Response(JSON.stringify({ error: true, code: 'not_found', errmsg: '请求的接口路径不存在' }), { status: 404 });
    },
  });
  const relay404 = { id: 'r1', name: 'R1', baseUrl: 'https://relay-no-stats.test', capabilities: { host: 'auto', stats: 'auto' } };
  await assert.rejects(
    () => client404.fetchStats({ profile: relay404, key: 'test-key-1', policy: BASE_POLICY, query: 'port=80', fields: 'port' }),
    CapabilityUnsupportedError,
  );
  await assert.rejects(
    () => client404.fetchStats({ profile: relay404, key: 'test-key-1', policy: BASE_POLICY, query: 'port=443', fields: 'port' }),
    CapabilityUnsupportedError,
  );
  assert.equal(statsCalls404, 1);

  // Relay 2: supports host & stats -> succeeds normally!
  const clientOk = createFofaClient({
    fetchImpl: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p.startsWith('/api/v1/host/')) {
        return new Response(JSON.stringify({ error: false, host: '8.8.8.8', ip: '8.8.8.8', port: [53] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: false, size: 12, distinct: { ip: 4 }, aggs: { port: [{ name: '443', count: 8 }] } }), { status: 200 });
    },
  });
  const relayOk = { id: 'r2', name: 'R2', baseUrl: 'https://relay-full.test', capabilities: { host: 'auto', stats: 'auto' } };
  const h = await clientOk.fetchHost({ profile: relayOk, key: 'test-key-2', policy: BASE_POLICY, host: '8.8.8.8' });
  const s = await clientOk.fetchStats({ profile: relayOk, key: 'test-key-2', policy: BASE_POLICY, query: 'ip="8.8.8.8"', fields: 'port' });
  assert.deepEqual(h.ports, [53]);
  assert.equal(s.total, 12);
  // Missing consumed_fpoint stays null honestly (never fabricated as 0)
  assert.equal(s.costReceipt.reportedConsumedFpoint, null);
  assert.equal(s.costReceipt.chargeSource, 'not_reported');
});

test('runtime F-point Tripwire flags consumed_fpoint > 0 without caching', async () => {
  let calls = 0;
  const client = createFofaClient({
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: false, size: 1, consumed_fpoint: 2, results: [['h', '1.1.1.1', '80']] }), { status: 200 });
    },
  });
  const profile = { id: 'default', name: 'official', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
  const res = await client.searchPage({ profile, key: 'test-key-123', policy: BASE_POLICY, query: 'ip="1.1.1.1"', size: 10, fields: 'host,ip,port' });
  assert.equal(res.fpointTripped, true);
  assert.equal(res.costReceipt.reportedConsumedFpoint, 2);

  // Must not cache tripped responses
  await client.searchPage({ profile, key: 'test-key-123', policy: BASE_POLICY, query: 'ip="1.1.1.1"', size: 10, fields: 'host,ip,port' });
  assert.equal(calls, 2);
});

test('fofa-client: Retry-After header drives retrySleepSeconds and fetchJson retry', async () => {
  const errFromHeader = new FofaApiError('HTTP 429', { httpStatus: 429, retryAfterSeconds: 4 });
  assert.equal(retrySleepSeconds(errFromHeader, 1), 4);

  let attempts = 0;
  const client = createFofaClient({
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: true, errmsg: 'too many requests' }), {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }
      return new Response(JSON.stringify({ error: false, size: 1, consumed_fpoint: 0, results: [['a.com', '1.1.1.1', '80']] }), { status: 200 });
    },
  });
  const profile = { id: 'default', name: 'official', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
  const res = await client.searchPage({
    profile,
    key: 'test-key-123',
    policy: { ...BASE_POLICY, retries: 2 },
    query: 'ip="1.1.1.1"',
    size: 5,
    fields: 'host,ip,port',
  });
  assert.equal(res.attempts, 2);
});

test('fofa-client: fetchHost sanitizes dirty array elements and respects dynamic rate intervals', async () => {
  const timestamps = [];
  const client = createFofaClient({
    fetchImpl: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === '/api/v1/info/my') {
        if (String(url).includes('relay-rated')) {
          return new Response(JSON.stringify({ error: false, isvip: true, ratePerMinute: 30, source: 'platform' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: false, isvip: true, vip_level: 5 }), { status: 200 });
      }
      if (p.startsWith('/api/v1/host/')) {
        return new Response(
          JSON.stringify({
            error: false,
            host: '8.8.8.8',
            ip: '8.8.8.8',
            asn: 15169,
            port: ['80', 443, '443', 'bad', null],
            protocol: ['http', '', null, 'https'],
            domain: [null, 'dns.google', ''],
            product: ['CloudDNS', null],
            ports: [{ port: 443, protocol: 'https', extra: undefined }, null],
          }),
          { status: 200 },
        );
      }
      timestamps.push(Date.now());
      return new Response(JSON.stringify({ error: false, size: 1, consumed_fpoint: 0, results: [['a.com', '1.1.1.1', '80']] }), { status: 200 });
    },
  });

  const enterpriseProfile = { id: 'ent', name: 'Ent', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
  const hostOut = await client.fetchHost({ profile: enterpriseProfile, key: 'ent-key-1234', policy: BASE_POLICY, host: '8.8.8.8' });
  assert.deepEqual(hostOut.ports, [80, 443]);
  assert.deepEqual(hostOut.protocols, ['http', 'https']);
  assert.deepEqual(hostOut.domains, ['dns.google']);
  assert.deepEqual(hostOut.products, ['CloudDNS']);
  assert.equal(Object.hasOwn(hostOut.portDetails[0], 'extra'), false);

  // Cached Enterprise vip_level=5 runs searchPage at 5 req/s (200ms) instead of 1000ms
  await client.searchPage({ profile: enterpriseProfile, key: 'ent-key-1234', policy: BASE_POLICY, query: 'port=80', size: 1, fields: 'host,ip,port', skipCache: true });
  await client.searchPage({ profile: enterpriseProfile, key: 'ent-key-1234', policy: BASE_POLICY, query: 'port=443', size: 1, fields: 'host,ip,port', skipCache: true });
  assert.equal(timestamps.length, 2);
  assert.ok(timestamps[1] - timestamps[0] < 850, `Expected Enterprise 5rps interval (<850ms), got ${timestamps[1] - timestamps[0]}ms`);

  const relayProfile = { id: 'relay-rated', name: 'RelayRated', baseUrl: 'https://relay-rated.example.test', capabilities: { host: 'auto', stats: 'auto' } };
  await client.getAccount({ profile: relayProfile, key: 'relay-rated-key', policy: BASE_POLICY });
  assert.equal(client.getRecommendedIntervalMs({ profile: relayProfile, key: 'relay-rated-key' }), 2000);
});

test('fofa-client: fetchHost rejects traversal/injection targets and retry receipts count attempts; string ratePerMinute works', async () => {
  const client = createFofaClient({
    fetchImpl: async () => Response.json({ error: false, valid: true, ratePerMinute: '30', source: 'platform' }),
  });
  const relayProfile = { id: 'r-str', name: 'RelayStr', baseUrl: 'https://relay-str.example.test', capabilities: { host: 'auto', stats: 'auto' } };
  for (const badHost of ['', '.', '..', 'a" || ip="1.1.1.1', '[not-ipv6]']) {
    await assert.rejects(
      () => client.fetchHost({ profile: relayProfile, key: 'k-1234', policy: BASE_POLICY, host: badHost }),
      /合法的 IP 或域名/u,
    );
  }
  await client.getAccount({ profile: relayProfile, key: 'k-1234', policy: BASE_POLICY });
  assert.equal(client.getRecommendedIntervalMs({ profile: relayProfile, key: 'k-1234' }), 2000);

  let statsAttempts = 0;
  let hostAttempts = 0;
  const retryClient = createFofaClient({
    fetchImpl: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === '/api/v1/search/stats') {
        statsAttempts += 1;
        if (statsAttempts === 1) {
          return Response.json({ error: true, errmsg: 'too many requests' }, { status: 429, headers: { 'retry-after': '1' } });
        }
        return Response.json({ error: false, size: 1, consumed_fpoint: 0, distinct: {}, aggs: {} });
      }
      hostAttempts += 1;
      if (hostAttempts === 1) {
        return Response.json({ error: true, errmsg: 'too many requests' }, { status: 429, headers: { 'retry-after': '1' } });
      }
      return Response.json({ error: false, host: '1.1.1.1', ip: '1.1.1.1', port: [80], consumed_fpoint: 0 });
    },
  });
  const stats = await retryClient.fetchStats({
    profile: relayProfile,
    key: 'k-retry',
    policy: { ...BASE_POLICY, retries: 2 },
    query: 'port=80',
    fields: 'port',
  });
  const host = await retryClient.fetchHost({
    profile: relayProfile,
    key: 'k-retry',
    policy: { ...BASE_POLICY, retries: 2 },
    host: '[2001:db8::1]',
  });
  assert.equal(stats.costReceipt.requests, 2);
  assert.equal(host.costReceipt.requests, 2);
});
