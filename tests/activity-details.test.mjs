import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, today } from '../app/server/storage.mjs';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-activity-details-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] }, 'editor@test': { role: 'editor', projects: ['general'] } } }));
  const server = await startNotebook({ root, port: 0, todoNow: () => new Date('2026-10-20T16:00:00Z') }), base = `http://127.0.0.1:${server.port}`;
  t.after(async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = async (route, body, login = 'owner@test') => {
    const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Tailscale-User-Login': login, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const create = async input => (await request('/api/todos', { requestId: randomUUID(), title: 'Task', project: 'general', deadline: '2026-10-20', ...input })).data;
  const update = async (todo, patch) => (await request('/api/todos/' + todo.id, { requestId: randomUUID(), expectedHash: todo.hash, ...patch })).data;
  return { root, server, base, request, create, update };
}

test('date details list updated notes once and deduplicate tasks due and completed on the date', async t => {
  const f = await fixture(t), date = '2026-10-20';
  const note = f.server.store.create({ title: 'Recorded paper', type: 'paper', project: 'general' });
  f.server.store.recordActivity(note, { date }); f.server.store.recordActivity(note, { date });
  let both = await f.create({ title: 'Due and completed' }); both = await f.update(both, { completed: true });
  const dueOnly = await f.create({ title: 'Due only' });
  let completedOnly = await f.create({ title: 'Completed early', deadline: '2026-10-22' }); completedOnly = await f.update(completedOnly, { completed: true });
  await f.create({ title: 'Unrelated', deadline: '2026-10-23' });
  const result = await f.request('/api/dashboard/activity/' + date); assert.equal(result.status, 200);
  assert.equal(result.data.date, date); assert.equal(result.data.timezone, 'America/New_York');
  assert.equal(result.data.entries.filter(item => item.id === note.id).length, 1);
  assert.deepEqual(result.data.todos.map(item => item.id).sort(), [both.id, dueOnly.id, completedOnly.id].sort());
  const task = result.data.todos.find(item => item.id === both.id);
  assert.equal(task.due, true); assert.equal(task.completedOnDate, true); assert.equal(task.completed, true);
  assert.equal(result.data.todos.find(item => item.id === dueOnly.id).completedOnDate, false);
  assert.equal(result.data.todos.find(item => item.id === completedOnly.id).due, false);
  assert.equal(result.data.entries.find(item => item.id === note.id).url, '/#/note/' + note.id);
  assert.equal(task.url, '/#/todos?task=' + both.id);
  assert.ok(result.data.entries.every(item => !('raw' in item) && !('file' in item)));
  assert.ok(result.data.todos.every(item => !('raw' in item) && !('file' in item)));
});

test('reopened tasks keep historical completion details and finished tasks retain their deadline association', async t => {
  const f = await fixture(t), task = await f.create({ deadline: '2026-10-21' });
  const done = await f.update(task, { completed: true });
  let result = (await f.request('/api/dashboard/activity/2026-10-21')).data.todos.find(item => item.id === task.id);
  assert.equal(result.due, true); assert.equal(result.completed, true); assert.equal(result.completedOnDate, false);
  await f.update(done, { completed: false });
  result = (await f.request('/api/dashboard/activity/2026-10-20')).data.todos.find(item => item.id === task.id);
  assert.equal(result.completed, false); assert.equal(result.completedOnDate, true); assert.equal(result.due, false);
});

test('date details enforce current project/publishing access, including after note and task moves', async t => {
  const f = await fixture(t), date = '2026-10-20';
  const note = f.server.store.create({ title: 'Private after moving', project: 'general' }); f.server.store.recordActivity(note, { date });
  const hidden = f.server.store.create({ title: 'Inbox private', project: 'inbox' }); f.server.store.recordActivity(hidden, { date });
  const open = await f.create({ title: 'General task' });
  const privateTask = await f.create({ title: 'Private task', project: 'inbox' });
  let reader = (await f.request('/api/dashboard/activity/' + date, undefined, 'reader@test')).data;
  assert.equal(reader.entries.some(item => item.id === note.id), false); // Still a draft.
  assert.deepEqual(reader.todos.map(item => item.id), [open.id]);
  const published = (await f.request(`/api/notes/${note.id}/edit`, { expectedHash: note.hash, operation: 'metadata', metadata: { status: 'published' } })).data;
  reader = (await f.request('/api/dashboard/activity/' + date, undefined, 'reader@test')).data;
  assert.equal(reader.entries.some(item => item.id === note.id), true);
  await f.request(`/api/notes/${note.id}/move`, { requestId: randomUUID(), expectedHash: published.hash, project: 'inbox' });
  await f.update(open, { project: 'inbox', completed: true });
  for (const login of ['reader@test', 'editor@test']) {
    const value = (await f.request('/api/dashboard/activity/' + date, undefined, login)).data;
    assert.equal(value.entries.some(item => [note.id, hidden.id].includes(item.id)), false);
    assert.equal(value.todos.some(item => [open.id, privateTask.id].includes(item.id)), false);
    assert.doesNotMatch(JSON.stringify(value), /Private after moving|Private task|Inbox private/);
  }
  const owner = (await f.request('/api/dashboard/activity/' + date)).data;
  assert.equal(owner.entries.some(item => item.id === note.id), true);
});

test('date details validate real dates, require authentication, return explicit empty lists, and do not write content', async t => {
  const f = await fixture(t);
  const ledger = path.join(f.root, 'content/_activity.md'), before = fs.readFileSync(ledger, 'utf8');
  assert.equal((await fetch(f.base + '/api/dashboard/activity/2026-10-20')).status, 401);
  for (const date of ['2026-02-30', '2026-2-03', '1999-12-31', '2201-01-01', 'invalid']) assert.equal((await f.request('/api/dashboard/activity/' + date)).status, 400);
  const value = (await f.request('/api/dashboard/activity/2199-01-01')).data;
  assert.deepEqual(value.entries, []); assert.deepEqual(value.todos, []);
  assert.equal(fs.readFileSync(ledger, 'utf8'), before);
  const response = await fetch(f.base + '/api/dashboard/activity/' + today(), { headers: { 'Tailscale-User-Login': 'owner@test' } });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('project totals and calendar count journal records once on their Eastern journal date', async t => {
  const f = await fixture(t);
  const day = '2026-11-12';
  const ownerBefore = (await f.request('/api/projects')).data.find(project => project.slug === 'general').entryCounts;
  const readerBefore = (await f.request('/api/projects', undefined, 'reader@test')).data[0].entryCounts;
  const note = f.server.store.create({ title: 'Calendar draft', project: 'general' });
  f.server.store.recordActivity(note, { date: day });
  const write = async (action, data) => {
    const result = await f.request('/api/experiment-journal/' + action, { requestId: randomUUID(), ...data });
    assert.equal(result.status, 200, result.data.error);
    return result.data;
  };
  const { runId, title } = await write('reserve', { project: 'general', title: 'Calendar launch fixture' });
  assert.equal((await f.request('/api/dashboard/activity?year=2026&journal=1')).data.journalTotal, 0);
  await write('status', { title, runId, status: 'queued', eventAt: '2026-11-12T04:59:58Z' });
  const calendar = '/api/dashboard/activity?year=2026&journal=1';
  assert.equal((await f.request(calendar)).data.days.find(item => item.date === '2026-11-11').journalCount, 1);
  const launch = await write('status', { title, runId, status: 'running', eventAt: '2026-11-12T05:00:02Z' });
  await write('status', { title, runId, status: 'failed', eventAt: '2026-11-13T05:00:02Z' });
  const hidden = await write('reserve', { project: 'inbox', title: 'Private journal fixture' });
  await write('status', { title: hidden.title, runId: hidden.runId, status: 'running', eventAt: '2026-11-12T06:00:00Z' });

  const owner = (await f.request(calendar)).data;
  const reader = (await f.request(calendar, undefined, 'reader@test')).data;
  assert.equal(owner.journalTotal, 2);
  assert.deepEqual(owner.days.find(item => item.date === day), { date: day, entryCount: 1, todoCount: 0, journalCount: 2, count: 3 });
  assert.equal(owner.days.some(item => item.date !== day && item.journalCount), false);
  assert.deepEqual(reader.days.find(item => item.date === day), { date: day, entryCount: 0, todoCount: 0, journalCount: 1, count: 1 });
  const details = (await f.request('/api/dashboard/activity/' + day + '?journal=1', undefined, 'reader@test')).data;
  assert.deepEqual(details.journals.map(({ id, journalId, url }) => ({ id, journalId, url })), [
    { id: runId, journalId: launch.journalId, url: launch.reportUrl },
  ]);
  const overview = (await f.request('/api/dashboard/activity?year=2026')).data;
  assert.equal(overview.days.find(item => item.date === day).count, 1);
  assert.equal(Object.hasOwn(overview, 'journalTotal'), false);
  const ownerCounts = (await f.request('/api/projects')).data.find(project => project.slug === 'general').entryCounts;
  const readerCounts = (await f.request('/api/projects', undefined, 'reader@test')).data[0].entryCounts;
  assert.deepEqual(ownerCounts, { entries: ownerBefore.entries + 1, journals: ownerBefore.journals + 1 });
  assert.deepEqual(readerCounts, { entries: readerBefore.entries, journals: readerBefore.journals + 1 });
});
