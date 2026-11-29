/** Job creation, queued launch, continuations, and landing repair. */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import { basename, join, isAbsolute, resolve, relative, sep } from 'node:path';
import { isCliDirTrusted, propagateCliTrust } from '../../cli/trust.js';
import { taskTarget } from '../../collectors/job-supersession.js';
import { objectiveLink } from '../../collectors/objectives.js';
import type { JobRow } from '../../collectors/thin-jobs.js';
import { isCountedJob, isWorkingForCap, loadConcurrencySettings, capForRole, poolLimit, workerLimit, removeQueuedJob, QUEUE_START_MARKER, type ConcurrencySettings } from '../../roles/concurrency.js';
import { councilGrants } from '../../roles/council-grant.js';
import { wakeWorkflow } from '../../workflows/wake.js';
import { recordRepairPresetState } from '../../workflows/repair-preset-notices.js';
import { missingRepairPreset } from '../../roles/repair-preset.js';
import { isComposedId, SONIC_INPUT_UNKNOWN } from '../../workflows/composed-state.js';
import { roleHasBrowser } from '../../workflows/graph.js';
import type { OwnerGrant } from '../../roles/run-grant.js';
import { createCouncilRun } from '../council-state.js';
import { HarnessSwitchError } from '../../roles/harness-switches.js';
import { jobCallerPane } from '../../roles/job-pane.js';
import { herdrId } from '../../roles/herdr-run.js';
import { MAX_CHECKS, MAX_CHECK_COMMAND } from '../../roles/job-checks.js';
import { recordQuestionAnswer } from '../../roles/job-archive.js';
import { withAbstractLock } from '../../utils/abstract-lock.js';
import { watching, ensureQueueWatcher } from '../../roles/notify.js';
import { sharedRoot } from '../../roles/projects.js';
import { excerptTargetEnded, excerptTargetSupported, jobProjectRoot, recordSelectionExcerpt, type SelectionExcerpt } from '../../roles/selection-excerpts.js';
import { readReportMeta, validPreviewPath } from '../../roles/report-meta.js';
import { EXPERIMENT_TAG_MAX_LENGTH } from '../../roles/tool-definitions.js';
import {
  currentPreset, quotaKey, readExhausted, isQuotaFailure, markExhausted, recordFailureExhaustion, attemptPoolInput, classifyPool,
  finalizeAttempt, legacyPiConflict, piPlacementRefusal, placementIntent, plan as planPlacement, projectAttempt, validPiArgs,
  type LaunchRole, type Role, type RolePlace,
} from '../../roles/roster.js';
import { loadSettings, readRepairPreset } from '../../settings.js';
import { writePrivateFile } from '../../utils/atomic-fs.js';
import { waitUntilFs } from '../../utils/fs-wait.js';
import { hostInline } from '../../workflows/inline.js';
import { reservePrewalk, drivePrewalk, type PrewalkRun, type ScoutSpec, type ScoutOutcome, type ReservedLaunch, type PrewalkInputs } from '../prewalk-flow.js';
import { waitChildReport } from './child-report.js';
import { prepareCouncil, type CouncilSeat } from './council.js';
import { procStat } from '../../utils/proc.js';
import {
  beginPrompt, cliWorkerTools, endPrompt, readTurn, saveTurn, REPORT_READ_EXIT, withDonePrompt, workerAlive, turnToken,
} from '../cli-judge.js';
import { recordedClaudeInstructions, type StandingBriefRef } from '../cli-worker-startup.js';
import { defaultImpRoute, impPlacementSettings, repairImpRoute, pickImpRoute } from '../imp-routing.js';
import { clearHeadlessSends, hasHeadlessSends, headlessFollowupReady, readHeadlessSends, writeHeadlessSends } from '../headless-sends.js';
import type {
  AnswerActor, Job, JobRoute, ManagedWorktree, LaunchAttempt, ResumeFailure, JobStatus, PrewalkEntry, PrewalkScoutKind, SendOutcome,
} from '../job-contracts.js';
import { adaptDecisionThinking, launchThinking, nearestThinking } from '../launch-thinking.js';
import { isRunningListTicket, readFlakesConfig, runningListAdmission } from '../flake-admission.js';
import { registeredTicketRepo, routingTicketText, ticketBrief, ticketIsImpRepair, ticketObjective, unregisteredRepoReason } from '../local-tickets.js';
import { legacyRolePlacement, type TicketRole } from '../../tickets/store.js';
import { reusableWorktree, planWorktree, addWorktree, populateWorktree, reapWorktree } from '../managed-worktree.js';
import { callerPane, session, trackCreatedJob } from '../mcp/session-state.js';
import {
  beginTask, taskLabel, registerBatchTask, finishTask, activeTasks, taskFence, extendTask, launchSummary, poolPickSummary,
  persistTask, sampleTask, releaseTask, batchTasks, supersedeTask, isTaskReply, tasks, needsAttention,
  claimTask, type TaskReply, type HudTask,
} from '../mcp/tasks.js';
import { jobFiles } from '../paths.js';
import { sendHistory, piReportSettlement } from '../pi-read-settlement.js';
import { stopSonic } from '../sonic-process.js';
import { headlessSonicChildren } from '../../worker/sonic-jobs.js';
import { pickSonicThinking } from '../sonic-thinking.js';
import { pickRolePool } from '../pool-pick.js';
import { MAX_PREWALK_SCOUTS, PREWALK_SCOUT_KINDS, prewalkScoutTask, truncateScoutAsk, type PrewalkScoutRequest } from '../prewalk.js';
import {
  directory, readRow, hudHome, primary, jobs, readCachedStatus, findJob, save, bundled,
  writeCreateStatus, queuePositionsForJobs, jobCache, digestLine, publishWorkSummary, findJobMutable, slice,
} from '../store/job-store.js';
import { keyLock } from '../store/key-lock.js';
import { readTicketQueue } from '../ticket-queue-state.js';
import { DEFAULT_RESUME_S, resumeDeadline, resumeIdentity, closedReport, type NativeResume } from '../worker-resume.js';
import { jobCwd, required, readBriefFile, assembleContext, formatBriefText, type Args, type DispatchInput } from './context.js';
import { cleanupDirectResume } from './direct-exec.js';
import { dispatchBro } from './harness-bro.js';
import { failCli, dispatchCli, supervisorPid, supervisorAlive, spawnCliSupervisor } from './harness-cli.js';
import { plainSkillName, dispatchPi } from './harness-pi.js';
import { readContract } from '../../harness/pi/worker/contract.js';
import {
  piOptionKeys, placementOverrides, roleCwd, registry, evenPlanner, harnessSwitchFailure, replayOptions,
} from './places.js';
import { ensureWatcher, launchError, launchFailure, canTryNext, rejectLaunch, resolveWorkspace, run, refusedBeforeInput, type DispatchResult } from './proc.js';
import { SHELL_WORKER_UNSUPPORTED, herdrEndpoint, herdrWorkerPreflight, isShellLaunchedWorker, type HerdrWorkerPreflight } from '../../runtime/herdr-socket.js';

const NEED_HERDR_PING = Symbol();
const HERDR_WAIT_REASON = 'Herdr did not answer ping; retrying.';
const needsHerdr = (place: RolePlace, headless?: boolean) => !headless && (place.harness === 'cli' || place.harness === 'pi');
const herdrRefusal = (check: HerdrWorkerPreflight) => check.kind === 'ok' || check.kind === 'no_answer' ? undefined
  : rejectLaunch(launchError(check.reason, check.kind === 'no_endpoint' ? 'herdr_no_endpoint' : 'herdr_fork_required'));
const herdrRetry = (reason: string) => ({ ok: false as const, code: 'herdr_no_answer' as const, retryable: true, error: reason });

async function afterHerdrPing<T>(admit: (check?: HerdrWorkerPreflight) => Promise<T | typeof NEED_HERDR_PING>, ping = herdrWorkerPreflight) {
  let check: HerdrWorkerPreflight | undefined, decision: T | typeof NEED_HERDR_PING;
  // Never wait for a ping while holding the machine-wide concurrency lock.
  while ((decision = await admit(check)) === NEED_HERDR_PING) check = await ping();
  return { decision, check };
}

function derivedKey(kind: string, ...parts: unknown[]): string {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
}
const DERIVED_KEY_WINDOW_MS = 10 * 60_000;
const GENERAL_REMOVED = 'Role general was removed. Choose an existing role and one of its presets; see hud_roster or Control → Roles.';
function withinRetryWindow(recordedAt: string | undefined, now: number): boolean {
  const age = now - Date.parse(recordedAt ?? '');
  return age >= 0 && age < DERIVED_KEY_WINDOW_MS;
}

function created(job: Job, initialRow?: JobRow) {
  const task_dir = directory(job.job);
  const { report_unread: _unread, report_mtime: _mtime, question_ids: _questions, ...row } = initialRow ?? readRow(job).row;
  const watch = callerPane && !session.taskClient ? { watcher_alive: watching(callerPane, hudHome) } : {};
  const thinking = {
    ...(job.thinking == null ? {} : { thinking: job.thinking }),
    ...(job.thinking_source ? { thinking_source: job.thinking_source } : {}),
  };
  const poolEntry = job.prewalk?.find(entry => entry.kind === 'pool');
  const launch = { attempts: job.attempts, used_place: job.used_place ?? null, ...(job.headless && { mode: 'headless' }),
    ...(job.route && { route: job.route }), ...(job.prewalk && { prewalk: job.prewalk }),
    ...(poolEntry && { pick_summary: poolPickSummary(poolEntry) }) };
  const queued = row.state === 'queued'
    ? { queued: true as const, ...(row.queue_position !== undefined ? { queue_position: row.queue_position } : {}) }
    : {};
  if (job.dispatch_exit_code !== null && job.dispatch_exit_code !== 0 && row.display_state === 'failed') {
    return {
      ok: false,
      code: job.dispatch_code ?? 'dispatch_failed',
      ...(job.dispatch_path ? { path: job.dispatch_path } : {}),
      ...(job.dispatch_code === 'unsupported_harness' || job.dispatch_code === 'invalid_arguments' ? { error: job.stderr_tail } : {}),
      ...row,
      reason: job.attempts && job.attempts.length > 1 && !job.used_place
        ? job.attempts.map((a) => `${a.place}: ${a.reason}`).join('; ')
        : row.reason ?? (job.stderr_tail.trim() || `launch exited ${job.dispatch_exit_code}`),
      task_dir,
      agent: primary(job.job),
      ...launch, ...thinking, ...watch,
    };
  }
  return { ...row, ...queued, task_dir, agent: primary(job.job), ...launch, ...thinking, ...watch };
}

const workingJobs = (all = jobs()) => all.filter(job => isWorkingForCap(job, readCachedStatus(job.job).status));
type LaunchPlan = ReturnType<typeof planPlacement>;
type Registry = ReturnType<typeof registry>;
type PlacementRead = { found: Registry; configured: ReturnType<Registry['roles']>; routing?: ReturnType<Registry['routing']> };
function slotPlace({ prepared }: LaunchPlan['candidates'][number]): Job['reserved_place'] {
  if ('code' in prepared) return;
  const { model, agent, provider } = prepared.place;
  return { place: { model, agent, provider }, model: model ?? null, placement: prepared };
}

async function capacity(plan: LaunchPlan, role: string, even: ReturnType<typeof evenPlanner> | undefined,
  settings: ConcurrencySettings, working: Job[]) {
  const limit = workerLimit(settings, working, role);
  if (limit || role === 'sonic' || !plan.candidates[0]) return limit;
  const blocked = ({ candidates: [entry] }: LaunchPlan) => {
    if ('code' in entry.prepared) return;
    entry.prepared = { ...entry.prepared, poolKey: classifyPool(settings, entry.prepared.poolMatchInput) ?? null };
    return poolLimit(settings, working, { reserved_place: slotPlace(entry) });
  };
  const reason = blocked(plan);
  if (reason && role === 'imp' && even) {
    let next = plan, why = reason;
    while (next.route?.preset) {
      const alternative = await even(next.route, why);
      if (!alternative?.candidates.length) break;
      const full = blocked(alternative);
      if (!full) { Object.assign(plan, alternative); return undefined; }
      next = alternative;
      why = full;
    }
  }
  return reason;
}

export function batchHasRoom(role: string, all = jobs(), cap = capForRole(loadConcurrencySettings(), role)) {
  let working = 0, members = 0;
  for (const j of all) if (j.role === role) {
    const status = readCachedStatus(j.job).status;
    if (status?.state === 'queued') return false;
    if (isWorkingForCap(j, status)) { working++; if (j.batch_flow) members++; }
    else if (j.batch_flow && status?.state === 'waiting_orchestrator') members++; // A headless answer resumes the same item.
  }
  return !cap || (working < cap && members < cap - 2);
}

export function workflowSonicHasRoom() {
  const cap = capForRole(loadConcurrencySettings(), 'sonic');
  return !cap || workingJobs().filter(job => job.role === 'sonic').length < cap;
}

function jobOptions(job: Job): Args {
  return {
    role: job.role, cwd: job.worktree?.main_root ?? job.cwd, package: job.package, ticket: job.ticket, slice: job.slice, preset: job.preset,
    experiment: job.experiment, arm: job.arm, preview: job.preview ?? readReportMeta(directory(job.job), false)?.preview?.source,
    context_files: job.context_files, from_jobs: job.from_jobs, checks: job.checks,
    ...(job.create_options ?? {
      isolation: job.worktree ? 'worktree' : undefined,
      model: job.model_source === 'hud_create' ? job.model : undefined,
      thinking: job.thinking ?? undefined, idle_grace_s: job.cli?.idle_grace_s, kind: job.bro?.kind,
      ...Object.fromEntries(piOptionKeys.map((key) => [key, job[key]])),
    }),
  };
}
function originalTask(job: Job): string {
  const brief = fs.readFileSync(join(directory(job.job), jobFiles.brief), 'utf8');
  if (job.task_length !== undefined) return brief.slice(0, job.task_length);
  // Old receipts only have the assembled brief. Strip HUD-generated context and instructions.
  return brief.split(/\n## Context References\n\nRead these files for task context:\n|\n## Context\n\n### |\nFinish with `hud_report`\.\n$|\nThis harness uses the commands below instead of the worker tools named in your role\./, 1)[0].trimEnd();
}

type SonicParent = Pick<Job, 'job' | 'cwd' | 'project_root' | 'worktree' | 'objective' | 'headless'>;
function sonicCwd(parent: SonicParent, args: Args): string {
  // Use the actual launch cwd from the receipt, not the worktree's main checkout or process.cwd().
  if (typeof parent.cwd !== 'string' || !isAbsolute(parent.cwd)) throw new Error('missing parent cwd');
  if (args.cwd === undefined) return jobCwd({ cwd: parent.cwd });

  const cwd = jobCwd({ cwd: fs.realpathSync(resolve(parent.cwd, required(args, 'cwd'))) });
  const root = fs.realpathSync(parent.project_root ?? parent.worktree?.main_root ?? sharedRoot(parent.cwd));
  const rel = relative(root, cwd);
  const inside = rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  // Linked worktrees can sit outside their main checkout's directory.
  if (inside || sharedRoot(cwd) === root) return cwd;
  throw new Error('outside parent project');
}

function continuationWorktreeSource(jobId: string | undefined, fallback?: Job): Job | undefined {
  const seen = new Set<string>();
  for (let id = jobId; id && !seen.has(id) && seen.size < 16;) {
    seen.add(id);
    const job = findJob(id);
    if (!job) break;
    if (job.worktree) return job;
    id = job.repair_of;
  }
  return fallback?.worktree?.owner ? fallback : undefined;
}

type BatchMember = { flow: string; route?: JobRoute; canAdmit: () => boolean };
type WorkflowDispatch = { id: string; cheap: boolean; grant?: OwnerGrant; canAdmit: () => boolean; preset?: string;
  resultFiles?: readonly string[]; beforeInput?: (input: DispatchInput, cwd: string) => Promise<string | undefined> };
type SlotGate = { wait: Promise<void>; release: () => void };

export interface TicketDispatchInput {
  role: TicketRole;
  cwd: string;
  ticket: string;
  brief_file?: string;
  request_key: string;
}

export interface TicketDispatchOptions {
  queue?: { id: string; canAdmit: () => boolean };
  dispatcher?: Job['dispatcher'];
  workspace?: string;
  runNote?: string;
  ticketRoot?: string;
  autoLand?: boolean;
}

/** Queue-capable ticket admission shared by ticket queues (`hud_tickets run`) and automated ticket dispatch. */
export async function dispatchTicketJob(
  input: TicketDispatchInput,
  pane: string | undefined,
  options: TicketDispatchOptions = {},
) {
  const workspace = options.workspace ?? (pane ? await resolveWorkspace(pane) : undefined);
  return dispatchJob(
    { ...input, isolation: 'worktree' },
    pane,
    { ...options, workspace, ticketAdmission: true },
  );
}

type AdvisorInput = Pick<SelectionExcerpt, 'id' | 'excerpt' | 'source' | 'question'>;

export async function dispatchJob(input: Args, pane: string | undefined, { parent, repair, batch, slotGate, queue, member, dispatcher, workspace, runNote, ticketAdmission, autoLand, workflow, advisor, ticketRoot, callerCwd }: {
  parent?: SonicParent; repair?: { source: Job; derived: boolean }; batch?: boolean; slotGate?: SlotGate;
  queue?: { id: string; canAdmit: () => boolean }; member?: BatchMember; dispatcher?: Job['dispatcher']; workflow?: WorkflowDispatch;
  workspace?: string; runNote?: string; ticketAdmission?: boolean; autoLand?: boolean; advisor?: AdvisorInput; ticketRoot?: string; callerCwd?: string;
} = {}) {
  if (parent) {
    try { input = { ...input, cwd: sonicCwd(parent, input) }; }
    catch { return { ok: false, code: 'invalid_arguments', error: 'sonic cwd must be an existing directory inside the parent project' }; }
  }
  if (input.task !== undefined && input.brief_file !== undefined) {
    return { ok: false, code: 'invalid_arguments', error: 'task and brief_file are mutually exclusive' };
  }
  const retryOf = input.retry_of === undefined ? undefined : required(input, 'retry_of');
  const source = retryOf ? findJob(retryOf) : null;
  if (retryOf && !source) return { ok: false, code: 'job_not_found' };
  if (source?.selection_advisor) return { ok: false, code: 'not_retryable', reason: 'Selection advisors cannot be retried into another session' };
  const askedRole = input.role === undefined && source ? source.role : required(input, 'role');
  const legacy = source && input.role === undefined ? undefined : legacyRolePlacement(askedRole);
  const role = legacy?.role ?? askedRole;
  if (legacy) input = { ...input, role, ...(input.preset === undefined && input.on === undefined && { preset: legacy.preset }) };
  if (role === 'general') return { ok: false, code: 'role_unavailable', reason: GENERAL_REMOVED };
  const refusal = piPlacementRefusal(input.pi_args);
  if (refusal) return { ok: false, code: 'invalid_arguments', error: refusal };
  if (input.instructions !== undefined) {
    return { ok: false, code: 'invalid_arguments', error: 'instructions is no longer supported on create; choose the role whose instructions you want.' };
  }
  let args = input;
  let repairOf = repair?.source.job;
  let worktreeSource = repairOf ? continuationWorktreeSource(repairOf) : undefined;
  if (source) {
    const { row } = readRow(source);
    if (row.state !== 'failed' && row.state !== 'stopped') return { ok: false, code: 'not_retryable' };
    const inherited = jobOptions(source);
    if (role !== source.role) {
      for (const key of placementOverrides) delete inherited[key];
      if (piPlacementRefusal(inherited.pi_args)) delete inherited.pi_args;
    }
    // Keep the original harness with its pinned model; an explicit on still wins below.
    if (inherited.model === undefined || input.preset !== undefined || input.model !== undefined) {
      delete inherited.on;
    }
    if (input.on !== undefined) delete inherited.preset;
    args = { ...inherited, ...(input.task === undefined && input.brief_file === undefined ? { task: originalTask(source) } : {}), ...input, role };
    const refusal = piPlacementRefusal(args.pi_args);
    if (refusal) return { ok: false, code: 'invalid_arguments', error: refusal };
    repairOf = input.from_jobs === undefined ? source.repair_of : undefined;
    if (input.cwd === undefined && input.isolation !== 'none') {
      worktreeSource = continuationWorktreeSource(source.repair_of, source);
    }
  }
  const cwd = jobCwd(args);
  const ticketPath = typeof args.brief_file === 'string' && /\/(?:\.scratch|\.hud\/tickets)\//.test(resolve(cwd, args.brief_file));
  if (ticketRoot && !registeredTicketRepo(hudHome, cwd)) {
    return { ok: false, code: 'invalid_arguments', error: unregisteredRepoReason(cwd) };
  }
  const ticketSource = repair?.source ?? source;
  if (ticketSource?.ticket_root && args.ticket === ticketSource.ticket && sharedRoot(cwd) === ticketSource.project_root) {
    ticketRoot ??= ticketSource.ticket_root;
  }
  let linked: ReturnType<typeof ticketBrief>;
  if (args.ticket !== undefined) {
    const wantsTicketBrief = args.task === undefined && (args.brief_file === undefined || ticketPath);
    const wantsTicketPreset = !source && !repair && args.preset === undefined && args.on === undefined;
    const target = { home: hudHome, root: sharedRoot(cwd) };
    const callerRoot = callerCwd && sharedRoot(callerCwd);
    try {
      if (ticketRoot) {
        linked = ticketBrief(ticketRoot, args.ticket, wantsTicketBrief, target);
      } else {
        if (callerRoot && callerRoot !== target.root && registeredTicketRepo(hudHome, callerRoot) && registeredTicketRepo(hudHome, target.root)) {
          linked = ticketBrief(callerRoot, args.ticket, true, target);
          if (linked) ticketRoot = callerRoot;
        }
        linked ??= ticketBrief(cwd, args.ticket, wantsTicketBrief && args.brief_file === undefined);
      }
    } catch (error) {
      if (wantsTicketBrief || wantsTicketPreset) throw error;
    }
    if (wantsTicketPreset && linked?.preset !== undefined) args = { ...args, preset: linked.preset };
    if (wantsTicketBrief && linked) {
      const { brief_file: _unused, ...rest } = args;
      args = { ...rest, task: linked.task.trim() };
    } else if (wantsTicketBrief && (linked === null || args.brief_file === undefined)) {
      return { ok: false, code: 'invalid_arguments', error: `unknown ticket: ${String(args.ticket)}` };
    }
  }
  if (args.brief_file !== undefined) {
    const loaded = await readBriefFile(args.brief_file, cwd);
    if ('code' in loaded) return loaded;
    const { brief_file: _unused, ...rest } = args;
    args = { ...rest, task: loaded.task };
  }
  if (linked?.frameRule) {
    const task = required(args, 'task');
    if (!task.split(/\r?\n/).includes(linked.frameRule)) args = { ...args, task: `${task}\n\n${linked.frameRule}` };
  }
  if (runNote && typeof args.task === 'string') {
    args = { ...args, task: `${args.task.trimEnd()}\n\n${runNote}\n` };
  }
  const callerPlacement = placementOverrides.some(key => args[key] !== undefined);
  let placementRead: PlacementRead | undefined;
  if (args.request_key === undefined && typeof args.model === 'string') {
    const found = registry(cwd), configured = found.roles(true);
    try { placementRead = { found, configured, routing: typeof args.on === 'string' ? found.routing() : undefined }; }
    catch (error) { if (error instanceof HarnessSwitchError) return harnessSwitchFailure(error); throw error; }
  }
  const configured = placementRead?.configured;
  const placement = placementIntent(configured?.get(role) ?? (role === 'architect' ? configured?.get('oracle') : undefined), args, placementRead?.routing);
  // An explicit key can retrieve a prior job even when other arguments in the retry differ.
  const requestKey = args.request_key === undefined
    ? derivedKey(retryOf ? 'retry' : 'create', pane, role, cwd, required(args, 'task'), retryOf,
      ...(callerPlacement ? [placement] : []), ...(role === 'council' ? [args.members, args.synthesizer, args.context_files, args.from_jobs] : []))
    : required(args, 'request_key');
  const windowedKey = args.request_key === undefined || repair?.derived === true;
  const options = {
    worktreeSource, batch, slotGate, member, sourceJob: source ?? repair?.source,
    ticketQueue: queue?.id, ticketAdmission: Boolean(ticketAdmission || queue?.id), ticketRoot: ticketRoot ?? repair?.source.ticket_root, autoLand,
    canAdmit: workflow?.canAdmit ?? member?.canAdmit ?? queue?.canAdmit, dispatcher, workspace, workflow, advisor, placementRead,
  };
  return keyLock(`request:${requestKey}`, async () => {
    const create = (target: Args, repairRoute?: { preset?: string; fallback?: string }) =>
      dispatchWithKey(target, pane, requestKey, windowedKey, parent, repairOf, retryOf ? input : undefined, { ...options, repairRoute });
    if (retryOf || parent || member || advisor || role !== 'imp' ||
        (!repair && (callerPlacement || !ticketIsImpRepair(ticketRoot ?? cwd, args.ticket, ticketRoot ?? sharedRoot(cwd))))) return create(args);

    const target = { ...args, role: 'imp' };
    if (repair) {
      // Inherited placement from the closed worker does not pin the new job.
      for (const key of [...placementOverrides, 'idle_grace_s', 'kind']) delete (target as Args)[key];
    }
    const preset = readRepairPreset();
    const escalated = await create(target, { preset });
    const fallback = 'repair_refusal' in escalated ? escalated.repair_refusal
      : 'code' in escalated && escalated.code === 'role_unavailable' && 'reason' in escalated ? escalated.reason : undefined;
    if (typeof fallback !== 'string' || !fallback) return escalated;
    const ordinary = await create(target, { fallback: repairSkipped(preset, fallback) });
    const missing = 'repair_preset_missing' in escalated ? escalated.repair_preset_missing : undefined;
    if (typeof missing === 'string') {
      const job = 'job' in ordinary ? ordinary.job : isTaskReply(ordinary) ? tasks.get(ordinary.taskId)?.job : undefined;
      if (job) await recordRepairPresetState(hudHome, sharedRoot(cwd), missing, job);
    }
    return ordinary;
  });
}

async function runOneScout(target: Job, spec: ScoutSpec, contextCwd: string, contextFiles: unknown,
  retiring: AbortSignal, requestKey: string, recovering: boolean, stopping: () => boolean): Promise<ScoutOutcome> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const ask = spec.ask ? { ask: spec.ask } : {};
  try {
    const prior = recovering && jobs().find(j => j.request_key === requestKey && j.parent_job === target.job);
    const result = prior ? { job: prior.job } : recovering ? { error: 'scout dispatch interrupted' } : await dispatchWithKey(
      { role: 'sonic', task: spec.question, cwd: target.cwd, ...(spec.includeContext ? { context_files: contextFiles } : {}) },
      jobCallerPane(target), requestKey, false, target, undefined, undefined,
      { scoutContextCwd: contextCwd, prewalkKind: spec.kind, dispatcher: target.dispatcher },
    );
    if (!('job' in result) || !result.job) {
      return {
        kind: spec.kind, source: spec.source, ...ask, ms: elapsed(),
        failure: ('reason' in result && result.reason) || ('error' in result && result.error) || ('code' in result && result.code) || 'could not launch',
      };
    }
    const id = result.job;
    const failure = prior && prior.dispatch_exit_code === null && !readCachedStatus(id).status ? 'scout dispatch interrupted' :
      await waitChildReport(id, child => stopSonic(directory(child.job)).catch(() => ensureWatcher()), { retiring, stopping });
    return { kind: spec.kind, source: spec.source, ...ask, id, failure,
      ms: prior ? Math.max(elapsed(), Date.now() - Date.parse(prior.created_at)) : elapsed() };
  } catch (error) {
    return { kind: spec.kind, source: spec.source, ...ask, failure: String(error), ms: elapsed() };
  }
}

export function runReservedPrewalk(id: string, host: PrewalkRun['host'], retiring: AbortSignal) {
  const base = findJobMutable(id)!;
  return drivePrewalk(id, host, retiring, {
    scouts: async ({ launch: { args, cwd, worktree, plan }, scouts }, recovering, stopping) => {
      if (worktree && !base.worktree && plan.candidates.some(({ prepared }) => !('code' in prepared) &&
          (prepared.place.harness === 'pi' || (prepared.place.harness === 'cli' && isCliDirTrusted(prepared.place.agent!, worktree.main_root))))) {
        await prepareWorktree(base, worktree);
      }
      if ((!recovering && stopping()) || (worktree && !base.worktree)) return [];
      return Promise.all(scouts.map((spec, i) => runOneScout(base, spec, cwd, args.context_files, retiring,
        `prewalk:${id}:${i}:${spec.kind}`, recovering, stopping)));
    },
    launch: (launch, outcomes) => keyLock(`job:${id}`, async () => {
      const args = { ...launch.args, task: originalTask(base) };
      await launchReservedJob(base, { ...launch, args }, outcomes);
    }),
    targetReceipt: () => findJob(id),
    failed: reason => finishLaunch(findJobMutable(id) ?? base, directory(id), { ...launchError(reason), preInput: true }, reason, false),
    stopped: () => {
      base.prewalk = base.prewalk?.map(entry => entry.kind === 'pool' ? entry : { ...entry, result: 'stopped' });
      save({ ...base, dispatch_exit_code: 1 });
      writeCreateStatus(directory(id), { state: 'stopped', exit_reason: 'scouted dispatch stopped', ended_at: new Date().toISOString() });
    },
  });
}

function startPrewalk(base: Job, host: 'watcher' | 'mcp', inputs: PrewalkInputs & { launch: { chain: Role } }) {
  // The reserved brief holds the task. Persist only options consumed by the launch adapter.
  const options = (args: Args) => Object.fromEntries([...replayOptions, 'from_jobs'].filter(k => args[k] !== undefined).map(k => [k, args[k]]));
  const { launch, scouts } = inputs;
  reservePrewalk(base, host, { scouts, launch: { ...launch, args: options(launch.args), retryInput: launch.retryInput && options(launch.retryInput) } }, launch.chain.run);
  return hostInline(base.job, retiring => runReservedPrewalk(base.job, host, retiring));
}

function callerScouts(requests: readonly PrewalkScoutRequest[], task: string): ScoutSpec[] {
  return requests.map(({ kind, ask }) => ({ kind, source: 'caller', ask: truncateScoutAsk(ask),
    question: prewalkScoutTask(kind, ask, task), includeContext: kind !== 'web' }));
}

function formatScoutNote(outcome: ScoutOutcome, reason: string): string {
  const clean = digestLine(reason.replace(/\s+/g, ' '), 300);
  return `Scout failed (${outcome.kind}): ${clean}`;
}

async function applyScoutOutcomes(
  args: Args,
  browser: boolean,
  initialContext: Awaited<ReturnType<typeof assembleContext>>,
  outcomes: readonly ScoutOutcome[],
  poolEntry: PrewalkEntry | undefined,
  contextFor: (targetArgs: Args, inline: boolean) => ReturnType<typeof assembleContext>,
) {
  let briefContext = initialContext;
  const entries: PrewalkEntry[] = poolEntry ? [poolEntry] : [];
  const notes: string[] = [];
  let attached = 0;
  for (const outcome of outcomes) {
    let attachFailure = outcome.failure;
    if (outcome.id && !attachFailure && !('code' in briefContext)) {
      const current = briefContext.metadata.from_jobs ?? [];
      if (current.length >= 16) attachFailure = 'from_jobs limit reached';
      else {
        const withScout = await contextFor({ ...args, from_jobs: [...current, outcome.id] }, browser);
        if ('code' in withScout) attachFailure = withScout.code === 'context_too_large' ? 'report exceeds the context limit' : 'report is unreadable';
        else { briefContext = withScout; attached++; }
      }
    }
    const ask = outcome.ask ? { ask: outcome.ask } : {};
    if (outcome.id && !attachFailure && !('code' in briefContext)) {
      entries.push({ kind: outcome.kind, source: outcome.source, ...ask, job: outcome.id, result: 'attached', ms: outcome.ms });
    } else {
      const result = 'failed';
      entries.push({ kind: outcome.kind, source: outcome.source, ...ask, ...(outcome.id && { job: outcome.id }), result, ms: outcome.ms });
      notes.push(formatScoutNote(outcome, attachFailure ?? result));
    }
  }
  const scoutState: Job['scout_state'] = attached > 0 ? 'done' : 'failed';
  const scoutError = scoutState === 'failed'
    ? digestLine(notes.join('; ').replace(/^Scout failed(?: \([^)]+\))?: /, ''), 120)
    : undefined;
  return { briefContext, entries, note: notes.length ? `${notes.join('\n')}\n\n` : '', scoutState, scoutError };
}

function unknownPreset(role: Role, preset: string) {
  return `Unknown preset ${JSON.stringify(preset)} for role ${role.role}. Presets: ${role.presets?.map(p => p.name).join(', ') || '(none)'}`;
}

function validExperimentTag(tag: unknown): tag is string | undefined {
  return tag === undefined || (typeof tag === 'string' && tag.length <= 2 * EXPERIMENT_TAG_MAX_LENGTH &&
    [...tag].length <= EXPERIMENT_TAG_MAX_LENGTH); // JSON Schema counts Unicode code points.
}

const repairSkipped = (preset: string, reason: string) => `Skipped repair preset ${preset}: ${reason}`;
function repairLaunchRefused(job: Job, result: DispatchResult, reason: string) {
  return canTryNext(job, result) && (result.code === 'untrusted_cwd' || result.status?.exit_reason === 'untrusted_cwd' ||
    isQuotaFailure(reason) || (!job.attempts?.length && reason.includes('exhausted places:')));
}
function repairUnavailable(plan: LaunchPlan, cwd: string) {
  if (!plan.candidates.length) return plan.effective.reason ?? 'no compatible place';
  plan.candidates = plan.candidates.filter(({ prepared }) => !('code' in prepared) &&
    (prepared.place.harness !== 'cli' || isCliDirTrusted(prepared.place.agent!, cwd)));
  if (!plan.candidates.length) return 'no CLI place has trusted the working directory';
}
function annotateFallback(plan: LaunchPlan, reason: string, mode?: JobRoute['mode']) {
  const annotate = (base = defaultImpRoute('Imp placement', mode)): JobRoute =>
    ({ ...base, fallback: [reason, base.fallback].filter(Boolean).join('; ') });
  plan.route = annotate(plan.route);
  if (plan.fallback) plan.fallback = annotate(plan.fallback);
  for (const candidate of plan.candidates) candidate.route = annotate(candidate.route);
  return plan;
}

function reservedPlacement(base: Job, { cwd, args, retryInput }: Pick<ReservedLaunch, 'cwd' | 'args' | 'retryInput'>,
  found: ReturnType<typeof registry>, admittedChain?: Role, routing?: ReturnType<typeof found.routing>) {
  if (retryInput) return {};
  const repairPreset = base.route?.source === 'repair-route' ? base.route.preset : undefined;
  if (!repairPreset && base.route?.placement !== 'even') return {};
  // The frozen launch chain lacks the registry's source metadata for resolving other presets.
  const chain = admittedChain ?? found.roles(true).get(base.role);
  if (!chain || chain.optionalEnabled === false) return {};
  const settings = impPlacementSettings(hudHome);
  const snapshot = routing ?? found.routing(Date.now());
  const { role } = base;
  const even = settings && role === 'imp' && (!repairPreset || settings.impPlacement === 'even')
    ? evenPlanner(found, chain, args, snapshot, 'imp', settings.impEvenPool)
    : settings && role === 'sonic' ? evenPlanner(found, chain, args, snapshot, 'sonic', settings.sonicEvenPool) : undefined;
  const repairFallback = repairPreset ? async (reason: string) => {
    const at = Date.now(), freshRouting = { ...snapshot, exhausted: readExhausted(hudHome, at) };
    const mode = args.mode as JobRoute['mode'] | undefined;
    let normal: JobRoute = { ...defaultImpRoute('Imp placement', mode), preset: currentPreset(chain) };
    if (settings?.impPlacement === 'auto' && chain.routing) {
      const context = await assembleContext(args, cwd, false, found.project(), base.repair_of, base.pool_files);
      if (!('code' in context)) normal = await pickImpRoute(hudHome, settings, chain.routing, required(args, 'task'), mode, () => ({
        ticket: routingTicketText(base.ticket_root ?? sharedRoot(cwd), base.ticket), context_files: context.contextInputs,
      }));
    }
    return annotateFallback(await even?.() ?? planPlacement({ registry: found, role: chain, now: at, context: freshRouting }, { args, route: normal }), repairSkipped(repairPreset, reason), mode);
  } : undefined;
  return { even, repairFallback };
}

async function nextEvenLaunch(even: ReturnType<typeof evenPlanner>, job: Job, result: DispatchResult, reason: string) {
  // Only replay startup refusals: a worker that could have taken the brief is never relaunched here.
  if (!job.route || !job.place_key || !result.preInput || result.cleanupFailed || !isQuotaFailure(reason)) return;
  if (!readExhausted(hudHome).has(quotaKey(job.place_key))) markExhausted(hudHome, job.place_key, reason);
  return even(job.route, reason);
}

export async function dispatchCouncilSeat(parent: Job, seat: CouncilSeat, part: 'member' | 'synthesizer', args: Args, key: string, memberStarted: () => void) {
  const role = seat.place.harness === 'bro' ? 'pro' : 'oracle';
  const result = await dispatchWithKey({ ...args, role, cwd: parent.cwd, prewalk: false }, jobCallerPane(parent), key, false,
    parent, undefined, undefined, { dispatcher: parent.dispatcher, workspace: parent.herdr_workspace, seat, council: { id: parent.job, part }, memberStarted: part === 'member' ? memberStarted : undefined });
  return 'job' in result ? { job: result.job } : { failure: [('code' in result && result.code), ('reason' in result && result.reason) || ('error' in result && result.error)].filter(Boolean).join(': ') || 'could not launch' };
}

async function dispatchWithKey(args: Args, pane: string | undefined, request_key: string, windowedKey: boolean,
  parent?: Pick<SonicParent, 'job' | 'objective' | 'headless'>, repairOf?: string, retryInput?: Args,
  { scoutContextCwd, prewalkKind, landCwd, worktreeSource, batch, slotGate, sourceJob, ticketQueue, ticketAdmission, ticketRoot, autoLand, member, canAdmit, dispatcher, seat, council, memberStarted, workspace, workflow, advisor, repairRoute, placementRead }: {
    seat?: CouncilSeat; council?: Job['council']; memberStarted?: () => void; workflow?: WorkflowDispatch; advisor?: AdvisorInput;
    scoutContextCwd?: string; prewalkKind?: PrewalkScoutKind; landCwd?: string; worktreeSource?: Job; batch?: boolean; slotGate?: SlotGate; sourceJob?: Job;
    ticketQueue?: string; ticketAdmission?: boolean; ticketRoot?: string; autoLand?: boolean; member?: BatchMember; canAdmit?: () => boolean; dispatcher?: Job['dispatcher']; workspace?: string;
    repairRoute?: { preset?: string; fallback?: string }; placementRead?: PlacementRead;
  } = {}) {
  const isTicketAdmission = Boolean(ticketAdmission || ticketQueue);
  const repairPreset = repairRoute?.preset;
  const repairRefusal = (reason: string, missing?: string) => ({
    ok: false as const, code: 'no_available_place' as const, reason, repair_refusal: reason,
    ...(missing && { repair_preset_missing: missing }),
  });
  const { experiment, arm, preview } = args;
  if (preview !== undefined && !validPreviewPath(preview)) {
    return { ok: false, code: 'invalid_arguments', error: 'preview must be a relative HTML path inside cwd' };
  }
  if (!validExperimentTag(experiment) || !validExperimentTag(arm)) {
    return { ok: false, code: 'invalid_arguments', error: `experiment and arm must each be a string of at most ${EXPERIMENT_TAG_MAX_LENGTH} characters` };
  }
  if (args.prewalk !== undefined && typeof args.prewalk !== 'boolean') {
    return { ok: false, code: 'invalid_arguments', error: 'prewalk must be a boolean' };
  }
  if (args.scout !== undefined) {
    return { ok: false, code: 'invalid_arguments', error: 'scout was replaced by scouts: [{kind: "code"|"docs"|"web", ask: "..."}]' };
  }
  let scoutsArg: PrewalkScoutRequest[] | undefined;
  if (args.scouts !== undefined) {
    if (!Array.isArray(args.scouts) || args.scouts.length > MAX_PREWALK_SCOUTS) {
      return { ok: false, code: 'invalid_arguments', error: `scouts must be an array of 0–${MAX_PREWALK_SCOUTS} {kind, ask} items` };
    }
    scoutsArg = [];
    for (const item of args.scouts) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, code: 'invalid_arguments', error: 'each scout must be an object with kind ("code"|"docs"|"web") and nonempty ask' };
      }
      const { kind, ask } = item as { kind?: unknown; ask?: unknown };
      if (typeof kind !== 'string' || !PREWALK_SCOUT_KINDS.includes(kind as PrewalkScoutKind) ||
          typeof ask !== 'string' || !ask.trim()) {
        return { ok: false, code: 'invalid_arguments', error: 'each scout must have kind ("code"|"docs"|"web") and a nonempty ask string' };
      }
      scoutsArg.push({ kind: kind as PrewalkScoutKind, ask: ask.trim() });
    }
  }
  if (args.prewalk === false && scoutsArg && scoutsArg.length > 0) {
    return { ok: false, code: 'invalid_arguments', error: 'prewalk: false and non-empty scouts are mutually exclusive' };
  }
  const asked = required(args, 'role');
  const cwd = jobCwd(args);
  const found = placementRead?.found ?? registry(cwd);
  // `architect` names oracle unless a role file defines its own architect.
  const configured = placementRead?.configured ?? found.roles(true);
  const requestedRole = asked === 'architect' && !configured.has(asked) ? 'oracle' : asked;
  if (scoutsArg && scoutsArg.length > 0 && requestedRole === 'sonic') {
    return { ok: false, code: 'invalid_arguments', error: 'scouts are not available for role sonic' };
  }
  if (scoutsArg && scoutsArg.length > 0 && Array.isArray(args.from_jobs) && args.from_jobs.length + scoutsArg.length > 16) {
    return { ok: false, code: 'invalid_arguments', error: `scouts reserve ${scoutsArg.length} of the 16 from_jobs entries` };
  }
  const role = requestedRole;
  if (advisor && ['sonic', 'council', 'lead'].includes(role))
    return { ok: false, code: 'role_unavailable', reason: `Role ${role} cannot run a selection advisor` };
  if ((args.members !== undefined || args.synthesizer !== undefined) && role !== 'council')
    return { ok: false, code: 'invalid_arguments', error: 'members and synthesizer are council-only' };
  const configuredRole = configured.get(role);
  const councilRole = seat && configured.get('council');
  if (seat && (!councilRole || councilRole.optionalEnabled === false || !configuredRole || configuredRole.optionalEnabled === false))
    return { ok: false, code: 'role_unavailable', reason: 'Council or its seat role is no longer enabled' };
  const definition = configuredRole;
  if (definition?.optionalEnabled === false) return { ok: false, code: 'role_unavailable',
    reason: `Optional role ${role} is off. Turn it on in Control → Roles (Space), or configure it in $HUD_HOME/role-switches.json.` };
  if (!definition) {
    const invalid = found.invalidRole(role);
    return { ok: false, code: 'role_unavailable', reason: `Role ${asked} is not configured or is hidden in this project`, ...invalid };
  }
  let prewalkSettings;
  try { prewalkSettings = loadSettings({ ...process.env, HUD_HOME: hudHome }); } catch { /* Missing handled by loadSettings; malformed skips auto prewalk. */ }
  const requireScouts = Boolean(prewalkSettings?.autoPrewalk) && args.prewalk !== false && !landCwd && !repairOf && !retryInput && !isTicketAdmission && !repairRoute
    && definition.prewalk === 'on' && role !== 'sonic' && role !== 'council';
  const now = Date.now();
  const existing = jobs().find((job) =>
    job.request_key === request_key && job.dispatch_code !== 'workflow_input_changed' && (!windowedKey || withinRetryWindow(job.created_at, now)));
  if (existing) {
    ensureWatcher();
    if (!session.taskClient) void ensureQueueWatcher(pane, hudHome);
    return created(existing);
  }
  const chain = definition;
  const mode = args.mode;
  if (mode !== undefined && mode !== 'tab' && mode !== 'headless')
    return { ok: false, code: 'invalid_arguments', error: 'mode must be tab or headless' };
  if (mode === 'tab' && role === 'sonic') return { ok: false, code: 'invalid_arguments', error: 'sonic runs headless only' };
  if (mode === 'headless' && (seat || (!advisor && !chain.can_continue)))
    return repairPreset ? repairRefusal('role does not support headless mode')
      : { ok: false, code: 'invalid_arguments', error: 'explicit headless mode requires a continuable role' };
  const isolation = args.isolation === undefined ? 'none' : args.isolation;
  if (isolation !== 'none' && isolation !== 'worktree') return { ok: false, code: 'invalid_arguments', error: 'invalid isolation' };
  const task = required(args, 'task');
  const { checks } = args;
  if (checks !== undefined && (!Array.isArray(checks) || checks.length > MAX_CHECKS || checks.some((command) =>
    typeof command !== 'string' || !command.trim() || command.length > MAX_CHECK_COMMAND || command.includes('\0')))) {
    throw new Error('invalid_arguments: checks');
  }
  if (args.package !== undefined && typeof args.package !== 'string') throw new Error('invalid_arguments: package');
  for (const key of ['ticket', 'slice']) if (args[key] !== undefined) required(args, key);
  if (args.preset !== undefined && args.on !== undefined) {
    return { ok: false, code: 'invalid_arguments', error: 'preset and on are mutually exclusive' };
  }
  const presetName = workflow?.preset ?? (args.preset === undefined ? undefined : required(args, 'preset'));
  if (workflow?.preset) args = { ...args, preset: workflow.preset };
  const preset = chain.presets?.find((p) => p.name === presetName);
  if (presetName !== undefined && !preset) {
    return { ok: false, code: 'invalid_arguments', error: unknownPreset(chain, presetName) };
  }
  if (requireScouts && scoutsArg === undefined) {
    return {
      ok: false,
      code: 'invalid_arguments',
      error: `Role ${role} has prewalk enabled; pass scouts: [{kind: "code"|"docs"|"web", ask: "..."}] (0–${MAX_PREWALK_SCOUTS} items), scouts: [] to skip scouts, or prewalk: false to skip prewalk.`,
    };
  }
  let routing;
  try { routing = placementRead?.routing ?? found.routing(now); }
  catch (error) {
    if (error instanceof HarnessSwitchError) return harnessSwitchFailure(error);
    throw error;
  }
  const onName = args.on !== undefined ? required(args, 'on') : null;
  if (role === 'sonic' && preset?.run.some(p => p.harness !== 'pi')) {
    return { ok: false, code: 'invalid_arguments', error: 'sonic runs headless on pi only' };
  }
  if (args.model !== undefined) required(args, 'model');
  if (args.pi_args !== undefined && !validPiArgs(args.pi_args)) return { ok: false, code: 'invalid_arguments' };
  // Sonic is headless and can belong to a headless worker without a caller pane.
  if (!advisor && !workflow && !(seat && workspace) && !isTicketAdmission && !(parent?.headless && role === 'sonic') && !herdrId(pane))
    return { ok: false, code: 'herdr_required' };

  const id = 'j' + randomBytes(8).toString('hex');
  const dir = directory(id);
  const project = found.project();
  const projectRoot = sharedRoot(cwd), parentJob = parent?.job;
  const lineage = parent ?? sourceJob;
  // Missing attribution on an existing job stays missing even if the ticket now links an Objective.
  const tracker = ticketRoot ?? projectRoot;
  const objective = lineage ? objectiveLink(lineage.objective) : ticketObjective(ticketRoot ?? cwd, args.ticket, tracker);
  const contextCwd = scoutContextCwd ?? cwd;
  let pool: Awaited<ReturnType<typeof pickRolePool>> | undefined;
  const contextFor = (targetArgs: Args, inline: boolean): ReturnType<typeof assembleContext> => advisor
    ? Promise.resolve({ block: '', metadata: {}, contextInputs: [], files: [], standing: undefined })
    : assembleContext(targetArgs, contextCwd, inline, project, repairOf, pool?.pool_files, workflow?.resultFiles);
  if (role === 'council') {
    const allowed = ['role', 'task', 'cwd', 'request_key', 'members', 'synthesizer', 'context_files', 'from_jobs', 'retry_of'];
    const extra = Object.keys(args).find(k => args[k] !== undefined && !allowed.includes(k));
    if (extra || parent || repairOf || isTicketAdmission) return { ok: false, code: 'invalid_arguments', error: `Council is a standalone fixed flow; unsupported: ${extra ?? 'nested dispatch'}` };
    const askOwner = { ok: false, code: 'owner_grant_required', reason: 'Ask the owner to authorize one council before starting it.' };
    if (workflow ? !workflow.grant : !councilGrants.available(hudHome)) return askOwner;
    const councilPlan = prepareCouncil(args, definition, found, configured, routing);
    if ('code' in councilPlan) return councilPlan;
    const context = await contextFor(args, false);
    if ('code' in context) return context;
    const members = councilPlan.members.map(s => s.preset);
    const synthesizer = councilPlan.synthesizer === 'main' ? 'main' : councilPlan.synthesizer.preset;
    const base: Job = { job: id, role, cwd, project_root: projectRoot, caller_pane: pane, request_key, created_at: new Date().toISOString(), dispatcher,
      task_length: task.length, dispatch_exit_code: 0, stderr_tail: '', ...context.metadata, ...(retryInput && { retry_of: required(retryInput, 'retry_of') }),
      council_members: members.map(preset => ({ preset })), synthesizer, create_options: { members, synthesizer } };
    if (canAdmit && !canAdmit()) return { ok: false, code: 'queue_stopped' };
    if (workflow) { base.workflow = workflow.id; base.herdr_workspace = workspace; }
    const grant = workflow?.grant ?? await councilGrants.reserve(hudHome, id);
    if (!grant) return askOwner;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writePrivateFile(join(dir, jobFiles.brief), `${task}\n\n${context.block}`);
      save(base);
      writeCreateStatus(dir, { state: 'working', reason: 'Council in progress' });
      trackCreatedJob(id);
      const row = readRow(base).row;
      session.cursor.set(id, row);
      ensureWatcher();
      const entry = session.taskClient ? beginTask(base) : undefined;
      if (!entry) void ensureQueueWatcher(pane, hudHome);
      const reply = finishTask(entry, base, true) ?? created(base, row);
      const flow = await createCouncilRun(hudHome, base, pane ?? '', configured, { plan: councilPlan, grant, ...(workflow && { composed: true }) });
      wakeWorkflow(hudHome, flow);
      return reply;
    } catch (error) {
      if (!workflow) await councilGrants.releaseUnused(hudHome, id);
      writeCreateStatus(dir, { state: 'failed', exit_reason: String(error), ended_at: new Date().toISOString() });
      throw error;
    }
  }
  if ((workflow?.cheap || (ticketQueue && ticketRoot)) && roleHasBrowser(chain))
    return repairPreset ? repairRefusal('role has a browser place')
      : { ok: false, code: 'workflow_cost_changed', reason: `Role ${role} now has a browser place; re-plan` };
  const imp = !advisor && role === 'imp';
  const sonic = role === 'sonic';
  const callerPlacement = placementOverrides.some(key => args[key] !== undefined);
  const settings = chain.run.length && !repairPreset && !callerPlacement && !member && (imp || sonic) && !retryInput
    ? impPlacementSettings(hudHome) : undefined;
  const even = imp && settings?.impPlacement === 'even' ? evenPlanner(found, chain, args, routing, 'imp', settings.impEvenPool)
    : sonic && settings?.sonicPlacement === 'even' ? evenPlanner(found, chain, args, routing, 'sonic', settings.sonicEvenPool) : undefined;
  let route: JobRoute | undefined;
  let localContext: Awaited<ReturnType<typeof contextFor>> | undefined;
  if (member) {
    route = member.route;
  } else if (repairPreset) {
    route = { ...defaultImpRoute('Escalated imp repair', mode), source: 'repair-route', preset: repairPreset };
  } else if (callerPlacement) {
    route = { ...defaultImpRoute('One-job placement', sonic ? 'headless' : mode), source: 'caller',
      preset: onName ? null : presetName ?? currentPreset(chain) };
  } else if (retryInput && sourceJob?.role === role && sourceJob.route?.source === 'repair-route') {
    route = sourceJob.route;
  } else if (imp && retryInput) {
    const prior = sourceJob?.route?.source === 'caller' ? undefined : sourceJob?.route;
    route = landCwd ? repairImpRoute(chain, prior) : prior;
  } else if (sonic && retryInput && sourceJob?.route?.source !== 'caller') {
    route = sourceJob?.route;
  } else if (!even && imp && settings?.impPlacement !== 'auto') {
    route = { ...defaultImpRoute(settings ? 'Imp routing is off' : 'Imp routing settings unavailable', mode), preset: currentPreset(chain) };
  } else if (!even && imp && chain.routing && settings) {
    localContext = await contextFor(args, false);
    if ('code' in localContext) return localContext;
    const context_files = localContext.contextInputs;
    route = await pickImpRoute(hudHome, settings, chain.routing, task, mode, () => ({
      ticket: routingTicketText(tracker, args.ticket), context_files,
    }));
  }
  const plan = await even?.() ?? planPlacement({ registry: found, role: definition, now, context: routing },
    { args, retryInput, route, land: !!landCwd, advisor: !!advisor, seat });
  if (repairPreset) {
    const missing = missingRepairPreset(chain, repairPreset);
    if (!missing) await recordRepairPresetState(hudHome, projectRoot);
    const refusal = repairUnavailable(plan, isolation === 'worktree' ? projectRoot : cwd);
    if (refusal) return repairRefusal(refusal, missing);
  }
  if (repairRoute?.fallback) {
    annotateFallback(plan, repairRoute.fallback, mode);
    if (route) route = { ...route, fallback: [repairRoute.fallback, route.fallback].filter(Boolean).join('; ') };
  }
  let worktree: ManagedWorktree | undefined;
  let reusedWorktree: ManagedWorktree | undefined;
  if (isolation === 'worktree') {
    if (worktreeSource) reusedWorktree = await reusableWorktree(worktreeSource, cwd) ?? undefined;
    if (reusedWorktree) worktree = reusedWorktree;
    else {
      try { worktree = await planWorktree(cwd, id, (args.package as string | undefined) || role); }
      catch { return { ok: false, code: 'invalid_arguments', error: 'worktree isolation requires a Git checkout with a HEAD commit' }; }
    }
  }

  const autoPrewalkAllowed = !repairPreset && prewalkSettings?.autoPrewalk !== false && args.prewalk !== false && !landCwd && (!repairOf || !!retryInput);
  const poolConfig = autoPrewalkAllowed && chain.prewalk !== 'off' ? chain.pool : undefined;
  const poolPlace = plan.candidates[0]?.prepared;
  if (poolConfig && poolPlace && !('code' in poolPlace)) {
    // Validate caller context before model calls, and don't hold the concurrency lock over API waits.
    const browser = poolPlace.place.harness === 'bro';
    const validated = (!browser && localContext) || await contextFor(args, browser);
    if ('code' in validated) return validated;
    const projectName = basename(projectRoot);
    pool = await pickRolePool(hudHome, poolConfig, task, role, project, projectName);
    if (pool?.pool_files.length) localContext = undefined;
    else if (!browser) localContext = validated;
  }
  const effectiveScouts = args.prewalk === false ? [] : (scoutsArg ?? []);
  const scoutSpecs = callerScouts(effectiveScouts, task);
  const hasScouts = scoutSpecs.length > 0;
  const hasPrewalk = Boolean(pool || (args.prewalk !== false && scoutsArg !== undefined));
  const initialPrewalk = (state: 'running' | 'queued'): PrewalkEntry[] | undefined => hasPrewalk
    ? [...(pool ? [pool.entry] : []), ...scoutSpecs.map(({ kind, source, ask }) => ({ kind, source, ...(ask ? { ask } : {}), result: state, ms: 0 }))]
    : undefined;

  const enforceCap = isCountedJob({ role, parent_job: parentJob, council, scout_only: scoutContextCwd ? true : undefined,
    land_turn: landCwd ? request_key : undefined });
  let inline = false;
  let context: Exclude<Awaited<ReturnType<typeof assembleContext>>, { ok: false }> | undefined;
  let base!: Job;
  let queuedReply: ReturnType<typeof created> | TaskReply | undefined;

  const admit = async (check?: HerdrWorkerPreflight) => {
    const stopped = () => canAdmit && !canAdmit();
    if (stopped()) return { ok: false as const, code: 'queue_stopped' };
    // Readiness is a snapshot; serialize the final flake check with the on-disk slot reservation.
    if (isTicketAdmission && typeof args.ticket === 'string' && isRunningListTicket(task)) {
      const feature = readFlakesConfig(tracker)?.feature;
      if (feature && args.ticket.startsWith(`${feature}/`) &&
          !runningListAdmission(hudHome, tracker, feature, jobCache).eligible(args.ticket)) {
        return { ok: false as const, code: 'flake_ineligible' as const };
      }
    }
    const all = enforceCap ? jobs() : [];
    let queueReason = enforceCap ? await capacity(plan, role, even, loadConcurrencySettings(), workingJobs(all)) : undefined;
    // Fixed batches wait in their manifest; cheap composed Sonic remeasures its inputs on retry.
    if (member && (queueReason || !batchHasRoom(role, all))) return { ok: false as const, code: 'batch_wait' };
    if (queueReason && (advisor || (sonic && workflow?.cheap && isComposedId(workflow.id))))
      return { ok: false as const, code: 'role_busy' as const, reason: queueReason };

    const first = plan.candidates[0];
    if (!first) {
      if (plan.error && 'code' in plan.error) return plan.error;
      const { effective } = plan;
      return { ok: false as const, code: 'no_available_place' as const, reason: effective.reason, places: effective.places, exhausted: effective.exhausted,
        ...(plan.route && { route: plan.route }) };
    }
    if ('code' in first.prepared) return first.prepared;
    if (!queueReason && needsHerdr(first.prepared.place, first.route?.mode === 'headless' || mode === 'headless' || sonic)) {
      if (!check) return NEED_HERDR_PING;
      if (check.kind === 'no_answer') {
        if (!isTicketAdmission) return herdrRetry(check.reason);
        queueReason = HERDR_WAIT_REASON;
      }
    }
    if (queueReason) {
      const queuedContext = localContext ?? await contextFor(args, false);
      if ('code' in queuedContext) return queuedContext;
      if (stopped()) return { ok: false as const, code: 'queue_stopped' };
      const nowIso = new Date().toISOString();
      // The watcher re-evaluates availability at start time; retain the decision while queued.
      const queuedRoute = plan.fallback ? route : first.route;
      const queuedJob: Job = {
        job: id,
        role,
        request_key,
        cwd: reusedWorktree?.root ?? cwd,
        project_root: projectRoot,
        ...(preview && { preview }),
        ...(reusedWorktree ? { worktree: reusedWorktree } : {}),
        ...(pane && { caller_pane: pane }),
        ...(workspace && herdrId(workspace) && { herdr_workspace: workspace }),
        created_at: nowIso,
        queued_at: nowIso,
        dispatcher,
        ...(ticketQueue && { workflow: ticketQueue, ticket_queue: ticketQueue }),
        ...(autoLand && !ticketQueue && { auto_land: true }),
        ...(workflow && { workflow: workflow.id, workflow_cheap: workflow.cheap }),
        ...(council && seat && { workflow: council.id, council, parent_job: parentJob, preset: seat.preset, queued_seat: seat.placement ?? seat.place }),
        ...(queuedRoute && { route: queuedRoute }),
        ...((sonic || first.route?.mode === 'headless' || args.mode === 'headless') && { headless: true }),
        task_length: task.length,
        ...queuedContext.metadata,
        ...(pool && { pool_files: pool.pool_files }),
        ...(initialPrewalk('queued') && { prewalk: initialPrewalk('queued') }),
        ...(checks?.length ? { checks } : {}),
        ...(repairOf ? { repair_of: repairOf } : {}),
        ...(retryInput ? { retry_of: required(retryInput, 'retry_of') } : {}),
        ...(hasScouts ? { queued_scouts: effectiveScouts } : {}),
        target_hint: taskTarget(task) || null,
        experiment, arm,
        ...(args.package === undefined ? {} : { package: args.package as string }),
        ...(args.ticket === undefined ? {} : { ticket: args.ticket as string }),
        ...(ticketRoot && { ticket_root: ticketRoot }),
        ...(objective && { objective }),
        ...(args.slice === undefined ? {} : { slice: args.slice as string }),
        ...(presetName === undefined ? {} : { preset: presetName }),
        create_options: {
          cwd,
          ...Object.fromEntries(replayOptions.filter((key) => args[key] !== undefined).map((key) => [key, args[key]])),
        },
        attempts: [],
        dispatch_exit_code: null,
        stderr_tail: '',
      };
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writePrivateFile(join(dir, jobFiles.brief), `${task}\n\n${queuedContext.block}`, { exclusive: true, mkdir: false });
      save(queuedJob);
      writeCreateStatus(dir, { state: 'queued', role, reason: queueReason, updated_at: nowIso });
      const position = queuePositionsForJobs().get(id) ?? 1;
      if (!parentJob) trackCreatedJob(id);
      const queuedRow = readRow(queuedJob, false, position).row;
      if (!parentJob) session.cursor.set(id, queuedRow);
      ensureWatcher();
      let taskEntry: HudTask | undefined;
      if (session.taskClient && !parentJob) {
        taskEntry = beginTask(queuedJob);
        taskEntry.view.statusMessage = `${taskLabel(taskEntry, 'queued')} (#${position})`;
      } else void ensureQueueWatcher(pane, hudHome);
      if (batch) {
        registerBatchTask(taskEntry, queuedJob, true);
        queuedReply = created(queuedJob, queuedRow);
      } else {
        queuedReply = finishTask(taskEntry, queuedJob, true, taskEntry && launchSummary(queuedJob)) ?? created(queuedJob, queuedRow);
      }
      return undefined;
    }

    inline = first.prepared.place.harness === 'bro';
    const assembled = (!inline && localContext) || await contextFor(args, inline);
    if ('code' in assembled) return assembled;
    if (stopped()) return { ok: false as const, code: 'queue_stopped' };
    context = assembled;
    base = {
      job: id,
      role,
      reserved_place: slotPlace(first),
      ...(pool && { pool_files: pool.pool_files }),
      ...(initialPrewalk('running') && { prewalk: initialPrewalk('running') }),
      ...(prewalkKind && { prewalk_kind: prewalkKind }),
      request_key,
      cwd: landCwd ?? reusedWorktree?.root ?? cwd,
      project_root: projectRoot,
      ...(preview && { preview }),
      ...(reusedWorktree ? { worktree: reusedWorktree } : {}),
      ...(pane && { caller_pane: pane }),
      ...(workspace && herdrId(workspace) && { herdr_workspace: workspace }),
      created_at: new Date().toISOString(),
      dispatcher,
      task_length: task.length,
      ...(checks?.length ? { checks } : {}),
      ...(repairOf ? { repair_of: repairOf } : {}),
      ...(retryInput ? { retry_of: required(retryInput, 'retry_of') } : {}),
      ...(landCwd ? { land_turn: request_key } : {}),
      ...(ticketQueue && { workflow: ticketQueue, ticket_queue: ticketQueue }),
      ...(autoLand && !ticketQueue && { auto_land: true }),
      ...(member && { workflow: member.flow, batch_flow: member.flow }),
      ...(workflow && { workflow: workflow.id, workflow_cheap: workflow.cheap }),
      target_hint: taskTarget(task) || null, // Keep even under another pane; missing means a legacy receipt.
      ...(parentJob ? { parent_job: parentJob } : {}),
      ...(advisor && { selection_advisor: advisor.id }),
      ...(council && seat && { workflow: council.id, council, preset: seat.preset }),
      ...(first.route && { route: first.route }),
      ...(role === 'sonic' || first.route?.mode === 'headless' || args.mode === 'headless' ? { headless: true } : {}),
      ...(scoutContextCwd === undefined ? {} : { scout_only: true, workflow: parentJob }),
      experiment, arm,
      ...(args.package === undefined ? {} : { package: args.package as string }),
      ...(args.ticket === undefined ? {} : { ticket: args.ticket as string }),
      ...(ticketRoot && { ticket_root: ticketRoot }),
      ...(objective && { objective }),
      ...(args.slice === undefined ? {} : { slice: args.slice as string }),
      ...(presetName === undefined ? {} : { preset: presetName }),
      attempts: [],
      dispatch_exit_code: null,
      launcher: launcherId(),
      stderr_tail: '',
    };
    if (enforceCap) {
      // Reserve this slot on disk inside the concurrency lock so concurrent creates and the watcher see it immediately.
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      save(base);
    }
    return undefined;
  };

  if (slotGate) await slotGate.wait;
  const admission = await afterHerdrPing(check => {
    // Ticket queues and MCP connections admit against the same on-disk worker limits.
    return enforceCap ? withAbstractLock('concurrency', hudHome, () => admit(check), { timeoutMs: 10_000 }) : admit(check);
  }).finally(() => slotGate?.release());
  if (admission.decision !== undefined) return admission.decision;
  if (queuedReply !== undefined) return queuedReply;

  let scoutTask: HudTask | undefined;
  // Reads can reveal the persisted ID before launch ends; serialize its mutations with launch too.
  const launch = () => keyLock(`job:${id}`, async () => {
    let taskEntry: HudTask | undefined;
    const register = (job: Job) => {
      if (advisor) return;
      if (session.taskClient && !parentJob) taskEntry = beginTask(job);
      else if (!job.scout_only && !job.council) void ensureQueueWatcher(pane, hudHome);
    };
    const { job, result, reason, queued, retry } = await launchAttempts(base, { cwd: landCwd ?? cwd, args, retryInput, chain, plan, worktree }, {
      even,
      beforeInput: workflow?.beforeInput, herdr: admission.check, waitForHerdr: isTicketAdmission,
      async prepare(job, browser, first) {
        if (first) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          if (advisor) {
            const { id: excerptId, ...excerpt } = advisor;
            await recordSelectionExcerpt(hudHome, { ...excerpt, target: job.job, launchId: '', role: job.role, advisor: { followups: [] } }, excerptId);
          }
        }
        const briefContext = inline === browser ? context! : await contextFor(args, browser);
        if (briefContext.code) return briefContext;
        Object.assign(job, briefContext.metadata);
        return { ...briefContext, brief: jobBrief(job, dir, task, briefContext.block), exclusive: first };
      },
      onFirst(job) {
        publishWorkSummary();
        observeRetrySource(job);
        if (parentJob && !job.scout_only && !job.council) {
          const children = join(directory(parentJob), jobFiles.sonic);
          fs.mkdirSync(children, { recursive: true, mode: 0o700 });
          fs.writeFileSync(join(children, id), '', { mode: 0o600, flag: 'wx' });
        } else if (!parentJob && !advisor && !repairPreset) trackCreatedJob(id);
        ensureWatcher();
        if (!repairPreset) register(job);
      },
      onUsedPlace: memberStarted, // Pre-input failures also have job IDs; only a used place spends the grant.
    });
    if (retry) {
      // No previous place took input. Release the reservation so the same request key can start fresh.
      if (taskEntry) releaseTask(taskEntry);
      if (parentJob && !job.scout_only && !job.council)
        fs.rmSync(join(directory(parentJob), jobFiles.sonic, id), { force: true });
      session.createdJobs.delete(id);
      session.cursor.delete(id);
      fs.rmSync(dir, { recursive: true, force: true });
      jobCache.invalidateJob(id);
      publishWorkSummary();
      if (worktree && job.worktree && !reusedWorktree) {
        const cleanup = await reapWorktree(id, { job: id, cwd: job.cwd, worktree: job.worktree }, hudHome);
        if (!('worktree_removed_at' in cleanup)) return { ...retry, error: `${retry.error} Worktree retained at ${job.worktree.root}.` };
      }
      return retry;
    }
    if (repairPreset && repairLaunchRefused(job, result, reason)) {
      // Preserve the refused attempt, but leave the public key for the job that takes the brief.
      job.request_key = derivedKey('repair-refused', request_key, id);
      job.observed_at = new Date().toISOString();
      finishLaunch(job, dir, result, reason, false);
      return repairRefusal(reason);
    }
    if (repairPreset) {
      trackCreatedJob(id);
      register(job);
    }
    const launchRow = queued ? readRow(job).row : finishLaunch(job, dir, result, reason);
    if (queued && taskEntry) taskEntry.view.statusMessage = `${taskLabel(taskEntry, 'queued')} (#${launchRow?.queue_position ?? 1})`;
    if (result.code === 'workflow_input_changed') return { ok: false as const, code: result.code, reason };
    if (batch) {
      registerBatchTask(taskEntry, job, result.exit_code === 0);
      return created(job, launchRow);
    }
    return finishTask(taskEntry, job, result.exit_code === 0, taskEntry && launchSummary(job)) ?? created(job, launchRow);
  });
  if (!hasScouts) return launch();

  // The target ID (and task, if negotiated) is stable across both stages.
  base.scout_state = 'scouting';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writePrivateFile(join(dir, jobFiles.brief), jobBrief({ ...base, place: base.reserved_place!.placement!.place }, dir, task, context!.block),
    { exclusive: true, mkdir: false });
  save(base);
  writeCreateStatus(dir, { state: 'working', reason: 'scouting' });
  trackCreatedJob(id);
  const scoutRow = readRow(base).row;
  session.cursor.set(id, scoutRow);
  ensureWatcher();
  if (session.taskClient) {
    scoutTask = beginTask(base);
    scoutTask.view.statusMessage = taskLabel(scoutTask, 'scouting');
  } else void ensureQueueWatcher(pane, hudHome);
  if (batch) registerBatchTask(scoutTask, base, true);
  const reply = batch ? created(base, scoutRow)
    : (finishTask(scoutTask, base, true, scoutTask && launchSummary(base)) ?? created(base, scoutRow));
  void startPrewalk(base, 'mcp', { scouts: scoutSpecs, launch: { cwd, args, retryInput, chain, plan, worktree } }).then(() => {
    const latest = findJob(id);
    if (latest && scoutTask && activeTasks.get(id) === scoutTask && scoutTask.view.status === 'working' && jobCallerPane(latest) === scoutTask.pane) {
      scoutTask.fence = taskFence(latest); extendTask(scoutTask, latest);
    }
  }).catch(() => ensureWatcher());
  return reply;
}

function launcherId() {
  const start = procStat(process.pid)?.start;
  return { pid: process.pid, ...(start && { start }) };
}

export interface QueueAdmissionPass {
  settings?: ConcurrencySettings;
  occupied: Map<string, string | undefined>;
  herdr?: Promise<HerdrWorkerPreflight>;
  retryHerdr?: true;
  restart?: true;
}

function queueCapacity(pass: QueueAdmissionPass | undefined, settings: ConcurrencySettings, working: Job[]) {
  if (!pass) return true;
  const occupied = new Map(working.map(job => [job.job, classifyPool(settings, attemptPoolInput(job))]));
  // Newly freed slots may fit an earlier job we skipped. Restart FIFO before using them.
  if ((pass.settings && !isDeepStrictEqual(pass.settings, settings)) ||
      [...pass.occupied].some(([id, pool]) => !occupied.has(id) || occupied.get(id) !== pool)) {
    pass.restart = true;
    return false;
  }
  Object.assign(pass, { settings, occupied });
  return true;
}

function claimQueued(dir: string) {
  try { fs.writeFileSync(join(dir, QUEUE_START_MARKER), `${process.pid}\n`, { flag: 'wx', mode: 0o600 }); return true; }
  catch (error) {
    if (['EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** Watcher entry point: claim a queued job atomically and start it on its first available place at start time. */
export async function startQueuedJob(id: string, admitted: () => void, pass: QueueAdmissionPass): Promise<{ started: boolean; failed?: boolean; reason?: string }> {
  const dir = directory(id);
  let prewalking: Promise<void> | undefined;
  const result = await keyLock(`job:${id}`, async () => {
    jobCache.invalidateJob(id);
    const existing = findJobMutable(id);
    const status = readCachedStatus(id).status;
    if (!existing || status?.state !== 'queued') return { started: false };
    if (existing.queued_resume) return startQueuedResume(id, admitted, pass);
    const { role } = existing;
    const cwd = existing.worktree?.main_root ?? (typeof existing.create_options?.cwd === 'string' ? existing.create_options.cwd : existing.cwd);
    const failQueued = (reason: string, code?: Job['dispatch_code']) => {
      existing.dispatch_exit_code = 1;
      if (code) existing.dispatch_code = code;
      existing.stderr_tail = reason;
      save(existing);
      writeCreateStatus(dir, { state: 'failed', role, pre_input: true, exit_reason: code ?? 'dispatch_failed', error: reason, ended_at: new Date().toISOString() });
      return { started: false, failed: true, reason };
    };
    if (role === 'general') return failQueued(GENERAL_REMOVED);
    let task: string;
    try { task = originalTask(existing); }
    catch (error) { return failQueued(`could not read queued brief: ${error instanceof Error ? error.message : String(error)}`); }
    const args: Args = { ...jobOptions(existing), cwd, role, task };
    if (existing.queued_seat) delete args.preset; // The displayed preset belongs to council, not the seat role.
    const retryInput: Args | undefined = existing.retry_of ? { retry_of: existing.retry_of, ...(existing.create_options ?? {}) } : undefined;
    const found = registry(cwd);
    const roles = found.roles(true), definition = roles.get(role), council = roles.get('council');
    if (definition?.optionalEnabled === false) return failQueued(`Optional role ${role} is off`);
    if (!definition) return failQueued(`Role ${role} is not configured or is hidden in this project`);
    const councilStopped = () => existing.council && fs.existsSync(join(directory(existing.council.id), jobFiles.stopRequested));
    if (existing.council && (!council || council.optionalEnabled === false || councilStopped())) return failQueued('Council is no longer enabled or was stopped');
    const queued = existing.queued_seat, seatPreset = existing.preset ?? '';
    const seat = queued && ('version' in queued
      ? { preset: seatPreset, place: queued.place, placement: queued } : { preset: seatPreset, place: queued });
    const chain = definition;
    const crossRepoTicket = existing.ticket_queue && existing.ticket_root;
    if (crossRepoTicket && !registeredTicketRepo(hudHome, cwd)) return failQueued(unregisteredRepoReason(cwd), 'invalid_arguments');
    if ((existing.workflow_cheap || crossRepoTicket) && (seat ? seat.place.harness === 'bro' : roleHasBrowser(chain))) return failQueued(`Role ${role} now has a browser place; re-plan`);
    // Only pre-upgrade cheap composed Sonic jobs can be here. Their charge used
    // the bare task and cannot be recovered from the queued receipt.
    if (existing.workflow_cheap && role === 'sonic') return failQueued(SONIC_INPUT_UNKNOWN, 'workflow_cost_changed');
    if (args.mode === 'headless' && (seat || !chain.can_continue)) return failQueued('headless mode requires a continuable role', 'invalid_arguments');
    const now = Date.now();
    let routing;
    try { routing = found.routing(now); }
    catch (error) { return failQueued(error instanceof Error ? error.message : String(error)); }
    const presetName = typeof args.preset === 'string' ? args.preset : undefined;
    if ((!existing.route || existing.route.source === 'caller') && presetName !== undefined && !chain.presets?.some(p => p.name === presetName))
      return failQueued(unknownPreset(chain, presetName), 'invalid_arguments');
    const reserved = { cwd, args, retryInput, chain };
    const { even, repairFallback } = reservedPlacement(existing, reserved, found, chain, routing);
    const project = found.project();
    const contextFor = (targetArgs: Args, inline: boolean) => assembleContext(targetArgs, cwd, inline, project, existing.repair_of, existing.pool_files);
    const pinnedRepairPreset = existing.route?.preset, preset = repairFallback && readRepairPreset();
    let plan = planPlacement({ registry: found, role: chain, now, context: routing }, { args, retryInput, route: existing.route, seat });
    const refusal = repairFallback && repairUnavailable(plan, args.isolation === 'worktree' ? sharedRoot(cwd) : cwd);
    if (repairFallback && refusal) {
      plan = await repairFallback(refusal);
      existing.route = plan.route;
      save(existing); // Freeze the ordinary placement decision if that pool is also full.
    }
    if (preset && pinnedRepairPreset === preset)
      await recordRepairPresetState(hudHome, existing.project_root ?? sharedRoot(cwd), missingRepairPreset(chain, preset), id);
    if (even && !repairFallback && !plan.candidates.length) {
      const exhausted = plan.effective.places.find(place => place.state === 'exhausted');
      if (exhausted) plan = await even(existing.route, exhausted.quota_reason) ?? plan;
    }
    const first = plan.candidates[0];
    if (!first) return plan.error && 'code' in plan.error
      ? failQueued(plan.error.error ?? 'invalid_arguments', 'invalid_arguments')
      : failQueued(plan.effective.reason ?? 'no available place');
    if ('code' in first.prepared) return failQueued(first.prepared.error ?? 'invalid_arguments', 'invalid_arguments');

    let worktree: ManagedWorktree | undefined = existing.worktree;
    if (!worktree && args.isolation === 'worktree') {
      try { worktree = await planWorktree(cwd, id, existing.package || role); }
      catch { return failQueued('worktree isolation requires a Git checkout with a HEAD commit', 'invalid_arguments'); }
    }

    const { queued_scouts: queuedScouts, ...restExisting } = existing;
    const base: Job = { ...restExisting, role, ...(role === 'sonic' ? { headless: true } : {}), attempts: [], launcher: launcherId() };
    const scoutSpecs: ScoutSpec[] = queuedScouts?.length
      ? callerScouts(queuedScouts, task)
      : existing.scout_question
        ? [{ kind: 'code', source: 'caller', ask: truncateScoutAsk(existing.scout_question), question: existing.scout_question, includeContext: true }]
        : (existing.prewalk ?? [])
            .filter((entry): entry is PrewalkEntry & { kind: PrewalkScoutKind } => entry.kind !== 'pool' && entry.result === 'queued')
            .map(entry => ({
              kind: entry.kind,
              source: entry.source === 'caller' || entry.source === 'default' ? entry.source : 'decision',
              ...(entry.ask ? { ask: entry.ask } : {}),
              question: prewalkScoutTask(entry.kind, entry.ask ?? '', task),
              includeContext: entry.kind !== 'web',
            }));
    const hasScouts = scoutSpecs.length > 0;
    const leaveQueue = () => {
      fs.rmSync(join(dir, jobFiles.status), { force: true });
      jobCache.invalidateFile(join(dir, jobFiles.status));
      save(base);
    };
    const { decision: reservation, check } = await afterHerdrPing(probe => withAbstractLock('concurrency', hudHome, async (): Promise<
      { context: Awaited<ReturnType<typeof assembleContext>> } | { started: boolean; failed?: boolean; reason?: string } | typeof NEED_HERDR_PING
    > => {
      if (readCachedStatus(id).status?.state !== 'queued') return { started: false };
      const settings = loadConcurrencySettings(), working = workingJobs();
      if (!queueCapacity(pass, settings, working)) return { started: false };
      const reason = await capacity(plan, role, plan.route?.source === 'repair-route' ? undefined : even, settings, working);
      if (reason) {
        if (status.reason !== reason) writeCreateStatus(dir, { ...status, reason });
        return { started: false };
      }
      const selected = plan.candidates[0];
      if ('code' in selected.prepared) return failQueued(selected.prepared.error ?? 'invalid_arguments', 'invalid_arguments');
      if (needsHerdr(selected.prepared.place, plan.route ? plan.route.mode === 'headless' : base.headless)) {
        if (!probe) return NEED_HERDR_PING;
        if (probe.kind === 'no_answer') {
          pass.retryHerdr = true;
          if (status.reason !== HERDR_WAIT_REASON) writeCreateStatus(dir, { ...status, reason: HERDR_WAIT_REASON });
          return { started: false };
        }
      }
      const context = await contextFor(args, selected.prepared.place.harness === 'bro');
      if ('code' in context) return failQueued(context.error ?? context.code ?? 'invalid_arguments', context.code === 'invalid_arguments' ? 'invalid_arguments' : undefined);
      if (councilStopped()) return { started: false };
      if (!claimQueued(dir)) return { started: false };
      base.reserved_place = slotPlace(selected);
      if (plan.route) {
        base.route = plan.route;
        base.headless = plan.route.mode === 'headless' ? true : undefined;
      }
      if (hasScouts) {
        base.scout_state = 'scouting';
        save(base);
        writeCreateStatus(dir, { state: 'working', role, reason: 'scouting' });
      } else leaveQueue();
      return { context };
    }, { timeoutMs: 10_000 }), () => pass.herdr ??= herdrWorkerPreflight());
    if (!('context' in reservation)) return reservation;
    admitted();
    const launch = { ...reserved, plan, worktree };
    if (hasScouts) {
      // Release the job lock while the driver waits for child reports.
      prewalking = startPrewalk(base, 'watcher', { scouts: scoutSpecs, launch });
      return { started: true };
    }
    return launchReservedJob(base, launch, undefined, { even, context: reservation.context, herdr: check });
  });
  if (!prewalking) return result;
  // Keep this start in the watcher's drain set (including across binary reload).
  await prewalking;
  const job = findJob(id);
  if (readCachedStatus(id).status?.state === 'queued') return { started: false };
  return job?.dispatch_exit_code === 0 ? { started: true } : { started: false, failed: true, reason: job?.stderr_tail };
}

/** Launch the already admitted target at its reserved id and frozen placement. */
async function launchReservedJob(base: Job, launch: ReservedLaunch, scoutOutcomes?: ScoutOutcome[],
  queued?: { even?: ReturnType<typeof evenPlanner>; context: Awaited<ReturnType<typeof assembleContext>>; herdr?: HerdrWorkerPreflight }) {
  const { cwd, args } = launch;
  const dir = directory(base.job), task = required(args, 'task');
  const found = registry(cwd), project = found.project();
  const contextFor = (targetArgs: Args, browser: boolean) => assembleContext(targetArgs, cwd, browser, project, base.repair_of, base.pool_files);
  // Rebuild repair policy from the persisted route, including after prewalk recovery.
  // Keep an ordinary queued job's even planner if admission already used it; a fixed batch pins its own preset.
  const { even, repairFallback } = !base.batch_flow && (!queued || base.route?.source === 'repair-route')
    ? reservedPlacement(base, launch, found) : { even: queued?.even, repairFallback: undefined };
  const poolEntry = base.prewalk?.find(entry => entry.kind === 'pool');
  const { job, result, reason, queued: waiting } = await launchAttempts(base, launch, {
    even, repairFallback, callerToken: base.created_at, herdr: queued?.herdr, waitForHerdr: true,
    async prepare(job, browser) {
      let briefContext = queued && browser === (base.reserved_place?.placement?.place.harness === 'bro') ? queued.context : await contextFor(args, browser);
      let scoutNote = '';
      if (scoutOutcomes?.length) {
        const applied = await applyScoutOutcomes(args, browser, briefContext, scoutOutcomes, poolEntry, contextFor);
        briefContext = applied.briefContext;
        scoutNote = applied.note;
        job.prewalk = applied.entries;
        job.scout_state = applied.scoutState;
        if (applied.scoutError) job.scout_error = applied.scoutError;
        else delete job.scout_error;
      }
      job.launcher = launcherId();
      if (briefContext.code) return briefContext;
      Object.assign(job, briefContext.metadata);
      return { ...briefContext, brief: jobBrief(job, dir, task, scoutNote + briefContext.block) };
    },
    onFirst(job) {
      if (scoutOutcomes) {
        fs.rmSync(join(dir, jobFiles.status), { force: true });
        jobCache.invalidateFile(join(dir, jobFiles.status));
      }
      observeRetrySource(job);
    },
  });
  if (!waiting) finishLaunch(job, dir, result, reason, false);
  return { started: !waiting && result.exit_code === 0, ...(result.exit_code !== 0 ? { failed: true, reason } : {}) };
}

function observeRetrySource(job: Job) {
  const source = job.retry_of && findJob(job.retry_of);
  if (source) save({ ...source, observed_at: new Date().toISOString() });
}

/** Shared place selection and retry/fallback policy for an admitted job. */
async function launchAttempts(base: Job, { cwd, args, chain, plan, worktree }: ReservedLaunch, hooks: {
  even?: ReturnType<typeof evenPlanner>; repairFallback?: (reason: string) => Promise<LaunchPlan>; callerToken?: string;
  prepare(job: Job, browser: boolean, first: boolean): Promise<Extract<Awaited<ReturnType<typeof assembleContext>>, { code: string }> |
    (DispatchInput & { standing?: StandingBriefRef; exclusive?: boolean })>;
  beforeInput?: WorkflowDispatch['beforeInput'];
  herdr?: HerdrWorkerPreflight;
  waitForHerdr: boolean;
  onFirst(job: Job): void;
  onUsedPlace?: () => void;
}): Promise<{ job: Job; result: DispatchResult; reason: string; queued?: true; retry?: ReturnType<typeof herdrRetry> }> {
  const { job: id, role } = base, dir = directory(id), task = required(args, 'task');
  const attempts = base.attempts!;
  const candidates = [...plan.candidates];
  let job = base;
  let result: DispatchResult = launchError('no launch attempted');
  let reason = '';
  let sonicPick: Promise<string | undefined> | undefined;
  let herdr = hooks.herdr;
  let inputAdmitted = false;
  const skipped = new Map<string, string>();
  for (const [index, { prepared, route }] of candidates.entries()) {
    if ('code' in prepared) { reason ||= prepared.error ?? 'invalid_arguments'; continue; }
    const { place, key: placeKey } = prepared;
    if (base.workflow_cheap && place.harness === 'bro') { reason = 'Workflow role now has a browser place; re-plan'; break; }
    // A plan can outlive the quota snapshot it was built with (e.g. while scouting).
    const skipExhausted = async (until: string) => {
      skipped.set(placeKey, until);
      // Try other places in this preset before moving around the even pool.
      if (index === candidates.length - 1) {
        const why = `${placeKey} exhausted until ${until}`;
        const next = route?.source === 'repair-route' ? await hooks.repairFallback?.(why) : route && await hooks.even?.(route, why);
        if (next) candidates.push(...next.candidates);
      }
    };
    const exhausted = readExhausted(hudHome);
    const mark = exhausted.get(placeKey);
    if (mark) { await skipExhausted(mark.until); continue; }
    const first = attempts.length === 0;
    if (!first && isQuotaFailure(reason)) {
      const key = quotaKey(job.place_key!);
      if (placeKey === key) continue;
      if (!exhausted.has(key)) markExhausted(hudHome, key, reason);
    }
    const reserved: Job = {
      ...base, reserved_place: slotPlace(candidates[index]),
      ...(job.worktree && { worktree: job.worktree, cwd: job.cwd }), launch_agent_args: job.launch_agent_args,
      ...(route && { route, headless: route.mode === 'headless' || role === 'sonic' ? true : undefined }),
      ...(place.harness === 'bro' || role === 'sonic' ? {} : { resume_s: chain.resume_s ?? DEFAULT_RESUME_S }),
      create_options: {
        cwd, ...Object.fromEntries(replayOptions.filter((key) => args[key] !== undefined).map((key) => [key, args[key]])),
      },
    };
    const nextJob = projectAttempt({ ...reserved, reserved_place: undefined, queued_seat: undefined,
      ...(role === 'imp' && { imp_preset: prepared.preset }) }, prepared);
    const briefContext = await hooks.prepare(nextJob, place.harness === 'bro', first);
    // A quota/startup fallback is a new reservation, not permission to use a full pool.
    const cleanAttempt = () => {
      for (const file of [jobFiles.session, jobFiles.status, jobFiles.turn]) fs.rmSync(join(dir, file), { force: true });
      jobCache.invalidateJob(id);
    };
    const probe = !('code' in briefContext) && needsHerdr(place, nextJob.headless) ? herdr ??= await herdrWorkerPreflight() : undefined;
    const unanswered = probe?.kind === 'no_answer', preflight = probe && herdrRefusal(probe);
    if (unanswered && !hooks.waitForHerdr) return { job, result, reason, retry: herdrRetry(probe.reason) };
    const fallback = (!first || placeKey !== base.reserved_place?.placement?.key && index > 0) && role !== 'sonic' && isCountedJob(base);
    if ((fallback || unanswered) && !('code' in briefContext)) {
      const blocked = unanswered ? HERDR_WAIT_REASON : await withAbstractLock('concurrency', hudHome, () => {
        const settings = loadConcurrencySettings(), working = workingJobs().filter(j => j.job !== id);
        const full = workerLimit(settings, working, role) || poolLimit(settings, working, reserved);
        if (!full) {
          const slot = reserved.reserved_place!;
          slot.placement = { ...prepared, poolKey: classifyPool(settings, prepared.poolMatchInput) ?? null };
          cleanAttempt(); save(reserved, !first);
        }
        return full;
      }, { timeoutMs: 10_000 });
      if (blocked) {
        const alternative = hooks.even && role === 'imp' && blocked.startsWith('Subscription pool') && route && route.source !== 'repair-route' ? await hooks.even(route, blocked) : undefined;
        if (alternative?.candidates.length) { candidates.splice(index + 1, candidates.length, ...alternative.candidates); continue; }
        cleanAttempt();
        const waiting = { ...reserved, reserved_place: undefined, queued_at: reserved.queued_at ?? new Date().toISOString() };
        const receipt = !first && job.placement ? projectAttempt(waiting, job.placement) : waiting;
        writePrivateFile(join(dir, jobFiles.brief), briefContext.brief, { mkdir: false });
        save(receipt);
        if (first) hooks.onFirst(receipt);
        fs.rmSync(join(dir, QUEUE_START_MARKER), { force: true });
        writeCreateStatus(dir, { state: 'queued', role, reason: blocked });
        return { job: receipt, result: { exit_code: 0, stdout: '', stderr: '' }, reason: blocked, queued: true };
      }
    } else if (!first) cleanAttempt();
    if (hooks.beforeInput && !inputAdmitted && !('code' in briefContext)) {
      // Keep the populated checkout even if placement changes after admission.
      if (worktree && !nextJob.worktree) {
        try { await prepareWorktree(nextJob, worktree); }
        catch (error) { return { job: nextJob, result: rejectLaunch(launchError(String(error))), reason: String(error) }; }
        base.worktree = nextJob.worktree;
        base.cwd = nextJob.cwd;
      }
      const refusal = await hooks.beforeInput(briefContext, nextJob.cwd);
      if (refusal) return { job: nextJob, result: rejectLaunch(launchError(refusal, 'workflow_input_changed')), reason: refusal };
      inputAdmitted = true;
    }
    let picked: string | undefined, source: Job['thinking_source'], thinking = place.thinking, noThinking = false;
    if (!preflight && !('code' in briefContext) && place.harness !== 'bro') {
      if (role === 'sonic') {
        if (args.thinking === undefined) picked = await (sonicPick ??= pickSonicThinking(hudHome, task, chain.thinking_choices));
        source = args.thinking !== undefined ? 'explicit' : picked === undefined ? 'default' : 'decision';
        thinking = picked ?? thinking;
      }
      if (thinking != null) {
        if (place.harness === 'pi' && thinking === 'none') thinking = 'off';
        const supported = await launchThinking(hudHome, place, place.model ?? null);
        if (supported && (picked !== undefined || !supported.includes(thinking))) {
          thinking = picked === undefined ? nearestThinking(thinking, supported) : adaptDecisionThinking(picked, supported);
          noThinking = !thinking;
        }
      }
      // A fresh mark can arrive during either execution-only probe.
      const lateMark = readExhausted(hudHome).get(placeKey);
      if (lateMark) { await skipExhausted(lateMark.until); continue; }
    }
    const placement = finalizeAttempt(reserved.reserved_place?.placement ?? prepared, thinking, source, picked);
    job = projectAttempt(nextJob, placement);
    const attempt: LaunchAttempt = { index: placement.index, place: placement.label, key: placement.key, thinking };
    if (!('code' in briefContext)) writePrivateFile(join(dir, jobFiles.brief), briefContext.brief, { exclusive: briefContext.exclusive, mkdir: false });
    attempts.push(attempt);
    // Persist before dispatch: an interrupted launch must not dispatch again on retry.
    save(job, !first);
    if (first) hooks.onFirst(job);
    if ('code' in briefContext) result = { ...launchError(briefContext.error ?? 'could not prepare launch context'), preInput: true };
    else if (preflight) result = preflight;
    else if (noThinking) result = rejectLaunch(launchError(`no supported thinking level for ${job.model}`, 'invalid_arguments'));
    else result = await launchPlace(job, placement.role, placement.place, dir, task, worktree, briefContext.standing, { callerToken: hooks.callerToken });
    base.launch_agent_args = job.launch_agent_args;
    reason = result.exit_code === 0 ? '' : launchFailure(result).reason;
    if (reason) attempt.reason = reason;
    if (result.exit_code === 0 || (!result.preInput && fs.existsSync(join(dir, jobFiles.status)))) {
      job.used_place = attempt.place;
      hooks.onUsedPlace?.();
    }
    let next: LaunchPlan | undefined;
    if (route?.source === 'repair-route') {
      if (hooks.repairFallback && index === candidates.length - 1 && repairLaunchRefused(job, result, reason)) {
        if (isQuotaFailure(reason)) markExhausted(hudHome, placeKey, reason);
        next = await hooks.repairFallback(reason);
      }
    } else if (hooks.even && reason) next = await nextEvenLaunch(hooks.even, job, result, reason);
    if (next) candidates.splice(index + 1, candidates.length, ...next.candidates);
    else if (!canTryNext(job, result)) break;
    save(job);
  }
  if (!reason && !attempts.length && skipped.size) {
    const exhausted = readExhausted(hudHome);
    for (const { key } of plan.effective.exhausted) {
      const mark = exhausted.get(key);
      if (mark) skipped.set(key, mark.until);
    }
    reason = `No launch attempted; exhausted places: ${[...skipped].map(([key, until]) => `${key} (until ${until})`).join('; ')}`;
    result = rejectLaunch(launchError(reason));
    // Child dispatches normally create this directory when preparing the first attempt.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (plan.fallback && canTryNext(job, result) && job.route?.tier !== 'standard')
    job.route = plan.fallback;
  return { job, result, reason };
}

function jobBrief(job: Job, dir: string, task: string, block: string) {
  const place = job.place!;
  let cliFooter: string | undefined;
  if (place.harness === 'cli' && !cliWorkerTools(place.agent!)) {
    const command = (bin: string) => `node ${JSON.stringify(join(bundled, 'bin', `${bin}.mjs`))}`;
    const own = `--dir ${JSON.stringify(dir)}`;
    cliFooter = 'This harness uses the commands below instead of the worker tools named in your role.\n' +
      `Write your report to ${join(dir, jobFiles.report)}; then run the --done command from the prompt you are answering.\n` +
      `Ask the orchestrator with: ${command('hud-ask')} ${own} --question "..." --default "..."\n`;
    if (job.role !== 'sonic') cliFooter +=
      `Sonic command: ${command('hud-sonic')} start ${own} --task <text> | --task-file <file>\n` +
      `Collect: ${command('hud-sonic')} wait ${own} --job <id>\n`;
    cliFooter += `Optional milestone: ${command('hud-progress')} ${own} "message"\n`;
  }
  return formatBriefText(task, block, place.harness, { preview: job.preview, cliFooter });
}

async function prepareWorktree(job: Job, worktree: ManagedWorktree) {
  await addWorktree(worktree);
  job.worktree = worktree;
  job.cwd = worktree.root;
  save(job);
  await populateWorktree(worktree);
}

async function launchPlace(job: Job, definition: LaunchRole, place: RolePlace, dir: string, task: string, worktree?: ManagedWorktree, standingBrief?: StandingBriefRef, options: { callerToken?: string; resume?: NativeResume } = {}): Promise<DispatchResult> {
  const { resume } = options;
  if (job.role === 'general') return rejectLaunch(launchError(GENERAL_REMOVED));
  let instructionsPath = '';
  try {
    if (place.harness === 'cli') {
      const name = definition.instructions ?? definition.role;
      if (!plainSkillName(name)) return rejectLaunch(launchError(`invalid instructions name: ${name}`, 'unsupported_harness'));
      instructionsPath = join(bundled, 'instructions', `${name}.md`);
      if (!fs.existsSync(instructionsPath))
        return rejectLaunch({ ...launchError(`missing CLI instructions file: ${instructionsPath}`, 'unsupported_harness'), path: instructionsPath });
      if (worktree && !isCliDirTrusted(place.agent!, worktree.main_root)) {
        const reason = `${place.agent} has not trusted ${worktree.main_root}; run hud trust ${worktree.main_root}`;
        return rejectLaunch({ ...failCli(dir, job, place, reason), code: 'untrusted_cwd' });
      }
    }
    if (worktree && !job.worktree) await prepareWorktree(job, worktree);
    if (worktree && place.harness === 'cli') propagateCliTrust(place.agent!, worktree.main_root, worktree.root);
    save(job);
  } catch (error) {
    // Worktree setup is shared; another place cannot repair it.
    return resume ? rejectLaunch(launchError(String(error))) : launchError(String(error));
  }
  if (place.harness === 'cli') return dispatchCli(job, place, instructionsPath, task, definition.mcp_servers ?? [], standingBrief, { ...options, tabVisible: definition.tab_visible });
  if (place.harness === 'pi') return dispatchPi(job, definition, place, task, resume);
  try { return await dispatchBro(job, task); }
  catch (error) { return launchError(String(error)); }
}

function finishLaunch(job: Job, dir: string, result: DispatchResult, reason: string, advanceCursor = true): JobRow | undefined {
  job.dispatch_exit_code = result.exit_code;
  if (result.code) job.dispatch_code = result.code;
  if (result.path) job.dispatch_path = result.path;
  const failure = result.exit_code === 0 ? null : launchFailure(result);
  job.stderr_tail = failure?.stderr_tail ?? result.stderr;
  const statusFile = join(dir, jobFiles.status);
  const launchUnknown = Boolean(failure && (result.launchUnknown || (result.cleanupFailed && !fs.existsSync(join(dir, jobFiles.session)))));
  if (launchUnknown) {
    job.launch_unknown = failure!.reason || reason || 'launch state unknown';
    if (!job.dispatch_code) job.dispatch_code = 'launch_unknown';
  }
  let failedStatus: JobStatus | undefined;
  if (failure && (result.preInput || launchUnknown || !fs.existsSync(statusFile))) {
    const outcome = recordFailureExhaustion(hudHome, bundled, dir, job, reason);
    if (outcome.marked) {
      job.exhaustion_marked = true;
      jobCache.invalidateFile(join(dir, jobFiles.job));
    }
    failedStatus = {
      ...result.status,
      state: 'failed',
      harness: job.place?.harness,
      ...(job.bro ? { provider: job.bro.provider === 'chatgpt' ? 'openai' : 'gemini' } : {}),
      exit_reason: launchUnknown && failure.code === 'dispatch_failed' ? 'launch_unknown' : failure.code,
      error: outcome.reason,
      pre_input: result.preInput && !launchUnknown ? true : undefined,
      ...(launchUnknown ? { launch_unknown: job.launch_unknown } : {}),
      ended_at: new Date().toISOString(),
    };
  }
  // Persist final dispatch facts before publishing terminal STATUS so watchers reading STATUS never clobber job.json.
  save(job);
  if (failedStatus) writeCreateStatus(dir, failedStatus);
  publishWorkSummary();
  if (!advanceCursor) return undefined;
  const { row } = readRow(job);
  if (!job.parent_job) session.cursor.set(job.job, row);
  return row;
}

async function withReopenLock<T>(dir: string, run: () => T | Promise<T>) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    // Serialize queued sends and resumes across MCP, land and the watcher.
    const lock = spawnSync('flock', ['-xn', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 1000 });
    if (lock.status === 75) return { ok: false, code: 'worker_reopening' } as const;
    if (lock.status !== 0) return;
    return await run();
  } finally { fs.closeSync(fd); }
}

export async function resumeHeadlessQueue(id: string) {
  const current = findJob(id);
  if (!current?.reaped_at) return;
  const { row, status } = readRow(current, false);
  if (status && headlessFollowupReady(status)) return resumeJob(current, status, row, '', '', undefined, false, false, undefined, true);
}

export async function resumeJob(current: Job, status: JobStatus, row: JobRow, message: string,
  matchKey: string, explicitKey: string | undefined, land: boolean, batch: boolean, answerRequest?: string, automatic = false,
  answeredBy: AnswerActor = 'orchestrator') {
  const dir = directory(current.job);
  return withReopenLock(dir, async () => {
    const latest = findJob(current.job);
    const fresh = readCachedStatus(current.job).status;
    const expected = answerRequest ? 'waiting_orchestrator' : automatic ? status.state : 'closed';
    if (!latest || latest.reaped_at !== current.reaped_at || !fresh || fresh.ended_at !== status.ended_at ||
        fresh.state !== expected || fresh.pid !== status.pid)
      return { ok: false, code: 'worker_reopening' };
    if (!latest.headless && isShellLaunchedWorker(jobCache.readSession(latest.job, { throwOnError: true })?.fields))
      return { ok: false, code: 'shell_worker_unsupported', error: SHELL_WORKER_UNSUPPORTED };
    const pending = latest.headless ? readHeadlessSends(dir) : [];
    if (pending.length && !automatic && !answerRequest) return { ok: false, code: 'worker_reopening' };
    if (automatic && !pending.length) return;
    const result = await reopenJob(latest, fresh, row, message, matchKey, explicitKey, land, batch, answerRequest, automatic, answeredBy);
    const refusal = result?.code === 'pi_placement_conflict' || result?.code === 'missing_resume_instructions' ? result.reason : undefined;
    if (automatic && (!result || refusal) && !fs.existsSync(join(dir, jobFiles.stopRequested)))
      writeCreateStatus(dir, { ...fresh, state: 'failed', exit_reason: refusal ?? 'Could not resume queued headless sends' });
    return result;
  });
}

async function startQueuedResume(id: string, admitted: () => void, pass: QueueAdmissionPass) {
  const dir = directory(id);
  const attempted = await withReopenLock(dir, async () => {
    const job = findJob(id);
    if (!job?.queued_resume || readCachedStatus(id).status?.state !== 'queued') return { started: false };
    const { status, message, matchKey, explicitKey, batch, automatic } = job.queued_resume;
    const result = await reopenJob(job, status, readRow(job, false).row, message,
      matchKey, explicitKey, false, batch, undefined, automatic, 'orchestrator', { admitted, pass });
    if (result && 'queued' in result) return { started: false };
    if (result && 'ok' in result && result.ok) return { started: true };
    const reason = result?.code === 'pi_placement_conflict' || result?.code === 'missing_resume_instructions' ? result.reason
      : result && 'error' in result && result.error || 'Could not reopen the queued native session';
    const restored = removeQueuedJob(dir, readCachedStatus(job.job).status?.state);
    if (automatic && !result && (restored === 'resume_cancelled' || hasHeadlessSends(dir)))
      writeCreateStatus(dir, { ...status, state: 'failed', exit_reason: reason });
    return { started: false, failed: true, reason };
  });
  return attempted && 'started' in attempted ? attempted : { started: false };
}

async function reopenJob(current: Job, status: JobStatus, row: JobRow, message: string,
  matchKey: string, explicitKey: string | undefined, land: boolean, batch: boolean, answerRequest: string | undefined,
  automatic: boolean, answeredBy: AnswerActor = 'orchestrator', promotion?: { admitted: () => void; pass: QueueAdmissionPass }) {
  const { job: id, place: recordedPlace, queued_resume: _queued, ...prior } = current, dir = directory(id);
  let place = recordedPlace;
  const pending = current.headless ? readHeadlessSends(dir) : [];
  const until = answerRequest || automatic || promotion ? Infinity : resumeDeadline(current, status);
  if (!until || Date.now() >= until) return;
  if (current.placement_error) return { ok: false, code: 'invalid_arguments' as const, reason: current.placement_error };
  if (!place || (place.harness !== 'cli' && place.harness !== 'pi') ||
      !fs.statSync(current.cwd, { throwIfNoEntry: false })?.isDirectory()) return;
  const conflict = legacyPiConflict(current);
  if (conflict) return { ok: false, code: 'pi_placement_conflict' as const, reason: conflict };
  const identity = resumeIdentity(current, status);
  if (!identity) return;
  let role: LaunchRole;
  if (current.placement) role = current.placement.role;
  else {
    let recorded: ReturnType<typeof readContract> | undefined;
    try {
      const contract = readContract(dir);
      if (contract.role === current.role) recorded = contract;
    } catch { /* Older workers may not have persisted a contract. */ }
    if (place.harness === 'pi') {
      role = { role: current.role, instructions: recorded?.instructions ?? (current.role === 'imp' ? 'implementer' : current.role) };
      if (!place.pi_role && recorded?.tab) place = { ...place, pi_role: recorded.tab.profile };
    } else {
      const fromArgs = place.agent === 'claude' ? recordedClaudeInstructions(current.launch_agent_args?.at(-1)?.args) : undefined;
      // Use the definition for instructions only; native placement remains the receipt's.
      const instructions = recorded?.instructions ?? fromArgs ?? registry(roleCwd(current)).roles(true).get(current.role)?.instructions;
      if (instructions === undefined) return { ok: false, code: 'missing_resume_instructions' as const,
        reason: `No recorded or defined instructions for legacy CLI role ${current.role}` };
      role = { role: current.role, instructions };
    }
  }
  const priorSession = current.headless ? null : slice(join(dir, jobFiles.session), 8192);
  if ((!current.headless && (!priorSession || priorSession.truncated)) || fs.existsSync(join(dir, jobFiles.stopRequested)) ||
      fs.existsSync(join(dir, jobFiles.closeRequested))) return;
  const priorTurn = current.cli ? readTurn(dir) : null;
  if (current.cli && !priorTurn) return;
  const oldTask = activeTasks.get(id);
  if (oldTask && !(answerRequest && jobCallerPane(current) === oldTask.pane && taskFence(current) === oldTask.fence)) sampleTask(oldTask);
  const carryTask = oldTask && !land && activeTasks.get(id) === oldTask && oldTask.view.status === 'working'
    ? oldTask : undefined;
  const key = explicitKey ?? `${matchKey}:${randomBytes(8).toString('hex')}`;
  const outcome = { key, ...(explicitKey === undefined ? { derived_key: matchKey } : {}),
    recorded_at: new Date().toISOString(), exit_code: null as number | null, stderr_tail: '', resumed: true as const };
  const delivered = pending.map(({ text: _, ...receipt }) => ({ ...receipt, resumed: true as const }));
  // Answering a headless land repair resumes that repair, not a new independent job turn.
  const answeringLand = answerRequest && current.land_turn?.startsWith('land:');
  const isFlakeAuto = current.auto_land === true;
  const next: Job = { ...prior, job: id, place, reaped_at: undefined, land_turn: land ? key : answeringLand ? current.land_turn : undefined,
    ticket_queue: land || automatic || answeringLand ? current.ticket_queue : undefined,
    ...(isFlakeAuto ? {
      auto_land: land || automatic || answerRequest ? current.auto_land : false,
      auto_land_blocked: land || automatic || answerRequest ? current.auto_land_blocked : undefined,
    } : {}),
    workflow: automatic || answerRequest || (land && isComposedId(current.workflow)) ? current.workflow : undefined,
    batch_flow: automatic || answerRequest ? current.batch_flow : undefined,
    headless_task_fence: automatic ? taskFence(current) : undefined,
    send_outcomes: [...(current.send_outcomes ?? []), ...delivered, ...(automatic ? [] : [outcome])] };
  const answerFile = answerRequest && join(dir, jobFiles.qa, `${answerRequest}.answer.md`);
  const answer = message;
  const writeAnswer = () => {
    if (!answerFile) return;
    writePrivateFile(answerFile, answer, { exclusive: true, mkdir: false });
    jobCache.invalidateQa(id);
  };
  if (answerRequest) {
    const { openIds, allQuestionFiles } = jobCache.readQa(dir);
    if (!openIds.includes(answerRequest)) return { ok: false, code: 'question_not_open' };
    if (openIds.length > 1) {
      writeAnswer();
      recordQuestionAnswer(dir, answerRequest, answeredBy, jobCache);
      if (carryTask) { carryTask.seenQuestions.add(`${answerRequest}.md`); extendTask(carryTask, current); }
      return { ok: true, written: true };
    }
    if (!current.answered_by?.[answerRequest]) next.answered_by = { ...current.answered_by, [answerRequest]: answeredBy };
    if (allQuestionFiles.length > 1)
      message = `Answer to ${answerRequest}: ${message}\nOther decisions are in ${join(dir, jobFiles.qa)}.`;
  }
  const queuedMessage = message;
  if (pending.length) message = [message, ...pending.map(({ text }) => text)].filter(Boolean).join('\n\n');
  // A previous runner's in-memory ready watches ended with its turn. Carry the facts,
  // not the report bodies, into the native continuation; hud_sonic wait still collects.
  if (current.headless) {
    for (const child of headlessSonicChildren(dir)) if (!fs.existsSync(join(child.dir, 'sonic-collected'))) {
      const note = child.state === 'settled' && child.reason ? ` (${child.reason})` : '';
      message += `\n\nSonic ${child.id} ${child.state === 'open' ? 'still running' : child.state}${note}. Collect its result with hud_sonic (wait: ["${child.id}"]).`;
    }
  }
  const pidFile = join(dir, jobFiles.supervisorPid);
  const tabCli = current.cli && !current.headless;
  const priorPid = tabCli ? jobCache.readPid(pidFile) : null;
  const counted = !answerRequest && isCountedJob(next);
  const reserve = (probe?: HerdrWorkerPreflight) => {
    const queuedStatus = promotion && readCachedStatus(id).status;
    if (promotion && queuedStatus?.state !== 'queued') return false;
    if (counted) {
      const settings = loadConcurrencySettings(), working = workingJobs();
      if (!queueCapacity(promotion?.pass, settings, working)) return false;
      const reason = workerLimit(settings, working, next.role) || poolLimit(settings, working, next);
      if (reason) {
        if (!promotion) {
          if (Buffer.byteLength(queuedMessage) > 64 * 1024) return 'queue_full';
          save({ ...current, queued_at: outcome.recorded_at, queued_resume: { status, message: queuedMessage, matchKey, explicitKey, batch, automatic } });
          fs.rmSync(join(dir, QUEUE_START_MARKER), { force: true }); // Stale marker from the original launch.
          writeCreateStatus(dir, { state: 'queued', reason });
        } else if (queuedStatus && queuedStatus.reason !== reason) writeCreateStatus(dir, { ...queuedStatus, reason });
        return false;
      }
    }
    if (needsHerdr(place, next.headless)) {
      if (!probe) return NEED_HERDR_PING;
      if (probe.kind === 'no_answer') {
        if (!promotion) return herdrRetry(probe.reason);
        promotion.pass.retryHerdr = true;
        if (queuedStatus && queuedStatus.reason !== HERDR_WAIT_REASON) writeCreateStatus(dir, { ...queuedStatus, reason: HERDR_WAIT_REASON });
        return false;
      }
      const refusal = herdrRefusal(probe);
      if (refusal) return { ok: false as const, code: refusal.code, error: refusal.stderr };
    }
    if (promotion && !claimQueued(dir)) return false;
    // The final answer is coupled to native resume; leave it open if the preflight refused.
    writeAnswer();
    // Retire the old tab before publishing the new working turn.
    if (tabCli) fs.rmSync(pidFile, { force: true });
    if (priorSession) fs.unlinkSync(join(dir, jobFiles.session));
    writeCreateStatus(dir, { state: 'working' });
    save(next, true);
    return true;
  };
  const { decision: admitted } = await afterHerdrPing(async probe => counted
    ? withAbstractLock('concurrency', hudHome, () => reserve(probe), { timeoutMs: 10_000 }) : reserve(probe),
  () => promotion ? promotion.pass.herdr ??= herdrWorkerPreflight() : herdrWorkerPreflight());
  if (typeof admitted === 'object') return admitted;
  if (admitted === 'queue_full') return { ok: false, code: admitted };
  if (!admitted) {
    ensureWatcher();
    if (!session.taskClient && !automatic && !promotion) void ensureQueueWatcher(jobCallerPane(current), hudHome);
    return { ok: true, sent: false, queued: true, job: id, continuation: 'resumed' as const };
  }
  promotion?.admitted();
  const taskEntry = session.taskClient && !next.batch_flow && !land && !carryTask ? beginTask(next, row.report_mtime, answerRequest) : undefined;
  const result = await launchPlace(next, role, next.place!, dir, message, undefined, undefined, { resume: { ...identity, message } });
  if (result.exit_code !== 0 && (result.preInput || result.launchUnknown)) {
    const failure = launchFailure(result);
    const diagnostic: ResumeFailure = {
      at: new Date().toISOString(),
      place: current.place_key ?? place.agent ?? place.harness,
      code: result.launchUnknown && failure.code === 'dispatch_failed' ? 'launch_unknown' : failure.code,
      reason: failure.reason,
    };
    if (answerFile) { fs.unlinkSync(answerFile); jobCache.invalidateQa(id); }
    if (priorTurn) saveTurn(dir, priorTurn);
    const touched = findJob(id);
    save({
      ...prior, job: id, place,
      read_at: touched?.read_at ?? current.read_at,
      read_report_stamp: touched?.read_at ? touched.read_report_stamp : current.read_report_stamp,
      observed_at: touched?.observed_at ?? current.observed_at,
      resume_failures: [...(current.resume_failures ?? []).slice(-4), diagnostic],
      ...(result.launchUnknown ? { launch_unknown: failure.reason } : {}),
    }, true);
    writeCreateStatus(dir, status);
    if (priorSession) {
      writePrivateFile(join(dir, jobFiles.session), priorSession.text, { mkdir: false });
      jobCache.invalidateFile(join(dir, jobFiles.session));
    }
    if (priorPid !== null) {
      writePrivateFile(pidFile, `${priorPid}\n`, { mkdir: false });
      jobCache.invalidateFile(pidFile);
    }
    if (taskEntry) releaseTask(taskEntry);
    const cleaned = result.directRollback ? await cleanupDirectResume(result.directRollback) : !result.cleanupFailed;
    if (cleaned && !result.launchUnknown) return;
    if (carryTask && activeTasks.get(id) === carryTask && batchTasks.get(id) !== carryTask) sampleTask(carryTask);
    return { ok: false, sent: false, job: id, continuation: 'resumed' as const, code: 'send_failed', stderr_tail: failure.stderr_tail };
  }
  const latest = findJobMutable(id) ?? next;
  const recorded = latest.send_outcomes?.find((attempt) => attempt.key === key) ?? outcome;
  recorded.exit_code = result.exit_code;
  const failure = result.exit_code === 0 ? null : launchFailure(result);
  recorded.stderr_tail = failure?.stderr_tail ?? result.stderr;
  save(latest);
  const ok = result.exit_code === 0;
  ensureWatcher();
  if (ok && pending.length) clearHeadlessSends(dir);
  if (carryTask && activeTasks.get(id) === carryTask) {
    if (ok) {
      if (answerRequest) carryTask.seenQuestions.add(`${answerRequest}.md`);
      carryTask.fence = taskFence(latest);
      carryTask.reportBefore = row.report_mtime;
      carryTask.attentionBefore = undefined;
      extendTask(carryTask, latest);
    } else if (batchTasks.get(id) !== carryTask) sampleTask(carryTask);
  }
  if (ok && !session.taskClient && !land) void ensureQueueWatcher(jobCallerPane(latest), hudHome);
  const continuation = 'resumed' as const;
  if (batch) registerBatchTask(taskEntry, latest, ok);
  else {
    const task = finishTask(taskEntry, latest, ok, continuation);
    if (task) return { ...task, job: id, continuation };
  }
  return { ok, sent: ok, ...(answerRequest && { written: true }), job: id, continuation, ...(ok ? {} : { code: 'send_failed', stderr_tail: recorded.stderr_tail }) };
}

const blockedSend = {
  code: 'worker_blocked', queued: false, error: 'The worker was blocked on a client prompt; the message was not queued.',
} as const;

export async function sendJob(id: string, message: string, explicitKey: string | undefined, workingOnly: boolean,
  { land = false, batch = false, dispatcher, selection, advisor }: {
    land?: boolean; batch?: boolean; dispatcher?: Job['dispatcher']; selection?: { project: string; launchId: string }; advisor?: string;
  } = {}) {
  // Owner selections use the hud_send path without ever enrolling in a resume/repair or headless follow-up.
  if (selection) workingOnly = true;
  const selectionRefusal = (job: Job | null, agent?: string) => {
    if (!selection) return;
    if (!job) return 'target_ended';
    if (jobProjectRoot(job) !== selection.project) return 'not_continuable';
    const status = readCachedStatus(id).status;
    if (excerptTargetEnded(job, status) || fs.existsSync(join(directory(id), jobFiles.stopRequested))) return 'target_ended';
    const fields = jobCache.readSession(id)?.fields;
    if (fields?.launchId && fields.launchId !== selection.launchId) return 'target_ended';
    if (status?.state !== 'working' || !excerptTargetSupported(job, fields, herdrEndpoint()) ||
        (agent !== undefined && fields?.primary !== agent)) return 'not_continuable';
  };
  const matchKey = explicitKey ?? derivedKey('send', id, message);
  let current = findJobMutable(id);
  if (selection) {
    const code = selectionRefusal(current);
    if (code) return { ok: false, code };
  }
  if (!current) return { ok: false, code: 'job_not_found' };
  if (current.selection_advisor !== advisor) return { ok: false, code: 'not_continuable' };
  if (current.role === 'sonic' || current.role === 'council' || current.council) return { ok: false, code: 'not_continuable' };
  if (!current.headless && isShellLaunchedWorker(jobCache.readSession(id, { throwOnError: true })?.fields))
    return { ok: false, code: 'shell_worker_unsupported', error: SHELL_WORKER_UNSUPPORTED };
  const dir = directory(current.job);
  const now = Date.now();
  const duplicate = explicitKey === undefined
    ? current.send_outcomes?.find((attempt) => attempt.derived_key === matchKey && withinRetryWindow(attempt.recorded_at, now))
    : sendHistory(current).find((attempt) => attempt.key === explicitKey);
  if (duplicate) {
    const outcome = 'legacy' in duplicate ? undefined : duplicate;
    if (outcome?.exit_code === 0 && !session.taskClient) void ensureQueueWatcher(process.env.HERDR_PANE_ID, hudHome);
    return outcome?.exit_code === 0
      ? { ok: true, sent: false, ...(outcome.resumed ? { job: id, continuation: 'resumed' as const } : {}) }
      : { ok: false, sent: false, ...(outcome?.client_prompt_blocked ? blockedSend : { code: 'send_failed' }),
          ...(outcome && { key: outcome.key, exit_code: outcome.exit_code, stderr_tail: outcome.stderr_tail }) };
  }
  let { row, status, statusAt } = readRow(current);
  if (status?.state === 'queued' && current.queued_resume) {
    return current.queued_resume.matchKey === matchKey && !workingOnly && !land
      ? { ok: true, sent: false, queued: true, job: id, continuation: 'resumed' as const }
      : { ok: false, code: 'worker_reopening' };
  }
  if (!advisor && !land && current.headless && status?.state === 'working') {
    const job = current;
    const queued = await withReopenLock(dir, () => {
      const fresh = readCachedStatus(id).status;
      if (fresh?.state !== 'working') return;
      if (fresh.pid !== status?.pid) return { ok: false, code: 'worker_reopening' };
      if (fs.existsSync(join(dir, jobFiles.stopRequested))) return { ok: false, code: 'not_continuable' };
      const pending = readHeadlessSends(dir);
      if (pending.some(item => explicitKey === undefined ? item.derived_key === matchKey && withinRetryWindow(item.recorded_at, now) : item.key === explicitKey))
        return { ok: true, sent: false, queued: true };
      if (message.includes('\0')) return { ok: false, code: 'invalid_arguments' };
      const key = explicitKey ?? `${matchKey}:${randomBytes(8).toString('hex')}`;
      pending.push({ key, ...(explicitKey === undefined ? { derived_key: matchKey } : {}),
        text: message, recorded_at: new Date(now).toISOString(), exit_code: 0, stderr_tail: '' });
      if (!writeHeadlessSends(dir, pending)) return { ok: false, code: 'queue_full' };
      const task = activeTasks.get(id);
      if (task?.view.status === 'working' && task.fence === taskFence(job)) extendTask(task, job);
      return { ok: true, sent: true, queued: true };
    });
    if (queued) return queued;
    current = findJobMutable(id) ?? current;
    ({ row, status, statusAt } = readRow(current));
  }
  if (current.headless && !row.open_questions && hasHeadlessSends(dir) && headlessFollowupReady(status))
    return { ok: false, code: 'worker_reopening' };
  const closingPi = current.resume_s !== undefined && row.state === 'idle_grace' && !row.open_questions && piReportSettlement(dir, current, status);
  if (!workingOnly && !row.open_questions && (closingPi || (closedReport(current, status) && !current.reaped_at && (current.headless || primary(id))))) {
    ensureWatcher();
    // Never replace a SESSION receipt while the watcher still owns that tab and process tree.
    const ready = await waitUntilFs({ targets: [{ dir }], timeoutMs: 30_000, check: ({ timedOut }) => {
      const latest = findJobMutable(id);
      if (!latest || latest.reaped_at || timedOut) return { done: true, value: latest?.reaped_at ? latest : null };
      return { done: false };
    } });
    if (!ready) return { ok: false, code: 'worker_closing' };
    current = ready;
    ({ row, status, statusAt } = readRow(current));
  }
  const state = row.state ?? '';
  const repairKey = derivedKey('repair', id, matchKey);
  if (!workingOnly && !row.open_questions && closedReport(current, status)) {
    if (!land && !advisor) {
      const prior = jobs().find((job) => job.request_key === repairKey &&
        (explicitKey !== undefined || withinRetryWindow(job.created_at, now)));
      if (prior) {
        supersedeTask(id, `continued as repair job ${prior.job}`);
        return { ...created(prior), continued_as: prior.job, continuation: 'repair' as const };
      }
    }
    if (status && current.reaped_at) {
      const resumed = await resumeJob(current, status, row, message, matchKey, explicitKey, land, batch);
      if (resumed) return resumed;
    }
    if (land) return { ok: false, code: 'not_continuable' };
  }
  if (advisor) return { ok: false, code: 'not_continuable' }; // Never repair an advisor into a different conversation.
  if (!workingOnly && !land && !row.open_questions && (closedReport(current, status) ||
      (state === 'closed' && status?.exit_reason === REPORT_READ_EXIT) ||
      (current.resume_s === undefined && (state === 'idle_grace' || (state === 'closed' && status?.exit_reason === 'settled')) &&
        piReportSettlement(dir, current, status)))) {
    const repair = await dispatchJob({ ...jobOptions(current), task: message, request_key: repairKey },
      process.env.HERDR_PANE_ID, { repair: { source: current, derived: explicitKey === undefined }, batch, dispatcher });
    const continued_as = 'job' in repair ? repair.job : isTaskReply(repair) ? tasks.get(repair.taskId)?.job : undefined;
    if (continued_as) supersedeTask(id, `continued as repair job ${continued_as}`);
    return { ...repair, continuation: 'repair' as const, ...(continued_as ? { continued_as } : {}) };
  }
  const agent = primary(current.job);
  // A working pi or CLI job queues the message (the worker takes it after its current step); a settled one
  // continues in its idle grace when the role allows (owner, 2026-11-11).
  const queued = !land && ['working', 'waiting_helper', 'waiting_orchestrator'].includes(state);
  const readReport = row.report_mtime !== null && !row.report_unread;
  if (
    current.bro ||
    current.jev ||
    !agent ||
    !(queued || (!workingOnly && state === 'idle_grace' && !readReport &&
      (current.placement?.canContinue ?? registry(roleCwd(current)).roles().get(current.role)?.can_continue)))
  )
    return { ok: false, code: 'not_continuable' };
  const oldTask = activeTasks.get(id);
  if (oldTask) sampleTask(oldTask);
  const carryTask = oldTask && !land && activeTasks.get(id) === oldTask && oldTask.view.status === 'working'
    ? oldTask : undefined;
  // Record the attempt first. A fresh derived send needs its own key for CLI turn tracking.
  const key = explicitKey ?? `${matchKey}:${randomBytes(8).toString('hex')}`;
  const recorded_at = new Date().toISOString();
  const outcome: SendOutcome = { key, ...(explicitKey === undefined ? { derived_key: matchKey } : {}), recorded_at,
    exit_code: null, stderr_tail: '' };
  current.land_turn = land ? key : undefined;
  // A note queued into a working turn leaves that turn with its queue; only a new turn is taken over.
  if (!land && !queued) {
    delete current.ticket_queue; delete current.batch_flow; delete current.workflow;
    if (current.auto_land === true) {
      current.auto_land = false;
      delete current.auto_land_blocked;
    }
  }
  (current.send_outcomes ??= []).push(outcome);
  save(current);
  // Read the rollback baseline at mutation time, with no pane query between it and the write.
  const submission = current.cli ? await beginPrompt(dir, { send: { key, pid: process.pid, start: procStat(process.pid)?.start ?? null } }) : null;
  const turn = submission?.turn;
  if (selection) {
    const latest = findJobMutable(id);
    const code = selectionRefusal(latest, agent);
    if (code) {
      if (submission) await endPrompt(dir, submission, true);
      const fresh = findJobMutable(id);
      const attempted = fresh?.send_outcomes?.find(item => item.key === key);
      if (fresh && attempted) { attempted.exit_code = -1; save(fresh); }
      return { ok: false, code };
    }
  }
  const taskEntry = session.taskClient && !current.batch_flow && !workingOnly && !land && !carryTask
    ? beginTask(current, row.report_mtime, undefined, row, statusAt) : undefined;
  const result = await run('herdr', ['agent', 'prompt', agent, turn ? withDonePrompt(message, bundled, dir, turn, current.cli!.agent) : message]);
  const blocked = result.exit_code !== 0 && launchFailure(result).code === 'agent_blocked';
  const refused = blocked || refusedBeforeInput(result);
  if (submission) await endPrompt(dir, submission, refused);
  const latest = findJobMutable(id) ?? current;
  const attempted = latest.send_outcomes?.find((attempt) => attempt.key === key) ?? outcome;
  attempted.exit_code = result.exit_code;
  attempted.stderr_tail = result.stderr;
  if (blocked) attempted.client_prompt_blocked = true;
  // Pi settlement also uses a send-time baseline. Keep it unchanged on confirmed refusals.
  if (!current.cli && !refused) latest.pi_sent_at = recorded_at;
  save(latest);
  if (!selection && !session.taskClient && result.exit_code === 0) void ensureQueueWatcher(process.env.HERDR_PANE_ID, hudHome);
  if (!selection && result.exit_code === 0 && current.cli) {
    const supPid = supervisorPid(dir, status);
    if (
      supPid &&
      !supervisorAlive(supPid) &&
      workerAlive(
        typeof status?.pid === 'number' ? status.pid : null,
        typeof status?.pid_start_time === 'string' ? status.pid_start_time : null
      ) === true
    ) {
      spawnCliSupervisor(dir);
    }
  }
  const ok = result.exit_code === 0;
  if (carryTask && activeTasks.get(id) === carryTask) {
    // Follow only this send's fence; a failed send can advance it only for a CLI prompt that may have reached the worker.
    const fence = taskFence(latest);
    if (fence === (turn ? turnToken(turn) : key)) {
      carryTask.fence = fence;
      carryTask.reportBefore = row.report_mtime;
      carryTask.attentionBefore = needsAttention(row) ? (statusAt ?? undefined) : undefined;
      if (ok) extendTask(carryTask, latest);
      else persistTask(carryTask);
    }
    if (!ok) {
      if (batchTasks.get(id) === carryTask) claimTask(carryTask, latest);
      else if (sampleTask(carryTask).status === 'working') claimTask(carryTask, latest);
    }
  }
  if (batch) {
    registerBatchTask(taskEntry, latest, ok);
  } else {
    const response = finishTask(taskEntry, latest, ok);
    if (response) return response;
  }
  if (!ok && oldTask && !carryTask && sampleTask(oldTask).status === 'working') claimTask(oldTask, latest);
  return {
    ...(ok ? (queued ? { queued: true } : {}) : selection && refused &&
      (launchFailure(result).code === 'agent_not_found' || selectionRefusal(findJob(id)) === 'target_ended')
      ? { code: 'target_ended' } : blocked ? blockedSend : { code: 'send_failed' }),
    ok, sent: ok,
    exit_code: result.exit_code,
    stderr_tail: result.stderr,
  };
}

/** Detached land helper only: repair the existing branch, without widening public retry_of eligibility. */
export async function dispatchLandRepair(id: string, cwd: string, task: string, key: string, pane: string | null, ticketQueue?: string) {
  const source = findJob(id);
  if (!source || source.cwd !== cwd) throw Error('Repair source checkout changed');
  if (source.role === 'sonic') throw Error('Sonic cannot continue; dispatch a new query');
  const { row, status } = readRow(source, false);
  if (row.open_questions || !['idle_grace', 'done', 'closed'].includes(row.state ?? ''))
    throw Error(`Repair source needs attention: ${id}`);
  const deadline = typeof status?.idle_deadline_at === 'string' ? Date.parse(status.idle_deadline_at) : Infinity;
  if (source.route?.tier !== 'light' && (closedReport(source, status) || (row.state === 'idle_grace' && Date.now() < deadline))) {
    const sent = await keyLock(`job:${id}`, () => sendJob(id, task, key, false, { land: true }));
    if ('sent' in sent && sent.sent) return id;
    if (!('code' in sent) || sent.code !== 'not_continuable') { releaseLandTurn(id, key); throw Error(`Repair send failed: ${id}`); }
  }
  const args = { ...jobOptions(source), cwd: sharedRoot(cwd), isolation: 'none', retry_of: id, task, on: undefined,
    ...(source.route?.tier === 'light' && { mode: undefined }) };
  // A closed but successfully settled job isn't a public retry target. Use the same keyed create path,
  // retaining retry provenance and the original checkout rather than starting at a clean main tip.
  const workflowId = isComposedId(ticketQueue) ? ticketQueue : undefined;
  const dispatcher = workflowId ? source.dispatcher : ticketQueue ? readTicketQueue(hudHome, ticketQueue)?.dispatcher : undefined;
  const result = await keyLock(`request:${key}`, () => dispatchWithKey(args, pane ?? jobCallerPane(source), key, false,
    undefined, undefined, { retry_of: id }, { landCwd: cwd, sourceJob: source, ticketQueue: workflowId ? undefined : ticketQueue, ticketRoot: source.ticket_root, dispatcher,
      ...(workflowId && { workspace: source.herdr_workspace, workflow: { id: workflowId, cheap: source.workflow_cheap === true, canAdmit: () => true } }) }));
  if ('job' in result && result.job && !('ok' in result && result.ok === false)) return result.job;
  throw Error(`Could not dispatch landing repair: ${'code' in result ? result.code : 'no job'}`);
}

export function releaseLandTurn(id: string, key: string) {
  const job = findJobMutable(id);
  if (job?.land_turn === key) { delete job.land_turn; save(job); }
}
