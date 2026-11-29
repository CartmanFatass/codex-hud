import * as fs from 'node:fs';
import { join } from 'node:path';
import type { Job } from '../mcp/job-contracts.js';
import { getJobIndexCache, JOB_ID_RE } from '../roles/job-index-cache.js';
import { readJsonBounded, writeJsonPrivate, writePrivateFile } from '../utils/atomic-fs.js';
import { claimDelivery, readDeliveryRecord } from '../utils/delivery-record.js';
import { jobNoticeOrigin } from './scope.js';

export function occurrence(home: string, job: Job, kind: 'repair-preset' | 'flake-block', generation: string, payload: string, root: string) {
  const origin = jobNoticeOrigin(home, job), projectRoot = origin.project_root ?? root;
  return { key: `${kind}-${job.job}-${generation}`, kind, subject: job.job, generation, projectRoot,
    origin: { ...origin, project_root: projectRoot }, payload };
}
export type Occurrence = ReturnType<typeof occurrence>;
export function validOccurrence(raw: any, kind: Occurrence['kind']): raw is Occurrence {
  return raw?.kind === kind && JOB_ID_RE.test(raw.subject) && /^[a-f0-9j]{16,17}$/.test(raw.generation) &&
    raw.key === `${kind}-${raw.subject}-${raw.generation}` && typeof raw.projectRoot === 'string' &&
    raw.origin?.job === raw.subject && raw.origin.project_root === raw.projectRoot && typeof raw.payload === 'string';
}
const marker = (home: string, item: Occurrence) => join(home, 'flows', 'indexed-delivery', `${item.key}.noticed`);
export const activeOccurrence = (home: string, item: Occurrence) =>
  !['accepted', 'abandoned'].includes(readDeliveryRecord(marker(home, item)).state);
export function saveIndex(file: string, value: unknown, limit: number) {
  const data = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(data) > limit) throw Error('notice index full');
  writePrivateFile(file, data);
}
export function forgetOccurrence(home: string, item: Occurrence) {
  try { fs.unlinkSync(marker(home, item)); } catch { /* The index no longer offers this occurrence. */ }
}
export function migrateMarker(home: string, item: Occurrence, old: string): boolean {
  const { state, reclaimable } = readDeliveryRecord(old);
  if (state === 'accepted' || state === 'abandoned') return false;
  if (!reclaimable && state !== 'unknown') throw Error('legacy notice still in flight');
  const file = marker(home, item);
  if (state === 'unknown' && readDeliveryRecord(file).state === 'pending')
    writeJsonPrivate(file, { v: 1, state, epoch: item.generation, at: Date.now() }, { exclusive: true });
  return true;
}
export function deliveryCandidate(home: string, item: Occurrence, present: () => boolean, current = present) {
  const file = marker(home, item), epoch = item.generation;
  return { marker: file, epoch, origin: item.origin, claim: () => {
    try {
      fs.mkdirSync(join(home, 'flows', 'indexed-delivery'), { recursive: true, mode: 0o700 });
      return claimDelivery(file, epoch, { current: present }) ? { marker: file, epoch, line: item.payload, current } : null;
    } catch { return null; }
  } };
}

export function noticeJob(home: string, id: string): Job | undefined {
  const loaded = getJobIndexCache(home).readJob<Job>(id);
  let job: Job;
  if (loaded.status === 'ok') job = loaded.value;
  else if (loaded.status === 'missing') return;
  else if (loaded.status === 'error') throw loaded.error;
  else job = readJsonBounded(join(home, 'jobs', id, 'job.json'), 4 * 1024 * 1024) as Job;
  if (job?.job !== id) throw Error('invalid notice source');
  return job;
}
