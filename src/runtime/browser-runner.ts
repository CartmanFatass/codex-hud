/** One visible browser CLI job. The CLIs own the browser, keys and send-once rules. */
import { procStat } from '../utils/proc.js';
import { recordStartupShellSession } from './tab-shell.js';
import { decodeJobPlacement, recordFailureExhaustion } from '../roles/roster.js';
import { readJsonFile, writePrivateFile } from '../utils/atomic-fs.js';
import { jobFiles, BUNDLED_ROOT } from '../mcp/paths.js';
import type { Job, JobStatus } from '../mcp/job-contracts.js';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export async function main() {
  const [, , path, taskLength] = process.argv;
  const dir = fs.realpathSync(path);
  const bundled = BUNDLED_ROOT;
  const hudHome = dirname(dirname(resolve(dir)));
  let job: Job;
  try {
    job = decodeJobPlacement(readJsonFile(join(dir, jobFiles.job))) as Job;
    if (!job.bro) throw Error(job.placement_error ?? 'Browser placement missing');
  } catch (error) {
    console.error(`Cannot read browser job: ${(error as Error).message}`);
    process.exit(1);
  }
  const role = (job.bro ?? job.jev)!,
    output = join(dir, jobFiles.report),
    brief = join(dir, jobFiles.brief);
  const started = new Date().toISOString(), pidStart = procStat(process.pid)?.start;
  function status(state: JobStatus['state'], reason: string | null = null) {
    const time = new Date().toISOString();
    const value: JobStatus = {
      version: 1,
      task_dir: dir,
      slot: 'primary',
      role: job.role,
      harness: 'bro',
      provider: role.provider === 'chatgpt' ? 'openai' : 'gemini',
      pid: pidStart ? process.pid : null, pid_start_time: pidStart ?? null,
      model: role.model ?? null,
      thinking: role.thinking ?? null,
      state,
      output_path: output,
      output_written: state === 'closed',
      started_at: started,
      updated_at: time,
      ended_at: state === 'working' ? null : time,
      settled_at: state === 'working' ? null : time,
      exit_reason: reason,
      error: state === 'failed' ? reason : null,
    };
    const statusFile = join(dir, jobFiles.status);
    writePrivateFile(statusFile, JSON.stringify(value, null, 2) + '\n', { mkdir: false });
  }
  let active: ChildProcess | undefined,
    stopped = false;
  process.once('SIGTERM', () => {
    stopped = true;
    active?.kill('SIGTERM');
  });
  async function cli(command: string, args: string[]): Promise<string> {
    if (stopped) throw new Error('external shutdown: SIGTERM');
    console.log(`> ${command} ${args.join(' ')}`);
    return new Promise((done, reject) => {
      const child = (active = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (data) => {
        process.stdout.write(data);
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        process.stderr.write(data);
        stderr = (stderr + data).slice(-4096);
      });
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0
          ? done(stdout.trim())
          : reject(new Error(`${command} exited ${code}: ${stderr || stdout.slice(-4096)}`))
      );
    });
  }
  let failure = null;
  try {
    if (!pidStart) throw new Error('browser runner process identity unavailable');
    recordStartupShellSession(dir, process.env.HUD_TAB_LAUNCH, process.env.HERDR_PANE_ID);
    status('working');
    if (role.tool === 'jev-ask') {
      const provider = ['--provider', role.provider!];
      const raw = await cli(role.tool, ['key', ...provider, '--label', job.job, '--prompt-file', brief]);
      const { key } = JSON.parse(raw);
      const send = ['send', ...provider, '--key', key, '--prompt-file', brief, '--conversation', 'new'];
      if (role.effort) send.push('--effort', role.effort);
      await cli(role.tool, send);
      await cli(role.tool, ['wait', ...provider, '--key', key, '--prompt-file', brief, '--answer-file', output]);
    } else if (role.tool === 'jev-aistudio') {
      const args = ['send', '--label', job.job, '--prompt-file', brief, '--out', output];
      for (const key of ['model', 'thinking'] as const) if (role[key]) args.push(`--${key}`, role[key]);
      await cli(role.tool, args);
    } else {
      const kind = role.kind ?? 'image';
      const media = join(dir, 'media');
      fs.mkdirSync(media, { mode: 0o700 });
      const args = ['send', '--label', job.job, '--kind', kind, '--prompt-file', brief, '--out-dir', media];
      if (role.model) args.push('--model', role.model);
      // Only the caller's task, not inlined context, can authorize confirming a credit cost.
      if (kind === 'video') {
        const task = fs.readFileSync(brief, 'utf8').slice(0, taskLength === undefined ? undefined : Number(taskLength));
        const cost = task.match(/\bcost:\s*(\d+)\s+credits\b/i)?.[1];
        if (cost !== undefined) args.push('--confirm-credits', cost);
      }
      await cli(role.tool!, args);
      const files = fs.readdirSync(media).filter((file) => fs.statSync(join(media, file)).isFile());
      writePrivateFile(
        output,
        '# Flow downloads\n\n' + files.map((file) => `- [${file}](media/${encodeURIComponent(file)})`).join('\n') + '\n',
        { mkdir: false }
      );
    }
    if (!fs.existsSync(output)) throw new Error('report missing');
    if (!fs.statSync(output).size) throw new Error('report empty');
    fs.chmodSync(output, 0o600);
    status('closed', 'settled');
  } catch (error) {
    const raw = String((error as Error).message ?? error).replace(/[\r\n]+/g, ' ');
    failure = recordFailureExhaustion(hudHome, bundled, dir, job, raw).reason;
    status('failed', failure);
    process.exitCode = 1;
  }
  // The main session hears the end through STATUS.json (MCP changes, hud watch); nothing is typed into its pane.
  console.log(`[${job.role}@${job.job}] ${failure ? `FAILED ${failure}` : `DONE ${output}`}`);
}
