import { createHash } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalTicketRef } from '../tickets/store.js';
import { readFileBounded } from '../utils/atomic-fs.js';
import { STATE_BYTES, stateBullets, statePaths, WAITING_HEADING } from './state-ledger.js';

export const OBJECTIVE_STATES = ['active', 'paused', 'done'] as const;
export const PROJECT_STANCES = ['active', 'paused', 'maintenance'] as const;
export const PROJECT_PRIORITIES = ['high', 'normal', 'low'] as const;
export const OBJECTIVE_SLUG = '^[a-z0-9-]+$';
export const FEATURE_SLUG = '^[a-z0-9][a-z0-9_-]*$';
export const objectiveFields = ['State', 'Next', 'Result', 'Evidence', 'Features'] as const;
type Field = typeof objectiveFields[number];
export type ObjectiveState = typeof OBJECTIVE_STATES[number];
export interface Objective {
  id: string; title: string; state: ObjectiveState;
  next?: string; result?: string; evidence: string[]; features: string[];
}
export type ObjectiveLink = Pick<Objective, 'id' | 'title'>;

/** Project only the two snapshot fields from a stored receipt. */
export function objectiveLink(value: unknown): ObjectiveLink | undefined {
  if (!value || typeof value !== 'object') return;
  const { id, title } = value as Partial<ObjectiveLink>;
  if (typeof id === 'string' && id && typeof title === 'string' && title) return { id, title };
}

export interface ObjectiveRecord {
  stance: typeof PROJECT_STANCES[number] | 'unknown';
  priority: typeof PROJECT_PRIORITIES[number];
  objectives: Objective[];
  diagnostics: string[];
}
export const objectivePath = (root: string) => join(root, '.hud', 'objectives.md');
export const resultExcerpt = (text: string) => text.slice(0, 240);
export const resultDigest = (text: string) => createHash('sha256').update(text).digest('hex');
const featureSlug = new RegExp(FEATURE_SLUG);
export const validFeature = (s: string) => featureSlug.test(s);
export const OBJECTIVE_HASH = /^[a-f0-9]{7,64}$/i;
const urlScheme = /^[a-z][a-z0-9+.-]*:/i;
const jobReport = /\/jobs\/j[0-9a-f]{16}\/report\.md$/;
const hudPrefix = '$HUD_HOME';
export const validEvidence = (s: string) => !!s && !/[\x00-\x1f\x7f-\x9f]/.test(s) && (
  urlScheme.test(s) ? URL.canParse(s) && !/^[a-z]:[/\\]/i.test(s)
    : !s.split(/[/\\]/).includes('..') && (!/^[/\\]/.test(s) || (isAbsolute(s) && jobReport.test(s)))
);

export interface ObjectiveEvidence { text: string; file?: string; commit?: string; status?: 'missing' | 'Unavailable' }
function objectiveEvidence(text: string, root: string, home: string): ObjectiveEvidence {
  if (!validEvidence(text) || urlScheme.test(text)) return { text };
  if (OBJECTIVE_HASH.test(text)) return { text, commit: text };
  const report = jobReport.exec(text)?.[0], hudRelative = report && text === hudPrefix + report;
  if (isAbsolute(text) || hudRelative) {
    const file = report && resolve(home, '.' + report);
    return file && (hudRelative || resolve(text) === file) ? { text, file } : { text, status: 'Unavailable' };
  }
  return { text, file: resolve(root, text) };
}

/** Probe the selected entry, never during paint. */
export function collectEvidenceEntry(text: string, root: string, home: string): ObjectiveEvidence {
  const entry = objectiveEvidence(text, root, home);
  if (!entry.file) return entry;
  try {
    if (statSync(entry.file).isFile()) return entry;
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return { text, status: 'missing' };
  }
  return { text, status: 'Unavailable' };
}
export function collectObjectiveEvidence(objective: Objective, root: string, home: string): ObjectiveEvidence[] {
  return objective.evidence.map((text) => collectEvidenceEntry(text, root, home));
}
export const splitObjectiveList = (s = '') => s === '' ? [] : s.split(',').map((value) => value.trim());

interface Slot { start: number; end: number; value: string }
interface Section {
  id?: string; title?: Slot; afterHeading: number;
  fields: Partial<Record<Field, Slot>>; objective?: Objective;
}
const slot = (text: string, [start, end]: [number, number], offset = 0): Slot =>
  ({ start: start + offset, end: end + offset, value: text.slice(start + offset, end + offset) });
const valueSlot = (text: string, span: [number, number], offset?: number): Slot => {
  const { start, value } = slot(text, span, offset), trimmed = value.trimEnd();
  return { start, end: start + trimmed.length, value: trimmed };
};
const member = <T extends string>(values: readonly T[], value: string | undefined) => values.find((v) => v === value);

/** Inspect once for both display and editing; ranges are UTF-16 offsets into the original text. */
export function inspectObjectives(text: string) {
  const record: ObjectiveRecord = { stance: 'unknown', priority: 'normal', objectives: [], diagnostics: [] };
  const headings = [...text.matchAll(/^\uFEFF?(##(?=[ \t]|\r?$)[^\r\n]*)/dgm)];
  const preamble = text.slice(0, headings[0]?.index ?? text.length);
  const headers = [...preamble.matchAll(/^\uFEFF?(\*\*(?:Stance|Priority):\*\*[^\r\n]*)/dgm)];
  const header = headers[0] && slot(text, headers[0].indices![1]!);
  const values = header?.value.match(/^(?:\*\*Stance:\*\*[ \t]*(\S+?)(?:[ \t]*·[ \t]*\*\*Priority:\*\*[ \t]*(\S+))?|\*\*Priority:\*\*[ \t]*(\S+))[ \t]*$/d);
  const stance = member(PROJECT_STANCES, values?.[1]), priority = member(PROJECT_PRIORITIES, values?.[2] ?? values?.[3]);
  const badHeader = !!header && (headers.length !== 1 || !values || (!!values[1] && !stance) || (!!(values[2] ?? values[3]) && !priority));
  if (badHeader) record.diagnostics.push('Invalid project stance/priority header');
  else { record.stance = stance ?? 'unknown'; record.priority = priority ?? 'normal'; }

  const ids = new Set<string>(), duplicates = new Set<string>();
  const sections = headings.map((heading, i): Section => {
    const [start, end] = heading.indices![1]!;
    const match = /^##[ \t]+([a-z0-9-]+):[ \t]*([^\r\n]*)$/d.exec(heading[1]);
    const section: Section = { id: match?.[1], afterHeading: end, fields: {} };
    if (!match) return section;
    const id = match[1], title = section.title = valueSlot(text, match.indices![2]!, start);
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
    const body = text.slice(end, headings[i + 1]?.index ?? text.length);
    let duplicatedField = false;
    for (const field of body.matchAll(/^\*\*([^:\r\n]+):\*\*[ \t]*([^\r\n]*)/dgm)) {
      const key = member(objectiveFields, field[1]);
      if (!key) continue;
      if (section.fields[key]) duplicatedField = true;
      else section.fields[key] = valueSlot(text, field.indices![2]!, end);
    }
    const { State, Next, Result, Features, Evidence } = section.fields;
    const state = member(OBJECTIVE_STATES, State?.value), features = splitObjectiveList(Features?.value), evidence = splitObjectiveList(Evidence?.value);
    if (title.value && state && !duplicatedField && features.every(validFeature) && evidence.every(validEvidence))
      section.objective = { id, title: title.value, state, next: Next?.value || undefined, result: Result?.value || undefined, features, evidence };
    return section;
  });
  for (const [i, section] of sections.entries()) {
    if (section.id && duplicates.has(section.id)) record.diagnostics.push(`Duplicate Objective ID: ${section.id}`);
    else if (!section.objective) record.diagnostics.push(`Malformed Objective section ${i + 1}`);
    else record.objectives.push(section.objective);
  }
  const headerSlot = (n: number) => header && values?.indices?.[n] && slot(text, values.indices[n], header.start);
  return { record, header, badHeader, sections, stance: headerSlot(1), priority: headerSlot(2) ?? headerSlot(3) };
}

/** A missing file is ordinary; refuse to parse a partial file or follow a .hud symlink. */
export const OBJECTIVE_BYTES = 64 * 1024;
export const objectiveJsonPath = (root: string) => join(root, '.hud', 'objectives.json');
export const REQUEST_ID = /^r\d+$/;

export type Instant = string;
export type Day = string;
export type DeclaredText = { text: string; written_at?: Instant };
export interface ObjectiveV1 {
  id: string;
  title: string;
  state: ObjectiveState;
  next?: DeclaredText;
  result?: DeclaredText;
  evidence: string[];
  features: string[];
  declared_at?: Instant;
}
export interface OwnerRequestV1 {
  id: string;
  text: string;
  objective?: string;
  work_waits: boolean;
  waits_on: string[];
  opened_at?: Instant | Day;
}
export interface ObjectiveDocV1 {
  version: 1;
  stance?: typeof PROJECT_STANCES[number];
  priority?: typeof PROJECT_PRIORITIES[number];
  last_request_no: number;
  objectives: ObjectiveV1[];
  requests: OwnerRequestV1[];
}

const slug = new RegExp(OBJECTIVE_SLUG);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
  && !/[\p{Surrogate}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(v);
const singleLine = (v: unknown): v is string => text(v) && !/[\r\n\u2028\u2029]/.test(v);
const instant = (v: unknown): v is Instant => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const day = (v: unknown): v is Day => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && instant(v + 'T00:00:00.000Z');
const optional = (v: unknown, valid: (v: unknown) => boolean) => v === undefined || valid(v);
const check = (ok: unknown, field: string) => { if (!ok) throw new Error(`Invalid Objective document: ${field}`); };
function object(value: unknown, keys: string[], field: string): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  check(Object.keys(value as object).every(key => keys.includes(key)), `${field} keys`);
  return value as Record<string, unknown>;
}
function declaration(value: unknown, field: string) {
  if (value === undefined) return;
  const { text, written_at } = object(value, ['text', 'written_at'], field);
  check(singleLine(text) && optional(written_at, instant), field);
  return { text, ...(written_at !== undefined && { written_at }) };
}

/** Validate and reconstruct in wire order; reads accept valid hand-edited formatting. */
function ordered(value: unknown): ObjectiveDocV1 {
  const { version, stance, priority, last_request_no, objectives, requests } = object(value,
    ['version', 'stance', 'priority', 'last_request_no', 'objectives', 'requests'], 'root');
  check(version === 1, 'version (expected 1)');
  check(optional(stance, s => PROJECT_STANCES.some(v => v === s)), 'stance');
  check(optional(priority, p => PROJECT_PRIORITIES.some(v => v === p)), 'priority');
  check(typeof last_request_no === 'number' && Number.isSafeInteger(last_request_no) && last_request_no >= 0, 'last_request_no');
  check(Array.isArray(objectives) && Array.isArray(requests), 'objectives and requests arrays');
  const ids = new Set<unknown>(), numbers = new Set<number>();
  return { version, ...(stance !== undefined && { stance }), ...(priority !== undefined && { priority }), last_request_no,
    objectives: Array.from(objectives as unknown[], (value) => {
      const { id, title, state, next, result, evidence, features, declared_at } = object(value,
        ['id', 'title', 'state', 'next', 'result', 'evidence', 'features', 'declared_at'], 'Objective');
      check(typeof id === 'string' && slug.test(id) && !ids.has(id), 'Objective id');
      ids.add(id);
      check(singleLine(title) && OBJECTIVE_STATES.some(v => v === state), 'Objective title or state');
      check(Array.isArray(evidence) && Array.from(evidence).every(v => singleLine(v) && validEvidence(v)), 'evidence');
      check(Array.isArray(features) && Array.from(features).every(v => typeof v === 'string' && validFeature(v)), 'features');
      check(optional(declared_at, instant), 'declared_at');
      return { id, title, state, ...(next !== undefined && { next: declaration(next, 'next') }),
        ...(result !== undefined && { result: declaration(result, 'result') }), evidence, features,
        ...(declared_at !== undefined && { declared_at }) };
    }), requests: Array.from(requests as unknown[], (value) => {
      const { id, text: body, objective, work_waits, waits_on, opened_at } = object(value,
        ['id', 'text', 'objective', 'work_waits', 'waits_on', 'opened_at'], 'request');
      const no = typeof id === 'string' && REQUEST_ID.test(id) ? Number(id.slice(1)) : NaN;
      check(Number.isSafeInteger(no) && no <= (last_request_no as number) && !numbers.has(no), 'request id or sequence');
      numbers.add(no);
      check(text(body) && optional(objective, v => ids.has(v)) && typeof work_waits === 'boolean', 'request text, objective or work_waits');
      check(Array.isArray(waits_on) && Array.from(waits_on).every(canonicalTicketRef), 'waits_on (expected canonical feature/NN)');
      check(optional(opened_at, v => instant(v) || day(v)), 'opened_at');
      return { id, text: body, ...(objective !== undefined && { objective }), work_waits, waits_on, ...(opened_at !== undefined && { opened_at }) };
    }),
  } as ObjectiveDocV1;
}

function checkSize(bytes: number) {
  if (bytes > OBJECTIVE_BYTES) throw new Error('Objective record exceeds 64 KiB');
}
export function decodeObjectiveDoc(bytes: Uint8Array): ObjectiveDocV1 {
  checkSize(bytes.byteLength);
  return ordered(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)));
}
export function encodeObjectiveDoc(doc: ObjectiveDocV1): string {
  const text = JSON.stringify(ordered(doc), null, 2) + '\n';
  checkSize(Buffer.byteLength(text));
  return text;
}

function readBounded(path: string, limit: number, label: string) {
  try {
    const { bytes, stat, truncated } = readFileBounded(path, limit);
    if (truncated) throw new Error(`${label} exceeds 64 KiB`);
    return { bytes, mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function checkDirectory(path: string) {
  const dir = lstatSync(path, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new Error(`Invalid directory: ${path}`);
}
function readText(path: string, label: string) {
  const file = readBounded(path, STATE_BYTES, label);
  return file && { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes), mode: file.mode };
}
export function readObjectiveFile(path: string) {
  checkDirectory(dirname(path));
  return readText(path, 'Objective record');
}
export function readLegacyStates(root: string): string[] {
  checkDirectory(join(root, 'docs'));
  checkDirectory(join(root, 'docs/handoff'));
  return statePaths(root).flatMap(path => readText(path, 'STATE')?.text ?? []);
}
export const isWaitingBullet = (text: string) => !/^Owner 20\d\d-\d\d-\d\d\b/i.test(text)
  && !/^(?:none|nothing(?: open| pending)?|n\/a|—|-|无|没有|暂无)[.。]?$/i.test(text);

export type ObjectiveSource =
  | { kind: 'typed'; doc: ObjectiveDocV1; mode: number }
  | { kind: 'legacy'; markdown?: string; mode?: number; diagnostic?: string }
  | { kind: 'absent'; states: string[] }
  | { kind: 'invalid'; diagnostic: string };

export function readObjectiveSource(root: string): ObjectiveSource {
  let path = objectiveJsonPath(root);
  try {
    checkDirectory(dirname(path));
    const file = readBounded(path, OBJECTIVE_BYTES, 'Objective record');
    if (file) return { kind: 'typed', doc: decodeObjectiveDoc(file.bytes), mode: file.mode };
    path = objectivePath(root);
    if (lstatSync(path, { throwIfNoEntry: false })) {
      try {
        const file = readObjectiveFile(path);
        return { kind: 'legacy', markdown: file?.text, mode: file?.mode };
      }
      catch (error) { return { kind: 'legacy', diagnostic: String(error) }; }
    }
    path = 'STATE';
    const states = readLegacyStates(root);
    return states.some(state => state.split(/(?=^## )/m).some(section =>
      stateBullets(section, WAITING_HEADING).some(text => isWaitingBullet(text.replace(/\s+/g, ' ').trim()))))
      ? { kind: 'legacy' } : { kind: 'absent', states };
  } catch (error) {
    return { kind: 'invalid', diagnostic: `Invalid Objective source (${path}): ${error instanceof Error ? error.message : error}` };
  }
}

export function readObjectives(root: string): ObjectiveRecord | undefined {
  const source = readObjectiveSource(root);
  if ((source.kind === 'invalid' || source.kind === 'legacy') && source.diagnostic)
    return { stance: 'unknown', priority: 'normal', objectives: [], diagnostics: [source.diagnostic] };
  if (source.kind === 'legacy') return source.markdown === undefined ? undefined : inspectObjectives(source.markdown).record;
  if (source.kind === 'typed') return { stance: source.doc.stance ?? 'unknown', priority: source.doc.priority ?? 'normal',
    objectives: source.doc.objectives.map(({ id, title, state, next, result, evidence, features }) =>
      ({ id, title, state, next: next?.text, result: result?.text, evidence, features })), diagnostics: [] };
}
