import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { workSummaryPath } from '../../dist/collectors/work-summary-snapshot.js';
import { extractColdArchive, findColdMember } from '../../dist/roles/cold-archive.js';
import { waitUntilFs } from '../../dist/utils/fs-wait.js';
import { writeFixtureFile } from '../helpers/thin-mcp-files.mjs';
import { fixture, realSession, expired, destination, hour, until } from '../helpers/job-retention-fixture.mjs';

for (const layout of ['sessions', '.dispatch/helper/sessions']) {
  test(`retention moves real ${layout} history byte-for-byte before deleting the job`, async (t) => {
    const f = fixture(t), dir = f.job(expired());
    const { bytes } = realSession(dir, layout);
    const { child, exited } = f.start();
    await exited;
    assert.equal(child.exitCode, 0);
    assert.deepEqual(fs.readFileSync(destination(f.pi)), bytes);
    assert.equal(fs.existsSync(dir), false);
  });
}

test('helper receipt beside sonic sessions keeps the watcher alive and preserves expired history', { timeout: 60000 }, async (t) => {
  const f = fixture(t), open = f.job({ state: 'working' }), old = f.job(expired());
  const active = realSession(open, '.dispatch/sonic-1/sessions');
  const settled = realSession(old, '.dispatch/sonic-1/sessions');
  const { child, exited, stderr } = f.start();
  await until(() => child.exitCode !== null || !fs.existsSync(old), t.signal);
  assert.equal(child.exitCode, null, stderr());
  assert.equal(fs.existsSync(old), false);
  assert.deepEqual(fs.readFileSync(destination(f.pi)), settled.bytes);
  assert.deepEqual(fs.readFileSync(active.source), active.bytes, 'active sessions stay in the job');
  writeFixtureFile(join(open, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: new Date().toISOString() }));
  await exited;
  assert.equal(child.exitCode, 0);
  assert.deepEqual(fs.readFileSync(active.source), active.bytes);
});

for (const odd of ['dispatch file', 'linked helper file', 'unreadable sessions']) {
  test(`an odd ${odd} does not block deletion and reaping of other jobs`, {
    timeout: 10000, skip: odd === 'unreadable sessions' && process.getuid?.() === 0 ? 'root bypasses chmod 000' : false,
  }, async (t) => {
    let unreadable;
    t.after(() => { if (unreadable) fs.chmodSync(unreadable, 0o700); });
    const f = fixture(t), bad = f.job(expired()), old = f.job(expired());
    const tabbed = f.job({ state: 'closed', ended_at: new Date().toISOString() }, {}, true);
    const { source, bytes } = realSession(bad);
    if (odd === 'dispatch file') fs.writeFileSync(join(bad, '.dispatch'), 'Synthetic incomplete helper layout.\n');
    if (odd === 'linked helper file') {
      fs.mkdirSync(join(bad, '.dispatch'));
      fs.symlinkSync(join(bad, 'report.md'), join(bad, '.dispatch', 'linked'));
    }
    if (odd === 'unreadable sessions') {
      unreadable = join(bad, 'sessions');
      fs.chmodSync(unreadable, 0);
    }
    const { child, exited } = f.start();
    await exited;
    if (unreadable) fs.chmodSync(unreadable, 0o700);
    assert.equal(child.exitCode, 0);
    const kept = odd !== 'linked helper file';
    assert.deepEqual(fs.readFileSync(kept ? source : destination(f.pi)), bytes);
    assert.equal(fs.existsSync(bad), kept, 'uncertain session discovery retains the job; linked helpers are ignored');
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.readFileSync(join(f.home, 'reaps'), 'utf8'), tabbed + '\n');
    assert.ok(JSON.parse(fs.readFileSync(join(tabbed, 'job.json'), 'utf8')).reaped_at);
    const errors = f.log().split('\n').filter((line) => line.includes(`keep ${bad.split('/').at(-1)} `));
    assert.equal(errors.length, kept ? 2 : 0, 'housekeeping and the failing retention step each report their failure');
    if (kept) assert.match(errors[0], odd === 'dispatch file' ? /ENOTDIR/ : /EACCES/);
    if (odd === 'unreadable sessions') assert.match(f.log(), /cold archive: .*EACCES/);
    assert.equal(fs.existsSync(join(f.home, 'watch.pid')), false);
  });
}

for (const fault of ['unreadable sessions', 'dispatch file']) {
  test(`working tabbed job with ${fault} stays open through housekeeping errors and is reaped`, {
    timeout: 60000, skip: fault === 'unreadable sessions' && process.getuid?.() === 0 ? 'root bypasses chmod 000' : false,
  }, async (t) => {
    let unreadable;
    t.after(() => { if (unreadable) fs.chmodSync(unreadable, 0o700); });
    const f = fixture(t), first = f.job({ state: 'working' }, {}, true);
    const second = fault === 'unreadable sessions' ? f.job({ state: 'working' }, {}, true) : null;
    if (second) {
      unreadable = join(first, 'sessions');
      fs.mkdirSync(unreadable);
      fs.chmodSync(unreadable, 0);
    } else fs.writeFileSync(join(first, '.dispatch'), 'Synthetic incomplete dispatch.\n');
    const { child, exited } = f.start();
    await until(() => child.exitCode !== null || (fs.existsSync(join(f.home, 'watch.log')) && f.log().includes('keep ')), t.signal);
    assert.equal(child.exitCode, null, 'housekeeping does not erase the only open job');
    if (second) {
      writeFixtureFile(join(second, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: new Date().toISOString() }));
      await until(() => child.exitCode !== null || JSON.parse(fs.readFileSync(join(second, 'job.json'), 'utf8')).reaped_at, t.signal);
      assert.ok(JSON.parse(fs.readFileSync(join(second, 'job.json'), 'utf8')).reaped_at, 'the second tab is reaped');
    }
    // A fresh summary proves a scan after the reap kept watching, rather than going idle.
    const summary = workSummaryPath(f.home);
    fs.rmSync(summary, { force: true });
    writeFixtureFile(join(first, 'report.md'), 'Synthetic report.');
    await until(() => child.exitCode !== null || fs.existsSync(summary), t.signal);
    assert.equal(child.exitCode, null, 'the first job still keeps the watcher alive after the second settles');
    if (unreadable) fs.chmodSync(unreadable, 0o700);
    writeFixtureFile(join(first, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: new Date().toISOString() }));
    await until(() => child.exitCode !== null || child.signalCode !== null, t.signal);
    await exited;
    assert.equal(child.exitCode, 0);
    assert.equal(fs.readFileSync(join(f.home, 'reaps'), 'utf8'), (second ? second + '\n' : '') + first + '\n');
    assert.ok(JSON.parse(fs.readFileSync(join(first, 'job.json'), 'utf8')).reaped_at);
    assert.equal(fs.existsSync(join(f.home, 'watch.pid')), false);
  });
}

for (const file of ['job.json', 'STATUS.json', 'SESSION.txt']) {
  test(`an unreadable ${file} counts as possibly open until it can be read`, {
    timeout: 30000, skip: process.getuid?.() === 0 ? 'root bypasses chmod 000' : false,
  }, async (t) => {
    let unreadable;
    t.after(() => { if (unreadable) fs.chmodSync(unreadable, 0o600); });
    const f = fixture(t), dir = f.job({ state: 'working' }, {}, true);
    unreadable = join(dir, file);
    fs.chmodSync(unreadable, 0);
    const { child, exited, stderr } = f.start();
    // Only a scan that counted an open job tries to subscribe to the fixture's absent socket.
    await Promise.race([exited, waitUntilFs({ targets: [{ dir: f.home }], timeoutMs: Infinity, signal: t.signal,
      check: () => ({ done: fs.existsSync(join(f.home, 'watch.log')) && f.log().includes('herdr events unavailable') }),
    })]);
    assert.match(f.log(), /keep /);
    assert.equal(child.exitCode, null, 'uncertain lifecycle evidence must not mean nothing open');
    fs.chmodSync(unreadable, 0o600);
    writeFixtureFile(join(dir, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: new Date().toISOString() }));
    await exited;
    assert.equal(child.exitCode, 0, stderr());
    assert.equal(fs.readFileSync(join(f.home, 'reaps'), 'utf8'), dir + '\n');
  });
}

for (const state of ['closed', 'failed', 'stopped']) {
  test(`expired ${state} job reaps its tab before retention, then keeps a full day after reap`, async (t) => {
    const f = fixture(t), dir = f.job({ ...expired(), state }, {}, true);
    const { source, bytes } = realSession(dir);
    const first = f.start();
    await first.exited;
    assert.equal(first.child.exitCode, 0);
    assert.ok(fs.existsSync(join(dir, 'STATUS.json')));
    assert.equal(fs.readFileSync(join(dir, 'SESSION.txt'), 'utf8'), 'TAB=synthetic-tab\n');
    assert.deepEqual(fs.readFileSync(source), bytes, 'no session move before tab reap');
    assert.equal(fs.readFileSync(join(f.home, 'reaps'), 'utf8'), dir + '\n');
    assert.equal(f.log().includes('delete '), false);
    const reaped = Date.parse(JSON.parse(fs.readFileSync(join(dir, 'job.json'), 'utf8')).reaped_at);
    assert.ok(Math.abs(reaped - Date.now()) < 5000, 'reaped_at records the actual close time');
    const second = f.start(`Date.now = () => ${reaped + 23 * hour};`);
    await second.exited;
    assert.equal(second.child.exitCode, 0);
    assert.deepEqual(fs.readFileSync(source), bytes);
    assert.equal(fs.existsSync(destination(f.pi)), false);
    const third = f.start(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
Date.now = () => ${reaped + 25 * hour};
const rm = fs.rmSync;
fs.rmSync = (path, options) => {
  assert.equal(fs.existsSync(${JSON.stringify(source)}), false, 'move sessions before delete');
  assert.deepEqual(fs.readFileSync(${JSON.stringify(destination(f.pi))}), Buffer.from(${JSON.stringify([...bytes])}));
  return rm(path, options);
};
syncBuiltinESMExports();`);
    await third.exited;
    assert.equal(third.child.exitCode, 0);
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(fs.readFileSync(destination(f.pi)), bytes);
    assert.equal(fs.readFileSync(join(f.home, 'reaps'), 'utf8'), dir + '\n', 'reap only once');
  });
}

test('retention uses the default pi agent directory when PI_CODING_AGENT_DIR is empty', async (t) => {
  const f = fixture(t), dir = f.job(expired());
  const { bytes } = realSession(dir);
  const { child, exited } = f.start('', '');
  await exited;
  assert.equal(child.exitCode, 0);
  assert.deepEqual(fs.readFileSync(destination(f.defaultPi)), bytes);
  assert.equal(fs.existsSync(dir), false);
});

test('retention deletes session links in both layouts without touching their target', async (t) => {
  const f = fixture(t), dir = f.job(expired());
  const target = join(f.pi, 'synthetic-history.jsonl'), bytes = Buffer.from('Synthetic history.\n');
  fs.mkdirSync(f.pi);
  fs.writeFileSync(target, bytes);
  const before = fs.statSync(target);
  for (const layout of ['sessions', '.dispatch/helper/sessions']) {
    fs.mkdirSync(join(dir, layout), { recursive: true });
    fs.symlinkSync(target, join(dir, layout, 'synthetic-link.jsonl'));
  }
  const { child, exited } = f.start();
  await exited;
  assert.equal(child.exitCode, 0);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(fs.statSync(target).ino, before.ino);
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
});

test('closed Sonic and pi tabs expire after one day; failed or stopped Sonic and other headless pi jobs stay seven days', async t => {
  const f = fixture(t), now = Date.parse('2030-01-02T12:00:00Z');
  const ended = new Date(now - 25 * hour).toISOString(), status = { state: 'closed', ended_at: ended };
  const root = join(f.home, 'synthetic-project');
  fs.mkdirSync(root);
  const sonic = f.job({ ...status, slot: 'sonic' }, { headless: true, role: 'sonic', cwd: root });
  const sonicPath = join(sonic, 'sonic-session.jsonl');
  const header = id => JSON.stringify({ type: 'session', id, cwd: root }) + '\n';
  const sonicBytes = Buffer.from(header('sonic-id').trimEnd() + '\r\n{"type":"message","text":"合成 Sonic"}\n');
  writeFixtureFile(sonicPath, sonicBytes);
  const imp = f.job({ ...status, slot: 'headless' }, { headless: true, role: 'imp', cwd: root });
  const impSession = realSession(imp, 'sessions', { type: 'session', id: 'imp-id', cwd: root });
  const kept = ['failed', 'stopped'].map(state => {
    const dir = f.job({ ...status, state, slot: 'sonic' }, { headless: true, role: 'sonic', cwd: root });
    const source = join(dir, 'sonic-session.jsonl'), bytes = Buffer.from(header(`${state}-id`));
    writeFixtureFile(source, bytes);
    return { dir, source, bytes };
  });
  kept.push({ dir: imp, ...impSession });
  const tab = f.job({ ...status, slot: 'primary' }, { cwd: root, reaped_at: ended }, true);
  const native = join(f.defaultPi, 'sessions');
  fs.mkdirSync(native, { recursive: true });
  const primary = join(native, 'primary.jsonl'), helper = join(native, 'helper.jsonl');
  writeFixtureFile(primary, header('tab-id'));
  writeFixtureFile(helper, header('helper-id'));
  for (const [layout, path] of [['sessions', primary], ['.dispatch/helper/sessions', helper]]) {
    const folder = join(tab, layout);
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(path, join(folder, 'link.jsonl'));
  }

  const run = async at => {
    const { child, exited } = f.start(`Date.now = () => ${at};`, '');
    await exited;
    assert.equal(child.exitCode, 0);
  };
  const fact = (id, path) => ({ harness: 'pi', id, path });
  const receipt = dir => JSON.parse(fs.readFileSync(join(dir, 'job.json'), 'utf8'));
  await run(now - 2 * hour);
  assert.deepEqual(receipt(tab).sessions, [fact('tab-id', primary), fact('helper-id', helper)]);
  const sessions = receipt(sonic).sessions;
  assert.deepEqual(sessions, [fact('sonic-id', sonicPath)]);
  await run(now);
  assert.equal(fs.existsSync(tab), false);
  assert.equal(fs.readFileSync(primary, 'utf8'), header('tab-id'));
  assert.equal(fs.existsSync(sonic), false);
  assert.deepEqual(fs.readdirSync(native).sort(), ['helper.jsonl', 'primary.jsonl'], 'Sonic must not add to the pi store');
  const sonicId = basename(sonic), extracted = join(f.home, 'synthetic-extracted');
  assert.deepEqual((await extractColdArchive(f.home, sonicId, extracted, 'text'))?.parts, ['text']);
  assert.equal(fs.readFileSync(join(extracted, 'report.md'), 'utf8'), 'Synthetic report.');
  assert.deepEqual(receipt(extracted).sessions, sessions);
  const raw = join(f.home, 'synthetic-raw');
  assert.deepEqual((await extractColdArchive(f.home, sonicId, raw, 'raw'))?.parts, ['raw']);
  assert.deepEqual(fs.readFileSync(join(raw, 'sonic-session.jsonl')), sonicBytes);
  const ledger = fs.readFileSync(join(f.home, 'archive', ended.slice(0, 7) + '.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(ledger.find(row => row.job === sonicId)?.sessions, sessions);
  assert.deepEqual(receipt(imp).sessions, [fact('imp-id', impSession.source)]);
  const expiry = Date.parse(ended) + 7 * 24 * hour;
  await run(expiry);
  for (const { source, bytes } of kept) assert.deepEqual(fs.readFileSync(source), bytes);
  await run(expiry + 1);
  for (const { dir } of kept) assert.equal(fs.existsSync(dir), false);
});

test('the watcher records native CLI tab identities from STATUS', async t => {
  const f = fixture(t);
  const dirs = ['claude', 'codex'].map(agent => f.job({ state: 'closed', harness: 'cli', agent, agent_session_id: `synthetic-${agent}` },
    { cli: { agent }, reaped_at: new Date().toISOString() }, true));
  const { child, exited } = f.start();
  await exited;
  assert.equal(child.exitCode, 0);
  for (const [i, harness] of ['claude', 'codex'].entries()) {
    const receipt = JSON.parse(fs.readFileSync(join(dirs[i], 'job.json'), 'utf8'));
    assert.deepEqual(receipt.sessions, [{ harness, id: `synthetic-${harness}` }]);
  }
});

for (const failure of ['missing cwd', 'relative cwd', 'existing target', 'dangling target', 'rename EXDEV']) {
  test(`retention keeps the whole job and logs once on ${failure}`, async (t) => {
    const f = fixture(t), dir = f.job(expired(), { reaped_at: expired().ended_at }, true);
    const header = failure === 'missing cwd' ? { type: 'session' }
      : { type: 'session', cwd: failure === 'relative cwd' ? 'relative/repo' : '/synthetic/work.space/repo' };
    const { source, bytes } = realSession(dir, '.dispatch/helper/sessions', header);
    const target = destination(f.pi);
    if (failure === 'existing target' || failure === 'dangling target') {
      fs.mkdirSync(join(f.pi, 'sessions', '--synthetic-work.space-repo--'), { recursive: true });
      if (failure === 'existing target') fs.writeFileSync(target, 'Existing synthetic history.\n');
      else fs.symlinkSync(join(f.pi, 'absent.jsonl'), target);
    }
    const probe = failure === 'rename EXDEV' ? `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from === ${JSON.stringify(source)}) throw Object.assign(Error('synthetic EXDEV'), { code: 'EXDEV' });
  return rename(from, to);
};
syncBuiltinESMExports();` : '';
    const { child, exited } = f.start(probe);
    await exited;
    assert.equal(child.exitCode, 0);
    assert.ok(fs.existsSync(join(dir, 'report.md')), 'the whole job must stay');
    assert.equal(fs.existsSync(join(dir, '.archived')), false);
    assert.deepEqual(fs.readdirSync(join(f.home, 'archive')), ['cold'], 'cold snapshot precedes native preservation, but facts wait for deletion');
    assert.deepEqual(fs.readFileSync(source), bytes);
    assert.equal(f.log().split('\n').filter((line) => line.includes(`keep ${dir.split('/').at(-1)} `)).length, 1);
    assert.equal(f.log().includes('delete '), false);
    assert.equal(fs.existsSync(join(f.home, 'reaps')), false);
    if (failure === 'existing target') assert.equal(fs.readFileSync(target, 'utf8'), 'Existing synthetic history.\n');
    if (failure === 'dangling target') assert.equal(fs.readlinkSync(target), join(f.pi, 'absent.jsonl'));
  });
}

test('one-day Sonic retention keeps the job when writing the cold raw member fails and retries on catch-up', async (t) => {
  const f = fixture(t), dir = f.job({ ...expired(), slot: 'sonic' }, { headless: true, role: 'sonic' });
  const id = basename(dir), source = join(dir, 'sonic-session.jsonl');
  const bytes = Buffer.from('{"type":"session","id":"sonic-id","cwd":"/synthetic/repo"}\n');
  writeFixtureFile(source, bytes);
  const first = f.start(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to.endsWith('/${id}.raw.tar.zst')) throw Object.assign(Error('synthetic EIO'), { code: 'EIO' });
  return rename(from, to);
};
syncBuiltinESMExports();`);
  assert.deepEqual(await first.exited, [0, null]);
  assert.match(f.log(), new RegExp(`keep ${id} cold archive: synthetic EIO`));
  assert.ok(findColdMember(f.home, id, 'text'), 'the text member alone must not authorize removal');
  assert.equal(findColdMember(f.home, id, 'raw'), null);
  assert.equal(fs.readFileSync(join(dir, 'report.md'), 'utf8'), 'Synthetic report.');
  assert.equal(fs.existsSync(join(dir, '.archived')), false);
  assert.deepEqual(fs.readFileSync(source), bytes);
  const next = f.start();
  assert.deepEqual(await next.exited, [0, null]);
  assert.equal(fs.existsSync(dir), false);
  assert.ok(findColdMember(f.home, id, 'raw'));
  assert.equal(fs.existsSync(f.pi), false);
});

for (const layout of ['sessions', '.dispatch/helper/sessions', '.dispatch']) {
  test(`retention skips a symlinked ${layout} folder without moving target files`, async (t) => {
    const f = fixture(t), dir = f.job(expired());
    const outside = join(f.home, 'outside');
    const linkDispatch = layout === '.dispatch';
    const { source, bytes } = realSession(outside, linkDispatch ? '.dispatch/helper/sessions' : 'sessions');
    const before = fs.statSync(source);
    const folder = join(dir, layout);
    fs.mkdirSync(resolve(folder, '..'), { recursive: true });
    fs.symlinkSync(join(outside, linkDispatch ? '.dispatch' : 'sessions'), folder, 'dir');
    const { child, exited } = f.start();
    await exited;
    assert.equal(child.exitCode, 0);
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(fs.readFileSync(source), bytes);
    assert.equal(fs.statSync(source).ino, before.ino);
    assert.equal(fs.statSync(source).mtimeMs, before.mtimeMs);
    assert.equal(fs.existsSync(destination(f.pi)), false);
  });
}

test('retention uses pi cwd encoding for colons and backslashes', async (t) => {
  const f = fixture(t), dir = f.job(expired());
  const { bytes } = realSession(dir, 'sessions', { type: 'session', cwd: '/synthetic/work:space/repo\\part' });
  const { child, exited } = f.start();
  await exited;
  assert.equal(child.exitCode, 0);
  assert.deepEqual(fs.readFileSync(join(f.pi, 'sessions', '--synthetic-work-space-repo-part--', 'synthetic-session.jsonl')), bytes);
  assert.equal(fs.existsSync(dir), false);
});

for (const oversized of [false, true]) {
  test(`native preservation reads only a 1 MiB prefix and ${oversized ? 'keeps a header beyond the bound' : 'moves a large transcript'}`, async (t) => {
    const f = fixture(t), dir = f.job(expired());
    const { source } = realSession(dir, 'sessions', oversized
      ? { type: 'session', padding: 'x'.repeat(1024 * 1024), cwd: '/synthetic/work.space/repo' }
      : { type: 'session', cwd: '/synthetic/work.space/repo' });
    fs.appendFileSync(source, 'x'.repeat(2 * 1024 * 1024));
    const bytes = fs.readFileSync(source);
    const { child, exited } = f.start(`
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
const source = ${JSON.stringify(source)}, readFile = fs.readFileSync, open = fs.openSync, read = fs.readSync, close = fs.closeSync;
let sessionFd, total = 0;
fs.readFileSync = (file, ...args) => {
  if (${!oversized}) assert.notEqual(file, source, 'native preservation must not read the whole file by path');
  return readFile(file, ...args);
};
fs.openSync = (file, ...args) => {
  const fd = open(file, ...args);
  // The archive snapshots the entire transcript through its own fd; probe only Pi's header read.
  if (file === source && args[0] === 'r') sessionFd = fd;
  return fd;
};
fs.closeSync = (fd) => {
  if (fd === sessionFd) sessionFd = undefined;
  return close(fd);
};
fs.readSync = (fd, buffer, offset, length, position) => {
  if (fd === sessionFd) {
    total += length;
    assert.ok(total <= 1024 * 1024, 'bounded session header read');
    assert.ok(position === null || position === 0, 'read the prefix');
  }
  return read(fd, buffer, offset, length, position);
};
syncBuiltinESMExports();`);
    await exited;
    assert.equal(child.exitCode, 0);
    assert.equal(fs.existsSync(dir), oversized);
    assert.deepEqual(fs.readFileSync(oversized ? source : destination(f.pi)), bytes);
    if (oversized) assert.match(f.log(), /session preservation:/);
  });
}

test('a dead CLI supervisor hands its job to the orchestrator on the next scan; a live one and a pi job do not', { timeout: 60000 }, async (t) => {
  const f = fixture(t);
  const ended = spawn(process.execPath, ['-e', '']);
  await once(ended, 'exit');
  const dead = f.job({ state: 'working', harness: 'cli' }, { cli: { agent: 'grok' } });
  fs.writeFileSync(join(dead, 'supervisor.pid'), `${ended.pid}\n`);
  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)']);
  t.after(() => liveChild.kill());
  const live = f.job({ state: 'working', harness: 'cli' }, { cli: { agent: 'grok' } });
  fs.writeFileSync(join(live, 'supervisor.pid'), `${liveChild.pid}\n`);
  const pi = f.job({ state: 'working' });
  fs.writeFileSync(join(pi, 'supervisor.pid'), `${ended.pid}\n`);
  f.start();
  // No worker pid is known, so its liveness is unknown: the job waits for the orchestrator instead of failing (SUPERVISOR 08).
  await until(() => /^supervisor exited/.test(JSON.parse(fs.readFileSync(join(dead, 'STATUS.json'), 'utf8')).reason ?? ''), t.signal);
  assert.equal(JSON.parse(fs.readFileSync(join(dead, 'STATUS.json'), 'utf8')).state, 'waiting_orchestrator');
  assert.equal(JSON.parse(fs.readFileSync(join(live, 'STATUS.json'), 'utf8')).state, 'working');
  assert.equal(JSON.parse(fs.readFileSync(join(pi, 'STATUS.json'), 'utf8')).state, 'working');
  const exited = once(liveChild, 'exit');
  liveChild.kill();
  await exited;
  await until(() => JSON.parse(fs.readFileSync(join(live, 'STATUS.json'), 'utf8')).state === 'waiting_orchestrator', t.signal);
  assert.equal(JSON.parse(fs.readFileSync(join(pi, 'STATUS.json'), 'utf8')).state, 'working');
});

test('retention deletes CLI and Jev jobs without moving their session files into pi', async (t) => {
  const f = fixture(t);
  const cli = f.job(expired(), { cli: { agent: 'grok' } });
  const jev = f.job(expired(), { bro: { harness: 'bro' } });
  realSession(cli);
  realSession(jev);
  const { child, exited } = f.start();
  await exited;
  assert.equal(child.exitCode, 0);
  assert.equal(fs.existsSync(cli), false);
  assert.equal(fs.existsSync(jev), false);
  assert.equal(fs.existsSync(destination(f.pi)), false);
});

test('watcher deletes only terminal job directories older than one day, using end-time precedence', { timeout: 60000 }, async (t) => {
  const f = fixture(t), now = Date.now();
  const ago = (hours) => new Date(now - hours * hour).toISOString();
  const deleted = [
    f.job({ state: 'closed', ended_at: ago(25) }, { reaped_at: ago(25) }, true),
    f.job({ state: 'failed', ended_at: ago(25) }, { reaped_at: ago(25) }, true),
    f.job({ state: 'stopped', ended_at: ago(25) }),
    f.job({ state: 'closed', ended_at: ago(1) }, { reaped_at: ago(25) }, true),
    f.job({ state: 'closed', settled_at: ago(25), ended_at: ago(1) }),
    f.job({ state: 'closed' }),
    f.job({ state: 'failed', ended_at: 'invalid' }),
  ];
  for (const dir of deleted.slice(-2)) fs.utimesSync(join(dir, 'STATUS.json'), (now - 25 * hour) / 1000, (now - 25 * hour) / 1000);
  const kept = [
    f.job({ state: 'closed', ended_at: ago(23) }, {}, true),
    f.job({ state: 'closed', ended_at: ago(25) }, { reaped_at: ago(23) }),
    f.job({ state: 'closed', settled_at: ago(23), ended_at: ago(25) }),
    ...['working', 'idle_grace', 'waiting', 'waiting_answer'].map((state) =>
      f.job({ state, settled_at: ago(100), ended_at: ago(100) }, { reaped_at: ago(100) }, true)),
    f.job(null, { created_at: ago(100) }),
    f.job({ state: 'closed', ended_at: ago(100) }, {}, true, 'not-a-job'),
  ];
  for (const dir of kept) {
    for (const name of fs.readdirSync(dir)) fs.utimesSync(join(dir, name), (now - 100 * hour) / 1000, (now - 100 * hour) / 1000);
    fs.utimesSync(dir, (now - 100 * hour) / 1000, (now - 100 * hour) / 1000);
  }
  const outside = join(f.home, 'synthetic-target');
  fs.mkdirSync(outside);
  writeFixtureFile(join(outside, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: ago(100) }));
  writeFixtureFile(join(outside, 'SESSION.txt'), 'TAB=synthetic-tab\n');
  const symlink = join(f.jobs, 'jaaaaaaaaaaaaaaaa');
  fs.symlinkSync(outside, symlink, 'dir');
  const { child } = f.start(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rm = fs.rmSync;
fs.rmSync = (dir, options) => {
  fs.appendFileSync(process.env.HUD_HOME + '/removals', JSON.stringify({ dir, options }) + '\\n');
  return rm(dir, options);
};
syncBuiltinESMExports();`);
  await until(() => deleted.every((dir) => !fs.existsSync(dir)), t.signal);
  // appendFileSync creates the file before writing, so wait for the complete line, not just the file.
  await until(() => fs.existsSync(join(f.home, 'reaps')) && fs.readFileSync(join(f.home, 'reaps'), 'utf8').endsWith('\n'), t.signal);
  for (const dir of kept) {
    assert.ok(fs.existsSync(dir), dir);
    assert.equal(fs.existsSync(join(dir, '.archived')), false);
  }
  const archive = join(f.home, 'archive');
  const ids = fs.readdirSync(archive).filter(name => name.endsWith('.jsonl')).flatMap(name => fs.readFileSync(join(archive, name), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).job));
  assert.deepEqual(ids.sort(), deleted.map(dir => dir.split('/').at(-1)).sort());
  assert.ok(fs.lstatSync(symlink).isSymbolicLink());
  assert.ok(fs.existsSync(join(outside, 'STATUS.json')));
  assert.equal(child.exitCode, null, 'active jobs keep the watcher alive');
  const removals = fs.readFileSync(join(f.home, 'removals'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(removals.map((r) => r.dir).sort(), [...deleted].sort());
  assert.ok(removals.every((r) => r.options.recursive === true && r.options.force === true));
  for (const dir of deleted) assert.equal(f.log().split('\n').filter((line) => line.includes(`delete ${dir.split('/').at(-1)} `)).length, 1);
  assert.deepEqual(fs.readFileSync(join(f.home, 'reaps'), 'utf8').trim().split('\n'), [kept[0]],
    'expired tabless/already-reaped jobs delete directly; active, non-job and symlink directories are never reaped');
});

test('watcher exits without expiry timers and deletes tabless and already-reaped jobs on next catch-up', { timeout: 60000 }, async (t) => {
  const f = fixture(t), now = Date.parse('2030-01-02T12:00:00Z');
  const ago = (hours) => new Date(now - hours * hour).toISOString();
  const dirs = [
    f.job({ state: 'closed', settled_at: ago(23) }),
    f.job({ state: 'failed', ended_at: ago(100) }, { reaped_at: ago(23) }, true),
  ];
  for (const elapsed of [0, hour, hour + 1]) {
    const { child, exited, stderr } = f.start(`
import fs from 'node:fs';
Date.now = () => ${now + elapsed};
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
  // The wrapper can wait for the dist lock before the watcher publishes its PID.
  if (fs.existsSync(process.env.HUD_HOME + '/watch.pid')) throw Error('unexpected expiry timer');
  return timeout(...args);
};`);
    assert.deepEqual(await exited, [0, null], stderr());
    assert.ok(dirs.every((dir) => fs.existsSync(dir) === (elapsed <= hour)), 'delete only when strictly over 24 hours');
    assert.equal(fs.existsSync(join(f.home, 'reaps')), false);
    assert.equal(fs.existsSync(join(f.home, 'watch.pid')), false);
  }
  assert.equal(f.log().split('\n').filter((line) => line.includes('delete ')).length, 2);
  assert.match(f.log(), /no open jobs or failed deadlines/);
});

test('watcher reuses JobIndexCache for unchanged job files and clears STATUS cache when removed', { timeout: 60000 }, async (t) => {
  const f = fixture(t);
  const open = f.job({ state: 'working' });
  const stable = f.job({ state: 'closed', ended_at: new Date().toISOString() });
  const { child, exited } = f.start(`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const openSync = fs.openSync;
fs.openSync = (file, ...args) => {
  if (String(file) === ${JSON.stringify(join(stable, 'job.json'))})
    fs.appendFileSync(process.env.HUD_HOME + '/stable-opens', '1\\n');
  return openSync(file, ...args);
};
syncBuiltinESMExports();`);
  await until(() => fs.existsSync(join(f.home, 'stable-opens')), t.signal);
  // Removing STATUS.json while job.json has dispatch_exit_code=0 keeps watcher open without stale cached STATUS.
  const summary = workSummaryPath(f.home);
  await until(() => child.exitCode !== null || fs.existsSync(summary), t.signal);
  fs.rmSync(summary, { force: true });
  fs.unlinkSync(join(open, 'STATUS.json'));
  await until(() => child.exitCode !== null || fs.existsSync(summary), t.signal);
  assert.equal(child.exitCode, null);
  writeFixtureFile(join(open, 'STATUS.json'), JSON.stringify({ state: 'closed', ended_at: new Date().toISOString() }));
  await exited;
  assert.equal(child.exitCode, 0);
  assert.equal(fs.readFileSync(join(f.home, 'stable-opens'), 'utf8').trim().split('\n').length, 1, 'unchanged job.json parsed once across scans');
});
