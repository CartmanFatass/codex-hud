/** One notice per missing-selection episode, shared by dispatch and queue start. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { JOB_ID_RE } from '../roles/job-index-cache.js';
import { validPresetName } from '../roles/roster.js';
import { repairPresetDiagnostic } from '../roles/repair-preset.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readJsonBounded } from '../utils/atomic-fs.js';
import { withFlakeBlockFlock } from '../mcp/flake-block-index.js';
import { activeOccurrence, deliveryCandidate, forgetOccurrence, migrateMarker, noticeJob, occurrence, saveIndex, validOccurrence, type Occurrence } from './indexed-notices.js';
import type { Job } from '../mcp/job-contracts.js';

export const REPAIR_PRESET_NOTICES_FILE = 'repair-preset-notices.json';
const noticeFile = (home: string) => join(home, 'flows', REPAIR_PRESET_NOTICES_FILE);
const MAX_PROJECTS = 64, MAX_PENDING = 64, MAX_BYTES = 256 * 1024, lock = 'repair-preset-notice';
const noticeMarker = (home: string, job: string) => join(home, 'jobs', job, 'repair-preset.noticed');
type Selection = { scope: string; name: string };
type Entry = Selection & { job: string; item?: Occurrence };
type State = { missing: Selection[]; pending: Entry[] };

function validSelection(entry: Partial<Selection> | null): entry is Selection {
  return typeof entry?.scope === 'string' && /^[0-9a-f]{64}$/.test(entry.scope) && validPresetName(entry.name);
}
function occurrences(entries: unknown): Entry[] {
  return Array.isArray(entries) ? entries.slice(0, MAX_PENDING).filter((entry: Partial<Entry> | null): entry is Entry =>
    typeof entry?.job === 'string' && JOB_ID_RE.test(entry.job) &&
    (!entry.item || validOccurrence(entry.item, 'repair-preset') && entry.item.subject === entry.job) && validSelection(entry)) : [];
}

function read(home: string): State {
  try {
    const raw = readJsonBounded(noticeFile(home), MAX_BYTES) as Partial<State> | Entry[] | null;
    if (Array.isArray(raw)) {
      // The old index used one entry for both the sticky selection and its first fallback.
      const pending = occurrences(raw);
      return { missing: pending.map(({ scope, name }) => ({ scope, name })), pending };
    }
    return {
      missing: Array.isArray(raw?.missing) ? raw.missing.slice(0, MAX_PROJECTS).filter(validSelection) : [],
      pending: occurrences(raw?.pending),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: [], pending: [] };
    throw error;
  }
}

const itemFor = (home: string, job: Job, name: string, root: string) =>
  occurrence(home, job, 'repair-preset', job.job, repairPresetDiagnostic(name), root);
export async function recordRepairPresetState(home: string, root: string, name?: string, id?: string) {
  const scope = createHash('sha256').update(root).digest('hex');
  const changed = (state: State) => state.missing.find(entry => entry.scope === scope)?.name !== name;
  try {
    if (!changed(read(home))) return;
    await withAbstractLock(lock, home, () => withFlakeBlockFlock(home, true, () => {
      const state = read(home);
      if (!changed(state)) return;
      const next = state.missing.filter(entry => entry.scope !== scope);
      const pending = state.pending.filter(({ item }) => !item || activeOccurrence(home, item));
      if (name) {
        // Keep earlier undelivered occurrences even when the selected name changes or resolves.
        const job = id && noticeJob(home, id);
        if (!job || pending.length === MAX_PENDING) return;
        next.unshift({ scope, name });
        if (!pending.some(entry => entry.job === job.job)) pending.push({ scope, name, job: job.job, item: itemFor(home, job, name, root) });
      }
      saveIndex(noticeFile(home), { missing: next.slice(0, MAX_PROJECTS), pending }, MAX_BYTES);
      for (const { item } of state.pending) if (item && !pending.some(e => e.item === item)) forgetOccurrence(home, item);
    }, lock));
  } catch { /* A notice must not block ordinary placement. The job retains its fallback reason. */ }
}

function reconcile(home: string) {
  const state = read(home);
  if (state.pending.every(e => e.item)) return state.pending;
  const res = withFlakeBlockFlock(home, false, () => {
    const fresh = read(home), pending = fresh.pending.flatMap(e => {
      if (e.item) return [e];
      try {
        const job = noticeJob(home, e.job);
        const item = job && itemFor(home, job, e.name, job.cwd);
        return item && migrateMarker(home, item, noticeMarker(home, e.job)) ? [{ ...e, item }] : [];
      } catch { return [e]; }
    });
    if (pending.length !== fresh.pending.length || pending.some((e, i) => e !== fresh.pending[i]))
      saveIndex(noticeFile(home), { ...fresh, pending }, MAX_BYTES);
    return pending;
  }, lock);
  return res.acquired ? res.value : state.pending;
}
export function repairPresetNotices(home: string) {
  try { return reconcile(home).flatMap(({ item }) => item && activeOccurrence(home, item) ? [
    deliveryCandidate(home, item, () => read(home).pending.some(e => e.item?.key === item.key)),
  ] : []); } catch { return []; }
}
export function preserveLegacyRepairNotice(home: string, id: string) {
  if (reconcile(home).some(e => e.job === id && !e.item)) throw Error('legacy repair notice unavailable');
}
