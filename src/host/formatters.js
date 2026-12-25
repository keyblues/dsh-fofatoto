/**
 * Local asset distribution analytics, AI-First compact renderers,
 * and bounded spill-safe `presentationMeta` builders.
 */

import { buildUrl } from '../shared/fields.js';

function topBuckets(counts, limit = 6) {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

/** Compute local distribution counts from already-fetched rows (0 API calls). */
export function computeLocalStats(rows) {
  const ips = new Set();
  const ports = new Map();
  const protocols = new Map();
  const titles = new Map();
  const countries = new Map();
  const statusCodes = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const ip = String(row.ip ?? '').trim();
    if (ip !== '') ips.add(ip);

    const port = String(row.port ?? '').trim();
    if (port !== '') ports.set(port, (ports.get(port) || 0) + 1);

    const proto = String(row.protocol ?? '').trim().toLowerCase();
    if (proto !== '') protocols.set(proto, (protocols.get(proto) || 0) + 1);

    const title = String(row.title ?? '').trim().replace(/\s+/gu, ' ');
    if (title !== '') titles.set(title.slice(0, 80), (titles.get(title.slice(0, 80)) || 0) + 1);

    const country = String(row.country_name || row.country || '').trim();
    if (country !== '') countries.set(country, (countries.get(country) || 0) + 1);

    const status = String(row.status_code ?? '').trim();
    if (status !== '') statusCodes.set(status, (statusCodes.get(status) || 0) + 1);
  }

  return {
    uniqueIps: ips.size,
    topPorts: topBuckets(ports),
    topProtocols: topBuckets(protocols),
    topTitles: topBuckets(titles),
    topCountries: topBuckets(countries),
    statusCodes: topBuckets(statusCodes),
  };
}

/** Truncate heavy text fields (`banner`, `header`, `cert`) for model context hygiene. */
export function truncateCell(value, maxChars = 140) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/[\r\n]+/gu, ' ').trim();
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const bytes = Buffer.byteLength(text, 'utf8');
  return `${chars.slice(0, maxChars).join('')}… (${bytes}B)`;
}

/** Build bounded row preview for `presentationMeta` preserving requested columns. */
export function boundedPreviewRows(rows, maxRows = 20) {
  return (Array.isArray(rows) ? rows : []).slice(0, maxRows).map((row) => {
    const clean = {};
    if (!row || typeof row !== 'object') return clean;
    for (const [k, v] of Object.entries(row)) {
      if (v === null || v === undefined || v === '') continue;
      clean[k] = typeof v === 'string' ? truncateCell(v, 180) : v;
    }
    return clean;
  });
}

/* ------------------------------------------------------------------ */
/* AI-First Model Text Renderers                                       */
/* ------------------------------------------------------------------ */

export function renderStatus(value) {
  const acc = value.account || {};
  const parts = [
    `[配置源 ${value.profile?.name || value.profile?.id || 'default'}]`,
    acc.type === 'relay' ? '中转站' : '官方版',
    acc.valid ? 'Key 有效' : 'Key 无效',
  ];
  if (acc.membershipName) parts.push(acc.membershipName);
  if (acc.todayRemaining !== null && acc.todayRemaining !== undefined) parts.push(`今日剩余 ${acc.todayRemaining}`);
  if (acc.remainApiQuery !== null && acc.remainApiQuery !== undefined && acc.remainApiQuery !== -1) parts.push(`剩余查询 ${acc.remainApiQuery}`);
  if (acc.expiration) parts.push(`到期 ${acc.expiration}`);

  const lines = [parts.join(' · ')];
  lines.push(`能力门禁：host=${value.capabilities?.host || 'unknown'} · stats=${value.capabilities?.stats || 'unknown'} · 恒锁 page=1 (0 F 点)`);
  if (Array.isArray(value.profiles) && value.profiles.length > 1) {
    const labels = value.profiles.map((p) => `${p.id} (${p.name || p.id}${p.active ? ', 当前' : ''})`);
    lines.push(`可用配置源：${labels.join(', ')}`);
  }
  if (Array.isArray(value.datasets) && value.datasets.length > 0) {
    const totalCount = Number.isInteger(value.datasetTotal) ? value.datasetTotal : value.datasets.length;
    const shown = value.datasets.slice(0, 5);
    lines.push(`工作区已有数据集（共 ${totalCount} 个，显示最近 ${shown.length} 个）：`);
    for (const d of shown) {
      lines.push(`- ${d.jobId}: ${d.written} 行 (${d.format}) · ${d.stoppedReason} · ${d.query}`);
    }
    if (totalCount > shown.length) {
      lines.push(`… 另有 ${totalCount - shown.length} 个作业。fofa_collect(action="list") 展示最近的作业。`);
    }
  }
  return lines.join('\n');
}

function profileTag(value) {
  if (value?.profile?.multiProfile !== true) return '';
  const name = String(value.profile.name || value.profile.id || '').trim();
  return name ? `[账号 ${name}]` : '';
}

function formatFpoint(value) {
  if (!value.fpointTripped) return '0 F 点';
  const consumed = value.costReceipt?.reportedConsumedFpoint ?? value.reportedConsumedFpoint;
  return consumed > 0 ? `⚠️ F 点熔断 · 已消耗 ${consumed} F 点` : '⚠️ 已触发 F 点熔断';
}

export function renderScout(value) {
  const tag = profileTag(value);
  const prefix = tag ? `${tag} ` : '';
  const warnLine = Array.isArray(value.warnings) && value.warnings.length > 0
    ? `⚠️ 语法提醒：${value.warnings.join('；')}`
    : '';
  if (value.mode === 'count') {
    const lines = [`${prefix}规模摸底完成（共 ${value.items?.length || 0} 条查询 · ${formatFpoint(value)}）`];
    if (warnLine) lines.push(warnLine);
    for (const item of value.items || []) {
      lines.push(`- ${item.query} => ${item.ok ? `命中 ${item.total} 条` : `校验/请求失败：${item.error}`}`);
    }
    return lines.join('\n');
  }
  if (value.mode === 'stats') {
    const fallbackNote = value.usedFallback ? '（中转/等级回退本地样本统计）' : '';
    const lines = [`${prefix}统计聚合完成${fallbackNote} · 命中 ${value.total} 条 · ${formatFpoint(value)}`];
    if (warnLine) lines.push(warnLine);
    if (value.distinct && Object.keys(value.distinct).length > 0) {
      lines.push(`唯一计数：${Object.entries(value.distinct).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    for (const [dim, buckets] of Object.entries(value.aggs || {})) {
      if (!Array.isArray(buckets) || buckets.length === 0) continue;
      lines.push(`Top ${dim}: ${buckets.slice(0, 5).map((b) => `${b.name}(${b.count})`).join(' · ')}`);
    }
    return lines.join('\n');
  }
  // host mode
  const fallbackNote = value.usedFallback ? '（回退普通检索聚合）' : '';
  const lines = [
    `${prefix}主机画像 ${value.host}${fallbackNote} · IP ${value.ip || '—'} · ${value.countryName || value.countryCode || '—'} · ${value.org || '—'} · ${formatFpoint(value)}`,
  ];
  if (Array.isArray(value.ports) && value.ports.length > 0) lines.push(`开放端口：${value.ports.join(', ')}`);
  if (Array.isArray(value.protocols) && value.protocols.length > 0) lines.push(`协议：${value.protocols.join(', ')}`);
  if (Array.isArray(value.products) && value.products.length > 0) lines.push(`产品指纹：${value.products.slice(0, 12).join(', ')}`);
  if (Array.isArray(value.domains) && value.domains.length > 0) lines.push(`关联域名：${value.domains.slice(0, 12).join(', ')}`);
  return lines.join('\n');
}

export function renderQuery(value) {
  const tag = profileTag(value);
  const header = [
    tag,
    `命中 ${value.total} 条`,
    `本页 ${value.rows?.length || 0} 条`,
    `去重 IP ${value.localStats?.uniqueIps ?? 0}`,
    value.cached ? '缓存命中 (0 额度)' : '实时查询',
    formatFpoint(value),
  ].filter(Boolean).join(' · ');

  const lines = [header, `语句：${value.query}`, `字段：${value.fields}`];
  if (Array.isArray(value.warnings) && value.warnings.length > 0) {
    lines.push(`⚠️ 语法提醒：${value.warnings.join('；')}`);
  }
  const stats = value.localStats;
  if (stats?.topPorts?.length) {
    lines.push(`端口分布：${stats.topPorts.map((b) => `${b.name}(${b.count})`).join(', ')}`);
  }
  if (stats?.topProtocols?.length) {
    lines.push(`协议分布：${stats.topProtocols.map((b) => `${b.name}(${b.count})`).join(', ')}`);
  }

  const previewLimit = 25;
  const cols = String(value.fields || '').split(',').map((s) => s.trim()).filter(Boolean);
  const shown = (value.rows || []).slice(0, previewLimit);
  if (shown.length > 0) {
    lines.push('');
    lines.push(cols.join(' | '));
    lines.push(cols.map(() => '---').join(' | '));
    for (const row of shown) {
      lines.push(cols.map((c) => truncateCell(c === 'url' ? (row.url || buildUrl(row)) : row[c], 120) || '—').join(' | '));
    }
    if (value.rows.length > shown.length) {
      lines.push(`… 此处仅显示本页前 ${shown.length} 条，另有 ${value.rows.length - shown.length} 条未展示。`);
    }
  } else {
    lines.push('本页无匹配记录。');
  }
  if (!value.fpointTripped && value.total > (value.rows?.length || 0)) {
    lines.push(`提示：总命中 ${value.total} 条，当前返回 ${value.rows?.length || 0} 条。如需全量采集导出请使用 fofa_collect(action="start")。`);
  }
  return lines.join('\n');
}

export function renderCollect(value) {
  if (value.action === 'list') {
    const jobs = value.jobs || [];
    if (jobs.length === 0) return `目录 ${value.outputDir} 下暂无采集作业。`;
    const total = value.totalJobs ?? jobs.length;
    const preview = total > jobs.length ? `，显示最近 ${jobs.length} 个` : '';
    return [
      `共 ${total} 个数据集作业${preview}（${value.outputDir}）`,
      ...jobs.map((j) => {
        const who = j.profileName || j.profileId ? ` · 账号 ${j.profileName || j.profileId}` : '';
        return `- ${j.jobId}: ${j.written} 行 (${j.format}) · ${j.stoppedReason}${who} · ${j.path}`;
      }),
    ].join('\n');
  }
  const acctTag = profileTag(value);
  const tag = value.action === 'transform' ? '本地加工完成 (0 额度)' : value.partial ? `采集暂停 (${value.stoppedReason})` : '采集完成';
  const bits = [acctTag, tag, `jobId=${value.jobId}`, `${value.format}`, `累计 ${value.written} 行`].filter(Boolean);
  if (value.action !== 'transform') bits.push(`本次新增 ${value.newRows} 行`);
  if (value.apiCalls !== undefined) bits.push(`API ${value.apiCalls} 次`);
  bits.push(formatFpoint(value));
  const lines = [bits.join(' · '), `输出路径：${value.path}`];
  if (value.sourcePartial) lines.push(`⚠️ 源作业未完成（${value.sourceStoppedReason}），仅处理已有记录。`);
  if (value.missingKeyRows) lines.push(`去重字段不完整，${value.missingKeyRows} 行未参与去重。`);
  if (value.skippedEmptyRows) lines.push(`TXT 已跳过 ${value.skippedEmptyRows} 行空值。`);
  if (Array.isArray(value.warnings) && value.warnings.length > 0) {
    lines.push(`⚠️ 提醒：${value.warnings.join('；')}`);
  }
  if (value.stoppedReason === 'tier-limit') {
    lines.push('提示：当前官方账号等级不支持 lastupdatetime 游标字段，已安全保存首批 0-F 点结果（如需突破单页 1 万条深拉，请升级官方专业版或使用兼容中转源）。');
  }
  if (value.stoppedReason === 'dedup-saturated') {
    lines.push('提示：连续多批命中均与已采集去重键重复（0 新增），已保护性停止以节省 API 额度。');
  }
  if (value.resumable && !value.fpointTripped) {
    lines.push(`断点续拉：fofa_collect(action="resume", jobId="${value.jobId}")`);
  }
  if (value.action === 'transform') lines.push(`源文件：${value.sourcePath}（jobId 仍指向源作业）`);
  else if (value.format !== 'txt') lines.push(`二次加工：fofa_collect(action="transform", jobId="${value.jobId}", ...)`);
  return lines.join('\n');
}

export function renderIcon(value) {
  return [
    `提取成功 · icon_hash="${value.iconHash}"${value.md5 ? ` · md5=${value.md5}` : ''}`,
    `来源：${value.source} (${value.sourceType})`,
    `FOFA 查询语句：${value.query}`,
  ].join('\n');
}
