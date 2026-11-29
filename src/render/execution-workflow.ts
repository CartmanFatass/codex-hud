/** Render the collector graph as a metro map and a width-independent Run Detail step list. */
import { stationRepairs } from '../collectors/execution-metro.js';
import type { ExecutionRun } from '../collectors/execution-runs.js';
import { theme } from './colors.js';
import { childTag, formatPoolCounts, metroStatePresentation, otherStepRows, stepDetailRow } from './execution-run-detail.js';
import { collectorStationTitle, metroFlowFromRun, renderMetroFlow, renderMetroLegend, runItem } from './execution-metro.js';
import { t } from './i18n.js';
import { roleIcon } from './model-glyphs.js';
import type { MonitorRow } from './monitor.js';
import { monitorText } from './monitor-text.js';
import { stemLines } from './work-job-detail.js';
import { boardRow, mark } from './workboard-rows.js';

export { runItem };
const muted = (text: string) => theme.board.muted(text);

export function workflowLabel(run: ExecutionRun): string {
  const word = { queue: 'Queue', batch: 'Batch', council: 'Council', prewalk: 'Scouting', land: 'Land', graph: 'Graph' }[run.kind];
  return `${t(word)} ${monitorText(run.label)}`;
}

/** Render all open workflows under Workflow, stacked directly with the contextual 0–2 row legend once below. */
export function workflowSectionRows(runs: readonly ExecutionRun[], selected: string | undefined, width: number, now: number): MonitorRow[] {
  const flows = runs.map(metroFlowFromRun).filter((flow) => flow !== undefined);
  return [...flows.flatMap((flow) => renderMetroFlow(flow, selected, width, now)), ...renderMetroLegend(flows, width)];
}

export function workflowDetailRows(run: ExecutionRun, width: number, cursor?: string): MonitorRow[] {
  const stations = run.endedAt === undefined ? run.metro?.stations ?? [] : [];
  const rows: MonitorRow[] = [];
  for (const station of stations) {
    for (const member of [station, ...stationRepairs(station)]) {
      const state = metroStatePresentation(member.state);
      const title = 'round' in member ? `${mark('↻', '~')} ${t('Repair')} ${member.round}/${member.total}`
        : collectorStationTitle(run, member) ?? member.id;
      const gate = 'gate' in member && member.gate;
      const counts = 'kind' in member && member.kind === 'pool' ? ` ${member.pool ? formatPoolCounts(member.pool) : state.word}` : '';
      const icon = member.role ? `${roleIcon(member.role)} ` : '';
      const tag = childTag(member.children);
      const open = tag && member.execJob ? { item: `project:run-node:${member.id}`, execJob: member.execJob } : undefined;
      const marker = open && cursor === open.item ? `${theme.board.active(mark('▸', '>'))} ` : '  ';
      const head = `${marker}${state.ink(state.glyph)} ${icon}${monitorText(title)}${gate ? ` ${gate.index}/${gate.total}` : counts}`;
      rows.push(stepDetailRow(head, tag, [member.jobId ? muted(member.jobId.slice(0, 8)) : ''], width, open));
      if (member.reason) rows.push(...stemLines(member.reason, width).map((line) => boardRow(line)));
    }
  }
  return run.otherSteps?.length ? [...rows, ...otherStepRows(run.otherSteps, width, cursor)] : rows;
}
