import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail, unlinkSavedPath } from './storage.mjs';

const uuid = /^[a-f0-9-]{36}$/;
const hash = /^[a-f0-9]{64}$/;
const checksum = record => digest(JSON.stringify(record,Object.keys(record).filter(k=>k!=='record_hash').sort()));
export class VersionStore {
  constructor(store, { host = 'linux', now = () => Date.now() } = {}) {
    if(!['linux','mac','white'].includes(host))fail(422,'Unknown version host.');
    Object.assign(this, { store, host, now });
    this.root = path.join(store.state, 'versions');
    this.headFile=path.join(store.state,'version-heads.json');
    try{this.heads=JSON.parse(fs.readFileSync(this.headFile,'utf8'));}catch{this.heads={};}
    this.policyFile = path.join(store.content, '_history-policy.md');
    if (!fs.existsSync(this.policyFile)) atomicWrite(this.policyFile, matter.stringify('# Saved version retention\n\nLimits apply per entry, including its review history. Referenced entry snapshots and signed review versions are protected. If protected evidence fills the budget, new history writes stop instead of deleting it. Legacy recovery files and replica backup objects are retained independently and may use additional storage.\n', { max_unreferenced: 100, max_bytes: 134217728 }), 0o644);
  }
  setHead(kind,id,record){this.heads[kind+'/'+id]={id:record.id,hash:record.hash};atomicWrite(this.headFile,JSON.stringify(this.heads));}
  policy() {
    const raw = fs.readFileSync(this.policyFile, 'utf8'), p = matter(raw).data;
    if (!Number.isInteger(p.max_unreferenced) || p.max_unreferenced < 2 || p.max_unreferenced > 1000 || !Number.isInteger(p.max_bytes) || p.max_bytes < 1048576 || p.max_bytes > 1073741824) fail(422, 'History policy needs 2–1000 unreferenced versions and a 1–1024 MiB budget.');
    return { ...p, hash: digest(raw) };
  }
  savePolicy(input) {
    const current = this.policy(); if (input.expectedHash !== current.hash) fail(409, 'History settings changed. Read them again.');
    const p = { max_unreferenced: input.max_unreferenced, max_bytes: input.max_bytes };
    if (!Number.isInteger(p.max_unreferenced) || p.max_unreferenced < 2 || p.max_unreferenced > 1000 || !Number.isInteger(p.max_bytes) || p.max_bytes < 1048576 || p.max_bytes > 1073741824) fail(422, 'Choose 2–1000 versions and 1–1024 MiB.');
    const old = matter(fs.readFileSync(this.policyFile, 'utf8')); atomicWrite(this.policyFile, matter.stringify(old.content, { ...old.data, ...p }), 0o644); return this.policy();
  }
  dir(kind, id) {
    if (!['entry', 'review'].includes(kind) || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) fail(400, 'Invalid version identity.');
    const dir = path.join(this.root, kind, id);
    for (let at = dir; at !== this.store.state; at = path.dirname(at)) if (fs.existsSync(at) && fs.lstatSync(at).isSymbolicLink()) fail(403, 'Version paths cannot be symbolic links.');
    return dir;
  }
  safe(file) { for(let at=file;at!==this.store.state;at=path.dirname(at))if(fs.existsSync(at)&&fs.lstatSync(at).isSymbolicLink())fail(403,'Version paths cannot be symbolic links.');return file; }
  records(kind, id) {
    const dir = this.safe(path.join(this.dir(kind, id), 'records')); if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(n => /^[a-f0-9-]{36}\.md$/.test(n)).map(n => {
      if(fs.lstatSync(path.join(dir,n)).isSymbolicLink())fail(403,'Version paths cannot be symbolic links.');
      const data = matter(fs.readFileSync(path.join(dir, n), 'utf8')).data;
      if (data.type !== 'saved_version' || data.entry_id !== id || data.kind !== kind || data.id + '.md' !== n || !hash.test(data.hash) || !uuid.test(data.id) || !Number.isInteger(data.sequence) || data.sequence < 1 || data.record_hash !== checksum(data) || !['linux','mac','white'].includes(data.host) || !Number.isFinite(Date.parse(data.at))) fail(422, 'A saved version record is invalid.');
      return data;
    }).sort((a,b) => b.at.localeCompare(a.at) || (a.host===b.host ? b.sequence-a.sequence : b.host.localeCompare(a.host)) || b.id.localeCompare(a.id));
  }
  blob(kind, id, revision) {
    if (!hash.test(revision || '')) fail(400, 'Invalid version hash.');
    const file = this.safe(path.join(this.dir(kind, id), 'snapshots', revision + '.md'));
    if (!fs.existsSync(file)) fail(404, 'Saved version not found.');
    if (fs.lstatSync(file).isSymbolicLink()) fail(403, 'Version paths cannot be symbolic links.');
    const raw = fs.readFileSync(file, 'utf8'); if (digest(raw) !== revision) fail(422, 'The saved version failed its hash check.'); return raw;
  }
  read(kind, id, versionId) { const record = this.records(kind,id).find(r => r.id === versionId); if (!record) fail(404, 'Saved version not found.'); return { ...record, raw: this.blob(kind,id,record.hash) }; }
  pinned(id) { const dir = path.join(this.store.state,'review-history',id); return new Set(fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^[a-f0-9]{64}\.md$/.test(n)).map(n=>n.slice(0,-3)) : []); }
  bytes(id) {
    const walk = folder => !fs.existsSync(folder) ? 0 : fs.readdirSync(folder,{withFileTypes:true}).reduce((sum,e)=>sum+(e.isSymbolicLink()?0:e.isDirectory()?walk(path.join(folder,e.name)):fs.statSync(path.join(folder,e.name)).size),0);
    return walk(this.dir('entry',id))+walk(this.dir('review',id))+walk(path.join(this.store.state,'review-history',id));
  }
  prune(id) {
    const policy=this.policy(), pinned=this.pinned(id);
    for (const kind of ['entry','review']) {
      const records=this.records(kind,id), keep=records.filter(r=>r.protected || (kind==='entry'&&pinned.has(r.hash))), loose=records.filter(r=>!keep.includes(r));
      const head=loose.find(r=>r.id===this.heads[kind+'/'+id]?.id);
      const recent=head?[head,...loose.filter(r=>r!==head).slice(0,policy.max_unreferenced-1)]:loose.slice(0,policy.max_unreferenced);
      const survivors=new Set([...keep,...recent].map(r=>r.id));
      for (const r of records) if (!survivors.has(r.id)) unlinkSavedPath(path.join(this.dir(kind,id),'records',r.id+'.md'));
      const hashes=new Set(records.filter(r=>survivors.has(r.id)).map(r=>r.hash));
      const snapshots=path.join(this.dir(kind,id),'snapshots');
      if(fs.existsSync(snapshots))for(const name of fs.readdirSync(snapshots))if(/^[a-f0-9]{64}\.md$/.test(name)&&!hashes.has(name.slice(0,-3)))unlinkSavedPath(path.join(snapshots,name));
    }
    return {bytes:this.bytes(id),budget:policy.max_bytes,unreferencedLimit:policy.max_unreferenced};
  }
  prepare(kind,id,raw) {
    const status=this.prune(id), file=path.join(this.dir(kind,id),'snapshots',digest(raw)+'.md');
    const required=()=>this.bytes(id)+(fs.existsSync(file)?0:Buffer.byteLength(raw))+2048;
    if(required()>status.budget){
      const pinned=this.pinned(id),candidates=['entry','review'].flatMap(k=>this.records(k,id).slice(1).filter(r=>!r.protected&&r.id!==this.heads[k+'/'+id]?.id&&!(k==='entry'&&pinned.has(r.hash))).map(r=>({...r,kind:k}))).sort((a,b)=>a.at.localeCompare(b.at));
      for(const r of candidates){if(required()<=status.budget)break;unlinkSavedPath(path.join(this.dir(r.kind,id),'records',r.id+'.md'));this.prune(id);}
    }
    if(required()>status.budget)fail(507,'Saved history reached its storage budget. Increase History retention storage; protected review evidence will not be deleted.');
  }
  capture(kind,id,raw,{source='saved',actor='unknown',protected:protectedVersion=false,at,previousHash}={}) {
    const records=this.records(kind,id), revision=digest(raw);
    const current=records.find(r=>r.id===this.heads[kind+'/'+id]?.id);
    if(current?.hash===revision)return current;
    if(source==='baseline'){const matching=records.find(r=>r.hash===revision);if(matching){this.setHead(kind,id,matching);return matching;}}
    this.prepare(kind,id,raw);
    const sequence=1+Math.max(0,...records.filter(r=>r.host===this.host).map(r=>r.sequence));
    const parent=records.find(r=>r.hash===(previousHash||current?.hash||records[0]?.hash));
    const record={type:'saved_version',id:randomUUID(),entry_id:id,kind,hash:revision,host:this.host,sequence,label:`${this.host}-v${sequence}`,at:at||new Date(this.now()).toISOString(),source,actor:String(actor).slice(0,180),protected:!!protectedVersion,parent:parent?.id||null};
    record.record_hash=checksum(record);
    const blob=path.join(this.dir(kind,id),'snapshots',revision+'.md');if(!fs.existsSync(blob))atomicWrite(blob,raw);
    atomicWrite(path.join(this.dir(kind,id),'records',record.id+'.md'),matter.stringify('# Saved version\n\nThe snapshot is immutable Markdown identified by its SHA-256 hash.\n',record));
    this.setHead(kind,id,record);this.prune(id);return record;
  }
  allowReplicaDelete(name, changes) {
    const m=name.match(/^state\/versions\/(entry|review)\/([^/]+)\/(records|snapshots)\/([^/]+)\.md$/);if(!m)return false;
    const [,kind,id,part,key]=m,pinned=this.pinned(id),records=this.records(kind,id),removed=new Set(changes.filter(c=>c.bytes===null).map(c=>c.path));
    if(part==='records'){const r=records.find(r=>r.id===key);return !!r && !r.protected && !(kind==='entry'&&pinned.has(r.hash)) && records[0]?.id!==r.id && this.heads[kind+'/'+id]?.id!==r.id;}
    if(kind==='entry'&&pinned.has(key))return false;
    return !records.some(r=>r.hash===key&&!removed.has(`state/versions/${kind}/${id}/records/${r.id}.md`));
  }
  ensureEntry(id) {
    const note=this.store.get(id);
    if(!this.records('entry',id).length){
      const items=this.store.history(id).reverse();
      for(const item of items){const raw=this.store.historyRaw(id,item.key);this.capture('entry',id,raw,{source:'legacy-'+item.kind,actor:'not recorded',at:item.date});}
    }
    return this.capture('entry',id,this.store.records.get(id)?.raw||note.raw,{source:'baseline',actor:'not recorded'});
  }
}

export function validateVersionImport(name,bytes) {
  const m=name.match(/^state\/versions\/(entry|review)\/([a-zA-Z0-9_-]{1,100})\/(records|snapshots)\/([a-f0-9-]+)\.md$/);if(!m)fail(422,'Invalid saved version path.');
  const [,kind,id,part,key]=m,raw=bytes.toString('utf8'),data=matter(raw).data;
  if(part==='snapshots'){
    if(!hash.test(key)||digest(raw)!==key||(kind==='entry'?data.id!==id:data.entry_id!==id||data.type!=='entry_review'))fail(422,'Invalid saved version snapshot.');
  } else if(!uuid.test(key)||data.id!==key||data.type!=='saved_version'||data.entry_id!==id||data.kind!==kind||!hash.test(data.hash)||!Number.isInteger(data.sequence)||data.sequence<1||data.record_hash!==checksum(data)||!['linux','mac','white'].includes(data.host)||!Number.isFinite(Date.parse(data.at)))fail(422,'Invalid saved version record.');
}
