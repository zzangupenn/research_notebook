import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { Replica } from '../app/server/replica.mjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';

const owner = 'owner@example.test';
const fetcher = (url, options = {}) => fetch(url, { ...options, headers: { ...options.headers, 'Tailscale-User-Login': owner } });
async function pair(t) {
  const roots = [0, 1].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-replica-test-')));
  const ids = [randomUUID(), randomUUID()], key = randomUUID() + randomUUID();
  const configs = ids.map((nodeId, index) => ({ enabled: true, name: index ? 'Mac' : 'Linux', peerName: index ? 'Linux' : 'Mac', nodeId, peerNodeId: ids[1 - index], key, peerUrl: 'http://127.0.0.1:1' }));
  for (const root of roots) atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner, members: { 'reader@example.test': { role: 'reader', projects: ['general'] } } }));
  const options = index => ({ root: roots[index], port: 0, replicaConfig: configs[index], replicaFetch: fetcher, replicaManual: true, backgroundSync: true, replicaTestLogin:owner, reviewAuthority: index === 0 });
  let a = await startNotebook(options(0));
  let b;
  t.after(async () => { await a.close(); if (b) await b.close(); for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
  configs[1].peerUrl = `http://127.0.0.1:${a.port}`;
  await new Replica({ root: roots[1], config: configs[1], fetcher }).bootstrap();
  b = await startNotebook(options(1)); configs[0].peerUrl = `http://127.0.0.1:${b.port}`;
  const request = async (index, route, body, headers = {}) => {
    const server = index ? b : a;
    const response = await fetch(`http://127.0.0.1:${server.port}` + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Tailscale-User-Login': owner, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json(); return { ...value, statusCode: response.status };
  };
  return { roots, configs, get a() { return a; }, get b() { return b; }, request, async restartB() { await b.close(); b = await startNotebook(options(1)); configs[0].peerUrl = `http://127.0.0.1:${b.port}`; } };
}
const edit = async (f, node, id, text) => { const note = await f.request(node, '/api/notes/' + id); const saved = await f.request(node, '/api/notes/' + id + '/edit', { operation: 'replace', expectedHash: note.hash, text }); assert.equal(saved.statusCode, 200, saved.error); return saved; };
test('replicated revisions reach already connected browser documents, and invalid in-progress text cannot overwrite the peer', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Live replica', project: 'general', type: 'note', body: '# Live replica\n\nStart here.\n\nFinish here.\n' }); await f.a.replica.run();
  const until = async predicate => { const started = Date.now(); while (Date.now() - started < 6000) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('Live document did not receive the synchronized revision.'); };
  const connect = async (server, index) => {
    const base = `http://127.0.0.1:${server.port}`; server.origins.add(base); const current = await f.request(index, '/api/notes/' + note.id), doc = new Y.Doc();
    class Socket extends WebSocket { constructor(url) { super(url, { headers: { 'Tailscale-User-Login': owner, Origin: base } }); } }
    const provider = new HocuspocusProvider({ url: base.replace('http', 'ws') + '/collaboration', name: current.documentName, document: doc, token: 'test', WebSocketPolyfill: Socket });
    t.after(() => { provider.destroy(); doc.destroy(); }); await until(() => provider.isSynced); return doc;
  };
  const a = await connect(f.a, 0), b = await connect(f.b, 1);
  const text = a.getText('markdown'), at = text.toString().indexOf('Start here.'); a.transact(() => { text.delete(at, 'Start here.'.length); text.insert(at, 'Changed live on Linux.'); });
  await until(async () => (await f.request(0, '/api/notes/' + note.id)).raw.includes('Changed live on Linux.'));
  await f.a.replica.run(); await until(() => b.getText('markdown').toString().includes('Changed live on Linux.'));
  assert.equal(a.getText('markdown').toString(), b.getText('markdown').toString());
  const valid = text.toString(); a.transact(() => { text.delete(0, text.length); text.insert(0, '---\ntitle: [unfinished\n---\n'); });
  await until(async () => (await f.request(0, '/api/notes/' + note.id)).raw.includes('[unfinished'));
  await f.a.replica.run(); assert.equal(b.getText('markdown').toString(), valid);
  a.transact(() => { text.delete(0, text.length); text.insert(0, valid); }); await until(async () => (await f.request(0, '/api/notes/' + note.id)).savedHash === (await f.request(0, '/api/notes/' + note.id)).hash);
});

test('the worker tracks saves during capture, defers leased edits and retries them later', async t => {
  const f = await pair(t);
  const n = await f.request(0, '/api/notes', {title:'Leased file', type:'note', project:'general'});
  await f.a.replica.run();
  const lease = await f.request(0, '/api/notes/'+n.id+'/file-edit',{});
  const peer = await edit(f,1,n.id,n.raw+'\nPeer addition\n');
  const original = f.a.replica.respond.bind(f.a.replica);
  let saved;
  f.a.replica.respond = async (msg,child) => {
    if (!saved && msg.op==='drain') {
      saved = await f.request(0,'/api/todos',{title:'While scanning',requestId:randomUUID(),deadline:'2026-12-31',project:'general'});
      assert.equal(saved.statusCode,201);
    }
    return original(msg,child);
  };
  const result = await f.a.replica.run();
  assert.ok(result.lastResult.deferred > 0);
  assert.equal(result.partial,true);
  assert.equal((await f.request(0,'/api/notes/'+n.id)).raw,n.raw);
  assert.equal((await f.request(1,'/api/todos/'+saved.id)).title,'While scanning');
  await f.request(0,'/api/notes/'+n.id+'/file-edit/finish',{lease:lease.lease});
  await f.a.replica.run();
  assert.equal((await f.request(0,'/api/notes/'+n.id)).raw,peer.raw);
});

test('a worker crash after publication leaves the server up and reconciles the pending intent exactly once', async t=>{
  const f = await pair(t);
  const n = await f.request(1,'/api/notes',{title:'Recover this',project:'general',type:'note'});
  const sync=f.a.replica, old=sync.child, apply=sync.apply;
  sync.apply=async (...args)=>{
    await apply(...args);
    old.kill('SIGKILL');
    await new Promise(resolve=>old.once('exit',resolve));
  };
  await assert.rejects(sync.run(),/interrupted/);
  assert.ok(sync.status().error);
  assert.equal((await f.request(0,'/api/notes/'+n.id)).raw,n.raw);
  sync.apply=apply;
  const start=Date.now();
  while (sync.workerError && Date.now()-start<10000) await new Promise(r=>setTimeout(r,40));
  assert.notEqual(sync.child,old);
  assert.equal(sync.workerError,'');
  const retry=await sync.run();
  assert.equal(retry.lastResult.changed,0);
  assert.equal(retry.conflicts.length,0);
  assert.equal(fs.existsSync(path.join(f.roots[0],'.state/replication/import-intent.json')),false);
  assert.equal((await f.request(0,'/api/notes/'+n.id)).raw,n.raw);
});

test('background inventory agrees with a separate reference capture, and its recovery export survives an offline peer', async t => {
  const f = await pair(t);
  const note = await f.request(0,'/api/notes',{title:'Recovery fixture',type:'note',project:'general'});
  const rel = 'content/_experiment-archive/general/2026-12-24/'+randomUUID()+'/report/'+'a'.repeat(64)+'/attachments/large.mp4';
  const bytes = Buffer.alloc(4*1024*1024,37);
  atomicWrite(path.join(f.roots[0],rel),bytes);
  const clone = path.join(f.roots[1],'offline-reference');
  fs.cpSync(f.roots[0],clone,{recursive:true});
  const reference = new Replica({root:clone,config:f.configs[0]}).capture();
  const server = f.a.replica;
  const snapshot = await server.snapshot('manual');
  const heads = () => JSON.parse(fs.readFileSync(path.join(f.roots[0],'.state/replication/heads.json'),'utf8'));
  assert.deepEqual(heads(),reference.heads);
  const dest = path.join(f.roots[0],'export');
  await server.requestWork('export',{id:snapshot.id,destination:dest});
  assert.deepEqual(fs.readFileSync(path.join(dest,rel)),bytes);
  assert.equal(fs.readFileSync(path.join(dest,'content',note.relativePath),'utf8'),note.raw);
  const url=f.configs[0].peerUrl;
  f.configs[0].peerUrl='http://127.0.0.1:1';
  await assert.rejects(server.run());
  assert.equal(server.status().lastSuccess,null);
  const saved = await edit(f,0,note.id,note.raw+'\nOffline update.\n');
  f.configs[0].peerUrl=url;
  await server.run();
  assert.equal((await f.request(1,'/api/notes/'+note.id)).raw,saved.raw);
  assert.deepEqual(fs.readFileSync(path.join(f.roots[1],rel)),bytes);
  assert.equal((await server.run()).lastResult.changed,0);
});

test('a concurrent project deletion and new child stay recoverable in either exchange direction', async t => {
  for (const initiator of [0, 1]) {
    const f = await pair(t);
    const project = await f.request(0, '/api/projects', { title: 'New work' });
    const parent = '/api/projects/' + project.slug;
    const create = title => f.request(0, '/api/notes', { project: project.slug, type: 'note', title });
    const prior = await create('Before deletion');
    await f.a.replica.run();
    const preview = await f.request(1, parent + '/deletion');
    const addition = await create('New on the other host');
    const task = await f.request(0, '/api/todos', { title: 'New task', project: project.slug, deadline: '2027-01-01', requestId: randomUUID() });
    const removed = await f.request(1, parent + '/delete', { confirmed: true, expectedRevision: preview.revision });
    assert.equal(removed.statusCode, 200);
    await (initiator ? f.b : f.a).replica.run();
    const conflict = f.a.replica.status().conflicts.find(c => c.path === 'content/projects/' + project.slug + '/index.md');
    assert.ok(conflict?.peerDeleted);
    assert.equal((await f.request(0, '/api/notes/' + addition.id)).statusCode, 200);
    assert.equal((await f.request(0, '/api/todos/' + task.id)).statusCode, 200);
    assert.ok(!fs.existsSync(path.join(f.roots[1], 'content', addition.relativePath)));
    const endpoint = '/api/sync/conflicts/' + conflict.id;
    const { expectedHead } = await f.request(0, endpoint);
    const resolved = await f.request(0, endpoint + '/resolve', { expectedHead, version: 'local' });
    assert.equal(resolved.statusCode, 200, resolved.error);
    await f.a.replica.run();
    for (const i of [0, 1]) {
      for (const note of [prior, addition]) assert.equal((await f.request(i, '/api/notes/' + note.id)).raw, note.raw);
      assert.equal((await f.request(i, '/api/todos/' + task.id)).title, task.title);
      assert.deepEqual((await f.request(i, '/api/sync')).conflicts, []);
    }
  }
});

test('protected snapshots keep the last committed revision, including a new file, never the leased draft', async t => {
  const f = await pair(t);
  const n = await f.request(0, '/api/notes', { title: 'Committed', project: 'general', body: 'Saved text.' });
  const url = '/api/notes/' + n.id;
  const lease = await f.request(0, url + '/file-edit', {});
  const draft = n.raw + '\nUnapproved edit.\n';
  fs.writeFileSync(lease.path, draft);
  const snapshot = await f.a.replica.snapshot('manual');
  const destination = path.join(f.roots[0], 'manual-export');
  await f.a.replica.requestWork('export', { id: snapshot.id, destination });
  assert.equal(fs.readFileSync(path.join(destination, 'content', n.relativePath), 'utf8'), n.raw);
  await f.a.replica.run();
  assert.equal((await f.request(1, url)).raw, n.raw);
  await f.request(0, url + '/file-edit/finish', { lease: lease.lease });
  await f.a.replica.run();
  assert.equal((await f.request(1, url)).raw, draft);
});

test('restore tolerates empty replica directories but preserves files and symbolic links', async t => {
  const f = await pair(t);
  const p = await f.request(0, '/api/projects', { title: 'Remove and recover' });
  const note = await f.request(0, '/api/notes', { title: 'Preserved', project: p.slug });
  await f.a.replica.run();
  const url = '/api/projects/' + p.slug;
  const preview = await f.request(0, url + '/deletion');
  const deleted = await f.request(0, url + '/delete', { confirmed: true, expectedRevision: preview.revision });
  await f.a.replica.run();
  const restore = () => f.request(1, '/api/trash/' + deleted.item.id + '/restore', {});
  const dir = path.join(f.roots[1], 'content/projects', p.slug);
  const keep = path.join(dir, 'keep');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keep, 'Local addition');
  assert.equal((await restore()).statusCode, 409);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'Local addition');
  fs.unlinkSync(keep);
  fs.symlinkSync('missing', keep);
  assert.equal((await restore()).statusCode, 409);
  assert.ok(fs.lstatSync(keep).isSymbolicLink());
  fs.unlinkSync(keep);
  assert.equal((await restore()).statusCode, 200);
  await f.b.replica.run();
  assert.equal((await f.request(0, '/api/notes/' + note.id)).raw, note.raw);
});
