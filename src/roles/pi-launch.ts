import { lstatSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { herdrEndpoint } from '../runtime/herdr-socket.js';
import { withAbstractLock } from '../utils/abstract-lock.js';
import { readDirSafe, readFileBounded, writePrivateFile } from '../utils/atomic-fs.js';
import { procStat, readBootId } from '../utils/proc.js';
import { handoffPaneId } from './handoff-state.js';

const limit = 32 * 1024;
const directory = (home: string) => join(home, 'handoff-launch');
const filename = (pane: string, pid: number) => `${pane}.${pid}.json`;
function piScript(entry: string): boolean {
  // Trust only the nearest package's declared CLI, not other scripts in the package.
  for (let dir = dirname(entry), depth = 0; depth < 8 && dir !== dirname(dir); dir = dirname(dir), depth++) {
    let manifest: ReturnType<typeof readFileBounded>;
    try {
      manifest = readFileBounded(join(dir, 'package.json'), limit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      continue;
    }
    if (manifest.truncated) return false;
    const { name, bin } = JSON.parse(manifest.bytes.toString('utf8'));
    const cli = bin?.pi;
    return typeof name === 'string' && /^(?:@[^/]+\/)?pi-coding-agent$/.test(name) &&
      typeof cli === 'string' && !isAbsolute(cli) && realpathSync(resolve(dir, cli)) === entry;
  }
  return false;
}
const identity = (pid: number, start: string, socket: string, executable: string) =>
  JSON.stringify([pid, start, readBootId({ strict: true }), socket, executable]);
const validArgs = (args: unknown): args is string[] => Array.isArray(args) && args.every(arg => typeof arg === 'string' && !arg.includes('\0'));

/** Pi overwrites its kernel argv; Node's JS argv and execArgv still hold the launch. */
export async function recordPiLaunch(home: string, env: NodeJS.ProcessEnv) {
  const pane = env.HERDR_PANE_ID, socket = herdrEndpoint(env), script = process.argv[1];
  if (!pane || !handoffPaneId(pane) || !socket || env.HUD_JOB_DIR !== undefined || !script || !isAbsolute(script)) return;
  try {
    const dir = directory(home), executable = readlinkSync('/proc/self/exe'), start = procStat(process.pid)?.start;
    const entry = realpathSync(script);
    const args = process.argv.slice(2);
    if (!start || !lstatSync(entry).isFile() || !piScript(entry) || args.some(arg => /^--api-key(?:=|$)/.test(arg))) return;
    const body = JSON.stringify({ id: identity(process.pid, start, socket, executable), entry, node: process.execArgv, args });
    if (Buffer.byteLength(body) > limit) return;
    await withAbstractLock('handoff-launch', dir, () => {
      const file = filename(pane, process.pid);
      const others = readDirSafe(dir).filter(name => name !== file && /^w[0-9A-Z]+:p[0-9A-Z]+\.\d+\.json$/.test(name))
        .map(name => ({ name, stat: lstatSync(join(dir, name)) })).filter(({ stat }) => stat.isFile());
      for (const { name } of others.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(31)) unlinkSync(join(dir, name));
      writePrivateFile(join(dir, file), body);
    });
  } catch { /* Launch capture is optional; switching without proof will refuse. */ }
}

export function readPiLaunch(home: string, pane: string, pid: number, start: string, socket: string, executable: string) {
  if (!handoffPaneId(pane)) return;
  try {
    const { bytes, stat, truncated } = readFileBounded(join(directory(home), filename(pane, pid)), limit);
    if (truncated || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) return;
    const { id, entry, node, args } = JSON.parse(bytes.toString('utf8'));
    if (id === identity(pid, start, socket, executable) && typeof entry === 'string' && isAbsolute(entry) &&
        realpathSync(entry) === entry && lstatSync(entry).isFile() && piScript(entry) && validArgs(node) && validArgs(args)) return { entry, node, args };
  } catch { /* Missing, malformed or stale launch. */ }
}
