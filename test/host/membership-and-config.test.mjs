import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createConfigStore, normalizeConfig } from '../../src/host/config.js';
import { renderStatus } from '../../src/host/formatters.js';
import { maskKey, readFofatotoKey, resolveProfileKey, writeProfileKey } from '../../src/host/credentials.js';
import {
  detectAccountEndpoint,
  expandAccountEndpoint,
  isOfficialBaseUrl,
  membershipFor,
  normalizeAccountPayload,
} from '../../src/host/membership.js';

test('membership: exact discrete vip_level table (vip_level 22 Education is Personal, not Business)', () => {
  assert.equal(membershipFor(0).hostApi, false);
  assert.equal(membershipFor(0).statsApi, false);
  assert.equal(membershipFor(1).hostApi, true);
  assert.equal(membershipFor(1).statsApi, false);
  assert.equal(membershipFor(2).hostApi, true);
  assert.equal(membershipFor(2).statsApi, true);
  assert.equal(membershipFor(22).name, '教育账户');
  assert.equal(membershipFor(22).hostApi, true);
  assert.equal(membershipFor(22).statsApi, false);
  assert.equal(membershipFor(22).fieldTier, 'personal');
  assert.equal(membershipFor(99), null);
});

test('membership: detects official vs relay and normalizes official, fafaapi.info, and platform relays', () => {
  assert.equal(isOfficialBaseUrl('https://fofa.info'), true);
  assert.equal(isOfficialBaseUrl('https://en.fofa.info'), true);
  assert.equal(isOfficialBaseUrl('https://fofa.xiaomochen.tech'), false);

  assert.equal(detectAccountEndpoint({ baseUrl: 'https://fafaapi.info' }).kind, 'relay');
  assert.match(detectAccountEndpoint({ baseUrl: 'https://sub.fafaapi.info' }).template, /validate-key/);
  assert.equal(detectAccountEndpoint({ baseUrl: 'https://relay.example.com' }).kind, 'relay');

  const expanded = expandAccountEndpoint({ template: '{base_url}/custom/info' }, 'https://relay.example.com', 'k+1');
  assert.equal(expanded, 'https://relay.example.com/custom/info?key=k%2B1');

  const official = normalizeAccountPayload(
    { error: false, username: 'alice', isvip: true, vip_level: 2, fofa_point: 200, remain_free_point: 50, remain_api_query: -1 },
    { baseUrl: 'https://fofa.info', endpointKind: 'official' },
  );
  assert.equal(official.type, 'standard');
  assert.equal(official.valid, true);
  assert.equal(official.membershipName, '高级会员');

  const registeredValid = normalizeAccountPayload(
    { error: false, isvip: false, vip_level: 0, remain_api_query: 300 },
    { baseUrl: 'https://fofa.info', endpointKind: 'official' },
  );
  assert.equal(registeredValid.valid, true);
  assert.equal(registeredValid.vip, false);

  const platformRelay = normalizeAccountPayload(
    {
      error: false,
      username: '月卡-062',
      isvip: true,
      vip_level: 2,
      dailyLimit: 100,
      dailyRemaining: 98,
      remain_api_data: 1000000,
      maxExportRows: 10000,
      ratePerMinute: 30,
      source: 'platform',
      expiration: '2026-12-25T01:18:11.914Z',
    },
    { baseUrl: 'https://relay.example.test', endpointKind: 'relay' },
  );
  assert.equal(platformRelay.type, 'relay');
  assert.equal(platformRelay.todayRemaining, 98);
  assert.equal(platformRelay.dailyLimit, 100);
  assert.equal(platformRelay.maxExportRows, 10000);
  assert.equal(platformRelay.ratePerMinute, 30);
});

test('config: migrates legacy v0.1.x flat config into active profile + policy', async () => {
  const migrated = normalizeConfig({
    baseUrl: 'https://relay.example.test/',
    credentialRef: 'CUSTOM_KEY',
    maxExportRows: 8000,
    maxExportSeconds: 120,
    rateLimitSeconds: 2,
  });
  assert.equal(migrated.activeProfile, 'default');
  assert.equal(migrated.profiles[0].baseUrl, 'https://relay.example.test');
  assert.equal(migrated.profiles[0].credentialRef, 'CUSTOM_KEY');
  assert.equal(migrated.policy.maxCollectRows, 8000);
  assert.equal(migrated.policy.maxCollectSeconds, 120);
  assert.equal(migrated.policy.allowFullHistory, false);

  let editedPayload = null;
  const entry = { options: { id: 'fofatoto', name: 'dsh-fofatoto' } };
  const fakeCtx = {
    get(name) {
      if (name === 'configEditor') {
        return {
          entries: () => [entry],
          edit: async (_e, fn) => { editedPayload = fn({}); },
        };
      }
      return undefined;
    },
  };
  const store = createConfigStore(fakeCtx, migrated);
  await store.update((d) => ({ ...d, policy: { ...d.policy, cacheTtlSeconds: 60 } }));
  assert.equal(store.getPolicy().cacheTtlSeconds, 60);
  assert.equal(editedPayload.policy.cacheTtlSeconds, 60);
});

test('membership: successful transport requires recognizable account data', () => {
  const options = { baseUrl: 'https://relay.example.test', endpointKind: 'relay' };
  for (const payload of [{}, { data: {} }, { message: 'hello', success: true }]) {
    assert.throws(() => normalizeAccountPayload(payload, options), /缺少可识别的账号字段/u);
  }
  assert.equal(normalizeAccountPayload({ data: { valid: true } }, options).valid, true);
  assert.equal(normalizeAccountPayload({ data: { status: 'expired' } }, options).valid, false);
});

test('config: persistence updates serialize and merge against the latest state', async () => {
  let release;
  let started;
  const wait = new Promise((resolve) => { release = resolve; });
  const firstEntered = new Promise((resolve) => { started = resolve; });
  const entry = { options: { id: 'fofatoto' } };
  const writes = [];
  const editor = {
    entries: () => [entry],
    async edit(_entry, change) {
      writes.push(change({}));
      if (writes.length === 1) {
        started();
        await wait;
      }
    },
  };
  const ctx = { get: (name) => name === 'configEditor' ? editor : undefined };
  const store = createConfigStore(ctx, {});
  const first = store.update((draft) => ({ ...draft, policy: { ...draft.policy, maxCollectRows: 4000 } }));
  await firstEntered;
  const second = store.update((draft) => ({ ...draft, policy: { ...draft.policy, cacheTtlSeconds: 45 } }));
  release();
  await Promise.all([first, second]);
  assert.equal(store.getPolicy().maxCollectRows, 4000);
  assert.equal(store.getPolicy().cacheTtlSeconds, 45);
  assert.equal(writes.at(-1).policy.maxCollectRows, 4000);
});

test('config: profile ID wins over a unique name and ambiguous names list IDs', () => {
  const store = createConfigStore({}, {
    activeProfile: 'profile-3',
    profiles: [
      { id: 'default', name: 'dan' },
      { id: 'profile-3', name: 'mingxing' },
      { id: 'second-dan', name: 'DAN' },
      { id: 'other', name: 'default' },
    ],
  });
  assert.equal(store.getProfile('default').id, 'default');
  assert.equal(store.getProfile('  MINGXING  ').id, 'profile-3');
  assert.throws(() => store.getProfile('Dan'), /名称 "Dan" 不唯一.*default, second-dan/u);
  const config = store.get();
  const profiles = config.profiles.map((profile) => ({ ...profile, active: profile.id === config.activeProfile }));
  assert.match(renderStatus({ profile: store.getActiveProfile(), profiles }), /default \(dan\), profile-3 \(mingxing, 当前\)/u);
});

test('config: implicit credential refs avoid existing refs and explicit sharing survives', () => {
  const config = normalizeConfig({ profiles: [
    { id: 'team-a' }, { id: 'team_a' },
    { id: 'legacy-a', credentialRef: 'FOFA_API_KEY_TEAM_A' },
    { id: 'legacy-b', credentialRef: 'FOFA_API_KEY_TEAM_A' },
  ] });
  assert.deepEqual(config.profiles.map((profile) => profile.credentialRef), [
    'FOFA_API_KEY_TEAM_A_2', 'FOFA_API_KEY_TEAM_A_3', 'FOFA_API_KEY_TEAM_A', 'FOFA_API_KEY_TEAM_A',
  ]);
});

test('credentials: resolves config -> credentials -> env -> fofatoto config.toml/config.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-cred-'));
  try {
    const tomlPath = join(dir, 'config.toml');
    await writeFile(tomlPath, '[[accounts]]\nprovider = "fofa"\nkey = "from-toml-key"\n', 'utf8');
    assert.equal(await readFofatotoKey(tomlPath), 'from-toml-key');

    const jsonPath = join(dir, 'config.json');
    await writeFile(jsonPath, JSON.stringify({ key: 'from-json-key' }), 'utf8');
    assert.equal(await readFofatotoKey(jsonPath), 'from-json-key');

    const bomJsonPath = join(dir, 'bom.json');
    await writeFile(bomJsonPath, '\uFEFF' + JSON.stringify({ key: 'from-bom-json-key' }), 'utf8');
    assert.equal(await readFofatotoKey(bomJsonPath), 'from-bom-json-key');

    const hashTomlPath = join(dir, 'hash.toml');
    await writeFile(hashTomlPath, '[[accounts]]\nprovider = "fofa"\nkey = "abc#def123" # inline comment\n', 'utf8');
    assert.equal(await readFofatotoKey(hashTomlPath), 'abc#def123');

    const creds = new Map();
    const fakeCtx = {
      get: (n) => (n === 'credentials' ? {
        resolve: async (ref) => creds.get(ref),
        set: async (ref, val) => creds.set(ref, val),
        unset: async (ref) => creds.delete(ref),
      } : undefined),
    };
    const profile = { id: 'default', credentialRef: 'FOFA_API_KEY', apiKeyEnv: 'TEST_FFT_ENV_KEY', apiKey: '', fofatotoConfigPath: tomlPath };

    const fromFile = await resolveProfileKey(fakeCtx, profile);
    assert.equal(fromFile.source, 'file');
    assert.equal(fromFile.key, 'from-toml-key');

    await writeProfileKey(fakeCtx, profile, 'secret-cred-key');
    const fromCred = await resolveProfileKey(fakeCtx, profile);
    assert.equal(fromCred.source, 'credential');
    assert.equal(fromCred.hint, maskKey('secret-cred-key'));

    await writeProfileKey(fakeCtx, profile, '');
    assert.equal((await resolveProfileKey(fakeCtx, profile)).source, 'file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manifest: engines.dsh supports 0.1.7-rc.1 through 0.4.x and exports bundle/client entrypoints', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.engines?.dsh, '>=0.1.7-rc.1 <0.5.0-0');
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  for (const key of ['.', './client', './locale/*.json', './icon']) {
    assert.equal(typeof pkg.exports?.[key], 'string', `missing export "${key}"`);
  }
});
