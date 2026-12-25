import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {startNotebook} from '../app/server/index.mjs';
import {atomicWrite,digest} from '../app/server/storage.mjs';
import {decodeReview} from '../app/server/reviews.mjs';
import {validateVersionImport} from '../app/server/versions.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {HocuspocusProvider} from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';

async function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'notebook-review-versions-'));let now=Date.now(),app,base;
 atomicWrite(path.join(root,'config/access.json'),JSON.stringify({owner:'owner@test',members:{'reader@test':{role:'reader',projects:['general']},'editor@test':{role:'editor',projects:['general']}}}));
 const start=async()=>{app=await startNotebook({root,port:0,reviewNow:()=>now,reviewIdleMs:1000});base=`http://127.0.0.1:${app.port}`;app.origins.add(base);};await start();
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const req=async(url,data,login='owner@test')=>{const r=await fetch(base+url,{method:data===undefined?'GET':'POST',headers:{'Tailscale-User-Login':login,'Content-Type':'application/json'},...(data===undefined?{}:{body:JSON.stringify(data)})});return {...await r.json(),http:r.status};};
 const note=await req('/api/notes',{title:'Versioned fixture',project:'general',type:'idea',body:'## Result\n\nOriginal body.'});assert.equal(note.http,201,note.error);
 const read=token=>req(`/api/notes/${note.id}/review/read`,token?{participantToken:token}:{});
 const op=(action,data={})=>req(`/api/notes/${note.id}/review/${action}`,{...data,requestId:data.requestId||randomUUID()});
 const ctx=async token=>{const r=await read(token);assert.equal(r.http,200,r.error);return {participantToken:token,expectedHash:r.hash,contextToken:r.contextToken,protocolHash:r.protocolHash};};
 const join=async role=>op('join',{role,name:role,capabilities:{wait:true},expectedHash:(await read()).hash});
 const startReview=async()=>{assert.equal((await op('start',{settings:{maxRounds:1}})).http,200);const a=await join('reviewer'),b=await join('proposer');return {a:a.participantToken,b:b.participantToken};};
 const claim=async token=>op('claim',await ctx(token));
 const sign=async(token,generation,text='A complete response.')=>op('sign',{...await ctx(token),generation,text});
 return {root,note,req,read,op,ctx,claim,sign,startReview,get app(){return app;},get base(){return base;},advance(ms){now+=ms;},async restart(){await app.close();await start();}};
}

test('saved entry/review versions are immutable, survive restart and move, compare, and restore as a new saved version',async t=>{
 const f=await fixture(t),id=f.note.id;
 let versions=await f.req(`/api/notes/${id}/versions`);assert.equal(versions.items.length,1);const original=versions.items[0];assert.match(original.label,/linux-v1/);
 const edited=await f.req(`/api/notes/${id}/edit`,{operation:'append',expectedHash:f.note.hash,text:'Additional finding.'});assert.equal(edited.http,200,edited.error);
 versions=await f.req(`/api/notes/${id}/versions`);assert.equal(versions.items.length,2);assert.equal(versions.items[0].parent,original.id);
 const restored=await f.req(`/api/notes/${id}/versions/${original.id}/restore`,{expectedHash:edited.hash});assert.equal(restored.hash,f.note.hash);
 versions=await f.req(`/api/notes/${id}/versions`);assert.equal(versions.items.length,3);assert.notEqual(versions.items[0].id,original.id);assert.equal(versions.items[0].source,'version-restore');
 assert.equal((await f.req(`/api/notes/${id}/versions/${original.id}`)).raw,f.note.raw);
 await f.startReview();const review=await f.read();await f.op('control',{action:'cancel',expectedHash:review.hash});
 const history=await f.req(`/api/notes/${id}/versions?kind=review`);assert.ok(history.items.length>=2);const past=await f.req(`/api/notes/${id}/versions/${history.items[0].id}?kind=review`);assert.equal(decodeReview(past.raw,id).entry_id,id);
 const moved=await f.req(`/api/notes/${id}/move`,{expectedHash:restored.hash,project:'inbox',requestId:randomUUID()});assert.equal(moved.http,200,moved.error);
 assert.equal((await f.req(`/api/notes/${id}/versions/${original.id}`)).raw,f.note.raw);
 await f.restart();assert.equal((await f.req(`/api/notes/${id}/versions/${original.id}`)).id,original.id);
});

test('strict review blocks ordinary owner/editor writes, file leases, restore, move and deletion, even when actors fill both roles',async t=>{
 const f=await fixture(t),id=f.note.id,{a,b}=await f.startReview();
 for(const login of ['owner@test','editor@test'])assert.equal((await f.req(`/api/notes/${id}/edit`,{operation:'append',expectedHash:f.note.hash,text:'Forbidden',ownerOverride:true},login)).http,423);
 for(const action of ['file-edit','restore','move'])assert.equal((await f.req(`/api/notes/${id}/${action}`,{expectedHash:f.note.hash,project:'inbox',requestId:randomUUID()})).http,423);
 const preview=await f.req(`/api/notes/${id}/deletion`);assert.equal((await f.req(`/api/notes/${id}/delete`,{confirmed:true,expectedRevision:preview.revision})).http,423);
 let c=await f.claim(a);await f.sign(a,c.generation);c=await f.claim(b);
 const current=await f.read(b);const edit=await f.op('edit',{...await f.ctx(b),generation:c.generation,entryExpectedHash:current.entry.hash,operation:'append',text:'Permitted proposer change.'});assert.equal(edit.http,200,edit.error);
 assert.match((await f.read(b)).entry.raw,/Permitted proposer/);assert.equal((await f.req(`/api/notes/${id}`)).raw,f.note.raw);assert.ok(!(await f.req(`/api/notes/${id}`)).raw.includes('Forbidden'));
});

test('owner corrections record immutable intent/result, pause, retain signatures and reject non-owner or stale overrides',async t=>{
 const f=await fixture(t),id=f.note.id,{a}=await f.startReview();let c=await f.claim(a);await f.sign(a,c.generation,'Original signed concern.');
 const before=await f.read(),entry=await f.req(`/api/notes/${id}`),input={expectedHash:before.hash,entryExpectedHash:entry.hash,reason:'Correct an assumption',text:entry.raw+'\nOwner correction.\n',requestId:randomUUID()};
 assert.equal((await f.req(`/api/notes/${id}/review/override`,input,'editor@test')).http,403);
 assert.equal((await f.op('override',{...input,entryExpectedHash:'0'.repeat(64),requestId:randomUUID()})).http,409);
 const saved=await f.op('override',input);assert.equal(saved.http,200,saved.error);const after=await f.read();assert.equal(after.turn.status,'paused');assert.equal(after.messages[0].hash,before.messages[0].hash);assert.equal(after.events[0].type,'override_intent');assert.equal(after.events[1].type,'override_committed');assert.equal(after.events[1].details.beforeHash,entry.hash);assert.equal(after.events[1].details.afterHash,saved.hash);
 assert.equal(decodeReview(after.raw,id).sessions[0].events.length,2);await f.restart();assert.equal((await f.read()).events.length,2);
});

test('watchdog records idle/expired/restarted claims and the same authenticated participant reconciles without skipping a turn',async t=>{
 const f=await fixture(t),{a,b}=await f.startReview();f.advance(2000);f.app.reviews.tick();let current=await f.read();assert.equal(current.turn.status,'needs_attention');assert.equal(current.attention.reason,'participant_idle');
 const waiting=await f.op('wait',{participantToken:b,cursor:current.cursor,timeoutMs:0});assert.equal(waiting.status,'needs_attention');assert.equal((await f.read(b)).turn.status,'needs_attention');
 let recovered=await f.read(a);assert.equal(recovered.turn.status,'ready');assert.ok(recovered.events.some(e=>e.type==='participant_reconnected'));
 let c=await f.claim(a);await f.op('draft',{...await f.ctx(a),generation:c.generation,text:'Durable unsigned draft.'});
 await f.restart();current=await f.read();assert.equal(current.attention.reason,'server_restart');
 recovered=await f.read(a);assert.equal(recovered.drafts.reviewer.text,'Durable unsigned draft.');assert.equal((await f.sign(a,c.generation)).http,409);let newClaim=await f.claim(a);assert.notEqual(newClaim.generation,c.generation);
 f.advance(16*60000);f.app.reviews.tick();assert.equal((await f.read()).attention.reason,'claim_expired');await f.read(a);assert.equal((await f.sign(a,newClaim.generation)).http,409);newClaim=await f.claim(a);assert.equal((await f.sign(a,newClaim.generation)).http,200);assert.equal((await f.read()).turn.role,'proposer');
});

test('retention prunes unreferenced versions, never drops signed evidence, and stops before overwriting when protected budget is exhausted',async t=>{
 const f=await fixture(t),id=f.note.id;let policy=f.app.versions.policy();f.app.versions.savePolicy({expectedHash:policy.hash,max_unreferenced:2,max_bytes:1048576});
 const {a}=await f.startReview();let c=await f.claim(a);await f.sign(a,c.generation);let r=await f.read();const protectedEntry=r.messages[0].entryHash,protectedReview=f.app.versions.records('review',id).find(v=>v.protected&&v.source==='review-sign');
 await f.op('control',{action:'cancel',expectedHash:r.hash});
 let entry=await f.req(`/api/notes/${id}`);for(let i=0;i<6;i++){entry=await f.req(`/api/notes/${id}/edit`,{operation:'append',expectedHash:entry.hash,text:'Version '+i});assert.equal(entry.http,200,entry.error);}
 const records=f.app.versions.records('entry',id);assert.ok(records.length<=3);assert.ok(records.some(v=>v.hash===protectedEntry));assert.ok(f.app.versions.read('review',id,protectedReview.id));
 const bytes=fs.readFileSync(path.join(f.root,'.state/review-history',id,protectedEntry+'.md'));assert.equal(digest(bytes),protectedEntry);
 const dir=path.join(f.root,'.state/review-history',id);atomicWrite(path.join(dir,'a'.repeat(64)+'.md'),'x'.repeat(1048576));
 const attempted=await f.req(`/api/notes/${id}/edit`,{operation:'append',expectedHash:entry.hash,text:'Must not commit.'});assert.equal(attempted.http,507,attempted.error);assert.equal((await f.req(`/api/notes/${id}`)).hash,entry.hash);assert.equal(fs.readFileSync(path.join(dir,protectedEntry+'.md')).length,bytes.length);
});

test('version API/MCP readers cannot expose private review or draft versions and imported snapshots validate identity/hash',async t=>{
 const f=await fixture(t),id=f.note.id;await f.req(`/api/notes/${id}/edit`,{operation:'metadata',expectedHash:f.note.hash,metadata:{status:'published'}});await f.startReview();
 const list=await f.req(`/api/notes/${id}/versions`,undefined,'reader@test');assert.ok(list.items.length);assert.equal((await f.req(`/api/notes/${id}/versions?kind=review`,undefined,'reader@test')).http,403);
 const client=new Client({name:'version-reader',version:'1'});await client.connect(new StreamableHTTPClientTransport(new URL(f.base+'/mcp'),{requestInit:{headers:{'Tailscale-User-Login':'owner@test'}}}));t.after(()=>client.close());
 const result=await client.callTool({name:'notebook_history',arguments:{id,kind:'review'}});assert.ok(!result.isError);const data=result.structuredContent||JSON.parse(result.content[0].text);assert.ok(data.items.length);
 const read=await client.callTool({name:'notebook_read_revision',arguments:{id,kind:'review',key:data.items[0].key}});assert.ok(!read.isError);
 const v=f.app.versions.records('entry',id)[0],snapshot=f.app.versions.blob('entry',id,v.hash);assert.doesNotThrow(()=>validateVersionImport(`state/versions/entry/${id}/snapshots/${v.hash}.md`,Buffer.from(snapshot)));
 assert.throws(()=>validateVersionImport(`state/versions/entry/${id}/snapshots/${'0'.repeat(64)}.md`,Buffer.from(snapshot)));
 const recordPath=path.join(f.root,'.state/versions/entry',id,'records',v.id+'.md');assert.doesNotThrow(()=>validateVersionImport(`state/versions/entry/${id}/records/${v.id}.md`,fs.readFileSync(recordPath)));
});

test('a previously connected browser cannot save into a review-locked entry',async t=>{
 const f=await fixture(t),id=f.note.id;let synced=false;const doc=new Y.Doc();
 const provider=new HocuspocusProvider({url:f.base.replace('http','ws')+'/collaboration',name:f.note.documentName,document:doc,token:'fixture',WebSocketPolyfill:class extends WebSocket{constructor(url,...args){super(url,{headers:{'Tailscale-User-Login':'owner@test'}});}},onSynced:()=>{synced=true;}});
 t.after(()=>{provider.destroy();doc.destroy();});for(let i=0;i<100&&!synced;i++)await delay(20);assert.ok(synced);
 await f.startReview();doc.getText('markdown').insert(doc.getText('markdown').length,'Forbidden browser edit.');await delay(200);
 assert.equal((await f.req(`/api/notes/${id}`)).hash,f.note.hash);
});

test('updating default rules preserves signed session protocols and applies only to later sessions',async t=>{
 const f=await fixture(t),id=f.note.id,{a,b}=await f.startReview();let c=await f.claim(a);await f.sign(a,c.generation);const before=await f.read();
 assert.equal(before.experimentLogs.project, f.note.project);
 assert.equal(before.experimentLogs.url, `/#/project/${f.note.project}/journal`);
 assert.match(before.experimentLogs.guidance,/Both reviewer and proposer.+notebook_journal_read/);
 const rules=await f.req('/api/review-protocol');assert.match(rules.text,/Version 6/);
 assert.match(rules.text,/Both reviewer and proposer can consult the project Experiment Journal/);
 assert.match(rules.text,/Reply in the assigning chat[\s\S]+Reviewer: List your major suggestions[\s\S]+Proposer: Explain what you actually changed/);
 assert.equal((await f.req('/api/review-protocol',{expectedHash:rules.hash,text:rules.text+'\nFuture rule clarification.\n'})).http,200);
 const active=await f.read();assert.equal(active.protocolHash,before.protocolHash);assert.equal(active.protocol,before.protocol);assert.equal(active.messages[0].hash,before.messages[0].hash);
 await f.op('control',{action:'cancel',expectedHash:active.hash});const ended=await f.read();await f.op('start',{expectedHash:ended.hash});const next=await f.read();assert.notEqual(next.protocolHash,before.protocolHash);assert.equal(next.sessions[0].messages[0].hash,before.messages[0].hash);
});

test('out-of-band file changes during review are preserved in recovery instead of becoming the reviewed entry',async t=>{
 const f=await fixture(t),id=f.note.id;await f.startReview();const file=path.join(f.root,'content',f.note.relativePath);
 await delay(450);fs.writeFileSync(file,f.note.raw+'\nUnscoped file edit.\n');
 for(let i=0;i<80&&fs.readFileSync(file,'utf8')!==f.note.raw;i++)await delay(25);
 assert.equal(fs.readFileSync(file,'utf8'),f.note.raw);const recovery=fs.readdirSync(path.join(f.root,'.state/recovery',id));assert.ok(recovery.some(n=>n.includes('review-rejected-disk')));
});

test('baseline reads do not manufacture new versions when an imported host clock is ahead',async t=>{
 const f=await fixture(t),id=f.note.id,versions=f.app.versions;
 versions.capture('entry',id,f.note.raw+'\nFuture-clock branch.\n',{source:'replica',at:'2099-01-01T00:00:00.000Z'});
 const count=versions.records('entry',id).length;
 for(let i=0;i<4;i++)await f.req(`/api/notes/${id}/versions`);
 assert.equal(versions.records('entry',id).length,count);
 const saved=await f.req(`/api/notes/${id}/edit`,{operation:'append',expectedHash:f.note.hash,text:'Actual current edit.'});assert.equal(saved.http,200,saved.error);
 const after=versions.records('entry',id).length;for(let i=0;i<4;i++)await f.req(`/api/notes/${id}/versions`);assert.equal(versions.records('entry',id).length,after);
});

test('continuous local wait reconnects after a real transport failure and returns only the signed ready signal',async t=>{
 const f=await fixture(t),{a,b}=await f.startReview(),held=await f.claim(a),current=await f.read();const clock=setInterval(()=>f.advance(20),20);t.after(()=>clearInterval(clock));const http=await import('node:http');let waits=0;const trace=[];
 const proxy=http.createServer(async(req,res)=>{try{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);trace.push({method:body.method,tool:body.params?.name});if(body.method==='tools/call'&&body.params.name==='notebook_review_wait'&&++waits===1){res.writeHead(503);res.end('Temporary transport failure');return;}const response=await fetch(f.base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+f.app.localKey},body:raw});res.writeHead(response.status,{'Content-Type':'application/json'});const responseText=await response.text();if(response.status!==200)trace.push({http:response.status});else{try{const d=JSON.parse(responseText);if(d.result?.isError)trace.push({error:d.result.content?.[0]?.text});}catch{}}res.end(responseText);}catch{res.writeHead(500);res.end('{}');}});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>proxy.close(resolve)));
 const params=path.join(f.root,'private-wait.json');atomicWrite(params,JSON.stringify({participantToken:b,cursor:current.cursor,timeoutMs:30}));
 const {execFile}=await import('node:child_process');const result=new Promise((resolve,reject)=>execFile(process.execPath,[path.resolve('scripts/notebook.mjs'),'review',f.note.id,'--action','wait','--input-file',params,'--continuous'],{env:{...process.env,NOTEBOOK_URL:`http://127.0.0.1:${proxy.address().port}`,NOTEBOOK_TOKEN:f.app.localKey},timeout:15000},(error,stdout)=>error?reject(error):resolve(stdout)));
 result.catch(()=>{});
 for(let i=0;i<600&&waits<3;i++)await delay(10);assert.ok(waits>=3,'client must reconnect and repeat waiting: '+JSON.stringify(trace));await f.sign(a,held.generation);
 const signal=JSON.parse(await result);assert.equal(signal.status,'ready');assert.equal(signal.turn.role,'proposer');assert.equal(signal.participantId,(await f.read(b)).participants.proposer.id);
});


test('the owner can compare and publish a completed signed working version with its original snapshot', async t => {
  const f = await fixture(t), id = f.note.id;
  const { a, b } = await f.startReview();
  const initial = await f.read();
  const reviewUrl = `/api/notes/${id}/review/sessions/${initial.sessionId}`;
  const entryUrl = '/api/notes/' + id;
  const initialVersion = await f.req(reviewUrl + '/version');
  assert.equal(initialVersion.base, f.note.raw);
  assert.equal(initialVersion.baseHtml, initialVersion.html);
  assert.equal(initialVersion.canPublish, false);
  assert.equal((await f.req(reviewUrl + '/version', undefined, 'reader@test')).http, 404);

  let claim = await f.claim(a);
  await f.sign(a, claim.generation);
  claim = await f.claim(b);
  const context = await f.ctx(b);
  const edited = await f.op('edit', { ...context, generation: claim.generation, entryExpectedHash: initial.entry.hash,
    operation: 'section', section: 'Result', text: 'Reviewed body.' });
  assert.equal(edited.http, 200, edited.error);
  await f.sign(b, claim.generation);
  const early = { expectedEntryHash: initial.displayedEntry.hash, expectedWorkingHash: edited.hash, requestId: randomUUID() };
  assert.equal((await f.req(reviewUrl + '/publish', early)).http, 409);
  for (const participant of [a, b]) {
    claim = await f.claim(participant);
    const signed = await f.sign(participant, claim.generation);
    assert.equal(signed.http, 200, signed.error);
  }
  const complete = await f.read();
  const version = await f.req(reviewUrl + '/version');
  assert.equal(version.canPublish, true);
  assert.equal(version.base, f.note.raw);
  assert.match(version.html, /<h1>Versioned fixture<\/h1>/);
  assert.match(version.html, /Reviewed body/);
  assert.match(version.baseHtml, /Original body/);
  assert.doesNotMatch(version.baseHtml, /Reviewed body/);
  const write = { ...early, requestId: randomUUID() };
  assert.equal((await f.req(reviewUrl + '/publish', write, 'editor@test')).http, 403);
  assert.equal((await f.req(reviewUrl + '/publish', { ...write, expectedWorkingHash: 'a'.repeat(64) })).http, 409);
  const input = { ...write, requestId: randomUUID() };
  const published = await f.req(reviewUrl + '/publish', input);
  assert.equal(published.http, 200, published.error);
  const current = await f.req(entryUrl);
  assert.equal(current.hash, published.hash);
  assert.equal(current.status, 'published');
  assert.match(current.raw, /Reviewed body/);
  assert.equal(current.project, f.note.project);
  const after = await f.read();
  assert.equal(after.hash, complete.hash);
  assert.deepEqual(after.messages, complete.messages);
  assert.equal((await f.req(reviewUrl + '/version')).alreadyPublished, true);
  assert.equal((await f.req(reviewUrl + '/publish', input)).replayed, true);
  const history = (await f.req(entryUrl + '/versions')).items;
  assert.equal(history[0].source, 'review-publication');
  assert.equal(history[1].hash, f.note.hash);

  const ordinaryEdit = await f.req(entryUrl + '/edit', { operation: 'append', expectedHash: current.hash, text: 'Later independent edits.' });
  assert.equal(ordinaryEdit.http, 200, ordinaryEdit.error);
  const blocked = await f.req(reviewUrl + '/publish', { ...input, expectedEntryHash: ordinaryEdit.hash, requestId: randomUUID() });
  assert.equal(blocked.http, 409);
  assert.match((await f.req(entryUrl)).raw, /Later independent edits/);
});

test('a signed working version can become the main draft and later be published', async t => {
  for (const alreadyCopied of [false, true]) {
    await t.test(alreadyCopied ? 'existing matching draft' : 'draft saved from review', async sub => {
      const f = await fixture(sub), id = f.note.id;
      const { a, b } = await f.startReview();
      const initial = await f.read();
      const entryUrl = '/api/notes/' + id;
      const url = entryUrl + '/review/sessions/' + initial.sessionId;
      let claim = await f.claim(a);
      await f.sign(a, claim.generation);
      claim = await f.claim(b);
      const edited = await f.op('edit', {
        ...await f.ctx(b), generation: claim.generation, entryExpectedHash: initial.entry.hash,
        operation: 'section', section: 'Result', text: 'Reviewed draft.',
      });
      assert.equal(edited.http, 200, edited.error);
      const apply = (action, expectedEntryHash = f.note.hash, login, requestId = randomUUID()) =>
        f.req(url + '/' + action, { expectedEntryHash, expectedWorkingHash: edited.hash, requestId }, login);
      assert.equal((await apply('draft')).http, 409);
      await f.sign(b, claim.generation);
      for (const participant of [a, b]) {
        claim = await f.claim(participant);
        const signed = await f.sign(participant, claim.generation);
        assert.equal(signed.http, 200, signed.error);
      }
      const review = await f.read();
      assert.equal((await f.req(url + '/version')).canDraft, true);
      assert.equal((await apply('draft', f.note.hash, 'editor@test')).http, 403);

      if (alreadyCopied) {
        const saved = await f.req(entryUrl + '/edit', { operation: 'replace', expectedHash: f.note.hash, text: edited.raw });
        assert.equal(saved.http, 200, saved.error);
      } else {
        const requestId = randomUUID();
        const saved = await apply('draft', f.note.hash, undefined, requestId);
        assert.equal(saved.http, 200, saved.error);
        assert.equal(saved.hash, edited.hash);
        assert.equal((await apply('draft', f.note.hash, undefined, requestId)).replayed, true);
      }
      const version = await f.req(url + '/version');
      assert.equal(version.alreadyDraft, true);
      assert.equal(version.canDraft, false);
      assert.equal(version.canPublish, true);
      const draft = await f.req(entryUrl);
      assert.equal(draft.status, 'draft');
      assert.equal(draft.raw, edited.raw);
      assert.equal((await apply('publish')).http, 409, 'stale original hash must not publish');
      const publication = await apply('publish', draft.hash);
      assert.equal(publication.http, 200, publication.error);
      const published = await f.req(entryUrl);
      assert.equal(published.status, 'published');
      assert.match(published.raw, /Reviewed draft/);
      assert.equal((await apply('draft', published.hash)).http, 409, 'published review must not be reverted by an old draft action');
      const history = (await f.req(entryUrl + '/versions')).items;
      assert.equal(history[0].source, 'review-publication');
      assert.equal(history[1].source, alreadyCopied ? 'api' : 'review-draft');
      assert.equal(history[2].hash, f.note.hash);
      assert.equal((await f.read()).hash, review.hash);
    });
  }
});
