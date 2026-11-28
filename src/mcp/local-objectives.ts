import * as fs from 'node:fs';
import { join } from 'node:path';
import {
  OBJECTIVE_SLUG, OBJECTIVE_STATES, PROJECT_PRIORITIES, PROJECT_STANCES, REQUEST_ID, encodeObjectiveDoc, inspectObjectives, objectiveFields,
  objectiveJsonPath, objectivePath, readObjectiveSource, resultDigest, resultExcerpt, splitObjectiveList, validEvidence,
  validFeature, type ObjectiveDocV1, type OwnerRequestV1,
} from '../collectors/objectives.js';
import { STATE_BYTES } from '../collectors/state-ledger.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readDirSafe } from '../utils/atomic-fs.js';
import { localProjectRoots, registeredProject } from '../roles/projects.js';
import { canonicalTicketRef, OBJECTIVE_JSON_WRITE_KEY, OBJECTIVE_WRITE_KEY, prepareObjectiveJsonWrite, withTicketStoreLock, type TicketWrite } from '../tickets/store.js';

function invalid(field: string): never { throw new Error(`invalid_arguments: ${field}`); }
function choice<T extends string>(args: Record<string, unknown>, field: string, choices: readonly T[]): T | undefined {
  return args[field] === undefined ? undefined : choices.find((value) => value === args[field]) ?? invalid(field);
}
function line(value: unknown, field: string): string {
  if (typeof value !== 'string' || /[\p{Surrogate}\x00-\x08\x0a-\x1f\x7f\u2028\u2029]/u.test(value)) return invalid(field);
  return value.trim();
}
function list(value: unknown, field: string, valid: (item: string) => boolean) {
  if (!Array.isArray(value)) return invalid(field);
  return Array.from(value, (raw) => {
    const item = line(raw, field);
    return !valid(item) ? invalid(field) : item;
  });
}

type Change = 'created' | 'state' | 'title' | 'result';
function planEdit(original: string, args: Record<string, unknown>) {
  const parsed = inspectObjectives(original), eol = original.includes('\r\n') ? '\r\n' : '\n';
  const patches: { start: number; end: number; text: string }[] = [];
  const patch = ({ start, end }: { start: number; end: number }, text: string) => patches.push({ start, end, text });
  const insert = (start: number, text: string) => patch({ start, end: start }, text);
  let receipt: { id: string; title: string; change: Change; state: string; result?: string; resultDigest?: string } | undefined;

  if (args.op === 'project') {
    if (Object.keys(args).some((key) => !['op', 'cwd', 'stance', 'priority'].includes(key))) invalid('project fields');
    const stance = choice(args, 'stance', PROJECT_STANCES), priority = choice(args, 'priority', PROJECT_PRIORITIES);
    if (!stance && !priority) invalid('stance or priority');
    if (parsed.badHeader) throw new Error('Fix the malformed project stance/priority header before editing it');
    if (!parsed.header) {
      const start = original.startsWith('\uFEFF') ? 1 : 0;
      insert(start, [stance && `**Stance:** ${stance}`, priority && `**Priority:** ${priority}`].filter(Boolean).join(' · ')
        + eol.repeat(original.length > start ? 2 : 1));
    } else {
      if (stance && parsed.stance) patch(parsed.stance, stance);
      else if (stance) insert(parsed.header.start, `**Stance:** ${stance} · `);
      if (priority && parsed.priority) patch(parsed.priority, priority);
      else if (priority) insert(parsed.stance!.end, ` · **Priority:** ${priority}`);
    }
  } else if (args.op === 'set') {
    const names = ['op', 'cwd', 'id', 'title', ...objectiveFields.map((field) => field.toLowerCase())];
    if (Object.keys(args).some((key) => !names.includes(key))) invalid('set fields');
    const { id } = args;
    if (typeof id !== 'string' || !new RegExp(OBJECTIVE_SLUG).test(id)) return invalid('id');
    const matches = parsed.sections.filter((section) => section.id === id), [section] = matches;
    if (matches.length > 1 || (section && !section.objective)) throw new Error(`Cannot edit malformed or duplicate Objective: ${id}`);
    const old = section?.objective;
    const title = args.title === undefined ? undefined : line(args.title, 'title') || invalid('title');
    const state = choice(args, 'state', OBJECTIVE_STATES);
    const fields = {
      State: state,
      Next: args.next === undefined ? undefined : line(args.next, 'next'),
      Result: args.result === undefined ? undefined : line(args.result, 'result'),
      Evidence: args.evidence === undefined ? undefined : list(args.evidence, 'evidence', s => !s.includes(',') && validEvidence(s)).join(', '),
      Features: args.features === undefined ? undefined : list(args.features, 'features', validFeature).join(', '),
    };
    if (title === undefined && Object.values(fields).every((value) => value === undefined)) invalid('set requires a field');
    const newTitle = title ?? old?.title ?? invalid('title required on creation');
    const newState = state ?? old?.state ?? invalid('state required on creation');
    const result = fields.Result, resultChanged = result !== undefined && result !== (old?.result ?? '');
    const change: Change | undefined = !old ? 'created' : newState !== old.state ? 'state'
      : newTitle !== old.title ? 'title' : resultChanged ? 'result' : undefined;
    if (change) receipt = { id, title: newTitle, change, state: newState,
      ...(resultChanged && { result: resultExcerpt(result), resultDigest: resultDigest(result) }) };
    const missing: string[] = [];
    for (const key of objectiveFields) {
      const value = fields[key], existing = section?.fields[key];
      if (value === undefined) continue;
      if (!existing) { if (value) missing.push(`**${key}:** ${value}`); }
      else if (value !== existing.value && (!(key === 'Features' || key === 'Evidence') || splitObjectiveList(existing.value).join(', ') !== value))
        patch(existing, value && original[existing.start - 1] === '*' ? ` ${value}` : value);
    }
    if (section) {
      if (title !== undefined && title !== old?.title) {
        const span = section.title!;
        patch(span, original[span.start - 1] === ':' ? ` ${title}` : title);
      }
      if (missing.length) insert(section.afterHeading, eol + missing.join(eol) + (original.length === section.afterHeading ? eol : ''));
    } else {
      const prefix = !original || original === '\uFEFF' || original.endsWith(eol + eol) ? '' : original.endsWith(eol) ? eol : eol + eol;
      insert(original.length, prefix + [`## ${id}: ${newTitle}`, '', ...missing, ''].join(eol));
    }
  } else invalid('op');

  const updated = patches.sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((text, { start, end, text: replacement }) => text.slice(0, start) + replacement + text.slice(end), original);
  if (Buffer.byteLength(updated) > STATE_BYTES) throw new Error('Objective record exceeds 64 KiB');
  return { updated, receipt };
}

function checkedDirectory(path: string) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Not a directory: ${path}`);
}

function saveWithReceipt<T extends { kind: string; at: string }>(home: string, event: T, save: () => void) {
  // One small append-only line per material change, in the existing monthly archive.
  const events = join(home, 'events');
  fs.mkdirSync(events, { recursive: true, mode: 0o700 });
  checkedDirectory(events);
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(join(events, `${event.at.slice(0, 7)}.jsonl`), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Invalid events file');
    fs.fchmodSync(fd, 0o600);
    save();
    try { fs.appendFileSync(fd, JSON.stringify({ v: 1, ...event }) + '\n'); }
    catch (error) { throw new Error(`${event.kind} file edited, but its receipt could not be appended`, { cause: error }); }
  } finally { fs.closeSync(fd); }
}

function higherId(max: bigint, id: unknown) {
  const n = typeof id === 'string' && REQUEST_ID.test(id) ? BigInt(id.slice(1)) : 0n;
  return n > max ? n : max;
}
export async function bootstrapRequestNo(root: string, home: string, states: readonly string[], requests: readonly OwnerRequestV1[]) {
  let max = 0n;
  const events = join(home, 'events');
  checkedDirectory(events);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  for (const name of readDirSafe(events).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))) {
    const file = await fs.promises.open(join(events, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error('Invalid events file');
      for await (const row of file.readLines({ autoClose: false })) {
        let event;
        try { event = JSON.parse(row); } catch { continue; }
        if (event?.v === 1 && event.kind === 'request' && event.project === root) max = higherId(max, event.request);
      }
    } finally { await file.close(); }
  }
  for (const state of states) for (const match of state.matchAll(/\[(r\d+)\]/g)) max = higherId(max, match[1]);
  for (const { id } of requests) max = higherId(max, id);
  if (max > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Objective request counter exceeds the safe integer range');
  return Number(max);
}

function fieldsOnly(args: Record<string, unknown>, fields: string[]) {
  if (Object.keys(args).some(key => !['op', 'cwd', ...fields].includes(key))) invalid(`${args.op} fields`);
}
const affirmations = ['next', 'result'] as const;
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);
function editDeclaration(doc: ObjectiveDocV1, args: Record<string, unknown>, at: string) {
  if (args.op === 'project') {
    fieldsOnly(args, ['stance', 'priority']);
    if (args.stance === undefined && args.priority === undefined) invalid('stance or priority');
    const stance = args.stance === '' ? undefined : choice(args, 'stance', PROJECT_STANCES) ?? doc.stance;
    const priority = args.priority === '' ? undefined : choice(args, 'priority', PROJECT_PRIORITIES) ?? doc.priority;
    const changed = stance !== doc.stance || priority !== doc.priority;
    Object.assign(doc, { stance, priority });
    return { changed };
  }
  if (args.op !== 'set') invalid('op');
  fieldsOnly(args, ['id', 'title', 'state', 'next', 'result', 'evidence', 'features', 'confirm']);
  const { id } = args;
  if (typeof id !== 'string' || !new RegExp(OBJECTIVE_SLUG).test(id)) return invalid('id');
  const index = doc.objectives.findIndex(item => item.id === id), old = doc.objectives[index];
  const confirm = args.confirm === undefined ? [] : list(args.confirm, 'confirm', s => affirmations.some(field => field === s));
  if (!confirm.length && ['title', 'state', 'next', 'result', 'evidence', 'features'].every(field => args[field] === undefined))
    invalid('set requires a field');
  const title = args.title === undefined ? old?.title ?? invalid('title required on creation') : line(args.title, 'title') || invalid('title');
  const state = choice(args, 'state', OBJECTIVE_STATES) ?? old?.state ?? invalid('state required on creation');
  const evidence = args.evidence === undefined ? old?.evidence ?? [] : list(args.evidence, 'evidence', validEvidence);
  const features = args.features === undefined ? old?.features ?? [] : list(args.features, 'features', validFeature);
  const declared = (field: typeof affirmations[number]) => {
    const before = old?.[field], text = args[field] === undefined ? before?.text : line(args[field], field) || undefined;
    if (confirm.includes(field) && !text) invalid(`confirm requires ${field} text`);
    return text !== before?.text || confirm.includes(field) ? (text ? { text, written_at: at } : undefined) : before;
  };
  const next = declared('next'), result = declared('result');
  const resultChanged = result?.text !== old?.result?.text;
  const change: Change | undefined = !old ? 'created' : state !== old.state ? 'state'
    : title !== old.title ? 'title' : resultChanged ? 'result' : undefined;
  if (!change && !confirm.length && next === old.next && sameList(evidence, old.evidence) && sameList(features, old.features))
    return { changed: false };
  const row = { id, title, state, next, result, evidence, features, declared_at: at };
  if (index < 0) doc.objectives.push(row);
  else doc.objectives[index] = row;
  const receipt = change && { kind: 'objective', id, title, state, change, ...(resultChanged && {
    result: resultExcerpt(result?.text ?? ''), resultDigest: resultDigest(result?.text ?? ''),
  }) };
  return { changed: true, receipt };
}

export interface RequestCaller { harness?: 'agy' | 'claude' | 'codex' | 'pi'; session?: string }
function editRequest(doc: ObjectiveDocV1, args: Record<string, unknown>, at: string, by: RequestCaller) {
  let row: OwnerRequestV1, change: 'opened' | 'resolved' | 'withdrawn', note: string | undefined;
  if (args.op === 'request') {
    fieldsOnly(args, ['text', 'objective', 'waits', 'waits_on']);
    const text = line(args.text, 'text') || invalid('text');
    const marker = /[（(](objective\b[^()（）]*|work waits|waits on\b[^()（）]*)[）)]$/i.exec(text)?.[1].toLowerCase();
    if (marker) invalid(`use ${marker === 'work waits' ? 'waits' : marker.startsWith('waits on') ? 'waits_on' : 'objective'} instead of markers in text`);
    const objective = args.objective === undefined ? undefined
      : doc.objectives.find(({ id }) => id === args.objective)?.id ?? invalid('unknown objective');
    if (args.waits !== undefined && typeof args.waits !== 'boolean') invalid('waits');
    const waits_on = args.waits_on === undefined ? [] : list(args.waits_on, 'waits_on', canonicalTicketRef);
    if (doc.last_request_no === Number.MAX_SAFE_INTEGER) throw new Error('Objective request counter exhausted');
    row = { id: `r${++doc.last_request_no}`, text, objective, work_waits: args.waits === true, waits_on, opened_at: at };
    doc.requests.push(row);
    change = 'opened';
  } else {
    fieldsOnly(args, ['request', 'resolution', 'note']);
    if (typeof args.request !== 'string' || !REQUEST_ID.test(args.request)) invalid('request');
    const index = doc.requests.findIndex(({ id }) => id === args.request);
    if (index < 0) invalid('unknown request');
    change = choice(args, 'resolution', ['resolved', 'withdrawn']) ?? 'resolved';
    note = args.note === undefined ? undefined : line(args.note, 'note');
    [row] = doc.requests.splice(index, 1);
  }
  return { changed: true, receipt: { kind: 'request', request: row.id, objective: row.objective, waits: row.work_waits, change, by, note } };
}

export const withObjectiveLock = <T>(root: string, fn: () => T | Promise<T>) => withAbstractLock('objective', root, fn);

export type ObjectiveFileInput = { text: string; mode?: number } | null;

/** Read once for archive ownership and link planning. Caller holds the objective lock. */
export function readFeatureLinkSource(root: string, incoming?: () => ObjectiveFileInput) {
  const source = readObjectiveSource(root);
  if (source.kind === 'invalid') throw new Error(source.diagnostic);
  if (source.kind === 'typed') return { ...source, objectives: source.doc.objectives };
  if (!incoming && source.kind === 'legacy' && source.diagnostic) throw new Error(source.diagnostic);
  const file = incoming ? incoming() : source.kind === 'legacy' ? { text: source.markdown, mode: source.mode } : undefined;
  const text = file?.text ?? '';
  return { kind: 'legacy' as const, text, mode: file?.mode, objectives: inspectObjectives(text).record.objectives };
}

/** Mechanical links change only `features`, without stamping or issuing receipts. */
export function planFeatureLinks(
  source: ReturnType<typeof readFeatureLinkSource>,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  archives: ReadonlyMap<string, ReadonlySet<string>>,
): TicketWrite | undefined {
  for (const id of links.keys()) if (!source.objectives.some(item => item.id === id)) invalid(`unknown objective: ${id}`);
  let changed = false, markdown = source.kind === 'legacy' ? source.text : '';
  for (const row of source.objectives) {
    const { id, features } = row;
    const all = new Set([...features, ...(links.get(id) ?? [])]);
    for (const [archive, owners] of archives) if (owners.has(id)) all.add(archive);
    if (all.size === new Set(features).size) continue;
    changed = true;
    if (source.kind === 'typed') row.features = [...all];
    else markdown = planEdit(markdown, { op: 'set', id, features: [...all] }).updated;
  }
  if (source.kind === 'typed') {
    if (changed) return { key: OBJECTIVE_JSON_WRITE_KEY, bytes: encodeObjectiveDoc(source.doc), mode: source.mode };
  } else if (markdown !== source.text) return { key: OBJECTIVE_WRITE_KEY, bytes: markdown, mode: source.mode };
}

export function editObjectives(cwd: string, home: string, args: Record<string, unknown>, by: RequestCaller = {}) {
  const { root, registered } = registeredProject(home, localProjectRoots(cwd).mainRoot);
  if (!registered) throw new Error('hud_objective requires a registered project');
  return withTicketStoreLock(root, () => withObjectiveLock(root, async () => {
    const source = readObjectiveSource(root), path = objectiveJsonPath(root);
    if (source.kind === 'invalid') throw new Error(source.diagnostic);
    if (source.kind === 'legacy') {
      const migrate = new Error('Legacy Objective records: migrate first with hud objectives migrate');
      const { confirm, ...legacyArgs } = args;
      if (!['set', 'project'].includes(args.op as string) || (confirm !== undefined && (!Array.isArray(confirm) || confirm.length))
        || args.stance === '' || args.priority === '') throw migrate;
      const original = source.markdown ?? '';
      try {
        if (planEdit(original, legacyArgs).updated === original) return { ok: true, path: objectivePath(root), changed: false };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('invalid_arguments:')) throw error;
      }
      throw migrate;
    }
    const doc: ObjectiveDocV1 = source.kind === 'typed' ? source.doc : { version: 1, last_request_no: 0, objectives: [], requests: [] };
    const at = new Date().toISOString();
    const requestEdit = args.op === 'request' || args.op === 'resolve';
    if (args.op === 'request' && source.kind === 'absent') doc.last_request_no = await bootstrapRequestNo(root, home, source.states, []);
    const { changed, receipt } = requestEdit ? editRequest(doc, args, at, by) : editDeclaration(doc, args, at);
    if (!changed) return { ok: true, path, changed };
    if (!requestEdit && source.kind === 'absent') doc.last_request_no = await bootstrapRequestNo(root, home, source.states, []);
    const bytes = encodeObjectiveDoc(doc);
    const save = prepareObjectiveJsonWrite(root, home, bytes, source.kind === 'typed' ? source.mode : undefined);
    if (receipt) saveWithReceipt(home, { ...receipt, project: root, at }, save);
    else save();
    return { ok: true, path, changed, ...(receipt && { change: receipt.change }),
      ...(receipt && 'request' in receipt && { request: receipt.request }) };
  }));
}
