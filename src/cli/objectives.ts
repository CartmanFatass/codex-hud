import { getHudHome } from '../hud-home.js';
import { migrateObjectives } from '../mcp/objectives-migrate.js';
import type { HudIO } from './hud.js';
import { CliError } from './private-home.js';

const USAGE = 'Usage: hud objectives migrate [--cwd DIR] [--apply]';
export async function objectivesCommand(args: readonly string[], io: HudIO): Promise<number> {
  if (args.join(' ') === '--help' || args.join(' ') === 'migrate --help') {
    await io.stdout(`${USAGE}\nWithout --apply, print the typed records and the exact removal spans without writing.\n`);
    return 0;
  }
  if (args[0] !== 'migrate') throw new CliError(USAGE);
  let cwd: string | undefined, apply = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--apply' && !apply) apply = true;
    else if (args[i] === '--cwd' && cwd === undefined && args[i + 1] && !args[i + 1].startsWith('--')) cwd = args[++i];
    else throw new CliError(USAGE);
  }
  let result;
  try { result = await migrateObjectives(cwd ?? process.cwd(), getHudHome(io.env), apply); }
  catch (error) { throw new CliError(`Objective migration refused or failed: ${error instanceof Error ? error.message : String(error)}`, 1); }
  if (!result) await io.stdout('Nothing to migrate.\n');
  else if ('commit' in result) await io.stdout(`Migrated Objective records in ${result.commit}.\n`);
  else await io.stdout(preview(result));
  return 0;
}

function preview({ spans, encoded }: NonNullable<Awaited<ReturnType<typeof migrateObjectives>>>) {
  return 'Preview only. Remove the following spans (zero-based byte offsets, end exclusive):\n' +
    spans.map(({ path, start, end, lines }) => `${path}: lines ${lines}, bytes [${start}, ${end})\n`).join('') +
    'Write .hud/objectives.json:\n' + encoded.replace(/[\x7f-\x9f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
