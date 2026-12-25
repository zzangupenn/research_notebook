#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), command = args.shift(), id = args[0]?.startsWith('--') ? null : args.shift();
const option = name => { const n = args.indexOf('--' + name); return n < 0 ? undefined : args[n + 1]; };
const localProject = fs.existsSync(path.join(root, 'config/access.json')) && fs.existsSync(path.join(root, '.state/assistant.key'));
const base = (process.env.NOTEBOOK_URL || 'http://127.0.0.1:4177').replace(/\/$/, '');
const endpoint = new URL(base), loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
if (endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) throw new Error('Use HTTPS for a remote notebook.');
const key = process.env.NOTEBOOK_TOKEN || (process.env.NOTEBOOK_TOKEN_FILE ? fs.readFileSync(process.env.NOTEBOOK_TOKEN_FILE, 'utf8').trim() : loopback && localProject ? fs.readFileSync(path.join(root, '.state/assistant.key'), 'utf8').trim() : null);
const headers = key ? { Authorization: `Bearer ${key}` } : {};
async function request(route, body, extra = {}) {
  const response = await fetch(base + '/api' + route, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const result = await response.json(); if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status }); return result;
}
let rpcId = 0, initialized = false;
async function rpc(method, params) {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(90000) });
  const result = await response.json(); if (!response.ok || result.error) throw new Error(result.error?.message || result.error || 'Notebook tool request failed.'); return result.result;
}
async function tool(name, args) {
  if (!initialized) { await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'notebook-client', version: '1.0.0' } }); initialized = true; }
  const result = await rpc('tools/call', { name, arguments: args });
  let data = result.structuredContent; if (!data) { try { data = JSON.parse(result.content[0].text); } catch { data = { error: result.content[0].text }; } } if (result.isError) throw new Error(data.error); return data;
}
async function mutation(name, args) {
  const requestId = option('request-id') || randomUUID();
  // A specified ID is safe to retry without rereading a newer hash first.
  if (option('request-id')) {
    const receipt = await tool('notebook_request_status', { requestId });
    if (receipt.status !== 'unknown') throw new Error(`Request ${requestId} already has status ${receipt.status}. Use request-status to inspect its original result. A new ID means a new operation.`);
  }
  console.error(`Notebook request ID: ${requestId}`);
  return tool(name, { ...args, requestId });
}
function requireLocalFiles() { if (!loopback || !localProject) throw new Error('Coordinated file editing is available on the notebook host only. From another device, use append/section/replace or the browser.'); }
const input = async () => { if (option('text') !== undefined) return option('text'); let data = ''; for await (const part of process.stdin) data += part; return data; };
const output = data => console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
const journalEndpoint = '/experiment-journal';
function writeJournalFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(temporary, { force: true }); }
}
async function journalCommand() {
  const action = option('action') || 'read', title = option('title') || id;
  const runId = option('run-id'), requestId = option('request-id') || randomUUID();
  const outbox = path.join(root, '.state', 'experiment-journal', 'outbox');
  const send = (name, payload) => request(journalEndpoint + '/' + name, payload);
  if (action === 'list') {
    const filters = Object.fromEntries(['project', 'from', 'to', 'status'].map(name => [name, option(name)]).filter(([, value]) => value));
    return request(journalEndpoint + '?' + new URLSearchParams(filters));
  }
  if (action === 'replay') {
    requireLocalFiles();
    const pending = fs.existsSync(outbox) ? fs.readdirSync(outbox).filter(name => /^[a-zA-Z0-9._-]+\.json$/.test(name)) : [];
    const events = pending.map(name => {
      const file = path.join(outbox, name);
      return { file, body: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }).sort((a, b) => Date.parse(a.body.eventAt) - Date.parse(b.body.eventAt));
    const items = [], failures = [];
    for (const event of events) {
      try { items.push(await send('status', event.body)); fs.rmSync(event.file, { force: true }); }
      catch (error) {
        // A newer event can already have been saved by another launcher call.
        const current = error.status === 409 && await send('read', { title: event.body.title }).catch(() => null);
        if (current?.id === event.body.runId && Date.parse(current.eventAt) > Date.parse(event.body.eventAt)) fs.rmSync(event.file, { force: true });
        else failures.push({ title: event.body.title, requestId: event.body.requestId, error: error.message });
      }
    }
    if (failures.length) process.exitCode = 1;
    return { items, failures };
  }
  if (action === 'read') return send('read', { title: title || undefined, journalId: option('journal-id'), artifact: option('artifact'), revision: option('revision') });
  if (!title) throw new Error('Supply the exact experiment title with --title.');
  if (action === 'progress') return send('progress', { title, runId });
  if (action === 'publish') {
    requireLocalFiles();
    const file = option('file');
    if (!file) throw new Error('Supply the current Progress Markdown file with --file.');
    const markdown = fs.readFileSync(file);
    if (markdown.length > 512 * 1024) throw new Error('Keep report Markdown under 512 KiB.');
    return send('publish', { title, runId, markdown: markdown.toString('utf8') });
  }
  console.error(`Notebook request ID: ${requestId}`);
  if (action === 'reserve') return send(action, { title, project: option('project'), requestId });
  if (action === 'release') return send(action, { title, runId, requestId });
  if (action === 'analysis' || action === 'archive') {
    const file = option('file');
    if (!file) throw new Error('Supply the Markdown for this report section with --file.');
    const field = action === 'analysis' ? 'expectedAnalysis' : 'expectedArchive';
    const flag = action === 'analysis' ? 'expected-analysis' : 'expected-archive';
    const prior = option(flag);
    if (!prior) throw new Error(`Pass --${flag} with the latest revision hash, or null for the first publication.`);
    const saved = await send(action, { title, markdown: fs.readFileSync(file, 'utf8'), [field]: prior === 'null' ? null : prior, requestId });
    const current = await send('read', { title });
    const revision = row => action === 'analysis' ? row.analysis : row.progressArchive?.revision;
    if (!revision(saved) || revision(current) !== revision(saved)) throw new Error('The archived report changed before read-back.');
    return current;
  }
  if (action !== 'status') throw new Error('Use journal --action list/read/reserve/status/release/publish/progress/analysis/archive/replay.');
  const eventAt = option('event-at');
  if (!eventAt || !Number.isFinite(Date.parse(eventAt))) throw new Error('Supply the observed event time with --event-at, including seconds and a UTC offset.');
  const body = { title, runId, status: option('status'), eventAt, ...(option('launched-at') ? { launchedAt: option('launched-at') } : {}), ...(option('final-report-hash') ? { finalReportHash: option('final-report-hash') } : {}), requestId };
  let file;
  if (loopback && localProject && /^[a-zA-Z0-9_-]{8,160}$/.test(requestId)) {
    file = path.join(outbox, requestId + '.json');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== JSON.stringify(body)) throw new Error('Use the original payload for this queued request ID.');
    writeJournalFile(file, JSON.stringify(body));
  }
  const result = await send(action, body);
  if (file) fs.rmSync(file, { force: true });
  return result;
}

try {
  if (command === 'login') { requireLocalFiles(); const key = fs.readFileSync(path.join(root, '.state/local-login.key'), 'utf8').trim(); output(base + '/#key=' + key); }
  else if (command === 'doctor') { const session = await request('/session'); if (!session.authenticated) throw new Error('Notebook did not recognize this device. Connect to your tailnet and check notebook access.'); const projects = await tool('notebook_list_projects', {}); output({ ok: true, endpoint: base, identity: session.user.login, projects: projects.items.length, tools: 'connected' }); }
  else if (command === 'request-status') output(await tool('notebook_request_status', { requestId: id || option('request-id') }));
  else if (command === 'projects') output(await request('/projects'));
  else if (command === 'list' || command === 'search') { const query = new URLSearchParams(); if (option('project')) query.set('project', option('project')); if (option('type')) query.set('type', option('type')); if (command === 'search') query.set('q', id || option('query') || ''); output(await request('/notes?' + query)); }
  else if (command === 'get') { const note = await request('/notes/' + encodeURIComponent(id)); output(option('format') === 'json' ? note : note.raw); }
  else if (command === 'journal') output(await journalCommand());
  else if (command === 'review') {
    const action = option('action') || 'read';
    const names = { start: 'start', read: 'read', status: 'status', join: 'join', wait: 'wait', claim: 'claim', draft: 'draft', sign: 'sign', entry_edit: 'entry_edit', summary: 'summary' };
    if (!Object.hasOwn(names, action)) throw new Error('Use review --action start/read/status/join/wait/claim/draft/sign/entry_edit/summary.');
    const parameters = option('input-file') ? JSON.parse(fs.readFileSync(option('input-file'), 'utf8')) : option('text') ? JSON.parse(option('text')) : {};
    const name = 'notebook_review_' + names[action];
    if(action==='wait' && args.includes('--continuous')) {
      let cursor=parameters.cursor,failures=0;
      while(true){
        try {
          const signal=await tool(name,{...parameters,id,cursor});failures=0;cursor=signal.cursor;
          if(signal.status==='waiting')continue;
          if(signal.status==='needs_attention'){
            const fresh=await tool('notebook_review_read',{id,participantToken:parameters.participantToken});cursor=fresh.cursor;
            if(fresh.turn.status==='needs_attention'){output(signal);break;}
            continue;
          }
          if(signal.status==='disconnected')throw new Error('Review host is restarting.');
          output(signal);break;
        } catch(error){if(++failures>5)throw error;await new Promise(resolve=>setTimeout(resolve,Math.min(10000,1000*2**(failures-1))));const fresh=await tool('notebook_review_read',{id,participantToken:parameters.participantToken}).catch(()=>null);if(fresh)cursor=fresh.cursor;}
      }
    }else output(await (['read', 'status', 'wait'].includes(action) ? tool(name, { ...parameters, id }) : mutation(name, { ...parameters, id })));
  }
  else if (command === 'create') output(await mutation('notebook_create', { title: option('title'), project: option('project') || 'general', type: option('type') || 'note', ...(option('body-file') ? { body: fs.readFileSync(option('body-file'), 'utf8') } : {}) }));
  else if (['append', 'replace', 'section', 'metadata'].includes(command)) { const note = await request('/notes/' + encodeURIComponent(id)); const text = await input(); output(await mutation(command === 'append' ? 'notebook_append' : 'notebook_edit', { id, ...(command === 'append' ? {} : { operation: command }), expectedHash: option('expected-hash') || note.hash, ...(command === 'metadata' ? { metadata: JSON.parse(text) } : { text, ...(option('section') ? { section: option('section') } : {}) }) })); }
  else if (command === 'attach') { const filename = option('file'); if (!filename) throw new Error('Use attach NOTE_ID --file path/to/paper.pdf'); const file = fs.readFileSync(filename); if (file.length > 10 * 1024 * 1024) throw new Error('Tool uploads must be at most 10 MiB. Use the browser for larger files.'); output(await mutation('notebook_attach', { id, filename: path.basename(filename), data: file.toString('base64') })); }
  else if (command === 'history') output(await request(`/notes/${id}/history`));
  else if (command === 'begin-file-edit') { requireLocalFiles(); const session = await request(`/notes/${id}/file-edit`, {}); const note = await request(`/notes/${id}`); output({ ...session, path: path.join(root, 'content', note.relativePath) }); }
  else if (command === 'finish-file-edit') { requireLocalFiles(); output(await request(`/notes/${id}/file-edit/finish`, { lease: args[0] || option('lease') })); }
  else if (command === 'edit-file') {
    requireLocalFiles();
    const session = await request(`/notes/${id}/file-edit`, {}), note = await request(`/notes/${id}`);
    const filename = path.resolve(root, 'content', note.relativePath);
    const [program, ...editorArgs] = (process.env.EDITOR || 'nano').split(/\s+/);
    const result = spawnSync(program, [...editorArgs, filename], { stdio: 'inherit' });
    try { await request(`/notes/${id}/file-edit/finish`, { lease: session.lease }); } catch (error) { console.error(`Fix the Markdown, then run: ./notebook finish-file-edit ${id} ${session.lease}`); throw error; }
    if (result.error) throw result.error; if (result.status) process.exitCode = result.status;
  }
  else output(`Research Notebook client (Node.js 22+)\n\n./notebook doctor\n./notebook projects\n./notebook list [--project general] [--type paper]\n./notebook search "some phrase"\n./notebook get NOTE_ID [--format json]\n./notebook journal --action list [--project SLUG] [--from YYYY-MM-DD] [--to YYYY-MM-DD]\n./notebook journal --action read --journal-id SampleProject_J1\n./notebook journal --action read --title "Experiment title" [--artifact live|final|analysis|report]\n./notebook review NOTE_ID [--action read/status/start/join/wait/claim/draft/sign/entry_edit] [--input-file private-parameters.json] [--continuous]\n./notebook create --title "Today's progress" --project general --type note [--body-file note.md]\n./notebook append NOTE_ID --text "A new observation"\n./notebook section NOTE_ID --section "Next steps" --text "Compare the baseline"\n./notebook metadata NOTE_ID --text '{"tags":["planning"]}'\n./notebook replace NOTE_ID < note.md\n./notebook attach NOTE_ID --file paper.pdf\n./notebook request-status REQUEST_ID\n./notebook history NOTE_ID\n./notebook edit-file NOTE_ID  (host only)\n./notebook login  (host only)\n\nSet NOTEBOOK_URL for a tailnet endpoint; Tailscale supplies identity without copying keys.\nLocal loopback uses .state/assistant.key. Optional NOTEBOOK_TOKEN or NOTEBOOK_TOKEN_FILE supplies an explicit credential.\nWrites print a request ID; inspect request-status after a timeout before making a new operation.\nReview join returns a private participant capability: store it in a private runtime file, never in Markdown.\n`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
