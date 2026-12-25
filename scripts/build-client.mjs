#!/usr/bin/env node
/**
 * Zero-dependency deterministic bundler for the DSH web client module (`client.js`).
 * Combines `src/shared/constants.js`, `src/client/styles.css`, and `src/client/**\/*.js`
 * into a single `window.__ModuleLoader__.load({ id: 'dsh-fofatoto', factory(require) { ... } })` bundle.
 *
 * Usage:
 *   node scripts/build-client.mjs          # builds client.js
 *   node scripts/build-client.mjs --check  # verifies client.js matches source without modifying it
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const OUT_FILE = join(ROOT, 'client.js');

const MODULE_ORDER = [
  { id: 'shared/constants', file: 'src/shared/constants.js' },
  { id: 'shared/endpoints', file: 'src/shared/endpoints.js' },
  { id: 'shared/fields', file: 'src/shared/fields.js' },
  { id: 'shared/query-lint', file: 'src/shared/query-lint.js' },
  { id: 'client/i18n', file: 'src/client/i18n.js' },
  { id: 'client/api', file: 'src/client/api.js' },
  { id: 'client/icons', file: 'src/client/icons.js' },
  { id: 'client/components/CopyButton', file: 'src/client/components/CopyButton.js' },
  { id: 'client/settings/SettingsCard', file: 'src/client/settings/SettingsCard.js' },
  { id: 'client/cards/ToolShell', file: 'src/client/cards/ToolShell.js' },
  { id: 'client/cards/StatusCard', file: 'src/client/cards/StatusCard.js' },
  { id: 'client/cards/ScoutCard', file: 'src/client/cards/ScoutCard.js' },
  { id: 'client/cards/QueryCard', file: 'src/client/cards/QueryCard.js' },
  { id: 'client/cards/CollectCard', file: 'src/client/cards/CollectCard.js' },
  { id: 'client/cards/IconCard', file: 'src/client/cards/IconCard.js' },
  { id: 'client/index', file: 'src/client/index.js' },
];

/** Resolve a relative ESM specifier from a logical module id (`client/cards/ToolShell` + `../icons.js` -> `client/icons`). */
function resolveModuleId(fromId, specifier) {
  if (specifier === 'react') return 'react';
  const baseParts = fromId.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') baseParts.pop();
    else baseParts.push(part);
  }
  return baseParts.join('/').replace(/\.(?:js|css)$/u, '');
}

/**
 * Transform one pure ESM module into a CommonJS-like factory body `(exports, __req) => { ... }`.
 * Handles static top-level `import` and `export` forms used across `src/shared` and `src/client`.
 */
function transformModule(id, source) {
  const lines = source.replace(/\r\n/gu, '\n').split('\n');
  const out = [];
  const deferredVars = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Multi-line import statement: accumulate until `;`
    if (/^\s*import\s+/u.test(line)) {
      let stmt = line;
      while (!/;\s*$/u.test(stmt) && i + 1 < lines.length) {
        i += 1;
        stmt += `\n${lines[i]}`;
      }
      const normalized = stmt.replace(/\s+/gu, ' ').trim();
      const named = /^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];$/u.exec(normalized);
      const def = /^import\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"]+)['"];$/u.exec(normalized);
      const ns = /^import\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"]+)['"];$/u.exec(normalized);
      if (named) {
        const target = resolveModuleId(id, named[2]);
        const bindings = named[1]
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => item.replace(/\s+as\s+/u, ': '))
          .join(', ');
        out.push(target === 'react' ? `const { ${bindings} } = __React;` : `const { ${bindings} } = __req(${JSON.stringify(target)});`);
        i += 1;
        continue;
      }
      if (def) {
        const target = resolveModuleId(id, def[2]);
        out.push(target === 'react' ? `const ${def[1]} = __React;` : `const ${def[1]} = __req(${JSON.stringify(target)}).default;`);
        i += 1;
        continue;
      }
      if (ns) {
        const target = resolveModuleId(id, ns[2]);
        out.push(target === 'react' ? `const ${ns[1]} = __React;` : `const ${ns[1]} = __req(${JSON.stringify(target)});`);
        i += 1;
        continue;
      }
      throw new Error(`Unsupported import in ${id}: ${normalized}`);
    }

    // `export { a, b } from './mod.js';`
    const reExport = /^\s*export\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?\s*$/u.exec(line);
    if (reExport) {
      const target = resolveModuleId(id, reExport[2]);
      const names = reExport[1].split(',').map((s) => s.trim()).filter(Boolean);
      const tmp = `__re_${i}`;
      out.push(`const ${tmp} = __req(${JSON.stringify(target)});`);
      for (const item of names) {
        const asMatch = /^(\S+)\s+as\s+(\S+)$/u.exec(item);
        if (asMatch) out.push(`exports.${asMatch[2]} = ${tmp}.${asMatch[1]};`);
        else out.push(`exports.${item} = ${tmp}.${item};`);
      }
      i += 1;
      continue;
    }

    // `export { a, b };`
    if (/^\s*export\s+\{[^}]+\};?\s*$/u.test(line)) {
      const m = /\{([^}]+)\}/u.exec(line);
      const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of names) {
        const asMatch = /^(\S+)\s+as\s+(\S+)$/u.exec(item);
        if (asMatch) out.push(`exports.${asMatch[2]} = ${asMatch[1]};`);
        else out.push(`exports.${item} = ${item};`);
      }
      i += 1;
      continue;
    }

    // `export default ...`
    if (/^\s*export\s+default\s+/u.test(line)) {
      out.push(line.replace(/^\s*export\s+default\s+/u, 'exports.default = '));
      i += 1;
      continue;
    }

    // `export function foo(...)` or `export async function foo(...)`
    const fnMatch = /^(\s*)export\s+(async\s+)?function\s+([A-Za-z0-9_$]+)(.*)$/u.exec(line);
    if (fnMatch) {
      out.push(`${fnMatch[1]}${fnMatch[2] || ''}function ${fnMatch[3]}${fnMatch[4]}`);
      deferredVars.push(fnMatch[3]);
      i += 1;
      continue;
    }

    // `export const|let|var NAME = ...` (supports multi-line initializers cleanly!)
    const varMatch = /^(\s*)export\s+(const|let|var)\s+([A-Za-z0-9_$]+)(.*)$/u.exec(line);
    if (varMatch) {
      deferredVars.push(varMatch[3]);
      out.push(`${varMatch[1]}${varMatch[2]} ${varMatch[3]}${varMatch[4]}`);
      i += 1;
      continue;
    }

    out.push(line);
    i += 1;
  }

  for (const name of deferredVars) {
    out.push(`exports.${name} = ${name};`);
  }
  return out.join('\n');
}

export async function generateClientBundle() {
  const stylesheet = 'src/client/styles.css';
  const css = (await readFile(join(ROOT, stylesheet), 'utf8')).replace(/\r\n/gu, '\n').trim();
  const blocks = [];
  for (const mod of MODULE_ORDER) {
    const abs = join(ROOT, mod.file);
    const raw = await readFile(abs, 'utf8');
    const indented = transformModule(mod.id, raw)
      .split('\n')
      .map((line) => (line === '' ? '' : `  ${line}`))
      .join('\n');
    blocks.push(
      `__def(${JSON.stringify(mod.id)}, (exports, __req) => {\n${indented}\n});`,
    );
  }

  const bundle = `/**
 * DSH client bundle for dsh-fofatoto (AUTO-GENERATED by scripts/build-client.mjs).
 * Do not edit this file directly; edit src/client/* or src/shared/* and run \`npm run build:client\`.
 */
;((css) => window.__ModuleLoader__.load({
  id: 'dsh-fofatoto',
  meta: () => ({
    stylesheets: { ${JSON.stringify(stylesheet)}: { text: () => css } },
  }),
  factory(require) {
    const __React = require('react');
    const __factories = Object.create(null);
    const __cache = Object.create(null);
    function __def(id, fn) {
      __factories[id] = fn;
    }
    function __req(id) {
      if (__cache[id]) return __cache[id];
      const factory = __factories[id];
      if (!factory) throw new Error('Missing client module: ' + id);
      const exports = {};
      __cache[id] = exports;
      factory(exports, __req);
      return exports;
    }

    __def('client/styles', (exports) => { exports.CSS = css; });

${blocks.join('\n\n')}

    return __req('client/index').default;
  },
}))(${JSON.stringify(css)});
`;

  // Syntax-verify generated JS immediately via Node's VM parser.
  new vm.Script(bundle, { filename: 'client.js' });
  return bundle;
}

async function main() {
  const checkMode = process.argv.includes('--check');
  const expected = await generateClientBundle();
  if (checkMode) {
    const current = await readFile(OUT_FILE, 'utf8').catch(() => '');
    if (current.replace(/\r\n/gu, '\n') !== expected) {
      console.error('[build-client] client.js is out of sync with src/client/* or src/shared/*. Run `npm run build:client`.');
      process.exit(1);
    }
    console.log('[build-client] client.js is up to date.');
    return;
  }
  await writeFile(OUT_FILE, expected, 'utf8');
  console.log(`[build-client] wrote ${OUT_FILE} (${Buffer.byteLength(expected)} bytes)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
