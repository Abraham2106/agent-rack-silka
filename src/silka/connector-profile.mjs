import fs from 'node:fs';

export function requireRunsProfile(file) {
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (profile?.persistentRuns !== true) {
    throw Object.assign(new Error('E_POLICY: habilitá persistentRuns en el perfil local.'), { code: 'E_POLICY' });
  }
  return profile;
}
