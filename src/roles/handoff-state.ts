import * as fs from 'node:fs';
import { join } from 'node:path';
import type { DirectStartIdentity } from '../mcp/dispatch/direct-exec.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readJsonFile, writeJsonPrivate } from '../utils/atomic-fs.js';

export type Handoff = {
  state: 'starting' | 'pending' | 'acked' | 'closing' | 'complete' | 'failed';
  next?: DirectStartIdentity; digest?: string; reason?: string;
};
const ttl = 7 * 24 * 60 * 60_000;
export const handoffPaneId = (pane: string) => /^w[0-9A-Z]+:p[0-9A-Z]+$/.test(pane);
const directory = (home: string) => join(home, 'handoff');
export function handoffs(home: string) {
  const dir = directory(home);
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.json') && handoffPaneId(e.name.slice(0, -5)))
      .map(e => e.name.slice(0, -5));
  } catch { return []; }
}
export function readHandoff(home: string, pane: string): Handoff | undefined {
  if (!handoffPaneId(pane)) return;
  const file = join(directory(home), `${pane}.json`);
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && st.size <= 4096 && Date.now() - st.mtimeMs < ttl) return readJsonFile(file) as Handoff;
  } catch { /* absent */ }
}
export function handoffSuccessor(home: string, pane: string) {
  const rec = readHandoff(home, pane);
  return rec?.state === 'closing' || rec?.state === 'complete' ? rec.next : undefined;
}
export function writeHandoff(home: string, pane: string, update: (prior?: Handoff) => Handoff) {
  if (!handoffPaneId(pane)) throw Error('invalid handoff pane');
  const dir = directory(home), path = (p: string) => join(dir, `${p}.json`);
  return withAbstractLock('handoff-state', dir, () => {
    const value = update(readHandoff(home, pane));
    const inactive: { p: string; at: number }[] = [];
    let available = 31;
    for (const p of handoffs(home)) {
      if (p === pane) continue;
      const at = fs.lstatSync(path(p)).mtimeMs;
      if (Date.now() - at >= ttl) fs.unlinkSync(path(p));
      else if (['complete', 'failed'].includes(readHandoff(home, p)?.state ?? '')) inactive.push({ p, at });
      else available--;
    }
    if (available < 0) throw Error('handoff records full');
    for (const { p } of inactive.sort((a, b) => b.at - a.at).slice(available)) fs.unlinkSync(path(p));
    writeJsonPrivate(path(pane), value);
  });
}
