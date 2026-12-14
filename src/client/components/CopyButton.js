/**
 * Pure helper functions (no React Hooks) shared across settings and tool cards
 * so card trees expand cleanly in both real React and lightweight test shims.
 */

import React from 'react';
import { checkIcon, copyIcon } from '../icons.js';

const h = React.createElement;

export function copyButtonView({ text, label, copiedLabel, id, copiedKey, onCopy, className }) {
  const isCopied = copiedKey === id;
  return h(
    'button',
    {
      type: 'button',
      className: className ? `fft_copyBtn ${className}` : 'fft_copyBtn',
      title: label,
      onClick: (event) => {
        event?.stopPropagation?.();
        if (typeof onCopy === 'function') onCopy(id, text);
      },
    },
    isCopied ? checkIcon(12) : copyIcon(12),
    h('span', null, isCopied ? copiedLabel || 'Copied' : label || 'Copy'),
  );
}

export function metricStripView(items) {
  const valid = (Array.isArray(items) ? items : []).filter(
    (item) => item && item.value !== undefined && item.value !== null && item.value !== '',
  );
  if (valid.length === 0) return null;
  return h(
    'div',
    { className: 'fft_metricStrip' },
    ...valid.map((item, idx) =>
      h(
        'div',
        { key: idx, className: 'fft_metricCell' },
        h('span', { className: 'fft_metricLabel' }, item.label),
        h(
          'span',
          { className: item.mono ? 'fft_metricValue fft_mono' : 'fft_metricValue', 'data-tone': item.tone },
          String(item.value),
        ),
      ),
    ),
  );
}

export function barChartView({ title, buckets }) {
  const list = Array.isArray(buckets) ? buckets.filter((b) => b && Number(b.count) > 0) : [];
  if (list.length === 0) return null;
  const max = Math.max(...list.map((b) => Number(b.count) || 0), 1);

  return h(
    'div',
    { className: 'fft_barGroup' },
    title ? h('div', { className: 'fft_barGroupTitle' }, title) : null,
    h(
      'div',
      { className: 'fft_barList' },
      ...list.slice(0, 6).map((b, idx) => {
        const pct = Math.max(4, Math.round(((Number(b.count) || 0) / max) * 100));
        return h(
          'div',
          { key: idx, className: 'fft_barRow' },
          h('span', { className: 'fft_barLabel fft_mono', title: String(b.name) }, String(b.name)),
          h(
            'div',
            { className: 'fft_barTrack' },
            h('div', { className: 'fft_barFill', style: { width: `${pct}%` } }),
          ),
          h('span', { className: 'fft_barCount' }, String(b.count)),
        );
      }),
    ),
  );
}
