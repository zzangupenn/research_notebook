import fs from 'node:fs';
import path from 'node:path';

export const hostIds = Object.freeze(['linux', 'mac', 'white']);
export function hostIdentity(root, { hostConfig, reviewAuthority } = {}) {
  const file = path.join(root, 'config/host.json');
  let explicit = hostConfig;
  if (!explicit && fs.existsSync(file)) explicit = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (explicit) {
    if (!hostIds.includes(explicit.id) || explicit.reviewAuthority !== 'linux') throw new Error('Configure a known host ID and Linux review authority in config/host.json.');
    return { id: explicit.id, reviewAuthority: 'linux', staged: explicit.staged === true, explicit: true };
  }
  let legacy;
  const reviewFile = path.join(root, 'config/reviews.json');
  if (fs.existsSync(reviewFile)) {
    legacy = JSON.parse(fs.readFileSync(reviewFile, 'utf8')).host;
    if (!['linux', 'mac'].includes(legacy)) throw new Error('Unknown legacy host identity; configure config/host.json explicitly.');
  }
  return { id: reviewAuthority === false ? 'mac' : legacy || 'linux', reviewAuthority: 'linux', staged: false, explicit: false };
}
