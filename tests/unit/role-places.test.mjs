import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { BILLING_EXHAUSTED_TTL_MS, EXHAUSTED_TTL_MS, isBillingFailure, isQuotaFailure, parseQuotaResetMs } from '../../dist/roles/exhausted.js';
import { clearExhausted, decodeJobPlacement, markExhausted, placementIntent, placeKey, plan, projectAttempt, readExhausted, readRoster, roleRegistry } from '../../dist/roles/roster.js';
import { piWorkerArgv } from '../../dist/mcp/dispatch/pi-worker-argv.js';
import { readContract } from '../../dist/harness/pi/worker/contract.js';
import { matchesPiModel } from '../../dist/models/pi-identity.js';
import { poolLimit } from '../../dist/roles/concurrency.js';
import { setHarnessDisabled } from '../../dist/roles/harness-switches.js';
import { ProjectCollector } from '../../dist/collectors/project-board.js';
import { handleMonitorInput, renderMonitor } from '../../dist/render/monitor.js';
import { finishChain } from '../../dist/render/chain-input.js';
import { pickView } from '../../dist/render/model-input.js';
import { controlFacts, editDraftField, editPlaces, editPreset, previewDraft } from '../../dist/roles/role-control.js';
import { createPanelActions } from '../../dist/panel/actions.js';
import { WorkbenchInputDecoder } from '../../dist/utils/workbench-input.js';
import { chainOverlay, plain, onControl, TREE } from '../fixtures/project-page.mjs';
import { enableOptionalRoles, rolePlacesFixture as fixture, until } from '../helpers/thin-mcp-harness.mjs';
const bundled = resolve('packages/hud-mcp');

test('empty draft cancel writes nothing; a reordered two-place draft is the chain used by roster and create', { timeout: 15000 }, async (t) => {
  const f = await fixture(t), home = f.env.HUD_HOME, file = join(home, 'roles/owner-imp.json');
  const put = (path, json) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, JSON.stringify(json)); };
  const pi = { harness: 'pi', model: 'xai/grok-4.7', thinking: 'high' };
  const cli = { harness: 'cli', agent: 'agy', model: 'gemini-4-hydrogen-high' };
  const saved = { role: 'imp', instructions: 'implementer', can_continue: true, run: [{ harness: 'pi', model: 'synthetic/file-chain' }],
    active_preset: 'daily', presets: [{ name: 'daily', run: [pi, cli] }], unknown: { keep: true } };
  put(file, saved);
  const now = Date.now();
  put(join(home, 'display/model-lists.json'), { version: 1, fetchedAt: now, pi: [pi.model] });
  setHarnessDisabled(home, 'cli:grok', true);
  const before = fs.readFileSync(file), inode = fs.statSync(file).ino;
  const collector = new ProjectCollector(f.root, home, f.env, f.env.HOME), data = await collector.collect('control', {}, now);
  const decoder = new WorkbenchInputDecoder('workboard');
  let state = onControl({ cursor: 'project:role:imp' }, { prefs: { panelLayout: 'split' } });
  const frame = () => renderMonitor({ state, tree: TREE, project: data, projectName: 'harbor-api', width: 40, height: 28, nowMs: now });
  const keys = (raw) => {
    for (const input of [...decoder.push(Buffer.from(raw)), ...decoder.flushEscape()]) {
      const view = frame(), out = handleMonitorInput(view.state, input, { frame: view, tree: TREE, nowMs: now });
      state = out.state;
      if (out.action?.type === 'preset-edit') {
        assert.equal(out.action.op, 'draft');
        assert.equal('run' in out.action, false);
        assert.ok(out.action.slots.every(slot => !('harness' in slot)));
        const done = editPreset(home, f.root, f.env, out.action);
        assert.equal(done.ok, true, JSON.stringify(done));
        state = finishChain(state);
        collector.refreshRoles(data, now);
      } else assert.equal(out.action, undefined);
    }
  };
  keys('Icancelled\r');
  assert.match(plain(frame()).join('\n'), /Not saved · needs a place to save/);
  keys('\x1b');
  assert.match(plain(frame()).join('\n'), /Discard edits\?/);
  keys('\r');
  assert.equal(state.overlay, undefined);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.statSync(file).ino, inode);

  const DOWN = '\x1b[B', END = '\x1b[F';
  keys('Inightly\ri\rgrok\r');
  assert.match(plain(frame()).join('\n'), /Off targets cannot be selected/);
  assert.equal(state.overlay.mode.place, undefined);
  keys('\x1b');
  keys(`\rpi\r${DOWN}\r${pi.model}\r${DOWN}\rhigh\r${END}\r`);
  keys(`i\ragy\r${DOWN}\rhydrogen\r${END}\r`);
  assert.deepEqual(state.overlay.draft.run.map((p) => p.fact.harness), ['pi', 'cli']);
  keys('K');
  assert.match(plain(frame()).join('\n'), /saved +\[daily\] → pi\/xai\ndraft +agy \(unsaved\)/);
  assert.deepEqual(fs.readFileSync(file), before, 'no write before the whole draft is saved');
  assert.deepEqual(f.commands(), [], 'typing and Save preparation launch nothing');
  keys('s');
  assert.equal(state.overlay, undefined);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(disk, { ...saved, active_preset: 'nightly', presets: [saved.presets[0], { name: 'nightly', run: [cli, { ...pi, pi_role: 'implementer', split: false }] }] });
  assert.deepEqual(fs.readdirSync(join(home, 'roles')), ['owner-imp.json']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.notEqual(fs.statSync(file).ino, inode);
  const roster = async () => (await f.call('hud_roster', { detail: true })).roles.find((r) => r.role === 'imp');
  const create = (request_key) => f.call('hud_create', { role: 'imp', request_key, task: 'Synthetic draft order check.' });
  const role = await roster();
  assert.deepEqual([role.preset, role.run.map((p) => p.harness), role.runs_on.agent], ['nightly', ['cli', 'pi'], 'agy']);
  const first = await create('draft-order-cli');
  assert.equal(JSON.parse(fs.readFileSync(join(first.task_dir, 'job.json'), 'utf8')).place.agent, 'agy');
  markExhausted(home, placeKey(cli), 'HTTP 429', Date.now());
  const fallback = await create('draft-order-pi');
  assert.equal(JSON.parse(fs.readFileSync(join(fallback.task_dir, 'job.json'), 'utf8')).place_key, 'pi:xai/grok-4.7');
  assert.equal((await roster()).runs_on.harness, 'pi');
});

test('machine switches: panel, roster and create use the same daily chain, without editing it', { timeout: 15000 }, async (t) => {
  const f = await fixture(t), home = f.env.HUD_HOME;
  const roleFile = join(home, 'roles', 'imp.json'), switches = join(home, 'harnesses.json'), jobs = join(home, 'jobs');
  const run = [{ harness: 'pi', model: 'xai/grok-4.7', lens: false, pi_args: ['--synthetic-flag'] },
    { harness: 'cli', agent: 'agy', model: 'gemini-4-hydrogen-high' }];
  const roleBytes = JSON.stringify({ role: 'imp', instructions: 'implementer', can_continue: true,
    run: [{ harness: 'pi', model: 'synthetic/file-chain' }], active_preset: 'daily', presets: [{ name: 'daily', run }] }, null, 2) + '\n';
  fs.mkdirSync(join(home, 'roles'));
  fs.writeFileSync(roleFile, roleBytes);
  fs.mkdirSync(join(home, 'display'), { recursive: true });
  fs.writeFileSync(join(home, 'display', 'model-lists.json'), JSON.stringify({ version: 1, fetchedAt: Date.now(), pi: [run[0].model] }));
  const other = { grok: { state_trust: 'advisory' }, catalog: { pi: { include: {} } }, unknown: { keep: true } };
  fs.writeFileSync(switches, JSON.stringify(other), { mode: 0o644 });
  const roster = async (detail = true) => (await f.call('hud_roster', { detail })).roles.find((r) => r.role === 'imp');
  const create = (key, extras) => f.call('hud_create', { role: 'imp', request_key: key, task: 'Synthetic task.', ...extras });
  assert.equal((await roster()).places[0].state, 'active');
  const inode = fs.statSync(switches).ino;
  setHarnessDisabled(home, 'cli:grok', true);
  const firstWrite = fs.statSync(switches).ino;
  assert.notEqual(firstWrite, inode);
  assert.equal((await roster()).places[0].state, 'active', 'CLI Grok is not the xai provider');
  setHarnessDisabled(home, 'pi:xai', true);
  // Compare adjacent replacements; after two renames the original inode can have been reused.
  assert.notEqual(fs.statSync(switches).ino, firstWrite);
  assert.equal(fs.statSync(switches).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(switches, 'utf8')), { ...other, disabled: ['cli:grok', 'pi:xai'] });
  const assigned = await roster();
  assert.equal(assigned.preset, 'daily');
  assert.equal(assigned.runs_on.agent, 'agy');
  assert.deepEqual(assigned.places.map((p) => [p.state, p.off_by ?? null]), [['off', 'pi:xai'], ['active', null]]);
  assert.equal((await roster(false)).places[0].off_by, 'pi:xai');
  const snapshot = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, Date.now());
  const role = snapshot.roles.find((r) => r.role === 'imp');
  assert.deepEqual(role.places.map((p) => p.state), assigned.places.map((p) => p.state));
  const state = onControl({ cursor: 'project:role:imp' }, { prefs: { panelLayout: 'split' } });
  const draw = state => renderMonitor({ state, tree: TREE, project: snapshot, projectName: 'harbor-api', width: 40, height: 38 });
  const view = draw(state);
  const panel = plain(draw(handleMonitorInput(view.state, { type: 'key', key: 'enter' }, { frame: view }).state));
  assert.match(panel.join('\n'), /imp \[daily\] → agy/);
  assert.match(panel.join('\n'), /1 ⊘ pi\/xai +\[grok-4.7 ▾\][\s\S]*Switched off/);
  for (const [key, options] of [['on-off', { on: 'pi' }], ['model-off', { model: 'xai/other' }],
    ['preset-model-off', { preset: 'daily', model: 'xai/other' }], ['cli-off', { on: 'grok' }]]) {
    const res = await create(key, options);
    assert.equal(res.code, 'no_available_place');
    assert.equal(res.places[0].state, 'off');
    assert.ok(!fs.existsSync(jobs) || fs.readdirSync(jobs).length === 0, 'no job created for a refused override');
  }
  assert.deepEqual(f.commands().filter(({ command, args }) =>
    !(command === 'herdr' && args[0] === 'pane' && args[1] === 'get' && args[2] === f.env.HERDR_PANE_ID)),
  [], 'roster and refusals only look up the caller; no launch or discovery');
  const fallback = await create('daily');
  assert.equal(JSON.parse(fs.readFileSync(join(fallback.task_dir, 'job.json'), 'utf8')).place.agent, 'agy');
  const enabledOverride = await create('model-on', { model: 'other/new-model' });
  const job = JSON.parse(fs.readFileSync(join(enabledOverride.task_dir, 'job.json'), 'utf8'));
  assert.equal(job.place_key, 'pi:other/new-model');
  assert.equal(job.lens, false);
  assert.ok(f.commands().some(({ command, args }) => command === 'herdr' && args[0] === 'agent' && args[1] === 'start' && args.includes('--synthetic-flag')));
  const key = placeKey(assigned.run[0]);
  markExhausted(home, key, 'quota exceeded');
  const both = await roster();
  assert.equal(both.places[0].state, 'off');
  assert.equal(both.exhausted[0].key, key);
  const quotaFile = join(home, 'exhausted.json'), quotaBytes = fs.readFileSync(quotaFile);
  setHarnessDisabled(home, 'pi', true);
  setHarnessDisabled(home, 'pi', false);
  assert.deepEqual(JSON.parse(fs.readFileSync(switches, 'utf8')).disabled, ['cli:grok', 'pi:xai']);
  setHarnessDisabled(home, 'pi:xai', false);
  assert.deepEqual(fs.readFileSync(quotaFile), quotaBytes);
  assert.equal((await roster()).places[0].state, 'exhausted');
  assert.equal((await create('on-quota', { on: 'pi' })).code, 'no_available_place');
  clearExhausted(home, key);
  assert.equal((await roster()).places[0].state, 'active');
  const restored = await create('restored');
  assert.equal(JSON.parse(fs.readFileSync(join(restored.task_dir, 'job.json'), 'utf8')).place_key, key);
  assert.equal(fs.readFileSync(roleFile, 'utf8'), roleBytes);
});

test('provider flags refuse only their places, without falling through to bundled definitions', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, file = join(home, 'roles', 'imp.json');
  const pi = (model) => ({ harness: 'pi', model });
  const refused = { harness: 'pi', pi_role: 'general', pi_args: ['--Provider=fixture'] };
  const hint = '--provider is not supported in pi_args; write model: "<provider>/<model>"';
  const ownerModels = ['openai/gpt-6.2-sol', 'ds/qwen3.8-flash', 'colab-dspine/Qwen/Qwen3.8-27B-FP8'];
  const saved = { role: 'imp', instructions: 'implementer', can_continue: true, run: [refused, ...ownerModels.map(pi)],
    presets: [{ name: 'default', run: [refused] }, { name: 'nested', run: [refused, pi(ownerModels[2])] }] };
  fs.mkdirSync(join(home, 'roles'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(saved));
  const roster = () => f.call('hud_roster', { detail: true });
  const imp = result => result.roles.find(r => r.role === 'imp');
  const initial = await roster();
  assert.deepEqual(initial.invalid, [{ path: file, reason: hint }]);
  assert.deepEqual(imp(initial).places.map(p => p.model.value), ownerModels);
  assert.equal(imp(initial).source_file, file);
  const now = Date.now();
  const data = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  assert.ok(data.control.some(row => row.label === 'invalid' && row.path === file && row.value === hint));
  const fact = data.roles.find(r => r.role === 'imp');
  assert.equal(fact.editor, undefined);
  assert.deepEqual(fact.refused.map(p => [p.preset, p.index, p.reason, p.path]),
    [undefined, 'default', 'nested'].map(name => [name, 0, hint, file]));

  const create = options => f.call('hud_create', { role: 'imp', task: 'Synthetic account routing.', ...options });
  for (const [options, expected] of [[{}, ownerModels[0]], [{ preset: 'nested' }, ownerModels[2]]]) {
    const launched = await create(options);
    assert.ok(launched.task_dir, JSON.stringify(launched));
    const receipt = JSON.parse(fs.readFileSync(join(launched.task_dir, 'job.json')));
    assert.deepEqual([receipt.model, receipt.place.model, receipt.place_key], [expected, expected, `pi:${expected}`]);
    const { args } = f.commands().find(({ args }) => args[0] === 'agent' && args[1] === 'start' && args[2] === `${launched.job}-primary`);
    assert.deepEqual(args.flatMap((arg, i) => arg === '--model' ? [args[i + 1]] : []), [expected]);
  }
  for (const pi_args of [['--provider', 'fixture'], ['--PROVIDER=fixture']]) {
    const rejected = await create({ pi_args }); // Same task and role as the already dispatched job.
    assert.deepEqual([rejected.code, rejected.error, rejected.job], ['invalid_arguments', hint, undefined]);
  }
  const preset = await create({ preset: 'default' });
  assert.deepEqual([preset.code, preset.reason, preset.places], ['no_available_place', hint, []]);
  fs.writeFileSync(file, JSON.stringify({ ...saved, run: [refused] }));
  fs.writeFileSync(f.env.HUD_SETTINGS_PATH, JSON.stringify({ autoPrewalk: false, impPlacement: 'even', impEvenPool: ['grok'] }));
  assert.deepEqual(imp(await roster()).run, []);
  const empty = await create({ task: 'Never dispatch the bundled role.' });
  assert.deepEqual([empty.code, empty.reason, empty.job], ['no_available_place', hint, undefined]);
  assert.equal((await create({ task: 'The sibling preset still works.', preset: 'nested' })).used_place, `pi (${ownerModels[2]})`);
  const refreshed = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  const allRefused = refreshed.roles.find(r => r.role === 'imp');
  assert.equal(allRefused.group, 'roles');
  assert.equal(allRefused.editor, undefined);
  assert.deepEqual(allRefused.places, []);
});

test('fully refused chains report a family hint without advertising a launch target', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, dir = join(home, 'roles');
  const cases = [
    ['refused-browser', [{ harness: 'jev', tool: 'jev-flow', kind: 'invalid' }], 'bro', 'bad bro fields'],
    ['refused-pi', [{ harness: 'pi', pi_args: ['--model'] }, { harness: 'pi', split: 'no' }], 'pi',
      '--model is not supported in pi_args; write model: "<provider>/<model>"; bad pi fields'],
    ['refused-cli', [null, { harness: 'cli', agent: 'invalid' }], 'cli', 'bad run places; bad cli fields', true],
    ['refused-unknown', [{ harness: 'unknown' }], undefined, 'unknown harness unknown'],
  ];
  fs.mkdirSync(dir, { recursive: true });
  for (const [role, run, , , named] of cases) {
    fs.writeFileSync(join(dir, `${role}.json`), JSON.stringify({ role, instructions: 'reviewer', can_continue: true,
      ...(named ? { run: [{ harness: 'pi', model: 'fixture/healthy', thinking: 'low' }],
        active_preset: 'refused', presets: [{ name: 'refused', run }] } : { run }) }));
  }
  const detailed = await f.call('hud_roster', { detail: true });
  const compact = await f.call('hud_roster');
  const panel = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, Date.now());
  for (const [role, , family, reason, named] of cases) {
    for (const { roles } of [detailed, compact]) {
      const entry = roles.find(p => p.role === role);
      assert.deepEqual([entry.available, entry.runs_on, entry.reason, entry.places], [false, null, reason, []], role);
    }
    const entry = detailed.roles.find(p => p.role === role);
    assert.equal(entry.harness, family, role);
    assert.deepEqual([entry.instructions, entry.accepts_options, entry.run], ['reviewer', named ? ['on', 'preset'] : ['on'], []], role);
    for (const key of ['pi_role', 'split', 'skills', 'lens', 'mcp', 'tps', 'ui_ext', 'pi_args', 'tool', 'provider', 'effort', 'kind', 'agent', 'args', 'state_trust']) {
      assert.equal(Object.hasOwn(entry, key), false, `${role}: ${key}`);
    }
    assert.deepEqual([entry.model, entry.thinking, entry.model_source, entry.thinking_source], [null, null, null, null], role);
    const fact = panel.roles.find(p => p.role === role);
    assert.deepEqual([fact.group, fact.places, fact.editor], ['roles', [], undefined], role);
  }
});

test('scoped Pi places are refused individually and healthy siblings dispatch', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME;
  const file = join(home, 'roles/scope-check.json');
  fs.mkdirSync(join(home, 'roles'), { recursive: true });
  const model = 'allowed/primary', fallback = 'allowed/fallback';
  fs.writeFileSync(file, JSON.stringify({ role: 'scope-check', can_continue: true, run: [
    { harness: 'pi', pi_role: 'general', model, pi_args: ['--MoDeLs=switched-off/other'] },
    { harness: 'pi', pi_role: 'general', model, pi_args: ['--models', 'switched-off/other'] },
    { harness: 'pi', pi_role: 'general', model: fallback },
  ] }));
  setHarnessDisabled(home, 'pi:switched-off', true);
  const roster = await f.call('hud_roster', { detail: true });
  assert.deepEqual(roster.roles.find(r => r.role === 'scope-check').run.map(p => p.model), [fallback]);
  assert.deepEqual(roster.invalid, [{ path: file, reason: '--models is not supported in pi_args; write model: "<provider>/<model>"' }]);
  const result = await f.call('hud_create', { role: 'scope-check', task: 'Use the healthy sibling.' });
  assert.equal(result.used_place, `pi (${fallback})`);
});

test('a refused legacy single place cannot be converted on Save; a sibling role still saves and dispatches', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const file = join(home, 'roles/imp.json'), sibling = join(home, 'roles/reviewer.json');
  const place = { harness: 'pi', pi_role: 'implementer', model: 'synthetic/refused' };
  const legacy = { role: 'imp', can_continue: true, ...place };
  const body = JSON.stringify(legacy); // No split field in legacy format.
  const run = [{ harness: 'pi', model: 'synthetic/sibling', thinking: 'low' }];
  fs.mkdirSync(join(home, 'roles'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...legacy, split: false }));
  fs.writeFileSync(sibling, JSON.stringify({ role: 'reviewer', instructions: 'reviewer', can_continue: true, run }));
  const collector = new ProjectCollector(f.root, home, f.env, f.env.HOME);
  const project = await collector.collect('control', {}, now);
  const valid = project.roles.find(r => r.role === 'imp');
  let state = onControl({ cursor: 'project:role:imp' }, { overlay: { ...chainOverlay(valid), draft: { run: valid.editor.places } } });
  const notices = [], draw = () => renderMonitor({ state, tree: TREE, project, width: 116, height: 40, nowMs: now });
  const host = { get state() { return state; }, set state(value) { state = value; }, shownRoot: () => f.root, notice: text => notices.push(text) };
  const actions = createPanelActions(home, f.root, { visit: () => ({ collector, control: project }) }, host);
  const stale = draw();
  assert.match(plain(stale).join('\n'), /Not saved/);
  fs.writeFileSync(file, body);
  const inode = fs.statSync(file).ino;
  const attempted = handleMonitorInput(stale.state, { type: 'key', key: 'settings-save' }, { frame: stale, nowMs: now });
  assert.equal(attempted.action.type, 'preset-edit', 'a stale frame can still request a save');
  actions.execute(attempted.action, stale.state); // Reloads the refused facts; the writer must reject even a stale action.
  assert.match(notices.at(-1), /Place 1 refused: bad pi fields/);
  assert.ok(notices.at(-1).includes(file));
  const locked = draw();
  assert.doesNotMatch(plain(locked).join('\n'), /Not saved|\(unsaved\)/);
  assert.ok(!locked.controls.some(c => c.kind === 'chain-save'));
  const retry = handleMonitorInput(locked.state, { type: 'key', key: 'settings-save' }, { frame: locked, nowMs: now });
  actions.execute(retry.action, locked.state);
  assert.equal(notices.at(-1), notices.at(-2));
  const role = project.roles.find(r => r.role === 'imp');
  assert.equal(role.editor, undefined);
  assert.deepEqual(role.refused.map(({ reason, path }) => [reason, path]), [['bad pi fields', file]]);
  const reg = roleRegistry(home, f.root, f.env);
  const opened = reg.roles().get('imp');
  const edit = { op: 'draft', slots: [{ index: 0 }] };
  assert.throws(() => reg.saveRoleEdit(opened, reg.revision(opened), edit),
    error => error.message.includes('bad pi fields') && error.message.includes(file));
  const blocked = editPreset(home, f.root, f.env, { role: 'imp', ...edit, revision: 'stale' });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.refused, role.refused);

  const create = (role, task) => f.call('hud_create', { role, task });
  assert.equal((await create('reviewer', 'Route before the save.')).used_place, 'pi (synthetic/sibling)');
  state = onControl({ cursor: 'project:role:reviewer' });
  const decoder = new WorkbenchInputDecoder('workboard');
  for (const input of decoder.push(Buffer.from('Ndaily\rs'))) {
    const frame = draw();
    const out = handleMonitorInput(frame.state, input, { frame, nowMs: now });
    state = out.state;
    actions.execute(out.action, frame.state);
  }
  assert.equal(state.overlay, undefined);
  assert.equal(notices.at(-1), '');
  const saved = JSON.parse(fs.readFileSync(sibling, 'utf8'));
  assert.equal(saved.active_preset, 'daily');
  assert.deepEqual(saved.presets, [{ name: 'daily', run }]);
  assert.equal((await create('reviewer', 'Route after the save.')).used_place, 'pi (synthetic/sibling)');
  const rejected = await create('imp', 'Never dispatch a refused legacy place or its bundled counterpart.');
  assert.deepEqual([rejected.code, rejected.reason, rejected.job], ['no_available_place', 'bad pi fields', undefined]);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.equal(fs.statSync(file).ino, inode);
});

test('a valueless Pi flag locks even a usable fallback against quick model edits', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const put = (path, value) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, JSON.stringify(value)); };
  const file = join(home, 'roles/imp.json');
  const refused = { harness: 'pi', model: 'synthetic/refused', pi_args: ['--thinking'] };
  const fallback = { harness: 'pi', model: 'synthetic/fallback', thinking: 'low', pi_args: ['--verbose'] };
  const next = 'synthetic/picked';
  const own = { role: 'imp', instructions: 'implementer', can_continue: true, run: [refused, fallback] };
  put(file, own);
  put(join(home, 'display/model-lists.json'), { version: 1, fetchedAt: now, pi: [fallback.model, next] });
  const roster = () => f.call('hud_roster', { detail: true });
  const before = await roster();
  const assigned = before.roles.find(r => r.role === 'imp');
  assert.equal(assigned.source_file, file);
  assert.deepEqual(assigned.places.map(p => p.model.value), [fallback.model]);
  assert.match(before.invalid.find(r => r.path === file)?.reason, /--thinking.*write the thinking field/);
  const create = task => f.call('hud_create', { role: 'imp', task });
  assert.equal((await create('Use the owner fallback.')).used_place, `pi (${fallback.model})`);

  const project = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  const role = project.roles.find(r => r.role === 'imp');
  assert.equal(role.editor, undefined);
  const draw = state => renderMonitor({ state, tree: TREE, project, width: 100, height: 30, nowMs: now });
  const state = onControl({ cursor: 'project:role:imp' }, { overlay: chainOverlay(role) });
  const frame = draw(state);
  assert.ok(!frame.controls.some(({ kind }) => kind === 'control-model'));
  const { action } = handleMonitorInput(frame.state, { type: 'key', key: 'place-model' }, { frame, nowMs: now });
  assert.deepEqual(action, { type: 'role-edit-refused', refused: role.refused });
  const pane = frame.panes.find(p => p.id === 'agents');
  const selected = pane.rows.findIndex(row => row.item === 'project:role:imp:0');
  const click = { type: 'mouse', button: 'left', x: pane.x, y: pane.y + selected - pane.offset };
  assert.deepEqual(handleMonitorInput(frame.state, click, { frame, nowMs: now }).action, action);
  const blocked = editPreset(home, f.root, f.env, { role: 'imp', op: 'model', index: 0, model: next });
  assert.deepEqual(blocked.refused, role.refused);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), own);
});

test('Roles puts Imp with a missing repair preset under Needs attention without disabling placement', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const settings = name => fs.writeFileSync(f.env.HUD_SETTINGS_PATH, JSON.stringify({ repairPreset: name }));
  const collector = new ProjectCollector(f.root, home, f.env, f.env.HOME);
  settings('not-configured');
  const project = await collector.collect('control', {}, now);
  const draw = () => plain(renderMonitor({ state: onControl(), tree: TREE, project, width: 116, height: 34, nowMs: now })).join('\n');
  assert.match(draw(), /Needs attention[^]*?imp[^]*?Missing Imp preset not-configured \(repairPreset\); repairs use normal placement[^]*?Healthy/);
  const imp = project.roles.find(role => role.role === 'imp');
  assert.ok(imp.editor);
  settings('astra');
  collector.refreshRoles(project, now);
  assert.doesNotMatch(draw(), /Missing Imp preset/);
});

test('Roles renders a council override with a refused inherited first seat as read-only', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const file = join(home, 'roles/council.json');
  const refused = { harness: 'pi', model: 'synthetic/refused', pi_args: ['--MODEL=synthetic/other'] };
  const sibling = { harness: 'pi', model: 'synthetic/sibling' };
  fs.mkdirSync(join(home, 'roles'), { recursive: true });
  const own = { role: 'council', presets: [
    { name: 'fable', run: [refused, null] }, { name: 'sibling', run: [sibling] },
  ] };
  const body = JSON.stringify(own);
  fs.writeFileSync(file, body);
  const reg = roleRegistry(home, f.root, f.env);
  assert.deepEqual(reg.roles().get('council').members, ['fable', 'astra', 'carbon']);
  const { roles } = controlFacts(reg, home, now);
  const council = roles.find(r => r.role === 'council');
  assert.deepEqual([council.preset, council.places, council.editor], ['fable', [], undefined]);
  assert.deepEqual(council.refused.map(p => [p.preset, p.index, p.path]), [['fable', 0, file], ['fable', 1, file]]);
  assert.equal(council.presets.find(p => p.name === 'sibling').next, 'pi/synthetic');
  const project = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  const state = onControl({ cursor: 'project:role:council' });
  const draw = state => renderMonitor({ state, tree: TREE, project, width: 116, height: 34, nowMs: now });
  const send = (frame, key) => handleMonitorInput(frame.state, { type: 'key', key }, { frame, nowMs: now });
  const view = draw(state), text = plain(view).join('\n');
  assert.match(text, /council \[fable\] → none +on\n +Role is read-only until its file is fixed\n +\[fable\] Place 1 refused: --model/);
  assert.match(text, /Place 2 refused: bad run places/);
  assert.ok(text.includes(file));
  assert.ok(!view.controls.some(({ kind }) => kind.startsWith('preset-') || kind === 'control-model'));
  assert.deepEqual(send(view, 'preset-empty').action, { type: 'role-edit-refused', refused: council.refused });
  const chain = draw(send(view, 'enter').state);
  assert.ok(!chain.controls.some(({ kind }) => /^chain-(add|save|up|down|edit|remove)$/.test(kind) || kind === 'control-model'));
  assert.doesNotMatch(plain(chain).join('\n'), /adds the first place|Not saved/);
  assert.deepEqual(send(chain, 'open-session').action, { type: 'open-files', files: [file] });
  const notice = [];
  const actions = createPanelActions(home, f.root, {}, { state: chain.state, notice: text => notice.push(text) });
  for (const key of ['place-add', 'place-model', 'place-up', 'place-down', 'place-remove', 'enter', 'settings-save']) {
    const out = send(chain, key);
    assert.equal(out.action.type, 'role-edit-refused');
    actions.execute(out.action, chain.state);
  }
  assert.equal(new Set(notice).size, 1);
  assert.match(notice[0], /--model.*bad run places/);
  assert.ok(notice[0].includes(file));
  const changes = [{ op: 'select', name: 'sibling' }, { op: 'rename', name: 'other' }, { op: 'delete' },
    { op: 'draft', name: 'other', slots: [{ index: 0 }] }, { op: 'draft', slots: [{ index: 0 }] }];
  for (const edit of changes) assert.deepEqual(editPreset(home, f.root, f.env, { role: 'council', ...edit }).refused, council.refused);
  for (const op of ['preset', 'clear'])
    assert.deepEqual(editPlaces(home, f.root, f.env, { role: 'council', index: 0, op }, now).refused, council.refused);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
});

test('a 136,626-byte model catalog gives Roles, draft and dispatch the same provider switch', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const put = (path, text) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, text); };
  const model = 'SynthProv/Family/Model';
  const padding = Array.from({ length: 1_250 }, (_, i) => `fixture/model-${String(i).padStart(4, '0')}-${'x'.repeat(87)}`);
  const cache = JSON.stringify({ version: 1, fetchedAt: now, pi: [...padding, model] });
  assert.ok(cache.length > 64 * 1024 && cache.length <= 136_626);
  put(join(home, 'display', 'model-lists.json'), cache.padEnd(136_626));
  const run = [{ harness: 'pi', model: 'synthprov/Family/Model' }];
  put(join(home, 'roles', 'synth.json'), JSON.stringify({ role: 'synth', instructions: 'implementer', can_continue: true, run }));
  setHarnessDisabled(home, 'pi:SynthProv', true);
  const data = await new ProjectCollector(f.root, home, f.env, f.env.HOME).collect('control', {}, now);
  const role = data.roles.find(r => r.role === 'synth');
  const fact = p => [p.model, p.state, p.offBy];
  assert.deepEqual(fact(role.places[0]), [run[0].model, 'off', 'pi:synthprov']);
  assert.deepEqual(fact(previewDraft(role.editor.places, data.models, now)[0]), fact(role.places[0]));
  assert.deepEqual(data.harnessSwitches.filter(s => s.id === 'pi:synthprov').map(s => s.models), [1]);
  const dispatch = await f.call('hud_create', { role: 'synth', task: 'Synthetic disabled account.' });
  assert.equal(dispatch.code, 'no_available_place');
  const [entry] = dispatch.places;
  assert.deepEqual([entry.model.value, entry.state, entry.off_by], fact(role.places[0]));
});

test('every offered offline/live Pi row round-trips through quick and draft intents', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now();
  const path = join(home, 'roles/offer-check.json'), cache = join(home, 'display/model-lists.json');
  const bin = join(f.root, 'offer-bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(join(f.env.PATH, 'pi'), join(bin, 'pi'));
  const env = { ...f.env, PATH: bin };
  const put = (file, record) => { fs.mkdirSync(join(file, '..'), { recursive: true }); fs.writeFileSync(file, JSON.stringify(record)); };
  const pi = model => ({ harness: 'pi', model });
  const name = 'offer-check';
  const original = { role: name, instructions: 'implementer', can_continue: true,
    run: [pi('OFF/skip'), { harness: 'cli', agent: 'agy' }, pi('Lab/exhausted'), pi('Lab/current')],
    presets: [{ name: 'pin', run: [pi('LAB/Family/Exact:High')] }] };
  const snapshot = () => readRoster(home, f.root, now, { env });
  const facts = () => {
    const snap = snapshot(), data = controlFacts(snap.registry, home, now, snap);
    return { role: data.roles.find(r => r.role === name), lists: data.models };
  };
  const tuple = p => [p.model, p.state, p.offBy, p.until];
  const assertSaved = (advertised, expectedModel, expectedState) => {
    const snap = snapshot(), role = snap.configured.get(name);
    const dispatch = plan({ ...snap, role, now }, { args: {} });
    const first = dispatch.candidates[0]?.prepared;
    assert.deepEqual(facts().role.places.map(tuple), advertised.map(tuple));
    assert.deepEqual(dispatch.effective.places.map(p => [p.model.value, p.state, p.off_by, p.until && Date.parse(p.until)]), advertised.map(tuple));
    assert.deepEqual(advertised.map(p => p.state), ['off', 'missing', 'exhausted', expectedState]);
    assert.equal(first?.place.model, expectedState === 'active' ? expectedModel : undefined);
  };
  setHarnessDisabled(home, 'pi:off', true);
  markExhausted(home, 'pi:lab/exhausted', 'HTTP 429', now);
  for (const live of [false, true]) {
    if (live) put(cache, { version: 1, fetchedAt: now, pi: ['lab/Family/Exact:High', 'LAB/exhausted', 'Off/never'] });
    put(path, original);
    const { role, lists } = facts(), index = 3, place = role.places[index];
    const entries = pickView({ place, lists, presets: role.presets, previous: 'lab/previous', off: ['off'] },
      { role: name, index, place, text: '', otherOpen: true }).entries;
    const offered = entries.filter(row => row.value !== undefined);
    for (const id of ['default', 'pin:lab/Family/Exact:High', 'pin:lab/previous']) assert.ok(offered.some(row => row.id === id), id);
    assert.ok(offered.some(row => row.id.startsWith('model:')));
    assert.ok(!offered.some(row => row.value === 'Off/never'));
    for (const row of offered) for (const sheet of [false, true]) {
      put(path, original);
      const expectedModel = row.value || place.piModel.defaultId;
      const expectedState = row.value === 'LAB/exhausted' ? 'exhausted' : 'active';
      const run = role.editor.places.map((slot, at) => at === index ? editDraftField(slot, 'model', row.value || undefined) : slot);
      const advertised = previewDraft(run, lists, now);
      assert.equal(advertised[index].model, expectedModel, row.id);
      const edit = sheet ? { op: 'draft', name: 'copied', slots: run.map(slot => slot.intent) }
        : { op: 'model', index, model: row.value || undefined };
      const done = editPreset(home, f.root, env, { role: name, revision: role.revision, switches: role.switches, ...edit });
      assert.equal(done.ok, true, `${row.id}: ${JSON.stringify(done)}`);
      assert.equal(snapshot().configured.get(name).run[index].model, row.value || undefined);
      assertSaved(advertised, expectedModel, expectedState);
    }
  }
});

test('clear to a settings-attributed model keeps the native argument and quota key unset', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.now(), name = 'native-clear';
  const path = join(home, `roles/${name}.json`), model = 'Lab/Settings/Exact:High';
  fs.mkdirSync(join(home, 'roles'), { recursive: true });
  fs.writeFileSync(path, JSON.stringify({ role: name, instructions: 'general', can_continue: true,
    run: [{ harness: 'pi', model: 'Lab/explicit' }] }));
  fs.writeFileSync(join(f.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ defaultProvider: 'Lab', defaultModel: 'Settings/Exact:High' }));
  markExhausted(home, 'pi:lab/Settings/Exact:High', 'HTTP 429', now);
  const read = () => readRoster(home, f.root, now, { env: f.env });
  const snapshot = read(), facts = controlFacts(snapshot.registry, home, now, snapshot);
  const role = facts.roles.find(r => r.role === name), [place] = role.places;
  const row = pickView({ place, lists: facts.models }, { role: name, index: 0, place, text: '' }).entries.find(row => row.id === 'default');
  assert.deepEqual([row.model, row.value, row.until], [model, '', undefined]);
  const cleared = editDraftField(structuredClone(role.editor.places[0]), 'model');
  const [advertised] = previewDraft([cleared], facts.models, now);
  assert.deepEqual([advertised.model, advertised.provider, advertised.state], [null, 'Lab', 'active']);
  const saved = editPreset(home, f.root, f.env, { role: name, op: 'draft', revision: role.revision, switches: role.switches, slots: [cleared.intent] });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const updated = read();
  const [planned] = plan({ ...updated, role: updated.configured.get(name), now }, { args: {} }).candidates;
  assert.deepEqual([planned.prepared.place.model, planned.prepared.key, planned.prepared.switch_ids], [undefined, 'pi:', ['pi', 'pi:lab']]);
});

test('provider spellings vary independently across roster, control, switches, quota, pool, worker and picker', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = Date.UTC(2026, 0, 1);
  const bundled = join(home, 'shipped'), roleFile = join(home, 'roles/synthetic.json');
  const switches = join(home, 'harnesses.json'), quota = join(home, 'exhausted.json'), cache = join(home, 'display/model-lists.json');
  const put = (file, value) => { fs.mkdirSync(join(file, '..'), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const read = () => readRoster(home, f.root, now, { env: f.env, bundled });
  const local = 'Family/A:High';
  const variants = ['Lab', 'lAb'];
  const mark = (ms, reason) => ({ until: new Date(now + ms).toISOString(), reason, marked_at: new Date(now).toISOString() });
  const writeListing = (provider, fields = {}) => put(cache, { version: 1, fetchedAt: now, pi: [`${provider}/${local}`, 'Other/Family/A:High'], ...fields });
  put(f.env.HUD_SETTINGS_PATH, { poolModels: { 'LAB/**': 'synthetic' } });
  for (const authored of variants) for (const discovered of variants) for (const disabled of variants) for (const exhausted of variants) {
    const configured = `${authored}/${local}`;
    const models = [configured, `${authored}/family/A:High`, `${authored}/Family/A:high`, 'Other/Family/A:High', 'Family A:High'];
    put(roleFile, { role: 'synthetic', instructions: 'implementer', can_continue: true, run: models.map(model => ({ harness: 'pi', model })) });
    writeListing(discovered);
    put(switches, { disabled: [`pi:${disabled}`, 'pi:LaB', 'cli:codex'], keep: [1] });
    put(quota, { version: 1, places: { [`pi:${exhausted}/${local}`]: mark(2000, 'latest'), [`pi:LaB/${local}`]: mark(1000, 'earlier'),
      'pi:lab/Family/A:high': mark(3000, 'distinct local'), 'pi:other/expired': mark(-1000, 'unrelated') } });
    const disk = [switches, quota, roleFile].map(file => fs.readFileSync(file, 'utf8'));
    const snap = read(), role = snap.configured.get('synthetic'), slots = snap.view.get('synthetic').selectedChain.slots;
    assert.deepEqual(slots[0].identity, { kind: 'pi-qualified', providerKey: 'lab', localExact: local });
    assert.deepEqual(slots[4].identity, { kind: 'pi-bare', localExact: models[4] });
    assert.deepEqual(slots.map(s => [s.model.value, s.key, s.poolKey]), models.map((model, i) =>
      [model, ['pi:lab/Family/A:High', 'pi:lab/family/A:High', 'pi:lab/Family/A:high', 'pi:other/Family/A:High', 'pi:Family A:High'][i],
        i < 3 ? 'synthetic' : null]));
    assert.deepEqual(slots.map(s => s.mark?.reason), ['latest', undefined, 'distinct local', undefined, undefined]);
    const expected = ['off', 'off', 'off', 'active', 'standby'];
    assert.deepEqual(snap.registry.assignment(role, now, undefined, snap.context).places.map(p => p.state), expected);
    const panel = controlFacts(snap.registry, home, now, snap), places = panel.roles[0].places;
    assert.deepEqual(places.map(p => p.state), expected);
    assert.deepEqual(slots.map(s => s.switch_ids), [['pi', 'pi:lab'], ['pi', 'pi:lab'], ['pi', 'pi:lab'], ['pi', 'pi:other'], ['pi']]);
    const picker = pickView({ place: places[0], lists: panel.models, off: ['lab'] },
      { role: 'synthetic', index: 0, place: places[0], text: 'Family' });
    assert.deepEqual(picker.entries.map(row => row.value), ['Other/Family/A:High']);
    assert.deepEqual([picker.current.model, picker.current.value, picker.current.until], [configured, undefined, now + 2000]);
    const native = { provider: discovered, id: 'Family/A:High' };
    assert.deepEqual(models.map(model => matchesPiModel(model, native)), [true, false, false, false, false]);
    const occupied = { role: 'synthetic', reserved_place: { model: `${exhausted}/family/A:high`, place: {} } };
    const policy = { ...snap.context.policy, pools: { synthetic: 1 } };
    assert.deepEqual(slots.map(slot => poolLimit(policy, [occupied], { place: slot.place })),
      ['Subscription pool synthetic is full', 'Subscription pool synthetic is full', 'Subscription pool synthetic is full', undefined, undefined]);
    assert.deepEqual([switches, quota, roleFile].map(file => fs.readFileSync(file, 'utf8')), disk);
    setHarnessDisabled(home, 'pi:LAB', true);
    assert.equal(fs.readFileSync(switches, 'utf8'), disk[0], 'explicit disable of equivalent key is a no-op');
  }
  for (const [state, update] of [
    ['absent', () => fs.unlinkSync(cache)], ['refresh', () => writeListing('lAB')],
    ['failed', () => writeListing('LAB', { status: { pi: { failed: true, fetchedAt: now - 9000 } } })],
    ['empty', () => writeListing('lab', { pi: [] })],
  ]) {
    update();
    const snap = read(), panel = controlFacts(snap.registry, home, now, snap);
    assert.equal(panel.roles[0].places[0].state, 'off', state);
    assert.equal(panel.models.piStatus.offline, state === 'absent');
    assert.equal(panel.models.piStatus.failed, state === 'failed');
    assert.equal(panel.models.piStatus.empty, state === 'empty');
    assert.equal(panel.models.pi.some(id => id.toLowerCase().startsWith('lab/')), false);
  }
  setHarnessDisabled(home, 'pi:lAb', false);
  assert.deepEqual(JSON.parse(fs.readFileSync(switches, 'utf8')), { disabled: ['cli:codex'], keep: [1] });
  assert.equal(read().view.get('synthetic').selectedChain.slots[0].offBy, undefined);
  assert.equal(read().view.get('synthetic').selectedChain.next.index, 1, 'still marked, but another exact local is usable');
  assert.equal(clearExhausted(home, `pi:LAB/${local}`, now), true);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(quota, 'utf8')).places), ['pi:lab/Family/A:high', 'pi:other/expired']);
  assert.equal(read().view.get('synthetic').selectedChain.next.index, 0);
  writeListing('LaB', { pi: ['lAB/Family/A:High', 'LAB/Family/A:High', 'Lab/Family/A:high'] });
  const snapshot = read(), facts = controlFacts(snapshot.registry, home, now, snapshot), [place] = facts.roles[0].places;
  const offered = pickView({ place, lists: facts.models }, { role: 'synthetic', index: 0, place, text: 'Family' });
  assert.deepEqual(offered.entries.map(row => [row.value, row.current, row.until]), [
    ['lAB/Family/A:High', true, undefined], ['Lab/Family/A:high', false, now + 3000],
  ]);
});

test('Pi settings still attribute an unset model; bare models dispatch without an inferred provider', { timeout: 10000 }, async (t) => {
  const f = await fixture(t), home = f.env.HUD_HOME, settings = join(f.env.PI_CODING_AGENT_DIR, 'settings.json');
  const put = (path, value) => fs.writeFileSync(path, JSON.stringify(value));
  const roster = async (name) => (await f.call('hud_roster', { detail: true })).roles.find((r) => r.role === name).places[0];
  const create = (role, request_key, other) => f.call('hud_create', { role, request_key, task: 'Synthetic task.', ...other });
  put(settings, { defaultProvider: 'xai', defaultModel: 'settings-model' });
  fs.mkdirSync(join(home, 'roles'));
  put(join(home, 'roles', 'defaulted.json'), { role: 'defaulted', instructions: 'implementer', can_continue: true,
    run: [{ harness: 'pi', pi_role: 'general' }] });
  put(join(home, 'roles', 'imp.json'), { role: 'imp', instructions: 'implementer', can_continue: true,
    run: [{ harness: 'pi', pi_role: 'implementer', model: 'gpt-6.1-sol' }] });
  const unknown = await roster('imp'); // The place names a bare ID and there is no cache yet.
  assert.equal(unknown.provider, null);
  assert.equal(unknown.state, 'active');
  const fresh = await create('imp', 'without-cache');
  assert.ok(fresh.task_dir);
  setHarnessDisabled(home, 'pi:xai', true);
  const configured = await roster('defaulted');
  assert.equal(configured.provider_source, 'pi_settings');
  assert.equal(configured.off_by, 'pi:xai');
  assert.equal(configured.key, 'pi:', 'settings attribution preserves the quota key of a place that passes no model');
  put(settings, { defaultProvider: 'other', defaultModel: 'settings-model' });
  assert.equal((await roster('defaulted')).provider, 'other', 'settings edits invalidate the cached signature');
  fs.mkdirSync(join(home, 'display'), { recursive: true });
  const cache = join(home, 'display', 'model-lists.json');
  put(cache, { version: 1, fetchedAt: Date.now(), pi: ['xai/gpt-6.1-sol'] });
  assert.equal((await roster('imp')).provider, null, 'no inference from a bare model match in the cache');
  assert.ok((await create('defaulted', 'bare-with-cache', { model: 'gpt-6.1-sol' })).task_dir);
  setHarnessDisabled(home, 'pi', true);
  assert.equal((await roster('imp')).off_by, 'pi');
  assert.equal((await create('imp', 'runner-off')).code, 'no_available_place');
  enableOptionalRoles(f, 'pro');
  setHarnessDisabled(home, 'bro:jev-ask', true);
  for (const on of ['chatgpt', 'gemini']) assert.equal((await create('pro', `alias-${on}`, { on })).places[0].off_by, 'bro:jev-ask');
  const bad = join(home, 'harnesses.json');
  fs.writeFileSync(bad, '{"disabled":null}');
  assert.throws(() => setHarnessDisabled(home, 'pi', false), { code: 'invalid_harness_switches' });
  assert.equal(fs.readFileSync(bad, 'utf8'), '{"disabled":null}');
  assert.equal((await f.call('hud_roster')).code, 'invalid_harness_switches');
  assert.equal((await create('imp', 'invalid-switch-file')).code, 'invalid_harness_switches');
  assert.equal((await create('imp', 'without-cache')).job, fresh.job, 'retry returns the already-created job');
});

/** The owner's own imp: pi first, agy as fallback. */
function ownImp(f) {
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  fs.writeFileSync(join(f.env.HUD_HOME, 'roles', 'imp.json'), JSON.stringify({
    role: 'imp', instructions: 'implementer', can_continue: true, idle_grace_s: 600,
    run: [{ harness: 'pi', pi_role: 'implementer', split: false },
      { harness: 'cli', agent: 'agy', model: 'gemini-4-hydrogen-high', args: [] }],
  }));
}

test('imp falls back to agy when pi is missing on PATH', { timeout: 10000 }, async (t) => {
  const f = await fixture(t, { withPi: false });
  ownImp(f);
  const roster = await f.call('hud_roster', { detail: true });
  const imp = roster.roles.find((r) => r.role === 'imp');
  assert.equal(imp.available, true);
  assert.equal(imp.harness, 'cli');
  assert.equal(imp.agent, 'agy');
  assert.equal(imp.model, 'gemini-4-hydrogen-high');
  assert.deepEqual(imp.runs_on, {
    harness: 'cli',
    agent: 'agy',
    model: 'gemini-4-hydrogen-high',
    args: [],
  });

  const job = await f.call('hud_create', { role: 'imp', request_key: 'pi-missing', task: 'Synthetic task.' });
  // Routing only: the supervisor's settling is covered in thin-mcp and cli-judge tests.
  await until(() => f.commands().some((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt' && String(c.args[2]).startsWith(job.job)), t.signal);
  const start = f.commands().find((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'start');
  assert.equal(start.args[3], '--kind');
  assert.equal(start.args[4], 'agy');
  assert.ok(start.args.includes('gemini-4-hydrogen-high'));
  const prompt = f.commands().find((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt');
  const implementerText = fs.readFileSync('packages/hud-mcp/instructions/implementer.md', 'utf8').trimEnd();
  assert.ok(prompt.args[3].startsWith(`${implementerText}\n\nCarry out this brief:\n\nSynthetic task.`));
});

test('quota failure marks pi exhausted for 1h, names next place, and falls back to agy on next dispatch', { timeout: 10000 }, async (t) => {
  const f = await fixture(t, { withPi: true });
  ownImp(f);
  fs.writeFileSync(join(f.env.HOME, 'pi-quota-fail'), '');
  const first = await f.call('hud_create', { role: 'imp', request_key: 'pi-quota-1', task: 'Synthetic task.' });
  const read = await f.call('hud_read', { job: first.job });
  assert.equal(read.state, 'failed');
  assert.equal(read.exit_reason, 'dispatch_failed');
  assert.match(read.reason, /429/);
  assert.match(read.reason, /next dispatch will use cli\/agy \(gemini-4-hydrogen-high\)/);

  const marks = readExhausted(f.env.HUD_HOME);
  assert.equal(marks.has('pi:openai/gpt-6.2-sol'), true);

  const roster = await f.call('hud_roster', { detail: true });
  const imp = roster.roles.find((r) => r.role === 'imp');
  assert.equal(imp.available, true);
  assert.deepEqual(imp.runs_on, {
    harness: 'cli',
    agent: 'agy',
    model: 'gemini-4-hydrogen-high',
    args: [],
  });
  assert.equal(imp.exhausted.length, 1);
  assert.equal(imp.exhausted[0].key, 'pi:openai/gpt-6.2-sol');

  fs.unlinkSync(join(f.env.HOME, 'pi-quota-fail'));
  const second = await f.call('hud_create', { role: 'imp', request_key: 'pi-quota-2', task: 'Synthetic task 2.' });
  // Routing only: the supervisor's settling is covered in thin-mcp and cli-judge tests.
  await until(() => f.commands().some((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt' && String(c.args[2]).startsWith(second.job)), t.signal);
  const agyStart = f.commands().find((c) => c.command === 'herdr' && c.args[2] === `${second.job}-primary`);
  assert.equal(agyStart.args[4], 'agy');

  // Exhausting agy too makes imp unavailable and hud_create returns no_available_place.
  markExhausted(f.env.HUD_HOME, 'cli:agy:gemini-4-hydrogen-high', 'quota exceeded');
  const noPlace = await f.call('hud_create', { role: 'imp', request_key: 'pi-quota-3', task: 'Synthetic task 3.' });
  assert.equal(noPlace.ok, false);
  assert.equal(noPlace.code, 'no_available_place');
  assert.equal(noPlace.exhausted.length, 2);
});

test('parses relative, ISO, epoch and UTC clock quota resets and clamps the resulting delay', () => {
  const now = Date.parse('2026-11-18T14:00:00Z');
  const epoch = Date.parse('2026-11-18T15:30:00Z');
  for (const [reason, expected] of [
    ['try again in 18m', 18 * 60_000],
    ['in 2h 15m', 135 * 60_000],
    ['in 45s', 60_000],
    ['retry after 120 seconds', 120_000],
    ['resets in 1 hour and 30 minutes', 90 * 60_000],
    ['Retry-After: 900', 900_000],
    ['retry-after: 2 days', null],
    ['resets in 48h', 24 * EXHAUSTED_TTL_MS],
    ['resets at 2026-11-18T15:30:00Z', 90 * 60_000],
    ['exhausted until 2026-11-18T16:30:00+01:00', 90 * 60_000],
    [`reset: ${epoch / 1000}`, 90 * 60_000],
    [`x-ratelimit-reset: ${epoch}`, 90 * 60_000],
    ['resets at 14:30 UTC', 30 * 60_000],
    ['resets at 13:30 UTC', 1410 * 60_000],
    ['resets at 14:90 UTC', null],
    ['resets at 2026-11-18T13:30:00Z', null],
    ['retry after 0 seconds', null],
    ['rate limit exceeded (429)', null],
  ]) assert.equal(parseQuotaResetMs(reason, now), expected, reason);
});

test('exhausted marks expire at the parsed reset, or after 1 hour when no reset is named', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'exhausted-ttl-'));
  try {
    const t0 = Date.parse('2026-11-14T00:00:00Z');
    markExhausted(dir, 'pi:gpt-6.1-sol', 'rate limit', t0);
    markExhausted(dir, 'cli:agy:model', 'rate limit; try again in 18m', t0);
    assert.equal(readExhausted(dir, t0 + 18 * 60_000 - 1).size, 2);
    assert.equal(readExhausted(dir, t0 + 18 * 60_000).has('cli:agy:model'), false);
    assert.equal(readExhausted(dir, t0 + EXHAUSTED_TTL_MS - 1).has('pi:gpt-6.1-sol'), true);
    assert.equal(readExhausted(dir, t0 + EXHAUSTED_TTL_MS).has('pi:gpt-6.1-sol'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('billing/budget errors count as quota failures with a 12h default TTL unless a reset hint is present', () => {
  const mistral402 = 'Mistral API error (402): {"message":"Vibe budget exhausted.","type":"billing_vibe_budget_exhausted","code":"2304"}';
  for (const text of [
    mistral402,
    'HTTP 402 Payment Required',
    'Your credit balance is too low to access the API.',
    'API error: billing_hard_limit_reached',
    'Budget exhausted for this workspace',
    '402: Payment required',
  ]) {
    assert.equal(isQuotaFailure(text), true, text);
    assert.equal(isBillingFailure(text), true, text);
  }
  for (const text of [
    'HTTP 429: rate limit exceeded',
    'Too Many Requests',
    'quota exceeded',
  ]) {
    assert.equal(isQuotaFailure(text), true, text);
    assert.equal(isBillingFailure(text), false, text);
  }
  for (const text of [
    'at src/foo.ts:402:10',
    'read 402 bytes',
    'claude has not trusted /tmp/billing_budget_402',
    'pi exited without a declared report',
  ]) {
    assert.equal(isQuotaFailure(text), false, text);
    assert.equal(isBillingFailure(text), false, text);
  }
  const dir = fs.mkdtempSync(join(tmpdir(), 'exhausted-billing-ttl-'));
  try {
    const t0 = Date.parse('2026-11-14T00:00:00Z');
    markExhausted(dir, 'pi:mistral/deepseek-v4-1-flash-1017', mistral402, t0);
    markExhausted(dir, 'pi:anthropic/claude-haiku-5-5', 'HTTP 402: credit balance empty; try again in 2h', t0);
    markExhausted(dir, 'pi:openai/gpt-6.1-sol', 'HTTP 429: rate limit exceeded', t0);
    assert.equal(BILLING_EXHAUSTED_TTL_MS, 12 * EXHAUSTED_TTL_MS);
    assert.equal(readExhausted(dir, t0 + EXHAUSTED_TTL_MS).has('pi:openai/gpt-6.1-sol'), false);
    assert.equal(readExhausted(dir, t0 + EXHAUSTED_TTL_MS).has('pi:mistral/deepseek-v4-1-flash-1017'), true);
    assert.equal(readExhausted(dir, t0 + 2 * EXHAUSTED_TTL_MS - 1).has('pi:anthropic/claude-haiku-5-5'), true);
    assert.equal(readExhausted(dir, t0 + 2 * EXHAUSTED_TTL_MS).has('pi:anthropic/claude-haiku-5-5'), false);
    assert.equal(readExhausted(dir, t0 + BILLING_EXHAUSTED_TTL_MS - 1).has('pi:mistral/deepseek-v4-1-flash-1017'), true);
    assert.equal(readExhausted(dir, t0 + BILLING_EXHAUSTED_TTL_MS).has('pi:mistral/deepseek-v4-1-flash-1017'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hud_roster drops expired exhausted marks when queried through hud-mcp', { timeout: 10000 }, async (t) => {
  const f = await fixture(t, { withPi: true });
  ownImp(f);
  markExhausted(f.env.HUD_HOME, 'pi:openai/gpt-6.2-sol', 'rate limit', Date.now() - 2 * EXHAUSTED_TTL_MS);

  const roster = await f.call('hud_roster', { detail: true });
  const imp = roster.roles.find((r) => r.role === 'imp');
  assert.equal(imp.available, true);
  assert.equal(imp.runs_on.harness, 'pi');
  assert.deepEqual(imp.exhausted, []);
});

// Three launches share a test hang guard, not a 10 s product budget.
test('hud_create on uses harnesses.json (and HUD_HOME override), and model still wins', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const job1 = await f.call('hud_create', { role: 'reviewer', on: 'agy', request_key: 'on-agy-default', task: 'Task 1.' });
  const rec1 = JSON.parse(fs.readFileSync(join(job1.task_dir, 'job.json'), 'utf8'));
  assert.equal(rec1.model, 'gemini-4-argon-high');
  assert.equal(rec1.model_source, join(bundled, 'harnesses.json'));

  fs.writeFileSync(
    join(f.env.HUD_HOME, 'harnesses.json'),
    JSON.stringify({ agy: { model: 'home-agy-model' } })
  );
  const job2 = await f.call('hud_create', { role: 'reviewer', on: 'agy', request_key: 'on-agy-home', task: 'Task 2.' });
  const rec2 = JSON.parse(fs.readFileSync(join(job2.task_dir, 'job.json'), 'utf8'));
  assert.equal(rec2.model, 'home-agy-model');
  assert.equal(rec2.model_source, join(f.env.HUD_HOME, 'harnesses.json'));

  const job3 = await f.call('hud_create', {
    role: 'reviewer',
    on: 'agy',
    model: 'explicit-model',
    request_key: 'on-agy-model',
    task: 'Task 3.',
  });
  const rec3 = JSON.parse(fs.readFileSync(join(job3.task_dir, 'job.json'), 'utf8'));
  assert.equal(rec3.model, 'explicit-model');
  assert.equal(rec3.model_source, 'hud_create');
});

test('file, preset, template and override plans carry the exact model and options into Pi argv and receipt readback', async t => {
  const f = await fixture(t), home = f.env.HUD_HOME, now = 1_800_000_000_000;
  const save = (path, value) => {
    fs.mkdirSync(join(home, path, '..'), { recursive: true });
    fs.writeFileSync(join(home, path), JSON.stringify(value));
  };
  save('roles/placement-fixture.json', { role: 'placement-fixture', instructions: 'implementer', can_continue: true,
    run: [
      { harness: 'pi', model: 'Lab/first' },
      { harness: 'pi', model: 'Lab/A/B:High', pi_role: 'reviewer', thinking: 'low', split: true, pi_args: ['--verbose'] },
    ], presets: [{ name: 'daily', run: [{ harness: 'pi', model: 'Lab/Named', thinking: 'medium', pi_args: ['--quiet'] }] }] });
  save('harnesses.json', { pi: { model: 'Lab/Template', thinking: 'minimal' } });
  markExhausted(home, 'pi:LAB/first', 'HTTP 429', now);
  const { registry, configured, context } = readRoster(home, f.root, now, { env: f.env });
  const role = configured.get('placement-fixture');
  const snapshot = { registry, role, now, context };
  const cases = [
    [{}, 'A/B:High', 'reviewer', 'low', ['--verbose'], null, 1],
    [{ preset: 'daily', pi_args: [] }, 'Named', 'implementer', 'medium', [], 'daily', 0],
    [{ on: 'pi' }, 'Template', 'implementer', 'minimal', [], 'on:pi', 0],
    [{ on: 'pi', model: 'Lab/Override', thinking: 'off', pi_args: ['--quiet'] }, 'Override', 'implementer', 'off', ['--quiet'], 'on:pi', 0],
  ];
  for (const advisor of [false, true]) for (const [i, [args, localExact, profile, thinking, extras, chain, index]] of cases.entries()) {
    const { prepared } = plan(snapshot, { args, advisor }).candidates[0];
    const model = `Lab/${localExact}`, key = `pi:lab/${localExact}`;
    assert.deepEqual(prepared.identity, { kind: 'pi-qualified', providerKey: 'lab', localExact });
    assert.deepEqual([prepared.key, prepared.chain, prepared.index, prepared.place.pi_role], [key, chain, index, profile]);
    assert.deepEqual(prepared.switch_ids, ['pi', 'pi:lab']);
    assert.equal(prepared.poolMatchInput.model, model);
    const id = `synthetic-${i}-${advisor}`, dir = join(home, 'fixture', id);
    fs.mkdirSync(dir, { recursive: true });
    const receipt = projectAttempt({ job: id, role: role.role, selection_advisor: advisor ? 'advisor' : undefined }, prepared);
    const decoded = decodeJobPlacement(JSON.parse(JSON.stringify({ ...receipt, model: 'other/wrong' })));
    assert.deepEqual([decoded.model, decoded.thinking, decoded.place_key, decoded.pi_args], [model, thinking, key, advisor ? [] : extras]);
    const incompatible = decodeJobPlacement({ ...receipt, placement: { ...prepared, key: 'pi:wrong' } });
    assert.match(incompatible.placement_error, /inconsistent worker placement/);
    assert.equal(incompatible.place, undefined, 'an inconsistent versioned receipt cannot use the compatibility fields');
    const argv = piWorkerArgv(home, dir, decoded, prepared.role, profile, []);
    assert.deepEqual(argv.filter(arg => arg === '--verbose' || arg === '--quiet'), advisor ? [] : extras);
    assert.ok(!argv.includes('--provider'));
    const contract = readContract(dir);
    assert.deepEqual([contract.model, contract.thinking, contract.tab.profile], [model, thinking, profile]);
    assert.deepEqual(['--model', '--thinking'].map(flag => argv[argv.indexOf(flag) + 1]), [model, thinking]);
  }
  const flagged = plan(snapshot, { args: { pi_args: ['--MODELS'] }, advisor: true });
  assert.match(flagged.error.error, /--models is not supported/);
  assert.notDeepEqual(placementIntent(role, { on: 'agy', model: 'Lab/Named' }, context),
    placementIntent(role, { on: 'agy', model: 'lab/Named' }, context), 'CLI model arguments compare literally');
});

test('derived create keys fold only the Pi provider prefix, while explicit keys still reuse', { timeout: 30000 }, async t => {
  const f = await fixture(t), dir = join(f.env.HUD_HOME, 'roles');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'identity-fixture.json'), JSON.stringify({ role: 'identity-fixture', instructions: 'implementer', can_continue: false,
    run: [{ harness: 'pi', model: 'Lab/Configured' }] }));
  const create = (model, request_key) => f.call('hud_create', { role: 'identity-fixture', task: 'Compare synthetic inputs.', model, request_key });
  const original = await create('Lab/A/B:High');
  assert.ok(original.job, JSON.stringify(original));
  assert.equal((await create('LAB/A/B:High')).job, original.job);
  const jobs = [original, await create('Other/A/B:High'), await create('lab/a/B:High'), await create('lab/A/B:high')];
  assert.equal(new Set(jobs.map(j => j.job)).size, 4);
  const receipt = JSON.parse(fs.readFileSync(join(original.task_dir, 'job.json')));
  assert.equal(receipt.model, 'Lab/A/B:High');
  assert.equal(receipt.place_key, 'pi:lab/A/B:High');
  const explicit = await create('Lab/Pinned', 'synthetic-explicit');
  assert.ok(explicit.job, JSON.stringify(explicit));
  assert.equal((await create('Other/New', 'synthetic-explicit')).job, explicit.job);
});

test('optional browser roles stay out of roster and dispatch until enabled, without changing owner definitions', async (t) => {
  const f = await fixture(t), hud = f.env.HUD_HOME;
  const names = async () => (await f.call('hud_roster')).roles.map(({ role }) => role);
  const create = (role) => f.call('hud_create', { role, task: 'Synthetic request.' });
  assert.deepEqual((await names()).filter((name) => ['pro', 'flow'].includes(name)), []);
  const off = await create('pro');
  assert.equal(off.code, 'role_unavailable');
  assert.match(off.reason, /Optional role pro is off.*Control.*role-switches\.json/);

  const registry = roleRegistry(hud, f.root, f.env);
  registry.setOptionalRoleEnabled('pro', true);
  assert.ok((await names()).includes('pro'));
  assert.ok((await create('pro')).job);
  assert.ok(!(await names()).includes('flow'));

  const owner = join(hud, 'roles', 'my-flow.json');
  const body = JSON.stringify({ role: 'flow', harness: 'bro', tool: 'jev-flow', kind: 'video' });
  fs.mkdirSync(join(hud, 'roles'));
  fs.writeFileSync(owner, body);
  const flow = (await f.call('hud_roster', { detail: true })).roles.find(({ role }) => role === 'flow');
  assert.equal(flow.kind, 'video');
  assert.equal(flow.source_file, owner);
  registry.setOptionalRoleEnabled('flow', false);
  assert.ok(!(await names()).includes('flow'));
  assert.equal((await create('flow')).code, 'role_unavailable');
  assert.equal(fs.readFileSync(owner, 'utf8'), body);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(hud, 'role-switches.json'), 'utf8')), { pro: true, flow: false });
  assert.equal(fs.statSync(join(hud, 'role-switches.json')).mode & 0o777, 0o600);
});

test('pro falls back across chatgpt -> gemini -> argon and flow passes kind', { timeout: 45000 }, async (t) => {
  // Four independent dispatches: await their results within a test-only hang guard.
  const wait_ms = 30000;
  const f = await fixture(t);
  enableOptionalRoles(f, 'pro', 'flow');
  fs.writeFileSync(join(f.env.HOME, 'bro-quota-fail'), '');
  const fail1 = await f.call('hud_create', { role: 'pro', request_key: 'pro-1', task: 'Ask 1.' });
  const read1 = await f.call('hud_read', { job: fail1.job, wait_ms });
  assert.equal(read1.state, 'failed');
  assert.match(read1.exit_reason, /quota exceeded/);
  assert.match(read1.exit_reason, /next dispatch will use bro\/gemini/);

  fs.unlinkSync(join(f.env.HOME, 'bro-quota-fail'));
  const ok2 = await f.call('hud_create', { role: 'pro', request_key: 'pro-2', task: 'Ask 2.' });
  const read2 = await f.call('hud_read', { job: ok2.job, wait_ms });
  assert.equal(read2.state, 'closed');
  const gemCmd = f.commands().find((c) => c.command === 'jev-ask' && c.args.includes(ok2.job));
  assert.ok(gemCmd.args.includes('gemini'));

  markExhausted(f.env.HUD_HOME, placeKey({ harness: 'bro', tool: 'jev-ask', provider: 'gemini' }), '429');
  const ok3 = await f.call('hud_create', { role: 'pro', request_key: 'pro-3', task: 'Ask 3.' });
  const read3 = await f.call('hud_read', { job: ok3.job, wait_ms });
  assert.equal(read3.state, 'closed');
  const argonCmd = f.commands().find((c) => c.command === 'jev-aistudio' && c.args.includes(ok3.job));
  assert.ok(argonCmd.args.includes('gemini-4-argon'));

  const flowVid = await f.call('hud_create', { role: 'flow', kind: 'video', request_key: 'flow-vid', task: 'Video; cost: 10 credits' });
  const readVid = await f.call('hud_read', { job: flowVid.job, wait_ms });
  assert.equal(readVid.state, 'closed');
  const flowCmd = f.commands().find((c) => c.command === 'jev-flow' && c.args.includes(flowVid.job));
  assert.equal(flowCmd.args[flowCmd.args.indexOf('--kind') + 1], 'video');
});

// The three launches share a test hang guard, not a 10 s dispatch budget.
test('oracle runs locally on claude fable with oracle.md and falls back to pi architect', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const roster = await f.call('hud_roster', { detail: true });
  const oracle = roster.roles.find((r) => r.role === 'oracle');
  assert.equal(oracle.instructions, 'oracle');
  assert.equal(oracle.can_continue, false);
  assert.equal(oracle.harness, 'cli');
  assert.equal(oracle.agent, 'claude');
  assert.equal(oracle.model, 'fable');
  assert.deepEqual(oracle.run, [
    { harness: 'cli', agent: 'claude', model: 'fable', thinking: 'high' },
    { harness: 'pi', pi_role: 'architect', split: false },
  ]);
  const job = await f.call('hud_create', { role: 'oracle', request_key: 'ora-cli', task: 'Design question?' });
  // Routing only: the supervisor's settling is covered in thin-mcp and cli-judge tests.
  await until(() => f.commands().some((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt' && String(c.args[2]).startsWith(job.job)), t.signal);
  const start = f.commands().find((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'start');
  assert.equal(start.args[4], 'claude');
  assert.deepEqual(start.args.slice(start.args.indexOf('--model'), start.args.indexOf('--model') + 2), ['--model', 'fable']);
  const prompt = f.commands().find((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt');
  assert.equal(start.args[start.args.indexOf('--append-system-prompt-file') + 1], join(bundled, 'instructions/oracle.md'));
  assert.match(prompt.args[3], /^Carry out this brief:\n\nDesign question\?/);

  fs.unlinkSync(join(f.env.PATH, 'claude'));
  const fbRoster = (await f.call('hud_roster', { detail: true })).roles.find((r) => r.role === 'oracle');
  assert.deepEqual(fbRoster.runs_on, { harness: 'pi', pi_role: 'architect', split: false });
  const fbJob = await f.call('hud_create', { role: 'oracle', request_key: 'ora-pi', task: 'Fallback design question?' });
  assert.ok(fbJob.job);
  const fbContract = JSON.parse(fs.readFileSync(join(fbJob.task_dir, 'pi-worker.json'), 'utf8'));
  assert.equal(fbContract.tab?.profile, 'architect');
  assert.equal(fbContract.guard, 'oracle');
  assert.equal(fbContract.instructions, 'oracle');

  const alias = await f.call('hud_create', { role: 'architect', request_key: 'ora-alias', task: 'Alias question?' });
  assert.ok(alias.job);
  assert.equal((await f.call('hud_read', { job: alias.job })).role, 'oracle');
});

test('reviewer uses its CLI instructions; sonic refuses interactive overrides; missing instructions are unsupported', { timeout: 10000 }, async (t) => {
  const f = await fixture(t, { withPi: false });
  // Routing only: the supervisor's settling is covered in thin-mcp and cli-judge tests.
  const sonic = await f.call('hud_create', { role: 'sonic', on: 'claude', task: 'Task.' });
  assert.equal(sonic.code, 'invalid_arguments');
  assert.match(sonic.error, /sonic runs headless on pi only/);
  fs.mkdirSync(join(f.env.HUD_HOME, 'roles'), { recursive: true });
  const run = [{ harness: 'cli', agent: 'claude' }];
  fs.writeFileSync(join(f.env.HUD_HOME, 'roles', 'reviewer.json'), JSON.stringify({ role: 'reviewer', instructions: 'reviewer', can_continue: true, run }));
  const job = await f.call('hud_create', { role: 'reviewer', request_key: 'reviewer-cli', task: 'Task.' });
  const promptOf = () => f.commands().find((c) => c.command === 'herdr' && c.args[0] === 'agent' && c.args[1] === 'prompt' && String(c.args[2]).startsWith(job.job));
  await until(promptOf, t.signal);
  const { args } = f.commands().find((c) => c.args[1] === 'start' && c.args[2] === `${job.job}-primary`);
  assert.equal(args[args.indexOf('--append-system-prompt-file') + 1], join(bundled, 'instructions/reviewer.md'));
  assert.match(promptOf().args[3], /^Carry out this brief:\n\nTask\./);

  // One role, one text on every harness (WORKER-UNIFY): a role whose instruction file is missing has no CLI place.
  fs.writeFileSync(join(f.env.HUD_HOME, 'roles', 'textless.json'), JSON.stringify({
    role: 'textless', instructions: 'textless', can_continue: true, run,
  }));
  const res = await f.call('hud_create', { role: 'textless', request_key: 'unsup-textless', task: 'Task.' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'unsupported_harness');
  assert.match(res.path, /instructions\/textless\.md$/);
});

test('legacy role files including harness: jev load and deleted names are absent', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'legacy-roles-'));
  try {
    const hud = join(dir, 'hud'),
      cwd = join(dir, 'cwd'),
      bin = join(dir, 'bin');
    fs.mkdirSync(join(hud, 'roles'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    for (const cmd of ['pi', 'jev-ask']) fs.writeFileSync(join(bin, cmd), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(
      join(hud, 'roles', 'old-jev.json'),
      JSON.stringify({ role: 'old-jev', harness: 'jev', tool: 'jev-ask', provider: 'gemini' })
    );
    fs.writeFileSync(
      join(hud, 'roles', 'old-pi.json'),
      JSON.stringify({ role: 'old-pi', harness: 'pi', pi_role: 'implementer', split: true, can_continue: true })
    );
    const reg = roleRegistry(hud, cwd, { PATH: bin }, undefined, undefined, bundled);
    const roles = reg.roles();
    for (const deleted of ['architect', 'grok-imp', 'agy-imp', 'claude-imp', 'codex-imp', 'argon', 'gemini', 'flow-video']) {
      assert.equal(roles.has(deleted), false, deleted);
    }
    const oldJev = roles.get('old-jev');
    assert.equal(oldJev.harness, 'bro');
    assert.deepEqual(oldJev.run, [{ harness: 'bro', tool: 'jev-ask', provider: 'gemini' }]);
    const oldPi = roles.get('old-pi');
    assert.equal(oldPi.harness, 'pi');
    assert.deepEqual(oldPi.run, [{ harness: 'pi', pi_role: 'implementer', split: true }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
