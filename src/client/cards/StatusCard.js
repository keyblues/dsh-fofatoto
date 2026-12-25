/** Conversation card renderer for `fofa_status`. */

import React from 'react';
import { metricStripView } from '../components/CopyButton.js';
import { clip, detailsCard, fieldList, hasValue } from './ToolShell.js';

const h = React.createElement;

export function statusHead(t, model) {
  const acc = model.account || {};
  const typeLabel = acc.type === 'relay' ? t('tool.relay') : t('tool.standard');
  const profileName = model.profile?.name || model.profile?.id || '';
  const summary = [profileName, typeLabel].filter(Boolean).join(' · ');
  const suffix = hasValue(acc.todayRemaining)
    ? `${t('receipt.today')} ${acc.todayRemaining}`
    : hasValue(acc.remainApiQuery) && acc.remainApiQuery !== -1
      ? `${t('receipt.remain')} ${acc.remainApiQuery}`
      : '';
  return { summary, suffix };
}

export function renderStatusBody({ t, model }) {
  const acc = model.account || {};
  const caps = model.capabilities || {};
  const valid = acc.valid === true;
  const datasets = Array.isArray(model.datasets) ? model.datasets : [];

  const items = [
    [
      h(
        'div',
        { className: 'fft_detailsHeading' },
        h('span', { className: 'fft_detailsText' }, `${model.profile?.name || model.profile?.id || 'default'} (${acc.type === 'relay' ? t('tool.relay') : t('tool.standard')})`),
        h(
          'span',
          { className: 'fft_detailsBadge', 'data-tone': valid ? 'success' : 'error' },
          valid ? t('tool.validBadge') : t('tool.invalidBadge'),
        ),
      ),
      h(
        'div',
        { className: 'fft_detailsSubtitle fft_mono' },
        [acc.baseUrl, t(`source.${model.source || 'none'}`), `HTTP ${model.httpStatus || 200}`].filter(Boolean).join(' · '),
      ),
      metricStripView([
        { label: t('receipt.today'), value: acc.todayRemaining },
        { label: t('receipt.remain'), value: acc.remainApiQuery === -1 ? '∞' : acc.remainApiQuery },
        { label: t('receipt.membership'), value: acc.membershipName || (acc.vipLevel != null ? `VIP ${acc.vipLevel}` : null) },
        { label: t('receipt.expiration'), value: acc.expiration },
      ]),
      fieldList([
        { label: 'host / stats', value: `host:${caps.host || 'unknown'} · stats:${caps.stats || 'unknown'} · page=1`, mono: true },
        { label: 'username', value: acc.username },
      ]),
    ],
  ];

  const totalDatasets = hasValue(model.datasetTotal) ? Number(model.datasetTotal) : datasets.length;
  if (datasets.length > 0) {
    items.push([
      h('div', { className: 'fft_detailsHeading' }, h('span', { className: 'fft_detailsText' }, `${t('tool.datasets')} (${totalDatasets})`)),
      ...datasets.slice(0, 5).map((d) =>
        h(
          'div',
          { className: 'fft_datasetMini' },
          h('span', { className: 'fft_mono' }, d.jobId),
          h('span', null, `${d.written} ${t('tool.rows')} · ${d.format} · ${clip(d.query, 44)}`),
        ),
      ),
      totalDatasets > 5 ? h('div', { className: 'fft_detailsSubtitle' }, `+${totalDatasets - 5} ${t('tool.more')}`) : null,
    ]);
  }

  return [detailsCard(items)];
}
