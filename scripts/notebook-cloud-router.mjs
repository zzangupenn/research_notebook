#!/usr/bin/env node
// Stateless HTTP lets either tunnel poller serve a request. Host-bound hashes
// and operation IDs keep a write and its retries on exactly one notebook host.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockedDevice } from '../app/server/device-access.mjs';

export const READ_TOOLS = new Set(['notebook_list_projects', 'notebook_search', 'notebook_read', 'notebook_history', 'notebook_read_revision', 'notebook_todos', 'notebook_todo_read', 'notebook_request_status', 'notebook_review_read', 'notebook_review_status', 'notebook_review_wait', 'notebook_journal_list', 'notebook_journal_read']);
export const WRITE_TOOLS = new Set(['notebook_create', 'notebook_append', 'notebook_edit', 'notebook_attach', 'notebook_todo_create', 'notebook_todo_update', 'notebook_review_start', 'notebook_review_join', 'notebook_review_claim', 'notebook_review_draft', 'notebook_review_sign', 'notebook_review_entry_edit', 'notebook_review_summary', 'notebook_journal_reserve', 'notebook_journal_release', 'notebook_journal_status', 'notebook_journal_analysis', 'notebook_journal_archive', 'notebook_journal_comment']);
const HOSTS = ['linux', 'mac', 'white'];
const HASH = /^(linux|mac|white):([a-f0-9]{64})$/;
const PLAIN_HASH = /^[a-f0-9]{64}$/;
const OPERATION = /^(linux|mac|white):([A-Za-z0-9._:-]{8,150})$/;
// A 10 MiB binary attachment expands to 13.34 MiB in base64 plus JSON framing.
const LIMIT = 15 * 1024 * 1024;
const INSTRUCTIONS = 'Notebook reads prefer Linux, then Mac, then White when configured sources are unreachable. Results identify connection.host and last successful replica synchronization; a replica can be older. Every write requestId MUST start with linux:, mac: or white: followed by a fresh UUID; use the host from the latest read/list response. Use the complete host-prefixed hash for expectedHash, or revisionHash (the same 64 hexadecimal characters) if the client only accepts plain hashes. Both formats require a requestId naming the host of that fresh read. Write retries and notebook_request_status MUST retain the same host-prefixed requestId and identical input. A write is never rerouted after failure. Read back using host from the write result. After a timeout inspect the receipt on that host; do not change the prefix or use a new ID to repeat an uncertain write. Direct local/tailnet clients still use their original plain hashes.';
const errorResult = (id, message, connection) => ({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, ...(connection ? { connection } : {}) }) }], structuredContent: { error: message, ...(connection ? { connection } : {}) } } });
const jsonError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function tagHashes(value, host) {
  if (Array.isArray(value)) return value.map(item => tagHashes(item, host));
  if (!value || typeof value !== 'object') return value;
  const tagged = Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    ['hash', 'savedHash'].includes(key) && /^[a-f0-9]{64}$/.test(item) ? host + ':' + item
      : ['metadata', 'raw'].includes(key) ? item : tagHashes(item, host)]));
  if (typeof value.hash === 'string' && PLAIN_HASH.test(value.hash)) tagged.revisionHash = value.hash;
  return tagged;
}

export class NotebookCloudRouter {
  constructor({ localHost, localUrl, tokenFile, peerUrl, peers, owner, syncStatus, fetcher = fetch, readTimeout = 8000, writeTimeout = 65000 }) {
    if (!HOSTS.includes(localHost)) throw new Error('Set this host to linux, mac or white.');
    const local = new URL(localUrl);
    if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || local.pathname !== '/mcp') throw new Error('The local notebook must use loopback /mcp.');
    const registry=peers||{[localHost==='linux'?'mac':'linux']:peerUrl};
    this.peers={};
    for(const [host,url]of Object.entries(registry)){
      if(!HOSTS.includes(host)||host===localHost)throw new Error('Unknown or local cloud peer host.');
      const peer=new URL(url);
      if(peer.protocol!=='https:'||!peer.hostname.endsWith('.ts.net')||peer.username||peer.password||peer.search||peer.hash||peer.pathname!=='/cloud-peer')throw new Error('Use paired tailnet cloud-peer URLs.');
      this.peers[host]=peer.href;
    }
    Object.assign(this, { localHost, localUrl: local.href, tokenFile, owner, syncStatus, fetcher, readTimeout, writeTimeout });
  }
  syncAt() { try { return JSON.parse(fs.readFileSync(this.syncStatus, 'utf8')).lastSuccess || null; } catch { return null; } }
  syncPeers(){try{const p=JSON.parse(fs.readFileSync(this.syncStatus,'utf8')).peers||{};return Object.entries(p).map(([nodeId,s])=>({nodeId,lastSuccess:s.lastSuccess||null,lastAttempt:s.lastAttempt||null,error:s.error||''}));}catch{return [];}}
  connection(host, lastSyncAt,peers=[]) { return { host,peers, preferredHost: 'linux', fallback: host !== 'linux', lastSyncAt, consistency: 'Saved copies synchronize hourly; an offline replica may be older. Keep writes and retries on the selected host.' }; }
  async local(message, timeout) {
    const token = fs.readFileSync(this.tokenFile, 'utf8').trim();
    const response = await this.fetcher(this.localUrl, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', Authorization: 'Bearer ' + token }, body: JSON.stringify(message), signal: AbortSignal.timeout(timeout) });
    if (!response.ok) {const error=new Error('Local notebook is unavailable.');error.noFallback=response.status<500;throw error;}
    return { message: response.status === 202 ? null : await response.json(), lastSyncAt: this.syncAt(),peers:this.syncPeers() };
  }
  async source(host, message, timeout = this.readTimeout) {
    if (host === this.localHost) return this.local(message, timeout);
    if(!this.peers[host])throw new Error('Requested host is not configured.');
    const response = await this.fetcher(this.peers[host], { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(timeout + 1000) });
    if (!response.ok){const error=new Error('Paired notebook is unavailable.');error.noFallback=response.status<500;throw error;}
    const data = await response.json();
    if (!Object.hasOwn(data, 'message') || data.host !== host){const error=new Error('Unexpected peer notebook.');error.noFallback=true;throw error;}
    return data;
  }
  async preferred(message) {
    let last;
    for(const host of HOSTS.filter(h=>h===this.localHost||this.peers[h])){
      try{return {...await this.source(host,message),host};}catch(error){if(error.noFallback)throw error;last=error;}
    }
    throw last||new Error('No notebook sources configured.');
  }
  async dispatch(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || Array.isArray(message)) return jsonError(message?.id, -32600, 'Use one JSON-RPC request.');
    const id = message.id;
    if (message.method.startsWith('notifications/')) return null;
    if (!['initialize', 'ping', 'tools/list', 'tools/call'].includes(message.method)) return jsonError(id, -32601, 'Only notebook MCP methods are available.');
    if (message.method === 'tools/call') {
      const name = message.params?.name, args = { ...(message.params?.arguments || {}) };
      if (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) return errorResult(id, 'Unknown notebook tool.');
      const requestedHost = args.host;
      if (requestedHost !== undefined && !HOSTS.includes(requestedHost)) return errorResult(id, 'host must be linux, mac or white.');
      delete args.host;
      const write = WRITE_TOOLS.has(name), receipt = name === 'notebook_request_status';
      const operation = typeof args.requestId === 'string' && args.requestId.match(OPERATION);
      if (write && !operation) {
        let connection; try { const selected = await this.preferred({ jsonrpc: '2.0', id: 0, method: 'ping' }); connection = this.connection(selected.host, selected.lastSyncAt); } catch {}
        return errorResult(id, 'No write was sent. Read/list first, then use requestId "<connection.host>:<fresh UUID>". Keep that prefix on every retry; never move an uncertain write to the other host.', connection);
      }
      let target = operation ? operation[1] : receipt ? 'linux' : requestedHost;
      const review = name.startsWith('notebook_review_');
      if (review && target && target !== 'linux') return errorResult(id, 'Reviews use the Linux authority. No review write or wait was sent to Mac.');
      if (review) target = 'linux';
      const journal = name.startsWith('notebook_journal_');
      if (journal && (write || args.artifact === 'live')) {
        if (target && target !== 'linux') return errorResult(id, 'Journal writes and report files use Primary. Select linux.');
        target = 'linux';
      }
      if (operation && requestedHost && operation[1] !== requestedHost) return errorResult(id, 'host and requestId disagree. Keep the original write host.');
      for (const hashKey of ['expectedHash', 'entryExpectedHash']) if (write && args[hashKey] !== undefined) {
        const hash = typeof args[hashKey] === 'string' && args[hashKey].match(HASH);
        // A cached client schema may only permit the original 64-character hash.
        // The required requestId still selects one host before dispatch, and the
        // backend checks that exact revision. Never retry on a different source.
        if (hash) {
          if (hash[1] !== target) return errorResult(id, 'No write was sent. expectedHash and requestId must name the same host. Reread on the intended host.');
          args[hashKey] = hash[2];
        } else if (typeof args[hashKey] !== 'string' || !PLAIN_HASH.test(args[hashKey])) {
          return errorResult(id, 'No write was sent. Use hash or revisionHash from a fresh read; requestId must name that read\'s connection.host.');
        }
      }
      const forwarded = { ...message, params: { ...message.params, arguments: args } };
      try {
        const selected = target ? { ...(await this.source(target, forwarded, name === 'notebook_review_wait' ? this.waitTimeout(args) : write ? this.writeTimeout : this.readTimeout)), host: target } : await this.preferred(forwarded);
        return this.decorate(selected.message, selected.host, selected.lastSyncAt,selected.peers);
      } catch {
        return errorResult(id, write ? `The ${target} notebook did not return a confirmed write response. It may have saved. Keep requestId ${args.requestId}; check notebook_request_status on ${target} when reachable. This operation was not sent to another host.` : `The ${target || 'configured'} notebook is unavailable. A receipt on an unavailable host is not an unknown or failed operation.`);
      }
    }
    try {
      const selected = await this.preferred(message), output = selected.message;
      if (message.method === 'initialize' && output?.result) output.result.instructions = (output.result.instructions || '') + '\n' + INSTRUCTIONS;
      if (message.method === 'tools/list' && output?.result?.tools) {
        output.result.tools = output.result.tools.filter(tool => READ_TOOLS.has(tool.name) || WRITE_TOOLS.has(tool.name)).map(tool => {
          tool = structuredClone(tool);
          const props = tool.inputSchema.properties;
          if (props.requestId && WRITE_TOOLS.has(tool.name)) Object.assign(props.requestId, { pattern: '^(linux|mac|white):[A-Za-z0-9._:-]{8,150}$', maxLength: 156, description: 'Host from the latest read/list response plus colon and a fresh UUID. Preserve the full ID and identical input on retries.' });
          for (const hashKey of ['expectedHash', 'entryExpectedHash']) if (props[hashKey]) Object.assign(props[hashKey], { pattern: '^((linux|mac|white):)?[a-f0-9]{64}$', description: 'Fresh read hash, or revisionHash for clients accepting only 64 hexadecimal characters. requestId must name that read\'s connection.host; a prefixed hash must match it.' });
          if (READ_TOOLS.has(tool.name) && tool.name !== 'notebook_request_status') props.host = { type: 'string', enum: HOSTS, description: 'Optional source. Omit to prefer Linux, then Mac, then White. Set to the prior write result host for read-back.' };
          if (tool.name.startsWith('notebook_journal_') && WRITE_TOOLS.has(tool.name)) tool.description += ' Journal writes always use the Linux authority. Use a linux: requestId.';
          if (tool.name.startsWith('notebook_review_')) tool.description += ' Review operations always use the Linux authority, including waits and new sessions; use linux requestIds. They do not fall back to Mac.';
          tool.description += ' ' + (WRITE_TOOLS.has(tool.name) ? 'Use a host-prefixed requestId and the fresh hash or plain revisionHash; writes never fail over after dispatch.' : tool.name === 'notebook_request_status' ? 'Preserve the host-prefixed write ID; legacy IDs are checked only on Linux.' : 'Result includes connection.host and replica sync time.');
          return tool;
        });
      }
      return output;
    } catch { return jsonError(id, -32000, 'All configured notebook sources are unavailable.'); }
  }
  waitTimeout(args) { const value = Number(args?.timeoutMs ?? 25000); return (Number.isFinite(value) ? Math.min(55000, Math.max(0, value)) : 25000) + 8000; }
  decorate(packet, host, lastSyncAt,peers) {
    if (!packet?.result || packet.result.isError) return packet;
    let data = packet.result.structuredContent;
    if (!data) { try { data = JSON.parse(packet.result.content[0].text); } catch { return packet; } }
    data = { ...tagHashes(data, host), connection: this.connection(host, lastSyncAt,peers) };
    return { ...packet, result: { ...packet.result, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] } };
  }
}

export async function startCloudRouter(options) {
  const router = new NotebookCloudRouter(options);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const respond = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(value === null ? '' : JSON.stringify(value)); };
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const peer = ['/peer', '/peer/'].includes(pathname);
    try { if (blockedDevice(req.headers, options.accessPolicy?.() || {})) return respond(403, { error: 'This device no longer has notebook access.' }); }
    catch { return respond(503, { error: 'Notebook access settings are unavailable.' }); }
    // This credentialed gateway is for native tunnel/peer clients. Cross-origin
    // text/plain POSTs can otherwise bypass a browser's CORS preflight entirely.
    if (req.headers.origin || req.headers['sec-fetch-site'] === 'cross-site') return respond(403, { error: 'Browser requests are not allowed on the notebook cloud route.' });
    if (pathname === '/healthz' && req.method === 'GET') return respond(200, { ok: true, host: router.localHost, transport: 'stateless-http' });
    if (!peer && pathname !== '/mcp') return respond(404, { error: 'Not found.' });
    // Serve supplies this identity on the private peer route. Never accept
    // browser cookies, credentials from MCP arguments, or an arbitrary target.
    if (peer ? req.headers['tailscale-user-login'] !== router.owner : !/^127\.0\.0\.1:\d+$/.test(req.headers.host || '')) return respond(403, { error: 'Notebook cloud route is not authorized.' });
    if (req.method !== 'POST') return respond(405, { error: 'Use stateless MCP POST.' });
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > LIMIT) return respond(413, { error: 'Request too large.' }); chunks.push(chunk); }
      let message; try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return respond(400, jsonError(null, -32700, 'Invalid JSON.')); }
      if (peer) {
        if (!['initialize', 'ping', 'tools/list', 'tools/call'].includes(message?.method) || (message.method === 'tools/call' && !READ_TOOLS.has(message.params?.name) && !WRITE_TOOLS.has(message.params?.name))) return respond(400, { error: 'Only notebook tools are available.' });
        return respond(200, { ...(await router.local(message, message.params?.name === 'notebook_review_wait' ? router.waitTimeout(message.params.arguments) : WRITE_TOOLS.has(message.params?.name) ? router.writeTimeout : router.readTimeout)), host: router.localHost });
      }
      const output = await router.dispatch(message); respond(output === null ? 202 : 200, output);
    } catch { respond(503, { error: 'Notebook source unavailable. Check the original write receipt before retrying.' }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 4178, '127.0.0.1', resolve); });
  return { router, server, port: server.address().port, close: () => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const config = JSON.parse(fs.readFileSync(path.join(root, '.state/cloud-tunnel/router.json'), 'utf8'));
  const owner = JSON.parse(fs.readFileSync(path.join(root, 'config/access.json'), 'utf8')).owner;
  const instance = await startCloudRouter({ accessPolicy: () => JSON.parse(fs.readFileSync(path.join(root, 'config/access.json'), 'utf8')), localHost: config.host, localUrl: 'http://127.0.0.1:4177/mcp', tokenFile: path.join(root, '.state/assistant.key'), peerUrl: config.peerUrl,peers:config.peers, owner, syncStatus: path.join(root, '.state/replication/status.json') });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await instance.close(); process.exit(0); });
  console.log('Notebook cloud router ready on loopback; private paired-host routing enabled.');
}
