/** Register all 5 v1.0 FOFA tools onto Cordis `ctx.tools`. */

import { createCollectTool } from './collect.js';
import { createIconTool } from './icon.js';
import { createQueryTool } from './query.js';
import { createScoutTool } from './scout.js';
import { createStatusTool } from './status.js';

export function registerTools({ ctx, store, client }) {
  const tools = [
    createStatusTool({ ctx, store, client }),
    createScoutTool({ ctx, store, client }),
    createQueryTool({ ctx, store, client }),
    createCollectTool({ ctx, store, client }),
    createIconTool({ ctx }),
  ];

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-fofatoto: ${tool.name}`);
  }
  return tools.map((t) => t.name);
}
