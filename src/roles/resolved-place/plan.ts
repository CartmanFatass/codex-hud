import type { Args } from '../../mcp/dispatch/context.js';
import type { JobRoute, PiOptions } from '../../mcp/job-contracts.js';
import { cliKinds } from '../cli-kinds.js';
import { implicitPiProfile } from '../pi-defaults.js';
import { identityQuotaKey, modelIdentity } from './identity.js';
import { cliIdleGrace, launchRole, makeAttempt, validAttempt, type Attempt, type LaunchRole } from './attempt.js';
import { classifyPool, poolMatchInput } from './pool.js';
import { currentPreset, describePlace, missingCommand, piSwitches, piPlacementRefusal, placeReason, type Role, type RolePlace,
  type ResolvedPlace, type roleRegistry } from './index.js';

const supportsHeadless = (place: RolePlace) => place.harness === 'pi' ||
  (place.harness === 'cli' && !!cliKinds[place.agent!]?.headless);
export const validPiArgs = (args: unknown): args is string[] => Array.isArray(args) && args.length <= 128 &&
  args.every(value => typeof value === 'string' && value.length <= 4096);
const invalid = (error?: string) => ({ ok: false, code: 'invalid_arguments', error } as const);
const matchPlace = (p: RolePlace, target: RolePlace) => p.harness === target.harness &&
  (target.harness !== 'cli' || p.agent === target.agent) &&
  (target.harness !== 'bro' || (p.tool === target.tool && (!target.provider || p.provider === target.provider)));

export function argsForPlace(args: Args, place: RolePlace, retryInput?: Args) {
  if (!retryInput) return args;
  const compatible = { ...args };
  const unused = [...(place.harness === 'pi' ? [] : [...piSwitches, 'pi_args']),
    ...(place.harness === 'cli' ? [] : ['idle_grace_s']),
    ...(place.harness === 'bro' && place.tool === 'jev-flow' ? [] : ['kind'])];
  for (const key of unused) if (retryInput[key] === undefined) delete compatible[key];
  return compatible;
}

function prepare(args: Args, candidate: ResolvedPlace, advisor: boolean, role: Role, index: number, preset: string | null,
  canContinue: boolean, on?: string) {
  const place = { ...candidate.place, model: candidate.model.value ?? undefined,
    thinking: candidate.thinking.value ?? undefined };
  if (args.mode === 'headless') {
    if (!supportsHeadless(place)) return invalid('headless mode requires pi, claude or agy');
    if (place.harness === 'cli' && place.args?.some(value => value === '--' ||
        /^(-[cpri]|--(?:continue|conversation|resume|fork-session|session-id|no-session-persistence|print|prompt|prompt-interactive|input-format|output-format))(?:=|$)/.test(value)))
      return invalid('CLI place args cannot override the headless session lifecycle');
  }
  if (args.idle_grace_s !== undefined) {
    if (!Number.isInteger(args.idle_grace_s) || (args.idle_grace_s as number) < 60 || (args.idle_grace_s as number) > 3600)
      return invalid('idle_grace_s must be an integer from 60 to 3600');
    if (place.harness !== 'cli') return invalid(place.harness === 'pi'
      ? "idle_grace_s is CLI-only; pi tab grace follows the model's cache lifetime"
      : 'idle_grace_s is CLI-only; browser jobs have no idle grace');
  }
  if (args.kind !== undefined) {
    if (place.harness !== 'bro' || place.tool !== 'jev-flow' || (args.kind !== 'image' && args.kind !== 'video')) return invalid();
    place.kind = args.kind;
  } else if (place.harness === 'bro' && place.tool === 'jev-flow' && !place.kind) place.kind = 'image';
  if (place.harness === 'bro' && (args.model !== undefined || args.thinking !== undefined || args.isolation === 'worktree'))
    return invalid(args.isolation === 'worktree' ? 'worktree isolation is local-only' : undefined);
  if (args.thinking !== undefined) {
    if (typeof args.thinking !== 'string' || !args.thinking) return invalid('invalid_arguments: thinking');
    place.thinking = args.thinking;
  }
  const options: PiOptions = {};
  for (const key of piSwitches) {
    const value = args[key];
    if (value !== undefined) {
      if (place.harness !== 'pi' || typeof value !== 'boolean') return invalid();
      options[key] = value;
    } else if (key !== 'skills' && place.harness === 'pi' && place[key] !== undefined) options[key] = place[key];
  }
  if (args.pi_args !== undefined && place.harness !== 'pi') return invalid();
  if (place.harness === 'pi') {
    place.pi_role ??= implicitPiProfile(role.instructions);
    options.split ??= false;
    for (const extras of [place.pi_args, args.pi_args]) {
      if (extras === undefined) continue;
      if (!validPiArgs(extras)) return invalid();
      const refusal = piPlacementRefusal(extras);
      if (refusal) return invalid(refusal);
    }
    const extra = advisor ? [] : (args.pi_args as string[] | undefined) ?? place.pi_args ?? [];
    if (extra.some(value => /^--(?:orchestrator|notify)(?:=|$)/.test(value)))
      return invalid('pi_args cannot override --orchestrator or --notify caller binding');
    if (role.role === 'sonic' && extra.some(value => value === '--' || /^(-c|-r|--(?:continue|resume|fork|session|no-session|session-id|mode|task-dir|dispatch-slot|role-output))(?:=|$)/.test(value)))
      return invalid('pi_args cannot override the one-shot sonic lifecycle');
    if (args.mode === 'headless' && extra.some(value => value === '--' || /^(-c|-r|--(?:no-session|continue|resume|fork|session(?:-id|-dir)?|mode|task-dir|dispatch-slot|role-output|qa-dir|qa-timeout))(?:=|$)/.test(value)))
      return invalid('pi_args cannot override the headless session lifecycle');
    const { skills: _personalSkills, ...launchOptions } = options;
    Object.assign(place, launchOptions, { pi_args: extra, skills: advisor ? undefined : place.skills });
    options.pi_args = extra;
  } else if (advisor) place.args = undefined;
  return makeAttempt(candidate, place, options, role, preset, index, args.thinking !== undefined,
    place.harness === 'cli' ? { agent: place.agent!, can_continue: canContinue,
      idle_grace_s: cliIdleGrace(role, args.idle_grace_s as number | undefined),
      state_trust: candidate.state_trust ?? 'advisory' } : undefined, canContinue, on ? `on:${on}` : undefined);
}

type Registry = ReturnType<typeof roleRegistry>;
type SelectionSnapshot = { registry: Registry; role: Role; now: number; context: ReturnType<Registry['routing']> };
export type Seat = { preset: string; place: RolePlace; placement?: Attempt };
type Diagnostics = Pick<ReturnType<Registry['assignment']>, 'places' | 'reason' | 'exhausted'>;
const diagnostics = ({ places, reason, exhausted }: Diagnostics): Diagnostics => ({ places, reason, exhausted });
type Entry = { prepared: ReturnType<typeof prepare>; route?: JobRoute };
export type LaunchPlan = { candidates: Entry[]; effective: Diagnostics; route?: JobRoute; fallback?: JobRoute; error?: ReturnType<typeof invalid> };
export function plan({ registry, role, now, context }: SelectionSnapshot,
  { args, retryInput, route, land = false, advisor = false, seat }: {
    args: Args; retryInput?: Args; route?: JobRoute; land?: boolean; advisor?: boolean; seat?: Seat;
  }): LaunchPlan {
  if (seat?.placement) {
    const a = seat.placement;
    if (!validAttempt(a, a.role?.role)) return { candidates: [], effective: { places: [], exhausted: [] }, error: invalid('Unsupported council seat placement') };
    const off = a.switch_ids.find(id => context.disabled.has(id)), mark = context.exhausted.get(a.key);
    const missing = missingCommand(a.place, context.has);
    const reason = off ? `${a.label}: off (${off})` : mark ? `${a.key}: exhausted (${mark.reason}; until ${mark.until})`
      : missing ? `${a.label}: missing ${missing} on PATH` : undefined;
    // The council preset pins the place, not the child role's launch options.
    return { effective: { places: [], exhausted: [], reason }, candidates: reason ? [] : [{ prepared: {
      ...a, role: launchRole(role), poolKey: classifyPool(context.policy, a.poolMatchInput) ?? null,
      canContinue: false, cli: a.cli && { ...a.cli, can_continue: false, idle_grace_s: cliIdleGrace(role) },
    } }] };
  }
  const useOverrides = !route || route.source === 'caller';
  const on = useOverrides && typeof args.on === 'string' ? args.on : undefined;
  const template = on === undefined ? undefined : context.table[on];
  const target = template && { ...role.run.find(p => matchPlace(p, template)), ...template };
  const explicitPreset = useOverrides && typeof args.preset === 'string' ? args.preset : undefined;
  const pin = route?.preset;
  const missingPin = typeof pin === 'string' && !role.presets?.some(p => p.name === pin);
  const choice = seat ? { run: [seat.place] } : target ? { run: [target], source: template?.model !== undefined ? context.templateSource(on!) : undefined }
    : explicitPreset !== undefined ? { preset: explicitPreset }
    : pin !== undefined && pin !== currentPreset(role) && !missingPin ? { preset: pin } : undefined;
  const invalidTarget = on !== undefined && (!target ? `unknown harness: ${on}`
    : role.role === 'sonic' && target.harness !== 'pi' ? 'sonic runs headless on pi only'
      : placeReason(target, role.instructions, false).reason);
  const model = useOverrides && typeof args.model === 'string' ? args.model : undefined;
  const standard = registry.selection(role, now, model, context, invalidTarget ? undefined : choice,
    !!retryInput && retryInput.model === undefined);
  if (invalidTarget || missingPin) return { candidates: [], effective: missingPin
    ? { ...diagnostics(standard.effective), reason: `Preset ${pin} is no longer configured` } : diagnostics(standard.effective),
    route, fallback: undefined, error: invalidTarget ? invalid(invalidTarget) : undefined };
  const tierPreset = route && role.routing?.[route.tier]?.preset;
  const tier = !route || route.tier === 'standard' ? standard : tierPreset && role.presets?.some(p => p.name === tierPreset)
    ? registry.selection(role, now, undefined, context, { preset: tierPreset }) : undefined;
  const explicit = args.mode !== undefined;
  const entries = ({ effective, values }: typeof standard, route?: JobRoute) => effective.places.flatMap(candidate => {
    const { place, index, state } = candidate;
    if ((!land && !effective.available) || (state !== 'active' && state !== 'standby') || (land && place.harness === 'bro') ||
      (advisor && place.harness !== 'pi' && !(place.harness === 'cli' && place.agent === 'claude'))) return [];
    const canContinue = !seat && (advisor || (effective.harness === 'bro' ? role.can_continue : effective.can_continue) === true);
    let applied = route, launchArgs = argsForPlace(args, place, retryInput);
    if (route && role.role !== 'sonic') {
      const wantsHeadless = route.mode === 'headless' || !!route.mode_reason;
      const autoHeadless = !explicit && wantsHeadless && canContinue && supportsHeadless(place);
      const mode = args.mode === 'headless' || autoHeadless ? 'headless' : 'tab';
      const { mode_reason: _prior, ...intent } = route;
      applied = { ...intent, mode, ...(!explicit && wantsHeadless && mode === 'tab' ? {
        mode_reason: 'Selected place does not support headless for this role; using a tab',
      } : {}) };
      if (autoHeadless) launchArgs = { ...launchArgs, mode: 'headless' };
    }
    return [{ place, effective, route: applied, prepared: prepare(launchArgs, values[index], advisor, role, index, seat?.preset ?? effective.preset, canContinue, on) }];
  });
  const preferred = tier ? entries(tier, route) : [];
  const modeFallback = role.role !== 'sonic' && route?.tier === 'standard' && !explicit && preferred.some(entry => entry.route?.mode === 'headless');
  const fallback: JobRoute | undefined = route && (route.tier !== 'standard' || modeFallback) ? {
    ...route, tier: 'standard', mode: args.mode === 'headless' ? 'headless' : 'tab', mode_reason: undefined,
    fallback: [route.fallback, modeFallback ? 'Cannot launch headless; using standard in a tab'
      : `${route.tier} tier has no usable place; using standard`].filter(Boolean).join('; '),
  } : undefined;
  const all = fallback ? [...preferred, ...entries(standard, fallback).filter(({ place }) => !modeFallback || supportsHeadless(place))] : preferred;
  const candidates = route || args.mode === 'headless' ? all.filter(entry => !('code' in entry.prepared)) : all;
  return { candidates: candidates.map(({ prepared, route }) => ({ prepared, route })), error: all.map(entry => entry.prepared).find(placement => 'code' in placement),
    effective: diagnostics(candidates[0]?.effective ?? standard.effective), route: candidates[0]?.route ?? fallback ?? route, fallback };
}

/** Upgrade a frozen plan without consulting the current roster or adapting a previous effort. */
export function readFrozenPlan(raw: unknown, chain: LaunchRole & Pick<Role, 'idle_grace_s'>, args: Args): LaunchPlan {
  type OldEntry = { candidate: Diagnostics['places'][number]; effective: Pick<Role, 'preset' | 'can_continue'>;
    prepared: { place: RolePlace; options: PiOptions; version?: never } };
  const saved = raw as LaunchPlan;
  const candidates = saved.candidates.map((entry): Entry => {
    if ('code' in entry.prepared) return entry;
    if (entry.prepared.version !== undefined) return validAttempt(entry.prepared, chain.role) ? entry
      : { prepared: invalid('Unsupported frozen placement') };
    const { candidate, effective, prepared: { options, place: old } } = entry as unknown as OldEntry;
    if (piPlacementRefusal(old.pi_args) || piPlacementRefusal(options.pi_args)) return { prepared: invalid('Legacy frozen placement contains Pi placement flags') };
    const model = candidate.model.value, place = { ...old, model: model ?? undefined, thinking: old.thinking ?? candidate.thinking.value ?? undefined };
    if (place.harness === 'pi') {
      const { skills: _personal, ...switches } = options;
      Object.assign(place, switches, { pi_role: old.pi_role ?? implicitPiProfile(chain.instructions) });
    }
    const identity = modelIdentity(place, model);
    return { route: entry.route, prepared: makeAttempt({ ...candidate, identity, key: identityQuotaKey(identity),
      poolMatchInput: poolMatchInput({ model, place }), poolKey: null, label: describePlace(place, model) }, place, options, chain,
      effective.preset ?? null, candidate.index, args.thinking !== undefined, place.harness === 'cli' ? {
        agent: place.agent!, can_continue: effective.can_continue === true,
        idle_grace_s: cliIdleGrace(chain, args.idle_grace_s as number | undefined), state_trust: candidate.state_trust,
      } : undefined, effective.can_continue === true, effective.preset ?? null) };
  });
  return { ...saved, candidates };
}

/** Capture the caller's model in each configured destination's comparison namespace, before availability or routing. */
export function placementIntent(role: Role | undefined, args: Args, context?: SelectionSnapshot['context']) {
  const { preset, on, model, thinking } = args;
  if (!role || typeof model !== 'string') return [preset, on, model, thinking];
  const template = typeof on === 'string' ? context?.table[on] : undefined;
  const chain = typeof preset === 'string' ? role.presets?.find(p => p.name === preset)?.run : role.run;
  const targets = template ? [template] : chain ?? [];
  const identities = [...new Set(targets.map(place => JSON.stringify(modelIdentity(place, model))))].sort();
  return [preset, on, identities.length ? identities : model, thinking];
}
