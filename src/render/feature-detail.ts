/** Feature sub-page: crumb, stacked bar with legend, and tickets ordered by state with observed job status. No I/O. */
import { basename } from 'node:path';
import type { LandProgress, TicketActivity } from '../collectors/execution.js';
import type { ProjectSnapshot, ProjectTicket, SliceState, TicketFeature } from '../collectors/project-board.js';
import { ticketRowKey } from '../collectors/ticket-evidence.js';
import { ticketAttempts, ticketSliceState, type TicketAttempt } from '../collectors/ticket-rollup.js';
import { theme, truncateAnsi, visualLength } from './colors.js';
import { t } from './i18n.js';
import type { MonitorRow } from './monitor.js';
import type { FeatureDetail } from './monitor-state.js';
import { fit, monitorText, pair } from './monitor-text.js';
import { linkedTicketProgress, sliceInk } from './progress-bar.js';
import { ticketProgressText, ticketTrack } from './project-objectives.js';
import { clampLines, cutTicketTitle, ticketGlyph } from './project-view.js';
import { boardRow, compactAge, mark, section, stateMark } from './workboard-rows.js';

const TICKET_ORDER: Record<ProjectTicket['state'], number> = {
  try: 0,
  working: 1,
  blocked: 2,
  triage: 3,
  ready: 4,
  queued: 5,
  done: 6,
  dropped: 7,
};

const LEGEND_ORDER: readonly [SliceState, string][] = [
  ['accepted', 'done'],
  ['try', 'to try'],
  ['working', 'working'],
  ['blocked', 'blocked'],
  ['todo', 'todo'],
  ['dropped', 'dropped'],
];

/** Locate a scanned feature by slug across linked Objective features, Tickets preview and Unlinked features. */
export function findProjectFeature(project: ProjectSnapshot | undefined, slug: string): TicketFeature | undefined {
  return project?.objectiveTickets?.find((f) => f.slug === slug)
    ?? project?.tickets.find((f) => f.slug === slug)
    ?? project?.unlinked?.find((f) => f.slug === slug);
}

const MIN_ANCESTOR = 4;

/** Keep the feature slug intact within `width - 2`; shorten or omit ancestors first. */
function fitFeatureCrumb(ancestors: readonly string[], slugLabel: string, sep: string, width: number): string {
  const maxCrumb = Math.max(0, width - 2);
  const sepWidth = visualLength(sep);
  const ancestorRoom = maxCrumb - visualLength(slugLabel);
  let kept = [...ancestors];
  if (kept.length === 2) {
    const textRoom = ancestorRoom - 2 * sepWidth;
    if (textRoom < 2 * MIN_ANCESTOR) {
      kept = kept.slice(1);
    } else {
      let a = visualLength(kept[0]!), b = visualLength(kept[1]!);
      while (a + b > textRoom) {
        if (a >= b && a > MIN_ANCESTOR) a--;
        else if (b > MIN_ANCESTOR) b--;
        else break;
      }
      kept = [truncateAnsi(kept[0]!, a), truncateAnsi(kept[1]!, b)];
    }
  }
  if (kept.length === 1) {
    const textRoom = ancestorRoom - sepWidth;
    if (textRoom < MIN_ANCESTOR) kept = [];
    else kept = [truncateAnsi(kept[0]!, textRoom)];
  }
  return [...kept, slugLabel].join(sep);
}

/** Crumb ending in the feature slug; the project name leaves below 56 columns. */
export function featureCrumb(
  detail: FeatureDetail,
  project: ProjectSnapshot | undefined,
  projectName: string | undefined,
  width: number,
): { crumb: string; right: string } {
  const { root, slug, objectiveId } = detail.target;
  const sep = ` ${mark('›', '>')} `;
  const slugLabel = monitorText(slug);
  const objLabel = objectiveId ? monitorText(objectiveId) : '';
  const projLabel = truncateAnsi(monitorText(projectName || basename(root) || t('Project')), 16);
  const ancestors = [
    ...(width >= 56 ? [projLabel] : []),
    ...(objLabel ? [objLabel] : []),
  ];
  const crumb = fitFeatureCrumb(ancestors, slugLabel, sep, width);

  const feature = findProjectFeature(project, slug);
  const ratio = feature ? ticketProgressText(linkedTicketProgress(new Map([[feature.slug, feature]]), [feature.slug])) : '';
  const candidates = feature?.partial
    ? [t('Partial')]
    : [
        ...(width >= 56 && ratio ? [t('{count} tickets', { count: ratio })] : []),
        ...(ratio ? [ratio] : []),
      ];
  const right = candidates.find((text) => text && visualLength(crumb) + 4 + visualLength(text) <= width) ?? '';
  return { crumb, right };
}

function landProgressText(progress: LandProgress | undefined, at: number | undefined, now: number): string {
  const ink = theme.board;
  if (!progress) return ink.active(t('landing'));
  if (progress.kind === 'lease') {
    const age = compactAge(at, now);
    return `${ink.active(`${mark('◷', '~')} ${t('Lease wait')}`)}${age ? ` ${ink.muted(age)}` : ''}`;
  }
  const index = progress.index === undefined ? '' : ` ${progress.index}${progress.total === undefined ? '' : `/${progress.total}`}`;
  if (progress.kind === 'repair') return ink.active(`${mark('↻', '~')} ${t('Repair')}${index}`);
  return ink.active(`${t('Gate')}${index}`);
}

function liveJobText(
  state: Extract<TicketActivity, { kind: 'live' }>['state'],
  at: number | undefined,
  now: number,
): string {
  const ink = theme.board;
  const age = compactAge(at, now);
  const agePart = age ? ` ${ink.muted(age)}` : '';
  switch (state) {
    case 'asking': return `${ink.attention(`${stateMark.asking()} ${t('asking')}`)}${agePart}`;
    case 'waiting': return `${ink.attention(`${stateMark.asking()} ${t('waiting for main')}`)}${agePart}`;
    case 'stalled': return `${ink.stalled(`${stateMark.stalled()} ${t('stalled')}`)}${agePart}`;
    case 'queued': return `${ink.muted(`${stateMark.queued()} ${t('queued')}`)}${agePart}`;
    default: return `${ink.active(`${mark('◐', '@')} ${t('working')}`)}${agePart}`;
  }
}

function endedJobText(result: Extract<TicketActivity, { kind: 'ended' }>['result'], at: number, now: number): string {
  const ink = theme.board;
  const age = compactAge(at, now);
  const agePart = age ? ` ${ink.muted(age)}` : '';
  switch (result) {
    case 'landed': return `${ink.success(`${mark('✓', '+')} ${t('landed')}`)}${agePart}`;
    case 'not landed': return `${ink.muted(`${mark('◒', 'o')} ${t('not landed')}`)}${agePart}`;
    case 'done': return `${ink.success(`${mark('✓', '+')} ${t('done')}`)}${agePart}`;
    case 'failed': return `${ink.danger(`${mark('✗', 'x')} ${t('failed')}`)}${agePart}`;
    case 'stopped': return `${ink.muted(`${mark('−', '-')} ${t('stopped')}`)}${agePart}`;
    default: return `${ink.muted(`${mark('◒', 'o')} ${t('ended')}`)}${agePart}`;
  }
}

export function ticketAttemptText({ event, changedAt, statusText }: TicketAttempt, now: number): string {
  return !event ? '' : event.kind === 'gate' ? landProgressText(event.progress, changedAt, now)
    : event.kind === 'live' ? liveJobText(statusText as typeof event.state, changedAt, now)
    : endedJobText(event.result, changedAt, now);
}

function formatTicketLanding(landing: NonNullable<ProjectTicket['landing']>, fallbackCommit?: string): string | undefined {
  const parts: string[] = [];
  if (Number.isFinite(landing.at)) parts.push(new Date(landing.at).toISOString().slice(0, 10));
  const commit = landing.commit ?? fallbackCommit;
  if (commit) parts.push(commit.slice(0, 7));
  if (typeof landing.gates === 'number' && landing.gates > 0) parts.push(t('gate {n}/{n}', { n: landing.gates }));
  return parts.length ? parts.join(' · ') : undefined;
}

function ticketStateLabel(badge: ProjectTicket['state']): string {
  const ink = theme.board;
  switch (badge) {
    case 'try': return sliceInk('try')(t('to try'));
    case 'working': return ink.active(t('working'));
    case 'blocked': return ink.attention(t('blocked'));
    case 'triage': return ink.attention(t('triage'));
    case 'ready': return ink.muted(t('ready'));
    case 'queued': return ink.muted(t('Queued'));
    case 'done': return ink.success(t('done'));
    case 'dropped': return ink.muted(t('dropped'));
  }
}

function legendRows(tickets: readonly ProjectTicket[], width: number): MonitorRow[] {
  const counts: Record<SliceState, number> = { accepted: 0, try: 0, working: 0, blocked: 0, todo: 0, dropped: 0 };
  for (const { state } of tickets) {
    counts[ticketSliceState(state)]++;
  }
  const tokens = LEGEND_ORDER
    .filter(([state]) => counts[state] > 0)
    .map(([state, word]) => `${t(word)} ${counts[state]}`);
  if (!tokens.length) return [];
  const lines: string[] = [];
  let line = '';
  for (const token of tokens) {
    const candidate = line ? `${line} · ${token}` : token;
    if (line && visualLength(candidate) + 2 > width) {
      lines.push(line);
      line = token;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.map((text) => boardRow(fit(`  ${theme.board.muted(text)}`, width)));
}

export function featureDetailRows(
  detail: FeatureDetail,
  width: number,
  now: number,
  project?: ProjectSnapshot,
  activity: readonly TicketActivity[] = [],
): MonitorRow[] {
  const ink = theme.board;
  if (!project) return [boardRow(fit(`  ${ink.muted(t('Loading…'))}`, width))];
  const feature = findProjectFeature(project, detail.target.slug);
  if (!feature) return [boardRow(fit(`  ${ink.muted(t('Feature not available'))}`, width))];

  const rows: MonitorRow[] = [];
  const progress = linkedTicketProgress(new Map([[feature.slug, feature]]), [feature.slug]);
  const barCells = Math.min(36, Math.max(0, width - 4));
  rows.push(boardRow(fit(`  ${ticketTrack(progress, barCells, false)}`, width)));
  rows.push(...legendRows(feature.tickets, width));

  const enriched = [...ticketAttempts([feature], activity, now, project.ledger)].map(([ticket, evidence]) => ({ ticket, evidence }));

  enriched.sort((a, b) => {
    const rank = TICKET_ORDER[a.evidence.badge] - TICKET_ORDER[b.evidence.badge];
    if (rank) return rank;
    if (a.evidence.badge === 'done' || a.evidence.badge === 'dropped') {
      return b.evidence.changedAt - a.evidence.changedAt || Number(b.ticket.number) - Number(a.ticket.number) || a.ticket.path.localeCompare(b.ticket.path);
    }
    return Number(a.ticket.number) - Number(b.ticket.number) || a.ticket.path.localeCompare(b.ticket.path);
  });

  const rightCount = feature.partial ? `${t('Partial')} · ${feature.tickets.length}` : String(feature.tickets.length);
  rows.push(section(t('Tickets'), width, rightCount));

  if (!enriched.length) {
    rows.push(boardRow(fit(`  ${ink.muted(t('none'))}`, width)));
    return rows;
  }

  const expanded = new Set(detail.expanded ?? []);
  for (const { ticket, evidence } of enriched) {
    const item = `feature:ticket:${feature.slug}:${ticketRowKey(ticket)}`;
    const number = monitorText(ticket.number);
    const prefix = `  ${ticketGlyph({ state: evidence.badge })} ${number} `;
    const cleanTitle = monitorText(ticket.title);
    const minTitle = Math.min(visualLength(cleanTitle), 10);
    const word = ticketStateLabel(evidence.badge);
    const blockers = ticket.blockers.length
      ? ink.muted(`${mark('←', '<')} ${monitorText(ticket.blockers.join(', '))}`)
      : '';
    const status = ticketAttemptText(evidence, now);
    const stateAndStatus = status ? `${word}  ${status}` : word;
    const rightCandidates = [
      ...(blockers ? [`${word} ${blockers}${status ? `  ${status}` : ''}`] : []),
      stateAndStatus,
      ...(status ? [status] : []),
    ];
    const right = rightCandidates.find((cand) => visualLength(prefix) + minTitle + 1 + visualLength(cand) <= width)
      ?? rightCandidates.at(-1) ?? '';
    const titleRoom = Math.max(0, width - visualLength(prefix) - (right ? visualLength(right) + 1 : 0));
    const title = cutTicketTitle(ticket.title, titleRoom);
    const left = `${prefix}${evidence.badge === 'dropped' ? ink.muted(title) : title}`;
    rows.push({
      text: fit(pair(left, right, width), width),
      item,
      files: evidence.files,
      ...(evidence.execJob ? { execJob: evidence.execJob } : {}),
    });

    if (!evidence.execJob && expanded.has(item)) {
      for (const check of ticket.items) {
        clampLines(check.text, Math.max(1, width - 6), 2).lines.forEach((line, k) => {
          const checkMark = k ? '  ' : `${check.done ? ink.success(mark('✓', '+')) : ink.muted(mark('○', 'o'))} `;
          rows.push({ text: fit(`    ${checkMark}${line}`, width), item, files: [ticket.path] });
        });
      }
      if (!ticket.items.length) {
        rows.push({ text: fit(`    ${ink.muted(t('no checklist'))}`, width), item, files: [ticket.path] });
      }
      const details: { label: string; text: string }[] = [];
      if (evidence.unretainedJobId) details.push({ label: t('Job'), text: `${t('Job not retained')} · ${evidence.unretainedJobId}` });
      const landingText = ticket.landing ? formatTicketLanding(ticket.landing, ticket.commit) : undefined;
      if (landingText) details.push({ label: t('landed'), text: landingText });
      if (ticket.landedComment && ticket.landedComment !== landingText) {
        details.push({ label: t('comment'), text: ticket.landedComment });
      }
      if (ticket.comment && ticket.comment !== landingText && ticket.comment !== ticket.landedComment) {
        details.push({ label: t('comment'), text: ticket.comment });
      }
      const labelCol = details.length
        ? Math.max(...details.map((d) => visualLength(d.label) + 1), width >= 56 ? 9 : 0)
        : 0;
      for (const { label: labelWord, text } of details) {
        const label = fit(labelWord, labelCol);
        const room = Math.max(1, width - 4 - visualLength(label));
        clampLines(text, room, 4).lines.forEach((line, k) => {
          rows.push({
            text: fit(`    ${k ? ' '.repeat(visualLength(label)) : ink.muted(label)}${line}`, width),
            item,
            files: [ticket.path],
          });
        });
      }
    }
  }

  return rows;
}
