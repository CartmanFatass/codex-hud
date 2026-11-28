import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { decodeObjectiveDoc, resultDigest } from '../../dist/collectors/objectives.js';
import { ticketWritesPath } from '../../dist/tickets/store.js';

const bin = resolve('bin/hud'), md = '.hud/objectives.md', typed = '.hud/objectives.json';
const handoff = 'docs/handoff/STATE.md', fallback = 'STATE.md';
const heading = '## Waiting for the owner';
const objective = '# Objectives\n**Stance:** active · **Priority:** high\n\n## sample: Goal 字\n**State:** active\n';
const waiting = `${heading}\n- Choose a sample.\n`;
const emptyDoc = { version: 1, last_request_no: 0, objectives: [], requests: [] };
const put = (path, bytes, mode) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { mode });
};

function fixture(t, sources = { [md]: objective, [handoff]: waiting }) {
  const dir = mkdtempSync(join(tmpdir(), 'hud-objectives-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), home = join(dir, 'private');
  const env = { ...process.env, HUD_HOME: home, HOME: join(dir, 'home') };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Synthetic Tester', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (path, bytes) => put(join(root, path), bytes);
  const commit = () => { git('add', '--all'); git('commit', '-qm', 'Fixture input'); };
  mkdirSync(root); git('init', '-q');
  put(join(home, 'projects.json'), JSON.stringify({ version: 1, projects: [{ root }] }));
  put(join(env.HOME, '.gitconfig'), '[user]\nname = Synthetic Tester\nemail = test@example.invalid\n');
  write('staged.txt', 'original staged\n'); write('dirty.txt', 'original dirty\n');
  for (const [path, bytes] of Object.entries(sources)) write(path, bytes);
  commit();
  const index = join(root, '.git/index'), digest = ticketWritesPath(home, root);
  const run = (args = [], options = {}) => spawnSync(process.execPath, [bin, 'objectives', 'migrate', '--cwd', root, ...args],
    { env: { ...env, ...options }, encoding: 'utf8', timeout: 15_000 });
  const collect = (base, prefix = '') => Object.fromEntries(readdirSync(base, { withFileTypes: true }).filter(e => e.name !== '.git').flatMap(e => {
    const relative = prefix + e.name, path = join(base, e.name);
    return e.isDirectory() ? Object.entries(collect(path, relative + '/')) : [[relative, e.isFile() ? readFileSync(path) : 'non-regular']];
  }));
  const snapshot = () => ({ project: collect(root), private: collect(home), head: git('rev-parse', 'HEAD'), index: readFileSync(index) });
  return { dir, root, home, env, git, write, commit, run, snapshot, digest };
}

const doc = encoded => decodeObjectiveDoc(Buffer.from(encoded));
const ok = out => assert.equal(out.status, 0, out.stderr);
function unchanged(f, pattern, args = ['--apply']) {
  const before = f.snapshot(), out = f.run(args);
  assert.equal(out.status, 1, out.stdout || out.stderr);
  assert.match(out.stderr, pattern);
  assert.deepEqual(f.snapshot(), before);
}

test('preview and apply agree on typed records, IDs and exact byte spans; one path-only commit', t => {
  const before = '\uFEFF# Handoff\r\n\r\n## Now: Notes 字\r\n- keep this  \r\n\r\n';
  const remove = `${heading}\r\n- Optional ask.\r\n- 2024-02-29 [r3] Choose a method (waits on SAMPLE#1 and future/110) (objective sample) (work waits)\r\n  Keep the original spacing.  \r\n- 2024-02-28 Older optional ask.\r\n\r\n`;
  const after = '## Next\r\n- Retain this\r\n\r\n## Later\n- Keep this too';
  const f = fixture(t, { [md]: objective + '**Features:** sample, missing\n**Next:** Try it.\n**Result:** Sample works.\n**Evidence:** doc.md, https://example.org/guide\n',
    [handoff]: before + remove + after, [fallback]: 'No Waiting here. [r11]\n' });
  const at = '2024-03-01T01:02:03.000Z';
  const receipt = e => JSON.stringify({ v: 1, project: f.root, at, ...e }) + '\n';
  const events = join(f.home, 'events/2024-03.jsonl'), eventBytes = receipt({ kind: 'request', request: 'r12', change: 'resolved' })
    + receipt({ kind: 'objective', id: 'sample', change: 'result', result: 'Sample works.', resultDigest: resultDigest('Sample works.') });
  put(events, eventBytes);
  const digestBytes = `{  "other": "${'a'.repeat(64)}" }\n`;
  put(f.digest, digestBytes, 0o600);
  f.write('staged.txt', 'staged only\n'); f.git('add', 'staged.txt'); f.write('staged.txt', 'worktree differs too\n');
  f.write('dirty.txt', 'unrelated work\n');
  const original = f.snapshot(), preview = f.run(); ok(preview);
  assert.deepEqual(f.snapshot(), original);
  const start = Buffer.byteLength(before), end = start + Buffer.byteLength(remove);
  assert.ok(preview.stdout.includes(`${handoff}: lines 6–11, bytes [${start}, ${end})`), preview.stdout);
  assert.ok(preview.stdout.includes(`${md}: lines 1–`));
  const planned = preview.stdout.split('Write .hud/objectives.json:\n')[1];
  assert.deepEqual(doc(planned), { version: 1, stance: 'active', priority: 'high', last_request_no: 14,
    objectives: [{ id: 'sample', title: 'Goal 字', state: 'active', next: { text: 'Try it.' }, result: { text: 'Sample works.', written_at: at },
      evidence: ['doc.md', 'https://example.org/guide'], features: ['sample', 'missing'] }],
    requests: [{ id: 'r13', text: 'Optional ask.', work_waits: false, waits_on: [] },
      { id: 'r3', text: 'Choose a method\n  Keep the original spacing.  ', objective: 'sample', work_waits: true, waits_on: ['sample/01', 'future/110'], opened_at: '2024-02-29' },
      { id: 'r14', text: 'Older optional ask.', work_waits: false, waits_on: [], opened_at: '2024-02-28' }] });
  const out = f.run(['--apply']); ok(out);
  assert.match(out.stdout, /Migrated Objective records in [a-f0-9]+/);
  assert.equal(f.git('rev-parse', 'HEAD^'), original.head);
  assert.deepEqual(f.git('diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split('\n').sort(), [md, typed, handoff].sort());
  assert.equal(f.git('show', `HEAD:${typed}`), planned);
  assert.equal(f.git('show', `HEAD:${handoff}`), before + after);
  const migrated = f.snapshot();
  assert.equal(migrated.project[handoff].toString(), before + after);
  assert.equal(migrated.project[md], undefined);
  for (const path of [fallback, 'staged.txt', 'dirty.txt']) assert.deepEqual(migrated.project[path], original.project[path]);
  assert.equal(f.git('diff', '--cached', '--name-only'), 'staged.txt\n');
  assert.equal(f.git('show', ':staged.txt'), 'staged only\n');
  assert.equal(readFileSync(events, 'utf8'), eventBytes);
  assert.equal(readFileSync(f.digest, 'utf8'), digestBytes);
  const again = f.run(['--apply']); ok(again);
  assert.match(again.stdout, /Nothing to migrate/);
  assert.deepEqual(f.snapshot(), migrated);
});

test('requests-only fallback preserves canonical instant precision and refuses to invent timestamps', t => {
  const f = fixture(t, { [fallback]: `## Now: Current\n${heading}\n- 2024-02-29T02:03:04.005Z Choose once.\n` });
  ok(f.run(['--apply']));
  assert.deepEqual(doc(readFileSync(join(f.root, typed))), { ...emptyDoc, last_request_no: 1,
    requests: [{ id: 'r1', text: 'Choose once.', work_waits: false, waits_on: [], opened_at: '2024-02-29T02:03:04.005Z' }] });
});

test('mismatched, truncated or another project’s receipt does not date declarations', t => {
  const result = 'x'.repeat(240);
  const f = fixture(t, { [md]: objective + `**Next:** Try it.\n**Result:** ${result}\n` });
  const event = { v: 1, kind: 'objective', project: f.root, id: 'sample', change: 'result', at: '2024-02-29T02:03:04.005Z', result };
  put(join(f.home, 'events/2024-02.jsonl'), [
    { ...event, project: '/synthetic/other', resultDigest: resultDigest(result) },
    { ...event, at: '2024-02-28T02:03:04.005Z', resultDigest: resultDigest(result + 'more') }, event,
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  ok(f.run(['--apply']));
  const [row] = doc(readFileSync(join(f.root, typed))).objectives;
  assert.deepEqual(row.next, { text: 'Try it.' });
  assert.deepEqual(row.result, { text: result });
  assert.equal(row.declared_at, undefined);
});

for (const [name, patch, pattern] of [
  ['invalid UTF-8', { [md]: Buffer.from([0xff]) }, /objectives\.md:1:.*UTF-8/],
  ['oversize Objective source', { [md]: ' '.repeat(65537) }, /objectives\.md:1:.*exceeds/],
  ['oversize secondary STATE', { [fallback]: ' '.repeat(65537) }, /STATE\.md:1:.*exceeds/],
  ['oversize typed output', { [handoff]: heading + '\n- ' + 'a'.repeat(65400) + '\n' }, /STATE\.md:1:.*exceeds 64 KiB/],
  ['duplicate Objective ID', { [md]: objective + '## sample: Again\n**State:** done\n' }, /objectives\.md:6:.*duplicate Objective/],
  ['malformed Objective ID', { [md]: objective.replace('## sample:', '## BAD:') }, /objectives\.md:4:.*malformed/],
  ['malformed header', { [md]: objective.replace('active ·', 'other ·') }, /objectives\.md:2:.*header/],
  ['duplicate header', { [md]: objective.replace('\n\n', '\n**Priority:** low\n\n') }, /objectives\.md:3:.*duplicate/],
  ['missing State', { [md]: objective.replace('**State:** active\n', '') }, /objectives\.md:4:.*missing State/],
  ['malformed field', { [md]: objective + '**Next: Broken\n' }, /objectives\.md:6:.*malformed field/],
  ['duplicate field', { [md]: objective + '**State:** done\n' }, /objectives\.md:6:.*duplicate/],
  ['unknown field', { [md]: objective + '**Future:** Keep this\n' }, /objectives\.md:6:.*unknown/],
  ['Objective comment', { [md]: objective + '**Next:** Repeat <!-- keep -->\n' }, /objectives\.md:6:.*comment/],
  ['Objective prose', { [md]: objective + 'Keep this note.\n' }, /objectives\.md:6:.*prose/],
  ['unusable Evidence', { [md]: objective + '**Evidence:** ../sample\n' }, /objectives\.md:6:.*Evidence link/],
  ['unusable Feature', { [md]: objective + '**Features:** /sample\n' }, /objectives\.md:6:.*Features link/],
  ['Waiting prose', { [handoff]: waiting + 'Explain why first.\n' }, /STATE\.md:3:.*prose/],
  ['Waiting comment', { [handoff]: waiting + '<!-- keep this note -->\n' }, /STATE\.md:3:.*comment/],
  ['comment in a continuation', { [handoff]: waiting + '  <!-- preserve -->\n' }, /STATE\.md:3:.*comment/],
  ['fenced example', { [handoff]: '```md\n' + waiting + '```\n' }, /STATE\.md:2:.*embedded Waiting/],
  ['decision note', { [handoff]: waiting + '- Owner 2024-02-29: chose the first.\n' }, /STATE\.md:3:.*decision note/],
  ['placeholder', { [handoff]: heading + '\n- None.\n' }, /STATE\.md:2:.*placeholder/],
  ['malformed Waiting bullet', { [handoff]: waiting + '+ Keep the sample.\n' }, /STATE\.md:3:.*malformed Waiting/],
  ['malformed request ID', { [handoff]: heading + '\n- [rx] Choose one.\n' }, /STATE\.md:2:.*ID/],
  ['duplicate request ID', { [handoff]: heading + '\n- [r1] Choose.\n- [r01] Choose two.\n' }, /STATE\.md:3:.*duplicate request ID/],
  ['invalid date', { [handoff]: heading + '\n- 2024-02-30 Choose.\n' }, /STATE\.md:2:.*opening date/],
  ['ambiguous date', { [handoff]: heading + '\n- 2024-02-29: Choose.\n' }, /STATE\.md:2:.*ambiguous opening date/],
  ['ambiguous marker', { [handoff]: heading + '\n- Choose (work waits) or defer.\n' }, /STATE\.md:2:.*ambiguous.*marker/],
  ['duplicate marker', { [handoff]: heading + '\n- Choose. (work waits) (work waits)\n' }, /STATE\.md:2:.*duplicate work waits/],
  ['mismatched marker delimiters', { [handoff]: heading + '\n- Choose. (work waits）\n' }, /STATE\.md:2:.*ambiguous.*delimiters/],
  ['changed order from a legacy instant', { [handoff]: waiting + '- 2024-02-29T02:03:04.005Z Choose two.\n' }, /STATE\.md:3:.*changes the legacy request order/],
  ['changed legacy rank', { [handoff]: heading + '\n- [r1] Choose. (work waits) (waits on sample/01)\n' }, /STATE\.md:2:.*legacy rank/],
  ['unusable request dependency', { [handoff]: heading + '\n- Choose. (waits on OLD-REF)\n' }, /STATE\.md:2:.*unusable waits on link/],
  ['broken Objective link', { [handoff]: heading + '\n- [r1] Choose. (objective missing)\n' }, /STATE\.md:2:.*unusable Objective link/],
  ['duplicate Waiting section', { [handoff]: waiting + waiting }, /STATE\.md:3:.*duplicate/],
  ['malformed Waiting heading', { [handoff]: waiting.replace(heading, heading + ':') }, /STATE\.md:1:.*malformed/],
  ['both STATE candidates have Waiting', { [fallback]: waiting }, /^.*STATE\.md:1:.*duplicate or shadowed/],
  ['shadowed fallback Waiting', { [handoff]: '## Now: Current\n', [fallback]: waiting }, /STATE\.md:1:.*shadowed/],
  ['mixed store', { [typed]: JSON.stringify(emptyDoc) }, /objectives\.md:1:.*mixed.*typed/],
  ['invalid typed store', { [typed]: '{"version":2}' }, /objectives\.json:1:.*repair or restore/],
]) test(`refuses ${name} without touching any input or index entry`, t => {
  const f = fixture(t, { [md]: objective, [handoff]: waiting, ...patch });
  unchanged(f, pattern);
});

test('preview names a comment even with a dirty input; removing it permits apply', t => {
  const f = fixture(t);
  f.write(handoff, waiting + '<!-- a decision note -->\n');
  unchanged(f, /STATE\.md:3:.*comment/, []);
  f.write(handoff, waiting);
  ok(f.run(['--apply']));
});

test('refuses symlinked input, symlinked parent and non-regular input', t => {
  const f = fixture(t);
  unlinkSync(join(f.root, handoff)); symlinkSync(join(f.root, md), join(f.root, handoff));
  unchanged(f, /STATE\.md:1:.*no symlinks/);
  unlinkSync(join(f.root, handoff)); mkdirSync(join(f.root, handoff));
  unchanged(f, /STATE\.md:1:.*regular/);
  rmSync(join(f.root, 'docs'), { recursive: true }); symlinkSync(join(f.root, '.hud'), join(f.root, 'docs'));
  unchanged(f, /STATE\.md:1:.*symlink or non-directory parent/);
});

test('apply requires clean tracked inputs and directs pending legacy writes to the sweep', t => {
  const f = fixture(t);
  f.write(md, objective + '**Next:** New.\n');
  put(f.digest, JSON.stringify({ '@objectives': resultDigest(objective + '**Next:** New.\n') }));
  unchanged(f, /objectives\.md:1:.*drain pending @objectives.*hud tickets commit/);
  f.git('add', md);
  unchanged(f, /objectives\.md:1:.*not clean and tracked/);
  f.commit(); f.git('update-index', '--assume-unchanged', handoff);
  unchanged(f, /STATE\.md:1:.*hidden/);
});

test('refuses incomplete untracked JSON or an uncommitted deletion instead of reporting a no-op', t => {
  const f = fixture(t, {});
  f.write(typed, JSON.stringify(emptyDoc));
  unchanged(f, /objectives\.json:1:.*partly applied/);
  unlinkSync(join(f.root, typed));
  f.write(md, objective); f.commit(); unlinkSync(join(f.root, md));
  unchanged(f, /objectives\.md:1:.*partly applied/, []);
  f.write(typed, JSON.stringify(emptyDoc)); f.commit();
  f.write(fallback, waiting);
  unchanged(f, /STATE\.md:1:.*mixed.*typed.*hud_objective/);
});

test('Git commit failure restores bytes, the digest file and the migration index entry', t => {
  const f = fixture(t);
  f.write('staged.txt', 'staged before migration\n'); f.git('add', 'staged.txt');
  f.write('dirty.txt', 'dirty before migration\n');
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const shim = join(f.dir, 'shim');
  put(join(shim, 'git'), `#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then echo 'injected commit failure' >&2; exit 1; fi\ndone\nexec '${gitPath}' "$@"\n`, 0o700);
  const before = f.snapshot();
  const out = f.run(['--apply'], { PATH: `${shim}:${process.env.PATH}` });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /injected commit failure/);
  const after = f.snapshot();
  assert.deepEqual(after.project, before.project);
  assert.deepEqual(after.private, before.private);
  assert.equal(after.head, before.head);
  assert.equal(f.git('diff', '--cached', '--name-only'), 'staged.txt\n');
  assert.equal(f.git('ls-files', '--', typed), '');
  ok(f.run(['--apply']));
});
