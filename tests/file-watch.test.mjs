import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chokidar from 'chokidar';
import { watchNotebookFiles, contentWatchIgnored } from '../app/server/file-watch.mjs';
import { startNotebook } from '../app/server/index.mjs';

const quota = () => Object.assign(new Error('Fixture watcher quota exhausted.'), { code: 'ENOSPC' });
const fakeWatcher = () => Object.assign(new EventEmitter(), { closes: 0, async close() { this.closes++; } });
async function eventually(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await delay(5); }
  assert.fail('Watcher recovery did not complete.');
}

test('native quota errors switch to polling, retain events, and discard late events from the failed watcher', async t => {
  const created = [], warnings = []; let unavailable = 0;
  const monitor = watchNotebookFiles('/fixture', { usePolling: false }, { watch: (_paths, options) => { const watcher = fakeWatcher(); created.push({ watcher, options }); return watcher; }, warn: value => warnings.push(value), onUnavailable: () => unavailable++ });
  t.after(() => monitor.close()); await eventually(() => created.length === 1);
  const received = []; monitor.on('all', (...args) => received.push(args));
  created[0].watcher.emit('error', quota());
  await eventually(() => created.length === 2);
  assert.equal(created[0].watcher.closes, 1); assert.equal(created[1].options.usePolling, true);
  assert.equal(unavailable, 1); assert.match(warnings[0], /switching to polling/);
  created[0].watcher.emit('all', 'change', '/stale.md');
  created[1].watcher.emit('ready'); created[1].watcher.emit('all', 'change', '/current.md');
  assert.deepEqual(received, [['change', '/current.md']]);
  assert.equal(monitor.status().mode, 'polling'); assert.equal(monitor.status().state, 'ready');
});

test('synchronous watcher failures and failed polling recover without an unhandled error', async t => {
  const created = []; let attempts = 0;
  const monitor = watchNotebookFiles('/fixture', { usePolling: false }, { retryMs: 1, warn() {}, watch: (_paths, options) => {
    if (++attempts === 1) throw quota();
    const watcher = fakeWatcher(); created.push({ watcher, options });
    queueMicrotask(() => watcher.emit(attempts === 2 ? 'error' : 'ready', quota())); return watcher;
  } });
  t.after(() => monitor.close()); await eventually(() => monitor.status().state === 'ready');
  assert.equal(attempts, 3); assert.ok(created.every(item => item.options.usePolling));
  assert.equal(created[0].watcher.closes, 1);
});

test('shutdown cancels a pending native-to-polling transition and never starts a replacement watcher', async () => {
  let release, attempts = 0;
  const watcher = fakeWatcher(); watcher.close = () => new Promise(resolve => { release = resolve; });
  const monitor = watchNotebookFiles('/fixture', { usePolling: false }, { warn() {}, watch: () => { attempts++; return watcher; } });
  await eventually(() => attempts === 1); watcher.emit('error', quota());
  const closed = monitor.close(); release(); await closed; await delay(5);
  assert.equal(attempts, 1); assert.equal(monitor.status().state, 'closed');
});

test('content watches exclude recoverable trash and binary files while retaining live Markdown and directories', () => {
  const root = path.join(os.tmpdir(), 'watch-scope'), ignored = contentWatchIgnored(root), file = { isFile: () => true }, directory = { isFile: () => false };
  assert.equal(ignored(path.join(root, '.trash'), directory), true);
  assert.equal(ignored(path.join(root, '.trash/id/entry.md'), file), true);
  assert.equal(ignored(path.join(root, 'projects/general/attachments/paper.pdf'), file), true);
  assert.equal(ignored(path.join(root, 'projects/general/notes/note.md'), file), false);
  assert.equal(ignored(path.join(root, 'projects/general/notes'), directory), false);
});

test('polling after a simulated quota error still detects a real Markdown file change', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-watch-fallback-')); let first = true;
  const monitor = watchNotebookFiles(root, { usePolling: false, ignoreInitial: true, interval: 20 }, { warn() {}, watch: (paths, options) => {
    if (!first) return chokidar.watch(paths, options);
    first = false; const watcher = fakeWatcher(); queueMicrotask(() => watcher.emit('error', quota())); return watcher;
  } });
  t.after(async () => { await monitor.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await eventually(() => monitor.status().state === 'ready');
  const added = once(monitor, 'add'), file = path.join(root, 'note.md'); fs.writeFileSync(file, '# Watched Markdown\n');
  assert.equal((await added)[0], file); assert.equal(monitor.status().mode, 'polling');
});

test('quota errors after a confirmed fixture deletion keep the website available and the deleted Markdown recoverable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-delete-watch-')), watchers = new Map();
  const notebook = await startNotebook({ root, port: 0, watchFactory: (target, _options) => { const watcher = fakeWatcher(); watchers.set(target, watcher); queueMicrotask(() => watcher.emit('ready')); return watcher; } });
  t.after(async () => { await notebook.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { Authorization: 'Bearer ' + notebook.localKey, 'Content-Type': 'application/json' };
  const request = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${notebook.port}${route}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const note = (await request('/api/notes', { title: 'Disposable deletion fixture', body: 'Recoverable fixture text.' })).body;
  const preview = (await request(`/api/notes/${note.id}/deletion`)).body;
  const removed = await request(`/api/notes/${note.id}/delete`, { confirmed: true, expectedRevision: preview.revision });
  assert.equal(removed.status, 200);
  watchers.get(path.join(root, 'content')).emit('error', quota());
  watchers.get(path.join(root, 'config/access.json')).emit('error', quota());
  assert.equal((await request('/health')).body.ok, true);
  assert.equal((await request(`/api/notes/${note.id}`)).status, 404);
  assert.equal((await request('/api/notes')).body.some(item => item.id === note.id), false);
  const trash = (await request('/api/trash')).body.find(item => item.id === removed.body.item.id);
  assert.equal(trash.title, 'Disposable deletion fixture');
  assert.equal(fs.readFileSync(path.join(root, 'content/.trash', trash.id, 'entry.md'), 'utf8'), note.raw);
});
