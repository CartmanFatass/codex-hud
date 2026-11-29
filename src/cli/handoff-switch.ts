import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readGitCheckoutRoot } from '../collectors/git.js';
import { getHudHome } from '../hud-home.js';
import { parseDirectStartReply, waitDirectReady, type DirectStartIdentity } from '../mcp/dispatch/direct-exec.js';
import { directExecEnv } from '../mcp/dispatch/proc.js';
import { handoffPaneId, handoffs, readHandoff, writeHandoff, type Handoff } from '../roles/handoff-state.js';
import { herdrId } from '../roles/herdr-run.js';
import { readPiLaunch } from '../roles/pi-launch.js';
import { herdrEndpoint, request } from '../runtime/herdr-socket.js';
import { tryAbstractLock } from '../utils/abstract-lock.js';
import { isProcAlive, isValidPid, procStat, readProcCmdline, readProcCwd, readProcEnviron } from '../utils/proc.js';
import { installationRoot } from './compat.js';
import { handoffArtifact } from './handoff.js';
import type { HudIO } from './hud.js';
import { CliError } from './private-home.js';

type Main = DirectStartIdentity & { workspace: string; kind: string };
const rpc = (env: NodeJS.ProcessEnv) => (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
  request(method, params, { env, timeoutMs });
const fail = (reason: string): never => { throw new CliError(`handoff: ${reason}`); };
const clientCommand = (kind: string, arg: string) => [kind, `${kind}.js`].includes(basename(arg)) ||
  kind === 'pi' && /\/pi-coding-agent\/dist\/(?:bundle\/)?cli\.js$/.test(arg) ||
  kind === 'claude' && /\/claude-code\/cli\.js$/.test(arg);

async function mainProcess(call: ReturnType<typeof rpc>, paneId: string, expected?: DirectStartIdentity): Promise<Main> {
  const target = { pane_id: paneId };
  const pane = (await call('pane.get', target))?.result?.pane;
  if (!pane || pane.pane_id !== paneId || !herdrId(pane.tab_id) || !herdrId(pane.terminal_id) || !herdrId(pane.launch_id) ||
      !herdrId(pane.workspace_id) || !pane.agent || !['claude', 'codex', 'pi', 'agy'].includes(pane.agent)) return fail('main pane identity unavailable');
  const kind = pane.agent;
  // pane.get binds layout; the fork exposes the actual PTY root and foreground PIDs via process-info.
  const proc = (await call('pane.process_info', target))?.result?.process_info;
  const bound = (pid: number) => proc?.pane_id === paneId && (pid === proc.shell_pid || proc.foreground_processes?.some(p => p.pid === pid));
  let pid = expected?.pid;
  if (pid === undefined) {
    for (let p = process.ppid; p > 1; p = procStat(p)?.ppid ?? 0) {
      if (!bound(p)) continue;
      if (readProcCmdline(p)?.slice(0, 2).some(arg => clientCommand(kind, arg))) { pid = p; break; }
    }
  }
  const pidStart = isValidPid(pid) && procStat(pid)?.start;
  if (!isValidPid(pid) || !pidStart || !bound(pid) || !isProcAlive(pid, pidStart) || expected &&
      (pane.tab_id !== expected.tabId || pane.terminal_id !== expected.terminalId || pane.launch_id !== expected.launchId || pidStart !== expected.pidStart)) {
    return fail('main process identity changed or could not be verified');
  }
  return { paneId, tabId: pane.tab_id, terminalId: pane.terminal_id, launchId: pane.launch_id, pid, pidStart,
    workspace: pane.workspace_id, kind };
}

type LaunchOptions = {
  switches?: string[];
  values?: string[];
  variadic?: string[];
  sessionSwitches?: string[];
  sessionValues?: string[];
  sessionOptional?: string[];
};

// Only replay options with verified interactive-launch semantics and arity.
const launchOptions: Record<string, LaunchOptions> = {
  claude: {
    switches: ['--allow-dangerously-skip-permissions', '--dangerously-skip-permissions', '--strict-mcp-config',
      '--bare', '--restricted', '--safe-mode', '--disable-slash-commands', '--chrome', '--no-chrome', '--ide', '--verbose'],
    values: ['--model', '--effort', '--fallback-model', '--permission-mode', '--settings', '--setting-sources',
      '--agent', '--agents', '--plugin-dir', '--plugin-url', '--debug-file'],
    variadic: ['--add-dir', '--mcp-config', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--tools'],
    sessionSwitches: ['--continue', '-c', '--fork-session'],
    sessionValues: ['--session-id'],
    sessionOptional: ['--resume', '-r', '--from-pr', '--teleport'],
  },
  codex: {
    switches: ['--oss', '--strict-config', '--approve-for-me', '--dangerously-bypass-approvals-and-sandbox',
      '--dangerously-bypass-hook-trust', '--search', '--no-alt-screen', '--no-daemon'],
    values: ['--config', '-c', '--model', '-m', '--profile', '-p', '--sandbox', '-s', '--ask-for-approval', '-a',
      '--cd', '-C', '--add-dir', '--enable', '--disable', '--local-provider', '--remote', '--remote-auth-token-env'],
    // `resume` and `fork` are positional commands; their IDs and prompts are discarded with the other positionals.
    sessionSwitches: ['--last', '--all', '--include-non-interactive'],
  },
  pi: {
    switches: ['--no-session', '--no-tools', '-nt', '--no-builtin-tools', '-nbt', '--no-extensions', '-ne', '--no-mcp',
      '--no-skills', '-ns', '--no-prompt-templates', '-np', '--no-themes', '--no-context-files', '-nc',
      '--offline', '--verbose', '--approve', '-a', '--no-approve', '-na'],
    values: ['--model', '--models', '--provider', '--thinking', '--tools', '-t', '--exclude-tools', '-xt',
      '--extension', '-e', '--skill', '--prompt-template', '--theme', '--use-theme', '--tui-mode', '--session-dir'],
    sessionSwitches: ['--continue', '-c', '--resume', '-r'],
    sessionValues: ['--session', '--session-id', '--fork'],
  },
  agy: {},
};

function freshArgs(args: string[], kind: string) {
  const options = launchOptions[kind];
  if (!options) return;
  const optionLike = (arg: string) => arg.startsWith('-') && (kind === 'pi' || arg !== '-');
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!optionLike(arg)) continue;
    const flag = arg.split('=', 1)[0], inline = arg !== flag;
    const many = options.variadic?.includes(flag);
    const keepValue = many || options.values?.includes(flag);
    const keep = keepValue || options.switches?.includes(flag);
    const required = keepValue || options.sessionValues?.includes(flag);
    const optional = options.sessionOptional?.includes(flag);
    if (!keep && !required && !optional && !options.sessionSwitches?.includes(flag)) return;
    // Pi only accepts separate values; Claude only accepts `=` on long options.
    if (inline && (kind === 'pi' || (!required && !optional) || (kind === 'claude' && !flag.startsWith('--')))) return;

    // Do not guess whether an option-like token is a value or a separate flag.
    let end = i;
    if (!inline && (required || optional)) {
      if (args[end + 1] !== undefined && !optionLike(args[end + 1])) end++;
      else if (required) return;
    }
    // Claude's space-separated variadics consume every operand up to the next option or `--`.
    if (many && !inline) while (args[end + 1] !== undefined && !optionLike(args[end + 1])) end++;
    if (keep) out.push(...args.slice(i, end + 1));
    i = end;
  }
  return out;
}

function verifiedLaunch(home: string, old: Main, socket: string) {
  try {
    const executable = readlinkSync(`/proc/${old.pid}/exe`);
    if (old.kind === 'pi') {
      const pi = readPiLaunch(home, old.paneId, old.pid, old.pidStart, socket, executable);
      if (pi) {
        const args = freshArgs(pi.args, old.kind);
        return args && { executable, argv: [...pi.node, pi.entry, ...args] };
      }
    }
    const raw = readProcCmdline(old.pid);
    if (!raw?.length) return;
    const exeName = basename(executable), argv0 = basename(raw[0]!);
    // A script entry point is part of the executable prefix, not a client argument.
    // A rewritten process title cannot establish that prefix.
    const runtime = /^(node(js)?|bun|deno)$/;
    let prefix: string[] = [];
    if (runtime.test(exeName)) {
      const entry = raw[1];
      if (!runtime.test(argv0) || !entry || entry.startsWith('-') || !clientCommand(old.kind, entry)) return;
      prefix = [entry];
    } else if (argv0 !== exeName && !clientCommand(old.kind, raw[0]!)) return;
    const args = freshArgs(raw.slice(1 + prefix.length), old.kind);
    return args && { executable, argv: [...prefix, ...args] };
  } catch { /* No verified launch. */ }
}
const noLaunch = (old: Main) => `original ${old.kind} launch could not be verified`;

const digest = (file: string, bytes: Buffer) => createHash('sha256').update(file).update('\0').update(bytes).digest('hex');
const endpoint = (env: NodeJS.ProcessEnv) => herdrEndpoint(env) ?? fail('requires herdr-hud');
const mainPane = (env: NodeJS.ProcessEnv) => env.HUD_JOB_DIR === undefined && handoffPaneId(env.HERDR_PANE_ID ?? '')
  ? env.HERDR_PANE_ID! : fail('requires a herdr main session');

export async function switchOrAck(ack: boolean, file: string, io: HudIO) {
  const { env } = io, pane = mainPane(env), call = rpc(env), home = resolve(getHudHome(env));
  const socket = endpoint(env);
  if (ack) {
    const stamp = digest(file, (await handoffArtifact(file)).original.bytes);
    for (const old of handoffs(home)) {
      const rec = readHandoff(home, old);
      if (rec?.state !== 'pending' || rec.digest !== stamp || rec.next?.paneId !== pane) continue;
      const caller = await mainProcess(call, pane);
      if (caller.pid !== rec.next.pid || caller.pidStart !== rec.next.pidStart || caller.launchId !== rec.next.launchId ||
          caller.terminalId !== rec.next.terminalId || caller.tabId !== rec.next.tabId) return fail('successor identity changed');
      await writeHandoff(home, old, latest => latest?.state === 'pending' && latest.digest === stamp && latest.next?.launchId === caller.launchId
        ? { ...latest, state: 'acked' } : fail('no pending acknowledgement'));
      await io.stdout('Handoff acknowledged\n');
      return 0;
    }
    return fail('no pending acknowledgement');
  }
  const old = await mainProcess(call, pane);
  if (!verifiedLaunch(home, old, socket)) {
    const reason = noLaunch(old);
    await writeHandoff(home, pane, prior => prior && prior.state !== 'failed' ? prior : { state: 'failed', reason }).catch(() => {});
    return fail(reason);
  }
  const child = spawn(process.execPath, [join(installationRoot(), 'bin/hud'), 'handoff', '_switch', file, JSON.stringify(old)],
    { env, detached: true, stdio: 'ignore' });
  await new Promise<void>((ok, bad) => { child.once('spawn', ok); child.once('error', bad); }).catch(() => fail('could not start switcher'));
  child.unref();
  await io.stdout('Handoff switch requested\n');
  return 0;
}

export async function custody(file: string, identity: string, env: NodeJS.ProcessEnv) {
  const pane = mainPane(env), call = rpc(env), home = resolve(getHudHome(env));
  const release = await tryAbstractLock('handoff-switch', `${endpoint(env)}\0${pane}`);
  if (!release) return 2;
  let reason = 'predecessor launch or stamped handoff unavailable', name: string | undefined, next: DirectStartIdentity | null = null;
  let closing = false;
  const save = (state: Handoff['state'], fields?: Omit<Handoff, 'state'>) => writeHandoff(home, pane, () => ({ state, ...fields }));
  try {
    const expected = JSON.parse(identity) as Main;
    const old = await mainProcess(call, pane, expected);
    const { file: path, stamped, original, checkout } = await handoffArtifact(file);
    const source = readProcEnviron(old.pid), cwd = readProcCwd(old.pid), socket = endpoint(env);
    if (old.workspace !== expected.workspace || old.kind !== expected.kind || !stamped || !herdrId(path) || !source || !cwd ||
        source.HUD_JOB_DIR !== undefined || source.HERDR_PANE_ID !== pane || herdrEndpoint(source) !== socket ||
        resolve(getHudHome(source)) !== home || await readGitCheckoutRoot(cwd) !== checkout || !isProcAlive(old.pid, old.pidStart)) throw Error();
    reason = noLaunch(old);
    const launch = verifiedLaunch(home, old, socket);
    if (!launch) throw Error();
    const hash = digest(path, original.bytes);
    reason = 'could not record switch';
    await save('starting');
    reason = 'successor launch failed';
    name = `handoff-${randomBytes(12).toString('hex')}`;
    const reply = await call('agent.start', { name, label: name, kind: old.kind, ...launch,
      cwd, env: directExecEnv({}, source), workspace_id: old.workspace, hidden: false, on_exit: 'close' }, 15_000);
    const successor = reply && !reply.error ? parseDirectStartReply(reply) : null;
    if (!successor || successor.tabId === old.tabId || successor.paneId === pane) throw Error();
    next = successor;
    reason = 'successor not ready';
    if ((await waitDirectReady({ ...next, name, kind: old.kind, timeoutMs: 30_000 })).exit_code !== 0) throw Error();
    const ready = await mainProcess(call, next.paneId, next);
    if (ready.workspace !== old.workspace || ready.kind !== old.kind) throw Error();
    await save('pending', { next, digest: hash });
    reason = 'successor prompt failed';
    const commandPath = `'${path.replaceAll("'", "'\\''")}'`;
    if ((await call('agent.prompt', { target: next.paneId, guarded: true,
      text: `Read the handoff file at ${JSON.stringify(path)}. After reading it, run hud handoff ack ${commandPath}` }, 20_000))?.result?.type !== 'agent_prompted') throw Error();
    reason = 'successor acknowledgement timed out or exited';
    const deadline = performance.now() + 600_000;
    while (readHandoff(home, pane)?.state !== 'acked') {
      if (performance.now() >= deadline || !isProcAlive(next.pid, next.pidStart)) throw Error();
      await delay(250);
    }
    reason = 'predecessor or successor changed, handoff edited, or predecessor tab has other panes';
    await mainProcess(call, next.paneId, next);
    if (digest(path, (await handoffArtifact(path)).original.bytes) !== hash) throw Error();
    await save('closing', { next }); // Publish the adoption route before the old pane can become an orphan.
    await mainProcess(call, pane, old);
    const tab = (await call('tab.get', { tab_id: old.tabId }))?.result?.tab;
    if (tab?.tab_id !== old.tabId || tab.launch_id !== old.launchId || tab.terminal_id !== old.terminalId || tab.pane_count !== 1 ||
        !isProcAlive(next.pid, next.pidStart)) throw Error();
    reason = 'predecessor tab close refused';
    const closed = await call('tab.close', { tab_id: old.tabId }, 5000);
    if (closed && closed.result?.type !== 'ok' && closed.error?.code !== 'tab_not_found') throw Error();
    closing = true;
    if (!closed && (await call('tab.get', { tab_id: old.tabId }))?.error?.code !== 'tab_not_found') {
      await save('closing', { next, reason: 'predecessor tab close unconfirmed; successor kept' });
      return 1;
    }
    await save('complete', { next });
    return 0;
  } catch {
    // Recover a partial launch even if agent.start lost its reply. Only close the uniquely labeled new tab.
    if (name && !closing) {
      const tabs = (await call('tab.list', {}))?.result?.tabs;
      const matches = Array.isArray(tabs) && tabs.filter(t => herdrId(t?.tab_id) && (next
        ? t.tab_id === next.tabId && t.launch_id === next.launchId
        : t.label === name));
      if (!matches || matches.length > 1 || matches.length === 1 &&
          (await call('tab.close', { tab_id: matches[0].tab_id }, 5000))?.result?.type !== 'ok') reason += '; successor cleanup unconfirmed';
    }
    // Keep an established route if an already-queued duplicate reaches custody after cutover.
    await writeHandoff(home, pane, prior => (closing || !name) && prior?.next && ['closing', 'complete'].includes(prior.state)
      ? prior : { state: 'failed', reason }).catch(() => {});
    return 1;
  } finally { await release(); }
}
