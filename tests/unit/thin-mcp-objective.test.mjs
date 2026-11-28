import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HomePortfolioCollector } from '../../dist/collectors/home-portfolio.js';
import { decodeObjectiveDoc, encodeObjectiveDoc, readObjectives, readObjectiveSource } from '../../dist/collectors/objectives.js';
import { bootstrapRequestNo } from '../../dist/mcp/local-objectives.js';
import { readTicketWrites } from '../../dist/tickets/store.js';
import { PiRoleClient } from '../../dist/harness/pi/role-client.js';
import { fixture, resultValue } from '../helpers/thin-mcp-harness.mjs';

const jsonRel = '.hud/objectives.json';
async function objectiveFixture(t, probe) {
  const f = await fixture(t, { inHerdr: false, probe }), cwd = fs.realpathSync(f.root), home = f.env.HUD_HOME;
  const git = (...args) => execFileSync('git', args, { cwd, env: f.env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'example@hud.invalid');
  fs.writeFileSync(join(home, 'projects.json'), JSON.stringify({ version: 1, projects: [{ root: cwd }] }));
  const call = (args) => f.call('hud_objective', { cwd, ...args });
  const raw = async (args, id) => (await f.rpc('tools/call', { name: 'hud_objective', arguments: { cwd, ...args },
    _meta: { 'x-codex-turn-metadata': { thread_id: id } } })).result;
  const path = join(cwd, jsonRel);
  const bytes = () => fs.readFileSync(path, 'utf8');
  return { ...f, cwd, home, path, git, call, raw, bytes, toolsCall: f.call, doc: () => JSON.parse(bytes()) };
}

async function rejects(f, args, message) {
  const result = await f.raw(args, 'synthetic-caller');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, message);
}

test('hud_objective writes canonical JSON, touches only supplied fields and keeps v1 objective receipts', async (t) => {
  const f = await objectiveFixture(t), { cwd, home, path, doc, bytes } = f, events = join(home, 'events');
  const { tools } = (await f.rpc('tools/list')).result;
  const tool = tools.find(({ name }) => name === 'hud_objective');
  assert.ok(tool.inputSchema.properties.waits_on && tool.inputSchema.properties.confirm);
  const set = (args) => f.call({ op: 'set', id: 'measure', ...args });
  const project = (args) => f.call({ op: 'project', ...args });
  assert.equal(readObjectiveSource(cwd).kind, 'absent');
  await project({ priority: 'high', stance: 'active' });
  assert.deepEqual(doc(), { version: 1, stance: 'active', priority: 'high', last_request_no: 0, objectives: [], requests: [] });
  const firstSet = { title: 'Measure sample', state: 'active', next: 'Observe' };
  assert.equal((await set(firstSet)).change, 'created');
  const [first] = doc().objectives, original = bytes(), stat = fs.statSync(path, { bigint: true });
  assert.deepEqual(Object.keys(doc()), ['version', 'stance', 'priority', 'last_request_no', 'objectives', 'requests']);
  assert.deepEqual(Object.keys(first), ['id', 'title', 'state', 'next', 'evidence', 'features', 'declared_at']);
  assert.deepEqual(Object.keys(first.next), ['text', 'written_at']);
  assert.equal(first.declared_at, first.next.written_at);
  assert.equal((await set(firstSet)).changed, false);
  assert.equal(bytes(), original);
  assert.equal(fs.statSync(path, { bigint: true }).ino, stat.ino);
  assert.equal(fs.statSync(path, { bigint: true }).mtimeNs, stat.mtimeNs);
  assert.equal((await set({ confirm: ['next'] })).changed, true);
  const [confirmed] = doc().objectives;
  assert.equal(confirmed.next.text, first.next.text);
  assert.notEqual(confirmed.next.written_at, first.next.written_at);
  assert.equal(confirmed.declared_at, confirmed.next.written_at);
  const receipts = () => fs.readdirSync(events).sort().flatMap((file) => {
    const full = join(events, file);
    assert.match(file, /^\d{4}-\d{2}\.jsonl$/);
    assert.equal(fs.statSync(full).mode & 0o777, 0o600);
    return fs.readFileSync(full, 'utf8').trimEnd().split('\n').map((line) => {
      const { at, ...row } = JSON.parse(line);
      assert.equal(new Date(at).toISOString(), at);
      assert.equal(at.slice(0, 7) + '.jsonl', file);
      return row;
    });
  });
  await project({ priority: 'low' });
  assert.deepEqual(doc().objectives[0], confirmed);
  assert.equal(receipts().length, 1);
  for (const args of [{ state: 'blocked' }, { next: 'one\ntwo' }, { features: ['../other'] }, { evidence: ['/outside'] }]) {
    const before = bytes();
    await rejects(f, { op: 'set', id: 'measure', ...args }, /invalid_arguments/);
    assert.equal(bytes(), before);
  }
  await set({ state: 'paused' });
  await set({ title: 'Repeat sample' });
  await set({ result: 'The reading held.' });
  assert.equal(readObjectives(cwd).objectives[0].result, 'The reading held.');
  assert.equal((await set({ result: 'The reading held.' })).changed, false);
  const writtenResult = doc().objectives[0].result;
  await set({ features: ['sample'], evidence: ['docs/report.md', '123abcd'] });
  assert.deepEqual(doc().objectives[0].next, confirmed.next);
  assert.deepEqual(doc().objectives[0].result, writtenResult);
  await set({ next: 'Observe again' });
  assert.deepEqual(doc().objectives[0].result, writtenResult);
  await set({ result: '' });
  const beforeOverflow = bytes();
  await rejects(f, { op: 'set', id: 'measure', result: '样'.repeat(22000) }, /64 KiB/);
  assert.equal(bytes(), beforeOverflow);
  const record = readObjectives(cwd);
  assert.deepEqual(record.diagnostics, []);
  assert.equal(record.priority, 'low');
  assert.equal(record.objectives[0].result, undefined);
  assert.deepEqual(record.objectives[0].features, ['sample']);
  assert.deepEqual(receipts(), [
    ['Measure sample', 'created', 'active'], ['Measure sample', 'state', 'paused'],
    ['Repeat sample', 'title', 'paused'], ['Repeat sample', 'result', 'paused', 'The reading held.'],
    ['Repeat sample', 'result', 'paused', ''],
  ].map(([title, change, state, result]) => ({ v: 1, kind: 'objective', project: cwd, id: 'measure', title, change, state,
    ...(result !== undefined && { result, resultDigest: createHash('sha256').update(result).digest('hex') }) })));
  const result = 'Seeded result. '.repeat(20).trim();
  assert.equal((await set({ id: 'seed', title: 'Seed study', state: 'done', result })).change, 'created');
  assert.equal(receipts().at(-1).result, result.slice(0, 240), 'creation records a bounded result excerpt');
  assert.deepEqual(doc().objectives.map(({ id }) => id), ['measure', 'seed']);
  assert.equal(bytes(), encodeObjectiveDoc(decodeObjectiveDoc(Buffer.from(bytes()))));
  assert.equal(fs.existsSync(join(home, 'archive')), false);
});

test('hud_objective records result evidence once for a compound state and result change; Home dates it', async (t) => {
  const f = await objectiveFixture(t), { cwd, home } = f;
  const set = (id, fields) => f.call({ op: 'set', id, ...fields });
  await set('older', { title: 'Earlier study', state: 'done', result: 'Earlier reading' });
  await set('current', { title: 'Current study', state: 'active' });
  const events = join(home, 'events');
  const receipts = () => fs.readdirSync(events).sort().flatMap((name) =>
    fs.readFileSync(join(events, name), 'utf8').trimEnd().split('\n').map(JSON.parse));
  const result = 'The latest reading.';
  assert.equal((await set('current', { state: 'done', result })).change, 'state');
  const [, , event] = receipts();
  assert.equal(receipts().length, 3);
  assert.equal(event.change, 'state');
  assert.equal(event.result, result);
  assert.equal(event.resultDigest, createHash('sha256').update(result).digest('hex'));
  const portfolio = await new HomePortfolioCollector(home).read([{ root: cwd, name: 'Study' }], { workers: [] }, Date.now());
  assert.equal(portfolio.projects[0].resultDates?.get('current'), Date.parse(event.at));
});

test('legacy Objective and waiting sources remain readable and reject edits with a migration remedy', async (t) => {
  const f = await objectiveFixture(t), { cwd, home } = f;
  const path = join(cwd, '.hud/objectives.md');
  fs.mkdirSync(join(cwd, '.hud'), { recursive: true });
  const original = '\uFEFF## outcome: Measure samples\r\n\r\n**State:** active\r\n**Extra:** Keep 中文  \r\n';
  fs.writeFileSync(path, original);
  assert.equal(readObjectives(cwd).objectives[0]?.id, 'outcome');
  assert.equal(readObjectiveSource(cwd).kind, 'legacy');
  assert.equal((await f.call({ op: 'set', id: 'outcome', title: 'Measure samples' })).changed, false);
  const remedy = /migrate first.*hud objectives migrate/;
  for (const edit of [{ op: 'set', id: 'outcome', title: 'Measure again', state: 'done' }, { op: 'project', stance: 'active' },
    { op: 'request', text: 'Choose' }, { op: 'resolve', request: 'r1' }]) await rejects(f, edit, remedy);
  assert.equal(fs.readFileSync(path, 'utf8'), original);
  const state = join(cwd, 'STATE.md'), waiting = '## Waiting for the owner\r\n- [r9] Try sample\r\n';
  fs.unlinkSync(path);
  fs.writeFileSync(state, waiting);
  assert.equal(readObjectiveSource(cwd).kind, 'legacy');
  await rejects(f, { op: 'resolve', request: 'r9' }, remedy);
  await rejects(f, { op: 'project', priority: 'high' }, remedy);
  assert.equal(fs.readFileSync(state, 'utf8'), waiting);
  assert.ok(!fs.existsSync(f.path) && !fs.existsSync(join(home, 'events')));
});

test('hud_objective project can start the header with either field', async (t) => {
  const f = await objectiveFixture(t), { cwd, home } = f;
  const set = (args) => f.call({ op: 'project', ...args });
  await set({ priority: 'low' });
  assert.deepEqual(readObjectives(cwd), { stance: 'unknown', priority: 'low', objectives: [], diagnostics: [] });
  await set({ stance: 'maintenance' });
  assert.equal(readObjectives(cwd).stance, 'maintenance');
  await set({ stance: 'paused', priority: 'normal' });
  assert.deepEqual(readObjectives(cwd), { stance: 'paused', priority: 'normal', objectives: [], diagnostics: [] });
  await set({ priority: '', stance: '' });
  assert.deepEqual(f.doc(), { version: 1, last_request_no: 0, objectives: [], requests: [] });
  assert.equal(fs.existsSync(join(home, 'events')), false);
});

/** Synthetic `hud_tickets add` of one draft per entry (`null`: no Objective of its own). */
async function ticketAdds(t) {
  const f = await fixture(t, false), cwd = fs.realpathSync(f.root), record = join(cwd, '.hud/objectives.md');
  const call = async (feature, objectives, args) => (await f.rpc('tools/call', { name: 'hud_tickets', arguments: {
    op: 'add', cwd, feature, ...args, tickets: objectives.map((objective) =>
      ({ title: 'Sample', what: 'Observe', blocked_by: [], acceptance: [], ...(objective && { objective }) })),
  } })).result;
  const add = async (...input) => resultValue(await call(...input));
  const objectives = () => {
    fs.mkdirSync(join(cwd, '.hud'), { recursive: true });
    fs.writeFileSync(record, '## measure: Measure sample\n**State:** active\n**Features:** listed\n\n## publish: Publish sample\n**State:** done\n');
  };
  const features = () => Object.fromEntries(readObjectives(cwd).objectives.map((item) => [item.id, item.features]));
  return { cwd, record, call, add, objectives, features };
}

test('hud_tickets add without objective warns only for a feature no Objective lists', async (t) => {
  const f = await ticketAdds(t);
  assert.equal((await f.add('loose', [null])).warning, undefined, 'no Objective file');
  f.objectives();
  const before = fs.readFileSync(f.record, 'utf8');
  assert.equal((await f.add('listed', [null])).warning, undefined);
  const result = await f.add('loose', [null, null]);
  assert.match(result.warning, /"loose".*Objective IDs: measure, publish\./);
  assert.equal(result.tickets.length, 2);
  assert.ok(result.tickets.every(({ path }) => fs.existsSync(path)), 'the tickets are still written');
  assert.equal(fs.readFileSync(f.record, 'utf8'), before);
});

test('hud_tickets add applies a top-level objective to every draft without its own', async (t) => {
  const f = await ticketAdds(t);
  f.objectives();
  const result = await f.add('loose', ['publish', null], { objective: 'measure' });
  assert.deepEqual(JSON.parse(fs.readFileSync(result.tickets[0].path, 'utf8')).tickets.map(t => t.objective), ['publish', 'measure']);
  assert.equal(result.warning, undefined);
});

test('hud_tickets add lists the feature in each named Objective, or writes nothing for an unknown ID', async (t) => {
  const f = await ticketAdds(t);
  f.objectives();
  const before = fs.readFileSync(f.record, 'utf8');
  for (const [drafts, args] of [[['measure', 'missing'], {}], [['measure'], { objective: 'missing' }], [[null], { objective: 'missing' }]]) {
    const result = await f.call('loose', drafts, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /unknown objective: missing/);
    assert.equal(fs.readFileSync(f.record, 'utf8'), before);
    assert.ok(!fs.existsSync(join(f.cwd, '.hud/tickets/loose.json')));
  }
  assert.equal((await f.add('loose', ['measure', 'publish', null])).warning, undefined);
  assert.deepEqual(f.features(), { measure: ['listed', 'loose'], publish: ['loose'] });
  const linked = fs.readFileSync(f.record, 'utf8');
  await f.add('loose', ['measure']);
  assert.equal(fs.readFileSync(f.record, 'utf8'), linked, 'listed once');
});

test('hud_objective bootstraps request IDs once and preserves the v1 request receipt shape', async (t) => {
  const f = await objectiveFixture(t), { cwd, home, doc, raw } = f;
  const events = join(home, 'events'), old = '2020-01.jsonl';
  const states = [join(cwd, 'docs/handoff/STATE.md'), join(cwd, 'STATE.md')], texts = [
    '# Handoff\r\n\r\n## Waiting for the owner\r\n- None.\r\n\r\n## Next\r\n- See prior notes [r3]\r\n',
    '# Old notes\n\n## Next\n- Preserve the old link to [r8]\n',
  ];
  fs.mkdirSync(join(cwd, 'docs/handoff'), { recursive: true });
  states.forEach((file, i) => fs.writeFileSync(file, texts[i]));
  fs.mkdirSync(events);
  const history = (project, request) => JSON.stringify({ v: 1, kind: 'request', project, request, waits: false,
    change: 'withdrawn', at: '2020-01-01T00:00:00.000Z', by: {} }) + '\n';
  fs.writeFileSync(join(events, old), history(cwd, 'r7') + history('/other-project', 'r99'));
  assert.equal(await bootstrapRequestNo(cwd, home, [], []), 7, 'a closed request receipt reserves its number');
  assert.equal(await bootstrapRequestNo(cwd, home, texts, [{ id: 'r9' }]), 9, 'a migrated row can raise the initial counter');
  await f.call({ op: 'set', id: 'measure', title: 'Measure sample', state: 'active', next: 'Review sample' });
  assert.equal(doc().last_request_no, 8, 'both STATE candidates are considered');
  const saved = doc().objectives;
  for (const [edit, message] of [
    [{ text: 'Choose', objective: 'missing' }, /unknown objective/],
    [{ text: 'Choose (objective measure)' }, /use objective/],
    [{ text: 'Choose (work waits)' }, /use waits instead/],
    [{ text: 'Choose (waits on sample/01)' }, /use waits_on/],
    [{ text: 'Choose', waits_on: ['sample/1'] }, /invalid_arguments.*waits_on/],
  ]) await rejects(f, { op: 'request', ...edit }, message);
  await rejects(f, { op: 'resolve', request: 'r7' }, /unknown request/);
  const opened = resultValue(await raw({ op: 'request', text: 'Choose', objective: 'measure', waits: true,
    waits_on: ['sample/01', 'other/100'] }, 'synthetic-opener'));
  assert.equal(opened.request, 'r9');
  const [row] = doc().requests;
  assert.deepEqual(row, { id: 'r9', text: 'Choose', objective: 'measure', work_waits: true,
    waits_on: ['sample/01', 'other/100'], opened_at: row.opened_at });
  assert.deepEqual(Object.keys(row), ['id', 'text', 'objective', 'work_waits', 'waits_on', 'opened_at']);
  assert.equal(doc().last_request_no, 9);
  const resolved = resultValue(await raw({ op: 'resolve', request: 'r9', note: 'Chose rows' }, 'synthetic-resolver'));
  assert.equal(resolved.change, 'resolved');
  assert.deepEqual(doc().requests, []);
  assert.equal(doc().last_request_no, 9);
  fs.appendFileSync(join(events, old), history(cwd, 'r100'), 'utf8');
  assert.equal(resultValue(await raw({ op: 'request', text: 'Try rows' }, 'synthetic-opener')).request, 'r10', 'typed doc is authoritative after bootstrap');
  const pi = new PiRoleClient({ release: resolve('.'), node: process.execPath, hudHome: home }, f.env, cwd, 'synthetic-pi');
  try {
    assert.equal(resultValue(await pi.call('hud_objective', { cwd, op: 'resolve', request: 'r10', resolution: 'withdrawn' })).change, 'withdrawn');
  } finally { await pi.stop(); }
  assert.deepEqual(doc().objectives, saved, 'request edits leave declaration stamps alone');
  states.forEach((file, i) => assert.equal(fs.readFileSync(file, 'utf8'), texts[i]));
  const rows = fs.readdirSync(events).sort().filter((name) => name !== old).flatMap((name) =>
    fs.readFileSync(join(events, name), 'utf8').trimEnd().split('\n').map(JSON.parse)).filter(({ kind }) => kind === 'request');
  assert.equal(rows[0].at, row.opened_at);
  const receipt = (request, change, session, fields) => ({ v: 1, kind: 'request', project: cwd, request, change,
    waits: false, by: { harness: 'codex', session }, ...fields });
  assert.deepEqual(rows.map(({ at, ...facts }) => facts), [
    receipt('r9', 'opened', 'synthetic-opener', { objective: 'measure', waits: true }),
    receipt('r9', 'resolved', 'synthetic-resolver', { objective: 'measure', waits: true, note: 'Chose rows' }),
    receipt('r10', 'opened', 'synthetic-opener'),
    receipt('r10', 'withdrawn', 'synthetic-pi', { by: { harness: 'pi', session: 'synthetic-pi' } }),
  ]);
});

test('typed Objective live try commits only the HUD-written path from a worktree', async (t) => {
  const f = await objectiveFixture(t);
  f.git('commit', '-qm', 'Initialize synthetic project', '--allow-empty');
  const worktree = join(f.cwd, 'linked');
  f.git('worktree', 'add', '-qb', 'try', worktree);
  const call = (args) => f.call({ ...args, cwd: worktree });
  const step = async (args) => {
    const result = await call(args);
    const bytes = f.bytes();
    assert.equal(bytes, encodeObjectiveDoc(decodeObjectiveDoc(Buffer.from(bytes))));
    assert.equal(result.path, f.path);
    assert.ok(!fs.existsSync(join(worktree, jsonRel)));
    return { result, bytes };
  };
  await step({ op: 'project', stance: 'active', priority: 'high' });
  const set = { op: 'set', id: 'sample', title: 'Sample a reading', state: 'active', next: 'Observe', result: 'Saw one reading' };
  const first = await step(set), same = await step(set);
  assert.equal(same.result.changed, false);
  assert.equal(same.bytes, first.bytes);
  await step({ op: 'set', id: set.id, confirm: ['next'] });
  const request = await step({ op: 'request', text: 'Try another reading?', objective: set.id, waits_on: ['sample/01'], waits: true });
  const last = await step({ op: 'resolve', request: request.result.request });
  fs.writeFileSync(join(f.cwd, 'owner-staged'), 'Unrelated\n');
  f.git('add', 'owner-staged');
  const cli = execFileSync(process.execPath, [resolve('bin/hud'), 'tickets', 'commit', '--cwd', worktree], {
    cwd: worktree, env: f.env, encoding: 'utf8',
  });
  assert.match(cli, /committed/i);
  assert.equal(f.git('show', '--format=', '--name-only', 'HEAD'), jsonRel);
  assert.equal(f.git('show', `HEAD:${jsonRel}`), last.bytes.trimEnd());
  assert.equal(f.git('diff', '--cached', '--name-only'), 'owner-staged');
  assert.deepEqual(readTicketWrites(f.home, f.cwd), {});
});

test('invalid bytes, future versions, directories and symlinks never fall back or get overwritten', async (t) => {
  const f = await objectiveFixture(t), legacy = join(f.cwd, '.hud/objectives.md');
  fs.mkdirSync(join(f.cwd, '.hud'));
  fs.writeFileSync(legacy, '## legacy: Legacy goal\n**State:** active\n');
  const edit = { op: 'project', stance: 'paused' };
  for (const [bad, message] of [[Buffer.from([0xff]), /utf-8/i], ['{', /json|Unexpected/i], ['{"version":2}', /version/],
    [' '.repeat(65537), /64 KiB/]]) {
    fs.writeFileSync(f.path, bad);
    assert.equal(readObjectiveSource(f.cwd).kind, 'invalid');
    assert.deepEqual(readObjectives(f.cwd).objectives, []);
    await rejects(f, edit, message);
    assert.deepEqual(fs.readFileSync(f.path), Buffer.from(bad));
  }
  fs.unlinkSync(f.path);
  fs.symlinkSync('missing-target', f.path);
  assert.equal(readObjectiveSource(f.cwd).kind, 'invalid');
  await rejects(f, edit, /Invalid Objective source/);
  assert.equal(fs.readlinkSync(f.path), 'missing-target');
  fs.unlinkSync(f.path);
  fs.mkdirSync(f.path);
  assert.equal(readObjectiveSource(f.cwd).kind, 'invalid');
  await rejects(f, edit, /Invalid Objective source/);
  assert.ok(fs.statSync(f.path).isDirectory());
});

test('Objective writes refuse ignored, hand-edited, staged, deleted and hidden paths', async (t) => {
  const f = await objectiveFixture(t), edit = { op: 'project', stance: 'active' }, remedy = /commit or revert/;
  fs.writeFileSync(join(f.cwd, '.gitignore'), `${jsonRel}\n`);
  await rejects(f, edit, remedy);
  assert.ok(!fs.existsSync(f.path));
  fs.writeFileSync(join(f.cwd, '.gitignore'), '');
  await f.call(edit);
  const owned = f.bytes();
  fs.writeFileSync(f.path, owned.replace('active', 'maintenance'));
  assert.equal(readObjectives(f.cwd).stance, 'maintenance', 'valid hand edit is visible');
  await rejects(f, { ...edit, stance: 'paused' }, remedy);
  assert.equal(f.doc().stance, 'maintenance');
  assert.equal((await f.toolsCall('hud_tickets', { op: 'commit', cwd: f.cwd })).committed, false);
  fs.writeFileSync(f.path, owned);
  f.git('add', jsonRel);
  await rejects(f, { ...edit, stance: 'paused' }, remedy);
  assert.equal(f.bytes(), owned);
  f.git('commit', '-qm', 'Commit declaration');
  fs.unlinkSync(f.path);
  await rejects(f, edit, remedy);
  assert.ok(!fs.existsSync(f.path));
  f.git('restore', '--', jsonRel);
  for (const [hide, show] of [['--assume-unchanged', '--no-assume-unchanged'], ['--skip-worktree', '--no-skip-worktree']]) {
    f.git('update-index', hide, jsonRel);
    await rejects(f, { ...edit, stance: 'paused' }, remedy);
    assert.equal(f.bytes(), owned);
    f.git('update-index', show, jsonRel);
  }
});

test('receipt destination is validated before publish; a failed append is partial success', async (t) => {
  const f = await objectiveFixture(t, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const append = fs.appendFileSync;
    fs.appendFileSync = (file, ...args) => {
      if (typeof file === 'number' && String(args[0]).includes('"kind":"objective"')) throw new Error('synthetic append failure');
      return append(file, ...args);
    };
    syncBuiltinESMExports();
  `);
  const args = { op: 'set', id: 'sample', title: 'Observe once', state: 'active' }, events = join(f.home, 'events');
  fs.writeFileSync(events, 'Not a directory');
  await rejects(f, args, /EEXIST|directory/);
  assert.ok(!fs.existsSync(f.path));
  assert.deepEqual(readTicketWrites(f.home, f.cwd), {});
  fs.unlinkSync(events);
  await rejects(f, args, /file edited, but its receipt could not be appended/);
  assert.equal(f.doc().objectives[0].id, 'sample');
  assert.equal(readTicketWrites(f.home, f.cwd)['@objectives-json'], createHash('sha256').update(f.bytes()).digest('hex'));
  assert.equal((await f.call(args)).changed, false);
  assert.equal(fs.readFileSync(join(events, fs.readdirSync(events)[0]), 'utf8'), '');
});
