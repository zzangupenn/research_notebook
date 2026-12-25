#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import matter from '../app/server/markdown.mjs';
import {atomicWrite,NotebookStore,fail} from '../app/server/storage.mjs';
import {validateAllocationPolicy} from '../app/server/entry-codes.mjs';

export function allocationInventory(root){
 const folder=path.join(root,'content/_entry-codes/reservations');
 const records=fs.existsSync(folder)?fs.readdirSync(folder).filter(f=>f.endsWith('.md')).sort().map(f=>{
  const raw=fs.readFileSync(path.join(folder,f));const {data}=matter(raw.toString());
  if(!Number.isSafeInteger(data.number)||data.number<1||data.type!=='entry_code_reservation')fail(422,'Invalid reservation ledger.');
  return {file:f,number:data.number,hash:createHash('sha256').update(raw).digest('hex')};
 }):[];
 return {boundary:Math.max(0,...records.map(r=>r.number)),digest:createHash('sha256').update(JSON.stringify(records)).digest('hex'),count:records.length};
}
export function migrateOffline({root,host,boundary,expectedLedger}){
 if(!['linux','mac','white'].includes(host))fail(400,'Choose linux, mac or white.');
 if(!fs.existsSync(path.join(root,'config/write-pause.json')))fail(423,'Stop the service and place config/write-pause.json before migration.');
 const inventory=allocationInventory(root);
 if(inventory.digest!==expectedLedger||!Number.isSafeInteger(boundary)||boundary<inventory.boundary)fail(409,'Ledger changed or migration boundary is too low. Reconcile every writer first.');
 const target=path.join(root,'content/_entry-codes/allocation-policy.md');
 const raw=matter.stringify('# Entry reference allocation policy\n\nExisting numbers are preserved. New allocations use the host lane above the historical boundary. Never run an old two-host writer after this migration.\n',{type:'entry_code_allocation_policy',version:2,boundary,lanes:{linux:1,mac:2,white:0}});
 validateAllocationPolicy(raw);
 if(fs.existsSync(target)&&fs.readFileSync(target,'utf8')!==raw)fail(409,'An allocation policy already exists and differs.');
 // Reject uncoded entries before cutover; historical backfill must be completed first.
 const store=new NotebookStore(root);if(store.notes().some(n=>!n.entry_code))fail(423,'Complete historical entry numbering before migration.');
 atomicWrite(target,raw,0o644);
 atomicWrite(path.join(root,'config/host.json'),JSON.stringify({id:host,reviewAuthority:'linux'},null,2)+'\n');
 atomicWrite(path.join(root,'.state/three-host-cutover.json'),JSON.stringify({host,boundary,ledger:inventory,policyHash:createHash('sha256').update(raw).digest('hex'),at:new Date().toISOString()},null,2)+'\n');
 return {host,boundary,ledger:inventory,policyHash:createHash('sha256').update(raw).digest('hex')};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [command,root,host,boundary,ledger]=process.argv.slice(2);
 if(command==='inspect'&&root)console.log(JSON.stringify(allocationInventory(path.resolve(root)),null,2));
 else if(command==='apply'&&root&&host&&boundary&&ledger)console.log(JSON.stringify(migrateOffline({root:path.resolve(root),host,boundary:Number(boundary),expectedLedger:ledger}),null,2));
 else{console.error('Usage: notebook-three-host-migrate.mjs inspect ROOT | apply OFFLINE_ROOT HOST BOUNDARY EXPECTED_LEDGER_DIGEST');process.exitCode=1;}
}
