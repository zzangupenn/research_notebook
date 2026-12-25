import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, digest } from '../app/server/storage.mjs';
import { decodeReview, encodeReview } from '../app/server/reviews.mjs';
import { reviewTurn, reviewWords } from '../app/reviews.mjs';
import { mergeFile } from '../app/server/replica-merge.mjs';
import { NotebookCloudRouter } from '../scripts/notebook-cloud-router.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-review-test-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] }, 'limited@test': { role: 'editor', projects: ['inbox'] } } }));
  let instance, base;
  const start = async () => { instance = await startNotebook({ root, port: 0, ...options }); base = `http://127.0.0.1:${instance.port}`; instance.origins.add(base); };
  await start();
  t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = async (url, body, login = 'owner@test') => {
    const response = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Tailscale-User-Login': login, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json(); return { ...result, http: response.status };
  };
  const note = await request('/api/notes', { title: 'Review fixture', project: 'general', type: 'idea', body: '## Main finding\n\nA testable design.\n' });
  const read = token => request(`/api/notes/${note.id}/review/read`, token ? { participantToken: token } : {});
  const op = (action, input) => request(`/api/notes/${note.id}/review/${action}`, { ...input, requestId: input?.requestId || randomUUID() });
  const startReview = settings => op('start', { settings });
  const join = async role => { const current = await read(); return op('join', { role, name: role + ' test agent', provider: 'Fixture', capabilities: { wait: true }, expectedHash: current.hash }); };
  const context = async token => { const current = await read(token); assert.equal(current.http, 200, current.error); return { participantToken: token, expectedHash: current.hash, contextToken: current.contextToken, protocolHash: current.protocolHash }; };
  const claim = async token => op('claim', await context(token));
  const sign = async (token, generation, text = '## Fix verification\n\nFixed: the earlier concern is addressed. Unresolved: none.\n\n## Findings\n\nR1-C1: Test result.', extra = {}) => op('sign', { ...await context(token), generation, text, ...extra });
  return { root, note, request, read, op, startReview, join, context, claim, sign, get base() { return base; }, get instance() { return instance; }, async restart() { await instance.close(); await start(); } };
}

test('three rounds automatically alternate through eight signed turns; Markdown and entry snapshots survive restart', async t => {
  const f = await fixture(t); assert.equal((await f.startReview()).http, 200);
  const a = await f.join('reviewer'), b = await f.join('proposer');
  const tokens = { reviewer: a.participantToken, proposer: b.participantToken };
  const kinds = [];
  for (let i = 0; i < 8; i++) {
    const current = await f.read(), token = tokens[current.turn.role]; kinds.push(current.turn.kind);
    const ready = await f.op('wait', { participantToken: token, cursor: current.cursor, timeoutMs: 0 }); assert.equal(ready.status, 'ready');
    const claim = await f.claim(token); assert.equal(claim.http, 200, claim.error);
    assert.equal((await f.sign(token, claim.generation)).http, 200);
  }
  assert.deepEqual(kinds, ['review', 'rebuttal', 'review', 'rebuttal', 'review', 'rebuttal', 'reviewer_conclusion', 'proposer_conclusion']);
  const complete = await f.read(); assert.equal(complete.turn.status, 'complete'); assert.equal(complete.messages.length, 8);
  assert.equal(complete.messages[6].entryHash, complete.messages[7].entryHash);
  assert.ok(fs.existsSync(path.join(f.root, '.state/review-history', f.note.id, complete.messages[0].entryHash + '.md')));
  const raw = fs.readFileSync(path.join(f.root, 'content', complete.relativePath), 'utf8');
  assert.equal(decodeReview(raw, f.note.id).sessions[0].messages.length, 8);
  assert.equal(encodeReview(decodeReview(raw, f.note.id)), raw);
  assert.equal((await f.request('/api/notes')).filter, undefined);
  assert.equal(f.instance.store.notes().filter(note => note.id === f.note.id).length, 1);
  await f.restart(); assert.equal((await f.read()).messages.length, 8);
  assert.equal((await f.op('wait', { participantToken: a.participantToken, cursor: complete.cursor, timeoutMs: 0 })).status, 'role_complete');
});

test('wait catches a signature arriving between read and wait; timeouts, drafts, and duplicate signals never grant wrong turns', async t => {
  const f = await fixture(t); await f.startReview(); const a = await f.join('reviewer'), b = await f.join('proposer');
  const initial = await f.read();
  const timeout = await f.op('wait', { participantToken: b.participantToken, cursor: initial.cursor, timeoutMs: 5 }); assert.equal(timeout.status, 'waiting');
  const claim = await f.claim(a.participantToken);
  await f.op('draft', { ...await f.context(a.participantToken), generation: claim.generation, text: 'Unsigned draft.' });
  assert.equal((await f.op('wait', { participantToken: b.participantToken, cursor: initial.cursor, timeoutMs: 0 })).status, 'waiting');
  const waiting = f.op('wait', { participantToken: b.participantToken, cursor: initial.cursor, timeoutMs: 2000 });
  await delay(30); await f.sign(a.participantToken, claim.generation);
  assert.equal((await waiting).status, 'ready');
  assert.equal((await f.op('wait', { participantToken: b.participantToken, cursor: initial.cursor, timeoutMs: 0 })).status, 'ready');
  assert.equal((await f.read()).messages.length, 1);
});

test('fresh protocol/context and role claims are enforced, with idempotent signatures and private capabilities outside Markdown/receipts', async t => {
  const f = await fixture(t); await f.startReview(); const a = await f.join('reviewer'), b = await f.join('proposer');
  assert.equal((await f.claim(b.participantToken)).http, 409);
  assert.equal((await f.join('reviewer')).http, 409);
  const original = await f.context(a.participantToken), claim = await f.claim(a.participantToken);
  assert.equal((await f.op('sign', { ...original, generation: claim.generation, protocolHash: '0'.repeat(64), text: 'Response' })).http, 409);
  assert.equal((await f.op('claim', original)).http, 409);
  assert.equal((await f.op('edit', { ...await f.context(a.participantToken), generation: claim.generation, entryExpectedHash: f.note.hash, operation: 'append', text: 'Not allowed' })).http, 403);
  const requestId = randomUUID(), payload = { ...await f.context(a.participantToken), generation: claim.generation, text: 'R1-C1: A test concern.', requestId };
  const [first, repeated] = await Promise.all([f.op('sign', payload), f.op('sign', payload)]);
  assert.equal(first.http, 200); assert.equal(repeated.http, 200); assert.ok(first.replayed || repeated.replayed);
  const read = await f.read(); assert.equal(read.messages.length, 1); assert.ok(!read.raw.includes(a.participantToken));
  for (const name of fs.readdirSync(path.join(f.root, '.state/tool-requests'))) assert.ok(!fs.readFileSync(path.join(f.root, '.state/tool-requests', name), 'utf8').includes(a.participantToken));
  assert.equal((await f.op('sign', { ...payload, requestId: randomUUID() })).http, 409);
});

test('proposer edits are revision-checked; final conclusions reject intervening entry changes and response limits are enforced', async t => {
  const f = await fixture(t); await f.startReview({ maxRounds: 1, reviewWords: 5 }); const a = await f.join('reviewer'), b = await f.join('proposer');
  let claim = await f.claim(a.participantToken);
  assert.equal((await f.sign(a.participantToken, claim.generation, 'One two three four five six.')).http, 422);
  await f.sign(a.participantToken, claim.generation, 'R1-C1: Clarify assumptions.');
  claim = await f.claim(b.participantToken);
  const before = await f.read(b.participantToken);
  const edit = await f.op('edit', { ...await f.context(b.participantToken), generation: claim.generation, entryExpectedHash: before.entry.hash, operation: 'append', text: '## Clarification\n\nThe assumption is explicit.' });
  assert.equal(edit.http, 200, edit.error);
  await f.sign(b.participantToken, claim.generation, 'R1-C1: The assumption is now explicit.');
  claim = await f.claim(a.participantToken); await f.sign(a.participantToken, claim.generation);
  const entry = await f.request(`/api/notes/${f.note.id}`);
  assert.equal((await f.request(`/api/notes/${f.note.id}/edit`, { expectedHash: entry.hash, operation: 'append', text: 'A late substantive change.' })).http,423);
  await f.op('override',{expectedHash:(await f.read()).hash,entryExpectedHash:entry.hash,reason:'Late owner correction test',text:entry.raw+'\nLate correction.\n'});
  await f.op('control',{action:'resume',expectedHash:(await f.read()).hash});
  claim = await f.claim(b.participantToken);
  assert.equal((await f.sign(b.participantToken, claim.generation)).http, 409);
  assert.equal((await f.read()).messages.length, 3);
});

test('readers, project-limited editors and Mac writes cannot enter private reviews; pause revokes claims and signed tampering is blocked', async t => {
  const f = await fixture(t);
  assert.equal((await f.request(`/api/notes/${f.note.id}/review`, undefined, 'reader@test')).http, 404);
  await f.request(`/api/notes/${f.note.id}/edit`, { operation: 'metadata', expectedHash: f.note.hash, metadata: { status: 'published' } });
  await f.startReview(); const a = await f.join('reviewer'); await f.join('proposer');
  assert.equal((await f.request(`/api/notes/${f.note.id}/review`, undefined, 'reader@test')).http, 403);
  assert.equal((await f.request(`/api/notes/${f.note.id}/review`, undefined, 'limited@test')).http, 403);
  const claim = await f.claim(a.participantToken), current = await f.read();
  await f.op('control', { expectedHash: current.hash, action: 'pause' });
  assert.equal((await f.op('wait', { participantToken: a.participantToken, cursor: current.cursor, timeoutMs: 0 })).status, 'paused');
  await f.op('control', { expectedHash: (await f.read()).hash, action: 'resume' });
  assert.equal((await f.sign(a.participantToken, claim.generation)).http, 409);
  const newClaim = await f.claim(a.participantToken); await f.sign(a.participantToken, newClaim.generation, 'R1-C1: Original concern.');
  const data = await f.read(), file = path.join(f.root, 'content', data.relativePath);
  fs.writeFileSync(file, data.raw.replace('Original concern.', 'Rewritten concern.'));
  assert.equal((await f.read()).http, 422);
  const mac = await fixture(t, { reviewAuthority: false });
  assert.equal((await mac.startReview()).http, 423);
});

test('paired reviews move with entries and survive recoverable trash, while divergent signed histories do not line-merge', async t => {
  const f = await fixture(t); await f.startReview(); const before = await f.read();
  await f.op('control',{action:'cancel',expectedHash:before.hash});
  const moved = await f.request(`/api/notes/${f.note.id}/move`, { project: 'inbox', expectedHash: f.note.hash, requestId: randomUUID() });
  assert.equal(moved.http, 200, moved.error);
  const current = await f.read(); assert.match(current.relativePath, /^inbox\/reviews\//);
  assert.ok(!fs.existsSync(path.join(f.root, 'content', before.relativePath)));
  const preview = await f.request(`/api/notes/${f.note.id}/deletion`); assert.equal(preview.reviewCount, 1);
  const deleted = await f.request(`/api/notes/${f.note.id}/delete`, { confirmed: true, expectedRevision: preview.revision });
  assert.ok(fs.existsSync(path.join(f.root, 'content/.trash', deleted.item.id, 'review.md')));
  await f.request(`/api/trash/${deleted.item.id}/restore`, {});
  assert.equal((await f.read()).sessionId, current.sessionId);
  assert.throws(() => mergeFile('content/inbox/reviews/x.review.md', 'base', 'left', 'right'));
});

test('cloud review reads/writes pin to Linux, accept entry hashes, and give wait requests a separate bounded timeout', async t => {
  const calls = [], root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-router-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const token = path.join(root, 'token'); fs.writeFileSync(token, 'fixture');
  const router = new NotebookCloudRouter({ localHost: 'linux', localUrl: 'http://127.0.0.1:4177/mcp', tokenFile: token, peerUrl: 'https://mac.tail.ts.net/cloud-peer', owner: 'fixture', fetcher: async (_url, options) => { const message = JSON.parse(options.body); calls.push(message); return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '{}' }], structuredContent: {} } }), { status: 200 }); } });
  const wait = await router.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notebook_review_wait', arguments: { id: 'note', cursor: 1, participantToken: 'fixture', timeoutMs: 25000 } } });
  assert.equal(wait.result.structuredContent.connection.host, 'linux'); assert.equal(router.waitTimeout({ timeoutMs: 25000 }), 33000);
  const denied = await router.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'notebook_review_join', arguments: { requestId: 'mac:' + randomUUID() } } }); assert.ok(denied.result.isError);
  await router.dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'notebook_review_entry_edit', arguments: { requestId: 'linux:' + randomUUID(), expectedHash: 'linux:' + 'a'.repeat(64), entryExpectedHash: 'linux:' + 'b'.repeat(64) } } });
  assert.equal(calls.at(-1).params.arguments.entryExpectedHash, 'b'.repeat(64));
});

test('word counting includes code, equations and tables without counting punctuation', () => {
  assert.equal(reviewWords('One **two** `three` | four | $five$ <!-- omitted -->'), 5);
});

test('two independent MCP clients complete alternating turns using only read/join/wait/claim/sign tools', async t => {
  const f = await fixture(t), clients = [];
  for (const role of ['reviewer', 'proposer']) {
    const client = new Client({ name: role, version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(f.base + '/mcp'), { requestInit: { headers: { 'Tailscale-User-Login': 'owner@test' } } }));
    clients.push(client); t.after(() => client.close());
  }
  const call = async (client, name, input = {}) => {
    const result = await client.callTool({ name: 'notebook_review_' + name, arguments: { id: f.note.id, ...input } });
    const data = result.structuredContent; assert.ok(!result.isError, data?.error); return data;
  };
  await call(clients[0], 'start', { requestId: randomUUID(), settings: { maxRounds: 1 } });
  const tokens = [];
  for (let i = 0; i < 2; i++) {
    const current = await call(clients[i], 'read');
    const identity = await call(clients[i], 'join', { requestId: randomUUID(), expectedHash: current.hash, role: ['reviewer', 'proposer'][i], name: 'MCP ' + i, capabilities: { wait: true } });
    tokens.push(identity.participantToken);
  }
  const worker = async (client, token) => {
    for (let attempt = 0; attempt < 12; attempt++) {
      let current = await call(client, 'read', { participantToken: token });
      const signal = await call(client, 'wait', { participantToken: token, cursor: current.cursor, timeoutMs: 2000 });
      if (['role_complete', 'session_complete'].includes(signal.status)) return;
      if (signal.status !== 'ready') continue;
      current = await call(client, 'read', { participantToken: token });
      const context = { participantToken: token, expectedHash: current.hash, protocolHash: current.protocolHash, contextToken: current.contextToken };
      const claim = await call(client, 'claim', { ...context, requestId: randomUUID() });
      await call(client, 'sign', { ...context, generation: claim.generation, requestId: randomUUID(), text: '## Fix verification\n\nFixed: R1-C1. Unresolved: none.\n\nR1-C1: Evidence is present.' });
    }
    throw new Error('Automatic test client failed to complete.');
  };
  await Promise.all(clients.map((client, i) => worker(client, tokens[i])));
  assert.equal((await f.read()).turn.status, 'complete');
  assert.equal((await f.read()).messages.length, 4);
});

test('early finish needs both signatures and owner role handover preserves earlier attribution', async t => {
  const f = await fixture(t); await f.startReview(); const a = await f.join('reviewer'), b = await f.join('proposer');
  let claim = await f.claim(a.participantToken); await f.sign(a.participantToken, claim.generation, 'R1-C1: Ready to conclude.', { earlyFinish: true });
  claim = await f.claim(b.participantToken); await f.sign(b.participantToken, claim.generation, 'R1-C1: Agreed.', { earlyFinish: true });
  assert.equal((await f.read()).turn.kind, 'reviewer_conclusion');
  await f.op('control', { expectedHash: (await f.read()).hash, action: 'pause' });
  await f.op('control', { expectedHash: (await f.read()).hash, action: 'release_role', role: 'reviewer' });
  assert.equal((await f.read()).messages[0].name, 'reviewer test agent');
  const replacement = await f.join('reviewer'); assert.equal(replacement.http, 200);
  assert.equal((await f.op('wait', { participantToken: a.participantToken, cursor: (await f.read()).cursor, timeoutMs: 0 })).http, 403);
});

test('both participants append independent revision summaries after conclusions without changing signed turns', async t => {
  const f = await fixture(t); await f.startReview({ maxRounds: 1 });
  const a = await f.join('reviewer'), b = await f.join('proposer');
  let current = await f.read();
  const post = (token, text, extra = {}) => f.op('summary', { participantToken: token, sessionId: current.sessionId, expectedHash: current.hash, title: 'Implementation results', text, ...extra });
  assert.equal((await post(a.participantToken, 'Too early.')).http, 409);
  for (const token of [a.participantToken,b.participantToken,a.participantToken,b.participantToken]) {
    const claim = await f.claim(token); assert.equal((await f.sign(token, claim.generation)).http, 200);
  }
  current = await f.read(); const messages = structuredClone(current.messages), protocol = current.protocol;
  const requestId = randomUUID(), input = { participantToken:b.participantToken, sessionId:current.sessionId, expectedHash:current.hash, title:'Implemented fixes', text:'## Main findings\n\nThe proposer implemented the fixes.', requestId };
  const first = await f.op('summary',input); assert.equal(first.http,200,first.error); assert.equal(first.summary.role,'proposer');
  const replay = await f.op('summary',input); assert.equal(replay.summary.id,first.summary.id);
  assert.equal((await f.op('summary',{...input,requestId:randomUUID()})).http,409);
  current = await f.read(); assert.equal((await post(a.participantToken,'The reviewer verified the change.')).http,200);
  current = await f.read(); assert.equal(current.summaries.length,2); assert.deepEqual(current.messages,messages); assert.equal(current.protocol,protocol); assert.equal(current.turn.status,'complete');
  assert.equal(current.summaries[1].previousHash,current.summaries[0].hash);
  assert.ok(current.raw.indexOf('### Revision summary:') > current.raw.indexOf('### proposer conclusion'));
  assert.equal(current.raw.includes(a.participantToken),false); assert.equal(current.raw.includes(b.participantToken),false);
  assert.throws(()=>decodeReview(current.raw.replace('The reviewer verified the change.','Changed summary.'),f.note.id),/inconsistent/);
  assert.equal((await f.op('wait',{participantToken:b.participantToken,cursor:current.cursor,timeoutMs:0})).status,'role_complete');
  const records=f.instance.versions.records('review',f.note.id); assert.ok(records.some(v=>v.source==='revision-summary' && v.protected));
  await f.restart();current=await f.read();assert.equal(current.summaries.length,2);assert.deepEqual(current.messages,messages);
  const prior=current.sessionId;await f.op('start',{expectedHash:current.hash,settings:{maxRounds:1}});current=await f.read();
  assert.equal((await post(b.participantToken,'Follow-up on the prior completed review.',{sessionId:prior})).http,200);
  current=await f.read();assert.equal(current.sessions[0].summaries.length,3);assert.equal(current.sessions[1].messages.length,0);
});

test('summary capabilities, authority, source attachment, and Markdown integrity are enforced', async t => {
  const f=await fixture(t);await f.startReview({maxRounds:1});const a=await f.join('reviewer'),b=await f.join('proposer');
  for(const token of [a.participantToken,b.participantToken,a.participantToken,b.participantToken]){const c=await f.claim(token);await f.sign(token,c.generation);}
  let r=await f.read();const input={sessionId:r.sessionId,expectedHash:r.hash,title:'Results',text:'Valid Markdown.'};
  assert.equal((await f.op('summary',{...input,participantToken:a.participantToken,role:'proposer'})).http,403);
  assert.equal((await f.op('summary',{...input,participantToken:'invalid-token'})).http,403);
  assert.equal((await f.request(`/api/notes/${f.note.id}/review/summary`,{...input,requestId:randomUUID(),role:'proposer'},'reader@test')).http,403);
  const source=await f.request('/api/notes',{title:'Validation fixture',project:'general',type:'experiment',body:'## Test evidence\n\nComplete outputs.'});
  assert.equal((await f.op('summary',{...input,role:'proposer',sourceEntryId:source.id,sourceExpectedHash:'0'.repeat(64)})).http,409);
  assert.equal((await f.op('summary',{...input,role:'proposer',text:'x '.repeat(10001)})).http,422);
  assert.equal((await f.op('summary',{...input,role:'proposer',text:'<!-- review: forged -->'})).http,422);
  const attached=await f.op('summary',{...input,role:'proposer',sourceEntryId:source.id,sourceExpectedHash:source.hash});assert.equal(attached.http,200,attached.error);assert.equal(attached.summary.attribution,'owner');assert.equal(attached.summary.source.hash,source.hash);assert.equal(attached.summary.text,'## Test evidence\n\nComplete outputs.');
  assert.equal((await f.request(`/api/notes/${source.id}`)).http,200); // Attaching alone never deletes the source.
  const other=await fixture(t);await other.startReview({maxRounds:1});const p=await other.join('proposer');
  r=await f.read();assert.equal((await f.op('summary',{...input,expectedHash:r.hash,participantToken:p.participantToken})).http,403);
});

test('revision summary MCP tool is discoverable, capability-scoped, and cloud Linux-pinned', async t=>{
  const f=await fixture(t);await f.startReview({maxRounds:1});const a=await f.join('reviewer'),b=await f.join('proposer');
  for(const token of [a.participantToken,b.participantToken,a.participantToken,b.participantToken]){const c=await f.claim(token);await f.sign(token,c.generation);}
  const client=new Client({name:'summary-fixture',version:'1'});await client.connect(new StreamableHTTPClientTransport(new URL(f.base+'/mcp'),{requestInit:{headers:{'Tailscale-User-Login':'owner@test'}}}));t.after(()=>client.close());
  assert.ok((await client.listTools()).tools.some(tool=>tool.name==='notebook_review_summary'));
  const r=await f.read();const result=await client.callTool({name:'notebook_review_summary',arguments:{id:f.note.id,sessionId:r.sessionId,expectedHash:r.hash,requestId:randomUUID(),participantToken:a.participantToken,title:'Reviewer verification',text:'Verified from MCP.'}});assert.ok(!result.isError,JSON.stringify(result));assert.equal((await f.read()).summaries[0].role,'reviewer');
  // An editor without this participant capability cannot post as an arbitrary role.
  const editor=await fetch(f.base+'/api/notes/'+f.note.id+'/review/summary',{method:'POST',headers:{Authorization:'Bearer '+f.instance.assistantKey,'Content-Type':'application/json'},body:JSON.stringify({sessionId:r.sessionId,expectedHash:(await f.read()).hash,requestId:randomUUID(),role:'reviewer',title:'Invalid',text:'No capability.'})});assert.equal(editor.status,403);
  const calls=[], tokenFile=path.join(f.root,'router-token');fs.writeFileSync(tokenFile,'fixture');
  const router=new NotebookCloudRouter({localHost:'linux',localUrl:'http://127.0.0.1:4177/mcp',tokenFile,peerUrl:'https://mac.tail.ts.net/cloud-peer',owner:'fixture',fetcher:async(url,options)=>{calls.push({url,input:JSON.parse(options.body)});return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:{},content:[{type:'text',text:'{}'}]}}),{status:200});}});
  const message={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'notebook_review_summary',arguments:{requestId:'linux:'+randomUUID(),expectedHash:'linux:'+r.hash}}};
  const result2=await router.dispatch(message);assert.equal(result2.result.structuredContent.connection.host,'linux');assert.equal(calls.length,1);assert.equal(calls[0].input.params.arguments.expectedHash,r.hash);
  message.params.arguments.requestId='mac:'+randomUUID();const denied=await router.dispatch(message);assert.ok(denied.result.isError);assert.equal(calls.length,1);
});

test('rendering removes duplicate review titles without changing signed Markdown or meaningful headings',async t=>{
 const {reviewDisplayMarkdown}=await import('../app/reviews.mjs');
 for(const [text,kind,round,expected] of [
  ['## Review 1 — entry revision `abc123`\n\nFinding.','review',1,'Finding.'],
  ['\n## **Rebuttal 2**\r\n\r\nAnswer.','rebuttal',2,'Answer.'],
  ['Reviewer conclusion\n-------------------\n\nDone.','reviewer_conclusion',1,'Done.'],
  ['## Proposer conclusion\n\nDone.','proposer_conclusion',1,'Done.'],
  ['## Review 10\n\nOther round.','review',1,'## Review 10\n\nOther round.'],
  ['## Fix verification\n\nKeep this section.','review',1,'## Fix verification\n\nKeep this section.'],
  ['```md\n## Review 1\n```','review',1,'```md\n## Review 1\n```'],
  ['## Review 1 of new assumptions\n\nKeep meaningful title.','review',1,'## Review 1 of new assumptions\n\nKeep meaningful title.']
 ])assert.equal(reviewDisplayMarkdown({text,kind,round}),expected);
 const f=await fixture(t);await f.startReview({maxRounds:1});const a=await f.join('reviewer');await f.join('proposer');const c=await f.claim(a.participantToken),text='## Review 1 — entry revision `abc123`\n\n## Findings\n\nA meaningful section.';
 assert.equal((await f.sign(a.participantToken,c.generation,text)).http,200);
 const read=await f.read(),raw=decodeReview(read.raw,f.note.id);assert.equal(read.messages[0].text,text);assert.equal(raw.sessions[0].messages[0].text,text);assert.doesNotMatch(read.messages[0].html,/>Review 1/);assert.match(read.messages[0].html,/>Findings<\/h2>/);
});

test('revision summaries enforce the posting role conclusion limit for participants, owners and source attachments',async t=>{
 const f=await fixture(t);await f.startReview({maxRounds:1,reviewerConclusionWords:4,proposerConclusionWords:2});const a=await f.join('reviewer'),b=await f.join('proposer');
 for(const token of [a.participantToken,b.participantToken,a.participantToken,b.participantToken]){const c=await f.claim(token);assert.equal((await f.sign(token,c.generation,'Done.')).http,200);}
 let r=await f.read();const sessionId=r.sessionId,before=r.messages.map(m=>m.hash);
 const post=async(token,text,extra={})=>f.op('summary',{sessionId,expectedHash:(await f.read()).hash,participantToken:token,title:'Results',text,...extra});
 let result=await post(b.participantToken,'one two three');assert.equal(result.http,422);assert.match(result.error,/2-word proposer conclusion/);assert.equal((await f.read()).summaries.length,0);
 assert.equal((await post(b.participantToken,'one two')).http,200);assert.equal((await post(a.participantToken,'one two three four')).http,200);assert.equal((await post(a.participantToken,'one two three four five')).http,422);
 assert.equal((await post(undefined,'one two three',{role:'proposer'})).http,422);
 const source=await f.request('/api/notes',{title:'Long source',project:'general',type:'experiment',body:'one two three'});
 assert.equal((await post(undefined,undefined,{role:'proposer',sourceEntryId:source.id,sourceExpectedHash:source.hash})).http,422);
 r=await f.read();assert.deepEqual(r.messages.map(m=>m.hash),before);assert.equal(r.turn.status,'complete');
 await f.op('start',{expectedHash:r.hash,settings:{maxRounds:1}});assert.equal((await post(b.participantToken,'one two three')).http,422);assert.equal((await post(b.participantToken,'one two')).http,200);
});

test('existing oversized revision summaries remain readable after applying conclusion limits to new posts',async t=>{
 const {canonical}=await import('../app/server/replica-merge.mjs');const f=await fixture(t);await f.startReview({maxRounds:1});const a=await f.join('reviewer'),b=await f.join('proposer');
 for(const token of [a.participantToken,b.participantToken,a.participantToken,b.participantToken]){const c=await f.claim(token);await f.sign(token,c.generation,'Done.');}
 const before=await f.read(),data=f.instance.reviews.load(f.note.id),summary={id:randomUUID(),requestId:randomUUID(),title:'Existing attachment',name:'Earlier proposer',actor:'owner@test',participantId:null,role:'proposer',attribution:'owner',at:new Date().toISOString(),entryHash:before.entry.hash,previousHash:null,text:'Legacy '.repeat(500)};
 summary.hash=digest(canonical(summary));data.sessions[0].summaries=[summary];f.instance.reviews.save(f.note.id,data,{source:'legacy-fixture',protected:true});
 const r=await f.read();assert.equal(r.summaries[0].text,summary.text);assert.deepEqual(r.messages.map(m=>m.hash),before.messages.map(m=>m.hash));assert.equal((await f.op('summary',{sessionId:r.sessionId,expectedHash:r.hash,participantToken:b.participantToken,title:'New summary',text:'word '.repeat(301)})).http,422);
});


test('review working version stays separate through revisions, signatures, restart, completion and a new session', async t => {
  const f = await fixture(t), id = f.note.id;
  const original = await f.request(`/api/notes/${id}`);
  const versionsBefore = await f.request(`/api/notes/${id}/versions`);
  await f.startReview({ maxRounds: 1 });
  let read = await f.read(); assert.ok(read.entry.isReviewCopy); assert.equal(read.entry.baseHash, original.hash);
  assert.match(read.protocol, /proposer conclusion must summarize/i); assert.match(read.entryPolicy, /Never edit the displayed entry/);
  const a = await f.join('reviewer'), b = await f.join('proposer');
  let claim = await f.claim(a.participantToken); await f.sign(a.participantToken, claim.generation, 'C1: Clarify the main finding.');
  claim = await f.claim(b.participantToken);
  const oldContext = await f.context(b.participantToken);
  const input = { ...oldContext, generation: claim.generation, entryExpectedHash: read.entry.hash, operation: 'section', section: 'Main finding', text: 'A clarified and testable design.', requestId: randomUUID() };
  const edit = await f.op('edit', input); assert.equal(edit.http, 200, edit.error); assert.ok(edit.isReviewCopy);
  assert.equal((await f.op('edit', input)).replayed, true);
  assert.equal((await f.sign(b.participantToken, claim.generation, 'C1: Clarified.', {})).http, 200);
  read = await f.read(a.participantToken); assert.match(read.entry.raw, /A clarified and testable design/);
  assert.equal((await f.op('edit', { ...oldContext, generation: claim.generation, entryExpectedHash: original.hash, operation: 'append', text: 'Stale change.' })).http, 409);
  assert.equal((await f.request(`/api/notes/${id}`)).raw, original.raw);
  assert.equal((await f.request(`/api/notes/${id}/versions`)).items.length, versionsBefore.items.length);
  const versions = await f.request(`/api/notes/${id}/versions?kind=review`);
  const workingVersion = versions.items.find(item => item.source === 'review-working-edit'); assert.ok(workingVersion);
  const historical = await f.request(`/api/notes/${id}/versions/${workingVersion.id}?kind=review`);
  assert.match(decodeReview(historical.raw, id).sessions[0].workingCopy.raw, /A clarified and testable design/);
  const reviewedHash = read.entry.hash, signed = read.messages.map(m => m.hash), protocol = read.protocolHash;
  await f.restart(); read = await f.read(); assert.equal(read.entry.hash, reviewedHash); assert.deepEqual(read.messages.map(m => m.hash), signed);
  claim = await f.claim(a.participantToken); await f.sign(a.participantToken, claim.generation, 'Fixed: C1. Remaining: no experimental validation.');
  claim = await f.claim(b.participantToken); const conclusion = await f.sign(b.participantToken, claim.generation, '## Revision summary\n\nClarified the main finding in the review version. Experimental validation remains deferred. The displayed entry is unchanged.');
  assert.equal(conclusion.http, 200, conclusion.error);
  read = await f.read(); assert.equal(read.turn.status, 'complete'); assert.equal(read.messages.at(-1).entryHash, reviewedHash); assert.equal(read.messages.at(-2).entryHash, reviewedHash);
  assert.equal(read.protocolHash, protocol); assert.equal((await f.request(`/api/notes/${id}`)).raw, original.raw);
  const pinned = await fetch(f.base + `/api/notes/${id}/review/revisions/${reviewedHash}`, { headers: { 'Tailscale-User-Login': 'owner@test' } }); assert.match(await pinned.text(), /A clarified and testable design/);
  await f.op('start', { expectedHash: read.hash }); read = await f.read();
  assert.equal(read.entry.hash, original.hash); assert.equal(read.sessions[0].workingCopy.hash, reviewedHash); assert.equal(read.sessions.length, 2);
});

test('legacy sessions acquire an isolated working version without altering prior protocol or signatures', async t => {
  const f = await fixture(t); await f.startReview({maxRounds:1});
  const legacy = f.instance.reviews.load(f.note.id); delete legacy.sessions[0].workingCopy;
  f.instance.reviews.save(f.note.id, legacy);
  const a = await f.join('reviewer'), b = await f.join('proposer');
  let claim = await f.claim(a.participantToken); await f.sign(a.participantToken, claim.generation, 'C1: Add supporting evidence.');
  const before = await f.read(); claim = await f.claim(b.participantToken);
  const edited = await f.op('edit', { ...await f.context(b.participantToken), generation:claim.generation, entryExpectedHash:before.entry.hash, operation:'append', text:'Legacy review clarification.' }); assert.equal(edited.http,200,edited.error);
  const after = await f.read(); assert.ok(after.entry.isReviewCopy); assert.equal(after.protocolHash,before.protocolHash); assert.equal(after.messages[0].hash,before.messages[0].hash); assert.equal(after.events.at(-1).type,'working_copy_created');
  assert.equal((await f.request(`/api/notes/${f.note.id}`)).raw,f.note.raw);
  const tampered = f.instance.reviews.load(f.note.id); tampered.sessions[0].workingCopy.raw += 'tamper'; assert.throws(()=>decodeReview(encodeReview(tampered),f.note.id));
});
