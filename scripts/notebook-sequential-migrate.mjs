import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {NotebookStore,atomicWrite,digest,fail} from '../app/server/storage.mjs';
import matter from '../app/server/markdown.mjs';

export const sequentialPolicy=()=>matter.stringify('# Shared entry numbering\n\nLinux assigns one consecutive project/category sequence. Other hosts preserve the number or save Number pending until synchronization. Versions and host copies never allocate a number.\n',{type:'entry_code_allocation_policy',version:3,mode:'sequential',authority:'linux',ledger:'sequential'});

export function migrateSequential(root,{expectedLedger,corrections=[]}={}){
 root=path.resolve(root);
 if(!fs.existsSync(path.join(root,'config/write-pause.json')))fail(423,'Pause writes before migration.');
 const store=new NotebookStore(root),oldFile=store.codes.policyFile,oldRaw=fs.readFileSync(oldFile,'utf8');
 if(store.codes.policy().version===3)return {alreadyMigrated:true,policyHash:digest(oldRaw)};
 const ledger=store.codes.reservations().sort((a,b)=>a.code.localeCompare(b.code));
 const ledgerHash=digest(JSON.stringify(ledger));
 if(expectedLedger!==ledgerHash)fail(409,'The ledger changed; converge all hosts before migration.');
 for(const c of corrections){
  const note=store.get(c.id),from=ledger.find(r=>r.code===c.from&&r.entry_id===c.id),parsed=store.codes.validateRecord(`content/_entry-codes/reservations/${c.to}.md`,Buffer.from(matter.stringify('# Replacement reservation\n',{...from,code:c.to,number:Number(c.to.split('_').at(-1))})));
  if(!from||note.entry_code!==c.from||ledger.some(r=>r.code===c.to)||parsed.prefix!==from.prefix||parsed.category!==from.category)fail(409,'The requested correction is not safe.');
 }
 const base=path.join(store.codes.root,'sequential/reservations'),all=[...ledger.filter(r=>!corrections.some(c=>c.from===r.code)),...corrections.map(c=>({...ledger.find(r=>r.code===c.from),code:c.to,number:Number(c.to.split('_').at(-1))}))];
 // Original records and policy are retained verbatim; the new namespace is the active sequence.
 for(const record of all){const file=path.join(base,record.code+'.md'),raw=matter.stringify('# Shared entry reference reservation\n\nVersions and copies preserve this assignment.\n',record);if(fs.existsSync(file)&&fs.readFileSync(file,'utf8')!==raw)fail(409,'A partial migration has a different reservation.');atomicWrite(file,raw,0o644);}
 atomicWrite(path.join(store.codes.root,'policies/host-lanes-v2.md'),oldRaw,0o644);
 atomicWrite(path.join(root,'config/sequential-numbering-migration.json'),JSON.stringify({corrections,ledgerHash},null,2)+'\n');
 atomicWrite(oldFile,sequentialPolicy(),0o644);
 return {policyHash:digest(sequentialPolicy()),ledgerHash,reservations:all.length,corrections};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [command,root,manifestFile]=process.argv.slice(2);
 if(command==='inspect'){const store=new NotebookStore(root),ledger=store.codes.reservations().sort((a,b)=>a.code.localeCompare(b.code));console.log(JSON.stringify({ledgerHash:digest(JSON.stringify(ledger)),count:ledger.length}));}
 else if(command==='apply')console.log(JSON.stringify(migrateSequential(root,JSON.parse(fs.readFileSync(manifestFile,'utf8')))));
 else throw new Error('Use inspect ROOT or apply ROOT MANIFEST_JSON');
}
