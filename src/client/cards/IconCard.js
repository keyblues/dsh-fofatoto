/** Conversation card renderer for `fofa_icon`. */

import React from 'react';
import { copyButtonView } from '../components/CopyButton.js';
import { detailsCard, fieldList } from './ToolShell.js';

const h = React.createElement;

export function iconHead(_t, model) {
  return {
    summary: model.query || `icon_hash="${model.iconHash || ''}"`,
    suffix: model.bytes ? `${model.bytes}B` : '',
  };
}

export function renderIconBody({ t, model, copiedKey, onCopy }) {
  return [
    detailsCard([
      [
        h(
          'div',
          { className: 'fft_toolbarRow' },
          h('span', { className: 'fft_detailsText fft_mono' }, model.query || ''),
          model.query
            ? copyButtonView({
                id: 'iconQuery',
                text: model.query,
                label: t('tool.copyQuery'),
                copiedLabel: t('tool.copied'),
                copiedKey,
                onCopy,
              })
            : null,
        ),
        fieldList([
          { label: t('tool.iconHash'), value: model.iconHash, mono: true },
          { label: 'MD5', value: model.md5, mono: true },
          { label: t('tool.source'), value: `${model.source || ''} (${model.sourceType || ''})`, mono: true },
        ]),
      ],
    ]),
  ];
}
