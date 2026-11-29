import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { markExhausted, roleRegistry } from '../../dist/roles/roster.js';
import { projectJobFacts } from '../../dist/roles/job-archive.js';
import { archiveJobCold, readColdJobText } from '../../dist/roles/cold-archive.js';
import { getJobIndexCache } from '../../dist/roles/job-index-cache.js';
import { createSettingsFlow } from '../../dist/panel/settings-flow.js';
import { beginNotice, readDeliveryRecord, settleNotice } from '../../dist/utils/delivery-record.js';
import { noticeReader, taskNoticeSource } from '../../dist/workflows/events.js';
import { defaultSettings, loadSettings } from '../../dist/settings.js';
import { SETTING_ROWS, handleSettingsInput, renderSettingsPage, resetSettingsGroup } from '../../dist/render/settings-page.js';
import { cardText, configureFakeDecision, fakeDecisionServer, fallbackRole, fixture, paneList, sonicTask, until, waitFixtureJob, workerFor, writeRepairPreset } from '../helpers/thin-mcp-harness.mjs';
import { writeFixtureFile as write } from '../helpers/thin-mcp-files.mjs';
import { goodTicket, setupWorkflowProject } from '../helpers/workflow-ticket-project.mjs';

const pi = model => ({ harness: 'pi', pi_role: 'implementer', model: `synthetic/${model}`, thinking: 'high' });
const light = { use: 'Small edits on an existing pattern', preset: 'small' };
const standard = { use: 'Ordinary slices' };
const hard = { use: 'Cross-module and process lifecycle work', preset: 'deep' };
const modes = { tab: 'Likely questions or long runs', headless: 'Likely one shot' };
const routing = { light, standard, hard, modes };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const receipt = job => read(join(job.task_dir, 'job.json'));
const create = (f, task, options = {}) => f.call('hud_create', { role: 'imp', task, ...options });
const settings = (f, patch) => write(f.env.HUD_SETTINGS_PATH, JSON.stringify({ autoPrewalk: false, impPlacement: 'auto', roleCaps: { imp: 0 }, ...patch }));
const landRepair = async (f, source) => {
  const module = new URL('../../dist/mcp/thin-main.js', import.meta.url).href;
  const script = `import { dispatchLandRepair } from ${JSON.stringify(module)};
    console.log(await dispatchLandRepair(${JSON.stringify(source.job)}, process.cwd(), 'Synthetic repair.', 'land:test', null));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, env: f.env, encoding: 'utf8' });
  return read(join(f.env.HUD_HOME, 'jobs', stdout.trim(), 'job.json'));
};
function role(f, routing, small = pi('small')) {
  const dir = join(f.env.HUD_HOME, 'roles');
  fs.mkdirSync(dir, { recursive: true });
  write(join(dir, 'imp.json'), JSON.stringify({ role: 'imp', instructions: 'implementer', can_continue: true,
    run: [pi('file-run')], active_preset: 'daily', routing, presets: [
      { name: 'small', run: [small] }, { name: 'deep', run: [pi('deep')] }, { name: 'daily', run: [pi('daily')] },
    ] }));
}
function answer(body, tier, mode) {
  return { answers: body.questions.map(({ name, choices }) => {
    const choice = name === 'tier' ? tier : mode;
    return { name, type: 'choice', choice, confidence: 1,
      probabilities: choices.map(({ value }) => ({ value, probability: value === choice ? 1 : 0 })) };
  }) };
}
async function setup(t, handler, fixtureOpts = {}) {
  const f = await fixture(t, fixtureOpts);
  const api = await fakeDecisionServer(t, handler);
  configureFakeDecision(f, api.baseUrl);
  settings(f);
  return { f, api };
}

test('Imp placement defaults and resets to fixed; legacy switches migrate without writing', async t => {
  const f = await fixture(t);
  assert.equal(defaultSettings().impPlacement, 'fixed');
  assert.ok(SETTING_ROWS.some(row => row.group === 'Models' && row.key === 'impPlacement'));
  const draft = defaultSettings(), selected = SETTING_ROWS.findIndex(row => row.key === 'repairPreset' && row.group === 'Models');
  const state = { draft, selected, impPresets: ['frontier', 'deep'], offset: 0, message: '' };
  const frame = renderSettingsPage(state, 80, 40);
  assert.equal(draft.repairPreset, 'frontier');
  assert.doesNotMatch(frame.lines.join('\n'), /Missing Imp preset/);
  const missing = renderSettingsPage({ ...state, impPresets: ['deep'] }, 80, 40);
  assert.match(missing.lines.join('\n'), /Missing Imp preset frontier \(repairPreset\)/);
  const change = handleSettingsInput(state, { type: 'key', key: 'right' }, frame);
  assert.equal(change.state.draft.repairPreset, 'deep');
  const reset = resetSettingsGroup({ ...change.state.draft, impPlacement: 'even', impEvenPool: ['small'] }, 'Models');
  assert.equal(reset.repairPreset, 'frontier');
  assert.equal(reset.impPlacement, 'fixed');
  assert.deepEqual(reset.impEvenPool, []);
  for (const [raw, expected] of [[{ impRouting: true }, 'auto'], [{ impRouting: false }, 'fixed'],
    [{ impRouting: true, impPlacement: 'even', impEvenPool: ['small'] }, 'even']]) {
    const body = JSON.stringify(raw) + '\n';
    write(f.env.HUD_SETTINGS_PATH, body);
    assert.equal(loadSettings(f.env).impPlacement, expected);
    assert.equal(fs.readFileSync(f.env.HUD_SETTINGS_PATH, 'utf8'), body);
  }
});

test('Even rotates in pool order, skips unavailable presets, wraps around and pins queued placement, retry and repair', async t => {
  const { f, api } = await setup(t, body => answer(body, 'hard', 'tab'));
  role(f, undefined);
  const pool = { impPlacement: 'even', impEvenPool: ['deep', 'missing', 'small'] };
  settings(f, pool);
  const first = await create(f, 'First even placement.');
  assert.equal(first.route.placement, 'even');
  assert.equal(first.route.preset, 'deep');
  assert.equal(first.route.fallback, undefined);
  assert.equal(receipt(first).model, 'synthetic/deep');
  assert.deepEqual(receipt(first).route, first.route);
  assert.match(cardText(workerFor(f, first.job)), /Placement: even · deep/);

  waitFixtureJob(f, 1);
  settings(f, { ...pool, roleCaps: { imp: 1 } });
  const second = await create(f, 'Queue the second even placement.');
  assert.equal(second.state, 'queued');
  assert.equal(second.route.preset, 'small');
  assert.match(second.route.fallback, /Skipped unavailable presets: missing/);
  settings(f, { ...pool, impEvenPool: ['deep'], roleCaps: { imp: 0 } });
  await until(() => receipt(second).dispatch_exit_code === 0, t.signal);
  assert.equal(receipt(second).role, 'imp');
  assert.equal(receipt(second).model, 'synthetic/small');

  write(join(second.task_dir, 'STATUS.json'), JSON.stringify({ state: 'failed', exit_reason: 'Synthetic exit' }));
  const retry = await f.call('hud_create', { retry_of: second.job });
  assert.equal(retry.route.preset, 'small');
  assert.equal(receipt(retry).model, 'synthetic/small');
  write(join(retry.task_dir, 'STATUS.json'), JSON.stringify({ state: 'closed' }));
  const repair = await landRepair(f, retry);
  assert.equal(repair.retry_of, retry.job);
  assert.equal(repair.route.preset, 'small');
  assert.equal(repair.model, 'synthetic/small');

  for (const [impEvenPool, reason] of [[[], /Even pool empty/], [['missing'], /Even pool unavailable/]]) {
    settings(f, { ...pool, impEvenPool });
    const fallback = await create(f, `Even fallback ${reason}.`);
    assert.equal(fallback.route.preset, 'daily');
    assert.match(fallback.route.fallback, reason);
    assert.equal(receipt(fallback).model, 'synthetic/daily');
  }
  assert.equal(api.requests.length, 0);
});

const astra = 'openai/gpt-6.2-astra';
const repairTickets = {
  '01-original.md': goodTicket(1, { status: 'done' }),
  '02-repair.md': goodTicket(2).replace('**Blocked by:** none', '**Blocked by:** none\n**Repairs:** sample/01'),
  '03-frontend.md': goodTicket(3).replace('**Blocked by:** none', '**Blocked by:** none\n**Repairs:** sample/01\n**Role:** frontend-imp'),
};
const evenPool = { impPlacement: 'even', impEvenPool: ['small'] };
const repairNotice = 'Missing Imp preset frontier (repairPreset); repairs use normal placement';
const repairMarker = (f, { job }) => join(f.home, 'flows', 'indexed-delivery', `repair-preset-${job}-${job}.noticed`);
const repairIndex = f => read(join(f.home, 'flows', 'repair-preset-notices.json'));
const dispatchWithoutPane = async (f, request_key) => {
  const module = new URL('../../dist/mcp/dispatch/orchestrator.js', import.meta.url).href;
  const input = { role: 'imp', ticket: 'sample/02', request_key, mode: 'headless' };
  const script = `import { dispatchTicketJob } from ${JSON.stringify(module)};
    console.log(JSON.stringify(await dispatchTicketJob(${JSON.stringify(input)}, undefined)));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, env: f.env, encoding: 'utf8' });
  return JSON.parse(stdout);
};

test('Settings warns for a missing preset only when the registered project has Imp', async t => {
  const f = await setupWorkflowProject(t);
  writeRepairPreset(f);
  settings(f, { repairPreset: 'frontier' });
  const registry = roleRegistry(f.home, f.root, f.env);
  const draft = loadSettings(f.env);
  const selected = SETTING_ROWS.findIndex(row => row.key === 'repairPreset');
  const draw = () => createSettingsFlow(draft, { selected, offset: 0 }, {}, name => registry.roles().get(name))
    .paint(80, 40, () => ({}), () => []).join('\n');
  const file = join(f.root, '.hud', 'project.json'), project = read(file);
  assert.equal(registry.project().registered, true);
  assert.ok(registry.roles().get('imp').presets.some(p => p.name === draft.repairPreset));
  write(file, JSON.stringify({ ...project, roles: ['sonic'] }));
  assert.equal(registry.roles().has('imp'), false);
  assert.doesNotMatch(draw(), /Missing Imp preset/);
  write(file, JSON.stringify({ ...project, roles: ['imp', 'sonic'] }));
  const hidden_presets = registry.roles().get('imp').presets.map(p => p.name);
  fs.mkdirSync(join(f.root, '.hud', 'roles'));
  write(join(f.root, '.hud', 'roles', 'imp.json'), JSON.stringify({ role: 'imp', instructions: 'implementer',
    can_continue: true, run: [pi('daily')], hidden_presets }));
  assert.deepEqual(registry.roles().get('imp').presets, []);
  assert.match(draw(), /Missing Imp preset frontier \(repairPreset\)/);
});

test('Legacy stored roles and create requests use the replacement roles and presets', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 3, secondBlocker: 'none' });
  const aliases = [['frontier-imp', 'imp', 'frontier'], ['prototyper', 'imp', 'neon'], ['innovator', 'oracle', 'carbon']];
  const file = join(f.root, '.hud/tickets/sample.json'), doc = read(file);
  doc.tickets.forEach((ticket, i) => { ticket.role = aliases[i][0]; });
  const raw = JSON.stringify(doc);
  write(file, raw);
  role(f, undefined);
  writeRepairPreset(f);
  writeRepairPreset(f, 'neon', [pi('neon')]);
  fallbackRole(f, 'oracle', [pi('daily')], [{ name: 'carbon', run: [pi('carbon')] }]);
  settings(f, evenPool);
  const started = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 3 });
  assert.ok(started.flow, JSON.stringify(started));
  const jobs = (await f.jobs(started.flow, 3)).map(f.job);
  for (const [i, [alias, canonical, preset]] of aliases.entries()) {
    const stored = jobs.find(job => job.ticket === `sample/0${i + 1}`);
    assert.equal(stored.role, canonical);
    assert.equal(stored.route.preset, preset);
    const direct = await f.call('hud_create', { role: alias, task: `Synthetic ${alias} request.` });
    assert.equal(direct.role, canonical, JSON.stringify(direct));
    assert.equal(direct.route.preset, preset);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const batch = await f.call('hud_create', { role: 'prototyper', items: [{ task: 'Synthetic batch.' }] });
  assert.equal(batch.scale?.role, 'imp', JSON.stringify(batch));
  assert.deepEqual(batch.scale.presets, ['neon']);
});

test('Editing a ticket leaves its legacy-role sibling byte-identical and dispatch uses the current repair preset', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, { secondBlocker: 'none' });
  role(f, undefined);
  settings(f, { ...evenPool, repairPreset: 'small' });
  const file = join(f.root, '.hud/tickets/sample.json');
  const before = fs.readFileSync(file, 'utf8').replace(/("number": 2,[\s\S]*?"status": "ready-for-agent",)/, '$1\n      "role": "frontier-imp",');
  write(file, before);

  const updated = await f.call('hud_tickets', { op: 'update', ticket: 'sample/01', status: 'done' });
  assert.equal(updated.ok, true);
  const after = fs.readFileSync(file, 'utf8');
  const sibling = '    {\n      "number": 2,';
  assert.ok(before.includes(sibling) && after.includes(sibling));
  assert.equal(after.slice(after.indexOf(sibling)), before.slice(before.indexOf(sibling)));
  assert.equal(JSON.parse(after).tickets[1].role, 'frontier-imp');

  settings(f, { ...evenPool, repairPreset: 'deep' });
  const { ticket } = await f.call('hud_tickets', { op: 'get', ticket: 'sample/02' });
  assert.equal(ticket.role, 'imp');
  assert.equal(ticket.preset, 'deep');
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample' });
  const [id] = await f.jobs(flow, 1);
  const job = f.job(id);
  assert.equal(job.role, 'imp');
  assert.equal(job.route.preset, 'deep');
});

test('A ticket with a legacy role dispatches on its explicit stored preset', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  role(f, undefined);
  settings(f, { ...evenPool, repairPreset: 'deep' });
  const file = join(f.root, '.hud/tickets/sample.json'), doc = read(file);
  Object.assign(doc.tickets[0], { role: 'frontier-imp', preset: 'daily' });
  write(file, JSON.stringify(doc));

  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample' });
  const [id] = await f.jobs(flow, 1);
  const job = f.job(id);
  assert.equal(job.role, 'imp');
  assert.equal(job.route.preset, 'daily');
});

test('Main Imp repair tickets escalate ahead of even placement, but retry and land repair keep the source', async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f);
  settings(f, evenPool);
  const main = await f.call('hud_create', { role: 'imp', ticket: 'sample/02' });
  assert.equal(main.role, 'imp');
  assert.equal(main.route.source, 'repair-route');
  assert.equal(main.route.preset, 'frontier');
  const first = receipt(main);
  assert.equal(first.thinking, 'xhigh');
  assert.match(cardText(workerFor(f, main.job)), /Route: repair/);
  assert.equal(projectJobFacts(f.home, main.task_dir, first.job, first, {}).route.source, 'repair-route');
  assert.equal(fs.existsSync(join(f.home, 'even-imp.json')), false);
  write(join(main.task_dir, 'STATUS.json'), JSON.stringify({ state: 'failed', exit_reason: 'Synthetic exit' }));
  const retry = await f.call('hud_create', { retry_of: main.job });
  assert.equal(retry.role, 'imp');
  assert.equal(retry.route.preset, 'frontier');
  assert.equal(receipt(retry).model, astra);
  write(join(retry.task_dir, 'STATUS.json'), JSON.stringify({ state: 'closed' }));
  const gateRepair = await landRepair(f, retry);
  assert.equal(gateRepair.role, 'imp');
  assert.equal(gateRepair.model, astra);
});

test('Ticket queue escalates Imp repairs, but not Frontend Imp repairs', { timeout: 15_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f, 'repair-model');
  fallbackRole(f, 'frontend-imp', [pi('frontend')]);
  settings(f, { ...evenPool, repairPreset: 'repair-model' });
  const launched = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 2, cwd: f.root });
  assert.ok(launched.flow, JSON.stringify(launched));
  const run = () => f.flow(launched.flow);
  await until(() => run().tickets.filter(item => item.job).length >= 2, 5_000)
    .catch(error => assert.fail(`${error}: ${JSON.stringify(run())}`));
  const jobs = run().tickets.map(item => f.job(item.job));
  assert.equal(jobs.find(job => job.ticket === 'sample/02').role, 'imp');
  assert.equal(jobs.find(job => job.ticket === 'sample/02').route.source, 'repair-route');
  assert.equal(jobs.find(job => job.ticket === 'sample/02').route.preset, 'repair-model');
  assert.equal(jobs.find(job => job.ticket === 'sample/03').role, 'frontend-imp');
  assert.equal(jobs.find(job => job.ticket === 'sample/03').model, 'synthetic/frontend');
});

test('Missing, exhausted or untrusted repair presets fall back to Imp placement with a reason', async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  const placement = { ...evenPool, machineCap: 0 };
  settings(f, placement);
  const diagnostic = name => `Missing Imp preset ${name} (repairPreset); repairs use normal placement`;
  const roster = async detail => (await f.call('hud_roster', { detail })).roles.find(r => r.role === 'imp');
  const notices = reply => (reply.changes ?? []).filter(line => line.includes('(repairPreset)'));
  const dispatch = async (label, reason, notice) => {
    const input = { role: 'imp', ticket: 'sample/02', request_key: label };
    const job = await f.call('hud_create', input);
    assert.equal(job.role, 'imp', JSON.stringify(job));
    assert.equal(job.route.placement, 'even');
    assert.match(job.route.fallback, reason);
    assert.equal(receipt(job).model, 'synthetic/small');
    assert.deepEqual(notices(job), notice ? [diagnostic(notice)] : []);
    const replay = await f.call('hud_create', input);
    assert.equal(replay.job, job.job);
    assert.deepEqual(notices(replay), []);
  };
  assert.deepEqual((await roster(false)).diagnostics, [diagnostic('frontier')]);
  assert.deepEqual((await roster(true)).diagnostics, [diagnostic('frontier')]);
  const absent = /Skipped repair preset frontier:.*no longer configured/;
  await dispatch('missing', absent, 'frontier');
  await dispatch('still missing', absent);
  settings(f, { ...placement, repairPreset: 'not-saved' });
  assert.deepEqual((await roster(false)).diagnostics, [diagnostic('not-saved')]);
  await dispatch('different missing preset', /Skipped repair preset not-saved:.*no longer configured/, 'not-saved');
  settings(f, placement);
  writeRepairPreset(f);
  assert.equal((await roster(false)).diagnostics, undefined);
  write(join(f.env.HOME, 'quota-pi-model'), astra);
  await dispatch('startup quota', /Skipped repair preset frontier:.*HTTP 429/);
  markExhausted(f.home, `pi:${astra}`, 'HTTP 429 synthetic quota');
  await dispatch('quota', /Skipped repair preset frontier:.*exhausted/);
  writeRepairPreset(f, 'frontier', [{ harness: 'cli', agent: 'claude', model: 'synthetic/untrusted' }]);
  write(join(f.env.CLAUDE_CONFIG_DIR, '.claude.json'), '{}');
  await dispatch('trust', /Skipped repair preset frontier:.*trusted/);
  role(f, undefined);
  await dispatch('missing again after resolution', absent, 'frontier');
});

test('main pulls an archived fallback once after a successful ordinary repair while main is absent', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets, fixtureOptions: { inHerdr: false } });
  role(f, undefined);
  settings(f, { ...evenPool, machineCap: 0 });
  paneList(f);
  const fallback = await dispatchWithoutPane(f, 'missing while away');
  assert.match(fallback.route?.fallback, /Skipped repair preset frontier:.*no longer configured/, JSON.stringify(fallback));
  assert.equal(readDeliveryRecord(repairMarker(f, fallback)).state, 'pending');
  writeRepairPreset(f);
  const restored = await dispatchWithoutPane(f, 'restored while away');
  assert.equal(restored.route?.source, 'repair-route', JSON.stringify(restored));
  assert.equal(restored.route.preset, 'frontier');
  assert.equal(readDeliveryRecord(repairMarker(f, fallback)).state, 'pending');
  role(f, undefined);
  const second = await dispatchWithoutPane(f, 'missing again while away');
  await dispatchWithoutPane(f, 'same missing episode while away');
  archiveJobCold(f.home, fallback.task_dir, fallback.job, receipt(fallback), { state: 'closed' }, Date.now());
  fs.rmSync(fallback.task_dir, { recursive: true });
  assert.ok((await readColdJobText(f.home, fallback.job))?.entries.has('job.json'));

  // The reconnecting pull client sees main in its live pane inventory; keep the push fixture offline.
  const pane = 'w4E:p1', source = taskNoticeSource(f.home, pane, f.root);
  const pull = noticeReader(f.home, pane, f.root, f.env, async () => ({
    panes: [{ pane_id: pane, agent: 'claude', cwd: f.root }], workerPanes: new Set(),
  }));
  const events = await source(pull);
  assert.deepEqual(events.map(event => [event.marker, event.line]), [fallback, second].map(job => [repairMarker(f, job), repairNotice]));
  for (const event of events) {
    assert.equal(beginNotice(event), true);
    assert.equal(settleNotice(event, 'sent', 'mcp-changes'), true);
  }
  assert.deepEqual(await source(pull), []);
});

test('an oversized first repair fallback receipt is delivered once and later fallbacks do not repeat it', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  settings(f, { ...evenPool, machineCap: 0 });
  paneList(f);
  const fallback = await dispatchWithoutPane(f, 'missing with a large receipt');
  assert.match(fallback.route?.fallback, /Skipped repair preset frontier:.*no longer configured/, JSON.stringify(fallback));
  const jobFile = join(fallback.task_dir, 'job.json');
  write(jobFile, JSON.stringify({ ...read(jobFile), stderr_tail: 'x'.repeat(70_000) }));
  assert.equal(getJobIndexCache(f.home).readJob(fallback.job).status, 'truncated');
  assert.equal(readDeliveryRecord(repairMarker(f, fallback)).state, 'pending');
  archiveJobCold(f.home, fallback.task_dir, fallback.job, receipt(fallback), { state: 'closed' }, Date.now());
  fs.rmSync(fallback.task_dir, { recursive: true });

  paneList(f, f.env.HERDR_PANE_ID);
  // Either transport may win. Count only the repair notice across both, and verify its original marker.
  const prompts = () => f.fakeLog().filter(c => c.command === 'herdr' && c.args.join(' ') === `agent prompt ${f.env.HERDR_PANE_ID} ${repairNotice}`);
  const pulled = (await f.call('hud_roster')).changes?.filter(line => line === repairNotice) ?? [];
  await until(() => readDeliveryRecord(repairMarker(f, fallback)).state === 'accepted', t.signal);
  assert.equal(pulled.length + prompts().length, 1);
  const later = await create(f, 'Still missing.', { ticket: 'sample/02' });
  assert.match(later.route?.fallback, /Skipped repair preset frontier:.*no longer configured/);
  assert.ok(!later.changes?.includes(repairNotice));
  assert.ok(!(await f.call('hud_roster')).changes?.includes(repairNotice));
  assert.equal(readDeliveryRecord(repairMarker(f, later)).state, 'pending');
  assert.equal(pulled.length + prompts().length, 1);
});

test('a repair preset deleted while queued falls back and notifies main once after restoration', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f);
  settings(f, { ...evenPool, pools: { gpt: 1 } });
  const busy = await create(f, 'Occupy the repair pool.', { model: 'openai/gpt-fixture' });
  assert.equal(busy.state, 'working');
  const queued = await create(f, 'Wait for the repair pool.', { ticket: 'sample/02' });
  assert.equal(queued.state, 'queued');
  assert.equal(queued.route.source, 'repair-route');
  paneList(f); // The queue starts the fallback with no main available.
  role(f, undefined);
  // Wake the watcher without giving a stale GPT plan a slot.
  settings(f, { ...evenPool, pools: { gpt: 1 }, machineCap: 5 });
  await until(() => receipt(queued).dispatch_exit_code === 0, 8000, 'queued fallback did not launch');
  assert.equal(receipt(queued).model, 'synthetic/small');
  assert.match(receipt(queued).route.fallback, /Skipped repair preset frontier:.*no longer configured/);
  const marker = repairMarker(f, queued);
  assert.equal(readDeliveryRecord(marker).state, 'pending');
  writeRepairPreset(f);
  settings(f, { ...evenPool, pools: { gpt: 2 }, machineCap: 5 });
  const restored = await dispatchWithoutPane(f, 'restored before push');
  assert.equal(restored.route?.source, 'repair-route', JSON.stringify(restored));
  assert.equal(restored.route.preset, 'frontier');
  assert.equal(readDeliveryRecord(marker).state, 'pending');

  const pane = 'w4E:p9';
  paneList(f, pane);
  f.drop(); // Reconnect the watcher to Herdr so the new pane inventory is reconciled.
  const prompts = () => f.fakeLog().filter(c => c.command === 'herdr' && c.args.join(' ') === `agent prompt ${pane} ${repairNotice}`);
  await until(() => readDeliveryRecord(marker).state === 'accepted', 12_000, 'main was not notified');
  assert.equal(prompts().length, 1);
  assert.ok(!(await f.call('hud_roster')).changes?.includes(repairNotice));
});

test('a queued repair using the restored preset ends the missing episode without spending its notice', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f);
  settings(f, { ...evenPool, pools: { gpt: 1 } });
  await create(f, 'Occupy the repair pool.', { model: 'openai/gpt-fixture' });
  const queued = await create(f, 'Wait for the repair pool.', { ticket: 'sample/02' });
  assert.equal(queued.state, 'queued', JSON.stringify(queued));
  paneList(f);
  const watcherFile = join(f.home, 'watch.pid');
  await until(() => fs.existsSync(watcherFile), t.signal);
  const watcher = Number(fs.readFileSync(watcherFile, 'utf8'));
  assert.ok(watcher > 1 && watcher !== process.pid);
  // Freeze the fixture's background consumer so this test chooses the exact queue-start observation.
  process.kill(watcher, 'SIGSTOP');
  try {
    settings(f, { ...evenPool, pools: { gpt: 1 }, repairPreset: 'not-saved' });
    const missing = await dispatchWithoutPane(f, 'missing before queued launch');
    assert.equal(repairIndex(f).pending[0].job, missing.job);
    settings(f, { ...evenPool, pools: { gpt: 2 }, machineCap: 5 });
    const module = new URL('../../dist/mcp/dispatch/orchestrator.js', import.meta.url).href;
    const script = `import { startQueuedJob } from ${JSON.stringify(module)};
      console.log(JSON.stringify(await startQueuedJob(${JSON.stringify(queued.job)}, () => {}, { occupied: new Map() })));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: f.root, env: f.env });
    assert.equal(JSON.parse(stdout).started, true, stdout);
    assert.equal(receipt(queued).route.source, 'repair-route');
    assert.deepEqual(repairIndex(f).missing, []);
    settings(f, { ...evenPool, repairPreset: 'not-saved' });
    const again = await dispatchWithoutPane(f, 'missing after healthy queued launch');
    await dispatchWithoutPane(f, 'same missing episode');
    assert.deepEqual(repairIndex(f).pending.map(e => e.job), [missing.job, again.job]);
  } finally { process.kill(watcher, 'SIGCONT'); }
});

test('queued repair waits for a full pool and falls back on exhaustion or startup quota', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f);
  settings(f, { ...evenPool, pools: { gpt: 1 } });
  const busy = await create(f, 'Occupy the repair pool.', { model: 'openai/gpt-fixture' });
  assert.equal(busy.state, 'working');
  const enqueue = task => create(f, task, { ticket: 'sample/02' });
  const exhausted = await enqueue('Keep this exhausted repair brief.');
  assert.equal(exhausted.state, 'queued');
  assert.match(exhausted.reason, /pool gpt is full/);
  assert.equal(exhausted.route.source, 'repair-route');
  assert.deepEqual(receipt(exhausted).attempts, []);
  markExhausted(f.home, `pi:${astra}`, 'HTTP 429 synthetic quota');
  settings(f, { ...evenPool, pools: { gpt: 1 }, machineCap: 5 });
  const checkFallback = async (job, task, why) => {
    await until(() => receipt(job).dispatch_exit_code !== null, 8000,
      'queued repair did not launch').catch(error => assert.fail(`${error}; ${JSON.stringify(receipt(job))}`));
    const ran = receipt(job);
    assert.equal(ran.dispatch_exit_code, 0, JSON.stringify(ran.attempts));
    assert.equal(ran.model, 'synthetic/small');
    assert.equal(ran.route.placement, 'even');
    assert.match(ran.route.fallback, why);
    assert.match(fs.readFileSync(join(job.task_dir, 'brief.md'), 'utf8'), task);
  };
  await checkFallback(exhausted, /Keep this exhausted repair brief/, /Skipped repair preset frontier:.*exhausted/);
  fs.rmSync(join(f.home, 'exhausted.json'));
  const startup = await enqueue('Keep this startup repair brief.');
  assert.equal(startup.state, 'queued');
  assert.deepEqual(receipt(startup).attempts, []);
  write(join(f.env.HOME, 'quota-pi-model'), astra);
  settings(f, { ...evenPool, pools: { gpt: 2 } });
  await checkFallback(startup, /Keep this startup repair brief/, /Skipped repair preset frontier:.*HTTP 429/);
  assert.match(receipt(startup).attempts[0].reason, /HTTP 429/);
});

test('queued repair with a caller scout falls back on pre-input quota refusal after scouting', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: repairTickets });
  role(f, undefined);
  writeRepairPreset(f);
  sonicTask(f);
  settings(f, { ...evenPool, pools: { gpt: 1 } });
  const busy = await create(f, 'Occupy the repair pool.', { model: 'openai/gpt-fixture' });
  assert.equal(busy.state, 'working');
  const task = 'Keep this scouted repair brief.';
  const target = await create(f, task, { ticket: 'sample/02', scouts: [{ kind: 'code', ask: 'Find the synthetic entry point.' }] });
  assert.equal(target.state, 'queued');
  assert.equal(target.route.source, 'repair-route');

  settings(f, { ...evenPool, pools: { gpt: 2 } });
  let scout;
  await until(() => (scout = f.commands().find(c => c.command === 'pi' && c.dir)), t.signal);
  const { job: scoutId, parent_job } = read(join(scout.dir, 'job.json'));
  assert.equal(parent_job, target.job);
  assert.deepEqual(receipt(target).attempts, []);
  write(join(f.env.HOME, 'quota-pi-model'), astra);
  write(join(scout.dir, 'release-sonic'), '');

  await until(() => receipt(target).dispatch_exit_code !== null, t.signal);
  const ran = receipt(target);
  assert.equal(ran.dispatch_exit_code, 0, JSON.stringify({ attempts: ran.attempts, stderr: ran.stderr_tail }));
  assert.equal(ran.model, 'synthetic/small');
  assert.equal(ran.route.placement, 'even');
  assert.match(ran.route.fallback, /Skipped repair preset frontier:.*HTTP 429/);
  assert.equal(ran.attempts.length, 2);
  assert.deepEqual(ran.from_jobs, [scoutId]);
  assert.equal(ran.prewalk[0].result, 'attached');
  const brief = fs.readFileSync(join(target.task_dir, 'brief.md'), 'utf8');
  assert.ok(brief.startsWith(`${task}\n`));
  const prompts = f.commands().filter(({ args }) => args[0] === 'agent' && args[1] === 'prompt' && args[2] === `${target.job}-primary`);
  assert.deepEqual(prompts.map(({ args }) => args[3]), [`Carry out this brief:\n\n${brief}`]);
});

test('Queued Imp even launch rotates from its pinned preset on quota refusal', async t => {
  const f = await fixture(t);
  role(f, undefined);
  waitFixtureJob(f, 1);
  const pool = { impPlacement: 'even', impEvenPool: ['deep', 'small', 'daily'], roleCaps: { imp: 1 } };
  settings(f, pool);
  write(join(f.env.HOME, 'quota-pi-model'), 'synthetic/deep');
  const queued = await create(f, 'Queued even quota refusal.');
  assert.equal(queued.state, 'queued');
  assert.equal(queued.route.preset, 'deep');
  settings(f, { ...pool, roleCaps: { imp: 2 } });
  await until(() => receipt(queued).dispatch_exit_code !== null, 8000);
  const ran = receipt(queued);
  assert.equal(ran.dispatch_exit_code, 0, JSON.stringify(ran.attempts));
  assert.equal(ran.job, queued.job);
  assert.equal(ran.role, 'imp');
  assert.equal(ran.route.preset, 'small');
  assert.match(ran.route.fallback, /Skipped preset deep: invalid_request: HTTP 429/);
  assert.equal(ran.model, 'synthetic/small');
  assert.equal(ran.attempts.length, 2);
});

test('ticket queues honor a named preset without running Imp even or auto placement', { timeout: 20_000 }, async t => {
  for (const impPlacement of ['even', 'auto']) await t.test(impPlacement, async t => {
    const f = await setupWorkflowProject(t, { count: 0 });
    const api = await fakeDecisionServer(t, body => answer(body, 'hard', 'tab'));
    configureFakeDecision(f, api.baseUrl);
    role(f, routing);
    settings(f, { impPlacement, impEvenPool: ['deep'] });
    const added = await f.call('hud_tickets', { op: 'add', feature: 'sample', tickets: [
      { title: 'Synthetic work', blocked_by: [], what: 'Implement a synthetic change.', acceptance: ['Checked'], preset: 'deep' },
    ] });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(f.ticketRecord(1).preset, 'deep');
    const updated = await f.call('hud_tickets', { op: 'update', ticket: 'sample/01', preset: 'small' });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const launch = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1 });
    assert.ok(launch.flow, JSON.stringify(launch));
    const [id] = await f.jobs(launch.flow, 1);
    const job = f.job(id);
    assert.equal(job.model, 'synthetic/small');
    assert.equal(job.preset, 'small');
    assert.equal(job.route.source, 'caller');
    assert.equal(job.route.placement, undefined);
    assert.equal(fs.existsSync(join(f.home, 'even-imp.json')), false);
    assert.equal(api.requests.length, 0);
  });
});

test('one-file brief chooses light/headless and cross-module brief chooses hard/tab; inputs are bounded metadata', async t => {
  const { f, api } = await setup(t, body => JSON.stringify(body).includes('Cross-module rewrite')
    ? answer(body, 'hard', 'tab') : answer(body, 'light', 'headless'));
  role(f, routing);
  write(join(f.root, 'doc.md'), 'Synthetic private body.');
  const ticketDir = join(f.root, '.scratch', 'sample', 'issues');
  fs.mkdirSync(ticketDir, { recursive: true });
  write(join(ticketDir, '01-doc.md'), '# 01: Synthetic ticket body');
  const doc = await create(f, 'Adjust one line in doc.md.', { ticket: 'sample/01', context_files: ['doc.md'] });
  assert.deepEqual(doc.route, { tier: 'light', mode: 'headless', reason: `${light.use}; ${modes.headless}`, source: 'decision' });
  assert.equal(receipt(doc).model, 'synthetic/small');
  assert.equal(receipt(doc).headless, true);
  assert.deepEqual(receipt(doc).route, doc.route);
  assert.deepEqual((await f.call('hud_read', { job: doc.job })).route, doc.route);
  assert.match(cardText(workerFor(f, doc.job)), /Route: light · headless/);
  assert.equal(f.commands().some(({ args }) => args[0] === 'tab' && args[1] === 'create'), false);

  const wire = api.requests[0];
  const { facts } = wire.input[0].content.find(row => row.data?.facts).data;
  assert.deepEqual(facts, { ticket: '# 01: Synthetic ticket body', context_files: [{ name: 'doc.md', bytes: 23 }] });
  assert.doesNotMatch(JSON.stringify(wire), /Synthetic private body|synthetic\/small|synthetic\/daily/);
  assert.deepEqual(wire.questions.map(q => q.name), ['tier', 'mode']);

  const complex = await create(f, 'Cross-module rewrite of the launch lifecycle.');
  assert.equal(complex.route.tier, 'hard');
  assert.equal(complex.route.mode, 'tab');
  assert.equal(receipt(complex).model, 'synthetic/deep');
  assert.equal(api.requests.length, 2);
});

test('shipped light uses Antigravity headless; a harness without headless support uses a tab', async t => {
  const { f } = await setup(t, body => answer(body, 'light', 'headless'));
  f.overrideBin('agy', `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes('--output-format') || args[args.indexOf('--output-format') + 1] !== 'stream-json' || args.at(-2) !== '-p') process.exit(1);
console.log(JSON.stringify({ event: 'init', conversation_id: 'synthetic-routing' }));
`);
  const doc = await create(f, 'Fix one line in the guide.');
  assert.equal(doc.route.tier, 'light');
  assert.equal(doc.route.mode, 'headless');
  assert.equal(doc.route.mode_reason, undefined);
  assert.equal(receipt(doc).model, 'gemini-4-hydrogen-high');
  assert.equal(receipt(doc).cli.agent, 'agy');
  const output = join(doc.task_dir, 'stdout.jsonl');
  await until(() => fs.readFileSync(output, 'utf8').includes('synthetic-routing'), t.signal);
  assert.equal(f.commands().some(({ args }) => args[0] === 'tab' && args[1] === 'create'), false);

  role(f, routing, { harness: 'cli', agent: 'codex', model: 'synthetic-small' });
  const tab = await create(f, 'Fix a different line in the guide.');
  assert.equal(tab.route.tier, 'light');
  assert.equal(tab.route.mode, 'tab');
  assert.match(tab.route.mode_reason, /headless/);
  assert.equal(receipt(tab).cli.agent, 'codex');
});

test('explicit tab on a non-continuable role asks only for tier', async t => {
  const { f, api } = await setup(t, body => answer(body, 'light', 'headless'));
  role(f, routing);
  const { result: listed } = await f.rpc('tools/list');
  assert.deepEqual(listed.tools.find(tool => tool.name === 'hud_create').inputSchema.properties.mode.enum, ['tab', 'headless']);
  const file = join(f.env.HUD_HOME, 'roles', 'imp.json');
  write(file, JSON.stringify({ ...read(file), can_continue: false }));
  const job = await create(f, 'Pin this edit to a tab.', { mode: 'tab' });
  assert.deepEqual(api.requests[0]?.questions.map(q => q.name), ['tier']);
  assert.equal(job.route.tier, 'light');
  assert.equal(job.route.mode, 'tab');
  assert.equal(job.route.reason, `${light.use}; ${modes.tab}`);
  assert.equal(receipt(job).headless, undefined);
});

test('a winning role without routing never asks; unlisted tiers are not offered or accepted', async t => {
  const { f, api } = await setup(t, body => answer(body, 'light', 'tab'));
  role(f, undefined);
  assert.equal((await create(f, 'An owner role without routing.')).route, undefined);
  assert.equal(api.requests.length, 0);
  role(f, { standard, modes });
  const invalid = await create(f, 'The stub returns an unoffered tier.');
  assert.deepEqual(api.requests[0].questions[0].choices.map(c => c.value), ['standard', 'NONE']);
  assert.equal(invalid.route.tier, 'standard');
  assert.equal(invalid.route.source, 'default');
  assert.match(invalid.route.reason, /invalid/);
  assert.equal(receipt(invalid).model, 'synthetic/daily');
});

test('disabled, exhausted, and pre-input failures fall back to the active preset in a tab', async t => {
  const { f, api } = await setup(t, body => answer(body, 'light', 'headless'));
  role(f, routing, { harness: 'cli', agent: 'agy', model: 'synthetic-small' });
  const harnesses = join(f.env.HUD_HOME, 'harnesses.json');
  write(harnesses, JSON.stringify({ disabled: ['cli:agy'] }));
  const off = await create(f, 'Small work with disabled tier.');
  write(harnesses, '{}');
  write(join(f.env.HOME, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ trustedWorkspaces: [] }));
  const failed = await create(f, 'Small work with a refused launch.');
  assert.equal(failed.attempts.length, 2);
  assert.match(failed.attempts[0].reason, /has not trusted/);
  markExhausted(f.env.HUD_HOME, 'cli:agy:synthetic-small', 'rate limit');
  const quota = await create(f, 'Small work with exhausted quota.');
  assert.equal(quota.attempts.length, 1);
  for (const result of [off, failed, quota]) {
    assert.equal(result.route.source, 'decision');
    assert.equal(result.route.tier, 'standard');
    assert.equal(result.route.mode, 'tab');
    assert.match(result.route.fallback, /light.*standard/);
    assert.equal(receipt(result).model, 'synthetic/daily');
  }
  assert.equal(api.requests.length, 3);
});

test('a pre-input headless launch failure falls through to a tab on the standard preset', async t => {
  const { f } = await setup(t, body => answer(body, 'light', 'headless'));
  role(f, routing, { ...pi('small'), mcp: true });
  const result = await create(f, 'Small work with a refused headless launch.');
  assert.equal(result.attempts.length, 2);
  assert.match(result.attempts[0].reason, /attachment is missing/);
  assert.equal(result.route.tier, 'standard');
  assert.equal(result.route.mode, 'tab');
  assert.match(result.route.fallback, /light.*standard/);
  assert.equal(receipt(result).headless, undefined);
  assert.equal(receipt(result).model, 'synthetic/daily');
});

const headlessRejectProbe = `
  import fs from 'node:fs';
  import { join } from 'node:path';
  import { syncBuiltinESMExports } from 'node:module';
  const open = fs.openSync;
  fs.openSync = function(path, ...rest) {
    if (typeof path === 'string' && path.endsWith('stdout.jsonl') && fs.existsSync(join(process.env.HOME, 'fail-headless-open'))) {
      throw new Error('Synthetic headless runner pre-input failure');
    }
    return open.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
`;

test('standard/headless falls back to the active tab on validation or pre-input rejection', async t => {
  const { f } = await setup(t, body => answer(body, 'standard', 'headless'), { probe: headlessRejectProbe });
  role(f, routing);
  const rejectFlag = join(f.env.HOME, 'fail-headless-open');
  write(rejectFlag, '');
  for (const [task, options, attempts] of [['Invalid in headless.', { pi_args: ['--session-dir', f.root] }, 1], ['Headless launch rejected.', {}, 2]]) {
    const job = await create(f, task, options);
    assert.equal(job.state, 'working', JSON.stringify(job));
    assert.equal(job.attempts.length, attempts);
    assert.equal(job.route.tier, 'standard');
    assert.equal(job.route.mode, 'tab');
    assert.equal(receipt(job).model, 'synthetic/daily');
  }
  const pinned = await create(f, 'Pinned headless launch rejected.', { mode: 'headless' });
  assert.equal(pinned.state, 'failed');
  assert.equal(pinned.attempts.length, 1);
  fs.rmSync(rejectFlag, { force: true });
  f.overrideBin('pi', '#!/bin/sh\necho "Received prompt"; exit 1\n');
  const delivered = await create(f, 'Failure after input reached pi.');
  await until(() => read(join(delivered.task_dir, 'STATUS.json')).state === 'failed', t.signal);
  assert.equal(receipt(delivered).route.mode, 'headless');
  assert.equal(receipt(delivered).attempts.length, 1);
});

test('an unanswered tab fallback is retryable for direct creates but waits for ticket admission', { timeout: 30_000 }, async t => {
  let responding = false;
  const f = await setupWorkflowProject(t, { count: 1, fixtureOptions: {
    probe: headlessRejectProbe, herdrPing: reply => { if (responding) reply(); },
  } });
  const api = await fakeDecisionServer(t, body => answer(body, 'standard', 'headless'));
  configureFakeDecision(f, api.baseUrl);
  role(f, routing);
  settings(f);
  write(join(f.env.HOME, 'fail-headless-open'), '');

  const direct = () => create(f, 'Synthetic direct fallback.', { request_key: 'direct-fallback', isolation: 'worktree' });
  const reply = await direct();
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'herdr_no_answer');
  assert.equal(reply.retryable, true);
  assert.deepEqual(fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[0-9a-f]{16}$/.test(id)), []);
  assert.deepEqual(fs.readdirSync(`${f.root}-wt`), []);

  const module = new URL('../../dist/mcp/dispatch/orchestrator.js', import.meta.url).href;
  const script = `import { dispatchTicketJob } from ${JSON.stringify(module)};
    console.log(JSON.stringify(await dispatchTicketJob({ role: 'imp', ticket: 'sample/01', request_key: 'queued-fallback' }, process.env.HERDR_PANE_ID)));`;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(headlessRejectProbe)}`, '--input-type=module', '-e', script,
  ], { cwd: f.root, env: f.env, encoding: 'utf8' });
  const queued = JSON.parse(stdout);
  assert.equal(queued.queued, true, stdout);
  assert.match(read(join(queued.task_dir, 'STATUS.json')).reason, /Herdr did not answer ping; retrying/);
  assert.match(receipt(queued).attempts[0].reason, /Synthetic headless runner pre-input failure/);
  assert.equal(f.socketRequests.some(req => req.method === 'agent.start'), false);

  responding = true;
  assert.equal((await direct()).state, 'working');
  await until(() => receipt(queued).dispatch_exit_code === 0, t.signal);
});

test('API error and timeout are visible; explicit headless wins and asks only for tier', { timeout: 18000 }, async t => {
  const { f, api } = await setup(t, (body, n) => n === 1 ? { status: 400 }
    : n === 2 ? new Promise(() => {}) : answer(body, 'light', 'tab'));
  role(f, routing);
  for (const [task, reason] of [['Synthetic API error dispatch.', /unavailable/], ['Synthetic timeout dispatch.', /timed out/]]) {
    const result = await create(f, task);
    assert.equal(result.route.source, 'default');
    assert.equal(result.route.mode, 'tab');
    assert.match(result.route.reason, reason);
    assert.equal(receipt(result).model, 'synthetic/daily');
  }
  const explicit = await create(f, 'Explicit headless dispatch.', { mode: 'headless' });
  assert.deepEqual(api.requests[2].questions.map(q => q.name), ['tier']);
  assert.equal(explicit.route.tier, 'light');
  assert.equal(explicit.route.mode, 'headless');

  settings(f, { impPlacement: 'fixed' });
  const off = await create(f, 'Fixed placement dispatch.');
  assert.deepEqual(off.route, { tier: 'standard', mode: 'tab', source: 'default', reason: 'Imp routing is off', preset: 'daily' });
  assert.equal(receipt(off).model, 'synthetic/daily');
  const offExplicit = await create(f, 'Disabled setting with explicit headless.', { mode: 'headless' });
  assert.equal(offExplicit.route.mode, 'headless');
  assert.equal(api.requests.length, 3);
});

test('queued promotion, retry and explicit overrides keep the expected Imp placement', async t => {
  const { f, api } = await setup(t, body => JSON.stringify(body).includes('One-shot')
    ? answer(body, 'light', 'headless') : answer(body, 'hard', 'tab'));
  role(f, routing);
  waitFixtureJob(f, 1);
  settings(f, { roleCaps: { imp: 1 } });
  const queued = await create(f, 'Synthetic queued work.');
  assert.equal(queued.state, 'queued');
  assert.equal(queued.route.tier, 'hard');
  settings(f, { roleCaps: { imp: 0 } });
  await until(() => receipt(queued).dispatch_exit_code === 0, t.signal);
  assert.equal(receipt(queued).role, 'imp');
  assert.equal(receipt(queued).model, 'synthetic/deep');
  assert.equal(api.requests.length, 1);

  const routed = await create(f, 'Synthetic routed work.');
  assert.equal(routed.role, 'imp');
  assert.equal(receipt(routed).model, 'synthetic/deep');
  write(join(routed.task_dir, 'STATUS.json'), JSON.stringify({ state: 'failed', exit_reason: 'Synthetic exit' }));
  const retry = await f.call('hud_create', { retry_of: routed.job });
  assert.equal(retry.route?.tier, 'hard', JSON.stringify(retry));
  assert.equal(receipt(retry).model, 'synthetic/deep');
  assert.equal(api.requests.length, 2);

  const manual = await f.call('hud_create', { retry_of: routed.job, model: 'synthetic/manual', request_key: 'manual-imp-retry' });
  assert.equal(receipt(manual).model, 'synthetic/manual');
  assert.equal(api.requests.length, 2);

  const headless = await create(f, 'One-shot for a small edit.');
  assert.equal(headless.route.mode, 'headless');
  assert.equal(receipt(headless).model, 'synthetic/small');
});

test('land repair of a light job in grace starts a standard replacement without a decision', async t => {
  const { f, api } = await setup(t, body => answer(body, 'light', 'tab'));
  role(f, routing);
  const lightJob = await create(f, 'One-file synthetic repair source.', { experiment: 'synthetic-speed', arm: 'light' });
  write(join(lightJob.task_dir, 'STATUS.json'), JSON.stringify({ state: 'idle_grace' }));
  const job = await landRepair(f, lightJob);
  assert.notEqual(job.job, lightJob.job);
  assert.equal(job.retry_of, lightJob.job);
  assert.equal(job.experiment, 'synthetic-speed');
  assert.equal(job.arm, 'light');
  assert.equal(job.route.tier, 'standard');
  assert.equal(job.route.mode, 'tab');
  assert.equal(job.model, 'synthetic/daily');
  assert.equal(api.requests.length, 1);
});
