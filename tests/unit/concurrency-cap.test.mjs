import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  cliState,
  configureFakeDecision,
  fakeDecisionServer,
  fixture,
  publishPiGrace,
  resultValue,
  sonicTask,
  taskCall,
  taskJob,
  taskRpc,
  until,
  workerFor,
} from '../helpers/thin-mcp-harness.mjs';
import { writeFixtureFile } from '../helpers/thin-mcp-files.mjs';
import { defaultSettings, loadSettings, saveSettings, settingsPatch } from '../../dist/settings.js';
import { collectWorkSummary } from '../../dist/collectors/work-summary-snapshot.js';
import {
  SETTING_ROWS,
  handleSettingsInput,
  renderSettingsPage,
  resetSettingsGroup,
  settingsDirty,
} from '../../dist/render/settings-page.js';
import { readThinJobRows, readThinJobs, formatJobChange } from '../../dist/collectors/thin-jobs.js';
import { projectWorkCard } from '../../dist/collectors/work-card.js';
import { workInspectorRows } from '../../dist/render/work-inspector.js';
import { renderMonitor, initialMonitorState } from '../../dist/render/monitor.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { setLanguage } from '../../dist/render/i18n.js';
import { stopJob } from '../../dist/cli/panel-pane.js';

function writeHudSettings(f, patch) {
  const file = f.env.HUD_SETTINGS_PATH;
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  writeFixtureFile(file, JSON.stringify({ ...current, ...patch }, null, 2) + '\n');
}

function writeStatus(dir, status) {
  writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify(status, null, 2) + '\n');
}

function selectImpPreset(f) {
  const roles = join(f.env.HUD_HOME, 'roles');
  fs.mkdirSync(roles, { recursive: true });
  fs.writeFileSync(join(roles, 'imp.json'), JSON.stringify({
    role: 'imp', instructions: 'implementer', can_continue: true, run: [{ harness: 'pi', model: 'synthetic/file-chain' }],
    active_preset: 'test-active', presets: [{ name: 'test-active', run: [{ harness: 'pi', model: 'synthetic/active' }] }],
  }));
}

test('worker limit defaults, validation, Settings edits and group reset preserve other owner entries', (t) => {
  const saved = { ...process.env };
  const dir = fs.mkdtempSync(join(process.env.HOME || '/tmp', 'hud-cap-settings-'));
  process.env.HUD_SETTINGS_PATH = join(dir, 'hud-settings.json');
  t.after(() => {
    process.env = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const defaults = defaultSettings();
  assert.deepEqual(defaults.roleCaps, {});
  assert.deepEqual(loadSettings().roleCaps, {});
  assert.deepEqual(defaults.pools, { gpt: 5, gemini: 5, claude: 5 });
  assert.equal(defaults.machineCap, 6);
  assert.equal(loadSettings().impOverflow, undefined);

  // Partial roleCaps keeps other defaults; invalid entries are ignored.
  fs.writeFileSync(process.env.HUD_SETTINGS_PATH, JSON.stringify({ roleCaps: { imp: 5, reviewer: 2 }, impOverflow: false }));
  assert.deepEqual(loadSettings().roleCaps, { imp: 5, reviewer: 2 });
  assert.equal(loadSettings().impOverflow, undefined);

  fs.writeFileSync(process.env.HUD_SETTINGS_PATH, JSON.stringify({ roleCaps: { imp: -1 }, pools: { gpt: -1 }, machineCap: 1.5, impOverflow: 'yes' }));
  assert.deepEqual(loadSettings().roleCaps, {});
  assert.deepEqual(loadSettings().pools, defaults.pools);
  assert.equal(loadSettings().machineCap, 6);
  assert.equal(loadSettings().impOverflow, undefined);

  const gptIdx = SETTING_ROWS.findIndex((r) => r.label === 'GPT pool');
  assert.deepEqual(SETTING_ROWS.filter(r => r.group === 'Workers').map(r => r.label), ['imp cap', 'Machine cap', 'GPT pool', 'Gemini pool', 'Claude pool']);

  const original = loadSettings();
  let state = { draft: original, original, selected: gptIdx, offset: 0, message: '' };
  assert.equal(settingsDirty(state), false);

  const frame1 = renderSettingsPage(state, 80, 48);
  const text1 = frame1.lines.map(stripAnsi).join('\n');
  assert.match(text1, /Workers/);
  assert.match(text1, /imp cap\s+unlimited/);
  assert.match(text1, /GPT pool\s+‹ 5 ›/);
  assert.doesNotMatch(text1, /general cap|imp→general overflow/);

  state = handleSettingsInput(state, { type: 'key', key: 'right' }, frame1).state;
  assert.equal(state.draft.pools.gpt, 6);
  assert.equal(settingsDirty(state), true);
  saveSettings({ pools: { gemini: 2, other: 7 }, poolModels: { 'fake/gpt-*': 'other' } });
  const merged = saveSettings(settingsPatch(original, state.draft));
  assert.deepEqual(merged.pools, { gpt: 6, gemini: 2, claude: 5, other: 7 });
  assert.deepEqual(merged.poolModels, { 'fake/gpt-*': 'other' });

  // Cycling back to original clears dirty state.
  state = handleSettingsInput(state, { type: 'key', key: 'left' }, renderSettingsPage(state, 80, 48)).state;
  assert.equal(state.draft.pools.gpt, 5);
  assert.equal(settingsDirty(state), false);

  // Reset Workers group restores defaults.
  const reset = resetSettingsGroup({ ...merged, machineCap: 9, roleCaps: { imp: 8, reviewer: 1 } }, 'Workers');
  assert.deepEqual(reset.roleCaps, { imp: 0, reviewer: 1 });
  assert.deepEqual(reset.pools, { ...defaults.pools, other: 7 });
  assert.equal(reset.machineCap, 6);
});

test('GPT jobs queue across roles and start oldest-first; Gemini and mapped accounts have independent slots', { timeout: 25000 }, async t => {
  const f = await fixture(t, { watcherTickMs: 200 });
  selectImpPreset(f);
  writeFixtureFile(join(f.env.HUD_HOME, 'roles', 'reviewer.json'), JSON.stringify({
    role: 'reviewer', instructions: 'reviewer', can_continue: true,
    run: [{ harness: 'pi', model: 'openai/gpt-fixture' }],
  }));
  writeHudSettings(f, { autoPrewalk: false, pools: { gpt: 2, account2: 1 }, poolModels: { 'example/gpt-*': 'account2' } });
  const create = (task, model, role = 'imp') => f.call('hud_create', { role, task, ...(model && { model }) });
  const first = await create('GPT one', 'openai/gpt-fixture');
  assert.equal(first.state, 'working');
  assert.equal((await create('GPT two', 'gpt-other')).state, 'working');
  const third = await create('GPT three', 'gpt-fixture');
  const fourth = await create('GPT four', null, 'reviewer');
  assert.equal(third.state, 'queued');
  assert.equal(fourth.state, 'queued', JSON.stringify(fourth));
  assert.match(fourth.reason, /pool gpt is full/);
  const reviewer = (await f.call('hud_roster', { detail: true })).roles.find(r => r.role === 'reviewer');
  assert.equal(reviewer.model, 'openai/gpt-fixture');
  assert.equal((await create('Gemini meanwhile', 'gemini-fixture')).state, 'working');
  assert.equal((await create('Second account', 'example/gpt-fixture')).state, 'working');
  assert.match((await create('Second account full', 'example/gpt-other')).reason, /pool account2 is full/);
  assert.match((await f.call('hud_read', { job: third.job })).reason, /pool gpt is full/);
  assert.match(workInspectorRows(workerFor(f, third.job), 80, Date.now()).map(r => stripAnsi(r.text)).join('\n'), /pool gpt is full/);
  assert.equal(collectWorkSummary(f.env.HUD_HOME).global.queued, 3);
  await publishPiGrace(t, first, null);
  await until(() => cliState(third.task_dir)?.state === 'working', t.signal);
  assert.equal(cliState(fourth.task_dir).state, 'queued');
});

test('pinned Pi provider and local model control subscription admission and the launched receipt', { timeout: 25000 }, async t => {
  const f = await fixture(t, { watcherTickMs: 200 });
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  const model = 'anthropic/claude-fixture';
  const pi = { harness: 'pi', pi_role: 'implementer' };
  const run = [{ ...pi, model: `OpenRouter/${model}` }];
  writeFixtureFile(join(f.env.HUD_HOME, 'roles', 'imp.json'), JSON.stringify({
    role: 'imp', can_continue: true, run, active_preset: 'configured', presets: [
      { name: 'configured', run }, { name: 'direct', run: [{ ...pi, model }] },
    ],
  }));
  writeHudSettings(f, { pools: { claude: 1, router: 1 }, poolModels: { [model]: 'claude', [`openrouter/${model}`]: 'router' }, impPlacement: 'fixed' });
  const create = (task, options) => f.call('hud_create', { role: 'imp', task, ...options });
  assert.equal((await create('Fill direct Claude pool.', { preset: 'direct' })).state, 'working');
  const first = await create('Fill OpenRouter separately.');
  assert.equal(first.state, 'working', JSON.stringify(first));
  writeHudSettings(f, { pools: { claude: 1, migrated: 1 }, poolModels: { [model]: 'claude', 'openrouter/anthropic/*': 'migrated' }, impPlacement: 'fixed' });
  const queued = await create('Wait for the OpenRouter slot.');
  assert.equal(queued.state, 'queued', JSON.stringify(queued));
  assert.match(queued.reason, /pool migrated is full/, 'occupancy is classified under the new policy too');
  assert.deepEqual(queued.attempts, []);
  await publishPiGrace(t, first, null);
  await until(() => cliState(queued.task_dir)?.state === 'working', t.signal);
  const receipt = JSON.parse(fs.readFileSync(join(queued.task_dir, 'job.json')));
  assert.deepEqual([receipt.model, receipt.place.model, receipt.place_key], [`OpenRouter/${model}`, `OpenRouter/${model}`, `pi:openrouter/${model}`]);
  assert.deepEqual(receipt.placement.identity, { kind: 'pi-qualified', providerKey: 'openrouter', localExact: model });
  assert.deepEqual([receipt.placement.poolMatchInput.model, receipt.placement.poolKey], [`OpenRouter/${model}`, 'migrated']);
  assert.match((await create('The glob also groups an exact-local variant.', { model: 'openrouter/anthropic/Claude-fixture' })).reason, /pool migrated is full/);
});

test('machine cap spans model families and unpooled workers; only the Sonic role cap blocks Sonic', { timeout: 25000 }, async t => {
  const f = await fixture(t, { watcherTickMs: 200 });
  selectImpPreset(f);
  sonicTask(f);
  writeHudSettings(f, { autoPrewalk: false, machineCap: 3, pools: { gpt: 1 }, roleCaps: { sonic: 1 } });
  const create = (role, model, task = model) => f.call('hud_create', { role, task, model });
  for (const model of ['gpt-fixture', 'gemini-fixture', 'anthropic/fixture'])
    assert.equal((await create('imp', model)).state, 'working');
  const deferred = await create('imp', 'deepseek-fixture');
  assert.equal(deferred.state, 'queued');
  assert.match(deferred.reason, /Machine worker cap/);
  assert.equal((await create('sonic', 'gpt-fixture', 'First Sonic')).state, 'working');
  const sonic = await create('sonic', 'gpt-fixture', 'Second Sonic');
  assert.equal(sonic.state, 'queued');
  assert.match(sonic.reason, /Role sonic is at capacity/);
});

test('Imp Even skips a full preset; fixed and named presets queue without place fallback', { timeout: 25000 }, async t => {
  const f = await fixture(t, { watcherTickMs: 200 });
  const pi = model => ({ harness: 'pi', pi_role: 'implementer', model });
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  writeFixtureFile(join(f.env.HUD_HOME, 'roles', 'imp.json'), JSON.stringify({
    role: 'imp', can_continue: true, active_preset: 'gpt', run: [pi('openai/gpt-fixture')], presets: [
      { name: 'gpt', run: [pi('openai/gpt-fixture'), pi('synthetic/fallback')] },
      { name: 'gemini', run: [pi('gemini-fixture')] },
      { name: 'quota-first', run: [pi('gemini-quota'), pi('openai/gpt-fixture'), pi('synthetic/fallback')] },
    ],
  }));
  const create = (task, opts = {}) => f.call('hud_create', { role: 'imp', task, ...opts });
  writeHudSettings(f, { autoPrewalk: false, pools: { gpt: 1 }, impPlacement: 'fixed' });
  assert.equal((await create('Fill GPT')).state, 'working');
  const fixed = await create('Fixed waits');
  assert.equal(fixed.state, 'queued');
  assert.match(fixed.reason, /pool gpt is full/);
  assert.deepEqual(fixed.attempts, []);
  writeHudSettings(f, { impPlacement: 'even', impEvenPool: ['gpt', 'gemini'] });
  const even = await create('Even balances');
  assert.equal(even.state, 'working');
  assert.equal(even.route.preset, 'gemini');
  assert.match(even.route.fallback, /pool gpt is full/);
  const named = await create('Named waits', { preset: 'gpt' });
  assert.equal(named.state, 'queued');
  assert.equal(named.route.preset, 'gpt');
  assert.match(named.reason, /pool gpt is full/);

  // A real pre-input quota refusal may advance to GPT, but not past its full pool.
  writeFixtureFile(join(f.env.HOME, 'quota-pi-model'), 'gemini-quota');
  const deferred = await create('Startup fallback waits', { preset: 'quota-first' });
  assert.equal(deferred.state, 'queued');
  assert.match(deferred.reason, /pool gpt is full/);
  assert.equal(deferred.attempts.length, 1);
  assert.match(deferred.attempts[0].reason, /HTTP 429/);
});

test('Imp queues at cap even with legacy overflow settings and role definition', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  selectImpPreset(f);
  writeHudSettings(f, { roleCaps: { imp: 3, general: 1 }, impOverflow: true });
  fs.writeFileSync(join(f.env.HUD_HOME, 'roles', 'general.json'), JSON.stringify({ role: 'general', can_continue: true, run: [{ harness: 'pi', pi_role: 'general' }] }));
  for (let i = 1; i <= 3; i++) {
    const job = await f.call('hud_create', { role: 'imp', task: `Synthetic imp ${i}.`, request_key: `imp-${i}` });
    assert.equal(job.role, 'imp');
    assert.equal(job.state, 'working');

  }

  const q1 = await f.call('hud_create', { role: 'imp', task: '# Queued task one\n\nWait for a slot.', request_key: 'q-1', package: 'cap-pkg' });
  assert.equal(q1.role, 'imp');
  assert.equal(q1.state, 'queued');
  assert.equal(q1.display_state, 'queued');
  assert.equal(q1.queued, true);
  assert.equal(q1.queue_position, 1);
  assert.equal(q1.agent, null);
  assert.match(fs.readFileSync(join(q1.task_dir, 'brief.md'), 'utf8'), /# Queued task one/);

  const q2 = await f.call('hud_create', { role: 'imp', task: '# Queued task two\n\nSecond in line.', request_key: 'q-2' });
  assert.equal(q2.state, 'queued');
  assert.equal(q2.queued, true);
  assert.equal(q2.queue_position, 2);

  // Notice formatting includes queued and position.
  const rows = readThinJobRows(f.env.HUD_HOME, { pane: 'w4E:p1' });
  const r1 = rows.find((r) => r.job === q1.job);
  const r2 = rows.find((r) => r.job === q2.job);
  assert.equal(r1.queue_position, 1);
  assert.equal(r2.queue_position, 2);
  assert.match(formatJobChange(r1), /queued \(#1\)/);
  assert.match(formatJobChange(r2), /queued \(#2\)/);

  // Other roles (e.g. reviewer, sonic) remain uncapped.
  const rev = await f.call('hud_create', { role: 'reviewer', task: 'Synthetic review.', request_key: 'rev-1' });
  assert.equal(rev.role, 'reviewer');
  assert.equal(rev.state, 'working');

  // hud_read lists queued jobs and returns queue_position.
  const listed = await f.call('hud_read');
  assert.equal(listed.jobs.find((j) => j.job === q1.job)?.state, 'queued');
  assert.equal(listed.jobs.find((j) => j.job === q1.job)?.queue_position, 1);
  const readQ1 = await f.call('hud_read', { job: q1.job });
  assert.equal(readQ1.state, 'queued');
  assert.equal(readQ1.queue_position, 1);

  // hud_close removes a queued job and shifts remaining positions.
  const closed = await f.call('hud_close', { job: q1.job });
  assert.equal(closed.exit_code, 0);
  assert.equal(closed.removed, true);
  assert.match(closed.last_line, /never started \(no worker\)/);
  assert.equal(fs.existsSync(q1.task_dir), false);
  assert.equal((await f.call('hud_read', { job: q1.job })).code, 'job_not_found');
  assert.equal((await f.call('hud_read', { job: q2.job })).queue_position, 1);
});

test('batch close cancels only unclaimed queued work, by package/preset or explicit IDs', async t => {
  const f = await fixture(t), jobsDir = join(f.env.HUD_HOME, 'jobs');
  let serial = 0;
  const seed = (state = 'queued', patch = {}) => {
    const job = `j${(++serial).toString(16).padStart(16, '0')}`, dir = join(jobsDir, job);
    fs.mkdirSync(dir, { recursive: true });
    writeFixtureFile(join(dir, 'job.json'), JSON.stringify({ job, role: 'sonic', headless: true, package: 'demo',
      created_at: '2026-01-01T00:00:00.000Z', caller_pane: f.env.HERDR_PANE_ID, cwd: f.root, preset: 'one', ...patch }));
    writeStatus(dir, { state });
    return job;
  };
  const bulk = Array.from({ length: 39 }, () => seed('queued', { package: 'bulk' }));
  const all = await f.call('hud_close', { package: 'bulk', state: 'queued' });
  assert.deepEqual(all.counts, { cancelled: 39, skipped: 0, errors: 0 });
  assert.deepEqual(new Set(all.jobs.map(j => j.job)), new Set(bulk));
  for (const id of bulk) assert.equal(fs.existsSync(join(jobsDir, id)), false);
  const queued = seed(), routed = seed('queued', { preset: undefined, route: { preset: 'one' } });
  const working = seed('working'), claimed = seed(), otherPreset = seed('queued', { preset: 'two' });
  const otherProject = seed('queued', { project_root: join(f.root, 'elsewhere') });
  const otherOwner = seed('queued', { caller_pane: 'w2:p2' }), otherPackage = seed('queued', { package: 'other' });
  const session = seed();
  fs.writeFileSync(join(jobsDir, session, 'SESSION.txt'), 'LEFT=demo:p1\n');
  fs.writeFileSync(join(jobsDir, claimed, '.queue-start'), '123\n'); // Watcher won the claim; STATUS still says queued.
  for (const args of [{ job: working, jobs: [queued] }, { package: 'demo' }, { package: 'demo', state: 'working' }]) {
    const { result } = await f.rpc('tools/call', { name: 'hud_close', arguments: args });
    assert.ok(result.isError);
  }
  const batch = await f.call('hud_close', { package: 'demo', state: 'queued', preset: 'one' });
  assert.deepEqual(batch.counts, { cancelled: 2, skipped: 3, errors: 0 });
  assert.deepEqual(Object.fromEntries(batch.jobs.map(j => [j.job, j.result])), {
    [queued]: 'cancelled', [routed]: 'cancelled', [working]: 'skipped', [claimed]: 'skipped', [session]: 'skipped',
  });
  assert.match(batch.message, /never started.*no worker/);
  const missing = 'jffffffffffffffff';
  const list = await f.call('hud_close', { jobs: [otherPreset, working, missing, otherPackage] });
  assert.deepEqual(list.counts, { cancelled: 2, skipped: 1, errors: 1 });
  assert.deepEqual(list.jobs.map(j => [j.job, j.result]), [[otherPreset, 'cancelled'], [working, 'skipped'], [missing, 'error'], [otherPackage, 'cancelled']]);
  assert.equal(list.jobs[2].code, 'job_not_found');
  for (const id of [queued, routed, otherPreset, otherPackage]) assert.equal(fs.existsSync(join(jobsDir, id)), false);
  for (const id of [working, claimed, session, otherProject, otherOwner]) assert.equal(fs.existsSync(join(jobsDir, id)), true);
  assert.equal(cliState(join(jobsDir, working)).state, 'working');
});

test('main-session sonic jobs queue at the cap and start headless in order', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { watcherTickMs: 200 });
  sonicTask(f); // Hold each fake pi until its release file appears.
  const decision = await fakeDecisionServer(t, () => ({ answers: [{ name: 'sonic_thinking', type: 'choice', choice: 'low',
    confidence: 0.9, probabilities: [{ value: 'low', probability: 0.9 }, { value: 'high', probability: 0.1 }] }] }));
  configureFakeDecision(f, decision.baseUrl);
  writeHudSettings(f, { roleCaps: { sonic: 2 }, sonicAutoThinking: true });
  const create = task => f.call('hud_create', { role: 'sonic', task });
  const first = await create('First query.');
  const second = await create('Second query.');
  for (const running of [first, second]) {
    assert.equal(running.state, 'working');
    assert.equal(running.mode, 'headless');
  }
  const third = await create('Third query.');
  const fourth = await create('Fourth query.');
  assert.equal(third.queued, true);
  assert.equal(third.queue_position, 1);
  assert.equal(third.mode, 'headless');
  assert.deepEqual(third.attempts, []);
  assert.equal(fourth.queue_position, 2);
  assert.equal(decision.requests.length, 2, 'queued jobs defer thinking selection until launch');

  fs.writeFileSync(join(first.task_dir, 'release-sonic'), '');
  await until(() => cliState(third.task_dir)?.state === 'working', t.signal);
  assert.equal(cliState(fourth.task_dir).state, 'queued');
  const status = cliState(third.task_dir);
  assert.equal(status.slot, 'sonic');
  assert.deepEqual(status.sonic_limits, cliState(second.task_dir).sonic_limits);
  assert.ok(status.sonic_limits.max_s > 0);
  const receipt = JSON.parse(fs.readFileSync(join(third.task_dir, 'job.json')));
  assert.equal(decision.requests.length, 3);
  assert.equal(receipt.thinking_source, 'decision');
  assert.equal(receipt.thinking, 'low');
  assert.equal(receipt.headless, true);
  assert.equal(receipt.resume_s, undefined, 'headless sonic has no native resume window');
  assert.equal(fs.existsSync(join(third.task_dir, 'SESSION.txt')), false);
});

test('queued imp starts automatically when a working imp settles, picking the first available place at start time', { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  writeHudSettings(f, { roleCaps: { imp: 3 } });

  // Give imp two pi places so we can exhaust place 0 while queued and verify start-time selection.
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  fs.writeFileSync(
    join(f.env.HUD_HOME, 'roles', 'imp.json'),
    JSON.stringify({
      role: 'imp',
      instructions: 'implementer',
      can_continue: true,
      resume_s: 900,
      run: [
        { harness: 'pi', pi_role: 'implementer', model: 'synthetic/first', thinking: 'low' },
        { harness: 'pi', pi_role: 'implementer', model: 'synthetic/second', thinking: 'low' },
      ],
    })
  );

  const working = [];
  for (let i = 1; i <= 3; i++) {
    const j = await f.call('hud_create', { role: 'imp', task: `Working imp ${i}.`, request_key: `w-${i}` });
    assert.equal(j.state, 'working');
    working.push(j);
  }

  // Fourth and fifth imp queue.
  const objectives = join(f.root, '.hud/objectives.md'), issues = join(f.root, '.scratch/sample/issues');
  fs.mkdirSync(join(f.root, '.hud'));
  fs.mkdirSync(issues, { recursive: true });
  fs.writeFileSync(objectives, '## delivery: Original title\n**State:** active\n');
  fs.writeFileSync(join(issues, '01-sample.md'), '# 01: Sample\n\n**Status:** ready-for-agent · **Objective:** delivery\n');
  const q1 = await f.call('hud_create', { role: 'imp', task: 'Oldest queued imp.', request_key: 'q-oldest', ticket: 'sample/01' });
  const readQ1Receipt = () => JSON.parse(fs.readFileSync(join(q1.task_dir, 'job.json'), 'utf8'));
  const objective = { id: 'delivery', title: 'Original title' };
  assert.deepEqual(readQ1Receipt().objective, objective);
  fs.writeFileSync(objectives, '## delivery: Renamed title\n**State:** active\n');
  const q2 = await f.call('hud_create', { role: 'imp', task: 'Second queued imp.', request_key: 'q-second' });
  assert.equal(q1.state, 'queued');
  assert.equal(q1.queue_position, 1);
  assert.equal(q2.state, 'queued');
  assert.equal(q2.queue_position, 2);

  // Mark place 0 exhausted while q1 is queued.
  const firstReceipt = JSON.parse(fs.readFileSync(join(working[0].task_dir, 'job.json'), 'utf8'));
  writeFixtureFile(
    join(f.env.HUD_HOME, 'exhausted.json'),
    JSON.stringify({
      version: 1,
      places: {
        [firstReceipt.place_key]: {
          until: new Date(Date.now() + 3600_000).toISOString(),
          reason: 'quota',
          marked_at: new Date().toISOString(),
        },
      },
    })
  );

  // Settle working[0] to idle_grace (not a working state). Watcher must start q1 automatically on place 1!
  await publishPiGrace(t, working[0], null);
  await until(() => cliState(q1.task_dir)?.state === 'working' && readQ1Receipt().dispatch_exit_code === 0, 30000);

  const startedReceipt = readQ1Receipt();
  assert.deepEqual(startedReceipt.objective, objective);
  assert.equal(startedReceipt.model, 'synthetic/second', 'started on first available place at start time');
  assert.equal(startedReceipt.resume_s, 900, 'queued workers inherit the selected role’s resume window');
  assert.equal((await f.call('hud_read', { job: q2.job })).state, 'queued');
  assert.equal((await f.call('hud_read', { job: q2.job })).queue_position, 1);
});

test('raising a cap in Settings starts queued jobs at once', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  selectImpPreset(f);
  writeHudSettings(f, { roleCaps: { imp: 1 } });

  const w1 = await f.call('hud_create', { role: 'imp', task: 'First imp.', request_key: 'cap-w1' });
  assert.equal(w1.state, 'working');

  const q1 = await f.call('hud_create', { role: 'imp', task: 'Queued 1.', request_key: 'cap-q1' });
  const q2 = await f.call('hud_create', { role: 'imp', task: 'Queued 2.', request_key: 'cap-q2' });
  const q3 = await f.call('hud_create', { role: 'imp', task: 'Queued 3.', request_key: 'cap-q3' });
  assert.equal(q1.queue_position, 1);
  assert.equal(q2.queue_position, 2);
  assert.equal(q3.queue_position, 3);

  // Raise imp cap from 1 to 2: q1 starts at once, q2 and q3 stay queued.
  writeHudSettings(f, { roleCaps: { imp: 2 } });
  await until(() => cliState(q1.task_dir)?.state === 'working', 10000);
  assert.equal(cliState(q2.task_dir)?.state, 'queued');
  assert.equal(cliState(q3.task_dir)?.state, 'queued');
});

test('batch hud_create queues every item past the cap in input order', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  writeHudSettings(f, { roleCaps: { imp: 2 } });

  const res = await f.call('hud_create', {
    jobs: [
      { role: 'imp', task: 'Batch 1.', request_key: 'batch-1' },
      { role: 'imp', task: 'Batch 2.', request_key: 'batch-2' },
      { role: 'imp', task: 'Batch 3.', request_key: 'batch-3' },
      { role: 'imp', task: 'Batch 4.', request_key: 'batch-4' },
      { role: 'imp', task: 'Batch 5.', request_key: 'batch-5' },
    ],
  });

  assert.equal(res.jobs.length, 5);
  assert.equal(res.jobs[0].role, 'imp');
  assert.equal(res.jobs[0].state, 'working');
  assert.equal(res.jobs[1].role, 'imp');
  assert.equal(res.jobs[1].state, 'working');
  for (const [index, job] of res.jobs.slice(2).entries()) {
    assert.equal(job.role, 'imp');
    assert.equal(job.state, 'queued');
    assert.equal(job.queue_position, index + 1);
  }
});

test('sonic children and non-working jobs are excluded from caps; panel shows queued jobs with position in EN and ZH', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  writeHudSettings(f, { roleCaps: { imp: 1 } });

  // Pre-seed a done imp, a closed imp, and a sonic child with parent_job — none count toward the cap.
  for (const [id, role, state, extra] of [
    ['j00000000000000a1', 'imp', 'done', {}],
    ['j00000000000000a2', 'imp', 'closed', {}],
    ['j00000000000000a3', 'imp', 'working', { parent_job: 'j00000000000000a1' }],
  ]) {
    const dir = join(f.env.HUD_HOME, 'jobs', id);
    fs.mkdirSync(dir, { recursive: true });
    writeFixtureFile(join(dir, 'job.json'), JSON.stringify({
      job: id, role, herdr_pane: 'w4E:p1', cwd: f.root, created_at: '2026-11-22T10:00:00.000Z', ...extra,
    }));
    writeStatus(dir, { state });
  }

  const w1 = await f.call('hud_create', { role: 'imp', task: '# Active work\n\nRunning now.', request_key: 'p-w1', package: 'pkg-active' });
  assert.equal(w1.state, 'working', 'settled and child jobs do not block the first working imp');

  const q1 = await f.call('hud_create', { role: 'imp', task: '# Queued work\n\nWaiting for slot.', request_key: 'p-q1', package: 'pkg-queued' });
  assert.equal(q1.state, 'queued');
  assert.equal(q1.queue_position, 1);

  const worker = workerFor(f, q1.job);
  assert.ok(worker);
  assert.equal(worker.state, 'queued');
  assert.equal(worker.queuePosition, 1);
  assert.equal(worker.settledAt, null);

  // Even 60 minutes later the job is still queued, never stalled.
  const later = Date.now() + 60 * 60_000;
  const card = projectWorkCard(worker, later, 10);
  assert.equal(card.state, 'queued');

  const lanes = readThinJobs(f.env.HUD_HOME, { project: null, pane: 'w4E:p1' });
  const board = {
    revision: '1',
    lanes,
    workers: lanes.flatMap((l) => l.workers),
    decisions: [],
    coverage: { incomplete: false, diagnostics: [], workspace: f.root },
  };

  for (const [lang, expectedText] of [['en', 'queued #1'], ['zh', '排队 #1']]) {
    const prev = setLanguage(lang);
    try {
      for (const width of [40, 80]) {
        const state = { ...initialMonitorState(), subpage: { kind: 'jobs', scroll: 0 } };
        const frame = renderMonitor({ workboard: board, state, width, height: 30, nowMs: later });
        for (const line of frame.lines) assert.equal(visualLength(line), width);
        const rows = frame.workboard.rows.filter((row) => frame.workboard.targets.get(row.item)?.workerId === worker.id);
        assert.equal(rows.length, 1);
        assert.match(stripAnsi(rows[0].text), /Queued work/);
      }
      assert.ok(workInspectorRows(worker, 56, later).map(r => stripAnsi(r.text)).join('\n').includes(expectedText));
    } finally {
      setLanguage(prev);
    }
  }

  // Panel stopJob removes a queued job cleanly.
  const stopped = await stopJob(q1.task_dir, f.env);
  assert.equal(stopped.ok, true);
  assert.equal(fs.existsSync(q1.task_dir), false);
});

test('MCP task client tracks a queued job from queued (#1) through watcher start to completion', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  writeHudSettings(f, { roleCaps: { imp: 1 } });
  const rpc = taskRpc(f.rpc);
  await rpc('server/discover');

  const t1 = await taskCall(rpc, 'hud_create', { role: 'imp', task: 'First task job.', request_key: 'task-1' });
  const j1 = taskJob(f, t1);

  const t2 = await taskCall(rpc, 'hud_create', { role: 'imp', task: 'Second task job.', request_key: 'task-2' });
  const j2 = taskJob(f, t2);
  assert.match(t2.statusMessage, /queued \(#1\)/);

  // Settle j1 so watcher starts j2.
  await publishPiGrace(t, j1, null);
  await until(() => cliState(j2.task_dir)?.state === 'working', 10000);

  // Settle j2 with report -> MCP task completes cleanly.
  await publishPiGrace(t, j2, null);
  const done = await rpc('tasks/get', { taskId: t2.taskId });
  assert.equal(done.status, 'completed');
  assert.match(done.result.content[0].text, /Synthetic settled pi report/);
});
