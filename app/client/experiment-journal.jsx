import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronDown, ChevronRight, CircleCheck, CircleMinus, CircleX, Copy, FileText, Highlighter, History, ListTodo, MessageSquarePlus, Pencil, Plus, Star, StickyNote } from 'lucide-react';
import { journalTimezone, journalMark, nextJournalMark } from '../experiment-journal.mjs';
import { projectColorHex, projectColorPresets } from '../project-colors.mjs';
import { EntryReferenceBadge } from './entry-reference.jsx';
import { JournalIcon } from './journal-icon.jsx';
import { TodoEditor, TodoList } from './todos.jsx';
import { mountReportPreview, updateReportImage } from './live-report-preview.mjs';
import { useEntryHighlights } from './entry-highlights.jsx';
import './experiment-journal.css';

const pollMs = 30000;
const dateLabel = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
const timeLabel = new Intl.DateTimeFormat('en-US', { timeZone: journalTimezone, hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const launchTimeLabel = new Intl.DateTimeFormat('en-US', { timeZone: journalTimezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
const stampLabel = new Intl.DateTimeFormat('en-US', { timeZone: journalTimezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });

function useVisiblePoll(load, dependencies) {
  useEffect(() => {
    let active = true, request;
    const update = () => {
      if (!active || request || document.visibilityState !== 'visible') return;
      const controller = new AbortController();
      request = controller;
      load(controller.signal).finally(() => { if (request === controller) request = null; });
    };
    update();
    const timer = setInterval(update, pollMs);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    return () => {
      active = false;
      request?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('online', update);
    };
  }, dependencies);
}

function submitOnCtrlEnter(event) {
  if (event.key !== 'Enter' || !event.ctrlKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.form.requestSubmit();
}

function JournalComment({ row, post, onSaved, canWrite, actionTarget, toolbarTarget, empty }) {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const editor = useRef(null), opener = useRef(null);
  function closeEditor() {
    setDraft(null);
    setError('');
    opener.current?.focus({ preventScroll: true });
  }
  async function save(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const saved = await post('/api/experiment-journal/comment', {
        title: row.title, comment: draft.text, expectedComment: draft.hash, requestId: crypto.randomUUID(),
      });
      onSaved({ id: saved.id, comment: saved.comment, commentHash: saved.commentHash });
      closeEditor();
    } catch (failure) { setError(failure.message); }
    finally { setSaving(false); }
  }
  const CommentIcon = row.comment ? Pencil : MessageSquarePlus;
  const action = row.comment ? 'Edit comment' : 'Add comment';
  return <>
    {canWrite && [actionTarget, toolbarTarget].map((target, index) => target && createPortal(
      <button type="button" className="icon-button journal-comment-button" title={action}
        aria-label={`${action} for ${row.title}`} aria-expanded={Boolean(draft)} onClick={event => {
          opener.current = event.currentTarget;
          if (draft) editor.current?.focus();
          else setDraft({ text: row.comment, hash: row.commentHash });
        }}>
        <CommentIcon size={14} aria-hidden="true"/>
      </button>, target, index))}
    {draft ? <form className="journal-comment-editor" onSubmit={save}>
      <textarea ref={editor} autoFocus aria-label={`Comment for ${row.title}`} value={draft.text} maxLength={4000} rows={3} readOnly={saving}
        onChange={event => setDraft({ ...draft, text: event.target.value })}
        onKeyDown={submitOnCtrlEnter}/>
      <div><button type="submit" className="button primary" title="Save (Ctrl+Enter)" aria-keyshortcuts="Control+Enter" disabled={saving}>Save</button><button type="button" className="text-button" disabled={saving} onClick={closeEditor}>Cancel</button></div>
      {error && <span role="alert" className="danger-text">{error}</span>}
    </form> : row.comment ? <div className="journal-comment"><p>{row.comment}</p></div> : empty}
  </>;
}

const reportLink = (href, fromAll) => !fromAll ? href : href + (href.includes('?') ? '&' : '?') + 'from=journal';

function JournalVersionHistory({ row, fromAll, Modal, onClose }) {
  const [versions, setVersions] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const url = `/api/experiment-journal/${row.project}/${row.id}/history`;
    (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Version history is unavailable.');
        if (!controller.signal.aborted) setVersions(data);
      } catch (failure) { if (!controller.signal.aborted) setError(failure.message); }
    })();
    return () => controller.abort();
  }, [row.id, row.project]);
  return <Modal title="Journal version history" className="journal-history" onClose={onClose}>
    <p className="journal-history-title">{row.title}</p>
    {error && <p role="alert" className="danger-text">{error}</p>}
    {!versions && !error && <p role="status">Loading versions…</p>}
    {versions && [['Report', versions.report], ['Progress history', versions.progress], ['Analysis history', versions.analysis]].filter(([, items]) => items?.length).map(([label, items]) => <section className="journal-history-section" key={label}>
      <h3>{label}</h3>
      {items.length ? <ul>{items.map(item => <li key={item.revision}>
        <span>{item.capturedAt ? <time dateTime={item.capturedAt}>{stampLabel.format(new Date(item.capturedAt))}</time> : 'Date unavailable'}
          {item.current && <small>Current</small>}{item.change && <small>{({ live: 'Live', analysis: 'Analysis', migration: 'Combined' })[item.change]}</small>}{item.provenance === 'recovered' && <small>Archive file date</small>}
        </span>
        {item.available ? <a href={reportLink(item.url, fromAll)} target="_blank" rel="noreferrer">Open version</a> : <small>Awaiting local archive</small>}
      </li>)}</ul> : <p>No archived versions yet.</p>}
    </section>)}
  </Modal>;
}

function JournalReportLink({ href, filePath, kind, children, notify }) {
  const label = `Copy ${kind} file path on Primary`;
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(filePath);
      notify(`Copied ${kind} file path.`);
    } catch { notify(`Could not copy the ${kind} file path.`); }
  }
  return <span className="journal-report-link">
    <a href={href} target="_blank" rel="noreferrer" title={`Open ${kind}`}>{children}</a>
    {filePath && <button type="button" className="icon-button journal-copy" aria-label={label} title={label} onClick={copyPath}>
      <FileText size={13} aria-hidden="true"/>
    </button>}
  </span>;
}

function CopyExperimentTitle({ title, notify }) {
  async function copyTitle() {
    try {
      await navigator.clipboard.writeText(title);
      notify('Experiment title copied.');
    } catch { notify('Could not copy the title.'); }
  }
  return <button type="button" className="icon-button journal-title-copy" aria-label={`Copy experiment title: ${title}`}
    title="Copy experiment title" onClick={copyTitle}><Copy size={13} aria-hidden="true"/></button>;
}

const markIcons = {
  none: [Star, 'Unselected'], star: [Star, 'Starred'], check: [CircleCheck, 'Green check'],
  minus: [CircleMinus, 'Yellow minus'], cross: [CircleX, 'Red cross'],
};

function JournalStar({ row, canWrite, post, onSaved, notify, toolbarTarget }) {
  const [pending, setPending] = useState(null);
  const desired = useRef(null);
  const current = pending ?? journalMark(row);
  const [Icon, label] = markIcons[current];
  const hint = canWrite ? `${label} · Next: ${markIcons[nextJournalMark(current)][1]}` : label;
  async function cycle() {
    // Respond to rapid clicks immediately, with at most one write in flight.
    const saving = desired.current !== null;
    desired.current = nextJournalMark(desired.current ?? journalMark(row));
    setPending(desired.current);
    if (saving) return;
    try {
      let sent;
      do {
        sent = desired.current;
        const saved = await post('/api/experiment-journal/star', {
          title: row.title, mark: sent, requestId: crypto.randomUUID(),
        });
        onSaved({ id: saved.id, mark: saved.mark, starred: saved.starred });
      } while (sent !== desired.current);
    } catch (error) { notify(error.message); }
    finally { desired.current = null; setPending(null); }
  }
  const button = <button type="button" className="icon-button journal-star" data-mark={current}
    aria-label={`Journal mark for ${row.title}: ${hint}`} title={hint}
    disabled={!canWrite} onClick={cycle}>
    <Icon size={14} aria-hidden="true"/>
  </button>;
  return <>{button}{toolbarTarget && createPortal(button, toolbarTarget)}</>;
}

function JournalRow({ row, project, showProject, canWrite, post, notify, onSaved, onVersions }) {
  const [commentAction, setCommentAction] = useState(null);
  const projectPreset = projectColorPresets.find(preset => preset.id === project?.color)?.id || '';
  return <tr>
    <td data-label="Launch time">{row.launchedAt ? <time dateTime={row.launchedAt}>{launchTimeLabel.format(new Date(row.launchedAt))}</time> : '—'}</td>
    <td data-label="Status"><span className={`journal-status journal-status-${row.status}`}>{row.status}</span></td>
    <td data-label="Title">
      <div className="journal-title">
        <span className="journal-entry-symbol" style={{ '--project-color': projectColorHex(project?.color) }} role="img" aria-label="Experiment journal" title="Experiment journal"><JournalIcon size={16}/></span>{' '}
        {row.title}{' '}
        <CopyExperimentTitle title={row.title} notify={notify}/>
        {row.hasVersionHistory && <button type="button" className="icon-button journal-versions-button" aria-label={`Version history for ${row.title}`} title="Version history" onClick={() => onVersions(row)}>
          <History size={13} aria-hidden="true"/>
        </button>}
      </div>
      <div className="journal-row-meta">
        {row.journalId && <EntryReferenceBadge code={row.journalId} label="journal ID"/>}
        {showProject && <a className={`journal-project-link ${projectPreset}`} style={{ '--project-color': projectColorHex(project?.color) }} href={`/#/project/${row.project}/journal`}>{project?.title || row.project}</a>}
      </div>
    </td>
    <td data-label="Progress">
      {row.progress || '—'}
      {row.archivePending && <small className="journal-stale">Archive pending</small>}
      {row.progressWarning && <small className="journal-stale" title={row.progressVerifiedAt ? `Last verified ${stampLabel.format(new Date(row.progressVerifiedAt))}` : ''}>Report progress unavailable</small>}
    </td>
    <td data-label="Report">
      <JournalReportLink href={reportLink(row.reportUrl || row.liveUrl, showProject)} filePath={row.reportFilePath || row.progressFilePath} kind="report" notify={notify}>Report</JournalReportLink>
    </td>
    <td className="journal-star-cell" data-label="Star">
      <JournalStar row={row} canWrite={canWrite} post={post} onSaved={onSaved} notify={notify}/>
    </td>
    <td data-label="Comment">
      <div className="journal-list-comment">
        <JournalComment row={row} canWrite={canWrite} post={post} onSaved={onSaved}
          actionTarget={commentAction} empty={canWrite ? null : '—'}/>
        <span className="journal-comment-action" ref={setCommentAction}/>
      </div>
    </td>
  </tr>;
}

const emptyJournalFilter = { project: '', from: '', to: '', status: 'all' };
const maxCachedJournalViews = 16;

async function journalRequest(query, signal, etag) {
  const response = await fetch('/api/experiment-journal?' + query, {
    signal, headers: etag ? { 'If-None-Match': etag } : {},
  });
  if (response.status === 304) return null;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'The journal could not be opened.'), { status: response.status });
  return { ...result, etag: response.headers.get('etag') };
}

const updateJournalRows = (items, patch) => items.map(item => item.id === patch.id ? { ...item, ...patch } : item);

function updateJournalCache(cache, patch) {
  for (const [key, view] of cache) {
    if (!view.items.some(item => item.id === patch.id)) continue;
    cache.set(key, { ...view, items: updateJournalRows(view.items, patch), etag: null });
  }
}

function JournalDayRows({ day, recent, initial, query, pageSize, projects, showProject, canWrite, post, notify, onSaved, onDenied, onVersions }) {
  const [page, setPage] = useState(null), [limit, setLimit] = useState(pageSize);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false);
  const state = useRef({ etag: null, detailsRevision: 0 });
  const hasFirst = recent && initial.length >= Math.min(day.total, pageSize);
  const useSummary = initial.length === day.total || (hasFirst && limit === pageSize);
  const items = useSummary ? initial : page ?? (hasFirst ? initial : []);
  useVisiblePoll(async signal => {
    if (useSummary) { setLoading(false); return; }
    const revision = state.current.detailsRevision;
    // Refresh one consistent prefix. Inserting a row can shift every later
    // offset, even when the set of IDs on the first page looks unchanged.
    const params = new URLSearchParams(query);
    params.set('from', day.date);
    params.set('to', day.date);
    params.set('view', 'page');
    params.set('limit', pageSize);
    params.set('pages', limit / pageSize);
    try {
      const result = await journalRequest(params, signal, state.current.etag);
      if (signal.aborted || state.current.detailsRevision !== revision) return;
      if (result) {
        state.current.etag = result.etag;
        setPage(result.items);
      }
      setError('');
    } catch (failure) {
      if (signal.aborted) return;
      if ([401, 403, 404].includes(failure.status)) onDenied(failure.message);
      else setError(failure.message);
    } finally { if (!signal.aborted) setLoading(false); }
  }, [useSummary, query, day.date, day.total, pageSize, limit]);
  function loadMore() {
    state.current.etag = null;
    setLoading(true);
    setLimit(value => value + pageSize);
  }
  function saved(row) {
    state.current.detailsRevision++;
    state.current.etag = null;
    setPage(previous => previous && updateJournalRows(previous, row));
    onSaved(row);
  }
  return <>
    {error && <p className="journal-day-message danger-text" role="status">{error}</p>}
    {!items.length && !error && <p className="journal-day-message" role="status">Loading experiments…</p>}
    {items.length > 0 && <table className="journal-table">
      <thead><tr>{['Launch time', 'Status', 'Title', 'Progress', 'Report', 'Star', 'Comment'].map(label =>
        <th key={label} scope="col" className={label === 'Star' ? 'journal-star-cell' : undefined}>{label}</th>)}</tr></thead>
      <tbody>{items.map(row => <JournalRow key={row.id} row={row} showProject={showProject} onVersions={onVersions} project={projects.get(row.project)} canWrite={canWrite} post={post} notify={notify} onSaved={saved}/>)}</tbody>
    </table>}
    {items.length > 0 && items.length < day.total && <button className="text-button journal-day-message" disabled={loading} onClick={loadMore}>{loading ? 'Loading…' : 'Load more experiments'}</button>}
  </>;
}

const journalNoteUrl = '/api/experiment-journal/note';

function JournalNote({ Modal, api, post, notify, onClose, url, title }) {
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api(url, { signal: controller.signal }).then(note => {
      if (controller.signal.aborted) return;
      setSaved(note);
      setDraft(note.text);
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [api, url]);

  async function save(event) {
    event.preventDefault();
    if (!saved || busy || draft === saved.text) return;
    setBusy(true);
    setError('');
    try {
      await post(url, { text: draft, expectedHash: saved.hash });
      notify('Journal note saved.');
      onClose();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  return <Modal title={title} onClose={onClose} busy={busy}>
    <form onSubmit={save}>
      <textarea className="journal-note-text" aria-label="Journal note text" placeholder="Write a quick note…"
        rows={9} value={draft} readOnly={!saved || busy} onChange={event => setDraft(event.target.value)}
        onKeyDown={submitOnCtrlEnter}/>
      {!saved && !error && <p role="status">Loading note…</p>}
      {error && <p role="alert" className="danger-text">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" title="Save (Ctrl+Enter)" aria-keyshortcuts="Control+Enter"
          disabled={!saved || busy || draft === saved.text}>Save</button>
      </div>
    </form>
  </Modal>;
}

export function JournalNoteButton({ Modal, api, post, notify, project, projectTitle, iconOnly = false }) {
  const [open, setOpen] = useState(false);
  const buttonStyle = iconOnly ? 'icon-button' : 'button secondary';
  const url = project ? `${journalNoteUrl}?project=${encodeURIComponent(project)}` : journalNoteUrl;
  const title = project ? `${projectTitle || project} Journal note` : 'Journal note';
  return <>
    <button type="button" className={`${buttonStyle} journal-note-button`} aria-label="Note" title={title}
      aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <StickyNote size={15} aria-hidden="true"/>{!iconOnly && <span>Note</span>}
    </button>
    {open && createPortal(<JournalNote Modal={Modal} api={api} post={post} notify={notify} url={url} title={title} onClose={() => setOpen(false)}/>, document.body)}
  </>;
}

export function JournalTodoButton({ Modal, api, post, notify, project, projectTitle, projects, canWrite, canDelete, iconOnly = false }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(null);
  const buttonStyle = iconOnly ? 'icon-button' : 'button secondary';
  return <>
    <button type="button" className={`${buttonStyle} journal-todo-button`} aria-label="To-do"
      title={projectTitle ? `${projectTitle} to-do list` : 'To-do list'} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <ListTodo size={15} aria-hidden="true"/>{!iconOnly && <span>To-do</span>}
    </button>
    {open && createPortal(draft ?
      <TodoEditor task={draft} projects={projects} Modal={Modal} api={api} post={post} notify={notify}
        canDelete={canDelete} onClose={() => setDraft(null)}/> :
      <Modal title="To-do list" onClose={() => setOpen(false)} wide>
        {canWrite && <div className="journal-todo-actions"><button type="button" className="button primary"
          onClick={() => setDraft({ project: project || 'general' })}><Plus size={15} aria-hidden="true"/>Add to-do</button></div>}
        <TodoList compact initialProject={project} showEmptyAdd={false} api={api} post={post} projects={projects}
          canWrite={canWrite} notify={notify} onEdit={setDraft}/>
      </Modal>, document.body)}
  </>;
}

export function ExperimentJournalPage({ project, projectSlug, projects, cache, api, post, canWrite, isOwner, notify, thought, Modal }) {
  const [filter, setFilter] = useState(emptyJournalFilter);
  const [open, setOpen] = useState({});
  const [load, setLoad] = useState(null);
  const [historyRow, setHistoryRow] = useState(null);
  const revision = useRef(0);
  const effectiveProject = projectSlug || filter.project;
  const validRange = !filter.from || !filter.to || filter.from <= filter.to;
  const available = validRange && (!projectSlug || Boolean(project));
  const query = new URLSearchParams();
  if (effectiveProject) query.set('project', effectiveProject);
  if (filter.from) query.set('from', filter.from);
  if (filter.to) query.set('to', filter.to);
  if (filter.status !== 'all') query.set('status', filter.status);
  const key = query.toString();
  const error = load?.cache === cache && load.key === key ? load.error : '';
  let data = available ? cache.get(key) : undefined;
  const all = available && filter.status === 'all' && cache.get('');
  const inRange = date => (!filter.from || date >= filter.from) && (!filter.to || date <= filter.to);
  if (!data && all) {
    const items = all.items.filter(item => (!effectiveProject || item.project === effectiveProject) && inRange(item.date));
    const days = all.days.filter(day => inRange(day.date)).map(day => ({ ...day, total: effectiveProject ? (Object.hasOwn(day.projects, effectiveProject) ? day.projects[effectiveProject] : 0) : day.total })).filter(day => day.total);
    data = { ...all, items, days, total: days.reduce((total, day) => total + day.total, 0) };
  }
  function denied(message) {
    cache.clear();
    setHistoryRow(null);
    setLoad({ cache, key, error: message });
  }
  useVisiblePoll(async signal => {
    if (!available) return;
    const startedAt = revision.current;
    try {
      const params = new URLSearchParams(key);
      params.set('view', 'summary');
      const result = await journalRequest(params, signal, cache.get(key)?.etag);
      if (signal.aborted || startedAt !== revision.current) return;
      if (result) {
        cache.delete(key);
        cache.set(key, result);
        if (cache.size > maxCachedJournalViews) cache.delete(cache.keys().next().value);
      }
      setLoad({ cache, key, error: '' });
    } catch (failure) {
      if (signal.aborted) return;
      if ([401, 403, 404].includes(failure.status)) denied(failure.message);
      else setLoad({ cache, key, error: failure.message });
    }
  }, [cache, key, available]);
  function applyFilter(next) {
    setFilter(next);
    setOpen({});
    setLoad(null);
  }
  function changeFilter(event) {
    applyFilter({ ...filter, [event.target.name]: event.target.value });
  }
  function onSaved(row) {
    revision.current++;
    updateJournalCache(cache, row);
    setLoad({ cache, key, error: '' });
  }
  const rowsByDate = new Map();
  for (const item of data?.items || []) {
    if (!rowsByDate.has(item.date)) rowsByDate.set(item.date, []);
    rowsByDate.get(item.date).push(item);
  }
  const projectsBySlug = new Map(projects.map(item => [item.slug, item]));
  const selectLatest = Boolean(filter.from || filter.to || filter.status !== 'all');
  const journalPath = projectSlug ? `/project/${projectSlug}/journal` : '/journal';
  return <div className="dashboard journal-page">
    <div className="page-heading">
      <div>{thought}<h1>{project ? `${project.title} Journal` : 'Experiment Journal'}</h1></div>
      {project && <a className="text-button" href={`/#/project/${project.slug}`}><ArrowLeft size={15}/>Project entries</a>}
    </div>
    <div className="journal-filters">
      {!projectSlug && <label>Project<select name="project" value={filter.project} onChange={changeFilter}><option value="">All projects</option>{projects.map(item => <option key={item.slug} value={item.slug}>{item.title}</option>)}</select></label>}
      <label>Status<select name="status" value={filter.status} onChange={changeFilter}><option value="all">All runs</option><option value="active">Active</option><option value="completed">Completed</option><option value="failed">Failed</option><option value="canceled">Canceled</option></select></label>
      <label>From<input type="date" name="from" value={filter.from} onChange={changeFilter}/></label>
      <label>Through<input type="date" name="to" value={filter.to} onChange={changeFilter}/></label>
      {(filter.project || filter.from || filter.to || filter.status !== 'all') && <button className="text-button" onClick={() => applyFilter(emptyJournalFilter)}>Clear filters</button>}
      <div className="journal-filter-actions">
        <JournalTodoButton key={`todo-${effectiveProject}`} project={effectiveProject} projectTitle={projectsBySlug.get(effectiveProject)?.title}
          projects={projects} canWrite={canWrite} canDelete={isOwner} Modal={Modal} api={api} post={post} notify={notify}/>
        {isOwner && <JournalNoteButton key={effectiveProject} project={effectiveProject} projectTitle={projectsBySlug.get(effectiveProject)?.title}
          Modal={Modal} api={api} post={post} notify={notify}/>}
      </div>
    </div>
    <hr className="journal-divider"/>
    {data && !data.authority && <p className="journal-sync">{data.lastSyncAt ? `Replica synced ${stampLabel.format(new Date(data.lastSyncAt))}` : 'Replica sync time unavailable'}. {canWrite && <a href={`${data.authorityUrl}/#${journalPath}`}>Open Primary journal to edit</a>}</p>}
    {projectSlug && !project && <p role="status">Project unavailable.</p>}
    {!validRange && <p role="alert">The end date must be on or after the start date.</p>}
    {error && <p role="status" className="danger-text">{error}</p>}
    {available && !data && !error && <p role="status">Loading journal…</p>}
    {data && !data.total && <div className="empty-state"><JournalIcon size={28}/><h3>No experiments match.</h3></div>}
    {data?.days.map((day, index) => {
      const date = day.date, recent = date === data.today || date === data.yesterday;
      const expanded = open[date] ?? (recent || (selectLatest && index === 0));
      const label = date === data.today ? 'Today · ' : date === data.yesterday ? 'Yesterday · ' : '';
      return <section className="journal-day" key={date}>
        <h2><button type="button" aria-expanded={expanded} aria-controls={`journal-day-${date}`} onClick={() => setOpen({ ...open, [date]: !expanded })}>
          {expanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
          <span>{label}{dateLabel.format(new Date(date + 'T00:00:00Z'))}</span>
          <small>{day.total}</small>
        </button></h2>
        <div id={`journal-day-${date}`} hidden={!expanded}>
          {expanded && <JournalDayRows key={key} day={day} recent={recent} initial={rowsByDate.get(date) || []} query={key} pageSize={data.pageSize}
            projects={projectsBySlug} showProject={!projectSlug} canWrite={canWrite && data.authority} post={post} notify={notify} onSaved={onSaved} onDenied={denied} onVersions={setHistoryRow}/>}
        </div>
      </section>;
    })}
    {historyRow && <JournalVersionHistory row={historyRow} fromAll={!projectSlug} Modal={Modal} onClose={() => setHistoryRow(null)}/>}
  </div>;
}

export function JournalReportMouseBack({ journalPath }) {
  useEffect(() => {
    const onMouseBack = event => {
      if (event.button !== 3) return;
      event.preventDefault();
      const reportUrl = window.location.href;
      window.close();
      // Browsers may refuse to close a tab that was opened manually.
      window.setTimeout(() => {
        if (!window.closed && window.location.href === reportUrl) window.location.replace(`/#${journalPath}`);
      }, 100);
    };
    // Chromium runs the native Back action after an unhandled mouse release.
    window.addEventListener('mouseup', onMouseBack, true);
    return () => window.removeEventListener('mouseup', onMouseBack, true);
  }, [journalPath]);
  return null;
}

export function ExperimentReportPage({ project, id, kind, revision, asset, section, notify, onContext, cache, post, canWrite, starToolbarTarget, commentToolbarTarget, api, isOwner, highlightToolbarTarget }) {
  const [report, setReport] = useState(null);
  const [lastRead, setLastRead] = useState(null);
  const [error, setError] = useState('');
  const etag = useRef(null), article = useRef(null), preview = useRef(null);
  const rowPath = `/api/experiment-journal/${project}/${id}`;
  const reportPath = rowPath + '/' + kind;
  const [details, setDetails] = useState(null);
  const [commentAction, setCommentAction] = useState(null);
  const detailsRevision = useRef(0);
  const [detailsError, setDetailsError] = useState('');
  useVisiblePoll(async signal => {
    const revisionAtStart = detailsRevision.current;
    try {
      const response = await fetch(rowPath + '/details', { signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load journal details.');
      if (signal.aborted || revisionAtStart !== detailsRevision.current) return;
      setDetails(result);
      setDetailsError('');
    } catch (error) {
      if (!signal.aborted && revisionAtStart === detailsRevision.current) setDetailsError(error.message);
    }
  }, [rowPath]);

  function saveDetails(patch) {
    detailsRevision.current++;
    setDetails(row => row && { ...row, ...patch });
    updateJournalCache(cache, patch);
  }
  const enlargedImage = useRef(null), pendingReport = useRef(null);
  useVisiblePoll(async signal => {
    if (report?.archived) return;
    try {
      const params = new URLSearchParams();
      if (revision) params.set('revision', revision);
      if (asset) { params.set('asset', asset); params.set('view', 'report'); }
      const response = await fetch(reportPath + (params.size ? '?' + params : ''), {
        signal, headers: etag.current ? { 'If-None-Match': etag.current } : {},
      });
      if (response.status !== 304) {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'The report could not be opened.');
        if (signal.aborted) return;
        etag.current = response.headers.get('etag');
        const image = enlargedImage.current;
        if (image) {
          pendingReport.current = result;
          const url = new URL(image.src);
          let imageAsset = url.searchParams.get('asset');
          try { imageAsset = decodeURIComponent(imageAsset ?? ''); } catch { imageAsset = ''; }
          if (url.origin === location.origin && url.pathname === reportPath && result.imageVersions && Object.hasOwn(result.imageVersions, imageAsset)) {
            const version = result.imageVersions[imageAsset];
            if (version !== 'unavailable' && url.searchParams.get('v') !== version) {
              url.searchParams.set('v', version);
              updateReportImage(image, url.pathname + url.search);
            }
          }
        } else setReport(result);
      }
      if (!signal.aborted) { setLastRead(new Date()); setError(''); }
    } catch (failure) { if (!signal.aborted) setError(failure.message); }
  }, [reportPath, revision, asset, report?.archived]);
  useLayoutEffect(() => {
    const mounted = mountReportPreview(article.current, reportPath, {
      onOpen(image) { enlargedImage.current = image; },
      onClose() {
        enlargedImage.current = null;
        if (pendingReport.current) {
          setReport(pendingReport.current);
          pendingReport.current = null;
        }
      },
    });
    preview.current = mounted;
    return () => mounted.dispose();
  }, [reportPath]);
  const html = report?.html;
  const openedSection = useRef(false);
  function jumpTo(sectionName) {
    if (sectionName !== 'analysis') return;
    const anchor = article.current?.querySelector(':scope > .journal-analysis-start');
    const legacyHeading = [...(article.current?.querySelectorAll(':scope > h2') || [])]
      .find(heading => heading.textContent === 'Analysis');
    (anchor || legacyHeading)?.scrollIntoView({ block: 'start' });
  }
  useLayoutEffect(() => {
    if (html !== undefined) preview.current.update(html);
    if (html !== undefined && !openedSection.current && section && !asset) {
      openedSection.current = true;
      jumpTo(section);
    }
  }, [reportPath, html, section, asset]);
  // Attach to the rendered blocks after the live preview has reconciled them.
  const highlightPanel = useRef(null);
  const highlights = useEntryHighlights({
    url: rowPath + '/highlights', active: isOwner && !!report && !asset,
    previewRoot: article, renderedHTML: html, api, post, notify,
    onJump: () => highlightPanel.current?.hidePopover(),
  });
  const highlightButton = highlights.list && <button type="button" className="icon-button journal-highlight-button"
    popoverTarget="journal-highlights" aria-label="Journal highlights" title={`Highlights (${highlights.count})`}>
    <Highlighter size={14} aria-hidden="true"/>
  </button>;
  const title = report?.title || details?.title;
  const journalId = report?.journalId || details?.journalId;
  useEffect(() => {
    if (!title) return;
    const shortId = journalId?.match(/_(J[1-9][0-9]*)$/i)?.[1].toUpperCase() || journalId;
    document.title = shortId ? `${shortId} — ${title}` : `Notebook - ${title}`;
  }, [title, journalId]);
  const fromAll = new URLSearchParams(location.hash.split('?')[1] || '').get('from') === 'journal';
  useEffect(() => {
    if (kind !== 'report' && report?.reportUrl?.endsWith('/report') && !revision && !asset) {
      location.replace(reportLink(report.reportUrl + '?section=' + kind, fromAll));
    }
  }, [kind, report?.reportUrl, revision, asset, fromAll]);
  useEffect(() => {
    if (journalId) onContext({ id, journalId });
  }, [id, journalId, onContext]);
  return <div className="dashboard journal-report">
    {(title || error) && <h1 aria-labelledby="journal-report-title">
      <span id="journal-report-title">{title || (kind === 'analysis' ? 'Experiment analysis' : 'Live experiment report')}</span>
      {title && <>{' '}<span className="journal-report-title-actions">
        <CopyExperimentTitle title={title} notify={notify}/>
        {journalId && <EntryReferenceBadge code={journalId} label="journal ID"/>}
        {details && <JournalStar row={details} canWrite={canWrite && details.authority}
          post={post} onSaved={saveDetails} notify={notify} toolbarTarget={starToolbarTarget}/>}
        <span className="journal-comment-action" ref={setCommentAction}/>
        {highlightButton}
      </span></>}
    </h1>}
    {(report || error) && <p className="journal-sync" role="status">
      {error ? `${error}${lastRead ? ` Showing the last successful read from ${stampLabel.format(lastRead)}.` : ''}` :
        report?.archived ? `${report.previousVersion ? 'Previous version' : kind === 'report' ? 'Archived report' : report.provenance === 'backfill' && kind === 'live' ? 'Archived from the last saved report' : kind === 'analysis' ? 'Archived analysis' : 'Archived progress report'}${report.capturedAt ? ' · ' + stampLabel.format(new Date(report.capturedAt)) : ''}` :
        lastRead ? `${kind === 'analysis' ? 'Analysis' : 'Live report'} · checked ${timeLabel.format(lastRead)}` : ''}
    </p>}
    {report && kind !== 'report' && !asset && (
      report.reportUrl?.endsWith('/report') || kind === 'analysis'
        ? <a className="text-button journal-legacy-link" href={reportLink(report.reportUrl || report.liveUrl, fromAll)}>Current report</a>
        : report.analysisUrl && <a className="text-button journal-legacy-link" href={reportLink(report.analysisUrl, fromAll)}>Analysis</a>
    )}
    {detailsError && <p className="danger-text" role="alert">{detailsError}</p>}
    {details && (canWrite || details.comment) && <div className="journal-report-comment" role="region" aria-label="Experiment comment">
      <JournalComment row={details} canWrite={canWrite && details.authority} post={post} onSaved={saveDetails}
        actionTarget={commentAction} toolbarTarget={commentToolbarTarget}/>
      {canWrite && details.authorityUrl && report && !details.authority &&
        <a className="text-button" href={new URL(reportLink(report.reportUrl || report.liveUrl, fromAll), details.authorityUrl).href}>Edit on Primary</a>}
    </div>}
    {report?.warnings?.length > 0 && <p className="journal-sync" role="status">Media unavailable in this revision: {report.warnings.map(item => `${item.path} (${item.reason})`).join(', ')}.</p>}
    <article ref={article} className="markdown-preview" hidden={!report}/>
    {highlights.palette}
    {highlightButton && highlightToolbarTarget && createPortal(highlightButton, highlightToolbarTarget)}
    {highlightButton && <aside id="journal-highlights" popover="auto" ref={highlightPanel} aria-label="Journal highlights">
      <div className="journal-highlights-heading"><Highlighter size={15}/> Highlights <span>{highlights.count}</span>
        <button className="icon-button" popoverTarget="journal-highlights" popoverTargetAction="hide" aria-label="Close highlights"><CircleX size={15}/></button>
      </div>
      {highlights.list}
    </aside>}
  </div>;
}
