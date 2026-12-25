/**
 * Incremental streaming file writers with per-batch `datasync()` durability.
 * Supports CSV (UTF-8 BOM), JSONL (line-delimited JSON, resumable),
 * JSON (standard array, finalized on close), and TXT (one field or a URL list).
 */

import { open, unlink } from 'node:fs/promises';
import { extname } from 'node:path';
import { buildUrl } from '../../shared/fields.js';

/** Format one RFC-4180 CSV cell, quoting only when needed. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'string' ? value : String(value);
  return /[",\r\n]/u.test(raw) ? `"${raw.replace(/"/gu, '""')}"` : raw;
}

/** Determine TXT export mode from exported columns. */
export function txtMode(columns) {
  const set = new Set(columns);
  if (set.size === 1) return columns[0];
  if (!set.has('host') && !set.has('url') && !set.has('ip')) {
    throw new Error('TXT 多字段输出需要 host、url 或 ip 以生成地址列表。保留多列请使用 CSV 或 JSONL。');
  }
  return 'url';
}

/** Format one TXT output line (empty string drops the line). */
export function txtLine(row, mode, allowIpFallback = true) {
  const value = mode === 'url' ? buildUrl(row) || (allowIpFallback ? row.ip : '') : row[mode];
  return String(value ?? '').replace(/[\r\n]+/gu, ' ').trim();
}

/** Open an incremental export writer that flushes and `datasync()`s every batch. */
export async function openSink({ path, format, columns, mode, append = false, initialCount = 0 }) {
  if (format === 'json' && append) {
    throw new Error('JSON 数组格式不支持断点续拉：请使用 jsonl、csv 或 txt，或对已有结果执行本地 transform。');
  }
  const handle = await open(path, append ? 'r+' : 'wx');
  let closed = false;
  let offset = 0;
  async function writeChunk(chunk) {
    const length = Buffer.byteLength(chunk);
    const { bytesWritten } = await handle.write(chunk, offset, 'utf8');
    if (bytesWritten !== length) throw new Error('输出文件写入不完整。');
    await handle.datasync();
    offset += bytesWritten;
  }

  const sink = {
    path,
    format,
    columns,
    mode,
    count: append ? initialCount : 0,
    skippedEmptyRows: 0,
    startCount: append ? initialCount : 0,
    async writeRows(rows, beforeWrite) {
      if (rows.length === 0) return 0;
      let chunk = '';
      let written = 0;

      if (format === 'csv') {
        chunk = `${rows.map((row) => columns.map((column) => csvCell(row[column])).join(',')).join('\r\n')}\r\n`;
        written = rows.length;
      } else if (format === 'jsonl') {
        chunk = `${rows.map((row) => {
          const item = {};
          for (const column of columns) {
            const value = row[column];
            item[column] = value === undefined || value === null ? '' : value;
          }
          return JSON.stringify(item);
        }).join('\n')}\n`;
        written = rows.length;
      } else if (format === 'json') {
        const objects = rows.map((row) => {
          const item = {};
          for (const column of columns) {
            const value = row[column];
            item[column] = value === undefined || value === null ? '' : value;
          }
          return JSON.stringify(item);
        });
        chunk = `${sink.count === 0 ? '' : ',\n'}${objects.join(',\n')}`;
        written = rows.length;
      } else {
        const lines = [];
        for (const row of rows) {
          const line = txtLine(row, mode, columns.length > 1);
          if (line !== '') lines.push(line);
        }
        chunk = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
        written = lines.length;
        sink.skippedEmptyRows += rows.length - written;
      }

      if (beforeWrite) await beforeWrite({ start: offset, end: offset + Buffer.byteLength(chunk), count: written });
      if (chunk !== '') await writeChunk(chunk);
      sink.count += written;
      return written;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (format === 'json') {
          await writeChunk(sink.count === 0 ? ']\n' : '\n]\n');
        }
      } finally {
        await handle.close();
      }
    },
  };

  try {
    if (append) {
      offset = (await handle.stat()).size;
    } else if (format === 'csv') {
      await writeChunk(`\uFEFF${columns.map(csvCell).join(',')}\r\n`);
    } else if (format === 'json') {
      await writeChunk('[\n');
    }
    return sink;
  } catch (error) {
    await handle.close().catch(() => {});
    if (!append) await unlink(path).catch(() => {});
    throw error;
  }
}

/** Claim an output name atomically, including across different jobs or processes. */
export async function openExclusiveSink(options) {
  const extension = extname(options.path);
  const stem = options.path.slice(0, options.path.length - extension.length);
  let path = options.path;
  for (let index = 1; ; index += 1) {
    try {
      return await openSink({ ...options, path });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    path = stem + '_' + index + extension;
  }
}
