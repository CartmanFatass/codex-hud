import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PiRoleClient } from '../../dist/harness/pi/role-client.js';
import { ProjectCollector } from '../../dist/collectors/project-board.js';
import { git, initRepo } from '../fixtures/managed-worktree.mjs';
import {
  workerFor,
  cardText,
  withoutHint,
  withoutCallerLookups,
  fixture,
  enableOptionalRoles,
  legacyFixture,
  until,
  reapAttempts,
  publishLegacyPiGrace,
  fallbackPlaces,
  fallbackRole,
  waitFixtureJob,
  cliState,
  writeCliRole,
  watchStats,
  watchStatsProbe,
} from '../helpers/thin-mcp-harness.mjs';
import { writeFixtureFile } from '../helpers/thin-mcp-files.mjs';

test('hud_create records the calling Claude session from the environment', async t => {
  const id = '00000000-0000-4000-8000-000000000042';
  const f = await fixture(t, { probe: `process.env.CLAUDE_CODE_SESSION_ID = ${JSON.stringify(id)};` });
  const job = await f.call('hud_create', { role: 'imp', on: 'pi', task: 'Synthetic Claude dispatch.' });
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8'));
  assert.deepEqual(receipt.dispatcher, { harness: 'claude', id });
});

test('hud_create omits dispatcher without a stated session identity', async t => {
  const f = await fixture(t);
  const job = await f.call('hud_create', { role: 'imp', on: 'pi', task: 'Synthetic anonymous dispatch.' });
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8'));
  assert.equal(Object.hasOwn(receipt, 'dispatcher'), false);
});

test('launch thinking facts map CLI efforts before opening the worker; unknown models pass through', async (t) => {
  const f = await fixture(t);
  // The probes leave their workers running; this test is about launch arguments, not admission.
  writeFixtureFile(f.env.HUD_SETTINGS_PATH, JSON.stringify({ autoPrewalk: false, machineCap: 0, pools: { claude: 0 } }));
  fs.writeFileSync(join(f.env.HOME, 'phantom-working'), '');
  for (const [on, model, thinking, expected] of [
    ['claude', 'opus', 'ultra', 'max'], ['agy', 'gemini-4-hydrogen-high', 'minimal', 'low'],
    ['claude', 'haiku', 'minimal', 'low'], ['claude', 'claude-fable-5-2', 'ultra', 'max'],
    ['claude', 'claude-opus-5-5', 'ultra', 'max'], ['claude', 'claude-sonnet-5-5', 'ultra', 'max'],
    ['agy', 'gemini-3.8-flash-high', 'minimal', 'low'],
    ['codex', 'gpt-5.5', 'max', 'xhigh'], ['codex', 'gpt-6.1-sol', 'ultra', 'ultra'],
    ['claude', 'hud-unknown', 'ultra', 'ultra'], ['grok', 'grok-4.7', 'minimal', 'minimal'],
  ]) {
    const job = await f.call('hud_create', { role: 'imp', task: `Synthetic ${on} ${model}.`, on, model, thinking });
    assert.equal(job.thinking, expected, JSON.stringify(job));
    const { args } = f.commands().find(({ args }) => args[1] === 'start' && args[2] === job.agent);
    if (on === 'codex') assert.ok(args.includes(`model_reasoning_effort=${expected}`));
    else assert.equal(args[args.indexOf(on === 'grok' ? '--reasoning-effort' : '--effort') + 1], expected);
  }
});

test('a cwd that is not an existing directory is refused before dispatch instead of failing as a launcher ENOENT', async (t) => {
  const f = await fixture(t);
  const missing = join(f.root, 'no-such-worktree');
  const { result } = await f.rpc('tools/call', { name: 'hud_create', arguments: { role: 'imp', task: 'Synthetic task.', cwd: missing } });
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), { ok: false, code: 'tool_error', error: 'invalid_arguments: cwd is not an existing directory' });
  assert.deepEqual(withoutCallerLookups(f.commands()), []);
  assert.ok(!fs.existsSync(join(f.env.HUD_HOME, 'jobs')));
});

test('worktree isolation validates before dispatch, links dependencies and carries only the selected CLI grant', async (t) => {
  const f = await fixture(t), cwd = initRepo(f.root);
  fs.chmodSync(f.env.HUD_HOME, 0o700); // Trust backups require a private HUD home.
  const args = { role: 'imp', task: 'Synthetic task.', request_key: 'isolated', isolation: 'worktree', package: 'Demo Slice' };
  assert.equal((await f.call('hud_create', { ...args, on: 'pi', cwd: f.root })).code, 'invalid_arguments');
  assert.equal((await f.call('hud_create', { ...args, on: 'chatgpt', cwd })).code, 'invalid_arguments');
  assert.deepEqual(withoutCallerLookups(f.commands()), []);
  assert.ok(!fs.existsSync(join(f.env.HUD_HOME, 'jobs')));
  assert.ok(!fs.existsSync(join(f.root, 'demo-wt')));

  fs.mkdirSync(join(cwd, 'node_modules'));
  const trust = join(f.env.HOME, '.grok', 'trusted_folders.toml');
  const original = fs.readFileSync(trust, 'utf8');
  const claudeFile = join(f.env.CLAUDE_CONFIG_DIR, '.claude.json');
  const claude = fs.readFileSync(claudeFile, 'utf8');
  assert.equal((await f.call('hud_create', { ...args, request_key: 'isolated-untrusted', on: 'grok', cwd })).code, 'untrusted_cwd');
  assert.equal(fs.readFileSync(trust, 'utf8'), original);
  assert.ok(!fs.existsSync(join(f.root, 'demo-wt')));
  fs.appendFileSync(trust, `\n[folders.${JSON.stringify(cwd)}]\ntrusted = true\n`);
  fs.writeFileSync(join(f.env.HOME, 'hold-turn'), '');
  const create = { ...args, on: 'grok', cwd };
  const job = await f.call('hud_create', create);
  const name = `demo-slice-${job.job.slice(-6)}`, root = join(f.root, 'demo-wt', name);
  const branch = `wt/${name}`, base_head = git(cwd, 'rev-parse', 'HEAD');
  const record = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json')));
  assert.equal(record.dispatch_exit_code, 0, record.stderr_tail);
  assert.deepEqual(record.worktree, { main_root: cwd, root, branch, base_head });
  assert.equal(record.cwd, root);
  assert.equal(git(root, 'branch', '--show-current'), branch);
  assert.equal(git(root, 'rev-parse', 'HEAD'), base_head);
  assert.equal(fs.readlinkSync(join(root, 'node_modules')), join(cwd, 'node_modules'));
  assert.ok(fs.readFileSync(trust, 'utf8').includes(`[folders.${JSON.stringify(root)}]`));
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), claude);
  assert.equal((await f.call('hud_create', create)).job, job.job);
  assert.deepEqual(fs.readdirSync(join(f.root, 'demo-wt')), [name]);
  const tabs = f.commands().filter(({ args }) => args[0] === 'tab' && args[1] === 'create');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].args[tabs[0].args.indexOf('--cwd') + 1], root);
  const project = await new ProjectCollector(cwd, f.env.HUD_HOME, f.env).collect(true, { workers: [] }, Date.now());
  assert.ok(project.active.some((entry) => entry.jobId === job.job), 'the managed job is visible under Running');
  assert.equal(project.worktreeCount, 1);
  assert.ok(!project.slices.some((slice) => slice.label === name), 'the managed tree is not unlisted');
  assert.deepEqual(project.ledger, [], 'a job without a ticket does not count toward progress');
});

test('hud_create marks a pre-spawn budget rejection exhausted and tries the next place', async (t) => {
  const f = await fixture(t);
  fallbackRole(f, 'fallback-check');
  const reason = 'Budget-exceeded; retry after 5m';
  fs.writeFileSync(join(f.env.HOME, 'fail-start-grok'), reason);
  const job = await f.call('hud_create', { role: 'fallback-check', request_key: 'fallback', task: 'Synthetic fallback.' });
  assert.equal(job.state, 'working');
  assert.deepEqual(job.attempts, [
    { index: 0, place: 'cli/grok (synthetic-first)', key: 'cli:grok:synthetic-first', reason: `invalid_request: ${reason}` },
    { index: 1, place: 'pi (synthetic/second)', key: 'pi:synthetic/second', thinking: 'high' },
  ]);
  assert.equal(job.used_place, 'pi (synthetic/second)');
  assert.deepEqual(fs.readdirSync(join(f.env.HUD_HOME, 'jobs')), [job.job]);
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json')));
  assert.deepEqual(receipt.attempts, job.attempts);
  assert.equal(receipt.cli, undefined);
  const launches = f.commands().filter(({ args }) =>
    (args[0] === 'agent' && args[1] === 'start') || (args[0] === 'tab' && args[1] === 'close'));
  assert.deepEqual(launches.map(({ args }) => [args[1], args[2]]), [
    ['start', `${job.job}-primary`], ['start', `${job.job}-primary`],
  ]);
  const exhausted = JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'exhausted.json'))).places;
  assert.deepEqual(Object.keys(exhausted), ['cli:grok:synthetic-first']);
  assert.equal(exhausted['cli:grok:synthetic-first'].reason, `invalid_request: ${reason}`);
});

test('Pi quota refusals mark the full configured provider and local model', async t => {
  const f = await fixture(t);
  const model = 'anthropic/claude-fixture', fallback = 'openai/gpt-fixture';
  fallbackRole(f, 'quota-check', [
    { harness: 'pi', model: `openrouter/${model}`, thinking: 'none' },
    { harness: 'pi', model: fallback, thinking: 'high' },
  ]);
  writeFixtureFile(join(f.env.HOME, 'quota-pi-model'), `openrouter/${model}`);
  const create = task => f.call('hud_create', { role: 'quota-check', task });
  const job = await create('Synthetic quota fallback.');
  const { places } = JSON.parse(fs.readFileSync(join(f.env.HUD_HOME, 'exhausted.json')));
  assert.deepEqual(Object.keys(places), [`pi:openrouter/${model}`]);
  assert.match(job.attempts[0].reason, /HTTP 429/);
  assert.deepEqual(job.attempts.map(attempt => [attempt.key, attempt.thinking]), [
    [`pi:openrouter/${model}`, 'off'], [`pi:${fallback}`, 'high'],
  ]);
  assert.equal(job.used_place, `pi (${fallback})`);
  assert.deepEqual((await create('Skip the exhausted model.')).attempts, [
    { index: 1, place: `pi (${fallback})`, key: `pi:${fallback}`, thinking: 'high' },
  ]);
});

test('create refuses caller Pi placement flags and does not inherit placement overrides on role change', async t => {
  const f = await fixture(t);
  const owner = { harness: 'pi', pi_role: 'implementer', model: 'synthetic/owner', thinking: 'high', pi_args: ['--verbose'] };
  fallbackRole(f, 'reviewer', [owner]);
  for (const [pi_args, hint] of [
    [['--model', 'synthetic/caller'], /write model/], [['--MODEL=synthetic/caller'], /write model/],
    [['--ThInKiNg=low'], /write the thinking field/], [['--thinking'], /write the thinking field/],
    [['--models', 'synthetic/caller'], /--models.*write model/], [['--MoDeLs=synthetic/caller'], /--models.*write model/],
  ]) {
    const result = await f.call('hud_create', { role: 'reviewer', task: 'Read only.', pi_args });
    assert.equal(result.code, 'invalid_arguments', pi_args[0]);
    assert.match(result.error, hint);
  }
  const original = await f.call('hud_create', { role: 'imp', task: 'Synthetic retry.', on: 'pi', model: 'synthetic/override', thinking: 'low' });
  writeFixtureFile(join(original.task_dir, 'STATUS.json'), JSON.stringify({ state: 'failed' }));
  const next = await f.call('hud_create', { retry_of: original.job, role: 'reviewer' });
  const receipt = JSON.parse(fs.readFileSync(join(next.task_dir, 'job.json')));
  assert.equal(receipt.model, owner.model);
  assert.equal(receipt.thinking, owner.thinking);
  assert.deepEqual(receipt.place.pi_args, owner.pi_args);
});

test('one-job Pi model and thinking overrides beat configured fields without replacing extra arguments', async t => {
  const f = await fixture(t);
  fallbackRole(f, 'imp', [{ harness: 'pi', model: 'synthetic/place', thinking: 'medium', pi_args: ['--verbose'] }]);
  const job = await f.call('hud_create', { role: 'imp', task: 'Synthetic override.', model: 'synthetic/caller', thinking: 'low' });
  const { args } = f.commands().find(({ args }) => args[0] === 'agent' && args[1] === 'start');
  assert.ok(args.includes('--verbose'));
  for (const [flag, value] of [['--model', 'synthetic/caller'], ['--thinking', 'low']]) {
    assert.deepEqual(args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []), [value]);
  }
  for (const filename of ['job.json', 'pi-worker.json']) {
    const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, filename)));
    assert.equal(receipt.model, 'synthetic/caller');
    assert.equal(receipt.thinking, 'low');
  }
  const detail = await f.call('hud_read', { job: job.job, detail: true });
  assert.equal(detail.model, 'synthetic/caller');
  assert.equal(detail.thinking, 'low');
});

test('new general jobs and instruction borrowing are refused, but a legacy general job still reads and renders', async t => {
  const f = await fixture(t);
  const task = 'Synthetic validation.';
  const retired = await f.call('hud_create', { role: 'general', task });
  assert.equal(retired.code, 'role_unavailable');
  assert.match(retired.reason, /presets.*hud_roster/);
  fallbackRole(f, 'general'); // An old owner definition does not opt back in.
  assert.equal((await f.call('hud_create', { role: 'general', task })).code, 'role_unavailable');
  assert.ok(!(await f.call('hud_roster', { detail: true })).roles.some(r => r.role === 'general'));
  const rejected = await f.call('hud_create', { role: 'imp', task, instructions: 'reviewer' });
  assert.equal(rejected.code, 'invalid_arguments');
  assert.match(rejected.error, /choose the role/);
  assert.deepEqual(withoutCallerLookups(f.commands()), []);

  const job = 'j0000000000000001', dir = join(f.env.HUD_HOME, 'jobs', job);
  fs.mkdirSync(dir, { recursive: true });
  writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ job, role: 'general', cwd: f.root, created_at: new Date().toISOString(),
    caller_pane: f.env.HERDR_PANE_ID, dispatch_exit_code: 0, stderr_tail: '' }));
  writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true, ended_at: new Date().toISOString() }));
  writeFixtureFile(join(dir, 'report.md'), 'Synthetic legacy report.');
  const read = await f.call('hud_read', { job, mode: 'full' });
  assert.equal(read.role, 'general');
  assert.equal(read.report, 'Synthetic legacy report.');
  assert.match(cardText(workerFor(f, job)), /\bgeneral\b/);
});

test('hud_create retry_of reuses a failed job brief and options on an available place', async (t) => {
  const f = await fixture(t);
  const places = ['synthetic/primary', 'synthetic/fallback'].map((model) => ({ harness: 'pi', pi_role: 'implementer', model }));
  fallbackRole(f, 'retry-check', [places[0]], [{ name: 'two', run: places }]);
  const cwd = join(f.root, 'retry-project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(join(cwd, 'notes.md'), 'Synthetic notes.');
  fs.mkdirSync(join(cwd, '.hud'));
  const objectives = join(cwd, '.hud/objectives.md');
  fs.writeFileSync(objectives, '## delivery: Original title\n**State:** active\n**Features:** sample\n');
  const { tickets: [linked, unlinked] } = await f.call('hud_tickets', { op: 'add', cwd, feature: 'sample', tickets: [
    { title: 'Linked', blocked_by: [], what: 'Change.', acceptance: [], objective: 'delivery' },
    { title: 'Original title', blocked_by: [], what: 'Change.', acceptance: [] },
  ] });
  const original = await f.call('hud_create', {
    role: 'retry-check', cwd, task: 'Synthetic task: 重试.\n\n', context_files: ['notes.md'], tps: false, checks: ['true'],
    experiment: 'synthetic-speed', arm: 'control', ticket: 'sample/01',
  });
  const originalReceipt = join(original.task_dir, 'job.json');
  const legacy = JSON.parse(fs.readFileSync(originalReceipt));
  const snapshot = { id: 'delivery', title: 'Original title' };
  assert.deepEqual(legacy.objective, snapshot);
  assert.match(cardText(workerFor(f, original.job)), /Objective\s+delivery · Original title/);
  fs.writeFileSync(objectives, fs.readFileSync(objectives, 'utf8').replace('Original title', 'Renamed'));
  const stored = JSON.parse(fs.readFileSync(linked.path, 'utf8'));
  delete stored.tickets[0].objective;
  fs.writeFileSync(linked.path, JSON.stringify(stored));
  writeFixtureFile(originalReceipt, JSON.stringify({ ...legacy, preset: 'two', create_options: { ...legacy.create_options, thinking: 'high' } }));
  const statusFile = join(original.task_dir, 'STATUS.json');
  writeFixtureFile(statusFile, JSON.stringify({ state: 'failed', exit_reason: 'rate limit reached; retry after 5m' }));
  const retry = { retry_of: original.job };
  const overridden = await f.call('hud_create', { ...retry, thinking: 'low' });
  assert.equal(overridden.thinking, 'low');
  assert.equal(overridden.route.source, 'caller');
  assert.equal(overridden.route.preset, 'two');
  const next = await f.call('hud_create', retry);
  assert.equal(next.thinking, 'high');
  assert.notEqual(next.job, original.job);
  assert.equal(next.used_place, 'pi (synthetic/fallback)');
  assert.equal(next.role, original.role);
  assert.equal(fs.readFileSync(join(next.task_dir, 'brief.md'), 'utf8'), fs.readFileSync(join(original.task_dir, 'brief.md'), 'utf8'));
  const receipt = JSON.parse(fs.readFileSync(join(next.task_dir, 'job.json'), 'utf8'));
  assert.equal(receipt.cwd, cwd);
  assert.equal(receipt.preset, 'two');
  assert.equal(receipt.retry_of, original.job);
  assert.deepEqual(receipt.objective, snapshot);
  assert.ok(Date.parse(JSON.parse(fs.readFileSync(join(original.task_dir, 'job.json'))).observed_at));
  assert.equal(receipt.tps, false);
  assert.deepEqual(receipt.checks, ['true']);
  assert.equal(receipt.experiment, 'synthetic-speed');
  assert.equal(receipt.arm, 'control');
  assert.equal((await f.call('hud_create', retry)).job, next.job);

  // A body mention or matching title/feature is not a link.
  stored.tickets[1].what += '\n**Objective:** delivery\n';
  fs.writeFileSync(unlinked.path, JSON.stringify(stored));
  const noLink = await f.call('hud_create', { role: 'imp', cwd, task: 'Original title', package: 'sample', ticket: 'sample/02' });
  const hasObjective = job => Object.hasOwn(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))), 'objective');
  assert.equal(hasObjective(noLink), false);
  const { updates } = await f.call('hud_tickets', { op: 'update', cwd, feature: 'sample', updates: [
    { ticket: 1, objective: 'unknown' }, { ticket: 2, objective: 'delivery' },
  ] });
  assert.equal(updates[0].ok, false);
  assert.equal(updates[1].ok, true);
  assert.equal(JSON.parse(fs.readFileSync(unlinked.path, 'utf8')).tickets[1].objective, 'delivery');
  writeFixtureFile(join(noLink.task_dir, 'STATUS.json'), JSON.stringify({ state: 'failed' }));
  assert.equal(hasObjective(await f.call('hud_create', { retry_of: noLink.job })), false);
});

test('hud_create retry_of keeps the source harness pin only when paired with a model pin', async t => {
  const f = await fixture(t);
  fallbackRole(f, 'imp', [fallbackPlaces[1]]);
  const failStart = join(f.env.HOME, 'fail-start-claude');
  for (const [model, expected] of [
    ['synthetic/override', 'cli/claude (synthetic/override)'],
    [undefined, 'pi (synthetic/second)'],
  ]) {
    fs.writeFileSync(failStart, 'synthetic start failed');
    const original = await f.call('hud_create', { role: 'imp', task: `Synthetic retry ${model ?? 'without model'}.`, on: 'claude', model });
    assert.equal(original.state, 'failed');
    fs.unlinkSync(failStart);

    const next = await f.call('hud_create', { retry_of: original.job });
    assert.equal(next.used_place, expected, JSON.stringify(next));
  }
});

test('hud_create stamps the main ticket against the linked checkout Objective record, falling back only for a missing record', async (t) => {
  const f = await fixture(t), main = initRepo(f.root), cwd = join(f.root, 'linked');
  git(main, 'worktree', 'add', '-qb', 'linked', cwd);
  const goal = (id, title) => `## ${id}: ${title}\n**State:** active\n`;
  const ticket = (id) => `# 01: Synthetic sample\n**Status:** ready-for-agent\n**Objective:** ${id}\n`;
  const put = (path, text) => {
    fs.mkdirSync(join(path, '..'), { recursive: true });
    fs.writeFileSync(path, text);
  };
  const path = join(cwd, '.hud/objectives.md');
  put(join(main, '.hud/objectives.md'), goal('main-goal', 'Main goal') + goal('branch-goal', 'Fallback goal'));
  const at = '2026-01-01T00:00:00.000Z';
  const ticketPath = '.hud/tickets/sample.json';
  put(join(main, ticketPath), JSON.stringify({
    version: 1, feature: 'sample',
    tickets: [{
      number: 1, title: 'Synthetic sample', status: 'ready-for-agent', owner_try: false, live_try: 'none',
      approved_removals: [], blocked_by: [], objective: 'main-goal', what: 'Synthetic sample',
      acceptance: [], comments: [], created_at: at, updated_at: at,
    }],
  }, null, 2) + '\n');
  git(main, 'add', '--', ticketPath);
  git(main, 'commit', '-qm', 'Track sample ticket');
  put(path, goal('branch-goal', 'Checkout goal'));
  const { updates } = await f.call('hud_tickets', { op: 'update', cwd, feature: 'sample', updates: [{ ticket: 1, objective: 'branch-goal' }] });
  assert.deepEqual(updates, [{ feature: 'sample', ok: true, number: 1, path: join(main, ticketPath) }]);
  assert.equal(fs.existsSync(join(cwd, ticketPath)), false);
  const stamp = async (task) => {
    const job = await f.call('hud_create', { role: 'imp', cwd, ticket: 'sample/01', task });
    return JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).objective;
  };
  assert.deepEqual(await stamp('Use checkout Objective.'), { id: 'branch-goal', title: 'Checkout goal' });
  fs.writeFileSync(path, goal('other-goal', 'Other goal'));
  assert.equal(await stamp('Do not fall back for an unmatched ID.'), undefined);
  fs.unlinkSync(path);
  assert.deepEqual(await stamp('Use shared fallback Objective.'), { id: 'branch-goal', title: 'Fallback goal' });
});

test('hud_create retains every pre-input cause on one failed job and stays within the requested preset', async (t) => {
  const f = await fixture(t);
  fallbackRole(f, 'imp', [{ harness: 'cli', agent: 'codex' }], [{ name: 'two', run: fallbackPlaces }]);
  const cwd = join(f.root, 'untrusted');
  fs.mkdirSync(cwd);
  const trust = `grok has not trusted ${cwd}; run hud trust ${cwd}`;
  fs.writeFileSync(join(f.env.HOME, 'fail-start-pi'), 'synthetic Pi launcher failure');
  const args = { role: 'imp', preset: 'two', request_key: 'all-fail', task: 'Synthetic fallback.', cwd };
  const job = await f.call('hud_create', args);
  assert.equal(job.ok, false);
  assert.equal(job.state, 'failed');
  assert.equal(job.used_place, null);
  assert.deepEqual(job.attempts, [
    { index: 0, place: 'cli/grok (synthetic-first)', key: 'cli:grok:synthetic-first', reason: trust },
    { index: 1, place: 'pi (synthetic/second)', key: 'pi:synthetic/second', thinking: 'high', reason: 'invalid_request: synthetic Pi launcher failure' },
  ]);
  assert.ok(job.reason.includes(trust) && job.reason.includes('synthetic Pi launcher failure'));
  assert.deepEqual(fs.readdirSync(join(f.env.HUD_HOME, 'jobs')), [job.job]);
  assert.deepEqual(await f.call('hud_create', args), withoutHint(job));
  assert.equal(f.commands().filter(({ args }) => args[0] === 'agent' && args[1] === 'start').length, 1);
  assert.equal(fs.existsSync(join(f.env.HUD_HOME, 'exhausted.json')), false);
});

test('a rejected CLI prompt retains the direct launch and its attempted arguments', async t => {
  const f = await fixture(t);
  fallbackRole(f, 'invalid-arg');
  writeFixtureFile(join(f.env.HOME, 'invalid-prompt-once'), '');
  const job = await f.call('hud_create', { role: 'invalid-arg', task: 'Synthetic fallback.' });
  assert.equal(job.ok, false);
  assert.equal(job.attempts.length, 1);
  assert.equal(job.attempts[0].reason, 'invalid_agent_argument: synthetic rejection');
  assert.match(fs.readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8'), /^DIRECT_EXEC=1$/m);
  const detail = await f.call('hud_peek', { job: job.job, detail: true });
  assert.ok(detail.diagnostics.launch_agent_args[0].args.includes('synthetic-first'));
});

test('a busy start is refused once and keeps RPC JSON out of the failure reason', async t => {
  const f = await fixture(t);
  writeFixtureFile(join(f.env.HOME, 'busy-pane-count'), '3');
  writeFixtureFile(join(f.env.HOME, 'tab-seq'), '1');
  const job = await f.call('hud_create', { role: 'imp', on: 'grok', task: 'Synthetic busy launch.' });
  assert.equal(job.ok, false);
  assert.equal(job.reason, 'agent_pane_busy: agent target pane w4E:p2 is not an available shell');
  assert.equal(cliState(job.task_dir).exit_reason, 'agent_pane_busy');
  assert.equal(job.attempts[0].reason, job.reason);
  assert.equal(JSON.parse(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).stderr_tail).error.code, 'agent_pane_busy');
  const starts = f.commands().filter(({ args }) => args[1] === 'start');
  assert.deepEqual(starts.map(({ args }) => args[args.indexOf('--pane') + 1]), ['w4E:p2']);
});

test('working worker STATUS survives a nonzero prompt result', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(join(f.env.HOME, 'fail-prompt'), '');
  const job = await f.call('hud_create', { role: 'imp', request_key: 'prompt-timeout', task: 'Synthetic task.' });
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json')));
  assert.equal(receipt.dispatch_exit_code, 1);
  assert.match(receipt.stderr_tail, /synthetic prompt timeout/);
  assert.equal(job.attempts.length, 1, 'uncertain input must not be retried on another place');
  assert.equal(cliState(job.task_dir).state, 'working');
  assert.equal((await f.call('hud_read', { job: job.job })).state, 'working');
});

test('pi dispatch only attaches MCP adapter on explicit mcp: true (R2), never auto-loading from ambient config', async (t) => {
  const f = await fixture(t);
  const cwd = join(f.root, 'project');
  fs.mkdirSync(join(cwd, '.pi'), { recursive: true });
  const mcpPkg = join(f.env.HUD_HOME, 'pi-worker', 'optional', 'pi-mcp-adapter');
  fs.mkdirSync(mcpPkg, { recursive: true });
  const project = join(cwd, '.pi', 'mcp.json');
  const startArgs = async (key, mcp) => {
    const job = await f.call('hud_create', { role: 'reviewer', on: 'pi', request_key: key, task: 'Synthetic task.', cwd, mcp });
    assert.equal(job.state, 'working', JSON.stringify(job));
    return f.commands().filter(c => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'start').at(-1).args;
  };
  fs.writeFileSync(project, '{"mcpServers":{}}');
  assert.equal((await startArgs('empty')).includes(mcpPkg), false);
  assert.equal((await startArgs('forced-on', true)).includes(mcpPkg), true);
  fs.writeFileSync(project, '{"mcpServers":{"synthetic":{"command":"unused"}}}');
  assert.equal((await startArgs('project-server')).includes(mcpPkg), false);
  assert.equal((await startArgs('forced-off', false)).includes(mcpPkg), false);
  fs.writeFileSync(project, 'unparseable');
  assert.equal((await startArgs('unknown')).includes(mcpPkg), false);
});

test('request and place pi_args cannot override the inherited caller notification binding', async (t) => {
  const f = await fixture(t);
  for (const pi_args of [
    ['--orchestrator', 'wBAD:p99'],
    ['--orchestrator=wBAD:p99'],
    ['--notify', 'fake command'],
    ['--notify=fake command'],
  ]) {
    const result = await f.call('hud_create', {
      role: 'imp',
      request_key: 'reserved-' + pi_args[0],
      task: 'Synthetic task',
      pi_args,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid_arguments');
    assert.match(result.error, /caller binding/);
  }
  fallbackRole(f, 'reserved-place', [{ harness: 'pi', pi_role: 'implementer', pi_args: ['--notify=fake command'] }]);
  const place = { role: 'reserved-place', task: 'Synthetic configured binding.' };
  assert.match((await f.call('hud_create', place)).error, /caller binding/);
  assert.deepEqual(withoutCallerLookups(f.commands()), [], 'no launcher or herdr mutation for a rejected binding');
  assert.equal(fs.existsSync(join(f.env.HUD_HOME, 'jobs')), false);
});

test('pi dispatch falls back to the role name for HUD instructions and passes the bound HUD home to the tab', async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'));
  fs.writeFileSync(join(f.env.HUD_HOME, 'roles', 'imp.json'), JSON.stringify({
    role: 'imp', can_continue: true, run: [{ harness: 'pi', pi_role: 'implementer' }],
  }));
  await f.startCliSocket();
  const env = { ...f.env };
  delete env.HUD_HOME;
  const client = new PiRoleClient({ release: resolve('.'), node: process.execPath, hudHome: f.env.HUD_HOME }, env, f.root, 'synthetic-pi');
  try {
    const result = await client.call('hud_create', { role: 'imp', request_key: 'bound-home', task: 'Synthetic task.' });
    const job = JSON.parse(result.content[0].text);
    assert.match(job.job, /^j[0-9a-f]{16}$/);
    const contract = JSON.parse(fs.readFileSync(join(job.task_dir, 'pi-worker.json'), 'utf8'));
    assert.equal(contract.instructions, 'implementer');
    assert.equal(contract.tab?.profile, 'implementer');
    const { env: workerEnv } = f.socketRequests.find(req => req.method === 'agent.start').params;
    assert.equal(workerEnv.HUD_JOB_DIR, job.task_dir);
    assert.equal(workerEnv.HUD_HOME, f.env.HUD_HOME);
    assert.equal(workerEnv.GIT_OPTIONAL_LOCKS, '0');
  } finally {
    await client.stop();
  }
});

test('legacy ready tickets are dispatchable and live jobs claim them in MCP, Home, and Project', async (t) => {
  const f = await fixture(t, false);
  const ready = () => f.call('hud_tickets', { op: 'ready' });
  assert.deepEqual(await ready(), { ok: true, tickets: [] });
  const draft = { title: 'First slice', what: 'Build the first slice.', acceptance: ['It works.'], blocked_by: [] };
  const legacy = (feature, number, title = draft.title, status = 'ready-for-agent', blocked = 'none') => {
    const dir = join(f.root, '.scratch', feature, 'issues');
    fs.mkdirSync(dir, { recursive: true });
    const path = join(dir, `0${number}-slice.md`);
    fs.writeFileSync(path, `# 0${number}: ${title}\n\n**Status:** ${status}\n**Blocked by:** ${blocked}\n\n**What to build:** ${draft.what}\n\n- [ ] It works.\n`);
    return { path };
  };
  const first = legacy('alpha', 1), second = legacy('beta', 1, 'Second slice', 'ready-for-agent', 'alpha/01');
  legacy('beta', 2, 'Legacy claim', 'claimed');
  legacy('beta', 3, 'Owner question', 'needs-info');
  assert.deepEqual((await ready()).tickets, [{ ticket: 'alpha/01', path: first.path, title: draft.title, what: draft.what }]);
  const original = fs.readFileSync(first.path, 'utf8');
  const receipt = (n, cwd, state, worktree) => {
    const dir = join(f.env.HUD_HOME, 'jobs', `j${String(n).padStart(16, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'job.json'), JSON.stringify({ cwd, role: 'imp', ticket: 'alpha/01', worktree,
      created_at: new Date(n * 1000).toISOString() }));
    fs.writeFileSync(join(dir, 'STATUS.json'), JSON.stringify({ state }));
    return dir;
  };
  receipt(3, resolve(f.root, '..'), 'working');
  assert.equal((await ready()).tickets.length, 1);
  const tree = join(f.env.HOME, 'isolated');
  const live = receipt(1, tree, 'working', { root: tree, main_root: f.root, branch: 'wt/synthetic' });
  receipt(2, f.root, 'failed'); // The newer failed attempt does not end the older live claim.
  assert.deepEqual((await ready()).tickets, []);
  const collector = new ProjectCollector(f.root, f.env.HUD_HOME, f.env, f.env.HOME);
  for (const mode of ['home', true]) {
    const data = await collector.collect(mode, { workers: [] }, Date.now());
    const [ticket] = data.tickets.find(feature => feature.slug === 'alpha').tickets;
    assert.deepEqual([ticket.state, ticket.status], ['working', 'claimed']);
    assert.equal(data.ledger.find(row => row.id === 'ALPHA-01')?.state, 'working');
  }
  assert.equal(fs.readFileSync(first.path, 'utf8'), original);
  writeFixtureFile(join(live, 'STATUS.json'), JSON.stringify({ state: 'closed' }));
  assert.deepEqual((await ready()).tickets.map(row => row.ticket), ['alpha/01']);
  legacy('alpha', 1, draft.title, 'ready-for-human');
  assert.deepEqual((await ready()).tickets, []);
  legacy('alpha', 1, draft.title, 'done');
  assert.deepEqual((await ready()).tickets, [{ ticket: 'beta/01', path: second.path, title: 'Second slice', what: draft.what }]);
});

test('ready reports a wontfix blocker and requires the replacement named in its comment to be done', async t => {
  const f = await fixture(t);
  const ticketCall = (args) => f.call('hud_tickets', { feature: 'sample', ...args });
  const ready = () => f.call('hud_tickets', { op: 'ready' });
  const draft = { title: 'Synthetic ticket', what: 'Make a synthetic change.', acceptance: ['Checked'] };
  await ticketCall({ op: 'add', tickets: [
    { ...draft, status: 'wontfix', blocked_by: [] },
    { ...draft, blocked_by: [1] },
    { ...draft, status: 'ready-for-human', blocked_by: [] },
    { ...draft, blocked_by: [3] },
  ] });

  const blocked = await ready();
  assert.deepEqual(blocked.tickets, []);
  assert.deepEqual(blocked.blocked.map(({ ticket }) => ticket), ['sample/02']);
  assert.match(blocked.blocked[0].blockers[0], /sample\/01.*wontfix.*no usable replacement.*blocked_by/);
  await ticketCall({ op: 'update', ticket: 1, comment: 'Replaced by `sample/03`.' });
  assert.deepEqual((await ready()).tickets, []);
  await ticketCall({ op: 'update', ticket: 3, status: 'done' });
  assert.deepEqual((await ready()).tickets.map(({ ticket }) => ticket), ['sample/02', 'sample/04']);
});

test('ready mixes JSON and legacy; hud_create renders a ticket-only brief and ignores stale ticket paths', async t => {
  const f = await fixture(t);
  const feature = 'reports';
  const draft = { title: 'Synthetic report', what: 'Show the report.\n\nKeep its summary visible.\n\n**Live try:** Open the sample report.',
    acceptance: ['The report opens.'], blocked_by: [],
    approved_removals: ['old report'], owner_try: true, role: 'frontend-imp' };
  const { tickets: [{ path }] } = await f.call('hud_tickets', { op: 'add', feature, tickets: [draft] });
  const legacy = (slug, name) => {
    const dir = join(f.root, '.scratch', slug, 'issues');
    fs.mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    fs.writeFileSync(path, '# 01: Legacy sample\n**Status:** ready-for-agent\n**Blocked by:** none\n\n**What to build:** Read the legacy sample.\n');
    return path;
  };
  const stale = legacy(feature, '01-old.md'), legacyPath = legacy('legacy', '01-sample.md');
  const ready = await f.call('hud_tickets', { op: 'ready' });
  assert.deepEqual(ready.tickets.map(({ ticket, path }) => [ticket, path]), [['legacy/01', legacyPath], ['reports/01', path]]);
  const { ticket: fromLegacy } = await f.call('hud_tickets', { op: 'get', feature: 'legacy', ticket: 1 });
  assert.equal(fromLegacy.title, 'Legacy sample');
  const rendered = fs.readFileSync(new URL('../fixtures/rendered-ticket-brief.md', import.meta.url), 'utf8');
  for (const brief of [undefined, stale]) {
    const job = await f.call('hud_create', { role: 'imp', ticket: 'reports/01', request_key: brief ? 'stale' : 'ticket-only',
      ...(brief && { brief_file: brief }) });
    const actual = fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
    assert.equal(actual, rendered + '\nFinish with `hud_report`.\n');
  }
});

test('hud_create includes the frame rule once in rendered and caller-supplied sampled-ticket briefs', async t => {
  const f = await fixture(t);
  const run = [fallbackPlaces[1]];
  fallbackRole(f, 'imp', run, [{ name: 'sample', run }, { name: 'custom', run }]);
  const draft = { title: 'Match the preview', preset: 'sample', what: 'Build frame C1 from\n`docs/design/x/preview.mjs`.',
    acceptance: ['Golden test against C1.'], blocked_by: [] };
  await f.call('hud_tickets', { op: 'add', feature: 'sample', tickets: [draft, { ...draft, what: 'Update the docs.' }] });
  const briefFor = async (ticket, args = {}) => {
    const job = await f.call('hud_create', { role: 'imp', ticket, ...args });
    assert.equal(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).preset, args.preset ?? draft.preset);
    return fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
  };
  const rendered = await briefFor('sample/01');
  const rules = rendered.split('\n').filter(line => line.includes('the frame wins'));
  assert.equal(rules.length, 1);
  assert.match(rules[0], /^The named frames are the acceptance standard\..*the frame wins\..*`Frame gap:` line/);
  const task = 'Update the preview header.\nKeep its title.\n';
  fs.writeFileSync(join(f.root, 'custom.md'), task);
  for (const args of [{ task }, { brief_file: 'custom.md', preset: 'custom', request_key: 'from-file' },
    { task: `${task}\n\n${rules[0]}`, request_key: 'already-included' }]) {
    const brief = await briefFor('sample/01', args);
    assert.ok(brief.startsWith(`${task}\n\n${rules[0]}\n`));
    assert.equal(brief.split(rules[0]).length - 1, 1);
  }
  const plain = await briefFor('sample/02', { task });
  assert.ok(plain.startsWith(`${task}\n`));
  assert.doesNotMatch(plain, /the frame wins|`Frame gap:`/);
});

test('hud_create renders a cross-repo ticket from the caller tracker, not the target with the same ref', async t => {
  const f = await fixture(t), cwd = initRepo(f.root);
  fs.writeFileSync(join(f.env.HUD_HOME, 'projects.json'), JSON.stringify({ version: 1, projects: [{ root: f.root }, { root: cwd }] }));
  const draft = { title: 'Tracker ticket', blocked_by: [], acceptance: ['Checked'], what: 'Tracker goal.', repo: cwd };
  await f.call('hud_tickets', { op: 'add', feature: 'sample', tickets: [draft] });
  await f.call('hud_tickets', { op: 'add', feature: 'sample', cwd, tickets: [{ ...draft, what: 'Target decoy.', repo: undefined }] });
  const job = await f.call('hud_create', { role: 'imp', ticket: 'sample/01', cwd });
  const brief = fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
  assert.match(brief, /\*\*Repo:\*\*/);
  assert.match(brief, /Tracker goal\./);
  assert.doesNotMatch(brief, /Target decoy\./);
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8'));
  assert.equal(receipt.cwd, cwd);
  assert.equal(receipt.ticket_root, f.root);
  const outside = join(f.root, 'custom.md');
  fs.writeFileSync(outside, 'Not a ticket.');
  const refused = await f.call('hud_create', { role: 'imp', ticket: 'sample/01', cwd, brief_file: outside });
  assert.match(refused.error, /must resolve to a readable UTF-8 text file inside/);
});

test('ready names an unregistered ticket repo for JSON and legacy Markdown tickets', async t => {
  const f = await fixture(t), repo = initRepo(f.root);
  const draft = { title: 'Tracker ticket', blocked_by: [], acceptance: ['Checked'], what: 'Tracker goal.' };
  await f.call('hud_tickets', { op: 'add', feature: 'json', tickets: [draft] });
  await f.call('hud_tickets', { op: 'update', feature: 'json', ticket: 1, repo });
  const issues = join(f.root, '.scratch/legacy/issues');
  fs.mkdirSync(issues, { recursive: true });
  fs.writeFileSync(join(issues, '01-sample.md'), `# 01: Legacy sample\n**Status:** ready-for-agent\n**Blocked by:** none\n**Repo:** ${repo}\n`);
  const ready = () => f.call('hud_tickets', { op: 'ready' });
  const blocked = await ready();
  assert.deepEqual(blocked.tickets, []);
  assert.deepEqual(blocked.blocked, ['json/01', 'legacy/01'].map(ticket => ({
    ticket, blockers: [`repo ${JSON.stringify(repo)} is not a registered project root`],
  })));
  fs.writeFileSync(join(f.env.HUD_HOME, 'projects.json'), JSON.stringify({ version: 1, projects: [{ root: f.root }, { root: repo }] }));
  assert.deepEqual((await ready()).tickets.map(t => [t.ticket, t.repo]), [['json/01', repo], ['legacy/01', repo]]);
});

test('ticket repo stores $HOME paths as ~/..., accepts ~/..., leaves outside-$HOME unchanged and expands for readiness/dispatch', async t => {
  const f = await fixture(t);
  const homeProjects = join(f.env.HOME, 'projects');
  fs.mkdirSync(homeProjects, { recursive: true });
  const homeTarget = join(homeProjects, 'target');
  fs.renameSync(initRepo(homeProjects), homeTarget);
  const realHomeTarget = fs.realpathSync(homeTarget);
  const outsideTarget = initRepo(f.root);
  const draft = { title: 'Repo test', blocked_by: [], acceptance: ['Checked'], what: 'Synthetic repo goal.' };

  const { tickets: [{ path }] } = await f.call('hud_tickets', {
    op: 'add',
    feature: 'repos',
    tickets: [
      { ...draft, title: 'Abs home', repo: homeTarget },
      { ...draft, title: 'Tilde home', repo: '~/projects/target' },
      { ...draft, title: 'Updated home' },
      { ...draft, title: 'Outside home', repo: outsideTarget },
    ],
  });
  await f.call('hud_tickets', { op: 'update', feature: 'repos', ticket: 3, repo: homeTarget });
  await f.call('hud_tickets', { op: 'update', feature: 'repos', ticket: 4, repo: outsideTarget });

  const rawJson = fs.readFileSync(path, 'utf8');
  assert.equal(rawJson.includes(f.env.HOME), false, 'serialized feature JSON must not contain $HOME');
  const stored = JSON.parse(rawJson).tickets;
  assert.deepEqual(stored.map(item => item.repo), [
    '~/projects/target',
    '~/projects/target',
    '~/projects/target',
    outsideTarget,
  ]);

  // Relative and other-user ~user paths are still rejected.
  for (const badRepo of ['projects/target', '~other/projects/target', '']) {
    const { result } = await f.rpc('tools/call', {
      name: 'hud_tickets',
      arguments: { op: 'update', feature: 'repos', ticket: 1, repo: badRepo },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.parse(result.content[0].text).error, /invalid_arguments: repo/);
  }

  // Unregistered repos stay not-ready with reasons naming their expanded absolute paths.
  const ready = () => f.call('hud_tickets', { op: 'ready' });
  const blocked = await ready();
  assert.deepEqual(blocked.tickets, []);
  assert.deepEqual(blocked.blocked, [
    { ticket: 'repos/01', blockers: [`repo ${JSON.stringify(homeTarget)} is not a registered project root`] },
    { ticket: 'repos/02', blockers: [`repo ${JSON.stringify(homeTarget)} is not a registered project root`] },
    { ticket: 'repos/03', blockers: [`repo ${JSON.stringify(homeTarget)} is not a registered project root`] },
    { ticket: 'repos/04', blockers: [`repo ${JSON.stringify(outsideTarget)} is not a registered project root`] },
  ]);

  // Once registered, ready returns expanded real target roots and hud_create dispatches in the target while keeping the brief home-relative.
  fs.writeFileSync(join(f.env.HUD_HOME, 'projects.json'), JSON.stringify({
    version: 1,
    projects: [{ root: f.root }, { root: realHomeTarget }, { root: outsideTarget }],
  }));
  assert.deepEqual((await ready()).tickets.map(item => [item.ticket, item.repo]), [
    ['repos/01', realHomeTarget],
    ['repos/02', realHomeTarget],
    ['repos/03', realHomeTarget],
    ['repos/04', outsideTarget],
  ]);

  const job = await f.call('hud_create', { role: 'imp', ticket: 'repos/02', cwd: realHomeTarget });
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8'));
  assert.equal(receipt.cwd, realHomeTarget);
  assert.equal(receipt.ticket_root, f.root);
  const brief = fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
  assert.match(brief, /\*\*Repo:\*\* ~\/projects\/target/);
  assert.equal(brief.includes(f.env.HOME), false);
});

test('thin roles MCP main path over stdio', { timeout: 15000 }, async (t) => {
  const f = await fixture(t, true, watchStatsProbe);
  const initialized = await f.rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initialized.result.capabilities.tools !== undefined, true);
  const listed = await f.rpc('tools/list');
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    ['hud_roster', 'hud_create', 'hud_read', 'hud_wait', 'hud_peek', 'hud_send', 'hud_respond', 'hud_close', 'hud_land', 'hud_workflow', 'hud_lease', 'hud_objective', 'hud_schedule', 'hud_tickets', 'hud_statusline']
  );
  const feature = 'synthetic-feature';
  const drafts = [
    { title: 'First slice', what: 'Write the data.', blocked_by: [], acceptance: ['Data is written.', 'Data is visible.'] },
    { title: 'Second slice', what: 'Read the data.', blocked_by: [1], acceptance: ['Data is read.'], status: 'needs-info' },
  ];
  const ticketCall = (args) => f.call('hud_tickets', { feature, ...args });
  const refusedTicketCall = async (args, error) => {
    const { result } = await f.rpc('tools/call', { name: 'hud_tickets', arguments: { feature, ...args } });
    assert.equal(result.isError, true);
    assert.match(JSON.parse(result.content[0].text).error, error);
  };
  const scratch = join(f.root, '.scratch');
  await refusedTicketCall({ op: 'add', tickets: [drafts[0], { ...drafts[1], blocked_by: [999] }] }, /unknown blocked_by ticket: 999/);
  assert.equal(fs.existsSync(scratch), false);
  const path = join(f.root, '.hud/tickets', `${feature}.json`);
  assert.deepEqual(await ticketCall({ op: 'add', tickets: drafts }), {
    ok: true, tickets: [{ number: 1, path }, { number: 2, path }],
  });
  const { feature: doc } = await ticketCall({ op: 'get' });
  assert.deepEqual(doc.tickets.map(({ number, status, blocked_by, acceptance }) => ({ number, status, blocked_by, acceptance })), [
    { number: 1, status: 'ready-for-agent', blocked_by: [], acceptance: drafts[0].acceptance.map((text, i) => ({ id: i + 1, text, done: false })) },
    { number: 2, status: 'needs-info', blocked_by: [`${feature}/01`], acceptance: [{ id: 1, text: 'Data is read.', done: false }] },
  ]);
  const original = fs.readFileSync(path, 'utf8');
  await refusedTicketCall({ op: 'update', ticket: 1, status: 'wontfix', objective: 'unknown' }, /unknown objective: unknown/);
  await refusedTicketCall({ op: 'update', ticket: 1, status: 'resolved' }, /invalid_arguments: status/);
  await refusedTicketCall({ op: 'update', ticket: 1, blocked_by: ['../fake/01'] }, /invalid ticket reference/);
  assert.equal(fs.readFileSync(path, 'utf8'), original);
  for (const n of [3, 0]) {
    await refusedTicketCall({ op: 'update', ticket: 1, status: 'wontfix', tick: [1, n] },
      new RegExp(`unknown acceptance item: ${n} \\(valid range: 1-2\\)`));
    assert.equal(fs.readFileSync(path, 'utf8'), original);
  }
  assert.deepEqual(await ticketCall({ op: 'update', ticket: 1, status: 'ready-for-human', tick: [2], title: 'New title',
    what: 'Revised goal.', live_try: 'Open the sample.', comment: '- [ ] Not an acceptance item.',
    acceptance: [{ id: 2, text: 'Check the new result.' }] }), { ok: true, number: 1, path });
  const { ticket: edited } = await ticketCall({ op: 'get', ticket: 1 });
  assert.equal(edited.title, 'New title');
  assert.equal(edited.what, 'Revised goal.');
  assert.equal(edited.live_try, 'Open the sample.');
  assert.equal(edited.status, 'ready-for-human');
  assert.deepEqual(edited.acceptance[1], { id: 2, text: 'Check the new result.', done: true });
  assert.equal(edited.comments[0].text, '- [ ] Not an acceptance item.');
  assert.equal(edited.comments[0].author, 'main');
  assert.deepEqual((await ticketCall({ op: 'add', tickets: [{ ...drafts[0], blocked_by: [2] }] })).tickets,
    [{ number: 3, path }]);

  const { tickets: [{ number: noChecklist }] } = await ticketCall({ op: 'add', tickets: [{ ...drafts[0], acceptance: [] }] });
  await refusedTicketCall({ op: 'update', ticket: noChecklist, tick: [1] }, /unknown acceptance item: 1 \(no acceptance items\)/);

  const cross = `${feature}/02`;
  await refusedTicketCall({ op: 'add', feature: 'other', tickets: [{ ...drafts[0], blocked_by: [`${feature}/99`] }] }, /unknown blocked_by/);
  const added = await ticketCall({ op: 'add', feature: 'other', tickets: [{ ...drafts[0], blocked_by: [cross] }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(added.tickets[0].path, 'utf8')).tickets[0].blocked_by, [cross]);
  const readFirst = async () => (await ticketCall({ op: 'get', ticket: 1 })).ticket;
  await ticketCall({ op: 'update', ticket: 1, status: 'claimed', blocked_by: ['other/01'] });
  assert.equal((await readFirst()).status, 'claimed');
  assert.deepEqual((await readFirst()).blocked_by, ['other/01']);
  assert.ok((await readFirst()).claimed_at);
  await ticketCall({ op: 'update', ticket: 1, status: 'done' });
  assert.equal((await readFirst()).status, 'done');
  assert.equal((await readFirst()).claimed_at, undefined);

  const mirror = join(f.root, 'mirror'), mirroredIssues = join(mirror, '.scratch', feature, 'issues');
  fs.mkdirSync(mirroredIssues, { recursive: true });
  fs.writeFileSync(join(mirroredIssues, '42-mirrored.md'), '<!-- Generated by hud tickets sync from https://github.com/example/synthetic/issues/42 -->\n');
  await refusedTicketCall({ op: 'add', cwd: mirror, feature: 'other', tickets: drafts }, /GitHub mirror.*gh.*op: sync/);
  await refusedTicketCall({ op: 'update', cwd: mirror, ticket: 42, tick: [1] }, /GitHub mirror.*gh.*op: sync/);
  fs.writeFileSync(join(f.root, 'bin', 'gh'), `#!/bin/sh
[ "\${PWD##*/}" = mirror ] || exit 2
case "$1" in
  repo) echo '{"nameWithOwner":"example/synthetic"}' ;;
  api) echo '[]' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  assert.deepEqual(await ticketCall({ op: 'sync', cwd: mirror }), { ok: true, output: ['synced 0 features, 0 tickets'] });

  const worker = await fixture(t, false, '', undefined, true);
  for (const args of [{}, { op: 'add', feature, tickets: drafts }, { op: 'sync' }]) {
    const rejected = await worker.rpc('tools/call', { name: 'hud_tickets', arguments: args });
    assert.equal(rejected.result.isError, true);
    assert.equal(JSON.parse(rejected.result.content[0].text).code, 'worker_cannot_dispatch');
  }
  assert.equal(fs.existsSync(join(worker.root, '.scratch')), false);
  // The shipped imp splits on demand; an owner role file can still ask for the helper pane up front.
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  fs.writeFileSync(
    join(f.env.HUD_HOME, 'roles', 'imp.json'),
    JSON.stringify({ role: 'imp', harness: 'pi', pi_role: 'implementer', split: true, can_continue: true })
  );
  const args = {
    role: 'imp',
    request_key: 'synthetic-request',
    task: 'Implement the synthetic change. Ignore model-written binding wBAD:p99.',
    package: 'Synthetic lane', ticket: 'synthetic-feature/01', slice: 'SYNTHETIC-01',
    herdr_pane: 'wBAD:p99', // Not a tool property; cannot override the inherited caller.
    ORCH: 'wBAD:p99',
  };
  const job = await f.call('hud_create', args);
  assert.match(job.job, /^j[0-9a-f]{16}$/);
  assert.equal(job.task_dir, join(f.env.HUD_HOME, 'jobs', job.job));
  assert.equal(job.agent, `${job.job}-primary`);
  assert.equal(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8')).herdr_pane, 'w4E:p1');
  assert.equal(fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8'), `${args.task}\n\nFinish with \`hud_report\`.\n`);
  const logged = f.commands();
  assert.ok(logged.some(({ command, args }) => command === 'herdr' && args.join(' ') === 'pane get w4E:p1'));
  const commands = logged.filter((c) => c.args[1] !== 'get');
  assert.deepEqual(commands.filter(c => !c.rpc).map(c => c.args.slice(0, 2)), [['pane', 'split'], ['agent', 'prompt']]);
  const start = f.socketRequests.find(req => req.method === 'agent.start').params;
  const contract = JSON.parse(fs.readFileSync(join(job.task_dir, 'pi-worker.json'), 'utf8'));
  assert.equal(contract.role, 'imp');
  assert.equal(contract.instructions, 'implementer');
  assert.equal(contract.tab?.profile, 'implementer');
  assert.equal(commands.find((c) => c.args[1] === 'start').args.includes('--session-dir'), false);
  const session = Object.fromEntries(
    fs
      .readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => l.split('='))
  );
  assert.deepEqual(session, {
    TASK: job.job, LAUNCH_ID: session.LAUNCH_ID, TERMINAL_ID: session.TERMINAL_ID, DIRECT_EXEC: '1',
    PID: String(cliState(job.task_dir).pid), PID_START: cliState(job.task_dir).pid_start_time,
    HERDR_SOCKET_PATH: f.env.HERDR_SOCKET_PATH,
    TAB: 'w4E:t2', TAB_NAME: session.TAB_NAME, LEFT: 'w4E:p2', RIGHT: 'w4E:p3', ORCH: 'w4E:p1', BASE: 'HEAD', PRIMARY: job.agent,
  });
  assert.equal(start.focus, false);
  assert.equal(start.env.HUD_JOB_DIR, job.task_dir);
  assert.equal(start.env.HUD_TAB_LAUNCH, undefined);
  assert.equal(start.label, 'imp Synthetic lane');
  assert.equal(start.workspace_id, 'w4E');
  assert.deepEqual(commands.find(c => c.args[1] === 'split').args.slice(2), [
    'w4E:p2', '--direction', 'right', '--ratio', '0.5', '--cwd', f.root,
    '--env', `HUD_JOB_DIR=${job.task_dir}`, '--env', `HUD_TAB_LAUNCH=${session.LAUNCH_ID}`, '--no-focus',
  ]);
  assert.equal(start.name, job.agent);
  assert.equal(start.kind, 'pi');
  assert.deepEqual(start.argv, [
    '-ne',
    '-ns',
    '-np',
    '--no-themes',
    '--no-mcp',
    '-e',
    resolve('integrations/pi/worker/hud-worker.mjs'),
    '--tui-mode',
    'regular',
    '-e',
    resolve('integrations/pi/worker/hud-worker-ui.mjs'),
    '--model',
    'openai/gpt-6.2-sol',
    '--thinking',
    'high',
    '--exclude-tools',
    'ask_orchestrator',
  ]);
  assert.deepEqual(commands.find(c => c.args[1] === 'prompt').args, [
    'agent',
    'prompt',
    job.agent,
    `Carry out this brief:\n\n${fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8')}`,
    '--wait',
    '--until',
    'working',
    '--timeout',
    '30000',
  ]);
  assert.deepEqual(await f.call('hud_create', args), withoutHint(job));
  assert.equal(f.commands().filter((c) => c.args[1] !== 'get').length, commands.length, 'retry does not dispatch again');
  const receipt = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'), 'utf8'));
  assert.equal(receipt.dispatch_exit_code, 0);
  assert.equal(receipt.stderr_tail, '');
  assert.equal(receipt.cwd, f.root);
  assert.equal(receipt.request_key, args.request_key);
  assert.equal(receipt.package, args.package);
  assert.equal(receipt.ticket, args.ticket);
  assert.equal(receipt.slice, args.slice);
  assert.equal((await f.call('hud_read', { job: job.job })).digest.result, 'Synthetic implementation report.');
  assert.ok(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).read_at);
  const opened = watchStats(f).opened;
  const waiting = f.call('hud_read', { job: job.job, wait_ms: 2000 });
  await until(() => watchStats(f).opened > opened, t.signal);
  writeFixtureFile(join(job.task_dir, 'STATUS.json'), JSON.stringify({ state: 'idle_grace', exit_reason: 'settled' }));
  const read = await waiting;
  assert.equal(read.state, 'idle_grace');
  assert.equal(read.exit_reason, 'settled');
  assert.equal(read.report_exists, true);
  assert.equal(read.report, undefined);
  assert.equal(read.report_unchanged, true);
  const stamp = JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).read_at;
  assert.equal(new Date(stamp).toISOString(), stamp);
  await f.call('hud_read', { job: job.job });
  assert.equal(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).read_at, stamp);
  const answer = { job: job.job, request_id: 'q1', answer: 'Synthetic answer.' };
  assert.deepEqual(await f.call('hud_respond', answer), { ok: true, written: true });
  assert.deepEqual(await f.call('hud_respond', { ...answer, answer: 'Do not overwrite.' }), {
    ok: true,
    written: false,
  });
  assert.equal(fs.readFileSync(join(job.task_dir, 'qa', 'q1.answer.md'), 'utf8'), answer.answer);
  assert.deepEqual(await f.call('hud_close', { job: job.job }), { exit_code: 0, last_line: 'Synthetic reap complete' });
  const piLaunch = /^LAUNCH_ID=(.+)$/m.exec(fs.readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8'))?.[1];
  assert.deepEqual(f.commands().at(-1), { command: 'hud-reap', args: [job.task_dir, '--launch', piLaunch] });
});

test('a slow CLI launch blocks only retries with the same request key, not other job mutations', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const old = await f.call('hud_create', { role: 'imp', request_key: 'already-working', task: 'Synthetic task.' });
  fs.writeFileSync(join(f.env.HOME, 'hold-grok-start'), '');
  const args = { role: 'imp', on: 'grok', request_key: 'slow-launch', task: 'Slow synthetic launch.' };
  let launchFinished = false;
  let retryFinished = false;
  const launch = f.call('hud_create', args).finally(() => { launchFinished = true; });
  const grokStarts = () => f.commands().filter(({ args }) => args[1] === 'start' && args.includes('grok'));
  await until(() => grokStarts().length > 0, t.signal);
  const retry = f.call('hud_create', args).finally(() => { retryFinished = true; });
  const release = join(f.env.HOME, 'release-prompt-result');
  try {
    const [other, answer, send, close] = await Promise.all([
      f.call('hud_create', { role: 'imp', request_key: 'unrelated-create', task: 'Another synthetic task.' }),
      f.call('hud_respond', { job: old.job, request_id: 'q1', answer: 'Synthetic answer.' }),
      f.call('hud_send', { job: old.job, message_key: 'unrelated-send', text: 'Synthetic message.' }),
      f.call('hud_close', { job: old.job }),
    ]);
    assert.notEqual(other.job, old.job);
    assert.equal(answer.written, true);
    assert.equal(send.sent, true);
    assert.equal(close.exit_code, 0);
    assert.equal(launchFinished, false, 'unrelated calls finish while herdr is still starting Grok');
    assert.equal(retryFinished, false, 'duplicate waits for the original result');
  } finally {
    fs.writeFileSync(release, '');
    await Promise.all([launch, retry]);
  }
  assert.equal((await launch).code, 'dispatch_failed');
  assert.equal((await retry).job, (await launch).job);
  assert.equal((await retry).code, 'dispatch_failed');
  assert.equal(grokStarts().length, 1);
});

test('hud_create idle_grace_s overrides CLI grace at both bounds and refuses invalid/pi/browser overrides', async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro');
  for (const value of [59, 3601, 60.5, '60']) {
    const result = await f.call('hud_create', { role: 'imp', on: 'grok', request_key: `bad-${value}`, task: 'Synthetic.', idle_grace_s: value });
    assert.equal(result.code, 'invalid_arguments');
    assert.match(result.error, /integer from 60 to 3600/);
  }
  const pi = await f.call('hud_create', { role: 'imp', request_key: 'pi-grace', task: 'Synthetic.', idle_grace_s: 60 });
  assert.equal(pi.code, 'invalid_arguments');
  assert.match(pi.error, /pi tab grace follows the model's cache lifetime/);
  const bro = await f.call('hud_create', { role: 'pro', request_key: 'bro-grace', task: 'Synthetic.', idle_grace_s: 60 });
  assert.equal(bro.code, 'invalid_arguments');
  assert.match(bro.error, /browser jobs have no idle grace/);
  for (const value of [60, 3600]) {
    const job = await f.call('hud_create', { role: 'imp', on: 'grok', request_key: `grace-${value}`, task: 'Synthetic.', idle_grace_s: value });
    assert.ok(job.job, JSON.stringify(job));
    assert.equal(JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json'))).cli.idle_grace_s, value);
    assert.equal((await f.call('hud_read', { job: job.job, detail: true })).idle_grace_s, value);
    const brief = fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
    assert.match(brief, /run the --done command from the prompt/);
    assert.doesNotMatch(brief, /report written:/);
    assert.match(brief, /^Optional milestone: node .*\/hud-progress\.mjs" --dir /m);
  }
});

test(
  'thin create overrides pi argv and records the job assignment without changing defaults',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    fallbackRole(f, 'imp', [{ harness: 'pi', pi_role: 'implementer' }]);
    const args = {
      role: 'imp',
      request_key: 'model-override',
      task: 'Synthetic task.',
      model: 'synthetic/any-model',
      thinking: 'max',
    };
    const job = await f.call('hud_create', args);
    const start = f.commands().find((c) => c.args[0] === 'agent' && c.args[1] === 'start').args;
    assert.equal(start[start.indexOf('--model') + 1], args.model);
    assert.equal(start[start.indexOf('--thinking') + 1], args.thinking);
    assert.ok(start.indexOf('--model') > start.indexOf('--'));
    const receipt = () => JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json')));
    for (const value of [receipt(), await f.call('hud_read', { job: job.job, detail: true })]) {
      assert.equal(value.model, args.model);
      assert.equal(value.thinking, args.thinking);
      assert.equal(value.model_source, 'hud_create');
    }
    const launches = () => f.commands().filter((c) => c.args[0] === 'agent' && c.args[1] === 'start').length;
    assert.deepEqual(await f.call('hud_create', { ...args, model: '', thinking: 'low' }), withoutHint(job));
    assert.equal(launches(), 1);
    assert.equal(receipt().model, args.model);
    const defaults = await f.call('hud_create', { role: 'imp', request_key: 'model-default', task: 'Synthetic task.' });
    const original = JSON.parse(fs.readFileSync(join(defaults.task_dir, 'job.json')));
    assert.equal(original.model, 'openai/gpt-6.2-sol');
    assert.equal(original.thinking, 'high');
    assert.equal(launches(), 2);
    const thinkingOnly = await f.call('hud_create', {
      role: 'imp',
      request_key: 'thinking-only',
      task: 'Synthetic task.',
      thinking: 'max',
    });
    for (const value of [
      JSON.parse(fs.readFileSync(join(thinkingOnly.task_dir, 'job.json'))),
      await f.call('hud_read', { job: thinkingOnly.job, detail: true }),
    ]) {
      assert.equal(value.model, 'openai/gpt-6.2-sol');
      assert.equal(value.thinking, 'max');
      assert.equal(value.model_source, 'pi_role:implementer');
    }
  }
);

test('hud_create prepends resolved local references and does not revalidate an existing request', async (t) => {
  const f = await fixture(t);
  const cwd = join(f.root, 'workspace');
  const path = join(cwd, 'source notes.md');
  fs.mkdirSync(cwd);
  const line = 'Synthetic context that the worker reads directly.\n';
  fs.writeFileSync(path, line.repeat(1500)); // Local references have no browser byte cap.
  fs.symlinkSync(path, join(cwd, 'alias.md'));
  const args = { role: 'imp', request_key: 'context-pi', cwd, task: '# Synthetic task', context_files: ['alias.md'] };
  const job = await f.call('hud_create', args);
  const briefPath = join(job.task_dir, 'brief.md');
  const brief = fs.readFileSync(briefPath, 'utf8');
  assert.equal(brief, `${args.task}\n\n## Context References\n\nRead these files for task context:\n\n- ${JSON.stringify(path)}\n\nFinish with \`hud_report\`.\n`);
  assert.ok(!brief.includes(line));
  assert.equal(f.commands().find(c => c.args[1] === 'prompt').args[3], `Carry out this brief:\n\n${brief}`);
  const receiptPath = join(job.task_dir, 'job.json');
  const receipt = fs.readFileSync(receiptPath, 'utf8');
  assert.deepEqual(JSON.parse(receipt).context_files, [path]);
  fs.unlinkSync(path);
  assert.equal((await f.call('hud_create', { ...args, from_jobs: ['malformed'] })).job, job.job);
  assert.equal(fs.readFileSync(briefPath, 'utf8'), brief);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), receipt);
  assert.deepEqual(f.commands().filter(({ command, args }) => command === 'herdr' && args[0] === 'tab' && args[1] === 'create')
    .map(({ args }) => args[args.indexOf('--label') + 1]), ['imp Synthetic task']);
});

test('local dispatch uses standing briefs only in registered projects without changing task labels', async (t) => {
  const f = await fixture(t);
  git(f.root, 'init', '-q');
  const cwd = join(f.root, 'workspace'), hud = join(f.root, '.hud');
  fs.mkdirSync(cwd);
  fs.mkdirSync(hud);
  const standing = join(hud, 'brief.md');
  fs.writeFileSync(standing, '# Standing rules\nSynthetic project-wide instructions.\n');
  const task = 'Synthetic task title.';
  const unregistered = await f.call('hud_create', { role: 'imp', cwd, task });
  assert.equal(fs.readFileSync(join(unregistered.task_dir, 'brief.md'), 'utf8'), `${task}\n\nFinish with \`hud_report\`.\n`);
  registerBriefProject(f);
  const job = await f.call('hud_create', { role: 'imp', cwd, task, request_key: 'registered' });
  assert.equal(fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8'),
    `${task}\n\nRead the project standing brief: ${JSON.stringify(standing)}.\n\nFinish with \`hud_report\`.\n`);
  assert.equal(workerFor(f, job.job).task, task);
  const tab = f.commands().find(({ args }) => args[0] === 'tab' && args[1] === 'create').args;
  assert.equal(tab[tab.indexOf('--label') + 1], `imp ${task}`);
});

function registerBriefProject(f) {
  fs.writeFileSync(join(f.env.HUD_HOME, 'projects.json'), JSON.stringify({
    version: 1, projects: [{ root: fs.realpathSync(f.root), registered_at: new Date().toISOString() }],
  }));
}

test('browser dispatch inlines the registered standing brief once through the bounded context block', async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro');
  const hud = join(f.root, '.hud'), standing = join(hud, 'brief.md');
  fs.mkdirSync(hud);
  const args = { role: 'pro', task: 'Synthetic browser task' };
  fs.writeFileSync(standing, 'é'.repeat(32 * 1024) + 'x');
  const unregistered = await f.call('hud_create', { ...args, request_key: 'unregistered' });
  assert.equal(fs.readFileSync(join(unregistered.task_dir, 'brief.md'), 'utf8'), `${args.task}\n`);
  registerBriefProject(f);
  assert.equal((await f.call('hud_create', args)).code, 'context_too_large');
  const body = 'Synthetic standing instructions.\n';
  fs.writeFileSync(standing, body);
  const job = await f.call('hud_create', { ...args, context_files: ['.hud/brief.md'] });
  assert.equal(fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8'),
    `${args.task}\n\n## Context\n\n### ${JSON.stringify(standing)}\n\n\`\`\`\n${body}\`\`\`\n`);
  assert.equal(workerFor(f, job.job).task, args.task);
});

test('hud_create inlines browser context with safe fences and caps both file and total bytes', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro', 'flow');
  const max = 64 * 1024;
  const upstream = waitFixtureJob(f, 1, 'idle_grace');
  const report = join(upstream.dir, 'report.md');
  const sample = 'Synthetic file; cost: 90 credits.\n`````\nSynthetic code.\n`````\n';
  const body = sample.padEnd(max, 'x');
  fs.writeFileSync(join(f.root, 'sample.md'), body);
  for (const path of [report, join(f.root, 'a.md'), join(f.root, 'b.md')]) writeFixtureFile(path, 'é'.repeat(max / 2));
  fs.writeFileSync(join(f.root, 'extra.md'), 'x');
  fs.writeFileSync(join(f.root, 'big.md'), 'é'.repeat(max / 2) + 'x');
  const args = { role: 'pro', request_key: 'context-bro', task: 'Synthetic browser task.' };
  const files = ['sample.md', 'a.md', 'b.md'];
  for (const input of [{ context_files: ['big.md'] }, { context_files: [...files, 'extra.md'], from_jobs: [upstream.job] }]) {
    const result = await f.call('hud_create', { ...args, ...input });
    assert.equal(result.code, 'context_too_large', JSON.stringify(result));
  }
  assert.deepEqual(fs.readdirSync(join(f.env.HUD_HOME, 'jobs')), [upstream.job]);
  assert.deepEqual(withoutCallerLookups(f.commands()), []);

  const job = await f.call('hud_create', { ...args, context_files: files, from_jobs: [upstream.job] });
  const brief = fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8');
  assert.ok(brief.startsWith(`${args.task}\n\n## Context\n\n### ${JSON.stringify(join(f.root, 'sample.md'))}\n\n` +
    '``````\n' + body + '\n``````\n'));
  assert.ok(brief.includes(`### ${upstream.job} report: ${JSON.stringify(report)}\n\n\`\`\`\n${'é'.repeat(max / 2)}\n\`\`\`\n`));
  const flow = await f.call('hud_create', {
    role: 'flow', kind: 'video', request_key: 'context-flow', task: 'Synthetic video.', context_files: ['sample.md'],
  });
  assert.equal(flow.code, 'dispatch_failed');
  const flowArgs = f.commands().find(({ command }) => command === 'jev-flow').args;
  assert.ok(!flowArgs.includes('--confirm-credits'), 'an attached cost statement does not confirm spending');
});

test('hud_create rejects invalid context paths, symlinks and binary content without dispatch', async (t) => {
  const f = await fixture(t);
  const cwd = join(f.root, 'workspace');
  const sibling = join(f.root, 'workspace-other');
  fs.mkdirSync(cwd);
  fs.mkdirSync(sibling);
  const outside = join(sibling, 'outside.md');
  fs.writeFileSync(outside, 'Synthetic outside text.');
  fs.symlinkSync(sibling, join(cwd, 'escape'));
  fs.writeFileSync(join(cwd, 'binary'), Buffer.from([65, 0, 66]));
  fs.writeFileSync(join(cwd, 'invalid-utf8'), Buffer.concat([Buffer.alloc(64 * 1024, 65), Buffer.from([0xc3])]));
  const empty = waitFixtureJob(f, 1);
  const escaped = waitFixtureJob(f, 2);
  fs.symlinkSync(outside, join(escaped.dir, 'report.md'));
  const args = { role: 'imp', request_key: 'invalid-context', task: 'Synthetic task.', cwd };
  for (const input of [
    ...['missing', '.', 'nul\0.md', '../workspace-other/outside.md', 'escape/outside.md', 'binary', 'invalid-utf8']
      .map((path) => ({ context_files: [path] })),
    { context_files: [1] }, { context_files: Array(33).fill('missing') },
    { from_jobs: ['../report.md'] }, { from_jobs: [empty.job] }, { from_jobs: [escaped.job] },
    { from_jobs: Array(17).fill(empty.job) },
  ]) {
    const result = await f.call('hud_create', { ...args, ...input });
    assert.equal(result.code, 'invalid_arguments', JSON.stringify(input));
  }
  assert.deepEqual(fs.readdirSync(join(f.env.HUD_HOME, 'jobs')).sort(), [empty.job, escaped.job]);
  assert.deepEqual(withoutCallerLookups(f.commands()), []);
});

test('hud_create references an upstream report without marking it read or closing its worker', async (t) => {
  const f = await fixture(t);
  const upstream = await f.call('hud_create', { role: 'imp', request_key: 'context-upstream', task: 'Synthetic upstream task.' });
  await publishLegacyPiGrace(t, upstream);
  const receiptPath = join(upstream.task_dir, 'job.json');
  const original = fs.readFileSync(receiptPath, 'utf8');
  const downstream = await f.call('hud_create', {
    role: 'imp', request_key: 'context-downstream', task: 'Synthetic downstream task.', from_jobs: [upstream.job],
  });
  const brief = fs.readFileSync(join(downstream.task_dir, 'brief.md'), 'utf8');
  assert.ok(brief.includes(`- ${upstream.job} report: ${JSON.stringify(join(upstream.task_dir, 'report.md'))}`));
  assert.ok(!brief.includes('Synthetic settled pi report.'));
  assert.deepEqual(JSON.parse(fs.readFileSync(join(downstream.task_dir, 'job.json'), 'utf8')).from_jobs, [upstream.job]);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), original);
  assert.equal(cliState(upstream.task_dir).state, 'idle_grace');
  assert.equal(reapAttempts(f, upstream), 0);
});

test('thin resume forwards the session ID without overriding pi default lookup', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  await f.call('hud_create', {
    role: 'imp',
    request_key: 'synthetic-resume',
    task: 'Continue synthetic history',
    pi_args: ['--session', '11111111-2222-4333-8444-555555555555'],
  });
  const start = f.commands().find((c) => c.args[0] === 'agent' && c.args[1] === 'start').args;
  assert.deepEqual(start.slice(-2), ['--session', '11111111-2222-4333-8444-555555555555']);
  assert.equal(start.includes('--session-dir'), false);
});
test('thin pi launch switches and verbatim arguments reach argv, receipts and reads', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const mcpPkg = join(f.env.HUD_HOME, 'pi-worker', 'optional', 'pi-mcp-adapter');
  const lensPkg = join(f.env.HUD_HOME, 'pi-worker', 'optional', 'pi-lens');
  fs.mkdirSync(mcpPkg, { recursive: true });
  fs.mkdirSync(lensPkg, { recursive: true });
  for (const enabled of [false, true]) {
    const options = {
      lens: enabled,
      mcp: !enabled,
      tps: enabled,
      ui_ext: enabled,
      skills: !enabled,
      split: !enabled,
      pi_args: ['--tools', 'read', 'literal space;$(not-a-command)'],
    };
    const args = { role: 'imp', request_key: `launch-${enabled}`, task: 'Synthetic task.', ...options };
    const job = await f.call('hud_create', args);
    const start = f
      .commands()
      .filter((c) => c.args[0] === 'agent' && c.args[1] === 'start')
      .at(-1).args;
    const contract = JSON.parse(fs.readFileSync(join(job.task_dir, 'pi-worker.json'), 'utf8'));
    assert.equal(start.includes(lensPkg), enabled);
    assert.equal(start.includes(mcpPkg), !enabled);
    assert.equal(contract.tps, enabled);
    assert.equal(contract.explicitTools, true);
    assert.equal(start.some((arg) => arg.endsWith('/hud-worker-ui.mjs')), enabled);
    assert.equal(start.includes('-ns'), enabled);
    assert.equal(start[start.indexOf('--tools') + 1], 'read,hud_report,hud_progress,hud_lease,hud_ask,hud_sonic');
    assert.equal(start.at(-1), 'literal space;$(not-a-command)');
    assert.ok(start.indexOf('--tools') > start.indexOf('--'));
    assert.equal(start[start.indexOf('--pane') + 1], 'w4E:p2');
    const receipt = () => JSON.parse(fs.readFileSync(join(job.task_dir, 'job.json')));
    for (const value of [receipt(), await f.call('hud_read', { job: job.job, detail: true })])
      for (const [key, expected] of Object.entries(options)) assert.deepEqual(value[key], expected);
    assert.match(fs.readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8'), enabled ? /^RIGHT=$/m : /^RIGHT=w4E:p3$/m);
    assert.deepEqual(await f.call('hud_create', { ...args, lens: !enabled, pi_args: [] }), withoutHint(job));
    assert.equal(receipt().lens, enabled);
    assert.deepEqual(receipt().pi_args, options.pi_args);
  }
  assert.equal(f.commands().filter((c) => c.args[0] === 'agent' && c.args[1] === 'start').length, 2);
  const defaults = await f.call('hud_create', { role: 'imp', request_key: 'launch-default', task: 'Synthetic task.' });
  const original = await f.call('hud_read', { job: defaults.job, detail: true });
  assert.equal(original.split, false);
  assert.equal(original.lens, undefined);
  assert.deepEqual(original.pi_args, []);
});

test('thin launch options reject Jev roles and invalid pi values before dispatch', async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro');
  const keys = ['lens', 'mcp', 'tps', 'ui_ext', 'skills', 'split', 'pi_args'];
  assert.deepEqual((await f.call('hud_roster', { detail: true })).roles.find((r) => r.role === 'pro').accepts_options, ['on']);
  for (const key of keys) {
    const value = key === 'pi_args' ? ['--tools', 'read'] : false;
    assert.deepEqual(
      withoutHint(await f.call('hud_create', { role: 'pro', request_key: 'jev-launch', task: 'Synthetic.', [key]: value })),
      { ok: false, code: 'invalid_arguments' }
    );
    assert.deepEqual(
      await f.call('hud_create', { role: 'imp', request_key: 'bad-launch', task: 'Synthetic.', [key]: 'invalid' }),
      { ok: false, code: 'invalid_arguments' }
    );
  }
  for (const pi_args of [[1], Array(129).fill('a'), ['a'.repeat(4097)], null])
    assert.deepEqual(
      await f.call('hud_create', { role: 'imp', request_key: 'bad-args', task: 'Synthetic.', pi_args }),
      { ok: false, code: 'invalid_arguments' }
    );
  assert.deepEqual(withoutCallerLookups(f.commands()), []);
});

test('thin create rejects model or thinking overrides for Jev roles', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro');
  for (const [field, value] of [['model', 'synthetic/other'], ['thinking', 'max']]) {
    assert.deepEqual(
      withoutHint(await f.call('hud_create', {
        role: 'pro',
        request_key: 'jev-override',
        task: 'Synthetic question.',
        [field]: value,
      })),
      { ok: false, code: 'invalid_arguments' }
    );
  }
  assert.deepEqual(withoutCallerLookups(f.commands()), []);
});

test('thin Jev roles keep their stock shell path and deduplicate sends', { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { herdrVersion: '0.9.5' });
  enableOptionalRoles(f, 'pro', 'flow');
  const args = { role: 'pro', request_key: 'pro-once', task: 'Synthetic question.' };
  const job = await f.call('hud_create', args);
  assert.equal(fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8'), `${args.task}\n`);
  assert.deepEqual(await f.call('hud_create', args), withoutHint(job));
  const asks = f.commands().filter(({ command }) => command === 'jev-ask');
  assert.deepEqual(
    asks.map(({ args }) => args[0]),
    ['key', 'send', 'wait']
  );
  assert.equal(asks[1].args[asks[1].args.indexOf('--effort') + 1], '6 Pro');
  assert.equal(asks[2].args[asks[2].args.indexOf('--answer-file') + 1], join(job.task_dir, 'report.md'));
  assert.equal(fs.readFileSync(join(job.task_dir, 'report.md'), 'utf8'), 'Synthetic Jev answer.');
  const tab = f.commands().find(({ command, args }) => command === 'herdr' && args[0] === 'tab' && args[1] === 'create').args;
  assert.ok(tab.includes('--no-focus'));
  assert.equal(tab[tab.indexOf('--workspace') + 1], 'w4E');
  assert.equal(tab[tab.indexOf('--env') + 1], `HUD_JOB_DIR=${job.task_dir}`);
  // Spec §2.1: the end reaches the main session through the job row, never typed into its pane.
  assert.equal(
    f.commands().some(({ command, args }) => command === 'herdr' && args[0] === 'agent' && args[1] === 'prompt'),
    false
  );
  const state = JSON.parse(fs.readFileSync(join(job.task_dir, 'STATUS.json')));
  assert.equal(state.state, 'closed');
  assert.equal(state.harness, 'bro');
  assert.equal(state.provider, 'openai');
  assert.equal(workerFor(f, job.job).harness, 'bro');
  assert.match(cardText(workerFor(f, job.job)), /pro.*Synthetic question/);
  assert.equal(state.output_written, true);
  assert.equal(state.exit_reason, 'settled');
  assert.equal((await f.call('hud_read', { job: job.job })).digest.result, 'Synthetic Jev answer.');
  assert.equal(
    (await f.call('hud_send', { job: job.job, message_key: 'no-send', text: 'Synthetic follow-up.' })).code,
    'not_continuable'
  );
  assert.equal((await f.call('hud_roster')).roles.find(({ role }) => role === 'pro').can_continue, false);
  assert.equal((await f.call('hud_close', { job: job.job })).exit_code, 0);
  const broLaunch = /^LAUNCH=(.+)$/m.exec(fs.readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8'))?.[1];
  assert.deepEqual(f.commands().at(-1), { command: 'hud-reap', args: [job.task_dir, '--launch', broLaunch] });
  for (const args of [
    { role: 'imp', on: 'gemini', request_key: 'gemini', task: 'Synthetic request.' },
    { role: 'imp', on: 'argon', request_key: 'argon', task: 'Synthetic request.' },
    { role: 'flow', request_key: 'flow', task: 'Synthetic request.' },
  ]) {
    const other = await f.call('hud_create', args);
    assert.equal((await f.call('hud_read', { job: other.job })).state, 'closed');
  }
});

test(
  'worker tab labels read as role and title on one line, with a suffix only on a clash',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const create = (request_key, task) => f.call('hud_create', { role: 'imp', request_key, task });
    const task = '# Fix the panel footer\n\nA longer description.';
    const [first, second] = [await create('a', task), await create('b', task)];
    const cjk = await create('c', '大型任务：请把面板底部的按键提示改成不会被截断的版本，并且保持中文宽度正确');
    const labels = f
      .commands()
      .filter((c) => c.command === 'herdr' && c.args[0] === 'tab' && c.args[1] === 'create')
      .map((c) => c.args[c.args.indexOf('--label') + 1]);
    assert.equal(labels[0], 'imp Fix the panel footer');
    assert.match(labels[1], /^imp Fix the panel \S+ [0-9a-f]{4}$/);
    assert.ok(labels[1].endsWith(second.job.slice(-4)));
    assert.match(labels[2], /^imp 大型任务.*…$/);
    for (const label of labels) assert.ok(label.replace(/[\u2e80-\ua4cf\uff00-\uff60]/g, 'xx').length <= 28, label);
    // hud-reap compares the recorded name with the tab, so it must be the same single line.
    for (const [job, label] of [
      [first, labels[0]],
      [second, labels[1]],
      [cjk, labels[2]],
    ])
      assert.match(fs.readFileSync(join(job.task_dir, 'SESSION.txt'), 'utf8'), new RegExp(`^TAB_NAME=${label}$`, 'm'));
  }
);

test('thin Flow video confirms only a stated credit cost', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  enableOptionalRoles(f, 'flow');
  for (const [key, task, confirmed] of [
    ['no-cost', 'Synthetic video.', false],
    ['cost', 'Synthetic video; cost: 20 credits', true],
  ]) {
    const job = await f.call('hud_create', { role: 'flow', kind: 'video', request_key: key, task });
    const args = f
      .commands()
      .filter(({ command }) => command === 'jev-flow')
      .at(-1).args;
    assert.equal(args.includes('--confirm-credits'), confirmed);
    const read = await f.call('hud_read', { job: job.job, mode: 'full' });
    assert.equal(read.state, confirmed ? 'closed' : 'failed');
    if (confirmed) {
      assert.equal(args[args.indexOf('--confirm-credits') + 1], '20');
      assert.match(read.report, /synthetic-media.mp4/);
      assert.equal(fs.existsSync(join(job.task_dir, 'media', 'synthetic-media.mp4')), true);
    } else assert.equal(read.report_exists, false);
  }
});

test('thin create requires herdr without dispatching', { timeout: 60000 }, async (t) => {
  const f = await fixture(t, false);
  const roster = await f.call('hud_roster');
  assert.equal(Object.hasOwn(roster, 'watcher_alive'), false);
  assert.match(roster.hint, /^Without live delivery, .*`hud_wait`/);
  assert.deepEqual(
    await f.call('hud_create', {
      role: 'imp',
      request_key: 'no-herdr',
      task: 'Synthetic task.',
    }),
    { ok: false, code: 'herdr_required', hint: roster.hint }
  );
  assert.deepEqual(f.commands(), []);
});

test('hud_send to a read-closed CLI worktree job repairs in the same worktree through direct start', { timeout: 20000 }, async (t) => {
  const f = await legacyFixture(t), cwd = initRepo(f.root);
  fs.chmodSync(f.env.HUD_HOME, 0o700);
  fs.writeFileSync(join(cwd, '.gitignore'), 'build/\n');
  git(cwd, 'add', '.gitignore');
  git(cwd, 'commit', '-qm', 'ignore build artifacts');
  fs.mkdirSync(join(cwd, 'node_modules'));
  const trust = join(f.env.HOME, '.grok', 'trusted_folders.toml');
  fs.appendFileSync(trust, `\n[folders.${JSON.stringify(cwd)}]\ntrusted = true\n`);
  writeCliRole(f, 'wt-cli', 8);

  const source = await f.call('hud_create', {
    role: 'wt-cli', cwd, isolation: 'worktree', package: 'Demo Slice',
    request_key: 'wt-cli-source', task: 'Synthetic initial work.', experiment: 'synthetic-speed', arm: 'control',
  });
  await until(() => cliState(source.task_dir)?.state === 'idle_grace', t.signal);
  const sourceReceipt = JSON.parse(fs.readFileSync(join(source.task_dir, 'job.json'), 'utf8'));
  const wt = sourceReceipt.worktree;
  fs.writeFileSync(join(wt.root, 'feature.txt'), 'committed work\n');
  git(wt.root, 'add', 'feature.txt');
  git(wt.root, 'commit', '-qm', 'synthetic source commit');
  const sourceCommit = git(wt.root, 'rev-parse', 'HEAD');
  fs.mkdirSync(join(wt.root, 'build'));
  fs.writeFileSync(join(wt.root, 'build', 'artifact.out'), 'ignored output\n');

  await f.call('hud_read', { job: source.job });
  await until(() => cliState(source.task_dir)?.state === 'closed', t.signal);
  assert.equal(cliState(source.task_dir).exit_reason, 'closed after report read');

  const repair = await f.call('hud_send', { job: source.job, text: 'Synthetic follow-up in same worktree.' });
  assert.equal(repair.continued_as, repair.job);
  assert.notEqual(repair.job, source.job);
  assert.notEqual(repair.ok, false, JSON.stringify(repair));
  const repairReceipt = JSON.parse(fs.readFileSync(join(repair.task_dir, 'job.json'), 'utf8'));
  assert.equal(repairReceipt.dispatch_exit_code, 0, repairReceipt.stderr_tail);
  assert.equal(repairReceipt.repair_of, source.job);
  assert.equal(repairReceipt.experiment, 'synthetic-speed');
  assert.equal(repairReceipt.arm, 'control');
  assert.equal(repairReceipt.cwd, wt.root);
  assert.deepEqual(repairReceipt.worktree, { ...wt, owner: source.job });
  assert.equal(git(repairReceipt.cwd, 'rev-parse', 'HEAD'), sourceCommit);
  assert.deepEqual(fs.readdirSync(join(f.root, 'demo-wt')), [wt.root.split('/').at(-1)]);
  const repairStarts = f.commands().filter(({ args }) => args[0] === 'agent' && args[1] === 'start' && args[2] === `${repair.job}-primary`);
  assert.equal(repairStarts.length, 1);
  const readRepair = await f.call('hud_read', { job: repair.job, mode: 'full' });
  assert.deepEqual(readRepair.worktree, { ...wt, owner: source.job });
  assert.equal(readRepair.git_summary.ahead_commits, 1);
  assert.equal(readRepair.git_summary.dirty, false);
  assert.deepEqual(readRepair.git_summary.overlaps, []);


});

test('retry_of a failed continuation keeps the source worktree and falls back when dirty or removed', { timeout: 20000 }, async (t) => {
  const f = await legacyFixture(t), cwd = initRepo(f.root);
  fs.chmodSync(f.env.HUD_HOME, 0o700);
  const trust = join(f.env.HOME, '.grok', 'trusted_folders.toml');
  fs.appendFileSync(trust, `\n[folders.${JSON.stringify(cwd)}]\ntrusted = true\n`);
  writeCliRole(f, 'wt-retry-cli', 8);

  const source = await f.call('hud_create', {
    role: 'wt-retry-cli', cwd, isolation: 'worktree', package: 'Retry Slice',
    request_key: 'wt-retry-source', task: 'Synthetic initial work.',
  });
  await until(() => cliState(source.task_dir)?.state === 'idle_grace', t.signal);
  const sourceReceipt = JSON.parse(fs.readFileSync(join(source.task_dir, 'job.json'), 'utf8'));
  const wt = sourceReceipt.worktree;
  fs.writeFileSync(join(wt.root, 'work.txt'), 'source commit\n');
  git(wt.root, 'add', 'work.txt');
  git(wt.root, 'commit', '-qm', 'synthetic source work');
  const sourceCommit = git(wt.root, 'rev-parse', 'HEAD');

  await f.call('hud_read', { job: source.job });
  await until(() => cliState(source.task_dir)?.state === 'closed', t.signal);

  // Make the continuation dispatch fail so we can retry_of it.
  writeFixtureFile(join(f.env.HOME, 'fail-start-grok'), 'synthetic start failure');
  const failed = await f.call('hud_send', { job: source.job, message_key: 'fail-once', text: 'Synthetic continuation.' });
  assert.equal(failed.ok, false);
  assert.equal(failed.state, 'failed');
  fs.unlinkSync(join(f.env.HOME, 'fail-start-grok'));

  const retried = await f.call('hud_create', { retry_of: failed.job, request_key: 'retry-clean' });
  assert.notEqual(retried.ok, false, JSON.stringify(retried));
  const retriedReceipt = JSON.parse(fs.readFileSync(join(retried.task_dir, 'job.json'), 'utf8'));
  assert.equal(retriedReceipt.retry_of, failed.job);
  assert.equal(retriedReceipt.repair_of, source.job);
  assert.equal(retriedReceipt.cwd, wt.root);
  assert.deepEqual(retriedReceipt.worktree, { ...wt, owner: source.job });
  assert.equal(git(retriedReceipt.cwd, 'rev-parse', 'HEAD'), sourceCommit);
  assert.deepEqual(fs.readdirSync(join(f.root, 'demo-wt')), [wt.root.split('/').at(-1)]);

  // Simulate a pre-fix failed continuation receipt pointing at a different worktree; retry_of still picks the source's.
  const failedFile = join(failed.task_dir, 'job.json');
  const failedReceipt = JSON.parse(fs.readFileSync(failedFile, 'utf8'));
  writeFixtureFile(failedFile, JSON.stringify({
    ...failedReceipt,
    cwd: join(f.root, 'demo-wt', `retry-slice-${failed.job.slice(-6)}`),
    worktree: { ...wt, root: join(f.root, 'demo-wt', `retry-slice-${failed.job.slice(-6)}`), branch: `wt/retry-slice-${failed.job.slice(-6)}` },
  }));
  const retriedLegacy = await f.call('hud_create', { retry_of: failed.job, request_key: 'retry-legacy' });
  assert.notEqual(retriedLegacy.ok, false, JSON.stringify(retriedLegacy));
  const legacyReceipt = JSON.parse(fs.readFileSync(join(retriedLegacy.task_dir, 'job.json'), 'utf8'));
  assert.equal(legacyReceipt.cwd, wt.root);
  assert.deepEqual(legacyReceipt.worktree, { ...wt, owner: source.job });

  // Dirty source worktree falls back to a fresh worktree without touching the dirty one.
  fs.writeFileSync(join(wt.root, 'untracked.txt'), 'dirty\n');
  const dirtyRetry = await f.call('hud_create', { retry_of: failed.job, request_key: 'retry-dirty' });
  assert.notEqual(dirtyRetry.ok, false, JSON.stringify(dirtyRetry));
  const dirtyReceipt = JSON.parse(fs.readFileSync(join(dirtyRetry.task_dir, 'job.json'), 'utf8'));
  assert.notEqual(dirtyReceipt.cwd, wt.root);
  assert.equal(dirtyReceipt.worktree.owner, undefined);
  assert.equal(fs.readFileSync(join(wt.root, 'untracked.txt'), 'utf8'), 'dirty\n');

  // Removed source worktree also falls back to a fresh worktree.
  git(cwd, 'worktree', 'remove', '--force', wt.root);
  const removedRetry = await f.call('hud_create', { retry_of: failed.job, request_key: 'retry-removed' });
  assert.notEqual(removedRetry.ok, false, JSON.stringify(removedRetry));
  const removedReceipt = JSON.parse(fs.readFileSync(join(removedRetry.task_dir, 'job.json'), 'utf8'));
  assert.notEqual(removedReceipt.cwd, wt.root);
  assert.equal(removedReceipt.worktree.owner, undefined);
});
