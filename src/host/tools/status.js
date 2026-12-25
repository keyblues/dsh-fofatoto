/** `fofa_status` — Zero-quota account, capability gate, profile, and workspace dataset overview. */

import { text } from '../config.js';
import { MISSING_KEY_MESSAGE, resolveProfileKey } from '../credentials.js';
import { explainApiError } from '../fofa-client.js';
import { renderStatus } from '../formatters.js';
import { listDatasets } from '../collect/engine.js';
import { scalarOrNullSchema, tagProfileError } from './schema-helpers.js';

export function createStatusTool({ ctx, store, client }) {
  return {
    name: 'fofa_status',
    description: '查看当前或指定配置源的 FOFA 账号状态、额度、接口能力门禁（host/stats 是否可用）与工作区采集数据集概览，0 额度消耗、0 F 点。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        profile: { type: 'string', description: '可选配置源 ID，省略时使用当前激活配置源。' },
        refresh: { type: 'boolean', description: '跳过短时缓存强刷账号状态，默认 false。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          httpStatus: { type: 'integer' },
          source: { type: 'string', enum: ['config', 'credential', 'env', 'file'] },
          cached: { type: 'boolean' },
          profile: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              baseUrl: { type: 'string' },
            },
            required: ['id', 'name', 'baseUrl'],
          },
          account: {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { type: 'string', enum: ['standard', 'relay'] },
              valid: { type: 'boolean' },
              vip: { type: 'boolean' },
              vipLevel: scalarOrNullSchema('VIP 等级'),
              membershipName: { type: 'string' },
              username: { type: 'string' },
              todayRemaining: scalarOrNullSchema('今日剩余查询数'),
              dailyLimit: scalarOrNullSchema('每日查询上限'),
              remainApiQuery: scalarOrNullSchema('剩余查询额度'),
              remainApiData: scalarOrNullSchema('剩余数据条数'),
              fofaPoint: scalarOrNullSchema('F 点余额'),
              remainFreePoint: scalarOrNullSchema('剩余免费 F 点'),
              fcoin: scalarOrNullSchema('F 币'),
              maxExportRows: scalarOrNullSchema('单次导出上限'),
              ratePerMinute: scalarOrNullSchema('每分钟请求限制'),
              expiration: { type: 'string' },
              firstUsed: { type: 'string' },
              server: scalarOrNullSchema('fofa_server 标记'),
              baseUrl: { type: 'string' },
            },
            required: ['type', 'valid', 'vip', 'vipLevel', 'membershipName', 'username', 'todayRemaining', 'dailyLimit', 'remainApiQuery', 'remainApiData', 'fofaPoint', 'remainFreePoint', 'fcoin', 'maxExportRows', 'ratePerMinute', 'expiration', 'firstUsed', 'server', 'baseUrl'],
          },
          capabilities: {
            type: 'object',
            additionalProperties: false,
            properties: {
              isOfficial: { type: 'boolean' },
              host: { type: 'string' },
              stats: { type: 'string' },
              pageLock: { type: 'integer' },
            },
            required: ['isOfficial', 'host', 'stats', 'pageLock'],
          },
          profiles: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                baseUrl: { type: 'string' },
                active: { type: 'boolean' },
              },
              required: ['id', 'name', 'baseUrl', 'active'],
            },
          },
          datasetTotal: { type: 'integer' },
          datasets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                jobId: { type: 'string' },
                path: { type: 'string' },
                format: { type: 'string' },
                query: { type: 'string' },
                written: { type: 'integer' },
                partial: { type: 'boolean' },
                stoppedReason: { type: 'string' },
              },
              required: ['jobId', 'path', 'format', 'query', 'written', 'partial', 'stoppedReason'],
            },
          },
        },
        required: ['httpStatus', 'source', 'cached', 'profile', 'account', 'capabilities', 'profiles', 'datasetTotal', 'datasets'],
      },
      render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
      presentationMeta: (_args, value) => ({
        kind: 'status',
        ...value,
        datasets: Array.isArray(value.datasets) ? value.datasets.slice(0, 6) : [],
      }),
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = store.get();
      const profileCount = config.profiles.length;
      const profile = store.getProfile(text(args?.profile));
      let resolvedKey = '';

      try {
        const resolved = await resolveProfileKey(ctx, profile);
        resolvedKey = resolved.key;
        if (resolvedKey === '') throw new Error(MISSING_KEY_MESSAGE);

        const { account, httpStatus, cached } = await client.getAccount({
          profile,
          key: resolvedKey,
          policy: config.policy,
          signal: exec?.signal,
          skipCache: args?.refresh === true,
        });
        const caps = client.describeCapabilities({ profile, key: resolvedKey, account });
        const listResult = await listDatasets({ ctx, policy: config.policy, exec }).catch(() => ({ totalJobs: 0, jobs: [] }));

        return {
          httpStatus,
          source: resolved.source,
          cached: Boolean(cached),
          profile: { id: profile.id, name: profile.name, baseUrl: profile.baseUrl },
          account,
          capabilities: {
            isOfficial: caps.isOfficial,
            host: caps.host,
            stats: caps.stats,
            pageLock: 1,
          },
          profiles: config.profiles.map((p) => ({
            id: p.id,
            name: p.name,
            baseUrl: p.baseUrl,
            active: p.id === config.activeProfile,
          })),
          datasetTotal: listResult.totalJobs,
          datasets: (listResult.jobs || []).slice(0, 10).map((j) => ({
            jobId: j.jobId,
            path: j.path,
            format: j.format,
            query: j.query,
            written: j.written,
            partial: j.partial,
            stoppedReason: j.stoppedReason,
          })),
        };
      } catch (error) {
        throw tagProfileError(new Error(explainApiError(error, resolvedKey)), profile, profileCount);
      }
    },
  };
}
