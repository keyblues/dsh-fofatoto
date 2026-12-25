/**
 * Shared DSH ToolRow Disclosure Shell (`tool.call.toolview`).
 * Preserves DSH native `data-disclosure-row`, shimmer sweep, and stable `useDisclosure` ref.
 */

import React from 'react';
import { chevronIcon, inspectIcon, toolIcon } from '../icons.js';
import { makeTranslator } from '../i18n.js';

const h = React.createElement;

// The bundle factory supplies DSH's require. Older hosts may lack the module or the export.
let InspectButton;
try {
  InspectButton = require('@deepseek-ai/dsh-client-ui-primitives/client').InspectButton;
} catch {
  // Use the native button below when UI primitives are unavailable.
}

function inspectButtonView(label, onClick) {
  if (InspectButton) return h(InspectButton, { label, onClick });
  return h('button', { type: 'button', className: 'fft_inspectFallback', onClick }, inspectIcon(), label);
}

export function hasValue(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim() !== '';
  return false;
}

export function clip(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

export function cellValue(value) {
  if (value === null || value === undefined) return '—';
  const text = String(value).trim();
  return text === '' ? '—' : text;
}

export function profilePrefix(model) {
  if (model?.profile?.multiProfile !== true) return '';
  const name = String(model.profile.name || model.profile.id || '').trim();
  return name ? `[${name}] ` : '';
}

export function profileLabel(model) {
  const id = String(model?.profile?.id || '').trim();
  const name = String(model?.profile?.name || '').trim();
  if (name && id && name !== id) return `${name} (${id})`;
  return name || id;
}

export function blockArgs(block) {
  if (block === null || block === undefined) return null;
  const raw = typeof block.kind === 'string' ? block.call?.argsRaw : block.call?.argsRaw ?? block.argsRaw;
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function blockText(block) {
  const content = block !== null && block !== undefined && Array.isArray(block.content) ? block.content : [];
  return content
    .filter((entry) => entry !== null && typeof entry === 'object' && entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => entry.text)
    .join('\n');
}

export function blockMeta(block) {
  const meta = block === null || block === undefined ? undefined : block.meta;
  return meta !== null && typeof meta === 'object' && !Array.isArray(meta) && typeof meta.kind === 'string' ? meta : null;
}

export function blockError(block) {
  return blockText(block).replace(/^Error:\s*/u, '');
}

export function contentSpilled(block) {
  return /^\s*(?:Full formatted result stored at\s+\S|(?:完整)?结果已落盘(?:[：:。\s]|$))/imu.test(blockText(block));
}

export function blockValue(block) {
  const text = blockText(block);
  if (text === '') return null;
  const lines = text.split('\n');
  const index = lines.findIndex((line) => line.startsWith('{'));
  if (index === -1) return null;
  try {
    const value = JSON.parse(lines.slice(index).join('\n'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function headText(masked, className, value, key) {
  const shared = `fft_shimmerText ${className}`;
  return masked ? h('span', { key, className: shared, 'data-shimmer-text': value }) : h('span', { key, className: shared }, value);
}

function shimmerLine({ active, render }) {
  return h(
    'span',
    { className: 'fft_shimmer', 'data-shimmer': active ? '' : undefined },
    h('span', { className: 'fft_shimmerContent' }, render(false)),
    active
      ? h(
          'span',
          { className: 'fft_shimmerDecoration', 'aria-hidden': 'true', inert: '' },
          h(
            'span',
            { className: 'fft_shimmerSweep' },
            h('span', { className: 'fft_shimmerContent fft_shimmerHighlight' }, render(true)),
          ),
        )
      : null,
  );
}

export function ioCard(label, text, isError) {
  return h(
    'div',
    { className: 'fft_ioCard' },
    h(
      'div',
      { className: 'fft_ioSection' },
      h('span', { className: 'fft_ioLabel' }, label),
      h('span', { className: 'fft_ioText', 'data-error': isError ? 'true' : undefined }, text),
    ),
  );
}

export function detailsCard(items) {
  const rows = items.filter((nodes) => nodes.filter((node) => node !== null && node !== undefined).length > 0);
  if (rows.length === 0) return null;
  return h(
    'div',
    { className: 'fft_detailsCard' },
    h(
      'ul',
      { className: 'fft_detailsList' },
      ...rows.map((nodes, idx) =>
        h('li', { key: idx, className: 'fft_detailsItem' }, ...nodes.filter((node) => node !== null && node !== undefined)),
      ),
    ),
  );
}

export function fieldList(fields) {
  const rows = fields
    .filter((f) => f !== null && f !== undefined && hasValue(f.value))
    .map((f, idx) =>
      h(
        'div',
        { key: idx, className: 'fft_detailsField' },
        h('dt', null, f.label),
        h('dd', null, f.mono ? h('span', { className: 'fft_mono' }, String(f.value)) : String(f.value)),
      ),
    );
  return rows.length === 0 ? null : h('dl', { className: 'fft_detailsFields' }, ...rows);
}

export function cardNote(text, tone) {
  return h('div', { className: 'fft_note', 'data-tone': tone }, text);
}

function pendingBody(t, args) {
  const req = args !== null && typeof args === 'object' ? args : {};
  const acct = typeof req.profile === 'string' && req.profile.trim() !== '' ? req.profile.trim() : '';
  const q = typeof req.query === 'string' && req.query !== '' ? req.query : req.host || req.target || req.jobId || t('tool.preparing');
  return [
    detailsCard([
      [
        fieldList([
          acct ? { label: t('tool.account'), value: acct } : null,
          { label: t('tool.query'), value: q, mono: true },
          hasValue(req.size) ? { label: 'size', value: req.size } : null,
          hasValue(req.limit) ? { label: 'limit', value: req.limit } : null,
          typeof req.fields === 'string' && req.fields !== '' ? { label: t('tool.fields'), value: req.fields } : null,
        ]),
      ],
    ]),
  ];
}

function copyWithTextarea(value) {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false;
  const activeElement = document.activeElement;
  const area = document.createElement('textarea');
  area.value = value;
  area.readOnly = true;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.setAttribute('aria-hidden', 'true');
  document.body.appendChild(area);
  try {
    area.select();
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    area.remove();
    activeElement?.focus?.();
  }
}

export function createToolRow({ heads, bodies }) {
  return function FofaToolRow(props) {
    const t = React.useMemo(() => makeTranslator(props?.t), [props?.t]);
    const phase = props?.phase;
    const block = props?.block;
    const toolName = typeof props?.toolName === 'string' ? props.toolName : '';
    const openFile = props?.openFile;
    const inspect = props?.inspect;
    const preparing = phase === 'preparing';
    const pending = phase !== 'result';
    const failed = !pending && block !== null && block !== undefined && block.isError === true;

    const [filterText, setFilterText] = React.useState('');
    const [copiedKey, setCopiedKey] = React.useState('');
    const copyTimerRef = React.useRef(null);

    React.useEffect(() => {
      return () => {
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      };
    }, []);

    const onCopy = React.useCallback((id, content) => {
      const value = typeof content === 'string' ? content : '';
      if (!value) return;
      const done = () => {
        setCopiedKey(id);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedKey(''), 1500);
      };
      const fallback = () => {
        if (copyWithTextarea(value)) done();
      };
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard.writeText(value).then(done, fallback);
      } else {
        fallback();
      }
    }, []);

    const args = React.useMemo(() => blockArgs(block), [block]);
    const meta = React.useMemo(() => (pending || failed ? null : blockMeta(block)), [block, pending, failed]);
    const value = React.useMemo(() => (pending || failed ? null : blockValue(block)), [block, pending, failed]);
    const model = meta !== null ? meta : value;
    const spilled = !pending && !failed && meta !== null && value === null && contentSpilled(block);

    const head = React.useMemo(() => {
      if (pending) {
        const acct = typeof args?.profile === 'string' && args.profile.trim() !== '' ? `[${args.profile.trim()}] ` : '';
        const preview = args?.query || args?.host || args?.target || args?.jobId || t(preparing ? 'tool.preparing' : 'tool.running');
        return { summary: clip(`${acct}${preview}`, 72), suffix: '' };
      }
      if (failed) return { summary: clip(blockError(block), 120), suffix: '' };
      if (model === null) return { summary: clip(blockText(block), 140), suffix: '' };
      const resolver = heads[toolName];
      return typeof resolver === 'function' ? resolver(t, model) : { summary: '', suffix: '' };
    }, [pending, preparing, failed, args, model, t, toolName, block]);

    function useLocalDisclosure() {
      const [expanded, setExpanded] = React.useState(false);
      return { expanded, toggle: () => setExpanded((current) => !current) };
    }
    const disclosureHook = React.useRef(null);
    if (disclosureHook.current === null) {
      const ownerHook = typeof props?.useDisclosure === 'function' ? props.useDisclosure : null;
      disclosureHook.current = ownerHook === null ? useLocalDisclosure : ownerHook;
    }
    const disclosure = disclosureHook.current();
    const expandable = !preparing;
    const expanded = expandable && disclosure.expanded === true;
    const toggle = () => {
      if (typeof disclosure.toggle === 'function') disclosure.toggle();
    };
    const onRowKeyDown = (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      toggle();
    };

    const state = pending ? (preparing ? 'preparing' : 'running') : failed ? 'error' : 'ok';
    const statusText = pending ? t(preparing ? 'tool.preparing' : 'tool.running') : failed ? t('tool.failed') : null;
    const title = t(`tool.${toolName}`) || toolName;
    const summaryClass = failed ? 'fft_headSummary fft_errorSummary' : 'fft_headSummary';

    const renderHead = (masked) => {
      const nodes = [headText(masked, 'fft_headTitle', title, 'title')];
      const summaryText = head.summary !== '' ? head.summary : head.suffix;
      if (summaryText !== '') {
        nodes.push(h('span', { key: 'sep', className: 'fft_sep', 'data-shimmer-decoration': '', 'aria-hidden': true }));
        nodes.push(headText(masked, summaryClass, summaryText, 'summary'));
      }
      if (head.summary !== '' && head.suffix !== '') {
        nodes.push(headText(masked, 'fft_headSuffix', head.suffix, 'suffix'));
      }
      return nodes;
    };

    let bodyNodes = [];
    if (expanded) {
      if (failed) {
        bodyNodes = [ioCard(t('tool.errorOutput'), clip(blockError(block), 1600), true)];
      } else if (pending) {
        bodyNodes = pendingBody(t, args);
      } else if (model !== null) {
        const renderer = bodies[toolName];
        bodyNodes = typeof renderer === 'function'
          ? renderer({ t, model, args, openFile, filterText, setFilterText, copiedKey, onCopy })
          : [ioCard(t('tool.output'), clip(blockText(block), 1600), false)];
        if (spilled) bodyNodes.push(cardNote(t('tool.spilled'), 'warn'));
      } else {
        bodyNodes = [ioCard(t('tool.output'), clip(blockText(block), 1600), false)];
      }
      if (typeof inspect === 'function') bodyNodes.push(inspectButtonView(t('tool.inspect'), inspect));
    }

    return h(
      'div',
      { className: 'fft_root', 'data-inspect-scope': '', 'data-tool': toolName, 'data-state': state },
      statusText === null ? null : h('span', { className: 'fft_visuallyHidden' }, statusText),
      h(
        'div',
        { className: 'fft_disclosure', 'data-open': expanded ? '' : undefined },
        h(
          'div',
          { className: 'fft_headRow', 'data-disclosure-header': '' },
          h(
            'div',
            {
              className: 'fft_row',
              'data-disclosure-row': '',
              'data-expandable': expandable ? '' : undefined,
              role: expandable ? 'button' : undefined,
              tabIndex: expandable ? 0 : undefined,
              'aria-expanded': expandable ? expanded : undefined,
              onClick: expandable ? toggle : undefined,
              onKeyDown: expandable ? onRowKeyDown : undefined,
            },
            h(
              'span',
              { className: 'fft_leading' },
              expandable && !expanded
                ? [
                    h('span', { key: 'glyph', className: 'fft_iconIdle' }, toolIcon(toolName)),
                    chevronIcon(false, 'fft_chevronHover', 'chevron'),
                  ]
                : expanded
                  ? chevronIcon(true)
                  : toolIcon(toolName),
            ),
            shimmerLine({ active: pending, render: renderHead }),
          ),
        ),
        expanded
          ? h('div', { className: 'fft_bodyWrap' }, ...bodyNodes.filter((n) => n !== null && n !== undefined))
          : null,
      ),
    );
  };
}
