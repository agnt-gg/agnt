import { instanceTeam } from '@/utils/teamScopeTransport.js';

/** The team scope this page runs in, if any. Mirrors teamScopeTransport.resolveTeamScope. */
export function currentTeamScope(host = typeof window !== 'undefined' ? window : null) {
  if (!host) return null;
  const params = new URLSearchParams(host.location.search);
  const teamId = params.get('team');
  const own = instanceTeam(host);
  if (own && (!teamId || teamId === own.teamId)) return { teamId: own.teamId, workspaceId: params.get('workspace') || null };
  if (teamId) return { teamId, workspaceId: params.get('workspace') || null };
  try { return JSON.parse(host.sessionStorage.getItem('agnt.teamScope') || 'null'); } catch { return null; }
}
