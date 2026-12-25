import React, { useEffect, useState } from 'react';
import { ArrowUpRight, CalendarDays, LoaderCircle, RefreshCw } from 'lucide-react';
import { conferenceEntries, conferenceYears, conferenceWindow, conferenceStatusLabels } from '../conferences.mjs';

export function ConferenceDeadlines({ api, onLocate }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [year, setYear] = useState(''), [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false, sequence = 0;
    const load = async () => {
      const request = ++sequence;
      try { const next = await api('/api/calendar/conferences'); if (!disposed && request === sequence) { setData(next); setError(''); } }
      catch (error) { if (!disposed && request === sequence) setError(error.message); }
    };
    const refresh = () => { if (!document.hidden) load(); };
    load(); const timer = setInterval(refresh, 60000); window.addEventListener('focus', refresh);
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [api, revision]);
  const entries = conferenceEntries(data?.entries || [], year), years = conferenceYears(data?.entries || []);
  return <section className="conference-deadlines" aria-label="Conference submission deadlines">
    <header className="conference-heading"><div><h2><CalendarDays size={15}/>Conference deadlines</h2><p>{data ? `${data.entries.length} editions · ${data.entries.reduce((sum, entry) => sum + entry.milestones.length, 0)} submission stages` : 'From your conference PDF'}</p></div><button type="button" className="module-icon-button" aria-label="Refresh conference deadlines" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14}/></button></header>
    {data && <div className="conference-filter"><span>By submission month</span><label>Year<select aria-label="Filter conference deadlines by submission year" value={year} onChange={event => setYear(event.target.value)}><option value="">All years</option>{years.map(value => <option key={value} value={value}>{value}</option>)}</select></label></div>}
    {error && <p className="conference-error" role="alert">{data ? 'Saved list · refresh unavailable. ' : ''}{error}</p>}
    {!data && !error ? <div className="module-empty" role="status"><LoaderCircle size={18} className="spin"/><p>Loading deadlines…</p></div> : data && <>
      <div className="conference-list" tabIndex={0} role="region" aria-label="Conference deadline list">{entries.length ? <ol>{entries.map(entry => <li key={entry.id}>
        <a className="conference-title" href={entry.source_url} target="_blank" rel="noopener noreferrer" title="Open the source linked in the PDF">{entry.title}<ArrowUpRight size={12}/></a>
        {entry.milestones.map((milestone, index) => <div className="conference-stage" key={index}><div className="conference-stage-top"><span className={`conference-status status-${milestone.status}`}>{conferenceStatusLabels[milestone.status]}</span><small>{milestone.label}</small></div><button type="button" className="conference-time" onClick={() => onLocate(milestone)} title={milestone.date ? `Show ${milestone.date} in calendar` : `Show ${conferenceWindow(milestone).start} in calendar; this is an approximate window`}>{milestone.date ? <time dateTime={milestone.date}>{milestone.time_label}</time> : <span>{milestone.time_label}</span>}<CalendarDays size={12}/></button></div>)}
        {entry.notes && <p className="conference-entry-note">{entry.notes}</p>}
      </li>)}</ol> : <p className="conference-entry-note">No submissions listed for this year.</p>}</div>
      {data.source_file && <footer><p>Imported PDF · source checked {data.source_checked}</p><details><summary>Source notes</summary>{data.notes.map((note, index) => <p key={index}>{note}</p>)}</details></footer>}
    </>}
  </section>;
}
