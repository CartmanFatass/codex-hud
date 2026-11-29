import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { countProjectLiveJobs, countProjectWaitingRuns, executionSnapshot } from '../../dist/collectors/execution.js';
import { watchDisplayJobs } from '../../dist/collectors/job-changes.js';
import { readThinJobs } from '../../dist/collectors/thin-jobs.js';
import { ticketAttempts } from '../../dist/collectors/ticket-rollup.js';
import { collectWorkSummary } from '../../dist/collectors/work-summary-snapshot.js';
import { recordLanding } from '../../dist/mcp/land-records.js';
import { stripAnsi } from '../../dist/render/colors.js';
import { renderHtmlBoard } from '../../dist/render/html-board.js';
import { handleMonitorInput } from '../../dist/render/monitor.js';
import { ticketRows } from '../../dist/render/project-view.js';
import { getJobIndexCache } from '../../dist/roles/job-index-cache.js';
import { projectJobFilter } from '../../dist/roles/job-project.js';
import { serializeTicketFeature } from '../../dist/tickets/store.js';
import { NOW, onPage, projectFixture } from '../fixtures/project-page.mjs';
import { ticketRecord } from '../fixtures/ticket-store.mjs';

const at = (minutes) => NOW - minutes * 60_000;
const iso = (minutes) => new Date(at(minutes)).toISOString();
const id = (n) => `j${n.toString(16).padStart(16, '0')}`;
async function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'ticket-observation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = await projectFixture(root, { progressTickets: false });
  const cache = getJobIndexCache(f.hud);
  const writeJob = (n, job, status) => {
    const worker = id(n), dir = join(f.hud, 'jobs', worker);
    cache.writeJsonAtomic(join(dir, 'job.json'), { job: worker, cwd: f.cwd, role: 'imp', headless: true, created_at: iso(50), ...job });
    cache.writeJsonAtomic(join(dir, 'STATUS.json'), status);
    return worker;
  };
  const feature = (slug, tickets) => {
    const path = join(f.cwd, '.hud', 'tickets', `${slug}.json`);
    f.put(path, serializeTicketFeature({ version: 1, feature: slug, tickets }));
    return path;
  };
  const collect = async () => {
    const lanes = readThinJobs(f.hud, { project: f.cwd, pane: null, within: f.cwd });
    const board = { ...f.board, lanes, workers: lanes.flatMap(l => l.workers) };
    const project = await f.collector.collect(true, board, NOW);
    const activity = executionSnapshot(f.hud, board, { root: f.cwd, pane: null, complete: true, activityOnly: true, project }, NOW).ticketActivity;
    return { board, project, activity, attempts: ticketAttempts(project.tickets, activity, NOW, project.ledger) };
  };
  return { ...f, root, writeJob, feature, collect };
}

test('a published landing wins over orphan and later failed jobs on ticket rows and actions', async (t) => {
  const f = await fixture(t), slug = 'landing', ref = `${slug}/01`, commit = 'a'.repeat(40);
  const path = f.feature(slug, [ticketRecord(1, { title: 'Publish the change', owner_try: true })]);
  const landed = f.writeJob(100, { ticket: ref }, { state: 'done', settled_at: iso(30) });
  f.writeJob(101, { ticket: ref }, { state: 'working', started_at: iso(40) });
  f.writeJob(102, { ticket: ref }, { state: 'failed', ended_at: iso(1) });
  execFileSync('git', ['add', '-f', '--', path], { cwd: f.cwd });
  execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@invalid', 'commit', '-qm', 'Seed ticket'], { cwd: f.cwd });
  await recordLanding(f.cwd, f.hud, [{ row: { job: landed, flow: `f${landed.slice(1)}` }, ref: { feature: slug, number: 1 }, notes: [], commit }],
    commit, 1, [], [], iso(12), { sweep: false });
  // The producer set the exact landing; accepting the try changes the ticket state, not the attempt.
  const doc = JSON.parse(fs.readFileSync(path, 'utf8'));
  assert.equal(doc.tickets[0].landing.job, landed);
  f.feature(slug, [{ ...doc.tickets[0], status: 'done' }]);
  const { project, activity, attempts, board } = await f.collect();
  const ticket = project.tickets.find(f => f.slug === slug).tickets[0], winner = attempts.get(ticket);
  assert.deepEqual([winner.badge, winner.statusText, winner.changedAt, winner.execJob.target.workerId, winner.files],
    ['done', 'landed', at(12), `thin-job:${landed}`, [path]]);
  const view = { ...onPage('tickets'), subpage: { kind: 'feature', target: { root: f.cwd, slug }, cursor: `feature:ticket:${slug}:01` } };
  const frame = f.render(100, 'en', view, 30, project, true, 'unicode', 'none', { projectActivity: activity, workboard: board });
  const enter = handleMonitorInput(frame.state, { type: 'key', key: 'enter' }, { frame });
  assert.equal(enter.state.subpage.target.workerId, `thin-job:${landed}`);
  assert.deepEqual(handleMonitorInput(frame.state, { type: 'key', key: 'open-session' }, { frame }).action.files, [path]);
  const projectRow = ticketRows(project, new Set(['lane:done']), 100, NOW, undefined, false, activity).find(r => r.files?.includes(path));
  assert.deepEqual(projectRow.execJob, winner.execJob);
  assert.match(stripAnsi(projectRow.text), /landed 12m/);
  const tickets = onPage('tickets');
  const projectFrame = f.render(100, 'en', { ...tickets, project: { ...tickets.project, folded: new Set([`feature:${slug}`]), nav: { cursor: projectRow.item, scroll: 0 } } },
    30, project, true, 'unicode', 'none', { projectActivity: activity });
  const projectEnter = handleMonitorInput(projectFrame.state, { type: 'key', key: 'enter' }, { frame: projectFrame });
  assert.equal(projectEnter.state.subpage.target.workerId, `thin-job:${landed}`);
  // HTML's acceptance cards use the same row: a pending try is the archived landing's preview.
  const html = renderHtmlBoard({ projectName: 'sample', root: f.cwd, generatedAt: NOW, workboard: board,
    project: { ...project, ledger: [{ ...project.ledger.find(r => r.path === path), state: 'try' }] }, activity });
  assert.match(html, /Publish the change.*landed 12m ago/);
});

test('a date-only queue landing cannot retimestamp a bound landing', async (t) => {
  const f = await fixture(t), slug = 'dates';
  f.issue(slug, '01', 'Preserve the bound date', 'done');
  f.issue(slug, '02', 'The first unfinished ticket must not supply the file', 'ready-for-agent');
  const job = f.writeJob(110, { ticket: `${slug}/01` }, { state: 'done', settled_at: iso(50) });
  const flow = `f${job.slice(1)}`;
  f.put(join(f.hud, 'flows', `${flow}.json`), { flow, job, state: 'completed', step: 'done', landed_sha: 'b'.repeat(40),
    landed_at: iso(40), updated_at: iso(40), created_at: iso(50), wt: { main_root: f.cwd, root: f.cwd } });
  const queue = 'q0000000000000111';
  f.put(join(f.hud, 'flows', `${queue}.json`), { flow: queue, root: f.cwd, feature: slug, state: 'completed',
    created_at: iso(20), updated_at: iso(1), tickets: [{ ticket: '01', role: 'imp', landed: true, landed_at: iso(2) }] });
  const { project, activity, attempts } = await f.collect();
  const evidence = activity.filter(a => a.ticket === `${slug}/01`);
  assert.ok(evidence.some(a => !a.jobId && a.at === at(2)));
  const winner = attempts.get(project.tickets.find(f => f.slug === slug).tickets[0]);
  assert.deepEqual([winner.statusText, winner.changedAt, winner.execJob?.target.workerId], ['landed', at(40), `thin-job:${job}`]);
  const objective = { id: 'dating', title: 'Date the observed attempt', state: 'active', features: [slug], evidence: [] };
  const detail = { ...onPage(), subpage: { kind: 'objective', target: { root: f.cwd, objective, blocked: false } } };
  const snapshot = { ...project, objectives: { objectives: [objective], path: join(f.cwd, 'intent'), acceptance: {}, diagnostics: [] } };
  const draw = (state) => f.render(100, 'en', state, 30, snapshot, true, 'unicode', 'none', { projectActivity: activity });
  const featureRow = draw(detail).workboard.rows.find(r => r.item === `objective:feature:${slug}`);
  const objectiveRow = draw(onPage()).workboard.rows.find(r => r.objectiveTarget?.objective.id === objective.id);
  assert.match(featureRow.text, /Just landed 01/);
  assert.deepEqual(featureRow.files, winner.files);
  assert.deepEqual(objectiveRow.files, winner.files);
});

test('archived refs resolve once; two plausible unattributed legacy matches expose neither worker action', async (t) => {
  const f = await fixture(t);
  const archivePath = f.feature('moved-done-2', [ticketRecord(1)]);
  f.issue('legacy', '01', 'First', 'ready-for-agent');
  f.issue('legacy', '02', 'Second', 'ready-for-agent');
  const archived = f.writeJob(120, { ticket: 'MOVED-001' }, { state: 'working', started_at: iso(10) });
  f.writeJob(121, { package: 'legacy', task: 'Change 01-sample.md and 02-sample.md' }, { state: 'working', started_at: iso(8) });
  let { project, attempts } = await f.collect();
  const current = (slug) => project.tickets.find(f => f.slug === slug).tickets.map(t => attempts.get(t));
  assert.deepEqual(current('moved-done-2').map(a => [a.execJob.target.workerId, a.files]), [[`thin-job:${archived}`, [archivePath]]]);
  assert.ok(current('legacy').every(a => !a.statusText && !a.execJob && a.files.length === 1));
  f.feature('moved-done-3', [ticketRecord(1)]);
  ({ project, attempts } = await f.collect());
  assert.ok([...current('moved-done-2'), ...current('moved-done-3')].every(a => !a.execJob));
});

test('symlinked job scope, terminal STATUS and timeout facts agree across producer projections', async (t) => {
  const f = await fixture(t), foreign = join(f.root, 'foreign'), alias = join(f.root, 'project-alias');
  fs.mkdirSync(foreign); fs.symlinkSync(f.cwd, alias);
  const live = f.writeJob(130, { cwd: foreign, project_root: alias, timed_out_questions: ['q1'] }, { state: 'working', started_at: iso(5) });
  const settled = f.writeJob(131, { cwd: foreign, worktree: { root: foreign, main_root: alias, branch: 'wt/sample' } },
    { state: 'stopped', output_written: true, settled_at: iso(3) });
  const outside = f.writeJob(132, { cwd: f.cwd, project_root: foreign }, { state: 'working', started_at: iso(3) });
  const legacyCwd = join(f.root, 'legacy-link');
  fs.symlinkSync(join(f.root, 'NATIVE-TREE-01'), legacyCwd);
  const legacy = f.writeJob(133, { cwd: legacyCwd }, { state: 'queued' });
  f.put(join(f.hud, 'jobs', live, 'qa/q1.md'), 'Question: Timed-out question');
  const { project, board } = await f.collect();
  assert.ok(project.active.some(j => j.jobId === live && j.asking === false));
  assert.ok(project.active.every(j => j.jobId !== outside && j.jobId !== settled));
  const activeWorker = board.workers.find(w => w.id === `thin-job:${live}`);
  assert.equal(activeWorker.homeNeedsHuman, false);
  assert.ok(activeWorker.files.every(file => file.state !== 'open'));
  assert.equal(board.workers.find(w => w.id === `thin-job:${settled}`).state, 'done');
  assert.ok(board.workers.every(w => w.id !== `thin-job:${outside}`));
  const cache = getJobIndexCache(f.hud), opts = { ids: [live, settled, legacy] };
  const matches = projectJobFilter(f.cwd);
  assert.ok([live, legacy, settled].every(id => matches(cache.readJob(id).value)));
  assert.equal(matches(cache.readJob(outside).value), false);
  const { global } = collectWorkSummary(f.hud, cache, opts);
  assert.deepEqual(global.roles, { imp: { running: 1, asking: 0 } });
  assert.equal(global.queued, 1);
  assert.equal(countProjectLiveJobs(f.hud, f.cwd), project.active.length);
});

test('quiet Home, Project and Control ticks do no per-job probes across 2,048 retained jobs', async (t) => {
  const f = await fixture(t);
  for (let n = 3; n <= 2048; n++) f.writeJob(n, {}, { state: 'done', settled_at: iso(45) });
  const stop = watchDisplayJobs(f.hud);
  t.after(stop);
  const tick = async (now) => {
    countProjectLiveJobs(f.hud, f.cwd);
    countProjectWaitingRuns(f.hud, f.cwd);
    await f.collector.collect('home', f.board, now);
    await f.collector.collect(true, f.board, now);
    await f.collector.collect('control', f.board, now);
  };
  // The fixture already took an unwatched reading at NOW; warm the watched readers after Radar's 5 s TTL.
  await tick(NOW + 6000);
  await new Promise(resolve => setImmediate(resolve));
  await tick(NOW + 7000);
  const hits = [], prefix = join(f.hud, 'jobs') + '/j';
  for (const name of ['lstatSync', 'openSync', 'readFileSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (path, ...args) => {
      if (String(path).startsWith(prefix) && hits.length < 2) hits.push(new Error(`${name}: ${String(path)}`).stack);
      return original(path, ...args);
    });
  }
  syncBuiltinESMExports();
  try {
    await tick(NOW + 8000);
    await tick(NOW + 12000);
    assert.deepEqual(hits, []);
    const previous = countProjectLiveJobs(f.hud, f.cwd);
    f.writeJob(2049, {}, { state: 'working', started_at: iso(1) });
    assert.equal(countProjectLiveJobs(f.hud, f.cwd), previous + 1, 'a changed jobs stamp invalidates the projection');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
