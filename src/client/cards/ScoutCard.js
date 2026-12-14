/** Conversation card renderer for `fofa_scout` (`count`, `stats`, `host`). */

import React from 'react';
import { barChartView } from '../components/CopyButton.js';
import { cardNote, clip, detailsCard, fieldList, hasValue, profileLabel, profilePrefix } from './ToolShell.js';

const h = React.createElement;

export function scoutHead(t, model) {
  const prefix = profilePrefix(model);
  if (model.mode === 'count') {
    const items = Array.isArray(model.items) ? model.items : [];
    const first = items[0];
    return {
      summary: first ? clip(`${prefix}${first.query}`, 64) : `${prefix}count`,
      suffix: items.length > 1 ? `${items.length} queries` : first?.ok ? `${t('tool.hit')} ${first.total}` : '',
    };
  }
  if (model.mode === 'stats') {
    return {
      summary: `${prefix}stats${model.usedFallback ? ` (${t('tool.fallback')})` : ''}`,
      suffix: hasValue(model.total) ? `${t('tool.hit')} ${model.total}` : '',
    };
  }
  const ports = Array.isArray(model.ports) ? model.ports : [];
  return {
    summary: `${prefix}${model.host || model.ip || 'host'}`,
    suffix: ports.length > 0 ? `${ports.length} ports` : '',
  };
}

export function renderScoutBody({ t, model }) {
  const nodes = [];
  const items = [];

  if (model.usedFallback) {
    items.push([
      h(
        'div',
        { className: 'fft_detailsHeading' },
        h('span', { className: 'fft_badgePill' }, t('tool.fallback')),
        model.fallbackReason ? h('span', { className: 'fft_detailsSubtitle' }, model.fallbackReason) : null,
      ),
    ]);
  }

  if (model.mode === 'count') {
    if (model.profile?.multiProfile === true) {
      items.push([
        h(
          'div',
          { className: 'fft_detailsHeading' },
          h('span', { className: 'fft_badgePill', title: profileLabel(model) }, `${t('tool.account')}: ${model.profile.name || model.profile.id}`),
        ),
      ]);
    }
    for (const entry of model.items || []) {
      items.push([
        h(
          'div',
          { className: 'fft_detailsHeading' },
          h('span', { className: 'fft_detailsText fft_mono' }, entry.query),
          h(
            'span',
            { className: 'fft_detailsBadge', 'data-tone': entry.ok ? 'success' : 'error' },
            entry.ok ? `${entry.total}` : t('tool.failed'),
          ),
        ),
        !entry.ok && entry.error ? h('div', { className: 'fft_detailsSubtitle' }, entry.error) : null,
      ]);
    }
    nodes.push(detailsCard(items));
    if (Array.isArray(model.warnings) && model.warnings.length > 0) {
      nodes.push(cardNote(model.warnings.join('；'), 'warn'));
    }
    return nodes;
  }

  if (model.mode === 'stats') {
    const distinctStr = model.distinct && Object.keys(model.distinct).length > 0
      ? Object.entries(model.distinct).map(([k, v]) => `${k}=${v}`).join(' · ')
      : '';
    items.push([
      model.profile?.multiProfile === true
        ? h(
            'div',
            { className: 'fft_detailsHeading' },
            h('span', { className: 'fft_badgePill', title: profileLabel(model) }, `${t('tool.account')}: ${model.profile.name || model.profile.id}`),
          )
        : null,
      fieldList([
        { label: t('tool.hit'), value: model.total },
        distinctStr ? { label: 'distinct', value: distinctStr, mono: true } : null,
      ]),
    ]);
    const aggs = model.aggs && typeof model.aggs === 'object' ? Object.entries(model.aggs) : [];
    const charts = aggs
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([dim, list]) => barChartView({ title: dim, buckets: list }));
    if (charts.length > 0) items.push([h('div', { className: 'fft_chartsGrid' }, ...charts)]);
    nodes.push(detailsCard(items));
    if (Array.isArray(model.warnings) && model.warnings.length > 0) {
      nodes.push(cardNote(model.warnings.join('；'), 'warn'));
    }
    if (model.fpointTripped) nodes.push(cardNote(t('tool.fpointAlert'), 'warn'));
    return nodes;
  }

  // host mode
  const ports = Array.isArray(model.ports) ? model.ports : [];
  const protocols = Array.isArray(model.protocols) ? model.protocols : [];
  const products = Array.isArray(model.products) ? model.products : [];
  const domains = Array.isArray(model.domains) ? model.domains : [];

  items.push([
    h(
      'div',
      { className: 'fft_detailsHeading' },
      h('span', { className: 'fft_detailsText fft_mono' }, model.host || model.ip || '—'),
      model.profile?.multiProfile === true
        ? h('span', { className: 'fft_badgePill', title: profileLabel(model) }, `${t('tool.account')}: ${model.profile.name || model.profile.id}`)
        : null,
      model.countryName || model.countryCode
        ? h('span', { className: 'fft_badgePill' }, [model.countryCode, model.countryName].filter(Boolean).join(' · '))
        : null,
    ),
    fieldList([
      { label: 'IP', value: model.ip, mono: true },
      { label: 'ASN', value: model.asn, mono: true },
      { label: 'ORG', value: model.org },
      { label: t('tool.protocols'), value: protocols.join(', ') },
      { label: t('tool.products'), value: products.slice(0, 10).join(', ') },
      { label: t('tool.domains'), value: domains.slice(0, 10).join(', '), mono: true },
    ]),
    ports.length > 0
      ? h(
          'div',
          { className: 'fft_chipsRow' },
          ...ports.slice(0, 24).map((p) => h('span', { key: p, className: 'fft_portChip fft_mono' }, String(p))),
        )
      : null,
  ]);
  nodes.push(detailsCard(items));
  if (model.fpointTripped) nodes.push(cardNote(t('tool.fpointAlert'), 'warn'));
  return nodes;
}
