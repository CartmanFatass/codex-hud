/** Compatibility surface for existing role and dispatch consumers. */
import type { Job } from '../mcp/job-contracts.js';
import { jobFiles } from '../mcp/paths.js';
import { join } from 'node:path';
import { readJsonFile as json, writePrivateFile } from '../utils/atomic-fs.js';
import { HarnessSwitchError } from './harness-switches.js';
import { describePlace, isQuotaFailure, markExhausted, placeKey, roleRegistry } from './resolved-place/index.js';
export * from './resolved-place/index.js';

export function recordFailureExhaustion(
  hudHome: string,
  bundled: string,
  dir: string,
  job: Pick<Job, 'role'> & Partial<Pick<Job, 'cwd' | 'place' | 'place_key' | 'model' | 'exhaustion_marked'>>,
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now()
): { marked: boolean; reason: string } {
  const jobFile = join(dir, jobFiles.job);
  let diskJob: Partial<Job> | null = null;
  try {
    diskJob = json(jobFile) as Partial<Job>;
  } catch {
    /* Job may not exist in synthetic calls. */
  }
  if (job.exhaustion_marked || diskJob?.exhaustion_marked || !isQuotaFailure(reason)) {
    return { marked: false, reason };
  }
  const key = job.place_key ?? (job.place ? placeKey(job.place, job.model) : null);
  if (!key) return { marked: false, reason };
  markExhausted(hudHome, key, reason, nowMs);
  const reg = roleRegistry(hudHome, job.cwd ?? process.cwd(), env, undefined, undefined, bundled);
  const roleDef = reg.roles().get(job.role);
  let nextInfo: ReturnType<typeof reg.assignment> | null = null;
  try { if (roleDef) nextInfo = reg.assignment(roleDef, nowMs); }
  catch (error) { if (!(error instanceof HarnessSwitchError)) throw error; }
  const nextPlace = nextInfo?.runs_on ?? null;
  const suffix = nextPlace
    ? `; next dispatch will use ${describePlace(nextPlace, nextInfo?.model ?? null)}`
    : '; no fallback place available';
  const enriched =
    reason.includes('; next dispatch will use ') || reason.includes('; no fallback place available')
      ? reason
      : `${reason.slice(0, Math.max(0, 500 - suffix.length))}${suffix}`;
  if (diskJob) {
    try {
      // The registry work above is slow: another writer (the MCP's `observed_at` stamp, a read) may have updated the receipt since it was read, so write the latest one.
      const latest = json(jobFile) as Partial<Job>;
      if (!latest.exhaustion_marked) writePrivateFile(jobFile, JSON.stringify({ ...latest, exhaustion_marked: true }, null, 2) + '\n', { mkdir: false });
    } catch {
      /* Ignore a transient read or write error. */
    }
  }
  return { marked: true, reason: enriched };
}
