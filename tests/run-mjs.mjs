import { globSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// The CLI sorts even explicit paths alphabetically. Pass run() the ordered files:
// the longest integration suites are now spread across several prefixes (workflow, MCP, watcher).
const files = globSync('tests/unit/*.mjs')
  .map(file => ({ file, bytes: statSync(file).size }))
  .sort((a, b) => b.bytes - a.bytes)
  .map(({ file }) => file);
if (!files.length) throw Error('No tests/unit/*.mjs files found');

// Thousands of short-lived Node clients import the same built modules. Share only their
// compiled bytecode, not a process, application state or a cache in the caller's home.
const cache = mkdtempSync(join(tmpdir(), 'hud-test-compile-'));
process.env.NODE_COMPILE_CACHE = cache;
process.once('exit', () => rmSync(cache, { recursive: true, force: true }));
// The tests use synthetic local endpoints. Don't bootstrap the owner's HTTP proxy in every child.
process.env.NODE_USE_ENV_PROXY = '0';

run({ files, concurrency: process.argv[2] ? Number(process.argv[2]) : true, timeout: 60000, forceExit: true })
  .on('test:summary', ({ success }) => { if (!success) process.exitCode = 1; })
  .compose(spec()).pipe(process.stdout);
