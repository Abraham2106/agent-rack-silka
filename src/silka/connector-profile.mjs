import fs from 'node:fs';

export function requireRunsProfile(file) {
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (profile?.persistentRuns !== true) {
    throw Object.assign(new Error('E_POLICY: enable persistentRuns in the local profile.'), { code: 'E_POLICY' });
  }
  return profile;
}
