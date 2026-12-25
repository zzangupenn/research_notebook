import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import matter from 'gray-matter';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, digest } from '../app/server/storage.mjs';
import { Replica, validatePath } from '../app/server/replica.mjs';
import { mergeFile, mergeText } from '../app/server/replica-merge.mjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';

const owner = 'owner@example.test';
const fetcher = (url, options = {}) => fetch(url, { ...options, headers: { ...options.headers, 'Tailscale-User-Login': owner } });
async function pair(t) {
  const roots = [0, 1].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-replica-test-')));
  const ids = [randomUUID(), randomUUID()], key = randomUUID() + randomUUID();
  const configs = ids.map((nodeId, index) => ({ enabled: true, name: index ? 'Mac' : 'Linux', peerName: index ? 'Linux' : 'Mac', nodeId, peerNodeId: ids[1 - index], key, peerUrl: 'http://127.0.0.1:1' }));
  for (const root of roots) atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner, members: { 'reader@example.test': { role: 'reader', projects: ['general'] } } }));
  const options = index => ({ root: roots[index], port: 0, replicaConfig: configs[index], replicaFetch: fetcher, replicaManual: true, reviewAuthority: index === 0 });
  let a = await startNotebook(options(0));
  let b;
  t.after(async () => { await a.close(); if (b) await b.close(); for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
  configs[1].peerUrl = `http://127.0.0.1:${a.port}`;
  await new Replica({ root: roots[1], config: configs[1], fetcher }).bootstrap();
  b = await startNotebook(options(1)); configs[0].peerUrl = `http://127.0.0.1:${b.port}`;
  const request = async (index, route, body, headers = {}) => {
    const server = index ? b : a;
    const response = await fetch(`http://127.0.0.1:${server.port}` + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Tailscale-User-Login': owner, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json(); return { ...value, statusCode: response.status };
  };
  return { roots, configs, get a() { return a; }, get b() { return b; }, request, async restartB() { await b.close(); b = await startNotebook(options(1)); configs[0].peerUrl = `http://127.0.0.1:${b.port}`; } };
}
const edit = async (f, node, id, text) => { const note = await f.request(node, '/api/notes/' + id); const saved = await f.request(node, '/api/notes/' + id + '/edit', { operation: 'replace', expectedHash: note.hash, text }); assert.equal(saved.statusCode, 200, saved.error); return saved; };

test('three-way merging preserves independent text and metadata, and rejects ambiguous overlaps', () => {
  assert.equal(mergeText('one\n\ntwo\n', 'ONE\n\ntwo\n', 'one\n\nTWO\n'), 'ONE\n\nTWO\n');
  assert.throws(() => mergeText('hello', 'hi', 'goodbye'));
  const base = matter.stringify('# Note\n\nOne\n\nTwo\n', { id: 'note', title: 'Note', custom: 'preserved', tags: [] });
  const left = base.replace('One', 'ONE').replace('tags: []', 'tags:\n  - evidence');
  const right = base.replace('Two', 'TWO').replace('title: Note', 'title: Better');
  const merged = matter(mergeFile('content/note.md', base, left, right), {});
  assert.equal(merged.data.title, 'Better'); assert.deepEqual(merged.data.tags, ['evidence']); assert.equal(merged.data.custom, 'preserved'); assert.match(merged.content, /ONE[\s\S]*TWO/);
  assert.throws(() => mergeFile('content/file.pdf', 'base', 'local', 'peer'));
  assert.throws(() => mergeFile('content/note.md', base, null, left));
  for (const name of ['../x', 'content/../../config/access.json', '/content/x', 'content/x\\y', 'state/local-login.key', 'state/collaboration/x.json']) assert.throws(() => validatePath(name));
});

test('paired hosts exchange notes, attachments, tasks, settings and receipts without counting imported saves', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Synced research', type: 'note', project: 'general', body: '# Synced research\n\nEvidence\n' });
  const image = Buffer.from('An attachment with exact bytes');
  const form = new FormData(); form.append('file', new Blob([image], { type: 'image/png' }), 'figure.png');
  const upload = await fetch(`http://127.0.0.1:${f.a.port}/api/notes/${note.id}/attachments`, { method: 'POST', headers: { 'Tailscale-User-Login': owner }, body: form }); assert.equal(upload.status, 201);
  const attachment = await upload.json();
  const task = await f.request(1, '/api/todos', { requestId: randomUUID(), title: 'Read this paper', project: 'general', deadline: '2026-12-31' });
  const completion = { requestId: randomUUID(), expectedHash: task.hash, completed: true };
  assert.equal((await f.request(1, '/api/todos/' + task.id, completion)).statusCode, 200);
  let site = await f.request(0, '/api/site'); await f.request(0, '/api/site/appearance', { expectedHash: site.settingsHash, appearance: { ...site.appearance, reading_size: 16, activity_color: '#63c7b2', todo_color: '#b79ced' } });
  site = await f.request(1, '/api/site'); await f.request(1, '/api/site/dashboard', { expectedHash: site.dashboardHash, dashboard: { ...site.dashboard, hour12: true } });
  const record = f.b.store.recordActivity; let importedSaves = 0; f.b.store.recordActivity = (...args) => { importedSaves++; return record.apply(f.b.store, args); };
  await f.a.replica.run();
  assert.equal(importedSaves, 0);
  const imported = await f.request(1, '/api/notes/' + note.id); assert.equal(imported.raw, note.raw);
  assert.ok(fs.existsSync(path.join(f.roots[1], 'content', imported.relativePath)));
  const downloaded = await fetch(`http://127.0.0.1:${f.b.port}/api/notes/${note.id}/file?path=${encodeURIComponent(attachment.path)}`, { headers: { 'Tailscale-User-Login': owner } }); assert.equal(downloaded.status, 200); assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), image);
  assert.equal((await f.request(0, '/api/todos/' + task.id)).completed, true);
  for (const node of [0, 1]) { const saved = await f.request(node, '/api/site'); assert.equal(saved.appearance.reading_size, 16); assert.equal(saved.appearance.activity_color, '#63c7b2'); assert.equal(saved.appearance.todo_color, '#b79ced'); assert.equal(saved.dashboard.hour12, true); }
  const a = await f.request(0, '/api/dashboard/activity?year=2026'), b = await f.request(1, '/api/dashboard/activity?year=2026');
  assert.deepEqual(a, b); assert.equal(a.todoTotal, 1);
  const replay = await f.request(0, '/api/todos/' + task.id, completion); assert.equal(replay.id, task.id); assert.equal(replay.replayed, true);
  const third = await f.a.replica.run(); assert.equal(third.lastResult.conflicts, 0);
});

test('videos synchronize and remain playable after a project move and backup export', async t => {
  const f = await pair(t), bytes = Buffer.from('Video synchronization fixture with exact bytes.');
  let note = await f.request(0, '/api/notes', { title: 'Synced video', type: 'experiment', project: 'general' });
  const form = new FormData(); form.append('file', new Blob([bytes], { type: 'video/webm' }), 'experiment.webm');
  const response = await fetch(`http://127.0.0.1:${f.a.port}/api/notes/${note.id}/attachments`, { method: 'POST', headers: { 'Tailscale-User-Login': owner }, body: form });
  assert.equal(response.status, 201); const attachment = await response.json();
  note = await f.request(0, `/api/notes/${note.id}/edit`, { operation: 'append', expectedHash: note.hash, text: `[Experiment](${attachment.path})` });
  await f.a.replica.run();
  const imported = await f.request(1, `/api/notes/${note.id}`); assert.equal(imported.raw, note.raw); assert.match(imported.html, /<video\b/);
  const range = await fetch(`http://127.0.0.1:${f.b.port}/api/notes/${note.id}/file?path=${encodeURIComponent(attachment.path)}`, { headers: { 'Tailscale-User-Login': owner, Range: 'bytes=1-9' } });
  assert.equal(range.status, 206); assert.equal(range.headers.get('content-type'), 'video/webm'); assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(1, 10));
  const project = await f.request(1, '/api/projects', { title: 'Video destination' });
  const moved = await f.request(1, `/api/notes/${note.id}/move`, { requestId: randomUUID(), expectedHash: imported.hash, project: project.slug }); assert.equal(moved.statusCode, 200);
  await f.b.replica.run();
  for (const app of [f.a, f.b]) {
    const saved = app.store.get(note.id); assert.equal(saved.project, project.slug); assert.match(saved.raw, /\[Experiment\]\(\.\.\/attachments\//);
    assert.deepEqual(fs.readFileSync(app.store.attachment(note.id, attachment.path)), bytes);
  }
  const snapshot = f.b.replica.snapshot('manual'), exported = path.join(f.roots[1], 'video-export'); f.b.replica.exportBackup(snapshot.id, exported);
  const saved = f.b.store.get(note.id), exportedVideo = path.resolve(exported, 'content', path.dirname(path.relative(f.b.store.content, saved.file)), attachment.path);
  assert.deepEqual(fs.readFileSync(exportedVideo), bytes);
});

test('concurrent edits merge or remain recoverable, and resolution is revision checked and shared', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Concurrent', project: 'general', type: 'note', body: '# Concurrent\n\nFirst paragraph.\n\nLast paragraph.\n' });
  await f.a.replica.run();
  await edit(f, 0, note.id, note.raw.replace('First paragraph.', 'First paragraph from Linux.'));
  await edit(f, 1, note.id, note.raw.replace('Last paragraph.', 'Last paragraph from Mac.'));
  await f.a.replica.run();
  const merged = await f.request(0, '/api/notes/' + note.id); assert.match(merged.raw, /from Linux/); assert.match(merged.raw, /from Mac/); assert.equal((await f.request(1, '/api/notes/' + note.id)).raw, merged.raw);
  await edit(f, 0, note.id, merged.raw.replace('First paragraph from Linux.', 'Linux replacement.'));
  await edit(f, 1, note.id, merged.raw.replace('First paragraph from Linux.', 'Mac replacement.'));
  await f.a.replica.run();
  let status = await f.request(0, '/api/sync'); assert.equal(status.conflicts.length, 1);
  const id = status.conflicts[0].id, detail = await f.request(0, '/api/sync/conflicts/' + id);
  assert.match(detail.localText, /Linux replacement/); assert.match(detail.peerText, /Mac replacement/);
  assert.equal((await f.request(0, '/api/sync/conflicts/' + id + '/resolve', { version: 'peer', expectedHead: 'stale' })).statusCode, 409);
  assert.equal((await f.request(0, '/api/sync/conflicts/' + id + '/resolve', { version: 'peer', expectedHead: detail.expectedHead })).statusCode, 200);
  await f.a.replica.run(); status = await f.request(0, '/api/sync'); assert.equal(status.conflicts.length, 0);
  assert.match((await f.request(0, '/api/notes/' + note.id)).raw, /Mac replacement/); assert.equal((await f.request(1, '/api/sync')).conflicts.length, 0);
});

test('deletion and restoration propagate, while a concurrent project edit keeps both versions and its project', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Trash fixture', project: 'general', type: 'note' }); await f.a.replica.run();
  const sessionBefore = (await f.request(1, '/api/notes/' + note.id)).documentName;
  const preview = await f.request(0, `/api/notes/${note.id}/deletion`);
  const deletion = await f.request(0, `/api/notes/${note.id}/delete`, { confirmed: true, expectedRevision: preview.revision }); assert.equal(deletion.statusCode, 200);
  await f.a.replica.run(); assert.equal((await f.request(1, '/api/notes/' + note.id)).statusCode, 404);
  assert.equal((await f.request(1, '/api/trash/' + deletion.item.id + '/restore', {})).statusCode, 200);
  await f.b.replica.run(); assert.equal((await f.request(0, '/api/notes/' + note.id)).raw, note.raw);
  assert.notEqual((await f.request(1, '/api/notes/' + note.id)).documentName, sessionBefore);
  const project = await f.request(0, '/api/projects', { title: 'Concurrent project' });
  const entry = await f.request(0, '/api/notes', { title: 'Keep evidence', type: 'note', project: project.slug }); await f.a.replica.run();
  await edit(f, 0, entry.id, entry.raw + '\nNew evidence on Linux.\n');
  const projectPreview = await f.request(1, '/api/projects/' + project.slug + '/deletion'); await f.request(1, '/api/projects/' + project.slug + '/delete', { confirmed: true, expectedRevision: projectPreview.revision });
  await f.a.replica.run();
  assert.equal((await f.request(0, '/api/notes/' + entry.id)).statusCode, 200);
  const status = await f.request(0, '/api/sync'); const conflict = status.conflicts.find(item => item.path.endsWith(entry.relativePath)); assert.ok(conflict);
  const detail = await f.request(0, '/api/sync/conflicts/' + conflict.id);
  const resolved = await f.request(0, '/api/sync/conflicts/' + conflict.id + '/resolve', { expectedHead: detail.expectedHead, version: 'local' }); assert.equal(resolved.statusCode, 200, resolved.error);
  await f.a.replica.run(); assert.match((await f.request(1, '/api/notes/' + entry.id)).raw, /New evidence/); assert.ok((await f.request(1, '/api/projects')).statusCode === 200);
});

test('snapshots export complete Markdown and binary files without credentials, survive restart, and work offline', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Recover me', project: 'general', type: 'note', body: '# Recover me\n\nOriginal evidence.\n' }); await f.a.replica.run();
  const snapshot = f.b.replica.snapshot('test');
  const manual = f.b.replica.snapshot('manual'); assert.notEqual(f.b.replica.snapshot('manual').id, manual.id);
  const readFile = fs.readFileSync;
  const fullReads = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.ok(!String(file).endsWith('/index.md'), 'snapshot listings should read only the metadata prefix');
    return readFile(file, ...args);
  });
  try {
    const backups = f.b.replica.listBackups();
    assert.ok(backups.some(item => item.id === snapshot.id && item.createdAt === snapshot.createdAt));
    assert.ok(backups.some(item => item.id === manual.id && item.label === 'manual'));
  } finally { fullReads.mock.restore(); }
  const destination = path.join(f.roots[1], 'recovery-export'); f.b.replica.exportBackup(snapshot.id, destination);
  assert.equal(fs.readFileSync(path.join(destination, 'content', note.relativePath), 'utf8'), note.raw);
  assert.equal(fs.existsSync(path.join(destination, '.state/local-login.key')), false); assert.equal(fs.existsSync(path.join(destination, '.state/assistant.key')), false);
  assert.throws(() => f.b.replica.exportBackup(snapshot.id, destination), /new folder/);
  const download = await fetch(`http://127.0.0.1:${f.b.port}/api/sync/backups/${snapshot.id}/download`, { headers: { 'Tailscale-User-Login': owner } }); assert.equal(download.status, 200);
  const archive = path.join(f.roots[1], 'downloaded-backup.tar.gz'); fs.writeFileSync(archive, Buffer.from(await download.arrayBuffer()));
  const names = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(names.some(name => name.endsWith('/RECOVERY.md'))); assert.ok(names.every(name => !path.basename(name).startsWith('._')));
  assert.equal(execFileSync('tar', ['-xOzf', archive, './content/' + note.relativePath], { encoding: 'utf8' }), note.raw);
  await f.restartB(); assert.equal((await f.request(1, '/api/notes/' + note.id)).raw, note.raw);
  const original = f.a.replica.fetcher; f.a.replica.fetcher = async () => { throw new Error('Peer offline'); };
  await assert.rejects(f.a.replica.run(), /Peer offline/); assert.ok(f.a.replica.status().lastBackup);
  const current = await f.request(0, '/api/notes/' + note.id); await edit(f, 0, note.id, current.raw + '\nWritten while peer was offline.\n');
  f.a.replica.fetcher = original; await f.a.replica.run(); assert.match((await f.request(1, '/api/notes/' + note.id)).raw, /Written while peer was offline/);
});

test('replication endpoints require owner, peer key and node identity; hourly ticks and overlapping checks are safe', async t => {
  const f = await pair(t);
  const response = await fetch(`http://127.0.0.1:${f.a.port}/api/replica/manifest`); assert.equal(response.status, 401);
  assert.equal((await f.request(0, '/api/replica/manifest')).statusCode, 403);
  assert.equal((await f.request(0, '/api/replica/manifest', undefined, { 'X-Notebook-Sync-Key': f.configs[0].key, 'X-Notebook-Node': randomUUID() })).statusCode, 403);
  assert.equal((await f.request(0, '/api/sync', undefined, { 'Tailscale-User-Login': 'reader@example.test' })).statusCode, 403);
  assert.equal((await f.request(0, '/api/sync/run', {}, { Authorization: 'Bearer ' + f.a.assistantKey, 'Tailscale-User-Login': '' })).statusCode, 403);
  const results = await Promise.all([f.a.replica.run(), f.b.replica.run()]); assert.ok(results.every(result => result.lastSuccess));
  let now = Date.now(); f.a.replica.now = () => now;
  const previous = f.a.replica.state.lastSuccess; now += 3599000; await f.a.replica.tick(); assert.equal(f.a.replica.state.lastSuccess, previous);
  now += 2000; await f.a.replica.tick(); assert.notEqual(f.a.replica.state.lastSuccess, previous); assert.equal(f.a.replica.status().intervalMinutes, 60);
  const captured = f.a.replica.capture();
  await assert.rejects(f.a.replica.reconcile({ ...captured, nodeId: f.configs[0].peerNodeId, heads: { '../escape': captured.heads['content/_site.md'] } }), /Invalid synchronization path/);
});

test('task completion history is a union but conflicting completion versus reopening requires review', () => {
  const raw = (completed, event, dates, title = 'Task') => matter.stringify('<!-- todo-summary:start -->\nold summary\n<!-- todo-summary:end -->\n\nKeep my notes.\n', { id: randomUUID(), type: 'todo', title, deadline: '2026-12-31', completed, completed_at: completed ? '2026-10-18T12:00:00Z' : null, completion_event: event, completion_dates: dates });
  const base = raw(false, { id: 'base', completed: false }, []), data = matter(base, {}).data;
  const local = matter.stringify(matter(base).content, { ...data, completed: true, completed_at: '2026-10-18T12:00:00Z', completion_event: { id: 'left', completed: true }, completion_dates: ['2026-10-18'] });
  const peer = matter.stringify(matter(base).content, { ...data, title: 'Task with notes', completion_dates: ['2026-10-17'] });
  const merged = matter(mergeFile('content/projects/general/todos/task.md', base, local, peer), {});
  assert.equal(merged.data.completed, true); assert.deepEqual(merged.data.completion_dates, ['2026-10-17', '2026-10-18']); assert.match(merged.content, /\[x\] Task with notes/); assert.match(merged.content, /Keep my notes/);
  const reopened = matter.stringify(matter(base).content, { ...data, completion_event: { id: 'right', completed: false }, completion_dates: ['2026-10-17'] });
  assert.throws(() => mergeFile('content/projects/general/todos/task.md', base, local, reopened));
});

test('activity merges converge identically in either direction across different dates', () => {
  const base = matter.stringify('# Activity\n', { timezone: 'America/New_York', days: { '2026-10-18': [{ id: 'one', project: 'general' }] } });
  const change = (date, id) => { const parsed = matter(base, {}); parsed.data.days[date] = [{ id, project: 'general', kind: 'todo' }]; return matter.stringify(parsed.content, parsed.data); };
  const left = change('2026-10-19', 'todo:left'), right = change('2026-10-20', 'todo:right');
  const a = mergeFile('content/_activity.md', base, left, right), b = mergeFile('content/_activity.md', base, right, left);
  assert.equal(a, b); assert.equal(Object.keys(matter(a, {}).data.days).length, 3);
});

test('replicated revisions reach already connected browser documents, and invalid in-progress text cannot overwrite the peer', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Live replica', project: 'general', type: 'note', body: '# Live replica\n\nStart here.\n\nFinish here.\n' }); await f.a.replica.run();
  const until = async predicate => { const started = Date.now(); while (Date.now() - started < 6000) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('Live document did not receive the synchronized revision.'); };
  const connect = async (server, index) => {
    const base = `http://127.0.0.1:${server.port}`; server.origins.add(base); const current = await f.request(index, '/api/notes/' + note.id), doc = new Y.Doc();
    class Socket extends WebSocket { constructor(url) { super(url, { headers: { 'Tailscale-User-Login': owner, Origin: base } }); } }
    const provider = new HocuspocusProvider({ url: base.replace('http', 'ws') + '/collaboration', name: current.documentName, document: doc, token: 'test', WebSocketPolyfill: Socket });
    t.after(() => { provider.destroy(); doc.destroy(); }); await until(() => provider.isSynced); return doc;
  };
  const a = await connect(f.a, 0), b = await connect(f.b, 1);
  const text = a.getText('markdown'), at = text.toString().indexOf('Start here.'); a.transact(() => { text.delete(at, 'Start here.'.length); text.insert(at, 'Changed live on Linux.'); });
  await until(async () => (await f.request(0, '/api/notes/' + note.id)).raw.includes('Changed live on Linux.'));
  await f.a.replica.run(); await until(() => b.getText('markdown').toString().includes('Changed live on Linux.'));
  assert.equal(a.getText('markdown').toString(), b.getText('markdown').toString());
  const valid = text.toString(); a.transact(() => { text.delete(0, text.length); text.insert(0, '---\ntitle: [unfinished\n---\n'); });
  await until(async () => (await f.request(0, '/api/notes/' + note.id)).raw.includes('[unfinished'));
  await assert.rejects(f.a.replica.run()); assert.equal(b.getText('markdown').toString(), valid);
  a.transact(() => { text.delete(0, text.length); text.insert(0, valid); }); await until(async () => (await f.request(0, '/api/notes/' + note.id)).savedHash === (await f.request(0, '/api/notes/' + note.id)).hash);
});

test('a snapshot rejected by a file-edit lease does not permanently latch synchronization as running', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Paused synchronization fixture', type: 'note' });
  const lease = await f.request(0, `/api/notes/${note.id}/file-edit`, {});
  await assert.rejects(f.a.replica.run(), /Finish the open file edit/);
  assert.equal(f.a.replica.status().running, false);
  await f.request(0, `/api/notes/${note.id}/file-edit/finish`, { lease: lease.lease });
  await f.a.replica.run();
  assert.equal((await f.request(1, '/api/notes/' + note.id)).raw, note.raw);
});

test('entry and task moves synchronize as one ID at a new path, including attached files and an open browser', async t => {
  const f = await pair(t);
  let note = await f.request(0, '/api/notes', { title: 'Moving research', type: 'note', project: 'general', body: '# Moving research\n\n![Figure](../attachments/move.png)\n' });
  atomicWrite(path.join(f.roots[0], 'content/projects/general/attachments/move.png'), 'Shared figure', 0o644);
  let task = await f.request(0, '/api/todos', { requestId: randomUUID(), title: 'Move a completed task', project: 'general', deadline: '2026-12-01' });
  task = await f.request(0, '/api/todos/' + task.id, { requestId: randomUUID(), expectedHash: task.hash, completed: true });
  await f.a.replica.run();
  const imported = await f.request(1, '/api/notes/' + note.id);
  // Loading a live document on the receiver catches duplicate catalog/session bugs.
  const rec = f.b.store.record(note.id);
  const before = await f.request(1, '/api/dashboard/activity?year=2026');
  note = await f.request(0, '/api/notes/' + note.id + '/move', { requestId: randomUUID(), expectedHash: note.hash, project: 'inbox' });
  task = await f.request(0, '/api/todos/' + task.id, { requestId: randomUUID(), expectedHash: task.hash, project: 'inbox' });
  assert.equal(note.statusCode, 200, note.error); assert.equal(task.statusCode, 200, task.error);
  const result = await f.a.replica.run(); assert.equal(result.error, '');
  const moved = await f.request(1, '/api/notes/' + note.id);
  assert.equal(moved.statusCode, 200, moved.error); assert.equal(moved.project, 'inbox'); assert.equal(moved.raw, note.raw);
  assert.notEqual(moved.documentName, imported.documentName); assert.notEqual(moved.documentName, `${rec.id}@${rec.epoch}`);
  assert.equal(fs.existsSync(path.join(f.roots[1], 'content', imported.relativePath)), false);
  assert.equal(fs.readFileSync(f.b.store.attachment(note.id, '../attachments/move.png'), 'utf8'), 'Shared figure');
  const movedTask = await f.request(1, '/api/todos/' + task.id); assert.equal(movedTask.project, 'inbox'); assert.equal(movedTask.completed, true);
  assert.equal((await f.request(1, '/api/dashboard/activity?year=2026')).todoTotal, before.todoTotal);
  await f.b.replica.run(); assert.equal((await f.request(0, '/api/notes/' + note.id)).project, 'inbox');
  await f.restartB(); assert.equal((await f.request(1, '/api/notes/' + note.id)).project, 'inbox');
});

test('a move concurrent with editing defers both project folders and preserves both recoverable versions', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Move conflict', type: 'note', project: 'general', body: '# Move conflict\n\nOriginal evidence.\n' });
  await f.a.replica.run();
  const moved = await f.request(0, '/api/notes/' + note.id + '/move', { requestId: randomUUID(), expectedHash: note.hash, project: 'inbox' });
  assert.equal(moved.statusCode, 200, moved.error);
  await edit(f, 1, note.id, note.raw.replace('Original evidence.', 'Independent Mac evidence.'));
  await f.b.replica.run({ notify: false });
  const status = f.b.replica.status(); assert.equal(status.error, ''); assert.ok(status.conflicts.length);
  const local = await f.request(1, '/api/notes/' + note.id); assert.equal(local.project, 'general'); assert.match(local.raw, /Independent Mac evidence/);
  assert.equal(fs.existsSync(path.join(f.roots[1], 'content', moved.relativePath)), false);
  assert.equal((await f.request(0, '/api/notes/' + note.id)).project, 'inbox');
});


test('to-do deletion and restoration sync both ways without losing completion history', async t => {
  const f = await pair(t);
  let task = await f.request(0, '/api/todos', { requestId: randomUUID(), title: 'Synced recoverable task', project: 'general', deadline: '2026-12-31' });
  task = await f.request(0, '/api/todos/' + task.id, { requestId: randomUUID(), expectedHash: task.hash, completed: true });
  await f.a.replica.run();
  const preview = await f.request(1, '/api/todos/' + task.id + '/deletion');
  const deleted = await f.request(1, '/api/todos/' + task.id + '/delete', { requestId: randomUUID(), confirmed: true, expectedRevision: preview.revision });
  assert.equal(deleted.statusCode, 200, deleted.error);
  await f.b.replica.run();
  for (const node of [0, 1]) {
    assert.equal((await f.request(node, '/api/todos/' + task.id)).statusCode, 404);
    assert.equal((await f.request(node, '/api/trash'))[0].id, deleted.item.id);
    assert.equal((await f.request(node, '/api/dashboard/activity?year=2026')).todoTotal, 1);
  }
  assert.equal((await f.request(0, '/api/trash/' + deleted.item.id + '/restore', {})).statusCode, 200);
  await f.a.replica.run();
  await f.b.replica.run();
  for (const node of [0, 1]) {
    const restored = await f.request(node, '/api/todos/' + task.id);
    assert.equal(restored.raw, task.raw); assert.equal(restored.completed, true);
    assert.equal((await f.request(node, '/api/todos')).items.length, 1);
    assert.equal((await f.request(node, '/api/dashboard/activity?year=2026')).todoTotal, 1);
    assert.equal((await f.request(node, '/api/trash'))[0], undefined);
  }
});

test('conference Markdown changes replicate without changing activity counts or recreating the default list', async t => {
  const f = await pair(t);
  const activityBefore = await f.request(1, '/api/dashboard/activity?year=2026');
  const file = path.join(f.roots[0], 'content/_conferences.md');
  const parsed = matter(fs.readFileSync(file, 'utf8'), {});
  parsed.data.entries = [{ id: 'event', title: 'Sample event', source_url: 'https://example.test/',
    milestones: [{ label: 'Submission', status: 'estimated', month_start: '2027-01', month_end: '2027-01',
      time_label: 'January 2027 (estimated window retained)' }] }];
  const raw = matter.stringify(parsed.content, parsed.data); atomicWrite(file, raw, 0o644);
  await f.a.replica.run();
  assert.equal(fs.readFileSync(path.join(f.roots[1], 'content/_conferences.md'), 'utf8'), raw);
  assert.equal((await f.request(1, '/api/calendar/conferences')).entries[0].milestones[0].time_label, 'January 2027 (estimated window retained)');
  await f.restartB();
  assert.equal(fs.readFileSync(path.join(f.roots[1], 'content/_conferences.md'), 'utf8'), raw);
  const activityAfter = await f.request(1, '/api/dashboard/activity?year=2026');
  assert.equal(activityAfter.total, activityBefore.total); assert.equal(activityAfter.todoTotal, activityBefore.todoTotal);
});

test('paired review transcripts and pinned entry revisions synchronize to a read-only Mac review copy and complete backup', async t => {
  const f = await pair(t);
  const note = await f.request(0, '/api/notes', { title: 'Signed review replica fixture', project: 'general', type: 'idea', body: '## Design\n\nA revision-bound discussion.' });
  const route = `/api/notes/${note.id}/review`;
  const action = (name, input) => f.request(0, `${route}/${name}`, { ...input, requestId: randomUUID() });
  await action('start', {});
  let current = await f.request(0, route);
  const reviewer = await action('join', { role: 'reviewer', name: 'Replica reviewer', capabilities: { wait: true }, expectedHash: current.hash });
  current = await f.request(0, route);
  await action('join', { role: 'proposer', name: 'Replica proposer', capabilities: { wait: true }, expectedHash: current.hash });
  current = await f.request(0, route);
  const context = { expectedHash: current.hash, protocolHash: current.protocolHash, contextToken: current.contextToken, participantToken: reviewer.participantToken };
  const claim = await action('claim', context);
  const signed = await action('sign', { ...context, generation: claim.generation, text: 'R1-C1: Retain immutable entry revisions.' });
  assert.equal(signed.statusCode, 200, signed.error);
  await f.a.replica.run();
  const copy = await f.request(1, route);
  assert.equal(copy.statusCode, 200, copy.error); assert.equal(copy.writable, false); assert.equal(copy.messages.length, 1);
  assert.equal((await f.request(1, `${route}/start`, { requestId: randomUUID() })).statusCode, 423);
  const snapshot = path.join('review-history', note.id, signed.message.entryHash + '.md');
  assert.ok(fs.existsSync(path.join(f.roots[1], '.state', snapshot)));
  assert.equal(f.b.store.notes().filter(item => item.id === note.id).length, 1);
  const backup = f.a.replica.snapshot('review-fixture'), destination = path.join(f.roots[0], 'review-export');
  f.a.replica.exportBackup(backup.id, destination);
  assert.ok(fs.existsSync(path.join(destination, 'content', copy.relativePath)));
  assert.ok(fs.existsSync(path.join(destination, '.state', snapshot)));
  assert.ok(!fs.existsSync(path.join(destination, '.state/review-signing.key')));
  assert.ok(!fs.readFileSync(path.join(destination, 'content', copy.relativePath), 'utf8').includes(reviewer.participantToken));
});

test('immutable saved versions preserve host labels, replicate and export with protected review snapshots',async t=>{
 const f=await pair(t);
 const note=await f.request(0,'/api/notes',{title:'Two-host version fixture',project:'general',type:'idea',body:'Initial evidence.'});
 await f.a.replica.run();
 const first=await f.request(0,`/api/notes/${note.id}/versions`);assert.equal(first.items[0].host,'linux');
 await edit(f,1,note.id,note.raw+'\nMac addition.\n');await f.a.replica.run();
 const a=await f.request(0,`/api/notes/${note.id}/versions`),b=await f.request(1,`/api/notes/${note.id}/versions`);
 assert.ok(a.items.some(v=>v.host==='mac'));assert.ok(a.items.some(v=>v.host==='linux'));assert.deepEqual(new Set(a.items.map(v=>v.id)),new Set(b.items.map(v=>v.id)));
 const begin=await f.request(0,`/api/notes/${note.id}/review/start`,{requestId:randomUUID(),settings:{maxRounds:1}});assert.equal(begin.statusCode,200,begin.error);
 const review=await f.request(0,`/api/notes/${note.id}/review`);await f.request(0,`/api/notes/${note.id}/review/control`,{action:'cancel',expectedHash:review.hash,requestId:randomUUID()});
 await f.a.replica.run();const history=await f.request(1,`/api/notes/${note.id}/versions?kind=review`);assert.ok(history.items.length>=2);
 const backup=f.a.replica.snapshot('version-export'),folder=path.join(f.roots[0],'version-export');f.a.replica.exportBackup(backup.id,folder);
 assert.ok(fs.existsSync(path.join(folder,'.state/versions/entry',note.id,'snapshots',note.hash+'.md')));assert.ok(!fs.existsSync(path.join(folder,'.state/review-runtime.json')));
});

test('a stale Mac edit cannot enter the Linux authority during strict review',async t=>{
 const f=await pair(t),note=await f.request(0,'/api/notes',{title:'Protected authority entry',project:'general',type:'idea',body:'Reviewed source.'});await f.a.replica.run();
 const started=await f.request(0,`/api/notes/${note.id}/review/start`,{requestId:randomUUID()});assert.equal(started.statusCode,200);
 await edit(f,1,note.id,note.raw+'\nOffline-side edit.\n');
 await assert.rejects(()=>f.a.replica.run(),/active review|locked|review/i);assert.equal((await f.request(0,`/api/notes/${note.id}`)).hash,note.hash);
});

test('inventories and reciprocal pulls have longer deadlines than individual object reads', async t => {
  const deadlines = [];
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const replica = new Replica({
    root: os.tmpdir(),
    fetcher: async () => { throw new DOMException('Simulated delay', 'TimeoutError'); },
  });
  const peer = { url: 'http://127.0.0.1:1', key: 'test' };
  try {
    await assert.rejects(replica.request('/manifest', {}, peer), /300 seconds.*reading synchronization data/);
    await assert.rejects(replica.request('/blobs/' + 'a'.repeat(64), {}, peer), /60 seconds.*reading synchronization data/);
    await assert.rejects(replica.request('/run', { method: 'POST' }, peer), /240 seconds.*peer to finish syncing/);
    assert.deepEqual(deadlines, [300_000, 60_000, 240_000]);
  } finally { timeout.mock.restore(); }
});

test('paired peers can request a compressed inventory with identical revision heads', async t => {
  const f = await pair(t);
  const url = `http://127.0.0.1:${f.a.port}/api/replica/manifest`;
  const headers = { 'X-Notebook-Sync-Key': f.configs[0].key, 'X-Notebook-Node': f.configs[1].nodeId };
  const compressed = await fetcher(url, { headers: { ...headers, 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.match(compressed.headers.get('vary'), /Accept-Encoding/i);
  const manifest = await compressed.json();
  const plain = await fetcher(url, { headers: { ...headers, 'Accept-Encoding': 'identity' } });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.deepEqual(manifest, await plain.json());
});

test('an inventory timeout after receiving headers reports which transfer failed', async () => {
  const replica = new Replica({
    root: os.tmpdir(),
    fetcher: async (_url, options) => {
      assert.equal(options.headers['Accept-Encoding'], 'gzip');
      return { ok: true, json: async () => { throw new DOMException('Aborted', 'TimeoutError'); } };
    },
  });
  await assert.rejects(replica.readManifest({ url: 'http://127.0.0.1:1', key: 'test' }), /300 seconds.*receiving.*sync inventory/);
});

test('inventories above 100,000 paths reconcile and still validate every path', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-replica-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replica = new Replica({ root });
  const peer = { nodeId: randomUUID() };
  const head = replica.putRevision(null);
  const heads = {};
  for (let i = 0; i < 110_000; i++) heads[`content/entry-${i}.md`] = head;
  const manifest = { ...replica.manifestIdentity(), nodeId: peer.nodeId, heads };
  replica.heads = { ...heads };
  assert.deepEqual(await replica.reconcile(manifest, peer), { changed: 0, conflicts: 0, deferred: 0 });
  heads['content/../unsafe.md'] = head;
  await assert.rejects(replica.reconcile(manifest, peer), { status: 400, message: /Invalid synchronization path/ });
});

test('a large revision walk can continue fetching and verifying missing objects', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-replica-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replica = new Replica({ root });
  const payload = 'New remote history';
  const blob = digest(payload);
  const revision = { blob, parents: [replica.putRevision(null)] };
  const head = digest(JSON.stringify(revision));
  const requests = [];
  replica.request = async route => {
    requests.push(route);
    return new Response(route === '/revisions/' + head ? JSON.stringify(revision) : payload);
  };
  const seen = new Set(Array.from({ length: 200_001 }, (_, n) => String(n)));
  await replica.download(head, seen);
  await replica.download(head, seen);
  assert.deepEqual(requests, ['/revisions/' + head, '/blobs/' + blob]);
  assert.equal(replica.blob(blob).toString(), payload);
  assert.ok(seen.has(revision.parents[0]));
});

test('merge ancestry supports a single path with more than 20,000 revisions', () => {
  const replica = new Replica({ root: os.tmpdir() });
  replica.revision = id => ({ parents: id > 0 ? [id - 1] : [] });
  assert.equal(replica.ancestors(21_000).size, 21_001);
  assert.equal(replica.common(21_000, 10), 10);
});


test('Journal notes written on either host sync as raw Markdown', async t => {
  const f = await pair(t);
  const global = '/api/experiment-journal/note';
  const project = global + '?project=general';
  const first = await f.request(0, project);
  const text = '---\nUnterminated front matter must remain plain text.\n';
  const original = await f.request(0, global, { text: 'All projects\n', expectedHash: first.hash });
  assert.equal(original.statusCode, 200, original.error);
  const saved = await f.request(0, project, { text, expectedHash: first.hash });
  assert.equal(saved.statusCode, 200, saved.error);
  await f.b.replica.run({ notify: false });
  const synced = await f.request(1, project);
  assert.equal(synced.text, text);
  assert.equal((await f.request(1, global)).text, original.text);
  const writtenOnReplica = await f.request(1, project, { text: text + 'Updated on Mac.\n', expectedHash: synced.hash });
  assert.equal(writtenOnReplica.statusCode, 200, writtenOnReplica.error);
  await f.a.replica.run({ notify: false });
  assert.equal((await f.request(0, project)).text, writtenOnReplica.text);
  assert.equal((await f.request(0, global)).text, original.text);
});

test('Journal note sync merges raw text without interpreting Markdown front matter', () => {
  const left = '---\nfield: new text\n---\n\n middle \n\nLast line.\n';
  const base = left.replace('new text', 'old text');
  const right = base.replace('Last line.', 'Updated last line.');
  for (const name of ['content/_experiment-journal-note.md', 'content/projects/general/_experiment-journal-note.md', 'content/inbox/_experiment-journal-note.md']) {
    assert.equal(mergeFile(name, base, left, right), left.replace('Last line.', 'Updated last line.'));
  }
});

test('owner highlights sync independently without editing or versioning the entry', async t => {
  const f=await pair(t);
  const note=await f.request(0,'/api/notes',{title:'Evidence',type:'note',project:'general',body:'First result. Second result.'});
  const url='/api/notes/'+note.id, route=url+'/highlights';
  const add=(expectedHash,quote,start,color='yellow')=>({action:'add',expectedHash,quote,start,color,before:'',after:''});
  await f.a.replica.run();
  const empty=await f.request(0,route);
  assert.deepEqual(empty.items,[]);
  assert.equal((await f.request(0,route,add(empty.hash,'First',0,'red'))).statusCode,400);
  assert.equal((await f.request(0,route,undefined,{'Tailscale-User-Login':'reader@example.test'})).statusCode,403);
  assert.equal((await f.request(0,route,add(empty.hash,'First',0),{'Tailscale-User-Login':'reader@example.test'})).statusCode,403);
  const first=await f.request(0,route,add(empty.hash,'First result.',0));
  assert.equal(first.items.length,1);
  assert.equal((await f.request(0,route,add(empty.hash,'First',0))).statusCode,409);
  await f.request(1,route,add(empty.hash,'Second result.',14,'green'));
  await f.a.replica.run();
  const merged=await f.request(0,route);
  assert.deepEqual(merged.items.map(m=>m.quote),['First result.','Second result.']);
  assert.deepEqual(await f.request(1,route),merged);
  assert.match(fs.readFileSync(path.join(f.roots[0],'content/_highlights',note.id+'.md'),'utf8'),/> First result\./);
  await f.request(1,route,{expectedHash:merged.hash,action:'recolor',key:merged.items[0].key,color:'pink'});
  await f.request(0,route,{expectedHash:merged.hash,action:'remove',key:merged.items[1].key});
  await f.a.replica.run();
  for(const node of [0,1]){
    const result=await f.request(node,route);
    assert.deepEqual(result.items.map(m=>m.color),['pink']);
    assert.equal((await f.request(node,url)).raw,note.raw);
  }
});

test('cold archive preparation shares work, yields, and rechecks edits before taking the inventory', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-cold-archive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replica = new Replica({ root });
  const name = 'content/_experiment-archive/example/report.md';
  const file = path.join(root, name);
  atomicWrite(file, 'before');
  atomicWrite(file + '.other', 'other');
  const original = replica.captureBlob.bind(replica);
  let count = 0, interleaved = false;
  replica.captureBlob = (...args) => {
    if (++count === 1) {
      setImmediate(() => { interleaved = true; atomicWrite(file, 'updated'); });
      // Simulate a batch that uses its time slice on a slow disk.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    return original(...args);
  };
  await Promise.all([replica.prepareArchive(), replica.prepareArchive()]);
  assert.equal(interleaved, true);
  assert.equal(count, 2);
  assert.deepEqual(replica.heads, {});
  assert.equal(replica.bytes(replica.capture().heads[name]).toString(), 'updated');
  fs.unlinkSync(file);
  assert.equal(replica.bytes(replica.capture().heads[name]), null);
});

test('preparing a cold archive rejects symlinks and permits a clean retry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-archive-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replica = new Replica({ root });
  const dir = path.join(root, 'content/_experiment-archive');
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, 'linked.md');
  fs.symlinkSync(root, link);
  await assert.rejects(replica.prepareArchive(), /symbolic links/i);
  fs.unlinkSync(link);
  await replica.prepareArchive();
  assert.equal(replica.archiveReady, true);
});
