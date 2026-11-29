/**
 * The Control plane's two halves: what it shows of where each role runs (`controlFacts`, read-only, for the collector)
 * and what a key there does (`editPlaces` / `editPreset` write the owner role or clear a quota mark).
 * The next `hud_create` reads the same files, so what the page shows is
 * what that call uses.
 */
import * as fs from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHIPPED_MODELS_CATALOG } from '../models/catalog.js';
import { cliAgents } from './cli-kinds.js';
import { isModelToken, modelSourceStatus, type ModelListCache } from './model-discovery.js';
import { implicitPiProfile } from './pi-defaults.js';
import { missingRepairPreset } from './repair-preset.js';
import {
  clearExhausted,
  currentPreset,
  validPresetName,
  BRO_TOOLS,
  evaluatePlaces,
  qualifiedPiProvider,
  piProviderSwitch,
  placeKey,
  switchIds,
  switchRevision,
  placeReason,
  readRoster,
  RefusedRoleEdit,
  type RefusedPlace,
  type ChainIntent,
  type DraftField,
  type SlotIntent,
  type PresetChange,
  type HarnessDefault,
  type PlaceCatalog,
  type PlaceState,
  type Role,
  type RolePlace,
} from './resolved-place/index.js';
export { placeSwitch } from './resolved-place/index.js';

type Registry = ReturnType<typeof readRoster>['registry'];
const BUNDLED = fileURLToPath(new URL('../../packages/hud-mcp/', import.meta.url));

export type { PlaceState };
export interface PlaceFact {
  harness: RolePlace['harness'];
  /** `pi`, an agent (`agy`), or a browser place (`chatgpt`, `gemini`, `aistudio`, `flow`). */
  label: string;
  model: string | null;
  thinking: string | null;
  inheritedThinking?: boolean;
  kind?: 'image' | 'video';
  /** `active` is where the next `hud_create` runs. A real quota mark can coexist with `off`. */
  state: PlaceState;
  until?: number;
  offBy?: string;
  missing?: string;
  /** null = an unattributable pi provider; undefined = not a pi place. */
  provider?: string | null;
  piModel?: {
    current: string | null;
    isDefault: boolean;
    defaultId: string | null;
    defaultSource?: 'from pi role' | 'from pi settings';
    defaultOff: boolean;
    defaultUntil?: number;
  };
}
export interface RoleFact {
  role: string;
  /** The role file in force; `o` opens it. */
  path: string;
  /** Whose file that is: the shipped `default`, `yours` under `$HUD_HOME/roles`, or the `project`'s. */
  source: 'default' | 'yours' | 'project';
  /** `project` roles come from the project's own `.hud/roles`, which wins and is never written here. */
  group: 'roles' | 'project' | 'browser';
  optionalEnabled?: boolean;
  places: PlaceFact[];
  /** Null means the file chain; legacy equality can supply a displayed name. */
  preset?: string | null;
  /** Any refused place in the file chain or its effective named presets locks the role in Roles. */
  refused?: RefusedPlace[];
  presets?: { name: string; next: string | null; offBy?: string; places?: PlaceFact[] }[];
  fileChain?: PlaceFact[];
  chainPath?: string;
  missingPreset?: string;
  missingRepairPreset?: string;
  revision?: string;
  switches?: string;
  editor?: { places: DraftPlace[]; targets: DraftPlace[] };
}
export interface DraftPlace {
  fact: PlaceFact;
  intent: SlotIntent;
  fields: SlotIntent['fields'];
  destination: Pick<RolePlace, 'harness' | 'agent' | 'tool' | 'provider'>;
  replaceable: boolean;
  target: string;
  switch_ids: string[];
  key: string;
  clear?: { model: string | null; thinking: string | null; provider: string | null };
}
export interface HarnessFact {
  name: string;
  ok: boolean;
}
export interface HarnessSwitchFact {
  id: string;
  name: string;
  group: 'runner' | 'cli' | 'browser' | 'provider';
  off: boolean;
  present: boolean;
  runnerOff?: boolean;
  models?: number;
  sites?: readonly string[];
  uses: { role: string; preset: string | null; index: number; next: string | null; switchedNext: string | null }[];
}
/** The enabled pi groups, and the separate CLI/browser catalogs the picker works from. */
export interface ModelLists {
  pi: string[];
  piFacts?: ModelListCache['piFacts'];
  piExhausted?: Record<string, number>;
  piStatus?: { fetchedAt?: number; failed: boolean; offline: boolean; empty: boolean; runnerOff: boolean };
  cliStatus?: Partial<Record<'agy' | 'grok', ReturnType<typeof modelSourceStatus>>>;
  cli: Record<string, string[]>;
  bro: Record<string, string[]>;
  editor?: {
    off: string[];
    quota: Record<string, number>;
    piThinking: string[];
    cliThinking: string[];
    broThinking?: string[];
    flowKinds: NonNullable<RolePlace['kind']>[];
  };
}
export interface ControlFacts {
  roles: RoleFact[];
  harnesses: HarnessFact[];
  harnessSwitches: HarnessSwitchFact[];
  models: ModelLists;
}

const FIRST = ['imp', 'reviewer', 'sonic', 'oracle', 'pro', 'flow'];
const rank = (role: string) => (FIRST.includes(role) ? FIRST.indexOf(role) : FIRST.length);
export function placeLabel(place: RolePlace): string {
  if (place.harness === 'pi') return 'pi';
  if (place.harness === 'cli') return place.agent ?? 'cli';
  if (place.tool === 'jev-ask') return place.provider ?? 'jev-ask';
  return place.tool === 'jev-aistudio' ? 'aistudio' : 'flow';
}
export function placeDestination(place: Pick<PlaceFact, 'label' | 'harness' | 'provider'>): string {
  return place.harness === 'pi' && place.provider ? `pi/${place.provider}` : place.label;
}
const inside = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const projectPinned = (registry: Registry, role: Role) => {
  const info = registry.project();
  return info.registered && inside(join(info.hud_dir, 'roles'), role.source_file);
};

/** Every role with each place's state, and which harnesses this machine has. */
export function controlFacts(
  registry: Registry,
  hudHome: string,
  now: number,
  snapshot = registry.snapshot(now),
  repairPreset = snapshot.context.policy.repairPreset,
): ControlFacts {
  const roles: RoleFact[] = [];
  const { context, catalog, configured } = snapshot;
  const { disabled, has, providers, modelLists, table } = context;
  const referenced = new Set([...providers.keys()].map(piProviderSwitch));
  const uses = new Map<string, HarnessSwitchFact['uses']>();
  const destination = (p?: { place: RolePlace; provider?: string | null }) =>
    p ? placeDestination({ ...p.place, label: placeLabel(p.place), provider: p.provider }) : null;
  for (const role of configured.values()) {
    const pinned = projectPinned(registry, role);
    const refused = registry.roleRefusals(role);
    const identity = {
      role: role.role, path: role.source_file,
      source: pinned ? 'project' : inside(join(hudHome, 'roles'), role.source_file) ? 'yours' : 'default',
      group: pinned ? 'project' : browserOnly(role.run) ? 'browser' : 'roles',
      refused,
      ...(role.optionalEnabled === undefined ? {} : { optionalEnabled: role.optionalEnabled }),
    } satisfies Omit<RoleFact, 'places'>;
    if (role.optionalEnabled === false) {
      roles.push({ ...identity, places: [], revision: registry.revision(role) });
      continue;
    }
    const assigned = registry.assignment(role, now, undefined, context);
    const toFact = (entry: Pick<(typeof assigned.places)[number], 'place' | 'model' | 'thinking' | 'provider' | 'state' | 'until' | 'missing' | 'off_by'>,
      collect = true, clear = registry.placeView(role, entry.place, context).clearModel): PlaceFact => {
      const { place, model, thinking, provider, state, until, missing, off_by } = entry;
      if (collect && provider) referenced.add(piProviderSwitch(provider));
      const piModel: PlaceFact['piModel'] = clear && {
        current: place.model === undefined ? clear.display : model.value,
        isDefault: place.model === undefined, defaultId: clear.display,
        ...(clear.display ? { defaultSource: clear.model.value !== null ? 'from pi role' : 'from pi settings' } : {}),
        defaultOff: clear.off,
        ...(clear.mark ? { defaultUntil: Date.parse(clear.mark.until) } : {}),
      };
      return {
        harness: place.harness, label: placeLabel(place), model: model.value, thinking: thinking.value, state,
        ...(thinking.value && place.thinking === undefined ? { inheritedThinking: true } : {}),
        ...(piModel ? { piModel } : {}),
        ...(place.kind ? { kind: place.kind } : {}),
        ...(provider === undefined ? {} : { provider }),
        ...(until ? { until: Date.parse(until) } : {}),
        ...(off_by ? { offBy: off_by } : {}),
        ...(missing ? { missing } : {}),
      };
    };
    const places = assigned.places.map((entry) => toFact(entry));
    const next = destination(assigned.places.find((p) => p.state === 'active'));
    for (const id of new Set(assigned.places.flatMap((p) => p.switch_ids))) {
      const changed = new Set(disabled);
      if (!changed.delete(id)) changed.add(id);
      const switched = evaluatePlaces(assigned.places, changed).find((p) => p.state === 'active');
      const list = uses.get(id) ?? [];
      list.push({ role: role.role, preset: assigned.preset, index: assigned.places.findIndex((p) => p.switch_ids.includes(id)),
        next, switchedNext: destination(switched) });
      uses.set(id, list);
    }
    const editorPlace = ({ resolved, ...view }: ReturnType<Registry['draftTarget']>, base?: PlaceFact): DraftPlace => {
      const { key, switch_ids, mark, clearModel, provider, missing } = resolved;
      const fact = base ?? toFact(evaluatePlaces([{ ...resolved, provider, missing, until: mark?.until }], disabled)[0]!, false, clearModel);
      const clear = clearModel && { model: clearModel.model.value, thinking: clearModel.thinking.value, provider: clearModel.provider };
      return { ...view, fact, key, switch_ids, clear };
    };
    const editor = pinned || refused.length ? undefined : {
      places: registry.draftRun(role, context).map((slot, i) => editorPlace(slot, places[i])),
      targets: harnessOptions(role, table, catalog, BUNDLED).map(record =>
        editorPlace(registry.draftTarget(role, context, record))),
    };
    roles.push({
      ...identity,
      editor,
      places,
      preset: assigned.preset,
      missingPreset: assigned.preset_missing,
      missingRepairPreset: refused.length ? undefined : missingRepairPreset(role, repairPreset),
      chainPath: assigned.chain_source_file,
      revision: registry.revision(role),
      switches: switchRevision(disabled),
      presets: (role.presets ?? []).map(({ name, run }) => {
        const reviewed = run === role.run ? assigned : registry.assignment(role, now, undefined, context, { preset: name });
        return { name, next: destination(reviewed.places.find((p) => p.state === 'active')),
          places: reviewed === assigned ? places : reviewed.places.map((entry) => toFact(entry)),
          ...(reviewed.places.length && reviewed.places.every((p) => p.state === 'off') ? { offBy: [...new Set(reviewed.places.map((p) => p.off_by))].join(' ') } : {}) };
      }),
      fileChain: role.presets?.some((p) => p.run === role.run)
        ? registry.assignment(role, now, undefined, context, { preset: null }).places.map((entry) => toFact(entry)) : places,
    });
  }
  roles.sort((a, b) => rank(a.role) - rank(b.role) || a.role.localeCompare(b.role));
  const sites = { 'jev-ask': ['chatgpt', 'gemini'], 'jev-aistudio': ['argon'], 'jev-flow': ['flow'] };
  const ids = new Set(['pi', ...[...cliAgents].sort().map((id) => `cli:${id}`), ...BRO_TOOLS.map((id) => `bro:${id}`),
    ...[...referenced].sort(), ...disabled]);
  const harnessSwitches: HarnessSwitchFact[] = [...ids].map((id) => {
    const colon = id.indexOf(':'), prefix = id.slice(0, colon);
    const name = id.slice(colon + 1), group = id === 'pi' ? 'runner' : prefix === 'cli' ? 'cli' : prefix === 'bro' ? 'browser' : 'provider';
    const present = group === 'provider' ? providers.has(name) : group === 'runner' ? has('pi')
      : group === 'cli' ? cliAgents.includes(name as (typeof cliAgents)[number]) && has(name)
      : BRO_TOOLS.includes(name as (typeof BRO_TOOLS)[number]) && has(name);
    return { id, name, group, off: disabled.has(id), present, uses: uses.get(id) ?? [],
      ...(group === 'provider' ? { models: providers.get(name), runnerOff: disabled.has('pi') } : {}),
      ...(group === 'browser' ? { sites: sites[name as keyof typeof sites] } : {}),
    };
  });
  return {
    roles,
    models: {
      pi: disabled.has('pi') ? [] : (modelLists?.pi === undefined ? catalog.pi.offline : context.models).filter((id) => {
        const provider = qualifiedPiProvider(id);
        return !!provider && isModelToken(id) && !disabled.has(piProviderSwitch(provider));
      }),
      piFacts: context.piFacts,
      piExhausted: Object.fromEntries([...context.exhausted].flatMap(([key, mark]) =>
        key.startsWith('pi:') ? [[key.slice(3), Date.parse(mark.until)]] : [])),
      piStatus: { ...modelSourceStatus(modelLists, 'pi'), offline: modelLists?.pi === undefined,
        empty: modelLists?.pi?.length === 0, runnerOff: disabled.has('pi') },
      cliStatus: { agy: modelSourceStatus(modelLists, 'agy'), grok: modelSourceStatus(modelLists, 'grok') },
      cli: catalog.cli.models, bro: catalog.bro.models,
      editor: { off: [...disabled], quota: Object.fromEntries([...context.exhausted].map(([id, mark]) => [id, Date.parse(mark.until)])),
        piThinking: catalog.pi.thinking, cliThinking: catalog.cli.thinking, broThinking: [...SHIPPED_MODELS_CATALOG.harnesses.bro.thinking], flowKinds: catalog.bro.kinds },
    },
    harnessSwitches,
    harnesses: [
      { name: 'pi', ok: has('pi') },
      ...catalog.cli.agents.map((name) => ({ name, ok: has('herdr') && has(name) })),
      ...catalog.bro.tools.map((name) => ({ name, ok: has(name) })),
    ],
  };
}

/** The models a place can be given (its harness's merged list); a Flow place has none, it picks a kind. */
export function placeModels(place: PlaceFact, lists: ModelLists): string[] | undefined {
  if (place.harness === 'pi') return lists.pi;
  if (place.harness === 'cli') return lists.cli[place.label] ?? [];
  return place.label === 'flow' ? undefined : lists.bro[place.label === 'aistudio' ? 'jev-aistudio' : place.label] ?? [];
}

/** A place's row id on the Control plane page: the role and the place's index in its run list. */
export const placeItem = (role: string, index: number) => `project:role:${role}:${index}`;

export type PlaceOp = 'preset' | 'clear';
type EditEvidence = Pick<RoleFact, 'revision' | 'switches'>;
export interface PlaceEdit {
  role: string;
  /** The place under the cursor: 0 is the primary, the rest are fallbacks in order. */
  index: number;
  op: PlaceOp;
  /** Which way presets cycle; forward when absent. */
  step?: 1 | -1;
  revision?: string;
  switches?: string;
}
/** `message` is a panel word (through `t()`); `reason` is the system's own text. `index` is where the cursor goes. */
export interface EditOutcome {
  ok: boolean;
  message?: string;
  reason?: string;
  refused?: RefusedPlace[];
  index?: number;
  preset?: string | null;
}
export const ROLE_READ_ONLY = 'Role is read-only until its file is fixed';
const editFailure = (error: unknown): EditOutcome => error instanceof RefusedRoleEdit
  ? { ok: false, message: ROLE_READ_ONLY, reason: error.message, refused: error.refused }
  : error instanceof Error && (error.message === 'Harness switches changed; reopen the action' ||
    error.message === 'Target offer changed; reopen the action')
    ? { ok: false, message: error.message }
    : { ok: false, message: 'could not save the change', reason: error instanceof Error ? error.message : String(error) };
export type PresetEdit = { role: string } & EditEvidence & (Exclude<PresetChange, { op: 'run' | 'create' }> | ChainIntent);
export function editPreset(hudHome: string, cwd: string, env: NodeJS.ProcessEnv,
  edit: PresetEdit | ({ role: string } & EditEvidence & PresetChange), bundled = BUNDLED): EditOutcome {
  try {
    const now = Date.now(), { registry, configured } = readRoster(hudHome, cwd, now, { env, bundled });
    const role = configured.get(edit.role);
    if (!role) return { ok: false, message: 'role not found' };
    registry.assertEditable(role);
    if (role.optionalEnabled === false) return { ok: false, message: 'role not found' };
    if (projectPinned(registry, role)) return { ok: false, message: 'the project file is in force: o opens it' };
    if ((edit.op === 'draft' || edit.revision !== undefined) && edit.revision !== registry.revision(role))
      return { ok: false, message: 'Role changed on disk; reopen the action' };
    if (edit.op === 'create' || edit.op === 'rename') {
      if (!validPresetName(edit.name)) return { ok: false, message: 'bad preset name' };
      if (role.presets?.some((p) => p.name === edit.name)) return { ok: false, message: 'preset name already exists' };
    }
    registry.saveRoleEdit(role, edit.revision ?? registry.revision(role), edit, now, edit.switches,
      (context, catalog) => harnessOptions(role, context.table, catalog, bundled));
    return { ok: true, preset: edit.op === 'run' || edit.op === 'model' ? undefined : edit.op === 'delete' ? null : edit.name };
  } catch (error) {
    return editFailure(error);
  }
}

const instructionsFile = (role: Role, bundled: string) => {
  const name = role.instructions ?? role.role;
  return /^[A-Za-z0-9._-]+$/.test(name) ? join(bundled, 'instructions', `${name}.md`) : null;
};
function fromTable(entry: HarnessDefault | undefined, place: RolePlace): RolePlace {
  const out: Record<string, unknown> = { ...place };
  for (const key of ['model', 'thinking', 'effort', 'kind'] as const) if (entry?.[key] !== undefined) out[key] = entry[key];
  return out as unknown as RolePlace;
}
/** The places a role can run on, in the harness table's order for a usable chain. */
const browserOnly = (run: RolePlace[]) => run.length > 0 && run.every((p) => p.harness === 'bro');
function harnessOptions(role: Role, table: Record<string, HarnessDefault>, catalog: PlaceCatalog, bundled: string): RolePlace[] {
  return targetOptions(role, table, catalog, bundled).filter(place => !placeReason(place, role.instructions, false).reason);
}
function targetOptions(role: Role, table: Record<string, HarnessDefault>, catalog: PlaceCatalog, bundled: string): RolePlace[] {
  if (browserOnly(role.run)) {
    const flow = role.run.every((p) => p.tool === 'jev-flow');
    return flow ? [fromTable(table.flow, { harness: 'bro', tool: 'jev-flow' })] : [
      ...catalog.bro.providers.map((provider) => fromTable(table[provider], { harness: 'bro', tool: 'jev-ask', provider })),
      fromTable(table.argon, { harness: 'bro', tool: 'jev-aistudio' }),
    ];
  }
  const options: RolePlace[] = [];
  const piRole = role.run.find((p) => p.harness === 'pi')?.pi_role ?? role.instructions ??
    role.presets?.flatMap((p) => p.run).find((p) => p.harness === 'pi')?.pi_role;
  if (piRole) options.push({ harness: 'pi', pi_role: implicitPiProfile(piRole), split: false });
  const file = instructionsFile(role, bundled);
  if (role.role !== 'sonic' && file && fs.existsSync(file))
    for (const agent of catalog.cli.agents) options.push(fromTable(table[agent], { harness: 'cli', agent }));
  return options;
}
export function editDraftField(place: DraftPlace, field: DraftField, value?: string): DraftPlace {
  if (place.fields?.[field] === value) return place;
  const { clear, destination } = place, fact = { ...place.fact };
  const next = { ...place, fact, fields: { ...place.fields, [field]: value },
    intent: { ...place.intent, fields: { ...place.intent.fields, [field]: value ?? null } } };
  if (field === 'model') {
    fact.model = value ?? clear?.model ?? null;
    if (fact.piModel) {
      fact.provider = (value === undefined ? clear?.provider : qualifiedPiProvider(value)) ?? null;
      fact.piModel = { ...fact.piModel, current: value ?? fact.piModel.defaultId, isDefault: value === undefined };
    }
    next.key = placeKey(destination, fact.model);
    next.switch_ids = switchIds(destination, fact.provider);
  } else if (field === 'thinking') {
    fact.thinking = value ?? clear?.thinking ?? null;
    fact.inheritedThinking = value === undefined && !!fact.thinking;
  } else if (field === 'kind') fact.kind = value === 'video' ? 'video' : 'image';
  return next;
}

/** The same routing order as a saved chain, using the Control snapshot rather than doing I/O during paint. */
export function previewDraft(run: DraftPlace[], lists: ModelLists, now: number): PlaceFact[] {
  const { quota = {}, off = [] } = lists.editor ?? {};
  return evaluatePlaces(run.map(({ key, fact, switch_ids }) => {
    const mark = quota[key];
    return { place: fact, missing: fact.missing, switch_ids,
      until: mark !== undefined && mark > now ? new Date(mark).toISOString() : undefined };
  }), new Set(off)).map(({ place, state, off_by, until }) => ({ ...place, state, offBy: off_by, until: until ? Date.parse(until) : undefined }));
}
export function editPlaces(
  hudHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  edit: PlaceEdit,
  now = Date.now(),
  bundled = BUNDLED
): EditOutcome {
  const refuse = (message: string): EditOutcome => ({ ok: false, message });
  try {
    const { registry, configured, context } = readRoster(hudHome, cwd, now, { env, bundled });
    const role = configured.get(edit.role);
    if (!role) return refuse('role not found');
    registry.assertEditable(role);
    if (role.optionalEnabled === false) return refuse('role not found');
    const i = edit.index, step = edit.step ?? 1;
    if (edit.revision !== undefined && edit.revision !== registry.revision(role)) return refuse('Role changed on disk; reopen the action');
    if (edit.switches !== undefined && edit.switches !== switchRevision(context.disabled)) return refuse('Harness switches changed; reopen the action');
    // A mark is not part of a role file, so the project's file in force does not stand in the way of clearing one.
    if (edit.op === 'clear') {
      const mark = registry.assignment(role, now).places[i];
      if (!mark?.until) return refuse('not marked exhausted');
      clearExhausted(hudHome, mark.key, now);
      return { ok: true, index: i };
    }
    if (projectPinned(registry, role)) return refuse('the project file is in force: o opens it');
    const presets = role.presets ?? [];
    if (!presets.length) return { ok: true, index: i };
    const at = presets.findIndex((p) => p.name === currentPreset(role));
    const next = presets[at < 0 ? (step > 0 ? 0 : presets.length - 1) : (at + step + presets.length) % presets.length]!;
    if (next.name === currentPreset(role)) return { ok: true, index: i };
    registry.saveRoleEdit(role, edit.revision ?? registry.revision(role), { op: 'select', name: next.name }, now, edit.switches);
    return { ok: true, index: 0, preset: next.name };
  } catch (error) {
    return editFailure(error);
  }
}
