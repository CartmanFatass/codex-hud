/** Dispatch integration and the public roster projection. */
import { HarnessSwitchError } from '../../roles/harness-switches.js';
import { currentPreset, readExhausted, roleRegistry, plan, piSwitches, type Role } from '../../roles/roster.js';
import { defaultImpRoute, pickEvenPreset } from '../imp-routing.js';
import type { Job, JobRoute } from '../job-contracts.js';
import { hudHome, bundled } from '../store/job-store.js';
import type { Args } from './context.js';

export function registry(cwd: string) {
  return roleRegistry(hudHome, cwd, process.env, undefined, undefined, bundled);
}

// An in-place land retry uses its original worktree but still belongs to the registered main project's roster.
export const roleCwd = (job: Job) => job.worktree?.main_root ?? (job.land_turn ? job.project_root : undefined) ?? job.cwd;
export const piOptionKeys = [...piSwitches, 'pi_args'] as const;
export const placementOverrides = ['preset', 'on', 'model', 'thinking'] as const;
export const replayOptions = ['mode', 'on', 'model', 'thinking', 'isolation', 'idle_grace_s', 'kind', 'context_files', 'prewalk', ...piOptionKeys] as const;

type Registry = ReturnType<typeof registry>;

/** Keep a job's failover in pool order, without trying a preset twice if its places share quota or the pool wraps. */
export function evenPlanner(found: Registry, chain: Role, args: Args, routing: ReturnType<Registry['routing']>,
  role: 'imp' | 'sonic', pool: readonly string[]) {
  const known = new Set(chain.presets?.map(p => p.name));
  const tried = new Set<string>();
  const mode = role === 'sonic' ? 'headless' : args.mode === 'headless' ? 'headless' : 'tab';
  const seed = { ...defaultImpRoute('Next preset in even pool', mode), placement: 'even' as const };
  return async (previous?: JobRoute, reason?: string) => {
    if (previous?.preset) tried.add(previous.preset);
    const now = Date.now();
    const current = { ...routing, exhausted: readExhausted(hudHome, now) };
    const planFor = (route: JobRoute) => plan({ registry: found, role: chain, now, context: current }, { args, route });
    const { preset, skipped } = await pickEvenPreset(hudHome, role, known, pool,
      name => planFor({ ...seed, preset: name }).candidates.length > 0, previous?.preset ?? undefined, tried);
    if (!preset && previous) return undefined;
    const fallback = [previous?.fallback, previous?.preset && reason && `Skipped preset ${previous.preset}: ${reason}`,
      !preset && `Even pool ${skipped.length ? 'unavailable' : 'empty'}; using active preset`,
      skipped.length && `Skipped unavailable presets: ${skipped.join(', ')}`].filter(Boolean).join('; ');
    return planFor({ ...seed, preset: preset ?? currentPreset(chain), ...(fallback && { fallback }) });
  };
}

export function harnessSwitchFailure(error: HarnessSwitchError) {
  return { ok: false, code: error.code, error: error.message, path: error.path };
}

export function compactAssignment(assignment: ReturnType<ReturnType<typeof registry>['assignment']>) {
  const { role, instructions, available, can_continue, runs_on, model, thinking, reason, places,
    preset, preset_missing } = assignment;
  const place = runs_on && {
    harness: runs_on.harness,
    pi_role: runs_on.pi_role,
    agent: runs_on.agent,
    tool: runs_on.tool,
    provider: runs_on.provider,
    kind: runs_on.kind,
    effort: runs_on.effort,
    model: model ?? undefined,
    thinking: thinking ?? undefined,
  };
  return {
    role, available, can_continue, runs_on: place,
    ...(preset ? { preset } : {}),
    ...(preset_missing ? { preset_missing } : {}),
    places: places.map(({ index, state, off_by, until, missing, provider, provider_source }) =>
      ({ index, state, off_by, until, missing, provider, provider_source })),
    ...(instructions && instructions !== role && instructions !== runs_on?.pi_role ? { instructions } : {}),
    ...(reason ? { reason } : {}),
  };
}
