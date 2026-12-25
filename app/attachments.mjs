export const videoTypes = Object.freeze({ '.mp4': 'video/mp4', '.webm': 'video/webm' });
export const attachmentTypes = Object.freeze({ '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', ...videoTypes });
export const attachmentAccept = Object.keys(attachmentTypes).join(',');
export const attachmentLimit = 50 * 1024 * 1024;

// Only project attachment links become players. Remote URLs and ordinary links
// remain links; the authenticated file route still resolves and checks access.
export function videoAttachment(url) {
  if (typeof url !== 'string' || /[?#]/.test(url)) return null;
  let relative;
  try { relative = decodeURIComponent(url); } catch { return null; }
  if (/[\\\x00-\x1f\x7f]/.test(relative)) return null;
  const local = relative.replace(/^(?:(?:\.\.|\.)\/)+/, '');
  if (!local.startsWith('attachments/')) return null;
  if (local.split('/').some(part => !part || part === '.' || part === '..')) return null;
  const mime = videoTypes[relative.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase()];
  return mime ? { path: relative, mime } : null;
}

export function attachmentMarkdown({ name, path }, image = false) {
  const label = String(name).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&');
  return `${image ? '!' : ''}[${label}](${path})`;
}
