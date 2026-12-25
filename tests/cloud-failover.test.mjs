import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startNotebook } from '../app/server/index.mjs';
import {NotebookStore,atomicWrite} from '../app/server/storage.mjs';
import matter from '../app/server/markdown.mjs';
import { startCloudRouter } from '../scripts/notebook-cloud-router.mjs';

async function fixture(t,three=false) {
  const hosts=three?['linux','mac','white']:['linux','mac'];
  const roots = {}, notebooks = {}, gateways = {}, live = { linux: true, mac: true, white:true }, lost = new Set();
  const transport = async (url, options) => {
    const parsed = new URL(url);
    const host = parsed.protocol === 'https:' ? parsed.hostname.split('.')[0] : Object.keys(notebooks).find(key => notebooks[key].port === Number(parsed.port));
    if (host && !live[host]) throw new Error('Fixture source offline.');
    if (parsed.protocol === 'https:') {
      url = `http://127.0.0.1:${gateways[host].port}/peer`;
      options = { ...options, headers: { ...options.headers, 'Tailscale-User-Login': 'owner@test' } };
    }
    const result = await fetch(url, options);
    const message = JSON.parse(options.body);
    if (parsed.protocol === 'http:' && lost.has(message.params?.arguments?.requestId) && message.params?.name !== 'notebook_request_status') {
      lost.delete(message.params.arguments.requestId); await result.text(); throw new Error('Fixture lost response after durable save.');
    }
    return result;
  };
  for (const host of hosts) {
    roots[host] = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-failover-'));
    if(host==='white'){new NotebookStore(roots[host]);atomicWrite(path.join(roots[host],'content/_entry-codes/allocation-policy.md'),matter.stringify('# Allocation\n',{type:'entry_code_allocation_policy',version:2,boundary:10,lanes:{linux:1,mac:2,white:0}}));}
    notebooks[host] = await startNotebook({ root: roots[host], port: 0,hostConfig:{id:host,reviewAuthority:'linux'} });
    notebooks[host].origins.add(`http://127.0.0.1:${notebooks[host].port}`);
  }
  for (const host of hosts) gateways[host] = await startCloudRouter({ localHost: host, localUrl: `http://127.0.0.1:${notebooks[host].port}/mcp`, tokenFile: path.join(roots[host], '.state/assistant.key'), peerUrl: `https://${host === 'linux' ? 'mac' : 'linux'}.test.ts.net/cloud-peer`, ...(three?{peers:Object.fromEntries(hosts.filter(h=>h!==host).map(h=>[h,`https://${h}.test.ts.net/cloud-peer`]))}:{}),owner: 'owner@test', syncStatus: path.join(roots[host], '.state/replication/status.json'), fetcher: transport, port: 0 });
  t.after(async () => {
    for (const gateway of Object.values(gateways)) await gateway.close();
    for (const notebook of Object.values(notebooks)) await notebook.close();
    for (const root of Object.values(roots)) fs.rmSync(root, { recursive: true, force: true });
  });
  const connect = async host => {
    const client = new Client({ name: 'cloud-failover-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gateways[host].port}/mcp`)));
    t.after(() => client.close()); return client;
  };
  return { roots, notebooks, gateways, live, lost, connect };
}
const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return { ...(result.structuredContent || JSON.parse(result.content[0].text)), isError: !!result.isError };
};

test('either HTTP poller prefers Linux; offline Linux falls back to writable Mac and fails back for new reads', async t => {
  const f = await fixture(t), linux = await f.connect('linux'), mac = await f.connect('mac');
  const tools = (await mac.listTools()).tools;
  assert.equal(tools.length, 32); assert.ok(tools.every(tool => !/delete|restore|settings/.test(tool.name)));
  assert.match(tools.find(tool => tool.name === 'notebook_append').inputSchema.properties.expectedHash.pattern, /linux/);
  assert.equal((await call(mac, 'notebook_list_projects')).connection.host, 'linux');
  const created = await call(linux, 'notebook_create', { requestId: 'linux:' + randomUUID(), title: 'Linux fixture' });
  assert.equal(created.isError, false); assert.match(created.hash, /^linux:[a-f0-9]{64}$/); assert.equal(created.hash, created.savedHash);
  f.live.linux = false;
  assert.equal((await call(mac, 'notebook_list_projects')).connection.host, 'mac');
  const fallback = await call(mac, 'notebook_create', { requestId: 'mac:' + randomUUID(), title: 'Mac fallback fixture' });
  assert.equal(fallback.isError, false); assert.match(fallback.hash, /^mac:/); assert.equal(fallback.connection.fallback, true);
  const write = { id: fallback.id, requestId: 'mac:' + randomUUID(), expectedHash: fallback.hash, text: 'Saved once on Mac.' };
  const saved = await call(linux, 'notebook_append', write);
  assert.equal(saved.isError, false);
  f.live.linux = true;
  assert.equal((await call(mac, 'notebook_list_projects')).connection.host, 'linux');
  assert.equal((await call(linux, 'notebook_read', { id: fallback.id, host: 'mac' })).raw.match(/Saved once on Mac\./g).length, 1);
  assert.equal((await call(mac, 'notebook_append', write)).replayed, true);
  assert.equal((await call(linux, 'notebook_request_status', { requestId: write.requestId })).status, 'complete');
  f.live.mac = false;
  const unavailable = await call(linux, 'notebook_append', write);
  assert.equal(unavailable.isError, true); assert.match(unavailable.error, /not sent to another host/);
});

test('lost write responses, stale hashes and malformed operation IDs never redirect a mutation', async t => {
  const f = await fixture(t), client = await f.connect('mac');
  assert.equal((await call(client, 'notebook_create', { requestId: randomUUID(), title: 'Must not exist' })).isError, true);
  assert.equal((await call(client, 'notebook_search', { query: 'Must not exist' })).items.length, 0);
  const requestId = 'linux:' + randomUUID(); f.lost.add(requestId);
  const args = { requestId, title: 'Lost response fixture' };
  assert.equal((await call(client, 'notebook_create', args)).isError, true);
  f.live.linux = false;
  assert.equal((await call(client, 'notebook_create', args)).isError, true);
  assert.equal((await call(client, 'notebook_request_status', { requestId })).isError, true);
  assert.equal((await call(client, 'notebook_search', { query: 'Lost response fixture' })).items.length, 0);
  f.live.linux = true;
  const receipt = await call(client, 'notebook_request_status', { requestId }); assert.equal(receipt.status, 'complete');
  const note = await call(client, 'notebook_read', { id: receipt.result.id });
  assert.equal((await call(client, 'notebook_create', args)).replayed, true);
  for (const hash of [note.hash.slice(6, -1), note.hash.replace('linux:', 'mac:')]) {
    assert.equal((await call(client, 'notebook_append', { id: note.id, requestId: 'linux:' + randomUUID(), expectedHash: hash, text: 'Must not save' })).isError, true);
  }
  const changed = await call(client, 'notebook_append', { id: note.id, requestId: 'linux:' + randomUUID(), expectedHash: note.hash, text: 'Valid edit.' });
  assert.equal(changed.isError, false);
  const stale = await call(client, 'notebook_append', { id: note.id, requestId: 'linux:' + randomUUID(), expectedHash: note.hash, text: 'Stale edit.' });
  assert.equal(stale.status, 409);
  assert.doesNotMatch((await call(client, 'notebook_read', { id: note.id })).raw, /Must not save|Stale edit/);
});

test('cached plain-hash editor schemas can edit brainstorms on either host without weakening revision or retry checks', async t => {
  const f = await fixture(t), client = await f.connect('mac');
  const editSchema = (await client.listTools()).tools.find(tool => tool.name === 'notebook_edit').inputSchema.properties.expectedHash;
  const advertisedHash = new RegExp(editSchema.pattern);
  for (const host of ['linux','mac']) {
    const created = await call(client, 'notebook_create', { requestId: host + ':' + randomUUID(), title: 'Stage 1 fixture', type: 'idea', body: '# Stage 1\n\n## Model\n\nOriginal model.\n' });
    const fresh = await call(client, 'notebook_read', { id: created.id, host, mode: 'section', section: 'Model' });
    assert.equal(fresh.connection.host, host);
    assert.match(fresh.markdown, /Original model/);
    assert.equal(fresh.raw, undefined);
    assert.match(fresh.revisionHash, /^[a-f0-9]{64}$/); // The cached editor's validator.
    assert.equal(fresh.hash, host + ':' + fresh.revisionHash);
    assert.equal(advertisedHash.test(fresh.revisionHash), true);
    assert.equal(advertisedHash.test(fresh.hash), true);
    const edit = { id: fresh.id, requestId: host + ':' + randomUUID(), expectedHash: fresh.revisionHash, operation: 'section', section: 'Model', text: 'Inline math: $z_t = f(x_t)$.\n' };
    const saved = await call(client, 'notebook_edit', edit);
    assert.equal(saved.isError, false, saved.error);
    assert.equal(saved.connection.host, host);
    assert.equal((await call(client, 'notebook_edit', edit)).replayed, true);
    const readBack = await call(client, 'notebook_read', { id: fresh.id, host });
    assert.match(readBack.raw, /Inline math: \$z_t = f\(x_t\)\$\./);
    assert.equal(readBack.type, 'idea');
    assert.equal(readBack.hash, readBack.savedHash);
    assert.equal(readBack.hash, saved.hash);
    const stale = await call(client, 'notebook_edit', { ...edit, requestId: host + ':' + randomUUID(), text: 'Must not replace the newer revision.' });
    assert.equal(stale.status, 409);
    assert.equal((await call(client, 'notebook_edit', { ...edit, requestId: randomUUID(), expectedHash: readBack.revisionHash })).isError, true);
    f.live[host] = false;
    assert.equal((await call(client, 'notebook_edit', edit)).isError, true);
    f.live[host] = true;
    const final = await call(client, 'notebook_read', { id: fresh.id, host });
    assert.equal(final.hash, saved.hash);
    assert.equal((await call(client, 'notebook_request_status', { requestId: edit.requestId })).status, 'complete');
  }
});

test('task completion and attachments preserve host-bound revisions; peer route requires verified tailnet identity', async t => {
  const f = await fixture(t), client = await f.connect('mac'); f.live.linux = false;
  const task = await call(client, 'notebook_todo_create', { requestId: 'mac:' + randomUUID(), title: 'Fallback task', deadline: '2026-12-01' });
  const done = await call(client, 'notebook_todo_update', { id: task.id, requestId: 'mac:' + randomUUID(), expectedHash: task.hash, completed: true });
  assert.equal(done.completed, true); assert.match(done.hash, /^mac:/);
  const note = await call(client, 'notebook_create', { requestId: 'mac:' + randomUUID(), title: 'Attachment fixture' });
  const attached = await call(client, 'notebook_attach', { id: note.id, requestId: 'mac:' + randomUUID(), filename: 'fixture.pdf', data: Buffer.from('%PDF-1.4\nFixture\n%%EOF').toString('base64') });
  assert.equal(attached.isError, false); assert.equal(attached.connection.host, 'mac');
  const endpoint = `http://127.0.0.1:${f.gateways.mac.port}`;
  for (const headers of [{}, { 'Tailscale-User-Login': 'stranger@test' }]) assert.equal((await fetch(endpoint + '/peer', { method: 'POST', headers, body: '{}' })).status, 403);
  const badHost = await new Promise((resolve, reject) => { const req = http.request(endpoint + '/mcp', { method: 'POST', headers: { Host: 'evil.test' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end('{}'); });
  assert.equal(badHost, 403);
  assert.equal((await fetch(endpoint + '/peer', { method: 'POST', headers: { 'Tailscale-User-Login': 'owner@test' }, body: JSON.stringify({ method: 'owner_delete' }) })).status, 400);
});

test('cloud gateways reject browser origins before dispatching a credentialed request', async t => {
  const f = await fixture(t);
  const endpoint = `http://127.0.0.1:${f.gateways.linux.port}`;
  for (const route of ['/mcp', '/peer']) {
    const response = await fetch(endpoint + route, {
      method: 'POST', headers: { Origin: 'https://untrusted.example', 'Content-Type': 'text/plain', 'Tailscale-User-Login': 'owner@test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notebook_create', arguments: { requestId: 'linux:' + randomUUID(), title: 'Browser-origin fixture' } } }),
    });
    assert.equal(response.status, 403);
  }
  assert.equal(f.notebooks.linux.store.notes().length, 1);
});

test('a full 10 MiB tool attachment reaches the selected host through either cloud gateway', async t => {
  const f = await fixture(t), client = await f.connect('mac');
  const note = await call(client, 'notebook_create', { requestId: 'linux:' + randomUUID(), title: 'Large cloud attachment fixture', type: 'note' });
  const bytes = Buffer.alloc(10 * 1024 * 1024, 65); bytes.write('%PDF-1.4\n');
  const result = await call(client, 'notebook_attach', { id: note.id, requestId: 'linux:' + randomUUID(), filename: 'large.pdf', data: bytes.toString('base64') });
  assert.equal(result.isError, false, result.error);
  assert.equal(fs.statSync(f.notebooks.linux.store.attachment(note.id, result.path)).size, bytes.length);
});


test('all three gateways support White fallback, pinned writes, plain hashes and receipts without moving uncertain writes',async t=>{
 const f=await fixture(t,true),clients=await Promise.all(['linux','mac','white'].map(h=>f.connect(h)));
 for(const client of clients)assert.equal((await call(client,'notebook_list_projects')).connection.host,'linux');
 f.live.linux=false;f.live.mac=false;
 for(const client of clients)assert.equal((await call(client,'notebook_list_projects')).connection.host,'white');
 const created=await call(clients[0],'notebook_create',{requestId:'white:'+randomUUID(),title:'White fallback'});assert.equal(created.isError,false);assert.match(created.hash,/^white:/);assert.equal(created.connection.host,'white');
 const args={id:created.id,requestId:'white:'+randomUUID(),expectedHash:created.revisionHash,text:'Saved on White once.'};
 f.lost.add(args.requestId);assert.equal((await call(clients[1],'notebook_append',args)).isError,true);
 f.live.linux=true;f.live.mac=true;
 assert.equal((await call(clients[2],'notebook_list_projects')).connection.host,'linux');
 const receipt=await call(clients[0],'notebook_request_status',{requestId:args.requestId});assert.equal(receipt.status,'complete');assert.equal(receipt.connection.host,'white');
 assert.equal((await call(clients[1],'notebook_append',args)).replayed,true);
 assert.equal((await call(clients[0],'notebook_read',{id:created.id,host:'white'})).raw.match(/Saved on White once/g).length,1);
 f.live.white=false;assert.equal((await call(clients[0],'notebook_append',args)).isError,true);
 assert.equal((await call(clients[0],'notebook_search',{query:'White fallback'})).items.length,0);
});

test('permission failures do not cause source fallback and every review operation stays on Linux',async t=>{
 const f=await fixture(t,true),client=await f.connect('white');
 const original=f.gateways.white.router.fetcher;let whiteCalls=0;
 f.gateways.white.router.fetcher=async(url,opt)=>{
   if(String(url).includes('linux.test.ts.net'))return new Response('{}',{status:403});
   whiteCalls++;return original(url,opt);
 };
 assert.equal((await call(client,'notebook_list_projects')).isError,true);assert.equal(whiteCalls,0);
 f.gateways.white.router.fetcher=original;
 const n=await call(client,'notebook_create',{requestId:'linux:'+randomUUID(),title:'Pinned review'});
 f.live.linux=false;
 const read=await call(client,'notebook_review_read',{id:n.id});assert.equal(read.isError,true);
 const rejected=await call(client,'notebook_review_start',{id:n.id,requestId:'white:'+randomUUID()});assert.equal(rejected.isError,true);assert.match(rejected.error,/Linux authority/);
});
