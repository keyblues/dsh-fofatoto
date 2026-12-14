/**
 * `fofa_icon` — 100% local MurmurHash3 `icon_hash` calculator & SSRF-hardened favicon extractor.
 * Consumes 0 API quota and 0 F-points.
 */

import { sessionBaseDirectory } from '../collect/engine.js';
import { text } from '../config.js';
import { renderIcon } from '../formatters.js';
import { resolveIcon } from '../icon.js';

export function createIconTool({ ctx } = {}) {
  return {
    name: 'fofa_icon',
    description: '本地计算或安全抓取目标网站的 favicon 并生成 FOFA icon_hash 查询语句（纯本地计算，0 额度、0 F 点；内置 SSRF 防护拒绝内网/元数据地址）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: {
          type: 'string',
          description: '目标网站 URL（如 https://example.com）、本地图标文件路径或已知 icon_hash 整数。',
        },
        extra: {
          type: 'string',
          description: '附加 FOFA 过滤条件（会自动用括号包起来，如 port="443" && country="CN"）。',
        },
      },
      required: ['target'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          iconHash: { type: 'string' },
          md5: { type: 'string' },
          bytes: { type: 'integer' },
          sourceType: { type: 'string', enum: ['url', 'file', 'hash'] },
          source: { type: 'string' },
          query: { type: 'string' },
        },
        required: ['iconHash', 'md5', 'bytes', 'sourceType', 'source', 'query'],
      },
      render: (_args, value) => [{ type: 'text', text: renderIcon(value) }],
      presentationMeta: (_args, value) => ({
        kind: 'icon',
        ...value,
      }),
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const baseDir = await sessionBaseDirectory(ctx, exec).catch(() => '');
      return await resolveIcon({
        target: text(args?.target),
        extra: text(args?.extra),
        baseDir,
        signal: exec?.signal,
      });
    },
  };
}
