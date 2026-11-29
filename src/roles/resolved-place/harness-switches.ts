import { readJsonBounded, writePrivateFile } from '../../utils/atomic-fs.js';
import { join } from 'node:path';

const LIMIT = 1024 * 1024;
export const harnessSwitchFile = (home: string) => join(home, 'harnesses.json');
import { piProviderId, piProviderSwitch } from './identity.js';
export { piProviderId };
const switchKey = (id: string) => id.startsWith('pi:') ? piProviderSwitch(id.slice(3)) : id;
const validId = (id: unknown): id is string => typeof id === 'string' && (id === 'pi'
  || (id.startsWith('pi:') && piProviderId(id.slice(3))) || /^(cli|bro):[A-Za-z0-9_.-]+$/.test(id));

export class HarnessSwitchError extends Error {
  readonly code = 'invalid_harness_switches';
  constructor(readonly path: string) {
    super('Invalid or unreadable harnesses.json');
  }
}

function readFile(file: string, readJson = readJsonBounded) {
  let raw: unknown;
  try { raw = readJson(file, LIMIT); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { data: {}, disabled: [] as string[] };
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HarnessSwitchError(file);
  const data = raw as Record<string, unknown>;
  const disabled = data.disabled;
  if (disabled !== undefined && (!Array.isArray(disabled) || !disabled.every(validId))) throw new HarnessSwitchError(file);
  return { data, disabled: (disabled ?? []) as string[] };
}

export function readHarnessEvidence(home: string, readJson = readJsonBounded) {
  const file = harnessSwitchFile(home);
  try {
    const { data, disabled } = readFile(file, readJson);
    return { data, disabled: new Set(disabled.map(switchKey)) as ReadonlySet<string> };
  } catch { throw new HarnessSwitchError(file); }
}

export function readHarnessSwitches(home: string): ReadonlySet<string> {
  return readHarnessEvidence(home).disabled;
}

/** Intent comes from the owner row, not a blind toggle against a possibly changed disk value. */
export function setHarnessDisabled(home: string, id: string, off: boolean): void {
  if (!validId(id)) throw new Error('Invalid harness switch ID');
  const file = harnessSwitchFile(home);
  const { data, disabled } = (() => {
    try { return readFile(file); }
    catch { throw new HarnessSwitchError(file); }
  })();
  const key = switchKey(id);
  if (disabled.some(value => switchKey(value) === key) === off) return;
  const next = off ? [...disabled, key] : disabled.filter(value => switchKey(value) !== key);
  const text = JSON.stringify({ ...data, disabled: next }, null, 2) + '\n';
  if (Buffer.byteLength(text) > LIMIT) throw new Error('Harness switch file is too large');
  writePrivateFile(file, text);
}
