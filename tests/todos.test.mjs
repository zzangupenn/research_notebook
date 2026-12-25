import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import matter from 'gray-matter';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, NotebookStore } from '../app/server/storage.mjs';
import { TodoStore } from '../app/server/todos.mjs';
import { completionDate, validDeadline, deadlineInDays } from '../app/todos.mjs';

test('deadline shortcuts add calendar days from today in New York across midnight, DST and year boundaries', () => {
  const now = new Date('2026-11-01T03:30:00Z'); // Still Oct 31 in New York.
  assert.equal(deadlineInDays(0, now), '2026-10-31');
  assert.equal(deadlineInDays(3, now), '2026-11-03');
  assert.equal(deadlineInDays(5, now), '2026-11-05');
  assert.equal(deadlineInDays(7, now), '2026-11-07');
  assert.equal(deadlineInDays(3, new Date('2026-12-30T17:00:00Z')), '2027-01-02');
  assert.equal(deadlineInDays(3, new Date('2028-02-27T17:00:00Z')), '2028-03-01');
  assert.throws(() => deadlineInDays(-1), RangeError);
});

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-todos-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] }, 'editor@test': { role: 'editor', projects: ['general'] } } }));
  let server = await startNotebook({ root, port: 0, ...options }), base = `http://127.0.0.1:${server.port}`;
  const request = async (route, body, login = 'owner@test') => {
    const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Tailscale-User-Login': login, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  const create = input => request('/api/todos', { requestId: randomUUID(), title: 'Task', project: 'general', deadline: '2026-12-01', ...input });
  const update = (task, patch) => request('/api/todos/' + task.id, { requestId: randomUUID(), expectedHash: task.hash, ...patch });
  const restart = async () => { await server.close(); server = await startNotebook({ root, port: 0, ...options }); base = `http://127.0.0.1:${server.port}`; };
  t.after(async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, request, create, update, restart, get base() { return base; } };
}

test('task deadlines are required calendar dates and task files remain readable Markdown in deadline order', async t => {
  const f = await fixture(t), initial = await f.request('/api/dashboard/activity?year=2026');
  for (const deadline of [undefined, '', '2026-02-30', '2026-2-01', '2026-12-01T10:00:00Z']) assert.equal((await f.create({ deadline })).status, 400);
  assert.equal(validDeadline('2028-02-29'), true); assert.equal(validDeadline('2027-02-29'), false);
  assert.equal((await f.create({ title: 'Line\nbreak' })).status, 400);
  const later = await f.create({ title: 'Later task', deadline: '2026-12-10' }), earlier = await f.create({ title: 'Earlier task', deadline: '2026-11-15' });
  assert.equal(earlier.status, 201);
  const list = await f.request('/api/todos'); assert.deepEqual(list.items.map(item => item.id), [earlier.id, later.id]);
  assert.match(earlier.relativePath, /^projects\/general\/todos\/.+\.md$/);
  const raw = fs.readFileSync(path.join(f.root, 'content', earlier.relativePath), 'utf8');
  assert.match(raw, /- \[ \] Earlier task/); assert.equal(matter(raw).data.deadline, '2026-11-15');
  const entries = await (await fetch(f.base + '/api/notes', { headers: { 'Tailscale-User-Login': 'owner@test' } })).json();
  assert.ok(entries.every(entry => ![earlier.id, later.id].includes(entry.id)));
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).total, initial.total);
  assert.equal((await f.update(earlier, { deadline: '2026-12-20' })).status, 200);
  assert.equal((await f.request('/api/todos')).items[0].id, later.id);
});

test('project task tags count unfinished and finished items, update on reopen, and respect project access', async t => {
  const f = await fixture(t);
  const first = await f.create({ title: 'Unfinished count fixture' });
  const second = await f.create({ title: 'Finished count fixture' });
  const done = await f.update(second, { completed: true });
  await f.create({ project: 'inbox' });
  const projects = async login => {
    const response = await fetch(f.base + '/api/projects', { headers: { 'Tailscale-User-Login': login } });
    return response.json();
  };
  assert.deepEqual((await projects('owner@test')).find(project => project.slug === 'general').todoCounts, { unfinished: 1, finished: 1, total: 2 });
  const limited = await projects('reader@test');
  assert.equal(limited.length, 1); assert.equal(limited[0].slug, 'general');
  assert.deepEqual(limited[0].todoCounts, { unfinished: 1, finished: 1, total: 2 });
  await f.update(done, { completed: false });
  assert.deepEqual((await projects('owner@test')).find(project => project.slug === 'general').todoCounts, { unfinished: 2, finished: 0, total: 2 });
  assert.equal((await f.request('/api/todos/' + first.id)).completed, false);
});

test('heat map deadline density counts visible open tasks without changing completion activity', async t => {
  const f = await fixture(t, { todoNow: () => new Date('2026-10-20T16:00:00Z') });
  const initial = await f.request('/api/dashboard/activity?year=2026');
  const first = await f.create({ deadline: '2026-10-22' });
  const second = await f.create({ deadline: '2026-10-22' });
  await f.create({ deadline: '2026-10-22' });
  await f.create({ project: 'inbox', deadline: '2026-10-22' });
  await f.create({ deadline: '2027-01-02' });
  let activity = await f.request('/api/dashboard/activity?year=2026');
  assert.deepEqual(activity.dueDays, [{ date: '2026-10-22', count: 4 }]);
  assert.equal(activity.total, initial.total);
  assert.deepEqual((await f.request('/api/dashboard/activity?year=2026', undefined, 'reader@test')).dueDays, [{ date: '2026-10-22', count: 3 }]);
  const done = await f.update(first, { completed: true });
  activity = await f.request('/api/dashboard/activity?year=2026');
  assert.deepEqual(activity.dueDays, [{ date: '2026-10-22', count: 3 }]);
  assert.equal(activity.days.find(day => day.date === '2026-10-20').todoCount, 1);
  assert.equal(activity.todoTotal, 1);
  await f.update(second, { deadline: '2026-10-21' });
  assert.deepEqual((await f.request('/api/dashboard/activity?year=2026', undefined, 'reader@test')).dueDays, [{ date: '2026-10-21', count: 1 }, { date: '2026-10-22', count: 1 }]);
  await f.update(done, { completed: false });
  activity = await f.request('/api/dashboard/activity?year=2026', undefined, 'reader@test');
  assert.deepEqual(activity.dueDays, [{ date: '2026-10-21', count: 1 }, { date: '2026-10-22', count: 2 }]);
  assert.equal(activity.todoTotal, 1);
  assert.deepEqual((await f.request('/api/dashboard/activity?year=2027')).dueDays, [{ date: '2027-01-02', count: 1 }]);
});

test('completing tasks adds activity once per task/date and retains it on reopen across New York month boundaries', async t => {
  let now = new Date('2026-11-01T03:59:59Z');
  const f = await fixture(t, { todoNow: () => now });
  assert.equal(completionDate(now), '2026-10-31');
  const a = await f.create({ title: 'Task A' }), b = await f.create({ title: 'Task B' });
  let done = await f.update(a, { completed: true });
  assert.equal(done.completed, true); assert.match(done.raw, /- \[x\] Task A/);
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).todoTotal, 1);
  done = await f.update(done, { completed: true });
  let reopened = await f.update(done, { completed: false });
  assert.equal(reopened.completedAt, null); assert.deepEqual(reopened.completionDates, ['2026-10-31']);
  done = await f.update(reopened, { completed: true });
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).todoTotal, 1);
  await f.update(b, { completed: true });
  now = new Date('2026-11-01T04:00:00Z');
  assert.equal(completionDate(now), '2026-11-01');
  reopened = await f.update(done, { completed: false }); done = await f.update(reopened, { completed: true });
  const activity = await f.request('/api/dashboard/activity?year=2026');
  assert.equal(activity.todoTotal, 3);
  assert.equal(activity.days.find(day => day.date === '2026-10-31').todoCount, 2);
  assert.equal(activity.days.find(day => day.date === '2026-11-01').todoCount, 1);
  assert.equal(activity.total, activity.entryTotal + activity.todoTotal);
});

test('task permissions protect reads, raw files, writes and heat map counts', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.base + '/api/todos')).status, 401);
  const privateTask = await f.create({ project: 'inbox' }), publicTask = await f.create();
  await f.update(privateTask, { completed: true }); await f.update(publicTask, { completed: true });
  assert.equal((await f.request('/api/todos/' + privateTask.id, undefined, 'reader@test')).status, 403);
  assert.equal((await f.request('/api/todos/' + privateTask.id + '/raw', undefined, 'editor@test')).status, 403);
  assert.equal((await f.request('/api/todos', { requestId: randomUUID(), title: 'Forbidden', deadline: '2026-12-01' }, 'reader@test')).status, 403);
  assert.equal((await f.request('/api/todos/' + publicTask.id, { requestId: randomUUID(), expectedHash: publicTask.hash, completed: true }, 'reader@test')).status, 403);
  const list = await f.request('/api/todos', undefined, 'reader@test'); assert.equal(list.items.length, 1);
  assert.equal((await f.request('/api/dashboard/activity?year=2026', undefined, 'reader@test')).todoTotal, 1);
  const raw = await fetch(f.base + '/api/todos/' + publicTask.id + '/raw?view=1', { headers: { 'Tailscale-User-Login': 'reader@test' } });
  assert.equal(raw.status, 200); assert.match(raw.headers.get('content-type'), /^text\/plain/); assert.match(await raw.text(), /- \[x\] Task/);
});

test('task receipts prevent duplicates across retries/restart and stale concurrent edits are rejected', async t => {
  const f = await fixture(t);
  const payload = { requestId: randomUUID(), title: 'Retried task', project: 'general', deadline: '2026-12-01' };
  const [a, b] = await Promise.all([f.request('/api/todos', payload), f.request('/api/todos', payload)]);
  assert.equal(a.id, b.id); assert.equal((await f.request('/api/todos')).items.length, 1);
  const input = { requestId: randomUUID(), expectedHash: a.hash, completed: true };
  const saved = await f.request('/api/todos/' + a.id, input);
  assert.equal((await f.request('/api/todos/' + a.id, input)).replayed, true);
  assert.equal((await f.update(a, { title: 'Stale task' })).status, 409);
  const racing = await Promise.all(['One', 'Two'].map(title => f.update(saved, { title })));
  assert.equal(racing.filter(result => result.status === 200).length, 1); assert.equal(racing.filter(result => result.status === 409).length, 1);
  await f.restart();
  assert.equal((await f.request('/api/todos', payload)).id, a.id);
  assert.equal((await f.request('/api/todos/' + a.id, input)).replayed, true);
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).todoTotal, 1);
});

test('Markdown completion history repairs interrupted heat map saves and preserves custom front matter and notes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-todo-rebuild-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new NotebookStore(root), todos = new TodoStore(store, () => new Date('2026-12-01T12:00:00Z'));
  const created = todos.create({ title: 'Preserved task', project: 'general', deadline: '2026-12-01' }, 'fixture');
  const parsed = matter(created.raw); parsed.data.custom_field = 'Keep this';
  atomicWrite(created.file, matter.stringify(parsed.content + '\n## Research notes\n\nAn extra observation.\n', parsed.data));
  const current = todos.get(created.id), done = todos.update(current.id, { expectedHash: current.hash, completed: true });
  assert.match(done.raw, /An extra observation/); assert.equal(matter(done.raw).data.custom_field, 'Keep this');
  const activityFile = path.join(root, 'content/_activity.md'), activity = matter(fs.readFileSync(activityFile, 'utf8'));
  delete activity.data.days['2026-12-01']; atomicWrite(activityFile, matter.stringify(activity.content, activity.data));
  assert.equal(store.activity(2026, () => true).todoTotal, 0);
  new TodoStore(new NotebookStore(root));
  assert.equal(store.activity(2026, () => true).todoTotal, 1);
  new TodoStore(new NotebookStore(root));
  assert.equal(store.activity(2026, () => true).todoTotal, 1);
});

test('the task module saves without replacing existing dashboard settings, and project trash preserves task files', async t => {
  const f = await fixture(t), site = await f.request('/api/site');
  const settings = { ...site.dashboard, modules: [...site.dashboard.modules.filter(id => id !== 'todos'), 'todos'] };
  const saved = await f.request('/api/site/dashboard', { expectedHash: site.dashboardHash, dashboard: settings });
  assert.equal(saved.status, 200); assert.deepEqual(saved.dashboard, settings); assert.deepEqual(saved.appearance, site.appearance);
  const project = await f.request('/api/projects', { title: 'Task project fixture' });
  const task = await f.create({ project: project.slug });
  const deletion = await f.request(`/api/projects/${project.slug}/deletion`);
  const removed = await f.request(`/api/projects/${project.slug}/delete`, { confirmed: true, expectedRevision: deletion.revision });
  assert.equal(removed.status, 200); assert.equal((await f.request('/api/todos')).items.length, 0);
  assert.equal((await f.request(`/api/trash/${removed.item.id}/restore`, {})).status, 200);
  assert.equal((await f.request('/api/todos/' + task.id)).hash, task.hash);
});

test('tasks change project with revision and access checks while retaining completions and custom Markdown', async t => {
  const f = await fixture(t, { todoNow: () => new Date('2026-10-18T16:00:00Z') });
  let task = await f.create({ title: 'Refile this task' }); task = await f.update(task, { completed: true });
  const file = path.join(f.root, 'content', task.relativePath), parsed = matter(fs.readFileSync(file, 'utf8'), {});
  parsed.data.custom = { keep: 'metadata' }; atomicWrite(file, matter.stringify(parsed.content + '\n## Notes\nKeep this explanation.\n', parsed.data), 0o644);
  task = await f.request('/api/todos/' + task.id);
  const initial = await f.request('/api/dashboard/activity?year=2026');
  assert.equal((await f.request('/api/todos/' + task.id, { expectedHash: task.hash, requestId: randomUUID(), project: 'inbox' }, 'editor@test')).status, 403);
  assert.equal((await f.update(task, { project: 'missing' })).status, 404);
  const payload = { requestId: randomUUID(), expectedHash: task.hash, project: 'inbox' };
  const moved = await f.request('/api/todos/' + task.id, payload);
  assert.equal(moved.status, 200, moved.error); assert.equal(moved.project, 'inbox'); assert.equal(moved.id, task.id);
  assert.equal(moved.deadline, task.deadline); assert.equal(moved.completed, true); assert.deepEqual(moved.completionDates, task.completionDates);
  assert.deepEqual(matter(moved.raw, {}).data.custom, { keep: 'metadata' }); assert.match(moved.raw, /Keep this explanation/);
  assert.equal(fs.existsSync(file), false); assert.ok(fs.existsSync(path.join(f.root, 'content', moved.relativePath)));
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).total, initial.total);
  assert.equal((await f.request('/api/todos/' + task.id, payload)).replayed, true);
  assert.equal((await f.update(task, { project: 'general' })).status, 409);
  const counts = await (await fetch(f.base + '/api/projects', { headers: { 'Tailscale-User-Login': 'owner@test' } })).json(); assert.equal(counts.find(p => p.slug === 'inbox').todoCounts.finished, 1);
  assert.equal(counts.find(p => p.slug === 'general').todoCounts.finished, 0);
  await f.restart(); assert.equal((await f.request('/api/todos/' + task.id)).project, 'inbox');
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).total, initial.total);
});


test('to-do deletion requires owner, explicit confirmation and a current revision', async t => {
  const f = await fixture(t), task = await f.create({ title: 'Reviewed task' });
  const route = '/api/todos/' + task.id;
  const preview = await f.request(route + '/deletion');
  assert.equal(preview.status, 200); assert.equal(preview.title, task.title); assert.equal(preview.hash, task.hash);
  const input = { requestId: randomUUID(), confirmed: true, expectedRevision: preview.revision };
  for (const login of ['editor@test', 'reader@test']) {
    assert.equal((await f.request(route + '/deletion', undefined, login)).status, 403);
    assert.equal((await f.request(route + '/delete', input, login)).status, 403);
  }
  assert.equal((await f.request(route + '/delete', { confirmed: true, expectedRevision: preview.revision })).status, 400);
  assert.equal((await f.request(route + '/delete', { ...input, requestId: randomUUID(), confirmed: false })).status, 400);
  assert.equal((await f.request(route + '/delete', { requestId: randomUUID(), confirmed: true })).status, 428);
  assert.equal((await f.request(route + '/delete', { ...input, requestId: randomUUID(), title: 'Unexpected scope' })).status, 400);
  const edited = await f.update(task, { title: 'Changed elsewhere' });
  assert.equal((await f.request(route + '/delete', input)).status, 409);
  assert.equal((await f.request(route)).hash, edited.hash);
  assert.equal(fs.existsSync(path.join(f.root, 'content/.trash')), false);
});

test('deleted tasks retain exact Markdown and completion activity, restore safely, and replay receipts after restart', async t => {
  const f = await fixture(t, { todoNow: () => new Date('2026-11-01T17:00:00Z') });
  let task = await f.create({ title: 'Recover this task', deadline: '2026-11-03' });
  task = await f.update(task, { completed: true });
  task = await f.update(task, { completed: false });
  const file = path.join(f.root, 'content', task.relativePath);
  const custom = matter(task.raw, {}); custom.data.custom = { evidence: 'retain metadata' }; custom.content += '\nResearch details remain intact.\n';
  atomicWrite(file, matter.stringify(custom.content, custom.data), 0o644);
  task = await f.request('/api/todos/' + task.id);
  const untouched = await f.create({ title: 'Keep me', deadline: '2026-11-04' });
  const activityBefore = await f.request('/api/dashboard/activity?year=2026');
  const route = '/api/todos/' + task.id, preview = await f.request(route + '/deletion');
  const input = { requestId: randomUUID(), confirmed: true, expectedRevision: preview.revision };
  const deleted = await f.request(route + '/delete', input);
  assert.equal(deleted.status, 200, deleted.error); assert.equal(deleted.deleted, true); assert.equal(deleted.item.kind, 'todo');
  const payload = path.join(f.root, 'content/.trash', deleted.item.id, 'todo.md');
  assert.equal(fs.readFileSync(payload, 'utf8'), task.raw); assert.equal(fs.existsSync(file), false);
  assert.equal((await f.request(route)).status, 404);
  assert.deepEqual((await f.request('/api/todos')).items.map(item => item.id), [untouched.id]);
  const activity = await f.request('/api/dashboard/activity?year=2026');
  assert.equal(activity.todoTotal, activityBefore.todoTotal); assert.equal(activity.todoTotal, 1);
  assert.deepEqual(activity.dueDays, [{ date: '2026-11-04', count: 1 }]);
  assert.deepEqual((await f.request('/api/dashboard/activity/2026-11-03')).todos, []);
  const projects = await (await fetch(f.base + '/api/projects', { headers: { 'Tailscale-User-Login': 'owner@test' } })).json();
  assert.deepEqual(projects.find(project => project.slug === 'general').todoCounts, { unfinished: 1, finished: 0, total: 1 });
  await f.restart();
  const replay = await f.request(route + '/delete', input); assert.equal(replay.replayed, true); assert.equal(replay.item.id, deleted.item.id);
  assert.equal((await f.request(route + '/delete', { ...input, expectedRevision: 'different' })).status, 409);
  assert.equal((await f.request('/api/trash/' + deleted.item.id + '/restore', {}, 'editor@test')).status, 403);
  const restored = await f.request('/api/trash/' + deleted.item.id + '/restore', {});
  assert.equal(restored.status, 200, restored.error); assert.equal(restored.kind, 'todo'); assert.equal(restored.id, task.id);
  assert.equal(fs.readFileSync(file, 'utf8'), task.raw);
  assert.equal((await f.request('/api/dashboard/activity?year=2026')).todoTotal, 1);
  assert.equal((await f.request(route + '/delete', { ...input, requestId: randomUUID() })).status, 409);
  assert.equal((await f.request(route)).status, 200);
  assert.equal(fs.existsSync(payload), false);
});

test('to-do restore refuses missing projects, duplicate IDs, tampered paths and payloads', async t => {
  const f = await fixture(t), task = await f.create();
  const preview = await f.request('/api/todos/' + task.id + '/deletion');
  const deleted = await f.request('/api/todos/' + task.id + '/delete', { requestId: randomUUID(), confirmed: true, expectedRevision: preview.revision });
  const folder = path.join(f.root, 'content/.trash', deleted.item.id), manifest = path.join(folder, 'index.md'), payload = path.join(folder, 'todo.md');
  const manifestRaw = fs.readFileSync(manifest, 'utf8'), raw = fs.readFileSync(payload, 'utf8');
  const restore = () => f.request('/api/trash/' + deleted.item.id + '/restore', {});
  const duplicate = matter(raw, {}); duplicate.data.project = 'inbox';
  const duplicateFile = path.join(f.root, 'content/inbox/todos', task.id + '.md');
  atomicWrite(duplicateFile, matter.stringify(duplicate.content, duplicate.data), 0o644);
  assert.equal((await restore()).status, 409); assert.equal(fs.readFileSync(payload, 'utf8'), raw);
  fs.unlinkSync(duplicateFile);
  const modified = matter(manifestRaw, {}); modified.data.original_path = 'projects/general/entries/forged.md';
  atomicWrite(manifest, matter.stringify(modified.content, modified.data));
  assert.equal((await restore()).status, 400);
  atomicWrite(manifest, manifestRaw);
  atomicWrite(payload, raw.replace('type: todo', 'type: note'));
  assert.equal((await restore()).status, 400);
  fs.unlinkSync(payload); fs.symlinkSync(path.join(f.root, 'content/_site.md'), payload);
  assert.equal((await restore()).status, 400); fs.unlinkSync(payload);
  atomicWrite(payload, raw);
  fs.renameSync(path.join(f.root, 'content/projects/general'), path.join(f.root, 'removed-project'));
  assert.equal((await restore()).status, 409);
  fs.renameSync(path.join(f.root, 'removed-project'), path.join(f.root, 'content/projects/general'));
  assert.equal((await restore()).status, 200);
});
