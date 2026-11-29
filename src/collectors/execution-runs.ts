/** Project workflows shown on Execution, collected from flow headers and job state off the paint path. */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { batchActive, isBatchId, type Batch, type ItemResult } from '../mcp/batch-state.js';
import type { Job, JobStatus } from '../mcp/job-contracts.js';
import { jobRow } from './thin-jobs.js';
import { activeLand, isFlowId, isLandWait, type LandFlow } from '../mcp/land-state.js';
import type { PrewalkInputs, ScoutOutcome } from '../mcp/prewalk-flow.js';
import {
  isTicketQueueId,
  TICKET_QUEUE_STATES,
  type ReviewRecord,
  type RunDecision,
  type RunTodoItem,
  type TicketHandback,
  type TicketItemHold,
  type TicketQueue,
  type TicketQueueItem,
} from '../mcp/ticket-queue-state.js';
import { filterTimedOutQuestions, getJobIndexCache, JOB_ID_RE, type JobIndexCache } from '../roles/job-index-cache.js';
import { isOpenTicketRun } from '../unattended/state.js';
import type { ComposedCursor } from '../workflows/composed-state.js';
import { SEALED_REPAIR_LIMIT, type Cursor, type Run } from '../workflows/engine.js';
import type { Graph } from '../workflows/graph.js';
import { headerScanner, type HeaderPass } from '../workflows/header-scan.js';
import { runVisible, type RunScope } from '../workflows/scope.js';
import {
  lastChangedStationId,
  reduceMetroLanes,
  type MetroEdge,
  type MetroFlow,
  type MetroGate,
  type MetroJunction,
  type MetroLaneEdge,
  type MetroLaneStation,
  type MetroPoolCounts,
  type MetroRepair,
  type MetroStation,
  type MetroStationKind,
  type MetroStationState,
  type ReducedMetroMap,
} from './execution-metro.js';
import type { EndedExecutionJob } from './execution.js';
import { targetKey } from './ticket-evidence.js';
import { displayTicketQueues } from './ticket-queue-display.js';
import { scanTicketStore } from './ticket-store.js';
import { TICKET_ROLES, type TicketRole } from '../tickets/store.js';
import { workState } from './work-job.js';
import type { OwnerWorker, WorkBatch, WorkTarget } from './workboard-types.js';

export {
  lastChangedStationId,
  reduceMetroLanes,
  type MetroEdge,
  type MetroFlow,
  type MetroGate,
  type MetroJunction,
  type MetroLaneEdge,
  type MetroLaneStation,
  type MetroPoolCounts,
  type MetroRepair,
  type MetroStation,
  type MetroStationKind,
  type MetroStationState,
  type ReducedMetroMap,
};

/** The retention window for Execution's Recently ended section (jobs and runs). */
export const ENDED_MS = 24 * 60 * 60_000;
const STEP_KEYS = ['tickets', 'review', 'accept'] as const;
const STEP_STATES = new Set<RunStepState>(['waiting', 'running', 'asking', 'done', 'failed', 'skipped', 'cancelled']);
function observedJob(cache: JobIndexCache, jobId: string) {
  const s = cache.readStatus<JobStatus>(jobId), j = cache.readJob<Job>(jobId);
  const status = s.status === 'ok' ? s.value : undefined, job = j.status === 'ok' ? j.value : undefined;
  return { status, row: jobRow(job ?? {}, status), job };
}
const scan = headerScanner();

export type RunStepKey = (typeof STEP_KEYS)[number];
export type RunStepState = 'waiting' | 'running' | 'asking' | 'done' | 'failed' | 'skipped' | 'cancelled';
export type TicketRunStage = 'queued' | 'blocked' | 'worker' | 'settled' | 'land-gate' | 'landed' | 'held' | 'failed';
export type ExecutionRunJobTarget = {
  readonly target: Extract<WorkTarget, { kind: 'worker' }>;
  readonly dir: string;
  readonly tab: boolean;
};

export interface ExecutionRunStep {
  readonly key: RunStepKey;
  readonly state: RunStepState;
  readonly verdict?: string;
  readonly changedAt?: number;
}

export type ExecutionRunRepair = MetroRepair;

export interface ExecutionRunReview extends ReviewRecord {
  readonly execJob?: ExecutionRunJobTarget;
  /** Settled helpers of this review job, counted here instead of taking Recent rows. */
  readonly children?: readonly EndedExecutionJob[];
}

export interface ExecutionRunDecision extends RunDecision {
  readonly execJob?: ExecutionRunJobTarget;
  /** Settled helpers of this lead job, counted here instead of taking Recent rows. */
  readonly children?: readonly EndedExecutionJob[];
}

export interface ExecutionRunMember {
  readonly jobId: string;
  readonly role?: string;
  readonly label?: string;
  readonly state: RunStepState;
  readonly execJob: ExecutionRunJobTarget;
  readonly children: readonly EndedExecutionJob[];
}

export interface ExecutionRunTicket {
  readonly ticket: string;
  readonly role?: TicketRole;
  readonly stage: TicketRunStage;
  readonly jobId?: string;
  readonly landFlow?: string;
  readonly landStep?: string;
  readonly landProgress?: LandProgress;
  readonly landGate?: MetroGate;
  readonly landRepair?: MetroRepair;
  readonly landRepairs?: readonly ExecutionRunRepair[];
  readonly title?: string;
  readonly since?: number;
  /** Last station transition time (landed, failed, held, asking, answered, gate step change, worker start). */
  readonly changedAt?: number;
  readonly stalled?: true;
  readonly statusUnknown?: true;
  readonly blockers?: readonly string[];
  /** Declared dependencies from the run receipt, or the ticket store when not recorded there. */
  readonly deps?: readonly string[];
  readonly asking?: boolean;
  readonly holdTag?: string;
  readonly reason?: string;
  readonly landingUnknown?: true;
  readonly execJob?: ExecutionRunJobTarget;
  /** Settled helpers of this ticket's job, counted here instead of taking Recent rows. */
  readonly children?: readonly EndedExecutionJob[];
}

export interface LandProgress {
  readonly kind: 'gate' | 'repair' | 'lease';
  readonly index?: number;
  readonly total?: number;
  readonly passed?: number;
  readonly since?: number;
}
type ExecutionRunSeat = WorkerStatusInfo & Pick<MetroStation, 'execJob' | 'children'> & { readonly jobId: string };
export interface ExecutionRun {
  readonly flow: string;
  readonly kind: 'queue' | 'batch' | 'council' | 'prewalk' | 'land' | 'graph';
  readonly label: string;
  /** Authoritative queue feature for legacy bare ticket numbers, not the display label. */
  readonly feature?: string;
  readonly unattended: boolean;
  readonly state: TicketQueue['state'];
  readonly createdAt: number | null;
  readonly updatedAt: number | null;
  readonly endedAt?: number;
  readonly result?: 'failed' | 'landed' | 'not landed' | 'done' | 'stopped' | 'cancelled' | 'superseded';
  readonly jobIds?: readonly string[];
  /** Standalone land's current step and worker, separate from its historical diagram nodes. */
  readonly landActivity?: {
    readonly progress?: LandProgress;
    readonly jobId: string;
    readonly execJob?: ExecutionRunJobTarget;
  };
  /** The workflow graph, present only for open flows. */
  readonly metro?: MetroFlow;
  readonly batch?: WorkBatch & { readonly slots?: number };
  readonly lead?: ExecutionRunSeat;
  readonly reviewer?: ExecutionRunSeat;
  readonly steps: readonly ExecutionRunStep[];
  readonly verdict?: string;
  readonly reason?: string;
  readonly held?: TicketItemHold;
  readonly handback?: TicketHandback;
  readonly tickets: readonly ExecutionRunTicket[];
  readonly todo: readonly RunTodoItem[];
  readonly decisions: readonly ExecutionRunDecision[];
  readonly reviews: readonly ExecutionRunReview[];
  /** Retained run-member jobs (earlier attempts, batch items, unclosed leads) not listed above that have folded helpers. */
  readonly otherSteps?: readonly ExecutionRunMember[];
  readonly heldCount: number;
  readonly repairRounds: number;
}

function parseTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function holdTagOf(hold: TicketItemHold): string | undefined {
  if (hold.owner_approval === 'spec-change') return 'spec change';
  if (hold.owner_approval === 'feature-deletion') return 'feature deletion';
  if (hold.kind === 'assumption') return 'assumption';
  if (hold.kind === 'blocker') return 'blocker';
  if (hold.kind === 'question') return 'question';
  if (hold.kind === 'review') return 'review';
  if (hold.kind === 'check') return 'check';
  if (hold.kind === 'dispatch') return 'dispatch';
  if (hold.kind === 'escalate') return 'escalated';
  return undefined;
}

function maxTime(...values: (number | null | undefined)[]): number | undefined {
  let best: number | undefined;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && (best === undefined || v > best)) best = v;
  }
  return best;
}

function stepToMetroState(state: RunStepState): MetroStationState {
  switch (state) {
    case 'running': return 'working';
    case 'asking': return 'asking';
    case 'done': return 'done';
    case 'failed': return 'failed';
    case 'skipped':
    case 'cancelled': return 'stopped';
    default: return 'waiting';
  }
}

function readSteps(q: TicketQueue): ExecutionRunStep[] {
  return STEP_KEYS.map((key) => {
    const cursor = q.steps?.[key];
    const raw = cursor?.state;
    const state: RunStepState = raw === 'ready'
      ? 'waiting'
      : raw && STEP_STATES.has(raw as RunStepState)
        ? (raw as RunStepState)
        : q.state === 'completed' ? 'done' : 'waiting';
    const verdict = key === 'accept'
      ? (cursor?.answer?.trim() || q.verdict?.trim().split(/[:\s]/, 1)[0] || undefined)
      : undefined;
    const changedAt = parseTime(cursor?.changed_at) ?? undefined;
    return { key, state, ...(verdict ? { verdict } : {}), ...(changedAt !== undefined ? { changedAt } : {}) };
  });
}

export function jobTargetFor(home: string, worker: OwnerWorker | undefined, jobId: string | undefined): ExecutionRunJobTarget | undefined {
  return worker && jobId ? {
    target: { kind: 'worker', laneId: worker.laneId, workerId: worker.id },
    dir: join(home, 'jobs', jobId),
    tab: !worker.headless && worker.state !== 'queued' && worker.settledAt === null,
  } : undefined;
}

function parseGateStep(step: string, total: number | undefined, state: MetroGate['state']): MetroGate | undefined {
  const m = /^gate\[(\d+)\](?::\s*(.+))?/.exec(step);
  if (m && total !== undefined && total > 0) {
    const index = Number(m[1]);
    const passed = state === 'done' ? total : Math.max(0, Math.min(total, index - 1));
    const command = m[2]?.trim() || undefined;
    return { index, total, passed, state, ...(command ? { command } : {}) };
  }
  if (state === 'done' && total !== undefined && total > 0) {
    return { index: total, total, passed: total, state: 'done' };
  }
  return undefined;
}

function landProgress(land: LandFlow): LandProgress | undefined {
  const since = parseTime(land.step_started_at) ?? undefined;
  const gate = /^gate\[(\d+)\]/.exec(land.step), repair = /^repair (\d+)/.exec(land.step);
  if (isLandWait(land.step)) return { kind: 'lease', since };
  if (gate) {
    const index = Number(gate[1]);
    const total = land.config?.gate?.length;
    const passed = total !== undefined ? Math.max(0, Math.min(total, index - 1)) : Math.max(0, index - 1);
    return { kind: 'gate', index, total, passed, since };
  }
  if (repair) return { kind: 'repair', index: Number(repair[1]), total: SEALED_REPAIR_LIMIT, since };
}

interface WorkerStatusInfo {
  readonly state: RunStepState;
  readonly changedAt?: number;
}

function answeredQuestionTime(worker?: OwnerWorker): number | undefined {
  let best: number | undefined;
  if (worker?.files?.length) {
    for (const f of worker.files) {
      if (f.kind === 'question' && (f.state === 'answered' || f.state === 'departure')) best = maxTime(best, f.at);
    }
  }
  return best;
}

function workerStatusInfo(
  cache: JobIndexCache,
  jobId: string,
  fallback: RunStepState,
  worker?: OwnerWorker,
  qa?: { home: string; step: string; decisions?: readonly RunDecision[] },
): WorkerStatusInfo {
  const { status: v, row } = observedJob(cache, jobId);
  const observed = row.state ?? undefined;
  const terminal = ({ failed: 'failed', stopped: 'cancelled', done: 'done', queued: 'waiting', working: undefined } as const)[row.display_state];
  if (terminal) {
    const changedAt = terminal === 'waiting' ? undefined
      : (worker?.settledAt ?? parseTime(v?.ended_at) ?? parseTime(v?.settled_at) ?? worker?.startedAt ?? parseTime(v?.started_at) ?? undefined);
    return { state: terminal, changedAt };
  }
  const qInfo = qa
    ? workerQuestion(qa.home, cache, jobId, { step: qa.step }, qa.decisions, observed, worker)
    : undefined;
  const state: RunStepState = qInfo
    ? (qInfo.delivered ? 'running' : qInfo.asking ? 'asking' : observed === 'working' || observed === 'waiting_helper' ? 'running' : fallback)
    : (observed === 'waiting_orchestrator' || observed === 'blocked' || worker?.homeNeedsHuman ? 'asking'
      : observed === 'working' || observed === 'waiting_helper' ? 'running' : fallback);
  const changedAt = state === 'asking'
    ? (worker?.humanEndedAt ?? worker?.startedAt ?? parseTime(v?.started_at) ?? undefined)
    : state === 'running'
      ? (qInfo?.delivered ? qInfo.answerAt : maxTime(worker?.startedAt, parseTime(v?.started_at), qInfo?.answerAt ?? answeredQuestionTime(worker)))
      : undefined;
  return { state, changedAt };
}

export function isPublishingLandStep(step: string | undefined): boolean {
  return !!step && (step === 'records' || step === 'fast-forward' || /^after\[/.test(step)
    || step === 'push' || step === 'cleanup' || step === 'done');
}

function extractLandGateAndRepair(
  home: string,
  land: LandFlow,
  workers: ReadonlyMap<string, OwnerWorker>,
  cache: JobIndexCache,
  repairIdPrefix: string,
): { progress?: LandProgress; gate?: MetroGate; repair?: MetroRepair; repairs?: MetroRepair[] } {
  const progress = landProgress(land);
  const total = land.config?.gate?.length;
  const publishing = isPublishingLandStep(land.step);
  const gateTiming = land.timings?.filter((timing) => /^gate\[/.test(timing.step)).at(-1);
  const rawRepairs = land.repairs ?? [];
  const lastRepair = rawRepairs.at(-1);
  let gate: MetroGate | undefined;
  if (progress?.kind === 'gate') {
    gate = parseGateStep(land.step, total, land.state === 'failed' ? 'failed' : 'working');
  } else if (lastRepair && /^gate\[/.test(lastRepair.step)) {
    const failed = progress?.kind === 'repair' || land.state === 'failed' || gateTiming?.ok === false;
    gate = parseGateStep(lastRepair.step, total, failed ? 'failed' : 'done');
  } else if (gateTiming) {
    gate = parseGateStep(gateTiming.step, total, gateTiming.ok ? 'done' : 'failed');
  } else if (publishing || land.landed_sha) {
    gate = parseGateStep('', total, 'done');
  }

  const jobRole = (jobId: string | undefined): string | undefined => {
    if (!jobId) return undefined;
    const fromWorker = workers.get(jobId)?.role;
    if (fromWorker) return fromWorker;
    if (!JOB_ID_RE.test(jobId)) return undefined;
    const read = cache.readJob<Job>(jobId);
    return read.status === 'ok' && read.value.job === jobId && typeof read.value.role === 'string' && read.value.role
      ? read.value.role
      : undefined;
  };
  const sourceRole = jobRole(land.job);
  const repairing = progress?.kind === 'repair' && activeLand(land) && !land.landed_sha;
  const repairs: MetroRepair[] = rawRepairs.map((attempt, idx) => {
    const round = idx + 1;
    const isLast = idx === rawRepairs.length - 1;
    const isActive = repairing && isLast;
    const jobReusedLater = Boolean(attempt.job && rawRepairs.slice(idx + 1).some((later) => later.job === attempt.job));
    const repairWorker = attempt.job ? workers.get(attempt.job) : undefined;
    const repairRole = jobRole(attempt.job) ?? sourceRole;
    const info = attempt.job && (!jobReusedLater || isActive)
      ? workerStatusInfo(cache, attempt.job, isActive ? 'running' : 'done', repairWorker)
      : undefined;
    const outcomeDone = attempt.outcome === 'settled; retrying gate' || attempt.outcome === 'settled; returned to approval triage' || attempt.outcome === 'gate passed';
    const repairState: MetroStationState = isActive
      ? (info ? stepToMetroState(info.state) : 'working')
      : outcomeDone ? 'done' : 'failed';
    const recordedAt = parseTime(attempt.changed_at);
    const startedAt = parseTime(attempt.started_at);
    const repairChangedAt = isActive
      ? (maxTime(info?.changedAt, recordedAt) ?? parseTime(land.step_started_at) ?? parseTime(land.updated_at) ?? undefined)
      : (maxTime(recordedAt, !jobReusedLater ? info?.changedAt : undefined) ?? startedAt ?? (isLast ? parseTime(land.updated_at) : null) ?? undefined);
    return {
      id: round === 1 ? `${repairIdPrefix}↻` : `${repairIdPrefix}↻${round}`,
      round,
      total: SEALED_REPAIR_LIMIT,
      state: repairState,
      ...(repairChangedAt !== undefined ? { changedAt: repairChangedAt } : {}),
      ...(repairRole ? { role: repairRole } : {}),
      ...(attempt.job ? {
        label: attempt.job.slice(0, 8),
        jobId: attempt.job,
        execJob: jobTargetFor(home, repairWorker, attempt.job),
      } : {}),
      ...(repairState === 'failed' && attempt.outcome ? { reason: attempt.outcome } : {}),
    };
  });
  const repair = repairs.at(-1);
  return { progress, gate, ...(repair ? { repair, repairs } : {}) };
}

function workerQuestion(
  home: string,
  cache: JobIndexCache,
  jobId: string,
  match: { ticket: string; answeredAt?: string } | { step: string },
  decisions: readonly RunDecision[] | undefined,
  status: string | undefined,
  worker?: OwnerWorker,
): { asking: boolean; answerAt?: number; delivered?: true } {
  let answerAt = maxTime('answeredAt' in match ? parseTime(match.answeredAt) : undefined, answeredQuestionTime(worker));
  for (const d of decisions ?? []) {
    if (d.kind !== 'question' || d.decision !== 'answer') continue;
    if (d.worker_job && d.worker_job !== jobId) continue;
    const matched = 'ticket' in match ? d.ticket === match.ticket : d.step === match.step && !d.ticket;
    if (matched) answerAt = maxTime(answerAt, parseTime(d.at));
  }
  const waiting = status === 'waiting_orchestrator';
  const asking = waiting || status === 'blocked' || Boolean(worker?.homeNeedsHuman);
  if ((waiting || !asking) && JOB_ID_RE.test(jobId)) {
    try {
      const qa = cache.readQa(jobId);
      const receipt = cache.readJob<Job>(jobId);
      if (filterTimedOutQuestions(qa.openIds, receipt.status === 'ok' ? receipt.value.timed_out_questions : undefined).length) return { asking: true, answerAt };
      if (waiting && qa.allQuestionFiles.length) {
        // The answer may be on disk before the runner stamps answered_at or the worker updates STATUS.
        const seen = new Set(worker?.files?.filter(f => f.kind === 'question' && (f.state === 'answered' || f.state === 'departure')).map(f => f.rel));
        for (const file of qa.allQuestionFiles) {
          if (seen.has(`qa/${file}`) || qa.openIds.includes(file.slice(0, -3))) continue;
          const path = join(home, 'jobs', jobId, 'qa', file.replace(/\.md$/, '.answer.md'));
          const stat = fs.lstatSync(path, { throwIfNoEntry: false });
          if (stat?.isFile()) answerAt = maxTime(answerAt, Math.floor(stat.mtimeMs));
        }
        return { asking: false, answerAt, ...(answerAt !== undefined && { delivered: true }) };
      }
    } catch { /* An unreadable Q&A directory is not evidence of delivery. */ }
  }
  return { asking, answerAt };
}

function ticketLand(
  home: string, item: TicketQueueItem, pass: HeaderPass, workers: ReadonlyMap<string, OwnerWorker>, cache: JobIndexCache,
) {
  if (!isFlowId(item.land)) return;
  try {
    // Read only the header; the recovery-aware land API can write to it.
    const land = pass.header<LandFlow>(`${item.land}.json`);
    // A legacy landed item can reference its receipt without retaining the source job ID.
    const matchingJob = land?.job === item.job || (item.landed === true && !item.job);
    if (land?.flow === item.land && matchingJob && typeof land.step === 'string' && land.step.trim() &&
        (land.landed_sha === undefined || (typeof land.landed_sha === 'string' && /^[\da-f]{7,64}$/i.test(land.landed_sha)))) {
      return { land, ...extractLandGateAndRepair(home, land, workers, cache, item.ticket) };
    }
  } catch { /* The ticket is still known, but its land record is not. */ }
}

function projectTicketItem(
  home: string,
  item: TicketQueueItem,
  decisions: readonly RunDecision[] | undefined,
  pass: HeaderPass,
  workers: ReadonlyMap<string, OwnerWorker>,
  cache: JobIndexCache,
  now: number,
): ExecutionRunTicket {
  const worker = item.job ? workers.get(item.job) : undefined;
  const execJob = jobTargetFor(home, worker, item.job);
  const jobRole = !item.role && item.job
    ? (worker?.role ?? (JOB_ID_RE.test(item.job) ? (() => {
      const read = cache.readJob<Job>(item.job);
      return read.status === 'ok' && read.value.job === item.job ? read.value.role : undefined;
    })() : undefined))
    : undefined;
  const ticketRole = item.role ?? TICKET_ROLES.find(role => role === jobRole);
  const heading = worker?.ticketTitle ?? worker?.briefTitle;
  const first = heading?.match(/^[^\s:]+/)?.[0];
  const title = first && (first === worker?.displayId || first === item.ticket) ? heading!.slice(first.length).replace(/^[:–—\s]+/, '') : heading;
  const itemChangedAt = parseTime(item.changed_at);
  // Keep the sealed land history even when the queue item itself has already settled.
  const landDetails = ticketLand(home, item, pass, workers, cache);
  const base = {
    ticket: item.ticket,
    role: ticketRole,
    ...(item.job ? { jobId: item.job } : {}),
    ...(title ? { title } : {}),
    ...(worker?.startedAt != null ? { since: worker.startedAt } : {}),
    ...(item.land ? { landFlow: item.land } : {}),
    ...(Array.isArray(item.blockers) ? { deps: item.blockers } : {}),
    ...(execJob ? { execJob } : {}),
    ...(landDetails?.repair ? { landRepair: landDetails.repair, landRepairs: landDetails.repairs } : {}),
  };

  if (item.failed) {
    const changedAt = parseTime(item.failed.at) ?? itemChangedAt ?? worker?.settledAt ?? worker?.startedAt ?? undefined;
    return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), ...(item.failed.reason ? { reason: item.failed.reason } : {}) };
  }
  if (item.landed === true) {
    const workLand = worker?.flow?.kind === 'land' && worker.flow.landedSha ? worker.flow : undefined;
    const changedAt = parseTime(item.landed_at) ?? itemChangedAt ?? parseTime(landDetails?.land.landed_at) ?? workLand?.landedAt ?? workLand?.updatedAt ?? worker?.settledAt ?? undefined;
    return { ...base, stage: 'landed', ...(changedAt !== undefined ? { changedAt } : {}) };
  }
  if (item.held) {
    const holdTag = holdTagOf(item.held);
    const changedAt = parseTime(item.held.at) ?? itemChangedAt ?? worker?.humanEndedAt ?? worker?.settledAt ?? worker?.startedAt ?? undefined;
    return { ...base, stage: 'held', ...(changedAt !== undefined ? { changedAt } : {}), ...(holdTag ? { holdTag } : {}), ...(item.held.reason ? { reason: item.held.reason } : {}) };
  }

  if (landDetails) {
    const { land, progress, gate } = landDetails;
    if (land.state === 'failed' || land.state === 'cancelled') {
      const changedAt = parseTime(land.updated_at) ?? parseTime(land.step_started_at) ?? parseTime(land.created_at) ?? worker?.settledAt ?? worker?.startedAt ?? undefined;
      const reason = land.state === 'cancelled' ? 'cancelled' : typeof land.error === 'string' ? land.error : undefined;
      return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), ...(gate ? { landGate: gate } : {}), ...(reason ? { reason } : {}) };
    }
    if (land.state === 'completed' || activeLand(land)) {
      if (land.landed_sha || land.landed_at) {
        const changedAt = parseTime(land.landed_at) ?? parseTime(land.updated_at) ?? parseTime(land.step_started_at) ?? worker?.settledAt ?? worker?.startedAt ?? undefined;
        return { ...base, stage: 'landed', ...(changedAt !== undefined ? { changedAt } : {}) };
      }
      if (land.publish_pending) {
        const changedAt = parseTime(land.updated_at) ?? parseTime(land.step_started_at) ?? parseTime(land.created_at) ?? undefined;
        return { ...base, stage: 'land-gate', landingUnknown: true, ...(changedAt !== undefined ? { changedAt } : {}) };
      }
      if (land.state === 'completed') {
        const changedAt = parseTime(land.updated_at) ?? worker?.settledAt ?? worker?.startedAt ?? undefined;
        return { ...base, stage: 'settled', ...(changedAt !== undefined ? { changedAt } : {}) };
      }
      const since = parseTime(land.step_started_at) ?? parseTime(land.created_at) ?? undefined;
      const changedAt = since ?? parseTime(land.updated_at) ?? undefined;
      return { ...base, stage: 'land-gate', landStep: land.step, landProgress: progress,
        ...(gate ? { landGate: gate } : {}), since, ...(changedAt !== undefined ? { changedAt } : {}) };
    }
  }
  if (item.land) return { ...base, stage: 'land-gate', landingUnknown: true };
  if (!worker?.landingUnknown && worker?.flow?.kind === 'land') {
    const changedAt = worker.flow.updatedAt ?? worker.settledAt ?? worker.startedAt ?? undefined;
    if (worker.flow.state === 'failed') return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), ...(worker.flow.error ? { reason: worker.flow.error } : {}) };
    if (worker.flow.state === 'cancelled') return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), reason: 'cancelled' };
    if (worker.flow.landedSha) {
      const landedAt = worker.flow.landedAt ?? worker.flow.updatedAt ?? worker.settledAt ?? undefined;
      return { ...base, stage: 'landed', ...(landedAt !== undefined ? { changedAt: landedAt } : {}) };
    }
    if (worker.flow.state === 'completed') return { ...base, stage: 'settled', ...(changedAt !== undefined ? { changedAt } : {}) };
    return { ...base, stage: 'land-gate', ...(worker.flow.step ? { landStep: worker.flow.step } : {}), ...(changedAt !== undefined ? { changedAt } : {}) };
  }

  if (item.job) {
    if (worker) {
      if (worker.state === 'failed' || worker.state === 'stopped' || worker.state === 'error' || worker.work?.failed) {
        const changedAt = worker.settledAt ?? worker.humanEndedAt ?? worker.startedAt ?? undefined;
        return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), ...(worker.work?.reason ? { reason: worker.work.reason } : {}) };
      }
      if (worker.settledAt !== null) {
        const changedAt = maxTime(worker.settledAt, itemChangedAt);
        return { ...base, stage: 'settled', ...(changedAt !== undefined ? { changedAt } : {}), ...(worker.landingUnknown ? { landingUnknown: true } : {}) };
      }
      if (worker.state === 'queued') return { ...base, stage: 'queued', ...(worker.startedAt != null ? { changedAt: worker.startedAt } : {}) };
      const status = cache.readStatus<{ state?: string }>(item.job);
      const statusState = status.status === 'ok' ? status.value.state : undefined;
      const { asking, delivered, answerAt } = workerQuestion(home, cache, item.job, { ticket: item.ticket, answeredAt: item.answered_at }, decisions, statusState, worker);
      const changedAt = asking ? (worker.humanEndedAt ?? worker.startedAt ?? undefined)
        : delivered ? answerAt : maxTime(worker.startedAt, itemChangedAt, answerAt);
      return { ...base, stage: 'worker', ...(asking ? { asking: true } : {}),
        ...(changedAt !== undefined ? { changedAt } : {}),
        ...(!delivered && workState(worker, now) === 'stalled' ? { stalled: true } : {}) };
    }
    const { status: v, row } = observedJob(cache, item.job);
    const statusState = row.state ?? undefined;
    if (row.display_state === 'failed' || row.display_state === 'stopped') {
      const error = typeof v?.error === 'string' ? v.error : undefined;
      const changedAt = parseTime(v?.ended_at) ?? parseTime(v?.settled_at) ?? itemChangedAt ?? parseTime(v?.started_at) ?? undefined;
      return { ...base, stage: 'failed', ...(changedAt !== undefined ? { changedAt } : {}), ...(error ? { reason: error } : {}) };
    }
    if (row.display_state === 'done') {
      const changedAt = parseTime(v?.settled_at) ?? parseTime(v?.ended_at) ?? itemChangedAt ?? parseTime(v?.started_at) ?? undefined;
      return { ...base, stage: 'settled', ...(changedAt !== undefined ? { changedAt } : {}) };
    }
    if (row.display_state === 'queued') return { ...base, stage: 'queued' };
    const { asking, delivered, answerAt } = workerQuestion(home, cache, item.job, { ticket: item.ticket, answeredAt: item.answered_at }, decisions, statusState);
    const changedAt = asking ? (parseTime(v?.started_at) ?? itemChangedAt ?? undefined)
      : delivered ? answerAt : maxTime(parseTime(v?.started_at), itemChangedAt, answerAt);
    return { ...base, stage: 'worker', ...(asking ? { asking: true } : {}), ...(changedAt !== undefined ? { changedAt } : {}), ...(!statusState ? { statusUnknown: true } : {}) };
  }

  return { ...base, stage: 'queued', ...(itemChangedAt !== null ? { changedAt: itemChangedAt } : {}) };
}

function projectTickets(
  home: string,
  q: TicketQueue,
  pass: HeaderPass,
  workers: ReadonlyMap<string, OwnerWorker>,
  cache: JobIndexCache,
  now: number,
  open: boolean,
): ExecutionRunTicket[] {
  const out: ExecutionRunTicket[] = [];
  const seen = new Set<string>();
  for (const item of q.tickets ?? []) {
    if (!item?.ticket) continue;
    seen.add(item.ticket);
    out.push(projectTicketItem(home, item, q.decisions, pass, workers, cache, now));
  }
  if (open) {
    const blockedIds = new Set(q.blocked?.map(entry => entry?.ticket));
    for (const entry of q.future ?? []) {
      if (!entry?.ticket || seen.has(entry.ticket)) continue;
      seen.add(entry.ticket);
      out.push({ ticket: entry.ticket, title: entry.title, role: entry.role,
        stage: blockedIds.has(entry.ticket) ? 'blocked' : 'queued',
        // An omitted waiting_on in a future receipt means there are no unresolved blockers.
        deps: entry.blockers, blockers: entry.waiting_on ?? [] });
    }
  }
  for (const entry of q.queued ?? []) {
    if (!entry?.ticket || seen.has(entry.ticket)) continue;
    seen.add(entry.ticket);
    out.push({ ticket: entry.ticket, stage: 'queued', ...(entry.blockers?.length ? { blockers: entry.blockers } : {}) });
  }
  for (const entry of q.blocked ?? []) {
    if (!entry?.ticket || seen.has(entry.ticket)) continue;
    seen.add(entry.ticket);
    out.push({ ticket: entry.ticket, stage: 'blocked', ...(entry.blockers?.length ? { blockers: entry.blockers } : {}) });
  }
  return out;
}

/** Normalize for joins without changing the original IDs displayed by a legacy run. */
function queueTicketKey(ticket: string, feature?: string): string {
  const token = ticket.trim();
  const number = /^#?(\d+)$/.exec(token)?.[1];
  if (number) return feature ? `${feature.toLowerCase()}/${Number(number)}` : String(Number(number));
  const qualified = /^([\w.-]+)\/(\d+)$/.exec(token);
  return qualified ? `${qualified[1].toLowerCase()}/${Number(qualified[2])}` : targetKey(token);
}

function withTicketFacts(tickets: ExecutionRunTicket[], feature: string | undefined, lookup: ReturnType<typeof scanTicketStore>['lookup']) {
  const landed = new Set(tickets.filter(({ stage }) => stage === 'landed').map(({ ticket }) => queueTicketKey(ticket, feature)));
  return tickets.map((t) => {
    const fact = lookup(t.ticket, feature);
    if (!fact) return t;
    // Admitted items keep the edges recorded by their run; queued items have no admission record yet.
    const deps = t.deps ?? fact.blockers;
    const owner = t.ticket.includes('/') ? t.ticket.split('/')[0] : feature;
    const blockers = t.blockers ?? (t.stage === 'queued' || t.stage === 'blocked'
      ? deps?.filter((ref) => {
        const key = queueTicketKey(ref, owner), state = lookup(key)?.state;
        return !landed.has(key) && state !== 'done' && state !== 'dropped';
      }) : undefined);
    return { ...t, title: fact.title, ...(deps !== undefined ? { deps } : {}), ...(blockers?.length ? { blockers } : {}) };
  });
}

// Level the recorded edges only. Unknown/outside dependencies stay on their nodes;
// a damaged cycle has one unresolved wave rather than preventing the other waves.
function dependencyWaves<T>(nodes: readonly T[], key: (node: T) => string, needs: (node: T) => readonly string[]): T[][] {
  const pending = new Set(nodes.map(key)), waves: T[][] = [];
  let rest = [...nodes];
  while (rest.length) {
    const wave = rest.filter((node) => !needs(node).some((id) => pending.has(id)));
    if (!wave.length) { waves.push(rest); break; }
    waves.push(wave);
    for (const node of wave) pending.delete(key(node));
    rest = rest.filter((node) => pending.has(key(node)));
  }
  return waves;
}

function ticketToMetroState(ticket: ExecutionRunTicket): MetroStationState {
  switch (ticket.stage) {
    case 'landed': return 'done';
    case 'failed': return 'failed';
    case 'held': return 'held';
    case 'queued':
    case 'blocked': return 'waiting';
    case 'settled': return ticket.landingUnknown ? 'unknown' : 'done';
    case 'land-gate':
      if (ticket.landingUnknown) return 'unknown';
      if (ticket.landProgress?.kind === 'lease') return 'lease';
      if (ticket.landGate?.state === 'failed' && !ticket.landRepair) return 'failed';
      return 'working';
    case 'worker':
      if (ticket.statusUnknown) return 'unknown';
      if (ticket.asking) return 'asking';
      if (ticket.stalled) return 'stalled';
      return 'working';
  }
}

function buildQueueMetro(
  home: string,
  q: TicketQueue,
  tickets: readonly ExecutionRunTicket[],
  steps: readonly ExecutionRunStep[],
  reviewer: ExecutionRunSeat | undefined,
  lead: ExecutionRunSeat | undefined,
  workers: ReadonlyMap<string, OwnerWorker>,
): MetroFlow {
  const byId = new Set(tickets.map((t) => t.ticket));
  const normToId = new Map<string, string>();
  const bareToId = new Map<string, string>();
  for (const id of byId) {
    normToId.set(queueTicketKey(id, q.feature), id);
    if (/^#?\d+$/.test(id.trim())) bareToId.set(queueTicketKey(id), id);
  }
  const resolveRef = (ownerTicket: string, ref: string): string => {
    const trimmed = ref.trim();
    if (byId.has(trimmed)) return trimmed;
    const feature = ownerTicket.includes('/') ? ownerTicket.split('/')[0] : q.feature;
    const bare = bareToId.get(queueTicketKey(trimmed));
    return (/^\d+$/.test(trimmed) ? bare : undefined) ?? normToId.get(queueTicketKey(trimmed, feature)) ?? bare ?? trimmed;
  };

  const admitted = (q.tickets ?? []).filter((item) => item?.ticket);
  const waveFallback = admitted.length > 0 && !admitted.some((t) => Array.isArray(t.blockers));

  const edges: MetroEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: string, to: string) => {
    if (from === to || !byId.has(from) || !byId.has(to)) return;
    const key = `${from}\0${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to });
  };
  const stationBlockers = new Map<string, string[]>();
  const recordBlockers = (t: ExecutionRunTicket) => {
    const raw = Array.isArray(t.deps) ? t.deps : (t.blockers ?? []);
    const resolved = [...new Set(raw.map((r) => resolveRef(t.ticket, r)).filter((r) => r && r !== t.ticket))];
    if (resolved.length) stationBlockers.set(t.ticket, resolved);
    return resolved;
  };

  const first = tickets.findIndex((ticket) => ticket.stage !== 'landed');
  const prefix = first < 0 ? tickets : tickets.slice(0, first);
  const lastPrefix = prefix.at(-1)?.ticket;
  if (!waveFallback) {
    for (const t of tickets) {
      for (const dep of recordBlockers(t)) addEdge(dep, t.ticket);
      // Mixed resumed run: a legacy resumed item without `deps` still chains after settled prefix.
      if (!Array.isArray(t.deps) && !t.blockers?.length && lastPrefix && lastPrefix !== t.ticket &&
          !prefix.some((p) => p.ticket === t.ticket)) {
        addEdge(lastPrefix, t.ticket);
      }
    }
  } else {
    const current: ExecutionRunTicket[] = [], blocked: ExecutionRunTicket[] = [];
    for (const t of tickets.slice(prefix.length)) {
      (t.stage === 'blocked' || (t.stage === 'queued' && t.blockers?.length) ? blocked : current).push(t);
    }
    const legacyOrder = dependencyWaves(blocked, ({ ticket }) => queueTicketKey(ticket, q.feature),
      ({ ticket, blockers }) => (blockers ?? []).map((ref) => queueTicketKey(ref, ticket.includes('/') ? ticket.split('/')[0] : q.feature)));
    for (let i = 1; i < prefix.length; i++) addEdge(prefix[i - 1].ticket, prefix[i].ticket);
    for (const t of current) {
      if (Array.isArray(t.deps)) {
        for (const dep of recordBlockers(t)) addEdge(dep, t.ticket);
      } else if (lastPrefix) addEdge(lastPrefix, t.ticket);
    }
    for (const t of legacyOrder.flat()) {
      const inQueue = recordBlockers(t).filter((r) => byId.has(r));
      if (inQueue.length || Array.isArray(t.deps)) {
        for (const dep of inQueue) addEdge(dep, t.ticket);
      } else if (current.length) {
        for (const cur of current) addEdge(cur.ticket, t.ticket);
      } else if (lastPrefix) {
        addEdge(lastPrefix, t.ticket);
      }
    }
  }

  const stations: MetroStation[] = tickets.map((t) => {
    const blockers = stationBlockers.get(t.ticket);
    return {
      id: t.ticket,
      ticket: t,
      kind: 'worker',
      state: ticketToMetroState(t),
      ...(t.changedAt !== undefined ? { changedAt: t.changedAt } : {}),
      ...(t.title ? { title: t.title } : {}),
      ...(t.role ? { role: t.role } : {}),
      ...(blockers?.length ? { blockers } : {}),
      ...(t.landGate ? { gate: t.landGate } : {}),
      ...(t.landRepair ? { repair: t.landRepair } : {}),
      ...(t.landRepairs?.length ? { repairs: t.landRepairs } : {}),
      ...(t.holdTag ? { holdTag: t.holdTag } : {}),
      ...(t.reason ? { reason: t.reason } : {}),
      ...(t.jobId ? { jobId: t.jobId } : {}),
      ...(t.execJob ? { execJob: t.execJob } : {}),
    };
  });

  const hasOut = new Set(edges.map((e) => e.from));
  const sinks = tickets.filter((t) => !hasOut.has(t.ticket)).map((t) => t.ticket);
  const reviewStep = steps.find((s) => s.key === 'review');
  const acceptStep = steps.find((s) => s.key === 'accept');
  const acceptSeat: 'lead' | 'main' = q.handback_to === 'main' ? 'main' : 'lead';
  const acceptStarted = Boolean(lead) || (acceptStep?.state !== undefined && acceptStep.state !== 'waiting');
  const latestAcceptDecision = acceptStarted
    ? (q.decisions ?? []).filter((d) => d.kind === 'accept' && d.step === 'accept').at(-1)
    : undefined;
  const latestAcceptDecisionAt = latestAcceptDecision ? parseTime(latestAcceptDecision.at) ?? undefined : undefined;
  const settledAcceptJobId = !lead && acceptSeat === 'lead' &&
    (acceptStep?.state === 'done' || acceptStep?.state === 'failed') &&
    latestAcceptDecision && latestAcceptDecision.decision !== 'repair' && JOB_ID_RE.test(latestAcceptDecision.job)
    ? latestAcceptDecision.job : undefined;
  const acceptJobId = lead?.jobId ?? settledAcceptJobId;
  const acceptExecJob = lead?.execJob ?? (settledAcceptJobId ? jobTargetFor(home, workers.get(settledAcceptJobId), settledAcceptJobId) : undefined);

  stations.push({
    id: 'review',
    kind: 'review',
    role: 'reviewer',
    state: stepToMetroState(reviewer?.state ?? reviewStep?.state ?? 'waiting'),
    ...(maxTime(reviewer?.changedAt, reviewStep?.changedAt) !== undefined
      ? { changedAt: maxTime(reviewer?.changedAt, reviewStep?.changedAt) } : {}),
    ...(sinks.length ? { blockers: sinks } : {}),
    ...(reviewer?.jobId ? { jobId: reviewer.jobId } : {}),
    ...(reviewer?.execJob ? { execJob: reviewer.execJob } : {}),
  });
  for (const sink of sinks) edges.push({ from: sink, to: 'review' });

  const acceptChangedAt = maxTime(lead?.changedAt, acceptStep?.changedAt, latestAcceptDecisionAt);
  stations.push({
    id: 'accept',
    kind: 'accept',
    ...(acceptSeat === 'lead' ? { role: 'lead' } : {}),
    label: acceptSeat,
    state: stepToMetroState(lead?.state ?? acceptStep?.state ?? 'waiting'),
    ...(acceptChangedAt !== undefined ? { changedAt: acceptChangedAt } : {}),
    blockers: ['review'],
    ...(acceptJobId ? { jobId: acceptJobId } : {}),
    ...(acceptExecJob ? { execJob: acceptExecJob } : {}),
  });
  edges.push({ from: 'review', to: 'accept' });

  const lastChangedId = lastChangedStationId(stations);
  return {
    stations,
    edges,
    ...(lastChangedId !== undefined ? { lastChangedId } : {}),
    ...(waveFallback ? { waveFallback: true } : {}),
  };
}

const cursorState = (cursor?: Cursor): RunStepState => cursor && cursor.state !== 'ready' && STEP_STATES.has(cursor.state) ? cursor.state : 'waiting';
const workerTitle = (worker?: OwnerWorker) => worker?.ticketTitle ?? worker?.briefTitle;
export function scanExecutionFlows(home: string) {
  const pass = scan(home);
  let complete = true;
  const incomplete = () => { complete = false; return null; };
  return {
    ...pass, get complete() { return complete; }, incomplete,
    header<T>(file: string): T | null {
      try {
        const value = pass.header<Record<string, unknown>>(file), id = file.slice(0, -5);
        if (value === null && !fs.lstatSync(join(home, 'flows', file), { throwIfNoEntry: false })) return null;
        if (!value || typeof value !== 'object' || Array.isArray(value) || (!file.includes('/') &&
            (value.flow !== id || typeof value.state !== 'string' ||
             (isTicketQueueId(id) && !TICKET_QUEUE_STATES.includes(value.state as TicketQueue['state']))))) throw new TypeError('Invalid workflow receipt');
        return value as T;
      } catch (error) { incomplete(); throw error; }
    },
  };
}

type ExecutionFlowPass = ReturnType<typeof scanExecutionFlows>;
function sidecarList<T>(pass: ExecutionFlowPass, file: string, key: string, valid: (item: T) => boolean): T[] | null | undefined {
  try {
    const data = pass.header<Record<string, unknown>>(file);
    if (!data) return undefined; // Old receipts can lack sidecars; that is not a read failure.
    const list = data[key];
    return Array.isArray(list) && list.every((item) => item && typeof item === 'object' && valid(item)) ? list : pass.incomplete();
  } catch { return null; }
}

function projectComposedHandback(
  raw: (Run['handback'] & { request_id?: string; ask?: string; question?: string }) | undefined,
): TicketHandback | undefined {
  if (!raw || typeof raw.step !== 'string' || !raw.step || !Array.isArray(raw.choices)) return undefined;
  const choices = raw.choices.filter((c): c is string => typeof c === 'string' && c.length > 0);
  const question = typeof raw.ask === 'string' && raw.ask.trim()
    ? raw.ask.trim()
    : typeof raw.question === 'string' && raw.question.trim()
      ? raw.question.trim()
      : undefined;
  const request_id = typeof raw.request_id === 'string' && raw.request_id ? raw.request_id : undefined;
  return {
    step: raw.step,
    choices,
    ...(question ? { question } : {}),
    ...(request_id ? { request_id } : {}),
  };
}

function readFixedExecutionRun(
  home: string, id: string, pass: ExecutionFlowPass, root: string, workers: ReadonlyMap<string, OwnerWorker>, cache: JobIndexCache, now: number,
): ExecutionRun | undefined {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) return;
  const file = `${id}.json`;
  const getJob = (jobId: string): Job | undefined => {
    const read = cache.readJob<Job>(jobId);
    return read.status === 'ok' && read.value.job === jobId ? read.value : undefined;
  };
  const visible = (scope: Omit<RunScope, 'pane'>, cwd?: string) =>
    runVisible({ pane: '', project_root: scope.project_root ?? cwd }, null, root);
  const endedTime = (updated: number | null = null) => Math.min(updated ?? Infinity, fs.statSync(join(home, 'flows', file)).mtimeMs);
  const recent = (end: number) => end >= now - ENDED_MS && end <= now;
  const base = { flow: id, unattended: false, steps: [], tickets: [], todo: [], decisions: [], reviews: [], heldCount: 0, repairRounds: 0 };
  const jobStation = (id: string, kind: MetroStationKind, jobId: string | undefined, fallback: RunStepState,
    fields: Partial<MetroStation> = {}): MetroStation => {
    const worker = jobId ? workers.get(jobId) : undefined;
    const info = jobId ? workerStatusInfo(cache, jobId, fallback, worker) : { state: fallback };
    const state = fields.state ?? stepToMetroState(info.state);
    return { id, kind, jobId, execJob: jobTargetFor(home, worker, jobId), ...fields, state,
      changedAt: info.changedAt ?? (state !== 'waiting' ? fields.changedAt : undefined) };
  };
  if (isBatchId(file.slice(0, -5))) {
    const b = pass.header<Batch>(file);
    if (b?.flow === id && b.scale && b.totals && visible(b, b.cwd) &&
        ['working', 'paused', 'stopped', 'completed'].includes(b.state)) {
      if (![b.scale.count, b.totals.done, b.totals.running, b.totals.waiting, b.totals.failed].every(Number.isFinite)) throw new TypeError('Invalid batch totals');
      const open = batchActive(b) || b.state === 'paused', end = open ? undefined : endedTime();
      if (end !== undefined && !recent(end)) return;
      const index = sidecarList<ItemResult>(pass, `${id}/index.json`, 'items', (item) => STEP_STATES.has(item.state));
      const items = index ?? [];
      const pilots = items.filter((item) => item.pilot);
      const done = pilots.filter((item) => item.state === 'done').length;
      const pilotState: RunStepState = done === pilots.length ? 'done' : pilots.some((item) => item.state === 'failed') ? 'failed'
        : pilots.some((item) => item.state === 'running') ? 'running' : pilots.some((item) => item.state === 'waiting') ? 'waiting' : 'cancelled';
      const batch = { flow: id, role: b.scale.role, count: b.scale.count, state: b.state, reason: b.reason, totals: b.totals,
        slots: b.scale.max_parallel };
      const result = end === undefined ? undefined : b.state === 'stopped' ? 'stopped' : b.totals.failed > 0 ? 'failed' : 'done';
      const createdAt = parseTime(b.created_at);
      const batchUpdated = parseTime(b.updated_at);
      let metro: MetroFlow | undefined;
      if (open) {
        const itemWorkerAt = (subset: readonly ItemResult[]) => subset.reduce<number | undefined>((best, it) => {
          const w = it.job ? workers.get(it.job) : undefined;
          return maxTime(best, w?.settledAt, w?.humanEndedAt, w?.startedAt);
        }, undefined);
        const stations: MetroStation[] = [];
        const edges: MetroEdge[] = [];
        const hasPilot = Boolean(index && pilots.length > 0);
        const tail = items.filter((it) => !it.pilot);
        const totalNonWaiting = b.totals.done + b.totals.running + b.totals.failed + (b.totals.cancelled ?? 0);
        const pilotNonWaiting = pilots.filter((it) => it.state !== 'waiting').length;
        const poolChangedAt = parseTime(b.pool_changed_at);
        const tailHasActivity = hasPilot
          ? (poolChangedAt !== null || tail.some((it) => it.state !== 'waiting') || totalNonWaiting > pilotNonWaiting)
          : (poolChangedAt !== null || totalNonWaiting > 0);
        if (hasPilot) {
          // Resume retains item.stall to avoid pausing on the same observation again.
          const stalled = b.state === 'paused' ? pilots.find((item) => item.state === 'running' && item.stall &&
            b.reason === `pilot ${item.item} (${item.job}) stalled: ${item.stall.slice(0, 300)}`) : undefined;
          const pilotAt = maxTime(parseTime(b.pilot_changed_at), itemWorkerAt(pilots))
            ?? (pilotState !== 'waiting' ? ((!tailHasActivity ? batchUpdated : null) ?? createdAt ?? undefined) : undefined);
          stations.push({
            id: 'pilot',
            kind: 'worker',
            state: stalled ? 'stalled' : stepToMetroState(pilotState),
            ...(stalled ? { reason: stalled.stall } : {}),
            label: `${done}/${pilots.length}`,
            role: b.scale.role,
            ...(pilotAt !== undefined ? { changedAt: pilotAt } : {}),
          });
          edges.push({ from: 'pilot', to: 'pool' });
        }
        const poolCounts: MetroPoolCounts = {
          ...(b.totals.done ? { done: b.totals.done } : {}),
          ...(b.totals.running ? { working: b.totals.running } : {}),
          ...(b.totals.failed ? { failed: b.totals.failed } : {}),
          ...(b.totals.waiting ? { waiting: b.totals.waiting } : {}),
          ...(b.totals.cancelled ? { stopped: b.totals.cancelled } : {}),
        };
        const poolState: MetroStationState = index === null ? 'unknown'
          : b.totals.running ? 'working' : b.totals.waiting ? 'waiting' : b.totals.failed ? 'failed' : b.totals.cancelled ? 'stopped' : 'done';
        const poolWorkerAt = itemWorkerAt(hasPilot ? tail : items);
        const poolAt = poolChangedAt !== null
          ? maxTime(poolChangedAt, poolWorkerAt)
          : tailHasActivity
            ? maxTime(poolWorkerAt, batchUpdated, createdAt)
            : undefined;
        stations.push({
          id: 'pool',
          kind: 'pool',
          state: poolState,
          role: b.scale.role,
          ...(index !== null ? { pool: poolCounts } : {}),
          count: b.scale.count,
          ...(stations.length ? { blockers: ['pilot'] } : {}),
          ...(poolAt !== undefined ? { changedAt: poolAt } : {}),
          ...(b.reason ? { reason: b.reason } : {}),
        });
        stations.push({ id: 'summary', kind: 'summary', state: index === null ? 'unknown' : 'waiting', blockers: ['pool'] });
        edges.push({ from: 'pool', to: 'summary' });
        const lastChangedId = lastChangedStationId(stations);
        metro = { stations, edges, ...(lastChangedId !== undefined ? { lastChangedId } : {}) };
      }
      return { ...base, kind: 'batch', label: `${b.scale.role} ×${b.scale.count}`, batch, reason: b.reason,
        state: open && b.state === 'stopped' ? 'working' : b.state, result, createdAt, updatedAt: end ?? batchUpdated ?? null, endedAt: end,
        ...(metro ? { metro } : {}),
        jobIds: items.flatMap((item) => [item.job, ...item.previous?.map((a) => a.job) ?? []]).filter((job): job is string => !!job) };
    }
    if (b && (!b.scale || !b.totals || !Object.hasOwn(STATE_RANK, b.state))) pass.incomplete();
    return;
  }
  if (isFlowId(file.slice(0, -5))) {
    const land = pass.header<LandFlow>(file);
    if (land && typeof land.step !== 'string') pass.incomplete();
    if (land?.flow !== id || land.ticket_queue || !land.wt?.main_root || !visible({}, land.wt.main_root) || !activeLand(land) || typeof land.step !== 'string') return;
    const { progress, gate: metroGate, repair: metroRepair, repairs: metroRepairs } = extractLandGateAndRepair(home, land, workers, cache, 'gate');
    const waiting = progress?.kind === 'lease';
    const picking = land.step === 'prepare' || land.step === 'create integration' || land.step === 'cherry-pick';
    const publishing = isPublishingLandStep(land.step);
    const published = Boolean(land.landed_sha || land.landed_at || publishing);
    const gateTiming = land.timings?.filter((timing) => /^gate\[/.test(timing.step)).at(-1);
    const gate = progress?.kind === 'gate' ? progress : gateTiming ? landProgress({ ...land, step: gateTiming.step, step_started_at: undefined }) : undefined;
    const pickTiming = land.timings?.filter((timing) => timing.step === 'cherry-pick').at(-1);
    const integrationTiming = land.timings?.filter((timing) => timing.step === 'create integration').at(-1);
    const pastPrepare = progress?.kind === 'gate' || progress?.kind === 'repair' || publishing || Boolean(land.landed_sha) || Boolean(gateTiming);
    const pickState: RunStepState = picking
      ? 'running'
      : pickTiming
        ? (pickTiming.ok ? 'done' : 'failed')
        : pastPrepare
          ? (integrationTiming?.ok === false ? 'failed' : 'done')
          : 'waiting';
    const gateState: RunStepState = progress?.kind === 'gate' ? 'running'
      : gateTiming?.ok === false ? 'failed' : gateTiming?.ok && gate?.index === gate?.total ? 'done' : 'waiting';
    const job = workers.get(land.job);
    const sourceRole = job?.role ?? (JOB_ID_RE.test(land.job) ? getJob(land.job)?.role : undefined);
    const source = { jobId: land.job, ...(sourceRole ? { role: sourceRole } : {}), execJob: jobTargetFor(home, job, land.job) };
    const current = progress?.kind === 'repair' && metroRepair?.jobId
      ? { jobId: metroRepair.jobId, execJob: metroRepair.execJob } : source;
    const createdAt = parseTime(land.created_at);
    const updatedAt = parseTime(land.updated_at);
    const stepStarted = parseTime(land.step_started_at);
    const landedAt = parseTime(land.landed_at);
    const pickChangedAt = picking
      ? (stepStarted ?? createdAt ?? undefined)
      : pickState !== 'waiting' ? (createdAt ?? undefined) : undefined;
    const gateChangedAt = progress?.kind === 'gate'
      ? (stepStarted ?? updatedAt ?? createdAt ?? undefined)
      : gateState === 'failed' || gateState === 'done' ? (updatedAt ?? stepStarted ?? createdAt ?? undefined) : undefined;
    const leaseChangedAt = waiting ? (stepStarted ?? updatedAt ?? createdAt ?? undefined) : undefined;
    const mergeChangedAt = land.landed_sha ? (landedAt ?? updatedAt ?? undefined) : publishing ? (stepStarted ?? updatedAt ?? undefined) : undefined;
    const pickStation: MetroStation = {
      id: 'pick', kind: 'worker', state: stepToMetroState(pickState),
      ...(pickChangedAt !== undefined ? { changedAt: pickChangedAt } : {}), ...(picking ? source : {}),
    };
    const leaseStation: MetroStation | undefined = waiting ? {
      id: 'lease', kind: 'worker', state: 'lease',
      ...(leaseChangedAt !== undefined ? { changedAt: leaseChangedAt } : {}), ...source,
    } : undefined;
    const gateStation: MetroStation = {
      id: 'gate', kind: 'worker',
      state: stepToMetroState(gateState),
      ...(gateChangedAt !== undefined ? { changedAt: gateChangedAt } : {}),
      ...(metroGate ? { gate: metroGate } : {}),
      ...(metroRepair ? { repair: metroRepair } : {}),
      ...(metroRepairs?.length ? { repairs: metroRepairs } : {}),
      ...(progress?.kind === 'gate' ? source : {}),
      ...(land.error && gateState === 'failed' ? { reason: land.error } : {}),
    };
    const mergeStation: MetroStation = {
      id: 'merge', kind: 'worker', state: land.landed_sha ? 'done' : publishing ? 'working' : 'waiting',
      ...(mergeChangedAt !== undefined ? { changedAt: mergeChangedAt } : {}), ...(publishing ? source : {}),
    };
    const orderedLand: MetroStation[] = leaseStation
      ? (pickState === 'waiting' ? [leaseStation, pickStation, gateStation, mergeStation] : [pickStation, leaseStation, gateStation, mergeStation])
      : [pickStation, gateStation, mergeStation];
    const landStations: MetroStation[] = orderedLand.map((s, idx) => idx === 0 ? s : { ...s, blockers: [orderedLand[idx - 1].id] });
    const landEdges: MetroEdge[] = landStations.slice(1).map((s, idx) => ({ from: landStations[idx].id, to: s.id }));
    const landLastChanged = lastChangedStationId(landStations);
    return { ...base, kind: 'land', label: workerTitle(job) ?? land.job.slice(0, 8), state: 'working',
      ...(!published ? { landActivity: { progress, ...current } } : {}),
      metro: { stations: landStations, edges: landEdges, ...(landLastChanged !== undefined ? { lastChangedId: landLastChanged } : {}) },
      // Keep a settled source job's own recent outcome after the land flow closes.
      jobIds: [land.job, ...land.repairs?.flatMap(({ job }) => job ? [job] : []) ?? []],
      createdAt, updatedAt, reason: land.error };
  }
  const run = pass.header<Run & RunScope & { template?: string; cwd?: string; created_at?: string | number; updated_at?: string | number;
    job?: string; handback?: Run['handback'] & { request_id?: string; ask?: string; question?: string; refs?: string[] } }>(file);
  if (!run || run.state === 'proposed') return;
  if (!Object.hasOwn(STATE_RANK, run.state)) throw new TypeError('Invalid workflow state');
  const owner = JOB_ID_RE.test(id) ? getJob(id) : undefined;
  if (!visible({ project_root: run.project_root ?? owner?.project_root ?? owner?.worktree?.main_root }, run.cwd ?? owner?.cwd)) return;
  const open = run.state === 'working' || run.state === 'paused';
  const updatedAt = parseTime(run.updated_at);
  const createdAt = parseTime(run.created_at) ?? parseTime(owner?.created_at);
  const handback = projectComposedHandback(run.handback);
  const common = { ...base, state: run.state, createdAt, updatedAt, reason: run.reason, ...(handback ? { handback } : {}) };
  const parent = workers.get(id);
  if (JOB_ID_RE.test(id) && run.template === 'council') {
    const end = open ? undefined : endedTime(updatedAt ?? parent?.settledAt);
    if (end !== undefined && !recent(end)) return;
    const members = owner?.council_members ?? [];
    const result = end === undefined ? undefined : run.state === 'completed' ? 'done' : run.state === 'failed' ? 'failed' : 'stopped';
    const council: ExecutionRun = { ...common, kind: 'council', label: workerTitle(parent) ?? id.slice(0, 8), endedAt: end, result,
      jobIds: [id, ...members.map((m) => m.job), owner?.synthesis_job].filter((job): job is string => !!job) };
    if (!open) return council;
    const memberStations = members.map((m, i) => jobStation(`member-${i}`, 'worker', m.job, 'waiting', {
      label: m.preset, role: 'oracle', ...(m.failure ? { state: 'failed', reason: m.failure, changedAt: updatedAt ?? createdAt ?? undefined } : {}),
    }));
    const synthesis = jobStation('synthesis', 'synth', owner?.synthesis_job, 'waiting', {
      role: 'lead', label: owner?.synthesizer, blockers: memberStations.map((m) => m.id),
      changedAt: parseTime(run.steps?.council?.changed_at) ?? undefined,
    });
    const stations = [...memberStations, synthesis];
    const edges = memberStations.map((m) => ({ from: m.id, to: synthesis.id }));
    return { ...council, metro: { stations, edges, lastChangedId: lastChangedStationId(stations) } };
  }
  if (!open) return;
  if (JOB_ID_RE.test(id) && run.template === 'prewalk') {
    const hasKind = ({ kind }: { kind: string }) => typeof kind === 'string' && kind.length > 0;
    const specs = sidecarList<PrewalkInputs['scouts'][number]>(pass, `${id}/manifest.json`, 'scouts', hasKind);
    const outcomes = sidecarList<ScoutOutcome>(pass, `${id}/index.json`, 'scouts', hasKind);
    const scouts = new Map<string, string>();
    for (const [jobId, worker] of workers) if (worker.parentJobId === `thin-job:${id}`) {
      const job = getJob(jobId);
      if (job?.prewalk_kind) scouts.set(job.prewalk_kind, jobId);
    }
    const kinds = outcomes?.map(({ kind }) => kind) ?? (specs?.length ? specs.map(({ kind }) => kind) : [...scouts.keys()]);
    const scoutsStepAt = parseTime(run.steps?.scouts?.changed_at) ?? undefined;
    const unknown = outcomes === null || (!outcomes && specs === null);
    const scoutStations = kinds.map((kind, i) => {
      const outcome = outcomes?.[i];
      const station = jobStation(kind, 'worker', outcome?.id ?? scouts.get(kind), outcome ? 'done' : 'waiting', {
        label: kind, role: 'sonic', changedAt: scoutsStepAt ?? updatedAt ?? createdAt ?? undefined,
        ...(outcome?.failure ? { state: 'failed', reason: outcome.failure } : {}),
      });
      return unknown && station.state === 'waiting' ? { ...station, state: 'unknown' as const } : station;
    });
    if (!scoutStations.length) scoutStations.push({ id: 'scouts', kind: 'worker', role: 'sonic',
      state: unknown ? 'unknown' : stepToMetroState(cursorState(run.steps?.scouts)), changedAt: scoutsStepAt });
    const target = jobStation('target', 'worker', id, cursorState(run.steps?.target), {
      role: parent?.role ?? owner?.role ?? undefined, title: workerTitle(parent), blockers: scoutStations.map((s) => s.id),
      changedAt: parseTime(run.steps?.target?.changed_at) ?? undefined,
    });
    const stations = [...scoutStations, target];
    const edges = scoutStations.map((s) => ({ from: s.id, to: target.id }));
    return { ...common, kind: 'prewalk', label: workerTitle(parent) ?? id.slice(0, 8),
      metro: { stations, edges, lastChangedId: lastChangedStationId(stations) },
      jobIds: scoutStations.flatMap((station) => station.jobId ? [station.jobId] : []) };
  }
  const graph = pass.header<Pick<Graph, 'version' | 'name' | 'steps'>>(`${id}/graph.json`);
  if (graph?.version !== 1 || typeof graph.name !== 'string' || !graph.steps || !Object.keys(graph.steps).length || !run.steps) {
    if (graph || run.template === 'composed') pass.incomplete();
    return;
  }
  const stepEntries = Object.entries(graph.steps);
  const cursors: Partial<Record<string, ComposedCursor>> = run.steps;
  const composedItemStalled = (stepKey: string, idx: number, item: NonNullable<ComposedCursor['items']>[number]): boolean =>
    run.state === 'paused' &&
    (!run.handback || run.handback.step === stepKey) &&
    item.state === 'running' &&
    typeof item.stall === 'string' && item.stall.length > 0 &&
    run.reason === `pilot ${idx + 1} (${item.job}) stalled: ${item.stall.slice(0, 300)}`;
  const batchMembersChangedAt = (items: ComposedCursor['items']): number | undefined => {
    if (!Array.isArray(items)) return undefined;
    let best: number | undefined;
    for (const item of items) {
      const w = item.job ? workers.get(item.job) : undefined;
      best = maxTime(best, parseTime(item.changed_at), w?.settledAt, w?.humanEndedAt, w?.startedAt);
    }
    return best;
  };
  const stepIds = new Set(stepEntries.map(([key]) => key));
  const graphStations: MetroStation[] = stepEntries.map(([key, step]) => {
    const cursor = cursors[key];
    const inputJobId = step.kind === 'land' || step.kind === 'check' ? cursors[step.job]?.job : undefined;
    // A settled worker can still leave its workflow step running or asking.
    const jobId = step.kind === 'land' ? inputJobId : cursor?.job;
    const worker = jobId ? workers.get(jobId) : undefined;
    const changedAt = step.kind === 'batch'
      ? maxTime(parseTime(cursor?.changed_at), batchMembersChangedAt(cursor?.items))
      : parseTime(cursor?.changed_at) ?? undefined;
    const role = step.kind === 'job' || step.kind === 'batch' ? step.role
      : (worker?.role ?? (jobId && JOB_ID_RE.test(jobId) ? getJob(jobId)?.role : undefined));
    const kind: MetroStationKind = step.kind === 'handback' ? 'accept'
      : step.kind === 'council' ? 'synth'
        : step.kind === 'batch' ? 'pool'
          : step.kind === 'job' && step.role === 'reviewer' ? 'review'
            : 'worker';
    let pool: MetroPoolCounts | undefined, count: number | undefined;
    let stalledReason: string | undefined;
    if (step.kind === 'batch') {
      const members = cursors[key]?.items;
      if (Array.isArray(members)) {
        const counts: Partial<Record<MetroStationState, number>> = {};
        for (let idx = 0; idx < members.length; idx++) {
          const item = members[idx];
          const itemStalled = composedItemStalled(key, idx, item);
          const state: MetroStationState = itemStalled ? 'stalled' : stepToMetroState(item.state);
          if (itemStalled) stalledReason ??= item.stall;
          counts[state] = (counts[state] ?? 0) + 1;
        }
        pool = counts;
        count = members.length;
      } else if (Array.isArray(step.items)) {
        count = step.items.length;
        pool = { waiting: count };
      }
    }
    return {
      id: key, kind, workflowKind: step.kind, state: stalledReason && !pool?.working ? 'stalled' : stepToMetroState(cursorState(cursor)),
      ...(pool ? { pool, count } : {}),
      changedAt, role, blockers: step.needs, reason: cursor?.reason ?? stalledReason, jobId,
      ...(jobId && jobId === inputJobId ? { borrowedJob: true } : {}), execJob: jobTargetFor(home, worker, jobId),
    };
  });
  const graphEdges: MetroEdge[] = stepEntries.flatMap(([key, step]) =>
    step.needs.filter((dep) => dep !== key && stepIds.has(dep)).map((dep) => ({ from: dep, to: key })));
  const graphLastChanged = lastChangedStationId(graphStations);
  return { ...common, kind: 'graph', label: graph.name,
    metro: { stations: graphStations, edges: graphEdges, ...(graphLastChanged !== undefined ? { lastChangedId: graphLastChanged } : {}) },
    jobIds: [
      ...graphStations.flatMap((station) => station.jobId ? [station.jobId] : []),
      ...stepEntries.flatMap(([key]) => cursors[key]?.items?.flatMap((item) => item.job ? [item.job] : []) ?? []),
    ] };
}

const STATE_RANK: Record<ExecutionRun['state'], number> = {
  paused: 0,
  working: 1,
  failed: 2,
  completed: 2,
  cancelled: 2,
  stopped: 2,
  superseded: 2,
};

function endedResult(state: ExecutionRun['state'], tickets: readonly ExecutionRunTicket[]): ExecutionRun['result'] {
  if (state === 'cancelled' || state === 'superseded') return state;
  if (tickets.some((ticket) => ticket.stage === 'failed')) return 'failed';
  if (tickets.some((ticket) => ticket.landingUnknown)) return undefined;
  return tickets.length && tickets.every((ticket) => ticket.stage === 'landed') ? 'landed' : 'not landed';
}

/** Paused/held runs first, then working (oldest first), then runs ended in the last 24 hours. */
export function readExecutionRuns(
  home: string,
  scope: { root: string; pane: string | null },
  workers: ReadonlyMap<string, OwnerWorker>,
  now = Date.now(),
  pass = scanExecutionFlows(home),
): ExecutionRun[] {
  const queues = displayTicketQueues(pass);
  const cache = getJobIndexCache(home);
  let ticketFacts: ReturnType<typeof scanTicketStore> | undefined;
  const runs = pass.files.flatMap((file) => {
    if (!file.endsWith('.json')) return [];
    const id = file.slice(0, -5);
    try {
      if (!isTicketQueueId(id)) {
        const run = readFixedExecutionRun(home, id, pass, scope.root, workers, cache, now);
        return run ? [run] : [];
      }
      const q = queues.get(file);
      if (!q) return [];
      const projectRoot = q.project_root ?? q.root;
      // Scope strictly to this project: pane-less unattended runs show for their project, foreign runs stay out.
      if (!projectRoot || !runVisible({ ...q, project_root: projectRoot }, null, scope.root)) return [];
      const open = isOpenTicketRun(q);
      const createdAt = parseTime(q.created_at);
      const updatedAt = parseTime(q.updated_at);
      let endedAt: number | undefined;
      if (!open) {
        const mtime = fs.statSync(join(home, 'flows', file)).mtimeMs;
        endedAt = updatedAt !== null ? Math.min(updatedAt, mtime) : mtime;
        if (endedAt < now - ENDED_MS || endedAt > now) return [];
      }
      const items = projectTickets(home, q, pass, workers, cache, now, open);
      if (items.length) ticketFacts ??= scanTicketStore(scope.root);
      const tickets = ticketFacts ? withTicketFacts(items, q.feature, ticketFacts.lookup) : items;
      const steps = readSteps(q);
      const result = open ? undefined : endedResult(q.state, tickets);
      const heldCount = (q.tickets ?? []).filter((item) => item?.held).length + (q.held ? 1 : 0);
      const reviewWorker = q.review_job ? workers.get(q.review_job) : undefined;
      const reviewInfo = q.review_job
        ? workerStatusInfo(cache, q.review_job, cursorState(q.steps?.review), reviewWorker, { home, step: 'review', decisions: q.decisions })
        : undefined;
      const reviewer: ExecutionRunSeat | undefined = q.review_job ? {
        jobId: q.review_job, ...reviewInfo!, execJob: jobTargetFor(home, reviewWorker, q.review_job),
      } : undefined;
      const acceptSeat: 'lead' | 'main' = q.handback_to === 'main' ? 'main' : 'lead';
      const acceptActiveLead = acceptSeat === 'lead' && q.active_lead?.kind === 'accept' && q.active_lead.step === 'accept' &&
        (!q.steps?.accept || q.steps.accept.state !== 'waiting')
        ? q.active_lead : undefined;
      const leadWorker = acceptActiveLead ? workers.get(acceptActiveLead.job) : undefined;
      const leadInfo = acceptActiveLead ? workerStatusInfo(cache, acceptActiveLead.job, 'running', leadWorker) : undefined;
      const lead: ExecutionRunSeat | undefined = acceptActiveLead ? {
        jobId: acceptActiveLead.job, ...leadInfo!, execJob: jobTargetFor(home, leadWorker, acceptActiveLead.job),
      } : undefined;
      const metro = open ? buildQueueMetro(home, q, tickets, steps, reviewer, lead, workers) : undefined;
      const run: ExecutionRun = {
        flow: q.flow,
        kind: 'queue',
        jobIds: [q.review_job, q.active_lead?.job, q.pending_answer?.lead_job, ...(q.unclosed_leads?.map((lead) => lead.job) ?? []),
          ...(q.tickets ?? []).flatMap((ticket) => [ticket?.job, ticket?.repair_job]),
          ...tickets.flatMap((ticket) => ticket.landRepairs?.map((repair) => repair.jobId) ?? [])]
          .filter((id): id is string => !!id),
        reviewer,
        lead,
        label: q.unattended?.objective || q.feature || q.flow.slice(0, 8),
        ...(q.feature ? { feature: q.feature } : {}),
        unattended: Boolean(q.unattended),
        state: q.state,
        createdAt,
        updatedAt,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(result ? { result } : {}),
        steps,
        ...(q.verdict ? { verdict: q.verdict } : {}),
        ...(q.reason ? { reason: q.reason } : {}),
        ...(q.held ? { held: q.held } : {}),
        ...(q.handback ? { handback: q.handback } : {}),
        tickets,
        ...(metro ? { metro } : {}),
        todo: q.todo ?? [],
        decisions: (q.decisions ?? []).map((decision) => {
          const execJob = jobTargetFor(home, workers.get(decision.job), decision.job);
          return execJob ? { ...decision, execJob } : decision;
        }),
        reviews: (q.reviews ?? []).map((review) => {
          const execJob = jobTargetFor(home, workers.get(review.job), review.job);
          return execJob ? { ...review, execJob } : review;
        }),
        heldCount,
        repairRounds: q.repair_rounds ?? 0,
      };
      return [run];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') pass.incomplete();
      return [];
    }
  });
  const rank = (run: ExecutionRun) => run.state === 'working' && run.heldCount > 0 ? 0 : STATE_RANK[run.state];
  const nestedLand = new Set(runs.filter((run) => run.kind === 'queue' && run.endedAt === undefined)
    .flatMap((run) => run.tickets.map((ticket) => ticket.landFlow)));
  return runs.filter((run) => !nestedLand.has(run.flow)).sort((a, b) => rank(a) - rank(b)
    || (a.endedAt !== undefined && b.endedAt !== undefined ? b.endedAt - a.endedAt
      : (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)) || a.flow.localeCompare(b.flow));
}
