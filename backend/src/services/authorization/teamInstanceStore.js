import fs from 'node:fs';
import path from 'node:path';
import pathManager from '../../utils/PathManager.js';

// Persists instance-scoped team metadata to a local JSON file.
export function fileInstanceTeamStore(file = pathManager.getDataPath('instance-team.json')) {
 return {
  read(slug) {
   try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); return saved?.slug === slug && typeof saved.teamId === 'string' ? saved.teamId : null; }
   catch { return null; }
  },
  write(slug, teamId) {
   try { fs.writeFileSync(file, JSON.stringify({slug, teamId})); }
   catch (error) { console.warn('[team instance] could not remember this instance\'s team:', error.message); }
  },
 };
}
