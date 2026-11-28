/** One detached runner per headless turn. Sonic is one-shot; other roles reopen their job's session. */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureJobWatcher } from './watch-pid.js';
import { hasHeadlessSends, noHeadlessReport } from './headless-sends.js';
import { lastTurnError, missingRunnerReceipt, observeOwnExit, parentStartedAt, recordRunnerDeath, salvageableSonicFinalText } from './sonic-failure.js';
import { sonicSession } from './sonic-session.js';
import { briefPrompt } from './brief-prompt.js';
import { binScript, jobFiles } from './paths.js';
import type { Job, JobStatus } from './job-contracts.js';
import { publishRunnerLifetime } from '../utils/runner-lifetime.js';
import { procStat, readBootId } from '../utils/proc.js';
import { readFileBounded, readJsonBounded, readJsonFile, writeJsonPrivate, writePrivateFile } from '../utils/atomic-fs.js';
import { cliStreamSession } from '../roles/job-sessions.js';
import { killDescendantTree, rememberWorkerTree, sonicRoot } from '../roles/worker-tree.js';
import { readDone, readTurn, receiptForTurn, reportSignature } from '../roles/cli-turn.js';
import { REPORT_SETTLED_EXIT } from './cli-judge.js';
import { waitUntilFs } from '../utils/fs-wait.js';
import { progress } from '../worker/progress.js';
import { headlessSonicChildren, SALVAGED_SONIC_REASON } from '../worker/sonic-jobs.js';
import { monitorSonic, sonicLimitDefaults, type SonicLimits, type SonicStop } from './sonic-policy.js';

export function startHeadlessProcess(dir: string, job: Job, args: string[], session?: { file?: string; id?: string; initialId?: string }, limits?: SonicLimits) {
  // GIT_OPTIONAL_LOCKS: a killed `git status` would leave a stale index.lock in the worker's checkout.
  const env: NodeJS.ProcessEnv = { ...process.env, HUD_HOME: dirname(dirname(dir)), HUD_JOB_DIR: dir, GIT_OPTIONAL_LOCKS: '0' };
  if (session?.file && session.id) env.HUD_RESUME_SESSION_ID = session.id;
  else delete env.HUD_RESUME_SESSION_ID;
  if (job.cli?.agent === 'claude') {
    // Like a worker tab, this is a separate Claude session, not a nested Claude invocation.
    delete env.CLAUDECODE;
    if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = resolve(env.CLAUDE_CONFIG_DIR);
  }
  delete env.HERDR_PANE_ID;
  delete env.HERDR_ENV;
  const fds: number[] = [];
  const created: string[] = [];
  try {
    const { O_WRONLY, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    for (const name of [jobFiles.sonicStdout, jobFiles.sonicStderr]) {
      const path = join(dir, name);
      const fd = fs.openSync(path, session?.id ? O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK : 'wx', 0o600);
      fds.push(fd);
      if (!session?.id) created.push(path);
      if (!fs.fstatSync(fd).isFile()) throw Error('worker log is not a regular file');
    }
    const child = spawn(process.execPath, [binScript('sonic-run'), dir, ...args], { cwd: job.cwd, env, detached: true,
      stdio: ['pipe', fds[0]!, fds[1]!] });
    child.once('error', () => {}); // A failed spawn has no PID; a failed handshake never starts the harness.
    child.stdin!.on('error', () => {});
    child.unref();
    try {
      const pid = child.pid, start = pid && procStat(pid)?.start, boot = readBootId();
      if (!pid || !start || !boot) throw Error('cannot identify sonic runner');
      if (session?.id) {
        fs.rmSync(join(dir, jobFiles.sonicExit), { force: true });
        if (!job.cli) {
          fs.rmSync(join(dir, jobFiles.done), { force: true });
          fs.rmSync(join(dir, 'pi-quota'), { force: true });
        }
      }
      const status: JobStatus = { state: 'working', slot: session ? 'headless' : 'sonic', task_dir: dir, role: job.role,
        ...(job.cli ? { harness: 'cli', agent: job.cli.agent, agent_session_id: session?.id ?? session?.initialId }
          : { harness: 'pi', session_file: session?.file, session_id: session?.id }),
        stdout_start: fs.fstatSync(fds[0]!).size, ...(limits && { sonic_limits: limits }),
        pid, pid_start_time: start, boot_id: boot, started_at: new Date().toISOString(), parent_started_at: parentStartedAt(dir, job) };
      child.once('exit', (code, signal) => recordRunnerDeath(dir, { pid, pid_start_time: start, boot_id: boot }, code, signal));
      writeJsonPrivate(join(dir, jobFiles.status), status, { mkdir: false });
      const capture = rememberWorkerTree(dir, status);
      if (capture.issue || !capture.snapshot) throw Error(capture.issue ?? 'cannot capture sonic runner');
      child.stdin!.end('start');
    } catch (error) { child.stdin!.destroy(); throw error; }
  } catch (error) {
    // A subsequent attempt can start another headless place. Only remove files this failed launch created.
    for (const path of created) fs.rmSync(path, { force: true });
    throw error;
  } finally { for (const fd of fds) fs.closeSync(fd); }
}

type HeadlessExit = { code: number | null; signal?: string | null; paused?: boolean; error?: string; agent_session_id?: string };

async function launchTurn(dir: string, argv: string[], status: JobStatus, command: string,
  onChild: (child: { pid: number; start: string } | undefined) => void, options?: { cwd: string; env: NodeJS.ProcessEnv }) {
  const pause = join(dir, jobFiles.pauseRequested);
  if (status.harness === 'cli') fs.rmSync(pause, { force: true }); // A fresh handoff for each native turn.
  const child = spawn(command, argv, { ...options, stdio: ['ignore', 'inherit', 'inherit'] });
  const exit = new Promise<HeadlessExit>(resolve => {
    child.once('error', error => { onChild?.(undefined); resolve({ code: null, error: error.message }); });
    child.once('exit', (code, signal) => { onChild?.(undefined); resolve({ code, signal }); });
  });
  if (child.pid) {
    const capture = rememberWorkerTree(dir, status);
    if (capture.issue || !capture.snapshot) {
      child.kill('SIGKILL');
      throw Error(capture.issue ?? 'cannot capture sonic child');
    }
    const start = procStat(child.pid)?.start;
    if (start) onChild?.({ pid: child.pid, start });
  }
  if (status.harness !== 'cli') return exit;
  const controller = new AbortController();
  let escalation;
  try {
    const ended = await Promise.race([exit, waitUntilFs<'pause'>({ signal: controller.signal, timeoutMs: Infinity,
      targets: [{ dir, filter: name => !name || name === jobFiles.pauseRequested }],
      check: () => fs.existsSync(pause) ? { done: true, value: 'pause' as const } : { done: false },
    })]);
    if (ended !== 'pause') return ended;
    // The question and ancestry snapshot are durable. End the native process, not the runner;
    // the watcher reaps its descendants before allowing hud_respond to reopen the session.
    child.kill('SIGTERM');
    escalation = setTimeout(() => child.kill('SIGKILL'), 1000);
    return { ...await exit, paused: true };
  } finally { controller.abort(); clearTimeout(escalation); }
}

async function launchClaudeAdvisor(dir: string, argv: string[], status: JobStatus, onChild: Parameters<typeof launchTurn>[4]) {
  // Ignore TMPDIR: it may point into a checkout. Keep the recorded job cwd for HUD attribution only.
  const root = fs.realpathSync('/tmp'), source = process.cwd();
  if (source === '/' || root === source || root.startsWith(`${source}/`)) throw Error('no temporary cwd outside the advisor source project');
  const cwd = fs.mkdtempSync(join(root, 'hud-claude-advisor-'));
  const env = { ...process.env, PWD: cwd, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' };
  try { return await launchTurn(dir, argv, status, 'claude', onChild, { cwd, env }); }
  finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

/** Run in the owned runner, after the dispatch handshake. Capture the child before a crash could orphan it. */
export async function runHeadlessTurn(dir: string, argv: string[]) {
  // No input until dispatch has durably bound this runner to STATUS. A lost launcher closes the pipe.
  await publishRunnerLifetime(dir);
  let go = '';
  for await (const chunk of process.stdin) go += chunk;
  if (go !== 'start') return;
  const status = readJsonBounded(join(dir, jobFiles.status), 8192) as JobStatus;
  observeOwnExit(dir, status);
  const agent = status.harness === 'cli' ? status.agent : undefined;
  const offset = agent ? fs.fstatSync(1).size : 0;
  if (!agent) process.umask(0o077); // Pi creates and appends its native session file.
  const session = sonicSession(dir), resuming = status.slot === 'sonic' && fs.existsSync(session);
  // Wake a replacement watcher if the original died while the harness was running. The watcher is
  // the sole terminal writer, even when the dispatcher's MCP connection is already gone.
  const wake = () => ensureJobWatcher(dirname(dirname(dir)));
  let activeChild: { pid: number; start: string } | undefined;
  let killingTool = false;
  const stopTools = new AbortController();
  const inspect = status.slot === 'sonic' && monitorSonic(dir, status.sonic_limits ?? sonicLimitDefaults, Date.parse(status.started_at!));
  const timer = inspect ? setInterval(() => {
    if (killingTool) return;
    const result = inspect(Date.now());
    if (result.stop) {
      writeJsonPrivate(join(dir, jobFiles.sonicStop), result.stop, { mkdir: false });
      clearInterval(timer);
      wake();
    } else if (result.killTool) {
      killingTool = true;
      const target = activeChild;
      if (result.progress) {
        progress({ dir }, result.progress, 'checkpoint');
        wake();
      }
      void (async () => {
        try {
          if (target) {
            rememberWorkerTree(dir, status);
            await killDescendantTree(target.pid, target.start, { dir, signal: stopTools.signal });
          }
        } catch { /* Best-effort tool cleanup; a still-stuck call stops as stalled on the next window. */ }
        finally { killingTool = false; }
      })();
    } else if (result.progress) {
      progress({ dir }, result.progress, 'checkpoint');
      wake();
    }
  }, 1000) : undefined;
  try {
    const onChild = (child: typeof activeChild) => { activeChild = child; };
    const advisor = agent === 'claude' && (readJsonFile(join(dir, jobFiles.job)) as Job).selection_advisor;
    let result = advisor ? await launchClaudeAdvisor(dir, argv, status, onChild)
      : await launchTurn(dir, argv, status, agent ?? 'pi', onChild);
    // JSON mode emits the session header before input. Only retry a rejected Sonic open,
    // never replay work after Pi may already have taken the continuation.
    if (resuming && result.code !== null && result.code !== 0 && fs.statSync(join(dir, jobFiles.sonicStdout)).size === 0 &&
        Date.now() < headlessDeadline(status) && ![jobFiles.stopRequested, jobFiles.sonicStop, jobFiles.sonicTimeout].some(f => fs.existsSync(join(dir, f)))) {
      fs.renameSync(session, `${session}.rejected`);
      result = await launchTurn(dir, [...argv.slice(0, -1), briefPrompt(join(dir, jobFiles.brief))], status, 'pi', onChild);
    }
    if (agent && (result.code === 0 || result.paused)) {
      try {
        const stdout = fs.fstatSync(1);
        result.agent_session_id = cliStreamSession(join(dir, jobFiles.sonicStdout), agent, offset, stat => {
          if (stat.dev !== stdout.dev || stat.ino !== stdout.ino) throw Error('worker log changed');
        });
      } catch (error) { result.error = (error as Error).message; }
    }
    writeJsonPrivate(join(dir, jobFiles.sonicExit), { ...result, at: Date.now() }, { mkdir: false });
    wake();
  } finally { clearInterval(timer); stopTools.abort(); }
}

export const headlessDeadline = (status: Partial<JobStatus>) => status.slot === 'headless' ? Infinity : Date.parse(status.started_at!) + (status.sonic_limits ?? sonicLimitDefaults).max_s * 1000;

function readPiQuota(dir: string): string | null {
  try {
    const { bytes } = readFileBounded(join(dir, 'pi-quota'), 4096);
    const text = bytes.toString('utf8').replace(/[\r\n\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    return text || 'Provider quota exceeded';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function sonicExit(dir: string, status: Partial<JobStatus>, asking = false):
    Pick<JobStatus, 'state' | 'exit_reason' | 'agent_session_id' | 'declared_report_sig'> | null {
  if (fs.existsSync(join(dir, jobFiles.stopRequested))) return { state: 'stopped', exit_reason: 'stopped' };
  const deadline = headlessDeadline(status);
  const timeout = { state: 'failed', exit_reason: 'timeout' } as const;
  if (fs.existsSync(join(dir, jobFiles.sonicTimeout))) return timeout;
  try {
    const reason = readJsonBounded(join(dir, jobFiles.sonicStop), 1024) as SonicStop;
    return { state: 'failed', exit_reason: reason };
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // Check the exit receipt after observing liveness (the runner publishes it before exiting).
  const root = sonicRoot(dir, status.pid!, status.pid_start_time!, status.boot_id);
  let exit;
  try { exit = readJsonBounded(join(dir, jobFiles.sonicExit), 4096) as HeadlessExit & { at: number }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // An elapsed deadline after reboot does not show that the old runner timed out.
    if (root !== 'previous-boot' && Date.now() >= deadline) return timeout;
    return root === 'gone' || root === 'previous-boot' ? { state: 'failed', exit_reason: missingRunnerReceipt } : null;
  }
  if (exit.at >= deadline) return timeout;
  const agent = status.harness === 'cli' ? status.agent : undefined;
  if (!agent) {
    const quotaReason = readPiQuota(dir);
    if (quotaReason) return { state: 'failed', exit_reason: quotaReason };
  }
  if ((exit.code !== 0 && !(agent && asking && exit.paused)) || exit.error)
    return { state: 'failed', exit_reason: exit.error || lastTurnError(dir, status) || `${agent ?? 'pi'} exited: ${exit.signal || exit.code}`,
      ...(agent && { agent_session_id: null }) };
  if (agent) {
    const id = exit.agent_session_id;
    if (!id || (status.agent_session_id && status.agent_session_id !== id))
      return { state: 'failed', agent_session_id: null, exit_reason: lastTurnError(dir, status) ?? (status.agent_session_id
        ? `${agent} did not open the recorded session` : `${agent} exited without a native session ID`) };
    if (asking) return { state: 'waiting_orchestrator', agent_session_id: id };
    const turn = readTurn(dir), done = readDone(dir);
    return turn && receiptForTurn(turn, done) && done.report_sig === reportSignature(dir)
      ? { state: 'closed', exit_reason: REPORT_SETTLED_EXIT, agent_session_id: id, declared_report_sig: done.report_sig }
      : { state: 'failed', exit_reason: lastTurnError(dir, status) ?? noHeadlessReport(agent), agent_session_id: id };
  }
  if (asking) return { state: 'waiting_orchestrator' };
  const sig = readDone(dir)?.report_sig;
  if (sig && sig === reportSignature(dir)) return { state: 'closed', exit_reason: 'settled' };
  const turnError = lastTurnError(dir, status);
  if (turnError) return { state: 'failed', exit_reason: turnError };
  if (status.slot === 'sonic' && status.role === 'sonic' && salvageableSonicFinalText(dir, status) !== null) {
    return { state: 'closed', exit_reason: SALVAGED_SONIC_REASON };
  }
  return { state: 'failed', exit_reason: noHeadlessReport() };
}

export async function killSonicRoot(dir: string, status: Partial<JobStatus>) {
  const root = () => sonicRoot(dir, status.pid!, status.pid_start_time!, status.boot_id);
  const state = root();
  if (state === 'gone' || state === 'previous-boot') return true;
  if (state === 'owned') {
    try { process.kill(status.pid!, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  for (let i = 0; i < 10 && root() !== 'gone'; i++) await delay(20);
  return root() === 'gone';
}

async function stopOne(dir: string) {
  const read = () => (readJsonBounded(join(dir, jobFiles.status), 8192) as JobStatus).state;
  const terminal = (state: string) => ['closed', 'failed', 'stopped'].includes(state);
  if (hasHeadlessSends(dir) || !fs.existsSync(join(dir, jobFiles.status)) || !terminal(read())) {
    const request = () => {
      writePrivateFile(join(dir, jobFiles.stopRequested), '', { mkdir: false });
      ensureJobWatcher(dirname(dirname(dir)));
    };
    request();
    return waitUntilFs<boolean>({ targets: [{ dir, filter: (name) => !name || name === jobFiles.status }], timeoutMs: 10000,
      check: ({ timedOut, reason }) => {
        const done = fs.existsSync(join(dir, jobFiles.status)) && terminal(read());
        if (!done && reason === 'fallback') request(); // Re-signal if watcher startup raced the file event.
        return done || timedOut ? { done: true, value: done } : { done: false };
      } });
  }
  return true;
}

export async function stopSonic(dir: string) {
  if (!await stopOne(dir)) return false;
  // No launcher remains to add children. A paused or already-ended turn may have
  // children outside its last process tree; stop waits for their own verified reaps.
  const children = headlessSonicChildren(dir).filter(child => child.state === 'open');
  return (await Promise.all(children.map(child => stopOne(child.dir)))).every(Boolean);
}
