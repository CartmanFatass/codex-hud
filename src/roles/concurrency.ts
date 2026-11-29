/** Shared concurrency limits and queue-order helpers. */
import * as fs from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { jobFiles } from '../mcp/paths.js';
import type { Job, JobStatus } from '../mcp/job-contracts.js';
import { clearHeadlessSends } from '../mcp/headless-sends.js';
import { readJsonFile, writeJsonPrivate } from '../utils/atomic-fs.js';
import { defaultSettings, loadSettings, type HudSettings } from '../settings.js';
import { piModelId } from './exhausted.js';

export const QUEUE_START_MARKER = '.queue-start';

/** Compete for the watcher's exclusive start marker. Never stop a worker if promotion won. */
export function removeQueuedJob(dir: string, state: unknown) {
  if (state !== 'queued') return 'not_queued';
  const receipt = join(dir, jobFiles.job);
  try {
    fs.writeFileSync(join(dir, QUEUE_START_MARKER), 'closed\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'claimed';
    if (code === 'ENOENT') return 'missing';
    throw error;
  }
  let job: Job;
  try {
    job = readJsonFile(receipt) as Job;
    if ((readJsonFile(join(dir, jobFiles.status)) as JobStatus).state !== 'queued' ||
        (!job.queued_resume && fs.existsSync(join(dir, jobFiles.session)))) {
      fs.unlinkSync(join(dir, QUEUE_START_MARKER));
      return 'not_queued';
    }
  } catch (error) {
    fs.rmSync(join(dir, QUEUE_START_MARKER), { force: true });
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (job.queued_resume) {
    const { queued_resume, ...prior } = job;
    if (queued_resume.automatic) clearHeadlessSends(dir);
    writeJsonPrivate(receipt, prior, { mkdir: false }); // Keep the claim until the old status is back.
    writeJsonPrivate(join(dir, jobFiles.status), queued_resume.status, { mkdir: false });
    fs.rmSync(join(dir, QUEUE_START_MARKER), { force: true });
    return 'resume_cancelled';
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return 'cancelled';
}

export type ConcurrencySettings = Pick<HudSettings, 'roleCaps' | 'pools' | 'poolModels' | 'machineCap'>;

export function loadConcurrencySettings(env = process.env): ConcurrencySettings {
  try { return loadSettings(env); }
  catch { return defaultSettings(); }
}

type SlotPlace = Partial<NonNullable<Job['reserved_place']>>;
export function subscriptionPool(settings: ConcurrencySettings, { model, place }: SlotPlace): string | undefined {
  const id = (piModelId(model ?? place?.model, place?.pi_provider) ?? '').toLowerCase();
  if (id) for (const [pattern, pool] of Object.entries(settings.poolModels))
    if (matchesGlob(id, pattern.toLowerCase())) return pool;
  if (place?.agent === 'codex' || place?.provider === 'chatgpt' || /(?:^|\/)gpt-/.test(id)) return 'gpt';
  if (place?.agent === 'agy' || place?.provider === 'gemini' || /(?:^|\/)gemini-/.test(id)) return 'gemini';
  if (place?.agent === 'claude' || id.startsWith('anthropic/') || /(?:^|\/)claude-/.test(id)) return 'claude';
}

export function poolLimit(settings: ConcurrencySettings, working: readonly Job[], target: SlotPlace) {
  const pool = subscriptionPool(settings, target);
  const cap = pool && Object.hasOwn(settings.pools, pool) ? settings.pools[pool] : 0;
  if (cap && working.filter(job => job.role !== 'sonic' && subscriptionPool(settings, job.reserved_place ?? job) === pool).length >= cap)
    return `Subscription pool ${pool} is full`;
}

export function workerLimit(settings: ConcurrencySettings, working: readonly Job[], role: string) {
  const cap = capForRole(settings, role);
  if (cap && working.filter(job => job.role === role).length >= cap) return `Role ${role} is at capacity`;
  if (role !== 'sonic' && settings.machineCap && working.filter(job => job.role !== 'sonic').length >= settings.machineCap)
    return 'Machine worker cap is full';
}

/** Configured cap for `role`; 0 means uncapped. */
export function capForRole(settings: Pick<HudSettings, 'roleCaps'>, role: string): number {
  const cap = role === 'general' ? undefined : settings.roleCaps[role]; // Ignore legacy caps without changing owner preferences.
  return typeof cap === 'number' && Number.isInteger(cap) && cap > 0 ? cap : 0;
}

/** Model seats count, unlike the council container, Sonic helpers, and recovery/coordinating turns. */
export function isCountedJob(job: Partial<Job> | null | undefined): boolean {
  if (!job || typeof job !== 'object') return false;
  if ((job.parent_job && !job.council) || job.scout_only || job.role === 'council' || job.role === 'lead' || job.land_turn || job.reaped_at) return false;
  return typeof job.role === 'string' && job.role.length > 0;
}

const NON_WORKING_STATES = new Set(['queued', 'idle_grace', 'done', 'closed', 'failed', 'stopped']);

/** True when a job currently occupies a concurrency slot for its role. */
export function isWorkingForCap(job: Partial<Job> | null | undefined, status: Partial<JobStatus> | null | undefined): boolean {
  if (!isCountedJob(job)) return false;
  const rawState = typeof status?.state === 'string' && status.state.trim() ? status.state.trim() : null;
  if (rawState !== null) return !NON_WORKING_STATES.has(rawState);
  // No STATUS.json yet: counts while launching unless dispatch already failed.
  return !(typeof job!.dispatch_exit_code === 'number' && job!.dispatch_exit_code !== 0);
}

export interface QueuedEntry {
  id: string;
  role: string | null;
  state: string | null;
  queuedAt: number;
}

export function queuedTimestamp(job: Partial<Job> | null | undefined): number {
  const raw = job?.queued_at ?? job?.created_at;
  const at = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? at : 0;
}

export function queueOrderCompare(a: Pick<QueuedEntry, 'id' | 'queuedAt'>, b: Pick<QueuedEntry, 'id' | 'queuedAt'>): number {
  return a.queuedAt - b.queuedAt || a.id.localeCompare(b.id);
}

/** 1-based FIFO position per role over all queued jobs (oldest first). */
export function computeQueuePositions(entries: Iterable<QueuedEntry>): Map<string, number> {
  const byRole = new Map<string, QueuedEntry[]>();
  for (const entry of entries) {
    if (entry.state !== 'queued' || !entry.role) continue;
    const list = byRole.get(entry.role);
    if (list) list.push(entry);
    else byRole.set(entry.role, [entry]);
  }
  const positions = new Map<string, number>();
  for (const list of byRole.values()) {
    list.sort(queueOrderCompare);
    for (let i = 0; i < list.length; i++) positions.set(list[i].id, i + 1);
  }
  return positions;
}
