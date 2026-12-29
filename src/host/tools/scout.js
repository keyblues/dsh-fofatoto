/**
 * `fofa_scout` — Low-cost asset reconnaissance & aggregation (`count`, `stats`, `host`).
 * Enforces official VIP membership gates, adaptive relay capability probing,
 * 0-F-point fallback to `page=1` local aggregation, and F-point Tripwire.
 */

import { MAX_SCOUT_COUNT_QUERIES, STATS_FIELDS } from '../../shared/constants.js';
import { isIpLiteral, validateStatsFields } from '../../shared/fields.js';
import { validateQuery } from '../../shared/query-lint.js';
import { text } from '../config.js';
import { MISSING_KEY_MESSAGE, resolveProfileKey } from '../credentials.js';
import { CapabilityUnsupportedError, explainApiError, normalizeHostTarget } from '../fofa-client.js';
import { computeLocalStats, renderScout } from '../formatters.js';
import { scalarOrNull } from '../membership.js';
import { COST_RECEIPT_SCHEMA, makeProfileSummary, PROFILE_SUMMARY_SCHEMA, scalarOrNullSchema, tagProfileError } from './schema-helpers.js';

function countScoutFallback(rows, total, dims) {
  const local = computeLocalStats(rows);
  const aggs = {};
  for (const dim of dims) {
    if (dim === 'port') aggs.port = local.topPorts;
    else if (dim === 'protocol') aggs.protocol = local.topProtocols;
    else if (dim === 'title') aggs.title = local.topTitles;
    else if (dim === 'country') aggs.country = local.topCountries;
    else {
      const counts = new Map();
      for (const r of rows) {
        const val = String(r?.[dim] ?? '').trim();
        if (val !== '') counts.set(val, (counts.get(val) || 0) + 1);
      }
      aggs[dim] = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([name, count]) => ({ name, count }));
    }
  }
  return {
    total,
    distinct: { ip: local.uniqueIps },
    aggs,
  };
}

export function createScoutTool({ ctx, store, client }) {
  return {
    name: 'fofa_scout',
    description: '低消耗侦察工具：count（单/多条语法规模摸底，size=1）、stats（聚合分布统计，支持官方专业版或兼容中转，不可用时自动回退本地样本聚合）、host（单 IP/主机端口与指纹画像）。全程恒锁 page=1 或专用 0-F 点端点。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          enum: ['count', 'stats', 'host'],
          description: '侦察模式：count（摸底命中数）、stats（维度聚合统计）、host（单主机画像）。',
        },
        query: { type: 'string', description: 'mode=count 或 stats 时的 FOFA 查询语句。' },
        queries: {
          type: 'array',
          maxItems: MAX_SCOUT_COUNT_QUERIES,
          items: { type: 'string' },
          description: `mode=count 时可批量摸底多条 FOFA 语句（最多 ${MAX_SCOUT_COUNT_QUERIES} 条）。`,
        },
        fields: {
          type: 'string',
          description: `mode=stats 的聚合维度（逗号分隔，默认 port,protocol,title）。支持：${STATS_FIELDS.join(',')}`,
        },
        host: { type: 'string', description: 'mode=host 时的目标 IP 或主机名。' },
        detail: { type: 'boolean', description: 'mode=host 时是否请求详细端口服务信息，默认 true。' },
        fallback: { type: 'boolean', description: '当当前账号或中转不支持 stats/host 时，是否自动回退到 page=1 检索做本地聚合，默认 true。' },
        profile: { type: 'string', description: '可选配置源 ID。' },
      },
      required: ['mode'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          profile: PROFILE_SUMMARY_SCHEMA,
          mode: { type: 'string', enum: ['count', 'stats', 'host'] },
          usedFallback: { type: 'boolean' },
          fallbackReason: { type: 'string' },
          cached: { type: 'boolean' },
          fpointTripped: { type: 'boolean' },
          warnings: { type: 'array', items: { type: 'string' } },
          costReceipt: COST_RECEIPT_SCHEMA,
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                query: { type: 'string' },
                ok: { type: 'boolean' },
                total: { type: 'integer' },
                error: { type: 'string' },
              },
              required: ['query', 'ok', 'total'],
            },
          },
          total: { type: 'integer' },
          distinct: { type: 'object', additionalProperties: true },
          aggs: { type: 'object', additionalProperties: true },
          host: { type: 'string' },
          ip: { type: 'string' },
          asn: scalarOrNullSchema('ASN'),
          org: { type: 'string' },
          countryName: { type: 'string' },
          countryCode: { type: 'string' },
          ports: { type: 'array', items: { type: 'integer' } },
          protocols: { type: 'array', items: { type: 'string' } },
          domains: { type: 'array', items: { type: 'string' } },
          products: { type: 'array', items: { type: 'string' } },
          categories: { type: 'array', items: { type: 'string' } },
          portDetails: { type: 'array', items: { type: 'object', additionalProperties: true } },
          updateTime: { type: 'string' },
        },
        required: ['profile', 'mode', 'usedFallback', 'cached', 'fpointTripped', 'warnings'],
      },
      render: (_args, value) => [{ type: 'text', text: renderScout(value) }],
      presentationMeta: (_args, value) => {
        const meta = { kind: 'scout', ...value };
        if (Array.isArray(value.domains)) meta.domains = value.domains.slice(0, 16);
        if (Array.isArray(value.portDetails)) meta.portDetails = value.portDetails.slice(0, 16);
        return meta;
      },
    },
    timeoutMs: 90000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = store.get();
      const profileCount = config.profiles.length;
      const profile = store.getProfile(text(args?.profile));
      const profileSummary = makeProfileSummary(profile, profileCount);
      let resolvedKey = '';

      try {
        const resolved = await resolveProfileKey(ctx, profile);
        resolvedKey = resolved.key;
        if (resolvedKey === '') throw new Error(MISSING_KEY_MESSAGE);

        const mode = args?.mode;
        const allowFallback = args?.fallback !== false;

        if (mode === 'count') {
          const rawList = Array.isArray(args?.queries) && args.queries.length > 0
            ? args.queries.map((q) => text(q)).filter(Boolean)
            : [text(args?.query)].filter(Boolean);
          if (rawList.length === 0) throw new Error('mode=count 时请提供 query 或 queries。');
          if (rawList.length > MAX_SCOUT_COUNT_QUERIES) {
            throw new Error(`mode=count 单次最多支持 ${MAX_SCOUT_COUNT_QUERIES} 条查询（当前传入 ${rawList.length} 条），请分批调用或使用 fofa_collect 批量采集。`);
          }
          const items = [];
          const warnings = [];
          const seenWarnings = new Set();
          let cachedAll = true;
          const costReceipt = {
            requests: 0,
            recordsFetched: 0,
            recordsReturned: 0,
            reportedConsumedFpoint: null,
            reportedRequiredFpoints: null,
            chargeSource: 'not_reported',
            fpointTripped: false,
          };
          const recordCost = (receipt, cached = false) => {
            if (!receipt) return;
            if (!cached) {
              costReceipt.requests += receipt.requests;
              costReceipt.recordsFetched += receipt.recordsFetched;
            }
            if (receipt.chargeSource === 'api_response') {
              costReceipt.chargeSource = 'api_response';
              for (const field of ['reportedConsumedFpoint', 'reportedRequiredFpoints']) {
                if (typeof receipt[field] === 'number') {
                  costReceipt[field] = (costReceipt[field] ?? 0) + receipt[field];
                }
              }
            }
            costReceipt.fpointTripped ||= receipt.fpointTripped === true;
          };

          for (const q of rawList) {
            const lint = validateQuery(q);
            if (!lint.ok) {
              items.push({ query: q, ok: false, total: 0, error: lint.errors.join(' ') });
              cachedAll = false;
              continue;
            }
            for (const w of lint.warnings) {
              if (!seenWarnings.has(w)) {
                seenWarnings.add(w);
                warnings.push(w);
              }
            }
            try {
              const res = await client.searchPage({
                profile,
                key: resolvedKey,
                policy: config.policy,
                query: lint.normalized,
                size: 1,
                fields: 'host',
                signal: exec?.signal,
              });
              if (!res.cached) cachedAll = false;
              recordCost(res.costReceipt, res.cached);
              items.push({ query: lint.normalized, ok: true, total: res.total });
            } catch (err) {
              if (exec?.signal?.aborted) throw err;
              cachedAll = false;
              recordCost(err?.costReceipt);
              items.push({ query: lint.normalized, ok: false, total: 0, error: explainApiError(err, resolvedKey) });
            }
            if (costReceipt.fpointTripped) break;
          }
          return {
            profile: profileSummary,
            mode: 'count',
            usedFallback: false,
            cached: cachedAll,
            fpointTripped: costReceipt.fpointTripped,
            warnings,
            costReceipt,
            items,
          };
        }

        if (mode === 'stats') {
          const lint = validateQuery(args?.query);
          if (!lint.ok) throw new Error(lint.errors.join(' '));
          const requestedDims = text(args?.fields, 'port,protocol,title');
          try {
            const stats = await client.fetchStats({
              profile,
              key: resolvedKey,
              policy: config.policy,
              query: lint.normalized,
              fields: requestedDims,
              signal: exec?.signal,
            });
            return {
              profile: profileSummary,
              mode: 'stats',
              usedFallback: false,
              fallbackReason: '',
              cached: Boolean(stats.cached),
              fpointTripped: stats.fpointTripped,
              warnings: lint.warnings,
              costReceipt: stats.costReceipt,
              total: stats.total,
              distinct: stats.distinct,
              aggs: stats.aggs,
            };
          } catch (err) {
            if (err instanceof CapabilityUnsupportedError && allowFallback) {
              const dims = validateStatsFields(requestedDims).valid;
              const fallbackFields = [...new Set(['ip', 'port', 'protocol', 'title', 'country', ...dims.filter((d) => d !== 'asset_type')])];
              const page = await client.searchPage({
                profile,
                key: resolvedKey,
                policy: config.policy,
                query: lint.normalized,
                size: 200,
                fields: fallbackFields.join(','),
                signal: exec?.signal,
              });
              const fb = countScoutFallback(page.rows, page.total, dims);
              return {
                profile: profileSummary,
                mode: 'stats',
                usedFallback: true,
                fallbackReason: err.message,
                cached: Boolean(page.cached),
                fpointTripped: page.fpointTripped,
                warnings: lint.warnings,
                costReceipt: page.costReceipt,
                ...fb,
              };
            }
            throw err;
          }
        }

        if (mode !== 'host') {
          throw new Error(`不支持的侦察模式：${mode}`);
        }
        const target = normalizeHostTarget(text(args?.host));
        try {
          const profileRes = await client.fetchHost({
            profile,
            key: resolvedKey,
            policy: config.policy,
            host: target,
            detail: args?.detail !== false,
            signal: exec?.signal,
          });
          return {
            profile: profileSummary,
            mode: 'host',
            usedFallback: false,
            fallbackReason: '',
            cached: Boolean(profileRes.cached),
            fpointTripped: profileRes.fpointTripped,
            warnings: [],
            costReceipt: profileRes.costReceipt,
            host: profileRes.host,
            ip: profileRes.ip,
            asn: profileRes.asn,
            org: profileRes.org,
            countryName: profileRes.countryName,
            countryCode: profileRes.countryCode,
            ports: profileRes.ports,
            protocols: profileRes.protocols,
            domains: profileRes.domains,
            products: profileRes.products,
            categories: profileRes.categories,
            portDetails: profileRes.portDetails,
            updateTime: profileRes.updateTime,
          };
        } catch (err) {
          if (err instanceof CapabilityUnsupportedError && allowFallback) {
            const fbQuery = isIpLiteral(target) ? `ip="${target}"` : `host="${target}"`;
            const page = await client.searchPage({
              profile,
              key: resolvedKey,
              policy: config.policy,
              query: fbQuery,
              size: 100,
              fields: 'host,ip,port,protocol,domain,country,country_name,asn,org,title,server',
              signal: exec?.signal,
            });
            const ports = new Set();
            const protocols = new Set();
            const domains = new Set();
            const details = [];
            let firstIp = isIpLiteral(target) ? target : '';
            let asn = null;
            let org = '';
            let countryName = '';
            let countryCode = '';
            for (const r of page.rows) {
              if (!firstIp && r.ip) firstIp = String(r.ip);
              if (asn === null) {
                const parsedAsn = scalarOrNull(r.asn);
                if (parsedAsn !== null && parsedAsn !== '') asn = parsedAsn;
              }
              if (!org && r.org) org = String(r.org);
              if (!countryName && r.country_name) countryName = String(r.country_name);
              if (!countryCode && r.country) countryCode = String(r.country);
              if (r.port !== undefined && r.port !== '') {
                const pNum = Number(r.port);
                if (Number.isInteger(pNum)) ports.add(pNum);
              }
              if (r.protocol) protocols.add(String(r.protocol));
              if (r.domain) domains.add(String(r.domain));
              const entry = {};
              if (r.port !== undefined && r.port !== '') entry.port = Number(r.port) || r.port;
              if (r.protocol) entry.protocol = r.protocol;
              if (r.title) entry.title = r.title;
              if (r.server) entry.server = r.server;
              if (Object.keys(entry).length > 0) details.push(entry);
            }
            return {
              profile: profileSummary,
              mode: 'host',
              usedFallback: true,
              fallbackReason: err.message,
              cached: Boolean(page.cached),
              fpointTripped: page.fpointTripped,
              warnings: [],
              costReceipt: page.costReceipt,
              host: target,
              ip: firstIp,
              asn,
              org,
              countryName,
              countryCode,
              ports: [...ports].sort((a, b) => a - b),
              protocols: [...protocols],
              domains: [...domains],
              products: [],
              categories: [],
              portDetails: details,
              updateTime: '',
            };
          }
          throw err;
        }
      } catch (error) {
        throw tagProfileError(new Error(explainApiError(error, resolvedKey)), profile, profileCount);
      }
    },
  };
}
