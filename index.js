/** Cordis plugin entry for dsh-fofatoto v1.0. */

import { PLUGIN_MODULE } from './src/shared/constants.js';
import { createConfigStore } from './src/host/config.js';
import { createFofaClient } from './src/host/fofa-client.js';
import { registerRoutes } from './src/host/routes.js';
import { mountReconSkill } from './src/host/skill.js';
import { registerTools } from './src/host/tools/index.js';

const TAG = '[dsh-fofatoto]';

export const name = PLUGIN_MODULE;
export const inject = ['tools'];

function mountRoutesWhenReady(ctx, store, client) {
  let mounted = false;
  const mount = (hostCtx) => {
    if (mounted) return;
    const webServer = hostCtx?.get?.('webServer');
    if (webServer === undefined || typeof webServer.register !== 'function') return;
    mounted = true;
    hostCtx.effect(
      () => {
        const dispose = registerRoutes({ ctx: hostCtx, webServer, store, client });
        return () => {
          mounted = false;
          if (typeof dispose === 'function') dispose();
        };
      },
      'dsh-fofatoto: settings routes',
    );
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => mount(webCtx));
  }
  mount(ctx);
  if (!mounted) {
    console.info(`${TAG} webServer not available yet; settings routes will mount when it appears`);
  }
}

export function apply(ctx, rawConfig) {
  const store = createConfigStore(ctx, rawConfig);
  const client = createFofaClient();
  registerTools({ ctx, store, client });
  mountRoutesWhenReady(ctx, store, client);
  mountReconSkill(ctx);
}
