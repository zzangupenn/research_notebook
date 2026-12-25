import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import matter from './markdown.mjs';
import {hostIdentity} from './host-identity.mjs';
import {atomicWrite,fail,digest} from './storage.mjs';

export const codeCategories = Object.freeze({idea:'brain',experiment:'exp',paper:'paper',note:'thought',journal:'thought'});
export const codeFields = ['entry_code','entry_code_aliases','entry_code_pending'];
export const validEntryPrefix = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(value);
export function entryPrefix(title,slug='project') {
  let value=String(title||'').replace(/[^A-Za-z0-9]/g,'');
  if(!value)value='Project'+digest(slug).slice(0,6);
  if(!/^[A-Za-z]/.test(value))value='P'+value;
  return value.slice(0,32);
}
export function parseEntryCode(value) {
  const m=typeof value==='string'&&value.match(/^([A-Za-z][A-Za-z0-9]{0,31})_(brain|exp|paper|thought)_([1-9][0-9]*)$/);
  return m && Number.isSafeInteger(Number(m[3])) ? {prefix:m[1],category:m[2],number:Number(m[3])} : null;
}
const documentBody='# Entry reference reservation\n\nThis number is permanently reserved, including after moves, deletion or failed saves.\n';
const projectBody='# Project entry prefix\n\nThis prefix identifies the project in entry reference codes.\n';
export class EntryCodeStore {
  constructor(store) {
    this.store=store;this.root=path.join(store.content,'_entry-codes');
    this.host=hostIdentity(store.root).id;
    this.policyFile=path.join(this.root,'allocation-policy.md');
    this.policy();
  }
  policy() {
    if(!fs.existsSync(this.policyFile))return null;
    return validateAllocationPolicy(fs.readFileSync(this.safe(this.policyFile),'utf8'));
  }
  safe(file){let at=file;while(at.startsWith(this.store.content+path.sep)){if(fs.existsSync(at)&&fs.lstatSync(at).isSymbolicLink())fail(403,'Entry reference paths cannot be symbolic links.');at=path.dirname(at);}return file;}
  projectFile(project){if(typeof project!=='string'||!/^[a-z0-9][a-z0-9-]*$/.test(project))fail(422,'Invalid project slug for entry codes.');return this.safe(path.join(this.root,'projects',project+'.md'));}
  registeredPrefix(project){const file=this.projectFile(project);if(!fs.existsSync(file))return null;return this.validateRecord(`content/_entry-codes/projects/${project}.md`,fs.readFileSync(file)).prefix;}
  checkPrefix(project,prefix) {
    if(!validEntryPrefix(prefix))fail(422,'Use an entry prefix of 1–32 letters/digits, starting with a letter.');
    for(const item of this.store.projects())if(item.slug!==project && item.entryPrefix.toLowerCase()===prefix.toLowerCase())fail(409,'Another project already uses this entry prefix. Choose a unique prefix.');
    const dir=this.safe(path.join(this.root,'projects'));
    if(fs.existsSync(dir))for(const file of fs.readdirSync(dir).filter(n=>n.endsWith('.md'))){
      const d=this.validateRecord(`content/_entry-codes/projects/${file}`,fs.readFileSync(this.safe(path.join(dir,file))));
      if(d.project!==project && String(d.prefix).toLowerCase()===prefix.toLowerCase())fail(409,'This prefix is reserved by another project, including deleted projects.');
    }
  }
  prefix(project) {
    const registered=this.registeredPrefix(project);if(registered)return registered;
    const item=this.store.projects().find(p=>p.slug===project);if(!item)fail(404,'Project not found.');
    const prefix=item.entryPrefix;this.checkPrefix(project,prefix);
    atomicWrite(this.projectFile(project),matter.stringify(projectBody,{type:'entry_code_project',project,prefix}),0o644);return prefix;
  }
  reservationPath(){return this.policy()?.version===3?'sequential/reservations':'reservations';}
  reservations(){const dir=this.safe(path.join(this.root,this.reservationPath()));return fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>f.endsWith('.md')).map(f=>this.validateRecord(`content/_entry-codes/${this.reservationPath()}/${f}`,fs.readFileSync(this.safe(path.join(dir,f))))):[];}
  reserve(id,project,type,{consecutive=false,recoverUncoded=false,requestId,stage}={}) {
    const category=codeCategories[type];if(!category)fail(422,'Reference codes are for ordinary entries.');
    const prefix=this.prefix(project),all=this.reservations(),numbers=all.filter(d=>d.prefix.toLowerCase()===prefix.toLowerCase()&&d.category===category).map(d=>d.number);
    const policy=this.policy();
    if(policy?.version===3){
      if(this.host!==policy.authority)return null;
      if(!/^[a-f0-9-]{36}$/.test(requestId||''))fail(422,'Include a durable number-assignment identity.');
      const previous=all.find(d=>d.request_id===requestId);
      if(previous){if(previous.entry_id!==id||previous.project!==project||previous.category!==category)fail(409,'The number request belongs to another entry location.');return previous.code;}
    }
    if(recoverUncoded && policy?.version!==3){const saved=all.find(d=>d.entry_id===id&&d.project===project&&d.category===category&&d.prefix===prefix);if(saved)return saved.code;}
    let number=numbers.reduce((max,n)=>Math.max(max,n),0)+1;
    if(policy?.version===3){
      // Only the single authority advances the shared project/category sequence.
    }else if(policy){
      number=Math.max(number,policy.boundary+1);
      while(number%3!==policy.lanes[this.host])number++;
    }else{
      if(this.host==='white')fail(423,'White writes require the migrated allocation policy.');
      if(!consecutive && number%2 !== (this.host==='mac'?0:1))number++;
    }
    if(!Number.isSafeInteger(number))fail(507,'This entry code counter is exhausted.');
    const code=`${prefix}_${category}_${number}`,file=this.safe(path.join(this.root,this.reservationPath(),code+'.md'));
    const commit = () => {
      if (fs.existsSync(file)) fail(409, 'That code is already reserved. Retry with fresh context.');
      atomicWrite(file, matter.stringify(documentBody, {
        type: 'entry_code_reservation', code, entry_id: id, project, prefix, category, number,
        ...(requestId ? { request_id: requestId } : {}),
      }), 0o644);
    };
    if (stage) stage(commit);
    else commit();
    return code;
  }
  // Synchronous callers validate the exact serialized Markdown before making
  // a number permanent. Pending/non-authority writes have no reservation.
  prepareData(before, project, type) {
    let commit;
    const data = this.data(before, project, type, { stage: save => { commit = save; } });
    return { data, commit: () => commit?.() };
  }
  data(before,project,type,options={}) {
    const current=before.entry_code,parsed=parseEntryCode(current),prefix=this.prefix(project);
    if(parsed && before.project===project && parsed.category===codeCategories[type] && parsed.prefix===prefix)return {entry_code:current,entry_code_aliases:before.entry_code_aliases||[],...(Object.hasOwn(before,'entry_code_pending')?{entry_code_pending:before.entry_code_pending}: {})};
    if(this.policy()?.version===3){
      const requestId=(before.project===project&&before.type===type&&before.entry_code_pending)||randomUUID();
      const code=this.reserve(before.id,project,type,{...options,requestId});
      return {entry_code:code,entry_code_pending:code?null:requestId,entry_code_aliases:[...new Set([...(before.entry_code_aliases||[]),...(current?[current]:[])])]};
    }
    return {entry_code:this.reserve(before.id,project,type,options),entry_code_aliases:[...new Set([...(before.entry_code_aliases||[]),...(current?[current]:[])])]};
  }
  protect(old,data,allow=false) {
    if(old.type==='overview') {
      if(data.entry_prefix!==old.entry_prefix){
        const registered=this.registeredPrefix(old.project);if(registered)fail(422,'The project entry prefix is fixed after reference numbers are reserved.');
        this.checkPrefix(old.project,data.entry_prefix||entryPrefix(data.title,old.project));
      }return;
    }
    if(!allow && codeFields.some(key=>JSON.stringify(data[key])!==JSON.stringify(old[key])))fail(422,'Entry reference codes are managed automatically. Use Change project or category.');
  }
  validateMetadata(data) {
    if(!data.entry_code){if(data.entry_code_pending&&!/^[a-f0-9-]{36}$/.test(data.entry_code_pending))fail(422,'Invalid pending number identity.');return;}
    if(data.entry_code_pending)fail(422,'A numbered entry cannot also request a number.');
    const parsed=parseEntryCode(data.entry_code);
    const registered=this.registeredPrefix(data.project);
    if(!parsed || (registered && parsed.prefix!==registered) || parsed.category!==codeCategories[data.type] || !Array.isArray(data.entry_code_aliases)||data.entry_code_aliases.some(v=>!parseEntryCode(v)||v===data.entry_code)||new Set(data.entry_code_aliases).size!==data.entry_code_aliases.length)fail(422,'Invalid entry reference metadata.');
    const reservation=this.safe(path.join(this.root,this.reservationPath(),data.entry_code+'.md'));
    if(fs.existsSync(reservation)&&matter(fs.readFileSync(reservation,'utf8')).data.entry_id!==data.id)fail(409,'This reference code belongs to another entry.');
  }
  validateBatch(changes) {
    const prefixes=new Map(),reserved=new Map(this.reservations().map(d=>[d.code,d]));
    const projectDir=this.safe(path.join(this.root,'projects'));
    if(fs.existsSync(projectDir))for(const file of fs.readdirSync(projectDir).filter(n=>n.endsWith('.md'))){const d=this.validateRecord(`content/_entry-codes/projects/${file}`,fs.readFileSync(this.safe(path.join(projectDir,file))));prefixes.set(d.project,d.prefix);}
    for(const change of changes)if(change.path.startsWith('content/_entry-codes/')){const d=this.validateRecord(change.path,change.bytes);if(d.type==='entry_code_project')prefixes.set(d.project,d.prefix);else if(d.type==='entry_code_reservation'&&change.path.startsWith('content/_entry-codes/'+this.reservationPath()+'/'))reserved.set(d.code,d);}
    const used=new Map();for(const [project,prefix]of prefixes){const key=prefix.toLowerCase();if(used.has(key)&&used.get(key)!==project)fail(409,'Two projects reserve the same entry prefix.');used.set(key,project);}
    const removed=new Set(changes.map(c=>c.path));
    const notes=this.store.notes().filter(n=>!removed.has('content/'+n.relativePath));
    for(const change of changes)if(change.bytes && /^content\/(projects\/[^/]+|inbox)\//.test(change.path) && !change.path.includes('/attachments/') && !change.path.includes('/reviews/')){
      const d=matter(change.bytes.toString('utf8')).data;if(codeCategories[d.type])notes.push(d);
    }
    const owners=new Map();
    for(const d of notes){
      if(!d.entry_code)continue;
      this.validateMetadata(d);
      if(prefixes.get(d.project)!==parseEntryCode(d.entry_code).prefix)fail(422,'The entry code does not match its project prefix.');
      for(const code of [d.entry_code,...d.entry_code_aliases]){
        const r=reserved.get(code);if(!r || r.entry_id!==d.id)fail(409,'An entry reference is missing its permanent reservation.');
        if(code===d.entry_code && (r.project!==d.project || r.category!==codeCategories[d.type]))fail(422,'An entry reference does not match its location.');
        if(owners.has(code)&&owners.get(code)!==d.id)fail(409,'Two entries claim the same reference code.');owners.set(code,d.id);
      }
    }
  }
  validateRecord(name,bytes) {
    if(!bytes)fail(423,'Entry reference reservations cannot be deleted.');
    const {data}=matter(bytes.toString('utf8'));
    if(name==='content/_entry-codes/allocation-policy.md'||name==='content/_entry-codes/policies/host-lanes-v2.md')return validateAllocationPolicy(bytes.toString('utf8'));
    if(name.startsWith('content/_entry-codes/projects/')) {
      if(data.type!=='entry_code_project'||!validEntryPrefix(data.prefix)||name!==`content/_entry-codes/projects/${data.project}.md`||!data.project?.match(/^[a-z0-9][a-z0-9-]*$/))fail(422,'Invalid project prefix reservation.');
    } else {
      const p=parseEntryCode(data.code);
      if(data.type!=='entry_code_reservation'||!p||![`content/_entry-codes/reservations/${data.code}.md`,`content/_entry-codes/sequential/reservations/${data.code}.md`].includes(name)||data.prefix!==p.prefix||data.category!==p.category||data.number!==p.number||!/^[A-Za-z0-9_-]{1,100}$/.test(data.entry_id||'')||!data.project?.match(/^[a-z0-9][a-z0-9-]*$/))fail(422,'Invalid entry reference reservation.');
    }
    if(data.request_id&&!/^[a-f0-9-]{36}$/.test(data.request_id))fail(422,'Invalid reservation request identity.');
    return data;
  }
}

export function validateAllocationPolicy(raw) {
  const {data}=matter(raw);
  if(data.type==='entry_code_allocation_policy'&&data.version===3&&data.mode==='sequential'&&data.authority==='linux'&&data.ledger==='sequential')return data;
  if(data.type!=='entry_code_allocation_policy'||data.version!==2||!Number.isSafeInteger(data.boundary)||data.boundary<0||data.boundary>Number.MAX_SAFE_INTEGER-3||JSON.stringify(data.lanes)!==JSON.stringify({linux:1,mac:2,white:0}))fail(422,'Invalid three-host allocation policy.');
  return data;
}
