/**
 * `fofa_query` — Interactive zero-F-point asset query (`page=1` hard-locked).
 * Validates query syntax & membership field tiers locally, hits session TTL cache,
 * computes local distribution metrics, and formats AI-First compact views.
 */

import { FIELD_PRESETS } from '../../shared/constants.js';
import { ALL_SELECTABLE_FIELDS, resolveRequestedFields } from '../../shared/fields.js';
import { validateQuery } from '../../shared/query-lint.js';
import { text } from '../config.js';
import { MISSING_KEY_MESSAGE, resolveProfileKey } from '../credentials.js';
import { explainApiError } from '../fofa-client.js';
import { boundedPreviewRows, computeLocalStats, renderQuery } from '../formatters.js';
import { resolveOfficialFieldTier } from '../membership.js';
import { COST_RECEIPT_SCHEMA, makeProfileSummary, PROFILE_SUMMARY_SCHEMA, tagProfileError } from './schema-helpers.js';

export function createQueryTool({ ctx, store, client }) {
  return {
    name: 'fofa_query',
    description: '执行单页 FOFA 检索（硬锁 page=1，0 F 点）。支持字段预设、本地语法/字段校验、短时缓存与纯本地分布统计。全量导出或深拉请使用 fofa_collect。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'FOFA 查询语句，例如 domain="example.com" && port="443"' },
        size: { type: 'integer', description: '返回条数（1–10000，含 cert/banner/header 自动限 <=2000），默认 50。' },
        preset: {
          type: 'string',
          enum: Object.keys(FIELD_PRESETS),
          description: '字段预设：minimal / web / infra / cert / fingerprint（省略 fields 时生效）。',
        },
        fields: {
          type: 'string',
          description: `逗号分隔返回字段（含本地合成 url，格式为 <protocol>://<host>[:port]）。可选：${ALL_SELECTABLE_FIELDS.slice(0, 12).join(',')} 等。`,
        },
        full: { type: 'boolean', description: '包含一年前历史数据，默认 false（需在插件设置开启 allowFullHistory）。' },
        profile: { type: 'string', description: '可选配置源 ID。' },
        refresh: { type: 'boolean', description: '跳过查询缓存强制实时请求，默认 false。' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          profile: PROFILE_SUMMARY_SCHEMA,
          query: { type: 'string' },
          total: { type: 'integer' },
          size: { type: 'integer' },
          fields: { type: 'string' },
          cached: { type: 'boolean' },
          fpointTripped: { type: 'boolean' },
          warnings: { type: 'array', items: { type: 'string' } },
          costReceipt: COST_RECEIPT_SCHEMA,
          localStats: {
            type: 'object',
            additionalProperties: false,
            properties: {
              uniqueIps: { type: 'integer' },
              topPorts: { type: 'array', items: { type: 'object', additionalProperties: true } },
              topProtocols: { type: 'array', items: { type: 'object', additionalProperties: true } },
              topTitles: { type: 'array', items: { type: 'object', additionalProperties: true } },
              topCountries: { type: 'array', items: { type: 'object', additionalProperties: true } },
              statusCodes: { type: 'array', items: { type: 'object', additionalProperties: true } },
            },
            required: ['uniqueIps', 'topPorts', 'topProtocols', 'topTitles', 'topCountries', 'statusCodes'],
          },
          rows: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
          },
        },
        required: ['profile', 'query', 'total', 'size', 'fields', 'cached', 'fpointTripped', 'warnings', 'costReceipt', 'localStats', 'rows'],
      },
      render: (_args, value) => [{ type: 'text', text: renderQuery(value) }],
      presentationMeta: (_args, value) => ({
        kind: 'query',
        profile: value.profile,
        query: value.query,
        total: value.total,
        size: value.size,
        fields: value.fields,
        cached: value.cached,
        fpointTripped: value.fpointTripped,
        warnings: Array.isArray(value.warnings) ? value.warnings : [],
        costReceipt: value.costReceipt,
        localStats: value.localStats,
        rowCount: Array.isArray(value.rows) ? value.rows.length : 0,
        rows: boundedPreviewRows(value.rows, 20),
      }),
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = store.get();
      const policy = config.policy;
      const profileCount = config.profiles.length;
      const profile = store.getProfile(text(args?.profile));
      let resolvedKey = '';

      try {
        const lint = validateQuery(args?.query);
        if (!lint.ok) throw new Error(lint.errors.join(' '));

        const full = args?.full === true;
        if (full && !policy.allowFullHistory) {
          throw new Error('为防止消耗 F 点，当前策略已禁用 full=true 历史检索；如需开启请在插件高级设置中启用 allowFullHistory。');
        }

        const resolved = await resolveProfileKey(ctx, profile);
        resolvedKey = resolved.key;
        if (resolvedKey === '') throw new Error(MISSING_KEY_MESSAGE);

        const { tier, warning } = await resolveOfficialFieldTier({
          client, profile, key: resolvedKey, policy, signal: exec?.signal,
        });

        const fieldCheck = resolveRequestedFields({
          fields: args?.fields,
          preset: args?.preset,
          defaultPreset: policy.defaultPreset,
          defaultFields: policy.defaultFields,
          tier,
          allowHighTier: policy.allowHighTierFields,
        });
        if (!fieldCheck.valid) {
          const problems = [];
          if (fieldCheck.unknown.length > 0) problems.push(`未知字段：${fieldCheck.unknown.join(', ')}`);
          if (fieldCheck.blockedHighRisk.length > 0) problems.push(`策略禁止的高阶字段：${fieldCheck.blockedHighRisk.join(', ')}`);
          if (fieldCheck.tierDenied.length > 0) problems.push(`当前会员等级不支持的字段：${fieldCheck.tierDenied.join(', ')}`);
          throw new Error([warning, ...problems].filter(Boolean).join('；'));
        }

        let size = 50;
        if (args?.size !== undefined && args?.size !== null) {
          const parsed = typeof args.size === 'string' && args.size.trim() !== '' ? Number(args.size) : args.size;
          if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 1 || parsed > 10000) {
            throw new Error('size 必须是 1–10000 的正整数；若仅需统计命中数请使用 fofa_scout(mode="count")。');
          }
          size = parsed;
        }
        const fieldStr = fieldCheck.fields.join(',');

        const result = await client.searchPage({
          profile,
          key: resolvedKey,
          policy,
          query: lint.normalized,
          size,
          fields: fieldStr,
          full,
          signal: exec?.signal,
          skipCache: args?.refresh === true,
        });
        const localStats = computeLocalStats(result.rows);
        return {
          profile: makeProfileSummary(profile, profileCount),
          query: lint.normalized,
          total: result.total,
          size: result.size,
          fields: fieldStr,
          cached: Boolean(result.cached),
          fpointTripped: result.fpointTripped,
          warnings: warning ? [...lint.warnings, warning] : lint.warnings,
          costReceipt: result.costReceipt,
          localStats,
          rows: result.rows,
        };
      } catch (error) {
        throw tagProfileError(new Error(explainApiError(error, resolvedKey)), profile, profileCount);
      }
    },
  };
}
