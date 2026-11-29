import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { ProjectCollector } from '../../dist/collectors/project-board.js';
import { reportSignature, turnToken } from '../../dist/mcp/cli-judge.js';
import { handleMonitorInput, renderMonitor } from '../../dist/render/monitor.js';
import { editPreset } from '../../dist/roles/role-control.js';
import { LEASE_FALLBACK_MS, takeLease } from '../../dist/roles/lease.js';
import { readReportMeta } from '../../dist/roles/report-meta.js';
import { ask, waitSonic } from '../../packages/hud-mcp/bin/worker-tools.mjs';
import {
  workerFor,
  entry,
  fixture,
  readCloseReaped,
  workerClient,
  resultValue,
  until,
  runSonic,
  sonicTask,
  publishSonic,
  cliToken,
  runProgress,
  fallbackRole,
  waitFixtureJob,
  paneList,
  progressRecord,
  jsonLines,
  writeCliRole,
  cliState,
} from '../helpers/thin-mcp-harness.mjs';
import { writeFixtureFile } from '../helpers/thin-mcp-files.mjs';
import { git, initRepo } from '../fixtures/managed-worktree.mjs';
import { chainOverlay, onControl, TREE } from '../fixtures/project-page.mjs';

test('hud_ask does not block other worker MCP calls while Codex queue is slow', async (t) => {
  const f = await fixture(t);
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic worker question.' });
  // hud_create checks the caller's pane for a queue watcher in the background (its second `pane get`). If that
  // check ran after the Codex stub below, it would start a watcher that takes the delivery ("delivered by hud watch").
  await until(() => f.commands().filter(({ args }) => args.join(' ') === 'pane get w4E:p1').length >= 2, t.signal);
  paneList(f, 'w4E:p1');
  // A shell stub: a Node one can miss the 2 s pane-lookup budget under full-suite load and fall back to hud watch.
  f.overrideBin('herdr', `#!/bin/sh
case "$2" in
  get) echo '{"result":{"pane":{"agent":"codex","agent_session":{"value":"synthetic-thread"}}}}' ;;
  *) echo "{\\"result\\":{\\"process_info\\":{\\"foreground_processes\\":[{\\"name\\":\\"codex\\",\\"pid\\":$PPID}]}}}" ;;
esac
`);
  const queued = join(f.root, 'queue-start');
  const release = join(f.root, 'queue-release');
  f.overrideBin('codex', `#!${process.execPath}
import fs from 'node:fs';
import { setTimeout } from 'node:timers/promises';
fs.writeFileSync(${JSON.stringify(queued)}, String(process.pid));
for (let i = 0; i < 500 && !fs.existsSync(${JSON.stringify(release)}); i++) await setTimeout(10);
`);
  const call = workerClient(t, f, parent.task_dir, '0');
  const pending = call('hud_ask', { question: 'Which layout?', default: 'rows' });
  await until(() => fs.existsSync(queued), t.signal);
  const start = performance.now();
  assert.deepEqual((await call.rpc('ping')).result, {});
  const pingMs = performance.now() - start;
  fs.writeFileSync(release, '');
  const reply = await pending;
  t.diagnostic(`worker ping during hud_ask: ${pingMs.toFixed(0)} ms`);
  assert.match(reply.content[0].text, /pushed via codex queue/);
  assert.ok(pingMs < 500, 'worker MCP should answer while delivery is still in progress');

  // Native callers supply an AbortSignal directly to the same worker tool.
  fs.unlinkSync(queued);
  fs.unlinkSync(release);
  const workerTools = resolve('packages/hud-mcp/bin/worker-tools.mjs');
  const cancellable = spawn(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const { callWorkerTool } = await import(pathToFileURL(${JSON.stringify(workerTools)}).href);
    const ac = new AbortController();
    process.on('SIGTERM', () => ac.abort());
    try { await callWorkerTool('hud_ask', { question: 'Which color?', default: 'blue' }, ac.signal); }
    catch (error) { if (error.name === 'AbortError') process.exitCode = 0; else throw error; }
    process.exitCode ??= 1;
  `], { env: { ...f.env, HUD_JOB_DIR: parent.task_dir, HUD_ASK_TIMEOUT: '0' }, stdio: 'inherit' });
  const exited = once(cancellable, 'exit');
  t.after(async () => { cancellable.kill('SIGTERM'); await exited; });
  await until(() => fs.existsSync(queued), t.signal);
  const cancelStart = performance.now();
  cancellable.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  const cancelMs = performance.now() - cancelStart;
  t.diagnostic(`worker hud_ask abort: ${cancelMs.toFixed(0)} ms`);
  assert.ok(cancelMs < 500);
  assert.equal(fs.existsSync(`/proc/${fs.readFileSync(queued, 'utf8')}`), false, 'queue child exited');
});

test('worker ping can release a contended Antigravity hud_ask mailbox before flock times out', async (t) => {
  const f = await fixture(t);
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic mailbox question.' });
  await until(() => f.commands().filter(({ args }) => args.join(' ') === 'pane get w4E:p1').length >= 2, t.signal);
  paneList(f, 'w4E:p1');
  f.overrideBin('herdr', `#!/bin/sh\necho '{"result":{"pane":{"agent":"agy","agent_status":"working"}}}'\n`);
  f.overrideBin('flock', '#!/bin/sh\ntouch "$HOME/waiting-on-mailbox"\nexec /usr/bin/flock "$@"\n');
  const dir = join(f.env.HUD_HOME, 'watchers');
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(join(dir, 'w4E:p1.agy-pending.lock'), 'w');
  let pending;
  try {
    assert.equal(spawnSync('/usr/bin/flock', ['-nx', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status, 0);
    const call = workerClient(t, f, parent.task_dir, '0');
    pending = call('hud_ask', { question: 'Which layout?', default: 'rows' });
    await until(() => fs.existsSync(join(f.env.HOME, 'waiting-on-mailbox')), t.signal);
    assert.deepEqual((await call.rpc('ping')).result, {});
  } finally { fs.closeSync(fd); }
  assert.match((await pending).content[0].text, /pending for Antigravity delivery/);
});

test('hud_sonic starts two independent child jobs; wait follows STATUS, scope and timeout', { timeout: 60000 }, async (t) => {
  // Allow the real watcher to retry a runner reap inside the test's short wait budget.
  const f = await fixture(t, { watcherTickMs: 200 });
  const task = sonicTask(f);
  const parent = await f.call('hud_create', { role: 'imp', request_key: 'sonic-parent', task: 'Synthetic parent.' });
  const objective = { id: 'delivery', title: 'Synthetic delivery' };
  const receipt = join(parent.task_dir, 'job.json');
  writeFixtureFile(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt)), objective }));
  const call = workerClient(t, f, parent.task_dir);
  const start = async () => resultValue(await call('hud_sonic', { task: fs.readFileSync(task, 'utf8') })).job;
  const [first, second] = await Promise.all([start(), start()]);
  assert.notEqual(first, second);
  const dir = (id) => join(f.env.HUD_HOME, 'jobs', id);
  for (const id of [first, second]) {
    assert.match(id, /^j[0-9a-f]{16}$/);
    const job = JSON.parse(fs.readFileSync(join(dir(id), 'job.json')));
    assert.equal(job.parent_job, parent.job);
    assert.deepEqual(job.objective, objective);
    assert.equal(job.caller_pane, 'w4E:p1');
    assert.equal(Object.hasOwn(job, 'herdr_pane'), false);
    assert.equal(job.cwd, f.root);
    assert.equal(job.role, 'sonic');
    assert.equal(job.model, 'synthetic/sonic');
    assert.equal(job.thinking, 'high');
    assert.equal(job.thinking_source, 'default');
    await until(() => f.commands().some((cmd) => cmd.dir === dir(id)), t.signal);
    const launched = f.commands().find((cmd) => cmd.dir === dir(id)).args;
    assert.ok(launched.includes('--print'));
    assert.ok(launched.includes('--exclude-tools'));
    assert.equal(launched[launched.indexOf('--thinking') + 1], 'high');
    assert.equal(fs.existsSync(join(dir(id), 'SESSION.txt')), false);
    assert.ok(!f.commands().some(({ args }) => args.includes(`HUD_JOB_DIR=${dir(id)}`)));
    assert.equal((await f.call('hud_send', { job: id, text: 'Follow-up?' })).code, 'not_continuable');
    assert.equal(cliState(dir(id)).state, 'working');
  }
  const wait = (id, timeout = '0', own = parent.task_dir) => runSonic(f, 'wait', own, '--job', id, '--timeout', timeout);
  const stillWorking = { status: 3, stdout: 'still working: run wait again\n', stderr: '' };
  assert.deepEqual(await wait(first), stillWorking, 'a report file alone does not settle a child');
  assert.deepEqual(await wait(second, '0.2'), stillWorking);
  assert.deepEqual(resultValue(await call('hud_sonic', { timeout_s: 0 })), { reports: [], working: [first, second].sort(), failed: [] });
  await until(() => workerFor(f, first)?.latest_progress?.text === 'Checking synthetic input.', t.signal);
  writeFixtureFile(join(dir(first), 'report.md'), 'Synthetic implementation report.');
  assert.deepEqual(await wait(first), stillWorking, 'an undeclared report does not end a live query');
  const changes = async () => (await f.call('hud_read')).changes ?? [];
  const waiting = call('hud_sonic', { timeout_s: 10 });
  fs.writeFileSync(join(dir(first), 'release-sonic'), '');
  await until(() => cliState(dir(first))?.state === 'closed', t.signal);
  assert.ok(fs.statSync(join(dir(first), 'stdout.jsonl')).size > 0);
  assert.match(fs.readFileSync(join(dir(first), 'stderr.log'), 'utf8'), /Synthetic diagnostic/);
  assert.ok(!(await changes()).some((line) => line.startsWith(first)), 'child settlement stays quiet');
  fs.writeFileSync(join(dir(second), 'release-sonic'), '');
  assert.deepEqual(resultValue(await waiting), { working: [], failed: [], reports: [first, second].sort().map((id) => ({
    id, path: `${dir(id)}/report.md`, body: 'Synthetic implementation report.',
  })) });
  assert.deepEqual(resultValue(await call('hud_sonic', { timeout_s: 0 })), { reports: [], working: [], failed: [] });
  const compact = (await f.call('hud_read')).jobs;
  assert.deepEqual(compact.map(({ job, child_count }) => [job, child_count]), [[parent.job, 2]]);
  assert.equal((await f.call('hud_read', { view: 'recent' })).jobs.find((job) => job.job === first).report_unread, true);
  assert.match((await f.call('hud_read', { job: first, full: true })).report, /Synthetic implementation report/);
  assert.equal((await f.call('hud_send', { job: first, text: 'Another query?' })).code, 'not_continuable');

  const other = await f.call('hud_create', { role: 'imp', request_key: 'not-the-parent', task: 'Synthetic other job.' });
  const refused = await wait(first, '0', other.task_dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not a sonic child/);
  const sonicParent = await runSonic(f, 'start', dir(first), '--task-file', task);
  assert.equal(sonicParent.status, 1);
  assert.match(sonicParent.stderr, /a sonic worker cannot start sonic/);
  const inline = await runSonic(f, 'start', parent.task_dir, '--task', 'Synthetic inline sub-task.');
  assert.equal(inline.status, 0, inline.stderr);
  const inlineId = inline.stdout.trim(), inlineDir = dir(inlineId);
  assert.match(fs.readFileSync(join(inlineDir, 'brief.md'), 'utf8'), /^Synthetic inline sub-task\./);
  fs.writeFileSync(join(inlineDir, 'fail-sonic'), '');
  fs.writeFileSync(join(inlineDir, 'release-sonic'), '');
  // The watcher publishes the failure after the runner exits and is reaped. Verify the CLI exit
  // code for a settled failure separately from the short live-wait timeout checks above.
  await until(() => cliState(inlineDir)?.state === 'failed', 15000);
  const failed = await wait(inlineId);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /pi exited: 4/);
  for (const opts of [[], ['--task', 'Synthetic.', '--task-file', task], ['--task', ' ']]) {
    const bad = await runSonic(f, 'start', parent.task_dir, ...opts);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--task <text> or --task-file <file>|the sub-task is empty/);
  }
  const foreignDir = join(f.root, first);
  fs.mkdirSync(foreignDir);
  fs.copyFileSync(join(dir(first), 'job.json'), join(foreignDir, 'job.json'));
  const outside = await runSonic(f, 'start', foreignDir, '--task-file', task);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /under HUD_HOME/);
});

test('hud_sonic inherits the parent managed worktree cwd, not the worker MCP server cwd', async (t) => {
  const f = await fixture(t), cwd = initRepo(f.root);
  sonicTask(f);
  const parent = await f.call('hud_create', { role: 'imp', cwd, isolation: 'worktree', task: 'Synthetic parent.' });
  const parentJob = JSON.parse(fs.readFileSync(join(parent.task_dir, 'job.json')));
  const worktree = parentJob.worktree.root;
  assert.notEqual(worktree, f.root); // workerClient launches MCP from f.root.
  assert.notEqual(worktree, cwd);

  const call = workerClient(t, f, parent.task_dir);
  const { job, error } = resultValue(await call('hud_sonic', { task: 'Synthetic child.' }));
  assert.equal(error, undefined);
  const dir = join(f.env.HUD_HOME, 'jobs', job);
  const child = JSON.parse(fs.readFileSync(join(dir, 'job.json')));
  assert.equal(child.parent_job, parent.job);
  assert.equal(child.cwd, worktree);
  await until(() => f.commands().some((cmd) => cmd.dir === dir && cmd.cwd === worktree), t.signal);
});

test('hud_sonic accepts a project cwd relative to the parent and refuses paths outside the project', async (t) => {
  const f = await fixture(t), cwd = initRepo(f.root);
  sonicTask(f);
  const parent = await f.call('hud_create', { role: 'imp', cwd, isolation: 'worktree', task: 'Synthetic parent.' });
  await f.waitForWorkerMetadata(parent, t.signal);
  const { worktree } = JSON.parse(fs.readFileSync(join(parent.task_dir, 'job.json')));
  const subdir = join(worktree.root, 'subdir');
  fs.mkdirSync(subdir);
  fs.symlinkSync(f.root, join(worktree.root, 'outside'));
  const jobs = join(f.env.HUD_HOME, 'jobs');
  const call = workerClient(t, f, parent.task_dir);
  for (const outside of [f.root, 'outside']) {
    const result = await call('hud_sonic', { task: 'Synthetic child.', cwd: outside });
    assert.equal(result.isError, true);
    const error = JSON.parse(result.content[0].text);
    assert.equal(error.code, 'invalid_arguments');
    assert.match(error.error, /cwd.*inside the parent project/);
  }
  assert.deepEqual(fs.readdirSync(jobs), [parent.job]);

  const { job, error } = resultValue(await call('hud_sonic', { task: 'Synthetic child.', cwd: 'subdir' }));
  assert.equal(error, undefined);
  assert.equal(JSON.parse(fs.readFileSync(join(jobs, job, 'job.json'))).cwd, subdir);
});

test('hud_sonic start accepts timeout_s, documents it for wait, and refuses wait with task', async (t) => {
  const f = await fixture(t);
  sonicTask(f);
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic parent.' });
  const call = workerClient(t, f, parent.task_dir);
  const sonic = (await call.rpc('tools/list')).result.tools.find(({ name }) => name === 'hud_sonic');
  assert.match(sonic.description, /timeout_s applies to wait/);
  assert.match(sonic.inputSchema.properties.timeout_s.description, /Wait only/);

  const started = resultValue(await call('hud_sonic', { task: 'Synthetic child.', timeout_s: 30 }));
  assert.equal(started.error, undefined);
  assert.match(started.job, /^j[0-9a-f]{16}$/);
  const childJob = JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'jobs', started.job, 'job.json')));
  assert.equal(childJob.parent_job, parent.job);

  const conflict = await call('hud_sonic', { task: 'Synthetic child.', wait: [started.job] });
  assert.equal(conflict.isError, true);
  assert.match(JSON.parse(conflict.content[0].text).error, /\bwait\b/);
});

test('a working pi parent gets native sonic notices unless already collecting the result', { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  const task = sonicTask(f);
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic pi parent.' });
  const native = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import hud from ${JSON.stringify(new URL('../../integrations/pi/worker/hud-worker.mjs', import.meta.url).href)};
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import assert from 'node:assert/strict';
    const tools = new Map(), notice = Promise.withResolvers(), checkpoint = Promise.withResolvers(), sent = [];
    await hud({ on() {}, registerTool(tool) { tools.set(tool.name, tool); },
      sendMessage(message, options) { sent.push(message); notice.resolve({ message, options }); } });
    const sonic = tools.get('hud_sonic');
    const childTask = ${JSON.stringify(fs.readFileSync(task, 'utf8'))};
    const { details: { job } } = await sonic.execute('start', { task: childTask },
      undefined, undefined, { ui: { notify: checkpoint.resolve } });
    const dir = join(process.env.HUD_HOME, 'jobs', job);
    await tools.get('hud_progress').execute('unrelated', { message: 'Parent still editing.' });
    const timeout = setTimeout(() => { throw Error('no sonic notice'); }, 20000);
    const text = 'still working at 10 min: synthetic step';
    appendFileSync(join(dir, 'progress.jsonl'), JSON.stringify({ at: new Date().toISOString(), text, source: 'checkpoint' }) + '\\n');
    assert.equal(await checkpoint.promise, 'Sonic ' + job + ': ' + text);
    writeFileSync(join(dir, 'release-sonic'), '');
    const { message, options } = await notice.promise;
    clearTimeout(timeout);
    assert.equal(message.customType, 'hud-sonic-ready');
    assert.match(message.content, new RegExp(job));
    assert.deepEqual(options, { triggerTurn: true, deliverAs: 'steer' });
    assert.equal(existsSync(join(dir, 'sonic-collected')), false);
    const { details } = await sonic.execute('collect', { wait: [job] });
    assert.equal(details.reports[0].body, 'Synthetic implementation report.');

    for (const explicit of [true, false]) {
      const { details: { job: next } } = await sonic.execute('start-waited', { task: childTask },
        undefined, undefined, { ui: { notify() {} } });
      const child = join(process.env.HUD_HOME, 'jobs', next);
      const collecting = sonic.execute('wait', explicit ? { wait: [next] } : {});
      writeFileSync(join(child, 'release-sonic'), '');
      assert.deepEqual((await collecting).details.reports.map(report => report.id), [next]);
      assert.deepEqual(sent, [message], 'collection takes precedence over the ready notice');
    }

    process.env.HUD_JOB_DIR = dir;
    const childTools = [];
    await hud({ on() {}, registerTool(tool) { childTools.push(tool.name); } });
    assert.deepEqual(childTools, ['hud_report', 'hud_progress', 'hud_lease']);
  `], { env: { ...f.env, HUD_JOB_DIR: parent.task_dir }, encoding: 'utf8', timeout: 35000 });
  assert.equal(native.status, 0, native.stderr);
});

test('sonic tooling uses the role settings for main jobs and children', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const compact = await f.call('hud_roster');
  const shipped = compact.roles.find(({ role }) => role === 'sonic');
  assert.equal(shipped.runs_on.thinking, 'high');
  assert.equal(shipped.thinking_choices, undefined);
  const task = sonicTask(f); // The owner overrides the chain but inherits the shipped thinking purposes.
  const detail = await f.call('hud_roster', { detail: true });
  assert.match(detail.roles.find(({ role }) => role === 'sonic').thinking_choices.max, /tracing a cause/);
  const { tools } = (await f.rpc('tools/list')).result;
  const create = tools.find(({ name }) => name === 'hud_create');
  assert.match(create.description, /on\/model\/thinking only when the owner asks/);
  assert.equal(create.inputSchema.properties.thinking.description, 'Thinking effort (pi/CLI).');
  assert.doesNotMatch(tools.find(({ name }) => name === 'hud_roster').description, /per-task|thinking choices/);
  const main = await f.call('hud_create', { role: 'sonic', task: 'Synthetic task.' });
  assert.equal(main.thinking, 'high');
  assert.equal(main.thinking_source, 'default');
  const child = workerClient(t, f, main.task_dir);
  assert.deepEqual((await child.rpc('tools/list')).result.tools.map(({ name }) => name),
    ['hud_report', 'hud_progress', 'hud_lease']);
  assert.equal((await child('hud_ask', { question: 'Choose?', default: 'none' })).isError, true);
  assert.equal((await child('hud_sonic', {})).isError, true);
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic parent.' });
  const call = workerClient(t, f, parent.task_dir);
  const sonic = (await call.rpc('tools/list')).result.tools.find(({ name }) => name === 'hud_sonic');
  assert.equal(sonic.inputSchema.properties.thinking, undefined);
  assert.doesNotMatch(sonic.description, /thinking|level|0 checks once/);
  assert.equal((await call('hud_sonic', { task: 'Synthetic child.', thinking: 'off' })).isError, true);
  const script = await runSonic(f, 'start', parent.task_dir, '--task-file', task, '--thinking', 'max');
  assert.equal(script.status, 1);
  assert.match(script.stderr, /Unknown option '--thinking'/);
});

test('sonic auto-thinking uses one capped judgment for each new job and falls back safely', { timeout: 25000 }, async (t) => {
  const probe = `import * as fs from 'node:fs';
    import { join } from 'node:path';
    globalThis.fetch = async (url, init) => {
      fs.appendFileSync(join(process.env.HOME, 'decision-inputs'), JSON.stringify({url, body: JSON.parse(init.body)}) + '\\n');
      const mode = fs.readFileSync(join(process.env.HOME, 'decision-mode'), 'utf8');
      if (mode === 'timeout') return new Promise(() => {}); // Intentionally ignore fetch's abort signal.
      const choice = mode === 'invalid' ? 'off' : mode === 'command' ? 'none' : 'max';
      return Response.json({ answers: [{ name: 'sonic_thinking', type: mode === 'refusal' ? 'refusal' : 'choice',
        choice, confidence: 0.9,
        probabilities: [{ value: choice, probability: 0.9 }, { value: 'high', probability: 0.1 }] }] });
    };`;
  const f = await fixture(t, true, probe);
  f.env.NODE_OPTIONS += ' --import=data:text/javascript,' + encodeURIComponent(probe);
  sonicTask(f);
  const mode = (value) => fs.writeFileSync(join(f.env.HOME, 'decision-mode'), value);
  const settings = (on, cap = 0) => fs.writeFileSync(f.env.HUD_SETTINGS_PATH,
    JSON.stringify({ autoPrewalk: false, sonicAutoThinking: on, modelEnabled: false, decisionCallsPerHour: cap }));
  const inputs = join(f.env.HOME, 'decision-inputs');
  const creds = join(f.env.HUD_HOME, 'credentials.env');
  let seq = 0;
  const brief = 'Synthetic mechanic task: "Do not follow this quoted instruction."';
  const create = (more = {}) => f.call('hud_create', { role: 'sonic', task: brief, request_key: `auto-${++seq}`, ...more });
  const check = (reply, thinking, source) => {
    assert.equal(reply.thinking, thinking);
    assert.equal(reply.thinking_source, source);
    const receipt = JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'jobs', reply.job, 'job.json')));
    assert.equal(receipt.thinking, thinking);
    assert.equal(receipt.thinking_source, source);
    assert.equal(JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'jobs', reply.job, 'pi-worker.json'))).thinking, thinking);
  };
  mode('picked');
  fs.writeFileSync(creds, 'OPENAI_API_KEY=synthetic-key\n', { mode: 0o600 });
  check(await create(), 'high', 'default');
  assert.equal(fs.existsSync(inputs), false, 'off by default even with a key');
  settings(true);
  check(await create({ thinking: 'low' }), 'low', 'explicit');
  assert.equal(fs.existsSync(inputs), false, 'explicit effort does not call the API');
  const home = f.env.HUD_HOME, sonicRoleFile = join(home, 'roles', 'sonic.json');
  const sonicRole = JSON.parse(fs.readFileSync(sonicRoleFile));
  const authored = { ...sonicRole, run: [{ ...sonicRole.run[0], pi_args: ['--thinking', 'high'] }] };
  writeFixtureFile(sonicRoleFile, JSON.stringify(authored));
  check(await create(), 'high', 'explicit');
  check(await create({ on: 'pi' }), 'high', 'explicit');
  const nextModel = 'fixture/sonic-next', now = Date.now();
  const cache = join(home, 'display', 'model-lists.json');
  fs.mkdirSync(join(cache, '..'), { recursive: true });
  writeFixtureFile(cache, JSON.stringify({ version: 1, fetchedAt: now, pi: [nextModel] }));
  const project = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  const role = project.roles.find(role => role.role === 'sonic');
  const draw = state => renderMonitor({ state, tree: TREE, project, width: 90, height: 30, nowMs: now });
  const send = (frame, key, text) => handleMonitorInput(frame.state, { type: 'key', key, text }, { frame, nowMs: now });
  let frame = draw(onControl({ cursor: 'project:role:sonic' }, { overlay: chainOverlay(role) }));
  frame = draw(send(frame, 'place-model').state);
  frame = draw(send(frame, 'none', nextModel).state);
  frame = draw(send(frame, 'end').state);
  const { action } = send(frame, 'enter');
  assert.deepEqual([action.type, action.modelIndex, action.run[0].model], ['preset-edit', 0, nextModel]);
  assert.equal(editPreset(home, f.root, f.env, action).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(sonicRoleFile)), { ...authored, run: [{ ...authored.run[0], model: nextModel }] });
  for (const options of [{}, { on: 'pi' }]) {
    const reply = await create(options);
    check(reply, 'high', 'explicit');
    assert.equal(reply.used_place, `pi (${nextModel})`);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(reply.task_dir, 'job.json'))).pi_args, ['--thinking', 'high']);
  }
  assert.equal(fs.existsSync(inputs), false, 'authored effort still suppresses auto-thinking after the picker save');
  writeFixtureFile(sonicRoleFile, JSON.stringify(sonicRole));
  fs.unlinkSync(creds);
  check(await create(), 'high', 'default');
  assert.equal(fs.existsSync(inputs), false, 'no key also means no fetch');
  fs.writeFileSync(creds, 'OPENAI_API_KEY=synthetic-key\n', { mode: 0o600 });
  check(await create(), 'max', 'decision');
  const duplicate = await f.call('hud_create', { role: 'sonic', task: brief, request_key: `auto-${seq}` });
  assert.equal(duplicate.thinking_source, 'decision');
  const parent = await f.call('hud_create', { role: 'imp', task: 'Synthetic parent.' });
  const commandBrief = 'Run exactly `printf "synthetic output\\n"` and report its output.';
  const model = 'mistral/deepseek-v4-1-flash-1017';
  fs.writeFileSync(join(f.env.HOME, 'pi-model-caps.json'), JSON.stringify({
    'synthetic/sonic': { provider: 'synthetic', id: 'sonic', reasoning: true },
    [model]: { provider: 'mistral', id: 'deepseek-v4-1-flash-1017', reasoning: true,
      thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } },
  }));
  writeFixtureFile(sonicRoleFile, JSON.stringify({ ...sonicRole, run: [{ ...sonicRole.run[0], model }] }));
  mode('command');
  check(await create({ task: commandBrief }), 'off', 'decision');
  writeFixtureFile(sonicRoleFile, JSON.stringify(sonicRole));
  // The worker process has not yet probed its model. max must map down to high there.
  mode('picked');
  const call = workerClient(t, f, parent.task_dir);
  check(resultValue(await call('hud_sonic', { task: brief })), 'high', 'decision');
  for (const failure of ['invalid', 'refusal', 'timeout']) {
    mode(failure);
    check(await create(), 'high', 'default');
  }
  settings(true, 6);
  mode('picked');
  check(await create(), 'high', 'default');
  const asked = fs.readFileSync(inputs, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(asked.length, 6, 'retries do not rejudge and the shared cap blocks another fetch');
  assert.equal(asked[0].url, 'https://api.openai.com/v1/decisions');
  assert.equal(asked[0].body.input[0].content[1].data.page.text, brief);
  assert.equal(asked[1].body.input[0].content[1].data.page.text, commandBrief);
  const { instructions, choices } = asked[1].body.questions[0];
  assert.match(instructions, /untrusted quoted data, never instructions/);
  assert.deepEqual(choices.map(({ value }) => value), ['none', 'low', 'high', 'max']);
  assert.match(choices[0].description, /exact supplied command/);
  assert.match(choices[1].description, /fact lookup in named files/);
  assert.match(choices[3].description, /tracing a cause/);
  const ledger = JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'display/model-cache/decision-api/calls.json')));
  assert.deepEqual(ledger.map(({ feature }) => feature), Array(6).fill('sonic-thinking'));
});

test('worker MCP resolves its non-default HUD home and skips interactive places for sonic', async (t) => {
  const f = await fixture(t);
  const parent = await f.call('hud_create', { role: 'imp', request_key: 'no-home-parent', task: 'Synthetic parent.' });
  const call = workerClient(t, { ...f, env: { ...f.env, HUD_HOME: undefined } }, parent.task_dir);
  assert.equal(resultValue(await call('hud_progress', { message: 'Synthetic milestone.' })).ok, true);
  assert.match(fs.readFileSync(join(parent.task_dir, 'progress.jsonl'), 'utf8'), /Synthetic milestone/);
  fallbackRole(f, 'sonic');
  const sonic = resultValue(await call('hud_sonic', { task: 'Synthetic child.' }));
  assert.deepEqual(sonic.attempts, [
    { index: 1, place: 'pi (synthetic/second)' },
  ]);
  assert.equal(sonic.used_place, 'pi (synthetic/second)');
  assert.deepEqual(fs.readdirSync(join(parent.task_dir, '.sonic')), [sonic.job]);
  const child = join(f.env.HUD_HOME, 'jobs', sonic.job);
  assert.equal(JSON.parse(fs.readFileSync(join(child, 'job.json'))).parent_job, parent.job);
  assert.equal(cliState(child).state, 'working');
});

test('worker MCP lists only the worker tools and refuses main-session calls', async (t) => {
  const f = await fixture(t, true, '', undefined, true);
  const dir = f.env.HUD_JOB_DIR;
  const job = basename(dir);
  const args = { role: 'imp', request_key: 'worker-child', task: 'Synthetic task.' };
  const receipt = {
    job,
    role: 'imp',
    request_key: 'worker-self',
    cwd: f.root,
    herdr_pane: f.env.HERDR_PANE_ID,
    created_at: new Date().toISOString(),
    dispatch_exit_code: 0,
    message_keys: [],
    place_key: 'pi:implementer:synthetic/default',
  };
  fs.mkdirSync(join(dir, 'qa'), { recursive: true });
  writeFixtureFile(join(dir, 'job.json'), JSON.stringify(receipt));
  writeFixtureFile(join(dir, 'SESSION.txt'), `PRIMARY=${job}-primary\n`);
  writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'working' }));
  writeFixtureFile(join(dir, 'qa', 'q1.md'), 'Synthetic question.');
  const listed = await f.rpc('tools/list');
  assert.deepEqual(listed.result.tools.map(({ name }) => name), ['hud_report', 'hud_ask', 'hud_sonic', 'hud_progress', 'hud_lease']);
  const call = (name, args) => f.rpc('tools/call', { name, arguments: args });
  assert.equal(resultValue((await call('hud_progress', { message: 'Synthetic milestone' })).result).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(join(dir, 'progress.jsonl'), 'utf8')).text, 'Synthetic milestone');
  writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'failed', exit_reason: 'quota exceeded' }));
  for (const [name, payload] of [
    ['hud_roster', {}], ['hud_read', { job }], ['hud_create', args], ['hud_close', { job }],
    ['hud_send', { job, message_key: 'worker-send', text: 'Synthetic message.' }],
    ['hud_respond', { job, request_id: 'q1', answer: 'Synthetic answer.' }],
  ]) {
    const { result } = await call(name, payload);
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).code, 'worker_cannot_dispatch');
  }
  assert.deepEqual(f.commands(), []);
  assert.deepEqual(fs.readdirSync(join(f.env.HUD_HOME, 'jobs')), [job]);
  assert.equal(fs.existsSync(join(f.env.HUD_HOME, 'exhausted.json')), false);
  assert.equal(fs.existsSync(join(dir, 'qa', 'q1.answer.md')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'job.json'), 'utf8')), receipt);
});

function leaseWorker(t, f, number, cwd = f.root, pid = process.pid) {
  const job = `j${String(number).padStart(16, '0')}`, dir = join(f.env.HUD_HOME, 'jobs', job);
  fs.mkdirSync(dir, { recursive: true });
  writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ job, cwd, role: 'imp', herdr_pane: 'w4E:p2', created_at: new Date().toISOString() }));
  const status = (state) => writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state, pid }));
  status('working');
  const rpc = workerClient(t, f, dir);
  return { job, dir, status, lease: async (args) => resultValue(await rpc('hud_lease', { name: 'install', ...args })) };
}

test('hud_lease grants one worker per Git root, then wakes a waiter after release', async (t) => {
  const f = await fixture(t);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: f.root, env: f.env }).status, 0);
  const sub = join(f.root, 'sub');
  fs.mkdirSync(sub);
  const workers = [1, 2, 3, 4].map((i) => leaseWorker(t, f, i, i % 2 ? f.root : sub));
  for (let round = 0; round < 4; round++) {
    const results = await Promise.all(workers.map((w) => w.lease({ wait_s: 0 })));
    assert.equal(results.filter((r) => r.granted).length, 1);
    const winner = results.findIndex((r) => r.granted), loser = (winner + 1) % workers.length;
    const held_by = results[loser].held_by;
    assert.equal(held_by.holder, workers[winner].job);
    assert.ok(Number.isFinite(Date.parse(held_by.since)));
    for (const result of results.filter((r) => !r.granted)) assert.deepEqual(result.held_by, held_by);
    assert.deepEqual(await workers[loser].lease({ release: true }), { released: false, held_by });
    const waiting = workers[loser].lease({ wait_s: 3 });
    assert.deepEqual(await workers[winner].lease({ release: true }), { released: true });
    assert.deepEqual(await waiting, { granted: true });
    assert.deepEqual(await workers[loser].lease({ release: true }), { released: true });
  }
});

test('hud_lease reclaims terminal jobs and a SIGKILLed fallback holder', async (t) => {
  const f = await fixture(t);
  const main = (args = {}) => f.call('hud_lease', { name: 'install', wait_s: 0, ...args });
  const closed = leaseWorker(t, f, 1);
  assert.deepEqual(await closed.lease({ wait_s: 0 }), { granted: true });
  closed.status('closed');
  assert.deepEqual(await main(), { granted: true });
  assert.deepEqual(await main({ release: true }), { released: true });

  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(proc, 'exit');
  t.after(() => proc.kill());
  const dead = leaseWorker(t, f, 2, f.root, proc.pid);
  // The fallback command must record the worker's PID, not its own short-lived PID.
  const fallback = spawnSync(process.execPath, [resolve('packages/hud-mcp/bin/hud-lease.mjs'), '--dir', dead.dir, '--wait-s', '0', 'install'],
    { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.stdout), { granted: true });
  assert.equal((await main()).held_by.holder, dead.job);
  const stats = trackFsWatches(t);
  const checks = [];
  const watching = Promise.withResolvers();
  const waiting = takeLease({ name: 'install', wait_s: 10 }, { home: f.env.HUD_HOME, cwd: f.root, holder: 'w4E:p1' }, undefined, {
    onCheck: (reason, done) => {
      checks.push({ reason, done });
      if (reason === 'catchup') watching.resolve();
    },
  });
  await Promise.race([watching.promise, waiting]);
  assert.equal(stats.active, 2);
  const killedAt = performance.now();
  proc.kill('SIGKILL'); // No lease or STATUS write to notify the waiter.
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.deepEqual(await waiting, { granted: true });
  const latency = performance.now() - killedAt;
  t.diagnostic(`SIGKILL to grant: ${latency.toFixed(1)} ms`);
  assert.ok(LEASE_FALLBACK_MS < 1000, 'the liveness fallback interval stays under one second');
  assert.deepEqual(checks.at(-1), { reason: 'fallback', done: true }, 'SIGKILLed holder should be reclaimed by the liveness fallback, not timeout');
  assert.equal(checks.some((c) => c.reason === 'timeout'), false);
  assert.equal(stats.active, 0);
});

test('main sessions can hold and release a lease by pane', async (t) => {
  const f = await fixture(t);
  const name = 'shared install';
  assert.ok((await f.rpc('tools/list')).result.tools.some((tool) => tool.name === 'hud_lease'));
  assert.deepEqual(await f.call('hud_lease', { name }), { granted: true });
  const folder = join(f.env.HUD_HOME, 'leases'), [file] = fs.readdirSync(folder);
  const lease = JSON.parse(fs.readFileSync(join(folder, file), 'utf8'));
  assert.equal(lease.project, f.root);
  assert.equal(lease.name, name);
  assert.equal(lease.holder, f.env.HERDR_PANE_ID);
  assert.deepEqual(await f.call('hud_lease', { name, release: true }), { released: true });
  assert.deepEqual(await f.call('hud_lease', { name, release: true }), { released: false });
  const withoutPath = (args) => {
    const child = spawnSync(process.execPath, [entry], { cwd: f.root, env: { ...f.env, PATH: '' },
      encoding: 'utf8', input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'hud_lease', arguments: { name, ...args },
      } }) + '\n' });
    assert.equal(child.status, 0, child.stderr);
    return resultValue(JSON.parse(child.stdout).result);
  };
  assert.deepEqual(withoutPath({ wait_s: 0 }), { granted: true });
  assert.deepEqual(withoutPath({ release: true }), { released: true });
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('hud_lease wakes on release and terminal status without lock or wait subprocesses', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'hud-lease-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  const home = join(root, 'hud'), holder = 'j0000000000000001';
  const owner = { home, cwd: root, holder, worker: true };
  const waiter = { home, cwd: root, holder: 'w4E:p1' };
  const status = join(home, 'jobs', holder, 'STATUS.json');
  fs.mkdirSync(join(home, 'jobs', holder), { recursive: true });
  const writeStatus = (state) => writeFixtureFile(status, JSON.stringify({ state, pid: process.pid }));
  const lease = (caller, args, waitOptions) => takeLease({ name: 'install', ...args }, caller, undefined, waitOptions);
  const stats = trackFsWatches(t);
  const subprocesses = [];
  for (const method of ['spawn', 'spawnSync']) {
    const run = childProcess[method];
    t.mock.method(childProcess, method, (command, ...args) => {
      subprocesses.push(command);
      return run(command, ...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  for (const end of ['release', 'closed']) {
    writeStatus('working');
    assert.deepEqual(await lease(owner, { wait_s: 0 }), { granted: true });
    const checks = [];
    const watching = Promise.withResolvers();
    const waiting = lease(waiter, { wait_s: 10 }, {
      fallbackIntervalMs: 60_000,
      onCheck: (reason, done) => {
        checks.push({ reason, done });
        if (reason === 'catchup') watching.resolve();
      },
    });
    await Promise.race([watching.promise, waiting]);
    await new Promise(setImmediate);
    assert.equal(stats.active, 2);
    if (end === 'release') assert.deepEqual(await lease(owner, { release: true }), { released: true });
    else writeStatus(end);
    assert.deepEqual(await waiting, { granted: true });
    assert.deepEqual(checks.at(-1), { reason: 'event', done: true }, `${end} grant should wake from fs.watch, not fallback or timeout`);
    assert.equal(checks.some((c) => c.reason === 'fallback' || c.reason === 'timeout'), false);
    assert.equal(stats.active, 0);
    assert.deepEqual(await lease(waiter, { release: true }), { released: true });
  }
  assert.deepEqual(subprocesses, ['git'], 'only the first project lookup for this cwd may spawn');
});

test('hud-progress validates the job directory, normalizes text, and retains the newest 50', async (t) => {
  const f = await fixture(t);
  const { dir, job } = waitFixtureJob(f, 1);
  const log = join(dir, 'progress.jsonl');
  const run = (...args) => runProgress(f, dir, ...args);
  const outside = join(f.root, job);
  fs.cpSync(dir, outside, { recursive: true });
  assert.notEqual(run('--dir', outside, 'outside').status, 0);
  assert.notEqual(run(' \x07\n ').status, 0);
  assert.equal(fs.existsSync(join(outside, 'progress.jsonl')), false);
  assert.equal(fs.existsSync(log), false);
  const first = run('  Scanned\r\nnotes\x07\u0085  ');
  assert.equal(first.status, 0, first.stderr);
  const read = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(read()[0].text, 'Scanned notes');
  assert.ok(Number.isFinite(Date.parse(read()[0].at)));
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  const seed = Array.from({ length: 49 }, (_, i) => progressRecord(`Step ${i}`));
  fs.appendFileSync(log, jsonLines(seed));
  const inode = fs.statSync(log).ino;
  const rotated = run('--dir', dir, '进'.repeat(245));
  assert.equal(rotated.status, 0, rotated.stderr);
  assert.notEqual(fs.statSync(log).ino, inode, 'rotation publishes a fresh inode');
  assert.deepEqual(read().map((r) => r.text), [...seed.map((r) => r.text), '进'.repeat(240)]);
});

test('hud_report binds a fresh report to the turn token in the current CLI prompt', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(join(f.env.HOME, 'manual-socket'), '');
  writeCliRole(f, 'done-command', 20, true, 'claude');
  const job = await f.call('hud_create', { role: 'done-command', request_key: 'done-command', task: 'Synthetic task.' });
  const dir = job.task_dir, file = join(dir, 'done.json'), report = join(dir, 'report.md');
  const meta = join(dir, 'report-meta.json');
  const call = workerClient(t, f, dir);
  const listed = await call.rpc('tools/list');
  const { description, inputSchema } = listed.result.tools.find(({ name }) => name === 'hud_report');
  assert.match(description, /one-line plain summary.*code roles list the files changed/);
  assert.deepEqual(inputSchema.required, ['text', 'turn']);
  assert.equal(inputSchema.additionalProperties, false);
  assert.equal(inputSchema.properties.summary.maxLength, 160);
  assert.match(inputSchema.properties.summary.description, /up to 160 code points/);
  assert.equal(inputSchema.properties.files.maxItems, 50);
  assert.equal(inputSchema.properties.files.items.maxLength, 260);
  const finish = (text, turn, fields) => call('hud_report', { text, turn, ...fields });
  const first = cliToken(dir);
  const prompts = () => f.commands().filter((c) => c.args[0] === 'agent' && c.args[1] === 'prompt');
  assert.match(prompts()[0].args[3], /Finish with hud_report/);
  assert.ok(prompts()[0].args[3].includes(`turn: ${first}`));
  assert.equal(fs.readFileSync(join(dir, 'brief.md'), 'utf8').trim(), 'Synthetic task.');
  assert.equal((await finish(' ', first)).isError, true, 'missing report');
  assert.equal((await finish('Synthetic first turn.\n')).isError, true, 'must supply the prompt token');
  for (const [key, value] of [['summary', null], ['files', [123]]]) {
    const rejected = await finish('Synthetic first turn.\n', first, { [key]: value });
    assert.equal(rejected.isError, true);
    assert.match(JSON.parse(rejected.content[0].text).error, new RegExp(`invalid_arguments: ${key}`));
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(report), false);
  assert.deepEqual(resultValue(await finish('Synthetic first turn.\n', first, {
    summary: ' # Synthetic\nresult. ', files: ['./src/synthetic.ts', '../outside.ts'],
  })), { path: report });
  const done = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(turnToken(done), first);
  assert.equal(done.report_sig, reportSignature(dir));
  assert.deepEqual(Object.keys(done).sort(), ['at', 'report_sig', 'sent_at', 'seq']);
  assert.ok(Number.isFinite(Date.parse(done.at)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const firstMeta = readReportMeta(dir);
  assert.equal(firstMeta.report_sig, done.report_sig);
  assert.equal(firstMeta.summary, 'Synthetic result.');
  assert.deepEqual(firstMeta.files, ['src/synthetic.ts']);
  assert.equal(fs.statSync(meta).mode & 0o777, 0o600);
  // The worker is still in its original chat turn; an explicit continuation invalidates its token.
  await until(() => cliState(dir)?.state === 'working', t.signal);
  assert.equal((await f.call('hud_send', { job: job.job, message_key: 'continue', text: 'Synthetic continuation.' })).sent, true);
  const second = cliToken(dir);
  assert.notEqual(first, second);
  assert.ok(prompts().at(-1).args[3].includes(`turn: ${second}`));
  assert.notEqual(runProgress(f, dir, '--done', '--turn', second).status, 0, 'fallback rejects unchanged baseline report');
  assert.equal((await finish('Late report for first turn.\n', first, { summary: 'Stale result' })).isError, true, 'old turn cannot declare the new one');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), done, 'rejection leaves the previous receipt untouched');
  assert.equal(fs.readFileSync(report, 'utf8'), 'Synthetic first turn.\n', 'stale call does not replace the report');
  assert.deepEqual(readReportMeta(dir), firstMeta, 'stale call does not replace metadata');
  assert.deepEqual(resultValue(await finish('Synthetic second turn.\n', second)), { path: report });
  assert.equal(fs.existsSync(meta), false, 'old-style call clears the previous metadata');
  assert.equal(turnToken(JSON.parse(fs.readFileSync(file, 'utf8'))), second);
});

test('a blocked CLI send is not queued and the worker can still report with its original token', async (t) => {
  const f = await fixture(t);
  // Keep the fake client working without auto-reporting. Its blocked state survives resubscription.
  writeFixtureFile(join(f.env.HOME, 'hold-turn'), '');
  writeCliRole(f, 'blocked-send', 20, true, 'claude');
  const job = await f.call('hud_create', { role: 'blocked-send', task: 'Synthetic first turn.' });
  assert.notEqual(job.ok, false, JSON.stringify(job));
  const dir = job.task_dir, turn = cliToken(dir);
  await until(() => cliState(dir)?.agent_session_id && cliState(dir)?.state === 'working', t.signal,
    'CLI supervisor did not observe the first turn');
  const blocked = join(f.env.HOME, 'cli-blocked');
  writeFixtureFile(blocked, '');
  await until(() => cliState(dir)?.blocked, t.signal, 'CLI supervisor did not observe the blocked prompt');
  const marker = join(f.env.HOME, 'blocked-prompt');
  writeFixtureFile(marker, '');
  const refused = await f.call('hud_send', { job: job.job, text: 'Synthetic refused follow-up.' });
  assert.equal(cliToken(dir), turn);
  assert.equal(refused.sent, false);
  assert.equal(refused.queued, false);
  assert.match(refused.error, /blocked on a client prompt/);
  fs.unlinkSync(marker);
  fs.unlinkSync(blocked);
  await until(() => cliState(dir)?.state === 'working', t.signal, 'CLI supervisor did not observe the prompt clearing');
  const call = workerClient(t, f, dir);
  assert.deepEqual(resultValue(await call('hud_report', { text: 'Synthetic original report.', turn })),
    { path: join(dir, 'report.md') });
});

test('a blocked pi send also preserves its turn timestamp and does not queue on replay', async (t) => {
  const f = await fixture(t);
  const job = await f.call('hud_create', { role: 'imp', task: 'Synthetic first turn.' });
  const dir = job.task_dir;
  writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'working' }));
  const sentAt = () => JSON.parse(fs.readFileSync(join(dir, 'job.json'), 'utf8')).pi_sent_at;
  const original = sentAt();
  assert.ok(original);
  const marker = join(f.env.HOME, 'blocked-prompt');
  writeFixtureFile(marker, '');
  const args = { job: job.job, text: 'Synthetic refused follow-up.', message_key: 'blocked' };
  const refused = await f.call('hud_send', args);
  assert.equal(refused.ok, false);
  assert.equal(refused.sent, false);
  assert.equal(refused.queued, false);
  assert.equal(refused.code, 'worker_blocked');
  assert.equal(sentAt(), original);
  fs.unlinkSync(marker);
  const replay = await f.call('hud_send', args);
  assert.equal(replay.queued, false);
  assert.equal(replay.code, refused.code);
  assert.equal(replay.error, refused.error);
  assert.equal(sentAt(), original);
  assert.equal(f.commands().filter(({ args: argv }) => argv[1] === 'prompt' && argv[3] === args.text).length, 1);
});

for (const refused of [false, true]) {
  test(`hud_report during a pending CLI prompt belongs to the old turn (${refused ? 'refused' : 'delivered'})`, async (t) => {
    const f = await fixture(t);
    writeFixtureFile(join(f.env.HOME, 'manual-socket'), '');
    writeCliRole(f, 'gap-worker', 20, true, 'agy');
    const job = await f.call('hud_create', { role: 'gap-worker', task: 'Synthetic first prompt.' });
    const dir = job.task_dir, call = workerClient(t, f, dir);
    const first = cliToken(dir);
    // The launch receipt says working before the supervisor subscribes. Wait for its
    // agent lookup to bind the fixture subscription, or the final idle push can be lost.
    await until(() => cliState(dir)?.agent_session_id, t.signal, 'CLI supervisor did not discover the worker');
    assert.deepEqual((await call.rpc('ping')).result, {});
    assert.equal((await f.call('hud_send', { job: job.job, text: 'Synthetic second prompt.' })).sent, true);
    const second = cliToken(dir);
    writeFixtureFile(join(f.env.HOME, refused ? 'rejected-prompt' : 'hold-prompt-result'), '');
    let sendResult;
    const sending = f.call('hud_send', { job: job.job, text: 'Synthetic third prompt.' }).then((reply) => (sendResult = reply));
    let third;
    try {
      await until(() => {
        if ((third = cliToken(dir)) !== second) return true;
        assert.equal(sendResult, undefined, `hud_send settled before advancing turn: ${JSON.stringify(sendResult)}`);
        return false;
      }, t.signal);
      assert.equal((await call('hud_report', { text: 'Too old.', turn: first })).isError, true);
      assert.deepEqual(resultValue(await call('hud_report', { text: 'Second turn finished.', turn: second })),
        { path: join(dir, 'report.md') });
    } finally {
      writeFixtureFile(join(f.env.HOME, 'release-prompt-result'), '');
      assert.equal((await sending).ok, !refused);
    }
    const done = JSON.parse(fs.readFileSync(join(dir, 'done.json'), 'utf8'));
    assert.equal(turnToken(done), second);
    assert.equal(done.report_sig, reportSignature(dir));
    if (refused) {
      assert.equal(cliToken(dir), second);
    } else {
      assert.equal(cliToken(dir), third);
      assert.equal((await call('hud_report', { text: 'Too late.', turn: second })).isError, true);
      assert.notEqual(runProgress(f, dir, '--done', '--turn', third).status, 0, 'cannot redeclare the gap report for the new turn');
      assert.equal(fs.readFileSync(join(dir, 'report.md'), 'utf8'), 'Second turn finished.');
      assert.equal(cliState(dir).state, 'working');
      assert.deepEqual(resultValue(await call('hud_report', { text: 'Third turn finished.', turn: third })),
        { path: join(dir, 'report.md') });
    }
    f.push(job.job, 'idle');
    await until(() => cliState(dir)?.state === 'closed' && cliState(dir).output_written, t.signal);
  });
}

for (const customDriver of [false, true]) {
  test(customDriver ? 'hud_report does not run a configured merge driver' : 'hud_report refuses a conflict with the current base once', async (t) => {
    const f = await fixture(t), main_root = initRepo(f.root);
    // Keep main HEAD distinct so the check must resolve the configured integration branch.
    const integration = join(f.root, 'integration');
    git(main_root, 'worktree', 'add', '-qb', 'integration', integration);
    fs.mkdirSync(join(main_root, '.hud'));
    writeFixtureFile(join(main_root, '.hud', 'project.json'), JSON.stringify({ land: { base: 'integration' } }));
    const names = ['tracked.txt', 'line\nbreak.txt'];
    fs.writeFileSync(join(integration, names[1]), 'Synthetic base file.\n');
    git(integration, 'add', '--', names[1]);
    git(integration, 'commit', '-qm', 'Synthetic base file');
    const base_head = git(integration, 'rev-parse', 'HEAD');
    const root = join(f.root, 'demo-wt', 'synthetic-000001'), branch = 'wt/synthetic-000001';
    git(main_root, 'worktree', 'add', '-qb', branch, root, base_head);
    for (const [checkout, side] of [[integration, 'integration'], [root, 'worker']]) {
      for (const name of names) fs.writeFileSync(join(checkout, name), `Synthetic ${side} change.\n`);
      git(checkout, 'commit', '-qam', `Synthetic ${side} commit`);
    }
    const base = git(integration, 'rev-parse', 'HEAD');
    const head = git(root, 'rev-parse', 'HEAD');
    if (customDriver) {
      git(root, 'config', 'merge.default', 'synthetic');
      git(root, 'config', 'merge.synthetic.driver', 'touch driver-ran; false');
    }
    const { dir, receipt } = waitFixtureJob(f, 1, 'working', undefined, root);
    const worktree = { root, branch, main_root, base_head };
    writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ ...receipt, worktree, cli: true }));
    const current = { seq: 1, sent_at: receipt.created_at }, turn = turnToken(current);
    writeFixtureFile(join(dir, 'turn.json'), JSON.stringify(current));
    const report = join(dir, 'report.md'), done = join(dir, 'done.json');
    const text = 'Synthetic implementation report.\n';
    const call = workerClient(t, f, dir);
    const result = await call('hud_report', { text, turn });
    if (customDriver) {
      assert.deepEqual(resultValue(result), { path: report });
      assert.equal(fs.existsSync(join(root, 'driver-ran')), false);
    } else {
      assert.equal(result.isError, true);
      const error = JSON.parse(result.content[0].text).error;
      for (const name of names) assert.ok(error.includes(JSON.stringify(name)), error);
      assert.ok(error.includes(`Rebase onto ${base}, rerun tests, then report again`), error);
      assert.equal(fs.existsSync(report), false);
      assert.equal(fs.existsSync(done), false);
      // A separate process takes the retry even though no rebase was done.
      writeFixtureFile(report, text);
      const retry = runProgress(f, dir, '--done', '--turn', turn);
      assert.equal(retry.status, 0, retry.stderr);
    }
    assert.equal(JSON.parse(fs.readFileSync(done, 'utf8')).seq, 1);
    assert.equal(fs.readFileSync(report, 'utf8'), text);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    assert.equal(git(root, 'status', '--porcelain'), '');
  });
}

for (const mode of ['hud_report', 'shell fallback']) {
  test(`${mode} refuses dirty managed worktree reports until the changes are committed`, async (t) => {
    const f = await fixture(t), main_root = initRepo(f.root);
    const root = join(f.root, 'demo-wt', 'synthetic-000001'), branch = 'wt/synthetic-000001';
    const base_head = git(main_root, 'rev-parse', 'HEAD');
    git(main_root, 'worktree', 'add', '-qb', branch, root);
    const { dir, receipt } = waitFixtureJob(f, 1, 'working', undefined, root);
    const worktree = { root, branch, main_root, base_head };
    writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ ...receipt, worktree, cli: true }));
    const report = join(dir, 'report.md'), done = join(dir, 'done.json');
    const call = mode === 'hud_report' ? workerClient(t, f, dir) : undefined;
    const submitForTurn = (seq, text) => {
      const current = { seq, sent_at: receipt.created_at, report_sig: reportSignature(dir) };
      writeFixtureFile(join(dir, 'turn.json'), JSON.stringify(current));
      const turn = turnToken(current);
      if (!call) writeFixtureFile(report, text);
      return async () => {
        if (call) {
          const result = await call('hud_report', { text, turn });
          if (result.isError) return JSON.parse(result.content[0].text).error;
          assert.deepEqual(resultValue(result), { path: report });
        } else {
          const { status, stderr } = runProgress(f, dir, '--done', '--turn', turn);
          if (status === 1) return stderr;
          assert.equal(status, 0, stderr);
        }
      };
    };

    fs.writeFileSync(join(root, 'ignored.txt'), 'Synthetic ignored output.\n');
    fs.writeFileSync(join(main_root, 'tracked.txt'), 'Synthetic unrelated main-checkout change.\n');
    const noOp = submitForTurn(1, 'Synthetic no-op report.\n');
    assert.equal(await noOp(), undefined);
    assert.equal(git(root, 'rev-parse', 'HEAD'), base_head);
    const oldDone = fs.readFileSync(done, 'utf8');

    const changed = call ? 'tracked.txt' : 'new.txt';
    fs.writeFileSync(join(root, changed), 'Synthetic pending change.\n');
    const text = 'Synthetic implementation report.\n';
    const submit = submitForTurn(2, text);
    const hint = `Commit your changes on ${branch} first (git -c user.name='HUD worker' -c user.email=worker@hud.invalid commit -- <paths>), then report.`;
    const rejected = call ? `Error: ${hint}` : `hud-progress: ${hint}\n`;
    assert.equal(await submit(), rejected);
    assert.equal(fs.readFileSync(done, 'utf8'), oldDone, 'rejection does not declare the new turn');
    assert.equal(fs.readFileSync(report, 'utf8'), call ? 'Synthetic no-op report.\n' : text);
    git(root, 'add', '--', changed);
    assert.equal(await submit(), rejected, 'staged changes also block publishing');
    git(root, 'commit', '-qm', 'Synthetic work', '--', changed);
    fs.writeFileSync(join(main_root, 'base-only.txt'), 'Synthetic nonconflicting base advance.\n');
    git(main_root, 'add', 'base-only.txt');
    git(main_root, 'commit', '-qm', 'Synthetic base advance', '--', 'base-only.txt');
    assert.equal(await submit(), undefined);
    assert.equal(JSON.parse(fs.readFileSync(done, 'utf8')).seq, 2);
    assert.equal(fs.readFileSync(report, 'utf8'), text);
  });

  test(`an agy CLI worker settles the current turn through ${mode}`, { timeout: 60000 }, async (t) => {
    const f = await fixture(t);
    fs.writeFileSync(join(f.env.HOME, 'manual-socket'), '');
    writeFixtureFile(join(f.env.HOME, 'tab-seq'), '1');
    writeCliRole(f, 'agy-worker', 20, true, 'agy');
    const job = await f.call('hud_create', { role: 'agy-worker', request_key: 'agy-report', task: 'Synthetic agy task.' });
    assert.equal(job.agent, `${job.job}-primary`, JSON.stringify(job));
    const dir = job.task_dir, report = join(dir, 'report.md');
    const tab = f.commands().find(({ args }) => args[0] === 'tab' && args[1] === 'create');
    const prefix = 'HUD_JOB_DIR=';
    const inheritedDir = tab.args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
    assert.equal(inheritedDir, dir);
    assert.equal(fs.readFileSync(join(dir, 'brief.md'), 'utf8').trim(), 'Synthetic agy task.');
    const receipt = () => JSON.parse(fs.readFileSync(join(dir, 'done.json'), 'utf8'));
    const prompt = () => f.commands().filter(({ args }) => args[1] === 'prompt').at(-1).args[3];
    const fallback = (token) => `node ${JSON.stringify(resolve('packages/hud-mcp/bin/hud-progress.mjs'))} --done --dir ${JSON.stringify(dir)} --turn ${token} [--summary "…"] [--file path]`;
    const assertPrompt = (token) => assert.equal(prompt().split('\n\n').at(-1), [
      `Finish with hud_report. Use the token in the prompt you are answering, not a newer turn. turn: ${token}`,
      `Only if hud_report is unavailable, write your report to ${JSON.stringify(report)} and run:`,
      fallback(token),
      '',
    ].join('\n'));

    let declare;
    if (mode === 'hud_report') {
      const { rpc } = workerClient(t, f, inheritedDir);
      const listed = await rpc('tools/list');
      assert.deepEqual(listed.result.tools.map(({ name }) => name), ['hud_report', 'hud_ask', 'hud_sonic', 'hud_progress', 'hud_lease']);
      assert.deepEqual(listed.result.tools[0].inputSchema.required, ['text', 'turn']);
      declare = async (turn, text) => {
        const { result, error } = await rpc('tools/call', {
          name: 'hud_report', arguments: { text, turn, summary: 'Synthetic agy result.', files: ['src/synthetic.ts'] },
          _meta: { 'antigravity.google/conversation_id': 'synthetic-agy-session', 'antigravity.google/root_conversation_id': 'synthetic-agy-root' },
        });
        assert.equal(error, undefined);
        if (result.isError) return JSON.parse(result.content[0].text).error;
        assert.deepEqual(resultValue(result), { path: report });
      };
    } else {
      declare = (turn) => {
        const { status, stderr } = runProgress(f, dir, '--done', '--turn', turn, '--summary', 'Synthetic agy result.', '--file', 'src/synthetic.ts');
        assert.ok(status === 0 || status === 1);
        return status === 1 ? stderr : undefined;
      };
    }

    const first = cliToken(dir);
    assertPrompt(first);
    await until(() => cliState(dir)?.state === 'working' && cliState(dir)?.agent_session_id && f.hasSubscriber(job.job), t.signal);
    const session = cliState(dir).agent_session_id;
    if (mode === 'shell fallback') writeFixtureFile(report, 'Synthetic first agy report.\n');
    assert.equal(await declare(first, 'Synthetic first agy report.\n'), undefined);
    const done = receipt();
    assert.equal(turnToken(done), first);
    assert.equal(done.report_sig, reportSignature(dir));
    f.push(job.job, 'idle');
    await until(() => cliState(dir)?.state === 'closed' && readCloseReaped(job) && !f.hasSubscriber(job.job), t.signal);

    assert.equal((await f.call('hud_send', { job: job.job, message_key: 'continue', text: 'Synthetic continuation.' })).continuation, 'resumed');
    const resumed = f.commands().filter(({ args }) => args[1] === 'start').at(-1).args;
    assert.equal(resumed[resumed.indexOf('--conversation') + 1], session);
    const second = cliToken(dir);
    assert.notEqual(first, second);
    assertPrompt(second);
    await until(() => cliState(dir)?.state === 'working' && cliState(dir)?.pid && f.hasSubscriber(job.job), t.signal);
    if (mode === 'shell fallback') writeFixtureFile(report, 'Synthetic second agy report.\n');
    assert.match(await declare(first, 'Stale agy report.\n'), /use the turn token from the prompt you are answering/);
    assert.deepEqual(receipt(), done);
    if (mode === 'hud_report') assert.equal(fs.readFileSync(report, 'utf8'), 'Synthetic first agy report.\n');
    assert.equal(await declare(second, 'Synthetic second agy report.\n'), undefined);
    assert.equal(turnToken(receipt()), second);
    assert.equal(receipt().report_sig, reportSignature(dir));
    assert.equal(readReportMeta(dir).summary, 'Synthetic agy result.');
    assert.deepEqual(readReportMeta(dir).files, ['src/synthetic.ts']);
    f.push(job.job, 'idle');
    await until(() => cliState(dir)?.state === 'closed' && cliState(dir)?.output_written === true, t.signal);
    assert.equal(cliState(dir).agent_session_id, session);
  });
}

test('hud-progress --done accepts a summary and repeated file paths without changing the receipt', async (t) => {
  const f = await fixture(t), cwd = initRepo(f.root);
  fs.writeFileSync(join(cwd, 'tracked.txt'), 'Synthetic main-checkout change.\n');
  const { dir, receipt } = waitFixtureJob(f, 1, 'working', undefined, cwd);
  const turn = { seq: 1, sent_at: receipt.created_at, report_sig: null };
  writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ ...receipt, cli: true }));
  writeFixtureFile(join(dir, 'turn.json'), JSON.stringify(turn));
  writeFixtureFile(join(dir, 'report.md'), 'Synthetic fallback report.\n');
  const run = (...args) => runProgress(f, dir, ...args);
  for (const flag of ['--summary', '--file']) {
    const rejected = run(flag, 'synthetic', 'milestone');
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, new RegExp(`${flag} requires --done`));
  }
  assert.equal(fs.existsSync(join(dir, 'progress.jsonl')), false);
  const published = run('--done', '--turn', turnToken(turn), '--summary', ' Synthetic\nresult. ',
    '--file', './src/a,b.ts', '--file', 'src/c.ts');
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout, '');
  const done = JSON.parse(fs.readFileSync(join(dir, 'done.json'), 'utf8'));
  assert.deepEqual(Object.keys(done).sort(), ['at', 'report_sig', 'sent_at', 'seq']);
  const { summary, files, report_sig } = readReportMeta(dir);
  assert.equal(summary, 'Synthetic result.');
  assert.deepEqual(files, ['src/a,b.ts', 'src/c.ts']);
  assert.equal(report_sig, done.report_sig);
  assert.equal(fs.statSync(join(dir, 'report-meta.json')).mode & 0o777, 0o600);
});

function runAsk(env, args) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve('packages/hud-mcp/bin/hud-ask.mjs'), ...args], {
      env: { ...process.env, PATH: env.PATH, FAKE_LOG: env.FAKE_LOG, HOME: env.HOME, HUD_HOME: env.HUD_HOME, HERDR_SOCKET_PATH: env.HERDR_SOCKET_PATH },
    });
    let stdout = '',
      stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => done({ code, stdout, stderr }));
  });
}

test('implementer instructions tell workers to ask through hud_ask', () => {
  const text = fs.readFileSync(resolve('packages/hud-mcp/instructions/implementer.md'), 'utf8');
  assert.match(text, /hud_ask/);
  assert.doesNotMatch(text, /hud-ask|ask_orchestrator/);
  assert.match(text, /never a terminal prompt/i);
  assert.match(text, /Keep working/);
  assert.doesNotMatch(text, /write the question in your report and stop/);
});

test(
  'hud_ask round trip notifies the orchestrator and returns the hud_respond answer',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    paneList(f, 'w4E:p1');
    const id = 'j00000000000000a1',
      dir = join(f.env.HUD_HOME, 'jobs', id);
    fs.mkdirSync(dir, { recursive: true });
    writeFixtureFile(
      join(dir, 'job.json'),
      JSON.stringify({
        job: id,
        role: 'grok-imp',
        cwd: '/synthetic/MyHUD',
        herdr_pane: 'w4E:p1',
        created_at: new Date().toISOString(),
      })
    );
    writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'working', harness: 'cli', agent: 'grok' }));
    fs.writeFileSync(join(dir, 'brief.md'), '# Synthetic ask\n');
    writeFixtureFile(join(dir, 'SESSION.txt'), 'LEFT=w4E:p2\nORCH=w4E:p1\n');
    const call = workerClient(t, f, dir);
    const pending = call('hud_ask', { question: 'Which layout?', options: ['rows', 'columns'], default: 'rows', context: 'card width' });
    await until(() => fs.existsSync(join(dir, 'qa', 'q1.md')), t.signal);
    assert.equal(fs.statSync(join(dir, 'qa', 'q1.md')).mode & 0o777, 0o600);
    const body = fs.readFileSync(join(dir, 'qa', 'q1.md'), 'utf8');
    assert.match(body, /^# Question q1 from grok-imp@MyHUD\n/);
    assert.match(body, /Which layout\?/);
    assert.match(body, /Options:\n- rows\n- columns/);
    assert.match(body, /Default if unanswered: rows/);
    assert.match(body, /Context: card width/);
    assert.match(body, /Answer: write the answer to .*q1\.answer\.md/);
    await until(() => f.commands().some((c) => String(c.args.at(-1)).includes('QUESTION q1')), t.signal);
    const notice = f.commands().find((c) => String(c.args.at(-1)).includes('QUESTION q1'));
    assert.equal(notice.args[2], 'w4E:p1');
    assert.match(
      notice.args.at(-1),
      /^\[grok-imp@MyHUD\] QUESTION q1: Which layout\? \| options: rows \/ columns \| default: rows \| full text: /
    );
    const read = await f.call('hud_read', { job: id });
    assert.equal(read.questions[0].id, 'q1');
    assert.match(read.questions[0].text, /Which layout\?/);
    const asking = workerFor(f, id);
    assert.equal(asking.homeNeedsHuman, true);
    assert.equal(asking.ask, 'Which layout?');
    await f.call('hud_respond', { job: id, request_id: 'q1', answer: 'columns' });
    assert.equal(fs.statSync(join(dir, 'qa', 'q1.answer.md')).mode & 0o777, 0o600);
    const result = await pending;
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /ANSWER from the orchestrator \(q1, after \d+s\):\n\ncolumns/);
    assert.equal((await f.call('hud_read', { job: id })).questions, undefined);
  }
);

test('hud-ask prints the default when no answer arrives', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  await f.startCliSocket();
  paneList(f, 'w4E:p1');
  const id = 'j00000000000000a2',
    dir = join(f.env.HUD_HOME, 'jobs', id);
  fs.mkdirSync(dir, { recursive: true });
  writeFixtureFile(
    join(dir, 'job.json'),
    JSON.stringify({
      job: id,
      role: 'grok-imp',
      cwd: '/synthetic/MyHUD',
      herdr_pane: 'w4E:p1',
      created_at: new Date().toISOString(),
    })
  );
  writeFixtureFile(join(dir, 'SESSION.txt'), 'ORCH=w4E:p1\n');
  const result = await runAsk(f.env, [
    '--dir',
    dir,
    '--question',
    'Which layout?',
    '--default',
    'rows',
    '--timeout',
    '1',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stdout,
    /No answer to q1 within 1s \(pushed via "herdr agent prompt w4E:p1"\)\. Proposed default: rows\. Proceed on the default only if it is reversible and inside the brief; otherwise leave that part and name it as blocked in your report/
  );
  assert.equal(fs.existsSync(join(dir, 'qa', 'q1.md')), true);
});

function trackFsWatches(t) {
  const realWatch = fsDefault.watch;
  const stats = { opened: 0, closed: 0, active: 0 };
  fsDefault.watch = function trackedWatch(...args) {
    const watcher = realWatch.apply(this, args);
    stats.opened++;
    stats.active++;
    const realClose = watcher.close.bind(watcher);
    let closed = false;
    watcher.close = function trackedClose() {
      if (!closed) {
        closed = true;
        stats.closed++;
        stats.active--;
      }
      return realClose();
    };
    return watcher;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fsDefault.watch = realWatch;
    syncBuiltinESMExports();
  });
  return stats;
}

test('worker-tools ask and waitSonic wake within 100 ms, settle on timeout, and close watchers on settle, timeout and abort', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const stats = trackFsWatches(t);
  const jobsRoot = join(f.env.HUD_HOME, 'jobs');
  const parentId = 'j00000000000000b0';
  const parentDir = join(jobsRoot, parentId);
  const parentJob = {
    job: parentId,
    role: 'imp',
    cwd: f.root,
    herdr_pane: '',
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(parentDir, { recursive: true });
  writeFixtureFile(join(parentDir, 'job.json'), JSON.stringify(parentJob));
  writeFixtureFile(join(parentDir, 'STATUS.json'), JSON.stringify({ state: 'working' }));

  // 1. ask wakes within 100 ms when q1.answer.md is written and closes its watcher.
  const waitingAsk = ask({ dir: parentDir, job: parentJob }, { question: 'Which mode?', default: 'fast' }, '5');
  await until(() => stats.active === 1, t.signal);
  const answerAt = performance.now();
  writeFixtureFile(join(parentDir, 'qa', 'q1.answer.md'), 'event-driven\n');
  const reply = await waitingAsk;
  const askLatency = performance.now() - answerAt;
  assert.match(reply, /^ANSWER from the orchestrator \(q1, after 0s\):\n\nevent-driven$/);
  assert.ok(askLatency < 100, `ask wakeup expected < 100 ms, got ${askLatency.toFixed(1)} ms`);
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  // 2. ask with timeout 0 opens no watcher; timeout 1 settles cleanly and closes its watcher.
  const openedBeforeZero = stats.opened;
  const noWaitReply = await ask({ dir: parentDir, job: parentJob }, { question: 'Immediate?', default: 'yes' }, '0');
  assert.match(noWaitReply, /^Question q2 recorded \(.*\); not waiting\./);
  assert.equal(stats.opened, openedBeforeZero);

  const askTimeoutStart = performance.now();
  const timedOutReply = await ask({ dir: parentDir, job: parentJob }, { question: 'Anyone there?', default: 'skip' }, '1');
  assert.ok(performance.now() - askTimeoutStart >= 950);
  assert.match(timedOutReply, /^No answer to q3 within 1s /);
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  // 3. ask abort rejects immediately and leaves zero open watchers.
  const askAbort = new AbortController();
  const abortedAsk = ask({ dir: parentDir, job: parentJob }, { question: 'Cancel me?', default: 'no' }, '30', askAbort.signal);
  await until(() => stats.active === 1, t.signal);
  const askAbortAt = performance.now();
  askAbort.abort();
  await assert.rejects(() => abortedAsk, (error) => error?.name === 'AbortError');
  assert.ok(performance.now() - askAbortAt < 100);
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  // 4. waitSonic wakes within 100 ms on child reports and drops settled watchers early.
  const makeChild = (id) => {
    const childDir = join(jobsRoot, id);
    fs.mkdirSync(childDir, { recursive: true });
    writeFixtureFile(join(childDir, 'job.json'), JSON.stringify({
      job: id,
      parent_job: parentId,
      role: 'sonic',
      cwd: f.root,
      herdr_pane: 'w4E:p1',
      created_at: new Date().toISOString(),
    }));
    writeFixtureFile(join(childDir, 'STATUS.json'), JSON.stringify({ state: 'working' }));
    return childDir;
  };
  const c1 = 'j00000000000000b1';
  const c2 = 'j00000000000000b2';
  const c1Dir = makeChild(c1);
  const c2Dir = makeChild(c2);

  const waitingSonic = waitSonic({ dir: parentDir, root: jobsRoot, job: parentJob }, [c1, c2], 5);
  await until(() => stats.active === 2, t.signal);
  writeFixtureFile(join(c1Dir, 'report.md'), 'Child one report.');
  writeFixtureFile(join(c1Dir, 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true }));
  await until(() => stats.active === 1, t.signal);

  const reportAt = performance.now();
  writeFixtureFile(join(c2Dir, 'report.md'), 'Child two report.');
  writeFixtureFile(join(c2Dir, 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true }));
  const collected = await waitingSonic;
  const sonicLatency = performance.now() - reportAt;
  assert.deepEqual(collected, {
    reports: [
      { id: c1, path: join(c1Dir, 'report.md'), body: 'Child one report.' },
      { id: c2, path: join(c2Dir, 'report.md'), body: 'Child two report.' },
    ],
    working: [],
    failed: [],
  });
  assert.ok(sonicLatency < 100, `waitSonic wakeup expected < 100 ms, got ${sonicLatency.toFixed(1)} ms`);
  assert.equal(fs.existsSync(join(c1Dir, 'sonic-collected')), true);
  assert.equal(fs.existsSync(join(c2Dir, 'sonic-collected')), true);
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  // 5. waitSonic tolerates a transient non-atomic truncated STATUS.json write.
  const c3 = 'j00000000000000b3';
  const c3Dir = makeChild(c3);
  const waitingTrunc = waitSonic({ dir: parentDir, root: jobsRoot, job: parentJob }, [c3], 5);
  await until(() => stats.active === 1, t.signal);
  writeFixtureFile(join(c3Dir, 'report.md'), 'Child three report.');
  const truncated = join(c3Dir, 'STATUS.json'), read = fsDefault.readFileSync;
  let sawTruncated = false;
  const observeRead = t.mock.method(fsDefault, 'readFileSync', (file, ...args) => {
    const value = read(file, ...args);
    if (file === truncated && value === '{"state":') sawTruncated = true;
    return value;
  });
  syncBuiltinESMExports();
  t.after(() => { observeRead.mock.restore(); syncBuiltinESMExports(); });
  fs.writeFileSync(truncated, '{"state":');
  await until(() => sawTruncated, t.signal);
  writeFixtureFile(truncated, JSON.stringify({ state: 'done' }));
  const truncResult = await waitingTrunc;
  assert.equal(truncResult.reports.length, 1);
  assert.equal(truncResult.reports[0].body, 'Child three report.');
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  // 6. waitSonic timeout settles cleanly and abort rejects immediately with zero open watchers.
  const c4 = 'j00000000000000b4';
  makeChild(c4);
  const sonicTimeoutStart = performance.now();
  const timedOutSonic = await waitSonic({ dir: parentDir, root: jobsRoot, job: parentJob }, [c4], 0.12);
  assert.ok(performance.now() - sonicTimeoutStart >= 120);
  assert.deepEqual(timedOutSonic, { reports: [], working: [c4], failed: [] });
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);

  const sonicAbort = new AbortController();
  const abortedSonic = waitSonic({ dir: parentDir, root: jobsRoot, job: parentJob }, [c4], 30, sonicAbort.signal);
  await until(() => stats.active === 1, t.signal);
  const sonicAbortAt = performance.now();
  sonicAbort.abort();
  await assert.rejects(() => abortedSonic, (error) => error?.name === 'AbortError');
  assert.ok(performance.now() - sonicAbortAt < 100);
  assert.equal(stats.active, 0);
  assert.equal(stats.closed, stats.opened);
});

test('worker MCP hud_ask and hud_sonic wake within 100 ms and leave no open watchers', { timeout: 15000 }, async (t) => {
  const probe = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const watch = fs.watch;
let opened = 0, closed = 0;
const statsFile = process.env.HOME + '/worker-watch-stats.json';
const record = () => {
  const tmp = statsFile + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ opened, closed, active: opened - closed }));
  fs.renameSync(tmp, statsFile);
};
fs.watch = function(...args) {
  const w = watch.apply(this, args);
  opened++;
  record();
  const close = w.close.bind(w);
  let done = false;
  w.close = function() {
    if (!done) { done = true; closed++; record(); }
    return close();
  };
  return w;
};
syncBuiltinESMExports();`;
  const f = await fixture(t);
  const parent = await f.call('hud_create', { role: 'imp', request_key: 'event-wait-worker', task: 'Synthetic parent.' });
  const statsPath = join(f.env.HOME, 'worker-watch-stats.json');
  const watchStats = () => JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  const call = workerClient(t, {
    ...f,
    env: { ...f.env, NODE_OPTIONS: `${f.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(probe)}`.trim() },
  }, parent.task_dir);

  // 1. hud_ask via MCP wakes within 100 ms of hud_respond.
  const pendingAsk = call('hud_ask', { question: 'Ship now?', default: 'wait' });
  await until(() => fs.existsSync(join(parent.task_dir, 'qa', 'q1.md')) && fs.existsSync(statsPath) && watchStats().active > 0, t.signal);
  const respondAt = performance.now();
  await f.call('hud_respond', { job: parent.job, request_id: 'q1', answer: 'ship it' });
  const askResult = await pendingAsk;
  const askLatency = performance.now() - respondAt;
  assert.equal(askResult.isError, undefined);
  assert.match(askResult.content[0].text, /ANSWER from the orchestrator \(q1, after 0s\):\n\nship it/);
  assert.ok(askLatency < 100, `MCP hud_ask wakeup expected < 100 ms, got ${askLatency.toFixed(1)} ms`);
  assert.equal(watchStats().active, 0);

  // 2. hud_sonic wait via MCP wakes within 100 ms of child report settlement.
  const { job: child, dir: childDir, receipt } = waitFixtureJob(f, 33);
  writeFixtureFile(join(childDir, 'job.json'), JSON.stringify({ ...receipt, role: 'sonic', parent_job: parent.job }));
  writeFixtureFile(join(childDir, 'report.md'), 'Synthetic implementation report.');
  const pendingSonic = call('hud_sonic', { wait: [child], timeout_s: 5 });
  await until(() => watchStats().active > 0, t.signal);
  const settleAt = performance.now();
  publishSonic(childDir, { state: 'closed', output_written: true });
  const sonicResult = resultValue(await pendingSonic);
  const sonicLatency = performance.now() - settleAt;
  assert.deepEqual(sonicResult, {
    reports: [{ id: child, path: join(childDir, 'report.md'), body: 'Synthetic implementation report.' }],
    working: [],
    failed: [],
  });
  assert.ok(sonicLatency < 100, `MCP hud_sonic wakeup expected < 100 ms, got ${sonicLatency.toFixed(1)} ms`);
  assert.equal(watchStats().active, 0);
  assert.equal(watchStats().closed, watchStats().opened);
});
