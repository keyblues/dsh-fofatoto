import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { GUARD_HEADER, TOOL_NAMES } from '../../src/shared/constants.js';
import { readDatasetRows, saveCheckpoint } from '../../src/host/collect/checkpoint.js';
import { createConfigStore } from '../../src/host/config.js';
import { CapabilityUnsupportedError, createFofaClient, extractCostReceipt } from '../../src/host/fofa-client.js';
import { registerRoutes } from '../../src/host/routes.js';
import { mountReconSkill } from '../../src/host/skill.js';
import { createCollectTool } from '../../src/host/tools/collect.js';
import { registerTools } from '../../src/host/tools/index.js';
import { createQueryTool } from '../../src/host/tools/query.js';
import { createScoutTool } from '../../src/host/tools/scout.js';
import { createStatusTool } from '../../src/host/tools/status.js';

function makeMockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.status = code;
      this.headers = headers;
    },
    end(text) {
      this.body = text;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

function makeMockReq(method, url, headers = {}, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  process.nextTick(() => {
    if (bodyObj !== null) req.emit('data', Buffer.from(JSON.stringify(bodyObj)));
    req.emit('end');
  });
  return req;
}

test('query: official lookup failure limits fields and keeps the configured default', async () => {
  const ctx = {};
  const store = createConfigStore(ctx, {
    apiKey: 'fixture-key',
    policy: { defaultPreset: 'web', defaultFields: 'country' },
  });
  const requested = [];
  let accountLookupFails = true;
  const client = {
    async getAccount() {
      if (accountLookupFails) throw new Error('simulated unavailable account endpoint');
      return { account: { valid: true, vipLevel: 2 } };
    },
    async searchPage({ fields }) {
      requested.push(fields);
      return { total: 0, size: 50, rows: [], fpointTripped: false, costReceipt: extractCostReceipt({ consumed_fpoint: 0 }) };
    },
  };
  const query = createQueryTool({ ctx, store, client });
  const args = { query: 'title="fixture"' };
  await assert.rejects(() => query.execute({ ...args, fields: 'icon_hash' }), /无法核验官方会员等级.*icon_hash/u);
  const base = await query.execute(args);
  assert.equal(base.fields, 'country');
  assert.match(base.warnings.join(' '), /仅允许基础字段/u);
  assertLosslessJson(query.output.presentationMeta(args, base));
  assertMatchesSchema(base, query.output.schema);
  accountLookupFails = false;
  await assert.rejects(() => query.execute({ ...args, fields: 'icon_hash' }), /会员等级不支持的字段：icon_hash/u);
  assert.deepEqual(requested, ['country']);
});

test('scout: count aggregates actual receipts and stops after the charged query', async () => {
  const ctx = {};
  const store = createConfigStore(ctx, { apiKey: 'fixture-key', baseUrl: 'https://relay.example.test' });
  const receipts = [
    { cached: true, costReceipt: extractCostReceipt({ consumed_fpoint: 0 }, { requests: 7, fetched: 7 }) },
    { cached: false, costReceipt: extractCostReceipt({ consumed_fpoint: 0, required_fpoints: 2 }, { requests: 2, fetched: 1 }) },
    { cached: false, costReceipt: extractCostReceipt({ consumed_fpoint: 3, required_fpoints: 4 }, { requests: 1, fetched: 1 }) },
  ];
  const client = { searchPage: async () => ({ total: 2, ...receipts.shift() }) };
  const tool = createScoutTool({ ctx, store, client });
  const args = { mode: 'count', queries: ['title="one"', 'title="two"', 'title="three"', 'title="unreached"'] };
  const counted = await tool.execute(args);
  assert.equal(counted.items.length, 3);
  assert.equal(counted.fpointTripped, true);
  assert.deepEqual(counted.costReceipt, {
    requests: 3, recordsFetched: 2, recordsReturned: 0,
    reportedConsumedFpoint: 3, reportedRequiredFpoints: 6, chargeSource: 'api_response', fpointTripped: true,
  });
  assertLosslessJson(counted);
  assertMatchesSchema(counted, tool.output.schema);
  assertLosslessJson(tool.output.presentationMeta(args, counted));
  assert.match(tool.output.render(args, counted)[0].text, /3 F 点/u);
});

test('routes: testing a draft neither replaces the saved account cache nor carries relay settings to the official host', async () => {
  const ctx = {};
  const store = createConfigStore(ctx, { profiles: [
    {
      id: 'one', apiKey: 'fixture-only', baseUrl: 'https://service.example.test',
      accountEndpoint: 'https://account.example.test/saved', capabilities: { host: 'disabled' },
    },
    { id: 'two' },
  ] });
  const requests = [];
  const client = createFofaClient({
    fetchImpl: async (url) => {
      const { host, pathname } = new URL(url);
      requests.push(host + pathname);
      return Response.json({ error: false, valid: true, vip_level: 2, todayRemaining: pathname === '/saved' ? 123 : 7 });
    },
  });
  let handler;
  registerRoutes({ ctx, store, client, webServer: { register: (opts) => { handler = opts.handler; } } });
  const post = async (route, body) => {
    const res = makeMockRes();
    await handler(makeMockReq('POST', '/plugins/dsh-fofatoto/' + route, { [GUARD_HEADER]: '1' }, body), res);
    assert.equal(res.json().ok, true);
    return res.json();
  };
  const account = () => client.getAccount({ profile: store.getActiveProfile(), key: 'fixture-only', policy: store.getPolicy() });
  assert.equal((await account()).account.todayRemaining, 123);
  const draft = await post('test', { id: 'one', accountEndpoint: 'https://account.example.test/draft' });
  assert.equal(draft.account.todayRemaining, 7);
  assert.equal(draft.accountHost, 'account.example.test');
  const saved = await account();
  assert.equal(saved.cached, true);
  assert.equal(saved.account.todayRemaining, 123);

  const official = { id: 'one', baseUrl: 'https://fofa.info', accountEndpoint: 'https://account.example.test/old' };
  assert.equal((await post('test', official)).accountHost, 'fofa.info');
  assert.deepEqual(requests, ['account.example.test/saved', 'account.example.test/draft', 'fofa.info/api/v1/info/my']);
  const templated = await post('test', { id: 'one', accountEndpoint: 'https://{key}.example.test/draft' });
  assert.equal(templated.accountHost, 'redacted.example.test');
  assert.doesNotMatch(JSON.stringify(templated), /fixture-only/i);
  const changed = await post('profile', { ...official, action: 'save' });
  assert.equal(changed.profiles[0].accountEndpoint, '');
  assert.deepEqual(changed.profiles[0].capabilities, { host: 'auto', stats: 'auto' });
  assert.equal(changed.reconfigApplied, false);
  assert.equal((await post('profile', { action: 'activate', id: 'two' })).reconfigApplied, false);
  assert.equal((await post('profile', { action: 'delete', id: 'one' })).reconfigApplied, false);
});

test('routes: new profiles get distinct credentials and failed persistence preserves keys', async () => {
  const creds = new Map([['SHARED_REF', 'legacy-shared-key']]);
  const entry = { options: { id: 'fofatoto' } };
  let failWrite = false;
  const services = {
    credentials: {
      resolve: async (ref) => creds.get(ref),
      set: async (ref, value) => creds.set(ref, value),
      unset: async (ref) => creds.delete(ref),
    },
    configEditor: {
      entries: () => [entry],
      async edit() {
        if (failWrite) throw new Error('fixture persistence failure');
      },
    },
  };
  const ctx = { get: (name) => services[name] };
  const store = createConfigStore(ctx, { profiles: [
    { id: 'default' }, { id: 'legacy-a', credentialRef: 'SHARED_REF' }, { id: 'legacy-b', credentialRef: 'SHARED_REF' },
  ] });
  let handler;
  registerRoutes({ ctx, store, client: createFofaClient(), webServer: { register: (route) => { handler = route.handler; } } });
  async function post(body) {
    const res = makeMockRes();
    await handler(makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, body), res);
    return res.json();
  }
  const replies = await Promise.all([
    post({ name: 'team-a', apiKey: 'fixture-team-a' }),
    post({ name: 'team_a', apiKey: 'fixture-team-underscore' }),
  ]);
  assert.ok(replies.every((reply) => reply.ok && reply.reconfigApplied));
  const teamA = store.getProfile('team-a');
  const teamUnderscore = store.getProfile('team_a');
  assert.notEqual(teamA.credentialRef, teamUnderscore.credentialRef);
  assert.equal(creds.get(teamA.credentialRef), 'fixture-team-a');
  assert.equal(creds.get(teamUnderscore.credentialRef), 'fixture-team-underscore');

  failWrite = true;
  assert.equal((await post({ action: 'delete', id: 'team-a' })).ok, false);
  assert.equal(creds.get(teamA.credentialRef), 'fixture-team-a');
  assert.equal(store.getProfile('team-a').id, teamA.id);
  assert.equal((await post({ id: 'default', apiKey: 'fixture-new-key' })).ok, false);
  assert.equal(creds.has(store.getProfile('default').credentialRef), false);

  failWrite = false;
  assert.equal((await post({ action: 'delete', id: 'legacy-b' })).deleted, true);
  assert.equal(creds.get('SHARED_REF'), 'legacy-shared-key');
  assert.equal((await post({ action: 'delete', id: 'team-a' })).deleted, true);
  assert.equal(creds.has(teamA.credentialRef), false);
  assert.equal(creds.get(teamUnderscore.credentialRef), 'fixture-team-underscore');
});

/**
 * Strict lossless JSON validator matching `@deepseek-ai/dsh-util-values` `walkJsonValue`.
 * Rejects `undefined` on any own enumerable property or array element, non-finite numbers,
 * functions, symbols, and non-plain objects.
 */
function assertLosslessJson(value, path = '$') {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be finite number, got ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertLosslessJson(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    assert.ok(proto === Object.prototype || proto === null, `${path} must be a plain object`);
    for (const key of Object.keys(value)) {
      assertLosslessJson(value[key], `${path}.${key}`);
    }
    return;
  }
  assert.fail(`${path} contains non-lossless-JSON value of type ${typeof value}`);
}

function matchesSchemaType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expectedType === 'boolean') return typeof value === 'boolean';
  if (expectedType === 'string') return typeof value === 'string';
  return true;
}

function assertMatchesSchema(value, schema, path = '$') {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema.oneOf)) {
    const passed = schema.oneOf.some((branch) => {
      try {
        assertMatchesSchema(value, branch, path);
        return true;
      } catch {
        return false;
      }
    });
    assert.ok(passed, `${path} failed oneOf schema for value ${JSON.stringify(value)}`);
    return;
  }
  if (schema.type !== undefined) {
    assert.ok(
      matchesSchemaType(value, schema.type),
      `${path} expected type ${schema.type}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
    );
  }
  if (Array.isArray(schema.enum)) {
    assert.ok(schema.enum.includes(value), `${path} expected one of [${schema.enum.join(', ')}], got ${JSON.stringify(value)}`);
  }
  if (schema.type === 'array' && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      assertMatchesSchema(value[i], schema.items, `${path}[${i}]`);
    }
  }
  if (schema.type === 'object') {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        assert.ok(Object.hasOwn(value, reqKey), `${path} missing required property "${reqKey}"`);
      }
    }
    const props = schema.properties || {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, k)) {
        assertMatchesSchema(value[k], propSchema, `${path}.${k}`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        assert.ok(Object.hasOwn(props, k), `${path} has unexpected additional property "${k}"`);
      }
    }
  }
}

test('fofa-recon: bundled examples reconcile local services without losing the source job status', async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), 'fft-skill-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const skills = [];
  const ctx = {
    effect: (fn) => fn(),
    get: (name) => name === 'skills' ? { register: (skill) => skills.push(skill) } : undefined,
  };
  mountReconSkill(ctx);
  const [skill] = skills;
  assert.equal(skill.name, 'fofa-recon');
  assert.equal(skill.provider, 'dsh-fofatoto');
  assert.equal(skill.source, 'bundled');
  const examples = Array.from(skill.content.matchAll(/^~~~json\r?\n([\s\S]*?)^~~~/gmu), (m) => JSON.parse(m[1]));
  assert.deepEqual(examples.map((args) => args.action), ['list', 'transform']);
  const [list, transform] = examples;
  const store = { get: () => ({ profiles: [], policy: { outputDir } }) };
  const tool = createCollectTool({ ctx, store });
  for (const args of examples) assertMatchesSchema(args, tool.parameters);

  const rows = [
    { ip: '192.0.2.1', port: 80, protocol: 'http' },
    { ip: '192.0.2.1', port: 443, protocol: 'https' },
    { ip: '192.0.2.1', port: 443, protocol: 'https' },
  ];
  const path = join(outputDir, 'inventory.jsonl');
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n'));
  await saveCheckpoint(outputDir, {
    jobId: 'job_inventory', path, format: 'jsonl', columns: Object.keys(rows[0]),
    written: rows.length, partial: true, stoppedReason: 'time-budget',
  });
  const { jobs } = await tool.execute(list);
  assert.equal(jobs[0].partial, true);
  const result = await tool.execute({ ...transform, jobId: jobs[0].jobId });
  assert.equal(result.apiCalls, 0);
  assert.equal(result.jobId, jobs[0].jobId);
  assert.equal(result.sourcePath, path);
  assert.equal(result.partial, false);
  assert.equal(result.sourcePartial, true);
  assert.equal(result.sourceStoppedReason, 'time-budget');
  assertMatchesSchema(result, tool.output.schema);
  assert.match(tool.output.render(transform, result)[0].text, /源作业未完成.*time-budget/u);
  assert.equal(result.written, 2);
  assert.equal(result.duplicatesSkipped, 1);
  assert.equal(result.format, 'csv');
  assert.deepEqual(await readDatasetRows(result.path, result.format), [
    { ip: '192.0.2.1', port: '80', protocol: 'http' },
    { ip: '192.0.2.1', port: '443', protocol: 'https' },
  ]);
  assert.deepEqual((await tool.execute(list)).jobs, jobs);
});

test('collect: local deduplication preserves incomplete keys and TXT projects exactly one requested field', async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), 'fft-dataset-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const store = createConfigStore({}, { policy: { outputDir } });
  const tool = createCollectTool({ ctx: {}, store });
  const path = join(outputDir, 'rows.jsonl');
  const rows = [
    { ip: '', title: 'first', port: 80 },
    { ip: null, title: 'second', port: 80 },
    { ip: '192.0.2.1', title: 'third\r\nline', port: 80 },
    { ip: '192.0.2.1', title: '', port: 80 },
  ];
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n'));
  await saveCheckpoint(outputDir, {
    jobId: 'local', path, format: 'jsonl', columns: Object.keys(rows[0]), queries: ['fixture'],
    written: rows.length, partial: false, stoppedReason: 'complete',
  });
  const run = (args) => tool.execute({ jobId: 'local', action: 'transform', ...args });
  const distinct = await run({ dedupBy: 'ip,port' });
  assert.equal(distinct.missingKeyRows, 2);
  assert.equal(distinct.duplicatesSkipped, 1);
  assert.equal(distinct.written, 3);
  assert.equal(distinct.sourcePartial, false);
  assert.deepEqual((await readDatasetRows(distinct.path, 'jsonl')).map((row) => row.title), rows.slice(0, 3).map((row) => row.title));
  const titles = await run({ fields: 'title', format: 'txt' });
  assertMatchesSchema(titles, tool.output.schema);
  assert.equal(await readFile(titles.path, 'utf8'), 'first\nsecond\nthird line\n');
  assert.equal(titles.skippedEmptyRows, 1);
  assert.equal(titles.written, 3);
  assert.match(tool.output.render({}, titles)[0].text, /跳过 1 行空值/u);
  await assert.rejects(run({ fields: 'title,port', format: 'txt' }), /CSV/u);
});

test('status and collect: job totals survive independent list, status and card preview limits', async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), 'fft-job-count-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const ctx = {};
  const store = createConfigStore(ctx, { profiles: [{ id: 'test', apiKey: 'fixture-only' }], policy: { outputDir } });
  const client = {
    getAccount: async () => ({ account: { valid: true }, httpStatus: 200 }),
    describeCapabilities: () => ({}),
  };
  const collect = createCollectTool({ ctx, store });
  const status = createStatusTool({ ctx, store, client });
  for (let i = 0; i < 31; i++) await saveCheckpoint(outputDir, { jobId: 'job_' + i, format: 'jsonl' });
  const list = await collect.execute({ action: 'list' });
  assertMatchesSchema(list, collect.output.schema);
  assert.equal(list.jobs.length, 30);
  assert.equal(list.totalJobs, 31);
  assert.match(collect.output.render({}, list)[0].text, /共 31 .*最近 30/u);
  const meta = collect.output.presentationMeta({}, list);
  assert.equal(meta.jobs.length, 15);
  assert.equal(meta.totalJobs, 31);
  const summary = await status.execute({});
  assert.equal(summary.datasetTotal, 31);
  assert.equal(summary.datasets.length, 10);
  assert.doesNotMatch(status.output.render({}, summary)[0].text, /查看全部/u);
});

test('tools: all 5 tools register, execute against mocked API, and produce lossless-JSON outputs & presentationMeta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-tools-'));
  try {
    const tools = new Map();
    const skills = [];
    const creds = new Map([['FOFA_API_KEY', 'test-key-123456']]);

    const ctx = {
      effect: (fn) => fn(),
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('skills')) cb(ctx);
      },
      get(name) {
        if (name === 'credentials') return { resolve: async (r) => creds.get(r) };
        if (name === 'workingDirectory') return { defaultDirectory: dir };
        if (name === 'skills') return { register: (s) => skills.push(s) };
        return undefined;
      },
      tools: { register: (t) => tools.set(t.name, t) },
    };

    const store = createConfigStore(ctx, {});
    const client = createFofaClient({
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/info/my') {
          return new Response(JSON.stringify({ error: false, isvip: true, vip_level: 2, fofa_point: 100, remain_free_point: 50, remain_api_query: -1 }), { status: 200 });
        }
        if (u.pathname === '/api/v1/search/stats') {
          return new Response(JSON.stringify({ error: false, size: 12, consumed_fpoint: 0, distinct: { ip: 4 }, aggs: { port: [{ name: '443', count: 8 }] } }), { status: 200 });
        }
        if (u.pathname.startsWith('/api/v1/host/')) {
          return new Response(JSON.stringify({ error: false, host: '1.1.1.1', ip: '1.1.1.1', port: [80, 443], protocol: ['http', 'https'], domain: ['a.example.com'], consumed_fpoint: 0 }), { status: 200 });
        }
        if (u.pathname === '/api/v1/search/all') {
          return new Response(
            JSON.stringify({
              error: false,
              size: 1,
              consumed_fpoint: 0,
              results: [['a.example.com', '1.2.3.4', '443', 'https', 'Login']],
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const names = registerTools({ ctx, store, client });
    mountReconSkill(ctx);
    assert.deepEqual(names, TOOL_NAMES);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'fofa-recon');
    assert.equal(typeof skills[0].source, 'string');
    assert.ok(skills[0].source.length > 0);
    assert.equal(typeof skills[0].provider, 'string');
    assert.equal(typeof skills[0].content, 'string');

    const checkTool = (toolName, args, out) => {
      assertLosslessJson(out, `${toolName}.execute`);
      assertMatchesSchema(out, tools.get(toolName).output.schema, `${toolName}.schema`);
      const meta = tools.get(toolName).output.presentationMeta(args, out);
      assertLosslessJson(meta, `${toolName}.presentationMeta`);
      const rendered = tools.get(toolName).output.render(args, out);
      assert.ok(Array.isArray(rendered) && rendered.length > 0);
      return meta;
    };

    const statusOut = await tools.get('fofa_status').execute({});
    assert.equal(statusOut.capabilities.stats, 'supported');
    assert.equal(typeof statusOut.datasetTotal, 'number');
    assert.equal(checkTool('fofa_status', {}, statusOut).kind, 'status');
    assert.match(tools.get('fofa_status').output.render({}, statusOut)[0].text, /高级会员/);

    const scoutCountOut = await tools.get('fofa_scout').execute({ mode: 'count', query: 'domain="example.com"' });
    assert.equal(checkTool('fofa_scout', { mode: 'count' }, scoutCountOut).kind, 'scout');

    const scoutStatsOut = await tools.get('fofa_scout').execute({ mode: 'stats', query: 'domain="example.com"' });
    assert.equal(scoutStatsOut.total, 12);
    assert.equal(checkTool('fofa_scout', { mode: 'stats' }, scoutStatsOut).kind, 'scout');

    const scoutHostOut = await tools.get('fofa_scout').execute({ mode: 'host', host: '1.1.1.1' });
    assert.equal(checkTool('fofa_scout', { mode: 'host' }, scoutHostOut).kind, 'scout');

    // Also test host fallback with sparse row fields (empty port/protocol/title/server)
    await store.update((d) => ({
      ...d,
      profiles: [{ ...d.profiles[0], id: 'relay-fb', name: 'RelayFB', baseUrl: 'https://relay.example.test', capabilities: { host: 'disabled', stats: 'disabled' } }],
    }), { persist: false });
    const scoutHostFallbackOut = await tools.get('fofa_scout').execute({ mode: 'host', host: '1.1.1.1', profile: 'relay-fb' });
    assert.equal(scoutHostFallbackOut.usedFallback, true);
    assert.equal(checkTool('fofa_scout', { mode: 'host' }, scoutHostFallbackOut).kind, 'scout');

    const scoutStatsFallbackOut = await tools.get('fofa_scout').execute({ mode: 'stats', query: 'domain="example.com"', profile: 'relay-fb' });
    assert.equal(scoutStatsFallbackOut.usedFallback, true);
    assert.equal(checkTool('fofa_scout', { mode: 'stats' }, scoutStatsFallbackOut).kind, 'scout');

    const queryOut = await tools.get('fofa_query').execute({ query: 'domain="example.com"' });
    assert.equal(queryOut.localStats.uniqueIps, 1);
    assert.equal(checkTool('fofa_query', { query: 'domain="example.com"' }, queryOut).kind, 'query');
    assert.match(tools.get('fofa_query').output.render({}, queryOut)[0].text, /0 F 点/);

    const collectStartOut = await tools.get('fofa_collect').execute({ action: 'start', query: 'domain="example.com"', limit: 5 });
    assert.equal(collectStartOut.written, 1);
    assert.equal(checkTool('fofa_collect', { action: 'start' }, collectStartOut).kind, 'collect');

    const collectTransformOut = await tools.get('fofa_collect').execute({ action: 'transform', jobId: collectStartOut.jobId, format: 'csv' });
    assert.equal(checkTool('fofa_collect', { action: 'transform' }, collectTransformOut).kind, 'collect');

    const collectListOut = await tools.get('fofa_collect').execute({ action: 'list' });
    assert.equal(checkTool('fofa_collect', { action: 'list' }, collectListOut).kind, 'collect');

    const iconOut = await tools.get('fofa_icon').execute({ target: '-1588080585' });
    assert.equal(iconOut.query, 'icon_hash="-1588080585"');
    assert.equal(checkTool('fofa_icon', { target: '-1588080585' }, iconOut).kind, 'icon');

    // P2/P3 regressions: scout count >10 rejected, query size=0 rejected, mixed &&/|| warning surfaced
    await assert.rejects(
      () => tools.get('fofa_scout').execute({ mode: 'count', queries: Array.from({ length: 11 }, (_, i) => `port=${80 + i}`) }),
      /单次最多支持 10 条查询/,
    );
    await assert.rejects(
      () => tools.get('fofa_query').execute({ query: 'domain="example.com"', size: 0 }),
      /size 必须是 1–10000 的正整数/,
    );
    const warnQueryOut = await tools.get('fofa_query').execute({ query: 'ip="4.2.2.1" && port="53" || port="443"' });
    assert.equal(warnQueryOut.warnings.length, 1);
    assert.match(checkTool('fofa_query', { query: 'ip="4.2.2.1" && port="53" || port="443"' }, warnQueryOut).warnings[0], /括号/);
    assert.match(tools.get('fofa_query').output.render({}, warnQueryOut)[0].text, /语法提醒/);

    // Multi-profile: tools surface account name in metadata, rendered text, collect list, and errors
    await store.update((d) => ({
      ...d,
      activeProfile: 'default',
      profiles: [
        { id: 'default', name: 'dan', baseUrl: 'https://fofa.info', credentialRef: 'FOFA_API_KEY', apiKeyEnv: 'FOFA_KEY', apiKey: '', accountEndpoint: '', fofatotoConfigPath: '', capabilities: { host: 'auto', stats: 'auto' } },
        { id: 'relay-fb', name: 'mingxing', baseUrl: 'https://relay.example.test', credentialRef: 'FOFA_API_KEY', apiKeyEnv: '', apiKey: '', accountEndpoint: '', fofatotoConfigPath: '', capabilities: { host: 'disabled', stats: 'disabled' } },
      ],
    }), { persist: false });

    const mpQueryOut = await tools.get('fofa_query').execute({ query: 'domain="example.com"' });
    assert.deepEqual(mpQueryOut.profile, { id: 'default', name: 'dan', multiProfile: true });
    assert.equal(checkTool('fofa_query', { query: 'domain="example.com"' }, mpQueryOut).profile.name, 'dan');
    assert.match(tools.get('fofa_query').output.render({}, mpQueryOut)[0].text, /^\[账号 dan\] ·/);

    const mpScoutOut = await tools.get('fofa_scout').execute({ mode: 'host', host: '1.1.1.1', profile: 'relay-fb' });
    assert.deepEqual(mpScoutOut.profile, { id: 'relay-fb', name: 'mingxing', multiProfile: true });
    assert.equal(checkTool('fofa_scout', { mode: 'host', profile: 'relay-fb' }, mpScoutOut).profile.name, 'mingxing');
    assert.match(tools.get('fofa_scout').output.render({}, mpScoutOut)[0].text, /^\[账号 mingxing\] /);

    const mpCollectOut = await tools.get('fofa_collect').execute({ action: 'start', query: 'domain="example.com"', limit: 5, profile: 'relay-fb' });
    assert.deepEqual(mpCollectOut.profile, { id: 'relay-fb', name: 'mingxing', multiProfile: true });
    assert.equal(checkTool('fofa_collect', { action: 'start', profile: 'relay-fb' }, mpCollectOut).profile.name, 'mingxing');
    assert.match(tools.get('fofa_collect').output.render({}, mpCollectOut)[0].text, /^\[账号 mingxing\] ·/);

    const mpListOut = await tools.get('fofa_collect').execute({ action: 'list' });
    assert.equal(checkTool('fofa_collect', { action: 'list' }, mpListOut).jobs.length >= 1, true);
    assert.match(tools.get('fofa_collect').output.render({}, mpListOut)[0].text, /账号 mingxing/);

    await assert.rejects(
      () => tools.get('fofa_query').execute({ query: 'ip="4.2.2.1"', fields: 'host,icon_hash' }),
      /^Error: \[dan\]|\[dan\] 当前会员等级不支持的字段：icon_hash/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('routes: /state, /profile, /policy, and /test enforce guard header and manage multi-profile state', async () => {
  let mountedHandler = null;
  const creds = new Map();
  const entry = { options: { id: 'fofatoto', name: 'dsh-fofatoto' } };
  const ctx = {
    get(name) {
      if (name === 'credentials') {
        return {
          resolve: async (r) => creds.get(r),
          set: async (r, v) => creds.set(r, v),
          unset: async (r) => creds.delete(r),
        };
      }
      if (name === 'configEditor') {
        return { entries: () => [entry], edit: async () => {} };
      }
      return undefined;
    },
  };
  const webServer = {
    register: ({ auth, handler }) => {
      assert.equal(auth, 'required');
      mountedHandler = handler;
      return () => {};
    },
  };

  const store = createConfigStore(ctx, {});
  const client = createFofaClient({
    fetchImpl: async () => new Response(JSON.stringify({ error: false, isvip: true, dailyRemaining: 50, source: 'platform' }), { status: 200 }),
  });

  registerRoutes({ ctx, webServer, store, client });

  // A request admitted by the Host still needs the plugin guard header.
  const forbidden = makeMockRes();
  await mountedHandler(makeMockReq('GET', '/plugins/dsh-fofatoto/state'), forbidden);
  assert.equal(forbidden.status, 403);

  // Add relay profile + key + activate
  const added = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, {
      action: 'save',
      name: 'My Relay',
      baseUrl: 'https://relay.example.test',
      apiKey: 'test-relay-key',
      capabilities: { host: 'disabled', stats: 'auto' },
      activate: true,
    }),
    added,
  );
  const addedJson = added.json();
  assert.equal(addedJson.ok, true);
  assert.equal(addedJson.profiles.length, 2);
  assert.equal(addedJson.configured, true);

  // Update policy
  const policyRes = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/policy', { [GUARD_HEADER]: '1' }, { maxCollectRows: 12345 }),
    policyRes,
  );
  assert.equal(policyRes.json().policy.maxCollectRows, 12345);

  // Test connection
  const testRes = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/test', { [GUARD_HEADER]: '1' }, { id: addedJson.activeProfile }),
    testRes,
  );
  const tested = testRes.json();
  assert.equal(tested.ok, true);
  assert.equal(tested.account.type, 'relay');
  assert.equal(tested.capabilities.host, 'disabled');

  // Add second and third profiles with Chinese names, delete middle one, then add another Chinese profile: must NOT overwrite profile-3!
  const addP3 = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, {
      action: 'save',
      name: '中转二号',
      baseUrl: 'https://r3.example.test',
      apiKey: 'relay-key-333333',
    }),
    addP3,
  );
  const p3Json = addP3.json();
  assert.equal(p3Json.profiles.length, 3);
  const middleId = p3Json.profiles[1].id;
  const thirdProfile = p3Json.profiles[2];

  const delMid = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, { action: 'delete', id: middleId }),
    delMid,
  );
  assert.equal(delMid.json().profiles.length, 2);

  const addChinese = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, {
      action: 'save',
      name: '小莫中转',
      baseUrl: 'https://xiaomochen.example.test',
      apiKey: 'relay-key-444444',
    }),
    addChinese,
  );
  const afterChinese = addChinese.json();
  assert.equal(afterChinese.profiles.length, 3);
  assert.equal(afterChinese.profiles.find((p) => p.id === thirdProfile.id)?.name, '中转二号');

  // Invalid short API key rejects BEFORE mutating store
  const badKeyRes = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, {
      action: 'save',
      name: 'Bad Key',
      baseUrl: 'https://bad.example.test',
      apiKey: '123',
    }),
    badKeyRes,
  );
  const badKeyJson = badKeyRes.json();
  assert.equal(badKeyJson.ok, false);
  const stateAfterBad = makeMockRes();
  await mountedHandler(makeMockReq('GET', '/plugins/dsh-fofatoto/state', { [GUARD_HEADER]: '1' }), stateAfterBad);
  assert.equal(stateAfterBad.json().profiles.length, 3);

  // /test draft capabilities & redacts raw API key from upstream error messages
  const errClient = createFofaClient({
    fetchImpl: async (url) => {
      throw new Error(`network failure contacting ${String(url)}`);
    },
  });
  let errHandler = null;
  registerRoutes({
    ctx,
    webServer: { register: ({ handler }) => { errHandler = handler; return () => {}; } },
    store,
    client: errClient,
  });
  const errTestRes = makeMockRes();
  await errHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/test', { [GUARD_HEADER]: '1' }, {
      creatingNew: true,
      baseUrl: 'https://draft.example.test',
      apiKey: 'super-secret-relay-key',
      capabilities: { host: 'enabled', stats: 'disabled' },
    }),
    errTestRes,
  );
  const errJson = errTestRes.json();
  assert.equal(errJson.ok, false);
  assert.equal(errJson.msg.includes('super-secret-relay-key'), false);
  assert.match(errJson.msg, /<REDACTED>/);

  // /policy clearing defaultFields restores DEFAULT_FIELDS and ignores null numeric fields
  const policyClearRes = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/policy', { [GUARD_HEADER]: '1' }, {
      defaultFields: '   ',
      maxCollectRows: null,
      cacheTtlSeconds: '',
    }),
    policyClearRes,
  );
  assert.equal(policyClearRes.json().ok, true);
  assert.equal(policyClearRes.json().policy.defaultFields, 'host,ip,port,protocol,title');
  assert.equal(policyClearRes.json().policy.maxCollectRows, 12345);

  // /profile rejects invalid accountEndpoint template BEFORE mutating credentials or profiles
  const beforeCredsCount = creds.size;
  const beforeProfilesCount = store.get().profiles.length;
  const badTplRes = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/profile', { [GUARD_HEADER]: '1' }, {
      action: 'save',
      name: 'Bad Template',
      baseUrl: 'https://relay-tpl.example.test',
      accountEndpoint: 'not-a-valid-url',
      apiKey: 'should-not-be-written',
    }),
    badTplRes,
  );
  assert.equal(badTplRes.json().ok, false);
  assert.match(badTplRes.json().error, /账号信息接口模板/);
  assert.equal(creds.size, beforeCredsCount);
  assert.equal(store.get().profiles.length, beforeProfilesCount);

  // /test with creatingNew: true and empty baseUrl rejects cleanly instead of defaulting to official
  const emptyUrlTest = makeMockRes();
  await mountedHandler(
    makeMockReq('POST', '/plugins/dsh-fofatoto/test', { [GUARD_HEADER]: '1' }, {
      creatingNew: true,
      baseUrl: '   ',
      apiKey: 'draft-key-123456',
    }),
    emptyUrlTest,
  );
  assert.equal(emptyUrlTest.json().ok, false);
  assert.match(emptyUrlTest.json().msg, /接口地址不合法/);
});

test('scout: count aborts cleanly, host fallback validates target and handles IPv6, and skill re-registers after dispose', async () => {
  const ctx = {};
  const store = createConfigStore(ctx, {
    apiKey: 'fixture-key',
    baseUrl: 'https://relay.example.test',
    capabilities: { host: 'disabled', stats: 'disabled' },
  });
  let countCalls = 0;
  let lastQuery = '';
  const controller = new AbortController();
  const client = {
    async fetchHost() {
      throw new CapabilityUnsupportedError('host', 'disabled');
    },
    async fetchStats() {
      throw new CapabilityUnsupportedError('stats', 'disabled');
    },
    async searchPage({ query, fields }) {
      countCalls += 1;
      lastQuery = query;
      lastFields = fields;
      if (query === 'title="abort"') {
        controller.abort(new Error('user aborted'));
        throw new Error('user aborted');
      }
      return { total: 1, size: 100, rows: [{ ip: '2001:db8::1', asn: '15169', port: '443', protocol: 'https' }], cached: false, fpointTripped: false, costReceipt: extractCostReceipt({ consumed_fpoint: 0 }) };
    },
  };
  let lastFields = '';
  const scout = createScoutTool({ ctx, store, client });
  await assert.rejects(
    () => scout.execute({ mode: 'count', queries: ['title="abort"', 'title="never"'] }, { signal: controller.signal }),
    /user aborted/u,
  );
  assert.equal(countCalls, 1);

  await assert.rejects(
    () => scout.execute({ mode: 'host', host: 'a" || ip="1.1.1.1' }),
    /合法的 IP 或域名/u,
  );
  const hostRes = await scout.execute({ mode: 'host', host: '[2001:db8::1]' });
  assert.equal(lastQuery, 'ip="2001:db8::1"');
  assert.equal(hostRes.asn, '15169');

  const statsRes = await scout.execute({ mode: 'stats', query: 'title="ok"', fields: ' port , port , invalid_dim ' });
  assert.equal(statsRes.usedFallback, true);
  assert.equal(lastFields.includes('invalid_dim'), false);
  assert.deepEqual(Object.keys(statsRes.aggs), ['port']);

  // mountReconSkill resets mounted flag when disposed so hot-reload can re-register
  const disposers = [];
  let registrations = 0;
  let injectCb;
  const skillCtx = {
    inject: (_deps, cb) => { injectCb = cb; },
    effect: (fn) => { disposers.push(fn()); },
    get: (name) => name === 'skills' ? {
      register: () => {
        registrations += 1;
        return () => {};
      },
    } : undefined,
  };
  mountReconSkill(skillCtx);
  assert.equal(registrations, 1);
  disposers.pop()();
  injectCb(skillCtx);
  assert.equal(registrations, 2);
});
