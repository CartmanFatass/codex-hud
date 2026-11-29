import { fork, spawn } from 'node:child_process';
import { procStat } from '../utils/proc.js';
import { notifyRunner, publishRunnerLifetime } from '../utils/runner-lifetime.js';
import { workerTreeRootGone } from '../roles/worker-tree.js';
import { binScript } from '../mcp/paths.js';
import { composedActive, isComposedId, readComposed } from './composed-state.js';

/** Pin the loaded module generation before publishing an attempt receipt. No child
 * may execute until the caller grants it the durable claim. */
export async function wakeSealedWorkflow<T>(jobDir: string, admit: (pid: number, start: string, loaded: boolean) =>
  Promise<{ result: T; claimed?: true; input?: object }>) {
  const child = fork(binScript('workflow-runner'), [], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
  const ready = new Promise<boolean>(done => {
    child.once('message', msg => done(msg === 'ready'));
    child.once('disconnect', () => done(false));
    child.on('error', () => done(false));
  });
  try {
    const pid = child.pid, start = pid && procStat(pid)?.start;
    if (!pid || !start) throw Error('Could not start land helper');
    const { result, claimed, input } = await admit(pid, start, await ready);
    if (claimed) notifyRunner(jobDir, pid);
    if (input) child.send(input);
    return result;
  } finally { if (child.connected) child.disconnect(); child.unref(); }
}
export const publishWorkflowLifetime = publishRunnerLifetime;

const starting = new Map<string, { recheckComposed: boolean }>();
export function wakeWorkflow(home: string, b: { flow: string; pane: string; cwd?: string; root?: string; pid?: number; start?: string; state: string; totals?: { running: number } },
  active = b.state === 'working' || !!b.totals?.running) {
  const key = `${home}\0${b.flow}`;
  if (!active || (b.pid && b.start && !workerTreeRootGone(b.pid, b.start))) return;
  const pending = starting.get(key);
  if (pending) {
    // A paused composed driver clears its durable PID before this process gets
    // the exit event. Remember a wake in that gap instead of dropping it.
    if (isComposedId(b.flow)) pending.recheckComposed = true;
    return;
  }
  const { HUD_JOB_DIR: _worker, HERDR_PANE_ID: _pane, ...env } = process.env;
  const child = spawn(process.execPath, [binScript('workflow-runner'), b.flow], { detached: true, stdio: 'ignore',
    cwd: b.cwd ?? b.root!, env: { ...env, HUD_HOME: home, ...(b.pane ? { HERDR_PANE_ID: b.pane } : {}) } });
  const launch = { recheckComposed: false };
  starting.set(key, launch);
  const clear = () => {
    if (starting.get(key) !== launch) return;
    starting.delete(key);
    if (!launch.recheckComposed) return;
    let latest;
    try { latest = readComposed(home, b.flow); }
    catch { return; } // Preserve unreadable state for explicit recovery.
    if (latest) wakeWorkflow(home, latest, composedActive(latest));
  };
  child.once('exit', clear).once('error', clear).unref();
}
