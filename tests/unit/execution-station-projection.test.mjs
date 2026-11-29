import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { countProjectWaitingRuns, executionSnapshot } from '../../dist/collectors/execution.js';
import { saveBatch } from '../../dist/mcp/batch-state.js';
import { callWorkflow } from '../../dist/mcp/composed-workflow.js';
import { writeTicketQueue } from '../../dist/mcp/ticket-queue-state.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { metroFlowFromRun, metroStationItem, renderMetroFlow } from '../../dist/render/execution-metro.js';
import { runDetailRows, stationDetailRows } from '../../dist/render/execution-run-detail.js';
import { workflowDetailRows } from '../../dist/render/execution-workflow.js';
import { setDisplayConfig } from '../../dist/render/hud-config.js';
import { setLanguage } from '../../dist/render/i18n.js';
import { handleMonitorInput, initialMonitorState, renderMonitor } from '../../dist/render/monitor.js';
import { writeJsonPrivate } from '../../dist/utils/atomic-fs.js';
import { saveHeader } from '../../dist/workflows/store.js';

let display, language;
before(() => {
  display = setDisplayConfig({ theme: 'none', icons: 'unicode' });
  language = setLanguage('en');
});
after(() => { setDisplayConfig(display); setLanguage(language); });

function project(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'hud-station-projection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'hud');
  const flows = join(home, 'flows');
  fs.mkdirSync(flows, { recursive: true });
  const snapshot = () => executionSnapshot(home, { workers: [] }, { root, pane: null, complete: true });
  return { root, home, flows, snapshot, read: (id) => snapshot().runs?.find((r) => r.flow === id) };
}

const queue = (root, flow, tickets = [], future = []) => ({
  flow, root, project_root: root, feature: 'sample', state: 'working', pane: '', task: false, max_parallel: 3,
  created_at: new Date().toISOString(), handback_to: 'main', tickets, future,
  steps: { tickets: { state: 'running' }, review: { state: 'waiting' }, accept: { state: 'waiting' } },
});
const future = (n, blockers = []) => ({ ticket: `sample/${n}`, title: `Synthetic task ${n}`, role: 'imp', blockers, waiting_on: blockers });
const targets = (rows) => rows.flatMap((r) => r.metroStations ?? []);
const text = (rows) => rows.map((r) => stripAnsi(r.text)).join('\n');
const checkWidth = (rows, width) => assert.ok(rows.every(({ text }) => visualLength(text) === width));
const widths = [...Array.from({ length: 25 }, (_, i) => i + 60), 96, 120, 160];

function checkProjection(run, visibleRows, stateWords) {
  const flow = metroFlowFromRun(run), now = Date.now();
  assert.equal(flow.stations, run.metro.stations, 'map decorates, not rebuilds, the graph');
  assert.equal(flow.edges, run.metro.edges);
  for (const width of widths) {
    const map = renderMetroFlow(flow, undefined, width, now);
    const hits = targets(map);
    checkWidth(map, width);
    assert.deepEqual(hits.flatMap((h) => h.inspect?.groupedIds ?? [h.stationId]).sort(), run.metro.stations.map((s) => s.id).sort());
    const steps = run.kind === 'queue' ? undefined : workflowDetailRows(run, width);
    const detail = runDetailRows(run, width, now, steps);
    checkWidth(detail, width);
    for (const label of visibleRows) assert.ok(text(detail).includes(label), `${run.flow} (${width}): ${label}`);
    for (const s of run.metro.stations) {
      const inspected = stationDetailRows(run, s.id, undefined, width, now);
      checkWidth(inspected, width);
      assert.match(text(inspected), stateWords[s.state]);
    }
  }
}

const words = { waiting: /not started|queued|blocked/, done: /done|landed/, failed: /failed/, working: /working/, stopped: /stopped/, unknown: /unknown/ };

test('writeTicketQueue: old and new queue headers project the same logical IDs into map, Run Detail and Station Detail', (t) => {
  const { home, root, read } = project(t);
  for (const legacy of [true, false]) {
    const id = legacy ? 'q1000000000000001' : 'q1000000000000002';
    const q = queue(root, id, [{ ticket: 'sample/1', landed: true, ...(legacy ? {} : { blockers: [] }) }], [future(2, ['sample/1'])]);
    writeTicketQueue(home, q, true);
    const run = read(id);
    assert.equal(Boolean(run.metro.waveFallback), legacy);
    checkProjection(run, ['sample/1', 'sample/2', 'review', 'accept'], words);
    writeTicketQueue(home, { ...q, state: 'completed' });
    const ended = read(id);
    assert.ok(ended.endedAt !== undefined);
    assert.equal(ended.metro, undefined);
    assert.equal(metroFlowFromRun(ended), undefined);
    assert.match(text(stationDetailRows(ended, 'sample/1', undefined, 60, Date.now())), /Station not available/);
  }
});

test('a held-open overflow selection follows current queue members and refuses a vanished station or group', (t) => {
  const { home, root, snapshot } = project(t);
  const id = 'q2000000000000001';
  const q = queue(root, id, [], [1, 2, 3, 4, 5].map((n) => future(n)));
  writeTicketQueue(home, q, true);
  const base = { ...initialMonitorState(), activeTab: 'execution', execution: { cursor: metroStationItem(id, 'overflow-0') } };
  const draw = (state) => renderMonitor({ state, width: 62, height: 28, nowMs: Date.now(), execution: snapshot() });
  const frame = draw(base);
  const hit = targets(frame.workboard.rows).find((h) => h.stationId === 'overflow-0');
  const ids = hit.inspect.groupedIds;
  const opened = handleMonitorInput(frame.state, { type: 'key', key: 'enter' }, { frame, nowMs: Date.now() }).state;
  assert.equal(opened.subpage.kind, 'station-detail');
  assert.deepEqual(opened.subpage.station.groupedIds, ids);
  const readFrame = (state) => draw(state).lines.map(stripAnsi).join('\n');
  assert.match(readFrame(opened), /State\s+not started/);

  const [failed, landed, waiting] = ids;
  q.tickets.push({ ticket: failed, failed: { at: new Date().toISOString(), reason: 'Synthetic failure' }, blockers: [] },
    { ticket: landed, landed: true, blockers: [] });
  q.future = q.future.filter(({ ticket }) => ticket !== failed && ticket !== landed);
  writeTicketQueue(home, q);
  const live = readFrame(opened);
  assert.match(live, /State\s+failed/);
  assert.ok(live.split('\n').some((line) => line.includes(failed) && line.includes('failed')));
  assert.ok(live.split('\n').some((line) => line.includes(landed) && line.includes('landed')));
  assert.ok(live.split('\n').some((line) => line.includes(waiting) && line.includes('queued')));
  assert.doesNotMatch(live, /State\s+(done|landed)/);

  const single = { ...base, subpage: { kind: 'station-detail', flow: id, stationId: waiting,
    station: { id: waiting, kind: 'worker', state: 'working', gate: { k: 2, n: 3, state: 'working', command: 'old gate' } } } };
  assert.match(readFrame(single), /State\s+queued/);
  assert.doesNotMatch(readFrame(single), /old gate/);
  q.future = q.future.filter(({ ticket }) => ticket !== waiting);
  writeTicketQueue(home, q);
  assert.match(readFrame(opened), /Station not available/);
  const vanished = readFrame(single);
  assert.match(vanished, /Station not available/);
  assert.doesNotMatch(vanished, /old gate|waiting|working/);
});

test('saveBatch: stations agree with the real item index; malformed sidecars never look like an unstarted pool', (t) => {
  const { home, root, flows, snapshot, read } = project(t);
  const flow = 'b3000000000000001';
  const batch = { flow, cwd: root, project_root: root, pane: '', state: 'working', created_at: Date.now(),
    template: 'batch', host: 'detached', scale: { role: 'sonic', count: 4, max_parallel: 2 },
    steps: { items: { state: 'running' } }, epoch: 0, streak: 0, settled: 0, failures: 0, notices: {} };
  for (const states of [['done', 'waiting', 'waiting', 'waiting'], ['done', 'running', 'failed', 'cancelled'], ['cancelled', 'done', 'done', 'done']]) {
    saveBatch(home, batch, states.map((state, i) => ({ item: i + 1, pilot: i === 0, preset: null, state })));
    const run = read(flow);
    assert.equal(Object.values(run.metro.stations.find((s) => s.id === 'pool').pool).reduce((a, b) => a + b, 0), states.length);
    checkProjection(run, [`Pilot ${Number(states[0] === 'done')}/1`, 'Pool', 'Summary'], words);
  }
  const index = join(flows, flow, 'index.json');
  for (const bad of ['{', '{"items":[{}]}']) {
    fs.writeFileSync(index, bad);
    assert.equal(snapshot().complete, false);
    const run = read(flow), pool = run.metro.stations.find((s) => s.kind === 'pool');
    assert.equal(pool.state, 'unknown');
    assert.equal(pool.pool, undefined);
    assert.match(text(workflowDetailRows(run, 60)), /Pool of 4 unknown/);
    assert.doesNotMatch(text(stationDetailRows(run, pool.id, undefined, 60, Date.now())), /waiting|not started|Counts/);
  }
});

test('composed workflow creation: stored dependencies and step identities project without paint-time reconstruction', async (t) => {
  const { home, root, flows, snapshot, read } = project(t);
  // The production plan path freezes the graph and publishes the header. Open a cursor using the same writer, without starting a worker.
  const { run: id } = await callWorkflow(home, null, { op: 'plan', cwd: root, graph: { name: 'synthetic-stations', version: 1,
    steps: { choose: { kind: 'handback', to: 'main', ask: 'Choose a sample', options: ['yes', 'no'] },
      confirm: { kind: 'handback', to: 'main', ask: 'Confirm the sample', options: ['yes', 'no'], needs: ['choose'] } } } });
  const path = join(flows, `${id}.json`);
  const header = JSON.parse(fs.readFileSync(path, 'utf8'));
  saveHeader(home, { ...header, state: 'working', steps: { ...header.steps, choose: { state: 'done' } } });
  const run = read(id);
  assert.deepEqual(run.metro.edges, [{ from: 'choose', to: 'confirm' }]);
  checkProjection(run, ['choose', 'confirm'], words);
  fs.writeFileSync(join(flows, id, 'graph.json'), '{');
  assert.equal(snapshot().complete, false);
  assert.equal(read(id), undefined);
  // A bad header cannot supply the evidence for a known-zero waiting count.
  fs.writeFileSync(path, '{');
  assert.equal(countProjectWaitingRuns(home, root), null);
  assert.equal(snapshot().complete, false);
  fs.renameSync(flows, join(home, 'saved-flows'));
  fs.writeFileSync(flows, 'not a directory');
  assert.equal(countProjectWaitingRuns(home, root), null, 'ENOTDIR is not an empty flows directory');
  assert.equal(snapshot().complete, false);
});

test('prewalk reservation and scout receipts project ordered scout outcomes; broken receipts are unknown', (t) => {
  const { home, root, flows, snapshot, read } = project(t);
  const id = 'j5000000000000001';
  const scouts = ['code', 'plan'].map((kind) => ({ kind, source: 'caller', question: `Synthetic ${kind} question`, includeContext: false }));
  // Reserve in a fresh process: the prewalk writer binds its HUD home at module load.
  const env = { ...process.env, HUD_HOME: home };
  delete env.HUD_JOB_DIR;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { reservePrewalk } from ${JSON.stringify(new URL('../../dist/mcp/prewalk-flow.js', import.meta.url).href)};
    const [id, root, scouts] = process.argv.slice(1);
    reservePrewalk({ job: id, role: 'imp', project_root: root }, 'mcp', {
      launch: { cwd: root, args: {}, chain: { role: 'imp' }, plan: { candidates: [], effective: { places: [], exhausted: [] } } },
      scouts: JSON.parse(scouts),
    }, []);
  `, id, root, JSON.stringify(scouts)], { env });
  assert.deepEqual(read(id).metro.stations.map((s) => s.id), ['code', 'plan', 'target']);
  const index = join(flows, id, 'index.json');
  writeJsonPrivate(index, { scouts: [{ kind: 'code', source: 'caller', ms: 12 }, { kind: 'plan', source: 'caller', failure: 'Synthetic failure', ms: 6 }] });
  checkProjection(read(id), ['code prewalk scout', 'plan prewalk scout', 'Worker'], words);
  assert.deepEqual(read(id).metro.stations.map((s) => s.state), ['done', 'failed', 'waiting']);
  fs.rmSync(index);
  fs.mkdirSync(index); // An existing non-file is not a missing legacy receipt.
  assert.equal(snapshot().complete, false);
  assert.deepEqual(read(id).metro.stations.slice(0, 2).map((s) => s.state), ['unknown', 'unknown']);
});
