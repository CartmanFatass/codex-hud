import { piPlacementRefusal } from '../../roles/roster.js';
import type { Job } from '../job-contracts.js';

export function piResumeRefusal(args: Job['pi_args']): string | undefined {
  if (piPlacementRefusal(args)) return 'legacy Pi placement flags in pi_args; start a new job';
}
