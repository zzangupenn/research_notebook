import React, { useEffect, useRef, useState } from 'react';
import { Folder, Check, Circle, CheckCheck, FileText, LoaderCircle, Shuffle } from 'lucide-react';
import { projectColorPresets, projectColorHex, validProjectColor, randomProjectColor } from '../project-colors.mjs';
import { JournalIcon } from './journal-icon.jsx';

export function ProjectIcon({ color, size = 15, className = '' }) {
  const hex = projectColorHex(color), preset = projectColorPresets.find(preset => preset.id === color);
  return <span className={`project-square project-color-icon ${preset?.id || ''} ${className}`} style={{ '--project-color': hex }} aria-hidden="true"><Folder size={size}/></span>;
}

export function ProjectTodoCounts({ counts, compact = false }) {
  const { unfinished = 0, finished = 0 } = counts || {};
  const label = `To-dos: ${unfinished} unfinished, ${finished} finished`;
  return <span className={`project-todo-counts ${compact ? 'compact' : ''}`} title={label} aria-label={label}>
    <span><Circle size={10}/>{unfinished}{!compact && ' unfinished'}</span><span><CheckCheck size={11}/>{finished}{!compact && ' finished'}</span>
  </span>;
}

export function ProjectEntryCounts({ counts }) {
  if (!counts) return null;
  const { entries, journals } = counts;
  const entryLabel = `${entries} ${entries === 1 ? 'entry' : 'entries'}`;
  const journalLabel = `${journals} journal ${journals === 1 ? 'entry' : 'entries'}`;
  return <span className="project-entry-counts" role="img" aria-label={`${entryLabel}, ${journalLabel}`}>
    <span title={entryLabel}><FileText size={11} aria-hidden="true"/>{entries}</span>
    <span title={journalLabel}><JournalIcon size={11} aria-hidden="true"/>{journals}</span>
  </span>;
}

export function ProjectColorFields({ color, onChange, disabled = false }) {
  const valid = validProjectColor(color), hex = projectColorHex(color);
  return <fieldset className="project-color-fields" disabled={disabled}><legend>Project color</legend>
    <div className="project-color-options"><div className="project-color-presets">{projectColorPresets.map(preset => <button type="button" key={preset.id} aria-label={`${preset.label} project color`} aria-pressed={valid && preset.hex === hex} className={`color-dot ${preset.id}`} onClick={() => onChange(preset.id)}>{valid && preset.hex === hex && <Check size={13}/>}</button>)}</div><button type="button" className="button secondary project-random-color" onClick={() => onChange(randomProjectColor(color))}><Shuffle size={14} aria-hidden="true"/>Random color</button></div>
    <div className="project-custom-color"><label htmlFor="project-custom-color">Custom color</label><div className="color-input-row"><input id="project-custom-color" type="color" value={hex} onChange={event => onChange(event.target.value)}/><input aria-label="Project color hex" value={color.startsWith('#') || !valid ? color : hex} maxLength={7} pattern="#[0-9a-fA-F]{6}" onChange={event => onChange(event.target.value)} spellCheck="false" aria-invalid={!valid}/></div></div>
    {!valid && <p className="error-text">Enter a six-digit color such as #75beff.</p>}
  </fieldset>;
}

export function ProjectColorDialog({ project, Modal, api, post, onClose, onSaved }) {
  const [color, setColor] = useState(validProjectColor(project.color) ? project.color : projectColorHex(project.color)), [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const baseline = useRef(null);
  const load = async () => {
    setLoading(true); setError('');
    try { const note = await api(`/api/notes/${project.noteId}`); baseline.current = note.hash; setColor(validProjectColor(note.metadata.color) ? note.metadata.color : projectColorHex(note.metadata.color)); }
    catch (error) { setError(error.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, [project.noteId]);
  return <Modal title="Project color" onClose={onClose} busy={busy}><form onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError('');
    try { const saved = await post(`/api/projects/${encodeURIComponent(project.slug)}/color`, { expectedHash: baseline.current, color }); onSaved(saved); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }}><div className="project-color-preview"><ProjectIcon color={color} size={18}/><strong>{project.title}</strong></div>
    <ProjectColorFields color={color} onChange={setColor} disabled={busy || loading}/>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="modal-actions"><button type="button" className="text-button" disabled={busy || loading} onClick={load}>Reload saved</button><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || loading || !baseline.current || !validProjectColor(color)}>{busy || loading ? <LoaderCircle size={14} className="spin"/> : <Check size={14}/>}Save color</button></div>
  </form></Modal>;
}
