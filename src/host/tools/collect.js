/**
 * `fofa_collect` — Zero-F-point before-cursor dataset collector (`start`, `resume`, `transform`, `list`).
 * Hard-locks `page=1`, never uses `/api/v1/search/next`, supports atomic checkpoints,
 * zero-duplicate resume, batch queries, and 0-quota local transform.
 */

import { COLLECT_FORMATS, FIELD_PRESETS, STOP_REASONS } from '../../shared/constants.js';
import { text } from '../config.js';
import { MISSING_KEY_MESSAGE, resolveProfileKey } from '../credentials.js';
import { listDatasets, resumeCollect, startCollect, transformDataset } from '../collect/engine.js';
import { renderCollect } from '../formatters.js';
import { explainApiError } from '../fofa-client.js';
import { PROFILE_SUMMARY_SCHEMA, scalarOrNullSchema, tagProfileError } from './schema-helpers.js';

export function createCollectTool({ ctx, store, client }) {
  return {
    name: 'fofa_collect',
    description: '基于 before 时间游标的 0-F 点数据集采集与本地二次加工工具。支持 action="start"（单条或批量 queries 采集为 jsonl/csv/json/txt）、action="resume"（凭 jobId 断点续拉且跨断点零重复）、action="transform"（对已有数据集做 0 额度本地筛选/去重/转格式）、action="list"（查看工作区作业）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'resume', 'transform', 'list'],
          description: '操作类型：start（新建采集）、resume（续拉）、transform（0 额度本地加工）、list（列表）。默认 start。',
        },
        query: { type: 'string', description: 'FOFA 查询语句（start 时使用，也可配合 template 填含 {} 的模板）。' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '批量目标或语句列表（跳过空行和 # 注释）。',
        },
        template: { type: 'string', description: '批量替换模板（例如 domain="{}"）。' },
        jobId: { type: 'string', description: 'resume / transform 必填的作业 ID。' },
        limit: { type: 'integer', description: 'start / resume 本次最多新增行数，默认 1000；传 0 表示拉到 maxCollectRows 上限。' },
        format: { type: 'string', enum: COLLECT_FORMATS, description: 'jsonl（默认）、csv、json（不支持续拉）或 txt。TXT 单列逐行输出该字段，多列生成地址列表。保留多列请用 CSV 或 JSONL。' },
        preset: { type: 'string', enum: Object.keys(FIELD_PRESETS), description: '字段预设。' },
        fields: { type: 'string', description: '逗号分隔的导出列（start 与 transform 均可用；含本地合成通用资产 URI 列 url，格式为 <protocol>://<host>[:port]）。' },
        dedupBy: { type: 'string', description: '逗号分隔的去重键（例如 ip 或 url）；不会污染输出列。' },
        fill: { type: 'number', description: '按命中总数比例计算目标 (0, 1]，默认 1。' },
        fileName: { type: 'string', description: '自定义输出文件名（不含目录）。' },
        full: { type: 'boolean', description: '含一年前历史数据，默认 false。' },
        filter: {
          type: 'object',
          additionalProperties: false,
          description: 'transform 本地过滤条件。',
          properties: {
            port: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
            protocol: { type: 'string' },
            country: { type: 'string' },
            ip: { type: 'string' },
            hostContains: { type: 'string' },
            titleContains: { type: 'string' },
          },
        },
        profile: { type: 'string', description: '可选配置源 ID。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['start', 'resume', 'transform', 'list'] },
          profile: PROFILE_SUMMARY_SCHEMA,
          jobId: { type: 'string' },
          path: { type: 'string' },
          metaPath: { type: 'string' },
          sourcePath: { type: 'string' },
          sourcePartial: { type: 'boolean' },
          sourceStoppedReason: { type: 'string' },
          outputDir: { type: 'string' },
          format: { type: 'string', enum: COLLECT_FORMATS },
          query: { type: 'string' },
          queries: { type: 'array', items: { type: 'string' } },
          total: { type: 'integer' },
          written: { type: 'integer' },
          newRows: { type: 'integer' },
          rowsFetched: { type: 'integer' },
          duplicatesSkipped: { type: 'integer' },
          missingKeyRows: { type: 'integer' },
          skippedEmptyRows: { type: 'integer' },
          apiCalls: { type: 'integer' },
          batches: { type: 'integer' },
          partial: { type: 'boolean' },
          stoppedReason: { type: 'string', enum: STOP_REASONS },
          nextBefore: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          resumable: { type: 'boolean' },
          fpointTripped: { type: 'boolean' },
          reportedConsumedFpoint: scalarOrNullSchema('报告的 F 点消耗（未报告时为 null，按 0 F 点计）'),
          durationMs: { type: 'integer' },
          dedupBy: { type: 'string' },
          fields: { type: 'string' },
          budgetSeconds: { type: 'integer' },
          warnings: { type: 'array', items: { type: 'string' } },
          localStats: { type: 'object', additionalProperties: true },
          totalJobs: { type: 'integer' },
          jobs: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['action'],
      },
      render: (_args, value) => [{ type: 'text', text: renderCollect(value) }],
      presentationMeta: (_args, value) => {
        const meta = { kind: 'collect', ...value };
        if (Array.isArray(value.jobs)) meta.jobs = value.jobs.slice(0, 15);
        return meta;
      },
    },
    timeoutMs: 600_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = store.get();
      const policy = config.policy;
      const profileCount = config.profiles.length;
      const action = ['start', 'resume', 'transform', 'list'].includes(args?.action) ? args.action : 'start';

      if (action === 'list') {
        return await listDatasets({ ctx, policy, exec });
      }
      if (action === 'transform') {
        return await transformDataset({ ctx, policy, profileCount, args: args ?? {}, exec });
      }

      let profile;
      let resolvedKey = '';
      const loadKey = async () => {
        const resolved = await resolveProfileKey(ctx, profile);
        resolvedKey = resolved.key;
        if (resolvedKey === '') throw new Error(MISSING_KEY_MESSAGE);
        return resolvedKey;
      };

      try {
        if (action === 'resume') {
          return await resumeCollect({
            ctx,
            client,
            profileCount,
            policy,
            args: args ?? {},
            exec,
            async resolveSource(profileId) {
              profile = store.get().profiles.find((candidate) => candidate.id === profileId);
              if (!profile) {
                throw new Error('原配置源 "' + profileId + '" 已不存在，请恢复原配置源或新建采集作业。');
              }
              const requested = text(args?.profile);
              if (requested !== '' && store.getProfile(requested).id !== profileId) {
                throw new Error('续拉需要使用原配置源 "' + profileId + '"，或新建采集作业。');
              }
              return { profile, key: await loadKey() };
            },
          });
        }

        profile = store.getProfile(text(args?.profile));
        return await startCollect({
          ctx,
          client,
          profile,
          profileCount,
          key: await loadKey(),
          policy,
          args: args ?? {},
          exec,
        });
      } catch (error) {
        const msg = resolvedKey ? explainApiError(error, resolvedKey) : error instanceof Error ? error.message : String(error);
        throw tagProfileError(new Error(msg), profile, profileCount);
      }
    },
  };
}
