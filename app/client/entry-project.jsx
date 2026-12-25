import React, { useRef, useState } from 'react';
import { entryCategories, entryCategoryId } from '../entry-categories.mjs';
import { FolderInput, LoaderCircle } from 'lucide-react';

export function EntryProjectDialog({ note, projects, Modal, api, post, onClose, onSaved }) {
  const [current, setCurrent] = useState(note), [project, setProject] = useState(note.project), [type,setType]=useState(entryCategoryId(note.type)), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const receipt = useRef(null);
  return <Modal title="Change project or category" onClose={onClose} busy={busy}><form className="entry-project-editor" onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError('');
    const input = { project, type, expectedHash: current.hash }, signature = JSON.stringify(input);
    if (receipt.current?.signature !== signature) receipt.current = { signature, requestId: crypto.randomUUID() };
    try { const saved = await post(`/api/notes/${note.id}/move`, { ...input, requestId: receipt.current.requestId }); onSaved(saved); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }}><p className="module-field-help">Move “{note.title}” to another project or category. Its reference code follows the new location; old codes remain searchable. Its link, attachments and history stay available.</p>
    <label>Project<select aria-label="Project" value={project} disabled={busy} onChange={event => setProject(event.target.value)}>{projects.map(item => <option key={item.slug} value={item.slug}>{item.title}</option>)}</select></label>
    <label>Category<select aria-label="Category" value={type} disabled={busy} onChange={event=>setType(event.target.value)}>{entryCategories.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="modal-actions"><button type="button" className="text-button" disabled={busy} onClick={async () => { setBusy(true); try { const fresh = await api(`/api/notes/${note.id}`); setCurrent(fresh); setProject(fresh.project); setType(entryCategoryId(fresh.type)); receipt.current = null; setError(''); } catch (error) { setError(error.message); } finally { setBusy(false); } }}>Reload saved</button><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={busy || (project === current.project && type === entryCategoryId(current.type))}>{busy ? <LoaderCircle size={14} className="spin"/> : <FolderInput size={14}/>}Move entry</button></div>
  </form></Modal>;
}
