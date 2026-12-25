import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {startNotebook} from '../app/server/index.mjs';
import {Replica} from '../app/server/replica.mjs';
import {NotebookStore,atomicWrite,digest} from '../app/server/storage.mjs';
import matter from '../app/server/markdown.mjs';
import {sequentialPolicy,migrateSequential} from '../scripts/notebook-sequential-migrate.mjs';

async function fixture(t){
 const hosts=['linux','mac','white'],roots=hosts.map(()=>fs.mkdtempSync(path.join(os.tmpdir(),'notebook-sequential-'))),ids=hosts.map(()=>randomUUID()),edges=new Map(),apps=[],offline=new Set();
 for(let i=0;i<3;i++)for(let j=i+1;j<3;j++)edges.set(`${i}-${j}`,randomUUID()+randomUUID());
 const cfg=hosts.map((host,i)=>({enabled:true,protocol:2,host,nodeId:ids[i],name:host,peers:hosts.flatMap((h,j)=>j===i?[]:[{host:h,nodeId:ids[j],name:h,url:'http://127.0.0.1:1',key:edges.get([i,j].sort().join('-'))}])}));
 const fetcher=(url,opt={})=>{const i=apps.findIndex(a=>a&&new URL(url).port===String(a.port));if(offline.has(i))throw Error('Offline');return fetch(url,{...opt,headers:{...opt.headers,'tailscale-user-login':'owner@test'}});};
 for(let i=0;i<3;i++){atomicWrite(path.join(roots[i],'config/access.json'),JSON.stringify({owner:'owner@test'}));atomicWrite(path.join(roots[i],'config/host.json'),JSON.stringify({id:hosts[i],reviewAuthority:'linux'}));}
 const initial=new NotebookStore(roots[0]);atomicWrite(initial.codes.policyFile,sequentialPolicy());
 // Seed the new active ledger with the already established initial entries.
 for(const record of fs.readdirSync(path.join(initial.codes.root,'reservations'))){atomicWrite(path.join(initial.codes.root,'sequential/reservations',record),fs.readFileSync(path.join(initial.codes.root,'reservations',record)));}
 apps[0]=await startNotebook({root:roots[0],port:0,replicaConfig:cfg[0],replicaFetch:fetcher,replicaManual:true,numberingManual:true});
 for(let i=1;i<3;i++){
  cfg[i].peers.find(p=>p.host==='linux').url=`http://127.0.0.1:${apps[0].port}`;
  // Bootstrap needs an initially empty content folder.
  await new Replica({root:roots[i],config:cfg[i],fetcher}).bootstrap();
  apps[i]=await startNotebook({root:roots[i],port:0,replicaConfig:cfg[i],replicaFetch:fetcher,replicaManual:true,numberingManual:true});
 }
 for(let i=0;i<3;i++)for(let j=0;j<3;j++)if(i!==j)cfg[i].peers.find(p=>p.host===hosts[j]).url=`http://127.0.0.1:${apps[j].port}`;
 t.after(async()=>{for(const a of apps)await a.close();for(const root of roots)fs.rmSync(root,{recursive:true,force:true});});
 const req=async(i,route,body,key)=>{const res=await fetch(`http://127.0.0.1:${apps[i].port}/api/`+route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+apps[i].localKey,'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {...await res.json(),http:res.status};};
 const sync=async()=>{for(let pass=0;pass<2;pass++)for(let i=0;i<3;i++)if(!offline.has(i))await apps[i].replica.run();};
 return {hosts,roots,apps,offline,req,sync};
}

test('one shared consecutive sequence across offline hosts, edits, versions and repeated synchronization',async t=>{
 const f=await fixture(t);f.offline.add(0);
 const a=await f.req(0,'notes',{title:'Linux first',type:'experiment',body:'Original evidence.'});assert.equal(a.entryCode,'General_exp_1');
 const b=await f.req(1,'notes',{title:'Mac pending',type:'experiment',body:'Mac original.'},'one-pending-request');
 const replay=await f.req(1,'notes',{title:'Mac pending',type:'experiment',body:'Mac original.'},'one-pending-request');assert.equal(replay.id,b.id);
 const c=await f.req(2,'notes',{title:'White pending',type:'experiment',body:'White original.'});
 for(const n of[b,c]){assert.equal(n.entryCode,null);assert.equal(n.entryCodePending,true);}
 await f.apps[1].replica.run();let remote=await f.req(2,'notes/'+b.id);assert.equal(remote.entryCodePending,true);
 let edited=await f.req(2,'notes/'+b.id+'/edit',{operation:'append',text:'Saved offline edit.',expectedHash:remote.hash});assert.equal(edited.http,200,edited.error);
 f.offline.clear();await f.sync();const activity=fs.readFileSync(path.join(f.roots[0],'content/_activity.md'),'utf8');
 const assigned=await f.apps[0].assignPendingNumbers();assert.equal(assigned.length,2);assert.deepEqual(assigned.map(n=>n.entryCode).sort(),['General_exp_2','General_exp_3']);
 assert.equal(fs.readFileSync(path.join(f.roots[0],'content/_activity.md'),'utf8'),activity);
 await f.sync();
 for(const n of[a,b,c]){const codes=[];for(let i=0;i<3;i++){const saved=await f.req(i,'notes/'+n.id);assert.equal(saved.entryCodePending,false);codes.push(saved.entryCode);}assert.equal(new Set(codes).size,1);}
 assert.match((await f.req(0,'notes/'+b.id)).raw,/Saved offline edit/);
 const n=await f.req(0,'notes/'+b.id),history=await f.req(0,`notes/${b.id}/versions`),old=history.items.find(v=>v.source==='created');assert.ok(old);
 const restored=await f.req(0,`notes/${b.id}/versions/${old.id}/restore`,{expectedHash:n.hash});assert.equal(restored.http,200,restored.error);assert.equal(restored.entryCode,n.entryCode);assert.equal(restored.entryCodePending,false);
 await f.sync();assert.deepEqual(await f.apps[0].assignPendingNumbers(),[]);
 const next=await f.req(0,'notes',{title:'Next actual entry',type:'experiment'});assert.equal(next.entryCode,'General_exp_4');
});

test('pending moves use a fresh request per location and never reuse retired destination codes',async t=>{
 const f=await fixture(t);let n=await f.req(0,'notes',{title:'Moving experiment',type:'experiment'});await f.sync();
 const move=async(i,type)=>{const old=await f.req(i,'notes/'+n.id);n=await f.req(i,'notes/'+n.id+'/move',{project:'general',type,requestId:randomUUID(),expectedHash:old.hash});assert.equal(n.http,200,n.error);};
 await move(1,'idea');const pending=n.metadata.entry_code_pending;await move(1,'note');assert.notEqual(n.metadata.entry_code_pending,pending);
 await f.sync();await f.apps[0].assignPendingNumbers();await f.sync();assert.ok((await f.req(1,'notes/'+n.id)).entryCode.startsWith('General_thought_'));
 await move(1,'experiment');await f.sync();await f.apps[0].assignPendingNumbers();await f.sync();assert.equal((await f.req(1,'notes/'+n.id)).entryCode,'General_exp_2');
});

test('assignment retries reuse a durable reservation and nonauthority cannot allocate',async t=>{
 const f=await fixture(t),n=await f.req(1,'notes',{title:'Retry pending',type:'experiment'});await f.sync();
 const parsed=matter((await f.req(0,'notes/'+n.id)).raw),one=f.apps[0].store.codes.data(parsed.data,'general','experiment'),again=f.apps[0].store.codes.data(parsed.data,'general','experiment');assert.equal(one.entry_code,again.entry_code);
 assert.equal(f.apps[1].store.codes.data(parsed.data,'general','experiment').entry_code,null);
 await f.apps[0].assignPendingNumbers();assert.equal((await f.req(0,'notes/'+n.id)).entryCode,one.entry_code);
});

test('offline migration preserves original reservations and correction is scoped to paused owner authority',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'sequential-migrate-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 atomicWrite(path.join(root,'config/host.json'),JSON.stringify({id:'linux',reviewAuthority:'linux'}));atomicWrite(path.join(root,'config/access.json'),JSON.stringify({owner:'owner@test'}));
 const store=new NotebookStore(root);atomicWrite(store.codes.policyFile,matter.stringify('# Old policy\n',{type:'entry_code_allocation_policy',version:2,boundary:11,lanes:{linux:1,mac:2,white:0}}));
 const n=store.create({title:'Correct recent host-lane number',type:'experiment',body:'Exact original body.\n'});assert.equal(n.entry_code,'General_exp_13');
 const original=fs.readFileSync(path.join(store.codes.root,'reservations/General_exp_13.md'),'utf8'),ledger=store.codes.reservations().sort((a,b)=>a.code.localeCompare(b.code)),expectedLedger=digest(JSON.stringify(ledger)),corrections=[{id:n.id,from:'General_exp_13',to:'General_exp_1'}];
 assert.throws(()=>migrateSequential(root,{expectedLedger,corrections}),/Pause/);atomicWrite(path.join(root,'config/write-pause.json'),'{}');
 assert.throws(()=>migrateSequential(root,{expectedLedger:'bad',corrections}),/ledger changed/);
 const migrated=migrateSequential(root,{expectedLedger,corrections});assert.equal(migrated.reservations,ledger.length);assert.equal(fs.readFileSync(path.join(store.codes.root,'reservations/General_exp_13.md'),'utf8'),original);
 const app=await startNotebook({root,port:0,numberingManual:true});t.after(()=>app.close());
 const call=async(key,id,hash)=>{const r=await fetch(`http://127.0.0.1:${app.port}/api/sync/entry-codes/correction`,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({id,expectedHash:hash})});return {...await r.json(),http:r.status};};
 assert.equal((await call(app.assistantKey,n.id,n.hash)).http,403);assert.equal((await call(app.localKey,n.id,'stale')).http,409);
 const fixed=await call(app.localKey,n.id,n.hash);assert.equal(fixed.http,200,fixed.error);assert.equal(fixed.entryCode,'General_exp_1');assert.equal(matter(fixed.raw).content,'Exact original body.\n');assert.deepEqual(fixed.entryCodeAliases,[]);
 fs.unlinkSync(path.join(root,'config/write-pause.json'));const next=app.store.create({title:'Next entry',type:'experiment'});assert.equal(next.entry_code,'General_exp_2');
});

test('validation before reservation and rejected restores preserve entry numbers and live state', async t => {
  const { req } = await fixture(t);
  const rejected = await req(0, 'notes', { title: 'Too large', type: 'experiment', body: 'X'.repeat(512 * 1024) });
  assert.equal(rejected.http, 413);
  const note = await req(0, 'notes', { title: 'First valid', type: 'experiment', body: 'Initial.' });
  assert.equal(note.entryCode, 'General_exp_1');
  const route = 'notes/' + note.id;
  const saved = await req(0, route + '/edit', { expectedHash: note.hash, operation: 'append', text: 'Next.' });
  const original = (await req(0, route + '/versions')).items.find(item => item.source === 'created');
  const lease = await req(0, route + '/file-edit', {});
  const restore = await req(0, route + '/versions/' + original.id + '/restore', { expectedHash: saved.hash });
  assert.equal(restore.http, 423);
  assert.equal((await req(0, route)).hash, saved.hash);
  assert.equal(fs.readFileSync(lease.path, 'utf8'), saved.raw);
  await req(0, route + '/file-edit/finish', { lease: lease.lease });
  assert.equal((await req(0, route)).hash, saved.hash);
});
