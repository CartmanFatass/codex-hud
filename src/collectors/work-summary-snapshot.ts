/** Private, atomic, bounded work-summary snapshot published by hud-watch and hud-mcp. */
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import type { Job, JobStatus } from '../mcp/job-contracts.js';
import { headerScanner, type HeaderPass } from '../workflows/header-scan.js';
import { isComposedId, type ComposedRun } from '../workflows/composed-state.js';
import { stopRequested } from '../workflows/store.js';
import { activeLand, isFlowId, isLandWait, readLand, type LandFlow } from '../mcp/land-state.js';
import { isTicketQueueId } from '../mcp/ticket-queue-state.js';
import { jobCallerPane } from '../roles/job-pane.js';
import { herdrId } from '../roles/herdr-run.js';
import { filterTimedOutQuestions, getJobIndexCache, type JobIndexCache } from '../roles/job-index-cache.js';
import { readJsonBounded, writePrivateFile } from '../utils/atomic-fs.js';
import { isProcAlive, isValidPid, procStat } from '../utils/proc.js';
import { jobRow } from './thin-jobs.js';
import { displayTicketQueues } from './ticket-queue-display.js';
import { unattendedOn } from '../unattended/state.js';

export const WORK_SUMMARY_FILE = 'display/work-summary.v1.json';
export const WORK_SUMMARY_VERSION = 1;
export const WORK_SUMMARY_MAX_BYTES = 65_536;
export const WORK_SUMMARY_MAX_PANES = 128;
export const WORK_SUMMARY_MAX_ROLES = 32;
export const WORK_SUMMARY_MCP_TTL_MS = 5_000;
export const WORK_SUMMARY_DEGRADED_TTL_MS = 5_000;
export const WORK_SUMMARY_CLOCK_SKEW_MS = 5_000;

export type WorkSummaryProducer = 'hud-watch' | 'hud-mcp';
/** Live workers of one role: `asking` is the subset of `running` waiting on main. */
export interface WorkSummaryRoleCounts { running: number; asking: number; }
export interface WorkSummaryScope { running: number; asking: number; roles: Record<string, WorkSummaryRoleCounts>; }
export interface MachineLandWork {
  count: number;
  oldest: { project: string; step: string; step_started_at: number; gate?: [number, number] };
}
export interface MachineWorkCounts extends Pick<WorkSummaryScope, 'running' | 'roles'> { queued: number; land?: MachineLandWork; permissionMain?: number; pausedMain?: number; }
export type MachineWorkSignal = (MachineWorkCounts & { unattended?: true }) | { unattended: true; roles?: never };
export interface WorkSummarySnapshot {
  version: 1;
  producer: WorkSummaryProducer;
  pid: number;
  pid_start: string | null;
  generation: number;
  observed_at: number;
  watching: boolean;
  complete: boolean;
  global: WorkSummaryScope & MachineWorkCounts;
  panes: Record<string, WorkSummaryScope>;
}

export const workSummaryPath = (home: string): string => join(home, WORK_SUMMARY_FILE);
export const emptyWorkSummaryScope = (): WorkSummaryScope => ({ running: 0, asking: 0, roles: {} });

function addRole(scope: WorkSummaryScope, role: string, asking: boolean): void {
  scope.running += 1;
  if (asking) scope.asking += 1;
  const key = Object.hasOwn(scope.roles, role) || Object.keys(scope.roles).length < WORK_SUMMARY_MAX_ROLES ? role : 'other';
  const entry = scope.roles[key] ?? (scope.roles[key] = { running: 0, asking: 0 });
  entry.running += 1;
  if (asking) entry.asking += 1;
}

const sortScope = (scope: WorkSummaryScope): WorkSummaryScope => ({
  running: scope.running,
  asking: scope.asking,
  roles: Object.fromEntries(Object.keys(scope.roles).sort().map((k) => [k, scope.roles[k]!])),
});

const scanSummaryFlows = headerScanner();
function collectFlowSummary(home: string, pass?: HeaderPass): { land?: MachineLandWork; pausedMain: number } {
  let count = 0, oldest: LandFlow | undefined, oldestAt = Infinity, landValid = true, pausedMain = 0;
  try {
    pass ??= scanSummaryFlows(home);
    const queues = displayTicketQueues(pass);
    for (const file of pass.files) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (isFlowId(id)) {
        if (!landValid) continue;
        const flow = readLand(home, id, pass);
        if (!flow || !activeLand(flow)) continue;
        const created = Date.parse(flow.created_at);
        if (!Number.isFinite(created)) { landValid = false; continue; }
        count++;
        if (!oldest || created < oldestAt || (created === oldestAt && flow.flow < oldest.flow)) {
          oldest = flow; oldestAt = created;
        }
      } else if (isTicketQueueId(id)) {
        try {
          const q = queues.get(file);
          if (q && !stopRequested(home, id) &&
              (q.state === 'paused' || (q.state === 'working' && q.handback?.kind === 'blocker'))) {
            pausedMain++;
          }
        } catch { /* Unreadable queue receipt does not hide other counts. */ }
      } else if (isComposedId(id)) {
        try {
          const run = pass.header<ComposedRun>(file);
          if (run?.template === 'composed' && run.state === 'paused') pausedMain++;
        } catch { /* Unreadable workflow receipt does not hide other counts. */ }
      }
    }
    if (!landValid || !oldest) return { pausedMain };
    const at = Date.parse(oldest.step_started_at ?? oldest.updated_at);
    if (!isCount(at)) return { pausedMain };
    const index = Number(/^gate\[([1-9]\d*)\]:/.exec(oldest.step)?.[1]);
    const total = Array.isArray(oldest.config?.gate) ? oldest.config.gate.length : 0;
    const gate: [number, number] | undefined = index <= total ? [index, total] : undefined;
    // Keep step names, never the gate/after commands or the full checkout path.
    const step = isLandWait(oldest.step) ? 'wait' : oldest.step.split(':', 1)[0]!.slice(0, 64);
    const project = basename(oldest.wt.main_root).slice(0, 255).replace(/[\ud800-\udfff]/gu, '�');
    return { land: { count, oldest: { project, step, step_started_at: at, ...(gate && { gate }) } }, pausedMain };
  } catch { return { pausedMain: 0 }; } // No reliable flow census; still show job counts.
}

export function collectWorkSummary(
  home: string,
  cache: JobIndexCache = getJobIndexCache(home),
  options?: { flows?: HeaderPass; ids?: readonly string[]; jobs?: readonly (Job & Record<string, unknown>)[] }
) {
  let complete = true, queued = 0, permissionMain = 0;
  const global = emptyWorkSummaryScope();
  const rawPanes: Record<string, WorkSummaryScope> = {};
  const considerJob = (id: string, job: Job & Record<string, unknown>) => {
    if (job.job !== id || typeof job.role !== 'string' || typeof job.created_at !== 'string' || !Number.isFinite(Date.parse(job.created_at))) {
      complete = false; return;
    }
    if (job.reaped_at && !job.queued_resume) return;
    const statusRes = cache.readStatus<JobStatus>(id);
    if (statusRes.status !== 'ok' && statusRes.status !== 'missing') { complete = false; return; }
    const status = statusRes.status === 'ok' ? statusRes.value : null;
    const dir = join(home, 'jobs', id);
    const row = jobRow(job, status, { dir, cache, questionIds: [], reportPresent: false });
    if (row.display_state === 'queued') queued += 1;
    if (row.display_state !== 'working') return;
    let openQuestions = 0;
    try { openQuestions = filterTimedOutQuestions(cache.readQa(dir).openIds, job.timed_out_questions).length; }
    catch { complete = false; return; }
    const cliJob = (typeof status?.harness === 'string' && status.harness.trim() === 'cli') || (job.cli !== null && typeof job.cli === 'object');
    if (row.permission) permissionMain++;
    const asking = !!row.permission || openQuestions > 0 || (cliJob && (row.blocked || row.state === 'waiting_orchestrator'));
    const role = job.role.trim().toLowerCase() || 'job';
    addRole(global, role, asking);
    const pane = jobCallerPane(job);
    if (herdrId(pane)) {
      const paneScope = rawPanes[pane] ?? (Object.keys(rawPanes).length < WORK_SUMMARY_MAX_PANES ? (rawPanes[pane] = emptyWorkSummaryScope()) : null);
      if (paneScope) addRole(paneScope, role, asking);
      else complete = false;
    }
  };
  if (options?.jobs) {
    for (const job of options.jobs) considerJob(typeof job.job === 'string' ? job.job : '', job);
  } else {
    const ids = options?.ids ?? cache.listJobIds({ onError: () => { complete = false; } });
    for (const id of ids) {
      const jobRes = cache.readJob<Job & Record<string, unknown>>(id);
      if (jobRes.status === 'missing') continue;
      if (jobRes.status !== 'ok') { complete = false; continue; }
      considerJob(id, jobRes.value);
    }
  }
  const panes = Object.fromEntries(Object.keys(rawPanes).sort().map((p) => [p, sortScope(rawPanes[p]!)]));
  const { land, pausedMain } = collectFlowSummary(home, options?.flows);
  return { global: { ...sortScope(global), queued, ...(land && { land }), ...(permissionMain > 0 && { permissionMain }), ...(pausedMain > 0 && { pausedMain }) }, panes, complete };
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function isValidLand(v: unknown): boolean {
  if (!isPlain(v) || !isCount(v.count) || v.count === 0 || !isPlain(v.oldest)) return false;
  const { project, step, step_started_at, gate } = v.oldest;
  if (typeof project !== 'string' || typeof step !== 'string' || !isCount(step_started_at)) return false;
  return gate === undefined || (step !== 'wait' && Array.isArray(gate) && gate.length === 2 &&
    isCount(gate[0]) && isCount(gate[1]) && gate[0] > 0 && gate[0] <= gate[1]);
}

function isValidScope(v: unknown): v is WorkSummaryScope {
  if (!isPlain(v) || !isCount(v.running) || !isCount(v.asking) || v.asking > v.running || !isPlain(v.roles)) return false;
  const entries = Object.entries(v.roles);
  if (entries.length > WORK_SUMMARY_MAX_ROLES + 1) return false;
  let running = 0, asking = 0;
  for (const [role, c] of entries) {
    if (!role || !isPlain(c) || !isCount(c.running) || !isCount(c.asking) || c.asking > c.running) return false;
    running += c.running;
    asking += c.asking;
  }
  return running === v.running && asking === v.asking;
}

export function parseWorkSummarySnapshot(raw: unknown): WorkSummarySnapshot | null {
  if (!isPlain(raw) || raw.version !== WORK_SUMMARY_VERSION) return null;
  if ((raw.producer !== 'hud-watch' && raw.producer !== 'hud-mcp') || !isValidPid(raw.pid)) return null;
  if (raw.pid_start !== null && (typeof raw.pid_start !== 'string' || !/^\d+$/.test(raw.pid_start))) return null;
  if (!isCount(raw.generation) || raw.generation < 1 || typeof raw.observed_at !== 'number' || !Number.isFinite(raw.observed_at) || raw.observed_at <= 0) return null;
  if (typeof raw.watching !== 'boolean' || typeof raw.complete !== 'boolean' || !isPlain(raw.global) || !isCount(raw.global.queued) ||
    !isValidScope(raw.global) || !isPlain(raw.panes)) return null;
  if (raw.global.permissionMain !== undefined && (!isCount(raw.global.permissionMain) || raw.global.permissionMain > raw.global.asking)) return null;
  if (raw.global.pausedMain !== undefined && !isCount(raw.global.pausedMain)) return null;
  if (raw.global.land !== undefined && !isValidLand(raw.global.land)) return null;
  const paneEntries = Object.entries(raw.panes);
  if (paneEntries.length > WORK_SUMMARY_MAX_PANES || paneEntries.some(([p, s]) => !herdrId(p) || !isValidScope(s))) return null;
  return raw as unknown as WorkSummarySnapshot;
}

function watchPidMatches(home: string, pid: number): boolean {
  try { return Number(fs.readFileSync(join(home, 'watch.pid'), 'utf8').trim()) === pid; }
  catch { return false; }
}

/** Return the fresh scope for `pane` (or global when `pane === null`); null means absent, corrupt or stale. */
export function readFreshWorkSummary(home: string, pane: string | null, now = Date.now()) {
  if (pane !== null && !herdrId(pane)) return null;
  let snapshot: WorkSummarySnapshot | null;
  try { snapshot = parseWorkSummarySnapshot(readJsonBounded(workSummaryPath(home), WORK_SUMMARY_MAX_BYTES)); }
  catch { return null; }
  if (!snapshot || !snapshot.complete || snapshot.observed_at > now + WORK_SUMMARY_CLOCK_SKEW_MS) return null;
  if (!isProcAlive(snapshot.pid, snapshot.pid_start ?? undefined)) return null;
  if (snapshot.producer === 'hud-watch') {
    if (!watchPidMatches(home, snapshot.pid)) return null;
    if (!snapshot.watching && now - snapshot.observed_at > WORK_SUMMARY_DEGRADED_TTL_MS) return null;
  } else if (now - snapshot.observed_at > WORK_SUMMARY_MCP_TTL_MS) return null;
  return { scope: pane === null ? snapshot.global : (snapshot.panes[pane] ?? emptyWorkSummaryScope()), snapshot };
}

/** Display only a complete, fresh machine census, never a pane-local substitute. */
export function readMachineWork(home: string, now: number): MachineWorkSignal | undefined {
  const global = readFreshWorkSummary(home, null, now)?.snapshot.global;
  const unattended = unattendedOn(home) ? { unattended: true as const } : undefined;
  return global ? { running: global.running, queued: global.queued, roles: global.roles, ...(global.land && { land: global.land }),
    ...(global.permissionMain && { permissionMain: global.permissionMain }),
    ...(global.pausedMain && { pausedMain: global.pausedMain }), ...unattended }
    : unattended;
}

export function createWorkSummaryPublisher(home: string, producer: WorkSummaryProducer, cache: JobIndexCache = getJobIndexCache(home)) {
  const file = workSummaryPath(home), pidStart = procStat(process.pid)?.start ?? null;
  let generation = 0, lastKey: string | null = null, lastStat: fs.Stats | null = null;
  let lastCollected: ReturnType<typeof collectWorkSummary> | null = null;
  const samePublishedFile = () => {
    if (!lastStat) return false;
    try {
      const cur = fs.lstatSync(file, { throwIfNoEntry: false });
      return !!cur && cur.dev === lastStat.dev && cur.ino === lastStat.ino && cur.mtimeMs === lastStat.mtimeMs && cur.size === lastStat.size;
    } catch { return false; }
  };
  const writeSnapshot = (
    collected: ReturnType<typeof collectWorkSummary>,
    watching: boolean,
    now: number,
    jobsExist: boolean
  ): boolean => {
    const countsKey = JSON.stringify([collected.complete, collected.global, collected.panes]);
    const stateKey = `${watching ? 1 : 0}:${countsKey}`;
    if (producer === 'hud-watch') {
      if (lastKey === stateKey && samePublishedFile()) return false;
    } else {
      const current = readFreshWorkSummary(home, null, now);
      if (current && JSON.stringify([current.snapshot.complete, current.snapshot.global, current.snapshot.panes]) === countsKey &&
          ((current.snapshot.producer === 'hud-watch' && current.snapshot.watching) || lastKey === stateKey)) return false;
    }
    const nextGen = generation + 1;
    const text = JSON.stringify({
      version: WORK_SUMMARY_VERSION, producer, pid: process.pid, pid_start: pidStart,
      generation: nextGen, observed_at: now, watching, complete: collected.complete,
      global: collected.global, panes: collected.panes,
    } satisfies WorkSummarySnapshot) + '\n';
    if (Buffer.byteLength(text, 'utf8') > WORK_SUMMARY_MAX_BYTES ||
        (!jobsExist && !collected.global.land && !collected.global.pausedMain && !lastStat && !fs.existsSync(join(home, 'jobs')))) return false;
    try {
      try { fs.mkdirSync(join(home, 'display'), { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false; }
      lastStat = writePrivateFile(file, text, { mkdir: false });
      generation = nextGen; lastKey = stateKey; return true;
    } catch { return false; }
  };
  return {
    get generation() { return generation; },
    get hasActiveLand() { return Boolean(lastCollected?.global.land); },
    setGeneration(value: number) { if (Number.isSafeInteger(value) && value > generation) generation = value; },
    publish(options?: {
      watching?: boolean;
      now?: number;
      ids?: readonly string[];
      jobs?: readonly (Job & Record<string, unknown>)[];
      jobsExist?: boolean;
      flows?: HeaderPass;
    }): boolean {
      const collected = collectWorkSummary(home, cache, options);
      lastCollected = collected;
      const watching = producer === 'hud-watch' && options?.watching === true;
      const now = options?.now ?? Date.now();
      const jobsExist = Boolean(options?.jobsExist || options?.jobs?.length || options?.ids?.length || collected.global.running > 0 || collected.global.queued > 0);
      return writeSnapshot(collected, watching, now, jobsExist);
    },
    markDegraded(now = Date.now()): boolean {
      if (producer !== 'hud-watch' || !lastCollected) return false;
      return writeSnapshot(lastCollected, false, now, true);
    },
  };
}
