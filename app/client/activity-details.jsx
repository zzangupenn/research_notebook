import React, { useEffect, useState } from 'react';
import { FileText, ListTodo, LoaderCircle, RefreshCw, ArrowUpRight, Plus } from 'lucide-react';
import { entryCategories, entryCategoryId } from '../entry-categories.mjs';
import { completionDate, validDeadline } from '../todos.mjs';
import { ProjectIcon } from './project-colors.jsx';
import { JournalIcon } from './journal-icon.jsx';

const category = type => entryCategories.find(item => item.id === entryCategoryId(type))?.label || 'Entry';
export function ActivityDetails({ date, api, onNavigate, includeJournal = false, canWrite = false, onAddTodo }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [revision, setRevision] = useState(0);
  const [today, setToday] = useState(() => completionDate(new Date()));
  useEffect(() => {
    let disposed = false, sequence = 0;
    setData(null); setError('');
    const load = async () => {
      setToday(completionDate(new Date()));
      const request = ++sequence;
      try { const value = await api('/api/dashboard/activity/' + encodeURIComponent(date) + (includeJournal ? '?journal=1' : '')); if (!disposed && request === sequence) { setData(value); setError(''); } }
      catch (error) { if (!disposed && request === sequence) { setData(null); setError(error.message); } }
    };
    load(); const timer = setInterval(load, 60000);
    window.addEventListener('notebook-activity-changed', load); window.addEventListener('notebook-todos-changed', load); window.addEventListener('focus', load);
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('notebook-activity-changed', load); window.removeEventListener('notebook-todos-changed', load); window.removeEventListener('focus', load); };
  }, [api, date, includeJournal, revision]);
  const journals = data?.journals || [];
  return <div className="activity-details">
    <p className="activity-details-help">{includeJournal ? 'Entries updated, journal entries, and to-dos due or completed on this date.' : 'Entries updated, plus to-dos due or completed on this date.'} America/New York.</p>
    {canWrite && typeof onAddTodo === 'function' && validDeadline(date) && date > today && <div className="activity-details-actions"><button type="button" className="button primary" onClick={() => onAddTodo(date)}><Plus size={15}/>Add to-do for this day</button></div>}
    {error ? <div className="activity-details-error" role="alert"><p>{error}</p><button type="button" className="button secondary" onClick={() => setRevision(value => value + 1)}><RefreshCw size={13}/>Retry</button></div> : !data ? <div className="module-empty" role="status"><LoaderCircle size={18} className="spin"/><p>Loading this day…</p></div> : <>
      <section aria-label="Entries updated"><h3><FileText size={15}/>Entries updated <span>{data.entries.length}</span></h3>{data.entries.length ? <ul>{data.entries.map(entry => <li key={entry.id}><ProjectIcon color={entry.color} size={13}/><div><a href={entry.url} onClick={onNavigate}>{entry.title}<ArrowUpRight size={12}/></a><small>{entry.projectTitle} · {category(entry.type)}</small></div></li>)}</ul> : <p className="activity-details-empty">No accessible entries updated on this date.</p>}</section>
      {includeJournal && <section aria-label="Journal entries"><h3><JournalIcon size={15}/>Journal entries <span>{journals.length}</span></h3>{journals.length ? <ul>{journals.map(entry => <li key={entry.id}><ProjectIcon color={entry.color} size={13}/><div><a href={entry.url} onClick={onNavigate}>{entry.title}<ArrowUpRight size={12}/></a><small>{entry.projectTitle}{entry.journalId && ` · ${entry.journalId}`}</small></div></li>)}</ul> : <p className="activity-details-empty">No journal entries for this date.</p>}</section>}
      <section aria-label="To-dos related to this date"><h3><ListTodo size={15}/>To-dos <span>{data.todos.length}</span></h3>{data.todos.length ? <ul>{data.todos.map(todo => <li key={todo.id}><ProjectIcon color={todo.color} size={13}/><div><a href={todo.url} onClick={onNavigate}>{todo.title}<ArrowUpRight size={12}/></a><small>{todo.projectTitle} · {todo.completed ? 'Currently finished' : 'Unfinished'}</small><div className="activity-task-reasons">{todo.due && <span className="activity-reason-due">Due</span>}{todo.completedOnDate && <span className="activity-reason-completed">Completed on this day</span>}</div></div></li>)}</ul> : <p className="activity-details-empty">No accessible to-dos due or completed on this date.</p>}</section>
      <p className="activity-details-help activity-history-help">Shows currently accessible items. Deleted or unavailable entries can remain in historical update counts.</p>
    </>}
  </div>;
}
