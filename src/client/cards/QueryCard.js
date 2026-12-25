/**
 * Conversation card renderer for `fofa_query`:
 * Copy query/targets buttons, local distribution mini-bars,
 * dynamic columns table matching requested fields, and live client-side filter.
 */

import React from 'react';
import { barChartView, copyButtonView } from '../components/CopyButton.js';
import { cardNote, cellValue, clip, detailsCard, hasValue, profileLabel, profilePrefix } from './ToolShell.js';

const h = React.createElement;

export function queryHead(t, model) {
  const q = typeof model.query === 'string' ? model.query : '';
  const total = hasValue(model.total) ? model.total : 0;
  const cachedBit = model.cached ? ' · cache' : '';
  const prefix = profilePrefix(model);
  return {
    summary: q ? clip(`${prefix}${q}`, 68) : prefix.trim(),
    suffix: `${t('tool.hit')} ${total}${cachedBit}`,
  };
}

export function renderQueryBody({ t, model, filterText, setFilterText, copiedKey, onCopy }) {
  const rows = Array.isArray(model.rows) ? model.rows : [];
  const cols = String(model.fields || 'host,ip,port,protocol,title')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const needle = String(filterText || '').trim().toLowerCase();
  const visible = needle === ''
    ? rows
    : rows.filter((r) => cols.some((c) => String(r?.[c] ?? '').toLowerCase().includes(needle)));

  const preview = visible.slice(0, 20);
  const targetText = preview
    .map((r) => r?.url || r?.host || r?.ip || '')
    .filter(Boolean)
    .join('\n');
  const totalRows = hasValue(model.rowCount) ? Number(model.rowCount) : rows.length;
  const rowSummary = totalRows > preview.length
    ? `${t('tool.rows')} ${totalRows} (${t('tool.preview')} ${preview.length})`
    : `${t('tool.rows')} ${totalRows}`;
  const reportedFpt = model.costReceipt?.reportedConsumedFpoint;
  const fptText = model.fpointTripped ? `⚠ ${reportedFpt ?? '>0'} F-pt` : '0 F-pt';

  const items = [
    [
      h(
        'div',
        { className: 'fft_toolbarRow' },
        h('span', { className: 'fft_mono fft_queryBadge', title: model.query }, clip(model.query || '', 88)),
        h(
          'div',
          { className: 'fft_toolbarActions' },
          model.profile?.multiProfile === true
            ? h('span', { className: 'fft_badgePill', title: profileLabel(model) }, model.profile.name || model.profile.id)
            : null,
          h('span', { className: 'fft_badgePill', 'data-tone': model.cached ? 'accent' : undefined }, model.cached ? t('tool.cached') : t('tool.live')),
          copyButtonView({
            id: 'query',
            text: model.query || '',
            label: t('tool.copyQuery'),
            copiedLabel: t('tool.copied'),
            copiedKey,
            onCopy,
          }),
          targetText
            ? copyButtonView({
                id: 'targets',
                text: targetText,
                label: t('tool.copyTargets'),
                copiedLabel: t('tool.copied'),
                copiedKey,
                onCopy,
              })
            : null,
        ),
      ),
      h(
        'div',
        { className: 'fft_statsInline' },
        h('span', null, `${t('tool.hit')} ${model.total ?? 0}`),
        h('span', null, rowSummary),
        model.localStats?.uniqueIps !== undefined ? h('span', null, `${t('tool.uniqueIps')} ${model.localStats.uniqueIps}`) : null,
        h('span', { className: model.fpointTripped ? 'fft_mono fft_fptWarn' : 'fft_mono' }, fptText),
      ),
    ],
  ];

  const charts = [];
  if (model.localStats?.topPorts?.length) charts.push(barChartView({ title: 'port', buckets: model.localStats.topPorts }));
  if (model.localStats?.topProtocols?.length) charts.push(barChartView({ title: 'protocol', buckets: model.localStats.topProtocols }));
  if (charts.length > 0) items.push([h('div', { className: 'fft_chartsGrid' }, ...charts)]);

  if (rows.length > 0) {
    items.push([
      h('input', {
        className: 'fft_filterInput',
        type: 'text',
        'aria-label': t('tool.filterPlaceholder'),
        value: filterText,
        placeholder: t('tool.filterPlaceholder'),
        onChange: (e) => setFilterText(e.target.value),
      }),
      preview.length === 0
        ? h('div', { className: 'fft_detailsDescription' }, t('tool.noRows'))
        : h(
            'div',
            { className: 'fft_tableWrap' },
            h(
              'table',
              { className: 'fft_table' },
              h(
                'thead',
                null,
                h('tr', null, ...cols.map((c) => h('th', { key: c, className: 'fft_mono' }, c))),
              ),
              h(
                'tbody',
                null,
                ...preview.map((row, idx) =>
                  h(
                    'tr',
                    { key: idx },
                    ...cols.map((c) => h('td', { key: c, title: cellValue(row?.[c]) }, clip(cellValue(row?.[c]), 64))),
                  ),
                ),
              ),
            ),
          ),
    ]);
  } else {
    items.push([h('div', { className: 'fft_detailsDescription' }, t('tool.noRows'))]);
  }

  const nodes = [detailsCard(items)];
  if (Array.isArray(model.warnings) && model.warnings.length > 0) {
    nodes.push(cardNote(model.warnings.join('；'), 'warn'));
  }
  if (model.fpointTripped) nodes.push(cardNote(t('tool.fpointAlert'), 'warn'));
  return nodes;
}
