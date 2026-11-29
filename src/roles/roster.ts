/** Shared role resolution and owner role-file writes, without starting the MCP. */
import { createHash } from 'node:crypto';
import { readJsonFile as json, readDirSafe as entries, readFileBounded, readJsonBounded, writePrivateFile } from '../utils/atomic-fs.js';
import type { Job } from '../mcp/job-contracts.js';
import { jobFiles } from '../mcp/paths.js';
import { sonicLimitKeys, sonicLimits, type SonicLimits } from '../mcp/sonic-policy.js';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHIPPED_MODELS_CATALOG } from '../models/catalog.js';
import { cliAgents, type CliAgent } from './cli-kinds.js';
import {
  BILLING_EXHAUSTED_TTL_MS,
  clearExhausted,
  describePlace,
  isBillingFailure,
  isQuotaFailure,
  markExhausted,
  placeKey,
  readExhausted,
  type ExhaustedMark,
  type RolePlace,
} from './exhausted.js';
import { implicitPiProfile, isPiProfile, piProfileError, piRoleDefaults } from './pi-defaults.js';
import { registeredProject } from './projects.js';
import { readModelListCache } from './model-discovery.js';
import { HarnessSwitchError, piProviderId, readHarnessSwitches } from './harness-switches.js';

export {
  BILLING_EXHAUSTED_TTL_MS,
  clearExhausted,
  describePlace,
  isBillingFailure,
  isQuotaFailure,
  markExhausted,
  placeKey,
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
  harness: 'pi' | 'bro' | 'cli';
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
): { reason: string | null; harness?: 'pi' | 'bro' | 'cli' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { reason: 'bad run places' };
  const place = value as Partial<RolePlace>;
  const harness = normalizeHarness(place.harness);
  if (harness !== 'pi' && harness !== 'bro' && harness !== 'cli')
    return { reason: `unknown harness ${harnessToken(place.harness)}` };
  if (harness === 'pi') {
    const refusal = piPlacementRefusal(place.pi_args);
    if (refusal) return { reason: refusal };
    const profile = place.pi_role === undefined ? implicitPiProfile(instructions) : place.pi_role;
    if (profile === undefined || typeof profile !== 'string' || !profile.trim() || badPi(place, requireSplit) || badSkills(value))
      return { reason: 'bad pi fields' };
    if (!isPiProfile(profile)) return { reason: piProfileError };
  }
  if (harness === 'cli' && (badCli(place) || skillsOf(value) !== undefined)) return { reason: 'bad cli fields' };
  if (harness === 'bro' && (badBro(place) || skillsOf(value) !== undefined)) return { reason: 'bad bro fields' };
  if (
    ['model', 'thinking', 'effort'].some(
      (key) => place[key as keyof RolePlace] !== undefined && typeof place[key as keyof RolePlace] !== 'string'
    )
  )
    return { reason: 'bad model/thinking/effort' };
  return { reason: null, harness };
}
const refusedPlacement = (place: Partial<RolePlace> | null | undefined) =>
  place?.harness === 'pi' && !!piPlacementRefusal(place.pi_args);
const localPlace = (harness?: RolePlace['harness']) => harness === 'pi' || harness === 'cli';

function runReason(run: unknown, instructions: unknown, canContinue: unknown, project: boolean): string | null {
  if (!Array.isArray(run) || run.length === 0) return 'bad run places';
  let needsContinue = false;
  for (const item of run) {
    const checked = placeReason(item, instructions, false);
    if (checked.reason) {
      if (project && !refusedPlacement(item)) return checked.reason;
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
function roleReason(value: unknown, project = false): string | null {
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
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets)) return 'bad presets';
    const names = new Set<string>();
    for (const preset of raw.presets) {
      if (!preset || typeof preset !== 'object' || Array.isArray(preset) ||
          !validPresetName(preset.name)) return 'bad preset name';
      if (names.has(preset.name)) return `duplicate preset ${preset.name}`;
      names.add(preset.name);
      if (raw.role === 'council' && preset.name === 'main') return 'main is reserved for the main session';
      const reason = runReason(preset.run, raw.instructions, raw.role === 'council' ? false : raw.can_continue, project);
      if (reason) return `preset ${preset.name}: ${reason}`;
    }
  }
  if (raw.role === 'council') {
    if (!Array.isArray(raw.members) || raw.members.length < 2 || raw.members.length > 5 || !raw.members.every(validPresetName))
      return 'council requires 2–5 member preset names';
    if (raw.synthesizer !== undefined && !validPresetName(raw.synthesizer)) return 'bad council synthesizer';
    return null;
  }
  if (raw.run !== undefined) return runReason(raw.run, raw.instructions, raw.can_continue, project);
  const checked = placeReason(value, raw.instructions, true);
  if (checked.reason) return project && !refusedPlacement(raw) ? checked.reason : null;
  if ((checked.harness === 'pi' || checked.harness === 'cli') && typeof raw.can_continue !== 'boolean')
    return checked.harness === 'pi' ? 'bad pi fields' : 'bad cli fields';
  return null;
}
export function projectReason(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unparseable JSON';
  const raw = value as Record<string, unknown>;
  if (typeof raw.role !== 'string' || !raw.role.trim()) return 'missing role';
  if (raw.role === 'council') return 'council is only configured by the owner';
  if (raw.pool !== undefined) return 'pool is only allowed in owner role files';
  if (raw.prewalk !== undefined) return 'prewalk is only allowed in owner role files';
  if (raw.run === undefined && normalizeHarness(raw.harness) !== 'pi')
    return 'project roles are pi only in single-place format';
  const reason = roleReason(value, true);
  if (reason) return reason;
  const runs = [raw.run as RolePlace[] | undefined, ...((raw.presets ?? []) as RolePreset[]).map((p) => p.run)];
  for (const run of runs) {
    for (const place of run ?? []) {
      const harness = normalizeHarness(place.harness);
      if (harness === 'bro') return 'project roles are pi or CLI only';
      if (harness === 'cli' && Object.keys(place).some((key) => !['harness', 'agent', 'model', 'thinking'].includes(key)))
        return 'project CLI places take agent, model and thinking only';
    }
  }
  return null;
}
function normalizePlace(raw: Partial<RolePlace>, instructions: string | undefined, providerNames: ReadonlyMap<string, string>): RolePlace {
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
    if (raw.model !== undefined) place.model = canonicalPiModel(raw.model, providerNames);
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
type RefusedPlace = { index: number; reason: string };
type AuthoredRun = { refused: RefusedPlace[]; places: RolePlace[] };
function normalizeRole(parsed: Record<string, unknown>, path: string, providerNames: ReadonlyMap<string, string>,
  authoredRuns: WeakMap<RolePlace[], AuthoredRun>): Role {
  const rawInstructions = typeof parsed.instructions === 'string' ? parsed.instructions.trim() : undefined;
  const council = parsed.role === 'council';
  // Keep even an empty chain in its layer: a refusal must not uncover a lower-priority chain or preset.
  const normalizeRun = (authored: Partial<RolePlace>[], single = false) => {
    const run: RolePlace[] = [], refused: RefusedPlace[] = [], places: RolePlace[] = [];
    authored.forEach((place, index) => {
      const { reason } = placeReason(place, parsed.instructions, single);
      if (reason) refused.push({ index, reason });
      else run.push(normalizePlace(place, rawInstructions, providerNames));
      const harness = normalizeHarness(place?.harness);
      if (harness === 'pi' || harness === 'bro' || harness === 'cli') places.push({ ...place, harness });
    });
    authoredRuns.set(run, { refused, places });
    return run;
  };
  // Council keeps its file chain for display; the primary member is chosen after merging presets.
  const places = council ? (parsed.presets as RolePreset[] | undefined)?.[0]?.run ?? parsed.run : parsed.run;
  const run = Array.isArray(places) ? normalizeRun(places) : council ? [] : normalizeRun([parsed], true);
  const primary = run[0], piRole = primary?.pi_role ?? authoredRuns.get(run)?.places.find(
    (place) => place.harness === 'pi' && isPiProfile(place.pi_role))?.pi_role;
  const instructions = rawInstructions ?? (!Array.isArray(parsed.run)
    ? piRole === 'architect' ? 'oracle' : piRole ?? (primary?.harness === 'cli' ? 'implementer' : undefined)
    : undefined);
  const can_continue = run.length && run.every((place) => place.harness === 'bro') ? false : Boolean(parsed.can_continue);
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
    presets: ((parsed.presets ?? []) as RolePreset[]).map((p) => ({
      name: p.name, run: normalizeRun(p.run),
    })),
    can_continue,
    ...(typeof parsed.tab_visible === 'boolean' ? { tab_visible: parsed.tab_visible } : {}),
    ...(idle_grace_s !== undefined ? { idle_grace_s } : {}),
    ...(typeof parsed.resume_s === 'number' ? { resume_s: parsed.resume_s } : {}),
    ...(parsed.role === 'sonic' ? sonicLimits(parsed as Partial<SonicLimits>) : {}),
    source_file: path,
  };
}
function primaryFields(primary: RolePlace = { harness: 'pi' }) {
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
type ChainChoice = { preset: string | null } | { run: RolePlace[] };
export type PresetChange =
  | { op: 'select'; name: string | null }
  | { op: 'rename'; name: string }
  | { op: 'create'; name: string; run: RolePlace[] }
  | { op: 'delete' }
  | { op: 'run'; run: RolePlace[]; modelIndex?: number };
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
  bundled = fileURLToPath(new URL('../../packages/hud-mcp/', import.meta.url)),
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
  const base = load(join(bundled, 'harnesses.json'));
  const override = load(join(hudHome, 'harnesses.json'));
  const result: Record<string, HarnessDefault> = {};
  for (const name of new Set([...Object.keys(base), ...Object.keys(override)])) {
    const merged = { ...(base[name] ?? {}), ...(override[name] ?? {}) };
    const harness = normalizeHarness(merged.harness);
    if (harness !== 'pi' && harness !== 'cli' && harness !== 'bro') continue;
    if (harness === 'pi' && (badStrings(merged.pi_args) || piPlacementRefusal(merged.pi_args) ||
        (merged.model !== undefined && typeof merged.model !== 'string'))) continue;
    result[name] = {
      ...merged,
      harness,
      ...(harness === 'cli' ? { state_trust: merged.state_trust === 'turn' ? 'turn' : 'advisory' } : {}),
    } as HarnessDefault;
  }
  return result;
}
function missingCommand(place: RolePlace, has: (command: string) => boolean): string | undefined {
  if (place.harness === 'pi') return has('pi') ? undefined : 'pi';
  if (place.harness === 'cli') {
    if (!has('herdr')) return 'herdr';
    return place.agent && has(place.agent) ? undefined : place.agent ?? 'CLI agent';
  }
  return place.tool && has(place.tool) ? undefined : place.tool ?? 'browser tool';
}

export function splitPiModel(model?: string | null) {
  const slash = model?.indexOf('/') ?? -1;
  const prefix = slash > 0 ? model!.slice(0, slash) : undefined;
  return piProviderId(prefix) ? { provider: prefix, local: model!.slice(slash + 1) }
    : { provider: undefined, local: model ?? undefined };
}
export const qualifiedPiProvider = (model?: string | null) => splitPiModel(model).provider;

function piProviderNames(models: readonly string[] = []) {
  const names = new Map<string, string>();
  for (const id of [...SHIPPED_MODELS_CATALOG.harnesses.pi.offlineModels, ...models]) {
    const provider = qualifiedPiProvider(id);
    if (provider) names.set(provider.toLowerCase(), provider);
  }
  return names;
}

type PiSettings = { provider: string | null; model: string | null };
// One local, bounded read per settings signature; cache only the two routing fields.
let lastPiSettings: { path: string; signature: string; value?: PiSettings } | undefined;
function piSettings(env: NodeJS.ProcessEnv): PiSettings | undefined {
  const path = join(env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), '.pi', 'agent'), 'settings.json');
  try {
    const stat = fs.statSync(path, { bigint: true });
    if (!stat.isFile() || stat.size > 65536n) return;
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (lastPiSettings?.path === path && lastPiSettings.signature === signature) return lastPiSettings.value;
    lastPiSettings = { path, signature };
    const file = slice(path, 65536);
    if (!file || file.truncated) return;
    const data = JSON.parse(file.text) as Record<string, unknown> | null;
    const provider = data?.defaultProvider, model = data?.defaultModel;
    return (lastPiSettings.value = {
      provider: piProviderId(provider) ? provider : null,
      model: typeof model === 'string' && model ? model : null,
    });
  } catch { /* No settings evidence. An unknown provider does not block dispatch. */ }
}

/** Qualify by the first slash only; never change the local ID or infer a provider for a bare model. */
export function canonicalPiModel(model: string, names?: ReadonlyMap<string, string>): string {
  const { provider, local } = splitPiModel(model);
  const spelling = provider && names?.get(provider.toLowerCase());
  return spelling && spelling !== provider ? `${spelling}/${local}` : model;
}

function readPlacementCatalog(hudHome: string, now = Date.now()) {
  const modelLists = readModelListCache(hudHome, now, undefined, true);
  return { modelLists, providerNames: piProviderNames(modelLists?.pi) };
}

export type PlaceState = 'active' | 'standby' | 'off' | 'exhausted' | 'missing';
/** The same ordered decision is used for a live chain and the Harnesses what-if preview. */
export function evaluatePlaces<P extends { place: RolePlace; switch_ids: string[]; until?: string; missing?: string }>(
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

function routingContext(hudHome: string, env: NodeJS.ProcessEnv, now: number, exhausted = readExhausted(hudHome, now)) {
  const disabled = readHarnessSwitches(hudHome);
  const { modelLists, providerNames } = readPlacementCatalog(hudHome, now);
  const models = modelLists?.pi ?? [];
  const providers = new Map<string, number>();
  for (const id of models) {
    const provider = qualifiedPiProvider(id);
    if (!provider) continue;
    providers.set(provider, (providers.get(provider) ?? 0) + 1);
  }
  const commands = new Map<string, boolean>();
  const has = (cmd: string) => {
    if (!commands.has(cmd)) commands.set(cmd, !!executable(cmd, env));
    return commands.get(cmd)!;
  };
  let settings: { value: PiSettings | undefined } | undefined;
  return { disabled, modelLists, providers, providerNames, has, exhausted,
    settings: () => (settings ??= { value: piSettings(env) }).value };
}

export function attributePiModel(model: string | null, context: ReturnType<typeof routingContext>) {
  const settings = model === null ? context.settings() : undefined;
  if (!settings) return { effective: model, provider: qualifiedPiProvider(model) ?? null };
  const provider = settings.provider && (context.providerNames.get(settings.provider.toLowerCase()) ?? settings.provider);
  const effective = settings.model && provider ? `${provider}/${settings.model}` : settings.model;
  return { effective, provider: provider ?? qualifiedPiProvider(effective) ?? null };
}
/** Project injects bounded signature-cached readers; the MCP keeps its original readers. */
export function roleRegistry(
  hudHome: string,
  cwd: string,
  env = process.env,
  read = slice,
  list = entries,
  bundled = fileURLToPath(new URL('../../packages/hud-mcp/', import.meta.url)),
  readJson: (file: string) => unknown = json
) {
  let gate: ReturnType<typeof registeredProject> | undefined;
  function project() {
    return (gate ??= registeredProject(hudHome, cwd));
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
  const authoredRuns = new WeakMap<RolePlace[], AuthoredRun>();
  const refusedPlaces = (run: RolePlace[]) => authoredRuns.get(run)?.refused ?? [];
  function scan(): { roles: Map<string, Role>; invalid: (InvalidRole & { role?: string })[] } {
    const { providerNames } = readPlacementCatalog(hudHome);
    const layers = new Map<string, RoleLayer[]>();
    const invalid: (InvalidRole & { role?: string })[] = [];
    const take = (root: string, projectFile: boolean) => {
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
        if (namedRole(parsed) === 'general') continue; // Retired role; leave old role files untouched.
        // A council override can add a single named preset without restating the shipped defaults.
        const prior = namedRole(parsed) === 'council' && layers.get('council')?.at(-1)?.file;
        const effective = prior ? { members: prior.members, synthesizer: prior.synthesizer, instructions: prior.instructions, run: prior.run, ...parsed as Record<string, unknown> } : parsed;
        const reason = projectFile ? projectReason(effective) : roleReason(effective);
        if (reason) {
          const role = namedRole(parsed);
          invalid.push(role ? { path, reason, role } : { path, reason });
          continue;
        }
        const raw = parsed as RoleLayer['raw'];
        const definition = normalizeRole(effective as Record<string, unknown>, path, providerNames, authoredRuns);
        const reasons = [definition.run, ...(definition.presets ?? []).map(preset => preset.run)]
          .flatMap(run => refusedPlaces(run).map(place => place.reason));
        for (const reason of new Set(reasons)) invalid.push({ path, role: definition.role, reason });
        const stack = layers.get(definition.role) ?? [];
        stack.push({ file: definition, raw });
        layers.set(definition.role, stack);
      }
    };
    const info = project();
    take(join(bundled, 'roles'), false);
    const optional = new Set([...layers].filter(([, stack]) => stack.at(-1)!.raw.optional === true).map(([name]) => name));
    const ownerRoot = join(hudHome, 'roles');
    take(ownerRoot, false);
    const optedIn = new Set([...optional].filter((name) => dirname(layers.get(name)!.at(-1)!.file.source_file) === ownerRoot));
    let switches: Record<string, boolean> = {};
    if (optional.size) {
      try { switches = readRoleSwitches(switchesFile); }
      catch { invalid.push({ path: switchesFile, reason: 'invalid role switches' }); }
    }
    if (info.registered) {
      take(join(info.root, '.hud', 'roles'), true);
      const names = allowed(join(info.root, '.hud', 'project.json'));
      if (names) for (const name of layers.keys()) if (!names.has(name)) layers.delete(name);
    }
    const roles = new Map<string, Role>();
    for (const [name, stack] of layers) {
      const { file, raw } = stack.at(-1)!;
      const merged = mergePresets(stack);
      const presets = [...merged.values()].map(({ preset }) => preset);
      const selected = raw.active_preset ? merged.get(raw.active_preset)?.preset : undefined;
      let role = { ...file, presets };
      if (file.members) {
        // Council dispatch resolves its members separately; the roster shows one preset for editing.
        const displayed = selected ?? merged.get(file.members[0])?.preset ?? presets[0];
        if (!displayed) { invalid.push({ role: name, path: file.source_file, reason: 'council has no presets' }); continue; }
        role = { ...role, ...primaryFields(displayed.run[0]), run: displayed.run };
      } else if (selected) {
        // Launch fields follow the effective chain; the winning file still owns the role metadata.
        const { role: name, instructions, mcp_servers, idle_grace_s, resume_s, source_file, routing } = file;
        role = { role: name, instructions, mcp_servers, idle_grace_s, resume_s, source_file, routing, presets, run: selected.run,
          can_continue: (!selected.run.length || selected.run.some((p) => p.harness !== 'bro')) && Boolean(raw.can_continue),
          ...primaryFields(selected.run[0]!), ...(name === 'sonic' ? sonicLimits(file) : {}) };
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
      role.preset = file.members ? presets.find(p => p.run === role.run)?.name ?? null
        : raw.active_preset === undefined ? currentPreset(role) : selected?.name ?? null;
      if (raw.active_preset && !selected) role.preset_missing = raw.active_preset;
      if (optional.has(name)) role.optionalEnabled = Object.hasOwn(switches, name) ? switches[name] : optedIn.has(name);
      sources.set(role, { layers: stack, presets: merged });
      roles.set(name, role);
    }
    return { roles, invalid };
  }
  function roles(includeOff = false): Map<string, Role> {
    const found = scan().roles;
    if (!includeOff) for (const [name, role] of found) if (role.optionalEnabled === false) found.delete(name);
    return found;
  }
  function setOptionalRoleEnabled(name: string, enabled: boolean): void {
    if (roles(true).get(name)?.optionalEnabled === undefined) throw new Error('not an optional role');
    const switches = readRoleSwitches(switchesFile);
    if (switches[name] === enabled) return;
    const text = JSON.stringify({ ...switches, [name]: enabled }, null, 2) + '\n';
    if (Buffer.byteLength(text) > ROLE_SWITCH_LIMIT) throw new Error('Role switch file is too large');
    writePrivateFile(switchesFile, text);
  }
  function invalid(): InvalidRole[] {
    return scan().invalid.map(({ path, reason }) => ({ path, reason }));
  }
  /** Last invalid file that names this role; callers ask only when no valid file defines it. */
  function invalidRole(name: string): InvalidRole | undefined {
    const item = scan().invalid.filter((item) => item.role === name).at(-1);
    if (item) return { path: item.path, reason: item.reason };
  }
  function chainSource(role: Role) {
    const stored = sources.get(role);
    return role.preset && stored?.presets.get(role.preset)?.preset.run === role.run
      ? stored.presets.get(role.preset)!.path : role.source_file;
  }
  function revision(role: Role) {
    return createHash('sha256').update(JSON.stringify(sources.get(role)!.layers.map(({ file, raw }) => [file.source_file, raw]))).digest('hex');
  }
  function placeDetails(role: Role, place: RolePlace, providerNames: ReadonlyMap<string, string>, source = chainSource(role)) {
    const profile = place.pi_role ?? implicitPiProfile(role.instructions);
    const defaults = place.harness === 'pi' && isPiProfile(profile) ? piRoleDefaults[profile] : undefined;
    const effective = (key: 'model' | 'thinking') => {
      if (place[key] !== undefined) return { value: place[key]!, source };
      const value = defaults?.[key];
      return { value: key === 'model' && value !== undefined ? canonicalPiModel(value, providerNames) : value ?? null,
        source: value ? `pi_role:${profile}` : null };
    };
    const model = effective('model'),
      thinking = effective('thinking');
    const state_trust =
      place.harness === 'cli'
        ? harnessDefaults(hudHome, bundled, readJson)[place.agent!]?.state_trust ?? 'advisory'
        : undefined;
    return { model, thinking, state_trust };
  }
  const routing = (now = Date.now(), exhausted?: ReturnType<typeof readExhausted>) => routingContext(hudHome, env, now, exhausted);
  function assignment(role: Role, nowMs = Date.now(), overrideModel?: string, context = routing(nowMs), choice?: ChainChoice,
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
      }
    }
    const evaluated = evaluatePlaces(run.map((configured, index) => {
      const overridden = overrideModel !== undefined && configured.harness !== 'bro';
      const place = { ...configured };
      if (overridden) place.model = overrideModel;
      if (place.harness === 'pi' && place.model !== undefined) place.model = canonicalPiModel(place.model, context.providerNames);
      const details = placeDetails(role, place, context.providerNames, source);
      if (overridden) details.model.source = 'hud_create';
      const provider = place.harness === 'pi' ? attributePiModel(details.model.value, context).provider : undefined;
      const provider_source = !provider ? undefined : details.model.value === null ? 'pi_settings'
        : place.model === undefined ? 'pi_role' : 'model';
      // Pi settings attribute an external default; they do not change the HUD's model argument or its existing quota key.
      const key = placeKey(place, details.model.value);
      const mark = context.exhausted.get(key);
      const switch_ids = place.harness === 'pi' ? provider ? ['pi', `pi:${provider}`] : ['pi']
        : place.harness === 'cli' ? [`cli:${place.agent}`] : [`bro:${place.tool}`];
      return { index, place, ...details,
        key, until: mark?.until, quota_reason: mark?.reason,
        missing: role.role === 'sonic' && place.harness !== 'pi' ? 'headless pi place for sonic'
          : missingCommand(place, context.has), switch_ids, provider, provider_source };
    }), context.disabled, overrideModel !== undefined && !inheritedModel);
    const chosen = evaluated.find((entry) => entry.state === 'active') ?? null;
    const activeEntry = chosen ?? evaluated[0];
    const active = activeEntry?.place ?? { harness: role.harness };
    const { model, thinking } = activeEntry ?? { model: { value: null, source: null }, thinking: { value: null, source: null } };
    return {
      ...role,
      harness: active.harness,
      pi_role: active.harness === 'pi' ? (active.pi_role ?? role.instructions) : undefined,
      split: active.harness === 'pi' ? (active.split ?? false) : undefined,
      skills: active.harness === 'pi' ? active.skills : undefined,
      tool: active.harness === 'bro' ? active.tool : undefined,
      provider: active.harness === 'bro' ? active.provider : undefined,
      effort: active.harness === 'bro' ? active.effort : undefined,
      kind: active.harness === 'bro' ? active.kind : undefined,
      args: active.harness === 'cli' ? active.args : undefined,
      can_continue: active.harness === 'bro' || role.role === 'sonic' ? false : canContinue,
      model: model.value,
      thinking: thinking.value,
      model_source: model.source,
      thinking_source: thinking.source,
      agent: active.harness === 'cli' ? active.agent : undefined,
      ...(active.harness === 'cli' ? { state_trust: activeEntry?.state_trust } : {}),
      accepts_options: [
        ...(role.members ? ['members', 'synthesizer'] : []),
        ...(role.role !== 'council' ? [
          'on',
          ...((role.presets?.length ?? 0) > 0 ? ['preset'] : []),
          ...(active.harness === 'bro' ? [] : ['model', 'thinking']),
        ] : []),
        ...(role.members ? [] : active.harness === 'pi' ? [...piSwitches, 'pi_args'] : active.harness === 'bro' && active.tool === 'jev-flow' ? ['kind'] : []),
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
    };
  }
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
  /** Show only usable places in the editor, without migrating any authored launch fields. */
  function editableRun(role: Role, named?: string): RolePlace[] {
    const { layers, presets } = sources.get(role)!;
    const layer = layers.at(-1)!;
    const name = named ?? currentPreset(role);
    const saved = name === null ? undefined : presets.get(name);
    // Legacy equality labels the file chain, but doesn't make the normalized preset its source.
    const selected = saved && (named !== undefined || saved.preset.run === role.run) ? saved : undefined;
    const instructions = typeof layer.raw.instructions === 'string' ? layer.raw.instructions.trim() : undefined;
    const run = selected?.preset.run ?? role.run;
    const refused = new Set(refusedPlaces(run).map(p => p.index));
    return (selected?.raw.run ?? fileRun(layer.raw)).filter((_, i) => !refused.has(i)).map((p, i) => {
      const configured = run[i]!;
      return { ...p, harness: configured.harness,
        ...(configured.harness === 'pi' && p.pi_role === undefined && configured.pi_role !== instructions ? { pi_role: configured.pi_role } : {}) };
    });
  }
  function retainRefused(run: RolePlace[], authored: RolePlace[], configured: RolePlace[]) {
    const next = [...run];
    for (const { index } of refusedPlaces(configured)) next.splice(index, 0, authored[index]!);
    return next;
  }
  function savePreset(role: Role, change: PresetChange) {
    const { layers, presets } = sources.get(role)!;
    const { file, raw } = layers.at(-1)!;
    const roleName = role.role, rolesDir = join(hudHome, 'roles');
    if (!VALID_ROLE.test(roleName)) throw new Error('invalid role name');
    const owner = dirname(file.source_file) === rolesDir;
    if (!owner && dirname(file.source_file) !== join(bundled, 'roles')) throw new Error('the project file is in force: o opens it');
    const target = owner ? file.source_file : join(rolesDir, `${roleName}.json`);
    lstatKind(rolesDir, true, rolesDir);
    if (!owner && lstatKind(target, false, target)) throw new Error('owner role path is occupied');
    if (!lstatKind(file.source_file, false, file.source_file) || !isDeepStrictEqual(json(file.source_file), raw))
      throw new Error('role changed on disk; reopen the action');
    const next = { ...raw };
    if (!owner) { delete next.presets; delete next.hidden_presets; }
    const active = currentPreset(role);
    const patchModel = (place: RolePlace, model: string | undefined) => {
      const next = { ...place };
      if (model === undefined) delete next.model;
      else next.model = model;
      return next;
    };
    if (change.op === 'run' || change.op === 'create') {
      if (!change.run.length) throw new Error('invalid role places: bad run places');
      for (const place of change.run) {
        const { reason } = placeReason(place, file.instructions, false);
        if (reason) throw new Error(`invalid role places: ${reason}`);
      }
    }
    const editedRun = (edit: Extract<PresetChange, { op: 'run' }>, authored: RolePlace[], configured: RolePlace[]) => {
      if (edit.modelIndex === undefined) return retainRefused(edit.run, authored, configured);
      const refused = new Set(refusedPlaces(configured).map(p => p.index));
      let index = 0;
      return authored.map((p, i) => !refused.has(i) && index++ === edit.modelIndex
        ? patchModel(p, edit.run[edit.modelIndex]?.model) : p);
    };
    if (change.op === 'select') {
      if (change.name !== null && !presets.has(change.name)) throw new Error('preset not found');
      if (raw.active_preset === change.name) return;
      next.active_preset = change.name;
    } else if (change.op === 'run' && (!(raw.active_preset || role.members) || active === null)) {
      if (change.modelIndex !== undefined) {
        if (Array.isArray(raw.run)) next.run = editedRun(change, fileRun(raw), file.run);
        else {
          const model = change.run[change.modelIndex]?.model;
          if (model === undefined) delete next.model;
          else next.model = model;
        }
      } else {
        if (raw.active_preset !== undefined) next.active_preset = null;
        replaceFileRun(next, editedRun(change, fileRun(raw), file.run), file.instructions);
      }
    } else {
      const local = [...(next.presets ?? [])];
      const saved = active === null ? undefined : presets.get(active);
      if (change.op === 'rename' || change.op === 'delete') {
        if (active === null) throw new Error('choose a named preset first');
        const at = local.findIndex((p) => p.name === active);
        if (at >= 0) local.splice(at, 1);
        const inherited = mergePresets(owner ? layers.slice(0, -1) : layers).has(active);
        if (inherited && !next.hidden_presets?.includes(active)) next.hidden_presets = [...(next.hidden_presets ?? []), active];
      }
      if (change.op === 'delete') {
        next.active_preset = null;
      } else {
        const name = change.op === 'run' ? active! : change.name;
        if (!validPresetName(name)) throw new Error('bad preset name');
        if (change.op !== 'run' && presets.has(name)) throw new Error('preset name already exists');
        // Rename the saved definition, not a legacy file chain which only compares equal to it.
        const run = change.op === 'rename' ? retainRefused(editableRun(role, active!), saved!.raw.run, saved!.preset.run)
          : change.op === 'run' ? editedRun(change, saved!.raw.run, saved!.preset.run) : change.run;
        const updated = { ...(change.op === 'run' || change.op === 'rename' ? saved?.raw : undefined), name, run };
        const at = local.findIndex((p) => p.name === name);
        if (at < 0) local.push(updated);
        else local[at] = updated;
        if (change.op !== 'run' || !role.members) next.active_preset = name;
      }
      if (local.length || next.presets !== undefined) next.presets = local;
    }
    if (!role.members && next.can_continue === undefined && next.presets?.some(p =>
      p.run.some(place => localPlace(placeReason(place, next.instructions, false).harness)))) next.can_continue = false;
    writeRoleRecord(rolesDir, target, next, owner ? raw : null);
  }
  return { roles, invalid, invalidRole, assignment, routing, placeDetails, convention, project, projectConfigIgnored,
    revision, editableRun, refusedPlaces, authoredPlaces: (run: RolePlace[]) => authoredRuns.get(run)?.places ?? [], savePreset, setOptionalRoleEnabled };
}

const ROLE_SWITCH_LIMIT = 64 * 1024;
function readRoleSwitches(path: string): Record<string, boolean> {
  let raw: unknown;
  try { raw = readJsonBounded(path, ROLE_SWITCH_LIMIT); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.values(raw).some((value) => typeof value !== 'boolean'))
    throw new Error('invalid role switches');
  return raw as Record<string, boolean>;
}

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
function typedRoleModels(
  hudHome: string,
  safe: (file: string) => Record<string, unknown>,
  list: (directory: string) => string[],
  providerNames: ReadonlyMap<string, string>
): { pi: string[]; cli: Record<string, string[]>; bro: Record<string, string[]> } {
  const pi: string[] = [];
  const cli: Record<string, string[]> = {};
  const bro: Record<string, string[]> = {};
  const rolesDir = join(hudHome, 'roles');
  let names: string[] = [];
  try {
    names = list(rolesDir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return { pi, cli, bro };
  }
  for (const name of names) {
    const parsed = safe(join(rolesDir, name));
    const places = Array.isArray(parsed.run) ? parsed.run : [parsed];
    for (const item of places) {
      const place = asRecord(item);
      const harness = normalizeHarness(place.harness);
      let model = typeof place.model === 'string' ? place.model : undefined;
      if (harness === 'pi') {
        if (model && !placeReason(place, parsed.instructions, !Array.isArray(parsed.run)).reason)
          pi.push(canonicalPiModel(model, providerNames));
        continue;
      }
      model = model?.trim();
      if (!model) continue;
      if (harness === 'cli' && typeof place.agent === 'string' && (cliAgents as readonly string[]).includes(place.agent)) {
        (cli[place.agent] ??= []).push(model);
      } else if (harness === 'bro') {
        const key = place.tool === 'jev-ask' ? place.provider : place.tool;
        if (typeof key === 'string' && key) (bro[key] ??= []).push(model);
      }
    }
  }
  return { pi, cli, bro };
}
export function placeCatalog(
  hudHome: string,
  bundled = fileURLToPath(new URL('../../packages/hud-mcp/', import.meta.url)),
  readJson: (file: string) => unknown = json,
  now = Date.now(),
  list: (directory: string) => string[] = entries,
  { modelLists: discovered, providerNames } = readPlacementCatalog(hudHome, now)
): PlaceCatalog {
  const safe = (file: string) => {
    try {
      return asRecord(readJson(file));
    } catch {
      return {};
    }
  };
  const fromBundled = safe(join(bundled, 'catalog.json'));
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
  const extra = asRecord(safe(join(hudHome, 'harnesses.json')).catalog);
  const typed = typedRoleModels(hudHome, safe, list, providerNames);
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
  const offline = mergeLists<string>([sPi.models, ePi.models]);
  return {
    pi: {
      models: mergeLists([discovered?.pi, offline, typed.pi]),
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
function replaceFileRun(next: Record<string, unknown>, run: readonly RolePlace[], instructions?: string) {
  if (!Array.isArray(next.run) && next.harness !== undefined) {
    // A single-place file becomes a run list; keep derived instructions and remove the old place keys.
    if (next.instructions === undefined && instructions !== undefined) next.instructions = instructions;
    for (const key of LEGACY_PLACE_KEYS) delete next[key];
  }
  next.run = run;
  if (next.can_continue === undefined && run.some(p => localPlace(placeReason(p, next.instructions, false).harness)))
    next.can_continue = false;
}
function writeRoleRecord(rolesDir: string, target: string, next: Record<string, unknown>, expected: Record<string, unknown> | null) {
  const err = roleReason(next);
  if (err) throw new Error(`invalid role places: ${err}`);
  writePrivateFile(target, JSON.stringify(next, null, 2) + '\n', { dotPrefix: true, beforeRename: () => {
    lstatKind(rolesDir, true, rolesDir);
    const exists = lstatKind(target, false, target);
    if (expected === null ? exists : !exists || !isDeepStrictEqual(json(target), expected))
      throw new Error('Role changed on disk; reopen the action');
  } });
}
