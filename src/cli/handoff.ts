import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { jobRow } from '../collectors/thin-jobs.js';
import { parseGitStatusPorcelainV2, readGitCheckoutRoot, readGitPorcelain } from '../collectors/git.js';
import { getHudHome } from '../hud-home.js';
import { isBatchId, type Batch } from '../mcp/batch-state.js';
import type { Job, JobStatus } from '../mcp/job-contracts.js';
import { activeLand, isFlowId, type LandFlow } from '../mcp/land-state.js';
import { jobFiles } from '../mcp/paths.js';
import { isTicketQueueId, type TicketQueue } from '../mcp/ticket-queue-state.js';
import { permissionNoticeable, permissionStatus } from '../mcp/worker-permissions.js';
import { filterTimedOutQuestions, getJobIndexCache } from '../roles/job-index-cache.js';
import { projectJobFilter } from '../roles/job-project.js';
import { sharedRoot } from '../roles/projects.js';
import { isOpenTicketRun, openHoldsInRun, readControl, readUnattendedDiagnostics } from '../unattended/state.js';
import { readFileBounded, writePrivateFile } from '../utils/atomic-fs.js';
import { isComposedId, type ComposedRun } from '../workflows/composed-state.js';
import { workflowHeaders } from '../workflows/header-scan.js';
import type { HudIO } from './hud.js';
import { CliError } from './private-home.js';

const LIMIT = 32 * 1024;
const ROWS = 50;
const UNREAD_WINDOW_MS = 24 * 60 * 60_000;
const END = '<!-- end HUD runtime -->';
const STAMP = /^## HUD runtime \(stamped \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\)\r?\n\r?\n- repo_root: [\s\S]*?^<!-- end HUD runtime -->\r?\n?/gm;
const usage = 'Usage: hud handoff stamp|switch|ack <file>';
const quoted = (value: string) => JSON.stringify(value);
type List = { rows: string[]; unavailable?: boolean };
const list = (): List => ({ rows: [] });
function observe(target: List, fn: () => void) {
  try { fn(); } catch { target.unavailable = true; }
}
function render(label: string, { rows, unavailable }: List): string[] {
  return ['', `### ${label}`, ...rows.slice(0, ROWS).map(row => `- ${row}`),
    ...(rows.length > ROWS ? [`- +${rows.length - ROWS} more`] : []),
    ...(unavailable || !rows.length ? [`- ${unavailable ? 'unavailable' : 'none'}`] : [])];
}

function jobLists(home: string, root: string) {
  const jobs = list(), questions = list(), permissions = list(), idx = getJobIndexCache(home);
  const incomplete = () => { jobs.unavailable = questions.unavailable = permissions.unavailable = true; };
  const matches = projectJobFilter(root), cutoff = Date.now() - UNREAD_WINDOW_MS;
  const candidates: { group: number; at: number; text: string }[] = [];
  for (const id of [...idx.listJobIds({ onError: incomplete })].sort()) {
    try {
      if (!idx.readJobDirMeta(id)) continue;
      const receipt = idx.readJob<Job>(id);
      if (receipt.status !== 'ok' || receipt.value?.job !== id) { incomplete(); continue; }
      const job = receipt.value;
      if (!matches(job)) continue;
      const dir = join(home, 'jobs', id);
      observe(questions, () => {
        for (const q of filterTimedOutQuestions(idx.readQa(id).openIds, job.timed_out_questions)) questions.rows.push(`${id} ${q}`);
      });
      observe(permissions, () => {
        const { active } = permissionStatus(dir, idx, true);
        if (permissionNoticeable(active)) permissions.rows.push(`${id} ${active.id}`);
      });
      observe(jobs, () => {
        const status = idx.readStatus<JobStatus>(id);
        let report;
        try { report = idx.readReportStat(id, true); } catch { jobs.unavailable = true; }
        const row = jobRow(job, status.status === 'ok' ? status.value : null, {
          dir, cache: idx, questionIds: [], reportPresent: report?.present ?? false,
          reportAt: report?.mtimeMs, reportStamp: report?.stamp,
        });
        const state = row.state && /^\w+$/.test(row.state) ? row.state : null;
        if (!state || (status.status !== 'ok' && status.status !== 'missing')) jobs.unavailable = true;
        const active = ['working', 'queued', 'waiting_orchestrator'].includes(state ?? '');
        const reportAt = row.report_mtime ?? -Infinity;
        if (!active && (!row.report_unread || job.parent_job || job.scout_only || reportAt < cutoff)) return;
        const text = `${id} ${row.role ? quoted(row.role) : 'unavailable'} ${state ?? 'unavailable'}` +
          `${row.report_unread ? ' (unread report)' : ''} — report: ${quoted(join(dir, jobFiles.report))}`;
        const group = !active ? 2 : job.parent_job ? 1 : 0; // hud_read lists active parents, not their children.
        candidates.push({ group, at: active ? Date.parse(job.created_at) || 0 : reportAt, text });
      });
    } catch { incomplete(); }
  }
  jobs.rows = candidates.sort((a, b) => a.group - b.group || b.at - a.at).map(c => c.text);
  return [...render('Jobs: active or unread', jobs), ...render('Open questions', questions), ...render('Pending worker permissions', permissions)];
}

function flowLists(home: string, root: string) {
  const flows = list(), holds = list(), diagnostics = list(), objectives = list(), ids = new Set<string>();
  observe(objectives, () => {
    const control = readControl(home);
    if (control === undefined) return;
    if (typeof control?.root !== 'string' || !Array.isArray(control.objectives)) throw Error('unreadable unattended control');
    if (control.root !== root || !control.enabled) return;
    for (const id of control.objectives) ids.add(id);
    observe(diagnostics, () => {
      for (const d of readUnattendedDiagnostics(home)) {
        diagnostics.rows.push(`${quoted(d.ticket ?? d.objective ?? 'service')} — ${quoted(d.reason.slice(0, 200))}`);
      }
    });
  });
  observe(flows, () => {
    const pass = workflowHeaders(home);
    for (const file of pass.files.sort()) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      const kind = isTicketQueueId(id) ? 'ticket-queue' : isComposedId(id) ? 'workflow' : isBatchId(id) ? 'batch' : isFlowId(id) ? 'land' : null;
      if (!kind) continue;
      observe(flows, () => {
        const run = pass.header<TicketQueue | ComposedRun | Batch | LandFlow>(file);
        if (run?.flow !== id || typeof run.state !== 'string') throw Error('unreadable flow header');
        if (kind === 'land' || 'wt' in run) {
          if (!('wt' in run) || typeof run.wt?.main_root !== 'string') throw Error('unreadable land header');
          if ((run.workflow?.project_root ?? run.wt.main_root) === root && activeLand(run)) {
            flows.rows.push(`${id} land ${run.state} — step: ${quoted(run.step.split(':', 1)[0])}`);
          }
          return;
        }
        const project = run.project_root ?? ('root' in run ? run.root : run.cwd);
        if (typeof project !== 'string') throw Error('unreadable flow project');
        if (project !== root) return;
        if ('tickets' in run && run.unattended) {
          if (isOpenTicketRun(run)) ids.add(run.unattended.objective);
          observe(holds, () => {
            for (const hold of openHoldsInRun(run, root)) {
              holds.rows.push(`${hold.unverified ? 'unverified' : 'open'}: ${id} ${quoted(hold.objective)}${hold.ticket ? ` ${quoted(hold.ticket)}` : ''} — ${quoted(hold.reason.slice(0, 200))}`);
            }
          });
        }
        if (run.state !== 'working' && run.state !== 'paused') return;
        const steps = Object.keys(run.steps ?? {}).sort();
        const step = run.handback?.step ?? steps.find(k => ['running', 'asking'].includes(run.steps![k].state)) ??
          steps.find(k => run.steps![k].state === 'ready') ?? (kind === 'ticket-queue' ? 'tickets' : kind === 'batch' ? 'items' : null);
        flows.rows.push(`${id} ${kind} ${run.state} — step: ${step ? quoted(step) : 'unavailable'}` +
          ('tickets' in run ? `; todo: ${run.todo?.length ?? 0}` : ''));
      });
    }
  });
  if (flows.unavailable) holds.unavailable = objectives.unavailable = true;
  if (objectives.unavailable && !diagnostics.rows.length) diagnostics.unavailable = true;
  objectives.rows = [...ids].sort().map(quoted);
  return [...render('Active flows', flows), ...render('Unattended Objectives', objectives),
    ...render('Unattended holds', holds), ...render('Unattended diagnostics', diagnostics)];
}

export async function handoffArtifact(path: string) {
  const cwd = process.cwd();
  const checkout = await readGitCheckoutRoot(cwd).catch(() => { throw new CliError('handoff: run inside a Git checkout'); });
  const raw = isAbsolute(path) ? path : `${cwd}${sep}${path}`;
  const file = resolve(raw), dir = dirname(file), rel = relative(join(checkout, 'tmp/handoff'), file);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new CliError('handoff: file must be under tmp/handoff/');
  const checkDir = () => { if (realpathSync.native(dir) !== dir) throw new CliError('handoff: symlinked directories are not allowed'); };
  let body: string, original: ReturnType<typeof readFileBounded>;
  try {
    checkDir();
    if (realpathSync.native(raw) !== file) throw new CliError('handoff: symlinks are not allowed');
    original = readFileBounded(file, LIMIT);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('handoff: expected an existing regular file, not a symlink');
  }
  if (original.truncated) throw new CliError('handoff: file exceeds 32 KiB');
  try { body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes); }
  catch { throw new CliError('handoff: file must be UTF-8'); }
  const stamp = [...body.matchAll(STAMP)];
  const stamped = stamp.length === 1 && body.endsWith(stamp[0][0]) && stamp[0][0].split(/\r?\n/)[2] === `- repo_root: ${quoted(checkout)}`;
  return { checkout, file, checkDir, original, body, stamped };
}

export async function handoffCommand(args: readonly string[], io: HudIO): Promise<number> {
  if (args.length === 1 && args[0] === '--help') { await io.stdout(`${usage}\n`); return 0; }
  if (args[0] === '_switch' && args.length === 3) {
    const { custody } = await import('./handoff-switch.js');
    return custody(args[1]!, args[2]!, io.env);
  }
  if (args.length !== 2 || !['stamp', 'switch', 'ack'].includes(args[0]!) || !args[1]) throw new CliError(usage);
  const { checkout, file, checkDir, original, body: text, stamped } = await handoffArtifact(args[1]);
  if (args[0] !== 'stamp') {
    if (!stamped) throw new CliError('handoff: run hud handoff stamp first');
    const { switchOrAck } = await import('./handoff-switch.js');
    return switchOrAck(args[0] === 'ack', file, io);
  }
  const body = text.replace(STAMP, '');
  const git = await readGitPorcelain(checkout, 'normal').catch(() => null);
  const status = git === null ? null : parseGitStatusPorcelainV2(git);
  const root = sharedRoot(checkout), home = getHudHome(io.env);
  const lines = [`## HUD runtime (stamped ${new Date().toISOString()})`, '', `- repo_root: ${quoted(checkout)}`,
    `- branch: ${status?.detached ? '(detached)' : status?.branch ? quoted(status.branch) : 'unavailable'}`,
    `- HEAD: ${status?.oid ?? 'unavailable'}`,
    `- dirty tracked: ${git === null ? 'unavailable' : (git.match(/^[12u] /gm)?.length ?? 0)}`,
    `- untracked: ${status?.untracked ?? 'unavailable'}`,
    ...flowLists(home, root), ...jobLists(home, root), '', END, ''];
  const output = body + (!body || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n') + lines.join('\n');
  if (Buffer.byteLength(output) > LIMIT) throw new CliError('handoff: stamped file would exceed 32 KiB');
  checkDir();
  writePrivateFile(file, output, { fsync: true, mkdir: false, dotPrefix: true, beforeRename: () => {
    checkDir();
    const st = lstatSync(file), prior = original.stat;
    if (!st.isFile() || st.dev !== prior.dev || st.ino !== prior.ino || st.size !== prior.size || st.ctimeMs !== prior.ctimeMs) {
      throw new CliError('handoff: file changed while stamping');
    }
  } });
  await io.stdout(`Stamped ${quoted(file)}\n`);
  return 0;
}
