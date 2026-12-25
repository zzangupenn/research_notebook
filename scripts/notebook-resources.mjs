import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import matter from '../app/server/markdown.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { cleanResourceSample, resourceHosts, resourceCollectors, nextResourceCheck, resourceInterval } from '../app/resources.mjs';

const execute = promisify(execFile);
const gcProbeCommand = '/usr/bin/python3 -I /home/monitor/.local/lib/research-notebook-monitor/probe.py';
const labTargets = new Set(['cluster-a', 'cluster-c', 'cluster-d']);
const labGateways = ['gateway-a', 'gateway-b'];
const viaLab = (target, config) => Boolean(config.labGatewayKeyFile && labTargets.has(target.id));
export function validateResourceConfig(config) {
  if (!resourceCollectors.includes(config?.collector) || !path.isAbsolute(config.keyFile || '') || !path.isAbsolute(config.knownHostsFile || '') || !Array.isArray(config.targets) || config.targets.length !== resourceHosts.length) throw new Error('Check private resource-monitor configuration.');
  if (config.gcKeyFile !== undefined && (typeof config.gcKeyFile !== 'string' || !path.isAbsolute(config.gcKeyFile))) throw new Error('Check the private dedicated monitoring key path.');
  if (config.gcIdentityAgent !== undefined && (!config.gcKeyFile || typeof config.gcIdentityAgent !== 'string' || !path.isAbsolute(config.gcIdentityAgent))) throw new Error('Check the private dedicated SSH agent path.');
  if (config.gcViaLinux !== undefined && (typeof config.gcViaLinux !== 'boolean' || (config.gcViaLinux && (config.collector !== 'mac' || config.gcKeyFile)))) throw new Error('Check the dedicated collector configuration.');
  if (config.labGatewayKeyFile !== undefined && (typeof config.labGatewayKeyFile !== 'string' || !path.isAbsolute(config.labGatewayKeyFile))) throw new Error('Check the restricted lab collector key.');
  const ids = new Set();
  for (const target of config.targets) {
    if (viaLab(target, config)) {
      if (ids.has(target.id) || target.user !== 'monitor' || target.address !== undefined) throw new Error('Check lab resource targets.');
      ids.add(target.id);
      continue;
    }
    if (!resourceHosts.some(host => host.id === target.id) || ids.has(target.id) || !/^[a-z_][a-z0-9_-]*$/.test(target.user || '') || !/^100\.(\d{1,3}\.){2}\d{1,3}$/.test(target.address || '') || target.address.split('.').some(octet => Number(octet) > 255)) throw new Error('Check private resource-monitor targets.');
    if (target.id === 'dedicated' && config.gcKeyFile && target.user !== 'monitor') throw new Error('Check the dedicated monitoring account.');
    ids.add(target.id);
  }
  return config;
}
export function resourceSSHArgs(target, config, gatewayId = labGateways[0]) {
  if (viaLab(target, config)) {
    const gateway = config.targets.find(item => item.id === gatewayId);
    if (!labGateways.includes(gatewayId) || !gateway) throw new Error('Invalid lab gateway.');
    // Retain pinned host checks, no shell, no agent and no forwarding. The gateway
    // accepts exactly one of the nine configured probe names as its forced command.
    const args = resourceSSHArgs(gateway, { ...config, keyFile: config.labGatewayKeyFile });
    args[args.indexOf('ConnectTimeout=8')] = 'ConnectTimeout=4';
    args[args.length - 1] = target.id;
    return args;
  }
  const gcKeyFile = target.id === 'dedicated' ? config.gcKeyFile : undefined;
  const identityAgent = gcKeyFile ? config.gcIdentityAgent ?? 'none' : 'none';
  return ['-4', '-F', '/dev/null', '-i', gcKeyFile ?? config.keyFile, '-o', 'IdentitiesOnly=yes', '-o', `IdentityAgent=${identityAgent}`, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${config.knownHostsFile}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=8', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-T', `${target.user}@${target.address}`, gcKeyFile ? gcProbeCommand : 'resource-sample'];
}
export async function sampleResourceHost(target, config, signal, run = execute) {
  const routes = viaLab(target, config) ? labGateways : [null];
  for (const route of routes) {
    try {
      const { stdout } = await run('/usr/bin/ssh', resourceSSHArgs(target, config, route), { timeout: 22000, maxBuffer: 65536, signal });
      return cleanResourceSample(JSON.parse(stdout));
    } catch (error) {
      if (signal?.aborted || route === routes.at(-1)) throw error;
    }
  }
}

export async function startResourceCollector({ root, config, probe = sampleResourceHost, push, now = Date.now, automatic = true, tickMs = 1000 } = {}) {
  root = path.resolve(root);
  config = validateResourceConfig(config || JSON.parse(fs.readFileSync(path.join(root, 'config/resource-monitor.json'), 'utf8')));
  const folder = path.join(root, '.state/resource-monitor'), socket = path.join(root, '.state/resource-monitor.sock');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const outbox = path.join(folder, 'pending.md'), statusFile = path.join(folder, 'status.md');
  let saved; try { saved = matter(fs.readFileSync(statusFile, 'utf8')).data; } catch {}
  let closing = false, job = null, flushJob = null, lastFlush = 0;
  const abort = new AbortController();
  const state = { collector: config.collector, running: false, startedAt: null, lastCompletedAt: saved?.lastCompletedAt || null, nextCheckAt: new Date(nextResourceCheck(now())).toISOString(), error: '' };
  const status = () => ({ ...state });
  const persistStatus = () => atomicWrite(statusFile, matter.stringify('# Resource collector status\n\nAutomatic checks every 30 minutes, plus owner-requested manual checks.\n', state));
  const send = push || (async value => {
    const key = fs.readFileSync(path.join(root, '.state/local-login.key'), 'utf8').trim();
    const response = await fetch('http://127.0.0.1:4177/api/resources/snapshots', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Could not save resource readings.');
  });
  function flush() {
    if (flushJob) return flushJob;
    if (!fs.existsSync(outbox)) return Promise.resolve();
    lastFlush = now();
    const raw = fs.readFileSync(outbox, 'utf8');
    flushJob = (async () => {
      try {
        const value = matter(raw).data;
        await send({ collector: config.collector, results: value.results });
        if (fs.existsSync(outbox) && fs.readFileSync(outbox, 'utf8') === raw) fs.unlinkSync(outbox);
        state.error = '';
      } catch { state.error = 'Could not save readings. Retrying automatically.'; }
      finally { flushJob = null; persistStatus(); }
    })();
    return flushJob;
  }
  function sweep() {
    if (closing || job) return job;
    state.running = true; state.startedAt = new Date(now()).toISOString(); state.error = ''; persistStatus();
    job = (async () => {
      // Both collectors start together. Avoid a burst of unauthenticated
      // connections to the same gateway while other users are logging in.
      const lanes = Array(3).fill(Promise.resolve());
      let nextLane = 0;
      const results = await Promise.all(config.targets.map(async target => {
        if (target.id === 'dedicated' && config.gcViaLinux) {
          return { id: target.id, checkedAt: new Date(now()).toISOString(), status: 'unavailable', error: 'Dedicated host is sampled on Primary.', sample: null };
        }
        try {
          const read = () => probe(target, config, abort.signal);
          let pending;
          if (viaLab(target, config)) {
            const lane = nextLane++ % lanes.length;
            pending = lanes[lane].then(read);
            lanes[lane] = pending.catch(() => {});
          } else pending = read();
          const sample = cleanResourceSample(await pending);
          const complete = sample.gpu.status === 'ok' && (!sample.disk || sample.disk.status === 'ok');
          return { id: target.id, checkedAt: new Date(now()).toISOString(), status: complete ? 'ok' : 'partial', error: [sample.gpu.error, sample.disk?.error].filter(Boolean).join(' ').slice(0, 160), sample };
        } catch (error) {
          return { id: target.id, checkedAt: new Date(now()).toISOString(), status: 'unavailable', error: ['ETIMEDOUT', 'ABORT_ERR'].includes(error.code) || error.killed ? 'Resource check timed out.' : 'SSH connection or resource readings unavailable.', sample: null };
        }
      }));
      if (closing) return;
      atomicWrite(outbox, matter.stringify('# Pending resource readings\n\nRetained until the notebook accepts this complete check.\n', { type: 'resource_outbox', collector: config.collector, results }));
      state.lastCompletedAt = new Date(now()).toISOString();
      await flush();
    })().catch(() => { state.error = 'Resource check unavailable. Retrying on the next check.'; }).finally(() => {
      state.running = false; state.nextCheckAt = new Date(nextResourceCheck(now())).toISOString(); job = null; persistStatus();
    });
    return job;
  }
  const server = http.createServer((req, res) => {
    const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && req.url === '/status') return reply(200, status());
    if (req.method !== 'POST' || req.url !== '/refresh') { req.resume(); return reply(404, { error: 'Not found.' }); }
    let body = '', oversized = false;
    req.on('data', data => { if (body.length + data.length > 1024) oversized = true; else body += data; });
    req.on('end', () => {
      if (oversized) return reply(413, { error: 'Request too large.' });
      try { if (body && Object.keys(JSON.parse(body)).length) throw new Error(); } catch { return reply(400, { error: 'This command accepts no parameters.' }); }
      void sweep(); reply(202, status());
    });
  });
  if (fs.existsSync(socket)) {
    if (!fs.lstatSync(socket).isSocket()) throw new Error('Resource control path is not a socket.');
    const live = await new Promise(resolve => {
      const request = http.get({ socketPath: socket, path: '/status' }, response => { response.resume(); resolve(true); });
      request.setTimeout(500, () => request.destroy()); request.on('error', () => resolve(false));
    });
    if (live) throw new Error('Resource collector is already running.');
    fs.unlinkSync(socket);
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600); persistStatus();
  const tick = async () => {
    if (closing) return;
    if (automatic && now() >= Date.parse(state.nextCheckAt)) void sweep();
    if (!state.running && now() - lastFlush >= 10000) await flush();
  };
  const timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
  if (automatic && (!state.lastCompletedAt || Date.parse(state.lastCompletedAt) < nextResourceCheck(now()) - resourceInterval)) void sweep();
  else void flush();
  return { status, sweep, flush, server, async close() { closing = true; clearInterval(timer); abort.abort(); await job; await flushJob; server.closeIdleConnections?.(); await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.env.NOTEBOOK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  try {
    const collector = await startResourceCollector({ root });
    console.log('Resource monitoring ready. Scheduled checks every 30 minutes.');
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await collector.close(); process.exit(0); });
  } catch { console.error('Resource monitoring could not start. Check the private configuration and control socket.'); process.exitCode = 1; }
}
