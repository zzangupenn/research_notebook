import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import matter from './markdown.mjs';
import { cleanUsageSnapshot } from '../codex-usage.mjs';

export const usageFile = state => path.join(state, 'dashboard-cache', 'codex-usage.md');
export const usageSocket = root => path.join(root, '.state/codex-usage.sock');

// The web service can request only a fixed read-only collection. Account
// credentials and the Codex executable remain outside the web container.
export function refreshCodexUsage(root, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const unavailable = () => new Error('Codex usage refresh is unavailable on this host. The saved reading is retained.');
    const req = http.request({ socketPath: usageSocket(root), path: '/refresh', method: 'POST' }, res => {
      let body = '';
      res.on('data', bytes => { body += bytes; if (Buffer.byteLength(body) > 8192) req.destroy(unavailable()); });
      res.on('error', () => reject(unavailable()));
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw unavailable();
          const value = JSON.parse(body);
          if (typeof value.refreshed !== 'boolean') throw unavailable();
          const sample = cleanUsageSnapshot(value.sample);
          if (value.refreshed && !sample) throw unavailable();
          resolve({ refreshed: value.refreshed, sample });
        } catch { reject(unavailable()); }
      });
    });
    const timer = setTimeout(() => req.destroy(unavailable()), timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => reject(unavailable())); req.end();
  });
}
export function readCodexUsage(state, now = Date.now()) {
  try {
    const file = usageFile(state);
    if (fs.statSync(file).size > 8192) return null;
    const { data } = matter(fs.readFileSync(file, 'utf8'));
    return data.type === 'codex_usage' ? cleanUsageSnapshot(data, now) : null;
  } catch { return null; }
}
