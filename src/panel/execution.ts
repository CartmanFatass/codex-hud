/** Bounded project job activity and live worker records for Execution. */
import { executionSnapshot, type ExecutionSnapshot, type ExecutionView } from '../collectors/execution.js';
import type { ProjectSnapshot } from '../collectors/project-board.js';
import { observeDisplayJobs } from '../collectors/job-changes.js';
import type { WorkboardSnapshot } from '../collectors/workboard-types.js';
import { inspectorFeatureBack, type MonitorState } from '../render/monitor-state.js';
import type { SubagentTree } from '../types.js';
import { PanelJobPipeline } from './job-pipeline.js';

/** Project root kept open by an Objective, Feature or Feature-chained job Inspector sub-page. */
export function subpageProjectRoot(state: MonitorState, fallbackRoot: string, modal = false): string | undefined {
  if (modal || state.help) return undefined;
  const sub = state.subpage;
  if (sub?.kind === 'objective') return sub.target.root || fallbackRoot;
  if (sub?.kind === 'feature') return sub.target.root || fallbackRoot;
  if (sub?.kind === 'inspector' && sub.from === 'feature') return inspectorFeatureBack(sub)?.target.root || fallbackRoot;
  return undefined;
}

/** True when a sub-page reads the project-wide job board instead of the calling pane's board. */
export function usesProjectJobBoard(state: MonitorState): boolean {
  return Boolean(
    ((state.activeTab === 'execution' || state.activeTab === 'project') && state.subpage?.kind === 'inspector' && state.subpage.from === 'execution')
    || (state.activeTab === 'execution' && state.subpage)
    || (state.subpage?.kind === 'inspector' && state.subpage.from === 'feature'),
  );
}

export class PanelExecution {
  private readonly noAgents: SubagentTree = { rootId: '', nodes: [], totalCount: 0, updatedAt: new Date() };
  private open?: { root: string; jobs: PanelJobPipeline };
  private snapshot?: ExecutionSnapshot;
  private ticketFacts?: Pick<ExecutionSnapshot, 'ticketActivity' | 'ticketLandings'>;

  constructor(private readonly home: string, private readonly pane: string | null) {}

  /** `root` is the project whose jobs are needed, if any. */
  sync(root: string | undefined): void {
    if (root !== this.open?.root) {
      this.close();
      if (root !== undefined) this.open = { root, jobs: new PanelJobPipeline(this.home, { project: root, pane: this.pane, within: root }) };
    }
  }

  async refresh(inspecting?: string, now = Date.now(), activityOnly = false, project?: ProjectSnapshot): Promise<void> {
    const open = this.open;
    if (!open || !(await open.jobs.refresh(inspecting)) || this.open !== open) return;
    const board = open.jobs.workboard(this.noAgents);
    const memo = observeDisplayJobs(this.home, open, () => ({ board: undefined as WorkboardSnapshot | undefined, resolve: project?.resolveTicket, snapshot: undefined as ExecutionSnapshot | undefined }));
    const snapshot = (activityOnly && memo.board === board && memo.resolve === project?.resolveTicket && memo.snapshot) || executionSnapshot(this.home, board,
      { root: open.root, pane: this.pane, complete: open.jobs.jobsObserved, activityOnly, project }, now);
    if (activityOnly) Object.assign(memo, { board, resolve: project?.resolveTicket, snapshot });
    this.ticketFacts = { ticketActivity: snapshot.ticketActivity, ticketLandings: snapshot.ticketLandings };
    if (!activityOnly) this.snapshot = snapshot;
  }

  activity(root: string) {
    return this.open?.root === root ? this.ticketFacts?.ticketActivity : undefined;
  }

  landings(root: string) {
    return this.open?.root === root ? this.ticketFacts?.ticketLandings : undefined;
  }

  /** Collected facts for paint; undefined until the project's first read. */
  view(root: string): ExecutionView | undefined {
    return this.snapshot?.root === root ? this.snapshot : undefined;
  }

  /** The project's jobs, every pane's: what an Inspector opened from Execution or a Feature page reads. */
  board(): WorkboardSnapshot | undefined {
    return this.open && this.ticketFacts ? this.open.jobs.workboard(this.noAgents) : undefined;
  }

  dispose(): void { this.close(); }

  private close(): void {
    this.open?.jobs.dispose();
    this.open = undefined;
    this.snapshot = undefined;
    this.ticketFacts = undefined;
  }
}
