import { isDeepStrictEqual } from 'node:util';
import type { Job, PiOptions } from '../../mcp/job-contracts.js';
import { describePlace, type RolePlace } from '../exhausted.js';
import { identityQuotaKey, modelIdentity, quotaKey } from './identity.js';
import { piPlacementRefusal, piSwitches, placeReason, type ResolvedPlace, type Role } from './index.js';
import { poolMatchInput } from './pool.js';

export type LaunchRole = Pick<Role, 'role' | 'instructions' | 'mcp_servers' | 'tab_visible' | 'check_s' | 'stall_s' | 'max_s'>;

export type Attempt = Readonly<{
  version: 1;
  place: RolePlace;
  options: PiOptions;
  cli?: Job['cli'];
  role: LaunchRole;
  identity: ResolvedPlace['identity'];
  key: string;
  switch_ids: string[];
  poolMatchInput: ResolvedPlace['poolMatchInput'];
  poolKey: string | null;
  preset: string | null;
  chain: string | null; // null is the file chain; on: names a one-job template.
  canContinue: boolean;
  index: number;
  label: string;
  modelSource: string | null;
  requestedThinking: ResolvedPlace['thinking'];
  thinkingSource?: Job['thinking_source'];
  thinkingPick?: string;
}>;

export function launchRole({ role, instructions, mcp_servers, tab_visible, check_s, stall_s, max_s }: LaunchRole,
  recordedInstructions = instructions): LaunchRole {
  return { role, instructions: recordedInstructions, mcp_servers, tab_visible, check_s, stall_s, max_s };
}

export const cliIdleGrace = (role: Pick<Role, 'idle_grace_s'>, override?: number) => override ?? role.idle_grace_s ?? 600;

export function makeAttempt(candidate: Pick<ResolvedPlace, 'origin' | 'identity' | 'key' | 'switch_ids' | 'poolMatchInput' | 'poolKey' | 'label' | 'model' | 'thinking'>,
  place: RolePlace, options: PiOptions, definition: LaunchRole, preset: string | null, index: number, explicit: boolean,
  cli: Job['cli'], canContinue: boolean, chain = candidate.origin?.preset ?? null): Attempt {
  return { version: 1, place, options, cli, role: launchRole(definition),
    identity: candidate.identity, key: candidate.key, switch_ids: candidate.switch_ids,
    poolMatchInput: candidate.poolMatchInput, poolKey: candidate.poolKey, preset, chain, canContinue,
    index: candidate.origin?.index ?? index,
    label: candidate.label, modelSource: candidate.model.source,
    requestedThinking: explicit ? { value: place.thinking ?? null, source: 'hud_create' } : candidate.thinking };
}

export function finalizeAttempt(attempt: Attempt, thinking: string | undefined, thinkingSource?: Job['thinking_source'], thinkingPick?: string): Attempt {
  return { ...attempt, place: thinking === attempt.place.thinking ? attempt.place : { ...attempt.place, thinking }, thinkingSource, thinkingPick };
}

/** Compatibility fields are a projection, never an independent source for versioned receipts. */
export function projectAttempt(job: Job, placement: Attempt): Job {
  const { place, options, cli, key, modelSource } = placement;
  const switches = Object.fromEntries(piSwitches.map(name => [name, options[name]]));
  return { ...job, ...switches, pi_args: options.pi_args, placement, place, place_key: key,
    model: place.model ?? null, thinking: place.harness === 'bro' ? undefined : place.thinking ?? null,
    model_source: modelSource, bro: place.harness === 'bro' ? place : undefined, jev: undefined,
    used_place: job.used_place ? placement.label : undefined,
    thinking_source: placement.thinkingSource, thinking_pick: placement.thinkingPick,
    cli: cli && { ...cli, mcp_scope_warning: job.cli?.mcp_scope_warning } };
}

export function legacyPiConflict(job: Pick<Job, 'place' | 'pi_args' | 'placement'>) {
  if (!job.placement && job.place?.harness === 'pi' &&
      (piPlacementRefusal(job.pi_args) || piPlacementRefusal(job.place.pi_args)))
    return 'legacy Pi placement flags in pi_args; start a new job';
}

export function validAttempt(a: Attempt | undefined, role: string): a is Attempt {
  if (a?.version !== 1 || typeof a.role?.role !== 'string' || a.role.role !== role || !a.options || !a.place || typeof a.label !== 'string' ||
      placeReason(a.place, a.role.instructions, false).reason || !a.identity || !Array.isArray(a.switch_ids)) return false;
  const { place, options } = a;
  if (place.harness === 'pi' && (!place.pi_role || !isDeepStrictEqual(place.pi_args, options.pi_args) ||
      piSwitches.some(name => name === 'skills' ? options.skills !== undefined && typeof options.skills !== 'boolean' : place[name] !== options[name]))) return false;
  if (place.harness === 'cli' && a.cli?.agent !== place.agent) return false;
  const identity = modelIdentity(place, place.model ?? null);
  return a.key === identityQuotaKey(identity) && Object.entries(identity).every(([k, v]) => Reflect.get(Object(a.identity), k) === v) &&
    a.poolMatchInput?.model === (place.model ?? '') && a.poolMatchInput?.agent === place.agent && a.poolMatchInput?.site === place.provider;
}

/** Receipt ingress: absence (including reservation only) is not evidence of an attempt. */
export function decodeJobPlacement<T>(raw: T): T;
export function decodeJobPlacement(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const job = raw as Job, reservation = job.reserved_place?.placement;
  if (reservation !== undefined && !validAttempt(reservation, job.role)) return { ...unsupported(job), reserved_place: undefined };
  if (job.placement !== undefined) {
    const a = job.placement;
    if (!validAttempt(a, job.role))
      return unsupported(job);
    return projectAttempt(job, a);
  }
  // Some old receipts carry CLI turn metadata without any recorded launch place.
  const rawPlace = job.place ?? job.bro ?? job.jev;
  if (!rawPlace) return job;
  const harness = !job.place && (job.bro || job.jev) || String(rawPlace.harness) === 'jev' ? 'bro' : rawPlace.harness;
  if (harness !== 'pi' && harness !== 'cli' && harness !== 'bro') return unsupported(job);
  const place: RolePlace = { ...rawPlace, harness,
    model: (job.model !== undefined ? job.model : rawPlace.model) ?? undefined,
    thinking: (job.thinking !== undefined ? job.thinking : rawPlace.thinking) ?? undefined };
  const pi_args = job.pi_args ?? place.pi_args;
  const options = place.harness === 'pi' ? { ...Object.fromEntries(piSwitches.filter(name => name !== 'skills')
    .map(name => [name, job[name] ?? place[name]])), pi_args } : {};
  if ((place.model !== undefined && typeof place.model !== 'string') ||
      (place.thinking !== undefined && typeof place.thinking !== 'string')) return unsupported(job);
  const key = typeof job.place_key === 'string' ? quotaKey(job.place_key) : identityQuotaKey(modelIdentity(place, place.model ?? null));
  return { ...job, ...options, place, place_key: key, model: place.model ?? null,
    thinking: place.harness === 'bro' ? job.thinking : place.thinking ?? null,
    bro: place.harness === 'bro' ? place : job.bro, cli: job.cli };
}

function unsupported(job: Job): Job {
  return { ...job, place: undefined, place_key: undefined, bro: undefined, jev: undefined, cli: undefined,
    model: undefined, thinking: undefined, used_place: undefined, placement_error: 'Unsupported or inconsistent worker placement receipt' };
}
export const receiptLabel = (job: Pick<Job, 'placement' | 'placement_error' | 'place' | 'model'>) => job.placement_error ? undefined
  : job.placement?.label ?? (job.place && describePlace(job.place, job.model));
export const attemptPoolInput = (job: Pick<Job, 'reserved_place' | 'placement' | 'placement_error' | 'model' | 'place'>) => job.reserved_place
  ? job.reserved_place.placement?.poolMatchInput ?? poolMatchInput(job.reserved_place)
  : (!job.placement_error && job.placement?.poolMatchInput) || poolMatchInput(job);
