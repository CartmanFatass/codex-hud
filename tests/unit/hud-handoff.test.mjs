import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { adoptionAttention } from '../../dist/collectors/thin-jobs.js';
import { adoptProjectJobs } from '../../dist/roles/job-project.js';
import { noticeReader, noticeResolver } from '../../dist/roles/select-send.js';
import { request } from '../../dist/runtime/herdr-socket.js';
import { procStat, readProcCmdline } from '../../dist/utils/proc.js';
import { jobNoticeOrigin } from '../../dist/workflows/scope.js';
import { offerCommands, registerCommands } from '../../integrations/claude-mod/hooks/commands.ts';

const bin = fileURLToPath(new URL('../../bin/hud', import.meta.url));
const delta = '# Handoff: synthetic\n\n## Immediate Next Action\nCheck the queue.\n';
const id = (kind, n) => kind + n.toString(16).padStart(16, '0');
function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'hud-handoff-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = fs.realpathSync(base), repo = join(root, 'repo'), home = join(root, 'hud');
  const dir = join(repo, 'tmp/handoff'), file = join(dir, 'sample.md');
  const env = { ...process.env, HUD_HOME: home };
  const write = (path, value) => {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  write(join(repo, 'tracked.txt'), 'before\n');
  write(join(repo, '.gitignore'), '/tmp/\n');
  git('init', '-qb', 'synthetic');
  git('add', '.');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'Seed');
  write(file, delta);
  const stamp = (path = 'tmp/handoff/sample.md', cwd = repo) => spawnSync(process.execPath, [bin, 'handoff', 'stamp', path], {
    cwd, env, encoding: 'utf8', timeout: 10000,
  });
  const flow = (flow, fields) => write(join(home, 'flows', `${flow}.json`), { flow, project_root: repo, ...fields });
  const job = (n, state, fields) => {
    const job = id('j', n), dir = join(home, 'jobs', job);
    write(join(dir, 'job.json'), { job, role: 'imp', cwd: repo, project_root: repo, ...fields });
    write(join(dir, 'STATUS.json'), { state });
    return dir;
  };
  return { root, repo, home, dir, file, git, stamp, write, flow, job };
}

test('stamp records scoped Git and runtime facts and replaces its block', (t) => {
  const f = fixture(t);
  f.write(join(f.repo, 'tracked.txt'), 'after\n');
  f.write(join(f.repo, 'untracked.txt'), 'untracked\n');
  assert.equal(f.git('status', '--porcelain'), 'M tracked.txt\n?? untracked.txt');
  f.git('config', 'status.showUntrackedFiles', 'no');
  f.write(join(f.home, 'unattended.json'), { enabled: true, root: f.repo, objectives: ['synthetic-goal'] });
  f.write(join(f.home, 'unattended-diagnostics.json'), [{ objective: 'synthetic-goal', reason: 'Synthetic diagnostic' }]);
  const outside = join(f.root, 'not-a-ticket.md');
  f.write(outside, '**Status:** done\n');
  f.flow(id('q', 1), { root: f.repo, state: 'paused', handback: { step: 'review' }, todo: [{}],
    tickets: [{ ticket: 'sample/01', path: outside, held: { reason: 'Synthetic hold' } }], unattended: { objective: 'synthetic-goal' } });
  f.flow(id('w', 2), { state: 'working', steps: { a: { state: 'ready' }, check: { state: 'running' } } });
  f.flow(id('b', 3), { state: 'paused' });
  f.flow(id('f', 4), { state: 'running', wt: { main_root: f.repo }, step: 'gate[1]: npm test' });
  f.flow(id('w', 5), { project_root: '/synthetic-other', state: 'working' });
  const working = f.job(1, 'working');
  for (let n = 1; n <= 51; n++) f.write(join(working, `qa/q${n}.md`), 'Synthetic question body');
  const perm = id('perm-', 1);
  f.write(join(working, 'permissions.json'), { active: perm, entries: [{ id: perm, text: 'Synthetic prompt',
    reason: 'Synthetic reason', options: [], action: 'main', outcome: 'pending' }] });
  const unread = join(f.job(2, 'closed', { role: 'reviewer' }), 'report.md');
  f.write(unread, 'Synthetic unread report body');
  f.write(join(f.job(3, 'done', { read_at: '2099-01-01T00:00:00Z' }), 'report.md'), 'Already read');
  f.job(4, 'working', { project_root: '/synthetic-other' });
  f.job(5, 'queued');
  f.job(6, 'waiting_orchestrator');

  const first = f.stamp();
  assert.equal(first.status, 0, first.stderr);
  const text = fs.readFileSync(f.file, 'utf8');
  assert.ok(text.startsWith(delta));
  for (const fact of [
    `repo_root: ${JSON.stringify(f.repo)}`, 'branch: "synthetic"', `HEAD: ${f.git('rev-parse', 'HEAD')}`,
    'dirty tracked: 1', 'untracked: 1', 'synthetic-goal', `unverified: ${id('q', 1)} "synthetic-goal" "sample/01"`, 'Synthetic diagnostic',
    `${id('q', 1)} ticket-queue paused — step: "review"; todo: 1`, `${id('w', 2)} workflow working — step: "check"`,
    `${id('b', 3)} batch paused — step: "items"`, `${id('f', 4)} land running — step: "gate[1]"`,
    `${id('j', 1)} "imp" working`, `${id('j', 2)} "reviewer" closed (unread report) — report: ${JSON.stringify(unread)}`,
    `${id('j', 5)} "imp" queued`, `${id('j', 6)} "imp" waiting_orchestrator`, `${id('j', 1)} q1\n`, `+1 more`, `${id('j', 1)} ${perm}`,
  ]) assert.ok(text.includes(fact), fact);
  for (const excluded of [id('w', 5), id('j', 3), id('j', 4), 'q51\n', 'Synthetic question body', 'Synthetic unread report body', 'Synthetic prompt']) {
    assert.ok(!text.includes(excluded), excluded);
  }
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(join(dirname(unread), 'job.json'), 'utf8')).read_at, undefined);
  f.write(join(working, 'qa/q1.answer.md'), 'Answered');
  const second = f.stamp(f.file, f.dir);
  assert.equal(second.status, 0, second.stderr);
  const refreshed = fs.readFileSync(f.file, 'utf8');
  assert.ok(refreshed.startsWith(delta));
  assert.equal(refreshed.match(/^## HUD runtime \(stamped .*\)$/gm)?.length, 1);
  assert.doesNotMatch(refreshed, / q1\n|\+1 more/);
});

test('stamp reserves the first job rows for active work and bounds recent project unread reports', t => {
  const f = fixture(t), now = Date.now();
  for (let n = 1; n <= 110; n++) {
    const fields = n === 109 ? { parent_job: id('j', 111) } : n === 110 ? { project_root: '/synthetic-other' } : {};
    const file = join(f.job(n, 'closed', fields), 'report.md');
    f.write(file, 'Synthetic report');
    const at = new Date(now - (n <= 56 ? 25 * 3_600_000 : (110 - n) * 60_000));
    fs.utimesSync(file, at, at);
  }
  f.job(0, 'queued', { parent_job: id('j', 111) });
  f.job(111, 'working');
  const result = f.stamp();
  assert.equal(result.status, 0, result.stderr);
  const section = fs.readFileSync(f.file, 'utf8').split('### Jobs: active or unread\n')[1].split('\n\n')[0];
  const rows = section.split('\n');
  assert.deepEqual(rows.slice(0, -1).map(row => row.split(' ')[1]),
    [111, 0, ...Array.from({ length: 48 }, (_, i) => 108 - i)].map(n => id('j', n)));
  assert.equal(rows.at(-1), '- +4 more'); // 52 eligible unread reports; 48 fit.
});

test('stamp refuses unsafe input without writing and marks unreadable runtime sources', (t) => {
  const f = fixture(t);
  const outside = join(f.repo, 'outside.md'), link = join(f.dir, 'link.md'), parent = join(f.dir, 'alias');
  const big = join(f.dir, 'big.md'), invalid = join(f.dir, 'invalid.md'), missing = join(f.dir, 'missing.md');
  f.write(outside, delta); f.write(big, 'x'.repeat(32769)); f.write(invalid, Buffer.from([0xc3, 0x28]));
  fs.symlinkSync(f.file, link); fs.symlinkSync(f.repo, parent, 'dir');
  const before = new Map([f.file, outside, big, invalid].map(file => [file, fs.readFileSync(file)]));
  for (const [path, message] of [[outside, /under tmp\/handoff/], [link, /symlink/], [join(parent, 'outside.md'), /symlink/],
    [big, /32 KiB/], [invalid, /UTF-8/], [missing, /existing regular file/]]) {
    const result = f.stamp(path);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
    for (const [path, contents] of before) assert.deepEqual(fs.readFileSync(path), contents);
    assert.ok(!fs.existsSync(missing));
  }
  f.write(join(f.home, 'flows'), 'not a directory');
  const job = f.job(1, 'working');
  fs.mkdirSync(join(job, 'report.md')); // The report is unreadable; the active job is still known.
  f.write(join(job, 'qa'), 'not a directory');
  f.write(join(job, 'permissions.json'), 'not JSON');
  f.write(join(f.home, 'unattended.json'), 'not JSON');
  f.git('config', 'filter.unsafe=name.clean', 'false');
  const valid = f.stamp();
  assert.equal(valid.status, 0, valid.stderr);
  const stamped = fs.readFileSync(f.file, 'utf8');
  assert.match(stamped, /dirty tracked: unavailable\n- untracked: unavailable/);
  assert.match(stamped, /### Active flows\n- unavailable/);
  assert.match(stamped, /### Unattended Objectives\n- unavailable/);
  assert.match(stamped, /### Open questions\n- unavailable/);
  assert.match(stamped, /### Pending worker permissions\n- unavailable/);
  assert.match(stamped, new RegExp(`${id('j', 1)} "imp" working`));
});

test('handoff skill teaches pointer-only main-session continuation and stamping', () => {
  const skill = fs.readFileSync(new URL('../../integrations/skills/hud-handoff/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /Pointer-only rule.*Never paraphrase.*docs\/spec.md.*Objectives.*tickets.*STATE.md.*committed diffs/);
  assert.match(skill, /hud handoff stamp <file>/);
  assert.match(skill, /main-session successor.*\/handoff \[slug\]/);
  assert.match(skill, /hud handoff ack <file>/);
  assert.match(skill, /Do not use `hud_create`: it starts a worker, not main/);
  assert.match(skill, /Use `hud_create` only when continuing a worker task/);
  assert.match(skill, /Settled job directories are deleted about a day after closure/);
});

async function fakeHerdr(t, f, { kind = 'claude', args = [], failStart = false, otherCwd = f.repo, piBin } = {}) {
  const endpoint = join(f.root, 'herdr.sock'), env = { ...process.env, HUD_HOME: f.home, HERDR_SOCKET_PATH: endpoint };
  delete env.HUD_JOB_DIR;
  const panes = new Map(), children = new Set(), calls = [], waiters = new Map();
  const pkg = join(f.root, 'node_modules/@earendil-works/pi-coding-agent');
  const script = piBin ? join(pkg, piBin) : join(f.root, kind);
  const entry = piBin ? join(f.root, 'node_modules/.bin/pi') : script;
  if (piBin) f.write(join(pkg, 'package.json'), { name: '@earendil-works/pi-coding-agent', bin: { pi: piBin } });
  const launchModule = new URL('../../dist/roles/pi-launch.js', import.meta.url).href;
  f.write(script, `
    const { spawnSync } = require('node:child_process');
    const { createInterface } = require('node:readline');
    ${piBin ? 'process.title = "pi";' : ''}
    createInterface({input: process.stdin}).on('line', async raw => {
      const argv = JSON.parse(raw);
      if (argv[0] === 'capture-launch') {
        const { recordPiLaunch } = await import(${JSON.stringify(launchModule)});
        await recordPiLaunch(process.env.HUD_HOME, process.env);
        process.stdout.write('{"status":0}\\n');
        return;
      }
      const {stdout, stderr, status} = spawnSync(process.execPath, ${JSON.stringify([bin, 'handoff'])}.concat(argv), { encoding: 'utf8' });
      process.stdout.write(JSON.stringify({stdout, stderr, status}) + '\\n');
    });
  `);
  const kill = child => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } };
  const pane = (n, label) => ({ pane_id: `w1:p${n}`, tab_id: `w1:t${n}`, terminal_id: `term-${n}`, launch_id: `launch-${n}`,
    workspace_id: 'w1', agent: kind, cwd: f.repo, agent_status: 'idle', label });
  function client(info, executable, argv, cwd, inherited) {
    const child = spawn(executable, argv, { detached: true, cwd, env: { ...inherited, HERDR_PANE_ID: info.pane_id }, stdio: ['pipe', 'pipe', 'ignore'] });
    children.add(child);
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    return { info, child, run: async (...argv) => {
      const reply = once(lines, 'line', { signal: AbortSignal.timeout(8000) });
      child.stdin.write(JSON.stringify(argv) + '\n');
      return JSON.parse((await reply)[0]);
    } };
  }
  if (piBin) {
    fs.mkdirSync(dirname(entry));
    fs.symlinkSync(script, entry);
  }
  const old = client(pane(1, 'old'), process.execPath, [...(piBin ? ['--no-warnings'] : []), entry, ...args], f.repo, {
    ...env, CLAUDE_CONFIG_DIR: 'synthetic-claude-account', CODEX_HOME: 'synthetic-codex-account',
    SYNTHETIC_AUTH: 'synthetic-do-not-log', CLAUDE_CODE_SESSION_ID: 'synthetic-old-session',
  });
  panes.set(old.info.pane_id, old);
  panes.set('w1:p2', { info: { ...pane(2, 'other-main'), cwd: otherCwd } });
  const server = createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.once('line', line => {
      const { id, method, params } = JSON.parse(line);
      const row = panes.get(params.pane_id);
      const tab = () => [...panes.values()].find(p => p.info.tab_id === params.tab_id);
      const reply = (result, code) => socket.end(JSON.stringify({ id, ...(code ? { error: { code } } : { result }) }) + '\n');
      calls.push({ method, params });
      waiters.get(method)?.();
      if (method === 'pane.get') return row ? reply({ pane: row.info }) : reply(null, 'pane_not_found');
      if (method === 'pane.process_info') return reply({ process_info: { pane_id: params.pane_id, shell_pid: row?.child?.pid } });
      if (method === 'pane.list') return reply({ panes: [...panes.values()].map(p => p.info) });
      if (method === 'tab.list') return reply({ tabs: [...panes.values()].map(p => p.info) });
      if (method === 'tab.get') return tab() ? reply({ tab: { ...tab().info, pane_count: 1 } }) : reply(null, 'tab_not_found');
      if (method === 'agent.start') {
        const { name } = params;
        if (typeof name !== 'string' || !/^[a-z]/.test(name) || /[^a-z0-9_-]/.test(name) || Buffer.byteLength(name) > 32) {
          return reply(null, 'invalid_agent_name');
        }
        const info = pane(3, params.label);
        const next = client(info, params.executable, params.argv, params.cwd, params.env);
        panes.set(info.pane_id, next);
        if (failStart) return reply(null, 'agent_start_failed');
        return reply({ tab: info, root_pane: info, pid: next.child.pid, pid_start_time: procStat(next.child.pid).start });
      }
      if (method === 'agent.get') return reply({ agent: { ...panes.get('w1:p3').info, interactive_ready: true } });
      if (method === 'agent.prompt') return reply({ type: 'agent_prompted' });
      if (method === 'tab.close') {
        const p = tab();
        panes.delete(p.info.pane_id);
        kill(p.child);
        return reply({ type: 'ok' });
      }
      return reply(null, 'unknown_method');
    });
  });
  server.listen(endpoint);
  await once(server, 'listening');
  t.after(() => { server.close(); for (const child of children) kill(child); });
  const receipt = join(f.home, 'handoff', `${old.info.pane_id}.json`);
  const waitFor = async method => {
    if (!calls.some(c => c.method === method)) await new Promise((ok, reject) => {
      const timer = setTimeout(() => reject(Error(`missing ${method}`)), 8000);
      waiters.set(method, () => { clearTimeout(timer); waiters.delete(method); ok(); });
    });
  };
  const settled = state => new Promise((ok, reject) => {
    const dir = dirname(receipt);
    const check = () => {
      if (fs.existsSync(receipt) && JSON.parse(fs.readFileSync(receipt, 'utf8')).state === state) {
        clearTimeout(timer); watcher.close(); ok();
      }
    };
    const watcher = fs.watch(dir, check);
    const timer = setTimeout(() => { watcher.close(); reject(Error(`missing ${state} receipt`)); }, 8000);
    check();
  });
  return { old, calls, panes, script, env, receipt, waitFor, settled };
}

test('switch clones the launch, requires its successor ack, survives old group death and reserves adoption', async t => {
  const f = fixture(t), h = await fakeHerdr(t, f, { args: [
    '--model', 'synthetic', '--resume=old', '--session-id', 'old-id', '--continue', '-c', '--fork-session',
    '--mcp-config', 'synthetic-mcp-a.json', 'synthetic-mcp-b.json', '--strict-mcp-config',
    '--permission-mode', 'default', 'Apply the original change', '--', '--unclassified-after-delimiter',
  ] });
  for (const name of ['', 'Bad', '1bad', 'bad.name', 'bad\n', 'badé', 'a'.repeat(33), 'handoff-00000000-0000-0000-0000-000000000000']) {
    assert.equal((await request('agent.start', { name }, { env: h.env })).error?.code, 'invalid_agent_name', JSON.stringify(name));
  }
  assert.equal(h.panes.has('w1:p3'), false);
  h.calls.length = 0;
  const dir = f.job(1, 'working', { role: 'sonic', caller_pane: h.old.info.pane_id });
  f.write(join(dir, 'qa/q1.md'), 'Synthetic outstanding question');
  assert.equal(f.stamp().status, 0);
  assert.equal((await h.old.run('switch', f.file)).status, 0);
  await h.waitFor('agent.prompt');
  const start = h.calls.find(c => c.method === 'agent.start').params;
  assert.equal(start.executable, fs.realpathSync(process.execPath));
  assert.deepEqual(start.argv, [h.script, '--model', 'synthetic',
    '--mcp-config', 'synthetic-mcp-a.json', 'synthetic-mcp-b.json', '--strict-mcp-config', '--permission-mode', 'default']);
  assert.equal(start.workspace_id, 'w1');
  assert.equal(start.cwd, f.repo);
  assert.equal(start.hidden, false);
  assert.equal(start.env.HUD_HOME, f.home);
  assert.equal(start.env.CLAUDE_CONFIG_DIR, 'synthetic-claude-account');
  assert.equal(start.env.CODEX_HOME, 'synthetic-codex-account');
  assert.equal(start.env.HUD_JOB_DIR, undefined);
  assert.equal(start.env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(h.calls.filter(c => c.method === 'agent.prompt').length, 1);
  const prompt = h.calls.find(c => c.method === 'agent.prompt').params;
  assert.equal(prompt.target, 'w1:p3');
  assert.match(prompt.text, /Read the handoff file.*After reading it, run hud handoff ack/);
  assert.ok(prompt.text.includes(f.file));
  assert.equal((await h.old.run('ack', f.file)).status, 2, 'the predecessor cannot acknowledge');
  assert.equal((await h.old.run('switch', f.file)).status, 0, 'a duplicate request must not start another agent');
  const copy = join(f.dir, 'copy.md');
  fs.copyFileSync(f.file, copy);
  const next = h.panes.get('w1:p3');
  assert.equal((await next.run('ack', copy)).status, 2, 'the successor must acknowledge the requested path');
  assert.ok(!h.calls.some(c => c.method === 'tab.close'));
  const gone = once(h.old.child, 'exit');
  assert.equal((await next.run('ack', f.file)).status, 0);
  assert.deepEqual(await gone, [null, 'SIGKILL']);
  await h.settled('complete');
  assert.equal(h.calls.filter(c => c.method === 'agent.start').length, 1);
  assert.deepEqual(h.calls.filter(c => c.method === 'tab.close').map(c => c.params.tab_id), ['w1:t1']);
  assert.equal(fs.statSync(h.receipt).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(h.receipt, 'utf8'), /synthetic-(?:do-not-log|claude-account|codex-account)|HUD_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME/);
  const jobFile = join(dir, 'job.json'), job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const owes = adoptionAttention(f.home, [job], f.repo);
  const origin = { job: job.job, pane: job.caller_pane, project_root: f.repo };
  assert.equal(await noticeReader(f.home, 'w1:p2', f.repo, h.env)(origin, 'wake'), false);
  assert.equal(await noticeReader(f.home, 'w1:p3', f.repo, h.env)(origin, 'wake'), true);
  assert.equal(await adoptProjectJobs(f.home, 'w1:p2', f.repo, [job], h.env, owes), false);
  assert.equal(await adoptProjectJobs(f.home, 'w1:p3', f.repo, [job], h.env, owes), true);
  assert.equal(JSON.parse(fs.readFileSync(jobFile, 'utf8')).caller_pane, 'w1:p3');
});

for (const piBin of ['dist/cli.js', 'dist/bundle/cli.js']) {
  test(`Pi (${piBin}) with rewritten argv requires startup capture`, t => checkPiHandoff(t, piBin));
}

async function checkPiHandoff(t, piBin) {
  const args = piBin === 'dist/bundle/cli.js'
    ? ['--model', 'example/model', '--fork', 'session-fixture', '--', 'Apply the original change']
    : ['--model', 'example/model', '--session', 'session-fixture', '--continue', 'Apply the original change'];
  const f = fixture(t), h = await fakeHerdr(t, f, { kind: 'pi', piBin, args });
  assert.equal(f.stamp().status, 0);
  const refused = await h.old.run('switch', f.file);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /original pi launch could not be verified/);
  assert.deepEqual(readProcCmdline(h.old.child.pid), ['pi']);
  assert.equal(fs.readlinkSync(`/proc/${h.old.child.pid}/exe`), fs.realpathSync(process.execPath));
  assert.deepEqual(JSON.parse(fs.readFileSync(h.receipt, 'utf8')), { state: 'failed', reason: 'original pi launch could not be verified' });
  assert.ok(!h.calls.some(c => ['agent.start', 'tab.close'].includes(c.method)));
  assert.equal(h.old.child.exitCode, null);
  assert.ok(h.panes.has('w1:p1'));

  assert.equal((await h.old.run('capture-launch')).status, 0);
  const [launch] = fs.readdirSync(join(f.home, 'handoff-launch'));
  assert.equal(fs.statSync(join(f.home, 'handoff-launch', launch)).mode & 0o777, 0o600);
  const switched = await h.old.run('switch', f.file);
  assert.equal(switched.status, 0, switched.stderr);
  await h.waitFor('agent.prompt');
  const start = h.calls.find(c => c.method === 'agent.start').params;
  assert.equal(start.executable, fs.realpathSync(process.execPath));
  assert.deepEqual(start.argv, ['--no-warnings', h.script, '--model', 'example/model']);
  assert.equal((await h.panes.get('w1:p3').run('ack', f.file)).status, 0);
  await h.settled('complete');
  assert.deepEqual(h.calls.filter(c => c.method === 'agent.prompt').map(c => c.params), [{
    target: 'w1:p3', guarded: true,
    text: `Read the handoff file at ${JSON.stringify(f.file)}. After reading it, run hud handoff ack '${f.file}'`,
  }]);
}

const unknownOption = ['--model', 'example/model', '--unclassified-launch-option', 'synthetic-value'];
for (const [kind, reason, args] of [
  ...['claude', 'codex', 'pi'].map(kind => [kind, 'an unknown launch option', unknownOption]),
  ['claude', 'an ambiguous option value', ['--model', '--permission-mode', 'default']],
]) {
  test(`${kind} switch refuses ${reason} without starting or closing a tab`, async t => {
    const f = fixture(t), h = await fakeHerdr(t, f, { kind, args, piBin: kind === 'pi' ? 'dist/bundle/cli.js' : undefined });
    if (kind === 'pi') assert.equal((await h.old.run('capture-launch')).status, 0);
    assert.equal(f.stamp().status, 0);
    const refused = await h.old.run('switch', f.file);
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(`original ${kind} launch could not be verified`));
    assert.equal(JSON.parse(fs.readFileSync(h.receipt, 'utf8')).state, 'failed');
    assert.ok(!h.calls.some(c => ['agent.start', 'agent.prompt', 'tab.close'].includes(c.method)));
    assert.equal(h.old.child.exitCode, null);
    assert.ok(h.panes.has('w1:p1'));
  });
}

test('handoff transfers a cross-project job and its question; ordinary orphans stay project-scoped', async t => {
  const f = fixture(t), other = join(f.root, 'project-b');
  fs.mkdirSync(other);
  f.write(join(f.home, 'projects.json'), { version: 1, projects: [{ root: f.repo }, { root: other }] });
  const h = await fakeHerdr(t, f, { otherCwd: other });
  const dispatched = f.job(1, 'working', { role: 'sonic', headless: true, cwd: other, project_root: other, caller_pane: h.old.info.pane_id,
    origin_mcp: { pid: h.old.child.pid, start: procStat(h.old.child.pid).start } });
  f.write(join(dispatched, 'qa/q1.md'), 'Synthetic question for the dispatcher in project A');
  const orphan = f.job(2, 'working', { cwd: other, project_root: other, caller_pane: 'w1:p4' });
  const stale = fs.readFileSync(join(dispatched, 'job.json'), 'utf8');
  assert.equal(f.stamp().status, 0);
  assert.equal((await h.old.run('switch', f.file)).status, 0);
  await h.waitFor('agent.prompt');
  assert.equal((await h.panes.get('w1:p3').run('ack', f.file)).status, 0);
  await h.settled('complete');

  const read = dir => JSON.parse(fs.readFileSync(join(dir, 'job.json'), 'utf8'));
  const jobs = [dispatched, orphan].map(read), owes = adoptionAttention(f.home, jobs, f.repo);
  const origin = jobNoticeOrigin(f.home, jobs[0]);
  assert.equal((await noticeResolver(f.home, h.env)(origin)).pane, 'w1:p3');
  assert.equal(await noticeReader(f.home, 'w1:p2', other, h.env)(origin, 'wake'), false);
  assert.equal(await noticeReader(f.home, 'w1:p3', f.repo, h.env)(origin, 'wake'), true);
  assert.equal(await adoptProjectJobs(f.home, 'w1:p2', other, [jobs[0]], h.env, owes), false);
  assert.equal(await adoptProjectJobs(f.home, 'w1:p3', f.repo, jobs, h.env, owes), true);
  assert.equal(read(dispatched).handoff_from, h.old.info.pane_id);
  const store = new URL('../../dist/mcp/store/job-store.js', import.meta.url).href;
  const saved = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { save } from ${JSON.stringify(store)};
    save(JSON.parse(readFileSync(0, 'utf8')));
  `], { env: h.env, input: stale, encoding: 'utf8', timeout: 10000 });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(read(dispatched).caller_pane, 'w1:p3');
  assert.equal(read(dispatched).handoff_from, h.old.info.pane_id);
  assert.equal(read(dispatched).project_root, other);
  const transferred = jobNoticeOrigin(f.home, read(dispatched));
  assert.equal((await noticeResolver(f.home, h.env)(transferred)).pane, 'w1:p3');
  assert.equal(await noticeReader(f.home, 'w1:p2', other, h.env)(transferred), false);
  assert.equal(await noticeReader(f.home, 'w1:p3', f.repo, h.env)(transferred), true);
  assert.equal(read(orphan).caller_pane, 'w1:p4');
  assert.equal(await adoptProjectJobs(f.home, 'w1:p2', other, [jobs[1]], h.env, owes), true);
  assert.equal(read(orphan).caller_pane, 'w1:p2');
});

test('partial spawn failure rolls back only the new tab; Codex resume does not strip config overrides', async t => {
  const f = fixture(t), h = await fakeHerdr(t, f, { kind: 'codex', failStart: true, args: [
    '-c', 'resume', 'resume', 'session', '--last', '--all', '--model=synthetic', 'Apply the original change', '--', '--unknown-tail',
  ] });
  const records = dirname(h.receipt), stale = join(records, 'w2:p2.json');
  for (let n = 2; n <= 34; n++) f.write(join(records, `w2:p${n}.json`), { state: 'complete' });
  fs.utimesSync(stale, new Date(0), new Date(0));
  assert.equal(f.stamp().status, 0);
  assert.equal((await h.old.run('switch', f.file)).status, 0);
  await h.waitFor('agent.start');
  await h.settled('failed');
  assert.deepEqual(h.calls.find(c => c.method === 'agent.start').params.argv, [h.script, '-c', 'resume', '--model=synthetic']);
  assert.deepEqual(h.calls.filter(c => c.method === 'tab.close').map(c => c.params.tab_id), ['w1:t3']);
  assert.equal(h.old.child.exitCode, null);
  assert.ok(h.panes.has('w1:p1'));
  assert.equal(JSON.parse(fs.readFileSync(h.receipt, 'utf8')).reason, 'successor launch failed');
  assert.equal(fs.readdirSync(records).length, 32);
  assert.equal(fs.existsSync(stale), false);
});

test('switch refuses unstamped and out-of-tree artifacts without contacting herdr', async t => {
  const f = fixture(t), h = await fakeHerdr(t, f);
  assert.match((await h.old.run('switch', f.file)).stderr, /run hud handoff stamp first/);
  assert.equal(f.stamp().status, 0);
  const outside = join(f.repo, 'stamped.md');
  fs.copyFileSync(f.file, outside);
  assert.match((await h.old.run('switch', outside)).stderr, /under tmp\/handoff/);
  assert.equal(h.calls.length, 0);
  assert.ok(!fs.existsSync(h.receipt));
});

test('Claude mod /handoff queues writing, stamping and switching only from the composer in main', async () => {
  const hooks = [], offered = [], submitted = [], queued = [];
  const env = { HERDR_PANE_ID: 'w1:p1' };
  const $ = { command: { register: async command => offered.push(command) }, env: { get: async key => env[key] },
    clock: { after: (_delay, fn) => queued.push(fn) }, prompt: { submit: async prompt => { submitted.push(prompt); return {}; } } };
  registerCommands((name, filter, run) => hooks.push({ name, filter, run }));
  await offerCommands($);
  assert.ok(offered.some(c => c.name === 'handoff' && c.argumentHint === '[slug]'));
  const { filter, run } = hooks.find(h => h.name === 'command.run' && h.filter.command === 'handoff');
  assert.equal(filter.origin.kind, 'composer');
  assert.equal((await run($, { args: 'synthetic-goal' })).text, 'Handoff request queued');
  assert.deepEqual(submitted, []);
  await queued.shift()();
  assert.match(submitted[0].text, /hud-handoff.*slug synthetic-goal.*hud handoff stamp.*hud handoff switch/);
  assert.equal(submitted[0].asUser, true);
  env.HUD_JOB_DIR = 'synthetic-worker';
  assert.equal((await run($, { args: '' })).text, 'Requires a herdr main session');
  assert.deepEqual(queued, []);
});
