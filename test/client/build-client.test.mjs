import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('build-client: checks CRLF checkouts without accepting outdated code', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fft-client-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scripts = join(dir, 'scripts');
  const script = join(scripts, 'build-client.mjs');
  await mkdir(scripts);
  await copyFile(new URL('../../scripts/build-client.mjs', import.meta.url), script);
  await cp(fileURLToPath(new URL('../../src', import.meta.url)), join(dir, 'src'), { recursive: true });
  const output = join(dir, 'client.js');
  const original = await readFile(new URL('../../client.js', import.meta.url), 'utf8');
  const crlf = original.replace(/\r?\n/gu, '\r\n');
  await writeFile(output, crlf);
  const result = await run(process.execPath, [script, '--check']);
  assert.match(result.stdout, /is up to date/u);
  await writeFile(output, crlf + '// stale\r\n');
  await assert.rejects(() => run(process.execPath, [script, '--check']), /out of sync/u);
});
