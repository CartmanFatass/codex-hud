// Core install links this entry; resolve the matching compiled release, not pi's cwd.
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agent } from '@earendil-works/pi-agent-core';
export default async function hudWorker(pi) {
  try {
    const root = new URL('../../../', pathToFileURL(realpathSync(new URL(import.meta.url))));
    const { withDistLock } = await import(new URL('scripts/dist-lock.mjs', root).href);
    const { installWorker } = await withDistLock(() => import(new URL('dist/harness/pi/worker/index.js', root).href), root);
    await installWorker(pi, Agent.prototype, async () => {
      const host = await import('@earendil-works/pi-coding-agent');
      // Pi 1.6 does not expose its write resolver through the SDK entry point.
      return host.resolveToCwd ?? (await import(pathToFileURL(join(host.getPackageDir(), 'dist/core/tools/path-utils.js')).href)).resolveToCwd;
    });
  } catch (error) {
    // Pi logs ordinary extension errors and continues. A bound worker must never run unconfigured.
    console.error('[hud-worker]', error.message);
    process.exit(2);
  }
}
