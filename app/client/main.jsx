import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Orbit, Archive, BookOpen, Search, Plus, ChevronRight, ChevronDown, ArrowUpRight, FileText, FlaskConical, Lightbulb, NotebookPen, Folder, CalendarDays, LayoutDashboard, BookMarked, ShieldCheck, Circle, X, Check, ArrowLeft, ArrowUp, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Download, History, Paperclip, ExternalLink, Columns2, Eye, Pencil, CheckCheck, AlertCircle, Link as LinkIcon, Copy, FolderPlus, Menu, HelpCircle, FileCode2, LoaderCircle, Pin, Settings as SettingsIcon, Trash2, RotateCcw, SlidersHorizontal, ListTodo, Server, Presentation } from 'lucide-react';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { editorHistoryKeymap } from './editor-history.mjs';
import { previewClickPosition, sourceJumpHighlight, sourceJumpMarker, jumpToSource } from './preview-source.mjs';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle, bracketMatching } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { yCollab } from 'y-codemirror.next';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { appearanceDefaults, normalizeAppearance, fontChoices, validAppearanceColor, heatmapColors, heatmapTextColor } from '../appearance.mjs';
import { HeatmapColorControls, HeatmapColorPreview } from './heatmap-colors.jsx';
import { compareNotes } from '../note-order.mjs';
import { attachmentAccept, attachmentLimit, attachmentMarkdown } from '../attachments.mjs';
import { entryCategories, entryCategoryId } from '../entry-categories.mjs';
import { OverviewModules, ModulePicker } from './overview.jsx';
import { EntryReview } from './reviews.jsx';
import { SavedVersions, HistoryPolicy } from './versions.jsx';
import { CalendarPage } from './calendar-page.jsx';
import { ExperimentJournalPage, ExperimentReportPage, JournalNoteButton, JournalReportMouseBack, JournalTodoButton } from './experiment-journal.jsx';
import { JournalOrbit } from './journal-orbit.jsx';
import { ResourcesPage } from './resources.jsx';
import { FileArchivePage } from './file-archive.jsx';
import { EntryPresentation } from './presentation.jsx';
import { mountVideoControls } from './video-controls.mjs';
import { mountImageViewer } from './image-viewer.mjs';
import { rotateThought, thoughtInterval } from './daily-thought.mjs';
import { TodoList, TodoEditor } from './todos.jsx';
import { BackupsPanel } from './backups.jsx';
import { ProjectIcon, ProjectEntryCounts, ProjectTodoCounts, ProjectColorFields, ProjectColorDialog } from './project-colors.jsx';
import { EntryProjectDialog } from './entry-project.jsx';
import { notebookRoute } from './notebook-route.mjs';
import { validProjectColor, projectColorHex } from '../project-colors.mjs';
import { JournalIcon } from './journal-icon.jsx';
import { RoundedTriangle } from './rounded-triangle.jsx';
import { TopbarSyncStatus } from './sync-status.jsx';
import { EntryReferenceBadge } from './entry-reference.jsx';
import 'katex/dist/katex.min.css';
import './styles.css';
import { useEntryHighlights } from './entry-highlights.jsx';

const icons = { paper: BookMarked, experiment: FlaskConical, idea: Lightbulb, note: FileText, overview: Folder };
const labels = { ...Object.fromEntries(entryCategories.map(category => [category.id, category.label])), journal: 'Thoughts', overview: 'Overview' };
const typeList = entryCategories.map(category => category.id);
const scholar = 'https://chromewebstore.google.com/detail/google-scholar-pdf-reader/dahenjhkoodjbpjheillcadbppiidmhp';
const redTextSnippet = String.raw`$\textcolor{#ff6b6b}{\text{}}$`;
async function api(url, options = {}) {
  const isForm = options.body instanceof FormData;
  const response = await fetch(url, { ...options, headers: { ...(isForm ? {} : { 'Content-Type': 'application/json' }), ...options.headers } });
  const data = await response.json(); if (!response.ok) { const error = new Error(data.error || 'Something went wrong.'); error.status = response.status; throw error; } return data;
}
const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body) });
const navigate = route => { window.location.hash = route; };
const dateLabel = date => { const d = new Date(String(date).slice(0, 10) + 'T12:00:00'); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }); };
const hashText = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))).map(n => n.toString(16).padStart(2, '0')).join('');
function applyText(doc, next) { const text = doc.getText('markdown'), old = text.toString(); let first = 0, last = 0; while (first < old.length && first < next.length && old[first] === next[first]) first++; while (last < old.length - first && last < next.length - first && old[old.length - last - 1] === next[next.length - last - 1]) last++; doc.transact(() => { if (old.length - first - last) text.delete(first, old.length - first - last); const insert = next.slice(first, next.length - last); if (insert) text.insert(first, insert); }); }

const editorTheme = EditorView.theme({
  '&': { color: '#d4d4d4', backgroundColor: '#1e1e1e', height: '100%', fontSize: '13px' },
  '.cm-content': { fontFamily: '"Cascadia Code", "Fira Code", "SFMono-Regular", Consolas, monospace', padding: '24px 0', caretColor: '#aeafad', lineHeight: '1.8' },
  '.cm-scroller': { overflow: 'auto' }, '.cm-line': { padding: '0 20px' },
  '.cm-gutters': { backgroundColor: '#1e1e1e', color: '#62666c', border: 'none', paddingLeft: '8px' },
  // Selection is drawn behind the text; keep the active-line fill translucent.
  '.cm-activeLine': { backgroundColor: '#ffffff08' }, '.cm-activeLineGutter': { backgroundColor: '#242424', color: '#b0b0b0' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#aeafad' }, '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: '#264f78 !important' },
  '.cm-tooltip': { backgroundColor: '#252526', border: '1px solid #454545', color: '#ccc' },
  '.cm-ySelectionInfo': { fontSize: '11px', fontFamily: 'inherit' },
}, { dark: true });
const highlighting = HighlightStyle.define([
  { tag: tags.heading, color: '#569cd6', fontWeight: '600' }, { tag: tags.strong, color: '#dcdcaa', fontWeight: '600' },
  { tag: tags.emphasis, color: '#ce9178', fontStyle: 'italic' }, { tag: tags.link, color: '#4fc1ff' }, { tag: tags.url, color: '#ce9178' },
  { tag: tags.monospace, color: '#ce9178' }, { tag: tags.comment, color: '#6a9955' }, { tag: tags.keyword, color: '#c586c0' }, { tag: tags.string, color: '#ce9178' }, { tag: tags.meta, color: '#9cdcfe' },
]);

function IconButton({ icon: Icon, label, onClick, className = '', ...rest }) { return <button type="button" className={`icon-button ${className}`} onClick={onClick} title={label} aria-label={label} {...rest}><Icon size={17} strokeWidth={1.65}/></button>; }
function Modal({ title, eyebrow, children, onClose, wide = false, busy = false, className = '' }) {
  const ref = useRef(), dismissal = useRef();
  dismissal.current = () => { if (!busy) onClose(); };
  useEffect(() => {
    const previous = document.activeElement; (ref.current?.querySelector('input,textarea,select') || ref.current?.querySelector('button'))?.focus();
    const listener = e => {
      if (e.key === 'Escape') dismissal.current();
      if (e.key === 'Tab') { const els = [...ref.current.querySelectorAll('input,select,textarea,button,a[href]')].filter(el => !el.disabled); const first = els[0], last = els.at(-1); if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); } }
    };
    document.addEventListener('keydown', listener); return () => { document.removeEventListener('keydown', listener); previous?.focus(); };
  }, []);
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && dismissal.current()}><section ref={ref} className={`modal ${wide ? 'wide' : ''} ${className}`} role="dialog" aria-modal="true" aria-busy={busy} aria-label={title}><div className="modal-heading"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h2>{title}</h2></div><IconButton icon={X} label="Close dialog" disabled={busy} onClick={() => dismissal.current()}/></div>{children}</section></div>;
}

function NewEntry({ projects, project, onClose, onCreated, notify, initialType = 'note' }) {
  const [type, setType] = useState(() => entryCategoryId(initialType) || 'note'), [title, setTitle] = useState(''), [selected, setSelected] = useState(project || projects[0]?.slug || 'general');
  const [url, setURL] = useState(''), [authors, setAuthors] = useState(''), [busy, setBusy] = useState(false);
  const creation = useRef(null);
  return <Modal title="Make a note." eyebrow="A SMALL STEP FORWARD" onClose={onClose} busy={busy}><form onSubmit={async e => { e.preventDefault(); setBusy(true); try { const input = { title, type, project: selected, metadata: type === 'paper' ? { pdf_url: url, authors } : {} }, signature = JSON.stringify(input); if (creation.current?.signature !== signature) creation.current = { signature, key: crypto.randomUUID() }; const note = await api('/api/notes', { method: 'POST', headers: { 'Idempotency-Key': creation.current.key }, body: signature }); onCreated(note); } catch (e) { notify(e.message); setBusy(false); } }}>
    <div className="type-picker">{typeList.map(t => { const Icon = icons[t]; return <button type="button" key={t} className={type === t ? `selected ${t}` : ''} onClick={() => setType(t)}><Icon size={19}/><span>{labels[t]}</span></button>; })}</div>
    <label>Title<input autoFocus required maxLength={250} placeholder={type === 'paper' ? 'The paper you’re thinking about' : 'What’s on your mind?'} value={title} onChange={e => setTitle(e.target.value)}/></label>
    <label>Project<select value={selected} onChange={e => setSelected(e.target.value)}>{projects.map(p => <option key={p.slug} value={p.slug}>{p.title}</option>)}</select></label>
    {type === 'paper' && <><label>Direct PDF link <span className="optional">optional — you can attach a PDF later</span><input type="url" placeholder="https://arxiv.org/pdf/…" value={url} onChange={e => setURL(e.target.value)}/></label><label>Authors <span className="optional">optional</span><input value={authors} onChange={e => setAuthors(e.target.value)} placeholder="Author names"/></label></>}
    <div className="form-note"><FileCode2 size={14}/> Saved as a Markdown file in your project.</div>
    <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" disabled={busy}>{busy ? <LoaderCircle size={16} className="spin"/> : <Plus size={16}/>}Create entry</button></div>
  </form></Modal>;
}
function NewProject({ onClose, onCreated, notify }) {
  const [title, setTitle] = useState(''), [description, setDescription] = useState(''), [entryPrefix,setEntryPrefix]=useState(''), [color, setColor] = useState('blue'), [busy, setBusy] = useState(false);
  return <Modal title="Give an idea a home." eyebrow="NEW PROJECT" onClose={onClose} busy={busy}><form onSubmit={async e => { e.preventDefault(); setBusy(true); try { onCreated(await post('/api/projects', { title, description, color, entryPrefix:entryPrefix || undefined })); } catch (e) { notify(e.message); setBusy(false); } }}><label>Project name<input required maxLength={100} value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Sample project"/></label><label>Entry prefix <span className="optional">optional — derived from project name</span><input value={entryPrefix} maxLength={32} pattern="[A-Za-z][A-Za-z0-9]*" onChange={e=>setEntryPrefix(e.target.value)} placeholder="e.g. DEMO or SampleProject"/></label><label>A little context <span className="optional">optional</span><textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} placeholder="What are you exploring?"/></label><ProjectColorFields color={color} onChange={setColor} disabled={busy}/><div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || !validProjectColor(color)}><FolderPlus size={16}/>Create project</button></div></form></Modal>;
}
function PaperDetails({ note, onClose, onSaved, notify }) {
  const fields = [['source_url', 'Online source URL'], ['pdf_url', 'Direct PDF URL'], ['pdf_file', 'Attached PDF path'], ['authors', 'Authors'], ['doi', 'DOI'], ['arxiv_id', 'arXiv ID'], ['year', 'Year'], ['venue', 'Venue / publication status'], ['scholar_url', 'Google Scholar link']];
  const values = metadata => Object.fromEntries(fields.map(([key]) => [key, metadata?.[key] || '']));
  const [data, setData] = useState(() => values(note.metadata)), [busy, setBusy] = useState(false), [lookupMessage, setLookupMessage] = useState(note.source_lookup?.message || '');
  const baseline = useRef(note.hash);
  async function saveDetails() { const saved = await post(`/api/notes/${note.id}/edit`, { expectedHash: baseline.current, operation: 'metadata', metadata: data }); baseline.current = saved.hash; return saved; }
  return <Modal title="Paper details" onClose={onClose} busy={busy}><form onSubmit={async e => { e.preventDefault(); setBusy(true); try { await saveDetails(); onSaved(); onClose(); } catch (e) { notify(e.message); setBusy(false); } }}>
    <div className="paper-lookup"><p>Uploaded PDFs stay in your private notebook. Online lookup sends only paper identifiers or titles to arXiv and Crossref.</p><button type="button" className="button secondary" disabled={busy || !data.pdf_file} onClick={async () => { setBusy(true); setLookupMessage('Looking for the online source…'); try { await saveDetails(); const result = await post(`/api/notes/${note.id}/source-lookup`, {}); baseline.current = result.hash; setData(values(result.metadata)); setLookupMessage(result.source_lookup?.message || 'Lookup finished.'); onSaved(); } catch (e) { setLookupMessage(e.message); } finally { setBusy(false); } }}>{busy ? <LoaderCircle size={14} className="spin"/> : <Search size={14}/>}Find online source</button>{lookupMessage && <p role="status">{lookupMessage}</p>}</div>
    {fields.map(([key, label]) => <label key={key}>{label}<input disabled={busy} value={Array.isArray(data[key]) ? data[key].join(', ') : data[key]} type={key.endsWith('_url') ? 'url' : 'text'} onChange={e => setData({ ...data, [key]: e.target.value })}/></label>)}<div className="modal-actions"><button type="button" className="text-button" disabled={busy} onClick={async () => { setBusy(true); try { const saved = await api(`/api/notes/${note.id}`); baseline.current = saved.hash; setData(values(saved.metadata)); setLookupMessage(saved.source_lookup?.message || 'Saved details reloaded.'); } catch (error) { notify(error.message); } finally { setBusy(false); } }}>Reload saved</button><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" disabled={busy}>Save details</button></div></form></Modal>;
}

let currentThoughtSelection;
function selectThought(thoughts) {
  let previous = currentThoughtSelection;
  if (!previous) { try { previous = JSON.parse(sessionStorage.getItem('notebook-thought')); } catch {} }
  currentThoughtSelection = rotateThought(thoughts, previous, Date.now(), { refresh: !currentThoughtSelection });
  try { sessionStorage.setItem('notebook-thought', JSON.stringify(currentThoughtSelection)); } catch {}
  return currentThoughtSelection;
}
function DailyThought({ thoughts }) {
  const [selection, setSelection] = useState(() => selectThought(thoughts));
  useEffect(() => {
    let timer;
    const update = () => {
      clearTimeout(timer);
      const next = selectThought(thoughts); setSelection(next);
      timer = setTimeout(update, Math.max(100, (next?.changedAt || Date.now()) + thoughtInterval - Date.now()));
    };
    update(); window.addEventListener('focus', update); document.addEventListener('visibilitychange', update);
    return () => { clearTimeout(timer); window.removeEventListener('focus', update); document.removeEventListener('visibilitychange', update); };
  }, [thoughts]);
  const thought = thoughts?.find(thought => thought.text === selection?.text);
  return thought ? <div className="daily-thought" aria-label="Inspiring thought"><q>{thought.text}</q><a href={thought.sourceUrl} target="_blank" rel="noopener noreferrer" title={`${thought.work} ${thought.reference}${thought.translator ? `, translated by ${thought.translator}` : ''}`} aria-label={`Read source: ${thought.author}, ${thought.work} ${thought.reference}`}>— {thought.author}<ArrowUpRight size={11}/></a></div> : null;
}

function DeleteDialog({ target, onClose, onDeleted }) {
  const [preview, setPreview] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const base = `/api/${target.kind === 'project' ? 'projects' : 'notes'}/${encodeURIComponent(target.key)}`;
  useEffect(() => { let disposed = false; api(base + '/deletion').then(value => { if (!disposed) setPreview(value); }).catch(error => { if (!disposed) setError(error.message); }); return () => { disposed = true; }; }, [base]);
  return <Modal title={`Delete ${target.kind}?`} onClose={onClose} busy={busy}><div className="deletion-summary">
    {preview ? <><strong>{preview.title}</strong><p>{target.kind === 'project' ? `This project, its ${preview.entryCount} ${preview.entryCount === 1 ? 'entry' : 'entries'}, and all files will move to Deleted items.` : `This entry${preview.reviewCount ? ' and its paired review' : ''} will move to Deleted items. Shared attachments will stay in the project.`}</p><p>You can restore it from Settings.</p></> : !error && <p>Checking the latest version…</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    </div><div className="modal-actions"><button className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button danger" disabled={!preview || busy} onClick={async () => { setBusy(true); setError(''); try { onDeleted(await post(base + '/delete', { confirmed: true, expectedRevision: preview.revision })); } catch (error) { setError(error.message); try { setPreview(await api(base + '/deletion')); } catch { setPreview(null); } } finally { setBusy(false); } }}>{busy ? <LoaderCircle size={15} className="spin"/> : <Trash2 size={15}/>}Delete {target.kind}</button></div></Modal>;
}

function DeletedItems({ onClose, onRestored }) {
  const [items, setItems] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState('');
  useEffect(() => { api('/api/trash').then(setItems).catch(error => setError(error.message)); }, []);
  return <Modal title="Deleted items" onClose={onClose} busy={!!busy}><p className="deleted-intro">Restore deleted entries, projects or to-dos, including their saved Markdown.</p>{error && <p className="error-text" role="alert">{error}</p>}<div className="deleted-items">{items === null ? <p>Loading deleted items…</p> : items.length ? items.map(item => <div className="deleted-item" key={item.id}><Trash2 size={16}/><div><strong>{item.title}</strong><small>{item.kind === 'project' ? `Project · ${item.entry_count} ${item.entry_count === 1 ? 'entry' : 'entries'}` : item.kind === 'todo' ? 'To-do' : 'Entry'} · {new Date(item.deleted_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</small></div><button className="button secondary" disabled={!!busy} onClick={async () => { setBusy(item.id); setError(''); try { onRestored(await post(`/api/trash/${item.id}/restore`, {})); } catch (error) { setError(error.message); } finally { setBusy(''); } }}>{busy === item.id ? <LoaderCircle size={14} className="spin"/> : <RotateCcw size={14}/>}Restore</button></div>) : <p>No deleted items.</p>}</div><div className="modal-actions"><button className="button secondary" disabled={!!busy} onClick={onClose}>Close</button></div></Modal>;
}

function SettingsPage({ site, canManage, onSaved, onPreview, onHelp, onDeletedItems, notify }) {
  const initial = normalizeAppearance(site.appearance);
  const baseline = useRef({ appearance: initial, hash: site.settingsHash });
  const [draft, setDraft] = useState(initial), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const validColor = validAppearanceColor(draft.text_color), validColors = validColor && validAppearanceColor(draft.activity_color) && validAppearanceColor(draft.todo_color), dirty = JSON.stringify(draft) !== JSON.stringify(baseline.current.appearance);
  useEffect(() => { onPreview(normalizeAppearance(draft)); }, [draft, onPreview]);
  useEffect(() => () => onPreview(null), [onPreview]);
  const update = (key, value) => { setDraft(previous => ({ ...previous, [key]: value })); setMessage(''); };
  const presets = ['#d4d4d4', '#e6dfd3', '#c8ddec', '#cfe0cc', '#dfcfe8'];
  return <div className="dashboard settings-page"><div className="page-heading"><div><DailyThought thoughts={site.dailyThoughts}/><h1>Settings</h1></div><button className="button secondary" onClick={onHelp}><HelpCircle size={15}/>Notebook guide</button></div>
    <form className="settings-layout" onSubmit={async e => { e.preventDefault(); setBusy(true); setMessage(''); try { const saved = await post('/api/site/appearance', { expectedHash: baseline.current.hash, appearance: draft }); const appearance = normalizeAppearance(saved.appearance); baseline.current = { appearance, hash: saved.settingsHash }; setDraft(appearance); onSaved(saved); setMessage('Appearance saved for this notebook.'); notify('Appearance saved.'); } catch (e) { setMessage(e.message); } finally { setBusy(false); } }}>
      <section className="settings-panel"><div className="settings-section-heading"><h2>Appearance</h2><p>Saved choices apply across your notebook and devices.</p></div>
        <fieldset disabled={!canManage || busy} className="appearance-fields">
          <label>Interface font<select value={draft.interface_font} onChange={e => update('interface_font', e.target.value)}>{Object.entries(fontChoices).map(([id, font]) => <option key={id} value={id}>{font.label}</option>)}</select><small>Navigation, titles, and controls.</small></label>
          <label>Reading font<select value={draft.reading_font} onChange={e => update('reading_font', e.target.value)}>{Object.entries(fontChoices).map(([id, font]) => <option key={id} value={id}>{font.label}</option>)}</select><small>The text in your notes.</small></label>
          <label className="reading-size-control"><span>Reading size <output>{draft.reading_size} px</output></span><input type="range" aria-label="Reading size" min="12" max="22" step="1" value={draft.reading_size} onChange={e => update('reading_size', Number(e.target.value))}/></label>
          <div className="text-color-control"><label htmlFor="notebook-text-color">Text color</label><div className="color-input-row"><input id="notebook-text-color" type="color" value={validColor ? draft.text_color : appearanceDefaults.text_color} onChange={e => update('text_color', e.target.value)}/><input aria-label="Text color hex" value={draft.text_color} maxLength="7" pattern="#[0-9a-fA-F]{6}" onChange={e => update('text_color', e.target.value)} spellCheck="false"/></div><div className="text-color-presets">{presets.map(color => <button type="button" key={color} aria-label={`Use ${color} text`} aria-pressed={draft.text_color.toLowerCase() === color} className={draft.text_color.toLowerCase() === color ? 'selected' : ''} style={{ backgroundColor: color }} onClick={() => update('text_color', color)}>{draft.text_color.toLowerCase() === color && <Check size={13}/>}</button>)}</div>{!validColor && <small className="error-text">Enter a color such as #d4d4d4.</small>}</div>
          <HeatmapColorControls appearance={draft} onChange={values => { setDraft(previous => ({ ...previous, ...values })); setMessage(''); }}/>
        </fieldset>
        {!canManage && <p className="settings-message">Only the owner can change notebook appearance.</p>}
        {message && <p className="settings-message" role="status">{message}</p>}
        <div className="settings-actions"><button type="button" className="text-button" disabled={!canManage || busy} onClick={() => { setDraft({ ...appearanceDefaults }); setMessage('Defaults previewed. Save to keep them.'); }}>Reset to defaults</button><div><button type="button" className="button secondary" disabled={busy} onClick={async () => { setBusy(true); try { const saved = await api('/api/site'); const appearance = normalizeAppearance(saved.appearance); baseline.current = { appearance, hash: saved.settingsHash }; setDraft(appearance); onSaved(saved); setMessage('Saved settings reloaded.'); } catch (e) { setMessage(e.message); } finally { setBusy(false); } }}>Reload saved</button><button type="submit" className="button primary" disabled={!canManage || busy || !dirty || !validColors}>{busy ? <LoaderCircle size={14} className="spin"/> : <Check size={14}/>}Save appearance</button></div></div>
      </section>
      <section className="settings-preview" aria-label="Appearance preview"><div className="eyebrow">LIVE PREVIEW</div><h2>A little progress, kept.</h2><article className="markdown-preview"><p>A useful observation can become tomorrow's experiment. Keep the evidence, the questions, and the next step together.</p><h3>Next steps</h3><ul><li>Compare the result with the baseline.</li><li>Write down what changed.</li></ul><p><a href="#/all">Browse your notes</a> when you want to pick up the thread.</p><code>learning_rate: 0.001</code></article><HeatmapColorPreview/></section>
    </form>
    {canManage && <HistoryPolicy api={api} post={post} notify={notify}/>}
    {canManage && <BackupsPanel api={api} post={post} Modal={Modal} notify={notify}/>}
    {canManage && <button className="text-button deleted-items-link" onClick={onDeletedItems}><Trash2 size={15}/>Deleted items</button>}
  </div>;
}

function RevisionHistory({ note, onClose, onSaved, notify }) {
  const [items, setItems] = useState([]), [selected, setSelected] = useState(null), [raw, setRaw] = useState(''), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const previewRequest = useRef(0);
  useEffect(() => {
    let active = true;
    api(`/api/notes/${note.id}/history`).then(value => { if (active) setItems(value); }).catch(error => { if (active) setError(error.message); });
    return () => { active = false; previewRequest.current++; };
  }, [note.id]);
  async function preview(item) {
    const request = ++previewRequest.current;
    setSelected(item); setRaw(''); setError(''); setLoading(true);
    try {
      const response = await fetch(`/api/notes/${note.id}/history/raw?key=${encodeURIComponent(item.key)}`);
      if (!response.ok) throw new Error('This revision could not be loaded. Select it again to retry.');
      const text = await response.text();
      if (request === previewRequest.current) setRaw(text);
    } catch (error) { if (request === previewRequest.current) setError(error.message); }
    finally { if (request === previewRequest.current) setLoading(false); }
  }
  return <Modal title="Earlier versions" eyebrow="YOUR WORDS, KEPT SAFE" onClose={onClose} busy={busy} wide>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="revision-layout"><div className="revision-list">{items.length ? items.map(item => <button key={item.key} disabled={busy} className={selected?.key === item.key ? 'active' : ''} onClick={() => preview(item)}><History size={15}/><div><strong>{new Date(item.date).toLocaleString()}</strong><small>{item.kind === 'recovery' ? 'Recovered version' : 'Saved snapshot'}</small></div></button>) : <div className="small-empty">Earlier versions will appear here as you edit.</div>}</div><pre className="revision-preview">{loading ? 'Loading revision…' : raw || 'Choose a version to preview its Markdown.'}</pre></div>
    <div className="modal-actions"><button className="button secondary" disabled={busy} onClick={onClose}>Close</button>{selected && <button className="button primary" disabled={busy || loading || !!error} onClick={async () => {
      if (!confirm('Restore this version? Your current text will be kept in history.')) return;
      setBusy(true);
      try { const current = await api(`/api/notes/${note.id}`); await post(`/api/notes/${note.id}/restore`, { key: selected.key, expectedHash: current.hash }); onSaved(); onClose(); }
      catch (error) { notify(error.message); setError(error.message); }
      finally { setBusy(false); }
    }}>{busy ? <LoaderCircle size={14} className="spin"/> : null}Restore this version</button>}</div>
  </Modal>;
}

function JumpToTop({ getScrollPanes }) {
  const [visible, setVisible] = useState(false);
  const frame = useRef(0);
  useEffect(() => {
    const check = () => setVisible(window.scrollY > 140 || (getScrollPanes?.() || []).some(pane => pane.scrollTop > 140));
    const stop = () => cancelAnimationFrame(frame.current);
    check();
    window.addEventListener('scroll', check, { capture: true, passive: true });
    window.addEventListener('wheel', stop, { passive: true });
    window.addEventListener('touchstart', stop, { passive: true });
    return () => {
      stop();
      window.removeEventListener('scroll', check, true);
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
    };
  }, [getScrollPanes]);

  function jump() {
    cancelAnimationFrame(frame.current);
    const panes = [document.scrollingElement, ...(getScrollPanes?.() || [])]
      .filter(pane => pane?.scrollTop > 0)
      .map(pane => ({ pane, start: pane.scrollTop }));
    const scroll = remaining => {
      for (const { pane, start } of panes) pane.scrollTo({ top: start * remaining, behavior: 'instant' });
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      scroll(0);
      return;
    }
    const started = performance.now();
    const duration = 180;
    function step(now) {
      const progress = Math.min(1, Math.max(0, (now - started) / duration));
      scroll((1 - progress) ** 3);
      if (progress < 1) frame.current = requestAnimationFrame(step);
    }
    frame.current = requestAnimationFrame(step);
  }

  return visible && <IconButton icon={ArrowUp} label="Jump to top" className="entry-jump-top" onClick={jump}/>;
}

function NotePage({ id, user, projects, notify, refresh, editingAtStart, toolsOpen, onHideTools, onContext, onDelete }) {
  const [note, setNote] = useState(null), [raw, setRaw] = useState(''), [html, setHTML] = useState(null), [mode, setMode] = useState(editingAtStart ? 'split' : 'read');
  const [sourceJump, setSourceJump] = useState(null);
  const [historyKind,setHistoryKind]=useState('entry');
  const [reviewStatusTarget,setReviewStatusTarget]=useState(null);
  const [reviewView, setReviewView] = useState(() => new URLSearchParams(location.hash.split('?')[1] || '').get('review') === '1');
  function showReview(value) { setReviewView(value); const query = new URLSearchParams(location.hash.split('?')[1] || ''); if (value) query.set('review', '1'); else query.delete('review'); history.replaceState(null, '', `#/note/${id}${query.size ? '?' + query : ''}`); }
  const [loadError, setLoadError] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const closePresentation = useCallback(() => setPresenting(false), []);
  const [save, setSave] = useState('connecting'), [saveError, setSaveError] = useState(''), [peers, setPeers] = useState(1), [historyOpen, setHistoryOpen] = useState(false), [detailsOpen, setDetailsOpen] = useState(false), [projectOpen, setProjectOpen] = useState(false), [recovery, setRecovery] = useState(''), [attachmentBusy, setAttachmentBusy] = useState(false);
  const container = useRef(), previewRoot = useRef(), current = useRef(), editor = useRef(), fileInput = useRef(), savedHash = useRef(''), sourceJumpTimer = useRef();
  const getScrollPanes = useCallback(() => {
    if (reviewView || mode === 'read') return [];
    return [container.current, editor.current?.scrollDOM, mode === 'split' && previewRoot.current].filter(Boolean);
  }, [mode, reviewView]);
  const renderedHTML = html?.id === id ? html.html : note?.html || '';
  const previewMarkup = useMemo(() => ({ __html: renderedHTML }), [renderedHTML]);
  useEffect(() => mountVideoControls(previewRoot.current), [renderedHTML]);
  useEffect(() => mountImageViewer(previewRoot.current), [renderedHTML]);
  const canWrite = user.role !== 'reader';
  const highlights = useEntryHighlights({ id, active: !!note && user.role === 'owner' && mode === 'read' && !reviewView && !presenting, previewRoot, renderedHTML, api, post, notify, onHideTools });
  const sourceNavigation = canWrite && mode === 'split' && !reviewView;
  const load = useCallback(async () => { const n = await api(`/api/notes/${id}`); setLoadError(''); setNote(n); onContext({ id: n.id, project: n.project, title: n.title, entryCode: n.entryCode }); return n; }, [id, onContext]);
  useEffect(() => { const frame = requestAnimationFrame(() => editor.current?.requestMeasure()); return () => cancelAnimationFrame(frame); }, [mode, toolsOpen, reviewView]);
  useEffect(() => { setNote(null); setHTML(null); setRaw(''); setSourceJump(null); setMode(editingAtStart ? 'split' : 'read'); load().catch(e => { setLoadError(e.message); notify(e.message); }); }, [id, editingAtStart]);
  useEffect(() => {
    if (!sourceJump || !sourceNavigation) return;
    const frame = requestAnimationFrame(() => {
      const view = editor.current;
      if (!view || view.state.doc.toString() !== sourceJump.source) return;
      view.requestMeasure(); jumpToSource(view, sourceJump.position);
      view.dom.scrollIntoView({ block: 'nearest' });
      clearTimeout(sourceJumpTimer.current);
      sourceJumpTimer.current = setTimeout(() => { if (editor.current === view) view.dispatch({ effects: sourceJumpMarker.of(null) }); }, 1800);
    });
    return () => cancelAnimationFrame(frame);
  }, [sourceJump, sourceNavigation]);
  useEffect(() => () => clearTimeout(sourceJumpTimer.current), []);
  useEffect(() => {
    if (!note || !container.current) return;
    const doc = new Y.Doc(), ytext = doc.getText('markdown'), writable = new Compartment(); let disposed = false, metadataTimer;
    const setWritable = enabled => editor.current?.dispatch({ effects: writable.reconfigure([EditorView.editable.of(enabled), EditorState.readOnly.of(!enabled)]) });
    savedHash.current = note.savedHash;
    const recoveryKey = `notebook-recovery-${id}`;
    const local = localStorage.getItem(recoveryKey); setRecovery(local && local !== note.raw ? local : '');
    const confirmSaved = async () => { const text = ytext.toString(); const hash = await hashText(text); if (disposed || ytext.toString() !== text) return; if (hash === savedHash.current) { setSave('saved'); setSaveError(''); if (localStorage.getItem(recoveryKey) === text) localStorage.removeItem(recoveryKey); } };
    const provider = new HocuspocusProvider({ url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collaboration`, name: note.documentName, document: doc, token: 'browser-session',
      onStatus: ({ status }) => { if (status === 'disconnected') setSave('offline'); else if (status === 'connecting') setSave('connecting'); },
      onSynced: ({ state }) => { if (state) { setRaw(ytext.toString()); confirmSaved(); } },
      onAuthenticationFailed: () => { setSave('offline'); setSaveError('The editing session is paused or has changed. Reconnect when you’re ready.'); },
      onAwarenessChange: ({ states }) => setPeers(Math.max(1, states.length)),
      onStateless: ({ payload }) => { let event; try { event = JSON.parse(payload); } catch { return; } if (event.type === 'saved') { savedHash.current = event.hash; confirmSaved(); refresh(); clearTimeout(metadataTimer); metadataTimer = setTimeout(() => { if (!disposed) load().catch(() => {}); }, 350); } else if (event.type === 'save-error') { setSave(event.conflict ? 'conflict' : 'error'); setSaveError(event.message); if (event.conflict) setWritable(false); } else if (event.type === 'moved') { setWritable(false); provider.disconnect(); refresh(); load().catch(error => { setLoadError(error.message); notify(error.message); }); } else if (event.type === 'deleted') { setWritable(false); provider.disconnect(); refresh(); navigate(event.projectDeleted ? '/' : `/project/${event.project}`); notify('This entry was moved to Deleted items.'); } else if (event.type === 'locked') { setSave('locked'); setSaveError(event.message); setWritable(false); } },
    });
    provider.setAwarenessField('user', { name: user.name || user.login, color: '#75beff', colorLight: '#75beff25' });
    const view = new EditorView({ parent: container.current, state: EditorState.create({ extensions: [lineNumbers(), drawSelection(), highlightActiveLine(), sourceJumpHighlight, bracketMatching(), markdown(), syntaxHighlighting(highlighting), editorTheme, EditorView.lineWrapping, keymap.of([...editorHistoryKeymap, ...defaultKeymap, indentWithTab]), yCollab(ytext, provider.awareness, { undoManager: new Y.UndoManager(ytext) }), writable.of([EditorView.editable.of(canWrite && !note.locked), EditorState.readOnly.of(!canWrite || note.locked)]), EditorView.contentAttributes.of({ 'aria-label': 'Markdown editor', spellcheck: 'true' })] }) });
    const changed = () => { const source = ytext.toString(); setRaw(source); setSave(previous => ['conflict', 'locked'].includes(previous) ? previous : 'saving'); if (canWrite) { try { localStorage.setItem(recoveryKey, source); } catch {} } confirmSaved(); };
    ytext.observe(changed); current.current = { doc, provider }; editor.current = view;
    const statusTimer = setInterval(async () => { try { const n = await api(`/api/notes/${id}/status`); if (disposed) return; savedHash.current = n.savedHash; setWritable(canWrite && !n.locked && !n.conflict); if (n.conflict) setSave('conflict'); else if (n.locked) setSave('locked'); else confirmSaved(); if (n.documentName !== note.documentName) setSaveError('The server has a new editing session. Reconnect to continue; pending text is kept in this browser.'); } catch {} }, 3500);
    return () => { disposed = true; clearTimeout(metadataTimer); clearInterval(statusTimer); ytext.unobserve(changed); view.destroy(); provider.destroy(); doc.destroy(); current.current = null; editor.current = null; };
  }, [note?.documentName, canWrite, id]);
  useEffect(() => { if (!note || !raw) return; const controller = new AbortController(); const timer = setTimeout(() => { api(`/api/notes/${id}/render`, { method: 'POST', body: JSON.stringify({ raw }), signal: controller.signal }).then(d => { if (!controller.signal.aborted) setHTML({ id, html: d.html, source: raw }); }).catch(() => {}); }, 180); return () => { clearTimeout(timer); controller.abort(); }; }, [raw, id, !!note]);
  function reachSource(event) {
    if (!sourceNavigation || (event.type === 'keydown' && event.key !== 'Enter')) return;
    const preview = html?.id === id ? html : { html: note.html, source: note.raw };
    const position = previewClickPosition(event, event.currentTarget, preview.source);
    if (position === null) return;
    if (editor.current?.state.doc.toString() !== preview.source) { notify('Preview is updating. Try again in a moment.'); return; }
    event.preventDefault();
    setSourceJump({ position, source: preview.source });
  }
  async function metadata(data) { const latest = await api(`/api/notes/${id}`); await post(`/api/notes/${id}/edit`, { operation: 'metadata', expectedHash: latest.hash, metadata: data }); await load(); refresh(); }
  async function attach(file) {
    if (!file) return;
    if (file.size > attachmentLimit) { notify('Attachments must be at most 50 MiB.'); if (fileInput.current) fileInput.current.value = ''; return; }
    setAttachmentBusy(true);
    try { const form = new FormData(); form.append('file', file); const result = await api(`/api/notes/${id}/attachments`, { method: 'POST', body: form });
      if (!(result.isPdf && note.type === 'paper')) { const latest = await api(`/api/notes/${id}`); const text = attachmentMarkdown(result, !result.isPdf && !result.isVideo); await post(`/api/notes/${id}/edit`, { operation: 'append', expectedHash: latest.hash, text }); }
      notify(result.note ? `PDF saved. ${result.note.source_lookup?.message || ''}` : 'Attachment saved.'); await load(); refresh();
    } catch (e) { notify(e.message); } finally { setAttachmentBusy(false); if (fileInput.current) fileInput.current.value = ''; }
  }
  if (!note) return loadError ? <div className="empty-state" role="alert"><AlertCircle size={28}/><h2>Unable to open this note</h2><p>{loadError}</p><button className="button secondary" onClick={() => { setLoadError(''); load().catch(error => setLoadError(error.message)); }}>Try again</button></div> : <div className="loading"><LoaderCircle className="spin"/>Opening your note…</div>;
  const category = entryCategoryId(note.type) || note.type, Icon = icons[category] || FileText;
  return <div className={`entry-workspace ${toolsOpen ? 'tools-open' : 'tools-closed'}`}><div className={`note-page ${mode}`}>
    <input ref={fileInput} type="file" hidden accept={attachmentAccept} onChange={e => attach(e.target.files[0])}/>
    <div className="note-heading"><div className="entry-kicker"><span className="entry-type project-entry-type" style={{ '--project-color': projectColorHex(projects.find(project => project.slug === note.project)?.color) }} role="img" aria-label={labels[note.type]} title={labels[note.type]}><Icon size={16} aria-hidden="true"/>{labels[note.type]}</span>{note.entryCode && <EntryReferenceBadge code={note.entryCode}/>}{note.entryCodePending && <span className="quiet-caption" title="Linux assigns the next shared number after synchronization.">Number pending</span>}<span>{dateLabel(note.date)}</span><span className="muted-dot">·</span><span>{Math.max(1, Math.ceil(note.wordCount / 220))} min read</span><span className={`status-tag ${note.status}`}>{note.status === 'published' ? 'Published' : 'Draft'}</span>{canWrite && reviewView && <span className="entry-review-status-slot" ref={setReviewStatusTarget}/>}</div><h1>{note.title}</h1></div>
    {recovery && canWrite && <div className="notice"><AlertCircle size={16}/><span>There’s an unsaved draft from an earlier session.</span><button onClick={() => { applyText(current.current.doc, recovery); setRecovery(''); }}>Restore draft</button><button onClick={() => { localStorage.removeItem(`notebook-recovery-${id}`); setRecovery(''); }}>Dismiss</button></div>}
    {saveError && <div className="notice error"><AlertCircle size={16}/><span>{saveError}</span><button onClick={async () => { try { if (save === 'conflict') await post(`/api/notes/${id}/conflict`, { strategy: 'disk' }); const n = await load(); if (n.documentName === note.documentName) current.current?.provider.connect(); setSaveError(''); } catch (e) { notify(e.message); } }}>{save === 'conflict' ? 'Reload file version' : 'Reconnect'}</button></div>}
    {note.type === 'paper' && <div className="paper-bar"><BookOpen size={21}/><div><strong>{note.authors || 'Paper reference'}</strong><small>{[note.year, note.venue].filter(Boolean).join(' · ') || 'Keep the paper and your thinking connected.'}</small>{note.source_url && <a className="paper-source-link" href={note.source_url} target="_blank" rel="noopener noreferrer">Online source<ExternalLink size={12}/></a>}{note.source_lookup?.message && <small role="status">{note.source_lookup.message}</small>}</div>{note.paperUrl ? <a className="button primary" href={note.paperUrl} target="_blank" rel="noopener noreferrer">Open paper<ArrowUpRight size={15}/></a> : <button className="button primary" disabled={attachmentBusy} onClick={() => canWrite ? fileInput.current.click() : notify('No PDF has been linked yet.')}><Paperclip size={15}/>Attach PDF</button>}</div>}
    {attachmentBusy && <div className="notice" role="status"><LoaderCircle size={15} className="spin"/><span>Saving your attachment…</span></div>}
    <div className="document-body" style={reviewView ? { display: 'none' } : undefined}><div className="editor-pane" ref={container}/><article ref={previewRoot} className={`markdown-preview ${sourceNavigation ? 'source-navigation' : ''}`} tabIndex={sourceNavigation ? 0 : undefined} aria-label={sourceNavigation ? 'Rendered Markdown. Click text or press Enter to jump to its source.' : 'Rendered Markdown'} title={sourceNavigation ? 'Click text to jump to its Markdown source' : undefined} onClick={sourceNavigation ? reachSource : undefined} onKeyDown={sourceNavigation ? reachSource : undefined} dangerouslySetInnerHTML={previewMarkup}/></div>
    {canWrite && <div hidden={!reviewView}><EntryReview id={id} statusTarget={reviewStatusTarget} active={reviewView} user={user} api={api} post={post} notify={notify} onApplied={async () => { await load(); refresh(); }}/></div>}
    </div>
    {highlights.palette}
    {!presenting && <JumpToTop getScrollPanes={getScrollPanes}/>}
    {toolsOpen && <><button className="entry-tools-scrim" aria-label="Close entry tools overlay" onClick={onHideTools}/><aside className="entry-tools" id="entry-tools" aria-label="Entry tools">
      <div className="entry-tools-heading"><h2>Entry tools</h2><IconButton icon={X} label="Close entry tools" onClick={onHideTools}/></div>
      <div className={`save-state ${save}`} title={saveError}>{save === 'saved' ? <CheckCheck size={14}/> : ['offline', 'error', 'conflict'].includes(save) ? <AlertCircle size={14}/> : <Circle size={9}/>}<span>{{ saved: 'Saved to Markdown', saving: 'Saving…', connecting: 'Connecting…', offline: 'Disconnected', error: 'Not saved', conflict: 'File conflict', locked: note.reviewLocked ? 'Locked by active review' : 'File edit in progress' }[save]}</span></div>
      {canWrite && <section className="entry-tool-section"><h3>Workspace</h3><div className="view-toggle" role="group" aria-label="Entry workspace"><button className={!reviewView ? 'active' : ''} aria-pressed={!reviewView} onClick={() => showReview(false)}><FileText size={14}/>Entry</button><button className={reviewView ? 'active' : ''} aria-pressed={reviewView} onClick={() => showReview(true)}><BookOpen size={14}/>Review</button></div></section>}
      <section className="entry-tool-section"><h3>View</h3><div className="view-toggle">{[['read', Eye, 'Read'], ...(canWrite ? [['write', Pencil, 'Write'], ['split', Columns2, 'Split']] : [])].map(([key, Control, label]) => <button key={key} className={!reviewView && mode === key ? 'active' : ''} aria-pressed={!reviewView && mode === key} onClick={() => { setSourceJump(null); showReview(false); setMode(key); }}><Control size={14}/>{label}</button>)}<button type="button" aria-haspopup="dialog" onClick={() => setPresenting(true)}><Presentation size={14}/>Present</button></div>{sourceNavigation && <p className="entry-tool-hint">Click rendered text to jump to its Markdown source.</p>}</section>
      {highlights.tools}
      <section className="entry-tool-section"><h3>Entry</h3>
        {canWrite && note.type !== 'overview' && <button className="entry-tool-button" disabled={attachmentBusy || save !== 'saved'} onClick={() => { onHideTools(); setProjectOpen(true); }}><Folder size={15}/>Change project or category</button>}
        {canWrite && <button className={`entry-tool-button ${note.pinned ? 'is-pinned' : ''}`} onClick={() => metadata({ pinned: !note.pinned }).catch(e => notify(e.message))}><Pin size={15}/>{note.pinned ? 'Unpin entry' : 'Pin entry'}</button>}
        {note.pinned && note.pinnedAt && <p className="entry-tool-hint" title={new Date(note.pinnedAt).toLocaleString()}>Pinned {new Date(note.pinnedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</p>}
        <button className="entry-tool-button" onClick={() => {setHistoryKind('entry');setHistoryOpen(true);}}><History size={15}/>Version history</button>
        <button className="entry-tool-button" onClick={() => { navigator.clipboard.writeText(location.href.split('?')[0]); notify('Link copied.'); }}><LinkIcon size={15}/>Copy note link</button>
        {canWrite && <><button className="entry-tool-button" disabled={attachmentBusy} onClick={() => fileInput.current.click()}>{attachmentBusy ? <LoaderCircle size={15} className="spin"/> : <Paperclip size={15}/>}<span>{attachmentBusy ? 'Saving attachment…' : 'Attach file'}</span></button><button className="entry-tool-button" onClick={() => metadata({ status: note.status === 'published' ? 'draft' : 'published' }).catch(e => notify(e.message))}><FileText size={15}/>{note.status === 'published' ? 'Make draft' : 'Publish entry'}</button></>}
        {note.type === 'paper' && canWrite && <button className="entry-tool-button" onClick={() => setDetailsOpen(true)}><BookMarked size={15}/>Paper details</button>}
      </section>
      {canWrite && <section className="entry-tool-section"><h3>Markdown shortcuts</h3><button type="button" className="entry-tool-button" onClick={async () => { try { await navigator.clipboard.writeText(redTextSnippet); notify('Red text snippet copied. Paste it and type inside the last braces.'); } catch { notify('Clipboard access failed. Copy the snippet shown below.'); } }}><Copy size={15}/>Copy red text</button><code className="entry-snippet">{redTextSnippet}</code></section>}
      <section className="entry-tool-section"><h3>Export</h3><button className="entry-tool-button" disabled={pdfBusy || (canWrite && save !== 'saved')} title={canWrite && save !== 'saved' ? 'Wait for your changes to save before exporting.' : 'Download the rendered entry as a PDF.'} onClick={async () => {
        setPdfBusy(true);
        try {
          const response = await fetch(`/api/notes/${id}/pdf`, { signal: AbortSignal.timeout(60000) });
          if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.error || 'PDF export failed. Please try again.'); }
          const url = URL.createObjectURL(await response.blob()), link = document.createElement('a');
          link.href = url; link.download = `${note.title.replace(/[\x00-\x1f\x7f/\\]/g, '-').slice(0, 150) || 'entry'}.pdf`; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
          notify('PDF downloaded.');
        } catch (error) { notify(error.name === 'TimeoutError' ? 'PDF export took too long. Please try again.' : error.message); }
        finally { setPdfBusy(false); }
      }}>{pdfBusy ? <LoaderCircle size={15} className="spin"/> : <Download size={15}/>}<span>{pdfBusy ? 'Preparing PDF…' : 'Export PDF'}</span></button><p className="entry-tool-hint">Equations, colors and attached images. Videos and online images remain links.</p></section>
      <section className="entry-tool-section"><h3>Markdown file</h3><a className="entry-tool-button" href={`/api/notes/${id}/raw?view=1`} target="_blank" rel="noopener noreferrer"><FileCode2 size={15}/>Open Markdown file<ArrowUpRight size={12}/></a><a className="entry-tool-button" href={`/api/notes/${id}/raw`} download={`${note.title}.md`}><Download size={15}/>Download Markdown</a><button className="entry-file-path" title="Copy file path" onClick={() => { navigator.clipboard.writeText(note.relativePath); notify('File path copied.'); }}>{note.relativePath}</button></section>
      {user.role === 'owner' && (note.type !== 'overview' || note.project !== 'inbox') && <section className="entry-tool-section"><button className="entry-tool-button danger-text" onClick={() => onDelete({ kind: note.type === 'overview' ? 'project' : 'entry', key: note.type === 'overview' ? note.project : note.id })}><Trash2 size={15}/>{note.type === 'overview' ? 'Delete project' : 'Delete entry'}</button></section>}
      <span className="presence"><span className="online-dot"/>{peers === 1 ? 'Just you' : `${peers} editing`}</span>
    </aside></>}
    {presenting && <EntryPresentation title={note.title} html={html?.id === id ? html.html : note.html} onExit={closePresentation}/>}
    {projectOpen && <EntryProjectDialog note={note} projects={projects} Modal={Modal} api={api} post={post} onClose={() => setProjectOpen(false)} onSaved={saved => { setProjectOpen(false); setNote(saved); onContext({ id: saved.id, project: saved.project, title: saved.title, entryCode: saved.entryCode }); refresh(); notify('Entry moved.'); }}/>}
    {historyOpen && <SavedVersions note={note} initialKind={historyKind} canWrite={canWrite} api={api} post={post} Modal={Modal} onClose={() => setHistoryOpen(false)} onSaved={load} notify={notify}/>}{detailsOpen && <PaperDetails note={note} onClose={() => setDetailsOpen(false)} onSaved={load} notify={notify}/>}
  </div>;
}

function EntryCard({ note, project, onOpen, onTag }) {
  const category = entryCategoryId(note.type) || note.type, Icon = icons[category] || FileText;
  return <article className="entry-card"><div className="entry-icon project-entry-icon" data-entry-type={category} style={{ '--project-color': projectColorHex(project?.color) }} role="img" aria-label={labels[note.type]} title={labels[note.type]}>{category === 'experiment' && <RoundedTriangle className="entry-icon-background" strokeWidth={0}/>}<Icon size={20} strokeWidth={1.6} aria-hidden="true"/></div><div className="entry-card-content"><div className="entry-meta"><span className="project-entry-type" style={{ '--project-color': projectColorHex(project?.color) }}>{labels[note.type]}</span>{note.entryCode && <EntryReferenceBadge code={note.entryCode}/>}{note.entryCodePending && <span className="quiet-caption" title="Linux assigns the next shared number after synchronization.">Number pending</span>}<span>·</span><button onClick={() => navigate(`/project/${note.project}`)}>{project?.title || note.project}</button><span>·</span><time dateTime={note.date}>{dateLabel(note.date)}</time>{note.pinned && <span className="pinned-badge" title={note.pinnedAt ? `Pinned ${new Date(note.pinnedAt).toLocaleString()}` : 'Pinned entry'}><Pin size={11} aria-hidden="true"/>Pinned</span>}{['draft', 'published'].includes(note.status) && <span className={`entry-status-badge ${note.status}`}>{note.status === 'published' ? 'Published' : 'Draft'}</span>}</div><button className="entry-title" onClick={() => onOpen(note)}>{note.title}</button>{note.excerptHtml ? <div className="entry-excerpt" dangerouslySetInnerHTML={{ __html: note.excerptHtml }}/> : <p className="entry-excerpt">{note.excerpt || 'A new thought, ready to take shape.'}</p>}<div className="entry-card-bottom"><span className="quiet-caption">{note.wordCount} words</span>{note.type === 'paper' ? (note.paperUrl ? <a className="text-button paper-pdf-link" href={note.paperUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open PDF for ${note.title}`}>PDF<ArrowUpRight size={14}/></a> : <span className="paper-pdf-missing" title="Attach a PDF or add its direct link in Paper details.">No PDF</span>) : <button className="read-entry" aria-label={`Read ${note.title}`} onClick={() => onOpen(note)}><ArrowUpRight size={17}/></button>}</div></div></article>;
}

function JournalSearchResult({ row, project }) {
  const journal = `/#/project/${row.project}/journal`;
  return <article className="entry-card">
    <div className="entry-icon project-entry-icon" style={{ '--project-color': projectColorHex(project?.color) }} role="img" aria-label="Experiment journal" title="Experiment journal"><JournalIcon size={20}/></div>
    <div className="entry-card-content">
      <div className="entry-meta"><span className="project-entry-type" style={{ '--project-color': projectColorHex(project?.color) }}>Journal</span>{row.journalId && <EntryReferenceBadge code={row.journalId} label="journal ID"/>}
        <a href={journal}>{project?.title || row.project}</a><time dateTime={row.date}>{dateLabel(row.date)}</time>
      </div>
      <a className="entry-title" href={row.status === 'queued' ? journal : (row.reportUrl || row.liveUrl)}>{row.title}</a>
      <div className="entry-card-bottom journal-entry-actions">
        {row.status !== 'queued' && (row.reportUrl || row.liveUrl)
          ? <a className="button secondary journal-report-action" href={row.reportUrl || row.liveUrl}><FileText size={13} aria-hidden="true"/>Report<ArrowUpRight size={12} aria-hidden="true"/></a>
          : <button type="button" className="button secondary journal-report-action" disabled><FileText size={13} aria-hidden="true"/>Report</button>}
      </div>
    </div>
  </article>;
}

function PageTitle({ page }) {
  useEffect(() => { document.title = `Notebook - ${page}`; }, [page]);
  return null;
}

const isJournalLocation = route => /^\/(?:journal(?:[/?]|$)|project\/[^/]+\/journal(?:[?]|$))/.test(route);

function App() {
  const [session, setSession] = useState(null), [site, setSite] = useState(null), [projects, setProjects] = useState([]), [notes, setNotes] = useState([]), [route, setRoute] = useState(() => notebookRoute(location));
  const [type, setType] = useState('all'), [query, setQuery] = useState(''), [searchResults, setSearchResults] = useState(null), [modal, setModal] = useState(null), [toast, setToast] = useState(''), [sidebar, setSidebar] = useState(false), [help, setHelp] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(() => {
    try { return localStorage.getItem('notebook-sidebar-hidden') === 'true'; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('notebook-sidebar-hidden', String(sidebarHidden)); } catch {}
  }, [sidebarHidden]);
  const [appearancePreview, setAppearancePreview] = useState(null);
  const [deferredNoteList, setDeferredNoteList] = useState(false);
  const [entryStatus, setEntryStatus] = useState('all');
  const journalProjectAccess = projects.map(project => project.slug).sort().join(',');
  const journalCache = useMemo(() => new Map(), [session?.user?.login, session?.user?.role, journalProjectAccess]);
  const resourceCache = useMemo(() => new Map(), [session?.user?.login, session?.user?.role]);
  const [reportContext, setReportContext] = useState(null);
  const [journalStarTarget, setJournalStarTarget] = useState(null);
  const [journalHighlightTarget, setJournalHighlightTarget] = useState(null);
  const [journalCommentTarget, setJournalCommentTarget] = useState(null);
  const [entryContext, setEntryContext] = useState(null), [entryToolsOpen, setEntryToolsOpen] = useState(() => { try { const saved = localStorage.getItem('notebook-entry-tools'); return saved === null ? innerWidth > 1100 : saved === 'open'; } catch { return innerWidth > 1100; } });
  useEffect(() => { try { localStorage.setItem('notebook-entry-tools', entryToolsOpen ? 'open' : 'closed'); } catch {} }, [entryToolsOpen]);
  const search = useRef(), toastTimer = useRef(), refreshTimer = useRef();
  const mobileMenu = useRef(null), sidebarClose = useRef(null);
  const dismissMobileSidebar = useCallback(() => {
    setSidebar(false);
    mobileMenu.current?.focus();
  }, []);
  useEffect(() => {
    if (!sidebar) return;
    sidebarClose.current?.focus();
    function onEscape(event) {
      if (event.key === 'Escape' && sidebarClose.current?.offsetWidth) dismissMobileSidebar();
    }
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [sidebar, dismissMobileSidebar]);
  useLayoutEffect(() => { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); }, [route]);
  const navigateFromSidebar = url => {
    setSidebar(false);
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    navigate(url);
  };
  const notify = useCallback(message => { setToast(message); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 5000); }, []);
  const refresh = useCallback(() => { clearTimeout(refreshTimer.current); refreshTimer.current = setTimeout(() => Promise.all([api('/api/projects'), api('/api/notes'), api('/api/site')]).then(([p, n, s]) => { setProjects(p); setNotes(n); setSite(s); }).catch(() => {}), 300); }, []);
  useEffect(() => {
    const appearance = normalizeAppearance(appearancePreview || site?.appearance), style = document.documentElement.style;
    style.setProperty('--interface-font', fontChoices[appearance.interface_font].family);
    style.setProperty('--reading-font', fontChoices[appearance.reading_font].family);
    style.setProperty('--reading-size', `${appearance.reading_size}px`);
    style.setProperty('--text', appearance.text_color);
    const colors = heatmapColors(appearance);
    colors.activity.forEach((color, index) => { style.setProperty(`--activity-${index + 1}`, color); style.setProperty(`--activity-text-${index + 1}`, heatmapTextColor(color)); });
    colors.todo.forEach((color, index) => style.setProperty(`--todo-${index + 1}`, color));
    style.setProperty('--activity-outline', colors.outline);
  }, [site?.appearance, appearancePreview]);
  useEffect(() => {
    (async () => { try { const key = new URLSearchParams(location.hash.slice(1)).get('key'); if (key) { await post('/api/session', { key }); window.history.replaceState(null, '', location.pathname + '#/'); setRoute('/'); } const s = await api('/api/session'); setSession(s); if (s.authenticated) { const defer = isJournalLocation(notebookRoute(location)); const [settings, p, n] = await Promise.all([api('/api/site'), api('/api/projects'), defer ? null : api('/api/notes')]); setProjects(p); setSite(settings); if (defer) setDeferredNoteList(true); else setNotes(n); } } catch (e) { notify(e.message); setSession({ authenticated: false }); } })();
    const onRoute = () => { setRoute(notebookRoute(location)); setType('all'); setEntryStatus('all'); setSidebar(false); setQuery(''); };
    window.addEventListener('hashchange', onRoute);
    const keys = e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); search.current?.focus(); } };
    document.addEventListener('keydown', keys); return () => { window.removeEventListener('hashchange', onRoute); document.removeEventListener('keydown', keys); };
  }, []);
  useEffect(() => {
    if (!deferredNoteList) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api('/api/notes', { signal: controller.signal }).then(result => {
        if (!controller.signal.aborted) { setNotes(result); setDeferredNoteList(false); }
      }).catch(() => {});
    }, isJournalLocation(route) ? 600 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [deferredNoteList, route]);
  useEffect(() => {
    if (!site?.title) return;
    const quick = route.split('?')[0] === '/todos/new';
    if (!quick) return;
    const manifest = document.createElement('link'); manifest.rel = 'manifest'; manifest.href = '/todo-shortcut.webmanifest'; document.head.appendChild(manifest);
    return () => manifest.remove();
  }, [route, site?.title]);
  useEffect(() => { if (!session?.authenticated) return; const interval = setInterval(refresh, 15000); window.addEventListener('notebook-todos-changed', refresh); return () => { clearInterval(interval); window.removeEventListener('notebook-todos-changed', refresh); }; }, [session?.authenticated, refresh]);
  const searchQuery = query.trim();
  const [searchAttempt, retrySearch] = useState(0);
  useEffect(() => {
    setSearchResults(null);
    if (!searchQuery || !session?.authenticated) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const items = await api('/api/search?' + new URLSearchParams({ q: searchQuery }), { signal: controller.signal });
        if (!controller.signal.aborted) setSearchResults({ query: searchQuery, items });
      } catch {
        if (!controller.signal.aborted) setSearchResults({ query: searchQuery, failed: true });
      }
    }, 150);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [searchQuery, session?.authenticated, searchAttempt]);
  const journalRoute = route.split('?')[0];
  const reportRoute = journalRoute.match(/^\/journal\/report\/([a-z0-9_-]+)\/([a-f0-9-]{36})\/(live|analysis|report)$/);
  if (reportRoute && (!session || (session.authenticated && !site))) return null;
  if (!session) return <div className="launch-screen"><BookOpen size={32}/><span>Opening your notebook…</span></div>;
  if (!session.authenticated) return <div className="launch-screen"><div className="brand-mark large"><BookOpen size={30}/></div><h1>A private place to think.</h1><p>Open this notebook through your Tailscale connection,<br/>or use the local access link from setup.</p><span className="privacy-label"><ShieldCheck size={14}/>Your notebook is available only to its owner.</span>{toast && <p className="error-text">{toast}</p>}</div>;
  if (!site) return <div className="launch-screen"><LoaderCircle className="spin"/>Preparing your workspace…</div>;
  const projectSlug = route.startsWith('/project/') ? route.split('/')[2] : route === '/inbox' ? 'inbox' : null;
  const project = projects.find(p => p.slug === projectSlug), isNote = route.startsWith('/note/'), paperView = route === '/papers', home = route === '/', allView = route === '/all', settingsView = route === '/settings', todosView = route.split('?')[0] === '/todos', quickTodoView = route.split('?')[0] === '/todos/new', calendarView = route.split('?')[0] === '/calendar', resourcesView = route.split('?')[0] === '/resources';
  const journalPage = journalRoute === '/journal' || Boolean(projectSlug && journalRoute === `/project/${projectSlug}/journal`);
  if (project && journalRoute === `/project/${projectSlug}/orbit`) return <>
    <PageTitle page={`${project.title} · Experiment navigator`}/>
    <JournalOrbit key={projectSlug} project={project} api={api}/>
  </>;
  const fileArchiveView = route.split('?')[0] === '/file-archive' && session?.user?.role === 'owner';
  const reportParams = reportRoute && new URLSearchParams(route.split('?')[1]);
  const reportFromAll = reportParams && reportParams.get('from') === 'journal';
  const reportProject = reportRoute && projects.find(item => item.slug === reportRoute[1]);
  const reportJournalPath = reportRoute && (reportFromAll ? '/journal' : `/project/${reportRoute[1]}/journal`);
  const reportJournalTitle = reportFromAll || !reportProject ? 'Journal' : `${reportProject.title} Journal`;
  const canWrite = session.user.role !== 'reader';
  const searchResponse = searchResults?.query === searchQuery ? searchResults : null;
  const results = searchResponse?.items ?? [];
  const journalOnly = Boolean(searchQuery && results.length && results.every(item => item.kind === 'journal'));
  const statusFilterEnabled = !journalOnly && (allView || !!project), statusFiltered = statusFilterEnabled && entryStatus !== 'all';
  let visible = (searchQuery ? results : notes).filter(n => !projectSlug || n.project === projectSlug).filter(n => !paperView || n.type === 'paper').filter(n => type === 'all' || entryCategoryId(n.type) === type).filter(n => !statusFiltered || n.status === entryStatus);
  const namedProjects = projects.filter(p => p.slug !== 'inbox');
  const newEntry = initialType => setModal({ kind: 'entry', type: initialType || 'note' });
  const openNote = n => navigate(`/note/${n.id}`);
  const searchTag = tag => { setQuery('#' + tag); setType('all'); window.history.replaceState(null, '', '#/all'); setRoute('/all'); };
  visible.sort(compareNotes);
  const entryId = isNote ? route.split('/')[2].split('?')[0] : null;
  const entryProject = entryContext?.id === entryId ? entryContext.project : notes.find(n => n.id === entryId)?.project || projects.find(p => p.noteId === entryId)?.slug;
  const entryProjectTitle = projects.find(p => p.slug === entryProject)?.title || 'Project';
  const entryTitle = (entryContext?.id === entryId ? entryContext.title : '') || notes.find(n => n.id === entryId)?.title || projects.find(p => p.noteId === entryId)?.title || 'Opening…';
  const entryReference = reportRoute
    ? (reportContext?.id === reportRoute[2] ? reportContext.journalId : null)
    : isNote ? (entryContext?.id === entryId ? entryContext.entryCode : notes.find(n => n.id === entryId)?.entryCode) : null;
  const breadcrumbs = reportRoute ? 'Experiment report' : journalPage ? (project ? `${project.title} Journal` : 'Experiment Journal') : resourcesView ? 'Resources' : fileArchiveView ? 'File Archive' : calendarView ? 'Calendar' : quickTodoView ? 'Add to-do' : todosView ? 'To-do list' : settingsView ? 'Settings' : isNote ? entryTitle : paperView ? 'Paper library' : project?.title || (allView ? 'All notes' : 'Overview');
  return <div className={`app-shell${sidebarHidden ? ' sidebar-hidden' : ''}`}><PageTitle page={breadcrumbs}/>
    <aside id="notebook-sidebar" className={`sidebar ${sidebar ? 'mobile-open' : ''}`}>
      {sidebar && <IconButton ref={sidebarClose} icon={X} label="Hide navigation" className="sidebar-close"
        aria-controls="notebook-sidebar" onClick={dismissMobileSidebar}/>}
      <button className="sidebar-brand" onClick={() => navigateFromSidebar('/')} aria-label="Notebook home"><BookOpen size={23}/><span className="sidebar-brand-text"><strong>{site.title}</strong><span className="workspace-label">PERSONAL WORKSPACE</span></span></button><div className="sidebar-group"><span className="sidebar-caption">NOTEBOOK</span>{[[LayoutDashboard, 'Overview', '/'], [FileText, 'All notes', '/all'], [ListTodo, 'To-do list', '/todos'], [JournalIcon, 'Journal', '/journal'], [BookMarked, 'Paper library', '/papers'], [CalendarDays, 'Calendar', '/calendar'], ...(session.user.role === 'owner' ? [[Server, 'Resources', '/resources'], [Archive, 'File Archive', '/file-archive']] : [])].map(([Icon, label, url]) => <button key={url} className={`nav-item ${(route === url || (url === '/todos' && todosView) || (url === '/calendar' && calendarView) || (url === '/file-archive' && fileArchiveView)) ? 'active' : ''}`} onClick={() => navigateFromSidebar(url)}><Icon size={16}/><span>{label}</span></button>)}</div><div className="sidebar-group projects-group"><div className="sidebar-caption caption-row"><span>PROJECTS</span>{session.user.role === 'owner' && <IconButton icon={Plus} label="New project" onClick={() => setModal({ kind: 'project' })}/>}</div>{namedProjects.map(p => <button key={p.slug} className={`nav-item project-nav ${projectSlug === p.slug ? 'active' : ''}`} onClick={() => navigateFromSidebar(`/project/${p.slug}`)}><ProjectIcon color={p.color} size={14}/><span className="project-nav-title">{p.title}</span><ProjectEntryCounts counts={p.entryCounts}/><ChevronRight size={13}/></button>)}</div><div className="sidebar-bottom"><button className={`nav-item ${settingsView ? 'active' : ''}`} onClick={() => navigateFromSidebar('/settings')}><SettingsIcon size={16}/><span>Settings</span></button><span className="avatar sidebar-avatar" title={session.user.login} aria-label={`Signed in as ${session.user.name || session.user.login}`}>{(session.user.name || session.user.login)[0].toUpperCase()}</span></div></aside>
    {sidebar && <div className="sidebar-scrim" onClick={dismissMobileSidebar}/>}
    <div className="workspace"><header className={`topbar ${resourcesView ? 'topbar-resources' : fileArchiveView ? 'topbar-file-archive' : entryReference ? 'topbar-entry-reference' : ''}`}><IconButton icon={sidebarHidden ? PanelLeftOpen : PanelLeftClose}
      label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} className="desktop-sidebar-toggle"
      aria-expanded={!sidebarHidden} aria-controls="notebook-sidebar" onClick={() => setSidebarHidden(hidden => !hidden)}/>
      <IconButton ref={mobileMenu} icon={Menu} label={sidebar ? 'Hide navigation' : 'Show navigation'} className="mobile-menu"
      aria-expanded={sidebar} aria-controls="notebook-sidebar" onClick={() => { setSidebar(open => !open); setEntryToolsOpen(false); }}/><div className="breadcrumb">{isNote ? <button className="back-project" disabled={!entryProject} aria-label="Back to project" title={`Back to ${entryProjectTitle}`} onClick={() => navigate(`/project/${entryProject}`)}><ArrowLeft size={15}/><span>{entryProjectTitle}</span></button> : reportRoute ? <a className="back-journal" href={`/#${reportJournalPath}`} title={reportJournalTitle}>{reportJournalTitle}</a> : <span>Notebook</span>}<ChevronRight size={13}/>{entryReference ? <EntryReferenceBadge code={entryReference} label={reportRoute ? "journal ID" : "entry number"}/> : <strong title={breadcrumbs}>{breadcrumbs}</strong>}</div>{reportRoute && !query && <>
        <div className="journal-topbar-actions" role="group" aria-label="Journal report actions">
          <span ref={setJournalStarTarget}/><span ref={setJournalCommentTarget}/><span ref={setJournalHighlightTarget}/>
          <React.Fragment key={route}>
            <JournalTodoButton iconOnly project={reportRoute[1]} projectTitle={reportProject?.title} projects={projects}
              canWrite={canWrite} canDelete={session.user.role === 'owner'} Modal={Modal} api={api} post={post} notify={notify}/>
            {session.user.role === 'owner' && <JournalNoteButton iconOnly project={reportRoute[1]} projectTitle={reportProject?.title}
              Modal={Modal} api={api} post={post} notify={notify}/>}
          </React.Fragment>
        </div>
        <JournalReportMouseBack journalPath={reportJournalPath}/>
      </>}<div className="global-search"><Search size={15}/><input ref={search} aria-label="Search notebook" placeholder="Search notebook or enter an ID" value={query} onChange={e => { setQuery(e.target.value); setType('all'); setEntryStatus('all'); if (route !== '/all') { window.history.replaceState(null, '', '#/all'); setRoute('/all'); } }}/><kbd>Ctrl K</kbd>{query && <IconButton icon={X} label="Clear search" onClick={() => setQuery('')}/>}</div><TopbarSyncStatus api={api}/>{resourcesView && session.user.role === 'owner' && <div id="resources-toolbar-actions"/>}{fileArchiveView && !query && <div id="file-archive-toolbar"/>}{isNote && <IconButton icon={entryToolsOpen ? PanelLeftClose : PanelLeftOpen} className="entry-tools-toggle" label={entryToolsOpen ? 'Hide entry tools' : 'Show entry tools'} aria-expanded={entryToolsOpen} aria-controls="entry-tools" onClick={() => { setEntryToolsOpen(!entryToolsOpen); setSidebar(false); }}/>}</header>
    <main>{reportRoute && !query ? <><ExperimentReportPage key={route} project={reportRoute[1]} id={reportRoute[2]} kind={reportRoute[3]} section={reportParams.get('section')} revision={reportParams.get('revision')} asset={reportParams.get('asset')} notify={notify} onContext={setReportContext} cache={journalCache} post={post} canWrite={canWrite} starToolbarTarget={journalStarTarget} commentToolbarTarget={journalCommentTarget} api={api} isOwner={session.user.role === 'owner'} highlightToolbarTarget={journalHighlightTarget}/><JumpToTop key={route}/></> : journalPage && !query ? <ExperimentJournalPage key={journalRoute} projectSlug={projectSlug} project={project} projects={projects} cache={journalCache} Modal={Modal} api={api} post={post} canWrite={canWrite} isOwner={session.user.role === 'owner'} notify={notify} thought={<DailyThought thoughts={site.dailyThoughts}/>}/> : fileArchiveView && !query ? <FileArchivePage api={api} post={post} projects={namedProjects}/> : resourcesView && !query ? <ResourcesPage key={session.user.login + session.user.role} api={api} post={post} cache={resourceCache} canManage={session.user.role === 'owner'} thought={<DailyThought thoughts={site.dailyThoughts}/>}/> : calendarView && !query ? <div className="dashboard calendar-page"><div className="page-heading"><div><DailyThought thoughts={site.dailyThoughts}/><h1>Calendar</h1></div></div><CalendarPage api={api} Modal={Modal} canWrite={canWrite} onEditTodo={task => setModal({ kind: 'todo', task })}/></div> : quickTodoView && !query ? <div className="dashboard todo-quick-page">{canWrite ? <TodoEditor canDelete={session.user.role === 'owner'} key={route} inline task={{ project: new URLSearchParams(route.split('?')[1] || '').get('project') || 'general' }} projects={projects} Modal={Modal} api={api} post={post} notify={notify} onClose={() => { window.location.assign('/#/todos'); }}/> : <div className="empty-state"><h1>Read-only access</h1><p>This account cannot add to-dos.</p><a href="/#/todos">View to-do list</a></div>}</div> : todosView && !query ? <div className="dashboard todos-page"><div className="page-heading"><div><DailyThought thoughts={site.dailyThoughts}/><h1>To-do list</h1></div>{canWrite && <div className="heading-actions"><a className="text-button" href="/todos/new" title="Open the page to add to your phone home screen"><LinkIcon size={14}/>Quick add page</a><button className="button primary" onClick={() => setModal({ kind: 'todo', task: { project: new URLSearchParams(route.split('?')[1] || '').get('project') || 'general' } })}><Plus size={16}/>Add to-do</button></div>}</div><TodoList key={route} api={api} post={post} projects={projects} canWrite={canWrite} notify={notify} onEdit={task => setModal({ kind: 'todo', task })}/></div> : settingsView && !query ? <SettingsPage site={site} canManage={session.user.role === 'owner'} onSaved={setSite} onPreview={setAppearancePreview} onHelp={() => setHelp(true)} onDeletedItems={() => setModal({ kind: 'trash' })} notify={notify}/> : isNote && !query ? <NotePage key={route.split('?')[0]} id={route.split('/')[2].split('?')[0]} user={session.user} projects={projects} notify={notify} refresh={refresh} editingAtStart={route.includes('edit=1')} toolsOpen={entryToolsOpen} onHideTools={() => setEntryToolsOpen(false)} onContext={setEntryContext} onDelete={target => setModal({ kind: 'delete', target })}/> : <div className="dashboard"><div className="page-heading"><div><DailyThought thoughts={site.dailyThoughts}/><h1>{query ? `Results for “${query}”` : project?.title || (paperView ? 'The reading shelf.' : home ? 'Overview' : 'All your notes.')}</h1></div><div className="heading-actions">{home && !query && session.user.role === 'owner' && <button className="button secondary" onClick={() => setModal({ kind: 'modules' })}><SlidersHorizontal size={15}/>Choose modules</button>}{project && !query && <a className="button secondary orbit-entry" href={`/#/project/${project.slug}/orbit`} aria-label="Experiment navigator" title="Experiment navigator"><Orbit size={17}/><span>Navigator</span></a>}{canWrite && <button className="button primary new-entry" onClick={() => newEntry(paperView ? 'paper' : 'note')}><Plus size={17}/>{paperView ? 'Add paper' : 'New entry'}</button>}</div></div>
      {home && !query && <OverviewModules Modal={Modal} site={site} notes={notes} taskProjects={projects} api={api} post={post} canWrite={canWrite} notify={notify} onEditTodo={task => setModal({ kind: 'todo', task })} canManage={session.user.role === 'owner'} onConfigure={weather => setModal({ kind: 'modules', weather })}/>}
      {project && <div className="project-overview-link"><button className="text-button" onClick={() => openNote({ id: project.noteId })}><BookOpen size={15}/>Project overview<ArrowUpRight size={14}/></button><button className="text-button" onClick={() => navigate(`/todos?project=${project.slug}`)}><ListTodo size={14}/>To-do list</button><button className="text-button" onClick={() => navigate(`/project/${project.slug}/journal`)}><JournalIcon size={14}/>Journal</button><ProjectTodoCounts counts={project.todoCounts}/>{session.user.role === 'owner' && <button className="text-button project-color-action" onClick={() => setModal({ kind: 'project-color', project })}><ProjectIcon color={project.color} size={12}/>Change color</button>}<span>{visible.length} {visible.length === 1 ? 'entry' : 'entries'}</span>{session.user.role === 'owner' && project.slug !== 'inbox' && <button className="text-button danger-text delete-project" onClick={() => setModal({ kind: 'delete', target: { kind: 'project', key: project.slug } })}><Trash2 size={14}/>Delete project</button>}</div>}
      <div className={`dashboard-columns ${home && !query ? '' : 'single'}`}><section className="writing-section"><div className="section-heading"><h2>{query ? 'Matching entries' : paperView ? 'Your papers' : project ? 'Project entries' : 'Recent writing'}</h2><div className="entry-list-controls">{statusFilterEnabled && <label className="entry-status-filter">Status<select aria-label="Entry status" value={entryStatus} onChange={event => setEntryStatus(event.target.value)}><option value="all">All</option><option value="published">Published</option><option value="draft">Draft</option></select></label>}<span>{visible.length} {visible.length === 1 ? 'entry' : 'entries'}</span></div></div>{!paperView && !journalOnly && <div className="filter-tabs">{[['all', 'Everything'], ...entryCategories.map(category => [category.id, category.label])].map(([key, label]) => <button className={type === key ? 'active' : ''} key={key} onClick={() => setType(key)}>{label}</button>)}</div>}
      <div className="entries">{searchQuery && !searchResponse ? (
        <div className="empty-state" role="status"><LoaderCircle className="spin" size={24}/>Searching…</div>
      ) : searchResponse?.failed ? (
        <div className="empty-state" role="alert"><p>Search couldn’t reach the notebook.</p>
          <button className="button secondary" onClick={() => retrySearch(n => n + 1)}>Retry search</button>
        </div>
      ) : visible.length ? visible.map(n => n.kind === 'journal' ? <JournalSearchResult key={n.id} row={n} project={projects.find(p => p.slug === n.project)}/> : <EntryCard key={n.id} note={n} project={projects.find(p => p.slug === n.project)} onOpen={openNote} onTag={searchTag}/>) : <div className="empty-state">{paperView ? <BookOpen size={32}/> : <NotebookPen size={32}/>}<h3>{statusFiltered ? 'No matching entries.' : query ? 'No matching entries.' : paperView ? 'Leave room for a good paper.' : 'A fresh page awaits.'}</h3><p>{statusFiltered ? `No ${entryStatus} entries match these filters.` : query ? 'Try another ID, title, phrase, or tag.' : paperView ? 'Add a PDF link or upload a paper, then keep your reading notes alongside it.' : 'A result, a question, a small observation. Start wherever you are.'}</p>{statusFiltered ? <button className="button secondary" onClick={() => setEntryStatus('all')}>Clear status filter</button> : canWrite && !query && <button className="button secondary" onClick={() => newEntry(paperView ? 'paper' : type === 'all' ? 'note' : type)}><Plus size={15}/>{paperView ? 'Add your first paper' : 'Write an entry'}</button>}</div>}</div>
      {paperView && <div className="reader-tip"><BookOpen size={16}/><p>Click a paper title to open your reading note. Use the smaller <strong>PDF</strong> link to open the paper.<br/><a href={scholar} target="_blank" rel="noreferrer">Get Google Scholar PDF Reader<ArrowUpRight size={12}/></a> for the Scholar experience in Chrome.</p></div>}
      </section>{home && !query && <aside className="dashboard-aside"><div className="section-heading"><h2>Your projects</h2>{session.user.role === 'owner' && <IconButton icon={Plus} label="Create project" onClick={() => setModal({ kind: 'project' })}/>}</div><div className="project-cards">{namedProjects.map(p => <button key={p.slug} className="project-card" onClick={() => navigate(`/project/${p.slug}`)}><div className="project-card-top"><ProjectIcon color={p.color} size={18}/><ArrowUpRight size={15}/></div><strong>{p.title}</strong><p>{p.description || 'A home for a line of inquiry.'}</p><ProjectTodoCounts counts={p.todoCounts}/><small>{notes.filter(n => n.project === p.slug).length} {notes.filter(n => n.project === p.slug).length === 1 ? 'entry' : 'entries'}<span>View project<ChevronRight size={12}/></span></small></button>)}</div>{canWrite && <div className="prompt-card"><span className="spark">✦</span><h3>Make a little progress.</h3><p>What did you learn today?<br/>Capture it while it’s fresh.</p><button className="text-button" onClick={() => newEntry('note')}>Write a thought<ArrowUpRight size={14}/></button><div className="prompt-divider"/><button className="text-button" onClick={() => newEntry('paper')}><BookMarked size={14}/>Save a paper</button></div>}<div className="aside-footnote"><FileCode2 size={14}/><p>Plain Markdown.<br/>Always yours to keep.</p></div></aside>}</div><footer className="page-footer"><span>{site.subtitle}</span><span className="footer-shortcut"><Search size={12}/>Ctrl K to find a thought</span></footer></div>}</main>
    </div>
    {modal?.kind === 'project-color' && <ProjectColorDialog project={modal.project} Modal={Modal} api={api} post={post} onClose={() => setModal(null)} onSaved={() => { setModal(null); refresh(); notify('Project color saved.'); }}/>}
    {modal?.kind === 'modules' && <ModulePicker site={site} weatherFirst={modal.weather} Modal={Modal} api={api} post={post} onClose={() => setModal(null)} onSaved={saved => { setSite(saved); notify('Dashboard saved.'); }}/>}
    {modal?.kind === 'delete' && <DeleteDialog target={modal.target} onClose={() => setModal(null)} onDeleted={result => { setModal(null); refresh(); navigate(result.item.kind === 'project' ? '/' : `/project/${result.item.project}`); notify('Moved to Deleted items. Restore it from Settings.'); }}/>} {modal?.kind === 'trash' && <DeletedItems onClose={() => setModal(null)} onRestored={result => { setModal(null); refresh(); if (result.kind === 'todo') { window.dispatchEvent(new Event('notebook-todos-changed')); window.dispatchEvent(new Event('notebook-activity-changed')); } navigate(result.kind === 'todo' ? `/todos?task=${result.id}` : result.kind === 'entry' ? `/note/${result.id}` : `/project/${result.project}`); notify('Restored.'); }}/>}
    {modal?.kind === 'todo' && <TodoEditor canDelete={session.user.role === 'owner'} task={modal.task} projects={projects} Modal={Modal} api={api} post={post} notify={notify} onClose={() => setModal(null)}/>} {modal?.kind === 'entry' && <NewEntry projects={projects} project={projectSlug} initialType={modal.type} onClose={() => setModal(null)} notify={notify} onCreated={n => { setModal(null); refresh(); navigate(`/note/${n.id}?edit=1`); }}/>} {modal?.kind === 'project' && <NewProject onClose={() => setModal(null)} notify={notify} onCreated={p => { setModal(null); refresh(); navigate(`/project/${p.slug}`); }}/>} {help && <Modal title="A notebook that stays yours." eyebrow="A QUICK GUIDE" onClose={() => setHelp(false)}><div className="guide-content"><p>Create projects for different lines of research. Organize entries as Brainstorms, Experiments, Papers, or Thoughts. Use the Inbox for entries that need a home.</p><h3>Write together</h3><p>The Write and Split views share a live Markdown document. “Saved to Markdown” means the file is on disk. Your assistant can edit through the same system.</p><h3>Read a paper</h3><p>A paper title opens your reading note. The smaller PDF link opens its PDF in a new tab. Enable <a href={scholar} target="_blank" rel="noreferrer">Google Scholar PDF Reader</a> in Chrome for the Scholar viewer. Scholar highlights stay in your Google library; notebook notes stay in Markdown.</p><h3>Your files</h3><p>Notes and attachments live in <code>{site.contentRoot || 'the notebook’s content folder'}</code>. Use Download Markdown on any entry. For file edits while the server runs, use the notebook’s coordinated editing client.</p><h3>Backups & sync</h3><p>Your configured hosts keep private copies and exchange saved updates every hour. Settings → Backups & sync has manual synchronization, 30-day recovery snapshots, downloads and conflict review. Local version history is also available in Entry tools. Additional members remain deferred.</p></div><div className="modal-actions"><button className="button primary" onClick={() => setHelp(false)}>Back to the notebook</button></div></Modal>}
    {toast && <div className="toast" role="status"><span>{toast}</span><IconButton icon={X} label="Dismiss notification" onClick={() => setToast('')}/></div>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
