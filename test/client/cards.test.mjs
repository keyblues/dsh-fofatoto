import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { TOOL_NAMES } from '../../src/shared/constants.js';
import { extractCostReceipt } from '../../src/host/fofa-client.js';
import { renderCollect, renderQuery, renderScout } from '../../src/host/formatters.js';

function makeReact() {
  let cells = [];
  let cursor = 0;
  return {
    begin() {
      cursor = 0;
    },
    reset() {
      cells = [];
      cursor = 0;
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        },
      };
    },
    useState(initial) {
      const idx = cursor++;
      if (cells[idx] === undefined) cells[idx] = initial;
      return [
        cells[idx],
        (next) => {
          cells[idx] = typeof next === 'function' ? next(cells[idx]) : next;
        },
      ];
    },
    useMemo: (fn) => fn(),
    useRef(val) {
      const idx = cursor++;
      if (cells[idx] === undefined) cells[idx] = { current: val };
      return cells[idx];
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return;
  if (Array.isArray(node)) {
    for (const c of node) walk(c, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  walk(node.props?.children, visit);
}

function find(tree, predicate) {
  let hit = null;
  walk(tree, (n) => {
    if (hit === null && predicate(n)) hit = n;
  });
  return hit;
}

function byClass(tree, name) {
  const hits = [];
  walk(tree, (n) => {
    const cls = n.props?.className;
    if (typeof cls === 'string' && cls.split(' ').includes(name)) hits.push(n);
  });
  return hits;
}

function textsOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textsOf);
  if (typeof node === 'object') return textsOf(node.props?.children);
  return [];
}

function makeDisclosure() {
  let expanded = false;
  return () => ({ expanded, toggle: () => { expanded = !expanded; } });
}

function mount(react, card, props, withOwner = true) {
  const useDisclosure = makeDisclosure();
  const view = withOwner ? { ...props, useDisclosure } : { ...props };
  react.reset();
  react.begin();
  const collapsed = card(view);
  return {
    collapsed,
    expanded() {
      const head = find(collapsed, (n) => n.props?.['data-disclosure-row'] !== undefined);
      assert.ok(head, 'disclosure row exists');
      head.props.onClick();
      react.begin();
      return card(view);
    },
  };
}

async function loadClient({ modules, primitives } = {}) {
  const react = makeReact();
  const registrations = [];
  const dictionaries = [];
  const styles = new Set();
  const disposers = [];
  let definition;

  globalThis.window = { __ModuleLoader__: { load: (loaded) => { definition = loaded; } } };
  globalThis.document = {
    documentElement: { lang: 'zh' },
    head: { appendChild: (tag) => styles.add(tag) },
    createElement: () => ({ dataset: {}, remove() { styles.delete(this); } }),
  };

  await import(`../../client.js?t=${Date.now()}_${Math.random()}`);
  assert.equal(definition.id, 'dsh-fofatoto');
  const app = definition.factory((name) => {
    if (name === 'react') return react;
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client' && primitives !== undefined) return primitives;
    throw new Error(`unexpected require ${name}`);
  });
  assert.deepEqual(app.inject, ['slots', 'locale']);

  const declared = {
    effect: (body) => { disposers.push(body()); },
    locale: {
      bind: () => (k) => k,
      register: (ns, dict) => { dictionaries.push({ ns, dict }); return () => dictionaries.pop(); },
    },
    slots: {
      inject: (_n, cb) => cb(),
      register: (options, component) => { registrations.push({ options, component }); return () => {}; },
    },
  };
  // Cordis mixes `get` into every context; services reach it only through that
  // accessor. Any other undeclared property trips the inject guard exactly as it
  // does in the browser, which is what activation must never do.
  declared.get = (name) => (name === 'modules' ? modules : undefined);
  const ctx = new Proxy(declared, {
    get(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop);
    },
    has(target, prop) { return Reflect.has(target, prop); },
  });

  app.apply(ctx);

  function dispose() {
    while (disposers.length) disposers.pop()();
  }
  return { registrations, dictionaries, react, definition, styles, dispose };
}

test('client: DSH 0.3+ owns the stylesheet and older clients clean up their style tag', async () => {
  const css = (await readFile(new URL('../../src/client/styles.css', import.meta.url), 'utf8')).replace(/\r\n/gu, '\n').trim();
  const modern = await loadClient({ modules: { activeRecords: () => [] } });
  const sheets = modern.definition.meta().stylesheets;
  assert.deepEqual(Object.keys(sheets), ['src/client/styles.css']);
  assert.equal(sheets['src/client/styles.css'].text({}), css);
  assert.equal(modern.styles.size, 0);
  const config = modern.registrations.find(({ options }) => options.name === 'plugins.bundle.config');
  assert.equal(config.options.label(), 'FOFA 连接管理');
  document.documentElement.lang = 'en';
  assert.equal(config.options.label(), 'FOFA Connections');
  modern.dispose();
  assert.equal(modern.dictionaries.length, 0);

  const legacy = await loadClient({ modules: {} });
  assert.equal(legacy.styles.size, 1);
  const [style] = legacy.styles;
  assert.equal(style.dataset.plugin, 'dsh-fofatoto');
  assert.equal(style.textContent, css);
  legacy.dispose();
  assert.equal(legacy.styles.size, 0);

  // A client without the `modules` service keeps the plugin-owned style element
  // instead of failing activation.
  const unprovided = await loadClient();
  assert.equal(unprovided.styles.size, 1);
});

test('client: a DSH connection rejection replaces the settings form without echoing response text', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'plugins.bundle.config').component;
  const effects = [];
  react.useEffect = (fn) => effects.push(fn);
  const render = () => { react.begin(); return card({ view: 'page' }); };
  const replies = [
    new Response('untrusted connection details', { status: 401 }),
    Response.json({ ok: true, profiles: [{ id: 'primary', name: 'Primary' }] }),
    new Response('untrusted connection details', { status: 403 }),
  ];
  const mocked = t.mock.method(globalThis, 'fetch', async () => replies.shift());
  render();
  const unmount = effects[0]();
  await new Promise(setImmediate);
  assert.deepEqual(textsOf(render()), ['请重新连接 DSH，然后再次打开插件设置。']);
  unmount();

  react.reset();
  render();
  effects.at(-1)();
  await new Promise(setImmediate);
  const button = (text) => find(render(), (n) => n.type === 'button' && textsOf(n).includes(text));
  const keyInput = () => find(render(), (n) => n.props?.className === 'fft_input fft_inputWithBtn');
  button('显示').props.onClick();
  keyInput().props.onChange({ target: { value: 'fixture-draft' } });
  assert.equal(keyInput().props.type, 'text');
  button('+ 新增配置源').props.onClick();
  assert.equal(keyInput().props.type, 'password');
  assert.equal(keyInput().props.value, '');
  button('Primary').props.onClick();
  keyInput().props.onChange({ target: { value: 'fixture-draft' } });
  button('保存配置').props.onClick();
  await new Promise(setImmediate);
  const denied = render();
  assert.equal(denied.props.role, 'alert');
  assert.deepEqual(textsOf(denied), ['DSH 拒绝访问插件设置，请检查当前连接的权限。']);
  assert.equal(keyInput(), null);
  assert.equal(mocked.mock.callCount(), 3);
  for (const call of mocked.mock.calls) {
    const [, options] = call.arguments;
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'error');
  }
});

test('client: saving policy never moves a draft key to a different profile', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'plugins.bundle.config').component;
  const effects = [];
  react.useEffect = (fn) => effects.push(fn);
  const render = () => { react.begin(); return card({ view: 'page' }); };
  const button = (text) => find(render(), (n) => n.type === 'button' && textsOf(n).includes(text));
  const key = () => find(render(), (n) => n.props?.className === 'fft_input fft_inputWithBtn');
  const url = () => find(render(), (n) => n.props?.inputMode === 'url');
  const initial = {
    ok: true, activeProfile: 'primary', policy: {},
    profiles: [{ id: 'primary', name: 'Primary', baseUrl: 'https://primary.example.test' }],
  };
  const replacement = {
    ...initial, activeProfile: 'other',
    profiles: [{ id: 'other', name: 'Other', baseUrl: 'https://other.example.test' }],
  };
  const replies = [initial, initial, replacement];
  const mocked = t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  render();
  effects[0]();
  await new Promise(setImmediate);
  button('+ 新增配置源').props.onClick();
  url().props.onChange({ target: { value: 'https://draft.example.test' } });
  key().props.onChange({ target: { value: 'fixture-draft' } });
  button('显示').props.onClick();
  byClass(render(), 'fft_advancedToggle')[0].props.onClick();
  button('保存策略').props.onClick();
  await new Promise(setImmediate);
  assert.equal(url().props.value, 'https://draft.example.test');
  assert.equal(key().props.value, 'fixture-draft');
  assert.equal(key().props.type, 'password');

  button('Primary').props.onClick();
  key().props.onChange({ target: { value: 'fixture-primary' } });
  button('保存策略').props.onClick();
  await new Promise(setImmediate);
  assert.equal(url().props.value, 'https://other.example.test');
  assert.equal(key().props.value, '');
  for (const { arguments: [, request] } of mocked.mock.calls.slice(1)) {
    assert.doesNotMatch(request.body, /fixture-|apiKey/u);
  }
});

test('client: connection edits invalidate receipts, official settings clear relay overrides and policy drafts survive', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'plugins.bundle.config').component;
  const effects = [];
  react.useEffect = (fn) => effects.push(fn);
  const render = () => { react.begin(); return card({ view: 'page' }); };
  const state = {
    ok: true, activeProfile: 'one', policy: { maxCollectSeconds: 240 },
    profiles: [{
      id: 'one', active: true, configured: true, baseUrl: 'https://relay.example.test',
      accountEndpoint: 'https://account.example.test/check', capabilities: { host: 'disabled', stats: 'enabled' },
    }],
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!init.body) return Response.json(state);
    const body = JSON.parse(init.body);
    requests.push(body);
    if (url.endsWith('/test')) return Response.json({ ok: true, accountHost: 'account.example.test' });
    return Response.json({ ...state, reconfigApplied: false, profiles: [{ ...state.profiles[0], ...body }] });
  });
  const click = async (text) => {
    find(render(), (n) => n.type === 'button' && textsOf(n).includes(text)).props.onClick();
    await new Promise(setImmediate);
  };
  render();
  effects[0]();
  await new Promise(setImmediate);
  await click('测试连接');
  assert.ok(textsOf(render()).includes('account.example.test'));
  byClass(render(), 'fft_select')[0].props.onChange({ target: { value: 'auto' } });
  assert.equal(byClass(render(), 'fft_receiptCard').length, 0);
  await click('测试连接');
  await click('官方 (fofa.info)');
  assert.equal(byClass(render(), 'fft_receiptCard').length, 0);
  assert.equal(byClass(render(), 'fft_relayBox').length, 0);
  assert.ok(!textsOf(render()).includes('连接正常'));
  await click('测试连接');
  byClass(render(), 'fft_advancedToggle')[0].props.onClick();
  const budget = () => find(render(), (n) => n.props?.max === 540);
  budget().props.onChange({ target: { value: '35' } });
  await click('保存配置');
  for (const request of requests.slice(-2)) {
    assert.equal(request.baseUrl, 'https://fofa.info');
    assert.equal(request.accountEndpoint, '');
    assert.deepEqual(request.capabilities, { host: 'auto', stats: 'auto' });
  }
  assert.equal(budget().props.value, 35);
  assert.match(textsOf(render()).join(' '), /仅本次运行生效/u);
});

test('client: closing the DSH settings page aborts the pending state read', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'plugins.bundle.config').component;
  let unmount;
  react.useEffect = (fn) => { unmount = fn(); };
  const mocked = t.mock.method(globalThis, 'fetch', (_path, { signal }) => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  card({ view: 'page' });
  const signal = mocked.mock.calls[0].arguments[1].signal;
  assert.equal(signal?.aborted, false);
  unmount();
  assert.equal(signal.aborted, true);
  await new Promise(setImmediate);
});

test('client: registers SettingsCard and all 5 keyed tool.call.toolview slots', async () => {
  const { registrations, dictionaries } = await loadClient();
  const configSlot = registrations.filter((r) => r.options.name === 'plugins.bundle.config');
  assert.equal(configSlot.length, 1);
  assert.equal(configSlot[0].options.key, 'dsh-fofatoto');

  const toolviews = registrations.filter((r) => r.options.name === 'tool.call.toolview');
  assert.deepEqual(toolviews.map((r) => r.options.key), TOOL_NAMES);
  assert.equal(dictionaries[0].ns, 'dsh-fofatoto');
});

test('client: SettingsCard handles multi-profile state, inline confirmation, test receipt, and upstream link', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'plugins.bundle.config').component;
  const initialState = {
    ok: true,
    editable: true,
    activeProfile: 'default',
    profiles: [
      { id: 'default', name: '默认源', baseUrl: 'https://fofa.info', configured: true, source: 'credential', hint: '••••1234', capabilities: { host: 'auto', stats: 'auto' }, active: true },
    ],
    policy: { defaultPreset: 'minimal', defaultFields: 'host,ip', maxCollectRows: 50000, maxCollectSeconds: 240, rateLimitSeconds: 5, cacheTtlSeconds: 120, allowFullHistory: false, allowHighTierFields: false, outputDir: '' },
  };
  const testReply = {
    ok: true,
    latencyMs: 120,
    account: { type: 'relay', valid: true, membershipName: '月卡', todayRemaining: 99, remainApiQuery: 100, expiration: '2026-12-25' },
    capabilities: { host: 'unsupported', stats: 'unsupported', pageLock: 1 },
  };
  const queue = [initialState, testReply, { ...initialState, profiles: [{ ...initialState.profiles[0], configured: false, source: 'none', hint: '' }] }];
  const mockedFetch = t.mock.method(globalThis, 'fetch', async () => Response.json(queue.shift()));
  const effects = [];
  react.useEffect = (fn) => effects.push(fn);

  const render = () => { react.begin(); return card({ view: 'page' }); };
  render();
  effects[0]();
  await new Promise((r) => setTimeout(r, 10));

  const tree = render();
  const link = find(tree, (n) => n.type === 'a');
  assert.equal(link.props.href, 'https://github.com/keyblues/fofatoto');

  // Test connection -> shows receipt card and passes draft capabilities + creatingNew
  const testBtn = find(tree, (n) => n.type === 'button' && textsOf(n).includes('测试连接'));
  testBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  const testReqBody = JSON.parse(mockedFetch.mock.calls[1].arguments[1].body);
  assert.deepEqual(testReqBody.capabilities, { host: 'auto', stats: 'auto' });
  assert.equal(testReqBody.creatingNew, false);

  const afterTest = render();
  assert.ok(byClass(afterTest, 'fft_receiptCard').length === 1);
  assert.match(textsOf(afterTest).join(' '), /120 ms/);

  // Toggle Advanced Policy -> shows maxCollectSeconds & defaultFields controls
  const advBtn = find(afterTest, (n) => n.type === 'button' && n.props?.className === 'fft_advancedToggle');
  assert.ok(advBtn, 'advanced policy toggle renders');
  advBtn.props.onClick();
  const advTree = render();
  const advTexts = textsOf(advTree).join(' ');
  assert.match(advTexts, /时间预算/);
  assert.ok(textsOf(advTree).includes('默认字段'));
  assert.ok(find(advTree, (n) => n.type === 'input' && n.props?.value === 'host,ip'));
  assert.ok(find(advTree, (n) => n.type === 'input' && n.props?.value === 240));

  // Clear key triggers inline confirmation instead of window.confirm
  const clearBtn = find(advTree, (n) => n.type === 'button' && textsOf(n).includes('清除 Key'));
  clearBtn.props.onClick();
  const confirmTree = render();
  const confirmBtn = find(confirmTree, (n) => n.type === 'button' && textsOf(n).includes('确认执行'));
  assert.ok(confirmBtn, 'inline confirm button renders');
  confirmBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mockedFetch.mock.callCount(), 3);
});

test('client: all 5 tool cards render collapsed/expanded states, shimmer, F-point alert, and local transform badge', async () => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'tool.call.toolview').component;

  // 1. fofa_query with localStats, rowCount vs preview count, F-point warning badge, multi-profile badge, & dynamic columns
  const qMounted = mount(react, card, {
    toolName: 'fofa_query',
    phase: 'result',
    block: {
      isError: false,
      meta: {
        kind: 'query',
        profile: { id: 'default', name: 'dan', multiProfile: true },
        query: 'domain="example.com"',
        total: 120,
        size: 100,
        fields: 'host,ip,port',
        cached: true,
        fpointTripped: true,
        warnings: ['同一层级混用了 && 与 ||，建议用括号明确运算优先级。'],
        costReceipt: { reportedConsumedFpoint: 3 },
        localStats: { uniqueIps: 1, topPorts: [{ name: '443', count: 1 }], topProtocols: [{ name: 'https', count: 1 }] },
        rowCount: 100,
        rows: [{ host: 'a.example.com', ip: '1.2.3.4', port: '443' }],
      },
      content: [{ type: 'text', text: 'Full formatted result stored at /tmp/spill' }],
    },
  });
  assert.match(textsOf(qMounted.collapsed).join(' '), /\[dan\] domain="example\.com"/);
  const qTree = qMounted.expanded();
  assert.ok(byClass(qTree, 'fft_table').length === 1);
  const qTexts = textsOf(qTree).join(' ');
  assert.match(qTexts, /dan/);
  assert.match(qTexts, /缓存命中/);
  assert.match(qTexts, /完整结果已落盘/);
  assert.match(qTexts, /100 \(预览 1\)/);
  assert.match(qTexts, /⚠ 3 F-pt/);
  assert.match(qTexts, /建议用括号/);
  assert.equal(/\b0 F-pt\b/.test(qTexts), false);

  // 2. fofa_scout stats & host (multi-profile account tag)
  const sMounted = mount(react, card, {
    toolName: 'fofa_scout',
    phase: 'result',
    block: {
      isError: false,
      meta: { kind: 'scout', mode: 'stats', profile: { id: 'profile-3', name: 'mingxing', multiProfile: true }, usedFallback: true, fallbackReason: '404', total: 8, aggs: { port: [{ name: '443', count: 8 }] } },
    },
  });
  assert.match(textsOf(sMounted.collapsed).join(' '), /\[mingxing\] stats/);
  const sTree = sMounted.expanded();
  assert.ok(byClass(sTree, 'fft_barGroup').length === 1);
  assert.match(textsOf(sTree).join(' '), /账号: mingxing/);

  // 3. fofa_collect with fpointTripped + transform badge + multi-profile badge
  const cMounted = mount(react, card, {
    toolName: 'fofa_collect',
    phase: 'result',
    block: {
      isError: false,
      meta: {
        kind: 'collect',
        action: 'transform',
        profile: { id: 'default', name: 'dan', multiProfile: true },
        jobId: 'job_1',
        path: '/tmp/out.txt',
        format: 'txt',
        query: 'port=443',
        total: 10,
        written: 5,
        stoppedReason: 'fpoint-guard',
        fpointTripped: true,
        durationMs: 12,
      },
    },
    openFile: () => {},
  });
  assert.match(textsOf(cMounted.collapsed).join(' '), /\[dan\] port=443/);
  const cTree = cMounted.expanded();
  assert.match(textsOf(cTree).join(' '), /0 额度本地加工/);
  assert.match(textsOf(cTree).join(' '), /消耗了 F 点/);
  assert.match(textsOf(cTree).join(' '), /dan \(default\)/);

  // 4. fofa_status & fofa_icon & running shimmer
  const stTree = mount(react, card, {
    toolName: 'fofa_status',
    phase: 'result',
    block: {
      isError: false,
      meta: {
        kind: 'status',
        httpStatus: 200,
        source: 'credential',
        profile: { id: 'default', name: '默认源' },
        account: { type: 'standard', valid: true, todayRemaining: 10 },
        capabilities: { host: 'supported', stats: 'unsupported' },
        datasetTotal: 7,
        datasets: Array.from({ length: 5 }, (_, i) => ({ jobId: `job_${i}`, written: 10, format: 'jsonl', query: 'port=80' })),
      },
    },
  }).expanded();
  assert.ok(byClass(stTree, 'fft_metricStrip').length === 1);
  assert.match(textsOf(stTree).join(' '), /工作区数据集 \(7\)/);
  assert.match(textsOf(stTree).join(' '), /\+2 个未展示/);

  const iconTree = mount(react, card, {
    toolName: 'fofa_icon',
    phase: 'result',
    block: { isError: false, meta: { kind: 'icon', iconHash: '-123', md5: 'abc', bytes: 64, sourceType: 'hash', source: '-123', query: 'icon_hash="-123"' } },
  }).expanded();
  assert.match(textsOf(iconTree).join(' '), /icon_hash="-123"/);

  // Running shimmer mirrors text and includes explicit profile prefix
  const running = mount(react, card, {
    toolName: 'fofa_query',
    phase: 'running',
    block: { call: { argsRaw: '{"query":"port=443","profile":"mingxing"}' } },
  }, false).collapsed;
  const shimmerTexts = [];
  walk(running, (n) => {
    if (n.props?.['data-shimmer-text'] !== undefined) shimmerTexts.push(n.props['data-shimmer-text']);
  });
  assert.equal(shimmerTexts[0], 'FOFA 检索');
  assert.equal(shimmerTexts[1], '[mingxing] port=443');
});

test('client: report zero for omitted charges, show every scout tripwire and avoid false spill notices', async () => {
  const { registrations, react } = await loadClient();
  const expand = (toolName, meta, text = '') => {
    const card = registrations.find((r) => r.options.key === toolName).component;
    return mount(react, card, { toolName, phase: 'result', block: { meta, content: [{ type: 'text', text }] } }).expanded();
  };
  const query = {
    kind: 'query', total: 100, rowCount: 100, fields: 'host', query: 'fixture',
    rows: Array.from({ length: 20 }, (_, i) => ({ host: 'row-' + i })),
    costReceipt: extractCostReceipt({}), fpointTripped: false,
  };
  const tree = expand('fofa_query', query, 'Spill prevention');
  assert.equal(byClass(tree, 'fft_note').length, 0);
  assert.ok(textsOf(tree).includes('0 F-pt'));
  assert.ok(textsOf(tree).includes('复制预览目标'));
  const text = renderQuery({ ...query, rows: Array(100).fill(query.rows[0]) });
  assert.match(text, /0 F 点/u);
  assert.match(text, /75 条未展示/u);
  const charged = { fpointTripped: true, costReceipt: extractCostReceipt({ consumed_fpoint: 2 }) };
  assert.doesNotMatch(renderQuery({ ...query, ...charged }), /fofa_collect/u);
  const job = { action: 'start', jobId: 'sample', format: 'txt', written: 5, partial: true, resumable: true };
  assert.match(renderCollect({ ...job, reportedConsumedFpoint: null }), /0 F 点/u);
  const stopped = renderCollect({ ...job, fpointTripped: true, reportedConsumedFpoint: 2 });
  assert.match(stopped, /已消耗 2 F 点/u);
  assert.doesNotMatch(stopped, /resume/u);
  for (const mode of ['count', 'stats', 'host']) {
    const data = { kind: 'scout', mode, items: [{ ok: true, total: 1, query: 'fixture' }], total: 1, host: 'fixture' };
    assert.match(renderScout({ ...data, costReceipt: extractCostReceipt({}) }), /0 F 点/u);
    const model = { ...data, ...charged };
    assert.match(renderScout(model), /已消耗 2 F 点/u);
    assert.match(textsOf(expand('fofa_scout', model)).join(' '), /消耗了 F 点/u);
  }
});

test('client: local exports distinguish source completeness, skipped rows and list preview counts', async () => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.key === 'fofa_collect').component;
  const show = (data) => mount(react, card, {
    toolName: 'fofa_collect', phase: 'result', block: { meta: { kind: 'collect', ...data } },
  });
  const list = show({ action: 'list', totalJobs: 31, jobs: Array(15).fill({}) });
  assert.ok(textsOf(list.collapsed).includes('31 (预览 15)'));
  const view = show({
    action: 'transform', total: 20, written: 8, stoppedReason: 'complete', partial: false,
    sourcePartial: true, sourceStoppedReason: 'time-budget', missingKeyRows: 3, skippedEmptyRows: 2,
  });
  const expanded = view.expanded();
  const notes = textsOf(byClass(expanded, 'fft_note'));
  assert.ok(notes.some((s) => s.includes('源数据集未完成') && s.includes('时间预算')));
  assert.ok(notes.some((s) => s.includes('未参与去重') && s.endsWith('3')));
  assert.ok(notes.some((s) => s.includes('TXT') && s.endsWith('2')));
  assert.equal(byClass(expanded, 'fft_progressBar').length, 0);
});

test('client: all tool cards place one host InspectButton after the expanded output', async () => {
  const { registrations, react } = await loadClient({ primitives: { InspectButton: 'host-inspect' } });
  const isInspect = (node) => node.type === 'host-inspect';
  for (const { options, component } of registrations.filter((r) => r.options.name === 'tool.call.toolview')) {
    const props = { toolName: options.key, phase: 'result', block: { content: [{ type: 'text', text: 'ok' }] } };
    const inspect = () => assert.fail('inspect should not run during render');
    const view = mount(react, component, { ...props, inspect });
    assert.equal(view.collapsed.props['data-inspect-scope'], '');
    assert.equal(find(view.collapsed, isInspect), null);

    const tree = view.expanded();
    assert.equal(tree.props['data-inspect-scope'], '');
    const button = find(tree, isInspect);
    assert.ok(button);
    const body = byClass(tree, 'fft_bodyWrap')[0];
    assert.equal(body.props.children.at(-1), button, 'only one entry, after the output');
    assert.equal(button.props.label, '查看');
    assert.equal(button.props.onClick, inspect);
    assert.equal(byClass(tree, 'fft_inspectFallback').length, 0);

    const withoutInspect = mount(react, component, props).expanded();
    assert.equal(find(withoutInspect, isInspect), null);
    const output = byClass(withoutInspect, 'fft_ioCard')[0];
    assert.equal(byClass(withoutInspect, 'fft_bodyWrap')[0].props.children, output, 'no empty action bar');
  }
});

test('client: Inspect follows the current call independently of disclosure and file actions', async () => {
  const { registrations, react } = await loadClient({ primitives: { InspectButton: 'host-inspect' } });
  const card = registrations.find((r) => r.options.key === 'fofa_collect').component;
  const calls = [];
  const render = (id) => {
    react.begin();
    return card({
      toolName: 'fofa_collect', phase: 'result',
      block: {
        meta: { kind: 'collect', path: id },
        content: [{ type: 'text', text: 'Full formatted result stored at /tmp/spill' }],
      },
      inspect: () => calls.push(id),
      openFile: () => calls.push('file'),
      useDisclosure: () => ({ expanded: true, toggle: () => calls.push('toggle') }),
    });
  };
  document.documentElement.lang = 'en';
  const first = render('first');
  const second = render('second');
  assert.deepEqual(calls, []);
  for (const tree of [first, second]) {
    const children = byClass(tree, 'fft_bodyWrap')[0].props.children;
    assert.equal(children.at(-2).props.className, 'fft_note');
    assert.equal(children.at(-1).props.label, 'Inspect');
    children.at(-1).props.onClick();
  }
  assert.deepEqual(calls, ['first', 'second']);
  byClass(first, 'fft_detailsPath')[0].props.onClick();
  assert.deepEqual(calls, ['first', 'second', 'file']);
});

test('client: older hosts get a keyboard-accessible native button only when inspect is callable', async () => {
  for (const primitives of [undefined, {}]) {
    const { registrations, react } = await loadClient({ primitives });
    const card = registrations.find((r) => r.options.key === 'fofa_status').component;
    const props = { toolName: 'fofa_status', phase: 'result', block: { isError: true } };
    let calls = 0;
    const view = mount(react, card, { ...props, inspect: () => { calls += 1; } }, false);
    assert.equal(byClass(view.collapsed, 'fft_inspectFallback').length, 0);
    const tree = view.expanded();
    const [button] = byClass(tree, 'fft_inspectFallback');
    assert.equal(button.type, 'button');
    assert.equal(button.props.type, 'button');
    assert.equal(find(button, (n) => n.type === 'svg').props['aria-hidden'], 'true');
    assert.deepEqual(textsOf(button), ['查看']);
    const [row] = byClass(tree, 'fft_row');
    assert.equal(byClass(row, 'fft_inspectFallback').length, 0);
    button.props.onClick();
    assert.equal(calls, 1);
    const missing = mount(react, card, { ...props, inspect: true }).expanded();
    assert.equal(byClass(missing, 'fft_inspectFallback').length, 0);
  }
});

test('client: stylesheet uses DSH host theme tokens only', async () => {
  const css = await readFile(new URL('../../src/client/styles.css', import.meta.url), 'utf8');
  assert.equal(/#[0-9a-f]{3,8}|rgba?\(/iu.test(css), false, 'CSS should not hardcode hex or rgb colors');
});

test('client: legacy clipboard fallback only reports a successful copy', async (t) => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.name === 'tool.call.toolview').component;
  const props = {
    toolName: 'fofa_icon',
    phase: 'result',
    block: { meta: { kind: 'icon', query: 'icon_hash="42"', iconHash: '42', sourceType: 'hash', source: '42' } },
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
  };
  const render = () => { react.begin(); return card(props); };
  const clipboard = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  t.after(() => {
    if (clipboard) Object.defineProperty(globalThis, 'navigator', clipboard);
    else delete globalThis.navigator;
  });

  const button = () => byClass(render(), 'fft_copyBtn')[0];
  button().props.onClick();
  assert.deepEqual(textsOf(button()), ['复制语句']);

  let fallbackSuccess = false;
  let removed = 0;
  let inserted;
  document.body = { appendChild: (area) => { inserted = area; } };
  document.createElement = () => ({
    style: {}, select() {}, setAttribute() {},
    remove: () => { removed += 1; },
  });
  document.execCommand = (command) => {
    assert.equal(command, 'copy');
    assert.equal(inserted.value, props.block.meta.query);
    assert.equal(inserted.readOnly, true);
    return fallbackSuccess;
  };
  button().props.onClick();
  assert.deepEqual(textsOf(button()), ['复制语句']);
  fallbackSuccess = true;
  button().props.onClick();
  assert.deepEqual(textsOf(button()), ['已复制']);
  assert.equal(removed, 2);
});

test('client: CollectCard falls back cleanly for missing or unknown stoppedReason', async () => {
  const { registrations, react } = await loadClient();
  const card = registrations.find((r) => r.options.key === 'fofa_collect').component;
  const show = (meta) => mount(react, card, {
    toolName: 'fofa_collect',
    phase: 'result',
    block: { meta: { kind: 'collect', ...meta } },
  }).expanded();

  const missingTree = show({ action: 'start', jobId: 'job_missing', written: 1, total: 1, partial: false });
  assert.equal(textsOf(missingTree).join(' ').includes('tool.reason.'), false);
  assert.ok(textsOf(missingTree).includes('完成'));

  const unknownTree = show({ action: 'start', jobId: 'job_unknown', written: 1, total: 2, partial: true, stoppedReason: 'custom-stop' });
  assert.equal(textsOf(unknownTree).join(' ').includes('tool.reason.'), false);
  assert.ok(textsOf(unknownTree).includes('custom-stop'));

  const listTree = show({ action: 'list', totalJobs: 1, jobs: [{ jobId: 'j1', written: 1, format: 'jsonl', query: 'port=80' }] });
  assert.equal(textsOf(listTree).join(' ').includes('tool.reason.'), false);
});
