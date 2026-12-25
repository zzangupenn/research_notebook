import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import MarkdownIt from 'markdown-it';
import matter from '../app/server/markdown.mjs';
import {entrySections,appendEntryText,entryWordCount} from '../app/server/entry-appendix.mjs';
import {startNotebook} from '../app/server/index.mjs';
import {entryPdfHTML} from '../app/server/entry-pdf.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const md=new MarkdownIt({html:false});
test('appendix boundaries follow real document headings, including named appendices, Setext, Unicode and CRLF',()=>{
 const body='# Example\n\nMain report.\n\n```md\n## Appendix\nNot a heading.\n```\n\n> ## Appendix\n> Quoted text.\n\n- nested\n  ## Appendix\n\n## Appendix B. Diagnostics\n\n😀 Supporting evidence.\n\n## Appendix C: Follow-up\n\nAdditional results.\n';
 for(const raw of [matter.stringify(body,{title:'Example',id:'sample'}),matter.stringify(body,{title:'Example',id:'sample'}).replace(/\n/g,'\r\n')]){
  const parts=entrySections(md,raw);assert.equal(parts.exists,true);assert.ok(parts.main.includes('Main report.'));assert.ok(parts.main.includes('Not a heading.'));assert.ok(!parts.main.includes('Supporting evidence.'));assert.equal(raw.slice(parts.from),parts.appendix);assert.match(parts.appendix,/^## Appendix B/);assert.ok(parts.appendix.includes('Appendix C'));
 }
 assert.equal(entrySections(md,'Main\n\nAppendix\n--------\n\nNotes\n').exists,true);
 assert.equal(entrySections(md,'### Appendix subsection\n\nMain body\n').exists,false);
 assert.equal(entrySections(md,'## Appendixology\n\nMain body\n').exists,false);
 assert.equal(entrySections(md,'## **Appendices**\n\nNotes\n').exists,true);
});
test('appendix writes preserve main Markdown and ordinary appends stay before appendices',()=>{
 const raw=matter.stringify('# Sample\n\nMain text.\n',{id:'sample',title:'Sample',project:'general',type:'note',author:'Retained',tags:['retained']});
 const added=appendEntryText(md,raw,'Supporting data.',{appendix:true});assert.equal(added.slice(0,raw.trimEnd().length),raw.trimEnd());assert.deepEqual(matter(added).data,matter(raw).data);assert.match(added,/## Appendix\n\nSupporting data/);
 const more=appendEntryText(md,added,'Further evidence.',{appendix:true});assert.equal((more.match(/^## Appendix$/gm)||[]).length,1);assert.ok(more.includes('Supporting data.'));
 const normal=appendEntryText(md,more,'New main result.');const parts=entrySections(md,normal);assert.ok(parts.main.includes('New main result.'));assert.ok(!parts.appendix.includes('New main result.'));assert.ok(parts.appendix.includes('Further evidence.'));
 assert.throws(()=>appendEntryText(md,'Main\n\n```\nunclosed','Evidence',{appendix:true}),/unclosed/);
 assert.equal(entryWordCount('  \n  '),0);
});
async function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'notebook-appendix-'));
 const app=await startNotebook({root,port:0});app.origins.add(`http://127.0.0.1:${app.port}`);t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const req=async(route,body)=>{const res=await fetch(`http://127.0.0.1:${app.port}/api/`+route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+app.localKey,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {...await res.json(),http:res.status};};return {app,req};
}
test('API excludes appendix and front matter from reading/excerpts, collapses safely and preserves source offsets',async t=>{
 const f=await fixture(t);let n=await f.req('notes',{title:'Appendix fixture',body:'# Appendix fixture\n\nTwo words.\n',metadata:{tags:['tag-is-retained']}});const count=n.wordCount;assert.equal(count,2);
 n=await f.req(`notes/${n.id}/edit`,{operation:'appendix',text:'## Appendix B. Evidence\n\n'+('supporting evidence '.repeat(600)),expectedHash:n.hash});assert.equal(n.http,200,n.error);assert.equal(n.wordCount,count);assert.equal(n.appendix.exists,true);assert.ok(n.raw.includes('supporting evidence'));assert.ok(n.metadata.tags.includes('tag-is-retained'));
 assert.match(n.html,/<details class="entry-appendix"><summary>Appendix<\/summary>/);assert.doesNotMatch(n.html,/<details[^>]*open/);assert.doesNotMatch(n.excerptHtml,/supporting evidence/);assert.doesNotMatch(n.excerpt,/supporting evidence/);
 const ranges=[...n.html.matchAll(/<p[^>]*data-source-from="(\d+)"[^>]*data-source-to="(\d+)"/g)];assert.equal(ranges.length,2);assert.ok(n.raw.slice(Number(ranges[1][1]),Number(ranges[1][2])).startsWith('supporting evidence'));
 const stale=await f.req(`notes/${n.id}/edit`,{operation:'appendix',text:'stale write',expectedHash:'0'.repeat(64)});assert.equal(stale.http,409);
 const pdf=entryPdfHTML({note:n,attachment:()=>{throw new Error();}});assert.match(pdf,/<details class="entry-appendix" open>/);assert.ok(pdf.includes('supporting evidence'));assert.ok(pdf.includes(n.entryCode));assert.doesNotMatch(pdf,/<div class="meta">Notebook<\/div>/);
 const started=await f.req(`notes/${n.id}/review/start`,{requestId:randomUUID(),settings:{maxRounds:1}});assert.equal(started.http,200,started.error);
 assert.equal((await f.req(`notes/${n.id}/edit`,{operation:'appendix',text:'locked',expectedHash:n.hash})).http,423);
});
test('MCP appendix writes are discoverable, revision checked and idempotent with raw Markdown read-back',async t=>{
 const f=await fixture(t),client=new Client({name:'appendix-test',version:'1.0.0'});await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${f.app.port}/mcp`),{requestInit:{headers:{Authorization:'Bearer '+f.app.assistantKey}}}));t.after(()=>client.close());
 const tools=(await client.listTools()).tools;assert.ok(tools.find(x=>x.name==='notebook_edit').inputSchema.properties.operation.enum.includes('appendix'));assert.ok(tools.find(x=>x.name==='notebook_review_entry_edit').inputSchema.properties.operation.enum.includes('appendix'));
 const n=await f.req('notes',{title:'Agent appendix fixture',body:'Main report.\n'}),args={id:n.id,operation:'appendix',text:'Additional experiment details.',expectedHash:n.hash,requestId:randomUUID()};
 const read=result=>{assert.equal(result.isError,undefined,JSON.stringify(result.structuredContent));return result.structuredContent||JSON.parse(result.content[0].text);};
 const a=read(await client.callTool({name:'notebook_edit',arguments:args})),b=read(await client.callTool({name:'notebook_edit',arguments:args}));assert.equal(a.hash,b.hash);
 const saved=read(await client.callTool({name:'notebook_read',arguments:{id:n.id}}));assert.equal(saved.hash,a.hash);assert.equal(saved.raw.split('Additional experiment details.').length,2);assert.ok(saved.appendix.markdown.includes('Additional experiment details.'));
});
test('only the claimed proposer can append entry support during its rebuttal',async t=>{
 const f=await fixture(t),n=await f.req('notes',{title:'Review appendix fixture',body:'Main statement.\n'}),route=`notes/${n.id}/review/`;
 const op=async(action,input={})=>{const r=await f.req(route+action,{requestId:randomUUID(),...input});assert.equal(r.http,200,r.error);return r;};
 await op('start',{settings:{maxRounds:1}});
 const context=async token=>{const r=await op('read',token?{participantToken:token}:{});return {participantToken:token,expectedHash:r.hash,contextToken:r.contextToken,protocolHash:r.protocolHash};};
 const join=async role=>op('join',{role,name:role,capabilities:{wait:true},expectedHash:(await op('read')).hash});
 const a=(await join('reviewer')).participantToken,b=(await join('proposer')).participantToken;
 const reviewerClaim=await op('claim',await context(a));
 const rejected=await f.req(route+'edit',{...await context(a),requestId:randomUUID(),generation:reviewerClaim.generation,entryExpectedHash:n.hash,operation:'appendix',text:'Unauthorized reviewer support.'});assert.equal(rejected.http,403);
 await op('sign',{...await context(a),generation:reviewerClaim.generation,text:'Please retain supporting evidence in the appendix.'});
 const proposerClaim=await op('claim',await context(b));
 const changed=await op('edit',{...await context(b),generation:proposerClaim.generation,entryExpectedHash:n.hash,operation:'appendix',text:'Evidence added by the claimed proposer.'});assert.ok(changed.isReviewCopy);assert.match(changed.raw,/## Appendix[\s\S]*Evidence added by the claimed proposer/);assert.equal((await f.req(`notes/${n.id}`)).raw,n.raw);
 const state=await op('read');assert.equal(state.messages.length,1);assert.equal(state.turn.kind,'rebuttal');
});
