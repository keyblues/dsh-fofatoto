/** Client plugin entrypoint for DSH Web UI. */

import { PLUGIN_MODULE, TOOL_NAMES } from '../shared/constants.js';
import { DICT, fallbackTranslate, makeTranslator } from './i18n.js';
import { CSS } from './styles.css';
import { SettingsCard } from './settings/SettingsCard.js';
import { createToolRow } from './cards/ToolShell.js';
import { renderStatusBody, statusHead } from './cards/StatusCard.js';
import { renderScoutBody, scoutHead } from './cards/ScoutCard.js';
import { queryHead, renderQueryBody } from './cards/QueryCard.js';
import { collectHead, renderCollectBody } from './cards/CollectCard.js';
import { iconHead, renderIconBody } from './cards/IconCard.js';

const NS = PLUGIN_MODULE;

const FofaToolRow = createToolRow({
  heads: {
    fofa_status: statusHead,
    fofa_scout: scoutHead,
    fofa_query: queryHead,
    fofa_collect: collectHead,
    fofa_icon: iconHead,
  },
  bodies: {
    fofa_status: renderStatusBody,
    fofa_scout: renderScoutBody,
    fofa_query: renderQueryBody,
    fofa_collect: renderCollectBody,
    fofa_icon: renderIconBody,
  },
});

export function apply(ctx) {
  if (typeof ctx.locale?.register === 'function') {
    ctx.effect(() => ctx.locale.register(NS, { en: DICT.en, zh: DICT.zh }), 'fofatoto: dictionaries');
  }
  let translate;
  try {
    translate = makeTranslator(ctx.locale?.bind?.(NS));
  } catch {
    translate = fallbackTranslate;
  }

  // DSH 0.3 publishes the client module loader as the `modules` service and its
  // renderer installs the stylesheets this bundle registers through `meta()`.
  // `ctx.get` reads a service without declaring it required, while reading
  // `ctx.modules` directly trips the Cordis inject guard and fails activation on a
  // client that does not provide it. `in` never throws on the context proxy, so a
  // client without the accessor is probed safely.
  const readService = 'get' in ctx ? ctx.get : undefined;
  const modules = typeof readService === 'function' ? readService.call(ctx, 'modules') : undefined;
  // Only clients without the module loader need a style element owned by the plugin.
  if (typeof modules?.activeRecords !== 'function') {
    ctx.effect(() => {
      const tag = document.createElement('style');
      tag.dataset.plugin = NS;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }, 'fofatoto: stylesheet');
  }

  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register(
      {
        name: 'plugins.bundle.config',
        key: NS,
        locale: NS,
        label: () => translate('settings.title'),
      },
      SettingsCard,
    ),
  );

  for (const toolName of TOOL_NAMES) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: toolName, locale: NS }, FofaToolRow),
    );
  }
}

export default {
  inject: ['slots', 'locale'],
  apply,
};
