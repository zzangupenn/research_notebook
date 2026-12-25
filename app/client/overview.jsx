import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Clock3, CloudSun, Sun, Moon, Cloud, CloudRain, CloudSnow, CloudLightning, MapPin, CalendarDays, Gauge, Layers3, ArrowUp, ArrowDown, RefreshCw, LoaderCircle, LocateFixed, Check, Search, ArrowUpRight, ListTodo, Plus } from 'lucide-react';
import { dashboardModules, normalizeDashboard, validateDashboard, roundedLocation, locationTimeZone } from '../dashboard.mjs';
import { monthDays, activityPeriod } from './activity-calendar.mjs';
import { TodoList } from './todos.jsx';
import { ActivityDetails } from './activity-details.jsx';
import { entryCategoryTotals } from '../entry-categories.mjs';
import { usagePace } from '../codex-usage.mjs';

function useRemote(api, url, interval, cache) {
  const [data, setData] = useState(() => url && cache?.has(url) ? { url, value: cache.get(url) } : null);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    setError('');
    if (!url) { setLoading(false); return; }
    const load = async () => {
      setLoading(true);
      try {
        const value = await api(url);
        if (!disposed) { cache?.set(url, value); setData({ url, value }); setError(''); }
      } catch (failure) {
        if (!disposed) {
          if (cache && [401, 403].includes(failure.status)) { cache.delete(url); setData(null); }
          setError(failure.message);
        }
      } finally { if (!disposed) setLoading(false); }
    };
    load();
    const timer = setInterval(load, interval);
    return () => { disposed = true; clearInterval(timer); };
  }, [api, url, interval, revision, cache]);
  const reload = useCallback(() => setRevision(number => number + 1), []);
  return { value: data?.url === url ? data.value : null, error, loading, reload };
}
const moduleIcons = { info: CloudSun, activity: CalendarDays, todos: ListTodo, totals: Layers3 };
const shortDate = date => new Date(date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function ModuleCard({ id, children, controls }) {
  const definition = dashboardModules.find(module => module.id === id), Icon = moduleIcons[id];
  return <section className={`overview-module module-${id}`} aria-label={definition.title}><header className="module-heading"><h2><Icon size={15}/>{definition.title}</h2>{controls}</header><div className="module-content">{children}</div></section>;
}
function Refresh({ loading, onClick, label }) { return <button type="button" className="module-icon-button" aria-label={label} title={label} disabled={loading} onClick={onClick}><RefreshCw size={13} className={loading ? 'spin' : ''}/></button>; }

function ClockReading({ config, timezone }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(timer); }, []);
  if (!timezone) return <div className="clock-reading clock-unavailable"><Clock3 size={20}/><span>Local time awaits location</span></div>;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: config.hour12 ? 'h12' : 'h23' }).formatToParts(now);
  return <div className="clock-reading" aria-label={`Time in ${timezone.replaceAll('_', ' ')}`}><time className="dashboard-clock" dateTime={now.toISOString()} data-timezone={timezone}>{parts.map((part, index) => <span className={part.type === 'second' || (part.type === 'literal' && index > 3) ? 'clock-seconds' : part.type === 'dayPeriod' ? 'clock-period' : ''} key={index}>{part.value}</span>)}</time><p className="module-date">{new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(now)}</p><small className="module-footnote">{timezone.replaceAll('_', ' ')}</small></div>;
}
function weatherCondition(code, day) {
  if (code === 0) return { label: 'Clear', Icon: day ? Sun : Moon };
  if (code <= 3) return { label: code < 3 ? 'Partly cloudy' : 'Overcast', Icon: code < 3 ? CloudSun : Cloud };
  if (code <= 48) return { label: 'Fog', Icon: Cloud };
  if (code >= 95) return { label: 'Thunderstorms', Icon: CloudLightning };
  if ([71, 73, 75, 77, 85, 86].includes(code)) return { label: 'Snow', Icon: CloudSnow };
  return { label: 'Rain', Icon: CloudRain };
}
function LocalReading({ config, api, onConfigure, canManage }) {
  const [position, setPosition] = useState(null), [locating, setLocating] = useState(false), [locationError, setLocationError] = useState('');
  const locate = useCallback(() => {
    if (!navigator.geolocation) { setLocationError('Location is unavailable in this browser. Choose a city instead.'); return; }
    setLocating(true); setLocationError('');
    navigator.geolocation.getCurrentPosition(result => { setPosition(roundedLocation(result.coords.latitude, result.coords.longitude)); setLocating(false); }, error => { setLocating(false); setLocationError(error.code === 1 ? 'Location permission was declined. You can choose a city instead.' : 'Your location could not be found. Try again or choose a city.'); }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 });
  }, []);
  useEffect(() => {
    setPosition(null); setLocationError('');
    if (config.weather.mode !== 'browser') return;
    let disposed = false;
    navigator.permissions?.query({ name: 'geolocation' }).then(permission => { if (!disposed && permission.state === 'granted') locate(); }).catch(() => {});
    return () => { disposed = true; };
  }, [config.weather.mode, locate]);
  const location = config.weather.mode === 'city' ? config.weather.city : position;
  const url = location ? '/api/dashboard/weather?' + new URLSearchParams({ latitude: location.latitude, longitude: location.longitude, unit: config.weather.unit }) : null;
  const { value, error, loading, reload } = useRemote(api, url, 15 * 60000);
  const condition = value ? weatherCondition(value.code, value.isDay) : null, unit = config.weather.unit === 'fahrenheit' ? '°F' : '°C';
  const timezone = locationTimeZone(config, value), locationLabel = config.weather.mode === 'city' ? location?.label || 'Choose a city' : position ? 'Near you' : 'Your location';
  return <section className="info-local" aria-label="Time and local weather"><div className="info-location-heading"><span className="weather-location" title={locationLabel}><MapPin size={11}/><span>{locationLabel}</span></span><div>{canManage && <button className="module-text-button" onClick={() => onConfigure(true)} aria-label="Change time and weather location">Change</button>}<Refresh loading={loading} onClick={reload} label="Refresh weather"/></div></div>
    <div className="info-local-readings"><ClockReading config={config} timezone={timezone}/>{value ? <div className="info-weather"><div className="weather-reading"><condition.Icon size={24} strokeWidth={1.3}/><strong>{Math.round(value.temperature)}<span>{unit}</span></strong></div><p className="module-date">{condition.label}</p>{Number.isFinite(value.high) && Number.isFinite(value.low) && <small className="module-footnote">H {Math.round(value.high)}° · L {Math.round(value.low)}°</small>}</div> : <div className="module-empty">{loading || locating ? <LoaderCircle size={18} className="spin"/> : <CloudSun size={22}/>}<p>{error || locationError || (loading ? 'Getting weather…' : 'Choose your location.')}</p></div>}</div>
    {config.weather.mode === 'browser' && <div className="module-weather-actions"><button className="module-text-button" disabled={locating} onClick={locate}>{locating ? <LoaderCircle size={12} className="spin"/> : <LocateFixed size={12}/>}Use my location</button><span>For time & weather</span></div>}
    <small className="module-source"><a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Open-Meteo<ArrowUpRight size={10}/></a>{value && <span className={value.stale || error ? 'module-stale' : ''}>{value.stale || error ? 'Saved forecast · refresh unavailable' : `Updated ${value.asOf.split('T')[1]}`}</span>}</small>
  </section>;
}
export const CodexUsageReading = forwardRef(function CodexUsageReading({ api, cache, showRefresh = true, compact = false }, ref) {
  const { value, error, loading, reload } = useRemote(api, '/api/dashboard/codex-usage', 60000, cache);
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false), [feedback, setFeedback] = useState(null), refreshJob = useRef(null);
  const refresh = useCallback(() => {
    if (refreshJob.current) return refreshJob.current;
    setRefreshing(true); setFeedback(null);
    refreshJob.current = api('/api/dashboard/codex-usage/refresh', { method: 'POST', body: '{}' }).then(result => {
      setNow(Date.now()); reload();
      setFeedback({ failed: !result.refreshed, text: result.refreshed ? 'Fresh reading received.' : 'Refresh unavailable. Saved reading retained.' });
    }).catch(() => setFeedback({ failed: true, text: 'Refresh unavailable. Saved reading retained.' })).finally(() => { refreshJob.current = null; setRefreshing(false); });
    return refreshJob.current;
  }, [api, reload]);
  useImperativeHandle(ref, () => ({ refresh }), [refresh]);
  useEffect(() => { if (!feedback) return; const timer = setTimeout(() => setFeedback(null), 30000); return () => clearTimeout(timer); }, [feedback]);
  useEffect(() => {
    const update = () => setNow(Date.now()), focus = () => { update(); reload(); };
    const timer = setInterval(update, 60000); window.addEventListener('focus', focus);
    return () => { clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [reload]);
  const usage = usagePace(value?.sample, now), stale = usage.stale || !!error;
  const percent = value => `${Math.round(value)}%`;
  const hours = usage.available ? Math.ceil(usage.secondsRemaining / 3600) : 0;
  const daysLeft = `${Math.floor(hours / 24)}d ${hours % 24}h left`;
  const difference = Math.round(usage.paceDifference || 0);
  if (compact) return <section className="codex-compact" aria-label="Weekly Codex usage" title={[
    'Weekly Codex allowance',
    usage.available ? `${percent(usage.remainingPercent)} remaining · expected ${percent(usage.expectedRemainingPercent)} · ${daysLeft}${stale ? ' · saved reading' : ''}` : 'Usage unavailable',
    refreshing ? 'Checking current usage…' : feedback?.text,
  ].filter(Boolean).join(' — ')}>
    <span className="codex-compact-label">Codex</span>
    <div className="codex-gauge-wrap"><div className={`codex-gauge ${stale ? 'stale' : ''}`} role="meter" aria-label="Weekly Codex allowance remaining" aria-valuemin={0} aria-valuemax={100} aria-valuenow={usage.available ? usage.remainingPercent : undefined} aria-valuetext={usage.available ? `${percent(usage.remainingPercent)} remaining. Expected ${percent(usage.expectedRemainingPercent)} at an even weekly pace.${stale ? ' Saved reading.' : ''}` : 'Usage unavailable'}>
      {usage.available && <><div className="codex-gauge-fill" style={{ width: usage.remainingPercent + '%' }}/><i className="codex-pace-marker" style={{ left: usage.expectedRemainingPercent + '%' }} aria-hidden="true"/></>}
    </div></div><div className="codex-compact-reading"><strong>{usage.available ? percent(usage.remainingPercent) : '—'}</strong>
      {usage.available && <small className={`codex-compact-pace ${stale ? '' : difference < 0 ? 'below' : difference > 0 ? 'above' : ''}`} title={stale ? 'The latest usage reading is stale.' : difference === 0 ? 'On pace' : `${Math.abs(difference)} percentage points ${difference > 0 ? 'above' : 'below'} pace`}>{stale ? 'Saved reading' : difference === 0 ? 'On pace' : `${Math.abs(difference)} pp ${difference > 0 ? '↑' : '↓'}`}</small>}
    </div>
    <span className="codex-compact-reset">{usage.available ? `Reset in ${daysLeft.replace(' left', '')}` : 'Reset unavailable'}</span>
    <span className="codex-compact-feedback" role="status">{refreshing ? 'Checking current usage…' : feedback?.text}</span>
  </section>;
  return <section className="info-codex" aria-label="Weekly Codex usage"><header className="info-section-heading"><h3><Gauge size={12}/>Codex · weekly</h3>{showRefresh && <Refresh loading={loading || refreshing} onClick={refresh} label="Refresh Codex usage"/>}</header>
    {(refreshing || feedback) && <small className={`module-source ${feedback?.failed ? 'module-stale' : ''}`} role="status">{refreshing ? 'Checking current usage…' : feedback.text}</small>}
    {usage.available ? <>
      <div className="codex-remaining"><div><strong>{percent(usage.remainingPercent)}</strong><span>remaining</span></div><span>{daysLeft}</span></div>
      <div className="codex-gauge-wrap"><div className={`codex-gauge ${stale ? 'stale' : ''}`} role="meter" aria-label="Weekly Codex allowance remaining" aria-valuemin={0} aria-valuemax={100} aria-valuenow={usage.remainingPercent} aria-valuetext={`${percent(usage.remainingPercent)} remaining. Expected ${percent(usage.expectedRemainingPercent)} at an even weekly pace.${stale ? ' Saved data; refresh unavailable.' : ''}`}><div className="codex-gauge-fill" style={{ width: usage.remainingPercent + '%' }}/><i className="codex-pace-marker" style={{ left: usage.expectedRemainingPercent + '%' }} title={`Expected remaining: ${percent(usage.expectedRemainingPercent)}`} aria-hidden="true"/></div></div>
      <div className="codex-pace-summary"><span><i aria-hidden="true"/>Expected {percent(usage.expectedRemainingPercent)}</span><span className={stale ? 'module-stale' : difference < -2 ? 'codex-fast' : 'codex-on-pace'}>{stale ? 'Saved reading' : Math.abs(difference) <= 2 ? 'On pace' : `${Math.abs(difference)} pp ${difference > 0 ? 'above' : 'below'} pace`}</span></div>
      <p className="codex-pace-help">Marker follows the time left in your week.</p>
      <div className="codex-detail"><span>{percent(usage.usedPercent)} used</span><time dateTime={new Date(usage.resetsAt * 1000).toISOString()} title={new Date(usage.resetsAt * 1000).toLocaleString('en-US', { timeZoneName: 'short' })}>Resets {new Date(usage.resetsAt * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</time></div>
      <small className={`module-source ${stale ? 'module-stale' : ''}`} title={`Last successful reading: ${new Date(usage.fetchedAt).toLocaleString()}`}>{stale ? 'Refresh unavailable · saved ' : 'Updated '}{new Date(usage.fetchedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })} · every 5 min</small>
    </> : <div className="module-empty codex-unavailable"><Gauge size={20}/><p>{usage.expired ? 'Weekly reset reached. Waiting for a fresh reading.' : loading && !value ? 'Loading Codex usage…' : 'Codex usage is unavailable. Waiting for a fresh reading.'}</p></div>}
  </section>;
});
function InfoModule(props) {
  return <ModuleCard id="info"><LocalReading {...props}/>{props.canManage && <CodexUsageReading api={props.api}/>}</ModuleCard>;
}
function ActivityModule({ api, Modal, canWrite, onEditTodo }) {
  const [now, setNow] = useState(() => new Date()), [selected, setSelected] = useState(null), [detailDate, setDetailDate] = useState(null), calendar = useRef();
  useEffect(() => {
    const update = () => setNow(new Date()), timer = setInterval(update, 60000);
    window.addEventListener('focus', update);
    return () => { clearInterval(timer); window.removeEventListener('focus', update); };
  }, []);
  const { year, month, today } = activityPeriod(now);
  useEffect(() => { setSelected(null); setDetailDate(null); }, [year, month]);
  const { value, error, loading, reload } = useRemote(api, `/api/dashboard/activity?year=${year}&journal=1`, 60000);
  useEffect(() => { window.addEventListener('notebook-activity-changed', reload); return () => window.removeEventListener('notebook-activity-changed', reload); }, [reload]);
  const days = monthDays(year, month), dates = new Set(days.filter(day => day.inMonth).map(day => day.date));
  const activity = new Map((value?.days || []).filter(day => dates.has(day.date)).map(day => [day.date, day]));
  const dueCounts = new Map((value?.dueDays || []).filter(day => dates.has(day.date)).map(day => [day.date, day.count]));
  const total = [...activity.values()].reduce((sum, day) => sum + day.count, 0);
  const activeDays = [...activity.values()].filter(day => day.count > 0).length;
  const selectedActivity = activity.get(selected);
  const monthLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', year: 'numeric' }).format(now);
  return <><ModuleCard id="activity" controls={<span className="activity-period">{monthLabel}</span>}>
    <div className="activity-summary"><strong>{value ? total : '—'}</strong><span>updates · {value ? activeDays : '—'} active {activeDays === 1 ? 'day' : 'days'}</span>{loading && <LoaderCircle size={12} className="spin"/>}</div>
    <div className="activity-calendar" ref={calendar} role="group" aria-label={`${monthLabel} daily activity. Use arrow keys to move between days.`}>
      <div className="activity-weekdays">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}</div>
      <div className="activity-days">{days.map((day, index) => {
        const { count = 0, journalCount = 0, todoCount = 0 } = activity.get(day.date) || {};
        const due = dueCounts.get(day.date) || 0;
        const label = `${shortDate(day.date)}: ${count} updates, ${journalCount} journal ${journalCount === 1 ? 'entry' : 'entries'}, ${todoCount} completed tasks, ${due} open to-dos due`;
        return day.inMonth ? <button key={day.date} type="button" data-date={day.date} tabIndex={day.date === (selected || today) ? 0 : -1}
          onKeyDown={event => {
            const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
            if (!offset) return;
            event.preventDefault(); const next = days[index + offset];
            if (!next?.inMonth) return;
            setSelected(next.date); requestAnimationFrame(() => calendar.current?.querySelector(`[data-date="${next.date}"]`)?.focus());
          }}
          className={`activity-day level-${Math.min(4, count)} due-level-${Math.min(4, due)} ${due ? 'has-due' : ''} ${day.date > today && !due ? 'future' : ''} ${day.date === today ? 'today' : ''} ${selected === day.date ? 'selected' : ''}`}
          aria-label={label} aria-current={day.date === today ? 'date' : undefined} aria-pressed={selected === day.date} aria-haspopup="dialog"
          title={label} onClick={() => { setSelected(day.date); setDetailDate(day.date); }}><span>{day.day}</span><i className="activity-due-band" aria-hidden="true"/></button> : <span key={day.date} aria-hidden="true"/>;
      })}</div>
    </div>
    <div className="activity-footer"><span>{error || (selected && dates.has(selected) ? `${shortDate(selected)} · ${selectedActivity?.count || 0} updates · ${selectedActivity?.todoCount || 0} tasks completed · ${dueCounts.get(selected) || 0} open to-dos due` : 'By day & deadline · America/New York')}</span><div className="activity-legends">{[['updates', 'Updates'], ['due', 'Open to-dos due']].map(([kind, label]) => <div className={`activity-legend legend-${kind}`} key={kind} aria-label={`${label}: 0, 1, 2, 3, 4 or more`}><span>{label}</span>{[0, 1, 2, 3, 4].map(level => <i className={`activity-day level-${level} due-level-${level}`} key={level} aria-hidden="true" title={`${level}${level === 4 ? '+' : ''} ${label.toLowerCase()}`}/>)}<span>4+</span></div>)}</div></div>
  </ModuleCard>{detailDate && <Modal title={shortDate(detailDate)} eyebrow="DAILY UPDATES" className="activity-details-dialog" wide onClose={() => setDetailDate(null)}><ActivityDetails key={detailDate} date={detailDate} api={api} includeJournal canWrite={canWrite} onAddTodo={date => { setDetailDate(null); onEditTodo({ deadline: date }); }} onNavigate={() => setDetailDate(null)}/></Modal>}</>;
}
export function OverviewModules({ site, notes, taskProjects, api, post, canManage, canWrite, notify, onConfigure, onEditTodo, Modal }) {
  const config = normalizeDashboard(site.dashboard);
  return <div className="overview-modules" aria-label="Overview modules">{config.modules.length ? config.modules.map(id =>
    id === 'info' ? <InfoModule key={id} config={config} api={api} onConfigure={onConfigure} canManage={canManage}/> :
    id === 'activity' ? <ActivityModule key={id} api={api} Modal={Modal} canWrite={canWrite} onEditTodo={onEditTodo}/> :
    id === 'todos' ? <ModuleCard id="todos" key={id} controls={canWrite && <button type="button" className="module-icon-button" aria-label="Add a to-do" onClick={() => onEditTodo({ project: 'general' })}><Plus size={14}/></button>}><TodoList compact api={api} post={post} projects={taskProjects} canWrite={canWrite} notify={notify} onEdit={onEditTodo}/></ModuleCard> :
    <ModuleCard id="totals" key={id}><div className="notebook-total-values">{entryCategoryTotals(notes).map(category => <div key={category.id}><strong>{category.count}</strong><span>{category.label}</span></div>)}</div></ModuleCard>
  ) : <div className="modules-empty"><p>Your overview is clear.</p>{canManage && <button className="button secondary" onClick={() => onConfigure(false)}>Choose modules</button>}</div>}</div>;
}

export function ModulePicker({ site, weatherFirst, Modal, api, post, onClose, onSaved }) {
  const initial = normalizeDashboard(site.dashboard), baseline = useRef(site.dashboardHash);
  const [draft, setDraft] = useState(() => weatherFirst ? { ...initial, weather: { ...initial.weather, mode: 'city' } } : initial), [query, setQuery] = useState(initial.weather.city?.label || ''), [locations, setLocations] = useState([]), [busy, setBusy] = useState(false), [searching, setSearching] = useState(false), [error, setError] = useState('');
  const updateWeather = patch => setDraft(previous => ({ ...previous, weather: { ...previous.weather, ...patch } }));
  const order = [...draft.modules, ...dashboardModules.map(module => module.id).filter(id => !draft.modules.includes(id))];
  return <Modal title="Choose overview modules" onClose={onClose} busy={busy} wide><form className="module-picker" onSubmit={async event => { event.preventDefault(); setBusy(true); setError(''); try { const dashboard = validateDashboard(draft); const saved = await post('/api/site/dashboard', { expectedHash: baseline.current, dashboard }); onSaved(saved); onClose(); } catch (error) { setError(error.message); } finally { setBusy(false); } }}>
    <div className="module-picker-layout"><section><h3>Display</h3><div className="module-options">{order.map(id => { const definition = dashboardModules.find(module => module.id === id), Icon = moduleIcons[id], index = draft.modules.indexOf(id); const move = offset => { const modules = [...draft.modules]; [modules[index], modules[index + offset]] = [modules[index + offset], modules[index]]; setDraft(previous => ({ ...previous, modules })); }; return <div className="module-option" key={id}><label><input type="checkbox" checked={index >= 0} onChange={event => setDraft(previous => ({ ...previous, modules: event.target.checked ? [...previous.modules, id] : previous.modules.filter(module => module !== id) }))}/><Icon size={17}/><span><strong>{definition.title}</strong><small>{definition.description}</small></span></label><div><button type="button" aria-label={`Move ${definition.title} earlier`} disabled={index <= 0} onClick={() => move(-1)}><ArrowUp size={14}/></button><button type="button" aria-label={`Move ${definition.title} later`} disabled={index < 0 || index === draft.modules.length - 1} onClick={() => move(1)}><ArrowDown size={14}/></button></div></div>; })}</div></section>
    <section className="module-preferences"><h3>Time & weather</h3><p className="module-field-help">The clock follows the weather location’s time zone automatically.</p><label>Time format<select value={draft.hour12 ? '12' : '24'} onChange={event => setDraft(previous => ({ ...previous, hour12: event.target.value === '12' }))}><option value="24">24-hour</option><option value="12">12-hour</option></select></label>
    <label>Time & weather location<select value={draft.weather.mode} onChange={event => updateWeather({ mode: event.target.value })}><option value="browser">Use browser location</option><option value="city">Choose a city</option></select></label>{draft.weather.mode === 'browser' ? <p className="module-field-help">Use “Use my location” in Info for both time and weather. Your browser asks permission. Only approximate coordinates go to Open-Meteo.</p> : <><label>City<div className="city-search"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="City or postal code"/><button type="button" className="button secondary" disabled={searching || query.trim().length < 2} onClick={async () => { setSearching(true); setError(''); try { const data = await api('/api/dashboard/locations?q=' + encodeURIComponent(query)); setLocations(data.locations); if (!data.locations.length) setError('No cities found. Try a longer name or include a country.'); } catch (error) { setError(error.message); } finally { setSearching(false); } }}>{searching ? <LoaderCircle size={14} className="spin"/> : <Search size={14}/>}Find</button></div></label><div className="city-results">{locations.map(location => <button type="button" key={location.label} className={draft.weather.city?.label === location.label ? 'selected' : ''} onClick={() => { updateWeather({ city: location }); setQuery(location.label); setLocations([]); }}><MapPin size={13}/>{location.label}</button>)}</div>{draft.weather.city && <p className="module-field-help">Selected: {draft.weather.city.label}</p>}</>}<label>Temperature<select value={draft.weather.unit} onChange={event => updateWeather({ unit: event.target.value })}><option value="celsius">Celsius · °C</option><option value="fahrenheit">Fahrenheit · °F</option></select></label>
    <h3>Weekly Codex usage</h3><p className="module-field-help">Your account allowance refreshes every five minutes. The marker shows expected remaining allowance at an even pace through the week. Usage is visible to the notebook owner.</p></section></div>
    {error && <p className="error-text module-picker-error" role="alert">{error}</p>}<div className="modal-actions"><button type="button" className="text-button" disabled={busy} onClick={async () => { try { const saved = await api('/api/site'); baseline.current = saved.dashboardHash; const config = normalizeDashboard(saved.dashboard); setDraft(config); setQuery(config.weather.city?.label || ''); setError('Saved choices reloaded.'); } catch (error) { setError(error.message); } }}>Reload saved</button><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" type="submit" disabled={busy}>{busy ? <LoaderCircle size={14} className="spin"/> : <Check size={14}/>}Save dashboard</button></div>
  </form></Modal>;
}
