import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import matter from 'gray-matter';
import { setTimeout as delay } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, digest } from '../app/server/storage.mjs';
import { rotateThought, thoughtInterval } from '../app/client/daily-thought.mjs';
import { normalizeDashboard } from '../app/dashboard.mjs';
import { projectColorHex, validProjectColor, randomProjectColor, generatedProjectColors } from '../app/project-colors.mjs';
import { syncSummary } from '../app/sync-status.mjs';

test('project color presets remain compatible and custom colors are validated', () => {
  assert.equal(projectColorHex('purple'), '#b79ced'); assert.equal(projectColorHex('#A1B2C3'), '#a1b2c3');
  assert.equal(validProjectColor('#a1b2c3'), true);
  for (const color of ['#abc', 'url(https://example.test)', ['#a1b2c3'], null]) assert.equal(validProjectColor(color), false);
  assert.equal(projectColorHex('unknown'), projectColorHex('blue'));
  for (const color of generatedProjectColors) {
    assert.ok(validProjectColor(color));
    const next = randomProjectColor(color.toUpperCase());
    assert.ok(generatedProjectColors.includes(next));
    assert.notEqual(next, color);
  }
});

test('sync summaries distinguish working, conflict, failure and waiting states without exposing private details', () => {
  const status = { enabled: true, running: false, lastSuccess: '2026-10-18T19:00:00Z', lastAttempt: '2026-10-18T19:01:00Z', conflicts: [], error: '', peerUrl: 'private-peer', backups: ['private-snapshot'] };
  assert.equal(syncSummary(status).state, 'ready');
  assert.equal(syncSummary({ ...status, running: true }).state, 'syncing');
  assert.equal(syncSummary({ ...status, conflicts: [{}] }).state, 'conflict');
  assert.equal(syncSummary({ ...status, error: 'Peer offline' }).state, 'error');
  assert.equal(syncSummary({ ...status, lastSuccess: null }).state, 'waiting');
  assert.equal(syncSummary({ ...status, enabled: false }).state, 'unconfigured');
  const peerSummary=syncSummary({...status,partial:true,peers:[{name:'Mac',lastSuccess:null,lastAttempt:null,error:'offline',url:'private-url',key:'private-key',nodeId:'private-id'}]});
  assert.equal(peerSummary.state,'partial');assert.deepEqual(Object.keys(peerSummary.peers[0]).sort(),['name','lastSuccess','lastAttempt','error'].sort());assert.ok(!JSON.stringify(peerSummary).includes('private-'));
  assert.deepEqual(Object.keys(syncSummary(status)).sort(), ['enabled', 'state', 'lastSuccess', 'lastAttempt', 'peers', 'allFresh'].sort());
});

test('sync status is available to authenticated readers while owner backup details remain private', async t => {
  const { base, server } = await fixture(t);
  let inventoryReads = 0;
  server.replica.listBackups = () => { inventoryReads++; return []; };
  assert.equal((await fetch(base + '/api/sync/status')).status, 401);
  const headers = { 'Tailscale-User-Login': 'reader@example.test' };
  const response = await fetch(base + '/api/sync/status', { headers });
  assert.equal(response.status, 200); assert.equal((await response.json()).state, 'unconfigured');
  assert.equal((await fetch(base + '/api/sync', { headers })).status, 403);
  assert.equal(inventoryReads, 0);
  const ownerStatus = await fetch(base + '/api/sync', { headers: { 'Tailscale-User-Login': 'owner@example.test' } });
  assert.equal(ownerStatus.status, 200);
  assert.deepEqual((await ownerStatus.json()).backups, []);
  assert.equal(inventoryReads, 1);
});

test('project colors can change after creation through the live overview, preserving text and revisions', async t => {
  const { server, root, base, request } = await fixture(t);
  const project = await request('/api/projects', { title: 'Custom color fixture', color: '#12AB34' });
  assert.equal(project.httpStatus, 201); assert.equal(project.colorHex, '#12ab34');
  const overview = await request('/api/notes/' + project.noteId);
  const client = await connect(base, server.localKey, overview.documentName); t.after(() => client.destroy());
  const route = `/api/projects/${project.slug}/color`;
  assert.equal((await request(route, { color: '#ff9900' })).httpStatus, 428);
  assert.equal((await request(route, { expectedHash: overview.hash, color: '#abc' })).httpStatus, 400);
  assert.equal((await request(route, { expectedHash: overview.hash, color: '#ff9900' }, { Authorization: 'Bearer ' + server.assistantKey })).httpStatus, 403);
  const changed = await request(route, { expectedHash: overview.hash, color: '#ff9900' });
  assert.equal(changed.httpStatus, 200); assert.equal(changed.colorHex, '#ff9900');
  await until(() => client.doc.getText('markdown').toString().includes("color: '#ff9900'"), 'live project color');
  assert.equal((await request(route, { expectedHash: overview.hash, color: 'green' })).httpStatus, 409);
  const saved = await request('/api/notes/' + project.noteId);
  assert.equal(matter(saved.raw, {}).content, matter(overview.raw, {}).content);
  assert.equal(saved.metadata.id, overview.metadata.id); assert.equal(saved.metadata.project, project.slug);
  assert.equal(fs.readFileSync(path.join(root, 'content', saved.relativePath), 'utf8'), saved.raw);
  assert.ok(server.store.history(project.noteId).some(item => server.store.historyRaw(project.noteId, item.key) === overview.raw));
  assert.equal((await request('/api/projects', { title: 'Invalid color', color: 'javascript:alert(1)' })).httpStatus, 400);
});

async function until(predicate, description, timeout = 6000) { const start = Date.now(); while (Date.now() - start < timeout) { if (await predicate()) return; await delay(25); } throw new Error('Timed out: ' + description); }
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'research-notebook-test-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@example.test', members: { 'reader@example.test': { role: 'reader', projects: ['general'] } } }));
  const server = await startNotebook({ root, port: 0, paperLookup: async () => ({ lookup: { status: 'not_found', message: 'No online match in this fixture.' } }), ...options }), base = `http://127.0.0.1:${server.port}`; server.origins.add(base);
  t.after(async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = async (route, body, extra = {}) => { const r = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + server.localKey, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) }); const result = await r.json(); return { ...result, httpStatus: r.status }; };
  return { root, server, base, request };
}
async function connect(base, key, name) {
  const doc = new Y.Doc();
  class Socket extends WebSocket { constructor(url) { super(url, { headers: { Authorization: `Bearer ${key}`, Origin: base } }); } }
  const provider = new HocuspocusProvider({ url: base.replace('http', 'ws') + '/collaboration', name, document: doc, token: 'test', WebSocketPolyfill: Socket });
  try { await until(() => provider.isSynced, 'collaboration connection'); } catch (error) { provider.destroy(); doc.destroy(); throw error; }
  return { doc, provider, destroy() { provider.destroy(); doc.destroy(); } };
}

test('authentication, origin checks, and reader permissions protect content', async t => {
  const { base, request, server } = await fixture(t);
  assert.equal((await fetch(base + '/api/notes')).status, 401);
  assert.equal((await fetch(base + '/api/notes/welcome/raw')).status, 401);
  assert.equal((await fetch(base + '/api/notes', { headers: { 'Tailscale-User-Login': 'stranger@example.test' } })).status, 401);
  assert.equal((await request('/api/notes', undefined, { Origin: 'https://evil.example' })).httpStatus, 403);
  const readonly = await fetch(base + '/api/notes', { method: 'POST', headers: { 'Tailscale-User-Login': 'reader@example.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Forbidden', project: 'general' }) });
  assert.equal(readonly.status, 403);
  const token = await fetch(base + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ key: server.localKey }) });
  assert.equal(token.status, 200); assert.match(token.headers.get('set-cookie'), /HttpOnly/);
});

test('API writes Markdown with front matter, detects stale edits, and deduplicates retries', async t => {
  const { root, request } = await fixture(t);
  const body = { title: 'A real experiment', project: 'general', type: 'experiment' };
  const note = await request('/api/notes', body, { 'Idempotency-Key': 'request-one' });
  assert.equal(note.httpStatus, 201); assert.match(note.raw, /type: experiment/);
  const retry = await request('/api/notes', body, { 'Idempotency-Key': 'request-one' });
  assert.equal(retry.id, note.id);
  const next = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'Measured improvement: 12%.' });
  assert.match(next.raw, /Measured improvement/);
  assert.equal(fs.readFileSync(path.join(root, 'content', next.relativePath), 'utf8'), next.raw);
  const stale = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'stale text' }); assert.equal(stale.httpStatus, 409);
  const missing = await request(`/api/notes/${note.id}/edit`, { operation: 'append', text: 'missing version' }); assert.equal(missing.httpStatus, 428);
});

test('owner appearance settings persist in Markdown, preserve site content, and reject stale or unauthorized changes', async t => {
  const { root, server, request } = await fixture(t);
  const file = path.join(root, 'content/_site.md');
  const original = fs.readFileSync(file, 'utf8').replace('theme: vscode-dark', 'theme: vscode-dark\ncustom_field: keep-me').replace(/^  (?:activity_color|todo_color):.*\n/gm, '');
  atomicWrite(file, original, 0o644);
  const current = await request('/api/site');
  assert.equal(current.appearance.text_color, '#d4d4d4');
  assert.equal(current.appearance.activity_color, '#71c1d6'); assert.equal(current.appearance.todo_color, '#f2c46e');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const appearance = { interface_font: 'humanist', reading_font: 'serif', reading_size: 17, text_color: '#e6dfd3', activity_color: '#63c7b2', todo_color: '#b79ced' };
  const denied = await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance }, { Authorization: 'Bearer ' + server.assistantKey }); assert.equal(denied.httpStatus, 403);
  const invalid = await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance: { text_color: 'url(https://example.org)' } }); assert.equal(invalid.httpStatus, 400);
  const invalidFont = await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance: { reading_font: 'external-font' } }); assert.equal(invalidFont.httpStatus, 400);
  for (const field of ['activity_color', 'todo_color']) for (const color of ['url(https://example.org)', '#bad', ['#ffffff']]) assert.equal((await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance: { [field]: color } })).httpStatus, 400);
  const missing = await request('/api/site/appearance', { appearance }); assert.equal(missing.httpStatus, 428);
  const saved = await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance }); assert.equal(saved.httpStatus, 200); assert.deepEqual(saved.appearance, appearance);
  const raw = fs.readFileSync(file, 'utf8'); assert.match(raw, /custom_field: keep-me/); assert.match(raw, /A private place for research/); assert.match(raw, /reading_font: serif/);
  const stale = await request('/api/site/appearance', { expectedHash: current.settingsHash, appearance: { reading_size: 20 } }); assert.equal(stale.httpStatus, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  const { NotebookStore } = await import('../app/server/storage.mjs');
  assert.deepEqual(new NotebookStore(root).site().appearance, appearance);
  const history = fs.readdirSync(path.join(root, '.state/settings-history')); assert.equal(history.length, 1); assert.equal(fs.readFileSync(path.join(root, '.state/settings-history', history[0]), 'utf8'), original);
  const olderClient = await request('/api/site/appearance', { expectedHash: saved.settingsHash, appearance: { reading_size: 18 } });
  assert.equal(olderClient.appearance.activity_color, appearance.activity_color); assert.equal(olderClient.appearance.todo_color, appearance.todo_color);
});

test('dashboard layouts persist in their own Markdown with owner-only revision checks and validated preferences', async t => {
  const { root, server, request } = await fixture(t);
  const file = path.join(root, 'content/_dashboard.md');
  atomicWrite(file, fs.readFileSync(file, 'utf8').replace('timezone:', 'custom_field: keep-this\ntimezone:'), 0o644);
  const initial = await request('/api/site');
  const dashboard = { ...normalizeDashboard(), modules: ['todos', 'activity', 'info', 'totals'], timezone: 'Europe/Berlin', hour12: true, symbols: ['AAPL'], weather: { mode: 'city', unit: 'fahrenheit', city: { latitude: 52.524, longitude: 13.405, label: 'Berlin, Germany', timezone: 'Europe/Berlin' } } };
  assert.equal((await request('/api/site/dashboard', { expectedHash: initial.dashboardHash, dashboard }, { Authorization: 'Bearer ' + server.assistantKey })).httpStatus, 403);
  assert.equal((await request('/api/site/dashboard', { dashboard })).httpStatus, 428);
  assert.equal((await request('/api/site/dashboard', { expectedHash: initial.dashboardHash, dashboard: { ...dashboard, timezone: 'not/a/timezone' } })).httpStatus, 400);
  assert.equal((await request('/api/site/dashboard', { expectedHash: initial.dashboardHash, dashboard: { ...dashboard, symbols: ['https://example.org'] } })).httpStatus, 400);
  const appearance = await request('/api/site/appearance', { expectedHash: initial.settingsHash, appearance: { reading_size: 13 } });
  const saved = await request('/api/site/dashboard', { expectedHash: initial.dashboardHash, dashboard });
  assert.equal(saved.httpStatus, 200); assert.deepEqual(saved.dashboard.modules, dashboard.modules);
  assert.equal(saved.appearance.reading_size, 13); assert.equal(saved.settingsHash, appearance.settingsHash);
  assert.match(fs.readFileSync(file, 'utf8'), /custom_field: keep-this/); assert.match(fs.readFileSync(file, 'utf8'), /# Overview modules/);
  assert.equal(saved.dashboard.weather.city.latitude, 52.52);
  assert.equal((await request('/api/site/dashboard', { expectedHash: initial.dashboardHash, dashboard })).httpStatus, 409);
  const { NotebookStore } = await import('../app/server/storage.mjs');
  assert.deepEqual(new NotebookStore(root).site().dashboard, saved.dashboard);
});

test('daily activity counts unique entry saves, respects project and published access, and remains readable after restart', async t => {
  const { root, request, server, base } = await fixture(t);
  const note = await request('/api/notes', { title: 'Activity fixture', type: 'note', project: 'general' });
  const first = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'First save' });
  await request(`/api/notes/${note.id}/edit`, { expectedHash: first.hash, operation: 'append', text: 'Second save' });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date()), year = Number(day.slice(0, 4));
  const before = await request(`/api/dashboard/activity?year=${year}`);
  assert.equal(before.total, 2); // Welcome and the fixture each count once.
  const privateProject = await request('/api/projects', { title: 'Private activity' });
  await request('/api/notes', { title: 'Private fixture', type: 'note', project: privateProject.slug });
  const owner = await request(`/api/dashboard/activity?year=${year}`); assert.equal(owner.total, 3);
  const reader = await request(`/api/dashboard/activity?year=${year}`, undefined, { Authorization: '', 'Tailscale-User-Login': 'reader@example.test' });
  assert.equal(reader.total, 1);
  assert.equal((await request('/api/dashboard/activity?year=not-a-year')).httpStatus, 400);
  assert.equal((await fetch(base + `/api/dashboard/activity?year=${year}`)).status, 401);
  assert.match(fs.readFileSync(path.join(root, 'content/_activity.md'), 'utf8'), new RegExp(note.id));
  const { NotebookStore } = await import('../app/server/storage.mjs');
  assert.equal(new NotebookStore(root).activity(year, () => true).total, 3);
});

test('dashboard feeds require authentication and validate coordinates before any provider request', async t => {
  let calls = 0;
  const { base, request } = await fixture(t, { dashboardFetch: async () => { calls++; return new Response(JSON.stringify({ current: { temperature_2m: 12, weather_code: 3, apparent_temperature: 11, time: '2026-10-18T12:00', is_day: 1 }, timezone: 'Europe/Berlin', daily: { temperature_2m_max: [14], temperature_2m_min: [9] } })); } });
  assert.equal((await fetch(base + '/api/dashboard/weather?latitude=52&longitude=13')).status, 401);
  assert.equal((await request('/api/dashboard/weather?latitude=100&longitude=13')).httpStatus, 400);
  assert.equal((await request('/api/dashboard/weather?latitude=&longitude=13')).httpStatus, 400);
  assert.equal(calls, 0);
  const result = await request('/api/dashboard/weather?latitude=52.524&longitude=13.405&unit=celsius');
  assert.equal(result.httpStatus, 200); assert.equal(result.latitude, 52.52); assert.equal(result.temperature, 12); assert.equal(calls, 1);
});

test('sourced thoughts change on refresh or after an hour without repeating the previous thought', async t => {
  const { root, request } = await fixture(t);
  assert.deepEqual((await request('/api/site')).dailyThoughts, []);
  const quotes = Array.from({ length: 8 }, (_, i) => ({
    text: 'Sample thought ' + i, author: 'Author ' + (i % 2), work: 'Sample book',
    reference: 'Page ' + i, source_url: 'https://example.test/' + i, translator: i % 2 ? 'Translator' : '',
  }));
  atomicWrite(path.join(root, 'content/_thoughts.md'), matter.stringify('', { quotes }), 0o644);
  const initial = await request('/api/site');
  assert.equal(initial.dailyThoughts.length, 8);
  assert.deepEqual(new Set(initial.dailyThoughts.map(thought => thought.author)), new Set(['Author 0', 'Author 1']));
  for (const thought of initial.dailyThoughts) {
    assert.equal(new URL(thought.sourceUrl).hostname, 'example.test');
    assert.ok(thought.reference); assert.ok(thought.work);
    assert.equal(thought.translator, thought.author === 'Author 1' ? 'Translator' : '');
  }
  const thoughts = initial.dailyThoughts;
  const now = Date.now(), first = rotateThought(thoughts, null, now, { random: () => 0 });
  assert.equal(rotateThought(thoughts, first, now + thoughtInterval - 1), first);
  const refreshed = rotateThought(thoughts, first, now + 1, { refresh: true, random: () => 0 });
  assert.notEqual(refreshed.text, first.text); assert.equal(refreshed.changedAt, now + 1);
  const hourly = rotateThought(thoughts, first, now + thoughtInterval, { random: () => 0 });
  assert.notEqual(hourly.text, first.text); assert.equal(hourly.changedAt, now + thoughtInterval);
  assert.notEqual(rotateThought(thoughts, first, now + 3 * thoughtInterval).text, first.text);
  assert.ok(rotateThought([thoughts[0]], first, now + thoughtInterval));
  assert.equal(rotateThought([], first, now), null);
  const file = path.join(root, 'content/_thoughts.md');
  const original = fs.readFileSync(file, 'utf8');
  atomicWrite(file, original.replace(initial.dailyThoughts[0].text, 'An edited local thought'), 0o644);
  assert.equal((await request('/api/site')).dailyThoughts[0].text, 'An edited local thought');
  const { NotebookStore } = await import('../app/server/storage.mjs');
  assert.equal(new NotebookStore(root).site().dailyThoughts[0].text, 'An edited local thought');
  atomicWrite(file, original.replace(initial.dailyThoughts[0].sourceUrl, 'javascript:alert(1)'), 0o644);
  const filtered = (await request('/api/site')).dailyThoughts;
  assert.equal(filtered.length, 7); assert.ok(filtered.every(thought => thought.sourceUrl.startsWith('https://')));
});

test('thought collections retain legacy shared metadata and isolate invalid mixed-source entries', async t => {
  const { root, request } = await fixture(t), file = path.join(root, 'content/_thoughts.md');
  const legacy = { author: 'Original author', work: 'Original work', translator: 'Original translator', source_url: 'https://example.org/original', quotes: [{ text: 'Legacy excerpt', reference: 'I.1' }] };
  atomicWrite(file, matter.stringify('# Thoughts\n', legacy), 0o644);
  const [thought] = (await request('/api/site')).dailyThoughts;
  assert.equal(thought.author, legacy.author); assert.equal(thought.sourceUrl, legacy.source_url); assert.equal(thought.translator, legacy.translator);
  const mixed = { ...legacy, quotes: [...legacy.quotes, { text: 'Different source', reference: 'II.2', author: 'Another author', work: 'Another work', translator: '', source_url: 'https://example.org/other' }, { text: 'Unsafe link', reference: 'III.3', source_url: 'javascript:alert(1)' }, { text: 'No reference' }, null] };
  atomicWrite(file, matter.stringify('# Thoughts\n', mixed), 0o644);
  const result = (await request('/api/site')).dailyThoughts;
  assert.equal(result.length, 2); assert.equal(result[1].author, 'Another author'); assert.equal(result[1].work, 'Another work'); assert.equal(result[1].translator, ''); assert.equal(result[1].sourceUrl, 'https://example.org/other');
  atomicWrite(file, matter.stringify('# Thoughts\n', { ...legacy, source_url: 'javascript:alert(1)' }), 0o644);
  assert.deepEqual((await request('/api/site')).dailyThoughts, []);
});

test('entry deletion requires owner confirmation and a fresh revision, closes live editing, and restores the saved Markdown', async t => {
  const { root, server, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Delete test entry', project: 'general', type: 'note' });
  const client = await connect(base, server.localKey, note.documentName);
  t.after(() => client.destroy());
  const before = await request(`/api/notes/${note.id}/deletion`);
  assert.equal((await request(`/api/notes/${note.id}/delete`, { expectedRevision: before.revision })).httpStatus, 400);
  assert.equal((await request(`/api/notes/${note.id}/delete`, { confirmed: true })).httpStatus, 428);
  assert.equal((await request(`/api/notes/${note.id}/deletion`, undefined, { Authorization: 'Bearer ' + server.assistantKey })).httpStatus, 403);
  assert.equal((await fetch(base + `/api/notes/${note.id}/deletion`)).status, 401);
  const changed = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'Preserve the latest live content.' });
  assert.equal((await request(`/api/notes/${note.id}/delete`, { confirmed: true, expectedRevision: before.revision })).httpStatus, 409);
  const preview = await request(`/api/notes/${note.id}/deletion`);
  const removed = await request(`/api/notes/${note.id}/delete`, { confirmed: true, expectedRevision: preview.revision });
  assert.equal(removed.httpStatus, 200); assert.equal(removed.deleted, true);
  assert.equal((await request(`/api/notes/${note.id}`)).httpStatus, 404);
  assert.equal(fs.existsSync(path.join(root, 'content', note.relativePath)), false);
  assert.equal(fs.readFileSync(path.join(root, 'content/.trash', removed.item.id, 'entry.md'), 'utf8'), changed.raw);
  client.doc.getText('markdown').insert(client.doc.getText('markdown').length, '\nAn old editor must not recreate this file.');
  client.destroy();
  server.hocuspocus.flushPendingStores(); await delay(50);
  assert.equal(fs.existsSync(path.join(root, 'content', note.relativePath)), false);
  assert.equal((await request('/api/trash')).httpStatus, 200);
  assert.equal((await request(`/api/trash/${removed.item.id}/restore`, {}, { Authorization: 'Bearer ' + server.assistantKey })).httpStatus, 403);
  assert.equal((await request(`/api/trash/${removed.item.id}/restore`, {})).httpStatus, 200);
  const restored = await request(`/api/notes/${note.id}`);
  assert.equal(restored.raw, changed.raw); assert.notEqual(restored.documentName, note.documentName);
  assert.equal(fs.readFileSync(path.join(root, 'content', note.relativePath), 'utf8'), changed.raw);
});

test('project deletion detects new entries and archives all notes and attachments; restoration never overwrites a recreated project', async t => {
  const { root, server, base, request } = await fixture(t);
  const project = await request('/api/projects', { title: 'Deletion fixture project' });
  const first = await request('/api/notes', { title: 'First fixture', project: project.slug, type: 'note' });
  const preview = await request(`/api/projects/${project.slug}/deletion`);
  const second = await request('/api/notes', { title: 'Second fixture', project: project.slug, type: 'note' });
  assert.equal((await request(`/api/projects/${project.slug}/delete`, { confirmed: true, expectedRevision: preview.revision })).httpStatus, 409);
  const attachment = path.join(root, 'content/projects', project.slug, 'attachments', 'fixture.pdf');
  atomicWrite(attachment, '%PDF-1.4\nSaved fixture attachment\n', 0o644);
  const latest = await request(`/api/projects/${project.slug}/deletion`);
  assert.equal(latest.entryCount, 2);
  const removed = await request(`/api/projects/${project.slug}/delete`, { confirmed: true, expectedRevision: latest.revision });
  assert.equal(removed.httpStatus, 200);
  assert.equal((await request(`/api/notes/${first.id}`)).httpStatus, 404);
  assert.equal((await request(`/api/notes/${second.id}`)).httpStatus, 404);
  assert.equal((await fetch(base + '/api/projects', { headers: { Authorization: 'Bearer ' + server.localKey } })).status, 200);
  assert.equal(fs.existsSync(path.dirname(path.dirname(attachment))), false);
  assert.match(fs.readFileSync(path.join(root, 'content/.trash', removed.item.id, 'project/attachments/fixture.pdf'), 'utf8'), /Saved fixture attachment/);
  assert.equal((await request(`/api/trash/${removed.item.id}/restore`, {})).httpStatus, 200);
  assert.equal((await request(`/api/notes/${first.id}`)).raw, first.raw);
  assert.equal((await request(`/api/notes/${second.id}`)).raw, second.raw);
  assert.equal(fs.existsSync(attachment), true);
  const next = await request(`/api/projects/${project.slug}/deletion`);
  const removedAgain = await request(`/api/projects/${project.slug}/delete`, { confirmed: true, expectedRevision: next.revision });
  assert.equal((await request('/api/projects', { title: 'Deletion fixture project' })).httpStatus, 201);
  assert.equal((await request(`/api/trash/${removedAgain.item.id}/restore`, {})).httpStatus, 409);
  assert.equal(fs.existsSync(path.join(root, 'content/.trash', removedAgain.item.id, 'project/attachments/fixture.pdf')), true);
});

test('deletion respects paused files, keeps Inbox, and does not reseed deleted starter content on restart', async t => {
  const { root, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Paused fixture', type: 'note', project: 'general' });
  const lease = await request(`/api/notes/${note.id}/file-edit`, {});
  const paused = await request(`/api/notes/${note.id}/deletion`);
  assert.equal((await request(`/api/notes/${note.id}/delete`, { confirmed: true, expectedRevision: paused.revision })).httpStatus, 423);
  assert.equal((await request(`/api/notes/${note.id}`)).httpStatus, 200);
  await request(`/api/notes/${note.id}/file-edit/finish`, { lease: lease.lease });
  assert.equal((await request('/api/projects/inbox/deletion')).httpStatus, 400);
  assert.equal((await request('/api/notes/project-general/deletion')).httpStatus, 400);
  const welcome = await request('/api/notes/welcome/deletion');
  const deletedWelcome = await request('/api/notes/welcome/delete', { confirmed: true, expectedRevision: welcome.revision });
  const general = await request('/api/projects/general/deletion');
  const deletedGeneral = await request('/api/projects/general/delete', { confirmed: true, expectedRevision: general.revision });
  assert.equal(deletedGeneral.httpStatus, 200);
  const { NotebookStore } = await import('../app/server/storage.mjs');
  const rebuilt = new NotebookStore(root);
  assert.equal(rebuilt.projects().some(project => project.slug === 'general'), false);
  assert.equal(rebuilt.projects().some(project => project.slug === 'inbox'), true);
  assert.equal(rebuilt.notes().some(note => note.id === 'welcome'), false);
  assert.equal((await request(`/api/trash/${deletedWelcome.item.id}/restore`, {})).httpStatus, 409);
  assert.equal((await request(`/api/trash/${deletedGeneral.item.id}/restore`, {})).httpStatus, 200);
  assert.equal((await request(`/api/trash/${deletedWelcome.item.id}/restore`, {})).httpStatus, 200);
  assert.equal((await request('/api/notes/welcome')).httpStatus, 200);
});

test('pinned entries stay first in every query, ordered by pin time rather than later edits', async t => {
  const { root, server, base, request } = await fixture(t);
  const headers = { Authorization: 'Bearer ' + server.localKey };
  const list = async query => (await fetch(base + '/api/notes' + query, { headers })).json();
  const oldTime = new Date(Date.now() - 60000).toISOString();
  const older = await request('/api/notes', { title: 'Pin ranking older', type: 'paper', project: 'general', metadata: { pinned: true, pinned_at: oldTime } });
  assert.equal(older.pinnedAt, oldTime);
  const newer = await request('/api/notes', { title: 'Pin ranking newer', type: 'paper', project: 'general' });
  let pinned = await request(`/api/notes/${newer.id}/edit`, { expectedHash: newer.hash, operation: 'metadata', metadata: { pinned: true } });
  assert.ok(pinned.pinnedAt); assert.ok(pinned.pinnedAt > oldTime); assert.match(pinned.raw, /pinned_at:/);
  const editedOlder = await request(`/api/notes/${older.id}/edit`, { expectedHash: older.hash, operation: 'append', text: 'Edited after the newer pin.' });
  assert.equal(editedOlder.pinnedAt, oldTime);
  const ordinary = await request('/api/notes', { title: 'Pin ranking ordinary', type: 'paper', project: 'general' });
  await request(`/api/notes/${ordinary.id}/edit`, { expectedHash: ordinary.hash, operation: 'metadata', metadata: { date: '2099-01-01' } });
  for (const query of ['', '?project=general', '?type=paper', '?q=Pin%20ranking']) assert.deepEqual((await list(query)).slice(0, 2).map(note => note.id), [newer.id, older.id]);
  const unpinned = await request(`/api/notes/${newer.id}/edit`, { expectedHash: pinned.hash, operation: 'metadata', metadata: { pinned: false } });
  assert.equal(unpinned.pinnedAt, null); assert.ok(!Object.hasOwn(unpinned.metadata, 'pinned_at'));
  assert.equal((await list(''))[0].id, older.id);
  pinned = await request(`/api/notes/${newer.id}/edit`, { expectedHash: unpinned.hash, operation: 'metadata', metadata: { pinned: true } });
  assert.ok(pinned.pinnedAt > new Date(newer.updated).toISOString());
  assert.equal(fs.readFileSync(path.join(root, 'content', pinned.relativePath), 'utf8'), pinned.raw);
  const { NotebookStore } = await import('../app/server/storage.mjs'); const rebuilt = new NotebookStore(root);
  assert.ok(rebuilt.get(newer.id).pinned_at);
});

test('pinning in live Markdown records its time and synchronizes the normalized file back to the browser', async t => {
  const { root, server, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Live pin', project: 'general', metadata: { pinned: false } });
  const client = await connect(base, server.localKey, note.documentName); t.after(() => client.destroy());
  const text = client.doc.getText('markdown'), at = text.toString().indexOf('pinned: false'); assert.ok(at >= 0);
  client.doc.transact(() => { text.delete(at, 'pinned: false'.length); text.insert(at, 'pinned: true'); });
  let saved;
  await until(async () => { saved = await request(`/api/notes/${note.id}`); return !!saved.pinnedAt && saved.hash === saved.savedHash && text.toString() === saved.raw; }, 'pin timestamp synchronization');
  assert.equal(fs.readFileSync(path.join(root, 'content', saved.relativePath), 'utf8'), saved.raw);
});

test('the Markdown file link opens the saved source inline and enforces notebook authentication', async t => {
  const { root, server, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Markdown file view', project: 'general', body: '# Markdown file view\n\n<script>example text</script>\n' });
  const url = base + `/api/notes/${note.id}/raw?view=1`;
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + server.localKey } });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /^text\/plain/); assert.match(response.headers.get('content-disposition'), /^inline/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert.equal(await response.text(), fs.readFileSync(path.join(root, 'content', note.relativePath), 'utf8'));
});

test('two live clients merge simultaneous edits and API edits into the same Markdown file', async t => {
  const { root, server, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Shared progress', project: 'general' });
  const a = await connect(base, server.localKey, note.documentName), b = await connect(base, server.localKey, note.documentName);
  t.after(() => { a.destroy(); b.destroy(); });
  const ta = a.doc.getText('markdown'), tb = b.doc.getText('markdown');
  assert.equal(ta.toString(), note.raw); assert.equal(tb.toString(), note.raw);
  ta.insert(ta.length, '\nObservation from A.\n'); tb.insert(tb.length, '\nObservation from B.\n');
  await until(() => ta.toString().includes('Observation from B.') && tb.toString().includes('Observation from A.'), 'merged browser edits');
  await until(() => fs.readFileSync(path.join(root, 'content', note.relativePath), 'utf8') === ta.toString(), 'durable Markdown file');
  const current = await request(`/api/notes/${note.id}`);
  const updated = await request(`/api/notes/${note.id}/edit`, { expectedHash: current.hash, operation: 'append', text: 'Assistant added this.' });
  assert.equal(updated.httpStatus, 200);
  await until(() => ta.toString().includes('Assistant added this.') && tb.toString().includes('Assistant added this.'), 'API edit reaches browsers');
});

test('file-edit sessions pause writes and synchronize a direct disk edit', async t => {
  const { root, request, server } = await fixture(t);
  const note = await request('/api/notes', { title: 'File editing', project: 'general' });
  const session = await request(`/api/notes/${note.id}/file-edit`, {});
  assert.ok(session.lease);
  const blocked = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'should wait' }); assert.equal(blocked.httpStatus, 423);
  fs.appendFileSync(path.join(root, 'content', note.relativePath), '\nWritten with a file editor.\n');
  const ended = await request(`/api/notes/${note.id}/file-edit/finish`, { lease: session.lease });
  assert.equal(ended.httpStatus, 200); assert.match(ended.raw, /Written with a file editor/);
  const revisions = server.store.history(note.id);
  assert.ok(revisions.some(item => server.store.historyRaw(note.id, item.key) === note.raw), 'The text before a direct file edit must remain recoverable.');
});

test('a published entry cannot be used to read a different draft through its project file route', async t => {
  const { request, base } = await fixture(t);
  const draft = await request('/api/notes', { title: 'Private draft fixture', type: 'note' });
  const pathInProject = '../' + draft.relativePath.split('/').slice(2).join('/');
  const response = await fetch(base + `/api/notes/welcome/file?path=${encodeURIComponent(pathInProject)}`, { headers: { 'Tailscale-User-Login': 'reader@example.test' } });
  assert.ok([403, 404].includes(response.status), 'Draft visibility must apply to project file links as well.');
});

test('Markdown parsing and serialization do not retain every document version in the global parser cache', async t => {
  const { request } = await fixture(t);
  const before = new Set(Object.keys(matter.cache));
  let note = await request('/api/notes', { title: 'Parser lifetime fixture', type: 'note' });
  for (let index = 0; index < 8; index++) note = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'append', text: 'Version ' + index });
  assert.equal(note.httpStatus, 200);
  assert.deepEqual(Object.keys(matter.cache).filter(key => !before.has(key)), []);
});

test('named section edits ignore sample headings inside fenced code and keep neighboring sections', async t => {
  const { request } = await fixture(t);
  const body = '# Section fixture\n\n```markdown\n## Findings\nExample only.\n```\n\n## Findings\n\nOld evidence.\n\n### Detail\n\nOld detail.\n\n## Next steps\n\nKeep the next experiment.\n';
  const note = await request('/api/notes', { title: 'Section fixture', type: 'note', body });
  const saved = await request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'section', section: 'Findings', text: 'Verified evidence.' });
  assert.equal(saved.httpStatus, 200);
  assert.match(saved.raw, /```markdown\n## Findings\nExample only\.\n```/);
  assert.match(saved.raw, /## Findings\n\nVerified evidence\./);
  assert.doesNotMatch(saved.raw, /Old evidence|Old detail/);
  assert.match(saved.raw, /## Next steps\n\nKeep the next experiment\./);
});

test('invalid note payloads fail with validation errors without creating entries', async t => {
  const { request, server } = await fixture(t), before = server.store.notes().length;
  for (const input of [{ title: 42 }, { title: ['Wrong type'] }, { title: 'Metadata fixture', metadata: null }, { title: 'Metadata fixture', metadata: [] }, { title: 'Body fixture', body: { text: 'Wrong type' } }]) {
    assert.equal((await request('/api/notes', input)).httpStatus, 400);
  }
  assert.equal(server.store.notes().length, before);
  const note = await request('/api/notes/welcome');
  assert.equal((await request('/api/notes/welcome/edit', { operation: 'metadata', expectedHash: note.hash, metadata: { title: ['Wrong type'] } })).httpStatus, 422);
});

test('executable front matter cannot run through either preview or validated note edits', async t => {
  const { request } = await fixture(t), marker = '__notebook_preview_audit_marker';
  const note = await request('/api/notes/welcome');
  const code = `---js\n(() => { globalThis.${marker} = true; return ${JSON.stringify(note.metadata)}; })()\n---\nText.\n`;
  try {
    const preview = await request('/api/notes/welcome/render', { raw: code });
    assert.equal(preview.httpStatus, 200);
    assert.equal(globalThis[marker], undefined);
    assert.equal((await request('/api/notes/welcome/edit', { expectedHash: note.hash, operation: 'replace', text: code })).httpStatus, 422);
    assert.equal(globalThis[marker], undefined);
    assert.equal((await request('/api/notes/welcome')).raw, note.raw);
  } finally { delete globalThis[marker]; }
});

test('publishing an entry does not expose its earlier draft revisions to readers', async t => {
  const { request, server, base } = await fixture(t);
  const draft = await request('/api/notes', { title: 'Revision visibility fixture', type: 'note', body: 'Private draft evidence.\n' });
  const published = await request(`/api/notes/${draft.id}/edit`, { expectedHash: draft.hash, operation: 'metadata', metadata: { status: 'published' } });
  const headers = { 'Tailscale-User-Login': 'reader@example.test' };
  const oldKey = server.store.history(draft.id).find(item => server.store.historyRaw(draft.id, item.key) === draft.raw).key;
  const old = await fetch(base + `/api/notes/${draft.id}/history/raw?key=${encodeURIComponent(oldKey)}`, { headers });
  assert.equal(old.status, 404);
  assert.deepEqual(await (await fetch(base + `/api/notes/${draft.id}/history`, { headers })).json(), []);
  await request(`/api/notes/${draft.id}/edit`, { expectedHash: published.hash, operation: 'append', text: 'Published update.' });
  const revisions = await (await fetch(base + `/api/notes/${draft.id}/history`, { headers })).json();
  assert.ok(revisions.length > 0);
  for (const item of revisions) assert.equal(matter(server.store.historyRaw(draft.id, item.key), {}).data.status, 'published');
  assert.equal(server.store.historyRaw(draft.id, oldKey), draft.raw);
});

test('PDF attachments support ranges and remain private; traversal and symlinks are rejected', async t => {
  const { root, server, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'PDF reading', type: 'paper', project: 'general', metadata: { pdf_url: 'https://arxiv.org/pdf/1706.03762' } });
  assert.equal(note.paperUrl, 'https://arxiv.org/pdf/1706.03762');
  const pdf = Buffer.from('%PDF-1.4\nA test PDF fixture\n%%EOF');
  const form = new FormData(); form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf');
  const upload = await fetch(base + `/api/notes/${note.id}/attachments`, { method: 'POST', headers: { Authorization: 'Bearer ' + server.localKey }, body: form });
  const result = await upload.json(); assert.equal(upload.status, 201);
  const updated = await request(`/api/notes/${note.id}`);
  assert.equal(updated.pdf_file, result.path); assert.equal(updated.source_lookup.status, 'not_found');
  assert.match(updated.paperUrl, /^\/api\/notes\/[^/]+\/file\?path=/);
  assert.equal(updated.pdf_url, 'https://arxiv.org/pdf/1706.03762');
  assert.equal((await fetch(base + updated.paperUrl)).status, 401);
  const range = await fetch(base + updated.paperUrl, { headers: { Authorization: 'Bearer ' + server.localKey, Range: 'bytes=0-7' } });
  assert.equal(range.status, 206); assert.equal(range.headers.get('content-type'), 'application/pdf'); assert.match(range.headers.get('content-disposition'), /^inline/); assert.equal((await range.arrayBuffer()).byteLength, 8);
  const traversal = await fetch(base + `/api/notes/${note.id}/file?path=${encodeURIComponent('../../../../config/access.json')}`, { headers: { Authorization: 'Bearer ' + server.localKey } }); assert.ok([403, 404].includes(traversal.status));
  const link = path.join(root, 'content/projects/general/attachments/private.json'); fs.symlinkSync(path.join(root, 'config/access.json'), link);
  const symlink = await fetch(base + `/api/notes/${note.id}/file?path=${encodeURIComponent('../attachments/private.json')}`, { headers: { Authorization: 'Bearer ' + server.localKey } }); assert.equal(symlink.status, 403);
});

test('PDF upload saves source metadata through the live document without losing concurrent edits', async t => {
  let release, started;
  const waiting = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { started = resolve; });
  const { root, server, base, request } = await fixture(t, { paperLookup: async input => { assert.equal(input.filename, 'paper.pdf'); started(); await waiting; return { source_url: 'https://arxiv.org/abs/1706.03762', pdf_url: 'https://arxiv.org/pdf/1706.03762', arxiv_id: '1706.03762', lookup: { status: 'matched', provider: 'arXiv', message: 'Online source saved.' } }; } });
  const note = await request('/api/notes', { title: 'Attention Is All You Need', type: 'paper', project: 'general' });
  const client = await connect(base, server.localKey, note.documentName); t.after(() => client.destroy());
  const form = new FormData(); form.append('file', new Blob(['%PDF-1.4\nlocal'], { type: 'application/pdf' }), 'paper.pdf');
  const uploading = fetch(base + `/api/notes/${note.id}/attachments`, { method: 'POST', headers: { Authorization: 'Bearer ' + server.localKey }, body: form });
  await ready;
  const current = await request(`/api/notes/${note.id}`); assert.ok(current.pdf_file); assert.equal(current.source_lookup.status, 'searching');
  await request(`/api/notes/${note.id}/edit`, { expectedHash: current.hash, operation: 'append', text: 'An observation written during lookup.' });
  release(); const upload = await uploading, result = await upload.json(); assert.equal(upload.status, 201);
  assert.equal(result.note.source_url, 'https://arxiv.org/abs/1706.03762'); assert.match(result.note.paperUrl, /^\/api\//); assert.match(result.note.raw, /An observation written during lookup/);
  assert.equal(fs.readFileSync(path.join(root, 'content', result.note.relativePath), 'utf8'), result.note.raw);
  await until(() => client.doc.getText('markdown').toString() === result.note.raw, 'source URL reaches live editor');
  const reader = await fetch(base + `/api/notes/${note.id}/source-lookup`, { method: 'POST', headers: { 'Tailscale-User-Login': 'reader@example.test', 'Content-Type': 'application/json' }, body: '{}' }); assert.equal(reader.status, 403);
});

test('source lookup preserves manual URLs, and a failed retry leaves the saved PDF and source intact', async t => {
  let failLookup = false;
  const { base, server, request } = await fixture(t, { paperLookup: async () => { if (failLookup) throw new Error('offline'); return { source_url: 'https://doi.org/10.1234/found', pdf_url: 'https://example.org/found.pdf', lookup: { status: 'matched', message: 'Found.' } }; } });
  const note = await request('/api/notes', { title: 'Manual reference', type: 'paper', project: 'general', metadata: { source_url: 'https://example.org/chosen', pdf_url: 'https://example.org/chosen.pdf' } });
  const form = new FormData(); form.append('file', new Blob(['%PDF-1.4\nlocal']), 'paper.pdf');
  const result = await (await fetch(base + `/api/notes/${note.id}/attachments`, { method: 'POST', headers: { Authorization: 'Bearer ' + server.localKey }, body: form })).json();
  assert.equal(result.note.source_url, 'https://example.org/chosen'); assert.equal(result.note.pdf_url, 'https://example.org/chosen.pdf');
  failLookup = true;
  const retried = await request(`/api/notes/${note.id}/source-lookup`, {}); assert.equal(retried.httpStatus, 200); assert.equal(retried.source_lookup.status, 'unavailable'); assert.equal(retried.pdf_file, result.path); assert.equal(retried.source_url, 'https://example.org/chosen');
});

test('entry list previews render red text and preserve complete math at the excerpt boundary', async t => {
  const { base, server, request } = await fixture(t);
  const formula = String.raw`$\textcolor{#ff6b6b}{\text{Read this in red}}$`;
  const note = await request('/api/notes', { title: 'Red preview', project: 'general', type: 'paper', body: '# Red preview\n\n' + formula + '\n\nMore context.' });
  const list = await (await fetch(base + '/api/notes?type=paper', { headers: { Authorization: 'Bearer ' + server.localKey } })).json();
  const preview = list.find(item => item.id === note.id).excerptHtml;
  assert.match(preview, /color:#ff6b6b/); assert.match(preview, /Read\u00a0this\u00a0in\u00a0red/);
  assert.ok(!preview.includes('textcolor')); assert.ok(!preview.includes('# Red preview'));
  const boundary = await request('/api/notes', { title: 'Boundary preview', body: 'A'.repeat(195) + ' ' + formula + ' excluded tail' });
  assert.match(boundary.excerptHtml, /color:#ff6b6b/); assert.match(boundary.excerptHtml, /Read\u00a0this\u00a0in\u00a0red/);
  assert.ok(!boundary.excerptHtml.includes('excluded tail'));
});

test('entry list previews elide tagged display equations while the entry renders them', async t => {
  const { base, server, request } = await fixture(t);
  const equation = String.raw`x_{t+1}=Ax_t+Bu_t, \tag{1}`;
  for (const displayMath of ['\n\n$$\n' + equation + '\n$$\n\n', ' $$' + equation + '$$ ']) {
    const note = await request('/api/notes', {
      title: 'Tagged equation preview',
      body: 'Consider a linear system' + displayMath + 'where $x_t$ is the measured state.',
    });
    const list = await (await fetch(base + '/api/notes', { headers: { Authorization: 'Bearer ' + server.localKey } })).json();
    const { excerptHtml } = list.find(item => item.id === note.id);
    assert.match(excerptHtml, /Consider a linear system … where/);
    assert.match(excerptHtml, /class="katex"/);
    assert.doesNotMatch(excerptHtml, /katex-error|\\tag/);
    const { html } = await request(`/api/notes/${note.id}`);
    assert.match(html, /class="katex-display"/);
    assert.doesNotMatch(html, /katex-error/);
  }
});

test('entry list previews keep unsafe HTML and links inert and bound long math input', async t => {
  const { request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Safe preview', body: '<script>alert(1)</script> <img src=x onerror=alert(1)> [bad](javascript:alert(1)) $\\href{javascript:alert(1)}{x}$' });
  assert.ok(!/<script|<img|<a\b|<[^>]*\sonerror=/.test(note.excerptHtml));
  const long = await request('/api/notes', { title: 'Long preview', body: '$' + 'x'.repeat(3000) + '$' });
  assert.ok(long.excerptHtml.length <= 210); assert.ok(!long.excerptHtml.includes('katex'));
});

test('files rebuild a notebook without runtime state, and safe Markdown rendering rejects scripts', async t => {
  const { root, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Portable note', project: 'general', type: 'note', body: '# Portable note\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n\n$x^2$\n' });
  const { NotebookStore } = await import('../app/server/storage.mjs');
  const rebuiltRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-rebuild-')); t.after(() => fs.rmSync(rebuiltRoot, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'content'), path.join(rebuiltRoot, 'content'), { recursive: true });
  const rebuilt = new NotebookStore(rebuiltRoot);
  assert.equal(rebuilt.get(note.id).raw, note.raw); assert.equal(rebuilt.record(note.id).hash, digest(note.raw));
  const rendered = await request(`/api/notes/${note.id}/render`, { raw: note.raw });
  assert.ok(!rendered.html.includes('<script>')); assert.ok(!rendered.html.includes('href="javascript:')); assert.match(rendered.html, /katex/);
});

test('restart keeps saved documents and epochs, while an offline file edit starts a new safe session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-restart-'));
  let instance;
  t.after(async () => { if (instance) await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  instance = await startNotebook({ root, port: 0 });
  const auth = () => ({ Authorization: 'Bearer ' + instance.localKey });
  let base = `http://127.0.0.1:${instance.port}`;
  const created = await fetch(base + '/api/notes', { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Durable restart', project: 'general' }) });
  const note = await created.json();
  const edited = await fetch(base + `/api/notes/${note.id}/edit`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'append', expectedHash: note.hash, text: 'Saved before restart.' }) });
  assert.equal(edited.status, 200);
  await instance.close(); instance = await startNotebook({ root, port: 0 }); base = `http://127.0.0.1:${instance.port}`;
  const restored = await (await fetch(base + `/api/notes/${note.id}`, { headers: auth() })).json();
  assert.match(restored.raw, /Saved before restart/); assert.equal(restored.documentName, note.documentName);
  await instance.close(); instance = null;
  fs.appendFileSync(path.join(root, 'content', note.relativePath), '\nAn offline file change.\n');
  instance = await startNotebook({ root, port: 0 }); base = `http://127.0.0.1:${instance.port}`;
  const external = await (await fetch(base + `/api/notes/${note.id}`, { headers: auth() })).json();
  assert.match(external.raw, /An offline file change/); assert.notEqual(external.documentName, note.documentName);
});

test('a racing disk edit is preserved instead of being overwritten by the live editor', async t => {
  const { server, root, base, request } = await fixture(t);
  const note = await request('/api/notes', { title: 'Conflict recovery', project: 'general' });
  const a = await connect(base, server.localKey, note.documentName); t.after(() => a.destroy());
  const file = path.join(root, 'content', note.relativePath);
  fs.appendFileSync(file, '\nExternal writer version.\n');
  a.doc.getText('markdown').insert(a.doc.getText('markdown').length, '\nBrowser writer version.\n');
  await until(() => server.store.record(note.id).conflict, 'conflict detection');
  assert.match(fs.readFileSync(file, 'utf8'), /External writer version/);
  const history = server.store.history(note.id);
  assert.ok(history.filter(h => h.kind === 'recovery').length >= 2);
  const resolved = await request(`/api/notes/${note.id}/conflict`, { strategy: 'disk' });
  assert.equal(resolved.httpStatus, 200); assert.match(resolved.raw, /External writer version/);
  assert.ok(server.store.history(note.id).some(h => /Browser writer version/.test(server.store.historyRaw(note.id, h.key))));
});

test('moving a live entry preserves its ID, attachments, pins, body, history and stable URLs', async t => {
  const { root, server, base, request } = await fixture(t);
  const destination = await request('/api/projects', { title: 'Move target', color: 'green' });
  let note = await request('/api/notes', { title: 'Move this note', type: 'note', project: 'general', metadata: { pinned: true, custom: { keep: true } }, body: '# Move this note\n\nKeep this text.\n\n![Figure](../attachments/figure.png)\n' });
  atomicWrite(path.join(root, 'content/projects/general/attachments/figure.png'), Buffer.from('Exact figure bytes'), 0o644);
  const browser = await connect(base, server.localKey, note.documentName); t.after(() => browser.destroy());
  const events = []; browser.provider.on('stateless', ({ payload }) => events.push(JSON.parse(payload)));
  const text = browser.doc.getText('markdown'); text.insert(text.length, '\nLive browser observation.\n');
  await until(() => server.store.get(note.id).raw.includes('Live browser observation.'), 'live edit before move');
  note = await request('/api/notes/' + note.id);
  const original = matter(note.raw, {}), oldPath = note.relativePath;
  const input = { expectedHash: note.hash, project: destination.slug, requestId: crypto.randomUUID() };
  const moved = await request(`/api/notes/${note.id}/move`, input);
  assert.equal(moved.httpStatus, 200, moved.error); assert.equal(moved.id, note.id); assert.equal(moved.project, destination.slug);
  assert.notEqual(moved.documentName, note.documentName); assert.equal(matter(moved.raw, {}).content, original.content);
  assert.deepEqual(moved.metadata.custom, original.data.custom); assert.equal(moved.pinnedAt, note.pinnedAt);
  assert.equal(fs.existsSync(path.join(root, 'content', oldPath)), false);
  assert.ok(fs.existsSync(path.join(root, 'content', moved.relativePath)));
  assert.equal(server.store.attachment(note.id, '../attachments/figure.png'), fs.realpathSync(path.join(root, 'content/projects/move-target/attachments/figure.png')));
  assert.equal(fs.readFileSync(server.store.attachment(note.id, '../attachments/figure.png'), 'utf8'), 'Exact figure bytes');
  assert.equal(fs.readFileSync(path.join(root, 'content/projects/general/attachments/figure.png'), 'utf8'), 'Exact figure bytes');
  await until(() => events.some(event => event.type === 'moved'), 'move notification');
  assert.equal((await request(`/api/notes/${note.id}/move`, input)).replayed, true);
  const history = server.store.history(note.id);
  const revision = history.find(item => server.store.historyRaw(note.id, item.key) === note.raw); assert.ok(revision);
  const restored = await request(`/api/notes/${note.id}/restore`, { expectedHash: moved.hash, key: revision.key });
  assert.equal(restored.httpStatus, 200); assert.equal(restored.project, destination.slug); assert.equal(matter(restored.raw, {}).content, original.content);
  const freshBrowser = await connect(base, server.localKey, restored.documentName); t.after(() => freshBrowser.destroy());
  assert.match(freshBrowser.doc.getText('markdown').toString(), /project: move-target/);
});

test('entry moves check both project permissions, revisions, project type and attachment collisions', async t => {
  const { root, server, request } = await fixture(t);
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'config/access.json'), 'utf8')); conf.members['editor@example.test'] = { role: 'editor', projects: ['general'] }; atomicWrite(path.join(root, 'config/access.json'), JSON.stringify(conf));
  const note = await request('/api/notes', { title: 'Guard move', type: 'note', project: 'general', body: '# Guard move\n\n![Figure](../attachments/figure.png)\n' });
  atomicWrite(path.join(root, 'content/projects/general/attachments/figure.png'), 'original');
  atomicWrite(path.join(root, 'content/inbox/attachments/figure.png'), 'different');
  const move = (project, extra = {}, headers = {}) => request(`/api/notes/${note.id}/move`, { expectedHash: note.hash, requestId: crypto.randomUUID(), project, ...extra }, headers);
  assert.equal((await move('inbox', {}, { Authorization: '', 'Tailscale-User-Login': 'reader@example.test' })).httpStatus, 403);
  assert.equal((await move('inbox', {}, { Authorization: '', 'Tailscale-User-Login': 'editor@example.test' })).httpStatus, 403);
  assert.equal((await move('does-not-exist')).httpStatus, 404);
  assert.equal((await move('inbox', { expectedHash: 'stale' })).httpStatus, 409);
  assert.equal((await move('inbox', { expectedHash: '' })).httpStatus, 428);
  assert.equal((await move('inbox')).httpStatus, 409);
  assert.equal((await request('/api/notes/' + note.id)).hash, note.hash);
  assert.equal(fs.readFileSync(path.join(root, 'content/inbox/attachments/figure.png'), 'utf8'), 'different');
  const overview = server.store.projects().find(item => item.slug === 'general');
  const current = await request('/api/notes/' + overview.noteId);
  assert.equal((await request(`/api/notes/${current.id}/move`, { expectedHash: current.hash, project: 'inbox', requestId: crypto.randomUUID() })).httpStatus, 400);
  const lease = await request(`/api/notes/${note.id}/file-edit`, {}); assert.ok(lease.lease);
  assert.equal((await move('inbox')).httpStatus, 423);
  await request(`/api/notes/${note.id}/file-edit/finish`, { lease: lease.lease });
});

test('interrupted Markdown moves recover before catalog scanning without creating duplicate entry IDs', async t => {
  const { NotebookStore } = await import('../app/server/storage.mjs');
  for (const stage of ['before-rename', 'after-rename', 'after-write']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-move-recovery-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new NotebookStore(root), note = store.create({ title: 'Recovery fixture', type: 'note', project: 'general' });
    const destination = path.join(store.projectRoot('inbox'), 'notes', path.basename(note.file));
    const parsed = matter(note.raw, {}); parsed.data.project = 'inbox'; const raw = matter.stringify(parsed.content, parsed.data);
    const journal = path.join(store.state, 'relocations', 'interrupted.json');
    atomicWrite(journal, JSON.stringify({ source: note.relativePath, destination: path.relative(store.content, destination), beforeHash: note.hash, raw }));
    if (stage !== 'before-rename') { fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.renameSync(note.file, destination); }
    if (stage === 'after-write') atomicWrite(destination, raw, 0o644);
    const recovered = new NotebookStore(root);
    assert.equal(recovered.get(note.id).project, 'inbox'); assert.equal(recovered.get(note.id).raw, raw);
    assert.equal(fs.existsSync(note.file), false); assert.equal(fs.existsSync(journal), false);
    assert.equal(recovered.notes().filter(item => item.id === note.id).length, 1);
  }
});

test('project moves allow an aliased notebook root but reject a symlink inside a destination project', async t => {
  const { NotebookStore } = await import('../app/server/storage.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-move-alias-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const actual = path.join(root, 'actual'); fs.mkdirSync(actual); const alias = path.join(root, 'alias'); fs.symlinkSync(actual, alias, 'dir');
  const store = new NotebookStore(alias), note = store.create({ title: 'Aliased folder', project: 'general', type: 'note', body: '# Aliased folder\n' });
  store.requireProject('inbox');
  assert.equal(store.moveEntry(note.id, 'inbox', note.raw).project, 'inbox');
  const second = store.create({ title: 'Block a nested symlink', project: 'general', type: 'note', body: '# Block a nested symlink\n\n![Figure](../attachments/second.png)\n' });
  atomicWrite(path.join(store.projectRoot('general'), 'attachments/second.png'), 'fixture');
  const elsewhere = path.join(actual, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(store.projectRoot('inbox'), 'attachments'), 'dir');
  assert.throws(() => store.moveEntry(second.id, 'inbox', second.raw), error => error.status === 403);
  assert.equal(fs.existsSync(path.join(elsewhere, 'second.png')), false);
});
