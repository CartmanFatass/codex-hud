/** Presentation tokens shared by the sidebar projection and herdr pane metadata. */
import type { Job } from '../mcp/job-contracts.js';
import { iconSet, type IconMode } from '../render/hud-config.js';
import { ROLE_GLYPHS, roleIcon } from '../render/model-glyphs.js';
import { monitorText } from '../render/monitor-text.js';
import { roleRegistry, type Role } from './roster.js';

export function sidebarText(raw: string, limit = 128): string {
  const clean = monitorText(raw.replace(/\s+/g, ' ')).replace(/\p{Cc}/gu, '').trim();
  if (Buffer.byteLength(clean) <= limit) return clean;
  let out = '', bytes = 0;
  for (const char of clean) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    out += char;
  }
  return out.trimEnd();
}

const known = (role: string) => role !== 'other' && Object.hasOwn(ROLE_GLYPHS, role);
const legacyIconRole = (role: string) => role === 'frontier-imp' || role === 'prototyper' ? 'imp'
  : role === 'innovator' ? 'oracle' : undefined;
export function sidebarRoleIcon(role: string, icons: IconMode = iconSet()): string {
  const key = legacyIconRole(role) ?? (role === 'implementer' ? 'imp' : role === 'architect' ? 'oracle' : role);
  return known(key) ? roleIcon(key, icons) : icons === 'text' ? '.' : '▫';
}

/** Look up custom roles by their instructions, at most once per project during a collection. */
export function sidebarWorkerIcons(home: string, icons?: IconMode) {
  const roles = new Map<string, Map<string, Role>>();
  return (role: string, job?: Job) => {
    role = job?.role || role;
    const borrowed = job?.borrowed_instructions?.name ?? job?.instructions_from ?? job?.overflow_from;
    if (borrowed || known(role) || legacyIconRole(role)) return sidebarRoleIcon(borrowed ?? role, icons);
    const root = job?.project_root ?? job?.worktree?.main_root ?? job?.cwd;
    if (!root) return sidebarRoleIcon(role, icons);
    let projectRoles = roles.get(root);
    if (!projectRoles) {
      try { projectRoles = roleRegistry(home, root).roles(true); }
      catch { projectRoles = new Map(); } // An unreadable role directory must not hide the worker or the run.
      roles.set(root, projectRoles);
    }
    return sidebarRoleIcon(projectRoles.get(role)?.instructions ?? role, icons);
  };
}
