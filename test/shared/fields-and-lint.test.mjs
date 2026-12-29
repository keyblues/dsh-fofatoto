import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  apiFieldsFor,
  buildUrl,
  clampSizeForFields,
  extractHttpStatus,
  inferDomainFromHost,
  isIpLiteral,
  resolveRequestedFields,
  suggestField,
  validateStatsFields,
} from '../../src/shared/fields.js';
import { expandBatchQueries, validateQuery } from '../../src/shared/query-lint.js';

test('fields: presets, whitelist validation, tier gate, and typo suggestions', () => {
  const minimal = resolveRequestedFields({ preset: 'minimal' });
  assert.equal(minimal.valid, true);
  assert.deepEqual(minimal.fields, ['host', 'ip', 'port', 'protocol', 'title']);

  const typo = resolveRequestedFields({ fields: 'host,as_organization,ip' });
  assert.equal(typo.valid, false);
  assert.match(typo.unknown[0], /org/);

  const highRiskBlocked = resolveRequestedFields({ fields: 'host,body,structinfo' });
  assert.equal(highRiskBlocked.valid, false);
  assert.deepEqual(highRiskBlocked.blockedHighRisk, ['body', 'structinfo']);

  const tierBlocked = resolveRequestedFields({ fields: 'host,product,cname', tier: 'personal' });
  assert.equal(tierBlocked.valid, false);
  assert.deepEqual(tierBlocked.tierDenied, ['product', 'cname']);

  const tierAllowed = resolveRequestedFields({ fields: 'host,product,cname', tier: 'professional' });
  assert.equal(tierAllowed.valid, true);
  assert.equal(suggestField('updated_at'), 'lastupdatetime');
});

test('fields: stats dimension validation blocks unsupported product and fid fields locally', () => {
  const res = validateStatsFields('port,protocol,product,fid,title');
  assert.deepEqual(res.valid, ['port', 'protocol', 'title']);
  assert.deepEqual(res.invalid, ['product', 'fid']);
});

test('fields: custom configured columns override the implicit preset, with explicit requests first', () => {
  const policy = { defaultPreset: 'web', defaultFields: 'country,asn' };
  assert.deepEqual(resolveRequestedFields(policy).fields, ['country', 'asn']);
  assert.deepEqual(resolveRequestedFields({ ...policy, preset: 'minimal' }).fields, ['host', 'ip', 'port', 'protocol', 'title']);
  assert.deepEqual(resolveRequestedFields({ ...policy, fields: 'ip' }).fields, ['ip']);
  assert.ok(resolveRequestedFields({ defaultPreset: 'web' }).fields.includes('status_code'));
});

test('fields: apiFieldsFor strips url and ensures components; clampSizeForFields clamps heavy fields', () => {
  assert.equal(apiFieldsFor('url,title'), 'title,host,ip,port,protocol');
  assert.equal(clampSizeForFields(5000, 'host,ip,port'), 5000);
  assert.equal(clampSizeForFields(5000, 'host,cert,title'), 2000);
  assert.equal(clampSizeForFields(5000, 'host,header'), 2000);
  assert.equal(clampSizeForFields(5000, 'host,body'), 500);
});

test('fields: pure-JS IP literal, domain inference, buildUrl, and extractHttpStatus', () => {
  assert.equal(isIpLiteral('1.2.3.4'), true);
  assert.equal(isIpLiteral('[2001:db8::1]'), true);
  assert.equal(isIpLiteral('dead:8080'), false);
  assert.equal(isIpLiteral('cafe:443'), false);
  assert.equal(isIpLiteral('example.com'), false);
  assert.equal(inferDomainFromHost('https://sub.example.com:8443/login'), 'sub.example.com');
  assert.equal(inferDomainFromHost('1.2.3.4:8080'), '');

  assert.equal(buildUrl({ url: '  https://saved.example.com/app  ' }), 'https://saved.example.com/app');
  assert.equal(buildUrl({ host: 'a.example.com', port: 443, protocol: 'https' }), 'https://a.example.com');
  assert.equal(buildUrl({ host: 'a.example.com', port: 8443, protocol: '' }), 'https://a.example.com:8443');
  assert.equal(buildUrl({ host: 'http://a.example.com:8080', port: 8080 }), 'http://a.example.com:8080');
  assert.equal(buildUrl({ host: 'ssh://a.example.com:22', port: 22, protocol: 'ssh' }), 'ssh://a.example.com:22');
  assert.equal(buildUrl({ host: '1.2.3.4:80', port: 80, protocol: 'https' }), 'https://1.2.3.4:80');
  assert.equal(buildUrl({ host: '1.2.3.4:80', port: 80, protocol: 'tcp' }), 'tcp://1.2.3.4:80');
  assert.equal(buildUrl({ host: '2001:db8::1', port: 443, protocol: 'https' }), 'https://[2001:db8::1]');
  assert.equal(buildUrl({ host: '2001:db8::1', port: 8443, protocol: 'https' }), 'https://[2001:db8::1]:8443');

  const header = 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 302 Found\r\nServer: nginx';
  assert.equal(extractHttpStatus(header), '302');
});

test('query-lint: catches syntax errors and expands batch templates', () => {
  assert.equal(validateQuery('').ok, false);
  assert.equal(validateQuery('domain="a.com"\n&& port=80').ok, false);
  assert.equal(validateQuery('domain="unclosed').ok, false);
  assert.equal(validateQuery('(domain="a.com"').ok, false);
  assert.equal(validateQuery('domain="a.com" &&').ok, false);

  const mixed = validateQuery('domain="a.com" && port=80 || port=443');
  assert.equal(mixed.ok, true);
  assert.equal(mixed.warnings.length, 1);

  assert.deepEqual(
    expandBatchQueries({ template: 'domain="{}"', queries: ['# comment', '', 'a.com', 'b.com'] }),
    ['domain="a.com"', 'domain="b.com"'],
  );
});
