/**
 * Conversation card renderer for `fofa_collect`:
 * Progress bar, jobId, clickable file path + copy button, 0-quota transform badge,
 * resume hint, and F-point Tripwire alert.
 */

import React from 'react';
import { copyButtonView, metricStripView } from '../components/CopyButton.js';
import { cardNote, clip, detailsCard, fieldList, hasValue, profileLabel, profilePrefix } from './ToolShell.js';

const h = React.createElement;

function reasonLabel(t, reason, fallback = '') {
  const code = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : fallback;
  if (!code) return '';
  const key = `tool.reason.${code}`;
  const label = t(key);
  return label === key ? code : label;
}

export function collectHead(t, model) {
  if (model.action === 'list') {
    const jobs = Array.isArray(model.jobs) ? model.jobs : [];
    const total = model.totalJobs ?? jobs.length;
    const suffix = total > jobs.length ? `${total} (${t('tool.preview')} ${jobs.length})` : String(total);
    return { summary: t('tool.datasets'), suffix };
  }
  const prefix = profilePrefix(model);
  const written = Number.isInteger(model.written) ? `${model.written} ${t('tool.rows')}` : '';
  const base = model.query ? model.query : model.jobId || '';
  const summary = base ? clip(`${prefix}${base}`, 60) : prefix.trim();
  const tag = model.sourcePartial ? t('tool.sourcePartial')
    : model.action === 'transform' ? t('tool.zeroQuota') : model.partial ? t('tool.partial') : '';
  return {
    summary,
    suffix: [written, tag].filter(Boolean).join(' · '),
  };
}

export function renderCollectBody({ t, model, openFile, copiedKey, onCopy }) {
  if (model.action === 'list') {
    const jobs = Array.isArray(model.jobs) ? model.jobs : [];
    if (jobs.length === 0) return [detailsCard([[h('div', { className: 'fft_detailsDescription' }, t('tool.noRows'))]])];
    return [
      detailsCard(
        jobs.map((j) => [
          h(
            'div',
            { className: 'fft_detailsHeading' },
            h('span', { className: 'fft_detailsText fft_mono' }, j.jobId),
            h('span', { className: 'fft_detailsBadge', 'data-tone': j.partial ? 'warning' : 'success' }, reasonLabel(t, j.stoppedReason)),
          ),
          fieldList([
            (j.profileName || j.profileId)
              ? {
                  label: t('tool.account'),
                  value: j.profileName && j.profileId && j.profileName !== j.profileId ? `${j.profileName} (${j.profileId})` : (j.profileName || j.profileId),
                }
              : null,
            { label: t('tool.query'), value: j.query, mono: true },
            { label: t('tool.written'), value: `${j.written} ${t('tool.rows')} (${j.format})` },
          ]),
        ]),
      ),
    ];
  }

  const path = typeof model.path === 'string' ? model.path : '';
  const openPath = () => {
    if (!path || typeof openFile !== 'function') return;
    try {
      openFile(path);
    } catch {
      // Best-effort
    }
  };

  const total = Number(model.total || 0);
  const written = Number(model.written || 0);
  const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : model.partial ? 50 : 100;
  const reasonTone = model.fpointTripped ? 'error' : model.partial || model.sourcePartial ? 'warning' : 'success';

  const items = [
    [
      h(
        'div',
        { className: 'fft_detailsHeading' },
        h('span', { className: 'fft_detailsText fft_mono' }, model.jobId || 'dataset'),
        model.profile?.multiProfile === true
          ? h('span', { className: 'fft_badgePill', title: profileLabel(model) }, model.profile.name || model.profile.id)
          : null,
        model.action === 'transform'
          ? h('span', { className: 'fft_badgePill', 'data-tone': 'accent' }, t('tool.zeroQuota'))
          : null,
        h(
          'span',
          { className: 'fft_detailsBadge', 'data-tone': reasonTone },
          reasonLabel(t, model.stoppedReason, 'complete'),
        ),
      ),
      model.action === 'transform' ? null : h(
        'div',
        { className: 'fft_progressWrap' },
        h('div', { className: 'fft_progressBar' }, h('div', { className: 'fft_progressFill', style: { width: `${pct}%` } })),
        h('span', { className: 'fft_progressText fft_mono' }, total > 0 ? `${written}/${total} (${pct}%)` : `${written}`),
      ),
      metricStripView([
        model.action === 'transform' ? { label: t('tool.sourceRows'), value: total } : null,
        { label: t('tool.written'), value: `${written} ${t('tool.rows')}` },
        model.action !== 'transform' && hasValue(model.newRows) ? { label: t('tool.newRows'), value: model.newRows } : null,
        { label: t('tool.calls'), value: model.apiCalls ?? 0 },
        { label: t('tool.duration'), value: hasValue(model.durationMs) ? `${model.durationMs} ms` : null },
      ]),
    ],
    [
      h(
        'div',
        { className: 'fft_toolbarRow' },
        typeof openFile === 'function' && path
          ? h('button', { type: 'button', className: 'fft_detailsPath fft_mono', title: path, onClick: openPath }, path)
          : h('span', { className: 'fft_detailsText fft_mono' }, path || '—'),
        path
          ? copyButtonView({
              id: 'path',
              text: path,
              label: t('tool.copy'),
              copiedLabel: t('tool.copied'),
              copiedKey,
              onCopy,
            })
          : null,
      ),
      fieldList([
        model.profile?.multiProfile === true ? { label: t('tool.account'), value: profileLabel(model) } : null,
        { label: t('tool.query'), value: model.query, mono: true },
        { label: t('tool.fields'), value: model.fields },
        { label: t('tool.dedupBy'), value: model.dedupBy },
        { label: t('tool.cursor'), value: model.nextBefore, mono: true },
      ]),
    ],
  ];

  const nodes = [detailsCard(items)];
  if (model.sourcePartial) {
    const label = reasonLabel(t, model.sourceStoppedReason);
    const reason = label ? ` (${label})` : '';
    nodes.push(cardNote(t('tool.sourcePartial') + reason, 'warn'));
  }
  if (model.missingKeyRows) nodes.push(cardNote(`${t('tool.missingKeyRows')} · ${model.missingKeyRows}`, 'warn'));
  if (model.skippedEmptyRows) nodes.push(cardNote(`${t('tool.skippedEmptyRows')} · ${model.skippedEmptyRows}`, 'warn'));
  if (Array.isArray(model.warnings) && model.warnings.length > 0) {
    nodes.push(cardNote(model.warnings.join('；'), 'warn'));
  }
  if (model.fpointTripped) nodes.push(cardNote(t('tool.fpointAlert'), 'warn'));
  else if (model.resumable) nodes.push(cardNote(t('tool.resumeHint'), 'warn'));
  return nodes;
}
