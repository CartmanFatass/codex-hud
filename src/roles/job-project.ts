import { readJsonFile } from '../utils/atomic-fs.js';
import { tryAbstractLock } from '../utils/abstract-lock.js';
import * as fs from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { herdrId } from './herdr-run.js';
import { handoffs, handoffSuccessor } from './handoff-state.js';
import { loadLivePanes, noticeReader, verifiedHandoffPane } from './select-send.js';
import { jobNoticeOrigin } from '../workflows/scope.js';
import { jobCallerPane } from './job-pane.js';
import { localProjectRoots } from './projects.js';
import { JOB_ID_RE, getJobIndexCache } from './job-index-cache.js';
import { jobFiles } from '../mcp/paths.js';
import type { Job } from '../mcp/job-contracts.js';

type JobProject = { cwd?: unknown; project_root?: unknown; worktree?: unknown };
const real = (path: string) => { try { return fs.realpathSync(path); } catch { return resolve(path); } };
const legacyRoot = (path: string) => localProjectRoots(path).mainRoot;
const memoPaths = (read: (path: string) => string) => {
  const paths = new Map<string, string>();
  return (path: string) => paths.get(path) ?? paths.set(path, read(path)).get(path)!;
};
export const projectPaths = () => Object.assign(memoPaths(real), { legacy: memoPaths(legacyRoot) });
export function jobProjectRoot(job: JobProject, legacy = legacyRoot, canonical = real): string | null {
  const tree = job.worktree as Partial<Job['worktree']>;
  const root = [job.project_root, tree?.main_root].find((p): p is string => typeof p === 'string' && !!p);
  return root ? canonical(root) : typeof job.cwd === 'string' && job.cwd ? legacy(job.cwd) : null;
}
export function worksWithin(root: string, job: JobProject, canonical: ReturnType<typeof projectPaths>): boolean {
  const path = jobProjectRoot(job, canonical.legacy, canonical);
  if (!path) return false;
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

/** Older receipts resolve their cwd once per scan per directory. */
export function projectJobFilter(cwd: string, resolveRoot = legacyRoot) {
  const canonical = projectPaths(), legacy = memoPaths(path => canonical(resolveRoot(path))), root = legacy(cwd);
  return (job: JobProject) => jobProjectRoot(job, legacy, canonical) === root;
}

/** Match a package selector within its project. Callers also check that they own the job. */
export function packageJobFilter(cwd: string, label: string, preset?: string) {
  const matches = projectJobFilter(cwd);
  return (job: Job) => job.package === label && (preset === undefined || (job.route?.preset ?? job.preset) === preset) && matches(job);
}

/** Missing/malformed herdr evidence cannot transfer ownership. Never use a workspace-filtered list. */
export async function adoptProjectJobs(home: string, pane: string, cwd: string, jobs: Job[], env: NodeJS.ProcessEnv,
  owesCaller: (dir: string, job: Job) => boolean, cache = getJobIndexCache(home), onAdopt?: (id: string) => void,
  load?: (hasAttention: () => boolean) => Promise<Awaited<ReturnType<typeof loadLivePanes>> | undefined>) {
  const matches = projectJobFilter(cwd), root = join(home, 'jobs');
  const incoming = new Set(handoffs(home).filter(old => handoffSuccessor(home, old)?.paneId === pane));
  const candidates = jobs.filter(job => {
    const old = jobCallerPane(job);
    return JOB_ID_RE.test(job.job) && herdrId(old) && old !== pane && (incoming.has(old) || (!job.ticket_queue && matches(job)));
  });
  if (!candidates.length) return false;
  const live = load ? await load(() => candidates.some(job => {
    if (incoming.has(jobCallerPane(job))) return true;
    try { return owesCaller(join(root, job.job), job); } catch { return false; }
  })) : await loadLivePanes(home, env);
  if (!live?.panes) return false;
  const eligible = noticeReader(home, pane, cwd, env, async () => live);
  const listed = new Set(live.panes.map(p => p.pane_id));
  const orphans = candidates.filter(job => !listed.has(jobCallerPane(job)));
  if (!orphans.length) return false;

  let key: string;
  try { key = fs.realpathSync(root); }
  catch { return false; } // The jobs directory may disappear while herdr is answering.
  // Concurrent MCP and watch scans may both see an orphan. Only the first can transfer it.
  const release = await tryAbstractLock('job-adopt', key).catch(() => undefined);
  if (!release) return false;
  let adopted = false;
  try {
    const transferred = new Set([...incoming].filter(old => verifiedHandoffPane(live, old, handoffSuccessor(home, old)) === pane));
    for (const job of orphans) {
      const dir = join(root, job.job), file = join(dir, jobFiles.job);
      try {
        const res = cache.readJob<Job>(job.job);
        const latest = res.status === 'ok' ? res.value : res.status === 'truncated' ? readJsonFile(file) as Job : null;
        const old = jobCallerPane(job), handoff = transferred.has(old);
        if (latest?.job !== job.job || jobCallerPane(latest) !== old) continue;
        if (!handoff && (!matches(latest) || !owesCaller(dir, latest) || !await eligible(jobNoticeOrigin(home, latest), 'adopt'))) continue;
        const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
        const updated = { ...latest, [latest.caller_pane !== undefined ? 'caller_pane' : 'herdr_pane']: pane,
          ...(handoff && { handoff_from: old }) };
        cache.writeJsonAtomic(file, updated, { indent: 2, mkdir: false });
        if (dirStat) try { fs.utimesSync(dir, dirStat.atime, dirStat.mtime); } catch { /* Best-effort ordering preservation. */ }
        adopted = true;
        onAdopt?.(job.job);
      } catch {
        // Keep scanning if a job disappears or its receipt cannot be updated.
      }
    }
  } finally { await release(); }
  return adopted;
}
