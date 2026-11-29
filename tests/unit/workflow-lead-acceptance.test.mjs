import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ProjectCollector } from '../../dist/collectors/project-board.js';
import { answerTicketQueueHandback, cancelTicketQueueRun, startTicketQueue } from '../../dist/mcp/ticket-queue.js';
import { readTicketQueue, recordDecision, ticketQueueView, writeTicketQueue } from '../../dist/mcp/ticket-queue-state.js';
import { countProjectWaitingRuns, executionSnapshot } from '../../dist/collectors/execution.js';
import { stripAnsi } from '../../dist/render/colors.js';
import { runDetailRows } from '../../dist/render/execution-run-detail.js';
import { executionRows } from '../../dist/render/execution-view.js';
import { buildAcceptPacket, buildRemovalAmbiguityPacket, buildReviewBrief, extractReportNotes } from '../../dist/mcp/workflow-lead.js';
import { reportSignature } from '../../dist/roles/cli-turn.js';
import { JOB_RETENTION_MS, pruneLandFlows } from '../../dist/runtime/work-retention.js';
import { pinnedQueueJobs } from '../../dist/unattended/state.js';
import { stopChild } from '../helpers/process-cleanup.mjs';
import { resultValue, rpcClient, until } from '../helpers/thin-mcp-harness.mjs';
import { writeFixtureFile } from '../helpers/thin-mcp-files.mjs';
import { collectDeliveredNotices, goodTicket, promptNotices, setupWorkflowProject } from '../helpers/workflow-ticket-project.mjs';

test('ticket check refuses a run with gaps including empty Approved removals and lists every missing field', { timeout: 20_000 }, async t => {
  const f = await setupWorkflowProject(t, {
    tickets: {
      '01-gaps.md': '# 01: Missing pieces\n\n**Status:** ready-for-agent\n**Blocked by:** 99\n\n## Comments\n',
      '02-no-try.md': '# 02: Missing live try\n\n**Status:** ready-for-agent\n**Approved removals:**\n**Blocked by:** none\n\n**What to build:** Something.\n\n- [ ] One check\n\n## Comments\n',
    },
  });
  const { result } = await f.rpc('tools/call', {
    name: 'hud_tickets', arguments: { op: 'run', feature: 'sample', cwd: f.root },
  });
  assert.equal(result.isError, true);
  const error = JSON.parse(result.content[0].text).error;
  assert.match(error, /ticket_check_failed/);
  assert.match(error, /sample\/01:.*missing goal \(What to build\).*missing acceptance items.*unknown blocked_by ticket: 99.*missing Live try/);
  assert.match(error, /sample\/02:.*missing Live try.*empty Approved removals/);
  assert.equal(fs.existsSync(join(f.home, 'flows')), false);

  // hud_tickets op: add supports optional approved_removals and live_try extraction into JSON.
  const added = await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'added',
    tickets: [
      { title: 'With removals', blocked_by: [], what: 'Remove old panel.', acceptance: ['Removed'], live_try: 'none', approved_removals: 'old-panel' },
      { title: 'Live try in multiline what', blocked_by: [], what: 'Update greeting text.\n\n**Live try:** run ./greet', acceptance: ['Updated'] },
      { title: 'Live try inline in what', blocked_by: [], what: 'Update banner text. **Live try:** none', acceptance: ['Updated'] },
      { title: 'Explicit live_try keeps what', blocked_by: [], what: 'Keep prose.\n**Live try:** ignored', acceptance: ['Kept'], live_try: 'run explicit' },
      { title: 'Prose mentioning live try', blocked_by: [], what: 'Add a Live try: parser rule.', acceptance: ['Added'] },
    ],
  });
  assert.equal(added.ok, true);
  const { feature: addedDoc } = await f.call('hud_tickets', { op: 'get', cwd: f.root, feature: 'added' });
  assert.deepEqual(addedDoc.tickets[0].approved_removals, ['old-panel']);
  assert.equal(addedDoc.tickets[1].live_try, 'run ./greet');
  assert.equal(addedDoc.tickets[1].what, 'Update greeting text.');
  assert.equal(addedDoc.tickets[2].live_try, 'none');
  assert.equal(addedDoc.tickets[2].what, 'Update banner text.');
  assert.equal(addedDoc.tickets[3].live_try, 'run explicit');
  assert.equal(addedDoc.tickets[3].what, 'Keep prose.\n**Live try:** ignored');
  assert.equal(addedDoc.tickets[4].live_try, 'none');
  assert.equal(addedDoc.tickets[4].what, 'Add a Live try: parser rule.');
});

test('Assumed: lines move to run todo; four assumptions pause a main hand-back asking, wake main, and hud_respond resume lands the item', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, {
    tickets: {
      '01-two-assumed.md': goodTicket(1),
      '02-four-assumed.md': goodTicket(2, { blocked: '01' }),
    },
  });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  const [first] = await f.jobs(flow, 1);
  // Brief includes the workflow run rule and Removes: instruction.
  assert.match(fs.readFileSync(join(f.dir(first), 'brief.md'), 'utf8'), /Workflow run rule:.*Assumed:.*Blockers:.*Removes:/);

  await f.settle(first, {
    report: 'Synthetic done.\n\nAssumed: keep default timeout\nAssumed: preserve JSON field order\n',
  });
  const [, second] = await f.jobs(flow, 2);
  const midRead = await f.call('hud_read', { job: flow });
  assert.deepEqual(midRead.todo.map(x => x.text), ['keep default timeout', 'preserve JSON field order']);
  assert.equal(midRead.changes, undefined);

  // 4 assumptions trigger the report gate -> paused with step asking and a main wake notice.
  await f.settle(second, {
    report: 'Synthetic done.\n\nAssumed: one\nAssumed: two\nAssumed: three\nAssumed: four\n',
  });
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.tickets.state, 'asking');
  assert.equal('no_wake' in paused, false);
  assert.equal('pause_notice' in paused, false);
  assert.equal(paused.handback.kind, 'assumption');
  assert.deepEqual(paused.handback.choices, ['resume', 'stop']);
  assert.match(paused.notices['pause-0'], /Assumed: lines/);
  assert.match(paused.notices['pause-0'], new RegExp(`hud_respond job=${flow} answer=<resume\\|stop>`));
  assert.equal(paused.todo.length, 6);
  const after = await f.call('hud_read', { job: flow });
  assert.equal(after.todo.length, 6);
  const wakeNotices = await collectDeliveredNotices(f, flow, after, 1);
  assert.equal(wakeNotices.length, 1);
  assert.match(wakeNotices[0], /Assumed: lines/);

  // Answering resume via hud_respond approves that report and lands sample/02 in the same run.
  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume: Reviewed all four defaults.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'working');
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const q = f.flow(flow);
  assert.deepEqual(q.tickets.filter(x => x.landed).map(x => x.ticket), ['sample/01', 'sample/02']);
  assert.ok(q.decisions.some(d => d.kind === 'assumption' && d.decision === 'resume' && d.ticket === 'sample/02' && d.worker_job === second));
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

for (const { label, handback_to, report, expectedKind } of [
  { label: 'a scope assumption on default hand-back', report: 'Done.\nAssumed: [scope] kept the old command.\n', expectedKind: 'assumption' },
  { label: 'four assumptions on explicit lead hand-back', handback_to: 'lead', report: 'Done.\nAssumed: one\nAssumed: two\nAssumed: three\nAssumed: four\n', expectedKind: 'assumption' },
  { label: 'a Blockers line on explicit lead hand-back', handback_to: 'lead', report: 'Done.\nBlockers: needs an owner decision on keeping the legacy flag.\n', expectedKind: 'blocker' },
]) {
  test(`${label} goes to a temporary lead and lands on continue without waking main`, { timeout: 45_000 }, async t => {
    const f = await setupWorkflowProject(t, { count: 1 });
    const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to });
    const [first] = await f.jobs(flow, 1);
    await f.settle(first, { report });
    await until(() => f.flow(flow).active_lead?.kind === expectedKind, 15_000);
    const waiting = f.flow(flow);
    const lead = waiting.active_lead.job;
    assert.equal(waiting.unattended, undefined);
    assert.equal(waiting.state, 'working');
    assert.equal(waiting.active_lead.worker_job, first);
    assert.equal(waiting.tickets[0].land, undefined);
    assert.equal(f.job(lead).role, 'lead');
    assert.deepEqual(waiting.notices, {});
    assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);

    await f.settleLead(lead, 'Decision: continue\nReason: The assumptions fit the current spec.\n');
    await until(() => f.flow(flow).tickets[0].landed, 15_000);
    assert.ok(f.job(lead).reaped_at, 'the assumption lead closes before land');
    assert.deepEqual(f.flow(flow).notices, {});
    assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);
  });
}

test('a sampled ticket queue brief says the frame wins and a Frame gap reaches the lead before land', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 0 });
  const added = await f.call('hud_tickets', { op: 'add', cwd: f.root, feature: 'sample', tickets: [{
    title: 'Match the preview', what: 'Build `docs/design/x/preview.mjs` frame C1.',
    acceptance: ['Golden test compares the output with C1.'], blocked_by: [],
  }] });
  assert.equal(added.ok, true);
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const [job] = await f.jobs(flow, 1);
  assert.match(fs.readFileSync(join(f.dir(job), 'brief.md'), 'utf8'),
    /^The named frames are the acceptance standard\..*the frame wins\..*`Frame gap:` line/m);
  await f.settle(job, { report: 'Done.\nBlockers: none\n- **Frame gap:** C1 row 2 still wraps.\nRemoves: none\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'assumption', t.signal);
  const waiting = f.flow(flow), lead = waiting.active_lead.job;
  assert.equal(waiting.active_lead.worker_job, job);
  assert.equal(waiting.tickets[0].land, undefined);
  const packet = fs.readFileSync(join(f.dir(lead), 'brief.md'), 'utf8');
  assert.match(packet, /Trigger: Frame gap: C1 row 2 still wraps\./);
  assert.match(packet, /requires `Decision: repair`[^\n]*unless the owner already accepted that difference in writing; cite it in `Reason:`/);
  await f.settleLead(lead, 'Decision: repair\nReason: C1 row 2 must not wrap.\n');
  await until(() => f.flow(flow).tickets[0].failed, t.signal);
  assert.equal(f.flow(flow).tickets[0].land, undefined);
});

test('a report blocker goes to the assumption lead even with final acceptance to main; continue records it as a todo and lands', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' });
  const [job] = await f.jobs(flow, 1);
  const mixed = 'live try remains; needs a decision on the output contract';
  await f.settle(job, { report: `Blockers: none\nBlockers: ${mixed}\nAssumed: scope stays as written\n` });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker', 15_000);
  const lead = f.flow(flow).active_lead.job;
  const packet = fs.readFileSync(join(f.dir(lead), 'brief.md'), 'utf8');
  assert.ok(packet.includes(`Worker Blockers: lines:\n- ${mixed}`));
  assert.match(packet, /Worker Assumed: lines:\n- scope stays as written/);
  assert.deepEqual(f.flow(flow).notices, {});
  assert.equal(f.flow(flow).tickets[0].land, undefined);

  await f.settleLead(lead, 'Decision: continue\nReason: The ticket already decides the output contract.\n');
  await until(() => f.flow(flow).tickets[0].landed, 15_000);
  const q = f.flow(flow);
  assert.ok(f.job(lead).reaped_at);
  assert.deepEqual(q.decisions.map(d => [d.kind, d.decision]), [['blocker', 'continue']]);
  assert.ok(q.todo.some(item => item.kind === 'blocker' && item.text === mixed));
  assert.deepEqual(q.notices, {});
});

for (const changesHead of [true, false]) test(`ordinary land repair sends ${changesHead ? 'a changed commit with a blocker' : 'a fresh report on the same commit with an assumption'} back to triage`, { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, {
    tickets: { '01-repair.md': goodTicket(1).replace('- [ ] Checked', '- [ ] Common path\n- [ ] Fallback path') },
  });
  const gate = changesHead ? 'grep -q fixed docs/spec.md' : 'test -f "$HOME/synthetic-gate-green"';
  const config = join(f.root, '.hud/project.json');
  fs.writeFileSync(config, JSON.stringify({ land: { base: 'base', gate: [gate], after: [], push: false } }));
  f.git(f.root, 'commit', '-qam', 'Configure synthetic gate');
  const base = f.git(f.root, 'rev-parse', 'HEAD');
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const [job] = await f.jobs(flow, 1);
  const declaration = changesHead ? 'Blockers: The owner must decide the mode.' : 'Assumed: [scope] retain the existing mode.';
  await f.settle(job, { report: `${declaration}\n\n## Not done\n- Acceptance item 1: common path unchecked.\n` });
  const checkout = f.job(job).worktree.root;
  const approved = { head: f.git(checkout, 'rev-parse', 'HEAD'), report_sig: reportSignature(f.dir(job)), job };
  const kind = changesHead ? 'blocker' : 'assumption';
  await until(() => f.flow(flow).active_lead?.kind === kind, 15_000);
  const lead = f.flow(flow).active_lead.job;
  await f.settleLead(lead, 'Decision: continue\nReason: Proceed with the current evidence.\n');

  const land = `f${job.slice(1)}`;
  await until(() => fs.existsSync(join(f.home, 'flows', `${land}.json`)) && f.flow(land).repairs?.[0]?.outcome === 'waiting for worker', 15_000);
  assert.deepEqual(f.flow(land).approval, approved);
  const repair = f.flow(land).repairs[0].job;
  assert.notEqual(repair, job, 'the closed source without a session requires a replacement worker');
  assert.equal(f.job(repair).cwd, checkout);
  assert.equal(f.job(repair).worktree, undefined, 'the replacement does not own the registered worktree');
  if (changesHead) {
    fs.writeFileSync(join(checkout, 'docs/spec.md'), '# Synthetic spec fixed\n');
    f.git(checkout, 'commit', '-qam', 'Fix synthetic gate in ordinary run');
  } else {
    fs.writeFileSync(join(f.env.HOME, 'synthetic-gate-green'), 'green');
  }
  const report = `Synthetic repair finished.\n${declaration}\n\n## Not done\n- Acceptance item 2: fallback path unchecked.\n`;
  for (const id of [job, repair]) writeFixtureFile(join(f.dir(id), 'checks.json'), '{"state":"done","results":[]}');
  await f.settleReport(repair, report);
  const head = f.git(checkout, 'rev-parse', 'HEAD');
  assert.equal(head !== approved.head, changesHead);
  await until(() => f.flow(flow).active_lead?.kind === kind && f.flow(flow).active_lead.job !== lead, 15_000);
  const secondLead = f.flow(flow).active_lead;
  assert.equal(secondLead.worker_job, repair);
  assert.equal(secondLead.head, head);
  assert.equal(secondLead.report_sig, reportSignature(f.dir(repair)));
  assert.notEqual(secondLead.report_sig, approved.report_sig);
  assert.equal(f.flow(land).state, 'failed');
  assert.equal(f.flow(land).landed_sha, undefined);
  assert.equal(f.flow(land).source_sha, approved.head);
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), base, 'new evidence is not published before triage');
  await f.settleLead(secondLead.job, 'Decision: continue\nReason: The repaired evidence is approved.\n');
  await until(() => f.flow(flow).tickets[0].landed, 15_000);
  const finished = f.flow(f.flow(flow).tickets[0].land);
  assert.notEqual(finished.flow, land);
  assert.deepEqual(finished.approval, { head, report_sig: secondLead.report_sig, job: repair });
  assert.equal(finished.protected_spec, undefined, 'ordinary approvals do not impose the unattended spec restriction');
  assert.equal(finished.state, 'completed');
  assert.deepEqual(finished.unfinished_acceptance, [{ id: 2, text: 'Fallback path' }]);
  const record = f.ticketRecord(1, 'sample', 'base');
  assert.equal(record.status, 'ready-for-agent');
  assert.deepEqual(record.acceptance.map(({ id, done }) => [id, done]), [[1, true], [2, false]]);
  assert.equal(record.landing.job, job, 'ticket attribution stays with the source worker');

  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const reviewer = f.flow(flow).review_job;
  const reviewBrief = fs.readFileSync(join(f.dir(reviewer), 'brief.md'), 'utf8');
  assert.deepEqual(f.job(reviewer).from_jobs, [repair]);
  assert.ok(reviewBrief.includes(`report: ${join(f.dir(repair), 'report.md')} | checks: ${join(f.dir(repair), 'checks.json')}`));
  assert.ok(reviewBrief.includes(`${repair} report: ${JSON.stringify(join(f.dir(repair), 'report.md'))}`), 'review context references the repair report');
  assert.ok(!reviewBrief.includes(f.dir(job)));

  await f.settleReview(reviewer);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const packet = fs.readFileSync(join(f.dir(f.flow(flow).active_lead.job), 'brief.md'), 'utf8');
  assert.match(packet, /- sample\/01: Synthetic change 1/);
  assert.ok(packet.includes(`report: ${join(f.dir(repair), 'report.md')} | checks: ${join(f.dir(repair), 'checks.json')}`));
  assert.ok(!packet.includes(f.dir(job)));
});

test('a blocker escalation holds just its ticket and dependent; an independent try-note ticket dispatches and lands before resume', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-synthetic.md': goodTicket(1),
    '02-synthetic.md': goodTicket(2, { blocked: '01' }),
    '03-synthetic.md': goodTicket(3),
  } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, max_parallel: 1 });
  const [heldJob] = await f.jobs(flow, 1);
  const rule = fs.readFileSync(join(f.dir(heldJob), 'brief.md'), 'utf8');
  assert.match(rule, /Blockers: none.*pending live try or owner try is never a blocker.*Try:/);
  await f.settle(heldJob, { report: 'Blockers: needs an owner decision on deleting X\nRemoves: none\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker', 15_000);
  const lead = f.flow(flow).active_lead.job;
  await f.settleLead(lead, 'Decision: escalate\nReason: Deleting X needs owner approval.\nOwner approval: feature-deletion\n');
  const [, independent] = await f.jobs(flow, 2);
  assert.equal(f.job(independent).ticket, 'sample/03');
  const read = await f.call('hud_read', { job: flow });
  assert.equal(read.state, 'working');
  assert.equal(read.handback.ticket, 'sample/01');
  assert.equal(read.held_items[0].owner_approval, 'feature-deletion');
  assert.equal(read.held_items[0].request_id, lead);
  const ready = await f.call('hud_tickets', { op: 'ready', cwd: f.root });
  assert.ok(!ready.tickets.some(({ ticket }) => ticket === 'sample/01'));
  assert.ok(!ready.tickets.some(({ ticket }) => ticket === 'sample/02'));
  const board = await new ProjectCollector(f.root, f.home, f.env, f.env.HOME).collect(true, { workers: [] }, Date.now());
  assert.equal(board.ledger.find(row => row.id === 'SAMPLE-01')?.state, 'blocked');
  const delivered = await collectDeliveredNotices(f, flow, read, 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /held sample\/01: Deleting X needs owner approval/);
  assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);

  await f.settle(independent, { report: 'Blockers: owner live try remains\n- **Blockers:** pending owner try\nBlockers: acceptance try is still pending\nTry: Reopen the synthetic panel.\nRemoves: none\n' });
  await until(() => f.flow(flow).tickets[1].landed, 15_000);
  const working = await f.call('hud_read', { job: flow });
  assert.equal(working.state, 'working');
  assert.deepEqual(working.landed, ['sample/03']);
  assert.deepEqual(working.blocked, [{ ticket: 'sample/02', blockers: ['sample/01'] }]);
  assert.deepEqual(working.todo.map(item => item.text), [
    'owner live try remains', 'pending owner try', 'acceptance try is still pending', 'Reopen the synthetic panel.',
  ]);
  assert.deepEqual(working.decisions.map(d => [d.kind, d.decision]), [['blocker', 'escalate']]);
  assert.equal(working.changes, undefined);

  const resumed = await f.call('hud_respond', { job: flow, request_id: read.handback.request_id, answer: 'resume: Owner approved X.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'working');
  assert.equal(resumed.handback, undefined);
  const [, , dependent] = await f.jobs(flow, 3);
  assert.equal(f.job(dependent).ticket, 'sample/02');
  assert.deepEqual(f.flow(flow).tickets.filter(x => x.landed).map(x => x.ticket), ['sample/01', 'sample/03']);
  assert.deepEqual(f.flow(flow).decisions.map(d => [d.kind, d.decision, d.worker_job]), [
    ['blocker', 'escalate', heldJob],
    ['blocker', 'resume', heldJob],
  ]);
});

test('extractReportNotes parses heading/empty Blockers, qualified none, try notes with detail, and mixed blockers', () => {
  // Heading-plus-bullet and empty declarations never clear silently.
  assert.deepEqual(
    extractReportNotes('## Blockers:\n- Owner must decide on deleting X\n\nRemoves: none\n'),
    { blockers: ['Owner must decide on deleting X'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('## Blockers\n\n- Owner must decide on deleting X\n- owner live try remains: reopen the panel\n\n## Checks\n- passed\n'),
    { blockers: ['Owner must decide on deleting X'], tries: ['owner live try remains: reopen the panel'] },
  );
  assert.equal(extractReportNotes('Blockers:\nRemoves: none\n').blockers.length, 1);
  assert.equal(extractReportNotes('## Blockers\n\nRemoves: none\n').blockers.length, 1);
  assert.deepEqual(extractReportNotes('## Blockers\n- none\n'), { blockers: [], tries: [] });

  // Qualified none clears and preserves any try note.
  assert.deepEqual(extractReportNotes('Blockers: none requiring an owner decision.\n'), { blockers: [], tries: [] });
  assert.deepEqual(
    extractReportNotes('Blockers: none (owner live try remains)\n'),
    { blockers: [], tries: ['owner live try remains'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: none - only the live try\n'),
    { blockers: [], tries: ['only the live try'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: none (owner live try remains: reopen the panel)\n'),
    { blockers: [], tries: ['owner live try remains: reopen the panel'] },
  );
  // Caveated none naming an owner decision still blocks.
  assert.deepEqual(
    extractReportNotes('Blockers: none - owner must decide on deleting X\n'),
    { blockers: ['none - owner must decide on deleting X'], tries: [] },
  );

  // Pending-try phrase with plain try detail is a try note; mixed or second-clause text still blocks.
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel\n'),
    { blockers: [], tries: ['owner live try remains: reopen the panel'] },
  );
  assert.deepEqual(
    extractReportNotes('- **Blockers:** owner live try remains: reopen the panel\n  and observe\n- **Removes:** none\n'),
    { blockers: [], tries: ['owner live try remains: reopen the panel and observe'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: run ./greet and observe the output\n'),
    { blockers: [], tries: ['owner live try remains: run ./greet and observe the output'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: look at the status bar\n'),
    { blockers: [], tries: ['owner live try remains: look at the status bar'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel\n  and pick which layout ships\nRemoves: none\n'),
    { blockers: ['owner live try remains: reopen the panel and pick which layout ships'], tries: [] },
  );
  // Soft-wrapped continuation at the same indent stays attached through the Markdown paragraph/field boundary.
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel\nand pick which layout ships\nRemoves: none\n'),
    { blockers: ['owner live try remains: reopen the panel and pick which layout ships'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('- **Blockers:** owner live try remains: reopen the panel\nand pick which layout ships\n- **Removes:** none\n'),
    { blockers: ['owner live try remains: reopen the panel and pick which layout ships'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('## Blockers\n- owner live try remains: reopen the panel\nand pick which layout ships\n'),
    { blockers: ['owner live try remains: reopen the panel and pick which layout ships'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel\nand observe\nRemoves: none\n'),
    { blockers: [], tries: ['owner live try remains: reopen the panel and observe'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: none\nVerdict: pass\nChecks: passed\n**Summary:** done\n'),
    { blockers: [], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: none (owner live try remains: reopen the panel and pick which layout ships)\n'),
    { blockers: ['none (owner live try remains: reopen the panel and pick which layout ships)'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel and keep the old footer\n'),
    { blockers: ['owner live try remains: reopen the panel and keep the old footer'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel; pick a layout\n'),
    { blockers: ['owner live try remains: reopen the panel; pick a layout'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: reopen the panel; keep the old footer\n'),
    { blockers: ['owner live try remains: reopen the panel; keep the old footer'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: check whether the old flag stays\n'),
    { blockers: ['owner live try remains: check whether the old flag stays'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: check with the owner\n'),
    { blockers: ['owner live try remains: check with the owner'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: live try remains and the owner must decide on deleting X\n'),
    { blockers: ['live try remains and the owner must decide on deleting X'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: owner live try remains: owner must decide on deleting X\n'),
    { blockers: ['owner live try remains: owner must decide on deleting X'], tries: [] },
  );
  // Indented child bullets remain in their enclosing field while sibling bullets stop it.
  assert.deepEqual(
    extractReportNotes('- Blockers: owner live try remains\n  - Owner must choose which layout ships\n- Removes: none\n'),
    { blockers: ['Owner must choose which layout ships'], tries: ['owner live try remains'] },
  );
  assert.deepEqual(
    extractReportNotes('- Blockers: owner live try remains\n  - Owner must choose\n    which layout ships\n  - Second owner decision\n- Removes: none\n'),
    { blockers: ['Owner must choose which layout ships', 'Second owner decision'], tries: ['owner live try remains'] },
  );
  assert.deepEqual(
    extractReportNotes('Blockers: none\n  - Owner must choose which layout ships\nRemoves: none\n'),
    { blockers: ['Owner must choose which layout ships'], tries: [] },
  );
  assert.deepEqual(
    extractReportNotes('- Blockers: none\n- Other top-level bullet\n'),
    { blockers: [], tries: [] },
  );
});

test('mixed try-detail Blockers with a Markdown wrap, semicolon, or indented child go to the lead instead of landing silently', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-mixed-and.md': goodTicket(1),
    '02-mixed-semi.md': goodTicket(2, { blocked: 'none' }),
    '03-indented-child.md': goodTicket(3, { blocked: 'none' }),
  } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, max_parallel: 3 });
  const [job1, job2, job3] = await f.jobs(flow, 3);

  const andLine = 'owner live try remains: reopen the panel and pick which layout ships';
  await f.settle(job1, { report: `Done.\nBlockers: ${andLine.replace(' and ', '\n  and ')}\nRemoves: none\n` });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker' && f.flow(flow).active_lead.ticket === 'sample/01', 15_000);
  const lead1 = f.flow(flow).active_lead.job;
  assert.ok(fs.readFileSync(join(f.dir(lead1), 'brief.md'), 'utf8').includes(`Worker Blockers: lines:\n- ${andLine}`));
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.land, undefined);
  await f.settleLead(lead1, 'Decision: escalate\nReason: Owner must pick which layout ships.\nOwner approval: value-tradeoff\n');
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.held?.request_id === lead1, 15_000);

  const semiLine = 'owner live try remains: reopen the panel; keep the old footer';
  await f.settle(job2, { report: `Done.\nBlockers: ${semiLine}\nRemoves: none\n` });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker' && f.flow(flow).active_lead.ticket === 'sample/02', 15_000);
  const lead2 = f.flow(flow).active_lead.job;
  assert.ok(fs.readFileSync(join(f.dir(lead2), 'brief.md'), 'utf8').includes(`Worker Blockers: lines:\n- ${semiLine}`));
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/02')?.land, undefined);
  await f.settleLead(lead2, 'Decision: escalate\nReason: Second clause is not a plain observation.\nOwner approval: scope\n');
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/02')?.held?.request_id === lead2, 15_000);

  const childBlocker = 'Owner must choose which layout ships';
  await f.settle(job3, { report: `Done.\n- Blockers: owner live try remains\n  - ${childBlocker}\n- Removes: none\n` });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker' && f.flow(flow).active_lead.ticket === 'sample/03', 15_000);
  const lead3 = f.flow(flow).active_lead.job;
  assert.ok(fs.readFileSync(join(f.dir(lead3), 'brief.md'), 'utf8').includes(`Worker Blockers: lines:\n- ${childBlocker}`));
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/03')?.land, undefined);
  await f.settleLead(lead3, 'Decision: escalate\nReason: Indented child blocker requires owner choice.\nOwner approval: value-tradeoff\n');
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/03')?.held?.request_id === lead3, 15_000);

  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('qualified none and try-with-detail Blockers land without a lead while recording try notes in run todo', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-qualified-none.md': goodTicket(1),
    '02-try-detail.md': goodTicket(2, { blocked: 'none' }),
  } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, max_parallel: 2, handback_to: 'main' });
  const [job1, job2] = await f.jobs(flow, 2);
  await f.settle(job1, { report: 'Done.\nBlockers: none requiring an owner decision.\nRemoves: none\n' });
  await f.settle(job2, {
    report: 'Done.\nBlockers: none (owner live try remains)\nBlockers: owner live try remains: reopen the synthetic panel\nRemoves: none\n',
  });
  await until(() => f.flow(flow).tickets.filter(x => x.landed).length === 2, t.signal);
  const q = f.flow(flow);
  const leads = fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[a-f0-9]{16}$/.test(id)).map(f.job).filter(j => j.role === 'lead');
  assert.equal(leads.length, 0, 'qualified none and try-with-detail must land without launching a lead');
  assert.deepEqual(
    q.todo.filter(item => item.kind === 'try').map(item => item.text),
    ['owner live try remains', 'owner live try remains: reopen the synthetic panel'],
  );
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('heading-plus-bullet and mixed-try Blockers reach the lead; item-hold resume requires request_id and targets only that hold', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-heading-blocker.md': goodTicket(1),
    '02-mixed-try-blocker.md': goodTicket(2, { blocked: 'none' }),
  } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, max_parallel: 2 });
  const [job1, job2] = await f.jobs(flow, 2);

  await f.settle(job1, { report: '## Blockers:\n- Owner must decide on deleting legacy flag X\n\nRemoves: none\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker' && f.flow(flow).active_lead.ticket === 'sample/01', 15_000);
  const lead1 = f.flow(flow).active_lead.job;
  assert.match(fs.readFileSync(join(f.dir(lead1), 'brief.md'), 'utf8'), /Worker Blockers: lines:\n- Owner must decide on deleting legacy flag X/);
  await f.settleLead(lead1, 'Decision: escalate\nReason: Deleting X needs owner decision.\nOwner approval: feature-deletion\n');
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.held?.request_id === lead1, 15_000);

  await f.settle(job2, { report: 'Blockers: live try remains and the owner must decide on deleting Y\nRemoves: none\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'blocker' && f.flow(flow).active_lead.ticket === 'sample/02', 15_000);
  const lead2 = f.flow(flow).active_lead.job;
  assert.match(fs.readFileSync(join(f.dir(lead2), 'brief.md'), 'utf8'), /Worker Blockers: lines:\n- live try remains and the owner must decide on deleting Y/);
  await f.settleLead(lead2, 'Decision: escalate\nReason: Deleting Y needs owner decision.\nOwner approval: feature-deletion\n');
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/02')?.held?.request_id === lead2, 15_000);

  // Two holds are open: ID-less resume must be refused and leave both holds untouched.
  const noIdTwo = await f.call('hud_respond', { job: flow, answer: 'resume: Approved.' });
  assert.equal(noIdTwo.ok, false);
  assert.equal(noIdTwo.code, 'invalid_arguments');
  assert.deepEqual(
    f.flow(flow).tickets.filter(x => x.held).map(x => [x.ticket, x.held.request_id]),
    [['sample/01', lead1], ['sample/02', lead2]],
  );

  // Explicit request_id resumes only the second hold and leaves the first held.
  const resumedSecond = await f.call('hud_respond', { job: flow, request_id: lead2, answer: 'resume: Owner approved Y.' });
  assert.equal(resumedSecond.ok, true);
  assert.equal(resumedSecond.handback.request_id, lead1);
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/02')?.landed === true, 15_000);
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.held?.request_id, lead1);
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.landed, undefined);

  // Even with one hold left, ID-less resume is still refused.
  const noIdOne = await f.call('hud_respond', { job: flow, answer: 'resume' });
  assert.equal(noIdOne.ok, false);
  assert.equal(noIdOne.code, 'invalid_arguments');
  assert.equal(f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.held?.request_id, lead1);

  // Resuming with lead1 clears the remaining hold and lands ticket 01.
  const resumedFirst = await f.call('hud_respond', { job: flow, request_id: lead1, answer: 'resume: Owner approved X.' });
  assert.equal(resumedFirst.ok, true);
  assert.equal(resumedFirst.handback, undefined);
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.landed === true, 15_000);
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('an assumption lead hold records head/sig; same-report resume stays paused with resolution notice; corrected turn re-judges and lands', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-scope.md': goodTicket(1) } });
  const runArgs = { op: 'run', feature: 'sample', cwd: f.root };
  const { flow } = await f.call('hud_tickets', runArgs);
  const [first] = await f.jobs(flow, 1);
  await f.settle(first, { report: 'Done.\nAssumed: [scope] removed the old command.\n' });
  const initialHead = f.git(f.job(first).worktree.root, 'rev-parse', 'HEAD');
  await until(() => f.flow(flow).active_lead?.kind === 'assumption', 15_000);
  const lead1 = f.flow(flow).active_lead.job;
  await f.settleLead(lead1, 'Decision: hold\nReason: Deletes a user-visible command.\nOwner approval: feature-deletion\n');
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.handback.kind, 'escalate');
  assert.equal(paused.handback.owner_approval, 'feature-deletion');
  assert.equal(paused.tickets[0].land, undefined);
  assert.equal(paused.tickets[0].held.owner_approval, 'feature-deletion');
  assert.equal(paused.tickets[0].held.head, initialHead);
  assert.ok(paused.tickets[0].held.report_sig, 'hold records report signature');
  assert.equal(paused.review_job, undefined);
  assert.equal(paused.verdict, undefined);
  assert.equal(Object.keys(paused.notices).length, 1);
  const initialSig = paused.tickets[0].held.report_sig;

  // Resuming with the same report keeps the item held and pauses with the manual-resolution notice; no review/accept/finish.
  const sameResume = await f.call('hud_tickets', runArgs);
  assert.notEqual(sameResume.flow, flow);
  const stillPaused = await f.end(sameResume.flow);
  assert.equal(stillPaused.state, 'paused', JSON.stringify(stillPaused));
  assert.equal(stillPaused.handback.kind, 'escalate');
  assert.equal(stillPaused.handback.owner_approval, 'feature-deletion');
  assert.equal(stillPaused.tickets[0].land, undefined);
  assert.equal(stillPaused.tickets[0].landed, undefined);
  assert.equal(stillPaused.tickets[0].held.owner_approval, 'feature-deletion');
  assert.equal(stillPaused.tickets[0].held.head, initialHead);
  assert.equal(stillPaused.tickets[0].held.report_sig, initialSig);
  assert.equal(stillPaused.review_job, undefined);
  assert.equal(stillPaused.verdict, undefined);
  assert.equal(stillPaused.steps.review.state, 'waiting');
  assert.equal(stillPaused.steps.accept.state, 'waiting');
  const leadsAfterSame = fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[a-f0-9]{16}$/.test(id)).map(f.job).filter(j => j.role === 'lead');
  assert.equal(leadsAfterSame.length, 1, 'same-report resume must not launch review/accept or duplicate leads');
  const readSame = await f.call('hud_read', { job: sameResume.flow });
  const sameNotices = await collectDeliveredNotices(f, sameResume.flow, readSame, 1);
  assert.equal(sameNotices.length, 1);
  assert.match(sameNotices[0], /worker correction.*hud_land.*stop/i);
  assert.deepEqual(readSame.landed, []);

  // A new worker turn that still triggers an assumption is re-judged (never blanket-approved) and can hold again.
  const sentAt2 = new Date().toISOString();
  writeFixtureFile(join(f.dir(first), 'job.json'), JSON.stringify({ ...f.job(first), pi_sent_at: sentAt2 }));
  await f.settle(first, { body: 'Updated synthetic implementation.\n', report: 'Updated.\nAssumed: [scope] altered output contract.\n' });
  const head2 = f.git(f.job(first).worktree.root, 'rev-parse', 'HEAD');
  assert.notEqual(head2, initialHead);
  const rejudgeResume = await f.call('hud_tickets', runArgs);
  await until(() => f.flow(rejudgeResume.flow).active_lead?.kind === 'assumption', 15_000);
  const lead2 = f.flow(rejudgeResume.flow).active_lead.job;
  assert.notEqual(lead2, lead1);
  await f.settleLead(lead2, 'Decision: hold\nReason: Still requires a docs/spec.md change.\nOwner approval: spec-change\n');
  const heldAgain = await f.end(rejudgeResume.flow);
  assert.equal(heldAgain.state, 'paused', JSON.stringify(heldAgain));
  assert.equal(heldAgain.tickets[0].held.owner_approval, 'spec-change');
  assert.equal(heldAgain.tickets[0].held.head, head2);
  assert.notEqual(heldAgain.tickets[0].held.report_sig, initialSig);
  assert.equal(heldAgain.verdict, undefined);

  // Worker publishes a clean corrected report -> resume un-holds, re-judges, lands, reviews and accepts cleanly.
  const sentAt3 = new Date().toISOString();
  writeFixtureFile(join(f.dir(first), 'job.json'), JSON.stringify({ ...f.job(first), pi_sent_at: sentAt3 }));
  await f.settle(first, { body: 'Restored synthetic command.\n', report: 'Restored the old command cleanly.\nRemoves: none\n' });
  const cleanResume = await f.call('hud_tickets', runArgs);
  await until(() => f.flow(cleanResume.flow).tickets[0]?.landed === true, 15_000);
  assert.equal(f.flow(cleanResume.flow).tickets[0].held, undefined);
  await until(() => Boolean(f.flow(cleanResume.flow).review_job), 15_000);
  await f.settleReview(f.flow(cleanResume.flow).review_job);
  await until(() => f.flow(cleanResume.flow).active_lead?.kind === 'accept', 15_000);
  await f.settleLead(f.flow(cleanResume.flow).active_lead.job, 'Decision: finish\nReason: Verified corrected turn.\n');
  const done = await f.end(cleanResume.flow);
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.equal(done.tickets[0].landed, true);
  assert.equal(done.tickets[0].held, undefined);
  assert.equal(done.verdict, 'finish: Verified corrected turn.');
});

test('a single held ticket manually landed before resume survives retention past JOB_RETENTION_MS and is reviewed and accepted by the successor', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-synthetic.md': goodTicket(1, { ownerTry: 'yes' }) } });
  const runArgs = { op: 'run', feature: 'sample', cwd: f.root };
  const { flow } = await f.call('hud_tickets', runArgs);
  const [job] = await f.jobs(flow, 1);
  await f.settle(job, { report: 'Done.\nAssumed: [scope] removed the old command.\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'assumption', 15_000);
  await f.settleLead(f.flow(flow).active_lead.job, 'Decision: hold\nReason: Deletes a user-visible command.\nOwner approval: feature-deletion\n');
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.tickets[0].held.owner_approval, 'feature-deletion');

  const manual = await f.call('hud_land', { job });
  await until(() => f.flow(manual.flow).state === 'completed', 20_000);
  assert.equal(f.ticketRecord(1, 'sample', 'base')?.status, 'ready-for-human');
  assert.equal(f.flow(flow).tickets[0].landed, undefined, 'the paused run has not observed the land');

  // Seed an unrelated completed job so the shifted retention pass proves ordinary retention ran.
  const expiredJob = 'j00000000000000e1', expiredDir = f.dir(expiredJob), nowIso = new Date().toISOString();
  fs.mkdirSync(expiredDir, { recursive: true });
  writeFixtureFile(join(expiredDir, 'job.json'), JSON.stringify({ job: expiredJob, role: 'imp', cwd: f.root, created_at: nowIso, reaped_at: nowIso }));
  writeFixtureFile(join(expiredDir, 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true, ended_at: nowIso, settled_at: nowIso }));
  writeFixtureFile(join(expiredDir, 'report.md'), 'Expired report.\n');

  const shiftImport = `data:text/javascript,${encodeURIComponent(`const realNow = Date.now; Date.now = () => realNow() + ${2 * JOB_RETENTION_MS};`)}`;
  const runFutureRetention = async () => {
    await until(() => Boolean(f.job(job).reaped_at) && !fs.existsSync(join(f.home, 'watch.pid')), 15_000);
    const watcher = spawnSync(process.execPath, ['--import', shiftImport, resolve('packages/hud-mcp/bin/hud-watch.mjs')], {
      env: f.env, encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(watcher.status, 0, watcher.stderr || String(watcher.error));
  };

  // Retention pass past JOB_RETENTION_MS must prune ordinary expired jobs while keeping the manual land receipt and source report.
  const reportPath = join(f.dir(job), 'report.md');
  const landPath = join(f.home, 'flows', `${manual.flow}.json`);
  await runFutureRetention();
  assert.equal(fs.existsSync(expiredDir), false, 'ordinary completed job without a hold ages out');
  assert.ok(fs.existsSync(reportPath), 'source job report survives retention until successor consumes it');
  assert.ok(fs.existsSync(landPath), 'manual land receipt survives retention until successor consumes it');

  const resumed = await f.call('hud_tickets', runArgs);
  assert.notEqual(resumed.flow, flow);
  await until(() => Boolean(f.flow(resumed.flow).review_job), 15_000);
  const q = f.flow(resumed.flow), predecessor = f.flow(flow);
  for (const run of [predecessor, q]) {
    assert.deepEqual(run.tickets.map(x => [x.ticket, x.job, x.land, x.landed, x.held]), [['sample/01', job, manual.flow, true, undefined]]);
  }
  assert.equal(predecessor.superseded_by, resumed.flow);
  const pins = pinnedQueueJobs(f.home);
  assert.equal(pins.held.has(job), false, 'the resolved hold no longer pins the worktree or logs');
  assert.ok(pins.evidence.has(job), 'the successor keeps the adopted report and receipt through review and acceptance');
  const reviewBrief = fs.readFileSync(join(f.dir(q.review_job), 'brief.md'), 'utf8');
  assert.match(reviewBrief, /Landed tickets and design intent:\s+- sample\/01:/);
  assert.ok(reviewBrief.includes(reportPath), 'review brief cites the retained worker report');
  assert.ok(fs.existsSync(reportPath), 'report cited by review still exists');
  await f.settleReview(q.review_job);
  await until(() => f.flow(resumed.flow).active_lead?.kind === 'accept', 15_000);
  const lead = f.flow(resumed.flow).active_lead.job;
  const acceptBrief = fs.readFileSync(join(f.dir(lead), 'brief.md'), 'utf8');
  assert.match(acceptBrief, /Tickets, Live Try & Reports\s+- sample\/01:/);
  assert.ok(acceptBrief.includes(reportPath), 'accept brief cites the retained worker report');
  assert.ok(fs.existsSync(reportPath), 'report cited by accept still exists');
  await f.settleLead(lead, 'Decision: finish\nReason: Verified manual land.\n');
  const done = await f.end(resumed.flow);
  assert.equal(done.state, 'completed');
  assert.equal(done.verdict, 'finish: Verified manual land.');
  assert.match(done.notices['end-0'], /Landed: sample\/01\./);

  const now = Date.now();
  const view = executionSnapshot(f.home, { workers: [], lanes: [] }, { root: f.root, pane: null, complete: true }, now);
  const rows = executionRows(view, undefined, 80, now);
  const recent = rows.findIndex(row => stripAnsi(row.text).includes('Recently ended'));
  assert.ok(recent >= 0);
  const recentRow = id => stripAnsi(rows.slice(recent + 1).find(row => row.execRun === id)?.text ?? '');
  assert.match(recentRow(flow), /superseded · 1 landed/);
  assert.match(recentRow(resumed.flow), /\b1 landed\b/);

  // Once the successor completes, normal retention releases both the retained report and land receipt.
  await runFutureRetention();
  assert.equal(fs.existsSync(f.dir(job)), false, 'source job directory is released after successor completes');
  assert.equal(fs.existsSync(landPath), false, 'manual land receipt is released after successor completes');
});

test('a temporarily missing ticket file keeps an ordinary hold pinned across retention and resume', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-synthetic.md': goodTicket(1) } });
  const flow = 'q0000000000000002', job = 'j0000000000000002';
  const flows = join(f.home, 'flows'), oldAt = new Date(Date.now() - 48 * 3600_000).toISOString();
  const ticketFile = join(f.root, f.ticketPath(1));
  fs.mkdirSync(flows, { recursive: true });
  fs.mkdirSync(f.dir(job), { recursive: true });
  writeFixtureFile(join(f.dir(job), 'job.json'), JSON.stringify({
    job, role: 'imp', cwd: f.root, ticket: 'sample/01', ticket_queue: flow, created_at: oldAt, reaped_at: oldAt,
  }));
  writeFixtureFile(join(f.dir(job), 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true, ended_at: oldAt, settled_at: oldAt }));
  writeFixtureFile(join(f.dir(job), 'report.md'), 'Held report.\n');
  writeFixtureFile(join(flows, `${flow}.json`), JSON.stringify({
    flow, root: f.root, pane: f.env.HERDR_PANE_ID, feature: 'sample', task: false, max_parallel: 1,
    state: 'paused', created_at: oldAt, updated_at: oldAt,
    tickets: [{
      ticket: 'sample/01', path: ticketFile, role: 'imp', job,
      held: { reason: 'Owner approval', at: oldAt, owner_approval: 'feature-deletion' },
    }],
  }));

  // Simulate a branch switch hiding the ticket file during a retention pass.
  fs.unlinkSync(ticketFile);
  assert.ok(pinnedQueueJobs(f.home).held.has(job), 'retention treats a missing ticket file as not closed');
  const watcher = spawnSync(process.execPath, [resolve('packages/hud-mcp/bin/hud-watch.mjs')], {
    env: f.env, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(watcher.status, 0, watcher.stderr || String(watcher.error));
  assert.ok(fs.existsSync(join(f.dir(job), 'report.md')), 'held job survives retention while ticket file is missing');

  // Resume agrees the item is not closed: it carries the held item forward and pauses awaiting resolution.
  const resumed = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const pausedAgain = await f.end(resumed.flow);
  assert.equal(pausedAgain.state, 'paused');
  assert.equal(pausedAgain.tickets.length, 1);
  assert.equal(pausedAgain.tickets[0].job, job);
  assert.ok(pausedAgain.tickets[0].held);
  assert.match(pausedAgain.reason, /stays held.*hud_land/);
});

test('resume does not treat closed held tickets as landed without a completed receipt for their own job', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-synthetic.md': goodTicket(1, { status: 'done' }),
    '02-synthetic.md': goodTicket(2, { status: 'ready-for-human' }),
    '03-synthetic.md': goodTicket(3, { status: 'done' }),
  } });
  const flow = 'q0000000000000001', flows = join(f.home, 'flows'), at = new Date().toISOString();
  fs.mkdirSync(flows, { recursive: true });
  const tickets = [1, 2, 3].map(n => ({
    ticket: `sample/0${n}`, path: join(f.root, f.ticketPath(n)), role: 'imp',
    job: `j000000000000000${n}`, held: { reason: 'Owner approval', at, owner_approval: 'feature-deletion' },
  }));
  writeFixtureFile(join(flows, `${flow}.json`), JSON.stringify({
    flow, root: f.root, pane: f.env.HERDR_PANE_ID, feature: 'sample', task: false, max_parallel: 1,
    state: 'paused', created_at: at, updated_at: at, tickets,
  }));
  // No receipt for 01; 02's land failed; the completed receipt in 03's family belongs to another job.
  for (const [n, job, state] of [[2, tickets[1].job, 'failed'], [3, 'j0000000000000009', 'completed']]) {
    const land = `f000000000000000${n}`;
    writeFixtureFile(join(flows, `${land}.json`), JSON.stringify({ flow: land, job, state, step: 'done' }));
  }
  const resumed = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const done = await f.end(resumed.flow);
  assert.equal(done.state, 'completed');
  assert.deepEqual(done.tickets, []);
  assert.equal(done.review_job, undefined);
  assert.equal(done.verdict, undefined);
  const predecessor = f.flow(flow);
  assert.equal(predecessor.state, 'superseded');
  assert.deepEqual(predecessor.tickets, tickets, 'supersession does not mark a closed ticket landed without verification');
});

test('an ordinary run with a landed ticket and a held item never reaches review or finish; head-only change re-judges on resume', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, {
    tickets: {
      '01-clean.md': goodTicket(1),
      '02-held.md': goodTicket(2, { blocked: 'none' }),
    },
  });
  const runArgs = { op: 'run', feature: 'sample', max_parallel: 2, cwd: f.root };
  const { flow } = await f.call('hud_tickets', runArgs);
  const [first, second] = await f.jobs(flow, 2);
  await f.settle(first);
  await until(() => f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.landed === true, t.signal);
  await f.settle(second, { report: 'Done.\nAssumed: [scope] removed legacy flag.\n' });
  await until(() => f.flow(flow).active_lead?.kind === 'assumption', t.signal);
  const lead1 = f.flow(flow).active_lead.job;
  await f.settleLead(lead1, 'Decision: hold\nReason: Deletes a user-visible flag.\nOwner approval: feature-deletion\n');
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.tickets.find(x => x.ticket === 'sample/01').landed, true);
  assert.equal(paused.tickets.find(x => x.ticket === 'sample/02').held.owner_approval, 'feature-deletion');
  assert.equal(paused.review_job, undefined);
  assert.equal(paused.verdict, undefined);

  // Resuming with sample/02 unchanged must stay paused and never advance to review/accept/finish despite sample/01 landing.
  const sameResume = await f.call('hud_tickets', runArgs);
  const stillPaused = await f.end(sameResume.flow);
  assert.equal(stillPaused.state, 'paused', JSON.stringify(stillPaused));
  assert.equal(stillPaused.tickets.find(x => x.ticket === 'sample/01').landed, true);
  assert.equal(stillPaused.tickets.find(x => x.ticket === 'sample/02').held.owner_approval, 'feature-deletion');
  assert.equal(stillPaused.review_job, undefined);
  assert.equal(stillPaused.verdict, undefined);
  const readSame = await f.call('hud_read', { job: sameResume.flow });
  const sameNotices = await collectDeliveredNotices(f, sameResume.flow, readSame, 1, t.signal);
  assert.equal(sameNotices.length, 1);
  assert.match(sameNotices[0], /worker correction.*hud_land.*stop/i);

  // Moving only the worker worktree HEAD (same report) un-holds and re-judges via a new assumption lead.
  const wt2 = f.job(second).worktree.root;
  fs.writeFileSync(join(wt2, 'sample-02.txt'), 'Restored legacy flag.\n');
  f.git(wt2, 'add', 'sample-02.txt');
  f.git(wt2, 'commit', '-qm', 'Restore legacy flag');
  const headResume = await f.call('hud_tickets', runArgs);
  await until(() => f.flow(headResume.flow).active_lead?.kind === 'assumption', t.signal);
  const lead2 = f.flow(headResume.flow).active_lead.job;
  assert.notEqual(lead2, lead1);
  await f.settleLead(lead2, 'Decision: continue\nReason: Legacy flag restored in new commit.\n');
  await until(() => f.flow(headResume.flow).tickets.find(x => x.ticket === 'sample/02')?.landed === true, t.signal);
  await until(() => Boolean(f.flow(headResume.flow).review_job), t.signal);
  await f.settleReview(f.flow(headResume.flow).review_job);
  await until(() => f.flow(headResume.flow).active_lead?.kind === 'accept', t.signal);
  await f.settleLead(f.flow(headResume.flow).active_lead.job, 'Decision: finish\nReason: Both tickets landed cleanly.\n');
  const done = await f.end(headResume.flow);
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.deepEqual(done.tickets.filter(x => x.landed).map(x => x.ticket).sort(), ['sample/01', 'sample/02']);
});

test('a scope assumption on main hand-back pauses asking and wakes main; hud_respond resume lands it and stop cancels cleanly', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-scope.md': goodTicket(1) } });
  const args = { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root, handback_to: 'main' };
  const { flow } = await f.call('hud_tickets', args);
  const [first] = await f.jobs(flow, 1);
  const assumed = '[scope] added a new public command';
  await f.settle(first, { report: `Done.\n\nAssumed: ${assumed}\n` });
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.tickets.state, 'asking');
  assert.equal('no_wake' in paused, false);
  assert.equal(paused.handback.kind, 'assumption');
  assert.deepEqual(paused.handback.choices, ['resume', 'stop']);
  assert.match(paused.reason, /scope assumption/);
  assert.match(paused.notices['pause-0'], /scope assumption/);
  assert.match(paused.notices['pause-0'], new RegExp(`hud_respond job=${flow} answer=<resume\\|stop>`));
  const readPaused = await f.call('hud_read', { job: flow });
  const delivered = await collectDeliveredNotices(f, flow, readPaused, 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /scope assumption/);
  const leads = fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[a-f0-9]{16}$/.test(id)).map(f.job).filter(j => j.role === 'lead');
  assert.equal(leads.length, 0, 'main-handback runs keep the breaker with zero leads');

  // hud_respond resume approves the exact report/commit and continues to land in the same run.
  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'working');
  await until(() => {
    const q = f.flow(flow);
    assert.equal(q.state, 'working', JSON.stringify(q));
    return Boolean(q.review_job);
  }, 15_000);
  const landed = await f.call('hud_read', { job: flow });
  assert.deepEqual(landed.landed, ['sample/01']);
  assert.equal(landed.jobs[0].job, first);
  assert.deepEqual(landed.todo, [{ source: `sample/01 (${first})`, kind: 'assumed', text: assumed }]);
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });

  // hud_respond stop cancels a report-gate pause cleanly.
  f.writeJsonTicket(1, {}, 'stopgate');
  f.git(f.root, 'add', '.hud/tickets/stopgate.json');
  f.git(f.root, 'commit', '-qm', 'stopgate feature');
  const { flow: stopFlow } = await f.call('hud_tickets', { op: 'run', feature: 'stopgate', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  const [stopJob] = await f.jobs(stopFlow, 1);
  await f.settle(stopJob, { report: 'Done.\nAssumed: [scope] changed public flag.\n' });
  const pausedStop = await f.end(stopFlow);
  assert.equal(pausedStop.state, 'paused');
  assert.equal(pausedStop.steps.tickets.state, 'asking');
  const stopped = await f.call('hud_respond', { job: stopFlow, answer: 'stop: Owner rejected scope change.' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, 'cancelled');
  assert.match(stopped.reason, /stopped: Owner rejected scope change\./);
  assert.equal(f.flow(stopFlow).steps.tickets.state, 'cancelled');
});

test('one main resume approves a repair scope assumption and lands that report in the same run', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const config = join(f.root, '.hud/project.json');
  writeFixtureFile(config, JSON.stringify({ land: { base: 'base', gate: ['test -f fixed'], after: [], push: false } }));
  f.git(f.root, 'commit', '-qam', 'Configure synthetic gate');
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' });
  const [job] = await f.jobs(flow, 1);
  await f.settle(job, { report: 'Assumed: [scope] retain the existing mode.\n' });
  const initial = await f.end(flow);
  assert.equal(initial.handback.kind, 'assumption');
  assert.equal(initial.handback.job, job);
  assert.equal((await f.call('hud_respond', { job: flow, answer: 'resume' })).ok, true);

  const attempt = () => {
    const land = f.flow(flow).tickets[0].land;
    return land && f.flow(land).repairs?.[0];
  };
  await until(() => attempt()?.outcome === 'waiting for worker', t.signal);
  const repair = attempt().job, checkout = f.job(repair).cwd;
  assert.notEqual(repair, job);
  writeFixtureFile(join(checkout, 'fixed'), 'Synthetic repair.\n');
  f.git(checkout, 'add', 'fixed'); f.git(checkout, 'commit', '-qm', 'Fix synthetic gate');
  await f.settleReport(repair, 'Assumed: [scope] add a fallback mode.\n');

  const head = f.git(checkout, 'rev-parse', 'HEAD'), sig = reportSignature(f.dir(repair));
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.handback.kind, 'assumption');
  assert.equal(paused.handback.job, repair);
  assert.deepEqual(paused.handback.assumption, { head, report_sig: sig });
  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  await until(() => {
    const q = f.flow(flow);
    assert.equal(q.state, 'working', JSON.stringify(q));
    return q.tickets[0].landed;
  }, t.signal);
  const q = f.flow(flow), item = q.tickets[0];
  assert.equal(item.approved_assumptions_head, head);
  assert.equal(item.approved_assumptions_sig, sig);
  assert.deepEqual(f.flow(item.land).approval, { head, report_sig: sig, job: repair });
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('a Blockers-line report-gate pause on main hand-back (without lead) leaves tickets asking, wakes main, and hud_respond resume lands it', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-blocker.md': goodTicket(1) } });
  const projectJson = join(f.root, '.hud', 'project.json');
  const baseConfig = JSON.parse(fs.readFileSync(projectJson, 'utf8'));
  writeFixtureFile(projectJson, JSON.stringify({ ...baseConfig, roles: ['imp', 'reviewer'] }));

  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  const [first] = await f.jobs(flow, 1);
  const blockerText = 'needs an owner decision on removing legacy output';
  await f.settle(first, { report: `Done.\nBlockers: ${blockerText}\nRemoves: none\n` });

  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.tickets.state, 'asking');
  assert.equal(paused.handback.kind, 'blocker');
  assert.deepEqual(paused.handback.choices, ['resume', 'stop']);
  assert.match(paused.notices['pause-0'], /Blockers:/);
  assert.match(paused.notices['pause-0'], new RegExp(`hud_respond job=${flow} answer=<resume\\|stop>`));
  const readPaused = await f.call('hud_read', { job: flow });
  const delivered = await collectDeliveredNotices(f, flow, readPaused, 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /Blockers:/);
  const leads = fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[a-f0-9]{16}$/.test(id)).map(f.job).filter(j => j.role === 'lead');
  assert.equal(leads.length, 0);

  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume: Approved legacy output removal.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'working');
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const q = f.flow(flow);
  assert.deepEqual(q.tickets.filter(x => x.landed).map(x => x.ticket), ['sample/01']);
  assert.ok(q.todo.some(item => item.kind === 'blocker' && item.text === blockerText));
  assert.ok(q.decisions.some(d => d.kind === 'blocker' && d.decision === 'resume' && d.ticket === 'sample/01'));
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('hud_tickets run superseding a paused run keeps an in-flight land and adopts a land that completed while paused', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, {
    tickets: {
      '01-inflight.md': goodTicket(1),
      '02-gate.md': goodTicket(2, { blocked: 'none' }),
    },
  });
  const gateStarted = join(f.home, 'gate-started');
  const gateRelease = join(f.home, 'gate-release');
  t.after(() => { try { fs.writeFileSync(gateRelease, '1'); } catch {} });
  const projectJson = join(f.root, '.hud', 'project.json');
  const baseConfig = JSON.parse(fs.readFileSync(projectJson, 'utf8'));
  const waitScript = `const fs=require('fs');if(!fs.existsSync(${JSON.stringify(gateStarted)})){fs.writeFileSync(${JSON.stringify(gateStarted)},'1');while(!fs.existsSync(${JSON.stringify(gateRelease)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);}`;
  writeFixtureFile(projectJson, JSON.stringify({
    ...baseConfig,
    land: { ...baseConfig.land, gate: [`${JSON.stringify(process.execPath)} -e ${JSON.stringify(waitScript)}`] },
  }));

  const runArgs = { op: 'run', feature: 'sample', max_parallel: 2, cwd: f.root, handback_to: 'main' };
  const { flow } = await f.call('hud_tickets', runArgs);
  const [job1, job2] = await f.jobs(flow, 2);

  // Start ticket 01 landing and hold its gate open so the land is genuinely in flight.
  await f.settle(job1);
  await until(() => fs.existsSync(gateStarted) && Boolean(f.flow(flow).tickets.find(x => x.ticket === 'sample/01')?.land), 15_000);
  const inFlightLand = f.flow(flow).tickets.find(x => x.ticket === 'sample/01').land;

  // Ticket 02 pauses the run on a report gate while ticket 01's land is still in flight.
  await f.settle(job2, { report: 'Done.\nAssumed: one\nAssumed: two\nAssumed: three\nAssumed: four\n' });
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.tickets.state, 'asking');
  assert.equal(f.flow(inFlightLand).state, 'running');

  // Supersede the paused run while ticket 01's land is still in flight: new run's jobs keep it.
  const superseded = await f.call('hud_tickets', runArgs);
  assert.notEqual(superseded.flow, flow);
  assert.equal(f.flow(flow).superseded_by, superseded.flow);
  assert.deepEqual(
    superseded.jobs.map(j => [j.ticket, j.job, j.land]),
    [['sample/01', job1, inFlightLand], ['sample/02', job2, undefined]],
  );

  // Release the gate: both ticket 01 (carried in-flight land) and ticket 02 finish landing and reach review.
  fs.writeFileSync(gateRelease, '1');
  await until(() => Boolean(f.flow(superseded.flow).review_job), 20_000);
  const after = f.flow(superseded.flow);
  assert.deepEqual(after.tickets.filter(x => x.landed).map(x => x.ticket).sort(), ['sample/01', 'sample/02']);
  assert.equal(after.tickets.find(x => x.ticket === 'sample/01').land, inFlightLand);
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });

  // Also verify: a non-held in-flight land that already completed (closing the ticket) while the predecessor was paused is adopted, not dropped.
  f.writeJsonTicket(1, {}, 'donepause');
  f.writeJsonTicket(2, { blocked: 'none' }, 'donepause');
  f.git(f.root, 'add', '.hud/tickets/donepause.json');
  f.git(f.root, 'commit', '-qm', 'donepause feature');
  fs.rmSync(gateStarted, { force: true });
  fs.rmSync(gateRelease, { force: true });

  const doneArgs = { op: 'run', feature: 'donepause', max_parallel: 2, cwd: f.root, handback_to: 'main' };
  const { flow: flow2 } = await f.call('hud_tickets', doneArgs);
  const [dj1, dj2] = await f.jobs(flow2, 2);
  await f.settle(dj1);
  await until(() => fs.existsSync(gateStarted) && Boolean(f.flow(flow2).tickets.find(x => x.ticket === 'donepause/01')?.land), 15_000);
  const land2 = f.flow(flow2).tickets.find(x => x.ticket === 'donepause/01').land;
  await f.settle(dj2, { report: 'Done.\nAssumed: [scope] changed option.\n' });
  const paused2 = await f.end(flow2);
  assert.equal(paused2.state, 'paused');
  assert.equal(paused2.tickets.find(x => x.ticket === 'donepause/01').landed, undefined);

  // Let ticket 01's land finish (and mark the ticket done on base) while flow2 is paused.
  fs.writeFileSync(gateRelease, '1');
  await until(() => f.flow(land2).state === 'completed', 20_000);
  assert.equal(f.flow(flow2).tickets.find(x => x.ticket === 'donepause/01').landed, undefined);

  const superseded2 = await f.call('hud_tickets', doneArgs);
  assert.notEqual(superseded2.flow, flow2);
  assert.ok(superseded2.jobs.some(j => j.ticket === 'donepause/01' && j.job === dj1 && j.land === land2), JSON.stringify(superseded2));
  assert.ok(superseded2.landed.includes('donepause/01'), JSON.stringify(superseded2));
  await until(() => Boolean(f.flow(superseded2.flow).review_job), 20_000);
  assert.deepEqual(f.flow(superseded2.flow).tickets.filter(x => x.landed).map(x => x.ticket).sort(), ['donepause/01', 'donepause/02']);
  await f.call('hud_tickets', { op: 'run', feature: 'donepause', cwd: f.root, cancel: true });
});

for (const change of ['report', 'head']) {
  test(`a changed source ${change} is judged again on resuming an assumption hand-back`, { timeout: 45_000 }, async t => {
    const f = await setupWorkflowProject(t, { count: 1 });
    const args = { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' };
    const { flow } = await f.call('hud_tickets', args);
    const [first] = await f.jobs(flow, 1);
    const report = 'Done.\nAssumed: [scope] kept the old command\n';
    await f.settle(first, { report });
    assert.equal((await f.end(flow)).handback.kind, 'assumption');

    if (change === 'report') {
      // A new turn settled while the queue was paused, keeping the source and Assumed: line unchanged.
      const sentAt = new Date().toISOString();
      writeFixtureFile(join(f.dir(first), 'job.json'), JSON.stringify({ ...f.job(first), pi_sent_at: sentAt }));
      await until(() => Date.now() > Date.parse(sentAt) + 1, t.signal);
      writeFixtureFile(join(f.dir(first), 'report.md'), report.replace('Done.', 'Updated.'));
      writeFixtureFile(join(f.dir(first), 'STATUS.json'), JSON.stringify({ state: 'closed', output_written: true, settled_at: new Date().toISOString() }));
    } else {
      // Move the source before resuming, leaving the report and its signature untouched.
      f.git(f.job(first).worktree.root, 'commit', '--allow-empty', '-qm', 'Updated synthetic source');
    }
    const resumed = await f.call('hud_tickets', args);
    assert.notEqual(resumed.flow, flow);
    const paused = await f.end(resumed.flow);
    assert.equal(paused.state, 'paused', JSON.stringify(paused));
    assert.equal(paused.handback.kind, 'assumption');
    assert.equal(paused.handback.job, first);
    assert.equal(paused.tickets[0].land, undefined);
  });
}

test('worker and reviewer questions use temporary leads with no hud_land; owner-try outside unattended stays ready-for-human', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-question.md': goodTicket(1, { ownerTry: 'yes' }) } });
  writeFixtureFile(f.env.HUD_SETTINGS_PATH, JSON.stringify({ autoPrewalk: false, roleCaps: { lead: 1, imp: 1 } }));
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root });
  const [first] = await f.jobs(flow, 1);

  // Worker asks a question -> temporary lead starts, main is NOT woken.
  const qa = join(f.dir(first), 'qa');
  fs.mkdirSync(qa, { recursive: true });
  writeFixtureFile(join(qa, 'q1.md'), '# Question q1 from Synthetic\n\nShould we keep format A or B?\n');
  await until(() => f.flow(flow).active_lead?.kind === 'question', 15_000);
  const lead1 = f.flow(flow).active_lead.job;
  assert.equal(f.job(lead1).role, 'lead');
  assert.equal(f.job(lead1).cli.agent, 'claude');
  assert.equal(f.job(lead1).model, 'claude-opus-5-5');
  assert.equal(f.job(lead1).thinking, 'high');
  assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);

  // Verify the lead job has HUD MCP tools + hud_report, and NOT hud_ask OR hud_land.
  const leadMcp = spawn(process.execPath, [resolve('packages/hud-mcp/bin/hud-mcp.mjs')], {
    cwd: f.root, env: { ...f.env, HUD_JOB_DIR: f.dir(lead1) }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const leadMcpExit = once(leadMcp, 'exit');
  f.onCleanup(() => stopChild(leadMcp, leadMcpExit, { closeStdin: true }));
  const leadRpc = rpcClient(leadMcp);
  const listed = (await leadRpc('tools/list')).result.tools.map(tool => tool.name);
  assert.ok(listed.includes('hud_read') && listed.includes('hud_tickets') && listed.includes('hud_report'));
  assert.ok(!listed.includes('hud_ask'));
  assert.ok(!listed.includes('hud_land'), 'lead must not be given hud_land');
  const landCall = await leadRpc('tools/call', { name: 'hud_land', arguments: { job: first } });
  assert.equal(landCall.result.isError, true);
  assert.equal(JSON.parse(landCall.result.content[0].text).code, 'worker_cannot_dispatch');
  const leadReadFlow = resultValue((await leadRpc('tools/call', { name: 'hud_read', arguments: { job: flow } })).result);
  assert.equal(leadReadFlow.flow, flow);
  assert.equal(leadReadFlow.changes, undefined);

  // Lead 1 answers the question and closes immediately.
  await f.settleLead(lead1, 'Decision: answer\nReason: Format A matches the spec.\nAnswer: Use format A.\nTodo: Document format A in reference\n');
  await until(() => !f.flow(flow).active_lead && fs.existsSync(join(qa, 'q1.answer.md')), 15_000);
  assert.equal(fs.readFileSync(join(qa, 'q1.answer.md'), 'utf8'), 'Use format A.');
  assert.ok(f.job(lead1).reaped_at, 'question lead closed immediately after answering');
  assert.ok(f.fakeLog().some(c => c.command === 'hud-reap' && c.args[0] === f.dir(lead1)));

  // Ticket 01 settles and lands -> milestone reviewer asks a question!
  await f.settle(first);
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const reviewJob = f.flow(flow).review_job;
  const revQa = join(f.dir(reviewJob), 'qa');
  fs.mkdirSync(revQa, { recursive: true });
  writeFixtureFile(join(revQa, 'q1.md'), '# Question q1 from Reviewer\n\nWas format A intentional?\n');

  // Reviewer question routes through the SAME temporary-lead handler!
  await until(() => f.flow(flow).active_lead?.kind === 'question' && f.flow(flow).active_lead.worker_job === reviewJob, 15_000);
  const revLead = f.flow(flow).active_lead.job;
  assert.notEqual(revLead, lead1);
  writeFixtureFile(join(f.dir(revLead), 'refuse-reap'), '');
  await f.settleLead(revLead, 'Decision: answer\nReason: Intentional per prior decision.\nAnswer: Yes, format A is intentional.\n');
  await until(() => !f.flow(flow).active_lead && fs.existsSync(join(revQa, 'q1.answer.md')), 15_000);
  assert.equal(fs.readFileSync(join(revQa, 'q1.answer.md'), 'utf8'), 'Yes, format A is intentional.');
  const duringReview = f.flow(flow);
  assert.equal(duringReview.state, 'working');
  assert.equal(f.job(revLead).reaped_at, undefined);
  assert.deepEqual(duringReview.unclosed_leads.map(lead => lead.job), [revLead]);
  assert.equal(duringReview.decisions[1].decision, 'answer');
  assert.equal(duringReview.decisions[1].close_error, duringReview.unclosed_leads[0].reason);

  // Reviewer finishes -> acceptance starts Lead 3 (separate job).
  await f.settleReview(reviewJob);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const lead3 = f.flow(flow).active_lead.job;
  assert.notEqual(lead3, revLead);
  await f.settleLead(lead3, 'Decision: finish\nReason: Clean acceptance.\n');
  const done = await f.end(flow);
  assert.equal(done.state, 'completed');
  assert.ok(f.job(lead3).reaped_at, 'acceptance lead closed after answering');
  assert.equal(done.decisions.length, 3);
  assert.deepEqual(done.decisions.map(d => d.job), [lead1, revLead, lead3]);

  // Outside unattended runs, Owner try: yes ticket stays ready-for-human!
  assert.equal(f.ticketRecord(1)?.status, 'ready-for-human');
  const mainRead = await f.call('hud_read', { job: flow });
  assert.equal(mainRead.changes.length, 1);
  assert.match(mainRead.changes[0], /Verdict: finish: Clean acceptance\. Todo: 1\./);
});

test('question lead escalations at tickets and review resume only after answering the specific worker', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const [worker] = await f.jobs(flow, 1);

  async function escalateAndAnswer(step, job, epoch) {
    const question = join(f.dir(job), 'qa', 'q1.md');
    writeFixtureFile(question, '# Question q1\n\nWhich synthetic layout should ship?\n');
    await until(() => f.flow(flow).active_lead?.kind === 'question', 15_000);
    const lead = f.flow(flow).active_lead;
    assert.equal(lead.worker_job, job);
    await f.settleLead(lead.job, 'Decision: escalate\nReason: The owner needs to pick a layout.\n');

    const paused = await f.end(flow);
    assert.equal(paused.state, 'paused');
    assert.equal(paused.steps[step].state, 'asking');
    assert.deepEqual(paused.handback.choices, ['stop']);
    assert.equal(paused.handback.job, job);
    assert.equal(paused.handback.question, 'q1');
    const target = `hud_respond job=${job} request_id=q1`;
    const notice = paused.notices[`pause-${epoch}`];
    assert.ok(notice.includes(target));
    assert.doesNotMatch(notice, /answer=<resume/);
    const refusesResume = await f.call('hud_respond', { job: flow, answer: 'resume' });
    assert.equal(refusesResume.code, 'invalid_choice');
    assert.ok(refusesResume.error.includes(target));
    assert.equal(f.flow(flow).epoch, epoch);
    assert.equal(f.flow(flow).state, 'paused');

    const response = await f.call('hud_respond', { job, request_id: 'q1', answer: 'Use the compact layout.' });
    assert.equal(response.queue_resumed, flow);
    assert.equal(fs.readFileSync(join(f.dir(job), 'qa', 'q1.answer.md'), 'utf8'), 'Use the compact layout.');
    const reopened = f.flow(flow);
    assert.equal(reopened.state, 'working');
    assert.equal(reopened.steps[step].state, 'running');
    assert.equal(reopened.epoch, epoch + 1);
    assert.equal(reopened.active_lead, undefined);
    assert.ok(reopened.decisions.some(d => d.step === step && d.kind === 'question' && d.decision === 'answer' &&
      d.job === 'main' && d.worker_job === job && d.question === 'q1'));
  }

  await escalateAndAnswer('tickets', worker, 0);
  await f.settle(worker);
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const reviewer = f.flow(flow).review_job;
  await escalateAndAnswer('review', reviewer, 1);
  assert.equal(f.flow(flow).review_job, reviewer);
  await f.settleReview(reviewer);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  await f.settleLead(f.flow(flow).active_lead.job);
  assert.equal((await f.end(flow)).state, 'completed');
});

test('failed question delivery retries up to bound even with a refused lead close', { timeout: 60_000 }, async t => {
  // Failed delivery (headless worker not waiting) does NOT record success or loop.
  const f = await setupWorkflowProject(t, { tickets: { '01-delivery.md': goodTicket(1) } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root });
  const [first] = await f.jobs(flow, 1);
  // Make the worker appear headless with state=idle_grace (not waiting_orchestrator) so answerWorkerQuestion returns worker_not_waiting.
  writeFixtureFile(join(f.dir(first), 'job.json'), JSON.stringify({ ...f.job(first), headless: true }));
  writeFixtureFile(join(f.dir(first), 'STATUS.json'), JSON.stringify({ state: 'idle_grace', output_written: false }));
  const qa = join(f.dir(first), 'qa');
  fs.mkdirSync(qa, { recursive: true });
  writeFixtureFile(join(qa, 'q1.md'), '# Question q1\n\nAnswer me?\n');

  await until(() => f.flow(flow).active_lead?.kind === 'question', 15_000);
  const qLead = f.flow(flow).active_lead.job;
  writeFixtureFile(join(f.dir(qLead), 'refuse-reap'), '');
  await f.settleLead(qLead, 'Decision: answer\nReason: Trying to answer.\nAnswer: Go ahead.\n');

  // Delivery fails -> bounded retries -> escalates with delivery_failed, never spawning a 2nd lead or looping!
  const stopped = await f.end(flow);
  assert.equal(stopped.state, 'paused', JSON.stringify(stopped));
  assert.match(stopped.reason, /answer delivery failed.*worker_not_waiting/);
  assert.deepEqual(stopped.unclosed_leads.map(lead => lead.job), [qLead]);
  assert.deepEqual(stopped.decisions.map(d => [d.job, d.decision, d.close_error]),
    [[qLead, 'delivery_failed', stopped.unclosed_leads[0].reason]]);
  const allLeads = fs.readdirSync(join(f.home, 'jobs')).filter(id => /^j[a-f0-9]{16}$/.test(id)).map(f.job).filter(j => j.role === 'lead');
  assert.equal(allLeads.length, 1, 'no duplicate lead spawned on delivery failure');
});

test('refused acceptance lead closes do not stop same-run repair and finish or send an extra notice', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-initial.md': goodTicket(1, { liveTry: 'Run synthetic smoke' }) } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root });
  const [first] = await f.jobs(flow, 1);
  await f.settle(first);

  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const review1 = f.flow(flow).review_job;
  const firstLand = f.flow(f.flow(flow).tickets[0].land).landed_sha;
  const firstBrief = fs.readFileSync(join(f.dir(review1), 'brief.md'), 'utf8');
  assert.ok(firstBrief.includes(`- sample/01: \`git show --stat ${firstLand}\`\n`));
  assert.doesNotMatch(firstBrief, /new since previous review/);

  // Move HEAD after dispatch so the explicit review range differs from the context range at settlement.
  f.git(f.root, 'commit', '--allow-empty', '-qm', 'Advance tracker HEAD');
  const reviewed = { base: f.git(f.root, 'rev-parse', `${firstLand}^`), head: firstLand };
  writeFixtureFile(join(f.dir(review1), 'job.json'), JSON.stringify({ ...f.job(review1), reviewed }));
  await f.settleReview(review1);

  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const lead1 = f.flow(flow).active_lead.job;
  assert.match(fs.readFileSync(join(f.dir(lead1), 'brief.md'), 'utf8'), /Live try: Run synthetic smoke/);

  // Lead 1 adds a repair ticket via hud_tickets and reports Decision: repair.
  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'sample',
    tickets: [{ title: 'Repair edge case', blocked_by: [1], what: 'Fix reviewer finding.', acceptance: ['Edge case fixed'], live_try: 'none' }],
  });
  writeFixtureFile(join(f.dir(lead1), 'refuse-reap'), '');
  await f.settleLead(lead1, 'Decision: repair\nReason: Fix reviewer finding in ticket 02.\nTodo: Consider refactor later\n');

  const [, repairTicketJob] = await f.jobs(flow, 2);
  assert.equal(f.job(repairTicketJob).ticket, 'sample/02');
  assert.equal(f.flow(flow).repair_rounds, 1);
  assert.equal(f.job(lead1).reaped_at, undefined);
  assert.deepEqual(f.flow(flow).unclosed_leads.map(lead => lead.job), [lead1]);
  assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);

  writeFixtureFile(join(f.root, 'other-feature.txt'), 'Unrelated landing.\n');
  f.git(f.root, 'add', 'other-feature.txt');
  f.git(f.root, 'commit', '-qm', 'Land another feature');
  const unrelated = f.git(f.root, 'rev-parse', 'HEAD');

  const repairRoot = f.job(repairTicketJob).worktree.root;
  writeFixtureFile(join(repairRoot, 'repair-code.txt'), 'Synthetic first repair patch.\n');
  f.git(repairRoot, 'add', 'repair-code.txt');
  f.git(repairRoot, 'commit', '-qm', 'First repair patch');
  const source = f.git(repairRoot, 'rev-parse', 'HEAD');
  await f.settle(repairTicketJob);
  await until(() => f.flow(flow).review_job && f.flow(flow).review_job !== review1, 15_000);
  const q = readTicketQueue(f.home, flow), review2 = q.review_job;
  const repairLand = f.flow(q.tickets[1].land).landed_sha;
  const repairFirst = f.git(f.root, 'rev-parse', `${repairLand}^`);
  assert.notEqual(repairFirst, source, 'review uses the published cherry-pick, not the worker SHA');
  assert.deepEqual(q.tickets[1].land_commit.shas, [repairFirst, repairLand]);
  assert.ok(f.git(f.root, 'log', '--format=%H', `${q.start_head}..HEAD`).split('\n').includes(unrelated));
  const brief = fs.readFileSync(join(f.dir(review2), 'brief.md'), 'utf8');
  assert.ok(!brief.includes(unrelated));
  assert.deepEqual(brief.split('\n').filter(line => line.includes(`${q.start_head}..HEAD`)), [
    `Context range (includes other features' commits): ${q.start_head}..HEAD — do not declare this as the reviewed range.`,
  ]);
  const combined = `git show ${firstLand} ${repairFirst} ${repairLand} --`;
  const commands = [
    `- sample/01: \`git show --stat ${firstLand}\``,
    `- sample/02: \`git show --stat ${repairFirst} ${repairLand}\` (new since previous review)`,
    `Combined file-scoped diff (append paths after \`--\` to narrow): \`${combined}\``,
  ];
  const gitShows = text => text.split('\n').filter(line => line.includes('git show'));
  assert.deepEqual(gitShows(brief), commands);
  // The caller has no access to the fixture worker's live receipts, and queue order need not be landing order.
  const rebuilt = buildReviewBrief({ ...q, tickets: q.tickets.toReversed() }, 'Synthetic review').task;
  assert.deepEqual(gitShows(rebuilt), commands);
  const [local, repair] = q.tickets;
  const repo = join(f.root, 'synthetic-target');
  const mixed = buildReviewBrief({ ...q, tickets: [local, { ...repair, repo }] }, 'Synthetic review').task;
  assert.deepEqual(gitShows(mixed), []);
  assert.ok(mixed.includes(`Tracker diff range: ${q.start_head}..HEAD`));
  assert.ok(mixed.includes(`target repo: ${repo} | land: ${repair.land}`));
  const patch = f.git(f.root, ...combined.split(' ').slice(1), 'sample-02.txt');
  assert.match(patch, /\+Synthetic implementation\./);
  assert.doesNotMatch(patch, /sample-01\.txt|other-feature\.txt/);
  const codePatch = f.git(f.root, ...combined.split(' ').slice(1), 'repair-code.txt');
  assert.match(codePatch, /\+Synthetic first repair patch\./);
  await f.settleReview(review2);

  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const lead2 = f.flow(flow).active_lead.job;
  assert.notEqual(lead2, lead1);
  writeFixtureFile(join(f.dir(lead2), 'refuse-reap'), '');
  await f.settleLead(lead2, 'Decision: finish\nReason: Repair verified and clean.\n');

  const done = await f.end(flow);
  assert.equal(done.state, 'completed');
  assert.equal(done.handback, undefined);
  assert.equal(f.job(lead2).reaped_at, undefined);
  assert.deepEqual(done.reviews.map(review => review.job), [review1, review2]);
  assert.deepEqual(done.reviews[0].reviewed, reviewed);
  assert.equal(Object.hasOwn(done.reviews[1], 'reviewed'), false);
  const read1 = await f.call('hud_read', { job: flow });
  assert.deepEqual(read1.reviews, done.reviews);
  const now = Date.now();
  const view = executionSnapshot(f.home, { workers: [], lanes: [] }, { root: f.root, pane: null, complete: true }, now);
  const run = view.runs.find(run => run.flow === flow);
  const panel = runDetailRows(run, 80, now).map(row => stripAnsi(row.text));
  const shortRange = (base, head) => `${base.slice(0, 7)}..${head.slice(0, 7)}`;
  assert.deepEqual(panel.flatMap(line => line.match(/\b[0-9a-f]{7}\.\.[0-9a-f]{7}\b/g) ?? []), [
    shortRange(reviewed.base, reviewed.head),
  ]);
  assert.deepEqual(read1.landed, ['sample/01', 'sample/02']);
  assert.deepEqual(read1.unclosed_leads.map(lead => lead.job), [lead1, lead2]);
  assert.ok(read1.unclosed_leads.every(lead => lead.reason === 'Synthetic close refused'));
  assert.deepEqual(read1.decisions.map(d => [d.decision, d.close_error]),
    [['repair', 'Synthetic close refused'], ['finish', 'Synthetic close refused']]);
  assert.equal(read1.changes.length, 1);
  assert.match(read1.changes[0], /Verdict: finish: Repair verified and clean\. Todo: 1\. Unclosed leads: 2\./);
  assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);
});

test('a mixed-repo milestone review keeps the tracker range fallback when no range is declared', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t);
  const repo = join(f.root, 'synthetic-target');
  fs.mkdirSync(join(repo, '.hud'), { recursive: true });
  f.git(repo, 'init', '-qb', 'base');
  f.git(repo, 'config', 'user.name', 'Synthetic');
  f.git(repo, 'config', 'user.email', 'synthetic@example.invalid');
  fs.copyFileSync(join(f.root, '.hud/project.json'), join(repo, '.hud/project.json'));
  f.git(repo, 'add', '.hud/project.json');
  f.git(repo, 'commit', '-qm', 'Synthetic target setup');
  writeFixtureFile(join(f.home, 'projects.json'), JSON.stringify({ version: 1, projects: [{ root: f.root }, { root: repo }] }));
  const updated = await f.call('hud_tickets', { op: 'update', feature: 'sample', ticket: 2, repo });
  assert.equal(updated.ok, true);
  f.git(f.root, 'add', '.hud/tickets/sample.json');
  f.git(f.root, 'commit', '-qm', 'Point sample/02 at target repo');

  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' });
  const [local] = await f.jobs(flow, 1);
  await f.settle(local);
  const [, remote] = await f.jobs(flow, 2);
  assert.equal(f.job(remote).worktree.main_root, repo);
  await f.settle(remote);
  await until(() => f.flow(flow).review_job, t.signal);
  const q = f.flow(flow);
  const brief = fs.readFileSync(join(f.dir(q.review_job), 'brief.md'), 'utf8');
  assert.ok(brief.includes(`Tracker diff range: ${q.start_head}..HEAD (inspect with \`git diff --stat ${q.start_head}..HEAD\`)`));
  assert.doesNotMatch(brief, /Context range|Review scope/);
  assert.equal(Object.hasOwn(f.job(q.review_job), 'reviewed'), false);
  await f.settleReview(q.review_job);
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.deepEqual(paused.reviews[0].reviewed, { base: q.start_head, head: f.git(f.root, 'rev-parse', 'HEAD') });
});

test('legacy review scope uses the stored land tip or says it is unavailable', () => {
  const sha = 'a'.repeat(40);
  const q = {
    flow: 'q0000000000000009', root: '/tmp/synthetic', feature: 'sample', start_head: 'b'.repeat(40),
    tickets: [
      { ticket: 'sample/01', landed: true, land_commit: { sha, flow: 'f0000000000000009', created_at: '', round: 0 } },
      { ticket: 'sample/02', landed: true },
    ].map(item => ({ ...item, path: `/tmp/synthetic/${item.ticket}` })),
  };
  const { task } = buildReviewBrief(q, 'Synthetic review');
  assert.deepEqual(task.split('\n').filter(line => /git show|land commit unavailable/.test(line)), [
    `- sample/01: \`git show --stat ${sha}\``,
    '- sample/02: land commit unavailable',
    `Combined file-scoped diff (append paths after \`--\` to narrow): \`git show ${sha} --\``,
  ]);
});

for (const [choice, decision, reason] of [
  ['escalate', 'escalate', /escalated: Owner needs to choose the format/],
  ['unknown', 'invalid', /did not declare a valid decision/],
]) {
  test(`refused acceptance lead close still hands back the ${decision} decision`, { timeout: 45_000 }, async t => {
    const f = await setupWorkflowProject(t, { count: 1 });
    const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
    const [worker] = await f.jobs(flow, 1);
    await f.settle(worker);
    await until(() => Boolean(f.flow(flow).review_job), 15_000);
    await f.settleReview(f.flow(flow).review_job);
    await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
    const lead = f.flow(flow).active_lead.job;
    writeFixtureFile(join(f.dir(lead), 'refuse-reap'), '');
    await f.settleLead(lead, `Decision: ${choice}\nReason: Owner needs to choose the format.\n`);

    const paused = await f.end(flow);
    assert.equal(paused.state, 'paused');
    assert.equal(paused.handback.kind, 'escalate');
    assert.deepEqual(paused.handback.choices, ['resume', 'stop']);
    assert.match(paused.reason, reason);
    assert.match(paused.notices['pause-0'], /Unclosed leads: 1\./);
    assert.deepEqual(paused.unclosed_leads.map(item => item.job), [lead]);
    assert.deepEqual(paused.decisions.map(d => [d.job, d.decision, d.close_error]),
      [[lead, decision, paused.unclosed_leads[0].reason]]);
  });
}

test('configurable escalation_rule reaches lead packet; escalate wakes main once; to: main skips lead and wakes main', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-item.md': goodTicket(1) } });
  const rule = 'Escalate only an item that would delete a user-visible feature or change the spec.';
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root, escalation_rule: rule });
  const [first] = await f.jobs(flow, 1);
  await f.settle(first);
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  await f.settleReview(f.flow(flow).review_job);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const leadId = f.flow(flow).active_lead.job;
  assert.ok(fs.readFileSync(join(f.dir(leadId), 'brief.md'), 'utf8').includes(rule));

  // A follow-up waiting on another feature is queued, not ready to start a repair round.
  f.writeJsonTicket(1, {}, 'direct');
  f.writeJsonTicket(2, { blocked: 'direct/01' });
  f.git(f.root, 'add', '.hud/tickets/direct.json', '.hud/tickets/sample.json');
  f.git(f.root, 'commit', '-qm', 'synthetic follow-up and blocker');
  const readiness = await f.call('hud_tickets', { op: 'ready', cwd: f.root });
  assert.deepEqual(readiness.tickets.map(t => t.ticket), ['direct/01']);

  await f.settleLead(leadId, 'Decision: escalate\nReason: Would delete a user-visible feature.\n');
  const escalated = await f.end(flow);
  assert.equal(escalated.state, 'paused');
  assert.equal(escalated.handback.kind, 'escalate');
  assert.ok(f.job(leadId).reaped_at);
  const readEsc = await f.call('hud_read', { job: flow });
  const escNotices = await collectDeliveredNotices(f, flow, readEsc, 1);
  assert.equal(escNotices.length, 1);
  assert.match(escNotices[0], /escalated: Would delete a user-visible feature/);
  assert.match(escNotices[0], new RegExp(`hud_respond job=${flow} answer=<resume\\|stop>`));
  assert.match(escNotices[0], /No new ready tickets at this pause; resume will finish the run/);
  assert.equal((await f.call('hud_read', { job: flow })).changes, undefined);
  assert.equal(escalated.steps.accept.state, 'asking');

  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume: Owner confirmed the existing behavior.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'completed');
  assert.equal(resumed.verdict, 'finish: Owner confirmed the existing behavior.');
  assert.equal(resumed.handback, undefined);
  const finished = f.flow(flow);
  assert.equal(finished.steps.accept.state, 'done');
  assert.equal(finished.steps.accept.answer, 'finish');
  assert.equal(finished.active_lead, undefined);
  assert.deepEqual(finished.decisions.map(d => [d.job, d.decision]), [[leadId, 'escalate'], ['main', 'resume']]);

  // Separate feature with handback_to: main wakes main directly at accept with zero lead jobs.
  const { flow: directFlow } = await f.call('hud_tickets', { op: 'run', feature: 'direct', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  const [dJob] = await f.jobs(directFlow, 1);
  await f.settle(dJob);
  await until(() => Boolean(f.flow(directFlow).review_job), 15_000);
  await f.settleReview(f.flow(directFlow).review_job);
  const pausedMain = await f.end(directFlow);
  assert.equal(pausedMain.state, 'paused');
  assert.equal(pausedMain.steps.accept.state, 'asking');
  assert.deepEqual(pausedMain.handback, { step: 'accept', choices: ['finish', 'repair', 'escalate'] });
  assert.equal(pausedMain.decisions, undefined);
  const readDirect = await f.call('hud_read', { job: directFlow });
  const directNotices = await collectDeliveredNotices(f, directFlow, readDirect, 1);
  assert.equal(directNotices.length, 1);
  assert.match(directNotices[0], /hand-back at accept/);
  assert.match(directNotices[0], new RegExp(`hud_respond job=${directFlow} answer=<finish\\|repair\\|escalate>`));
});

test('hud_respond stop cancels an ordinary lead escalation without undoing the land', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const [job] = await f.jobs(flow, 1);
  await f.settle(job);
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  await f.settleReview(f.flow(flow).review_job);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const lead = f.flow(flow).active_lead.job;
  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'sample',
    tickets: [{ title: 'Ready follow-up', blocked_by: [], what: 'Fix a finding.', acceptance: ['Fixed'], live_try: 'none' }],
  });
  await f.settleLead(lead, 'Decision: escalate\nReason: Needs an owner choice.\n');
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.accept.state, 'asking');
  assert.deepEqual(paused.handback.choices, ['resume', 'stop']);
  assert.match(paused.notices['pause-0'], /resume will continue with 1 new ready ticket in a repair round/);

  const stopped = await f.call('hud_respond', { job: flow, answer: 'stop: Keep the current land.' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.handback, undefined);
  assert.deepEqual(stopped.landed, ['sample/01']);
  assert.equal(stopped.repair_rounds, 0);
  assert.deepEqual(stopped.jobs.map(j => j.ticket), ['sample/01']);
  assert.equal(f.flow(flow).steps.accept.state, 'cancelled');
  assert.deepEqual(stopped.decisions.map(d => [d.job, d.decision]), [[lead, 'escalate'], ['main', 'stop']]);
});

test('hud_respond answers an escalate accept pause even when accept cursor was persisted as failed', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const flowsDir = join(f.home, 'flows');
  fs.mkdirSync(flowsDir, { recursive: true });
  const at = new Date().toISOString();
  const seedEscalateAccept = (flow, extra = {}) => writeTicketQueue(f.home, {
    flow, root: f.root, cwd: f.root, project_root: f.root, feature: 'sample', pane: f.env.HERDR_PANE_ID,
    task: false, max_parallel: 1, created_at: at, updated_at: at,
    template: 'ticket-queue', host: 'detached', epoch: 0, settled: 1, streak: 1, failures: 1,
    state: 'paused', repair_rounds: 2,
    reason: 'escalated: repair budget spent',
    handback: { step: 'accept', choices: ['resume', 'stop'], kind: 'escalate', job: 'j0000000000000099' },
    steps: {
      tickets: { state: 'done', changed_at: at },
      review: { state: 'done', changed_at: at },
      accept: { state: 'failed', changed_at: at, reason: 'escalated: repair budget spent' },
    },
    tickets: [{ ticket: 'sample/01', path: join(f.root, f.ticketPath(1)), role: 'imp', landed: true }],
    notices: {},
    ...extra,
  }, true);

  // Resume overrides and completes the run without returning no_pending_handback.
  seedEscalateAccept('q0000000000000e11');
  const resumed = await f.call('hud_respond', { job: 'q0000000000000e11', answer: 'resume: Ship current landed work.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, 'completed');
  assert.equal(resumed.verdict, 'finish: Ship current landed work.');
  assert.equal(f.flow('q0000000000000e11').steps.accept.state, 'done');

  const priorResume = { step: 'accept', kind: 'accept', job: 'main', decision: 'resume', at };
  // Stop cancels the paused escalate accept run even after an earlier resume.
  seedEscalateAccept('q0000000000000e12', { decisions: [priorResume] });
  const stopped = await f.call('hud_respond', { job: 'q0000000000000e12', answer: 'stop: Cancel after review.' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(f.flow('q0000000000000e12').steps.accept.state, 'cancelled');

  // Unattended manual hold stays unanswerable via hud_respond.
  seedEscalateAccept('q0000000000000e13', {
    pane: '',
    unattended: { objective: 'selected' },
    held: { reason: 'escalated: manual hold', at, kind: 'escalate' },
    handback: { step: 'accept', choices: ['manual'], kind: 'escalate', job: 'j0000000000000099' },
  });
  const manualRejected = await f.call('hud_respond', { job: 'q0000000000000e13', answer: 'resume' });
  assert.equal(manualRejected.ok, false);
  assert.equal(manualRejected.code, 'no_pending_handback');

  const waiverFlow = 'q0000000000000e14';
  seedEscalateAccept(waiverFlow, { decisions: [priorResume] });
  const plain = await f.call('hud_respond', { job: waiverFlow, answer: 'resume' });
  assert.equal(plain.code, 'invalid_choice');
  const reason = 'waiver: The owner accepted the remaining risk.';
  const waived = await f.call('hud_respond', { job: waiverFlow, answer: `resume\r\n${reason}` });
  assert.equal(waived.ok, true);
  assert.equal(waived.state, 'completed');
  assert.equal(waived.verdict, `finish: ${reason}`);
  assert.equal((await f.call('hud_read', { job: waiverFlow })).decisions.at(-1).reason, reason);
});

test('hud_respond answers main hand-back (finish, repair, escalate) and rejects invalid choices or non-asking runs', { timeout: 60_000 }, async t => {
  // 1. finish (colon reason) + invalid choice + wrong step + unknown run + already-completed run.
  const f = await setupWorkflowProject(t, { tickets: { '01-finish.md': goodTicket(1) } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root, handback_to: 'main' });

  // Not paused yet -> no_pending_handback.
  const whileWorking = await f.call('hud_respond', { job: flow, answer: 'finish' });
  assert.equal(whileWorking.ok, false);
  assert.equal(whileWorking.code, 'no_pending_handback');

  const [first] = await f.jobs(flow, 1);
  await f.settle(first);
  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  await f.settleReview(f.flow(flow).review_job);
  const paused = await f.end(flow);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.steps.accept.state, 'asking');

  // Unknown run ID -> flow_not_found.
  const unknown = await f.call('hud_respond', { job: 'q0000000000000000', answer: 'finish' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'flow_not_found');

  // Invalid choices and mismatched request_id leave the hand-back open.
  for (const badAnswer of ['approve', 'finish without colon', '  ']) {
    const bad = await f.call('hud_respond', { job: flow, answer: badAnswer });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'invalid_choice');
    assert.match(bad.error, /finish, repair, escalate/);
  }
  const wrongStep = await f.call('hud_respond', { job: flow, request_id: 'review', answer: 'finish' });
  assert.equal(wrongStep.ok, false);
  assert.equal(wrongStep.code, 'invalid_arguments');
  assert.equal(f.flow(flow).steps.accept.state, 'asking');

  // repair without adding tickets refuses clearly and keeps accept open.
  const noRepair = await f.call('hud_respond', { job: flow, answer: 'repair: Need fix' });
  assert.equal(noRepair.ok, false);
  assert.equal(noRepair.code, 'no_repair_tickets');
  assert.equal(f.flow(flow).steps.accept.state, 'asking');

  // finish settles the asking step, records verdict & decision, and completes the run.
  const finished = await f.call('hud_respond', { job: flow, answer: 'finish: Verified checks and review.' });
  assert.equal(finished.ok, true);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.verdict, 'finish: Verified checks and review.');
  assert.deepEqual(finished.landed, ['sample/01']);
  const doneRun = f.flow(flow);
  assert.equal(doneRun.steps.accept.state, 'done');
  assert.equal(doneRun.steps.accept.answer, 'finish');
  assert.equal(doneRun.handback, undefined);
  assert.equal(doneRun.decisions.length, 1);
  assert.equal(doneRun.decisions[0].job, 'main');
  assert.equal(doneRun.decisions[0].decision, 'finish');
  assert.equal('worker_job' in doneRun.decisions[0], false);

  // Answering again after completion returns no_pending_handback.
  const afterDone = await f.call('hud_respond', { job: flow, answer: 'finish' });
  assert.equal(afterDone.ok, false);
  assert.equal(afterDone.code, 'no_pending_handback');

  // 2. escalate (newline reason) pauses for the owner like a lead escalation.
  f.writeJsonTicket(1, {}, 'esc');
  f.git(f.root, 'add', '.hud/tickets/esc.json');
  f.git(f.root, 'commit', '-qm', 'escalate feature');
  const { flow: escFlow } = await f.call('hud_tickets', { op: 'run', feature: 'esc', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  const [escJob] = await f.jobs(escFlow, 1);
  await f.settle(escJob);
  await until(() => Boolean(f.flow(escFlow).review_job), 15_000);
  await f.settleReview(f.flow(escFlow).review_job);
  await f.end(escFlow);

  const escalated = await f.call('hud_respond', { job: escFlow, answer: 'escalate\nWould delete a user-visible option.' });
  assert.equal(escalated.ok, true);
  assert.equal(escalated.state, 'paused');
  assert.equal(escalated.handback.kind, 'escalate');
  assert.match(escalated.reason, /escalated: Would delete a user-visible option\./);
  assert.equal(f.flow(escFlow).steps.accept.state, 'asking');
  assert.equal(f.flow(escFlow).decisions[0].decision, 'escalate');
  assert.match(f.flow(escFlow).notices['pause-1'], /No new ready tickets at this pause; resume will finish the run/);

  const afterEsc = await f.call('hud_respond', { job: escFlow, answer: 'resume' });
  assert.equal(afterEsc.ok, true);
  assert.equal(afterEsc.state, 'completed');
  assert.equal(afterEsc.verdict, 'finish: escalation overridden by main');
  assert.deepEqual(afterEsc.decisions.map(d => d.decision), ['escalate', 'resume']);

  // 3. Main can repair past two rounds in the same run.
  f.writeJsonTicket(1, {}, 'rep');
  f.git(f.root, 'add', '.hud/tickets/rep.json');
  f.git(f.root, 'commit', '-qm', 'repair feature');
  const { flow: repFlow } = await f.call('hud_tickets', { op: 'run', feature: 'rep', max_parallel: 1, cwd: f.root, handback_to: 'main' });
  let prevReview;
  let repChangeNotices = 0;
  for (let round = 0; round <= 3; round++) {
    const ticketJobs = await f.jobs(repFlow, round + 1);
    await f.settle(ticketJobs[round]);
    await until(() => f.flow(repFlow).review_job && f.flow(repFlow).review_job !== prevReview, 15_000);
    prevReview = f.flow(repFlow).review_job;
    await f.settleReview(prevReview);
    const pausedRound = await f.end(repFlow);
    assert.equal(pausedRound.state, 'paused');
    assert.equal(pausedRound.steps.accept.state, 'asking');
    const readPaused = await f.call('hud_read', { job: repFlow });
    const roundChanges = (readPaused.changes ?? []).filter(line => line.includes(repFlow));
    repChangeNotices += roundChanges.length;
    await until(() => repChangeNotices + promptNotices(f, repFlow).length >= round + 1, 5_000);
    const roundNotices = [...roundChanges, ...promptNotices(f, repFlow)];
    assert.equal(repChangeNotices + promptNotices(f, repFlow).length, round + 1, JSON.stringify(readPaused));
    assert.ok(roundNotices.some(line => line.includes(`hud_respond job=${repFlow} answer=<finish|repair|escalate>`)), JSON.stringify(roundNotices));
    if (round === 3) break;
    await f.call('hud_tickets', {
      op: 'add', cwd: f.root, feature: 'rep',
      tickets: [{ title: `Repair ${round + 1}`, blocked_by: [], repairs: ['rep/01'], what: `Fix round ${round + 1}.`, acceptance: ['Fixed'], live_try: 'none' }],
    });
    const sep = round === 0 ? ': ' : '\n';
    const repaired = await f.call('hud_respond', { job: repFlow, answer: `repair${sep}Round ${round + 1} fix.` });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.flow, repFlow);
    assert.equal(repaired.state, 'working');
    assert.equal(repaired.repair_rounds, round + 1);
  }
  assert.equal(f.flow(repFlow).reviews.length, 4);
  assert.equal(f.flow(repFlow).decisions.length, 3);
  assert.deepEqual(f.flow(repFlow).tickets.map(({ ticket, round }) => [ticket, round]), [
    ['rep/01', 0], ['rep/02', 1], ['rep/03', 2], ['rep/04', 3],
  ]);
  const afterRepairs = await f.call('hud_respond', { job: repFlow, answer: 'finish: Verified the repairs.' });
  assert.equal(afterRepairs.ok, true, JSON.stringify(afterRepairs));
  assert.equal(afterRepairs.state, 'completed');
  assert.equal(afterRepairs.repair_rounds, 3);
});

test('restarting a paused run clears its Execution wait and hud_respond cannot revive it', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const start = () => f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' });
  const pauseAtAccept = async (flow, jobs) => {
    await f.settle((await f.jobs(flow, jobs)).at(-1), { report: 'Done.\nAssumed: keep the default.\n' });
    await until(() => Boolean(f.flow(flow).review_job), 15_000);
    await f.settleReview(f.flow(flow).review_job);
    assert.equal((await f.end(flow)).steps.accept.state, 'asking');
  };
  const addRepair = title => f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'sample',
    tickets: [{ title, blocked_by: [], what: 'Make the synthetic fix.', acceptance: ['Fixed'], live_try: 'none' }],
  });
  const repair = job => f.call('hud_respond', { job, answer: 'repair' });
  const working = () => fs.readdirSync(join(f.home, 'flows')).filter(file => /^q[a-f0-9]{16}\.json$/.test(file))
    .map(file => f.flow(file.slice(0, -5))).filter(q => q.feature === 'sample' && q.state === 'working').map(q => q.flow);

  const execution = () => executionSnapshot(f.home, { workers: [], lanes: [] },
    { root: f.root, pane: null, complete: true });
  const readout = (view) => executionRows(view, undefined, 80, Date.now()).map(row => stripAnsi(row.text)).join('\n');
  const { flow } = await start();
  await pauseAtAccept(flow, 1);
  await addRepair('First repair');
  const waitingBefore = countProjectWaitingRuns(f.home, f.root);
  assert.equal(waitingBefore, 1);
  assert.match(readout(execution()), /1 waiting/);
  const restarted = await start();
  const successor = restarted.flow;
  assert.notEqual(successor, flow);
  assert.deepEqual(restarted.todo.map(({ text }) => text), ['keep the default.']);
  assert.equal(countProjectWaitingRuns(f.home, f.root), waitingBefore - 1);
  const view = execution();
  assert.deepEqual(view.runs.filter(run => run.kind === 'queue' && run.endedAt === undefined).map(run => run.flow), [successor]);
  const shown = readout(view);
  assert.doesNotMatch(shown, /1 waiting/);
  assert.match(shown.split('Recently ended')[1], /superseded · 1 landed/);
  const rejected = await repair(flow);
  assert.equal(rejected.code, 'superseded_run');
  assert.match(rejected.error, new RegExp(successor));
  const old = await f.call('hud_read', { job: flow });
  assert.equal(old.state, 'superseded');
  assert.equal(old.superseded_by, successor);
  assert.equal(f.flow(flow).steps.accept.state, 'asking');
  assert.equal(f.flow(flow).repair_rounds, 0);
  assert.deepEqual(working(), [successor]);

  // A simultaneous answer and explicit start can choose either path, but not both.
  await pauseAtAccept(successor, 2);
  await addRepair('Second repair');
  const [started, answered] = await Promise.all([start(), repair(successor)]);
  assert.deepEqual(working(), [started.flow]);
  if (started.flow === successor) {
    assert.equal(answered.ok, true);
    assert.equal(answered.flow, successor);
  } else {
    assert.equal(answered.code, 'superseded_run');
    assert.equal(f.flow(successor).state, 'superseded');
  }
});

test('hud_tickets run preflights the frontend role of a dependency successor before dispatch', async t => {
  const f = await setupWorkflowProject(t, { tickets: {
    '01-synthetic.md': goodTicket(1),
    '02-synthetic.md': goodTicket(2, { blocked: '01' }).replace('**Blocked by:** 01', '**Blocked by:** 01 · **Who:** frontend-implementer'),
  } });
  const config = join(f.root, '.hud', 'project.json');
  writeFixtureFile(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), roles: ['imp', 'reviewer', 'lead'] }));
  const { result } = await f.rpc('tools/call', {
    name: 'hud_tickets', arguments: { op: 'run', feature: 'sample', cwd: f.root },
  });
  assert.equal(result.isError, true);
  assert.match(JSON.parse(result.content[0].text).error, /frontend-imp.*Run `hud setup` to enable frontend-imp/);
  assert.equal(fs.existsSync(join(f.home, 'flows')), false);
  assert.equal(fs.existsSync(join(f.home, 'jobs')), false);
});

test('hud_tickets run and unattended on refuse to start when a needed role is not enabled, naming hud setup before dispatching anything', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-rolecheck.md': goodTicket(1) } });
  const projectJson = join(f.root, '.hud', 'project.json');
  const baseConfig = JSON.parse(fs.readFileSync(projectJson, 'utf8'));

  // 1. Project hides lead (only imp and reviewer enabled): default lead hand-back and unattended on refuse; handback_to: main allowed.
  writeFixtureFile(projectJson, JSON.stringify({ ...baseConfig, roles: ['imp', 'reviewer'] }));
  const runNoLead = await f.rpc('tools/call', {
    name: 'hud_tickets', arguments: { op: 'run', feature: 'sample', cwd: f.root },
  });
  assert.equal(runNoLead.result.isError, true);
  const noLeadError = JSON.parse(runNoLead.result.content[0].text).error;
  assert.match(noLeadError, /lead/);
  assert.match(noLeadError, /hud setup/);
  assert.equal(fs.existsSync(join(f.home, 'flows')), false, 'no flow created when lead is disabled');
  assert.equal(fs.existsSync(join(f.home, 'jobs')), false, 'no job dispatched when lead is disabled');

  const unattNoLead = await new Promise(resolveDone => {
    const child = spawn(process.execPath, [resolve('bin/hud'), 'unattended', 'on', '--objective', 'selected'], {
      cwd: f.root, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', code => resolveDone({ code, stderr }));
  });
  assert.equal(unattNoLead.code, 2);
  assert.match(unattNoLead.stderr, /lead/);
  assert.match(unattNoLead.stderr, /hud setup/);
  assert.equal(fs.existsSync(join(f.home, 'unattended.json')), false, 'unattended control not written');

  // 2. Project hides reviewer: even handback_to: main refuses before creating any flow or job.
  writeFixtureFile(projectJson, JSON.stringify({ ...baseConfig, roles: ['imp', 'lead'] }));
  const runNoReviewer = await f.rpc('tools/call', {
    name: 'hud_tickets', arguments: { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' },
  });
  assert.equal(runNoReviewer.result.isError, true);
  const noReviewerError = JSON.parse(runNoReviewer.result.content[0].text).error;
  assert.match(noReviewerError, /reviewer/);
  assert.match(noReviewerError, /hud setup/);
  assert.equal(fs.existsSync(join(f.home, 'flows')), false);

  // 3. Project hides both imp and lead: error names both.
  writeFixtureFile(projectJson, JSON.stringify({ ...baseConfig, roles: ['reviewer'] }));
  const runMissingBoth = await f.rpc('tools/call', {
    name: 'hud_tickets', arguments: { op: 'run', feature: 'sample', cwd: f.root },
  });
  assert.equal(runMissingBoth.result.isError, true);
  const missingBothError = JSON.parse(runMissingBoth.result.content[0].text).error;
  assert.match(missingBothError, /imp, lead/);
  assert.match(missingBothError, /hud setup/);
  assert.equal(fs.existsSync(join(f.home, 'flows')), false);

  // 4. With imp and reviewer enabled (lead still hidden), handback_to: main starts normally.
  writeFixtureFile(projectJson, JSON.stringify({ ...baseConfig, roles: ['imp', 'reviewer'] }));
  const mainRun = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, handback_to: 'main' });
  assert.match(mainRun.flow, /^q[0-9a-f]{16}$/);
  assert.equal(mainRun.state, 'working');
  await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root, cancel: true });
});

test('failed reviewer citations appear in the report digest and at the top of the lead accept packet', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', cwd: f.root });
  const [worker] = await f.jobs(flow, 1);
  await f.settle(worker);
  await until(() => f.flow(flow).review_job, t.signal);
  const reviewer = f.flow(flow).review_job;
  await f.settleReport(reviewer, 'Verdict: accept\n\nCheck `docs/spec.md:1`, `missing.ts:1` and `missing.ts:2`.\n');
  await until(() => f.flow(flow).active_lead?.kind === 'accept', t.signal);

  const lead = f.flow(flow).active_lead.job;
  const packet = fs.readFileSync(join(f.dir(lead), 'brief.md'), 'utf8');
  assert.match(packet, /# Workflow Acceptance Packet \([^\n]+\)\n\nReviewer citation check: 2 failed in this run\.\n/);
  const { digest } = await f.call('hud_read', { job: reviewer });
  assert.equal(digest.citations_failed, 2);

  await f.settleLead(lead, 'Decision: finish\nReason: Checked `missing.ts:1`.\n');
  assert.equal((await f.end(flow)).state, 'completed');
  assert.equal(f.job(lead).citations.failed.length, 1);
});

test('lead escalates after four repairs; another accept resume in the same run needs a design or waiver', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-first.md': goodTicket(1) } });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root });
  let prevReview;
  let prevLead;
  for (let round = 0; round <= 4; round++) {
    const ticketJobs = await f.jobs(flow, round + 1);
    assert.equal(f.flow(flow).tickets[round].round, round);
    await f.settle(ticketJobs[round]);
    await until(() => f.flow(flow).review_job && f.flow(flow).review_job !== prevReview, 15_000);
    prevReview = f.flow(flow).review_job;
    await f.settleReview(prevReview);
    await until(() => f.flow(flow).active_lead?.kind === 'accept' && f.flow(flow).active_lead.job !== prevLead, 15_000);
    prevLead = f.flow(flow).active_lead.job;
    const packet = fs.readFileSync(join(f.dir(prevLead), 'brief.md'), 'utf8');
    assert.match(packet, /Declared choices: finish, repair, escalate\n/);
    assert.ok(packet.includes(`Current repair round: ${round} `));
    if (round === 4) break;
    await f.call('hud_tickets', {
      op: 'add', cwd: f.root, feature: 'sample',
      tickets: [{ title: `Repair ${round + 1}`, blocked_by: [], repairs: ['sample/01'], what: `Fix finding ${round + 1}.`, acceptance: ['Fixed'], live_try: 'none' }],
    });
    await f.settleLead(prevLead, `Decision: repair\nReason: Fix finding ${round + 1}.\n`);
  }
  await f.settleLead(prevLead, 'Decision: escalate\nReason: Finding from the initial review recurred after repair.\n');
  const escalated = await f.end(flow);
  assert.equal(escalated.state, 'paused');
  assert.equal(escalated.repair_rounds, 4);
  assert.equal(escalated.handback.kind, 'escalate');
  assert.deepEqual(escalated.tickets.filter(t => t.landed).map(t => t.ticket), ['sample/01', 'sample/02', 'sample/03', 'sample/04', 'sample/05']);
  assert.ok(f.job(prevLead).reaped_at);
  const readEsc = await f.call('hud_read', { job: flow });
  const escNotices = await collectDeliveredNotices(f, flow, readEsc, 1);
  assert.equal(escNotices.length, 1);
  assert.match(escNotices[0], /Finding from the initial review recurred after repair/);
  assert.match(escNotices[0], /No new ready tickets at this pause; resume will finish the run/);
  assert.equal(escalated.steps.accept.state, 'asking');

  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'sample',
    tickets: [{ title: 'Fix repeated finding', blocked_by: [], repairs: ['sample/01'], what: 'Fix the repeated finding.', acceptance: ['Fixed'], live_try: 'none' }],
  });
  const resumed = await f.call('hud_respond', { job: flow, answer: 'resume: Run the new repair.' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.flow, flow);
  assert.equal(resumed.state, 'working');
  assert.equal(resumed.repair_rounds, 5);
  assert.equal(resumed.verdict, undefined);
  assert.deepEqual(resumed.decisions.map(d => d.decision), ['repair', 'repair', 'repair', 'repair', 'escalate', 'resume']);
  assert.equal(resumed.decisions.at(-1).reason, 'Run the new repair.');

  const repair = (await f.jobs(flow, 6)).at(-1);
  assert.equal(f.job(repair).ticket_queue, flow);
  assert.equal(f.job(repair).ticket, 'sample/06');
  assert.equal(f.flow(flow).tickets.at(-1).round, 5);
  await f.settle(repair);
  await until(() => f.flow(flow).review_job && f.flow(flow).review_job !== prevReview, 15_000);
  await f.settleReview(f.flow(flow).review_job);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const nextLead = f.flow(flow).active_lead.job;
  assert.notEqual(nextLead, prevLead);
  assert.match(fs.readFileSync(join(f.dir(nextLead), 'brief.md'), 'utf8'), /Current repair round: 5 /);
  assert.deepEqual(f.flow(flow).reviews.map(r => r.round), [0, 1, 2, 3, 4, 5]);
  prevReview = f.flow(flow).review_job;
  await f.settleLead(nextLead, 'Decision: escalate\nReason: The finding recurred again.\n');
  const repeated = await f.end(flow);
  assert.equal(repeated.state, 'paused');
  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'sample',
    tickets: [{ title: 'Refactor the structure', blocked_by: [], repairs: ['sample/01'], what: 'Apply the new design.', acceptance: ['Fixed'], live_try: 'none' }],
  });
  for (const answer of ['resume', 'resume: Try again.', 'resume design:', 'resume\nwaiver:   ']) {
    const refused = await f.call('hud_respond', { job: flow, answer });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'invalid_choice');
    assert.match(refused.error, /docs\/delegation\.md step 5.*design:.*waiver:/);
  }
  const stillPaused = await f.call('hud_read', { job: flow });
  assert.equal(stillPaused.state, 'paused');
  assert.equal(stillPaused.repair_rounds, 5);
  assert.deepEqual(stillPaused.handback, repeated.handback);
  assert.deepEqual(stillPaused.decisions, repeated.decisions);

  const reason = 'design: docs/design/repair.md';
  const designed = await f.call('hud_respond', { job: flow, answer: `resume ${reason}` });
  assert.equal(designed.ok, true);
  assert.equal(designed.state, 'working');
  assert.equal(designed.repair_rounds, 6);
  const decision = (await f.call('hud_read', { job: flow })).decisions.at(-1);
  assert.deepEqual([decision.job, decision.decision, decision.reason], ['main', 'resume', reason]);

  await f.settle((await f.jobs(flow, 7)).at(-1));
  await until(() => f.flow(flow).review_job && f.flow(flow).review_job !== prevReview, 15_000);
  await f.settleReview(f.flow(flow).review_job);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const finalLead = f.flow(flow).active_lead.job;
  assert.match(fs.readFileSync(join(f.dir(finalLead), 'brief.md'), 'utf8'), /resume: design: docs\/design\/repair\.md \(main\)/);
  await f.settleLead(finalLead);
  assert.equal((await f.end(flow)).state, 'completed');
});

test('repair ticket repairs ref is admitted onto q.tickets[] and archived on ticket_queue event naming B, not A', { timeout: 60_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: {} });
  // Use JSON ticket store with two sibling slices A (01) and B (02).
  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'jsonfeat',
    tickets: [
      { title: 'Slice A', blocked_by: [], what: 'Build A.', acceptance: ['A works'], live_try: 'none' },
      { title: 'Slice B', blocked_by: [], what: 'Build B.', acceptance: ['B works'], live_try: 'none' },
    ],
  });
  const { flow } = await f.call('hud_tickets', { op: 'run', feature: 'jsonfeat', max_parallel: 2, cwd: f.root });
  const [jobA, jobB] = await f.jobs(flow, 2);
  await f.settle(jobA);
  await f.settle(jobB);

  await until(() => Boolean(f.flow(flow).review_job), 15_000);
  const review1 = f.flow(flow).review_job;
  await f.settleReview(review1);
  await until(() => f.flow(flow).active_lead?.kind === 'accept', 15_000);
  const lead1 = f.flow(flow).active_lead.job;

  // Lead adds repair ticket targeting slice B only (not sibling A).
  await f.call('hud_tickets', {
    op: 'add', cwd: f.root, feature: 'jsonfeat',
    tickets: [{ title: 'Repair B', blocked_by: [], repairs: ['jsonfeat/02'], what: 'Fix B.', acceptance: ['B fixed'], live_try: 'none' }],
  });
  await f.settleLead(lead1, 'Decision: repair\nReason: Fix slice B finding.\n');

  const [, , jobRepair] = await f.jobs(flow, 3);
  const mid = f.flow(flow);
  const repairItem = mid.tickets.find(item => item.ticket === 'jsonfeat/03');
  assert.equal(repairItem?.round, 1);
  assert.deepEqual(repairItem?.repairs, ['jsonfeat/02']);
  assert.equal(mid.tickets.find(item => item.ticket === 'jsonfeat/01')?.repairs, undefined);
  assert.equal(mid.tickets.find(item => item.ticket === 'jsonfeat/02')?.repairs, undefined);

  await f.settle(jobRepair);
  await until(() => f.flow(flow).review_job && f.flow(flow).review_job !== review1, 15_000);
  await f.settleReview(f.flow(flow).review_job);
  await until(() => f.flow(flow).active_lead?.kind === 'accept' && f.flow(flow).active_lead.job !== lead1, 15_000);
  const lead2 = f.flow(flow).active_lead.job;
  await f.settleLead(lead2, 'Decision: finish\nReason: Slice B repair verified.\n');
  const done = await f.end(flow);
  assert.equal(done.state, 'completed');
  assert.ok(done.decisions.every(d => d.kind === 'accept' && !('worker_job' in d)), JSON.stringify(done.decisions));

  // Archive expired receipt and verify monthly ticket_queue event carries repairs naming B, not A.
  const receiptPath = join(f.home, 'flows', `${flow}.json`);
  const staleAt = new Date(Date.now() - JOB_RETENTION_MS - 60_000);
  fs.utimesSync(receiptPath, staleAt, staleAt);
  pruneLandFlows(f.home, Date.now());
  const month = new Date(Date.parse(done.updated_at)).toISOString().slice(0, 7);
  const events = fs.readFileSync(join(f.home, 'events', `${month}.jsonl`), 'utf8').trimEnd().split('\n').map(JSON.parse);
  const ev = events.find(e => e.kind === 'ticket_queue' && e.flow === flow);
  assert.ok(ev, JSON.stringify(events));
  assert.deepEqual(ev.tickets.find(item => item.ticket === 'jsonfeat/03')?.repairs, ['jsonfeat/02']);
  assert.equal('repairs' in ev.tickets.find(item => item.ticket === 'jsonfeat/01'), false);
  assert.equal('repairs' in ev.tickets.find(item => item.ticket === 'jsonfeat/02'), false);
});

test('lead instructions and acceptance packets explain the repair rule and packets include earlier reviews and repairs', () => {
  const leadMd = fs.readFileSync(resolve('packages/hud-mcp/instructions/lead.md'), 'utf8');
  assert.match(leadMd, /Decision: repair/);
  assert.match(leadMd, /`repairs`[^.\n]*slice/);
  assert.match(leadMd, /no fixed cap;.*escalate to main when the review repeats a kind of finding an earlier round already repaired/);

  const baseQueue = {
    flow: 'q0000000000000009', root: '/tmp/synthetic', feature: 'sample', pane: '', task: false,
    max_parallel: 1, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    state: 'working', tickets: [],
  };
  const step = { kind: 'handback', ask: 'Accept?', options: ['finish', 'repair', 'escalate'], needs: [], from: [], optional: false };
  const ordinaryPacket = buildAcceptPacket(baseQueue, step);
  assert.match(ordinaryPacket, /`repairs`[^.\n]*slice/);
  assert.match(ordinaryPacket, /Decision: repair/);
  assert.doesNotMatch(ordinaryPacket, /Reviewer citation check:/);
  assert.match(ordinaryPacket, /escalate to main when the review repeats a kind of finding an earlier round already repaired/);
  const unattendedPacket = buildAcceptPacket({ ...baseQueue, unattended: { objective: 'obj-1' } }, step);
  assert.match(unattendedPacket, /unattended repair[^.\n]*`repairs`[^.\n]*slice/i);

  const history = buildAcceptPacket({ ...baseQueue, repair_rounds: 2, reviews: [
    { round: 0, job: 'j0000000000000001', summary: 'Parsing needed a fix.', findings: { blocker: 0, major: 1, minor: 2 }, citations_failed: 3 },
    { round: 1, job: 'j0000000000000002', summary: 'Parsing fixed; notices need work.', findings: { blocker: 1, major: 0, minor: 0 } },
    { round: 2, job: 'j0000000000000003', findings: { blocker: 0, major: 0, minor: 0 } },
  ], tickets: [
    { round: 0, ticket: 'sample/01' }, { round: 1, ticket: 'sample/02' },
    { round: 2, ticket: 'sample/03' }, { round: 2, ticket: 'sample/04' },
  ] }, step);
  assert.match(history, /Current repair round: 2\b/);
  assert.match(history, /Reviewer citation check: 3 failed in this run\./);
  assert.match(history, /Round 0 review: Parsing needed a fix\. \| findings: blocker=0, major=1, minor=2[^\n]*\n  Repair tickets admitted in round 1: sample\/02\n/);
  assert.match(history, /Round 1 review: Parsing fixed; notices need work\. \| findings: blocker=1, major=0, minor=0[^\n]*\n  Repair tickets admitted in round 2: sample\/03, sample\/04\n/);
  assert.doesNotMatch(history, /Round 2 review:/);
});

test('acceptance packets retain the latest declared main resume without growing Prior Decisions', t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'hud-accept-resume-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, 'flows'));
  const at = '2026-01-01T00:00:00.000Z';
  const q = {
    flow: 'q0000000000000009', root: home, feature: 'sample', pane: '', task: false, max_parallel: 1,
    created_at: at, updated_at: at, state: 'working', tickets: [],
  };
  const step = { kind: 'handback', ask: 'Accept?', options: ['finish', 'repair', 'escalate'], needs: [], from: [], optional: false };
  const resume = { step: 'accept', kind: 'accept', job: 'main', decision: 'resume', at };
  const waiver = 'waiver: Keep the original layout.';
  const design = 'Reviewed both layouts.\n  Design: docs/design/repair.md';
  const later = Array.from({ length: 11 }, (_, i) => ({
    step: 'tickets', kind: 'question', job: 'j0000000000000001', decision: 'answer', reason: `Answer ${i}`, at,
  }));
  const ordinary = buildAcceptPacket({ ...q, decisions: later }, step);
  const blockerResume = { ...resume, step: 'tickets', kind: 'blocker', ticket: 'sample/01', reason: 'waiver: Approved the blocker.' };
  assert.equal(buildAcceptPacket({ ...q, decisions: [blockerResume, ...later] }, step), ordinary);
  const prior = '## Prior Decisions\n' + later.slice(-10).map(d => `- [tickets/question] answer: ${d.reason} (${d.job})`).join('\n');
  assert.ok(ordinary.includes(`${prior}\n\n## Required Report Format`));
  assert.doesNotMatch(ordinary, /Main Accept Resume Declaration/);

  recordDecision(q, { ...resume, reason: waiver });
  assert.equal(buildAcceptPacket(q, step).split(waiver).length, 2, 'a recent declaration appears only once');
  for (const decision of later) recordDecision(q, decision);
  assert.ok(buildAcceptPacket(q, step).includes(waiver));

  recordDecision(q, { ...resume, reason: design });
  for (const decision of later) recordDecision(q, decision);
  const packet = buildAcceptPacket(q, step);
  assert.ok(packet.includes(design));
  assert.ok(packet.includes(`\n${prior}\n\n`));
  assert.ok(!packet.includes(waiver), 'only the latest declaration is retained outside Prior Decisions');

  for (let i = 0; i < 10; i++) for (const decision of later) recordDecision(q, decision);
  writeTicketQueue(home, q);
  const restored = readTicketQueue(home, q.flow);
  assert.deepEqual(ticketQueueView(restored).decisions, Array.from({ length: 110 }, () => later).flat().slice(-100));
  assert.equal(buildAcceptPacket(restored, step), packet, 'the packet survives decision-log rollover and reload');
});

test('removal ambiguity packets preserve approved removal entry boundaries', async t => {
  const f = await setupWorkflowProject(t, { count: 0 });
  const { tickets } = await f.call('hud_tickets', {
    op: 'add', feature: 'sample', tickets: [['Menu; Toolbar'], ['Menu', 'Toolbar']].map(approved_removals => ({
      title: 'Synthetic removal', what: 'Remove the approved entries.', acceptance: ['Checked'], blocked_by: [], approved_removals,
    })),
  });
  const q = { flow: 'q0000000000000001', root: f.root, unattended: { objective: 'selected' } };
  const job = { job: 'j0000000000000001', cwd: f.root };
  const lines = tickets.map(({ number, path }) => buildRemovalAmbiguityPacket(q, { ticket: `sample/0${number}`, path },
    job, 'synthetic-head', 'ambiguous: old UI').split('\n').find(line => line.startsWith('Approved removals in ticket:')));
  assert.deepEqual(lines, ['Approved removals in ticket: ["Menu; Toolbar"]', 'Approved removals in ticket: ["Menu","Toolbar"]']);
});

test('subject-bearing tickets handback records worker_job while run-wide accept handback omits it', async t => {
  const f = await setupWorkflowProject(t, { count: 1 });
  const now = '2026-01-01T00:00:00.000Z';
  const subjectWorker = 'j00000000000000aa';
  const mkFlow = (flow, handback) => {
    fs.mkdirSync(join(f.home, 'flows', flow), { recursive: true });
    writeTicketQueue(f.home, {
      flow, root: f.root, cwd: f.root, project_root: f.root, feature: 'sample', pane: f.env.HERDR_PANE_ID,
      task: false, max_parallel: 1, created_at: now, updated_at: now, state: 'paused',
      steps: { [handback.step]: { state: 'asking', changed_at: now } },
      handback, tickets: [{ ticket: 'sample/01', path: join(f.root, f.ticketPath(1)), role: 'imp', job: subjectWorker }],
    }, true);
  };

  // Tickets-step handback with a subject worker records worker_job on non-resume/stop choices (e.g. finish / escalate).
  const flowTicketsFinish = 'q00000000000000a1';
  mkFlow(flowTicketsFinish, { step: 'tickets', choices: ['finish', 'escalate'], kind: 'assumption', ticket: 'sample/01', job: subjectWorker });
  const resTicketsFinish = await answerTicketQueueHandback(f.home, flowTicketsFinish, 'finish: Approved subject.', { pane: f.env.HERDR_PANE_ID, cwd: f.root });
  assert.equal(resTicketsFinish.ok, true);
  assert.equal(resTicketsFinish.queue.decisions[0].worker_job, subjectWorker);
  assert.equal(resTicketsFinish.queue.decisions[0].ticket, 'sample/01');

  const flowTicketsEsc = 'q00000000000000a2';
  mkFlow(flowTicketsEsc, { step: 'tickets', choices: ['finish', 'escalate'], kind: 'assumption', ticket: 'sample/01', job: subjectWorker });
  const resTicketsEsc = await answerTicketQueueHandback(f.home, flowTicketsEsc, 'escalate: Needs owner.', { pane: f.env.HERDR_PANE_ID, cwd: f.root });
  assert.equal(resTicketsEsc.ok, true);
  assert.equal(resTicketsEsc.queue.decisions[0].worker_job, subjectWorker);
  assert.equal(resTicketsEsc.queue.decisions[0].ticket, 'sample/01');

  // Run-wide accept handback leaves worker_job absent.
  const flowAccept = 'q00000000000000a3';
  mkFlow(flowAccept, { step: 'accept', choices: ['finish', 'repair', 'escalate'] });
  const resAccept = await answerTicketQueueHandback(f.home, flowAccept, 'finish: Run-wide accept.', { pane: f.env.HERDR_PANE_ID, cwd: f.root });
  assert.equal(resAccept.ok, true);
  assert.equal('worker_job' in resAccept.queue.decisions[0], false);
});

test('a lead repair without new tickets escalates without counting an extra round', { timeout: 45_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-first.md': goodTicket(1) } });

  const { flow: flow1 } = await f.call('hud_tickets', { op: 'run', feature: 'sample', max_parallel: 1, cwd: f.root });
  const [job1] = await f.jobs(flow1, 1);
  await f.settle(job1);
  await until(() => Boolean(f.flow(flow1).review_job), 15_000);
  await f.settleReview(f.flow(flow1).review_job);
  await until(() => f.flow(flow1).active_lead?.kind === 'accept', 15_000);
  const lead1 = f.flow(flow1).active_lead.job;
  await f.settleLead(lead1, 'Decision: repair\nReason: Needs repair ticket 02.\n');
  const paused1 = await f.end(flow1);
  assert.equal(paused1.state, 'paused');
  assert.equal(paused1.handback.kind, 'escalate');
  assert.match(paused1.reason, /no ready tickets/);

  assert.equal(paused1.repair_rounds, 0);
});

test('startTicketQueue starts at repair round zero after prior feature and Objective runs', { timeout: 30_000 }, async t => {
  const f = await setupWorkflowProject(t, { tickets: { '01-seed.md': goodTicket(1) } });
  const flowsDir = join(f.home, 'flows');
  fs.mkdirSync(flowsDir, { recursive: true });
  const seed = (flow, fields) => writeTicketQueue(f.home, {
    flow, root: f.root, cwd: f.root, project_root: f.root, feature: 'sample', pane: f.env.HERDR_PANE_ID,
    task: false, max_parallel: 1, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    state: 'failed', tickets: [], ...fields,
  }, true);

  for (const [idx, prior] of [
    { state: 'failed', repair_rounds: 1 },
    { state: 'cancelled', repair_rounds: 2 },
    { state: 'paused', handback: { step: 'accept', choices: ['resume', 'stop'], kind: 'escalate' }, repair_rounds: 2 },
    { state: 'completed', verdict: 'finish: Verified.', repair_rounds: 2 },
  ].entries()) {
    const prevId = `q000000000000010${idx}`;
    const createdAt = `2026-01-0${idx + 1}T00:00:00.000Z`;
    seed(prevId, {
      created_at: createdAt, updated_at: createdAt,
      state: prior.state, repair_rounds: prior.repair_rounds,
      ...(prior.handback && { handback: prior.handback,
        tickets: [{ ticket: 'sample/02', path: join(f.root, f.ticketPath(2)), role: 'imp', landed: true, round: 2 }],
      }),
      ...(prior.verdict && { verdict: prior.verdict }),
    });
    const next = await startTicketQueue(f.home, f.root, f.env.HERDR_PANE_ID, false, { feature: 'sample', max_parallel: 1 });
    assert.ok(next);
    assert.notEqual(next.flow, prevId);
    assert.equal(next.repair_rounds, 0, `state=${prior.state} verdict=${prior.verdict}`);
    assert.equal(f.flow(prevId).repair_rounds, prior.repair_rounds);
    if (prior.handback) {
      assert.deepEqual(next.tickets.map(({ ticket, round }) => [ticket, round]), [['sample/02', 0]]);
      assert.equal(f.flow(prevId).tickets[0].round, 2);
    }
    await cancelTicketQueueRun(f.home, next.flow, { pane: f.env.HERDR_PANE_ID, root: f.root, waitMs: 5_000 });
    fs.rmSync(join(flowsDir, `${next.flow}.json`), { force: true });
    fs.rmSync(join(flowsDir, next.flow), { recursive: true, force: true });
  }

  // An unattended run also starts at zero for the same Objective after cancellation.
  writeFixtureFile(join(f.root, '.hud', 'objectives.md'), '# Objectives\n\n## obj-a — Objective A\n- State: active\n- Features: sample\n');
  seed('q0000000000000201', {
    feature: 'obj-a', pane: '', unattended: { objective: 'obj-a' },
    created_at: '2026-02-01T00:00:00.000Z', updated_at: '2026-02-01T00:00:00.000Z',
    state: 'cancelled', repair_rounds: 2,
  });
  const u1 = await startTicketQueue(f.home, f.root, null, false, { feature: 'obj-a' }, undefined, {
    flow: 'q0000000000000202', objective: 'obj-a',
  });
  assert.equal(u1.repair_rounds, 0);
  await cancelTicketQueueRun(f.home, u1.flow, { unattendedOnly: true, waitMs: 5_000 });
});
