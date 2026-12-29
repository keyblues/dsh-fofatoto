/**
 * Zero-F-point collection & local transformation engine (`fofa_collect`):
 * - Uses ONLY `(${query}) && before="YYYY-MM-DD HH:MM:SS"` + `page=1` (never `page > 1`, never `/search/next`).
 * - Skips the `size=1` count probe when `fill === 1`.
 * - Separates true `dedupBy` fields from output `columns`.
 * - Enforces strict `limit`, cursor progress monotonicity, F-point Tripwire, and per-batch atomic checkpoints.
 * - Rebuilds seen dedup keys on resume for zero duplicates across resume boundaries.
 * - Supports 0-quota local `transform` (filter / re-dedup / project / convert format / summarize).
 */

import { mkdir, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { COLLECT_FORMATS, MAX_COLLECT_ROWS_CAP, MAX_SEARCH_SIZE } from '../../shared/constants.js';
import {
  appendMissingFields,
  buildUrl,
  clampSizeForFields,
  parseFieldList,
  resolveRequestedFields,
  suggestField,
  uniqueFields,
} from '../../shared/fields.js';
import { expandBatchQueries, validateQuery } from '../../shared/query-lint.js';
import { clampNumber, text } from '../config.js';
import { resolveOfficialFieldTier } from '../membership.js';
import { computeLocalStats } from '../formatters.js';
import {
  appendSeenKeys,
  createJobId,
  dedupKey,
  deleteCheckpointFiles,
  listCheckpoints,
  loadCheckpoint,
  readDatasetRows,
  rebuildSeenKeys,
  saveCheckpoint,
} from './checkpoint.js';
import { openExclusiveSink, openSink, txtMode } from './writers.js';
import { combineSignals, explainApiError, sleep } from '../fofa-client.js';

export function parseFofaTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u.exec(String(value || ''));
  if (match === null) return null;
  const [, year, month, day, hour, minute, second] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
}

export function formatFofaTime(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 19).replace('T', ' ');
}

export function sanitizeFileName(name) {
  const base = basename(String(name || '')).replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').trim();
  if (base === '' || base === '.' || base === '..') return '';
  return base.replace(/\.(csv|jsonl|json|txt)$/iu, '');
}

export async function sessionBaseDirectory(ctx, exec) {
  const workingDirectory = ctx?.get?.('workingDirectory');
  if (workingDirectory !== undefined && exec?.agent !== undefined && typeof workingDirectory.ensure === 'function') {
    try {
      const directory = await workingDirectory.ensure(exec.agent);
      if (typeof directory === 'string' && directory !== '') return directory;
    } catch {
      // Fall through
    }
  }
  if (workingDirectory !== undefined && typeof workingDirectory.defaultDirectory === 'string' && workingDirectory.defaultDirectory !== '') {
    return workingDirectory.defaultDirectory;
  }
  return process.cwd();
}

export async function resolveOutputDir(ctx, policy, exec) {
  const base = await sessionBaseDirectory(ctx, exec);
  if (policy.outputDir !== '') {
    return isAbsolute(policy.outputDir) ? policy.outputDir : resolvePath(base, policy.outputDir);
  }
  return join(base, 'fofa-output');
}

function timestampSlug() {
  const now = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

class ExportBudgetError extends Error {
  constructor() {
    super('导出时间预算已用尽');
    this.name = 'ExportBudgetError';
  }
}

/** Per-process lock set preventing concurrent writes to the same dataset job or output path. */
const activeLocks = new Set();

async function withJobLock(lockKey, task) {
  if (activeLocks.has(lockKey)) {
    throw new Error(`数据集作业 "${lockKey}" 正在执行中，请勿并发操作。`);
  }
  activeLocks.add(lockKey);
  try {
    return await task();
  } finally {
    activeLocks.delete(lockKey);
  }
}

/** Only official professional+ (or relays where tier is undefined) reliably unlock `lastupdatetime`. */
function canUseLastUpdateTime(tier) {
  return tier === undefined || ['professional', 'business', 'enterprise'].includes(tier);
}

function isHourBoundary(epoch) {
  return epoch !== null && epoch % 3_600_000 === 0;
}

function floorHourEpoch(epoch) {
  return Math.floor(epoch / 3_600_000) * 3_600_000;
}

function nextHourCursor(epoch) {
  return formatFofaTime(floorHourEpoch(epoch) + 3_600_000);
}

function unverifiedBoundary(job) {
  if (typeof job.cursorBoundary === 'string') return job.cursorBoundary;
  if (job.partial !== true || job.cursorSupported === false) return '';

  // Earlier builds placed the cursor one second before or after the last row.
  const before = parseFofaTime(job.currentBefore);
  if (before === null) return '';
  if (isHourBoundary(before - 1000)) return formatFofaTime(before - 1000);
  if (isHourBoundary(before + 1000)) return formatFofaTime(before + 1000);
  return '';
}

function jobStopReason(job) {
  if (job.stoppedReason !== 'fpoint-guard' && unverifiedBoundary(job)) return 'cursor-boundary';
  return job.stoppedReason || (job.partial ? 'running' : 'complete');
}

function isJobResumable(job) {
  if (!job || job.partial !== true || job.format === 'json' || unverifiedBoundary(job)) return false;
  if (job.stoppedReason === 'tier-limit') return false;
  if (['running', 'upstream-error', 'time-budget', 'fpoint-guard'].includes(job.stoppedReason)) return true;
  const hasCursor = typeof job.currentBefore === 'string' && job.currentBefore !== '';
  const queryIndex = Number(job.queryIndex || 0);
  const hasMoreQueries = Array.isArray(job.queries) && queryIndex + 1 < job.queries.length;
  const hasUnstartedQuery = Array.isArray(job.queries)
    && queryIndex < job.queries.length
    && (!job.currentBefore || job.currentBefore === '')
    && Array.isArray(job.totalsByQuery)
    && job.totalsByQuery[queryIndex] === null;
  return hasCursor || hasMoreQueries || hasUnstartedQuery;
}

function parseLimitArg(rawLimit) {
  if (rawLimit === undefined || rawLimit === null) return 1000;
  const n = typeof rawLimit === 'string' && rawLimit.trim() !== '' ? Number(rawLimit) : rawLimit;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw new Error('limit 必须是非负整数（0 表示采集到 maxCollectRows 上限）。');
  }
  return clampNumber(n, 1000, 0, MAX_COLLECT_ROWS_CAP);
}

/** Core cursor loop shared by `startCollect` and `resumeCollect`. */
async function runCollection({
  ctx,
  client,
  profile,
  profileCount = 1,
  key,
  policy,
  exec,
  outputDir,
  manifest,
  sink,
  seen,
  limit,
  fill,
  full,
}) {
  const startedAt = Date.now();
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => budget.abort(new ExportBudgetError()), policy.maxCollectSeconds * 1000);
  const requestSignal = () => combineSignals([exec?.signal, budget.signal]);
  const budgetExpired = () => budget.signal.aborted && exec?.signal?.aborted !== true;

  // Include columns, dedupFields, and cursor dependencies only when actually needed/permitted.
  const cursorSupported = manifest.cursorSupported !== false;
  const extraDeps = [];
  if (cursorSupported) extraDeps.push('lastupdatetime');
  if (
    manifest.columns.includes('url') ||
    manifest.columns.includes('domain') ||
    manifest.dedupFields.includes('url') ||
    manifest.dedupFields.includes('domain')
  ) {
    extraDeps.push('host');
  }
  const allNeeded = appendMissingFields(
    appendMissingFields(manifest.columns.join(','), manifest.dedupFields),
    extraDeps,
  );
  if (!Array.isArray(manifest.writtenByQuery)) {
    manifest.writtenByQuery = new Array(manifest.queries.length).fill(0);
  }

  let newRows = 0;
  let rowsFetched = 0;
  let apiCalls = 0;
  let batches = 0;
  let duplicatesSkipped = 0;
  let partial = false;
  let stoppedReason = 'complete';
  let fpointTripped = false;
  let hitTierLimit = false;
  let reportedConsumedFpoint = null;
  const recordCost = (receipt) => {
    const spent = receipt?.reportedConsumedFpoint;
    if (typeof spent === 'number') reportedConsumedFpoint = (reportedConsumedFpoint ?? 0) + spent;
  };
  const stopForFpoint = () => {
    fpointTripped = true;
    partial = true;
    stoppedReason = 'fpoint-guard';
  };
  const handleRequestError = (error) => {
    if (error?.fpointTripped) {
      apiCalls += error.costReceipt?.requests ?? 1;
      recordCost(error.costReceipt);
      stopForFpoint();
      return;
    }
    if (budgetExpired()) {
      partial = true;
      stoppedReason = 'time-budget';
      return;
    }
    if (!exec?.signal?.aborted && (manifest.resumed || sink.count > 0 || manifest.queries.length > 1)) {
      partial = true;
      stoppedReason = 'upstream-error';
      return;
    }
    throw error;
  };
  const baseRateMs = policy.rateLimitSeconds * 1000;
  const relayMinMs =
    baseRateMs > 0 && typeof client.getRecommendedIntervalMs === 'function'
      ? client.getRecommendedIntervalMs({ profile, key })
      : 0;
  const effectiveBaseRateMs = Math.max(baseRateMs, relayMinMs);
  let adaptiveRateMs = effectiveBaseRateMs;
  let consecutiveClean = 0;

  const targetLimit = limit > 0 ? Math.min(limit, policy.maxCollectRows) : policy.maxCollectRows;
  const relayMaxRows = client.getCachedMaxExportRows?.({ profile, key });
  const rawPageSizeCap = Number.isSafeInteger(relayMaxRows) && relayMaxRows > 0
    ? Math.min(MAX_SEARCH_SIZE, relayMaxRows)
    : MAX_SEARCH_SIZE;
  const pageSizeCap = clampSizeForFields(rawPageSizeCap, allNeeded);
  const maxBatchesPerQuery = Math.ceil(targetLimit / pageSizeCap) + 12;
  let cursorPrecision = typeof client.getCursorPrecision === 'function'
    ? client.getCursorPrecision({ profile, key })
    : null;
  const rememberCursorPrecision = (precision) => {
    cursorPrecision = precision;
    if (typeof client.setCursorPrecision === 'function') {
      client.setCursorPrecision({ profile, key, precision });
    }
  };
  const updateAdaptiveRate = (attempts) => {
    if (attempts > 1) {
      consecutiveClean = 0;
      adaptiveRateMs = Math.min(30_000, Math.max(adaptiveRateMs * 2, 2000));
      return;
    }
    consecutiveClean += 1;
    if (consecutiveClean >= 3 && adaptiveRateMs > effectiveBaseRateMs) {
      adaptiveRateMs = Math.max(effectiveBaseRateMs, Math.round(adaptiveRateMs * 0.75));
      consecutiveClean = 0;
    }
  };
  const probeCursorAt = async (baseQuery, probeBefore) => {
    if (budgetExpired()) {
      partial = true;
      stoppedReason = 'time-budget';
      return { aborted: true };
    }
    if (adaptiveRateMs > 0) {
      try {
        await sleep(adaptiveRateMs, requestSignal());
      } catch (err) {
        if (budgetExpired()) {
          partial = true;
          stoppedReason = 'time-budget';
          return { aborted: true };
        }
        throw err;
      }
    }
    let probePage;
    try {
      probePage = await client.searchPage({
        profile,
        key,
        policy,
        query: `(${baseQuery}) && before="${probeBefore}"`,
        size: 1,
        fields: allNeeded,
        full,
        signal: requestSignal(),
        skipCache: true,
      });
    } catch (error) {
      handleRequestError(error);
      return { aborted: true };
    }
    apiCalls += 1;
    updateAdaptiveRate(probePage.attempts);
    recordCost(probePage.costReceipt);
    if (probePage.fpointTripped) stopForFpoint();
    const topEpoch = probePage.rows.length > 0 ? parseFofaTime(probePage.rows[0].lastupdatetime) : null;
    return { aborted: false, topEpoch };
  };
  const probeHourBoundary = async ({ baseQuery, epoch, beforeTime, batchMinCount, batchMinHourCount }) => {
    const secondBefore = formatFofaTime(epoch + 1000);
    const secondProbe = await probeCursorAt(baseQuery, secondBefore);
    if (secondProbe.aborted) return { status: 'aborted' };
    if (secondProbe.topEpoch === epoch) {
      rememberCursorPrecision('second');
      return { status: 'verified', nextBefore: secondBefore, nextOverlap: batchMinCount };
    }
    if (fpointTripped) return { status: 'blocked' };

    const hourBefore = nextHourCursor(epoch);
    const canTryHour = (beforeTime === '' || hourBefore <= beforeTime) && batchMinHourCount < pageSizeCap;
    if (!canTryHour) return { status: 'blocked' };

    const hourProbe = await probeCursorAt(baseQuery, hourBefore);
    if (hourProbe.aborted) return { status: 'aborted' };
    if (hourProbe.topEpoch !== null && hourProbe.topEpoch >= epoch && hourProbe.topEpoch < epoch + 3_600_000) {
      if (hourProbe.topEpoch === epoch && (epoch + 3_600_000) % 86_400_000 !== 0) {
        rememberCursorPrecision('hour');
      }
      return { status: 'verified', nextBefore: hourBefore, nextOverlap: batchMinHourCount };
    }
    return { status: 'blocked' };
  };

  try {
    if (!manifest.resumed && manifest.format !== 'json') {
      await saveCheckpoint(outputDir, { ...manifest, written: 0, partial: true, stoppedReason: 'running' });
    }
    const initialQueryIndex = manifest.queryIndex;
    for (let qIdx = initialQueryIndex; qIdx < manifest.queries.length; qIdx += 1) {
      manifest.queryIndex = qIdx;
      const baseQuery = manifest.queries[qIdx];
      let beforeTime = qIdx === initialQueryIndex ? manifest.currentBefore || '' : '';
      let boundaryOverlap = qIdx === initialQueryIndex ? Number(manifest.boundaryOverlap || 0) : 0;
      if (qIdx > initialQueryIndex) {
        manifest.currentBefore = '';
        manifest.boundaryOverlap = 0;
      }
      let queryTotal = Array.isArray(manifest.totalsByQuery) && typeof manifest.totalsByQuery[qIdx] === 'number'
        ? manifest.totalsByQuery[qIdx]
        : null;
      let queryNewTarget = null;
      let queryNewRows = 0;
      let queryBatches = 0;
      let consecutiveZeroWriteBatches = 0;
      let dupBoost = 1;

      // Determine remaining target across the whole job
      const jobRemaining = () => Math.max(0, targetLimit - newRows);
      if (jobRemaining() <= 0) {
        stoppedReason = 'limit';
        partial = true;
        break;
      }

      // A fractional target needs the original query total before export.
      if (beforeTime === '' && queryTotal === null && fill < 1) {
        let countPage;
        try {
          countPage = await client.searchPage({
            profile,
            key,
            policy,
            query: baseQuery,
            size: 1,
            fields: 'host',
            full,
            signal: requestSignal(),
            skipCache: true,
          });
        } catch (error) {
          handleRequestError(error);
          break;
        }
        apiCalls += 1;
        queryTotal = countPage.total;
        manifest.totalsByQuery[qIdx] = queryTotal;
        recordCost(countPage.costReceipt);
        if (countPage.fpointTripped) {
          stopForFpoint();
          break;
        }
        if (queryTotal === 0) {
          manifest.currentBefore = '';
          manifest.boundaryOverlap = 0;
          await saveCheckpoint(outputDir, {
            ...manifest,
            written: sink.count,
            partial: qIdx + 1 < manifest.queries.length,
            stoppedReason: 'running',
          });
          continue;
        }
        queryNewTarget = Math.max(1, Math.min(jobRemaining(), Math.floor(queryTotal * fill)));
      }

      for (;;) {
        if (budgetExpired()) {
          partial = true;
          stoppedReason = 'time-budget';
          break;
        }
        if (queryBatches >= maxBatchesPerQuery) {
          partial = true;
          stoppedReason = 'batch-cap';
          break;
        }
        const remainingForJob = jobRemaining();
        const remainingForQuery = queryNewTarget === null
          ? remainingForJob
          : Math.min(remainingForJob, Math.max(0, queryNewTarget - queryNewRows));
        const remaining = remainingForQuery;
        if (remaining <= 0) {
          if (remainingForJob <= 0) {
            stoppedReason = 'limit';
            partial = true;
          }
          break;
        }

        const baseNeed = remaining + boundaryOverlap;
        const scaledNeed = dupBoost > 1
          ? Math.min(Math.max(baseNeed, remaining * dupBoost + boundaryOverlap), Math.max(baseNeed, 500 + boundaryOverlap))
          : baseNeed;
        const requestSize = Math.min(pageSizeCap, Math.max(1, scaledNeed));
        const rangeQuery = beforeTime === '' ? baseQuery : `(${baseQuery}) && before="${beforeTime}"`;

        let page;
        try {
          page = await client.searchPage({
            profile,
            key,
            policy,
            query: rangeQuery,
            size: requestSize,
            fields: allNeeded,
            full,
            signal: requestSignal(),
            skipCache: true,
          });
        } catch (error) {
          handleRequestError(error);
          break;
        }

        apiCalls += 1;
        batches += 1;
        queryBatches += 1;
        rowsFetched += page.rows.length;
        updateAdaptiveRate(page.attempts);
        recordCost(page.costReceipt);
        if (page.fpointTripped) stopForFpoint();

        if (queryTotal === null && beforeTime === '') {
          queryTotal = page.total;
          manifest.totalsByQuery[qIdx] = queryTotal;
        }

        if (page.rows.length === 0) {
          if (!fpointTripped) {
            manifest.currentBefore = '';
            manifest.boundaryOverlap = 0;
          }
          break;
        }

        const batch = [];
        const newKeys = [];
        let batchMinTime = '';
        let batchMaxTime = '';
        let batchMinCount = 0;
        let batchMinHour = '';
        let batchMinHourCount = 0;
        let batchDuplicates = 0;
        let processedCount = 0;

        for (const row of page.rows) {
          processedCount += 1;
          const updated = typeof row.lastupdatetime === 'string' ? row.lastupdatetime : '';
          const updatedEpoch = updated !== '' ? parseFofaTime(updated) : null;
          if (updatedEpoch !== null) {
            if (batchMaxTime === '' || updated > batchMaxTime) batchMaxTime = updated;
            if (batchMinTime === '' || updated < batchMinTime) {
              batchMinTime = updated;
              batchMinCount = 1;
            } else if (updated === batchMinTime) {
              batchMinCount += 1;
            }
            const hourPrefix = updated.slice(0, 13);
            if (batchMinHour === '' || hourPrefix < batchMinHour) {
              batchMinHour = hourPrefix;
              batchMinHourCount = 1;
            } else if (hourPrefix === batchMinHour) {
              batchMinHourCount += 1;
            }
          }
          const k = dedupKey(row, manifest.dedupFields);
          if (seen.has(k)) {
            duplicatesSkipped += 1;
            batchDuplicates += 1;
            continue;
          }
          seen.add(k);
          newKeys.push(k);
          if (manifest.columns.includes('url')) row.url = buildUrl(row);
          batch.push(row);
          if (batch.length >= remaining) break;
        }

        let writtenNow = 0;
        if (batch.length > 0) {
          const writtenForQuery = manifest.writtenByQuery[qIdx] ?? 0;
          const recordBatch = ({ start, end, count }) => appendSeenKeys(outputDir, manifest.jobId, {
            start, end, count,
            written: sink.count + count,
            queryIndex: qIdx,
            queryWritten: writtenForQuery + count,
            keys: newKeys,
          });
          writtenNow = await sink.writeRows(batch, manifest.format === 'json' ? undefined : recordBatch);
          newRows += writtenNow;
          queryNewRows += writtenNow;
          manifest.writtenByQuery[qIdx] = writtenForQuery + writtenNow;
        }

        if (writtenNow > 0) {
          consecutiveZeroWriteBatches = 0;
          dupBoost = batchDuplicates > writtenNow ? Math.min(8, dupBoost * 2) : 1;
        } else {
          consecutiveZeroWriteBatches += 1;
          dupBoost = Math.min(8, dupBoost * 2);
        }

        const epoch = cursorSupported ? parseFofaTime(batchMinTime) : null;
        const exhaustedByServer = processedCount === page.rows.length && page.rows.length < page.size;
        const currentQueryWritten = manifest.writtenByQuery[qIdx] || 0;
        const pageFullyDelivered = processedCount === page.rows.length
          && page.totalReported !== false
          && page.total <= page.rows.length
          && (
            page.total < pageSizeCap
            || (queryTotal !== null && queryTotal > page.total && currentQueryWritten >= queryTotal)
          );
        const reachedQueryTarget = queryNewTarget !== null && queryNewRows >= queryNewTarget;
        const hourBoundary = isHourBoundary(epoch);
        const needsContinuation = fpointTripped
          || (newRows >= targetLimit && manifest.format !== 'json')
          || (newRows < targetLimit && !reachedQueryTarget);
        const pageMayBeIncomplete = (!exhaustedByServer && !pageFullyDelivered) || page.total > page.rows.length;

        let nextBefore = '';
        let nextOverlap = 0;
        let blockedBoundary = false;

        if (epoch !== null) {
          if (cursorPrecision === 'hour') {
            if (pageMayBeIncomplete && needsContinuation && batchMinHourCount >= pageSizeCap) {
              blockedBoundary = true;
            } else {
              nextBefore = nextHourCursor(epoch);
              nextOverlap = batchMinHourCount;
            }
          } else if (cursorPrecision === 'second' || !hourBoundary) {
            nextBefore = formatFofaTime(epoch + 1000);
            nextOverlap = batchMinCount;
          } else if (pageMayBeIncomplete && needsContinuation) {
            if (fpointTripped) {
              blockedBoundary = true;
            } else {
              const probe = await probeHourBoundary({
                baseQuery,
                epoch,
                beforeTime,
                batchMinCount,
                batchMinHourCount,
              });
              if (probe.status === 'aborted') {
                manifest.currentBefore = beforeTime;
                manifest.boundaryOverlap = boundaryOverlap;
                await saveCheckpoint(outputDir, {
                  ...manifest,
                  written: sink.count,
                  partial,
                  stoppedReason,
                  fpointTripped,
                });
                break;
              }
              if (probe.status === 'verified') {
                nextBefore = probe.nextBefore;
                nextOverlap = probe.nextOverlap;
              } else {
                blockedBoundary = true;
              }
            }
          }
        }

        if (blockedBoundary) {
          const boundaryLabel = hourBoundary || epoch === null ? batchMinTime : formatFofaTime(floorHourEpoch(epoch));
          manifest.cursorBoundary = boundaryLabel;
          manifest.warnings.push('无法确认整点 ' + boundaryLabel + ' 的记录已取齐，已保留当前结果，此断点不可续拉。');
          partial = true;
          if (!fpointTripped) stoppedReason = 'cursor-boundary';
        }

        // Persist the received rows and any halt together, including on a charged page.
        if (fpointTripped || blockedBoundary) {
          manifest.currentBefore = blockedBoundary ? '' : nextBefore || beforeTime;
          manifest.boundaryOverlap = blockedBoundary ? 0 : nextBefore ? nextOverlap : boundaryOverlap;
          await saveCheckpoint(outputDir, {
            ...manifest,
            written: sink.count,
            partial,
            stoppedReason,
            fpointTripped,
          });
          break;
        }

        // Save atomic checkpoint after every batch!
        manifest.currentBefore = nextBefore;
        manifest.boundaryOverlap = nextBefore !== '' ? nextOverlap : 0;
        await saveCheckpoint(outputDir, {
          ...manifest,
          written: sink.count,
          partial: (nextBefore !== '' && !exhaustedByServer) || qIdx + 1 < manifest.queries.length,
          stoppedReason: 'running',
        });

        if (newRows >= targetLimit) {
          const moreInCurrent = !reachedQueryTarget && (
            (queryTotal !== null && currentQueryWritten < queryTotal)
            || (!exhaustedByServer && !pageFullyDelivered)
          );
          const moreQueries = qIdx + 1 < manifest.queries.length;
          if (!moreInCurrent && moreQueries) {
            manifest.queryIndex = qIdx + 1;
            manifest.currentBefore = '';
            manifest.boundaryOverlap = 0;
          }
          stoppedReason = moreInCurrent || moreQueries ? 'limit' : 'complete';
          partial = stoppedReason === 'limit';
          break;
        }

        if (reachedQueryTarget) {
          manifest.currentBefore = '';
          manifest.boundaryOverlap = 0;
          break;
        }

        if (exhaustedByServer) {
          // This query exhausted!
          manifest.currentBefore = '';
          manifest.boundaryOverlap = 0;
          break;
        }

        if (!cursorSupported) {
          hitTierLimit = true;
          manifest.currentBefore = '';
          manifest.boundaryOverlap = 0;
          break;
        }

        if (
          nextBefore === '' ||
          (beforeTime !== '' && nextBefore > beforeTime) ||
          (beforeTime !== '' && nextBefore === beforeTime && (writtenNow === 0 || page.size >= pageSizeCap || nextOverlap >= pageSizeCap))
        ) {
          partial = true;
          stoppedReason = 'cursor-stalled';
          manifest.currentBefore = nextBefore || beforeTime;
          manifest.boundaryOverlap = nextBefore !== '' ? nextOverlap : boundaryOverlap;
          break;
        }

        if (consecutiveZeroWriteBatches >= 3) {
          partial = true;
          stoppedReason = 'dedup-saturated';
          break;
        }

        beforeTime = nextBefore;
        boundaryOverlap = nextOverlap;

        try {
          await sleep(adaptiveRateMs, requestSignal());
        } catch (err) {
          if (budgetExpired()) {
            partial = true;
            stoppedReason = 'time-budget';
            break;
          }
          throw err;
        }
      }

      if (partial) break;
      // Gentle pause between batch queries
      if (qIdx + 1 < manifest.queries.length && adaptiveRateMs > 0) {
        try {
          await sleep(Math.min(adaptiveRateMs, 2000), requestSignal());
        } catch (err) {
          if (budgetExpired()) {
            partial = true;
            stoppedReason = 'time-budget';
            break;
          }
          throw err;
        }
      }
    }

    if (!partial) {
      const totalSum = manifest.totalsByQuery.reduce((acc, n) => acc + (typeof n === 'number' ? n : 0), 0);
      if (hitTierLimit) {
        partial = true;
        stoppedReason = 'tier-limit';
      } else if (sink.count === 0 && totalSum === 0) {
        stoppedReason = 'empty';
      } else if (totalSum > 0 && sink.count < totalSum && newRows < targetLimit && fill === 1) {
        stoppedReason = 'exhausted';
      } else {
        stoppedReason = 'complete';
      }
    }

    await sink.close();

    const totalSum = manifest.totalsByQuery.reduce((acc, n) => acc + (typeof n === 'number' ? n : 0), 0);
    const finalManifest = {
      ...manifest,
      total: totalSum,
      written: sink.count,
      partial,
      stoppedReason,
      fpointTripped,
    };
    const metaPath = await saveCheckpoint(outputDir, finalManifest);

    return {
      action: manifest.resumed ? 'resume' : 'start',
      profile: {
        id: String(profile?.id || manifest.profileId || 'default'),
        name: String(profile?.name || manifest.profileName || profile?.id || 'default'),
        multiProfile: Number(profileCount) > 1,
      },
      jobId: manifest.jobId,
      path: sink.path,
      metaPath,
      format: manifest.format,
      queries: manifest.queries,
      query: manifest.queries.length === 1 ? manifest.queries[0] : `${manifest.queries[0]} (+${manifest.queries.length - 1})`,
      total: totalSum,
      written: sink.count,
      newRows,
      skippedEmptyRows: sink.skippedEmptyRows,
      rowsFetched,
      duplicatesSkipped,
      apiCalls,
      batches,
      partial,
      stoppedReason,
      nextBefore: partial && manifest.currentBefore ? manifest.currentBefore : null,
      resumable: isJobResumable(finalManifest),
      fpointTripped,
      reportedConsumedFpoint,
      durationMs: Date.now() - startedAt,
      dedupBy: manifest.dedupFields.join(','),
      fields: manifest.columns.join(','),
      budgetSeconds: policy.maxCollectSeconds,
      warnings: Array.isArray(manifest.warnings) ? manifest.warnings : [],
    };
  } catch (error) {
    try {
      await sink.close();
    } catch {
      // Preserve root error
    }
    if (!manifest.resumed && sink.count === 0) {
      try {
        await unlink(sink.path);
      } catch {
        // Ignore
      }
      await deleteCheckpointFiles(outputDir, manifest.jobId);
    }
    throw new Error(explainApiError(error, key));
  } finally {
    clearTimeout(budgetTimer);
  }
}

/** Start a brand new dataset collection job (`action: "start"`). */
export async function startCollect({ ctx, client, profile, profileCount = 1, key, policy, args, exec }) {
  const format = COLLECT_FORMATS.includes(args.format) ? args.format : 'jsonl';
  const queries = expandBatchQueries({ query: args.query, queries: args.queries, template: args.template });
  if (queries.length === 0) throw new Error('请填写 query 或 queries。');
  const warnings = [];
  const seenWarnings = new Set();
  for (const q of queries) {
    const lint = validateQuery(q);
    if (!lint.ok) throw new Error(`查询语法校验未通过（${q}）：${lint.errors.join(' ')}`);
    for (const w of lint.warnings) {
      if (!seenWarnings.has(w)) {
        seenWarnings.add(w);
        warnings.push(w);
      }
    }
  }

  const limit = parseLimitArg(args.limit);
  if (limit > policy.maxCollectRows) {
    throw new Error(`limit=${limit} 超过配置上限 maxCollectRows=${policy.maxCollectRows}。`);
  }
  const fill = typeof args.fill === 'number' && args.fill > 0 && args.fill <= 1 ? args.fill : 1;
  const full = args.full === true;
  if (full && !policy.allowFullHistory) {
    throw new Error('为防止消耗 F 点，策略配置已禁用 full=true 历史全量检索；如需开启请在插件高级设置中启用 allowFullHistory。');
  }

  const { tier, warning } = await resolveOfficialFieldTier({ client, profile, key, policy, signal: exec?.signal });
  if (warning) warnings.push(warning);
  const fieldCheck = resolveRequestedFields({
    fields: args.fields,
    preset: args.preset,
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

  const columns = fieldCheck.fields;
  const dedupExplicit = parseFieldList(args.dedupBy ?? args.dedup);
  const dedupFields = dedupExplicit.length > 0 ? dedupExplicit : [...columns];
  const dedupCheck = resolveRequestedFields({
    fields: dedupFields,
    tier,
    allowHighTier: policy.allowHighTierFields,
  });
  if (!dedupCheck.valid) {
    const problems = [...dedupCheck.unknown, ...dedupCheck.blockedHighRisk, ...dedupCheck.tierDenied];
    throw new Error([warning, 'dedupBy 字段不合法或超出权限：' + problems.join(', ')].filter(Boolean).join('；'));
  }

  const outputDir = await resolveOutputDir(ctx, policy, exec);
  await mkdir(outputDir, { recursive: true });
  const customName = sanitizeFileName(args.fileName);
  const stem = customName || `fofa_${queries.length > 1 ? 'batch' : 'dataset'}_${timestampSlug()}`;
  const path = join(outputDir, `${stem}.${format}`);
  const jobId = createJobId();
  const mode = format === 'txt' ? txtMode(columns) : 'url';

  const cursorSupported = canUseLastUpdateTime(tier);
  return await withJobLock(jobId, async () => {
    const sink = await openExclusiveSink({ path, format, columns, mode });
    const manifest = {
      jobId,
      profileId: profile.id,
      profileName: String(profile.name || profile.id || ''),
      path: sink.path,
      format,
      columns,
      dedupFields,
      mode,
      queries,
      queryIndex: 0,
      currentBefore: '',
      cursorBoundary: '',
      boundaryOverlap: 0,
      totalsByQuery: new Array(queries.length).fill(null),
      writtenByQuery: new Array(queries.length).fill(0),
      cursorSupported,
      warnings,
      resumed: false,
      full,
    };
    return await runCollection({
      ctx,
      client,
      profile,
      profileCount,
      key,
      policy,
      exec,
      outputDir,
      manifest,
      sink,
      seen: new Set(),
      limit,
      fill,
      full,
    });
  });
}

/** Resume an unfinished dataset collection job (`action: "resume"`). */
export async function resumeCollect({
  ctx, client, profile, profileCount = 1, key, policy, args, exec, resolveSource,
}) {
  const jobId = text(args.jobId);
  if (jobId === '') throw new Error('续拉必须提供 jobId。');
  const outputDir = await resolveOutputDir(ctx, policy, exec);

  return await withJobLock(jobId, async () => {
    const manifest = await loadCheckpoint(outputDir, jobId);
    if (manifest.format === 'json') {
      throw new Error('JSON 数组格式不支持续拉，请改用 jsonl/csv/txt 或新建导出。');
    }
    if (!isJobResumable(manifest)) {
      const boundary = unverifiedBoundary(manifest);
      if (boundary) {
        throw new Error('作业 ' + jobId + ' 在整点 ' + boundary + ' 的记录可能不完整，已保留原输出，此断点不可续拉。');
      }
      if (manifest.stoppedReason === 'tier-limit') {
        throw new Error('作业 ' + jobId + ' 受当前官方会员等级缺少 lastupdatetime 游标限制，无法继续断点续拉。');
      }
      throw new Error('作业 ' + jobId + ' 已完成或无可续拉游标，无需续拉。');
    }

    const limit = parseLimitArg(args.limit);
    if (limit > policy.maxCollectRows) {
      throw new Error('limit=' + limit + ' 超过配置上限 maxCollectRows=' + policy.maxCollectRows + '。');
    }
    const full = args.full === true || manifest.full === true;
    if (full && !policy.allowFullHistory) throw new Error('策略已禁用 full=true 历史检索。');

    if (!manifest.profileId) throw new Error('作业缺少原配置源记录，请新建采集作业。');
    const source = resolveSource ? await resolveSource(manifest.profileId) : { profile, key };
    if (source.profile?.id !== manifest.profileId) {
      throw new Error('续拉需要使用原配置源 "' + manifest.profileId + '"，或新建采集作业。');
    }

    const { tier, warning } = await resolveOfficialFieldTier({
      client, profile: source.profile, key: source.key, policy, signal: exec?.signal,
    });
    for (const [label, fields] of [['fields', manifest.columns], ['dedupBy', manifest.dedupFields]]) {
      const check = resolveRequestedFields({ fields, tier, allowHighTier: policy.allowHighTierFields });
      if (!check.valid) {
        const problems = [...check.unknown, ...check.blockedHighRisk, ...check.tierDenied];
        throw new Error([warning, '续拉的 ' + label + ' 包含当前策略或会员等级不允许的字段：' + problems.join(', ')].filter(Boolean).join('；'));
      }
    }

    const { seen, written, writtenByQuery } = await rebuildSeenKeys({ outputDir, manifest });
    const sink = await openSink({
      path: manifest.path,
      format: manifest.format,
      columns: manifest.columns,
      mode: manifest.mode,
      append: true,
      initialCount: written,
    });
    const nextManifest = {
      ...manifest,
      profileName: String(source.profile.name || manifest.profileName || source.profile.id),
      cursorBoundary: '',
      boundaryOverlap: Number.isInteger(manifest.boundaryOverlap) && manifest.boundaryOverlap >= 0 ? manifest.boundaryOverlap : 0,
      writtenByQuery,
      cursorSupported: manifest.cursorSupported !== false && canUseLastUpdateTime(tier),
      warnings: [...new Set([...(manifest.warnings || []), ...(warning ? [warning] : [])])],
      resumed: true,
    };
    return await runCollection({
      ctx,
      client,
      profile: source.profile,
      profileCount,
      key: source.key,
      policy,
      exec,
      outputDir,
      manifest: nextManifest,
      sink,
      seen,
      limit,
      fill: 1,
      full,
    });
  });
}

/** 0-quota local filtering, re-deduplication, projection, format conversion, and statistics (`action: "transform"`). */
export async function transformDataset({ ctx, policy, profileCount = 1, args, exec }) {
  const jobId = text(args.jobId);
  if (jobId === '') throw new Error('本地加工必须提供 jobId。');
  const outputDir = await resolveOutputDir(ctx, policy, exec);
  const manifest = await loadCheckpoint(outputDir, jobId);

  if (manifest.format === 'txt') {
    throw new Error('TXT 纯文本数据集缺少结构化字段，无法本地重加工；建议使用 jsonl 或 csv 进行采集。');
  }

  const startedAt = Date.now();
  let sourceRows;
  try {
    sourceRows = await readDatasetRows(manifest.path, manifest.format);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error('采集作业的原输出文件不存在。请恢复原文件或新建采集作业。');
    }
    throw error;
  }
  const availableCols = new Set([
    ...(Array.isArray(manifest.columns) ? manifest.columns : []),
    ...(sourceRows[0] && typeof sourceRows[0] === 'object' ? Object.keys(sourceRows[0]) : []),
  ]);
  const canSynthesizeUrl = availableCols.has('url') || availableCols.has('host');
  const isAvailableCol = (col) => availableCols.has(col) || (col === 'url' && canSynthesizeUrl);
  const availableList = [...availableCols, ...(canSynthesizeUrl && !availableCols.has('url') ? ['url'] : [])].join(', ');
  const describeMissing = (cols) => cols.map((col) => {
    const hint = suggestField(col);
    return hint && isAvailableCol(hint) ? `${col}（建议: ${hint}）` : col;
  }).join(', ');

  const filter = args.filter && typeof args.filter === 'object' ? args.filter : {};
  const filterPort = filter.port !== undefined && filter.port !== null ? String(filter.port).trim() : '';
  const filterColumnMap = [
    ['port', 'port', filterPort !== ''],
    ['protocol', 'protocol', typeof filter.protocol === 'string' && filter.protocol.trim() !== ''],
    ['country', 'country', typeof filter.country === 'string' && filter.country.trim() !== ''],
    ['ip', 'ip', typeof filter.ip === 'string' && filter.ip.trim() !== ''],
    ['hostContains', 'host', typeof filter.hostContains === 'string' && filter.hostContains.trim() !== ''],
    ['titleContains', 'title', typeof filter.titleContains === 'string' && filter.titleContains.trim() !== ''],
  ];
  for (const [filterKey, colName, isActive] of filterColumnMap) {
    if (isActive && !availableCols.has(colName)) {
      throw new Error(`transform filter.${filterKey} 需要源数据集包含 "${colName}" 列，但当前数据集仅包含：${availableList}`);
    }
  }

  const outColumns = uniqueFields(parseFieldList(args.fields));
  const missingOut = outColumns.filter((col) => !isAvailableCol(col));
  if (missingOut.length > 0) {
    throw new Error(`transform fields 包含源数据集不存在的字段：${describeMissing(missingOut)}。源数据集可用列：${availableList}`);
  }
  const targetColumns = outColumns.length > 0 ? outColumns : [...manifest.columns];

  const dedupFields = uniqueFields(parseFieldList(args.dedupBy ?? args.dedup));
  const missingDedup = dedupFields.filter((col) => !isAvailableCol(col));
  if (missingDedup.length > 0) {
    throw new Error(`transform dedupBy 包含源数据集不存在的字段：${describeMissing(missingDedup)}（防止键全空导致塌缩为 1 行）。源数据集可用列：${availableList}`);
  }

  let filtered = sourceRows.filter((row) => {
    if (filterPort !== '') {
      if (String(row.port ?? '').trim() !== filterPort) return false;
    }
    if (typeof filter.protocol === 'string' && filter.protocol.trim() !== '') {
      if (String(row.protocol ?? '').toLowerCase() !== filter.protocol.trim().toLowerCase()) return false;
    }
    if (typeof filter.country === 'string' && filter.country.trim() !== '') {
      if (String(row.country ?? '').toLowerCase() !== filter.country.trim().toLowerCase()) return false;
    }
    if (typeof filter.ip === 'string' && filter.ip.trim() !== '') {
      if (String(row.ip ?? '') !== filter.ip.trim()) return false;
    }
    if (typeof filter.hostContains === 'string' && filter.hostContains.trim() !== '') {
      if (!String(row.host ?? '').toLowerCase().includes(filter.hostContains.trim().toLowerCase())) return false;
    }
    if (typeof filter.titleContains === 'string' && filter.titleContains.trim() !== '') {
      if (!String(row.title ?? '').toLowerCase().includes(filter.titleContains.trim().toLowerCase())) return false;
    }
    return true;
  });

  const afterFilterCount = filtered.length;
  let missingKeyRows = 0;
  if (dedupFields.length > 0) {
    const seen = new Set();
    const deduped = [];
    for (const row of filtered) {
      const k = dedupKey(row, dedupFields, { requireComplete: true });
      if (k === null) missingKeyRows += 1;
      else if (seen.has(k)) continue;
      else seen.add(k);
      deduped.push(row);
    }
    filtered = deduped;
  }

  if (targetColumns.includes('url')) {
    for (const row of filtered) {
      row.url = buildUrl(row);
    }
  }

  const outFormat = COLLECT_FORMATS.includes(args.format) ? args.format : manifest.format;
  const stem = sanitizeFileName(args.fileName) || `${jobId}_transformed`;
  const mode = outFormat === 'txt' ? txtMode(targetColumns) : 'url';
  const sink = await openExclusiveSink({
    path: join(outputDir, `${stem}.${outFormat}`),
    format: outFormat,
    columns: targetColumns,
    mode,
  });
  let written;
  try {
    written = await sink.writeRows(filtered);
  } finally {
    await sink.close();
  }

  const stats = computeLocalStats(filtered);

  const out = {
    action: 'transform',
    jobId,
    sourcePath: manifest.path,
    sourcePartial: manifest.partial === true,
    sourceStoppedReason: jobStopReason(manifest),
    path: sink.path,
    metaPath: '',
    format: outFormat,
    queries: manifest.queries ?? [],
    query: manifest.queries?.[0] || '',
    total: sourceRows.length,
    written,
    newRows: written,
    rowsFetched: 0,
    duplicatesSkipped: afterFilterCount - filtered.length,
    missingKeyRows,
    skippedEmptyRows: sink.skippedEmptyRows,
    apiCalls: 0,
    batches: 0,
    partial: false,
    stoppedReason: 'complete',
    nextBefore: null,
    resumable: false,
    fpointTripped: false,
    reportedConsumedFpoint: 0,
    durationMs: Date.now() - startedAt,
    dedupBy: dedupFields.join(','),
    fields: targetColumns.join(','),
    budgetSeconds: 0,
    localStats: stats,
  };
  if (manifest.profileId) {
    out.profile = {
      id: String(manifest.profileId),
      name: String(manifest.profileName || manifest.profileId),
      multiProfile: Number(profileCount) > 1,
    };
  }
  return out;
}

/** Count the entire directory, but return only the most recent jobs. */
export async function listDatasets({ ctx, policy, exec }) {
  const outputDir = await resolveOutputDir(ctx, policy, exec);
  const jobs = await listCheckpoints(outputDir);
  return {
    action: 'list',
    outputDir,
    totalJobs: jobs.length,
    jobs: jobs.slice(0, 30).map((j) => ({
      jobId: String(j.jobId || ''),
      profileId: String(j.profileId || ''),
      profileName: String(j.profileName || ''),
      path: String(j.path || ''),
      format: String(j.format || ''),
      query: Array.isArray(j.queries) && j.queries.length > 0 ? String(j.queries[0] || '') : '',
      queryCount: Array.isArray(j.queries) ? j.queries.length : 1,
      written: Number(j.written || 0),
      total: Number(j.total || 0),
      partial: j.partial === true,
      stoppedReason: jobStopReason(j),
      resumable: isJobResumable(j),
      updatedAt: String(j.updatedAt || ''),
    })),
  };
}
