#!/usr/bin/env node
// Dependency-free MCP stdio -> private HTTP bridge. Optional userspace Tailscale
// transport uses the existing daemon; it changes no system routes or services.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

const endpoint = new URL(process.env.NOTEBOOK_URL || 'http://127.0.0.1:4177/mcp');
endpoint.pathname = '/mcp'; endpoint.hash = ''; endpoint.search = '';
if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))) throw new Error('Use HTTPS for the remote notebook.');
const children = new Set();
const token = process.env.NOTEBOOK_TOKEN || (process.env.NOTEBOOK_TOKEN_FILE ? readFileSync(process.env.NOTEBOOK_TOKEN_FILE, 'utf8').trim() : null);
let protocolVersion = '2025-06-18';
const tailscale = process.env.NOTEBOOK_TAILSCALE_BIN;
const agent = tailscale ? new https.Agent({ keepAlive: false }) : undefined;
if (agent) {
  if (endpoint.protocol !== 'https:') throw new Error('The Tailscale bridge requires HTTPS.');
  agent.createConnection = () => {
    const args = [...(process.env.NOTEBOOK_TAILSCALE_SOCKET ? ['--socket=' + process.env.NOTEBOOK_TAILSCALE_SOCKET] : []), 'nc', endpoint.hostname, endpoint.port || '443'];
    const child = spawn(tailscale, args, { stdio: ['pipe', 'pipe', 'pipe'] }); children.add(child);
    const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
    child.stderr.resume(); child.on('error', error => socket.destroy(error));
    child.on('exit', code => { children.delete(child); if (code) socket.destroy(new Error('Tailscale could not connect to the notebook.')); });
    socket.on('close', () => { if (child.exitCode === null) child.kill(); });
    // Keep ordinary certificate verification and the hostname's SNI even though
    // the underlying connection is supplied by tailscale nc rather than DNS.
    return tls.connect({ socket, servername: endpoint.hostname, rejectUnauthorized: true });
  };
}

export function forward(message) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    if (Buffer.byteLength(body) > 15 * 1024 * 1024) return reject(new Error('Notebook tool request exceeds 15 MiB.'));
    const request = (endpoint.protocol === 'https:' ? https : http).request(endpoint, {
      method: 'POST', agent, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocolVersion, 'Content-Length': Buffer.byteLength(body), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 20 * 1024 * 1024) response.destroy(new Error('Notebook response exceeds 20 MiB.')); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error(`Notebook HTTP ${response.statusCode}. Check tailnet connection and notebook access.`));
        if (!raw) return resolve(null);
        try { const result = JSON.parse(raw); if (message.method === 'initialize' && result.result?.protocolVersion) protocolVersion = result.result.protocolVersion; resolve(result); } catch { reject(new Error('Notebook returned an invalid tool response.')); }
      });
    });
    request.setTimeout(90000, () => request.destroy(new Error('Notebook request timed out. Inspect the operation receipt before retrying a write.')));
    request.on('error', reject); request.end(body);
  });
}
function cleanup() { agent?.destroy(); for (const child of children) child.kill(); }
if (process.argv.includes('--check')) {
  try {
    const init = await forward({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'notebook-bridge-check', version: '1.0.0' } } });
    if (init?.error) throw new Error(init.error.message);
    const list = await forward({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    if (list?.error) throw new Error(list.error.message);
    console.log(JSON.stringify({ ok: true, server: init.result.serverInfo.name, tools: list.result.tools.length, userspaceTailscale: !!tailscale }));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { cleanup(); }
} else {
  const lines = createInterface({ input: process.stdin });
  const pending = new Set();
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } })); return; }
    const task = forward(message).then(result => { if (result && message.id !== undefined) console.log(JSON.stringify(result)); }).catch(error => {
      if (message.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } }));
      else console.error(error.message);
    }).finally(() => pending.delete(task)); pending.add(task);
  });
  lines.on('close', async () => { await Promise.allSettled(pending); cleanup(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanup(); process.exit(0); });
}
