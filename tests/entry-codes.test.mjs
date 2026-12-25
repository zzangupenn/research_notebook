import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import matter from '../app/server/markdown.mjs';
import {NotebookStore,atomicWrite,digest} from '../app/server/storage.mjs';
import {startNotebook} from '../app/server/index.mjs';
import {encodeReview} from '../app/server/reviews.mjs';
import {Replica} from '../app/server/replica.mjs';

async function fixture(t,options={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'notebook-entry-code-test-'));
 atomicWrite(path.join(root,'config/access.json'),JSON.stringify({owner:'owner@test'}));
 const app=await startNotebook({root,port:0,replicaManual:true,...options});
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const req=async(route,body)=>{const res=await fetch(`http://127.0.0.1:${app.port}/api/`+route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+app.localKey,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {...await res.json(),http:res.status};};
 return {root,app,req};
}
test('reference codes follow project and category, retain aliases, reject tampering and survive restore/delete',async t=>{
 const f=await fixture(t),p=await f.req('projects',{title:'Sample Project',entryPrefix:'SampleProject'});
 let n=await f.req('notes',{project:'general',type:'experiment',title:'Code fixture',body:'## Evidence\n\nUnchanged body.\n',metadata:{entry_code:'FORGED_exp_1'}});
 assert.equal(n.entryCode,'General_exp_1');const original=n.entryCode,createdVersion=f.app.versions.records('entry',n.id).at(-1);
 const move=async(project,type)=>{n=await f.req(`notes/${n.id}/move`,{project,type,expectedHash:n.hash,requestId:randomUUID()});assert.equal(n.http,200,n.error);};
 await move(p.slug,'idea');assert.equal(n.entryCode,'SampleProject_brain_1');assert.deepEqual(n.entryCodeAliases,[original]);assert.match(n.raw,/Unchanged body/);
 const paired=path.join(f.app.store.projectRoot(p.slug),'reviews',n.id+'.review.md');const pairedRaw=encodeReview({type:'entry_review',entry_id:n.id,project:p.slug,revision:0,sessions:[]});atomicWrite(paired,pairedRaw);
 await move(p.slug,'experiment');assert.equal(n.entryCode,'SampleProject_exp_1');assert.equal(fs.readFileSync(paired,'utf8'),pairedRaw);
 await move('general','experiment');assert.equal(n.entryCode,'General_exp_3');assert.ok(n.entryCodeAliases.includes(original));
 const mention = await f.req('notes', {
   title: 'Mentions an existing number', project: 'general', type: 'note',
   body: `See ${original}, ${n.entryCode}, and ${n.id}.`,
 });
 assert.equal(mention.http, 201);
 const search = async query => {
   const url = `http://127.0.0.1:${f.app.port}/api/notes?` + new URLSearchParams({ q: query });
   const response = await fetch(url, { headers: { Authorization: 'Bearer ' + f.app.localKey } });
   assert.equal(response.status, 200);
   return (await response.json()).map(result => result.id);
 };
 for (const reference of [original, n.entryCode, n.id]) {
   assert.deepEqual(await search(` ${reference.toLowerCase()} `), [n.id]);
 }
 assert.deepEqual(await search('Mentions an existing number'), [mention.id]);
 const forged=await f.req(`notes/${n.id}/edit`,{operation:'metadata',metadata:{entry_code:original},expectedHash:n.hash});assert.equal(forged.http,422);
 n=await f.req(`notes/${n.id}/versions/${createdVersion.id}/restore`,{expectedHash:n.hash});assert.equal(n.http,200,n.error);assert.equal(n.entryCode,'General_exp_3');assert.equal(n.type,'experiment');
 fs.unlinkSync(path.join(f.app.store.projectRoot('general'),'reviews',n.id+'.review.md'));
 const preview=await f.req(`notes/${n.id}/deletion`);assert.equal(preview.http,200,preview.error);
 const deleted=await f.req(`notes/${n.id}/delete`,{confirmed:true,expectedRevision:preview.revision});assert.equal(deleted.http,200,deleted.error);
 const newer=await f.req('notes',{title:'After deletion',type:'experiment',project:'general'});assert.equal(newer.entryCode,'General_exp_5');
 const restored=await f.req(`trash/${deleted.item.id}/restore`,{});assert.equal(restored.http,200,restored.error);assert.equal((await f.req(`notes/${n.id}`)).entryCode,'General_exp_3');
});
test('initial numbering is deterministic, consecutive, idempotent and does not add activity',async t=>{
 const f=await fixture(t),store=f.app.store;
 // Existing uncoded entries are fixture Markdown written before their live document opens.
 for(const [id,date]of [['b','2020-01-02'],['a','2020-01-01'],['c','2020-01-02']])atomicWrite(path.join(store.projectRoot('general'),'experiments',id+'.md'),matter.stringify('Exact body '+id+'\n',{id,title:id,date,project:'general',type:'experiment',status:'draft'}));
 store.lastScan=0;const activity=fs.readFileSync(path.join(store.content,'_activity.md'),'utf8');
 const backfill=await f.req('entry-codes/backfill',{});assert.equal(backfill.http,200,backfill.error);
 for(const [id,num]of [['a',1],['b',2],['c',3]]){const n=await f.req('notes/'+id);assert.equal(n.entryCode,'General_exp_'+num);assert.equal(matter(n.raw).content,'Exact body '+id+'\n');}
 assert.equal(fs.readFileSync(path.join(store.content,'_activity.md'),'utf8'),activity);assert.equal((await f.req('entry-codes/backfill',{})).total,0);
 const n=await f.req('notes',{title:'Next',project:'general',type:'experiment'});assert.equal(n.entryCode,'General_exp_5');
 assert.equal((await f.req('projects',{title:'Duplicate prefix',entryPrefix:'general'})).http,409);
 const overview=await f.req('notes/project-general');assert.equal((await f.req('notes/project-general/edit',{expectedHash:overview.hash,operation:'metadata',metadata:{entry_prefix:'New'}})).http,422);
});
test('offline Linux/Mac allocation lanes remain distinct and replicate reservations and moves',async t=>{
 const roots=[0,1].map(()=>fs.mkdtempSync(path.join(os.tmpdir(),'notebook-code-pair-'))),ids=[randomUUID(),randomUUID()],key=randomUUID()+randomUUID(),owner='owner@test';
 const fetcher=(url,options={})=>fetch(url,{...options,headers:{...options.headers,'Tailscale-User-Login':owner}});
 const cfg=ids.map((nodeId,i)=>({enabled:true,name:i?'Mac':'Linux',nodeId,peerNodeId:ids[1-i],key,peerUrl:'http://127.0.0.1:1'}));
 for(const root of roots)atomicWrite(path.join(root,'config/access.json'),JSON.stringify({owner}));
 const a=await startNotebook({root:roots[0],port:0,replicaConfig:cfg[0],replicaFetch:fetcher,replicaManual:true,reviewAuthority:true});let b;
 t.after(async()=>{await a.close();if(b)await b.close();for(const root of roots)fs.rmSync(root,{recursive:true,force:true});});
 cfg[1].peerUrl=`http://127.0.0.1:${a.port}`;await new Replica({root:roots[1],config:cfg[1],fetcher}).bootstrap();
 b=await startNotebook({root:roots[1],port:0,replicaConfig:cfg[1],replicaFetch:fetcher,replicaManual:true,reviewAuthority:false});cfg[0].peerUrl=`http://127.0.0.1:${b.port}`;
 const n=a.store.create({title:'Linux disconnected',type:'idea'}),m=b.store.create({title:'Mac disconnected',type:'idea'});
 assert.equal(n.entry_code,'General_brain_1');assert.equal(m.entry_code,'General_brain_2');
 await a.replica.run();await b.replica.run();await a.replica.run();assert.equal(a.replica.status().conflicts.length,0);assert.equal(b.replica.status().conflicts.length,0);
 for(const app of[a,b]){app.store.lastScan=0;assert.equal(app.store.get(n.id).entry_code,n.entry_code);assert.equal(app.store.get(m.id).entry_code,m.entry_code);assert.equal(app.store.codes.reservations().filter(r=>r.category==='brain').length,2);}
 const record='content/_entry-codes/reservations/General_brain_1.md',before=fs.readFileSync(path.join(roots[0],record));
 assert.throws(()=>a.store.codes.validateRecord(record,null),/cannot be deleted/);
 assert.throws(()=>a.store.codes.validateRecord(record,Buffer.from('bad')),/Invalid/);
 assert.equal(digest(fs.readFileSync(path.join(roots[0],record))),digest(before));
});
test('backfill refuses an active review before numbering other entries, and resumes after failed reservation saves',async t=>{
 const f=await fixture(t),store=f.app.store;
 for(const id of ['a-uncoded','z-reviewed'])atomicWrite(path.join(store.projectRoot('general'),'ideas',id+'.md'),matter.stringify('Legacy '+id+'\n',{id,title:id,project:'general',type:'idea',date:'2020-01-01',status:'draft'}));
 store.lastScan=0;
 const started=await f.req('notes/z-reviewed/review/start',{requestId:randomUUID(),settings:{maxRounds:1}});assert.equal(started.http,200,started.error);
 const result=await f.req('entry-codes/backfill',{});assert.equal(result.http,423);assert.equal(store.get('a-uncoded').entry_code,undefined);assert.equal(store.codes.reservations().filter(r=>r.category==='brain').length,0);
 const a=store.get('a-uncoded'),reserved=store.codes.data(a,a.project,a.type,{consecutive:true,recoverUncoded:true});
 assert.equal(store.codes.data(a,a.project,a.type,{consecutive:true,recoverUncoded:true}).entry_code,reserved.entry_code);
 const next=store.create({title:'After failed save',project:'general',type:'idea'});assert.notEqual(next.entry_code,reserved.entry_code);assert.equal(next.entry_code,'General_brain_3');
});
test('project rename retains its prefix and replica batches reject forged or duplicate reservations',async t=>{
 const f=await fixture(t),store=f.app.store;
 const p=await f.req('projects',{title:'DEMO'}),n=await f.req('notes',{project:p.slug,title:'An experiment',type:'experiment'});
 const overview=await f.req('notes/'+p.noteId);assert.equal((await f.req('notes/'+p.noteId+'/edit',{operation:'metadata',metadata:{title:'Changed title'},expectedHash:overview.hash})).http,200);
 assert.equal(store.projects().find(x=>x.slug===p.slug).entryPrefix,'DEMO');
 const duplicate=matter(n.raw);duplicate.data.id=randomUUID();
 assert.throws(()=>store.codes.validateBatch([{path:'content/projects/demo/experiments/duplicate.md',bytes:Buffer.from(matter.stringify(duplicate.content,duplicate.data))}]),/belongs to another|missing its permanent/);
 const unknown=matter(n.raw);unknown.data.entry_code='DEMO_exp_999';unknown.data.entry_code_aliases=[];
 assert.throws(()=>store.codes.validateBatch([{path:'content/'+n.relativePath,bytes:Buffer.from(matter.stringify(unknown.content,unknown.data))}]),/missing its permanent/);
});
