import { piPlacementFlag, splitPiModel } from '../../roles/roster.js';
import type { Job } from '../job-contracts.js';

/** Compatibility only: check legacy argv against the receipt, then pass along only the extras. */
export function piResumeArgs(job: Pick<Job, 'model' | 'thinking' | 'pi_args'>): { extras: string[] | undefined } | { reason: string } {
  const { pi_args, model, thinking } = job;
  if (!pi_args) return { extras: undefined };
  const { provider } = splitPiModel(model);
  const normalizeModel = (value: string) => {
    const { provider, local } = splitPiModel(value);
    return provider ? `${provider.toLowerCase()}/${local}` : value;
  };
  const extras: string[] = [];
  for (let i = 0; i < pi_args.length; i++) {
    const arg = pi_args[i]!, match = piPlacementFlag.exec(arg);
    if (!match) { extras.push(arg); continue; }
    const field = match[1]!.toLowerCase();
    const equal = arg.indexOf('=');
    const value = equal === -1 ? pi_args[++i] : arg.slice(equal + 1);
    const storedField = field === 'thinking' ? 'thinking' : 'model';
    const problem = (detail: string) => ({ reason: `Cannot resume Pi session: legacy --${field} in pi_args ${detail}` });
    if (!value || value.startsWith('-')) return problem('has no value');
    const agrees = field === 'thinking' ? value === thinking : field === 'provider' ? value.toLowerCase() === provider?.toLowerCase()
      : model && (normalizeModel(value) === normalizeModel(model) ||
        (thinking && normalizeModel(value) === `${normalizeModel(model)}:${thinking}`));
    if (!agrees) return problem(`disagrees with the receipt's ${storedField} field`);
  }
  return { extras };
}
