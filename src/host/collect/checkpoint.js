/**
 * Atomic dataset checkpoint store (`<outputDir>/.fofa-jobs/<jobId>.json`)
 * and zero-duplicate resume key reconstruction.
 */

import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildUrl } from '../../shared/fields.js';

export const JOBS_DIR_NAME = '.fofa-jobs';

export function jobsDirectory(outputDir) {
  return join(outputDir, JOBS_DIR_NAME);
}

export function jobManifestPath(outputDir, jobId) {
  return join(jobsDirectory(outputDir), `${jobId}.json`);
}

export function jobSeenPath(outputDir, jobId) {
  return join(jobsDirectory(outputDir), `${jobId}.seen`);
}

/** Generate a filesystem-safe unique job id. */
export function createJobId() {
  const now = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `job_${stamp}_${rand}`;
}

/** Compute deduplication key for a row over `dedupFields`. */
export function dedupKey(row, dedupFields) {
  const parts = [];
  for (const field of dedupFields) {
    if (field === 'url') {
      parts.push(buildUrl(row));
      continue;
    }
    const value = row?.[field];
    parts.push(value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value));
  }
  return parts.join('\u0001');
}

/** Atomically persist a job checkpoint manifest (`tmp` + `rename`). */
export async function saveCheckpoint(outputDir, manifest) {
  const dir = jobsDirectory(outputDir);
  await mkdir(dir, { recursive: true });
  const target = jobManifestPath(outputDir, manifest.jobId);
  const payload = {
    ...manifest,
    plugin: 'dsh-fofatoto',
    version: 2,
    updatedAt: new Date().toISOString(),
  };
  await replaceFile(target, JSON.stringify(payload, null, 2) + '\n');
  return target;
}

async function replaceFile(path, content) {
  const tmp = path + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  await writeFile(tmp, content, { flag: 'wx' });
  try {
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/** Load an existing job checkpoint by `jobId`. */
export async function loadCheckpoint(outputDir, jobId) {
  const safeId = String(jobId || '').trim();
  if (!/^[a-zA-Z0-9_-]+$/u.test(safeId)) throw new Error('请提供有效的 jobId。');
  const target = jobManifestPath(outputDir, safeId);
  let raw;
  try {
    raw = await readFile(target, 'utf8');
  } catch {
    throw new Error(`未找到采集作业 "${safeId}"（${target}）。请使用 action: "list" 查看可用作业。`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`采集作业 "${safeId}" 的元数据损坏，无法加载。`);
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.plugin !== 'dsh-fofatoto' || parsed.jobId !== safeId) {
    throw new Error(`采集作业 "${safeId}" 元数据格式不合法。`);
  }
  return parsed;
}

/** List all saved dataset jobs in `outputDir`, newest first. */
export async function listCheckpoints(outputDir) {
  const dir = jobsDirectory(outputDir);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const jobs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = await readFile(join(dir, entry.name), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.plugin === 'dsh-fofatoto' && typeof parsed.jobId === 'string') {
        jobs.push(parsed);
      }
    } catch {
      // Ignore corrupt/temp files
    }
  }
  jobs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return jobs;
}

/** Record the keys and planned byte range before writing a batch to the dataset. */
export async function appendSeenKeys(outputDir, jobId, batch) {
  await appendLedger(jobSeenPath(outputDir, jobId), JSON.stringify(batch) + '\n');
}

async function appendLedger(path, content) {
  const handle = await open(path, 'a');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.datasync();
  } finally {
    await handle.close();
  }
}

/** Remove a job's checkpoint and seen files when an aborted empty start leaves no usable output. */
export async function deleteCheckpointFiles(outputDir, jobId) {
  for (const p of [jobManifestPath(outputDir, jobId), jobSeenPath(outputDir, jobId)]) {
    try {
      await unlink(p);
    } catch {
      // Best-effort cleanup
    }
  }
}

/** Parse RFC-4180 CSV text (with optional UTF-8 BOM) into `{ headers, rows }`. */
export function parseCsvRecords(content) {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const records = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      records.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    records.push(row);
  }
  if (records.length === 0) return { headers: [], rows: [] };
  const headers = records[0];
  const rows = records.slice(1).map((vals) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = idx < vals.length ? vals[idx] : '';
    });
    return obj;
  });
  return { headers, rows };
}

/** Load parsed row objects from an existing CSV, JSONL, or JSON output file. */
export async function readDatasetRows(filePath, format) {
  const raw = await readFile(filePath, 'utf8');
  if (format === 'csv') {
    return parseCsvRecords(raw).rows;
  }
  if (format === 'jsonl') {
    return raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
  }
  if (format === 'json') {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  }
  return [];
}

/** Validate the original output and recover complete batches before resuming. */
export async function rebuildSeenKeys({ outputDir, manifest }) {
  const { jobId, path, format, columns, dedupFields } = manifest;
  const original = await lstat(path).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    throw new Error('采集作业的原输出文件不存在。请恢复原文件或新建采集作业。');
  });
  const filePath = await realpath(path);
  if (!original.isFile() || dirname(filePath) !== await realpath(outputDir)) {
    throw new Error('采集作业的原输出文件不是工作区输出目录中的普通文件。请新建采集作业。');
  }

  // Version 2 jobs can contain legacy string keys followed by write-ahead batch records.
  const seenPath = jobSeenPath(outputDir, jobId);
  const ledger = await readFile(seenPath).catch((error) => {
    if (error?.code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  });
  const seen = new Set();
  const checkpointCount = Number(manifest.written || 0);
  const writtenByQuery = Array.isArray(manifest.writtenByQuery)
    ? [...manifest.writtenByQuery]
    : manifest.queries.map((_, idx) => (idx === 0 ? checkpointCount : 0));
  let fileSize = original.size;
  let lastBatch;
  let offset = 0;
  while (offset < ledger.length) {
    const newline = ledger.indexOf(0x0a, offset);
    if (newline === -1) break; // Interrupted ledger append, before any dataset write.
    const line = ledger.subarray(offset, newline).toString('utf8').trim();
    let record;
    try {
      record = line === '' ? '' : JSON.parse(line);
    } catch {
      throw new Error('采集作业的去重记录损坏，无法安全续拉。');
    }
    if (typeof record === 'string') {
      if (line !== '') seen.add(record);
    } else {
      const { start, end, count, written, queryIndex, queryWritten, keys } = record ?? {};
      if (
        ![start, end, count, written, queryIndex, queryWritten].every((value) => Number.isSafeInteger(value) && value >= 0) ||
        end < start || count > written || queryIndex >= manifest.queries.length ||
        !Array.isArray(keys) || !keys.every((key) => typeof key === 'string')
      ) {
        throw new Error('采集作业的去重记录损坏，无法安全续拉。');
      }
      if (fileSize < end) {
        if (fileSize < start || checkpointCount > written - count) {
          throw new Error('原输出文件短于已保存的断点，无法安全续拉。');
        }
        if (fileSize > start) {
          const handle = await open(filePath, 'r+');
          try {
            await handle.truncate(start);
            await handle.datasync();
          } finally {
            await handle.close();
          }
          fileSize = start;
        }
        break;
      }
      for (const key of keys) seen.add(key);
      writtenByQuery[queryIndex] = Math.max(writtenByQuery[queryIndex] ?? 0, queryWritten);
      lastBatch = record;
    }
    offset = newline + 1;
  }
  if (offset < ledger.length) await replaceFile(seenPath, ledger.subarray(0, offset));

  let written = lastBatch?.written ?? checkpointCount;
  if (!lastBatch || lastBatch.end !== fileSize) {
    const canReadRows = format === 'csv' || format === 'jsonl';
    const canRebuildKeys = canReadRows && dedupFields.every((field) => columns.includes(field));
    if (canReadRows) {
      const rows = await readDatasetRows(filePath, format);
      written = rows.length;
      if (canRebuildKeys) {
        const missingKeys = [];
        for (const row of rows) {
          const key = dedupKey(row, dedupFields);
          if (!seen.has(key)) {
            seen.add(key);
            missingKeys.push(key);
          }
        }
        if (missingKeys.length > 0) {
          await appendLedger(seenPath, missingKeys.map((key) => JSON.stringify(key)).join('\n') + '\n');
        }
      }
    } else {
      const raw = await readFile(filePath, 'utf8');
      written = raw.split(/\r?\n/u).filter((line) => line !== '').length;
    }
    if (written > seen.size && !canRebuildKeys) {
      throw new Error('原输出文件缺少对应的去重记录，无法安全续拉。请恢复断点文件或新建采集作业。');
    }
    const extra = written - Math.max(checkpointCount, lastBatch?.written ?? 0);
    const queryIndex = manifest.queryIndex ?? 0;
    if (extra > 0) writtenByQuery[queryIndex] = (writtenByQuery[queryIndex] ?? 0) + extra;
  }
  if (written < checkpointCount) throw new Error('原输出文件短于已保存的断点，无法安全续拉。');
  return { seen, written, writtenByQuery };
}
