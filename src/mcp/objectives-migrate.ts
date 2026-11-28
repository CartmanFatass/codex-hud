import { deepStrictEqual } from 'node:assert';
import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  decodeObjectiveDoc, encodeObjectiveDoc, inspectObjectives, isWaitingBullet, objectiveFields, OBJECTIVE_STATES,
  resultExcerpt, splitObjectiveList, validEvidence, validFeature, type ObjectiveDocV1, type ObjectiveV1, type OwnerRequestV1,
} from '../collectors/objectives.js';
import { compareOwnerRequests, waitSettled } from '../collectors/project-board.js';
import { ResultReceipts, resultDate } from '../collectors/result-receipts.js';
import { requestFields, stateBulletSpans, statePaths, STATE_BYTES, WAITING_HEADING } from '../collectors/state-ledger.js';
import { targetKey } from '../collectors/ticket-evidence.js';
import { worktreeGit } from '../collectors/worktrees.js';
import { localProjectRoots, registeredProject } from '../roles/projects.js';
import { withMainCheckoutLease, type GitRunner } from '../tickets/commit.js';
import {
  OBJECTIVE_WRITE_KEY, parseTicketRef, prepareObjectiveJsonWrite, readTicketWrites, ticketRef, ticketWritesPath, withTicketStoreLock,
} from '../tickets/store.js';
import { readFileBounded, writeFileAtomic } from '../utils/atomic-fs.js';
import { neutralizeFilters } from '../utils/git-safety.js';
import { bootstrapRequestNo, withObjectiveLock } from './local-objectives.js';

const MD = '.hud/objectives.md', JSON_PATH = '.hud/objectives.json';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
class MigrationRefusal extends Error {}
const refuse = (path: string, line: number, reason: string, remedy: string): never => {
  throw new MigrationRefusal(`${path}:${line}: ${reason}; ${remedy}`);
};
const fix = 'fix the legacy syntax or move the text to handoff notes, then preview again';
const lineAt = (text: string, offset: number) => text.slice(0, offset).split('\n').length;
const cleanLine = (line: string) => !/[\x00-\x08\x0b-\x1f\x7f\u2028\u2029]|<!--|-->|\[\/\/\]:/.test(line);

function snapshot(path: string, limit = STATE_BYTES) {
  try {
    for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`symlink or non-directory parent ${dir}`);
    }
    const { bytes, stat, truncated } = readFileBounded(path, limit);
    if (truncated) throw new Error(`input exceeds ${limit} bytes`);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { bytes, text, mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') refuse(path, 1, message(error), 'provide a readable regular UTF-8 file within the size limit (no symlinks)');
  }
}

/** Validate every line before using the intentionally permissive display parser. */
function legacyObjectives(text: string) {
  const ids = new Set<string>(), fields = new Set<string>();
  let header = false, title = false, section = 0;
  for (const [i, line] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    const bad = (why: string) => refuse(MD, i + 1, why, fix);
    if (!cleanLine(line) || line.trimEnd() !== line.replace(/[ \t]+$/, '')) bad('comment or unsupported character');
    if (/^[ \t]*$/.test(line)) continue;
    if (line.trimEnd() === '# Objectives' && !section && !title) { title = true; continue; }
    if (/^\*\*(?:Stance|Priority):/.test(line) && !section) {
      const parsed = inspectObjectives(line);
      if (header || parsed.badHeader || !parsed.header) bad('malformed or duplicate stance/priority header');
      header = true;
      continue;
    }
    if (line.startsWith('##')) {
      if (section && !fields.has('State')) refuse(MD, section, 'Objective is missing State', fix);
      const match = /^##[ \t]+([a-z0-9-]+):[ \t]*(\S.*)$/.exec(line);
      if (!match || ids.has(match[1])) return bad('malformed or duplicate Objective ID/heading');
      ids.add(match[1]); fields.clear(); section = i + 1;
      continue;
    }
    const field = /^\*\*([^:]+):\*\*[ \t]*(.*)$/.exec(line);
    if (!section || !field || !objectiveFields.some(key => key === field[1]) || fields.has(field[1]))
      return bad('unknown, duplicate or malformed field, or unaccounted prose');
    const [, key, raw] = field, value = raw.trimEnd();
    fields.add(key);
    if (key === 'State' && !OBJECTIVE_STATES.some(state => state === value)) bad('invalid State');
    if ((key === 'Features' && !splitObjectiveList(value).every(validFeature)) ||
        (key === 'Evidence' && !splitObjectiveList(value).every(validEvidence))) bad(`unusable ${key} link`);
  }
  if (section && !fields.has('State')) refuse(MD, section, 'Objective is missing State', fix);
  return inspectObjectives(text);
}

function waitingSpan(path: string, text: string) {
  let span: { start: number; end: number } | undefined;
  let block: string | undefined;
  for (const row of text.matchAll(/^([^\n]+)(?:\n|$)/gm)) {
    const line = row[1].replace(/\r$/, ''), start = row.index;
    if (/^[\s\uFEFF]*#{1,6}[ \t]+waiting for the owner\b/i.test(line)) {
      if (block || span || !new RegExp(`^## ${WAITING_HEADING}[ \\t]*$`).test(line))
        refuse(path, lineAt(text, start), 'duplicate, malformed or embedded Waiting heading', fix);
      span = { start, end: text.length };
    } else if (span?.end === text.length && /^## /.test(line)) span.end = start;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (block === '-->') { if (line.includes(block)) block = undefined; }
    else if (block) { if (fence?.startsWith(block) && line.trim() === fence) block = undefined; }
    else if (fence) block = fence;
    else if (line.includes('<!--') && !line.slice(line.indexOf('<!--') + 4).includes('-->')) block = '-->';
  }
  return span;
}

function legacyRequests(path: string, text: string, span: { start: number; end: number }, ids: Set<string>) {
  const start = text.indexOf('\n', span.start) + 1 || span.end;
  const bad = (offset: number, why: string) => refuse(path, lineAt(text, offset), why, fix);
  const gap = (from: number, to: number) => {
    const stray = /[^ \t\r\n]|\r(?!\n)/.exec(text.slice(from, to));
    if (stray) bad(from + stray.index, 'unaccounted prose, comment or malformed Waiting bullet');
  };
  const seen = new Set<number>();
  let cursor = start;
  const requests = stateBulletSpans(text, { start, end: span.end }).map(({ text: raw, start, end }) => {
    gap(cursor, start); cursor = end;
    const lines = raw.split(/\r?\n/);
    let offset = start + 2;
    for (const [i, line] of lines.entries()) {
      if (!cleanLine(line) || (i && /^[ \t]+(?:[-*+] |\d+[.)] |#|>|```|~~~|Owner \d|\[r\d)/i.test(line)))
        bad(offset, 'comment, decision note or unsupported continuation');
      offset += line.length + (text[offset + line.length] === '\r' ? 2 : 1);
    }
    let [head, ...rest] = lines;
    if (!isWaitingBullet(raw.replace(/\s+/g, ' ').trim())) bad(start, 'decision note or placeholder is not a request');
    const date = /^(\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d\.\d{3}Z)?)(?:[ \t]+|$)/.exec(head);
    const opened_at = date?.[1];
    if (opened_at) {
      const iso = opened_at.length === 10 ? `${opened_at}T00:00:00.000Z` : opened_at;
      if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString() !== iso) bad(start, 'invalid opening date');
      head = head.slice(date![0].length);
    } else if (/^\d{4}[-/]\d/.test(head)) bad(start, 'ambiguous opening date');
    const tag = /^\[(r\d+)\](?:[ \t]+|$)/.exec(head), id = tag?.[1];
    if (id) {
      const n = Number(id.slice(1));
      if (!Number.isSafeInteger(n) || seen.has(n)) bad(start, 'malformed or duplicate request ID');
      seen.add(n); head = head.slice(tag![0].length);
    }
    const markers = new Set<string>();
    let objective: string | undefined, work_waits = false, waits_on: string[] = [];
    let mark: RegExpExecArray | null;
    while ((mark = /[ \t]*([（(])(objective|work waits|waits on)(?: ([^()（）]+))?([）)])[ \t]*$/i.exec(head))) {
      const [, opener, name, arg, closer] = mark, kind = name.toLowerCase();
      if ((opener === '(') !== (closer === ')')) bad(start, 'ambiguous request marker delimiters');
      if (markers.has(kind)) bad(start, `ambiguous duplicate ${kind} marker`);
      markers.add(kind);
      if (kind === 'objective') {
        if (!arg || !ids.has(arg)) bad(start, 'unusable Objective link');
        objective = arg;
      } else if (kind === 'work waits') {
        if (arg) bad(start, 'ambiguous work waits marker');
        work_waits = true;
      } else waits_on = (arg ?? '').split(/,|\s+and\s+/i).map(ref => {
        const parsed = parseTicketRef(targetKey(ref));
        return parsed ? ticketRef(parsed.feature, parsed.number) : bad(start, 'unusable waits on link (use feature/NN)');
      });
      head = head.slice(0, mark.index);
    }
    const body = [head, ...rest].join('\n'), trimmed = body.trimStart();
    if (!isWaitingBullet(body.replace(/\s+/g, ' ').trim()) || /^(?:owner (?:decision|note)\b|decision:|note:)/i.test(trimmed))
      bad(start, 'decision note or placeholder is not a request');
    if (!body.trim() || /^(?:\[|\d{4}[-/]\d)|\[(?:r\S*|[x ])\]|[（(]\s*(?:objective\b|work\s+waits\b|waits\s+on\b)/i.test(trimmed))
      bad(start, 'ambiguous request text, ID, date or marker');
    const legacyText = raw.replace(/\r\n/g, '\n'), fields = requestFields(legacyText);
    const waitedOn = fields?.waits ?? /[（(]work waits[）)]/i.test(legacyText);
    if (waitedOn !== work_waits || (fields && fields.objective !== objective))
      bad(start, 'markers change the legacy rank or Objective link');
    if (waits_on.length && !waitSettled(raw.replace(/\s+/g, ' '), new Set(waits_on.map(targetKey))))
      bad(start, 'markers change legacy dependencies');
    const oldDay = /^\d{4}-\d\d-\d\d(?=\s|$)/.exec(raw)?.[0];
    return { id, text: body, objective, work_waits, waits_on, opened_at, line: lineAt(text, start),
      legacyRank: { waitedOn, at: oldDay === undefined ? undefined : Date.parse(oldDay) } };
  });
  gap(cursor, span.end);
  return requests;
}

async function plan(root: string, home: string, inputs: Map<string, ReturnType<typeof snapshot>>) {
  const md = inputs.get(MD), json = inputs.get(JSON_PATH);
  const states = [...inputs].filter(([path]) => path.endsWith('STATE.md'));
  const waiting = states.flatMap(([path, file]) => {
    const span = file && waitingSpan(path, file.text);
    return span ? [{ path, file, span }] : [];
  });
  const [state] = waiting;
  if (waiting.length > 1 || (state && state.path !== states.find(([, file]) => file)?.[0])) {
    const { path, file, span } = waiting.at(-1)!;
    refuse(path, lineAt(file!.text, span.start), 'duplicate or shadowed Waiting section', 'consolidate requests in the primary STATE file and preview again');
  }
  if (json) {
    try { decodeObjectiveDoc(json.bytes); }
    catch (error) { refuse(JSON_PATH, 1, message(error), 'repair or restore the typed record before retrying'); }
    if (md || state) refuse(md ? MD : state.path, md ? 1 : lineAt(state.file!.text, state.span.start),
      'mixed legacy and typed records', 'restore a complete pre-migration version or use the typed hud_objective operation');
    return;
  }
  if (!md && !state) return;
  const legacy = legacyObjectives(md?.text ?? '');
  const receipts = new ResultReceipts(join(home, 'events')).read();
  const objectives: ObjectiveV1[] = legacy.record.objectives.map(({ next, result, ...row }) => {
    const receipt = receipts.get(JSON.stringify([root, row.id]));
    const at = result && (receipt?.resultDigest !== undefined || resultExcerpt(result + ' ') === result + ' ')
      ? resultDate(receipts, root, row.id, result) : undefined;
    return { ...row, next: next ? { text: next } : undefined,
      result: result ? { text: result, written_at: at === undefined ? undefined : new Date(at).toISOString() } : undefined };
  });
  const rows = state ? legacyRequests(state.path, state.file!.text, state.span, new Set(objectives.map(row => row.id))) : [];
  const source = state?.path ?? MD, first = state ? lineAt(state.file!.text, state.span.start) : 1;
  const last = await bootstrapRequestNo(root, home, states.flatMap(([, file]) => file?.text ?? []), [])
    .catch(error => refuse(source, first, message(error), 'repair the local request ID history and retry'));
  let counter = last;
  const requests: OwnerRequestV1[] = rows.map(({ line, id, legacyRank: _, ...row }) => ({ ...row, id: id ??
    (counter < Number.MAX_SAFE_INTEGER ? `r${++counter}` : refuse(source, line, 'request ID counter exhausted', 'repair the request ID history')) }));
  const doc: ObjectiveDocV1 = { version: 1, stance: legacy.stance ? legacy.record.stance as ObjectiveDocV1['stance'] : undefined,
    priority: legacy.priority ? legacy.record.priority : undefined, last_request_no: counter, objectives, requests };
  try {
    const encoded = encodeObjectiveDoc(doc), decoded = decodeObjectiveDoc(Buffer.from(encoded));
    deepStrictEqual(encodeObjectiveDoc(decoded), encoded);
    deepStrictEqual(decoded.stance ?? 'unknown', legacy.record.stance);
    deepStrictEqual(decoded.priority ?? 'normal', legacy.record.priority);
    deepStrictEqual(decoded.objectives.map(({ next, result, ...row }) => ({ ...row, next: next?.text, result: result?.text })), legacy.record.objectives);
    const project = ({ id, text, objective, work_waits, waits_on, opened_at }: OwnerRequestV1) => ({ id, text, objective, work_waits, waits_on, opened_at });
    deepStrictEqual(decoded.requests.map(project), requests.map(project));
    const oldOrder = rows.map(({ legacyRank }, i) => ({ ...legacyRank, id: requests[i].id })).sort(compareOwnerRequests);
    const newOrder = decoded.requests.map(({ id, work_waits, opened_at }) => ({ id, waitedOn: work_waits,
      at: opened_at === undefined ? undefined : Date.parse(opened_at) })).sort(compareOwnerRequests);
    const moved = oldOrder.findIndex(({ id }, i) => id !== newOrder[i].id);
    if (moved !== -1) return refuse(source, rows.find(row => row.opened_at?.includes('T'))?.line ?? first,
      'opening date changes the legacy request order', fix);
    const spans = md ? [{ path: MD, start: 0, end: md.bytes.length, lines: `1–${lineAt(md.text, Math.max(0, md.text.length - 1))}` }] : [];
    let remaining: Buffer | undefined;
    if (state) {
      const { path, span, file } = state, { text, bytes } = file!;
      const start = Buffer.byteLength(text.slice(0, span.start)), end = Buffer.byteLength(text.slice(0, span.end));
      remaining = Buffer.from(text.slice(0, span.start) + text.slice(span.end));
      deepStrictEqual(remaining, Buffer.concat([bytes.subarray(0, start), bytes.subarray(end)]));
      spans.push({ path, start, end, lines: `${first}–${lineAt(text, span.end - 1)}` });
    }
    return { encoded, spans, remaining, statePath: state?.path };
  } catch (error) {
    if (error instanceof MigrationRefusal) throw error;
    return refuse(source, first, `cannot verify conversion (${message(error).split('\n')[0]})`, fix);
  }
}

async function requireClean(git: GitRunner, inputs: Map<string, ReturnType<typeof snapshot>>, pending: boolean) {
  for (const [path, file] of inputs) {
    const entries = await git(['ls-files', '-v', '-z', '--', path]);
    const status = await git(['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all', '--', path]);
    if (status || entries !== (file ? `H ${path}\0` : '')) refuse(path, 1, 'input is not clean and tracked (or is hidden or partly applied)',
      path === MD && pending ? 'drain pending @objectives writes with hud tickets commit before retrying' : 'commit or restore the migration inputs before retrying');
  }
}

export async function migrateObjectives(cwd: string, home: string, apply: boolean) {
  const { root, registered } = registeredProject(home, localProjectRoots(cwd).mainRoot);
  if (!registered) throw new Error('hud objectives migrate requires a registered project');
  const paths = [MD, JSON_PATH, ...statePaths('')];
  const snapshots = () => new Map(paths.map(path => [path, snapshot(join(root, path))]));
  const rawGit: GitRunner = args => worktreeGit(root, args);
  const head = () => rawGit(['rev-parse', '--verify', 'HEAD']).then(out => out.trim());
  const base = await head(), inputs = snapshots(), preview = await plan(root, home, inputs);
  const filters = await neutralizeFilters(worktreeGit, root);
  const git: GitRunner = args => rawGit([...filters, ...args]);
  if (!apply || !preview) {
    await requireClean(git, !preview && apply ? inputs : new Map([...inputs].filter(([path, file]) => path === JSON_PATH || !file)), false);
    return preview;
  }
  return withMainCheckoutLease(root, home, { wait_s: 0, holderPrefix: 'objectives-migrate' }, leased =>
    withTicketStoreLock(root, () => withObjectiveLock(root, async () => {
      const changed = () => { throw new Error('HEAD or migration inputs changed; preview again at a quiet moment'); };
      if (leased !== root || await head() !== base) changed();
      const current = snapshots();
      for (const path of paths) if (current.get(path)?.text !== inputs.get(path)?.text || current.get(path)?.mode !== inputs.get(path)?.mode) changed();
      const { encoded, spans, remaining, statePath } = (await plan(root, home, current))!;
      const writes = readTicketWrites(home, root);
      await requireClean(git, current, Object.hasOwn(writes, OBJECTIVE_WRITE_KEY));
      const digestPath = ticketWritesPath(home, root), digest = snapshot(digestPath, 128 * 1024);
      const publish = prepareObjectiveJsonWrite(root, home, encoded);
      if (await head() !== base) changed();
      for (const [path, file] of snapshots()) if (file?.text !== current.get(path)?.text || file?.mode !== current.get(path)?.mode) changed();
      const restore = (path: string, file: ReturnType<typeof snapshot>) => {
        if (file) writeFileAtomic(path, file.bytes, { mode: file.mode });
        else if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
      };
      const touched = new Set<string>();
      let intent = false;
      try {
        touched.add(JSON_PATH);
        try { publish(); }
        finally { restore(digestPath, digest); } // The migration commits directly; do not leave or evict sweep entries.
        const published = snapshot(join(root, JSON_PATH));
        if (!published || published.text !== encoded || encodeObjectiveDoc(decodeObjectiveDoc(published.bytes)) !== encoded)
          throw new Error('published Objective JSON did not verify');
        if (inputs.get(MD)) { unlinkSync(join(root, MD)); touched.add(MD); }
        if (statePath) {
          writeFileAtomic(join(root, statePath), remaining!, { mode: inputs.get(statePath)!.mode });
          touched.add(statePath);
        }
        for (const path of touched) if (path !== MD &&
          await git(['hash-object', '--no-filters', '--', path]) !== await git(['hash-object', `--path=${path}`, '--', path]))
          refuse(path, 1, 'Git transforms the migrated bytes', 'disable the Git conversion for this path and preview again');
        if (await head() !== base) changed();
        await git(['add', '--intent-to-add', '--', JSON_PATH]); intent = true;
        await git(['commit', '--no-gpg-sign', '--only', '-m', 'Migrate Objective records to JSON', '--', JSON_PATH, ...spans.map(s => s.path)]);
      } catch (error) {
        if (await head().catch(() => undefined) !== base) throw new Error(`Migration failed and HEAD moved or is unavailable; inspect the commit and input files: ${message(error)}`);
        const failures: string[] = [];
        for (const path of touched) try { restore(join(root, path), inputs.get(path)); }
        catch (failure) { failures.push(`${path}: ${message(failure)}`); }
        if (intent) try { await git(['restore', '--staged', '--', JSON_PATH]); }
        catch (failure) { failures.push(`index: ${message(failure)}`); }
        if (failures.length) throw new Error(`${message(error)}; rollback incomplete: ${failures.join('; ')}`);
        throw error;
      }
      return { encoded, spans, commit: await head() };
    })),
  );
}
