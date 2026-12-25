import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail, moveSavedPath } from './storage.mjs';
import { compareTodos, validDeadline, completionDate } from '../todos.mjs';

const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const summary = data => `<!-- todo-summary:start -->\n# ${data.title}\n\n- [${data.completed ? 'x' : ' '}] ${data.title}\n\nDeadline: ${data.deadline}\n${data.completed_at ? `\nCompleted: ${data.completed_at}\n` : ''}<!-- todo-summary:end -->`;
const dateValue = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '');

export class TodoStore {
  constructor(store, now = () => new Date()) {
    this.store = store; this.now = now;
    // A task file is the durable completion record. Recover activity if a process
    // stopped after its Markdown rename but before updating the shared heat map.
    for (const todo of this.list()) this.recordCompletions(todo);
  }
  parse(file, project) {
    const raw = fs.readFileSync(file, 'utf8'), { data } = matter(raw, {});
    if (!validId(data.id) || data.project !== project || data.type !== 'todo' || !validDeadline(dateValue(data.deadline)) || typeof data.title !== 'string' || !data.title.trim()) fail(422, 'Check the to-do Markdown metadata.');
    return { id: data.id, title: data.title, project, deadline: dateValue(data.deadline), completed: data.completed === true, completedAt: data.completed_at || null, createdAt: String(data.created_at || ''), updatedAt: String(data.updated_at || ''), completionDates: (Array.isArray(data.completion_dates) ? data.completion_dates : []).map(dateValue).filter(validDeadline), hash: digest(raw), savedHash: digest(raw), relativePath: path.relative(this.store.content, file), file, raw };
  }
  list() {
    const items = [];
    for (const project of this.store.projects()) {
      const folder = path.join(this.store.projectRoot(project.slug), 'todos');
      if (!fs.existsSync(folder) || fs.lstatSync(folder).isSymbolicLink()) continue;
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!item.isFile() || !validId(item.name.slice(0, -3)) || !item.name.endsWith('.md')) continue;
        items.push(this.parse(path.join(folder, item.name), project.slug));
      }
    }
    return items.sort(compareTodos);
  }
  get(id) { if (!validId(id)) fail(404, 'To-do not found.'); const todo = this.list().find(item => item.id === id); if (!todo) fail(404, 'To-do not found.'); return todo; }
  deletionState(id) {
    const todo = this.get(id), stat = fs.statSync(todo.file);
    const revision = digest(JSON.stringify([todo.id, todo.relativePath, todo.hash, stat.size, stat.ino, stat.mtimeMs, stat.ctimeMs]));
    return { todo, preview: { kind: 'todo', key: id, title: todo.title, project: todo.project, hash: todo.hash, revision, todoCount: 1 } };
  }
  deleteItem(id, input, actor) {
    if (input.confirmed !== true) fail(400, 'Confirm deletion before continuing.');
    if (!input.expectedRevision) fail(428, 'Review the to-do before confirming deletion.');
    if (Object.keys(input).some(key => !['id', 'requestId', 'confirmed', 'expectedRevision'].includes(key))) fail(400, 'Only the reviewed to-do can be deleted.');
    const { todo, preview } = this.deletionState(id);
    if (input.expectedRevision !== preview.revision) fail(409, 'This to-do changed. Reload it and confirm deletion again.');
    const trashId = randomUUID(), folder = path.join(this.store.content, '.trash', trashId);
    const manifest = { id: trashId, kind: 'todo', title: todo.title, project: todo.project, original_path: todo.relativePath, deleted_at: this.now().toISOString(), deleted_by: actor, note_ids: [], todo_ids: [todo.id], entry_count: 0, todo_count: 1 };
    atomicWrite(path.join(folder, 'index.md'), matter.stringify(`# ${todo.title}\n\nRestore this to-do from Settings → Deleted items.\n`, manifest), 0o644);
    try { moveSavedPath(todo.file, path.join(folder, 'todo.md')); }
    catch (error) { fs.rmSync(folder, { recursive: true }); throw error; }
    return this.store.trashItem(trashId).data;
  }
  validate(title, deadline) {
    if (typeof title !== 'string' || !title.trim() || title.length > 250 || /[\r\n]/.test(title)) fail(400, 'Enter a task title of up to 250 characters on one line.');
    if (!validDeadline(deadline)) fail(400, 'Every to-do needs a valid deadline (YYYY-MM-DD).');
  }
  recordCompletions(todo) { for (const date of todo.completionDates) this.store.recordActivity({ ...todo, type: 'todo' }, { date }); }
  create(input, actor) {
    this.validate(input.title, input.deadline);
    const project = input.project || 'general';
    if (!this.store.projects().some(item => item.slug === project)) fail(404, 'Project not found.');
    const now = this.now().toISOString(), id = randomUUID();
    const data = { id, type: 'todo', project, title: input.title.trim(), deadline: input.deadline, completed: false, created_at: now, updated_at: now, completed_at: null, completion_dates: [], author: actor };
    const file = path.join(this.store.projectRoot(project), 'todos', id + '.md');
    atomicWrite(file, matter.stringify(summary(data) + '\n', data), 0o644);
    return this.parse(file, project);
  }
  update(id, input) {
    const todo = this.get(id);
    if (!input.expectedHash) fail(428, 'Read the task before editing and include expectedHash.');
    if (input.expectedHash !== todo.hash) fail(409, 'This to-do changed on another device. Reload it before editing.');
    if (Object.keys(input).some(key => !['id', 'requestId', 'expectedHash', 'title', 'deadline', 'completed', 'project'].includes(key))) fail(400, 'Only the task title, deadline, project and completion can be changed.');
    const parsed = matter(todo.raw, {}), data = { ...parsed.data };
    if (input.project !== undefined) { this.store.requireProject(input.project); data.project = input.project; }
    if (input.title !== undefined) data.title = input.title;
    if (input.deadline !== undefined) data.deadline = input.deadline;
    this.validate(data.title, dateValue(data.deadline)); data.title = data.title.trim(); data.deadline = dateValue(data.deadline);
    if (input.completed !== undefined && typeof input.completed !== 'boolean') fail(400, 'Choose whether the to-do is complete.');
    const changed = data.project !== todo.project || data.title !== todo.title || data.deadline !== todo.deadline || (input.completed !== undefined && input.completed !== todo.completed);
    if (!changed) { this.recordCompletions(todo); return todo; }
    const now = this.now(); data.updated_at = now.toISOString();
    if (input.completed !== undefined && input.completed !== todo.completed) {
      data.completed = input.completed; data.completed_at = input.completed ? now.toISOString() : null;
      data.completion_event = { id: randomUUID(), completed: input.completed, at: now.toISOString() };
      const dates = new Set(todo.completionDates); if (input.completed) dates.add(completionDate(now)); data.completion_dates = [...dates].sort();
    }
    const block = /<!-- todo-summary:start -->[\s\S]*?<!-- todo-summary:end -->/;
    const body = block.test(parsed.content) ? parsed.content.replace(block, () => summary(data)) : summary(data) + '\n\n' + parsed.content;
    const raw = matter.stringify(body, data);
    atomicWrite(path.join(this.store.state, 'todo-history', id, `${Date.now()}-${randomUUID()}.md`), todo.raw);
    const file = data.project === todo.project ? todo.file : path.join(this.store.projectRoot(data.project), 'todos', id + '.md');
    if (file === todo.file) atomicWrite(file, raw, 0o644);
    else this.store.relocateMarkdown(todo.file, file, raw, todo.hash);
    const saved = this.parse(file, data.project); this.recordCompletions(saved); return saved;
  }
}
