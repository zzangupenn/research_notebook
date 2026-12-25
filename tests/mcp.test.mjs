import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, digest } from '../app/server/storage.mjs';
import { ToolRequests } from '../app/server/tool-requests.mjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { setTimeout as delay } from 'node:timers/promises';

async function until(predicate) { const start = Date.now(); while (Date.now() - start < 6000) { if (await predicate()) return; await delay(25); } throw new Error('Live notebook synchronization timed out.'); }

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-mcp-'));
  const config = { owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] }, 'editor@test': { role: 'editor', projects: ['general'] } } };
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify(config));
  let instance, base;
  const start = async () => { instance = await startNotebook({ root, port: 0, paperLookup: async () => ({ lookup: { status: 'not_found', message: 'Fixture only.' } }) }); base = `http://127.0.0.1:${instance.port}`; instance.origins.add(base); };
  await start();
  t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const connect = async (login = 'owner@test', headers = {}) => {
    const client = new Client({ name: 'notebook-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { 'Tailscale-User-Login': login, ...headers } } }));
    t.after(() => client.close()); return client;
  };
  return { root, config, connect, get base() { return base; }, get instance() { return instance; }, async restart() { await instance.close(); await start(); } };
}
const call = async (client, name, args = {}) => { const result = await client.callTool({ name, arguments: args }); let data = result.structuredContent; if (!data) { try { data = JSON.parse(result.content[0].text); } catch { data = { error: result.content[0].text }; } } return { ...data, isError: !!result.isError }; };

test('MCP authenticates every request, rejects hostile origins/hosts, and exposes no owner tools', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.base + '/mcp')).status, 401);
  assert.equal((await fetch(f.base + '/mcp', { headers: { 'Tailscale-User-Login': 'stranger@test' } })).status, 401);
  const client = await f.connect();
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 32);
  const creation = tools.tools.find(tool => tool.name === 'notebook_create');
  assert.match(creation.description, /metadata\.pdf_url/);
  assert.match(creation.inputSchema.properties.metadata.description, /verified direct online PDF/);
  assert.ok(tools.tools.every(tool => !/delete|restore|settings|access|create_project/.test(tool.name)));
  assert.ok(tools.tools.find(tool => tool.name === 'notebook_append').annotations.idempotentHint);
  assert.equal((await call(client, 'notebook_delete', { id: 'welcome' })).isError, true);
  assert.equal((await call(client, 'notebook_list_projects')).items.length, 2);
  const badOrigin = await fetch(f.base + '/mcp', { method: 'POST', headers: { 'Tailscale-User-Login': 'owner@test', Origin: 'https://evil.test', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(badOrigin.status, 403);
  const badHost = await new Promise((resolve, reject) => { const req = http.request(f.base + '/mcp', { method: 'POST', headers: { 'Tailscale-User-Login': 'owner@test', Host: 'evil.test', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end('{}'); });
  assert.equal(badHost, 403);
  const login = await fetch(f.base + '/api/session', { method: 'POST', headers: { Origin: f.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: f.instance.localKey }) });
  assert.equal((await fetch(f.base + '/mcp', { headers: { Cookie: login.headers.get('set-cookie').split(';')[0] } })).status, 401);
  f.config.owner = 'changed@test'; atomicWrite(path.join(f.root, 'config/access.json'), JSON.stringify(f.config));
  await assert.rejects(() => call(client, 'notebook_list_projects'), /authorized tailnet/);
});

test('MCP writes real Markdown, rejects stale races, and deduplicates across clients and restarts', async t => {
  const f = await fixture(t), a = await f.connect(), b = await f.connect();
  const create = { requestId: randomUUID(), title: 'MCP durable fixture', project: 'general', type: 'note', body: '# MCP durable fixture\n\n## Findings\n\nInitial.\n', metadata: { custom_field: 'preserved' } };
  const [note, same] = await Promise.all([call(a, 'notebook_create', create), call(b, 'notebook_create', create)]);
  assert.equal(note.isError, false); assert.equal(note.id, same.id);
  assert.match(note.url, /\/#\/note\//); assert.equal(note.hash, note.savedHash);
  const append = { id: note.id, requestId: randomUUID(), expectedHash: note.hash, text: 'A single observation.' };
  const [one, replay] = await Promise.all([call(a, 'notebook_append', append), call(b, 'notebook_append', append)]);
  assert.equal(one.hash, replay.hash); assert.ok(one.replayed || replay.replayed);
  assert.equal((one.raw.match(/A single observation/g) || []).length, 1);
  assert.equal((await call(a, 'notebook_append', { ...append, requestId: randomUUID(), text: 'Stale write.' })).status, 409);
  assert.equal((await call(a, 'notebook_append', { ...append, text: 'Different payload.' })).status, 409);
  const edit = await call(a, 'notebook_edit', { id: note.id, requestId: randomUUID(), expectedHash: one.hash, operation: 'section', section: 'Findings', text: 'Replacement finding.' });
  assert.equal(edit.isError, false); assert.equal(edit.metadata.custom_field, 'preserved'); assert.match(edit.raw, /Replacement finding/);
  const changed = await call(a, 'notebook_edit', { id: note.id, requestId: randomUUID(), expectedHash: edit.hash, operation: 'metadata', metadata: { tags: ['mcp'], pinned: true } });
  assert.equal(changed.isError, false); assert.equal(changed.metadata.custom_field, 'preserved');
  assert.equal(fs.readFileSync(path.join(f.root, 'content', changed.relativePath), 'utf8'), changed.raw);
  const found = await call(a, 'notebook_search', { query: '#mcp' }); assert.ok(found.items.some(item => item.id === note.id));
  const history = await call(a, 'notebook_history', { id: note.id }); assert.ok(history.items.length);
  assert.match((await call(a, 'notebook_read_revision', { id: note.id, key: history.items[0].key })).raw, /MCP durable fixture/);
  await a.close(); await b.close(); await f.restart(); const c = await f.connect();
  const retried = await call(c, 'notebook_append', append); assert.equal(retried.replayed, true); assert.equal(retried.hash, one.hash);
  const current = await call(c, 'notebook_read', { id: note.id }); assert.equal(current.hash, changed.hash);
  const status = await call(c, 'notebook_request_status', { requestId: append.requestId }); assert.equal(status.status, 'complete');
});

test('MCP paginates search consistently and offers metadata and exact section reads', async t => {
  const f = await fixture(t), owner = await f.connect(), reader = await f.connect('reader@test');
  const create = async (title, body) => call(owner, 'notebook_create', { requestId: randomUUID(), title, body });
  const body = '# Compact fixture\n\n```md\n## Findings\nFake heading.\n```\n\n## Findings\n\nActual section.\n\n### Details\n\nNested text.\n\n## Methods\n\nExcluded text.\n';
  const target = await create('Compact fixture', body);
  const other = await create('Second compact fixture', 'Short second entry.');
  assert.equal(target.isError, false);
  assert.equal(other.isError, false);
  const pinned = await call(owner, 'notebook_edit', { id: target.id, requestId: randomUUID(), expectedHash: target.hash, operation: 'metadata', metadata: { pinned: true, custom: 'value' } });
  assert.equal(pinned.isError, false);
  const complete = await call(owner, 'notebook_search', { query: 'compact fixture' });
  assert.equal(complete.total, 2);
  assert.equal(complete.items[0].id, target.id);
  for (let offset = 0; offset < 2; offset++) {
    const page = await call(owner, 'notebook_search', { query: 'compact fixture', offset, limit: 1 });
    assert.equal(page.total, 2);
    assert.deepEqual(page.items, complete.items.slice(offset, offset + 1));
  }
  const full = await call(owner, 'notebook_read', { id: target.id });
  assert.deepEqual(await call(owner, 'notebook_read', { id: target.id, mode: 'full' }), full);
  assert.match(full.raw, /Excluded text/);
  const metadata = await call(owner, 'notebook_read', { id: target.id, mode: 'metadata' });
  assert.equal(metadata.metadata.custom, 'value');
  const section = await call(owner, 'notebook_read', { id: target.id, mode: 'section', section: 'Findings' });
  assert.equal(section.markdown, '## Findings\n\nActual section.\n\n### Details\n\nNested text.');
  for (const compact of [metadata, section]) {
    assert.equal(compact.raw, undefined);
    assert.equal(compact.excerptHtml, undefined);
    assert.equal(compact.hash, full.hash);
    assert.equal(compact.savedHash, full.savedHash);
  }
  assert.equal((await call(owner, 'notebook_read', { id: target.id, mode: 'section', section: 'Missing' })).status, 404);
  assert.equal((await call(owner, 'notebook_read', { id: target.id, mode: 'section' })).status, 422);
  assert.equal((await call(owner, 'notebook_read', { id: target.id, section: 'Findings' })).status, 422);
  assert.equal((await call(reader, 'notebook_read', { id: target.id, mode: 'section', section: 'Findings' })).status, 404);
  const saved = await call(owner, 'notebook_edit', { id: target.id, requestId: randomUUID(), expectedHash: section.hash, operation: 'section', section: 'Findings', text: 'Updated using the compact read.' });
  assert.equal(saved.isError, false);
  assert.match(saved.raw, /Updated using the compact read/);
  assert.match(saved.raw, /Excluded text/);
});

test('MCP preserves project/reader limits, validates inputs and handles bounded private attachments', async t => {
  const f = await fixture(t), owner = await f.connect(), reader = await f.connect('reader@test'), editor = await f.connect('editor@test');
  const note = await call(owner, 'notebook_create', { requestId: randomUUID(), title: 'Private paper', project: 'inbox', type: 'paper' });
  assert.equal((await call(editor, 'notebook_read', { id: note.id })).status, 403);
  assert.equal((await call(reader, 'notebook_create', { requestId: randomUUID(), title: 'Forbidden' })).status, 403);
  assert.ok(!(await call(editor, 'notebook_search')).items.some(item => item.id === note.id));
  assert.equal((await call(owner, 'notebook_attach', { id: note.id, requestId: randomUUID(), filename: 'a.pdf', data: 'not base64!' })).isError, true);
  const args = { id: note.id, requestId: randomUUID(), filename: 'paper.pdf', data: Buffer.from('%PDF-1.4\nFixture\n%%EOF').toString('base64') };
  const attached = await call(owner, 'notebook_attach', args); assert.equal(attached.isError, false); assert.ok(attached.note.pdf_file); assert.equal(attached.note.source_lookup.status, 'not_found');
  const again = await call(owner, 'notebook_attach', args); assert.equal(again.path, attached.path); assert.equal(again.replayed, true);
  assert.equal((await fetch(attached.fileUrl)).status, 401);
  const read = await fetch(attached.fileUrl, { headers: { 'Tailscale-User-Login': 'owner@test' } }); assert.equal(read.status, 200); assert.match(await read.text(), /^%PDF/);
  const video = await call(owner, 'notebook_attach', { id: note.id, requestId: randomUUID(), filename: 'demo [one].mp4', data: Buffer.from('Video fixture bytes').toString('base64') });
  assert.equal(video.isError, false); assert.equal(video.isVideo, true); assert.match(video.markdown, /^\[demo \\\[one\\\]\.mp4\]\(\.\.\/attachments\//);
  const latest = await call(owner, 'notebook_read', { id: note.id });
  const withVideo = await call(owner, 'notebook_append', { id: note.id, requestId: randomUUID(), expectedHash: latest.hash, text: video.markdown }); assert.equal(withVideo.isError, false);
  const videoBytes = await fetch(video.fileUrl, { headers: { 'Tailscale-User-Login': 'owner@test', Range: 'bytes=0-4' } }); assert.equal(videoBytes.status, 206); assert.equal(videoBytes.headers.get('content-type'), 'video/mp4');
  assert.equal((await call(owner, 'notebook_read_revision', { id: note.id, key: '../../config/access.json' })).isError, true);
  const small = await call(owner, 'notebook_create', { requestId: randomUUID(), title: 'Race test' });
  const results = await Promise.all(['one', 'two'].map(text => call(owner, 'notebook_append', { id: small.id, requestId: randomUUID(), expectedHash: small.hash, text })));
  assert.equal(results.filter(result => !result.isError).length, 1); assert.equal(results.find(result => result.isError).status, 409);
});

test('an interrupted receipt never executes again and operation IDs are scoped to the caller', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-receipt-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let requests = new ToolRequests(root), count = 0; const actor = { login: 'owner' }, requestId = randomUUID();
  await assert.rejects(() => requests.run(actor, requestId, 'append', { id: 'note' }, async () => { count++; throw new Error('Lost after save'); }));
  requests = new ToolRequests(root);
  await assert.rejects(() => requests.run(actor, requestId, 'append', { id: 'note' }, async () => { count++; }), /interrupted/);
  assert.equal(count, 1); assert.equal(requests.status(actor, requestId).status, 'pending');
  assert.equal(requests.status({ login: 'other' }, requestId).status, 'unknown');
});

test('MCP edits reach two live browser documents and preserve their concurrent text', async t => {
  const f = await fixture(t), client = await f.connect();
  const created = await call(client, 'notebook_create', { requestId: randomUUID(), title: 'MCP and browser collaboration' });
  const note = await (await fetch(f.base + '/api/notes/' + created.id, { headers: { Authorization: 'Bearer ' + f.instance.assistantKey } })).json();
  class Socket extends WebSocket { constructor(url) { super(url, { headers: { Authorization: 'Bearer ' + f.instance.assistantKey, Origin: f.base } }); } }
  const browsers = [0, 1].map(() => { const doc = new Y.Doc(); const provider = new HocuspocusProvider({ url: f.base.replace('http', 'ws') + '/collaboration', name: note.documentName, document: doc, WebSocketPolyfill: Socket }); return { doc, provider }; });
  t.after(() => { for (const browser of browsers) { browser.provider.destroy(); browser.doc.destroy(); } });
  await until(() => browsers.every(browser => browser.provider.isSynced));
  browsers[0].doc.getText('markdown').insert(note.raw.length, '\nBrowser observation.\n');
  await until(() => browsers.every(browser => browser.doc.getText('markdown').toString().includes('Browser observation.')));
  const latest = await call(client, 'notebook_read', { id: note.id });
  const compact = await call(client, 'notebook_read', { id: note.id, mode: 'metadata' });
  assert.equal(compact.hash, latest.hash);
  assert.equal(compact.hash, digest(latest.raw));
  const saved = await call(client, 'notebook_append', { id: note.id, requestId: randomUUID(), expectedHash: latest.hash, text: 'MCP observation.' });
  assert.equal(saved.isError, false);
  await until(() => browsers.every(browser => browser.doc.getText('markdown').toString() === saved.raw));
  assert.match(saved.raw, /Browser observation/); assert.match(saved.raw, /MCP observation/);
  assert.equal(fs.readFileSync(path.join(f.root, 'content', saved.relativePath), 'utf8'), saved.raw);
});

test('the standalone client works outside the project with a supplied credential and denies remote file editing', async t => {
  const f = await fixture(t), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-client-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const downloaded = await fetch(f.base + '/api/client/notebook.mjs', { headers: { Authorization: 'Bearer ' + f.instance.assistantKey } });
  assert.equal(downloaded.status, 200); const file = path.join(dir, 'notebook.mjs'); fs.writeFileSync(file, await downloaded.text());
  const env = { ...process.env, NOTEBOOK_URL: f.base, NOTEBOOK_TOKEN: f.instance.assistantKey };
  const run = args => promisify(execFile)(process.execPath, [file, ...args], { cwd: dir, env });
  const doctor = JSON.parse((await run(['doctor'])).stdout); assert.equal(doctor.ok, true); assert.equal(doctor.tools, 'connected');
  const created = JSON.parse((await run(['create', '--title', 'Portable client'])).stdout); assert.ok(created.id);
  const updated = JSON.parse((await run(['append', created.id, '--text', 'From a different folder.'])).stdout); assert.match(updated.raw, /From a different folder/); assert.equal(updated.hash, digest(updated.raw));
  await assert.rejects(() => run(['edit-file', created.id]), /notebook host only/);
  assert.equal((await fetch(f.base + '/api/client/notebook.mjs')).status, 401);
});

test('the stdio adapter carries a real MCP client through initialization, discovery, reads and writes', async t => {
  const f = await fixture(t), client = new Client({ name: 'stdio-bridge-test', version: '1.0.0' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('scripts/notebook-bridge.mjs')], env: { ...env, NOTEBOOK_URL: f.base, NOTEBOOK_TOKEN: f.instance.assistantKey } }));
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools.length, 32);
  const created = await call(client, 'notebook_create', { requestId: randomUUID(), title: 'Stdio bridge fixture' });
  assert.equal(created.isError, false);
  assert.equal((await call(client, 'notebook_read', { id: created.id })).hash, created.hash);
  const appended = await call(client, 'notebook_append', { id: created.id, requestId: randomUUID(), expectedHash: created.hash, text: 'Via the adapter.' });
  assert.equal(appended.isError, false); assert.match(appended.raw, /Via the adapter/);
});

test('the cloud adapter fixes its upstream to loopback and loads only the local editor credential', async t => {
  const f = await fixture(t), client = new Client({ name: 'cloud-bridge-test', version: '1.0.0' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('scripts/notebook-cloud-bridge.mjs')], env: { ...env, NOTEBOOK_ROOT: f.root, NOTEBOOK_PORT: String(f.instance.port), NOTEBOOK_URL: 'https://invalid.example/mcp', NOTEBOOK_TOKEN: 'invalid-inherited-token', NOTEBOOK_TOKEN_FILE: '/invalid/key', NOTEBOOK_TAILSCALE_BIN: '/invalid/tailscale' } }));
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 32);
  assert.ok(tools.every(tool => !/delete|restore|settings|access|create_project/.test(tool.name)));
  const created = await call(client, 'notebook_create', { requestId: randomUUID(), title: 'Private cloud adapter fixture' });
  assert.equal(created.isError, false);
  assert.match(created.raw, /^author: notebook-assistant$/m);
  const updated = await call(client, 'notebook_append', { id: created.id, requestId: randomUUID(), expectedHash: created.hash, text: 'A verified editor write.' });
  assert.equal(updated.isError, false);
  assert.match((await call(client, 'notebook_read', { id: created.id })).raw, /A verified editor write/);
});

test('MCP task tools require deadlines and revisions, preserve project scopes and count completion activity', async t => {
  const f = await fixture(t), client = await f.connect(), reader = await f.connect('reader@test'), editor = await f.connect('editor@test');
  assert.equal((await call(client, 'notebook_todo_create', { requestId: randomUUID(), title: 'No deadline' })).isError, true);
  const task = await call(client, 'notebook_todo_create', { requestId: randomUUID(), title: 'Read the next paper', deadline: '2026-12-01' });
  assert.equal(task.isError, false); assert.match(task.raw, /deadline: '2026-12-01'/);
  assert.ok((await call(client, 'notebook_todos')).items.some(item => item.id === task.id));
  const requestId = randomUUID(), input = { id: task.id, requestId, expectedHash: task.hash, completed: true };
  const done = await call(client, 'notebook_todo_update', input); assert.equal(done.completed, true);
  assert.equal((await call(client, 'notebook_todo_update', input)).replayed, true);
  assert.equal((await call(client, 'notebook_request_status', { requestId })).status, 'complete');
  assert.equal((await call(reader, 'notebook_todo_update', { ...input, requestId: randomUUID() })).status, 403);
  const hidden = await call(client, 'notebook_todo_create', { requestId: randomUUID(), title: 'Private task', deadline: '2026-12-01', project: 'inbox' });
  assert.equal((await call(editor, 'notebook_todo_read', { id: hidden.id })).status, 403);
  assert.equal((await call(client, 'notebook_todo_update', { id: task.id, requestId: randomUUID(), expectedHash: task.hash, title: 'Stale' })).status, 409);
  assert.equal(f.instance.store.activity(2026, () => true).todoTotal, 1);
});

test('assistant tools move notes and tasks with the same mutation receipts and project boundaries', async t => {
  const f = await fixture(t), owner = await f.connect(), scoped = await f.connect('editor@test');
  const note = await call(owner, 'notebook_create', { requestId: randomUUID(), project: 'general', type: 'note', title: 'Move via tool', body: '# Move via tool\n\nEvidence.\n' });
  const input = { id: note.id, requestId: randomUUID(), expectedHash: note.hash, operation: 'move', project: 'inbox' };
  assert.equal((await call(scoped, 'notebook_edit', input)).status, 403);
  const moved = await call(owner, 'notebook_edit', { ...input, requestId: randomUUID() });
  assert.equal(moved.isError, false, moved.error); assert.equal(moved.project, 'inbox'); assert.equal(moved.id, note.id);
  assert.equal((await call(scoped, 'notebook_read', { id: note.id })).status, 403);
  const task = await call(owner, 'notebook_todo_create', { requestId: randomUUID(), title: 'Task tool move', deadline: '2026-12-01', project: 'general' });
  const patch = { id: task.id, expectedHash: task.hash, requestId: randomUUID(), project: 'inbox' };
  assert.equal((await call(scoped, 'notebook_todo_update', patch)).status, 403);
  const saved = await call(owner, 'notebook_todo_update', { ...patch, requestId: randomUUID() }); assert.equal(saved.isError, false, saved.error); assert.equal(saved.project, 'inbox');
});
