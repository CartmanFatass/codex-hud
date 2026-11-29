import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileStampOf, JOB_ID_RE } from '../roles/job-index-cache.js';
import { cachedReportSignature } from '../roles/report-meta.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readJsonBounded } from '../utils/atomic-fs.js';
import { reportReadHint } from '../utils/report-summary.js';
import { activeOccurrence, deliveryCandidate, forgetOccurrence, migrateMarker, noticeJob, occurrence, saveIndex, validOccurrence, type Occurrence } from '../workflows/indexed-notices.js';
import type { Job } from './job-contracts.js';
import { landFile } from './land-state.js';
import { isAutoLandFlakeJob } from './flake-admission.js';

const MAX_JOBS = 512, MAX_BYTES = 2 * 1024 * 1024;
export const flakeBlockIndex = (home: string) => join(home, 'flake-block-index.json');
type Flake = Occurrence & { report: string | null; sealed?: true };
const lockFile = (home: string, name = 'flake-block-index') => join(home, `${name}.lock`);
const dir = (home: string, id: string) => join(home, 'jobs', id);

function runFlock(args: string[], fd: number): number | null {
  let res = spawnSync('flock', args, { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000 });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    res = spawnSync('/usr/bin/flock', args, { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000 });
  }
  return res.error ? null : res.status;
}

export function withFlakeBlockFlock<T>(home: string, blocking: boolean, fn: () => T, name?: string): { acquired: true; value: T } | { acquired: false } {
  if (blocking) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = fs.openSync(lockFile(home, name), fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if (!blocking) return { acquired: false };
    throw err;
  }
  try {
    const status = runFlock(blocking ? ['-x', '-w', '1', '3'] : ['-nx', '3'], fd);
    if (status !== 0) return { acquired: false };
    return { acquired: true, value: fn() };
  } finally {
    fs.closeSync(fd);
  }
}

/** Serialize flake-block index writes with synchronous best-effort prunes. */
export function withFlakeBlockIndexLock<T>(home: string, fn: () => T): Promise<T> {
  return withAbstractLock('flake-block-index', home, () => {
    const res = withFlakeBlockFlock(home, true, fn);
    if (!res.acquired) throw new Error('flake block index lock timeout');
    return res.value;
  });
}

function read(home: string): (Flake | string)[] {
  try {
    const entries = readJsonBounded(flakeBlockIndex(home), MAX_BYTES);
    if (!Array.isArray(entries) || entries.length > MAX_JOBS || entries.some(e => !(typeof e === 'string'
      ? JOB_ID_RE.test(e) : validOccurrence(e, 'flake-block') && (e as Flake).report !== undefined)))
      throw Error('invalid flake block index');
    return entries;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

const generation = (block: NonNullable<Job['auto_land_blocked']>) =>
  createHash('sha256').update(JSON.stringify([block.at, block.sig, block.reason])).digest('hex').slice(0, 16);
function report(home: string, id: string) {
  const st = fs.lstatSync(join(dir(home, id), 'report.md'), { bigint: true, throwIfNoEntry: false });
  return st ? fileStampOf(st) : null;
}
function project(home: string, job: Job): Flake | undefined {
  const block = job?.auto_land_blocked;
  if (!isAutoLandFlakeJob(job) || !job.worktree?.main_root || typeof block?.reason !== 'string') return;
  const reason = block.reason.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return { ...occurrence(home, job, 'flake-block', generation(block), `${job.job}: auto-land blocked: ${reason} | ${reportReadHint(job.job)}`, job.worktree.main_root), report: block.sig ?? report(home, job.job) };
}
const keep = (home: string, item: Flake) => activeOccurrence(home, item) &&
  !fs.lstatSync(landFile(home, `f${item.subject.slice(1)}`), { throwIfNoEntry: false });
function current(home: string, item: Flake) {
  const block = noticeJob(home, item.subject)?.auto_land_blocked;
  if (block) return generation(block) === item.generation &&
    (block.sig ? cachedReportSignature(dir(home, item.subject)) : report(home, item.subject)) === item.report;
  return item.sealed === true && !fs.lstatSync(dir(home, item.subject), { throwIfNoEntry: false });
}
function update(home: string, append?: Flake, retire?: string) {
  const entries = read(home);
  const next = entries.flatMap<Flake | string>(raw => {
    if (retire && retire !== (typeof raw === 'string' ? raw : raw.subject)) return [raw];
    try {
      const job = typeof raw === 'string' ? noticeJob(home, raw) : undefined;
      const item = typeof raw === 'string' ? job && project(home, job) : raw;
      if (!item || !keep(home, item) || (typeof raw === 'string' && !migrateMarker(home, item,
        join(dir(home, raw), `auto-land-blocked-${item.generation}.noticed`)))) return [];
      if ((retire || append && entries.length === MAX_JOBS) && !current(home, item)) return [];
      return [retire ? { ...item, sealed: true as const } : item];
    } catch (error) { if (retire) throw error; return [raw]; }
  });
  if (append) next.unshift(append);
  if (next.length > MAX_JOBS) throw Error('flake notice index full');
  if (next.length !== entries.length || next.some((item, i) => item !== entries[i])) {
    saveIndex(flakeBlockIndex(home), next, MAX_BYTES);
    for (const item of entries) if (typeof item !== 'string' && !next.some(e => typeof e !== 'string' && e.key === item.key)) forgetOccurrence(home, item);
  }
  return next;
}

/** Stage under the index lock, then publish the matching refusal on the job. */
export function indexFlakeBlockJob(home: string, job: Job): void {
  const item = project(home, job);
  if (!item) throw Error('flake notice has no origin');
  update(home, item);
}
export function flakeBlockNotices(home: string) {
  try {
    const items = read(home), stale = items.some(item => typeof item === 'string' || !keep(home, item));
    const res = stale && withFlakeBlockFlock(home, false, () => update(home));
    return (res && res.acquired ? res.value : items).flatMap(item => {
      if (typeof item === 'string' || !keep(home, item)) return [];
      const lookup = () => read(home).find((e): e is Flake => typeof e !== 'string' && e.key === item.key);
      return [deliveryCandidate(home, item, () => !!lookup(), () => {
        const checked = withFlakeBlockFlock(home, false, () => {
          const fresh = lookup();
          return !!fresh && keep(home, fresh) && current(home, fresh);
        });
        if (!checked.acquired) throw Error('flake block index lock busy');
        return checked.value;
      })];
    });
  } catch { return []; }
}
export function sealFlakeBlock(home: string, id: string) {
  if (read(home).some(e => typeof e === 'string' ? e === id : e.subject === id) &&
      !withFlakeBlockFlock(home, true, () => update(home, undefined, id)).acquired) throw Error('flake block index lock timeout');
}
