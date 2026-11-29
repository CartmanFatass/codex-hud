/** One notice per missing-selection episode, shared by dispatch and queue start. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getJobIndexCache, JOB_ID_RE } from '../roles/job-index-cache.js';
import { validPresetName } from '../roles/roster.js';
import { repairPresetDiagnostic } from '../roles/repair-preset.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readJsonBounded, writeJsonPrivate } from '../utils/atomic-fs.js';
import { claimDelivery, isDeliveryActive, type DeliveryNotice } from '../utils/delivery-record.js';
import { jobNoticeOrigin } from './scope.js';
import type { Job } from '../mcp/job-contracts.js';

export const REPAIR_PRESET_NOTICES_FILE = 'repair-preset-notices.json';
const noticeFile = (home: string) => join(home, 'flows', REPAIR_PRESET_NOTICES_FILE);
const MAX_PROJECTS = 64, MAX_PENDING = 64;
const noticeMarker = (home: string, job: string) => join(home, 'jobs', job, 'repair-preset.noticed');
type Selection = { scope: string; name: string };
type Occurrence = Selection & { job: string };
type State = { missing: Selection[]; pending: Occurrence[] };

function validSelection(entry: Partial<Selection> | null): entry is Selection {
  return typeof entry?.scope === 'string' && /^[0-9a-f]{64}$/.test(entry.scope) && validPresetName(entry.name);
}
function occurrences(entries: unknown): Occurrence[] {
  return Array.isArray(entries) ? entries.slice(0, MAX_PENDING).filter((entry: Partial<Occurrence> | null): entry is Occurrence =>
    typeof entry?.job === 'string' && JOB_ID_RE.test(entry.job) && validSelection(entry)) : [];
}

function read(home: string): State {
  try {
    const raw = readJsonBounded(noticeFile(home), 32 * 1024) as Partial<State> | Occurrence[] | null;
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

export async function recordRepairPresetState(home: string, root: string, missing?: Omit<Occurrence, 'scope'>) {
  const scope = createHash('sha256').update(root).digest('hex');
  const changed = (state: State) => state.missing.find(entry => entry.scope === scope)?.name !== missing?.name;
  try {
    if (!changed(read(home))) return;
    await withAbstractLock('repair-preset-notice', home, () => {
      const state = read(home);
      if (!changed(state)) return;
      const next = state.missing.filter(entry => entry.scope !== scope);
      const pending = state.pending.filter(({ job }) => isDeliveryActive(noticeMarker(home, job), undefined, job));
      if (missing) {
        // Keep earlier undelivered occurrences even when the selected name changes or resolves.
        if (pending.length === MAX_PENDING) return;
        next.unshift({ scope, name: missing.name });
        if (!pending.some(entry => entry.job === missing.job)) pending.push({ scope, ...missing });
      }
      writeJsonPrivate(noticeFile(home), { missing: next.slice(0, MAX_PROJECTS), pending });
    });
  } catch { /* A notice must not block ordinary placement. The job retains its fallback reason. */ }
}

export function repairPresetNotices(home: string) {
  let pending: Occurrence[];
  try { ({ pending } = read(home)); } catch { return []; }
  const cache = getJobIndexCache(home);
  return pending.flatMap(({ scope, name, job: epoch }) => {
    const marker = noticeMarker(home, epoch);
    if (!isDeliveryActive(marker, undefined, epoch)) return [];
    const loaded = cache.readJob<Job>(epoch);
    let job: Job;
    if (loaded.status === 'ok') job = loaded.value;
    else if (loaded.status !== 'truncated') return [];
    else try { job = readJsonBounded(join(home, 'jobs', epoch, 'job.json'), 4 * 1024 * 1024) as Job; }
    catch { return []; }
    if (job?.job !== epoch) return [];
    const origin = jobNoticeOrigin(home, job);
    const line = repairPresetDiagnostic(name);
    const claim = (): DeliveryNotice | null => claimDelivery(marker, epoch) ? {
      marker, epoch, line, current: () => read(home).pending.some(entry => entry.scope === scope && entry.job === epoch),
    } : null;
    return [{ marker, epoch, origin, claim }];
  });
}
