import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {startNotebook} from '../app/server/index.mjs';
import {NotebookStore,atomicWrite,digest} from '../app/server/storage.mjs';
import {Replica} from '../app/server/replica.mjs';
import matter from '../app/server/markdown.mjs';
import {hostIdentity} from '../app/server/host-identity.mjs';
import {syncSummary} from '../app/sync-status.mjs';

const owner='three-host@test',hosts=['linux','mac','white'];
const policy=(boundary=10)=>matter.stringify('# Entry-number allocation\n\nThree disjoint lanes above the migration boundary.\n',{type:'entry_code_allocation_policy',version:2,boundary,lanes:{linux:1,mac:2,white:0}});
export async function mesh(t, syncSchedule){
 const roots=hosts.map(()=>fs.mkdtempSync(path.join(os.tmpdir(),'notebook-mesh-'))),ids=hosts.map(()=>randomUUID());
 const edges=new Map();for(let i=0;i<3;i++)for(let j=i+1;j<3;j++)edges.set(`${i}-${j}`,randomUUID()+randomUUID());
 const cfg=hosts.map((host,i)=>({enabled:true,protocol:2,host,name:host,nodeId:ids[i],syncSchedule,peers:hosts.flatMap((h,j)=>i===j?[]:[{host:h,nodeId:ids[j],name:h,url:'http://127.0.0.1:1',key:edges.get([i,j].sort().join('-'))}])}));
 const apps=[],offline=new Set();
 const fetcher=(url,opt={})=>{const i=apps.findIndex(a=>a&&new URL(url).port===String(a.port));if(offline.has(i))throw new Error('Fixture peer offline.');return fetch(url,{...opt,headers:{...opt.headers,'Tailscale-User-Login':owner}});};
 for(const root of roots)atomicWrite(path.join(root,'config/access.json'),JSON.stringify({owner}));
 new NotebookStore(roots[0]);atomicWrite(path.join(roots[0],'content/_entry-codes/allocation-policy.md'),policy());
 const start=i=>startNotebook({root:roots[i],port:0,hostConfig:{id:hosts[i],reviewAuthority:'linux'},replicaConfig:cfg[i],replicaFetch:fetcher,replicaManual:true});
 const urls=()=>{for(let i=0;i<3;i++)for(const p of cfg[i].peers){const j=hosts.indexOf(p.host);if(apps[j])p.url=`http://127.0.0.1:${apps[j].port}`;}};
 apps[0]=await start(0);apps[0].origins.add(`http://127.0.0.1:${apps[0].port}`);urls();
 for(const i of [1,2]){await new Replica({root:roots[i],config:cfg[i],fetcher}).bootstrap(cfg[i].peers.find(p=>p.host==='linux'));apps[i]=await start(i);apps[i].origins.add(`http://127.0.0.1:${apps[i].port}`);urls();}
 t.after(async()=>{for(const a of apps)if(a)await a.close();for(const r of roots)fs.rmSync(r,{recursive:true,force:true});});
 const req=async(i,route,body,headers={})=>{const res=await fetch(`http://127.0.0.1:${apps[i].port}/api/${route}`,{method:body===undefined?'GET':'POST',headers:{'Tailscale-User-Login':owner,'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});return {...await res.json(),http:res.status};};
 const sync=async()=>{for(let pass=0;pass<2;pass++)for(let i=0;i<3;i++)if(!offline.has(i))await apps[i].replica.run();};
 const edit=async(i,id,text)=>{const n=await req(i,'notes/'+id);const saved=await req(i,'notes/'+id+'/edit',{operation:'replace',text,expectedHash:n.hash});assert.equal(saved.http,200,saved.error);return saved;};
 return {roots,ids,cfg,apps,offline,req,sync,edit,fetcher};
}

test('Mac coordinates the hourly upstream exchange and the White exchange thirty minutes after completion', async t => {
  const f = await mesh(t, 'staggered');
  const [linux, mac, white] = f.apps.map(app => app.replica);
  let now = Date.now();
  const min = 60_000;
  for (const replica of [linux, mac, white]) replica.now = () => now;
  const upstream = mac.peers().find(peer => peer.host === 'linux');
  const downstream = mac.peers().find(peer => peer.host === 'white');
  const fetcher = mac.fetcher;
  mac.fetcher = async (url, options) => {
    const response = await fetcher(url, options);
    if (url.startsWith(upstream.url + '/api/replica/run/') && (await response.clone().json()).status === 'completed') now += 2 * min;
    return response;
  };

  const note = await f.req(0, 'notes', { title: 'Staggered exchange', body: 'Private note.' });
  await linux.tick();
  await white.tick();
  assert.equal((await f.req(1, 'notes/' + note.id)).http, 404);
  await mac.tick();
  assert.equal((await f.req(1, 'notes/' + note.id)).http, 200);
  const completed = Date.parse(mac.peerState(upstream).lastSuccess);
  assert.equal(completed, now);
  assert.deepEqual(linux.status().peers.map(peer => peer.host), ['mac']);
  assert.deepEqual(white.status().peers.map(peer => peer.host), ['mac']);

  now = completed + 30 * min - 1;
  await mac.tick();
  assert.equal((await f.req(2, 'notes/' + note.id)).http, 404);
  now++;
  f.offline.add(2);
  await assert.rejects(mac.tick(), /offline/);
  assert.equal(Date.parse(mac.peerState(downstream).lastAttempt), now);
  f.offline.delete(2);
  now += min - 1;
  await mac.tick();
  assert.equal((await f.req(2, 'notes/' + note.id)).http, 404);
  now++;
  await mac.tick();
  assert.equal((await f.req(2, 'notes/' + note.id)).raw, (await f.req(0, 'notes/' + note.id)).raw);
  assert.equal(syncSummary(mac.status()).state, 'ready');

  now = completed + 60 * min - 1;
  await mac.tick();
  assert.equal(Date.parse(mac.peerState(upstream).lastSuccess), completed);
  now++;
  await mac.tick();
  assert.equal(Date.parse(mac.peerState(upstream).lastSuccess), completed + 62 * min);
});

test('Primary and White exchange automatically after Mac misses its sync window and resume the normal schedule after recovery', async t => {
  const f = await mesh(t, 'staggered');
  const [linux, mac, white] = f.apps.map(app => app.replica);
  let now = Date.now();
  const minute = 60_000;
  for (const replica of [linux, mac, white]) replica.now = () => now;
  await mac.tick();
  const upstream = mac.peers().find(peer => peer.host === 'linux');
  const downstream = mac.peers().find(peer => peer.host === 'white');
  const direct = linux.peers().find(peer => peer.host === 'white');
  now += 30 * minute;
  await mac.tick();

  f.offline.add(1);
  const left = await f.req(0, 'notes', { title: 'Primary during Mac outage', body: 'Left update.' });
  const right = await f.req(2, 'notes', { title: 'White during Mac outage', body: 'Right update.' });
  now += 60 * minute - 1;
  await linux.tick();
  assert.equal((await f.req(2, 'notes/' + left.id)).http, 404);
  now++;
  await white.tick();
  assert.equal((await f.req(0, 'notes/' + right.id)).http, 404);
  await linux.tick();
  assert.equal((await f.req(2, 'notes/' + left.id)).raw, left.raw);
  assert.equal((await f.req(0, 'notes/' + right.id)).raw, right.raw);
  assert.equal(Date.parse(linux.peerState(direct).lastSuccess), now);
  assert.equal(syncSummary(linux.status()).state, 'partial');
  assert.deepEqual(linux.status().peers.map(peer => peer.host), ['mac', 'white']);
  await linux.tick();
  assert.equal(Date.parse(linux.peerState(direct).lastAttempt), now);

  f.offline.clear();
  now += minute;
  await mac.run({ peerNodeId: upstream.nodeId });
  assert.equal((await f.req(1, 'notes/' + right.id)).raw, right.raw);
  assert.deepEqual(linux.status().peers.map(peer => peer.host), ['mac']);
  now += 30 * minute;
  await mac.tick();
  assert.equal(Date.parse(mac.peerState(downstream).lastSuccess), now);
  assert.equal(syncSummary(mac.status()).state, 'ready');
});

test('three writers reserve distinct numbers above the common boundary and preserve old codes and White version provenance',async t=>{
 const f=await mesh(t),old=f.apps[0].store.notes().find(n=>n.id==='welcome').entry_code;
 const notes=await Promise.all(hosts.map((h,i)=>f.req(i,'notes',{title:'Disconnected '+h,type:'experiment',project:'general'})));
 assert.equal(new Set(notes.map(n=>n.entryCode)).size,3);
 for(let i=0;i<3;i++){const number=Number(notes[i].entryCode.split('_').at(-1));assert.ok(number>10);assert.equal(number%3,[1,2,0][i]);}
 await f.sync();
 for(let i=0;i<3;i++)for(const n of notes)assert.equal((await f.req(i,'notes/'+n.id)).entryCode,n.entryCode);
 assert.equal(f.apps[0].store.get('welcome').entry_code,old);
 const v=await f.req(0,`notes/${notes[2].id}/versions`);assert.ok(v.items.some(v=>v.host==='white'&&v.label.startsWith('white-v')));
 for(const app of f.apps)assert.equal(app.replica.status().conflicts.length,0);
});

test('Mac and White exchange directly with Linux offline, with truthful partial sync status and later transitive recovery',async t=>{
 const f=await mesh(t);f.offline.add(0);
 const n=await f.req(2,'notes',{title:'White during outage',type:'idea',project:'general',body:'Direct pair evidence.'});
 await f.apps[1].replica.run();
 assert.equal((await f.req(1,'notes/'+n.id)).raw,n.raw);
 const status=f.apps[1].replica.status();assert.equal(status.peers.length,2);assert.ok(status.peers.find(p=>p.host==='linux').error);assert.ok(status.peers.find(p=>p.host==='white').lastSuccess);assert.equal(syncSummary(status).state,'partial');
 await f.edit(1,n.id,n.raw+'\nMac response.\n');await f.apps[2].replica.run();assert.match((await f.req(2,'notes/'+n.id)).raw,/Mac response/);
 f.offline.clear();await f.sync();assert.match((await f.req(0,'notes/'+n.id)).raw,/Mac response/);assert.equal(f.apps[0].replica.status().conflicts.length,0);
});

test('three divergent edits retain separate conflict candidates and sequential resolution cannot discard the third version',async t=>{
 const f=await mesh(t),n=await f.req(0,'notes',{title:'Three candidates',body:'Original evidence.'});await f.sync();
 for(let i=0;i<3;i++)await f.edit(i,n.id,n.raw.replace('Original evidence.',hosts[i]+' evidence.'));
 await f.apps[0].replica.run();
 let conflicts=f.apps[0].replica.status().conflicts.filter(c=>c.path.endsWith(n.relativePath));assert.equal(conflicts.length,2);assert.equal(new Set(conflicts.map(c=>c.peerId)).size,2);
 let first=await f.req(0,'sync/conflicts/'+conflicts[0].id);assert.equal((await f.req(0,'sync/conflicts/'+first.id+'/resolve',{expectedHead:first.expectedHead,version:'peer'})).http,200);
 conflicts=f.apps[0].replica.status().conflicts.filter(c=>c.path.endsWith(n.relativePath));assert.equal(conflicts.length,1);
 const next=await f.req(0,'sync/conflicts/'+conflicts[0].id);assert.equal((await f.req(0,'sync/conflicts/'+next.id+'/resolve',{expectedHead:next.expectedHead,version:'text',text:n.raw.replace('Original evidence.','Combined preserved assessment.')})).http,200);
 await f.sync();for(let i=0;i<3;i++)assert.match((await f.req(i,'notes/'+n.id)).raw,/Combined preserved assessment/);
 for(const app of f.apps)assert.equal(app.replica.status().conflicts.length,0);
});

test('peer authentication is edge-specific and rejects incompatible identity, old protocol and allocation policy',async t=>{
 const f=await mesh(t),a=f.apps[0].replica,p=f.cfg[0].peers[0],m=f.apps[1].replica.capture();
 for(const changed of [{...m,nodeId:randomUUID()},{...m,protocol:1},{...m,allocationPolicy:'0'.repeat(64)},{...m,host:'white'}])await assert.rejects(a.reconcile(changed,p),/incompatible/);
 const wrong=await f.req(0,'replica/manifest',undefined,{'x-notebook-node':f.ids[1],'x-notebook-sync-key':f.cfg[0].peers.find(p=>p.host==='white').key});assert.equal(wrong.http,403);
 const good=await f.req(0,'replica/manifest',undefined,{'x-notebook-node':f.ids[1],'x-notebook-sync-key':p.key});assert.equal(good.http,200);assert.equal(good.protocol,2);
 assert.equal(JSON.stringify(a.status()).includes(p.key),false);
});

test('three concurrent coordinators finish without reciprocal deadlock and repeated exchanges do not duplicate activity',async t=>{
 const f=await mesh(t);const task=await f.req(2,'todos',{requestId:randomUUID(),title:'Complete once',deadline:'2026-12-31',project:'general'});
 await f.req(2,'todos/'+task.id,{requestId:randomUUID(),expectedHash:task.hash,completed:true});
 await Promise.all(f.apps.map(a=>a.replica.run()));await f.sync();
 const before=await f.req(0,'dashboard/activity?year=2026');await f.sync();const after=await f.req(0,'dashboard/activity?year=2026');assert.deepEqual(before,after);assert.equal(after.todoTotal,1);
});

test('White cannot sign reviews; maintenance blocks API and MCP writes while reads stay available',async t=>{
 const f=await mesh(t),n=await f.req(0,'notes',{title:'Review authority',type:'idea'});await f.sync();
 assert.equal((await f.req(2,`notes/${n.id}/review/start`,{requestId:randomUUID()})).http,423);
 atomicWrite(path.join(f.roots[2],'config/write-pause.json'),'{}');
 assert.equal((await f.req(2,'notes/'+n.id)).http,200);
 assert.equal((await f.req(2,'notes',{title:'Blocked'})).http,423);
 const resp=await fetch(`http://127.0.0.1:${f.apps[2].port}/mcp`,{method:'POST',headers:{Authorization:'Bearer '+f.apps[2].assistantKey,'Content-Type':'application/json',Accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'notebook_create',arguments:{title:'Blocked MCP',requestId:randomUUID()}}})});
 const data=await resp.json();assert.equal(data.result?.isError,true,JSON.stringify(data));assert.match(JSON.stringify(data),/paused for maintenance/);
});

test('unknown host configuration fails closed before service startup',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'unknown-host-'));
 try{atomicWrite(path.join(root,'config/host.json'),JSON.stringify({id:'another-linux',reviewAuthority:'linux'}));assert.throws(()=>hostIdentity(root),/known host/);}finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('offline allocation migration checks the ledger, retains historic numbers and is idempotent',async t=>{
 const {allocationInventory,migrateOffline}=await import('../scripts/notebook-three-host-migrate.mjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'allocation-migration-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const store=new NotebookStore(root);store.create({title:'Old experiment',type:'experiment'});
 const inventory=allocationInventory(root),original=store.notes().map(n=>({id:n.id,raw:n.raw}));
 assert.throws(()=>migrateOffline({root,host:'linux',boundary:inventory.boundary,expectedLedger:inventory.digest}),/paused|Stop the service/);
 atomicWrite(path.join(root,'config/write-pause.json'),'{}');
 assert.throws(()=>migrateOffline({root,host:'linux',boundary:inventory.boundary,expectedLedger:'stale'}),/Ledger changed/);
 const result=migrateOffline({root,host:'linux',boundary:inventory.boundary,expectedLedger:inventory.digest});assert.equal(result.boundary,inventory.boundary);
 assert.deepEqual(migrateOffline({root,host:'linux',boundary:inventory.boundary,expectedLedger:inventory.digest}),result);
 const updated=new NotebookStore(root);for(const n of original)assert.equal(updated.get(n.id).raw,n.raw);
 const next=updated.create({title:'New experiment',type:'experiment'});const number=Number(next.entry_code.split('_').at(-1));assert.ok(number>inventory.boundary);assert.equal(number%3,1);
});

test('three-host moves, deletion, restoration, attachments and backup export preserve IDs and bytes',async t=>{
 const f=await mesh(t);let n=await f.req(2,'notes',{title:'White attachment',type:'experiment',body:'Exact body.'});
 const bytes=Buffer.from('Exact video fixture bytes.');const form=new FormData();form.append('file',new Blob([bytes],{type:'video/mp4'}),'sample.mp4');
 const response=await fetch(`http://127.0.0.1:${f.apps[2].port}/api/notes/${n.id}/attachments`,{method:'POST',headers:{'Tailscale-User-Login':owner},body:form});assert.equal(response.status,201);const attachment=await response.json();
 n=await f.req(2,'notes/'+n.id);n=await f.edit(2,n.id,n.raw+`\n[Video](${attachment.path})\n`);
 await f.sync();const destination=await f.req(1,'projects',{title:'Move destination'});let copy=await f.req(1,'notes/'+n.id);
 const moved=await f.req(1,`notes/${n.id}/move`,{requestId:randomUUID(),expectedHash:copy.hash,project:destination.slug,type:'idea'});assert.equal(moved.http,200,moved.error);await f.sync();
 for(let i=0;i<3;i++){copy=await f.req(i,'notes/'+n.id);assert.equal(copy.project,destination.slug);assert.equal(copy.entryCode,moved.entryCode);assert.deepEqual(fs.readFileSync(f.apps[i].store.attachment(n.id,attachment.path)),bytes);}
 const preview=await f.req(0,`notes/${n.id}/deletion`),deleted=await f.req(0,`notes/${n.id}/delete`,{confirmed:true,expectedRevision:preview.revision});assert.equal(deleted.http,200);await f.sync();
 for(let i=0;i<3;i++)assert.equal((await f.req(i,'notes/'+n.id)).http,404);
 assert.equal((await f.req(2,`trash/${deleted.item.id}/restore`,{})).http,200);await f.sync();
 for(let i=0;i<3;i++)assert.equal((await f.req(i,'notes/'+n.id)).entryCode,moved.entryCode);
 const snapshot=f.apps[2].replica.snapshot('manual'),folder=path.join(f.roots[2],'restore-proof');f.apps[2].replica.exportBackup(snapshot.id,folder);
 assert.equal(fs.existsSync(path.join(folder,'content/_entry-codes/allocation-policy.md')),true);assert.equal(fs.existsSync(path.join(folder,'.state/assistant.key')),false);
 copy=f.apps[2].store.get(n.id);assert.deepEqual(fs.readFileSync(path.resolve(folder,'content',path.dirname(path.relative(f.apps[2].store.content,copy.file)),attachment.path)),bytes);
});

test('a disconnected White edit cannot enter the Linux authority during a strict review',async t=>{
 const f=await mesh(t),n=await f.req(0,'notes',{title:'Review lock replication'});await f.sync();
 await f.edit(2,n.id,n.raw+'\nOffline White edit.\n');
 assert.equal((await f.req(0,`notes/${n.id}/review/start`,{requestId:randomUUID()})).http,200);
 await assert.rejects(f.apps[0].replica.run({peerNodeId:f.ids[2]}),/active review|locked/);
 assert.doesNotMatch((await f.req(0,'notes/'+n.id)).raw,/Offline White edit/);
});

test('signed conclusions and pinned history reach White without granting review authority or exporting capabilities',async t=>{
 const f=await mesh(t),n=await f.req(0,'notes',{title:'Three-host signed evidence',type:'idea'}),route=`notes/${n.id}/review`;
 const action=(kind,input={})=>f.req(0,route+'/'+kind,{...input,requestId:randomUUID()});
 assert.equal((await action('start',{settings:{maxRounds:1,reviewWords:100,rebuttalWords:100,reviewerConclusionWords:100,proposerConclusionWords:100}})).http,200);
 const participants={};
 for(const role of ['reviewer','proposer']){const d=await f.req(0,route);participants[role]=await action('join',{role,name:'Fixture '+role,provider:'test',capabilities:{wait:true},expectedHash:d.hash});assert.equal(participants[role].http,200);}
 for(let i=0;i<4;i++){
  const d=await f.req(0,route),context={participantToken:participants[d.turn.role].participantToken,expectedHash:d.hash,protocolHash:d.protocolHash,contextToken:d.contextToken};
  const claim=await action('claim',context);assert.equal(claim.http,200,claim.error);
  const saved=await action('sign',{...context,generation:claim.generation,text:'Fixture assessment '+i+'. Preserve the source evidence.'});assert.equal(saved.http,200,saved.error);
 }
 const signed=await f.req(0,route);assert.equal(signed.turn.status,'complete');assert.equal(signed.messages.length,4);await f.sync();
 for(let i=1;i<3;i++){const d=await f.req(i,route);assert.equal(d.hash,signed.hash);assert.equal(d.writable,false);assert.deepEqual(d.messages.map(m=>m.hash),signed.messages.map(m=>m.hash));assert.ok(fs.existsSync(path.join(f.roots[i],'.state/review-history',n.id,signed.messages[0].entryHash+'.md')));}
 const snap=f.apps[2].replica.snapshot('manual'),folder=path.join(f.roots[2],'signed-export');f.apps[2].replica.exportBackup(snap.id,folder);
 assert.equal(fs.existsSync(path.join(folder,'.state/review-signing.key')),false);
 const raw=fs.readFileSync(path.join(folder,'content',signed.relativePath),'utf8');for(const p of Object.values(participants))assert.ok(!raw.includes(p.participantToken));
});

test('working files stay on Linux while final Markdown, analysis, and video synchronize to both replicas', async t => {
  const f = await mesh(t);
  const title = 'Replica journal fixture: Seed 1';
  const reserve = await f.req(0, 'experiment-journal/reserve', { title, project: 'general', requestId: randomUUID() });
  assert.equal(reserve.http, 200, reserve.error);
  const launched = await f.req(0, 'experiment-journal/status', {
    title, runId: reserve.runId, requestId: randomUUID(), status: 'running', eventAt: '2026-11-12T12:01:02Z',
  });
  assert.equal(launched.http, 200, launched.error);
  atomicWrite(path.join(f.roots[0], reserve.livePath), `# ${title}\n\n1/4\n`);
  assert.equal((await f.req(0, 'experiment-journal/progress', { title, runId: reserve.runId })).progress, '1/4');
  await f.sync();
  for (const i of [1, 2]) {
    const list = await f.req(i, 'experiment-journal?project=general');
    assert.equal(list.items[0].title, title);
    assert.equal(list.items[0].progress, '1/4');
    assert.equal(list.items[0].progressFilePath, (process.env.NOTEBOOK_PRIMARY_ROOT || process.env.NOTEBOOK_ROOT || process.cwd()) + '/' + reserve.reportPath);
    assert.equal(list.items[0].analysisFilePath, null);
    assert.equal(list.authority, false);
    assert.equal(list.items[0].liveUrl, `http://127.0.0.1:${f.apps[0].port}/#/journal/report/general/${reserve.runId}/report?section=live`);
    assert.equal(fs.existsSync(path.join(f.roots[i], reserve.livePath)), false);
    assert.equal((await f.req(i, 'experiment-journal/comment', {
      title, comment: 'replica write', expectedComment: list.items[0].commentHash, requestId: randomUUID(),
    })).http, 409);
  }
  const final = `# ${title}\n\n4/4\n\n[Rollout video](attachments/rollout.mp4)\n\n[Plot](attachments/chart.htm)\n`;
  const video = Buffer.from('fixture-video-bytes');
  const plot = '<!doctype html><p>Archived interactive chart</p>';
  atomicWrite(path.join(f.roots[0], reserve.livePath), final);
  atomicWrite(path.join(f.roots[0], reserve.mediaPath, 'rollout.mp4'), video);
  atomicWrite(path.join(f.roots[0], reserve.mediaPath, 'chart.htm'), plot);
  const completed = await f.req(0, 'experiment-journal/status', {
    title, runId: reserve.runId, requestId: randomUUID(), status: 'completed', eventAt: '2026-11-12T12:05:02Z', finalReportHash: digest(final),
  });
  assert.equal(completed.http, 200, completed.error);
  assert.ok(completed.progressArchive?.revision);
  const analysis = `# ${title}\n\n## Main findings\n\nThe run completed.\n`;
  const attached = await f.req(0, 'experiment-journal/analysis', { title, markdown: analysis, expectedAnalysis: null, requestId: randomUUID() });
  assert.equal(attached.http, 200, attached.error);
  const corrected = await f.req(0, 'experiment-journal/analysis', {
    title, markdown: analysis.replace('The run completed.', 'The rollout completed.'), expectedAnalysis: attached.analysis, requestId: randomUUID(),
  });
  assert.equal(corrected.http, 200, corrected.error);
  const star = await f.req(0, 'experiment-journal/star', { title, starred: true, requestId: randomUUID() });
  assert.equal(star.starred, true);
  const comment = await f.req(0, 'experiment-journal/comment', { title, comment: 'Compare this archived run.',
    expectedComment: star.commentHash, requestId: randomUUID() });
  assert.equal(comment.reportArchive.revision, corrected.reportArchive.revision);
  await f.sync();
  f.offline.add(0);
  for (const i of [1, 2]) {
    const list = await f.req(i, 'experiment-journal?view=summary&project=general&status=completed');
    assert.equal(list.total, 1);
    const row = list.items[0] || (await f.req(i, 'experiment-journal?project=general')).items[0];
    assert.equal(row.liveUrl, `/#/journal/report/general/${reserve.runId}/report?section=live`);
    assert.equal(row.starred, true);
    const details = await f.req(i, 'experiment-journal/general/' + reserve.runId + '/details');
    assert.equal(details.authority, false);
    assert.equal(details.starred, true);
    assert.equal(details.comment, 'Compare this archived run.');
    assert.equal(row.hasVersionHistory, true);
    const relative = `content/_experiment-archive/general/${row.reportArchive.date}/${row.id}/report/${row.reportArchive.revision}/${title}.md`;
    assert.equal(row.reportFilePath, (process.env.NOTEBOOK_PRIMARY_ROOT || process.env.NOTEBOOK_ROOT || process.cwd()) + '/' + relative);
    assert.equal(row.analysisFilePath, row.progressFilePath);
    const report = (await f.req(i, 'experiment-journal/read', { title, artifact: 'report' })).markdown;
    assert.equal(fs.readFileSync(path.join(f.roots[i], relative), 'utf8'), report);
    assert.match(report, /\[Rollout video\][\s\S]+## Main findings\n\nThe rollout completed\./);
    assert.doesNotMatch(report, /^## (Live|Analysis)$/m);
    assert.equal(fs.existsSync(path.join(f.roots[i], reserve.livePath)), false);
    assert.equal((await f.req(i, 'experiment-journal/read', { title, artifact: 'final' })).markdown, final);
    const history = await f.req(i, 'experiment-journal/general/' + reserve.runId + '/history');
    assert.deepEqual(new Set(history.report.map(item => item.revision)),
      new Set([corrected.reportArchive.revision, attached.reportArchive.revision, completed.reportArchive.revision]));
    assert.ok(history.report.every(item => item.available && item.capturedAt));
    assert.match((await f.req(i, 'experiment-journal/read', { title, artifact: 'analysis', revision: attached.reportArchive.revision })).markdown, /The run completed\./);
    const route = 'experiment-journal/general/' + reserve.runId + '/report';
    assert.match((await f.req(i, route)).html, /<video /);
    const response = await fetch(`http://127.0.0.1:${f.apps[i].port}/api/${route}?asset=attachments%2Frollout.mp4`, { headers: { 'Tailscale-User-Login': owner } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), video);
    const chart = await fetch('http://127.0.0.1:' + f.apps[i].port + '/api/' + route + '?asset=attachments%2Fchart.htm',
      { headers: { 'Tailscale-User-Login': owner } });
    assert.equal(chart.status, 200);
    assert.match(chart.headers.get('content-security-policy'), /sandbox allow-scripts;/);
    assert.equal(await chart.text(), plot);
  }
  const snapshot = f.apps[2].replica.snapshot('manual'), folder = path.join(f.roots[2], 'archive-export');
  f.apps[2].replica.exportBackup(snapshot.id, folder);
  assert.equal(fs.existsSync(path.join(folder, reserve.livePath)), false);
  const archivePath = path.join(folder, 'content/_experiment-archive/general/2026-11-12', reserve.runId, 'report', completed.reportArchive.revision);
  const historical = fs.readFileSync(path.join(archivePath, title + '.md'), 'utf8');
  assert.match(historical, /\[Rollout video\]/);
  assert.doesNotMatch(historical, /^## (Live|Analysis|Main findings)$/m);
  const latest = fs.readFileSync(path.join(path.dirname(archivePath), corrected.reportArchive.revision, title + '.md'), 'utf8');
  assert.match(latest, /\[Rollout video\][\s\S]+## Main findings/);
  assert.deepEqual(fs.readFileSync(path.join(archivePath, 'attachments/rollout.mp4')), video);
  assert.equal(fs.readFileSync(path.join(archivePath, 'attachments/chart.htm'), 'utf8'), plot);
});

test('journal marks survive a status change and every mark including clear replicates to both readers', async t => {
  const f = await mesh(t);
  const base = 'experiment-journal';
  const title = 'Journal mark replication';
  const { runId } = await f.req(0, base + '/reserve', { project: 'general', title, requestId: randomUUID() });
  const status = (status, eventAt) => f.req(0, base + '/status', { title, runId, status, eventAt, requestId: randomUUID() });
  assert.equal((await status('queued', '2026-12-01T10:00:00Z')).mark, 'none');
  for (const mark of ['star', 'check', 'minus', 'cross', 'none']) {
    const body = { title, requestId: randomUUID(), ...(mark === 'star' ? { starred: true } : { mark }) };
    const saved = await f.req(0, base + '/star', body);
    assert.equal(saved.mark, mark);
    if (mark === 'check') assert.equal((await status('running', '2026-12-01T10:01:00Z')).mark, mark);
    await f.sync();
    for (const i of [1, 2]) {
      const result = await f.req(i, base + '/general/' + runId + '/details');
      assert.equal(result.mark, mark);
      assert.equal(result.starred, mark === 'star');
      assert.equal((await f.req(i, base + '?project=general')).items[0].mark, mark);
    }
  }
});
