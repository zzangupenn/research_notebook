import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import matter from '../app/server/markdown.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { readCodexUsage, usageFile, usageSocket } from '../app/server/codex-usage.mjs';
import { weeklyUsageSnapshot } from '../app/codex-usage.mjs';

// A short-lived, read-only app-server client. No thread, turn, reset, login or
// account mutation is sent. Credentials and raw RPC payloads are never logged.
export function readRateLimits(binary, { spawnProcess = spawn, timeout = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(binary, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    let finished = false, initialized = false, bytes = 0;
    const finish = (error, result) => {
      if (finished) return;
      finished = true; clearTimeout(timer); lines.close(); child.stdin.end(); child.kill('SIGTERM');
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1000); kill.unref();
      error ? reject(new Error('Codex usage refresh unavailable.')) : resolve(result);
    };
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    const timer = setTimeout(() => finish(true), timeout);
    child.on('error', () => finish(true)); child.on('exit', () => finish(true)); child.stdin.on('error', () => finish(true));
    lines.on('line', line => {
      bytes += Buffer.byteLength(line);
      if (bytes > 1024 * 1024) return finish(true);
      let message; try { message = JSON.parse(line); } catch { return finish(true); }
      if (message.id === 0 && !initialized) {
        if (message.error || !message.result) return finish(true);
        initialized = true; send({ method: 'initialized', params: {} }); send({ method: 'account/rateLimits/read', id: 1 });
      } else if (message.id === 1 && initialized) finish(!!message.error || !message.result, message.result);
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'research_notebook_usage', title: 'Research Notebook usage', version: '1.0.0' } } });
  });
}

export async function collectUsage({ root, binary, read = readRateLimits, now = () => Date.now() }) {
  const state = path.join(root, '.state');
  let snapshot, success = true;
  try {
    snapshot = weeklyUsageSnapshot(await read(binary), now());
    snapshot = { ...snapshot, checkedAt: snapshot.fetchedAt, refreshUnavailable: false };
  } catch {
    success = false;
    snapshot = { ...(readCodexUsage(state, now()) || {}), checkedAt: new Date(now()).toISOString(), refreshUnavailable: true };
  }
  atomicWrite(usageFile(state), matter.stringify('# Weekly Codex usage\n\nRead-only account allowance snapshot. No account identifiers or credentials are stored here.\n', { type: 'codex_usage', ...snapshot }));
  return success;
}

export async function startUsageCollector({ root, binary, read = readRateLimits, now = Date.now, automatic = true, interval = 300000, tickMs = 1000 } = {}) {
  const state = path.join(root, '.state'), socket = usageSocket(root);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  let job = null, closing = false;
  let lastCompleted = Date.parse(readCodexUsage(state, now())?.checkedAt || '') || 0;
  const refresh = () => {
    if (job) return job;
    if (closing) return Promise.reject(new Error('Collector is stopping.'));
    job = (async () => {
      const refreshed = await collectUsage({ root, binary, read, now });
      return { refreshed, sample: readCodexUsage(state, now()) };
    })().finally(() => { lastCompleted = now(); job = null; });
    return job;
  };
  const server = http.createServer((req, res) => {
    const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && req.url === '/status') return reply(200, { running: !!job });
    if (req.method !== 'POST' || req.url !== '/refresh') { req.resume(); return reply(404, { error: 'Not found.' }); }
    let body = '', oversized = false;
    req.on('data', data => { if (Buffer.byteLength(body) + data.length > 1024) oversized = true; else body += data; });
    req.on('end', async () => {
      if (oversized) return reply(413, { error: 'Request too large.' });
      try { if (body) { const value = JSON.parse(body); if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length) throw new Error(); } }
      catch { return reply(400, { error: 'This command accepts no parameters.' }); }
      try { reply(200, await refresh()); }
      catch { reply(503, { error: 'Codex usage refresh unavailable.' }); }
    });
  });
  // Never replace an active collector, symlink or unrelated file.
  let existing; try { existing = fs.lstatSync(socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid()) throw new Error('Invalid usage control socket.');
    const abandoned = await new Promise(resolve => {
      const req = http.get({ socketPath: socket, path: '/status' }, res => { res.resume(); resolve(false); });
      req.setTimeout(500, () => req.destroy());
      req.on('error', error => resolve(['ECONNREFUSED', 'ENOENT'].includes(error.code)));
    });
    if (!abandoned) throw new Error('Usage collector is already running.');
    const current = fs.lstatSync(socket);
    if (current.ino !== existing.ino || current.dev !== existing.dev) throw new Error('Usage socket changed.');
    fs.unlinkSync(socket);
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const timer = setInterval(() => { if (automatic && !closing && !job && now() - lastCompleted >= interval) void refresh().catch(() => {}); }, tickMs);
  if (automatic && now() - lastCompleted >= interval) void refresh().catch(() => {});
  return { server, refresh, async close() { closing = true; clearInterval(timer); await job?.catch(() => {}); server.closeIdleConnections?.(); await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.env.NOTEBOOK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const binary = process.env.NOTEBOOK_CODEX_BINARY || (process.platform === 'darwin' ? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' : '/usr/lib/chatgpt/resources/codex');
  if (!fs.existsSync(binary)) { console.error('Codex executable unavailable; the saved usage snapshot will be marked stale.'); }
  if (process.argv.includes('--serve')) {
    try {
      const collector = await startUsageCollector({ root, binary });
      console.log('Weekly Codex usage collector ready. Automatic checks every five minutes and owner-requested refreshes.');
      let stopping = false;
      for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await collector.close(); process.exit(0); });
    } catch { console.error('Codex usage collector could not start. Check the local control socket.'); process.exitCode = 1; }
  } else {
    const success = await collectUsage({ root, binary });
    console.log(success ? 'Weekly Codex usage refreshed.' : 'Codex usage refresh unavailable; previous sample retained.');
    process.exitCode = success ? 0 : 1;
  }
}
