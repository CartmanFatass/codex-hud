// Strict Bash cases ported from pi-roles.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { writeContract } from '../../dist/harness/pi/worker/contract.js';
import { bashViolation, installGuard } from '../../dist/harness/pi/worker/guard.js';
import { installWorker } from '../../dist/harness/pi/worker/index.js';
import { piPackage } from '../fakes/pi.mjs';

const allowed = [
	"git status --short",
	"git diff",
	"git diff --stat HEAD~1",
	"git log --oneline -5",
	"git show HEAD:scripts/a.gd",
	"git stash list",
	"git branch --show-current",
	"git config --get user.name",
	"git tag --list",
	"git fetch --dry-run",
	"ls -la scripts/",
	"grep -rn 'foo' scripts/ 2>/dev/null",
	"tools/test.sh --filter=tac_ 2>&1 | tail -20",
	"python3 -c 'print(1)' >/dev/null",
	"cat a.md | head -50",
	"echo hi 1>&2",
	"rg install docs/",
	"sed -n '1,40p' file.gd",
	"codegraph explore 'TacBattle apply'",
	"git -C /repo diff --name-only",
	"node -e 'const f = (x) => x > 1'",
	'grep -n "=>" src/a.ts',
	"rg 'a > b' docs/",
	'node -e "console.log(1 > 0)" 2>&1 | head',
	"echo 'x >> y'",
	String.raw`echo "escaped \" > still data"`,
	'echo a#b "a > b"',
	'echo $# "a > b"',
	String.raw`echo a\ #b "a > b"`,
	'echo "$(echo ok # ) \' \"\n)"',
	// A line break inside quotes is data; comments are understood across lines.
	'echo "a\n> b"',
	'echo "a\\\n> b"',
	"node -e '\nconst f = (x) => x > 1;\nconsole.log(f(2))\n' | head",
	// A quoted-delimiter heredoc body is stdin data for a non-shell reader.
	"node <<'JS'\nconst f = (x) => x > 1;\nJS",
	"/repo/tmp/env.sh node --input-type=module <<'NODE'\nconst a = [1].map((x) => x);\nNODE",
	"python3 - <<'PY'\nprint('a' if 2 > 1 else 'b')\nx = (install)\nPY",
	"cat <<-'EOF'\n\ta > b\n\tEOF",
	'node - <<"JS"\nconst x = 1 > 0;\nJS',
	// Expansions inside single quotes are script text, not shell.
	"node -e 'const f = (x) => `${x}`; console.log(f(1) > 0)'",
	"node -e 'const g = $(1); g > 0'",
];
const blocked = [
	["git add -A", "git"],
	["git commit -m x", "git"],
	["git -C /repo checkout main", "git"],
	["cd repo && git stash", "git"],
	["git stash push -m x", "git"],
	["git reset --hard", "git"],
	["git push origin main", "git"],
	["git branch -D feature", "git"],
	["git tag v1", "git"],
	["git config user.name x", "git"],
	["git worktree add ../x", "git"],
	["rm -rf build", "file-changing"],
	["cd x; rm a", "file-changing"],
	["mv a b", "file-changing"],
	["sudo chmod 600 f", "file-changing"],
	["echo x | tee out.txt", "file-changing"],
	["sed -i 's/a/b/' f.gd", "in-place"],
	["perl -pi -e 's/a/b/' f", "in-place"],
	["npm install left-pad", "package"],
	["pip install requests", "package"],
	["echo x > out.txt", "redirection"],
	["echo x >> out.txt", "redirection"],
	["cmd &> out.txt", "redirection"],
	["cmd 2> err.txt", "redirection"],
	['echo "a > b" > out.txt', "redirection"],
	["node -e 'x' > out.txt", "redirection"],
	['echo "$(cat a > b)"', "redirection"],
	['echo "`date > f`"', "redirection"],
	[String.raw`echo \" > f`, "redirection"],
	[String.raw`echo \" > f \"`, "redirection"],
	[String.raw`echo \' > f \'`, "redirection"],
	[`echo 'it'"'"'s' > f`, "redirection"],
	['echo "unterminated > f', "redirection"],
	["echo 'unterminated > f", "redirection"],
	['cat a 2>"err.txt"', "redirection"],
	["cmd &>'log'", "redirection"],
	["echo x > 'out.txt'", "redirection"],
	['echo "$(echo "data" > f)"', "redirection"],
	['echo "$(echo $(cat a > b))"', "redirection"],
	['echo "$( (cat a) > b)"', "redirection"],
	[String.raw`echo \\"data" > f`, "redirection"],
	['echo "`echo "data" > f`"', "redirection"],
	['echo ok # "\nprintf ok > out.txt\n# "', "redirection"],
	['echo "$(case x in x) printf ok > out.txt;; esac)"', "redirection"],
	['echo "$(case x in x) echo ok;; esac)" "a > b"', "redirection"],
	['echo "$(echo "$(case x in x) echo ok;; esac)")" > f', "redirection"],
	['echo a#b "data" > f', "redirection"],
	['echo ${x#y} "data" > f', "redirection"],
	['echo $# "data" > f', "redirection"],
	// Complex syntax keeps the conservative raw checks, even for quoted data.
	[String.raw`echo "\$(cat a > b)"`, "redirection"],
	['echo "$(echo \'a > b\')"', "redirection"],
	['echo "$(echo "a > b")"', "redirection"],
	['echo "`echo \'a > b\'`"', "redirection"],
	['echo ${x#y} "a > b"', "redirection"],
	['echo "$(printf %s ${v:-)}; printf ok > out.txt)"', "redirection"],
	[String.raw`echo $'it\'s' > out.txt; echo 'done'`, "redirection"],
	['echo "$(ca\\\nse x in x) printf ok > out.txt;; esac)"', "redirection"],
	// Isolate each gate item so removing it exposes a masked '>'.
	['echo "${v:-a > b}"', "redirection"],
	['echo $"a > b"', "redirection"],
	['cat <<<"a > b"', "redirection"],
	["cat <<'a > b'", "redirection"],
	["case x in x) echo 'a > b';; esac", "redirection"],
	// These constructs are deliberately outside the quote-masking fix.
	['[[ a > b ]]', "redirection"],
	['(( a > b ))', "redirection"],
	// Heredocs a shell may run, unquoted heredocs and text around a literal body stay checked.
	["bash <<'EOF'\nrm -rf x\nEOF", "file-changing"],
	["node <<'JS' | sh\nrm -rf x\nJS", "file-changing"],
	["ssh host <<'EOF'\necho x > f\nEOF", "redirection"],
	["node <<'JS'\nok\nJS\necho x > out.txt", "redirection"],
	["node <<'JS'\nunterminated > f", "redirection"],
	["cat <<EOF\na > b\nEOF", "redirection"],
	["node <<'JS' <<EOF\nx\nJS\na > b\nEOF", "redirection"],
	["cat <<<'EOF' > f\nEOF", "redirection"],
	// Expansions outside single quotes keep the raw check.
	["node -e 'x => x' $(echo y) > f", "redirection"],
	["echo $'a' > f", "redirection"],
	["node -e '`x`' \"$(cat a > b)\"", "redirection"],
	// Comments and new lines across a multi-line command.
	["echo ok # it's\necho x > f", "redirection"],
	["echo a\nrm -rf x", "file-changing"],
	["node -e '\nx\n' > out.txt", "redirection"],
	// All non-redirect checks must continue to inspect the raw command.
	["echo 'git add -A'", "git"],
	["echo 'x | tee out'", "file-changing"],
	["echo 'sed -i script file'", "in-place"],
	["echo 'npm install pkg'", "package"],
];

test('strict Bash guard preserves legacy read, quote, heredoc and mutation rules', () => {
  for (const cmd of allowed) assert.equal(bashViolation(cmd), undefined, `should allow: ${cmd}`);
  for (const [cmd, why] of blocked) assert.ok(bashViolation(cmd)?.includes(why), `should block (${why}): ${cmd}`);
});

function guardTools(mode, job, project, cwd) {
  let hook;
  installGuard({ on(event, fn) { assert.equal(event, 'tool_call'); hook = fn; } }, mode, job, project,
    (path, cwd) => resolve(cwd, path));
  const invoke = (toolName, input) => hook({ toolName, input }, { cwd });
  const bash = command => invoke('bash', { command });
  const write = path => invoke('write', { path });
  const scratchWrites = path => [write(path), bash(`printf x > "${path}"`), bash(`touch -- "${path}"`)];
  return { invoke, bash, write, scratchWrites };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });

for (const mode of ['strict', 'oracle']) test(`${mode} guard checks native file tools and Bash scratch paths`, t => {
  const root = mkdtempSync('/tmp/hud-guard-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'repo'), cwd = join(root, 'worktree');
  const job = join(root, 'jobs', 'synthetic'), scratch = join(root, 'scratch');
  const source = join(cwd, 'src.ts'), listing = join(scratch, 'file list'), report = join(job, 'report.md');
  const projectTmp = join(project, 'tmp'), worktreeTmp = join(cwd, 'tmp');
  const trackedDir = join(projectTmp, 'tasks', 'kept');
  for (const path of [trackedDir, job, scratch]) mkdirSync(path, { recursive: true });
  git(project, 'init', '-q');
  writeFileSync(join(project, '.gitignore'), '/tmp/tasks/\n/tmp/env.sh\n/tmp/ref/\n');
  writeFileSync(join(project, 'src.ts'), 'synthetic');
  writeFileSync(join(projectTmp, 'README.md'), 'synthetic');
  writeFileSync(join(trackedDir, 'tracked.md'), 'synthetic');
  git(project, 'add', '-f', '--', '.gitignore', 'src.ts', 'tmp');
  git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Synthetic fixture');
  git(project, 'worktree', 'add', '-q', '--detach', cwd);
  const worktreeOnly = 'tmp/tasks/worktree-only.md';
  writeFileSync(join(cwd, worktreeOnly), 'synthetic');
  git(cwd, 'add', '-f', '--', worktreeOnly);
  symlinkSync(cwd, join(scratch, 'repo-link'));
  symlinkSync(project, join(projectTmp, 'repo-link'));
  symlinkSync(scratch, join(worktreeTmp, 'scratch-link'));
  symlinkSync(join(worktreeTmp, 'missing.md'), join(worktreeTmp, 'dangling.md'));
  const repoLink = join(cwd, 'tmp-file-link');
  const tmpFile = join(worktreeTmp, 'tasks/file.md'), trackedLink = join(worktreeTmp, 'tasks/tracked-link.md');
  writeFileSync(tmpFile, 'synthetic');
  symlinkSync(tmpFile, repoLink);
  symlinkSync('file.md', trackedLink);
  git(cwd, 'add', '-f', '--', 'tmp/tasks/tracked-link.md');
  const fsmonitor = join(root, 'fsmonitor'), marker = join(root, 'fsmonitor-ran');
  writeFileSync(fsmonitor, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
  git(project, 'config', '--local', 'core.fsmonitor', fsmonitor);
  const linkTarget = join(scratch, 'link-target.md');
  writeFileSync(linkTarget, 'synthetic');
  linkSync(linkTarget, join(worktreeTmp, 'hard-link.md'));
  const { invoke, bash, write, scratchWrites } = guardTools(mode, job, project, cwd);
  assert.equal(invoke('read', { path: 'src.ts' }), undefined);
  assert.equal(write(report), undefined);
  assert.equal(bash('git status --short'), undefined);
  assert.equal(bash('git fetch --dry-run'), undefined);
  for (const path of ['src.ts', source, join(scratch, 'repo-link', 'src.ts'), `${scratch}/../repo/src.ts`]) assert.ok(write(path)?.block, path);
  assert.ok(invoke('edit', { path: listing })?.block);
  for (const command of [
    'git branch synthetic', 'git tag synthetic HEAD', 'git fetch origin', 'git -C "/tmp/test repo" add a',
    `sed --in-place 's/a/b/' "${listing}"`, `perl -pi.bak -e 's/a/b/' "${listing}"`, 'npm install synthetic',
    'printf x > src.ts', `printf x > "${source}"`, `echo x | tee "${scratch}/repo-link/src.ts"`,
    `cp "${listing}" "${cwd}"`, `mv "${source}" "${listing}"`, `rm -rf "${dirname(cwd)}"`,
    `touch "${listing}" "${source}"`, `echo x > "${listing}"; rm src.ts`,
    `env rm "${source}" && touch "${listing}"`, `npm ci > "${listing}"`,
  ]) assert.ok(bash(command)?.block, command);
  for (const path of [listing, '/dev/shm/hud-synthetic-scratch', join(job, 'notes.md')]) {
    for (const result of scratchWrites(path)) assert.equal(Boolean(result?.block), mode === 'strict', path);
  }
  for (const path of [join(projectTmp, 'tasks/X/file.md'), join(worktreeTmp, 'tasks/X/file.md'), join(project, worktreeOnly)]) {
    const [native, redirect, touch] = scratchWrites(path);
    assert.equal(Boolean(native?.block), mode === 'strict', path);
    assert.ok(redirect?.block, path);
    assert.ok(touch?.block, path);
  }
  for (const path of [
    join(project, 'src.ts'), projectTmp, worktreeTmp, join(projectTmp, 'repo-link/src.ts'),
    join(worktreeTmp, 'scratch-link/file.md'), `${worktreeTmp}/tasks/../file.md`,
    join(worktreeTmp, 'hard-link.md'), join(worktreeTmp, 'dangling.md'), repoLink, trackedLink,
    join(projectTmp, 'README.md'), join(worktreeTmp, 'README.md'), join(cwd, worktreeOnly),
    trackedDir, join(worktreeTmp, 'tasks', 'kept'), join(projectTmp, 'not-ignored.md'),
    join(projectTmp, 'tasks'), join(worktreeTmp, 'tasks'), join(projectTmp, 'env.sh'),
    join(projectTmp, 'ref', 'synthetic-checkout', 'notes.md'),
  ]) {
    for (const result of scratchWrites(path)) assert.ok(result?.block, path);
  }
  assert.ok(bash(`rm "${repoLink}"`)?.block);
  assert.ok(bash(`rm -r "${trackedDir}"`)?.block);
  assert.equal(Boolean(write('tmp/tasks/X/file.md')?.block), mode === 'strict');
  assert.ok(invoke('edit', { path: 'tmp/tasks/X/file.md' })?.block);
  if (mode === 'oracle') {
    assert.match(write(source).reason, /documents go to tmp\/tasks\/ with the write tool; scripts and scratch go to \/tmp, \/dev\/shm or the job directory/i);
    const tasks = join(worktreeTmp, 'tasks'), checkout = join(tasks, 'checkout'), nestedTree = join(tasks, 'nested-tree');
    const cleanTree = join(tasks, 'clean-tree'), externalTree = join(scratch, 'external-tree');
    const emptyScratch = join(scratch, 'empty');
    for (const dir of [join(checkout, '.git'), nestedTree, cleanTree, join(externalTree, '.git'), emptyScratch])
      mkdirSync(dir, { recursive: true });
    symlinkSync(tmpFile, join(job, 'src.ts'));
    writeFileSync(join(nestedTree, '.git'), 'gitdir: synthetic\n');
    symlinkSync(cleanTree, join(checkout, 'out'));
    for (const path of [join(checkout, 'notes.md'), join(checkout, 'out', 'notes.md'), join(nestedTree, 'notes.md')]) {
      assert.ok(write(path)?.block, path);
    }
    const projectTasks = join(projectTmp, 'tasks');
    for (const command of [
      `mv "${externalTree}" "${tasks}/new-tree"`, `cp -r "${emptyScratch}" "${projectTasks}/new-tree"`,
      `rmdir "${cleanTree}"`, `rmdir -p "${cleanTree}"`, `cp -p "${source}" "${cleanTree}"`, `cp "${source}" "${job}"`,
      `touch "${listing}" && printf x > "${projectTasks}/file.md"`,
      `printf x > "${scratch}/repo-link/tmp/tasks/file.md"`,
    ]) assert.ok(bash(command)?.block, command);
    for (const command of [
      `mv "${externalTree}" "${job}/new-tree"`, `cp -r "${externalTree}" "${scratch}/new-tree"`,
      `rmdir "${emptyScratch}"`, `cp -p "${source}" "${scratch}"`,
    ]) assert.equal(bash(command), undefined, command);
    assert.ok(guardTools('oracle', cleanTree, project, cwd).bash(`printf x > "${cleanTree}/report.md"`)?.block);
    writeFileSync(join(project, '.git', 'index'), 'invalid synthetic index');
    assert.ok(write(join(projectTmp, 'tasks/X/file.md'))?.block, 'Git index read failed');
  }
  assert.equal(existsSync(marker), false, 'guard must not execute the configured fsmonitor');
  assert.ok(bash(`mkdir -p "${scratch}/nested" && cp "${source}" "${listing}"`)?.block);
  assert.ok(bash(`echo x | tee -a "${listing}" >/dev/null`)?.block);
  if (mode === 'oracle') {
    for (const command of [
      `touch "${listing}"; true`, `false || touch "${listing}"`, `true\ntouch "${listing}"`,
      `touch "${listing}" &`, `(touch "${listing}")`,
      `printf x > "${listing}" | cat`, `echo "$(touch '${listing}')"`,
      `echo "\`touch '${listing}'\`"`, `xargs touch -- "${listing}"`,
      `xargs echo > "${listing}"`, `find "${scratch}" -exec touch '{}' ';'`,
    ]) assert.ok(bash(command)?.block, command);
    for (const command of [
      'pwd; ls && cat /dev/null | head', 'echo "$(pwd)"', '(pwd)', 'printf x | xargs echo',
      `find "${scratch}" -exec ls '{}' ';'`, `printf '%s' 'x;y|z' > "${listing}"\n`,
    ]) assert.equal(bash(command), undefined, command);
  }
});

test('oracle refuses moving a scratch tree and writing through its symlink in one Bash call', t => {
  const root = mkdtempSync('/tmp/hud-guard-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'repo'), job = join(root, 'job');
  const tree = join(root, 'tree'), moved = join(root, 'moved');
  for (const dir of [project, job, tree]) mkdirSync(dir);
  symlinkSync(project, join(tree, 'link'));
  const { bash } = guardTools('oracle', job, project, project);
  const mv = `mv "${tree}" "${moved}"`, touch = `touch "${moved}/link/file.md"`;
  assert.equal(bash(touch), undefined, 'before the move, the target resolves under scratch');
  const refusal = bash(`${mv} && ${touch}`);
  assert.ok(refusal?.block);
  assert.match(refusal.reason, /split .* into separate Bash calls/i);
  assert.equal(bash(mv), undefined);
  execFileSync('mv', ['--', tree, moved]);
  assert.ok(bash(touch)?.block, 'after the move, the target resolves inside the project');
});

test('oracle refuses native writes to project tmp/tasks outside a Git work tree', t => {
  const root = mkdtempSync('/tmp/hud-guard-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'non-git'), job = join(root, 'job');
  mkdirSync(join(project, 'tmp', 'tasks'), { recursive: true });
  mkdirSync(job);
  writeFileSync(join(project, '.gitignore'), '/tmp/tasks/\n');
  const { write } = guardTools('oracle', job, project, project);
  assert.ok(write(join(project, 'tmp/tasks/file.md'))?.block);
});

function oracleJob(t) {
  const root = mkdtempSync('/tmp/hud-guard-');
  const jobId = 'j1111111111111111', job = join(root, 'jobs', jobId), cwd = join(root, 'repo');
  const previous = process.env.HUD_JOB_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.HUD_JOB_DIR; else process.env.HUD_JOB_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(job, { recursive: true });
  mkdirSync(cwd);
  git(cwd, 'init', '-q');
  writeFileSync(join(cwd, '.gitignore'), '/tmp/tasks/\n');
  writeFileSync(join(job, 'job.json'), JSON.stringify({ job: jobId, role: 'oracle', headless: true, project_root: cwd }));
  writeContract(job, {
    version: 1, job: jobId, role: 'oracle', instructions: 'oracle', guard: 'oracle',
    session: join(job, 'session.jsonl'), explicitTools: true, tps: false,
  });
  process.env.HUD_JOB_DIR = job;
  return { root, job, cwd };
}

test('the installed pi worker accepts native tmp/tasks documents but refuses altered spellings and Bash writes', async t => {
  const pkg = piPackage();
  if (!pkg) return t.skip('pi package not installed');
  const { root, cwd } = oracleJob(t);
  const { createWriteTool, DefaultResourceLoader } = await import(pathToFileURL(join(pkg.root, 'dist/bundle/index.js')).href);
  const loader = new DefaultResourceLoader({
    cwd, agentDir: join(root, 'pi'), noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [resolve('integrations/pi/worker/hud-worker.mjs')],
  });
  await loader.reload();
  const { errors, extensions } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const [hook] = extensions[0].handlers.get('tool_call');
  const write = path => hook({ toolName: 'write', input: { path } }, { cwd });
  const path = 'tmp/tasks/X/two words.md', content = 'Synthetic document\n';
  assert.equal(write(path), undefined);
  await createWriteTool(cwd).execute('synthetic-write', { path, content });
  assert.equal(readFileSync(join(cwd, path), 'utf8'), content);
  for (const altered of ['tmp/tasks/X/two\u00a0words.md', '@tmp/tasks/X/file.md', 'tmp/tasks/X/../file.md']) {
    assert.ok(write(altered)?.block, altered);
  }
  assert.ok(hook({ toolName: 'bash', input: { command: `printf x > "${join(cwd, path)}"` } }, { cwd })?.block);
});

test('an unavailable pi write resolver is logged once without affecting hud_report', async t => {
  const { job, cwd } = oracleJob(t);
  const diagnostic = t.mock.method(console, 'error', () => {});
  const handlers = new Map(), tools = new Map();
  await installWorker({
    on: (name, handler) => handlers.set(name, handler),
    registerTool: tool => tools.set(tool.name, tool),
  }, undefined, async () => { throw new Error('synthetic resolver load failure'); });
  const hook = handlers.get('tool_call');
  for (const path of ['tmp/tasks/X/file.md', join(job, 'report.md')]) {
    assert.ok(hook({ toolName: 'write', input: { path } }, { cwd })?.block);
  }
  assert.equal(hook({ toolName: 'bash', input: { command: `touch "${job}/scratch"` } }, { cwd }), undefined);
  assert.ok(tools.has('hud_report'));
  assert.equal(hook({ toolName: 'hud_report', input: { text: 'Synthetic report' } }, { cwd }), undefined);
  assert.equal(diagnostic.mock.callCount(), 1);
  assert.match(diagnostic.mock.calls[0].arguments[0], /^\[hud-worker\] Pi write path resolver unavailable[^\r\n]*$/);
});
