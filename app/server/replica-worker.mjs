import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Replica, fileAt, hashOf, validatePath } from './replica.mjs';
import { atomicWrite, fail } from './storage.mjs';

try { os.setPriority(0, 10); } catch {}
if (process.platform === 'linux') execFile('ionice',['-c','3','-p',String(process.pid)],()=>{});
const pending = new Map();
let engine, ready, serial = Promise.resolve(), slowUntil = 0;
const send = message => { if (process.connected) process.send(message, err => { if (err) process.exit(1); }); };
function ask(op,args) {
  const id = randomUUID();
  return new Promise((resolve,reject) => {
    pending.set(id,{resolve,reject});
    send({kind:'request',op,id,args});
  });
}
// Never hold the inventory queue across an outgoing peer request. Two
// simultaneously syncing hosts must still be able to serve one another.
function exclusive(fn) {
  const task = serial.then(fn);
  serial = task.catch(()=>{});
  return task;
}
class Engine extends Replica {
  get transferConcurrency() { return Date.now() < slowUntil ? 1 : 4; }
  load(name,fallback) {
    // Never rebuild a damaged revision graph from scratch.
    try { return JSON.parse(fs.readFileSync(path.join(this.folder,name),'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return fallback; }
  }
  save(name,value) {
    if (name !== 'status.json') super.save(name,value);
    // The parent owns the small scheduler state, including lastBackup.
    if (name === 'status.json' || name === 'conflicts.json') this.info();
  }
  info(backups=false,error) {
    send({kind:'info',conflicts:this.conflictSummary(),lastBackup:this.state.lastBackup,
      backups:backups ? this.listBackups() : undefined,error});
  }
  captureBlob(name, file) {
    // Never put an unfinished external edit in the inventory.
    return this.pinned?.get(name) ?? super.captureBlob(name, file);
  }
  committedFiles(records) {
    const saved = new Map();
    for (const entry of records) {
      validatePath(entry.path);
      if (typeof entry.raw !== 'string' || hashOf(entry.raw) !== entry.hash)
        fail(409, 'Cannot verify the last saved entry. Retry the snapshot.');
      saved.set(entry.path, this.putBlob(Buffer.from(entry.raw)));
    }
    return saved;
  }
  async captureForSync() {
    await this.prepareArchive();
    const start = await ask('begin');
    let seq = start.sequence, retries = 0;
    this.pinned = this.committedFiles(start.protectedFiles);
    let files;
    for (let attempt=0; ; attempt++) {
      try { files = this.collectFiles(); break; }
      catch (error) {
        // A concurrent move may remove an item between readdir and open.
        if (error.code !== 'ENOENT' || attempt >= 2) throw error;
        await delay(50);
      }
    }
    this.pinned = null;
    const deadline = Date.now()+120000;
    // Complete the snapshot at a save boundary. Replay edits that landed
    // during the long walk, including new archive directories and moves.
    for (;;) {
      if (++retries > 8) await delay(Math.min(250,retries*3));
      if (Date.now() > deadline) fail(409,'Continuous saves during inventory. Retry the exchange.');
      const {paths,sequence,protectedFiles} = await ask('drain');
      if (!paths.length) {
        if (seq !== sequence) fail(409,'Notebook changed while scanning. Retry the inventory.');
        // The saved revision can be newer than the last exchange, or the
        // destination of a move may have no previous sync head at all.
        const committed = this.committedFiles(protectedFiles);
        this.protectedPaths = new Set(committed.keys());
        for (const [name, blob] of committed) files.set(name, blob);
        break;
      }
      seq = sequence;
      for (const name of paths) {
        const file = fileAt(this.root,name);
        const wasFile = files.delete(name);
        const exists = fs.existsSync(file);
        if (!wasFile && (!exists || fs.lstatSync(file).isDirectory())) {
          for (const k of files.keys()) if (k.startsWith(name+'/')) files.delete(k);
        }
        if (!exists) continue;
        if (fs.lstatSync(file).isDirectory()) {
          for (const item of this.filesUnder(file,name)) files.set(item.name,this.captureBlob(item.name,item.file));
        } else files.set(name,this.captureBlob(name,file));
      }
    }
    const folded = new Map();
    for (const name of files.keys()) {
      const key=name.normalize('NFC').toLowerCase();
      if (folded.has(key)) fail(422,'Two file names collide on the Mac.');
      folded.set(key,name);
    }
    this.liveNames = folded;
    return this.capture(files);
  }
  async snapshot(label) {
    const result = super.snapshot(label,await this.captureForSync());
    this.info(true);
    return result;
  }
  async download(head,seen,peer) {
    if (Date.now()<slowUntil && seen.size % 32 === 0) await delay(4);
    return super.download(head,seen,peer);
  }
  async pull(peer) {
    await exclusive(()=>this.snapshot('hourly'));
    const remote=await this.readManifest(peer);
    this.verifyManifest(remote,peer);
    for (const name of Object.keys(remote.heads)) validatePath(name);
    await this.downloadHeads(Object.values(remote.heads),peer);
    return exclusive(()=>this.reconcile(remote,peer,{downloaded:true}));
  }
  async commit(changes) {
    if (changes.some(c=>this.protectedPaths?.has(c.path))) fail(409,'A local edit began during transfer. Retry the exchange.');
    const removed = new Set(changes.filter(c=>c.blob===null).map(c=>c.path));
    const plan = changes.map(c=>{
      const existing=this.liveNames.get(c.path.normalize('NFC').toLowerCase());
      if (c.blob && existing && existing!==c.path && !removed.has(existing)) fail(422,'Two file names collide on the Mac.');
      if (c.blob) this.liveNames.set(c.path.normalize('NFC').toLowerCase(),c.path);
      if (c.blob) this.blob(c.blob); // verify before handing off its reference
      const previous=this.heads[c.path];
      return {path:c.path,head:c.head,blob:c.blob,previous,expectedBlob:previous?this.revision(previous).blob:null};
    });
    const intent={token:randomUUID(),changes:plan};
    this.save('import-intent.json',intent);
    try {
      // Publish immutable bundles before the rows that make them reachable.
      // Keep a revision together, and keep moves, reviews, ledger and request
      // receipts in the final transaction. One intent covers every batch.
      const bundles = new Map(), remaining = [];
      for (const change of plan) {
        if (change.expectedBlob === null && change.blob && change.path.startsWith('content/_experiment-archive/')) {
          const key = change.path.split('/').slice(0,7).join('/');
          if (!bundles.has(key)) bundles.set(key,[]);
          bundles.get(key).push(change);
        } else remaining.push(change);
      }
      let batch = [], index = 0;
      const publish = async changes => {
        await ask('apply',{changes,token:intent.token,offset:index});
        index += changes.length;
        if (Date.now() < slowUntil) await delay(40);
      };
      for (const group of bundles.values()) {
        if (batch.length && batch.length + group.length > 64) { await publish(batch); batch = []; }
        batch.push(...group);
      }
      if (batch.length) await publish(batch);
      if (remaining.length) await publish(remaining);
      for (const c of plan) this.heads[c.path]=c.head;
      this.save('heads.json',this.heads);
      fs.unlinkSync(this.intentPath);
    } catch (e) {
      this.recover();
      throw e;
    }
  }
  get intentPath() { return path.join(this.folder,'import-intent.json'); }
  recover() {
    if (!fs.existsSync(this.intentPath)) return;
    const {changes,token}=JSON.parse(fs.readFileSync(this.intentPath,'utf8'));
    if (!/^[a-f0-9-]{36}$/.test(token)) fail(422,'Invalid recovery identifier.');
    let staged=0;
    for (const c of changes) {
      const file=fileAt(this.root,c.path);
      if (c.expectedBlob===null && c.blob && c.path.startsWith('content/_experiment-archive/')) {
        fs.rmSync(path.join(this.root,'content','.sync-'+token+'-'+(staged++)+'.tmp'),{force:true});
      }
      // Acknowledge only what reached disk. Unapplied objects will be pulled
      // again. A newer local edit stays in place for the next comparison.
      if (this.heads[c.path] !== c.previous || this.revision(c.head).blob!==c.blob) continue;
      if (hashOf(fs.existsSync(file)?fs.readFileSync(file):null)===c.blob) this.heads[c.path]=c.head;
    }
    this.save('heads.json',this.heads);
    fs.unlinkSync(this.intentPath);
  }
  async manifest(gzip) {
    const inventory=await this.captureForSync();
    const json=JSON.stringify(inventory);
    const file=path.join(this.folder,'inventory-'+randomUUID()+'.tmp');
    atomicWrite(file,gzip?gzipSync(json,{level:1}):json);
    return file;
  }
}
async function handle(op,a) {
  await ready;
  if (op==='pull') return engine.pull(a.peer);
  return exclusive(async()=>{
    switch(op) {
      case 'manifest': return engine.manifest(a.gzip);
      case 'snapshot': return engine.snapshot(a.label);
      case 'resolve': await engine.resolve(a.id,a.input); return;
      case 'export': return engine.exportBackup(a.id,a.destination);
      case 'conflict': {
        const {path:name,id,bytes}=engine.conflictVersion(a.id,a.version);
        return {path:name,id,bytes,expectedHead:engine.heads[name]};
      }
      default: fail(400,'Unknown backup operation.');
    }
  });
}
process.on('disconnect',()=>process.exit(0));
process.on('message',msg=>{
  if (msg.kind==='init') {
    ready=Promise.resolve().then(()=>{
      const fetcher=msg.testLogin ? (url,options)=>{
        if(new URL(url).hostname!=='127.0.0.1') throw new Error('Test peer must be local.');
        return fetch(url,{...options,headers:{...options.headers,'Tailscale-User-Login':msg.testLogin}});
      }:fetch;
      engine=new Engine({root:msg.root,config:msg.config,fetcher});
      engine.recover();
      engine.info(true);
    });
    ready.catch(e=>send({kind:'info',conflicts:[],error:e.message}));
  } else if (msg.kind==='pressure') slowUntil=Date.now()+1500;
  else if (msg.kind==='reply') {
    const p=pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message),msg.error));
    else p.resolve(msg.value);
  } else if (msg.kind==='work') {
    handle(msg.op,msg.args).then(value=>send({id:msg.id,value}),e=>send({id:msg.id,error:{message:e.message,status:e.status||503}}));
  }
});
