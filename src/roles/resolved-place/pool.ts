import { matchesGlob } from 'node:path';
import type { HudSettings } from '../../settings.js';
import type { RolePlace } from '../exhausted.js';

type PoolInput = Readonly<{ model?: string | null; place?: Pick<RolePlace, 'model' | 'agent' | 'provider'> }>;
export function poolMatchInput({ model, place }: PoolInput) {
  return { model: model ?? place?.model ?? '', agent: place?.agent, site: place?.provider };
}

export function classifyPool({ poolModels }: Pick<HudSettings, 'poolModels'>, input: ReturnType<typeof poolMatchInput>): string | undefined {
  const id = input.model.toLowerCase();
  if (id) for (const [pattern, pool] of Object.entries(poolModels))
    if (matchesGlob(id, pattern.toLowerCase())) return pool;
  if (input.agent === 'codex' || input.site === 'chatgpt' || /(?:^|\/)gpt-/.test(id)) return 'gpt';
  if (input.agent === 'agy' || input.site === 'gemini' || /(?:^|\/)gemini-/.test(id)) return 'gemini';
  if (input.agent === 'claude' || id.startsWith('anthropic/') || /(?:^|\/)claude-/.test(id)) return 'claude';
}

export const subscriptionPool = (settings: Pick<HudSettings, 'poolModels'>, input: PoolInput) => classifyPool(settings, poolMatchInput(input));
