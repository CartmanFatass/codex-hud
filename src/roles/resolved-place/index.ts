/** Shared role resolution and owner role-file writes, without starting the MCP. */
import { createHash } from 'node:crypto';
import { readJsonFile as json, readDirSafe as entries, readFileBounded, readJsonBounded, writePrivateFile } from '../../utils/atomic-fs.js';
import { sonicLimitKeys, sonicLimits, type SonicLimits } from '../../mcp/sonic-policy.js';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHIPPED_MODELS_CATALOG } from '../../models/catalog.js';
import { cliAgents, type CliAgent } from '../cli-kinds.js';
import {
  BILLING_EXHAUSTED_TTL_MS,
  clearExhausted,
  describePlace,
  isBillingFailure,
  isQuotaFailure,
  markExhausted,
  readExhausted,
  type ExhaustedMark,
  type RolePlace,
} from '../exhausted.js';
import { implicitPiProfile, isPiProfile, piProfileError, piRoleDefaults } from '../pi-defaults.js';
import { registeredProject } from '../projects.js';
import { readModelListCache } from '../model-discovery.js';
import { readHarnessEvidence } from './harness-switches.js';
export { HarnessSwitchError, harnessSwitchFile, piProviderId, readHarnessSwitches, setHarnessDisabled } from './harness-switches.js';
import { identityQuotaKey, modelIdentity, piModelKey, piProviderId, piProviderKey, qualifiedPiProvider, splitPiModel, switchIds } from './identity.js';
import { classifyPool, poolMatchInput } from './pool.js';
import { readPlacementSettings } from '../../settings.js';
export { subscriptionPool } from './pool.js';
export { plan, placementIntent, readFrozenPlan, validPiArgs, type Seat } from './plan.js';
export { projectAttempt, decodeJobPlacement, finalizeAttempt, legacyPiConflict, attemptPoolInput, receiptLabel, launchRole, cliIdleGrace,
  type Attempt, type LaunchRole } from './attempt.js';
export { classifyPool } from './pool.js';
export { piModelKey, piProviderKey, piProviderSwitch, qualifiedPiProvider, splitPiModel, switchIds, placeSwitch, placeKey, quotaKey } from './identity.js';

export {
  BILLING_EXHAUSTED_TTL_MS,
  clearExhausted,
  describePlace,
  isBillingFailure,
  isQuotaFailure,
  markExhausted,
  readExhausted,
  type ExhaustedMark,
  type RolePlace,
};

export interface RolePreset {
  name: string;
  run: RolePlace[];
}
/** Compare normalized places as data: object key order is irrelevant, place order is not. */
export function currentPreset(role: Pick<Role, 'run' | 'presets' | 'preset'>): string | null {
  if (role.preset !== undefined) return role.preset;
  if (!role.run.length) return null;
  return role.presets?.find((p) => isDeepStrictEqual(p.run, role.run))?.name ?? null;
}
export const validPresetName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(value);
export type RouteTier = 'light' | 'standard' | 'hard';
export type RouteMode = 'headless' | 'tab';
export type RoleRouting = Partial<Record<RouteTier, { preset?: string; use: string }>> & {
  modes: Record<RouteMode, string>;
};
export const routeTiers = ['light', 'standard', 'hard'] as const;
export const routeModes = ['headless', 'tab'] as const;

export type RolePool = { dir: string; max: number };
export const POOL_ENTRY_LIMIT = 64;
export const poolEntryName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 3 && value.endsWith('.md') && value !== 'README.md' &&
  !/[\\/\x00-\x1f\x7f\u2028\u2029]/u.test(value) && Buffer.byteLength(value) <= 255;

export interface Role extends Partial<SonicLimits> {
  role: string;
  /** Defined only for shipped optional roles, independently of the winning definition. */
  optionalEnabled?: boolean;
  instructions?: string;
  members?: string[];
  synthesizer?: string;
  mcp_servers?: string[];
  harness?: RolePlace['harness'];
  run: RolePlace[];
  presets?: RolePreset[];
  preset?: string | null;
  preset_missing?: string;
  pi_role?: string;
  split?: boolean;
  can_continue?: boolean;
  tab_visible?: boolean;
  skills?: string[];
  model?: string;
  thinking?: string;
  thinking_choices?: Record<string, string>;
  pool?: RolePool;
  prewalk?: 'on' | 'off';
  routing?: RoleRouting;
  tool?: 'jev-ask' | 'jev-aistudio' | 'jev-flow';
  provider?: 'chatgpt' | 'gemini';
  effort?: string;
  kind?: 'image' | 'video';
  agent?: CliAgent;
  idle_grace_s?: number;
  resume_s?: number;
  args?: string[];
  source_file: string;
}
export interface InvalidRole {
  path: string;
  reason: string;
}
export interface HarnessDefault {
  harness: 'pi' | 'bro' | 'cli';
  agent?: CliAgent;
  state_trust?: 'turn' | 'advisory';
  model?: string;
  thinking?: string;
  pi_args?: string[];
  tool?: 'jev-ask' | 'jev-aistudio' | 'jev-flow';
  provider?: 'chatgpt' | 'gemini';
  effort?: string;
  kind?: 'image' | 'video';
}
export const piSwitches = ['lens', 'mcp', 'tps', 'ui_ext', 'skills', 'split'] as const;
function lookupExecutable(command: string, env: NodeJS.ProcessEnv): { path: string; real: string } | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    const path = resolve(dir, command);
    try {
      fs.accessSync(path, fs.constants.X_OK);
      return { path, real: fs.realpathSync(path) };
    } catch {
      /* Try the next PATH entry. */
    }
  }
  return null;
}
export function executable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return lookupExecutable(command, env)?.real ?? null;
}
/** The executable as found on PATH, without replacing its symlink name. */
export function executablePath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return lookupExecutable(command, env)?.path ?? null;
}
function normalizeHarness(value: unknown): unknown {
  return value === 'jev' ? 'bro' : value;
}
function badStrings(value: unknown): boolean {
  return value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'));
}
const piPlacementFlag = /^--(models?|thinking|provider)(?:=|$)/i;
export function piPlacementRefusal(args: unknown): string | undefined {
  if (!Array.isArray(args)) return;
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    const flag = piPlacementFlag.exec(arg)?.[1]?.toLowerCase();
    if (flag) return `--${flag} is not supported in pi_args; write ${flag === 'thinking' ? 'the thinking field' : 'model: "<provider>/<model>"'}`;
  }
}

function badPi(place: Partial<RolePlace>, requireSplit: boolean): boolean {
  if (requireSplit ? typeof place.split !== 'boolean' : place.split !== undefined && typeof place.split !== 'boolean')
    return true;
  for (const flag of ['lens', 'mcp', 'tps', 'ui_ext'] as const)
    if (place[flag] !== undefined && typeof place[flag] !== 'boolean') return true;
  if (badStrings(place.pi_args)) return true;
  return false;
}
function badCli(place: Partial<RolePlace>): boolean {
  if (typeof place.agent !== 'string' || !(cliAgents as readonly string[]).includes(place.agent)) return true;
  if (badStrings(place.args)) return true;
  return false;
}
function badBro(place: Partial<RolePlace>): boolean {
  return (
    !['jev-ask', 'jev-aistudio', 'jev-flow'].includes(place.tool ?? '') ||
    (place.tool === 'jev-ask' && !['chatgpt', 'gemini'].includes(place.provider ?? '')) ||
    (place.tool === 'jev-flow' && place.kind !== undefined && !['image', 'video'].includes(place.kind))
  );
}
/** A short token only. Anything longer or odd is file content and stays out of the reason. */
function harnessToken(value: unknown): string {
  if (typeof value === 'string' && value.length <= 32 && /^[A-Za-z0-9_.:-]+$/.test(value)) return value;
  return typeof value === 'string' ? 'invalid' : typeof value;
}
function skillsOf(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { skills?: unknown }).skills
    : undefined;
}
function badSkills(value: unknown): boolean {
  const skills = skillsOf(value);
  return (
    skills !== undefined &&
    (!Array.isArray(skills) || skills.some((item) => typeof item !== 'string' || item.length === 0))
  );
}
export function placeReason(
  value: unknown,
  instructions: unknown,
  requireSplit: boolean
): { reason: string | null; harness?: RolePlace['harness']; familyHint?: RolePlace['harness']; placementFlag?: true } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { reason: 'bad run places' };
  const place = value as Partial<RolePlace>;
  const harness = normalizeHarness(place.harness);
  if (harness !== 'pi' && harness !== 'bro' && harness !== 'cli')
    return { reason: `unknown harness ${harnessToken(place.harness)}` };
  if (harness === 'pi') {
    const refusal = piPlacementRefusal(place.pi_args);
    if (refusal) return { reason: refusal, familyHint: harness, placementFlag: true };
    const profile = place.pi_role === undefined ? implicitPiProfile(instructions) : place.pi_role;
    if (profile === undefined || typeof profile !== 'string' || !profile.trim() || badPi(place, requireSplit) || badSkills(value))
      return { reason: 'bad pi fields', familyHint: harness };
    if (!isPiProfile(profile)) return { reason: piProfileError, familyHint: harness };
  }
  if (harness === 'cli' && (badCli(place) || skillsOf(value) !== undefined)) return { reason: 'bad cli fields', familyHint: harness };
  if (harness === 'bro' && (badBro(place) || skillsOf(value) !== undefined)) return { reason: 'bad bro fields', familyHint: harness };
  if (
    ['model', 'thinking', 'effort'].some(
      (key) => place[key as keyof RolePlace] !== undefined && typeof place[key as keyof RolePlace] !== 'string'
    )
  )
    return { reason: 'bad model/thinking/effort', familyHint: harness };
  return { reason: null, harness };
}
const localPlace = (harness?: RolePlace['harness']) => harness === 'pi' || harness === 'cli';
const continuable = (run: RolePlace[], value: unknown) => Boolean(value) && (!run.length || run.some(p => localPlace(p.harness)));

type CheckSlot = (item: unknown, instructions: unknown, single: boolean, index: number, preset?: string) => ReturnType<typeof placeReason>;
function runReason(run: unknown, instructions: unknown, canContinue: unknown, project: boolean,
  check: CheckSlot, preset?: string): string | null {
  if (!Array.isArray(run) || run.length === 0) return 'bad run places';
  let needsContinue = false;
  for (const [index, item] of run.entries()) {
    const checked = check(item, instructions, false, index, preset);
    if (checked.reason) {
      if (project && !checked.placementFlag) return checked.reason;
    } else if (localPlace(checked.harness)) needsContinue = true;
  }
  return needsContinue && typeof canContinue !== 'boolean' ? 'missing can_continue' : null;
}
function validRouting(value: unknown): boolean {
  const object = (item: unknown): Record<string, unknown> | undefined =>
    item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
  const use = (item: unknown) => typeof item === 'string' && item.length <= 1000 && !!item.trim() && !/[\r\n\u2028\u2029]/u.test(item);
  const block = object(value);
  const modes = object(block?.modes);
  return !!block && !!modes && Object.keys(modes).length === routeModes.length && routeModes.every(mode => use(modes[mode])) &&
    Object.entries(block).every(([key, value]) => {
      if (key === 'modes') return true;
      const tier = object(value);
      return (routeTiers as readonly string[]).includes(key) && !!tier && use(tier.use) &&
        (key === 'standard' ? tier.preset === undefined : validPresetName(tier.preset));
    });
}
function validPool(value: unknown): value is RolePool {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { dir, max } = value as Partial<RolePool>;
  return typeof dir === 'string' && isAbsolute(dir) && !dir.includes('\0') &&
    typeof max === 'number' && Number.isInteger(max) && max >= 1 && max <= POOL_ENTRY_LIMIT;
}
function roleReason(value: unknown, project = false, check: CheckSlot = placeReason): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unparseable JSON';
  const raw = value as Record<string, unknown>;
  if (typeof raw.role !== 'string' || !raw.role.trim()) return 'missing role';
  if (raw.instructions !== undefined && (typeof raw.instructions !== 'string' || !raw.instructions.trim()))
    return 'bad instructions';
  if (raw.idle_grace_s !== undefined && (!Number.isInteger(raw.idle_grace_s) || (raw.idle_grace_s as number) < 0))
    return 'bad cli fields';
  if (raw.resume_s !== undefined && (!Number.isSafeInteger(raw.resume_s) || (raw.resume_s as number) < 0))
    return 'bad resume_s';
  for (const key of sonicLimitKeys) {
    const seconds = raw[key];
    if (seconds !== undefined && (raw.role !== 'sonic' || typeof seconds !== 'number' ||
        !Number.isInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000)))
      return `bad sonic ${key}`;
  }
  if (raw.can_continue !== undefined && typeof raw.can_continue !== 'boolean') return 'bad can_continue';
  if (raw.tab_visible !== undefined && typeof raw.tab_visible !== 'boolean') return 'bad tab_visible';
  const servers = raw.mcp_servers;
  if (servers !== undefined && (!Array.isArray(servers) || servers.some((name) =>
    typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/.test(name)))) return 'bad mcp_servers';
  const choices = raw.thinking_choices;
  if (choices !== undefined && (!choices || typeof choices !== 'object' || Array.isArray(choices) ||
    Object.keys(choices).length === 0 || Object.entries(choices).some(([level, purpose]) =>
      !['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(level) ||
      typeof purpose !== 'string' || !purpose.trim() || /[\r\n\u2028\u2029]/u.test(purpose))))
    return 'bad thinking_choices';
  if (raw.routing !== undefined && !validRouting(raw.routing)) return 'bad routing';
  if (raw.pool !== undefined && !validPool(raw.pool)) return 'bad pool';
  if (raw.prewalk !== undefined && raw.prewalk !== 'on' && raw.prewalk !== 'off') return 'bad prewalk';
  if (raw.active_preset !== undefined && raw.active_preset !== null && !validPresetName(raw.active_preset))
    return 'bad active_preset';
  const hidden = raw.hidden_presets;
  if (hidden !== undefined && (!Array.isArray(hidden) || !hidden.every(validPresetName) || new Set(hidden).size !== hidden.length))
    return 'bad hidden_presets';
  const instructions = raw.instructions ?? (raw.run === undefined && raw.role !== 'council'
    ? raw.harness === 'pi' && isPiProfile(raw.pi_role) ? raw.pi_role : raw.harness === 'cli' ? 'implementer' : undefined
    : undefined);
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets)) return 'bad presets';
    const names = new Set<string>();
    for (const preset of raw.presets) {
      if (!preset || typeof preset !== 'object' || Array.isArray(preset) ||
          !validPresetName(preset.name)) return 'bad preset name';
      if (names.has(preset.name)) return `duplicate preset ${preset.name}`;
      names.add(preset.name);
      if (raw.role === 'council' && preset.name === 'main') return 'main is reserved for the main session';
      const reason = runReason(preset.run, instructions, raw.role === 'council' ? false : raw.can_continue, project, check, preset.name);
      if (reason) return `preset ${preset.name}: ${reason}`;
    }
  }
  if (raw.role === 'council') {
    if (!Array.isArray(raw.members) || raw.members.length < 2 || raw.members.length > 5 || !raw.members.every(validPresetName))
      return 'council requires 2–5 member preset names';
    if (raw.synthesizer !== undefined && !validPresetName(raw.synthesizer)) return 'bad council synthesizer';
    return raw.run === undefined ? null : runReason(raw.run, raw.instructions, false, project, check);
  }
  if (raw.run !== undefined) return runReason(raw.run, raw.instructions, raw.can_continue, project, check);
  const checked = check(value, raw.instructions, true, 0);
  if (checked.reason) return project && !checked.placementFlag ? checked.reason : null;
  if ((checked.harness === 'pi' || checked.harness === 'cli') && typeof raw.can_continue !== 'boolean')
    return checked.harness === 'pi' ? 'bad pi fields' : 'bad cli fields';
  return null;
}
function projectFileReason(value: unknown, check?: CheckSlot): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unparseable JSON';
  const raw = value as Record<string, unknown>;
  if (typeof raw.role !== 'string' || !raw.role.trim()) return 'missing role';
  if (raw.role === 'council') return 'council is only configured by the owner';
  if (raw.pool !== undefined) return 'pool is only allowed in owner role files';
  if (raw.prewalk !== undefined) return 'prewalk is only allowed in owner role files';
  if (raw.run === undefined && normalizeHarness(raw.harness) !== 'pi')
    return 'project roles are pi only in single-place format';
  // Setup still rejects proposals with malformed places. On read the slot is
  // refused in its defining layer; project capability restrictions are file-level.
  const reason = roleReason(value, check === undefined, check);
  if (reason) return reason;
  const runs = [raw.run as unknown[] | undefined, ...((raw.presets ?? []) as RolePreset[]).map((p) => p.run)];
  for (const run of runs) {
    for (const item of run ?? []) {
      const place = asRecord(item), harness = normalizeHarness(place.harness);
      if (harness === 'bro') return 'project roles are pi or CLI only';
      if (harness === 'cli' && Object.keys(place).some((key) => !['harness', 'agent', 'model', 'thinking'].includes(key)))
        return 'project CLI places take agent, model and thinking only';
    }
  }
  return null;
}
function normalizePlace(raw: Partial<RolePlace>, instructions: string | undefined): RolePlace {
  const harness = normalizeHarness(raw.harness) as 'pi' | 'bro' | 'cli';
  const place: RolePlace = { harness };
  if (raw.model !== undefined) place.model = raw.model;
  if (raw.thinking !== undefined) place.thinking = raw.thinking;
  if (harness === 'pi') {
    place.pi_role = raw.pi_role ?? implicitPiProfile(instructions);
    place.split = raw.split ?? false;
    for (const flag of ['lens', 'mcp', 'tps', 'ui_ext'] as const)
      if (raw[flag] !== undefined) place[flag] = raw[flag];
    if (raw.skills !== undefined) place.skills = [...raw.skills];
    if (raw.pi_args !== undefined) place.pi_args = [...raw.pi_args];
  } else if (harness === 'cli') {
    place.agent = raw.agent;
    if (raw.args !== undefined) place.args = [...raw.args];
  } else {
    place.tool = raw.tool;
    if (raw.provider !== undefined) place.provider = raw.provider;
    if (raw.effort !== undefined) place.effort = raw.effort;
    if (raw.tool === 'jev-flow') place.kind = raw.kind ?? 'image';
  }
  return place;
}
type ProjectPiTuning = Pick<RolePlace, 'pi_role' | 'model' | 'thinking' | 'split' | 'skills'> & { can_continue?: boolean };
const setupPiFields = (role?: Role) => {
  if (role?.harness !== 'pi') return;
  const pi = role.run.find(place => place.harness === 'pi');
  if (pi) return { ...pi, split: pi.split ?? false, can_continue: role.can_continue ?? false };
};
/** Setup owns the plan and the project file; this codec owns the role/place document. */
export function encodeProjectPlanPlaces(name: string, base: Role | undefined, tuning?: ProjectPiTuning, run?: unknown[], prior?: Role) {
  const pi = tuning && setupPiFields(base);
  if (tuning && !pi) return { reason: 'from' } as const;
  const { can_continue = base?.can_continue ?? false, ...fields } = { ...pi, ...tuning };
  const body = run ? { role: name, instructions: base?.instructions, can_continue,
    run: run.map(place => {
      const record = asRecord(place);
      return record.harness === 'pi' ? { ...fields, ...record } : place;
    }) }
    : { role: name, ...fields, can_continue };
  const reason = projectFileReason(body);
  return reason ? { reason } as const : { text: JSON.stringify(body, null, 2) + '\n',
    differs: !!run || !isDeepStrictEqual({ ...fields, can_continue }, setupPiFields(prior)) };
}
export type RefusedPlace = InvalidRole & { index: number; preset?: string };
export class RefusedRoleEdit extends Error {
  constructor(readonly refused: RefusedPlace[]) {
    super(refused.map(({ index, reason, path }) => `Place ${index + 1} refused: ${reason} · ${path}`).join('; '));
  }
}
type LayerKind = 'bundled' | 'owner' | 'project';
export type PlaceOrigin = Readonly<{ role: string; layerKind: LayerKind; sourceFile: string; preset: string | null; index: number; slotId: string }>;
type RefusedSlot = Readonly<{ kind: 'refused'; origin: PlaceOrigin; diagnostic: string; familyHint?: RolePlace['harness'] }>;
type DefinitionSlot = RefusedSlot | Readonly<{ kind: 'place'; origin: PlaceOrigin; place: RolePlace }>;
function normalizeRole(parsed: Record<string, unknown>, path: string, chain: (preset?: string) => RolePlace[]): Role {
  const rawInstructions = typeof parsed.instructions === 'string' ? parsed.instructions.trim() : undefined;
  const council = parsed.role === 'council';
  const presets = ((parsed.presets ?? []) as RolePreset[]).map(({ name }) => ({ name, run: chain(name) }));
  const run = chain();
  const primary = run[0], piRole = primary?.pi_role ?? (!council && !Array.isArray(parsed.run) &&
    parsed.harness === 'pi' && isPiProfile(parsed.pi_role) ? parsed.pi_role : undefined);
  const instructions = rawInstructions ?? (!Array.isArray(parsed.run)
    ? piRole === 'architect' ? 'oracle' : piRole ?? (primary?.harness === 'cli' ? 'implementer' : undefined)
    : undefined);
  const can_continue = continuable(run, parsed.can_continue);
  const idle_grace_s = typeof parsed.idle_grace_s === 'number' ? parsed.idle_grace_s : undefined;
  return {
    role: String(parsed.role),
    ...(instructions !== undefined ? { instructions } : {}),
    ...primaryFields(council ? undefined : primary),
    run,
    ...(council ? { members: parsed.members as string[], instructions: rawInstructions ?? 'oracle', synthesizer: String(parsed.synthesizer ?? 'pro') } : {}),
    ...(parsed.mcp_servers === undefined ? {} : { mcp_servers: parsed.mcp_servers as string[] }),
    ...(parsed.thinking_choices === undefined ? {} : { thinking_choices: parsed.thinking_choices as Record<string, string> }),
    ...(parsed.routing === undefined ? {} : { routing: parsed.routing as RoleRouting }),
    ...(validPool(parsed.pool) ? { pool: { dir: parsed.pool.dir, max: parsed.pool.max } } : {}),
    ...(parsed.prewalk === 'on' || parsed.prewalk === 'off' ? { prewalk: parsed.prewalk } : {}),
    presets,
    can_continue,
    ...(typeof parsed.tab_visible === 'boolean' ? { tab_visible: parsed.tab_visible } : {}),
    ...(idle_grace_s !== undefined ? { idle_grace_s } : {}),
    ...(typeof parsed.resume_s === 'number' ? { resume_s: parsed.resume_s } : {}),
    ...(parsed.role === 'sonic' ? sonicLimits(parsed as Partial<SonicLimits>) : {}),
    source_file: path,
  };
}
function primaryFields(primary: RolePlace | undefined) {
  if (!primary) return {};
  return {
    harness: primary.harness,
    ...(primary.pi_role !== undefined ? { pi_role: primary.pi_role } : {}),
    ...(primary.split !== undefined ? { split: primary.split } : {}),
    ...(primary.skills !== undefined ? { skills: primary.skills } : {}),
    ...(primary.model !== undefined ? { model: primary.model } : {}),
    ...(primary.thinking !== undefined ? { thinking: primary.thinking } : {}),
    ...(primary.tool !== undefined ? { tool: primary.tool } : {}),
    ...(primary.provider !== undefined ? { provider: primary.provider } : {}),
    ...(primary.effort !== undefined ? { effort: primary.effort } : {}),
    ...(primary.kind !== undefined ? { kind: primary.kind } : {}),
    ...(primary.agent !== undefined ? { agent: primary.agent } : {}),
    ...(primary.args !== undefined ? { args: primary.args } : {}),
  };
}

type RawPreset = RolePreset & Record<string, unknown>;
type RoleLayer = {
  file: Role;
  raw: Record<string, unknown> & { active_preset?: string | null; hidden_presets?: string[]; presets?: RawPreset[] };
};
function mergePresets(layers: RoleLayer[]) {
  const presets = new Map<string, { preset: RolePreset; path: string; raw: RawPreset }>();
  for (const { file, raw } of layers) {
    for (const name of raw.hidden_presets ?? []) presets.delete(name);
    for (const [i, preset] of (file.presets ?? []).entries())
      presets.set(preset.name, { preset, path: file.source_file, raw: raw.presets![i]! });
  }
  return presets;
}
type ChainChoice = { preset: string | null } | { run: RolePlace[]; source?: string };
export type DraftField = 'model' | 'thinking' | 'kind' | 'effort';
type TargetOffer = { target: string; offer: string };
export type SlotIntent = ({ index: number } | TargetOffer) & { fields?: Partial<Record<DraftField, string | null>> };
export type ChainIntent = { op: 'draft'; name?: string; slots: SlotIntent[] };
const draftFields = ['model', 'thinking', 'kind', 'effort'] as const;
const slotField = (place: RolePlace, fields: SlotIntent['fields'], key: DraftField) =>
  fields?.[key] === undefined ? place[key] : fields[key] ?? undefined;
const patchSlot = (place: RolePlace, fields: SlotIntent['fields']) => {
  let next = place;
  for (const key of draftFields) {
    const value = slotField(place, fields, key);
    if (value === place[key]) continue;
    if (next === place) next = { ...place };
    if (value === undefined) delete next[key];
    else Object.assign(next, { [key]: value });
  }
  return next;
};
export const targetKey = (p: RolePlace) =>
  p.harness === 'cli' ? `cli:${p.agent}` : p.harness === 'bro' ? `bro:${p.tool}:${p.provider ?? ''}` : 'pi';
const PLAIN = new Set(['harness', 'pi_role', 'agent', 'tool', 'provider', 'model', 'thinking', 'effort', 'kind', 'split']);
export const switchRevision = (disabled: ReadonlySet<string>) => JSON.stringify([...disabled].sort());
export type PresetChange =
  | { op: 'select'; name: string | null }
  | { op: 'rename'; name: string }
  | { op: 'create'; name: string; run: RolePlace[] }
  | { op: 'delete' }
  | { op: 'run'; run: RolePlace[] }
  | { op: 'model'; index: number; model?: string };
function namedRole(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const role = (value as { role?: unknown }).role;
  return typeof role === 'string' && role.trim() ? role : undefined;
}
function readReason(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return null;
  return typeof code === 'string' ? 'unreadable' : 'unparseable JSON';
}
function slice(file: string, limit: number): { text: string; truncated: boolean } | null {
  try {
    const { bytes, truncated } = readFileBounded(file, limit, { followSymlinks: true });
    return { text: bytes.toString('utf8'), truncated };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export function harnessDefaults(
  hudHome: string,
  bundled = fileURLToPath(new URL('../../../packages/hud-mcp/', import.meta.url)),
  readJson: (file: string) => unknown = json
): Record<string, HarnessDefault> {
  const load = (file: string): Record<string, Partial<HarnessDefault>> => {
    try {
      const raw = readJson(file);
      return raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, Partial<HarnessDefault>>)
        : {};
    } catch {
      return {};
    }
  };
  return mergeHarnessDefaults(load(join(bundled, 'harnesses.json')), load(join(hudHome, 'harnesses.json')));
}
function mergeHarnessDefaults(base: Record<string, unknown>, override: Record<string, unknown>) {
  const result: Record<string, HarnessDefault> = {};
  for (const name of new Set([...Object.keys(base), ...Object.keys(override)])) {
    const merged = { ...asRecord(base[name]), ...asRecord(override[name]) };
    const harness = normalizeHarness(merged.harness);
    if (harness !== 'pi' && harness !== 'cli' && harness !== 'bro') continue;
    if (harness === 'pi' && (badStrings(merged.pi_args) || piPlacementRefusal(merged.pi_args) ||
        (merged.model !== undefined && typeof merged.model !== 'string'))) continue;
    result[name] = {
      ...Object.fromEntries(LEGACY_PLACE_KEYS.filter(key => key in merged).map(key => [key, merged[key]])),
      harness,
      ...(harness === 'cli' ? { state_trust: merged.state_trust === 'turn' ? 'turn' : 'advisory' } : {}),
    } as HarnessDefault;
  }
  return result;
}
export function missingCommand(place: RolePlace, has: (command: string) => boolean): string | undefined {
  if (place.harness === 'pi') return has('pi') ? undefined : 'pi';
  if (place.harness === 'cli') {
    if (!has('herdr')) return 'herdr';
    return place.agent && has(place.agent) ? undefined : place.agent ?? 'CLI agent';
  }
  return place.tool && has(place.tool) ? undefined : place.tool ?? 'browser tool';
}

type PiSettings = { provider: string | null; model: string | null };
function piSettings(env: NodeJS.ProcessEnv, readBounded: typeof readJsonBounded): PiSettings | undefined {
  const path = join(env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), '.pi', 'agent'), 'settings.json');
  try {
    const { defaultProvider: provider, defaultModel: model } = asRecord(readBounded(path, 65536));
    return { provider: piProviderId(provider) ? provider : null, model: typeof model === 'string' && model ? model : null };
  } catch { /* No settings evidence. An unknown provider does not block dispatch. */ }
}

function uniquePi(models: string[]): string[] {
  const byKey = new Map<string, string>();
  for (const model of models) {
    const key = piModelKey(model);
    if (!byKey.has(key)) byKey.set(key, model);
  }
  return [...byKey.values()];
}

export type PlaceState = 'active' | 'standby' | 'off' | 'exhausted' | 'missing';
/** The same ordered decision is used for a live chain and the Harnesses what-if preview. */
export function evaluatePlaces<P extends { place: Pick<RolePlace, 'harness'>; switch_ids: string[]; until?: string; missing?: string }>(
  candidates: readonly P[], disabled: ReadonlySet<string>, explicitModel = false
) {
  let decided = false;
  return candidates.map((candidate) => {
    const off_by = candidate.switch_ids.find((id) => disabled.has(id));
    const state: PlaceState = off_by ? 'off'
      : candidate.until ? 'exhausted' : candidate.missing ? 'missing' : decided ? 'standby' : 'active';
    // Exhausted or missing candidates can fall through, but an explicitly targeted off model cannot.
    if (!decided && (state === 'active' || (state === 'off' && explicitModel && candidate.place.harness !== 'bro')))
      decided = true;
    return { ...candidate, state, off_by };
  });
}

function routingContext(hudHome: string, env: NodeJS.ProcessEnv, now: number, bundled: string,
  readBounded: typeof readJsonBounded, exhausted = readExhausted(hudHome, now, readBounded)) {
  const harnesses = readHarnessEvidence(hudHome, readBounded);
  const modelLists = readModelListCache(hudHome, now, file => readBounded(file, 1024 * 1024), true);
  const models = uniquePi(modelLists?.pi ?? []);
  const facts = new Map<string, NonNullable<NonNullable<typeof modelLists>['piFacts']>[string] | undefined>();
  for (const [id, fact] of Object.entries(modelLists?.piFacts ?? {})) {
    const key = piModelKey(id);
    if (!facts.has(key)) facts.set(key, fact);
    else if (!isDeepStrictEqual(facts.get(key), fact)) facts.set(key, undefined);
  }
  const providers = new Map<string, number>();
  for (const id of models) {
    const provider = qualifiedPiProvider(id);
    if (!provider) continue;
    const key = piProviderKey(provider);
    providers.set(key, (providers.get(key) ?? 0) + 1);
  }
  const commands = new Map<string, boolean>();
  const has = (cmd: string) => {
    if (!commands.has(cmd)) commands.set(cmd, !!executable(cmd, env));
    return commands.get(cmd)!;
  };
  let settings: { value: PiSettings | undefined } | undefined;
  const safe = (file: string) => {
    try { return asRecord(readBounded(file, 1024 * 1024)); } catch { return {}; }
  };
  const table = mergeHarnessDefaults(safe(join(bundled, 'harnesses.json')), harnesses.data);
  const policy = readPlacementSettings({ ...env, HUD_HOME: hudHome }, readBounded);
  let catalog: PlaceCatalog | undefined;
  const piFacts = Object.fromEntries([...facts].flatMap(([key, fact]) => fact ? [[key, fact] as const] : []));
  return { disabled: harnesses.disabled, modelLists, models, piFacts, providers, has, exhausted, table, policy,
    settings: () => (settings ??= { value: piSettings(env, readBounded) }).value,
    catalog: (runs: RolePlace[][]) => catalog ??= buildCatalog(safe(join(bundled, 'catalog.json')), asRecord(harnesses.data.catalog), runs, modelLists),
    templateSource: (name: string) => join(asRecord(harnesses.data[name]).model === undefined ? bundled : hudHome, 'harnesses.json'),
  };
}

type Routing = ReturnType<typeof routingContext>;
function piEvidence(argument: string | null, context: Routing, parsed: ReturnType<typeof splitPiModel>) {
  const settings = argument === null ? context.settings() : undefined;
  const effective = settings?.model && settings.provider ? `${settings.provider}/${settings.model}` : settings?.model ?? argument;
  return { effective, provider: settings?.provider ?? (settings ? qualifiedPiProvider(effective) : parsed.provider) ?? null };
}

type Sourced = { value: string | null; source: string | null };
export type ResolvedPlace = Readonly<{
  kind: 'resolved'; origin?: PlaceOrigin; place: RolePlace; identity: ReturnType<typeof modelIdentity>;
  model: Sourced; thinking: Sourced; provider?: string | null; provider_source?: 'pi_settings' | 'pi_role' | 'model';
  state_trust?: HarnessDefault['state_trust']; key: string; switch_ids: string[]; mark?: ExhaustedMark; missing?: string;
  poolMatchInput: ReturnType<typeof poolMatchInput>; poolKey: string | null; label: string; offBy?: string;
  clearModel?: Readonly<{ model: Sourced; thinking: Sourced; display: string | null; provider: string | null; off: boolean; mark?: ExhaustedMark }>;
}>;
function resolvePlace(role: Role, place: RolePlace, source: string, context: Routing, origin?: PlaceOrigin, override?: string): ResolvedPlace {
  const profile = place.pi_role ?? implicitPiProfile(role.instructions);
  const defaults = place.harness === 'pi' && isPiProfile(profile) ? piRoleDefaults[profile] : undefined;
  const inherited = (key: 'model' | 'thinking'): Sourced => ({ value: defaults?.[key] ?? null,
    source: defaults?.[key] !== undefined ? `pi_role:${profile}` : null });
  const defaultModel = inherited('model'), defaultThinking = inherited('thinking');
  const model = override !== undefined ? { value: override, source: 'hud_create' }
    : place.model === undefined ? defaultModel : { value: place.model, source };
  const thinking = place.thinking === undefined ? defaultThinking : { value: place.thinking, source };
  const pi = place.harness === 'pi' ? splitPiModel(model.value) : undefined;
  const identity = modelIdentity(place, model.value, pi), key = identityQuotaKey(identity);
  const evidence = pi && piEvidence(model.value, context, pi), provider = evidence ? evidence.provider : undefined;
  let clearModel: ResolvedPlace['clearModel'];
  if (pi) {
    const clearPi = model.value === defaultModel.value ? pi : splitPiModel(defaultModel.value);
    const cleared = model.value === defaultModel.value ? evidence! : piEvidence(defaultModel.value, context, clearPi);
    clearModel = { model: defaultModel, thinking: defaultThinking, display: cleared.effective, provider: cleared.provider,
      off: switchIds(place, cleared.provider).some(id => context.disabled.has(id)),
      mark: context.exhausted.get(identityQuotaKey(modelIdentity(place, defaultModel.value, clearPi))) };
  }
  const match = poolMatchInput({ model: model.value, place }), ids = switchIds(place, provider);
  return { kind: 'resolved', origin, place, model, thinking, identity, key, provider, clearModel,
    provider_source: !provider ? undefined : model.value === null ? 'pi_settings' : place.model === undefined ? 'pi_role' : 'model',
    switch_ids: ids, offBy: ids.find(id => context.disabled.has(id)), mark: context.exhausted.get(key),
    missing: role.role === 'sonic' && place.harness !== 'pi' ? 'headless pi place for sonic' : missingCommand(place, context.has),
    state_trust: place.harness === 'cli' ? context.table[place.agent!]?.state_trust ?? 'advisory' : undefined,
    poolMatchInput: match, poolKey: classifyPool(context.policy, match) ?? null, label: describePlace(place, model.value),
  };
}
type Readers = {
  env?: NodeJS.ProcessEnv; bundled?: string; read?: typeof slice; list?: typeof entries; readJson?: (file: string) => unknown;
  readBounded?: typeof readJsonBounded; slot?: (stage: 'parse' | 'resolve', origin: PlaceOrigin) => void;
  exhausted?: ReturnType<typeof readExhausted>;
};
const bundledRoot = fileURLToPath(new URL('../../../packages/hud-mcp/', import.meta.url));
const ROLE_FILE_LIMIT = 65536;
const readRoleJson = (file: string): unknown => {
  const result = slice(file, ROLE_FILE_LIMIT);
  if (!result) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
  if (result.truncated) throw new SyntaxError('truncated');
  return JSON.parse(result.text);
};
export function readRoster(hudHome: string, cwd: string, now: number, readers: Readers = {}) {
  const { env, read, list, bundled, readJson, readBounded, slot } = readers;
  const registry = roleRegistry(hudHome, cwd, env, read, list, bundled, readJson, readBounded, slot);
  return Object.assign(registry.snapshot(now, readers.exhausted), { registry });
}

export function roleRegistry(
  hudHome: string,
  cwd: string,
  env = process.env,
  read = slice,
  list = entries,
  bundled = bundledRoot,
  readJson: (file: string) => unknown = readRoleJson,
  readBounded = readJsonBounded,
  countSlot?: Readers['slot'],
) {
  let gate: ReturnType<typeof registeredProject> | undefined;
  function project() {
    return (gate ??= registeredProject(hudHome, cwd, file => readBounded(file, 1024 * 1024)));
  }
  /** Unregistered root that still has a `.hud/` directory. Nothing under it is loaded. */
  function projectConfigIgnored(): string | null {
    const info = project();
    if (info.registered) return null;
    try {
      return fs.statSync(info.hud_dir).isDirectory() ? info.root : null;
    } catch {
      return null;
    }
  }
  function allowed(file: string): Set<string> | null {
    try {
      const parsed = readJson(file);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const names = (parsed as { roles?: unknown }).roles;
      if (names === undefined) return null;
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) return null;
      return new Set(names);
    } catch {
      return null;
    }
  }
  const switchesFile = join(hudHome, 'role-switches.json');
  const sources = new WeakMap<Role, { layers: RoleLayer[]; presets: ReturnType<typeof mergePresets> }>();
  const definitions = new WeakMap<RolePlace[], readonly DefinitionSlot[]>();
  const origins = new WeakMap<RolePlace, PlaceOrigin>();
  const refusedPlaces = (run: RolePlace[]): RefusedPlace[] => (definitions.get(run) ?? []).flatMap(slot => slot.kind === 'refused'
    ? [{ index: slot.origin.index, reason: slot.diagnostic, path: slot.origin.sourceFile, preset: slot.origin.preset ?? undefined }] : []);
  function decodeLayer(parsed: unknown, path: string, layerKind: LayerKind, prior?: Role): RoleLayer | string {
    // Bind each definition against the instructions in force in its own layer.
    const role = namedRole(parsed);
    const effective = role === 'council' ? { members: prior?.members, synthesizer: prior?.synthesizer,
      instructions: prior?.instructions ?? 'oracle', ...asRecord(parsed) } : parsed;
    const chains = new Map<string | undefined, DefinitionSlot[]>();
    const check: CheckSlot = (value, instructions, single, index, preset) => {
      const checked = placeReason(value, instructions, single);
      const origin = { role: role!, layerKind, sourceFile: path, preset: preset ?? null, index, slotId: JSON.stringify([path, preset ?? null, index]) };
      countSlot?.('parse', origin);
      const place = checked.reason ? undefined : normalizePlace(value as Partial<RolePlace>,
        typeof instructions === 'string' ? instructions.trim() : undefined);
      if (place) origins.set(place, origin);
      const slot: DefinitionSlot = place ? { kind: 'place', origin, place }
        : { kind: 'refused', origin, diagnostic: checked.reason!, familyHint: checked.familyHint };
      const chain = chains.get(preset);
      if (chain) chain.push(slot);
      else chains.set(preset, [slot]);
      return checked;
    };
    const reason = layerKind === 'project' ? projectFileReason(effective, check) : roleReason(effective, false, check);
    if (reason) return reason;
    const file = normalizeRole(effective as Record<string, unknown>, path, preset => {
      const slots = chains.get(preset) ?? [];
      const run = slots.flatMap(slot => slot.kind === 'place' ? [slot.place] : []);
      definitions.set(run, slots);
      return run;
    });
    return { file, raw: parsed as RoleLayer['raw'] };
  }
  let scanned: ReturnType<typeof scan> | undefined;
  function scan() {
    const layers = new Map<string, RoleLayer[]>();
    const invalid: (InvalidRole & { role?: string })[] = [];
    const ownerRuns: RolePlace[][] = [];
    const take = (root: string, layerKind: LayerKind) => {
      for (const file of list(root).filter((name) => name.endsWith('.json'))) {
        const path = join(root, file);
        let parsed: unknown;
        try {
          parsed = readJson(path);
        } catch (error) {
          const reason = readReason(error);
          if (reason) invalid.push({ path, reason });
          continue;
        }
        const role = namedRole(parsed);
        if (role === 'general') continue; // Retired role; leave old role files untouched.
        const layer = decodeLayer(parsed, path, layerKind, role === 'council' ? layers.get(role)?.at(-1)?.file : undefined);
        if (typeof layer === 'string') {
          invalid.push(role ? { path, reason: layer, role } : { path, reason: layer });
          continue;
        }
        const definition = layer.file;
        if (layerKind === 'owner') ownerRuns.push(definition.run);
        const reasons = [definition.run, ...(definition.presets ?? []).map(preset => preset.run)]
          .flatMap(run => refusedPlaces(run).map(place => place.reason));
        for (const reason of new Set(reasons)) invalid.push({ path, role: definition.role, reason });
        const stack = layers.get(definition.role) ?? [];
        stack.push(layer);
        layers.set(definition.role, stack);
      }
    };
    const info = project();
    take(join(bundled, 'roles'), 'bundled');
    const optional = new Set([...layers].filter(([, stack]) => stack.at(-1)!.raw.optional === true).map(([name]) => name));
    const ownerRoot = join(hudHome, 'roles');
    take(ownerRoot, 'owner');
    const optedIn = new Set([...optional].filter((name) => dirname(layers.get(name)!.at(-1)!.file.source_file) === ownerRoot));
    let switches: Record<string, boolean> = {};
    if (optional.size) {
      try { switches = readRoleSwitches(switchesFile, readBounded); }
      catch { invalid.push({ path: switchesFile, reason: 'invalid role switches' }); }
    }
    if (info.registered) {
      take(join(info.root, '.hud', 'roles'), 'project');
      const names = allowed(join(info.root, '.hud', 'project.json'));
      if (names) for (const name of layers.keys()) if (!names.has(name)) layers.delete(name);
    }
    const roles = new Map<string, Role>();
    for (const [name, stack] of layers) {
      const enabled = optional.has(name) ? (Object.hasOwn(switches, name) ? switches[name] : optedIn.has(name)) : undefined;
      const role = foldRole(stack, enabled);
      if (role) roles.set(name, role);
      else invalid.push({ role: name, path: stack.at(-1)!.file.source_file, reason: 'council has no presets' });
    }
    return { roles, invalid, ownerRuns };
  }
  function chooseChain(run: RolePlace[], presets: RolePreset[], selector: string | null | undefined, members?: string[]) {
    const explicit = selector ? presets.find(p => p.name === selector) : undefined;
    // Council dispatch resolves its members separately; the roster shows one preset for editing.
    const selected = explicit ?? (members ? presets.find(p => p.name === members[0]) ?? presets[0] : undefined);
    const display = selected?.name ?? (selector === undefined && !refusedPlaces(run).length
      ? currentPreset({ run, presets: presets.filter(p => !refusedPlaces(p.run).length) }) : null);
    return { selected, display, missing: selector && !explicit ? selector : undefined };
  }
  function foldRole(stack: RoleLayer[], enabled?: boolean) {
    const { file, raw } = stack.at(-1)!;
    const name = file.role, ownerRoot = join(hudHome, 'roles');
    const merged = mergePresets(stack);
    const presets = [...merged.values()].map(({ preset }) => preset);
    const { selected, display, missing } = chooseChain(file.run, presets, raw.active_preset, file.members);
    let role = { ...file, presets };
    if (file.members) {
      if (!selected) return;
      role = { ...role, ...primaryFields(selected.run[0]), run: selected.run };
    } else if (selected) {
      // Launch fields follow the effective chain; the winning file still owns the role metadata.
      const { role: name, instructions, mcp_servers, idle_grace_s, resume_s, source_file, routing, tab_visible } = file;
      role = { role: name, instructions, mcp_servers, idle_grace_s, resume_s, source_file, routing, tab_visible, presets, run: selected.run,
        can_continue: continuable(selected.run, raw.can_continue),
        ...primaryFields(selected.run[0]), ...(name === 'sonic' ? sonicLimits(file) : {}) };
    }
    const choices = stack.reduce<Role['thinking_choices']>((inherited, layer) => layer.file.thinking_choices ?? inherited, undefined);
    if (choices) role.thinking_choices = choices;
    const owner = stack.filter(layer => dirname(layer.file.source_file) === ownerRoot).at(-1)?.file;
    if (owner?.pool) role.pool = owner.pool;
    else delete role.pool;
    const bundledRole = stack.find(layer => dirname(layer.file.source_file) === join(bundled, 'roles'))?.file;
    const prewalk = owner?.prewalk ?? bundledRole?.prewalk ?? (name === 'frontend-imp' ? 'on' : undefined);
    if (prewalk) role.prewalk = prewalk;
    else delete role.prewalk;
    role.preset = display;
    if (missing) role.preset_missing = missing;
    if (enabled !== undefined) role.optionalEnabled = enabled;
    sources.set(role, { layers: stack, presets: merged });
    return role;
  }
  const loaded = () => scanned ?? scan();
  function roles(includeOff = false): Map<string, Role> {
    const found = new Map(loaded().roles);
    if (!includeOff) for (const [name, role] of found) if (role.optionalEnabled === false) found.delete(name);
    return found;
  }
  function setOptionalRoleEnabled(name: string, enabled: boolean, expectedRevision?: string): void {
    const role = scan().roles.get(name);
    if (!role || role.optionalEnabled === undefined) throw new Error('not an optional role');
    assertEditable(role);
    const opened = revision(role);
    if (expectedRevision !== undefined && expectedRevision !== opened) throw new Error('Role changed on disk; reopen the action');
    const switches = readRoleSwitches(switchesFile);
    if (switches[name] === enabled) return;
    const text = JSON.stringify({ ...switches, [name]: enabled }, null, 2) + '\n';
    if (Buffer.byteLength(text) > ROLE_SWITCH_LIMIT) throw new Error('Role switch file is too large');
    writePrivateFile(switchesFile, text, { beforeRename: () => {
      const current = scan().roles.get(name);
      if (current) assertEditable(current);
      if (!current || revision(current) !== opened || !isDeepStrictEqual(readRoleSwitches(switchesFile), switches))
        throw new Error('Role changed on disk; reopen the action');
    } });
  }
  function invalid(): InvalidRole[] {
    return loaded().invalid.map(({ path, reason }) => ({ path, reason }));
  }
  /** Last invalid file that names this role; callers ask only when no valid file defines it. */
  function invalidRole(name: string): InvalidRole | undefined {
    const item = loaded().invalid.filter((item) => item.role === name).at(-1);
    if (item) return { path: item.path, reason: item.reason };
  }
  function chainSource(role: Role) {
    const stored = sources.get(role);
    return role.preset && stored?.presets.get(role.preset)?.preset.run === role.run
      ? stored.presets.get(role.preset)!.path : role.source_file;
  }
  function revision(role: Role) {
    return createHash('sha256').update(JSON.stringify([role.optionalEnabled, ...sources.get(role)!.layers.map(({ file, raw }) => [file.source_file, raw])])).digest('hex');
  }
  const readRouting = (now: number, exhausted?: ReturnType<typeof readExhausted>) =>
    routingContext(hudHome, env, now, bundled, readBounded, exhausted);
  let snapshotRouting: (() => Routing) | undefined;
  const routing = (now = Date.now(), exhausted?: ReturnType<typeof readExhausted>) =>
    snapshotRouting ? snapshotRouting() : readRouting(now, exhausted);
  const resolved = new WeakMap<Routing, WeakMap<RolePlace, ResolvedPlace>>();
  function placeView(role: Role, place: RolePlace, context: Routing, source = chainSource(role)): ResolvedPlace {
    const origin = origins.get(place);
    let places = resolved.get(context);
    if (!places) resolved.set(context, places = new WeakMap());
    let view = places.get(place);
    if (!view) {
      if (origin) countSlot?.('resolve', origin);
      view = resolvePlace(role, place, origin?.sourceFile ?? source, context, origin);
      places.set(place, view);
    }
    return view;
  }
  function snapshot(now: number, exhausted?: ReturnType<typeof readExhausted>) {
    // Pin the stack; metadata-only readers don't need routing evidence or place projections.
    const found = scanned ??= scan();
    let evidence: Routing | undefined;
    const getContext = snapshotRouting = () => evidence ??= readRouting(now, exhausted);
    const configured = roles(true);
    const buildView = (context: Routing) => new Map([...configured].map(([name, role]) => {
      const stored = sources.get(role)!;
      const chain = (run: RolePlace[], file: string, preset: string | null) => {
        const slots = (definitions.get(run) ?? []).map(slot => {
          if (slot.kind !== 'refused') return placeView(role, slot.place, context);
          countSlot?.('resolve', slot.origin);
          return slot;
        });
        const candidates = slots.flatMap(slot => slot.kind === 'resolved' ? [{ ...slot, until: slot.mark?.until }] : []);
        const next = evaluatePlaces(candidates, context.disabled).find(slot => slot.state === 'active');
        return { id: JSON.stringify([file, preset]), sourceFile: file, slots, next: next?.origin ?? null };
      };
      const fileChain = chain(stored.layers.at(-1)!.file.run, role.source_file, null);
      const namedChains = new Map([...stored.presets].map(([name, { path, preset }]) => [name, chain(preset.run, path, name)]));
      const selected = stored.presets.get(role.preset ?? '');
      const selectedChain = selected?.preset.run === role.run ? namedChains.get(role.preset!)! : fileChain;
      return [name, { fileChain, namedChains, selectedChain, selector: stored.layers.at(-1)!.raw.active_preset,
        displayPreset: role.preset, missingSelector: role.preset_missing,
        members: role.members?.map(name => namedChains.get(name)),
        synthesizer: role.synthesizer === 'main' ? 'main' as const : namedChains.get(role.synthesizer ?? '') }] as const;
    }));
    let view: ReturnType<typeof buildView> | undefined;
    return { configured, invalid: invalid(), get context() { return getContext(); },
      get view() { return view ??= buildView(getContext()); },
      get catalog() { return getContext().catalog(found.ownerRuns); },
      semanticView: (role: Role) => readSemantics(role, getContext()) };
  }
  function selection(role: Role, nowMs = Date.now(), overrideModel?: string, context = routing(nowMs), choice?: ChainChoice,
    inheritedModel = false) {
    const stored = sources.get(role);
    const layer = stored?.layers.at(-1);
    let run = role.run, preset = currentPreset(role), source = chainSource(role), canContinue = role.can_continue;
    if (choice) {
      const named = 'preset' in choice && choice.preset !== null ? stored?.presets.get(choice.preset) : undefined;
      if ('preset' in choice && choice.preset !== null && !named) throw new Error(`unknown preset: ${choice.preset}`);
      run = 'run' in choice ? choice.run : named?.preset.run ?? layer?.file.run ?? role.run;
      preset = named?.preset.name ?? null;
      if ('preset' in choice) {
        source = named?.path ?? role.source_file;
        canContinue = Boolean(layer?.raw.can_continue);
      } else if (choice.source) source = choice.source;
    }
    const values = run.map(configured => overrideModel !== undefined && configured.harness !== 'bro'
      ? resolvePlace(role, { ...configured, model: overrideModel }, source, context, origins.get(configured), overrideModel)
      : placeView(role, configured, context, source));
    const evaluated = evaluatePlaces(values.map((value, index) => {
      const { place, model, thinking, state_trust, key, mark, missing, switch_ids, provider, provider_source } = value;
      return { index, place, model, thinking, state_trust, key, until: mark?.until, quota_reason: mark?.reason,
        missing, switch_ids, provider, provider_source };
    }), context.disabled, overrideModel !== undefined && !inheritedModel);
    const chosen = evaluated.find((entry) => entry.state === 'active') ?? null;
    const activeEntry = chosen ?? evaluated[0];
    const active = activeEntry?.place;
    // A refused family labels the roster row only; it does not supply launch fields or options.
    const refused = active ? undefined : definitions.get(run)?.find(slot => slot.kind === 'refused' && slot.familyHint);
    const { model, thinking } = activeEntry ?? { model: { value: null, source: null }, thinking: { value: null, source: null } };
    return { values, effective: {
      ...role,
      harness: active?.harness ?? (refused?.kind === 'refused' ? refused.familyHint : undefined),
      pi_role: active?.harness === 'pi' ? (active.pi_role ?? role.instructions) : undefined,
      split: active?.harness === 'pi' ? (active.split ?? false) : undefined,
      skills: active?.harness === 'pi' ? active.skills : undefined,
      tool: active?.harness === 'bro' ? active.tool : undefined,
      provider: active?.harness === 'bro' ? active.provider : undefined,
      effort: active?.harness === 'bro' ? active.effort : undefined,
      kind: active?.harness === 'bro' ? active.kind : undefined,
      args: active?.harness === 'cli' ? active.args : undefined,
      can_continue: active?.harness === 'bro' || role.role === 'sonic' ? false : canContinue,
      model: model.value,
      thinking: thinking.value,
      model_source: model.source,
      thinking_source: thinking.source,
      agent: active?.harness === 'cli' ? active.agent : undefined,
      ...(active?.harness === 'cli' ? { state_trust: activeEntry?.state_trust } : {}),
      accepts_options: [
        ...(role.members ? ['members', 'synthesizer'] : []),
        ...(role.role !== 'council' ? [
          'on',
          ...((role.presets?.length ?? 0) > 0 ? ['preset'] : []),
          ...(active && active.harness !== 'bro' ? ['model', 'thinking'] : []),
        ] : []),
        ...(role.members ? [] : active?.harness === 'pi' ? [...piSwitches, 'pi_args'] : active?.harness === 'bro' && active.tool === 'jev-flow' ? ['kind'] : []),
      ],
      available: chosen !== null,
      ...(chosen ? {} : {
        reason: [...new Set(refusedPlaces(run).map(place => place.reason)),
          ...evaluated.map(({ place, model, state, off_by, until, quota_reason, missing, key }) =>
            state === 'exhausted' ? `${key}: exhausted (${quota_reason}; until ${until})`
              : `${describePlace(place, model.value)}: ${state === 'off' ? `off (${off_by})` : state === 'missing'
                ? `missing ${missing} on PATH` : 'not used for the explicit model override'}`),
        ].join('; ') || 'No configured places',
      }),
      run,
      presets: role.presets ?? [],
      preset,
      ...(choice ? { preset_missing: undefined } : {}),
      ...(source !== role.source_file ? { chain_source_file: source } : {}),
      runs_on: chosen ? chosen.place : null,
      places: evaluated,
      exhausted: evaluated.flatMap(({ place, key, until, quota_reason }) =>
        until ? [{ place, key, until, reason: quota_reason! }] : []
      ),
    } };
  }
  const assignment = (...args: Parameters<typeof selection>) => selection(...args).effective;
  function convention() {
    const info = project();
    const paths = [
      ...(info.registered ? [join(info.root, '.hud', 'hud-convention.md')] : []),
      join(cwd, 'hud-convention.md'),
      join(hudHome, 'hud-convention.md'),
      join(bundled, 'hud-convention.md'),
    ];
    for (const path of paths) {
      const file = read(path, 80000);
      if (file) return { path, text: file.text.slice(0, 20000), truncated: file.truncated || file.text.length > 20000 };
    }
    throw new Error('convention_not_found');
  }
  function fileRun(raw: RoleLayer['raw']): RolePlace[] {
    return Array.isArray(raw.run) ? raw.run as RolePlace[] : [
      Object.fromEntries(LEGACY_PLACE_KEYS.filter(key => key in raw).map(key => [key, raw[key]])) as unknown as RolePlace,
    ];
  }
  /** Include the file chain and every effective named preset, not shadowed definitions. */
  function roleRefusals(role: Role): RefusedPlace[] {
    const fileRun = sources.get(role)!.layers.at(-1)!.file.run;
    return [...new Set([role.run, fileRun, ...(role.presets ?? []).map(p => p.run)])].flatMap(refusedPlaces);
  }
  function assertEditable(role: Role) {
    const refused = roleRefusals(role);
    if (refused.length) throw new RefusedRoleEdit(refused);
  }
  /** Preserve authored launch fields for valid chains. */
  function editableRun(role: Role): RolePlace[] {
    const { layers, presets } = sources.get(role)!;
    const layer = layers.at(-1)!;
    const name = currentPreset(role);
    const saved = name === null ? undefined : presets.get(name);
    // Legacy equality labels the file chain, but doesn't make the normalized preset its source.
    const selected = saved?.preset.run === role.run ? saved : undefined;
    const profile = implicitPiProfile(layer.file.instructions);
    const run = selected?.preset.run ?? role.run;
    return (selected?.raw.run ?? fileRun(layer.raw)).map((p, i) => {
      const configured = run[i]!;
      return { ...p, harness: configured.harness,
        ...(configured.harness === 'pi' && p.pi_role === undefined && configured.pi_role !== profile ? { pi_role: configured.pi_role } : {}) };
    });
  }
  function draftPlace(record: RolePlace, intent: SlotIntent, resolved: ResolvedPlace) {
    const { harness, agent, tool, provider, model, thinking, kind, effort } = record;
    return { resolved, replaceable: Object.keys(record).every(k => PLAIN.has(k)) && record.split !== true,
      target: targetKey(record), destination: { harness, agent, tool, provider }, intent, fields: { model, thinking, kind, effort } };
  }
  function draftRun(role: Role, context: Routing) {
    return editableRun(role).map((record, index) => draftPlace(record, { index }, placeView(role, role.run[index]!, context)));
  }
  function targetOffer(role: Role, context: Routing, record: RolePlace) {
    const resolved = resolvePlace(role, normalizePlace(record, role.instructions), role.source_file, context);
    const { model, thinking, provider, clearModel, state_trust } = resolved;
    // Bind the authored template and its effective choices, not volatile quota or PATH status.
    const offer = createHash('sha256').update(JSON.stringify([
      record, model.value, thinking.value, provider, clearModel?.display, state_trust,
    ])).digest('hex');
    return { resolved, intent: { target: targetKey(record), offer } satisfies TargetOffer };
  }
  function draftTarget(role: Role, context: Routing, record: RolePlace) {
    const { resolved, intent } = targetOffer(role, context, record);
    return draftPlace(record, intent, resolved);
  }
  function beginDraft(role: Role) {
    const { layers, presets } = sources.get(role)!;
    const { file, raw } = layers.at(-1)!;
    return { fileRun: file.run, named: new Map([...presets].map(([name, saved]) => [name, saved.preset.run])),
      selector: raw.active_preset };
  }
  function draftSelection(role: Role, { fileRun, named, selector }: ReturnType<typeof beginDraft>) {
    const { selected, display, missing } = chooseChain(fileRun, [...named].map(([name, run]) => ({ name, run })), selector, role.members);
    return { selected: selected?.name ?? null, display, missing };
  }
  function editSemantics(role: Role, draft: ReturnType<typeof beginDraft>, context: Routing,
    selection = draftSelection(role, draft), canContinue?: boolean) {
    const { fileRun, named, selector } = draft;
    const activeRun = selection.selected === null ? fileRun : named.get(selection.selected)!;
    const { instructions, members, synthesizer, mcp_servers, idle_grace_s, resume_s, routing, tab_visible,
      pool, prewalk, thinking_choices, optionalEnabled } = role;
    canContinue ??= members ? role.can_continue : continuable(activeRun, sources.get(role)!.layers.at(-1)!.raw.can_continue);
    const project = (run: RolePlace[]) => {
      const entries = run.map(place => {
        const { origin: _origin, model, thinking, ...value } = placeView(role, place, context);
        const sourced = (field: 'model' | 'thinking', resolved: Sourced) => [resolved.value, place[field] !== undefined];
        return { ...value, model: sourced('model', model), thinking: sourced('thinking', thinking), until: value.mark?.until };
      });
      const ordered = evaluatePlaces(entries, context.disabled);
      return { entries: ordered, next: ordered.findIndex(p => p.state === 'active'), refused: refusedPlaces(run) };
    };
    return { selector, ...selection, instructions, members, synthesizer, mcp_servers, idle_grace_s, resume_s,
      routing, tab_visible, pool, prewalk, thinking_choices, optionalEnabled, canContinue,
      file: project(fileRun), named: [...named].map(([name, run]) => [name, project(run)]) };
  }
  function readSemantics(role: Role, context: Routing) {
    return editSemantics(role, beginDraft(role), context, {
      selected: role.presets?.find(p => p.run === role.run)?.name ?? null,
      display: currentPreset(role), missing: role.preset_missing,
    }, role.can_continue);
  }
  function applyEdit(role: Role, change: PresetChange | ChainIntent, owner: boolean, context: Routing,
    targets: ReadonlyMap<string, RolePlace>) {
    const { layers, presets } = sources.get(role)!;
    const { file, raw } = layers.at(-1)!;
    const draft = beginDraft(role), next = { ...raw };
    if (!owner) { delete next.presets; delete next.hidden_presets; }
    const active = currentPreset(role), saved = active === null ? undefined : presets.get(active);
    const select = (name: string | null) => { draft.selector = next.active_preset = name; };
    if (change.op === 'select') {
      if (change.name !== null && !presets.has(change.name)) throw new Error('preset not found');
      if (draft.selector === change.name) return;
      select(change.name);
      return { draft, next };
    }
    if (change.op === 'delete' || change.op === 'rename') {
      if (!saved || active === null) throw new Error('choose a named preset first');
      next.presets = next.presets?.filter(p => p.name !== active);
      draft.named.delete(active);
      if (mergePresets(owner ? layers.slice(0, -1) : layers).has(active) && !next.hidden_presets?.includes(active))
        next.hidden_presets = [...(next.hidden_presets ?? []), active];
      if (change.op === 'delete') {
        select(null);
        return { draft, next };
      }
    }
    const creating = change.op === 'create' || (change.op === 'draft' && change.name !== undefined);
    const patch = change.op !== 'rename' && !creating;
    const named = saved?.preset.run === role.run;
    const definition = change.op === 'rename' || (patch && named) ? saved : undefined;
    const name = patch ? (named ? active : null) : change.name!;
    if (name !== null && (!validPresetName(name) || (role.members && name === 'main'))) throw new Error('bad preset name');
    if (!patch && name !== null && presets.has(name)) throw new Error('preset name already exists');
    const original = definition?.preset.run ?? role.run;
    const records = definition?.raw.run ?? fileRun(raw);
    // Unchanged handles in order, with only model/thinking deltas, patch the authored chain in place.
    const fieldsOnly = change.op === 'model' || (change.op === 'draft' && patch && change.slots.length === records.length &&
      change.slots.every((slot, i) => 'index' in slot && slot.index === i &&
        (['kind', 'effort'] as const).every(key => slotField(records[i]!, slot.fields, key) === records[i]![key])));
    const reuse = fieldsOnly || change.op === 'rename';
    const draftInput = (slots: SlotIntent[]) => {
      const opened = editableRun(role), used = new Set<number>();
      return slots.map(slot => {
        if (!('index' in slot)) return targets.get(slot.target)!;
        if (used.has(slot.index)) throw new Error('Duplicate place handle');
        const place = opened[slot.index];
        if (!place) throw new Error('place not found');
        used.add(slot.index);
        return place;
      });
    };
    const input = change.op === 'run' || change.op === 'create' ? change.run :
      change.op === 'draft' && !fieldsOnly ? draftInput(change.slots) : records;
    if (!input.length) throw new Error('invalid role places: bad run places');
    if (change.op === 'model' && !original[change.index]) throw new Error('place not found');
    const instructions = reuse && definition
      ? layers.find(layer => layer.file.source_file === definition.path)?.file.instructions : file.instructions;
    const slots = input.map((place, index) => {
      const intent = change.op === 'draft' ? change.slots[index] : undefined;
      const fields = change.op === 'model' && change.index === index ? { model: change.model ?? null } : intent?.fields;
      let record = patchSlot(place, fields);
      const changed = record !== place;
      const { reason } = placeReason(record, instructions, false);
      if (reason) throw new Error(`invalid role places: ${reason}`);
      const value = !changed && reuse ? original[index]! : normalizePlace(record, instructions);
      if (intent && (!('index' in intent) || record.model !== place.model) && placeView(role, value, context).offBy)
        throw new Error('Off targets cannot be selected');
      // Encode the effective binding only if moving to another layer would change it.
      if (definition && definition.path !== file.source_file && value.harness === 'pi' &&
          record.pi_role === undefined && value.pi_role !== implicitPiProfile(file.instructions))
        record = { ...record, pi_role: value.pi_role };
      return { record, value, changed };
    });
    if (fieldsOnly && slots.every(slot => !slot.changed)) return;
    const authored = slots.map(slot => slot.record), expected = slots.map(slot => slot.value);
    const prior = [...original];
    for (const place of expected) {
      const value = placeView(role, place, context);
      const at = prior.findIndex(p => p.harness === place.harness && p.tool === place.tool && p.agent === place.agent &&
        p.provider === place.provider && p.model === place.model && placeView(role, p, context).key === value.key);
      if (at >= 0) prior.splice(at, 1);
      else if (value.offBy) throw new Error('Off targets cannot be selected');
    }
    if (name === null) {
      if (isDeepStrictEqual(fileRun(raw), authored)) return;
      draft.fileRun = expected;
      if (fieldsOnly && !Array.isArray(raw.run)) {
        // The same encoded slot, stored at the legacy top level rather than in an array.
        Object.assign(next, authored[0]);
        for (const key of ['model', 'thinking'] as const) if (authored[0]![key] === undefined) delete next[key];
      } else {
        if (!fieldsOnly && raw.active_preset !== undefined) select(null);
        if (!Array.isArray(raw.run) && raw.harness !== undefined) {
          next.instructions ??= file.instructions;
          for (const key of LEGACY_PLACE_KEYS) delete next[key];
        }
        next.run = authored;
      }
    } else {
      if (patch && isDeepStrictEqual(definition?.raw.run, authored)) return;
      const local = [...(next.presets ?? [])];
      const updated = { ...(creating ? saved?.raw : definition?.raw), name, run: authored };
      const at = local.findIndex(p => p.name === name);
      if (at < 0) local.push(updated);
      else local[at] = updated;
      next.presets = local;
      draft.named.set(name, expected);
      if (!patch || (!fieldsOnly && !role.members)) select(name);
    }
    if (!role.members && next.can_continue === undefined && expected.some(place => localPlace(place.harness))) next.can_continue = false;
    return { draft, next };
  }
  function saveRoleEdit(role: Role, expectedRevision: string, change: PresetChange | ChainIntent, now = Date.now(),
    expectedSwitches?: string, offerTargets?: (context: Routing, catalog: PlaceCatalog) => RolePlace[]) {
    assertEditable(role);
    if (role.optionalEnabled === false) throw new Error('role not found');
    if (revision(role) !== expectedRevision) throw new Error('Role changed on disk; reopen the action');
    const { layers } = sources.get(role)!;
    const { file, raw } = layers.at(-1)!;
    const name = role.role, rolesDir = join(hudHome, 'roles');
    if (!VALID_ROLE.test(name)) throw new Error('invalid role name');
    const owner = dirname(file.source_file) === rolesDir;
    if (!owner && dirname(file.source_file) !== join(bundled, 'roles')) throw new Error('the project file is in force: o opens it');
    const target = owner ? file.source_file : join(rolesDir, `${name}.json`);
    lstatKind(rolesDir, true, rolesDir);
    if (!owner && lstatKind(target, false, target)) throw new Error('owner role path is occupied');
    if (!lstatKind(file.source_file, false, file.source_file)) throw new Error('role changed on disk; reopen the action');
    const checkSwitches = (disabled: ReadonlySet<string>) => {
      if (expectedSwitches !== undefined && switchRevision(disabled) !== expectedSwitches)
        throw new Error('Harness switches changed; reopen the action');
    };
    if (change.op === 'draft' && expectedSwitches === undefined) throw new Error('Draft needs switch evidence');
    const offered = change.op === 'draft' ? change.slots.filter(slot => 'target' in slot) : [];
    const checkOffers = (context: Routing, catalog: () => PlaceCatalog) => {
      const targets = offered.length ? offerTargets?.(context, catalog()) ?? [] : [];
      return new Map(offered.map(slot => {
        const record = targets.find(p => targetKey(p) === slot.target);
        if (!record || targetOffer(role, context, record).intent.offer !== slot.offer)
          throw new Error('Target offer changed; reopen the action');
        return [slot.target, record] as const;
      }));
    };
    const recheck = () => {
      const latest = roleRegistry(hudHome, cwd, env, read, list, bundled, readJson, readBounded);
      const current = latest.roles(true).get(name);
      if (current) latest.assertEditable(current);
      if (!current || latest.revision(current) !== expectedRevision) throw new Error('Role changed on disk; reopen the action');
      if (offered.length) {
        const snapshot = latest.snapshot(now);
        checkSwitches(snapshot.context.disabled);
        checkOffers(snapshot.context, () => snapshot.catalog);
      } else if (expectedSwitches !== undefined) checkSwitches(readHarnessEvidence(hudHome, readBounded).disabled);
    };
    const context = readRouting(now);
    checkSwitches(context.disabled);
    const targets = checkOffers(context, () => context.catalog(loaded().ownerRuns));
    const edit = applyEdit(role, change, owner, context, targets);
    if (!edit) return recheck();
    const text = JSON.stringify(edit.next, null, 2) + '\n';
    if (Buffer.byteLength(text) > ROLE_FILE_LIMIT) throw new Error('Role file is too large');
    const lower = owner ? layers.slice(0, -1) : layers;
    const proposal: unknown = JSON.parse(text);
    const layer = decodeLayer(proposal, target, 'owner', lower.at(-1)?.file);
    if (typeof layer === 'string') throw new Error(`invalid role places: ${layer}`);
    const reread = foldRole([...lower, layer], role.optionalEnabled);
    const semanticView = editSemantics(role, edit.draft, context);
    if (!reread || roleRefusals(reread).length || !isDeepStrictEqual(semanticView, readSemantics(reread, context)))
      throw new Error('Saved role would differ from the draft');
    writeRoleRecord(rolesDir, target, text, owner ? raw : null, recheck);
    return { semanticView };
  }
  return { roles, invalid, invalidRole, assignment, selection, routing, snapshot, placeView, convention, project, projectConfigIgnored,
    revision, draftRun, draftTarget, roleRefusals, assertEditable, saveRoleEdit, setOptionalRoleEnabled };
}

const ROLE_SWITCH_LIMIT = 64 * 1024;
function readRoleSwitches(path: string, readBounded = readJsonBounded): Record<string, boolean> {
  let raw: unknown;
  try { raw = readBounded(path, ROLE_SWITCH_LIMIT); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.values(raw).some((value) => typeof value !== 'boolean'))
    throw new Error('invalid role switches');
  return raw as Record<string, boolean>;
}

export interface PlaceCatalog {
  pi: { models: string[]; thinking: string[]; offline: string[] };
  cli: { agents: CliAgent[]; models: Record<CliAgent, string[]>; thinking: string[] };
  bro: {
    tools: ('jev-ask' | 'jev-aistudio' | 'jev-flow')[];
    providers: ('chatgpt' | 'gemini')[];
    kinds: ('image' | 'video')[];
    models: Record<string, string[]>;
  };
}

export const BRO_TOOLS = SHIPPED_MODELS_CATALOG.harnesses.bro.tools;
const BRO_PROVIDERS = SHIPPED_MODELS_CATALOG.harnesses.bro.providers;
const BRO_KINDS = SHIPPED_MODELS_CATALOG.harnesses.bro.kinds;
const LEGACY_PLACE_KEYS = [
  'harness', 'pi_role', 'split', 'lens', 'mcp', 'tps', 'ui_ext', 'skills', 'pi_args', 'agent', 'args', 'tool', 'provider',
  'effort', 'kind', 'model', 'thinking',
];
const VALID_ROLE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function mergeStrings<T extends string>(base: T[], extra: unknown, allow?: readonly T[]): T[] {
  const out = [...base];
  if (!Array.isArray(extra)) return out;
  for (const item of extra) {
    if (typeof item !== 'string' || !item.trim()) continue;
    if (allow && !(allow as readonly string[]).includes(item)) continue;
    if (!out.includes(item as T)) out.push(item as T);
  }
  return out;
}
function mergeLists<T extends string>(sources: unknown[], allow?: readonly T[]): T[] {
  let out: T[] = [];
  for (const source of sources) out = mergeStrings(out, source, allow);
  return out;
}
function mergeModelMaps(sources: Record<string, unknown>[], keys: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of keys) out[key] = mergeLists(sources.map((s) => s[key]));
  return out;
}
function typedRoleModels(runs: RolePlace[][]) {
  const pi: string[] = [];
  const cli: Record<string, string[]> = {};
  const bro: Record<string, string[]> = {};
  for (const run of runs) for (const place of run) {
    if (place.harness === 'pi') {
      if (place.model) pi.push(place.model);
      continue;
    }
    const model = place.model?.trim();
    if (!model) continue;
    if (place.harness === 'cli' && place.agent) (cli[place.agent] ??= []).push(model);
    if (place.harness === 'bro') {
      const key = place.tool === 'jev-ask' ? place.provider : place.tool;
      if (key) (bro[key] ??= []).push(model);
    }
  }
  return { pi, cli, bro };
}
export function placeCatalog(
  hudHome: string,
  bundled = bundledRoot,
  readJson?: (file: string) => unknown,
  now = Date.now(),
  list = entries,
): PlaceCatalog {
  return readRoster(hudHome, process.cwd(), now, { bundled, readJson, list }).catalog;
}
function buildCatalog(fromBundled: Record<string, unknown>, extra: Record<string, unknown>, runs: RolePlace[][],
  discovered: ReturnType<typeof readModelListCache>): PlaceCatalog {
  const shipped: Record<string, unknown> = Object.keys(fromBundled).length
    ? fromBundled
    : {
        pi: {
          models: SHIPPED_MODELS_CATALOG.harnesses.pi.offlineModels,
          thinking: SHIPPED_MODELS_CATALOG.harnesses.pi.thinking,
        },
        cli: SHIPPED_MODELS_CATALOG.harnesses.cli,
        bro: SHIPPED_MODELS_CATALOG.harnesses.bro,
      };
  const typed = typedRoleModels(runs);
  const sPi = asRecord(shipped.pi),
    ePi = asRecord(extra.pi);
  const sCli = asRecord(shipped.cli),
    eCli = asRecord(extra.cli);
  const sBro = asRecord(shipped.bro),
    eBro = asRecord(extra.bro);
  const sCliModels = asRecord(sCli.models),
    eCliModels = asRecord(eCli.models);
  const dCliModels = asRecord(discovered?.cli);
  const sBroModels = asRecord(sBro.models),
    eBroModels = asRecord(eBro.models);
  const broModelKeys = [...new Set([...Object.keys(sBroModels), ...Object.keys(eBroModels), ...Object.keys(typed.bro)])];
  const offline = uniquePi(mergeLists<string>([sPi.models]));
  return {
    pi: {
      models: uniquePi(mergeLists([discovered?.pi, offline, typed.pi])),
      thinking: mergeLists([sPi.thinking, ePi.thinking]),
      offline,
    },
    cli: {
      agents: mergeLists<CliAgent>([sCli.agents, eCli.agents], cliAgents),
      models: mergeModelMaps([dCliModels, sCliModels, eCliModels, typed.cli], cliAgents) as Record<CliAgent, string[]>,
      thinking: mergeLists([sCli.thinking, eCli.thinking]),
    },
    bro: {
      tools: mergeLists([sBro.tools, eBro.tools], BRO_TOOLS),
      providers: mergeLists([sBro.providers, eBro.providers], BRO_PROVIDERS),
      kinds: mergeLists([sBro.kinds, eBro.kinds], BRO_KINDS),
      models: mergeModelMaps([sBroModels, eBroModels, typed.bro], broModelKeys),
    },
  };
}

function lstatKind(path: string, wantDir: boolean, label: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (st.isSymbolicLink()) throw new Error(`refusing symlink: ${label}`);
  if (wantDir ? !st.isDirectory() : !st.isFile()) throw new Error(`refusing non-${wantDir ? 'directory' : 'file'}: ${label}`);
  return true;
}
function writeRoleRecord(rolesDir: string, target: string, text: string,
  expected: Record<string, unknown> | null, recheck: () => void) {
  writePrivateFile(target, text, { dotPrefix: true, beforeRename: () => {
    lstatKind(rolesDir, true, rolesDir);
    recheck();
    const exists = lstatKind(target, false, target);
    if (expected === null ? exists : !exists || !isDeepStrictEqual(json(target), expected))
      throw new Error('Role changed on disk; reopen the action');
  } });
}
