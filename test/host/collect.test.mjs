import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { listDatasets, resumeCollect, startCollect, transformDataset } from '../../src/host/collect/engine.js';
import { appendSeenKeys, jobSeenPath } from '../../src/host/collect/checkpoint.js';
import { createConfigStore } from '../../src/host/config.js';
import { createFofaClient } from '../../src/host/fofa-client.js';
import { createCollectTool } from '../../src/host/tools/collect.js';

function makeTestCtx(dir) {
  return {
    get(name) {
      if (name === 'workingDirectory') return { defaultDirectory: dir };
      return undefined;
    },
  };
}

const POLICY = {
  defaultPreset: 'minimal',
  defaultFields: 'host,ip,port,protocol,title',
  outputDir: '',
  maxCollectRows: 50000,
  maxCollectSeconds: 60,
  rateLimitSeconds: 0,
  timeoutMs: 5000,
  retries: 1,
  cacheTtlSeconds: 0,
  allowFullHistory: false,
  allowHighTierFields: false,
};

const PROFILE = {
  id: 'relay',
  name: 'Relay',
  baseUrl: 'https://relay.example.test',
  capabilities: { host: 'auto', stats: 'auto' },
};

const QUERY = 'title="fixture"';
const FIXTURE_ROWS = [
  { ip: '192.0.2.1', title: '第一条', host: 'one.example.test', port: 443, protocol: 'https', body: 'first', lastupdatetime: '2026-01-01 12:00:02' },
  { ip: '192.0.2.2', title: '第二条', host: 'two.example.test', port: 80, protocol: 'http', body: 'second', lastupdatetime: '2026-01-01 12:00:01' },
];

async function localCollection(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fft-collect-regression-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { ctx: makeTestCtx(dir), profile: PROFILE, key: 'fixture-key', policy: POLICY };
}

function fixturePage({ query, size }, rows = FIXTURE_ROWS) {
  const before = /before="([^"]+)"/u.exec(query)?.[1];
  const matching = before ? rows.filter((row) => row.lastupdatetime < before) : rows;
  return {
    rows: matching.slice(0, size).map((row) => ({ ...row })),
    total: matching.length,
    size,
    attempts: 1,
    costReceipt: { reportedConsumedFpoint: 0 },
    fpointTripped: false,
  };
}

test('collect: charged empty pages and errors stop the batch and retain a retryable checkpoint', async (t) => {
  const opts = await localCollection(t);
  for (const status of [200, 429]) {
    const queries = [];
    const client = createFofaClient({
      fetchImpl: async (url) => {
        queries.push(new URL(url).pathname);
        return Response.json({ size: 0, results: [], consumed_fpoint: 3 }, { status });
      },
    });
    const result = await startCollect({
      ...opts, client, policy: { ...POLICY, retries: 2 },
      args: { queries: [QUERY, 'title="other fixture"'], fields: 'ip', limit: 5 },
    });
    assert.deepEqual(queries, ['/api/v1/search/all']);
    assert.equal(result.written, 0);
    assert.equal(result.reportedConsumedFpoint, 3);
    assert.equal(result.fpointTripped, true);
    assert.equal(result.stoppedReason, 'fpoint-guard');
    assert.equal(result.resumable, true);
  }
});

test('collect: resume revalidates both exported columns and hidden dedup fields', async (t) => {
  const opts = await localCollection(t);
  let calls = 0;
  const client = { searchPage: async (args) => { calls += 1; return fixturePage(args); } };
  for (const args of [{ fields: 'body' }, { fields: 'host', dedupBy: 'body' }]) {
    const start = await startCollect({
      ...opts, client, policy: { ...POLICY, allowHighTierFields: true }, args: { ...args, query: QUERY, limit: 1 },
    });
    await assert.rejects(
      () => resumeCollect({ ...opts, client, args: { jobId: start.jobId } }),
      /续拉的 (fields|dedupBy).*不允许.*body/u,
    );
  }
  assert.equal(calls, 2, 'rejected resumes never contact search');
});

test('collect: resume revalidates the current official membership', async (t) => {
  const opts = await localCollection(t);
  const profile = { id: 'official', baseUrl: 'https://fofa.info' };
  let vipLevel = 2;
  let calls = 0;
  const client = {
    getAccount: async () => ({ account: { valid: true, vipLevel } }),
    searchPage: async (args) => { calls += 1; return fixturePage(args); },
  };
  const started = await startCollect({ ...opts, client, profile, args: { query: QUERY, fields: 'product', limit: 1 } });
  vipLevel = 1;
  await assert.rejects(
    () => resumeCollect({ ...opts, client, profile, args: { jobId: started.jobId } }),
    /会员等级不允许的字段：product/u,
  );
  assert.equal(calls, 1);
});

test('collect: resume binds the saved profile even when the active profile changes', async (t) => {
  const opts = await localCollection(t);
  const beta = { id: 'beta', name: 'Beta', baseUrl: 'https://beta.example.test', apiKey: 'fixture-beta-key' };
  const original = { ...PROFILE, apiKey: 'fixture-relay-key' };
  const store = createConfigStore(opts.ctx, { profiles: [original, beta], policy: POLICY });
  const calls = [];
  const client = { searchPage: async (args) => { calls.push(args.profile.id); return fixturePage(args); } };
  const tool = createCollectTool({ ctx: opts.ctx, store, client });
  const started = await tool.execute({ query: QUERY, fields: 'ip', limit: 1 });
  const resume = { action: 'resume', jobId: started.jobId };
  await store.update((draft) => ({ ...draft, activeProfile: beta.id }), { persist: false });
  await assert.rejects(() => tool.execute({ ...resume, profile: 'Beta' }), /原配置源 "relay"/u);
  await store.update((draft) => ({ ...draft, profiles: [beta] }), { persist: false });
  await assert.rejects(() => tool.execute(resume), /原配置源 "relay" 已不存在/u);
  await store.update((draft) => ({ ...draft, profiles: [original, beta] }), { persist: false });
  const resumed = await tool.execute({ ...resume, limit: 2 });
  assert.equal(resumed.profile.id, PROFILE.id);
  assert.equal(resumed.written, 2);
  assert.deepEqual(calls, [PROFILE.id, PROFILE.id]);
});

test('collect: simultaneous starts and transforms claim different output paths', async (t) => {
  const opts = await localCollection(t);
  const client = {
    searchPage: async (args) => fixturePage(args, [args.query === QUERY ? FIXTURE_ROWS[0] : FIXTURE_ROWS[1]]),
  };
  const results = await Promise.all([QUERY, 'title="second fixture"'].map((query) => startCollect({
    ...opts, client, args: { query, fields: 'ip', limit: 3, fileName: 'same' },
  })));
  assert.notEqual(results[0].path, results[1].path);
  assert.deepEqual(await Promise.all(results.map(async (result) => JSON.parse(await readFile(result.path, 'utf8')).ip)), ['192.0.2.1', '192.0.2.2']);
  const transforms = await Promise.all(results.map((result) => transformDataset({
    ...opts, args: { jobId: result.jobId, fields: 'ip', format: 'txt', fileName: 'same' },
  })));
  assert.notEqual(transforms[0].path, transforms[1].path);
  assert.deepEqual(await Promise.all(transforms.map(async (result) => (await readFile(result.path, 'utf8')).trim())), ['192.0.2.1', '192.0.2.2']);
});

test('collect: resume reconciles complete and interrupted batches with hidden keys', async (t) => {
  const opts = await localCollection(t);
  const client = { searchPage: async (args) => fixturePage(args) };
  const tail = Buffer.from(JSON.stringify({ title: FIXTURE_ROWS[1].title }) + '\n');
  for (const bytes of [0, 12, tail.length]) {
    const start = await startCollect({
      ...opts, client, args: { query: QUERY, fields: 'title', dedupBy: 'ip', limit: 1 },
    });
    const startByte = (await stat(start.path)).size;
    await appendSeenKeys(dirname(start.path), start.jobId, {
      start: startByte, end: startByte + tail.length, count: 1, written: 2,
      queryIndex: 0, queryWritten: 2, keys: [FIXTURE_ROWS[1].ip],
    });
    await appendFile(start.path, tail.subarray(0, bytes));
    const resumed = await resumeCollect({ ...opts, client, args: { jobId: start.jobId, limit: 3 } });
    assert.equal(resumed.written, 2);
    assert.equal(resumed.newRows, bytes === tail.length ? 0 : 1);
    const titles = (await readFile(start.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).title);
    assert.deepEqual(titles, FIXTURE_ROWS.map((row) => row.title));
  }
});

test('collect: resume reconciles legacy visible keys and refuses a missing output file', async (t) => {
  const opts = await localCollection(t);
  const client = { searchPage: async (args) => fixturePage(args) };
  const args = { query: QUERY, fields: 'ip', limit: 1 };
  const legacy = await startCollect({ ...opts, client, args });
  await writeFile(jobSeenPath(dirname(legacy.path), legacy.jobId), JSON.stringify(FIXTURE_ROWS[0].ip) + '\n');
  await appendFile(legacy.path, JSON.stringify({ ip: FIXTURE_ROWS[1].ip }) + '\n');
  const resumed = await resumeCollect({ ...opts, client, args: { jobId: legacy.jobId, limit: 3 } });
  assert.equal(resumed.written, 2);
  assert.equal(resumed.newRows, 0);
  assert.equal((await readFile(legacy.path, 'utf8')).trim().split('\n').length, 2);
  assert.ok((await readFile(jobSeenPath(dirname(legacy.path), legacy.jobId), 'utf8')).includes(JSON.stringify(FIXTURE_ROWS[1].ip)));

  const missing = await startCollect({ ...opts, client, args: { ...args, format: 'csv' } });
  await unlink(missing.path);
  await assert.rejects(() => resumeCollect({ ...opts, client, args: { jobId: missing.jobId } }), /原输出文件不存在/u);
  await assert.rejects(stat(missing.path), { code: 'ENOENT' });
});

test('collect: a failed first batch of the final query can be retried without a cursor', async (t) => {
  const opts = await localCollection(t);
  const lastQuery = 'title="last fixture"';
  let failOnce = true;
  const client = {
    searchPage: async (args) => {
      if (args.query === lastQuery && failOnce) {
        failOnce = false;
        throw new Error('simulated upstream failure');
      }
      return fixturePage(args, [args.query === QUERY ? FIXTURE_ROWS[0] : FIXTURE_ROWS[1]]);
    },
  };
  const started = await startCollect({
    ...opts, client, args: { queries: [QUERY, lastQuery], fields: 'ip', limit: 5 },
  });
  assert.equal(started.stoppedReason, 'upstream-error');
  assert.equal(started.nextBefore, null);
  assert.equal(started.resumable, true);
  const resumed = await resumeCollect({ ...opts, client, args: { jobId: started.jobId } });
  assert.equal(resumed.newRows, 1);
  assert.equal(resumed.written, 2);
});

test('collect: a timed-out first page is retryable without a cursor', async (t) => {
  const opts = await localCollection(t);
  const client = {
    searchPage: ({ signal }) => new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };
  const started = await startCollect({
    ...opts, client, policy: { ...POLICY, maxCollectSeconds: 0.02 }, args: { query: QUERY, fields: 'ip', limit: 5 },
  });
  assert.equal(started.stoppedReason, 'time-budget');
  assert.equal(started.resumable, true);
  const resumed = await resumeCollect({
    ...opts, client: { searchPage: async (args) => fixturePage(args) }, args: { jobId: started.jobId },
  });
  assert.equal(resumed.written, 2);
});

test('collect: requests honor the cached per-page export cap without dropping the later row', async (t) => {
  const opts = await localCollection(t);
  const third = { ...FIXTURE_ROWS[1], ip: '192.0.2.3', lastupdatetime: '2026-01-01 12:00:00' };
  const sizes = [];
  const client = createFofaClient({
    fetchImpl: async (request) => {
      const url = new URL(request);
      if (url.pathname === '/api/v1/info/my') return Response.json({ valid: true, maxExportRows: '2' });
      assert.equal(url.searchParams.get('page'), '1');
      const size = Number(url.searchParams.get('size'));
      const query = Buffer.from(url.searchParams.get('qbase64'), 'base64').toString('utf8');
      sizes.push(size);
      const page = fixturePage({ query, size: Math.min(size, 2) }, [...FIXTURE_ROWS, third]);
      return Response.json({ size: page.total, results: page.rows.map((row) => [row.ip, row.lastupdatetime]) });
    },
  });
  await client.getAccount(opts);
  const out = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'ip', limit: 3 } });
  assert.equal(out.written, 3);
  assert.deepEqual(sizes, [2, 2]);
});

test('collect: fill works with a positive limit and leaves the full-fill shortcut intact', async (t) => {
  const opts = await localCollection(t);
  const calls = [];
  const client = { searchPage: async (args) => { calls.push(args.size); return fixturePage(args); } };
  const result = await startCollect({
    ...opts, client, args: { query: QUERY, fields: 'ip', limit: 5, fill: 0.5 },
  });
  assert.equal(result.written, 1);
  assert.deepEqual(calls, [1, 1]);
});

test('collect: transform preserves stored URL-only rows and counts only actual duplicates', async (t) => {
  const opts = await localCollection(t);
  const client = { searchPage: async (args) => fixturePage(args) };
  const started = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'url', limit: 3 } });
  const converted = await transformDataset({
    ...opts, args: { jobId: started.jobId, format: 'txt', fields: 'url', dedupBy: 'url' },
  });
  assert.equal(await readFile(converted.path, 'utf8'), 'https://one.example.test\nhttp://two.example.test\n');
  assert.equal(converted.duplicatesSkipped, 0);

  const structured = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'ip,port', limit: 3 } });
  const filtered = await transformDataset({ ...opts, args: { jobId: structured.jobId, filter: { port: 443 } } });
  assert.equal(filtered.written, 1);
  assert.equal(filtered.duplicatesSkipped, 0);
});

test('collect: skips count probe on limit>0, wraps OR queries with (), separates dedupBy from columns, resumes with 0 duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-col-'));
  try {
    const queriesSent = [];
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        assert.equal(u.pathname, '/api/v1/search/all');
        assert.equal(u.searchParams.get('page'), '1'); // HARD LOCK!
        const q = Buffer.from(u.searchParams.get('qbase64'), 'base64').toString('utf8');
        const size = Number(u.searchParams.get('size'));
        queriesSent.push({ q, size });

        if (!q.includes('before=')) {
          // Return 2 rows sharing the SAME ip (1.1.1.1) and 1 unique row (2.2.2.2)
          return new Response(
            JSON.stringify({
              error: false,
              size: 10,
              consumed_fpoint: 0,
              results: [
                ['a.com', '80', '1.1.1.1', '2026-12-01 12:00:10'],
                ['b.com', '443', '1.1.1.1', '2026-12-01 12:00:08'],
                ['c.com', '8080', '2.2.2.2', '2026-12-01 12:00:05'],
              ],
            }),
            { status: 200 },
          );
        }
        // Resumed page includes an overlapping duplicate (2.2.2.2) + 1 brand-new IP (3.3.3.3)
        return new Response(
          JSON.stringify({
            error: false,
            size: 10,
            consumed_fpoint: 0,
            results: [
              ['c.com', '8080', '2.2.2.2', '2026-12-01 12:00:05'],
              ['d.com', '443', '3.3.3.3', '2026-12-01 12:00:01'],
            ],
          }),
          { status: 200 },
        );
      },
    });

    const ctx = makeTestCtx(dir);
    // Notice: fields="host,port", dedupBy="ip" — output MUST NOT include `ip` column, yet deduplicates by IP!
    // Use limit=2: Batch 1 requests size=2? Wait: if limit=2, requestSize=2; use limit=3 -> 1st batch (size=3) gets 3 rows (2 unique IPs) & pauses if we set limit=2?
    // With limit=4 and 3 rows returned, or limit=2? Wait: if mock returns 2 rows for size=2 (say 1.1.1.1 & 2.2.2.2) and limit=2, Batch 1 finishes in 1 call with stoppedReason='limit'!
    // To test BOTH dedupBy in Batch 1 AND 1-call stop: request limit=5 where Batch 1 returns 3 rows (2 unique + 1 dup) -> wait: if 3 < 5 it marks exhausted!
    // So test limit=2 with 3 rows returned? Better: test limit=2 (or 3) honestly: 3 rows returned on size=3 -> dedup writes 2 -> Batch 2 (size=1) or let's return 2 rows (both unique) on limit=2, and test dedupBy via Batch 1 having duplicate when limit=3!
    const started = await startCollect({
      ctx,
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: {
        action: 'start',
        query: 'domain="a.com" || domain="b.com"',
        fields: 'host,port',
        dedupBy: 'ip',
        format: 'jsonl',
        limit: 2,
      },
    });

    // No redundant size=1 count query! And dedupBy='ip' dropped duplicate b.com (1.1.1.1), keeping a.com + c.com = 2 rows in 1 call!
    assert.equal(started.apiCalls, 1);
    assert.equal(queriesSent[0].size, 2);
    assert.equal(started.written, 2);
    assert.equal(started.partial, true);
    assert.equal(started.stoppedReason, 'limit');
    assert.equal(started.nextBefore, '2026-12-01 12:00:06');

    const lines1 = (await readFile(started.path, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(Object.keys(lines1[0]), ['host', 'port']); // dedupBy didn't pollute columns!

    // Resume via jobId -> must wrap OR query in () before `&& before=...`, and drop duplicate c.com (2.2.2.2)!
    const resumed = await resumeCollect({
      ctx,
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { jobId: started.jobId, limit: 5 },
    });
    assert.match(queriesSent[1].q, /^\(domain="a\.com" \|\| domain="b\.com"\) && before="2026-12-01 12:00:06"$/);
    assert.equal(resumed.newRows, 1); // Only d.com! c.com was filtered via rebuilt .seen keys!
    assert.equal(resumed.written, 3);

    // 0-quota local transform -> filter port=443 -> export as txt!
    const transformed = await transformDataset({
      ctx,
      policy: POLICY,
      args: {
        jobId: started.jobId,
        filter: { port: 443 },
        format: 'txt',
        fields: 'host,port',
      },
    });
    assert.equal(transformed.apiCalls, 0);
    assert.equal(transformed.reportedConsumedFpoint, 0);
    assert.equal(transformed.written, 1);
    const txtContent = await readFile(transformed.path, 'utf8');
    assert.equal(txtContent.trim(), 'https://d.com');

    const list = await listDatasets({ ctx, policy: POLICY });
    assert.equal(list.jobs.length, 1);
    assert.equal(list.jobs[0].jobId, started.jobId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: F-point Tripwire halts collection immediately after first offending batch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-trip-'));
  try {
    let calls = 0;
    const client = createFofaClient({
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            error: false,
            size: 50,
            consumed_fpoint: 1,
            results: [
              ['x.com', '1.1.1.1', '80', 'http', 'X', '2026-12-01 10:00:10'],
              ['y.com', '2.2.2.2', '80', 'http', 'Y', '2026-12-01 10:00:05'],
            ],
          }),
          { status: 200 },
        );
      },
    });

    const res = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: 'port=80', limit: 20, format: 'csv' },
    });

    assert.equal(calls, 1);
    assert.equal(res.fpointTripped, true);
    assert.equal(res.stoppedReason, 'fpoint-guard');
    assert.equal(res.partial, true);
    assert.equal(res.written, 2); // Already-received rows persisted safely!
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: cursor-stalled check stops loop when lastupdatetime does not move earlier', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-stall-'));
  try {
    let calls = 0;
    const client = createFofaClient({
      fetchImpl: async () => {
        calls += 1;
        // Returns full requested size=2 with identical lastupdatetime every time
        return new Response(
          JSON.stringify({
            error: false,
            size: 100,
            consumed_fpoint: 0,
            results: [
              [`h${calls}-1.com`, `1.1.${calls}.1`, '80', 'http', 'T', '2026-12-01 10:00:10'],
              [`h${calls}-2.com`, `1.1.${calls}.2`, '80', 'http', 'T', '2026-12-01 10:00:10'],
            ],
          }),
          { status: 200 },
        );
      },
    });

    const res = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: 'port=80', limit: 2, format: 'csv' },
    });
    assert.equal(res.written, 2);

    // Even if we had limit 10 within a huge same-second cluster holding only 3 unique tuples:
    const ts = '2026-12-01 10:00:10';
    const clusterRows = Array.from({ length: 50 }, (_, i) => [
      `h${i % 3}.com`,
      `1.1.1.${i % 3}`,
      '80',
      'http',
      'T',
      ts,
    ]);
    const resStall = await startCollect({
      ctx: makeTestCtx(dir),
      client: createFofaClient({
        fetchImpl: async (url) => {
          const u = new URL(String(url));
          const reqSize = Number(u.searchParams.get('size'));
          return new Response(
            JSON.stringify({
              error: false,
              size: clusterRows.length,
              results: clusterRows.slice(0, reqSize),
            }),
            { status: 200 },
          );
        },
      }),
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: 'port=80', limit: 6, format: 'csv' },
    });
    assert.equal(resStall.written, 3);
    assert.equal(resStall.stoppedReason, 'cursor-stalled');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: official vip_level=1 omits lastupdatetime, saves page 1 cleanly, and stops with tier-limit when needing >1 page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-tier-'));
  try {
    const requestedFields = [];
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/info/my') {
          return new Response(JSON.stringify({ error: false, isvip: true, vip_level: 1 }), { status: 200 });
        }
        requestedFields.push(u.searchParams.get('fields'));
        // Return 3 rows on size=3 where 1 is duplicate -> 2 written (< limit 3), full page!
        return new Response(
          JSON.stringify({
            error: false,
            size: 50,
            consumed_fpoint: 0,
            results: [
              ['a.com', '1.1.1.1', '80'],
              ['b.com', '1.1.1.1', '80'],
              ['c.com', '2.2.2.2', '443'],
            ],
          }),
          { status: 200 },
        );
      },
    });
    const officialProfile = { id: 'off1', name: 'Personal', baseUrl: 'https://fofa.info', capabilities: { host: 'auto', stats: 'auto' } };
    const res = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: officialProfile,
      key: 'off-key-1234',
      policy: POLICY,
      args: { query: 'port=80', fields: 'host,ip,port', dedupBy: 'ip', limit: 3, format: 'jsonl' },
    });
    assert.equal(requestedFields[0].includes('lastupdatetime'), false);
    assert.equal(res.written, 2);
    assert.equal(res.partial, true);
    assert.equal(res.stoppedReason, 'tier-limit');
    assert.equal(res.resumable, false);

    await assert.rejects(
      () => resumeCollect({ ctx: makeTestCtx(dir), client, profile: officialProfile, key: 'off-key-1234', policy: POLICY, args: { jobId: res.jobId } }),
      /游标限制/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: multi-query batch with limit=0 and fill<1 tracks per-query new rows without starvation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-batch-fill-'));
  try {
    const calls = [];
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const q = Buffer.from(u.searchParams.get('qbase64'), 'base64').toString('utf8');
        const size = Number(u.searchParams.get('size'));
        const fields = u.searchParams.get('fields');
        calls.push({ q, size, fields });
        if (q.includes('a.com')) {
          if (size === 1) {
            return new Response(JSON.stringify({ error: false, size: 10, consumed_fpoint: 0, results: [['a0.com']] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              error: false,
              size: 10,
              consumed_fpoint: 0,
              results: Array.from({ length: size }, (_, i) => [`a${i}.com`, `1.1.1.${i + 1}`, '80', '2026-12-01 10:00:00']),
            }),
            { status: 200 },
          );
        }
        if (size === 1) {
          return new Response(JSON.stringify({ error: false, size: 6, consumed_fpoint: 0, results: [['b0.com']] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            error: false,
            size: 6,
            consumed_fpoint: 0,
            results: Array.from({ length: size }, (_, i) => [`b${i}.com`, `2.2.2.${i + 1}`, '443', '2026-12-01 10:00:00']),
          }),
          { status: 200 },
        );
      },
    });

    const res = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: {
        queries: ['domain="a.com"', 'domain="b.com"'],
        fields: 'host,ip,port',
        limit: 0,
        fill: 0.5,
        format: 'jsonl',
      },
    });

    // Both size=1 count probes request lightweight `host` only
    assert.equal(calls.filter((c) => c.size === 1).every((c) => c.fields === 'host'), true);
    // Query a.com (total=10 -> target 5) + Query b.com (total=6 -> target 3) = 8 total rows!
    assert.equal(res.written, 8);
    assert.equal(res.partial, false);
    assert.equal(res.stoppedReason, 'complete');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: second-precision source resumes across tied timestamps without losing or duplicating rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-p0-cluster-'));
  try {
    // Include an ordinary second-level cursor near the next hour.
    const dataset = Array.from({ length: 120 }, (_, i) => {
      const ts = i < 19 ? '2026-11-20 10:00:17' : i < 61 ? '2026-11-19 01:59:58' : '2026-11-15 19:00:17';
      return [`node-${i}.example.com`, `10.0.0.${i}`, '443', ts];
    });
    const makeStrictCursorClient = () =>
      createFofaClient({
        fetchImpl: async (url) => {
          const u = new URL(String(url));
          const q = Buffer.from(u.searchParams.get('qbase64'), 'base64').toString('utf8');
          const size = Number(u.searchParams.get('size'));
          const m = /before="([^"]+)"/u.exec(q);
          // This fixture applies a strict comparison at second precision.
          const filtered = m ? dataset.filter((row) => row[3] < m[1]) : dataset;
          return new Response(
            JSON.stringify({
              error: false,
              size: filtered.length,
              consumed_fpoint: 0,
              results: filtered.slice(0, size),
            }),
            { status: 200 },
          );
        },
      });

    const ctx = makeTestCtx(dir);
    const readJsonl = async (p) => (await readFile(p, 'utf8')).trim().split('\n').map(JSON.parse);

    // Baseline single-page export of 100 rows
    const baseline = await startCollect({
      ctx,
      client: makeStrictCursorClient(),
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: QUERY, fields: 'host,ip,port', limit: 100, format: 'jsonl' },
    });
    const expectedRows = await readJsonl(baseline.path);
    assert.equal(expectedRows.length, 100);

    // Case 1: Split inside the 42-row cluster (51 + 49) -> must match single-page identically!
    const split1 = await startCollect({
      ctx,
      client: makeStrictCursorClient(),
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: QUERY, fields: 'host,ip,port', limit: 51, format: 'jsonl' },
    });
    const split2 = await resumeCollect({
      ctx,
      client: makeStrictCursorClient(),
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { jobId: split1.jobId, limit: 49 },
    });
    assert.equal(split2.written, 100);
    assert.equal(split2.newRows, 49);
    assert.deepEqual(await readJsonl(split2.path), expectedRows);

    // Case 2: Multiple small resumes stepping through the same-second cluster (51 + 10 + 10 + 29)
    let job = await startCollect({
      ctx,
      client: makeStrictCursorClient(),
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: QUERY, fields: 'host,ip,port', limit: 51, format: 'jsonl' },
    });
    for (const chunk of [10, 10, 29]) {
      job = await resumeCollect({
        ctx,
        client: makeStrictCursorClient(),
        profile: PROFILE,
        key: 'test-key-123',
        policy: POLICY,
        args: { jobId: job.jobId, limit: chunk },
      });
    }
    assert.equal(job.written, 100);
    assert.deepEqual(await readJsonl(job.path), expectedRows);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const BOUNDARY_HOUR = '2026-11-19 01:00:00';

function precisionFixtureClient(rows, {
  sliceLen = 13,
  serverCap = Infinity,
  cachedCap,
  fpoints = 0,
  totalCap = Infinity,
  probeTotalDrop = 0,
  onRequest,
} = {}) {
  const requests = [];
  const client = createFofaClient({
    fetchImpl: async (url) => {
      const params = new URL(url).searchParams;
      const query = Buffer.from(params.get('qbase64'), 'base64').toString('utf8');
      const size = Number(params.get('size'));
      requests.push({ query, size });
      if (onRequest) {
        const custom = await onRequest({ query, size, index: requests.length - 1 });
        if (custom) return custom;
      }
      const before = /before="([^"]+)"/u.exec(query)?.[1];
      const eligible = before
        ? rows.filter((row) => row[1].slice(0, sliceLen) < before.slice(0, sliceLen))
        : rows;
      const reportedTotal = before && probeTotalDrop > 0
        ? Math.max(0, eligible.length - probeTotalDrop)
        : eligible.length;
      return Response.json({
        size: Math.min(reportedTotal, totalCap),
        consumed_fpoint: fpoints,
        results: eligible.slice(0, Math.min(size, serverCap)),
      });
    },
  });
  if (cachedCap !== undefined) client.getCachedMaxExportRows = () => cachedCap;
  return { client, requests };
}

function hourlyFixtureClient(rows, options = {}) {
  return precisionFixtureClient(rows, { ...options, sliceLen: 13 });
}

function dailyFixtureClient(rows, options = {}) {
  return precisionFixtureClient(rows, { ...options, sliceLen: 10 });
}

test('collect: unverifiable boundary source saves rows and refuses further requests', async (t) => {
  // Replay the observed page shape with synthetic rows: 99 newer, 42 tied, 59 older.
  const rows = Array.from({ length: 200 }, (_, i) => [
    `row-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:00' : i < 141 ? BOUNDARY_HOUR : '2026-11-15 19:00:00',
  ]);
  const cases = [
    { name: 'requested limit reached', limit: 100, requestSize: 100 },
    { name: 'automatic multi-page collection', limit: 200, requestSize: 100, cachedCap: 100 },
    { name: 'short upstream page reports more results', limit: 200, requestSize: 200, serverCap: 100 },
    { name: 'charged page retains the tripwire reason', limit: 100, requestSize: 100, fpoints: 3 },
  ];
  for (const { name, limit, requestSize, ...fixture } of cases) {
    await t.test(name, async (t) => {
      const opts = await localCollection(t);
      const { client, requests } = dailyFixtureClient(rows, fixture);
      const result = await startCollect({
        ...opts, client, args: { query: QUERY, fields: 'host', limit, format: 'jsonl' },
      });
      const reason = fixture.fpoints ? 'fpoint-guard' : 'cursor-boundary';
      assert.equal(result.partial, true);
      assert.equal(result.stoppedReason, reason);
      assert.equal(result.resumable, false);
      assert.equal(result.nextBefore, null);
      assert.equal(result.written, 100);
      assert.equal(result.fpointTripped, Boolean(fixture.fpoints));
      assert.equal(result.reportedConsumedFpoint, fixture.fpoints ?? 0);
      assert.ok(result.warnings.some((warning) => warning.includes(BOUNDARY_HOUR)));
      if (fixture.fpoints) {
        assert.deepEqual(requests, [{ query: QUERY, size: requestSize }]);
      } else {
        assert.deepEqual(requests, [
          { query: QUERY, size: requestSize },
          { query: `(${QUERY}) && before="2026-11-19 01:00:01"`, size: 1 },
          { query: `(${QUERY}) && before="2026-11-19 02:00:00"`, size: 1 },
        ]);
      }

      const output = await readFile(result.path, 'utf8');
      const checkpoint = await readFile(result.metaPath, 'utf8');
      assert.deepEqual(output.trim().split('\n').map(JSON.parse), rows.slice(0, 100).map(([host]) => ({ host })));
      const manifest = JSON.parse(checkpoint);
      assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
      assert.equal(manifest.currentBefore, '');
      assert.equal(manifest.boundaryOverlap, 0);
      const job = (await listDatasets(opts)).jobs.find((job) => job.jobId === result.jobId);
      assert.equal(job.stoppedReason, reason);
      assert.equal(job.resumable, false);

      const requestsBeforeResume = requests.length;
      await assert.rejects(() => resumeCollect({
        ...opts, client, args: { jobId: result.jobId, limit: 100 },
        resolveSource: () => assert.fail('blocked resume must not resolve credentials'),
      }), /整点 2026-11-19 01:00:00.*此断点不可续拉/u);
      assert.equal(requests.length, requestsBeforeResume);
      assert.equal(await readFile(result.path, 'utf8'), output);
      assert.equal(await readFile(result.metaPath, 'utf8'), checkpoint);
    });
  }
});

test('collect: a resume that reaches an unverified hour persists the stop with its appended rows', async (t) => {
  const opts = await localCollection(t);
  const { client, requests } = dailyFixtureClient([
    ['newer.example.test', '2026-11-20 10:00:17'],
    ['first.example.test', BOUNDARY_HOUR],
    ['second.example.test', BOUNDARY_HOUR],
  ]);
  const start = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'host', limit: 1 } });
  assert.equal(start.resumable, true);
  const result = await resumeCollect({ ...opts, client, args: { jobId: start.jobId, limit: 1 } });
  assert.equal(result.stoppedReason, 'cursor-boundary');
  assert.equal(result.newRows, 1);
  assert.equal(result.written, 2);
  assert.equal(result.resumable, false);
  const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
  assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
  assert.equal(manifest.currentBefore, '');
  assert.equal(requests.length, 4);
});

test('collect: second-precision source probes exact hours once, tolerates total caps/drops, and caches precision', async (t) => {
  const opts = await localCollection(t);
  const rows = Array.from({ length: 200 }, (_, i) => [
    `strict-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:17'
      : i === 99 ? BOUNDARY_HOUR
      : i < 149 ? '2026-11-18 20:15:30'
      : i === 149 ? '2026-11-18 20:00:00'
      : `2026-11-18 19:${String(59 - Math.floor((i - 150) / 60)).padStart(2, '0')}:${String(59 - ((i - 150) % 60)).padStart(2, '0')}`,
  ]);
  const key = 'strict-key-123';
  const { client, requests } = precisionFixtureClient(rows, {
    sliceLen: 19,
    cachedCap: 100,
    totalCap: 120,
    probeTotalDrop: 10,
  });
  const result = await startCollect({
    ...opts,
    client,
    key,
    args: { query: QUERY, fields: 'host', limit: 200, format: 'jsonl' },
  });
  assert.equal(result.written, 200);
  assert.equal(result.warnings.some((warning) => warning.includes(BOUNDARY_HOUR)), false);
  assert.equal(client.getCursorPrecision({ profile: PROFILE, key }), 'second');
  const probes = requests.filter((r) => r.size === 1);
  assert.deepEqual(probes, [{ query: `(${QUERY}) && before="2026-11-19 01:00:01"`, size: 1 }]);
  const output = (await readFile(result.path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(output, rows.map(([host]) => ({ host })));
});

test('collect: hour-precision source adapts across tied hour clusters and blocks single-hour overflow', async (t) => {
  const rows = Array.from({ length: 200 }, (_, i) => [
    `hour-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:00' : i < 141 ? BOUNDARY_HOUR : '2026-11-15 19:00:00',
  ]);

  await t.test('automatic multi-page continues with nextHourCursor and caches hour precision', async (t) => {
    const opts = await localCollection(t);
    const key = 'hour-auto-key';
    const { client, requests } = hourlyFixtureClient(rows, { cachedCap: 100 });
    const result = await startCollect({
      ...opts, client, key, args: { query: QUERY, fields: 'host', limit: 200, format: 'jsonl' },
    });
    assert.equal(result.written, 200);
    assert.equal(result.warnings.some((w) => w.includes(BOUNDARY_HOUR)), false);
    assert.equal(client.getCursorPrecision({ profile: PROFILE, key }), 'hour');
    const probes = requests.filter((r) => r.size === 1);
    assert.equal(probes.length, 2);
    assert.ok(requests.some((r) => r.query.includes('before="2026-11-19 02:00:00"') && r.size > 1));
    const output = (await readFile(result.path, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(output, rows.map(([host]) => ({ host })));
  });

  await t.test('limit=100 followed by split resumes across tied hour cluster produces exact rows', async (t) => {
    const opts = await localCollection(t);
    const key = 'hour-resume-key';
    const { client } = hourlyFixtureClient(rows, { cachedCap: 100 });
    let job = await startCollect({
      ...opts, client, key, args: { query: QUERY, fields: 'host', limit: 100, format: 'jsonl' },
    });
    assert.equal(job.stoppedReason, 'limit');
    assert.equal(job.resumable, true);
    assert.equal(job.nextBefore, '2026-11-19 02:00:00');
    for (const chunk of [10, 10, 80]) {
      job = await resumeCollect({
        ...opts, client, key, args: { jobId: job.jobId, limit: chunk },
      });
    }
    assert.equal(job.written, 200);
    const output = (await readFile(job.path, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(output, rows.map(([host]) => ({ host })));
  });

  await t.test('single hour overflowing pageSizeCap skips hour probe and halts safely', async (t) => {
    const opts = await localCollection(t);
    const overflowRows = Array.from({ length: 150 }, (_, i) => [`overflow-${i}.example.test`, BOUNDARY_HOUR]);
    const { client, requests } = hourlyFixtureClient(overflowRows, { cachedCap: 100 });
    const result = await startCollect({
      ...opts, client, args: { query: QUERY, fields: 'host', limit: 200, format: 'jsonl' },
    });
    assert.equal(result.written, 100);
    assert.equal(result.stoppedReason, 'cursor-boundary');
    assert.equal(result.resumable, false);
    assert.deepEqual(requests, [
      { query: QUERY, size: 100 },
      { query: `(${QUERY}) && before="2026-11-19 01:00:01"`, size: 1 },
    ]);
    const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
    assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
  });

  await t.test('charged page skips probes and preserves fpoint-guard with cursorBoundary', async (t) => {
    const opts = await localCollection(t);
    const { client, requests } = hourlyFixtureClient(rows, { fpoints: 3 });
    const result = await startCollect({
      ...opts, client, args: { query: QUERY, fields: 'host', limit: 100, format: 'jsonl' },
    });
    assert.equal(result.stoppedReason, 'fpoint-guard');
    assert.equal(result.resumable, false);
    assert.equal(requests.length, 1);
    const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
    assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
  });
});

test('collect: midnight 23:00:00 on day-precision source never caches hour precision', async (t) => {
  const opts = await localCollection(t);
  const key = 'midnight-day-key';
  const rows = Array.from({ length: 219 }, (_, i) => [
    `mid-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:17'
      : i === 99 ? '2026-11-19 23:00:00'
      : i < 199 ? '2026-11-19 15:00:00'
      : '2026-11-18 10:00:00',
  ]);
  const { client } = dailyFixtureClient(rows, { cachedCap: 100 });
  const result = await startCollect({
    ...opts, client, key, args: { query: QUERY, fields: 'host', limit: 220, format: 'jsonl' },
  });
  assert.equal(client.getCursorPrecision({ profile: PROFILE, key }), null);
  assert.equal(result.stoppedReason, 'cursor-boundary');
  assert.equal(result.written, 199);
  assert.equal(result.resumable, false);
  const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
  assert.equal(manifest.cursorBoundary, '2026-11-19 15:00:00');
});

test('collect: probe triggering fpointTripped halts without a second probe or writing probe rows', async (t) => {
  const opts = await localCollection(t);
  const rows = Array.from({ length: 150 }, (_, i) => [
    `fp-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:17' : i === 99 ? BOUNDARY_HOUR : '2026-11-15 19:00:00',
  ]);
  const { client, requests } = hourlyFixtureClient(rows, {
    cachedCap: 100,
    onRequest: ({ index }) => {
      if (index === 1) {
        return Response.json({
          size: 50,
          consumed_fpoint: 2,
          results: [['2026-11-15-probe.example.test', '2026-11-15 19:00:00']],
        });
      }
      return null;
    },
  });
  const result = await startCollect({
    ...opts, client, args: { query: QUERY, fields: 'host', limit: 150, format: 'jsonl' },
  });
  assert.equal(requests.length, 2);
  assert.equal(result.written, 100);
  assert.equal(result.newRows, 100);
  assert.equal(result.stoppedReason, 'fpoint-guard');
  assert.equal(result.fpointTripped, true);
  assert.equal(result.reportedConsumedFpoint, 2);
  assert.equal(result.resumable, false);
  const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
  assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
  assert.equal(manifest.currentBefore, '');
});

test('collect: transient error during boundary probe preserves previous verified cursor across >= 4 batches', async (t) => {
  const opts = await localCollection(t);
  const rows = Array.from({ length: 500 }, (_, i) => {
    let ts;
    if (i < 396) {
      ts = new Date(Date.UTC(2026, 10, 20, 10, 0, 0) - i * 1000).toISOString().slice(0, 19).replace('T', ' ');
    } else if (i === 396) {
      ts = BOUNDARY_HOUR;
    } else {
      ts = new Date(Date.UTC(2026, 10, 18, 19, 0, 0) - (i - 397) * 1000).toISOString().slice(0, 19).replace('T', ' ');
    }
    return [`batch-${i}.example.test`, ts];
  });
  let failProbeOnce = true;
  const { client } = precisionFixtureClient(rows, {
    sliceLen: 19,
    cachedCap: 100,
    onRequest: ({ query, size }) => {
      if (size === 1 && query.includes('before="2026-11-19 01:00:01"') && failProbeOnce) {
        failProbeOnce = false;
        return Response.json({ error: true, errmsg: 'simulated probe outage' }, { status: 500 });
      }
      return null;
    },
  });
  const started = await startCollect({
    ...opts, client, args: { query: QUERY, fields: 'host', limit: 500, format: 'jsonl' },
  });
  assert.equal(started.stoppedReason, 'upstream-error');
  assert.equal(started.partial, true);
  assert.equal(started.resumable, true);
  assert.equal(started.written, 397);
  assert.ok(started.nextBefore && started.nextBefore > '2026-11-19 01:00:01');

  const resumed = await resumeCollect({
    ...opts, client, args: { jobId: started.jobId, limit: 200 },
  });
  assert.equal(resumed.written, 500);
  assert.equal(resumed.stoppedReason, 'complete');
  const output = (await readFile(resumed.path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(output, rows.map(([host]) => ({ host })));
});

test('collect: multi-query job hitting limit on an hour boundary handles verified vs unverifiable sources', async (t) => {
  const q1Rows = Array.from({ length: 150 }, (_, i) => [
    `q1-${i}.example.test`,
    i < 99 ? '2026-11-20 10:00:17' : i === 99 ? BOUNDARY_HOUR : '2026-11-18 19:00:00',
  ]);
  const q2Rows = Array.from({ length: 50 }, (_, i) => [
    `q2-${i}.example.test`,
    '2026-11-20 09:00:00',
  ]);
  const multiClient = (sliceLen) => {
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const params = new URL(url).searchParams;
        const query = Buffer.from(params.get('qbase64'), 'base64').toString('utf8');
        const size = Number(params.get('size'));
        const rows = query.includes('q2') ? q2Rows : q1Rows;
        const before = /before="([^"]+)"/u.exec(query)?.[1];
        const eligible = before ? rows.filter((r) => r[1].slice(0, sliceLen) < before.slice(0, sliceLen)) : rows;
        return Response.json({ size: eligible.length, consumed_fpoint: 0, results: eligible.slice(0, size) });
      },
    });
    client.getCachedMaxExportRows = () => 100;
    return client;
  };

  await t.test('second-precision resumes smoothly through Q1 and Q2', async (t) => {
    const opts = await localCollection(t);
    const client = multiClient(19);
    const start = await startCollect({
      ...opts, client, args: { queries: ['title="q1"', 'title="q2"'], fields: 'host', limit: 100 },
    });
    assert.equal(start.stoppedReason, 'limit');
    assert.equal(start.resumable, true);
    assert.equal(start.nextBefore, '2026-11-19 01:00:01');
    const resumed = await resumeCollect({
      ...opts, client, args: { jobId: start.jobId, limit: 200 },
    });
    assert.equal(resumed.written, 200);
    assert.equal(resumed.stoppedReason, 'complete');
  });

  await t.test('unverifiable daily source halts with cursor-boundary and resumable=false', async (t) => {
    const opts = await localCollection(t);
    const client = multiClient(10);
    const start = await startCollect({
      ...opts, client, args: { queries: ['title="q1"', 'title="q2"'], fields: 'host', limit: 100 },
    });
    assert.equal(start.stoppedReason, 'cursor-boundary');
    assert.equal(start.resumable, false);
    const manifest = JSON.parse(await readFile(start.metaPath, 'utf8'));
    assert.equal(manifest.cursorBoundary, BOUNDARY_HOUR);
  });
});

test('collect: invalidateScope clears cached cursorPrecision', () => {
  const client = createFofaClient();
  client.setCursorPrecision({ profile: PROFILE, key: 'k1', precision: 'second' });
  assert.equal(client.getCursorPrecision({ profile: PROFILE, key: 'k1' }), 'second');
  client.invalidateScope(PROFILE.id);
  assert.equal(client.getCursorPrecision({ profile: PROFILE, key: 'k1' }), null);
});

test('collect: a complete short page ending on the hour completes normally', async (t) => {
  const opts = await localCollection(t);
  const { client, requests } = hourlyFixtureClient([
    ['first.example.test', BOUNDARY_HOUR],
    ['second.example.test', BOUNDARY_HOUR],
  ]);
  const result = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'host', limit: 3 } });
  assert.equal(result.written, 2);
  assert.equal(result.stoppedReason, 'complete');
  assert.equal(result.partial, false);
  assert.equal(result.resumable, false);
  assert.deepEqual(result.warnings, []);
  assert.equal(requests.length, 1);
});

test('collect: legacy cursors one second either side of an hour are flagged before any request', async (t) => {
  const opts = await localCollection(t);
  const client = { searchPage: async (args) => fixturePage(args) };
  const result = await startCollect({ ...opts, client, args: { query: QUERY, fields: 'ip', limit: 1 } });
  const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
  delete manifest.cursorBoundary;
  const blockedClient = { searchPage: () => assert.fail('legacy boundary must not call search') };
  for (const currentBefore of ['2026-11-19 00:59:59', '2026-11-19 01:00:01']) {
    const checkpoint = JSON.stringify({ ...manifest, currentBefore });
    await writeFile(result.metaPath, checkpoint);
    const [job] = (await listDatasets(opts)).jobs;
    assert.equal(job.stoppedReason, 'cursor-boundary');
    assert.equal(job.resumable, false);
    await assert.rejects(() => resumeCollect({
      ...opts, client: blockedClient, args: { jobId: result.jobId },
    }), /整点 2026-11-19 01:00:00.*此断点不可续拉/u);
    assert.equal(await readFile(result.metaPath, 'utf8'), checkpoint);
  }
});

test('collect P1 & P2: stops coarse-dedup spin loop with dedup-saturated and validates transform fields/dedupBy/filter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-dedup-sat-'));
  try {
    // 100 rows across distinct timestamps, all sharing ip=9.9.9.9
    const sameIpRows = Array.from({ length: 100 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 9, 10, 0, 0) - i * 2000).toISOString().slice(0, 19).replace('T', ' ');
      return [`h${i}.example.com`, '9.9.9.9', String(8000 + i), ts];
    });
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const q = Buffer.from(u.searchParams.get('qbase64'), 'base64').toString('utf8');
        const size = Number(u.searchParams.get('size'));
        const m = /before="([^"]+)"/u.exec(q);
        const filtered = m ? sameIpRows.filter((r) => r[3] < m[1]) : sameIpRows;
        return new Response(
          JSON.stringify({
            error: false,
            size: filtered.length,
            consumed_fpoint: 0,
            results: filtered.slice(0, size),
          }),
          { status: 200 },
        );
      },
    });

    const sat = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: 'ip="9.9.9.9"', fields: 'host,ip,port', dedupBy: 'ip', limit: 5, format: 'jsonl' },
    });
    assert.equal(sat.written, 1);
    assert.equal(sat.stoppedReason, 'dedup-saturated');
    assert.ok(sat.apiCalls <= 5, `Expected <=5 API calls, got ${sat.apiCalls}`);

    // Create multi-row job for transform validation tests
    const jobRes = await startCollect({
      ctx: makeTestCtx(dir),
      client,
      profile: PROFILE,
      key: 'test-key-123',
      policy: POLICY,
      args: { query: 'ip="9.9.9.9"', fields: 'host,ip,port', limit: 5, format: 'jsonl' },
    });
    assert.equal(jobRes.written, 5);

    // P2: transform must reject non-existent dedupBy, misspelled fields, and missing filter columns
    await assert.rejects(
      () => transformDataset({ ctx: makeTestCtx(dir), policy: POLICY, args: { jobId: jobRes.jobId, dedupBy: 'domain' } }),
      /dedupBy 包含源数据集不存在的字段.*domain/,
    );
    await assert.rejects(
      () => transformDataset({ ctx: makeTestCtx(dir), policy: POLICY, args: { jobId: jobRes.jobId, dedupBy: 'ipp' } }),
      /建议: ip/,
    );
    await assert.rejects(
      () => transformDataset({ ctx: makeTestCtx(dir), policy: POLICY, args: { jobId: jobRes.jobId, fields: 'host,hostt' } }),
      /fields 包含源数据集不存在的字段.*建议: host/,
    );
    await assert.rejects(
      () => transformDataset({ ctx: makeTestCtx(dir), policy: POLICY, args: { jobId: jobRes.jobId, filter: { country: 'CN' } } }),
      /filter\.country 需要源数据集包含 "country" 列/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect: heavy-field and low-cap relays compute maxBatchesPerQuery from effective pageSizeCap', async (t) => {
  const opts = await localCollection(t);
  const totalRows = 140;
  const rows = Array.from({ length: totalRows }, (_, i) => ({
    host: `cap-${i}.example.test`,
    ip: `192.0.2.${(i % 250) + 1}`,
    port: 443,
    protocol: 'https',
    body: `b-${i}`,
    lastupdatetime: new Date(Date.UTC(2026, 10, 20, 12, 0, 5) - i * 10_000).toISOString().slice(0, 19).replace('T', ' '),
  }));
  const client = {
    getCachedMaxExportRows: () => 10,
    searchPage: async (args) => fixturePage(args, rows),
  };
  const out = await startCollect({
    ...opts,
    client,
    policy: { ...POLICY, allowHighTierFields: true },
    args: { query: QUERY, fields: 'host,body', limit: totalRows, format: 'jsonl' },
  });
  assert.equal(out.written, totalRows);
  assert.equal(out.stoppedReason, 'complete');
  assert.ok(out.batches > 13, `expected >13 batches, got ${out.batches}`);
});

test('collect: multi-query limit at exact completion advances to next query and fill<1 completes at limit', async (t) => {
  const opts = await localCollection(t);
  const q1Rows = [
    { host: 'q1-1.example.test', ip: '192.0.2.1', lastupdatetime: '2026-11-20 10:00:00' },
  ];
  const q2Rows = [
    { host: 'q2-1.example.test', ip: '192.0.2.2', lastupdatetime: '2026-11-20 09:00:00' },
  ];
  const seenQueries = [];
  const client = {
    searchPage: async (args) => {
      seenQueries.push(args.query);
      const rows = args.query.includes('q2') ? q2Rows : q1Rows;
      return fixturePage(args, rows);
    },
  };
  const start = await startCollect({
    ...opts,
    client,
    args: { queries: ['title="q1"', 'title="q2"'], fields: 'host', limit: 1, format: 'jsonl' },
  });
  assert.equal(start.written, 1);
  assert.equal(start.stoppedReason, 'limit');
  assert.equal(start.resumable, true);
  assert.equal(start.nextBefore, null);

  const resumed = await resumeCollect({
    ...opts,
    client,
    args: { jobId: start.jobId, limit: 5 },
  });
  assert.equal(resumed.written, 2);
  assert.equal(resumed.stoppedReason, 'complete');
  assert.deepEqual(seenQueries, ['title="q1"', 'title="q2"']);

  const fillClient = {
    searchPage: async (args) => fixturePage(args, q1Rows.concat(q2Rows)),
  };
  const filled = await startCollect({
    ...opts,
    client: fillClient,
    args: { query: QUERY, fields: 'host', limit: 1, fill: 0.5, format: 'jsonl' },
  });
  assert.equal(filled.written, 1);
  assert.equal(filled.partial, false);
  assert.equal(filled.stoppedReason, 'complete');
});

test('collect: cached hour precision blocks single-hour overflow without extra probe', async (t) => {
  const opts = await localCollection(t);
  const key = 'cached-hour-overflow';
  const rows = Array.from({ length: 120 }, (_, i) => [
    `h-${i}.example.test`,
    '2026-11-19 01:12:34',
  ]);
  const { client, requests } = hourlyFixtureClient(rows, { cachedCap: 50 });
  client.setCursorPrecision({ profile: PROFILE, key, precision: 'hour' });
  const result = await startCollect({
    ...opts,
    client,
    key,
    args: { query: QUERY, fields: 'host', limit: 100, format: 'jsonl' },
  });
  assert.equal(requests.length, 1);
  assert.equal(result.written, 50);
  assert.equal(result.stoppedReason, 'cursor-boundary');
  assert.equal(result.resumable, false);
  const manifest = JSON.parse(await readFile(result.metaPath, 'utf8'));
  assert.equal(manifest.cursorBoundary, '2026-11-19 01:00:00');
});

test('collect: transform handles missing source file, deduplicates columns/dedupBy, and trims filter.port', async (t) => {
  const opts = await localCollection(t);
  const client = { searchPage: async (args) => fixturePage(args) };
  const started = await startCollect({
    ...opts,
    client,
    args: { query: QUERY, fields: 'ip,port', limit: 5, format: 'jsonl' },
  });
  const transformed = await transformDataset({
    ...opts,
    args: {
      jobId: started.jobId,
      fields: 'ip,ip,port',
      dedupBy: 'ip,ip',
      filter: { port: ' 443 ' },
      format: 'jsonl',
    },
  });
  assert.equal(transformed.fields, 'ip,port');
  assert.equal(transformed.dedupBy, 'ip');
  assert.equal(transformed.written, 1);

  await unlink(started.path);
  await assert.rejects(
    () => transformDataset({ ...opts, args: { jobId: started.jobId } }),
    /原输出文件不存在/u,
  );
});
