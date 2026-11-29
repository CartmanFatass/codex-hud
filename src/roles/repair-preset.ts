import type { Role } from './roster.js';

export const MISSING_REPAIR_PRESET = 'Missing Imp preset {name} (repairPreset); repairs use normal placement';

export function missingRepairPreset(role: Pick<Role, 'role' | 'presets'>, preset: string): string | undefined {
  return role.role === 'imp' && !role.presets?.some(p => p.name === preset) ? preset : undefined;
}

export const repairPresetDiagnostic = (name: string) => MISSING_REPAIR_PRESET.replace('{name}', name);
