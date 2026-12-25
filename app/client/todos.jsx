import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Pencil, FileCode2, LoaderCircle, ListTodo, ArrowLeft, Trash2 } from 'lucide-react';
import { completionDate, deadlineInDays, deadlineThisMonth } from '../todos.mjs';
import { ProjectIcon } from './project-colors.jsx';
import { TodoDeadlineSummary } from './todo-deadline-summary.jsx';

const dateLabel = date => new Date(date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const changed = () => { window.dispatchEvent(new Event('notebook-todos-changed')); window.dispatchEvent(new Event('notebook-activity-changed')); };

export function TodoList({ api, post, projects, canWrite, notify, compact = false, initialProject, showEmptyAdd = true, onEdit }) {
  const parameters = new URLSearchParams(location.hash.split('?')[1] || '');
  const [project, setProject] = useState(initialProject ?? (compact ? '' : parameters.get('project') || ''));
  const [status, setStatus] = useState(!compact && parameters.has('task') ? 'all' : 'open');
  const [data, setData] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(null);
  const active = useRef(true), sequence = useRef(0);
  const load = useCallback(async () => {
    const request = ++sequence.current;
    try { const value = await api('/api/todos' + (project ? '?project=' + encodeURIComponent(project) : '')); if (active.current && request === sequence.current) { setData(value); setError(''); } }
    catch (error) { if (active.current && request === sequence.current) setError(error.message); }
  }, [api, project]);
  useEffect(() => {
    active.current = true; setData(null); load();
    const refresh = () => { if (!document.hidden) load(); }, timer = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh); window.addEventListener('notebook-todos-changed', refresh);
    return () => { active.current = false; clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('notebook-todos-changed', refresh); };
  }, [load]);
  const toggle = async todo => {
    setBusy(todo.id); setError('');
    try { await post('/api/todos/' + todo.id, { requestId: crypto.randomUUID(), expectedHash: todo.hash, completed: !todo.completed }); changed(); notify(todo.completed ? 'Task reopened. Earlier completion activity is kept.' : 'Task completed and added to daily activity.'); }
    catch (error) { setError(error.message); notify(error.message); }
    finally { await load(); if (active.current) setBusy(null); }
  };
  const all = data?.items || [], open = all.filter(todo => !todo.completed), completed = all.filter(todo => todo.completed);
  const items = (compact || status === 'open' ? open : status === 'completed' ? completed : all);
  return <div className={`todo-list ${compact ? 'todo-compact' : ''}`}>
    {!compact && <div className="todo-toolbar"><div className="filter-tabs" aria-label="Task status">{[['open', 'To do', open.length], ['completed', 'Completed', completed.length], ['all', 'All', all.length]].map(([key, title, count]) => <button type="button" key={key} className={status === key ? 'active' : ''} onClick={() => setStatus(key)}>{title}<span>{count}</span></button>)}</div><label className="todo-project-filter">Project<select aria-label="Filter tasks by project" value={project} onChange={event => setProject(event.target.value)}><option value="">All projects</option>{projects.map(project => <option key={project.slug} value={project.slug}>{project.title}</option>)}</select></label></div>}
    {error && <div className="todo-error" role="alert">{error}<button type="button" className="module-text-button" onClick={load}>Reload tasks</button></div>}
    {!compact && data && <TodoDeadlineSummary items={items} today={data.today} status={status}/>}
    {!data && !error ? <div className="module-empty"><LoaderCircle size={18} className="spin"/><p>Loading tasks…</p></div> : !items.length ? <div className="todo-empty"><ListTodo size={compact ? 24 : 32}/><p>{status === 'completed' ? 'No completed tasks yet.' : open.length === 0 && completed.length ? 'All tasks are complete.' : 'No tasks yet.'}</p>{canWrite && showEmptyAdd && status !== 'completed' && <button type="button" className="module-text-button" onClick={() => onEdit({ project: project || 'general' })}><Plus size={13}/>Add a to-do</button>}</div> : <ul className="todo-items">{items.map(todo => {
      const taskProject = projects.find(project => project.slug === todo.project);
      const due = !todo.completed && todo.deadline < data.today ? 'overdue' : !todo.completed && todo.deadline === data.today ? 'due-today' : '';
      return <li key={todo.id} className={`todo-row ${todo.completed ? 'completed' : ''} ${parameters.get('task') === todo.id ? 'targeted' : ''}`} data-todo-id={todo.id}>
        <label className="todo-check">{busy === todo.id ? <LoaderCircle size={16} className="spin"/> : <input type="checkbox" checked={todo.completed} disabled={!canWrite || busy !== null} onChange={() => toggle(todo)} aria-label={`${todo.completed ? 'Reopen' : 'Complete'} ${todo.title}`}/>}</label>
        <div className="todo-text"><div className="todo-title-row"><ProjectIcon color={taskProject?.color} size={12}/>{canWrite ? <button type="button" className="todo-title" onClick={() => onEdit(todo)}>{todo.title}</button> : <span className="todo-title">{todo.title}</span>}</div><div className="todo-meta"><a href={`#/project/${todo.project}`}>{taskProject?.title || todo.project}</a>{todo.completedAt && <span>Completed {new Date(todo.completedAt).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' })}</span>}</div></div>
        <time className={`todo-deadline ${due}`} dateTime={todo.deadline}><span>{due === 'overdue' ? 'Overdue' : due === 'due-today' ? 'Due today' : 'Deadline'}</span>{dateLabel(todo.deadline)}</time>
        {!compact && <div className="todo-row-actions">{canWrite && <button type="button" className="icon-button" aria-label={`Edit ${todo.title}`} title="Edit task" onClick={() => onEdit(todo)}><Pencil size={13}/></button>}<a className="icon-button" href={todo.markdownUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open Markdown for ${todo.title}`} title="Open Markdown file"><FileCode2 size={14}/></a></div>}
      </li>;
    })}</ul>}
    <div className="todo-footer"><span>{compact ? `${open.length} unfinished · nearest deadline first` : 'Deadline order · completed tasks count toward daily activity'}</span>{compact && <a href="#/todos">View all</a>}</div>
  </div>;
}

function TodoPageFrame({ children, onClose, busy }) {
  return <section className="todo-quick-panel" aria-label="Add to-do"><div className="todo-quick-heading"><h1>Add to-do</h1><button type="button" className="text-button" disabled={busy} onClick={onClose}><ArrowLeft size={14}/>To-do list</button></div>{children}</section>;
}

export function TodoEditor({ task, projects, Modal, api, post, onClose, notify, inline = false, canDelete = false }) {
  const [current, setCurrent] = useState(task), [title, setTitle] = useState(task.title || ''), [deadline, setDeadline] = useState(() => task.deadline || completionDate(new Date())), [project, setProject] = useState(() => projects.some(project => project.slug === task.project) ? task.project : projects.find(project => project.slug === 'general')?.slug || projects[0]?.slug || 'inbox');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const receipt = useRef(null), deletionReceipt = useRef(null);
  const Frame = inline ? TodoPageFrame : Modal;
  const shortcuts = [["Today", () => deadlineInDays(0)], ["Tomorrow", () => deadlineInDays(1)], ...[3, 5, 7].map(days => [`In ${days} days`, () => deadlineInDays(days)]), ["This month", () => deadlineThisMonth()]];
  const deleteTodo = async () => {
    setBusy(true); setError('');
    try {
      let attempt = deletionReceipt.current;
      if (!attempt) {
        const preview = await api('/api/todos/' + current.id + '/deletion');
        if (preview.hash !== current.hash) throw new Error('This to-do changed on another device. Use Reload saved before deleting.');
        attempt = { title: preview.title, input: { requestId: crypto.randomUUID(), confirmed: true, expectedRevision: preview.revision } };
      }
      if (!window.confirm(`Delete to-do “${attempt.title}”?\n\nIts saved Markdown will move to Deleted items in Settings. Earlier completion activity is kept. Unsaved edits will not be saved.`)) return;
      deletionReceipt.current = attempt;
      await post('/api/todos/' + current.id + '/delete', attempt.input);
      changed(); notify('To-do moved to Deleted items. Restore it from Settings.'); onClose();
    } catch (error) {
      // Keep the same request after an uncertain network outcome; retrying it
      // reads the server receipt instead of deleting a second time.
      if (error.status >= 400 && error.status < 500) deletionReceipt.current = null;
      setError(error.message);
    } finally { setBusy(false); }
  };
  return <Frame title={task.id ? 'Edit to-do' : 'New to-do'} onClose={onClose} busy={busy} className="todo-dialog"><form className="todo-editor" onSubmit={async event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const input = { title: String(fields.get('title') || ''), deadline: String(fields.get('deadline') || ''), project, ...(current.id ? { expectedHash: current.hash } : {}) }, signature = JSON.stringify(input);
    setBusy(true); setError('');
    if (receipt.current?.signature !== signature) receipt.current = { signature, requestId: crypto.randomUUID() };
    try { await post('/api/todos' + (current.id ? '/' + current.id : ''), { ...input, requestId: receipt.current.requestId }); changed(); notify(current.id ? 'To-do saved.' : 'To-do added.'); onClose(); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }}>
    <label>Task<input name="title" autoFocus required disabled={busy} maxLength={250} value={title} onChange={event => setTitle(event.target.value)} placeholder="What needs to be done?"/></label>
    <div className="todo-editor-fields"><label>Deadline<input name="deadline" type="date" required disabled={busy} min="1900-01-01" max="9999-12-31" value={deadline} onInput={event => setDeadline(event.currentTarget.value)} onChange={event => setDeadline(event.target.value)}/></label><label>Project<select aria-label="Project" value={project} disabled={busy} onChange={event => setProject(event.target.value)}>{projects.map(project => <option key={project.slug} value={project.slug}>{project.title}</option>)}</select></label></div>
    <div className="deadline-shortcuts" role="group" aria-label="Deadline shortcuts">{shortcuts.map(([label, pick]) => { const date = pick(); return <button type="button" key={label} disabled={busy} aria-pressed={deadline === date} title={label === 'This month' ? `Last day of this month: ${date}` : date} onClick={() => setDeadline(pick())}>{label}</button>; })}</div>
    <p className="module-field-help">“This month” uses the last day of this month. Tasks are sorted by deadline.</p>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="modal-actions">{current.id && canDelete && <button type="button" className="text-button danger-text todo-delete" disabled={busy} onClick={deleteTodo}><Trash2 size={14}/>Delete to-do</button>}{current.id && <button type="button" className="text-button" disabled={busy} onClick={async () => { setBusy(true); try { const fresh = await api('/api/todos/' + current.id); setCurrent(fresh); setTitle(fresh.title); setDeadline(fresh.deadline); setProject(fresh.project); receipt.current = null; deletionReceipt.current = null; setError(''); } catch (error) { setError(error.message); } finally { setBusy(false); } }}>Reload saved</button>}<button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={busy}>{busy ? <LoaderCircle size={14} className="spin"/> : <Plus size={14}/>} {current.id ? 'Save to-do' : 'Add to-do'}</button></div>
  </form></Frame>;
}
