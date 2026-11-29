/** Shared workflow state formatting and the Inspector-style Run Detail / Station Detail scroll views. Pure; no I/O. */
import type { ExecutionRun, ExecutionRunMember, ExecutionRunStep, ExecutionRunTicket, MetroPoolCounts, MetroStation, RunStepKey, RunStepState } from '../collectors/execution-runs.js';
import type { EndedExecutionJob } from '../collectors/execution.js';
import { compareMetroUrgency, stationRepairs, type MetroStationState } from '../collectors/execution-metro.js';
import { collectorStationTitle } from './execution-metro.js';
import type { MonitorRow } from './monitor.js';
import type { MetroStationInspect } from './monitor-state.js';
import { theme, truncateAnsi, visualLength } from './colors.js';
import { fit, monitorText, pair } from './monitor-text.js';
import { roleIcon } from './model-glyphs.js';
import { flowStepDetail, stemLines } from './work-job-detail.js';
import { roleInk } from './work-job-row.js';
import { ageText, boardRow, compactAge, kvRows, mark, section, stateMark } from './workboard-rows.js';
import { t } from './i18n.js';

type Ink = (text: string) => string;

const STEP_ROLE: Record<RunStepKey, string> = { tickets: 'imp', review: 'reviewer', accept: 'lead' };
const muted: Ink = (text) => theme.board.muted(text);
export const runRoleInk = (role: string): Ink => role === 'frontend-imp' ? roleInk('imp') : roleInk(role);

export function runElapsed(run: ExecutionRun, now: number): string {
  if (run.createdAt === null) return '';
  const open = run.state === 'working' || run.state === 'paused';
  const end = open ? now : (run.endedAt ?? run.updatedAt ?? now);
  return ageText(Math.max(0, Math.floor((end - run.createdAt) / 60_000)));
}

export function runStateView(state: ExecutionRun['state']): { glyph: string; ink: Ink } {
  const b = theme.board;
  if (state === 'working') return { glyph: mark('◉', '@'), ink: b.active };
  if (state === 'paused') return { glyph: mark('‖', '='), ink: b.attention };
  if (state === 'completed') return { glyph: stateMark.done(), ink: b.success };
  if (state === 'failed') return { glyph: stateMark.failed(), ink: b.danger };
  return { glyph: stateMark.stopped(), ink: muted };
}

export function stepStateView(state: RunStepState): { glyph: string; ink: Ink } {
  const b = theme.board;
  if (state === 'running') return { glyph: mark('◉', '@'), ink: b.active };
  if (state === 'asking') return { glyph: stateMark.asking(), ink: b.attention };
  if (state === 'done') return { glyph: stateMark.done(), ink: b.success };
  if (state === 'failed') return { glyph: stateMark.failed(), ink: b.danger };
  if (state === 'skipped' || state === 'cancelled') return { glyph: stateMark.stopped(), ink: muted };
  return { glyph: stateMark.queued(), ink: muted };
}

/** `tickets → review → accept` with state marks, role icons, and accept verdict. */
function formatRunStepsPlain(steps: readonly ExecutionRunStep[], stations?: readonly MetroStation[]): string {
  const sep = mark(' → ', ' -> ');
  return steps.map((step) => {
    const station = stations?.find((s) => s.id === step.key && s.kind === step.key);
    const { glyph } = station ? metroStatePresentation(station.state) : stepStateView(step.state);
    const icon = roleIcon(STEP_ROLE[step.key]);
    const verdict = step.verdict ? `: ${monitorText(t(step.verdict))}` : '';
    return `${glyph} ${icon} ${t(step.key)}${verdict}`;
  }).join(sep);
}

export interface TicketStagePresentation {
  glyph: string;
  ink: Ink;
  shortText: string;
  fullText: string;
}

export function ticketStageView(ticket: ExecutionRunTicket): TicketStagePresentation {
  const b = theme.board;
  switch (ticket.stage) {
    case 'landed':
      return { glyph: stateMark.done(), ink: b.success, shortText: t('landed'), fullText: t('landed') };
    case 'land-gate': {
      const word = t('land gate');
      const step = ticket.landStep ? flowStepDetail(ticket.landStep) : '';
      return { glyph: ticket.landingUnknown ? stateMark.asking() : mark('◉', '@'), ink: ticket.landingUnknown ? muted : b.active,
        shortText: word, fullText: step ? `${word} · ${step}` : word };
    }
    case 'settled':
      return { glyph: stateMark.done(), ink: muted, shortText: t('settled'), fullText: t('settled') };
    case 'worker':
      if (ticket.statusUnknown) return { glyph: stateMark.asking(), ink: muted, shortText: t('unknown'), fullText: t('unknown') };
      return ticket.asking
        ? { glyph: stateMark.asking(), ink: b.attention, shortText: t('asking'), fullText: t('asking') }
        : ticket.stalled ? { glyph: '!', ink: b.stalled, shortText: t('stalled'), fullText: t('stalled') }
          : { glyph: mark('◉', '@'), ink: b.active, shortText: t('working'), fullText: t('working') };
    case 'queued': {
      const word = t('queued');
      const by = ticket.blockers?.length ? t('blocked by {ids}', { ids: monitorText(ticket.blockers.join(', ')) }) : '';
      return { glyph: stateMark.queued(), ink: muted, shortText: word, fullText: by ? `${word} · ${by}` : word };
    }
    case 'blocked': {
      const word = t('blocked');
      const by = ticket.blockers?.length ? t('blocked by {ids}', { ids: monitorText(ticket.blockers.join(', ')) }) : '';
      return { glyph: mark('!', '!'), ink: b.attention, shortText: word, fullText: by || word };
    }
    case 'held': {
      const word = t('held');
      const tag = ticket.holdTag ? t(ticket.holdTag) : ticket.reason ? monitorText(ticket.reason.replace(/\s+/g, ' ').trim()) : '';
      return { glyph: mark('!', '!'), ink: b.attention, shortText: word, fullText: tag ? `${word} (${tag})` : word };
    }
    case 'failed': {
      const word = t('failed');
      const why = ticket.reason ? monitorText(ticket.reason.replace(/\s+/g, ' ').trim()) : '';
      return { glyph: stateMark.failed(), ink: b.danger, shortText: word, fullText: why ? `${word}: ${why}` : word };
    }
  }
}

/** The count of helpers folded onto a job's row (`+3 sonic`, else `+2 children`); empty without any. */
export function childTag(children: readonly EndedExecutionJob[] | undefined): string {
  if (!children?.length) return '';
  if (children.every((child) => child.worker.role === 'sonic')) return t('+{n} sonic', { n: children.length });
  return t(children.length === 1 ? '+{n} child' : '+{n} children', { n: children.length });
}

/** One Run Detail step row: optional metadata (findings, job ID) drops before cutting the label or `+N sonic`. */
export function stepDetailRow(
  left: string,
  tag: string,
  optionalRight: readonly string[],
  width: number,
  open?: Pick<MonitorRow, 'item' | 'execJob'>,
): MonitorRow {
  const opts = optionalRight.filter(Boolean);
  const choices: string[] = [];
  for (let n = opts.length; n >= 0; n--) {
    const parts = [...(tag ? [muted(tag)] : []), ...opts.slice(0, n)];
    choices.push(parts.join(muted(' · ')));
  }
  const minLeft = Math.min(visualLength(left), 14);
  const right = choices.find((r) => visualLength(left) + (r ? visualLength(r) + 2 : 0) <= width)
    ?? (tag && minLeft + visualLength(muted(tag)) + 2 <= width ? muted(tag) : '');
  return { ...boardRow(fit(pair(left, right, width), width)), ...open };
}

/** Selectable step rows for retained earlier attempts, batch members or unclosed leads with folded helpers. */
export function otherStepRows(members: readonly ExecutionRunMember[], width: number, cursor?: string): MonitorRow[] {
  return members.map((member) => {
    const tag = childTag(member.children);
    const open = tag ? { item: `project:run-step:${member.jobId}`, execJob: member.execJob } : undefined;
    const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
    const st = stepStateView(member.state);
    const icon = member.role ? `${runRoleInk(member.role)(roleIcon(member.role))} ` : '';
    const label = member.label ? monitorText(member.label) : member.role ? monitorText(member.role) : member.jobId.slice(0, 8);
    const head = `${marker}${st.ink(st.glyph)} ${icon}${label}`;
    return stepDetailRow(head, tag, [muted(member.jobId.slice(0, 8))], width, open);
  });
}

/** Inspector-style scroll view for one workflow; queues retain full review/decision/todo detail. */
export function runDetailRows(run: ExecutionRun, width: number, now: number, diagram?: MonitorRow[], cursor?: string): MonitorRow[] {
  const plain = (text: string) => boardRow(fit(text, width));
  const state = runStateView(run.state);
  const elapsed = runElapsed(run, now);
  const stations = run.endedAt === undefined ? run.metro?.stations : undefined;
  const totals = run.endedAt !== undefined ? run.batch?.totals : undefined;
  const titleLeft = `${state.ink(state.glyph)} ${monitorText(run.label)}`;
  const waitingMain = run.state === 'paused' || (run.state === 'working' && run.handback?.kind === 'blocker');
  const rows: MonitorRow[] = [
    boardRow(theme.board.title(pair(titleLeft, muted(run.flow.slice(0, 8)), width))),
    ...kvRows('Run', run.flow, width),
    ...kvRows('State', [t(run.state), waitingMain ? t('Waiting on main') : '', run.unattended ? t('Unattended') : ''].filter(Boolean).join(' · '), width),
    ...(run.steps.length ? kvRows('Steps', formatRunStepsPlain(run.steps, stations), width) : []),
    ...(elapsed ? kvRows('Elapsed', elapsed, width) : []),
    ...(run.verdict ? kvRows('Verdict', run.verdict, width) : []),
    ...(run.repairRounds > 0 ? kvRows('Repairs', String(run.repairRounds), width) : []),
    ...(run.reason ? kvRows('Reason', run.reason, width, theme.board.attention) : []),
    ...(run.held ? kvRows('Held', run.held.reason, width, theme.board.attention) : []),
    ...(totals ? kvRows('Counts', formatPoolCounts({ done: totals.done, failed: totals.failed, stopped: totals.cancelled }), width) : []),
  ];

  if (diagram) return [...rows, plain(''), section(t('Steps'), width), ...diagram];

  const byTicket = new Map(run.tickets.map((tk) => [tk.ticket, tk]));
  const ticketRows = stations ? stations.flatMap((station) => {
    const tk = station.ticket ?? byTicket.get(station.id);
    return tk && station.kind === 'worker' ? [{ tk, station }] : [];
  }) : run.tickets.map((tk) => ({ tk, station: undefined }));
  rows.push(plain(''), section(t('Tickets'), width, String(ticketRows.length)));
  if (!ticketRows.length) {
    rows.push(plain(`  ${muted(t('none'))}`));
  } else {
    for (const { tk, station } of ticketRows) {
      const stage = queueStageView(tk, station);
      const { role, jobId, execJob, reason } = station ?? tk;
      const rolePart = role ? `${runRoleInk(role)(roleIcon(role))} ${runRoleInk(role)(monitorText(role))}` : '';
      const jobPart = jobId ? muted(jobId.slice(0, 8)) : '';
      // A row with folded helpers opens its job's Inspector; their count outlasts the role and job ID.
      const tag = childTag(byTicket.get(tk.ticket)?.children ?? tk.children);
      const open = tag && execJob ? { item: `project:run-ticket:${tk.ticket}`, execJob } : undefined;
      const rightChoices = [[rolePart, jobPart], [rolePart], []]
        .map((parts) => [tag && muted(tag), parts.filter(Boolean).join(' ')].filter(Boolean).join(muted(' · ')));
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const leftHead = `${marker}${stage.ink(stage.glyph)} ${monitorText(tk.ticket)}  `;
      const beside = (text: string) => rightChoices.find((r) => visualLength(leftHead + text) + (r ? visualLength(r) + 2 : 0) <= width);
      // Beside a count, role and job ID also give way before the hold or failure words are cut.
      const right = (tag ? beside(stage.fullText) : undefined) ?? beside(stage.shortText) ?? '';
      const room = Math.max(0, width - visualLength(leftHead) - (right ? visualLength(right) + 2 : 0));
      const stageText = visualLength(stage.fullText) <= room ? stage.fullText : truncateAnsi(stage.fullText, room);
      rows.push({ ...plain(pair(leftHead + stage.ink(stageText), right, width)), ...open });
      if (reason && (tk.stage === 'held' || tk.stage === 'failed')) {
        rows.push(...stemLines(reason, width, stage.ink).map((line) => boardRow(line)));
      }
      for (const rep of station ? stationRepairs(station) : tk.landRepairs ?? []) {
        const repTag = childTag(byTicket.get(tk.ticket)?.landRepairs?.find((r) => r.id === rep.id)?.children);
        if (!repTag || !rep.execJob) continue;
        const repOpen = { item: `project:run-ticket-repair:${tk.ticket}:${rep.round}`, execJob: rep.execJob };
        const repState = metroStatePresentation(rep.state);
        const repMarker = cursor === repOpen.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
        const repHead = `${repMarker}  ${repState.ink(repState.glyph)} ${mark('↻', '~')} ${t('Repair')} ${rep.round}/${rep.total}`;
        rows.push(stepDetailRow(repHead, repTag, [rep.jobId ? muted(rep.jobId.slice(0, 8)) : ''], width, repOpen));
      }
    }
  }

  const extraReviewer = run.reviewer?.jobId && !run.reviews.some((r) => r.job === run.reviewer!.jobId) ? run.reviewer : undefined;
  const reviewCount = run.reviews.length + (extraReviewer ? 1 : 0);
  rows.push(plain(''), section(t('Review'), width, String(reviewCount)));
  if (!reviewCount) {
    rows.push(plain(`  ${muted(t('none'))}`));
  } else {
    for (const [i, review] of run.reviews.entries()) {
      const tag = childTag(review.children);
      const open = tag && review.execJob ? { item: `project:run-review:${i}`, execJob: review.execJob } : undefined;
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const head = `${marker}${runRoleInk('reviewer')(roleIcon('reviewer'))} ${t('round {n}', { n: review.round })}`;
      const findings = review.findings
        ? [
          review.findings.blocker ? `${review.findings.blocker} ${t('blocker')}` : '',
          review.findings.major ? `${review.findings.major} ${t('major')}` : '',
          review.findings.minor ? `${review.findings.minor} ${t('minor')}` : '',
        ].filter(Boolean).join(' · ')
        : '';
      rows.push(stepDetailRow(head, tag, [findings ? muted(findings) : '', review.job ? muted(review.job.slice(0, 8)) : ''], width, open));
      if (review.summary) rows.push(...stemLines(review.summary, width).map((line) => boardRow(line)));
      if (review.reviewed) {
        const range = `${review.reviewed.base.slice(0, 7)}..${review.reviewed.head.slice(0, 7)}`;
        rows.push(...stemLines(range, width, muted).map((line) => boardRow(line)));
      }
    }
    if (extraReviewer) {
      const tag = childTag(extraReviewer.children);
      const open = tag && extraReviewer.execJob ? { item: 'project:run-reviewer', execJob: extraReviewer.execJob } : undefined;
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const live = stations?.find((s) => s.kind === 'review');
      const st = live ? metroStatePresentation(live.state) : stepStateView(extraReviewer.state);
      const head = `${marker}${st.ink(st.glyph)} ${runRoleInk('reviewer')(roleIcon('reviewer'))} ${t('review')}`;
      rows.push(stepDetailRow(head, tag, [extraReviewer.jobId ? muted(extraReviewer.jobId.slice(0, 8)) : ''], width, open));
    }
  }

  const extraLead = run.lead?.jobId && !run.decisions.some((d) => d.job === run.lead!.jobId) ? run.lead : undefined;
  const decisionCount = run.decisions.length + (extraLead ? 1 : 0);
  rows.push(plain(''), section(t('Decisions'), width, String(decisionCount)));
  if (!decisionCount) {
    rows.push(plain(`  ${muted(t('none'))}`));
  } else {
    for (const [i, decision] of run.decisions.entries()) {
      const tag = childTag(decision.children);
      const open = tag && decision.execJob ? { item: `project:run-decision:${i}`, execJob: decision.execJob } : undefined;
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const lead = `${marker}${roleIcon('lead')} ${t(decision.step)} · ${monitorText(t(decision.decision))}${decision.ticket ? ` · ${monitorText(decision.ticket)}` : ''}`;
      rows.push(stepDetailRow(lead, tag, [decision.job ? muted(decision.job.slice(0, 8)) : ''], width, open));
      if (decision.question) rows.push(...stemLines(`${t('question')}: ${decision.question}`, width, muted).map((line) => boardRow(line)));
      if (decision.reason) rows.push(...stemLines(decision.reason, width).map((line) => boardRow(line)));
      if (decision.close_error) rows.push(...stemLines(decision.close_error, width, theme.board.danger).map((line) => boardRow(line)));
    }
    if (extraLead) {
      const tag = childTag(extraLead.children);
      const open = tag && extraLead.execJob ? { item: 'project:run-lead', execJob: extraLead.execJob } : undefined;
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const live = stations?.find((s) => s.kind === 'accept');
      const st = live ? metroStatePresentation(live.state) : stepStateView(extraLead.state);
      const head = `${marker}${st.ink(st.glyph)} ${roleIcon('lead')} ${t('accept')}`;
      rows.push(stepDetailRow(head, tag, [extraLead.jobId ? muted(extraLead.jobId.slice(0, 8)) : ''], width, open));
    }
  }

  if (run.otherSteps?.length) {
    rows.push(plain(''), section(t('Other steps'), width, String(run.otherSteps.length)), ...otherStepRows(run.otherSteps, width, cursor));
  }

  rows.push(plain(''), section(t('Todo'), width, String(run.todo.length)));
  if (!run.todo.length) {
    rows.push(plain(`  ${muted(t('none'))}`));
  } else {
    for (const item of run.todo) {
      rows.push(plain(`  ${muted(`[${t(item.kind)}] ${monitorText(item.source)}`)}`));
      rows.push(...stemLines(item.text, width).map((line) => boardRow(line)));
    }
  }

  return rows;
}

export function metroStatePresentation(state: MetroStationState): { glyph: string; word: string; ink: Ink } {
  const b = theme.board;
  switch (state) {
    case 'done': return { glyph: stateMark.done(), word: t('done'), ink: b.success };
    case 'working': return { glyph: mark('◉', '@'), word: t('working'), ink: b.active };
    case 'asking': return { glyph: stateMark.asking(), word: t('asking'), ink: b.attention };
    case 'held': return { glyph: mark('!', '!'), word: t('held for you'), ink: b.attention };
    case 'failed': return { glyph: stateMark.failed(), word: t('failed'), ink: b.danger };
    case 'lease': return { glyph: mark('◷', '~'), word: t('lease wait'), ink: b.text };
    case 'stalled': return { glyph: stateMark.stalled(), word: t('stalled'), ink: b.stalled };
    case 'stopped': return { glyph: stateMark.stopped(), word: t('stopped'), ink: muted };
    case 'unknown': return { glyph: mark('◌', 'u'), word: t('unknown'), ink: muted };
    default: return { glyph: stateMark.queued(), word: t('not started'), ink: muted };
  }
}

function queueStageView(ticket: ExecutionRunTicket, station?: MetroStation): TicketStagePresentation {
  const phase = ticketStageView(station?.ticket ?? ticket);
  if (!station) return phase;
  const state = metroStatePresentation(station.state);
  return station.state === 'unknown' ? { ...state, shortText: state.word, fullText: state.word } : { ...phase, ...state };
}

export function formatPoolCounts(counts: MetroPoolCounts): string {
  const order: Array<[keyof MetroPoolCounts, string]> = [
    ['done', stateMark.done()],
    ['working', mark('◉', '@')],
    ['asking', stateMark.asking()],
    ['held', mark('!', '!')],
    ['failed', stateMark.failed()],
    ['lease', mark('◷', '~')],
    ['stalled', stateMark.stalled()],
    ['waiting', stateMark.queued()],
    ['stopped', stateMark.stopped()],
    ['unknown', mark('◌', 'u')],
  ];
  return order.flatMap(([k, glyph]) => {
    const n = counts[k];
    return n && n > 0 ? [`${n}${glyph}`] : [];
  }).join(' · ');
}

function findLiveStation(stations: readonly MetroStation[], stationId: string) {
  for (const station of stations) {
    if (station.id === stationId) return { station, repair: undefined };
    const repair = stationRepairs(station).find((r) => r.id === stationId);
    if (repair) return { station, repair };
  }
  return undefined;
}

/** Inspection view for a selectable metro station without a retained worker Inspector (pools, future tickets, main hand-back, folded groups). */
export function stationDetailRows(
  run: ExecutionRun | undefined,
  stationId: string,
  selection: Pick<MetroStationInspect, 'groupedIds'> | undefined,
  width: number,
  now: number,
): MonitorRow[] {
  const plain = (text: string) => boardRow(fit(text, width));
  if (!run?.metro || run.endedAt !== undefined) return [plain(t('Station not available'))];
  const { stations } = run.metro;
  const ids = selection?.groupedIds;
  const members = ids?.length ? stations.filter((s) => ids.includes(s.id)).sort(compareMetroUrgency) : undefined;
  const live = members ? undefined : findLiveStation(stations, stationId);
  if (members ? members.length !== ids!.length : !live) return [plain(t('Station not available'))];
  const station = live?.station, repair = live?.repair, member = repair ?? station;
  const ticket = !repair ? station?.ticket : undefined;
  const kind = station?.kind;
  const rawState = (member ?? members![0]).state;
  const pres = metroStatePresentation(rawState);
  const acceptSeat = kind === 'accept' && !repair ? station?.label ?? (run.kind === 'queue' ? 'lead' : undefined) : undefined;
  const heading = members ? t('Pool of {n}', { n: members.length })
    : repair ? t('Repair') : collectorStationTitle(run, station!) ?? stationId;
  const prefix = ticket && heading !== stationId ? `${monitorText(stationId)} ` : '';
  const titleLeft = `${pres.ink(pres.glyph)} ${prefix}${monitorText(heading)}`;
  const stateLine = [
    repair ? `${t('repair')} ${repair.round}/${repair.total}` : '',
    ticket ? queueStageView(ticket, station).fullText : pres.word,
    compactAge(member?.changedAt, now),
  ].filter(Boolean).join(' · ');

  const rows: MonitorRow[] = [
    boardRow(theme.board.title(pair(titleLeft, muted(run.flow.slice(0, 8)), width))),
    ...kvRows('Run', `${run.label} (${run.flow.slice(0, 8)})`, width),
    ...kvRows(ticket ? 'Ticket' : 'Station', stationId, width),
    ...kvRows('State', stateLine, width, rawState === 'failed' ? theme.board.danger : rawState === 'asking' || rawState === 'held' ? theme.board.attention : undefined),
  ];

  const role = member?.role;
  if (role) rows.push(...kvRows('Role', `${roleIcon(role)} ${role}`, width, runRoleInk(role)));
  if (acceptSeat) rows.push(...kvRows('Seat', acceptSeat === 'main' ? 'main' : t(acceptSeat), width));

  const blockers = !repair ? station?.blockers : undefined;
  if (blockers?.length) rows.push(...kvRows('Blocked by', blockers.join(', '), width));

  const gate = !repair ? station?.gate : undefined;
  if (gate) {
    const gateText = `${gate.index}/${gate.total} (${t(gate.state)})${gate.command ? ` · ${gate.command}` : ''}`;
    rows.push(...kvRows('Gate', gateText, width, gate.state === 'failed' ? theme.board.danger : undefined));
  }

  const repairs = station && !repair ? stationRepairs(station) : undefined;
  if (repairs?.length) {
    rows.push(...kvRows('Repairs', repairs.map((r) => `${r.round}/${r.total} ${t(r.state)}`).join(' · '), width));
  }

  if (member?.jobId) rows.push(...kvRows('Job', [member.jobId, member.execJob ? '' : t('Job not retained')].filter(Boolean).join(' · '), width, muted));

  const reason = member?.reason;
  if (!repair && station?.holdTag) rows.push(...kvRows('Held', t(station.holdTag), width, theme.board.attention));
  if (reason) rows.push(...kvRows('Reason', reason, width, rawState === 'failed' ? theme.board.danger : theme.board.attention));

  const pool = run.kind === 'batch' ? stations.find((s) => s.kind === 'pool')?.pool : station?.pool;
  const counts: Partial<Record<MetroStationState, number>> = { ...pool };
  for (const s of members ?? []) counts[s.state] = (counts[s.state] ?? 0) + 1;
  const countsText = formatPoolCounts(counts);
  if (pool && run.batch?.slots !== undefined) rows.push(...kvRows('Slots', `${pool.working ?? 0}/${run.batch.slots}`, width));
  if (countsText) rows.push(...kvRows('Counts', countsText, width));
  const pilot = run.kind === 'batch' ? stations.find((s) => s.id === 'pilot') : undefined;
  if (pilot?.label) rows.push(...kvRows('Pilot', `${pilot.label} · ${metroStatePresentation(pilot.state).word}`, width));

  // Hand-back / acceptance facts, scoped to this station's step.
  if (kind === 'accept') {
    const stepKey = run.kind === 'queue' ? 'accept' : stationId;
    const acceptStep = run.steps.find((s) => s.key === 'accept');
    const verdict = acceptStep?.verdict ?? (rawState !== 'waiting' ? run.verdict : undefined);
    if (verdict) rows.push(...kvRows('Verdict', verdict, width));
    const handbackBelongs = run.handback?.step === stepKey;
    if (handbackBelongs && run.handback) {
      const hb = [run.handback.step ? t(run.handback.step) : '', run.handback.ticket ?? '', run.handback.question ?? ''].filter(Boolean).join(' · ');
      if (hb) rows.push(...kvRows('Hand-back', hb, width, theme.board.attention));
      if (run.handback.choices?.length) rows.push(...kvRows('Decisions', run.handback.choices.join(' · '), width));
    }
    const holdBelongs = rawState !== 'waiting' && (run.handback ? handbackBelongs
      : (rawState === 'asking' || rawState === 'held' || rawState === 'failed'));
    if (holdBelongs && run.held && !reason) rows.push(...kvRows('Held', run.held.reason, width, theme.board.attention));
    if (holdBelongs && run.reason && !reason) rows.push(...kvRows('Reason', run.reason, width, theme.board.attention));
    const acceptDecisions = run.decisions.filter((d) => d.step === stepKey);
    if (acceptDecisions.length) {
      rows.push(plain(''), section(t('Decisions'), width, String(acceptDecisions.length)));
      for (const d of acceptDecisions) {
        rows.push(plain(pair(`  ${roleIcon('lead')} ${monitorText(t(d.decision))}`, d.job ? muted(d.job.slice(0, 8)) : '', width)));
        if (d.reason) rows.push(...stemLines(d.reason, width).map((line) => boardRow(line)));
      }
    }
  }

  // Review station facts.
  if (kind === 'review' && run.reviews.length) {
    rows.push(plain(''), section(t('Review'), width, String(run.reviews.length)));
    for (const review of run.reviews) {
      const head = `  ${runRoleInk('reviewer')(roleIcon('reviewer'))} ${t('round {n}', { n: review.round })}`;
      rows.push(plain(pair(head, review.job ? muted(review.job.slice(0, 8)) : '', width)));
      if (review.summary) rows.push(...stemLines(review.summary, width).map((line) => boardRow(line)));
    }
  }

  // Folded group or overflow pool member listing.
  if (members) {
    rows.push(plain(''), section(t('Items'), width, String(members.length)));
    for (const s of members) {
      const st = metroStatePresentation(s.state);
      const label = [monitorText(s.id), monitorText(s.title ?? s.label ?? '')].filter(Boolean).join('  ');
      const word = s.ticket ? queueStageView(s.ticket, s).shortText : st.word;
      rows.push(plain(pair(`  ${st.ink(st.glyph)} ${label}`, st.ink(word), width)));
    }
  }

  return rows;
}
