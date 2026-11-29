/** One notice per project and missing repair selection, shared by dispatch and queue start. */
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
const MAX_PROJECTS = 64;
type Missing = { scope: string; name: string; job: string };

function read(home: string): Missing[] {
  try {
    const entries = readJsonBounded(noticeFile(home), 16 * 1024);
    return Array.isArray(entries) ? entries.slice(0, MAX_PROJECTS).filter(entry =>
      typeof entry?.scope === 'string' && /^[0-9a-f]{64}$/.test(entry.scope) && validPresetName(entry.name) &&
      typeof entry.job === 'string' && JOB_ID_RE.test(entry.job)) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function recordRepairPresetState(home: string, root: string, missing?: Omit<Missing, 'scope'>) {
  const scope = createHash('sha256').update(root).digest('hex');
  const changed = (entries: Missing[]) => entries.find(entry => entry.scope === scope)?.name !== missing?.name;
  try {
    if (!changed(read(home))) return;
    await withAbstractLock('repair-preset-notice', home, () => {
      const entries = read(home);
      if (!changed(entries)) return;
      const next = entries.filter(entry => entry.scope !== scope);
      if (missing) next.unshift({ scope, ...missing });
      writeJsonPrivate(noticeFile(home), next.slice(0, MAX_PROJECTS));
    });
  } catch { /* A notice must not block ordinary placement. The job retains its fallback reason. */ }
}

export function repairPresetNotices(home: string) {
  let entries: Missing[];
  try { entries = read(home); } catch { return []; }
  const cache = getJobIndexCache(home);
  return entries.flatMap(({ scope, name, job: epoch }) => {
    const marker = join(home, 'jobs', epoch, 'repair-preset.noticed');
    if (!isDeliveryActive(marker, undefined, epoch)) return [];
    const job = cache.readJob<Job>(epoch);
    if (job.status !== 'ok') return [];
    const origin = jobNoticeOrigin(home, job.value);
    const line = repairPresetDiagnostic(name);
    const claim = (): DeliveryNotice | null => claimDelivery(marker, epoch) ? {
      marker, epoch, line, current: () => read(home).some(entry => entry.scope === scope && entry.job === epoch),
    } : null;
    return [{ marker, epoch, origin, claim }];
  });
}
