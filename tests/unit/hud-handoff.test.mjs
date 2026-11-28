import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../../bin/hud', import.meta.url));
const delta = '# Handoff: synthetic\n\n## Immediate Next Action\nCheck the queue.\n';
const id = (kind, n) => kind + n.toString(16).padStart(16, '0');
function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'hud-handoff-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = fs.realpathSync(base), repo = join(root, 'repo'), home = join(root, 'hud');
  const dir = join(repo, 'tmp/handoff'), file = join(dir, 'sample.md');
  const env = { ...process.env, HUD_HOME: home };
  const write = (path, value) => {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  write(join(repo, 'tracked.txt'), 'before\n');
  write(join(repo, '.gitignore'), '/tmp/\n');
  git('init', '-qb', 'synthetic');
  git('add', '.');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'Seed');
  write(file, delta);
  const stamp = (path = 'tmp/handoff/sample.md', cwd = repo) => spawnSync(process.execPath, [bin, 'handoff', 'stamp', path], {
    cwd, env, encoding: 'utf8', timeout: 10000,
  });
  const flow = (flow, fields) => write(join(home, 'flows', `${flow}.json`), { flow, project_root: repo, ...fields });
  const job = (n, state, fields) => {
    const job = id('j', n), dir = join(home, 'jobs', job);
    write(join(dir, 'job.json'), { job, role: 'imp', cwd: repo, project_root: repo, ...fields });
    write(join(dir, 'STATUS.json'), { state });
    return dir;
  };
  return { root, repo, home, dir, file, git, stamp, write, flow, job };
}

test('stamp records scoped Git and runtime facts and replaces its block', (t) => {
  const f = fixture(t);
  f.write(join(f.repo, 'tracked.txt'), 'after\n');
  f.write(join(f.repo, 'untracked.txt'), 'untracked\n');
  assert.equal(f.git('status', '--porcelain'), 'M tracked.txt\n?? untracked.txt');
  f.git('config', 'status.showUntrackedFiles', 'no');
  f.write(join(f.home, 'unattended.json'), { enabled: true, root: f.repo, objectives: ['synthetic-goal'] });
  f.write(join(f.home, 'unattended-diagnostics.json'), [{ objective: 'synthetic-goal', reason: 'Synthetic diagnostic' }]);
  const outside = join(f.root, 'not-a-ticket.md');
  f.write(outside, '**Status:** done\n');
  f.flow(id('q', 1), { root: f.repo, state: 'paused', handback: { step: 'review' }, todo: [{}],
    tickets: [{ ticket: 'sample/01', path: outside, held: { reason: 'Synthetic hold' } }], unattended: { objective: 'synthetic-goal' } });
  f.flow(id('w', 2), { state: 'working', steps: { a: { state: 'ready' }, check: { state: 'running' } } });
  f.flow(id('b', 3), { state: 'paused' });
  f.flow(id('f', 4), { state: 'running', wt: { main_root: f.repo }, step: 'gate[1]: npm test' });
  f.flow(id('w', 5), { project_root: '/synthetic-other', state: 'working' });
  const working = f.job(1, 'working');
  for (let n = 1; n <= 51; n++) f.write(join(working, `qa/q${n}.md`), 'Synthetic question body');
  const perm = id('perm-', 1);
  f.write(join(working, 'permissions.json'), { active: perm, entries: [{ id: perm, text: 'Synthetic prompt',
    reason: 'Synthetic reason', options: [], action: 'main', outcome: 'pending' }] });
  const unread = join(f.job(2, 'closed', { role: 'reviewer' }), 'report.md');
  f.write(unread, 'Synthetic unread report body');
  f.write(join(f.job(3, 'done', { read_at: '2099-01-01T00:00:00Z' }), 'report.md'), 'Already read');
  f.job(4, 'working', { project_root: '/synthetic-other' });
  f.job(5, 'queued');
  f.job(6, 'waiting_orchestrator');

  const first = f.stamp();
  assert.equal(first.status, 0, first.stderr);
  const text = fs.readFileSync(f.file, 'utf8');
  assert.ok(text.startsWith(delta));
  for (const fact of [
    `repo_root: ${JSON.stringify(f.repo)}`, 'branch: "synthetic"', `HEAD: ${f.git('rev-parse', 'HEAD')}`,
    'dirty tracked: 1', 'untracked: 1', 'synthetic-goal', `unverified: ${id('q', 1)} "synthetic-goal" "sample/01"`, 'Synthetic diagnostic',
    `${id('q', 1)} ticket-queue paused — step: "review"; todo: 1`, `${id('w', 2)} workflow working — step: "check"`,
    `${id('b', 3)} batch paused — step: "items"`, `${id('f', 4)} land running — step: "gate[1]"`,
    `${id('j', 1)} "imp" working`, `${id('j', 2)} "reviewer" closed (unread report) — report: ${JSON.stringify(unread)}`,
    `${id('j', 5)} "imp" queued`, `${id('j', 6)} "imp" waiting_orchestrator`, `${id('j', 1)} q1\n`, `+1 more`, `${id('j', 1)} ${perm}`,
  ]) assert.ok(text.includes(fact), fact);
  for (const excluded of [id('w', 5), id('j', 3), id('j', 4), 'q51\n', 'Synthetic question body', 'Synthetic unread report body', 'Synthetic prompt']) {
    assert.ok(!text.includes(excluded), excluded);
  }
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(join(dirname(unread), 'job.json'), 'utf8')).read_at, undefined);
  f.write(join(working, 'qa/q1.answer.md'), 'Answered');
  const second = f.stamp(f.file, f.dir);
  assert.equal(second.status, 0, second.stderr);
  const refreshed = fs.readFileSync(f.file, 'utf8');
  assert.ok(refreshed.startsWith(delta));
  assert.equal(refreshed.match(/^## HUD runtime \(stamped .*\)$/gm)?.length, 1);
  assert.doesNotMatch(refreshed, / q1\n|\+1 more/);
});

test('stamp reserves the first job rows for active work and bounds recent project unread reports', t => {
  const f = fixture(t), now = Date.now();
  for (let n = 1; n <= 110; n++) {
    const fields = n === 109 ? { parent_job: id('j', 111) } : n === 110 ? { project_root: '/synthetic-other' } : {};
    const file = join(f.job(n, 'closed', fields), 'report.md');
    f.write(file, 'Synthetic report');
    const at = new Date(now - (n <= 56 ? 25 * 3_600_000 : (110 - n) * 60_000));
    fs.utimesSync(file, at, at);
  }
  f.job(0, 'queued', { parent_job: id('j', 111) });
  f.job(111, 'working');
  const result = f.stamp();
  assert.equal(result.status, 0, result.stderr);
  const section = fs.readFileSync(f.file, 'utf8').split('### Jobs: active or unread\n')[1].split('\n\n')[0];
  const rows = section.split('\n');
  assert.deepEqual(rows.slice(0, -1).map(row => row.split(' ')[1]),
    [111, 0, ...Array.from({ length: 48 }, (_, i) => 108 - i)].map(n => id('j', n)));
  assert.equal(rows.at(-1), '- +4 more'); // 52 eligible unread reports; 48 fit.
});

test('stamp refuses unsafe input without writing and marks unreadable runtime sources', (t) => {
  const f = fixture(t);
  const outside = join(f.repo, 'outside.md'), link = join(f.dir, 'link.md'), parent = join(f.dir, 'alias');
  const big = join(f.dir, 'big.md'), invalid = join(f.dir, 'invalid.md'), missing = join(f.dir, 'missing.md');
  f.write(outside, delta); f.write(big, 'x'.repeat(32769)); f.write(invalid, Buffer.from([0xc3, 0x28]));
  fs.symlinkSync(f.file, link); fs.symlinkSync(f.repo, parent, 'dir');
  const before = new Map([f.file, outside, big, invalid].map(file => [file, fs.readFileSync(file)]));
  for (const [path, message] of [[outside, /under tmp\/handoff/], [link, /symlink/], [join(parent, 'outside.md'), /symlink/],
    [big, /32 KiB/], [invalid, /UTF-8/], [missing, /existing regular file/]]) {
    const result = f.stamp(path);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
    for (const [path, contents] of before) assert.deepEqual(fs.readFileSync(path), contents);
    assert.ok(!fs.existsSync(missing));
  }
  f.write(join(f.home, 'flows'), 'not a directory');
  const job = f.job(1, 'working');
  fs.mkdirSync(join(job, 'report.md')); // The report is unreadable; the active job is still known.
  f.write(join(job, 'qa'), 'not a directory');
  f.write(join(job, 'permissions.json'), 'not JSON');
  f.write(join(f.home, 'unattended.json'), 'not JSON');
  f.git('config', 'filter.unsafe=name.clean', 'false');
  const valid = f.stamp();
  assert.equal(valid.status, 0, valid.stderr);
  const stamped = fs.readFileSync(f.file, 'utf8');
  assert.match(stamped, /dirty tracked: unavailable\n- untracked: unavailable/);
  assert.match(stamped, /### Active flows\n- unavailable/);
  assert.match(stamped, /### Unattended Objectives\n- unavailable/);
  assert.match(stamped, /### Open questions\n- unavailable/);
  assert.match(stamped, /### Pending worker permissions\n- unavailable/);
  assert.match(stamped, new RegExp(`${id('j', 1)} "imp" working`));
});

test('handoff skill teaches pointer-only main-session continuation and stamping', () => {
  const skill = fs.readFileSync(new URL('../../integrations/skills/hud-handoff/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /Pointer-only rule.*Never paraphrase.*docs\/spec.md.*Objectives.*tickets.*STATE.md.*committed diffs/);
  assert.match(skill, /hud handoff stamp <file>/);
  assert.match(skill, /main-session successor.*owner starts a fresh main session/);
  assert.match(skill, /Do not use `hud_create`: it starts a worker, not main/);
  assert.match(skill, /Use `hud_create` only when continuing a worker task/);
  assert.match(skill, /Settled job directories are deleted about a day after closure/);
});
