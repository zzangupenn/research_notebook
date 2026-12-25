import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronUp, ChevronDown, RefreshCw } from 'lucide-react';
import { activityPeriod, monthDays, monthParts, monthKey, parseMonth, calendarRange, extendCalendarRange, calendarYears, shiftCalendarDate, MIN_CALENDAR_MONTH, MAX_CALENDAR_MONTH } from './activity-calendar.mjs';
import { ActivityDetails } from './activity-details.jsx';
import { ConferenceDeadlines } from './conference-deadlines.jsx';
import { captureCalendarAnchor, restoreCalendarAnchor, reachCalendarTarget, conferenceMonthOffset } from './calendar-scroll.mjs';

const dateLabel = date => new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const monthLabel = index => new Date(monthKey(index) + '-01T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });

function useCalendarData(api, years) {
  const [state, setState] = useState({ data: {}, errors: {}, loading: false }), [revision, setRevision] = useState(0);
  const key = years.join(',');
  useEffect(() => {
    let disposed = false, sequence = 0;
    const activeYears = key.split(',').map(Number);
    const load = async () => {
      const request = ++sequence; setState(previous => ({ ...previous, loading: true }));
      const results = await Promise.allSettled(activeYears.map(year => api('/api/dashboard/activity?year=' + year + '&journal=1')));
      if (disposed || request !== sequence) return;
      setState(previous => {
        const data = {}, errors = {};
        results.forEach((result, index) => {
          const year = activeYears[index];
          if (result.status === 'fulfilled') data[year] = result.value;
          else { if (previous.data[year]) data[year] = previous.data[year]; errors[year] = result.reason?.message || 'Activity counts unavailable.'; }
        });
        return { data, errors, loading: false };
      });
    };
    const refresh = () => { if (!document.hidden) load(); };
    load(); const timer = setInterval(refresh, 60000);
    for (const event of ['focus', 'notebook-activity-changed', 'notebook-todos-changed']) window.addEventListener(event, refresh);
    return () => { disposed = true; clearInterval(timer); for (const event of ['focus', 'notebook-activity-changed', 'notebook-todos-changed']) window.removeEventListener(event, refresh); };
  }, [api, key, revision]);
  return { ...state, reload: () => setRevision(value => value + 1) };
}

function CalendarMonth({ index, data, error, today, selected, onSelect, onOpen, onMove }) {
  const { year, month } = monthParts(index), days = monthDays(year, month);
  const counts = new Map((data?.days || []).map(day => [day.date, day]));
  const dueCounts = new Map((data?.dueDays || []).map(day => [day.date, day.count]));
  const total = days.reduce((sum, day) => sum + (day.inMonth ? counts.get(day.date)?.count || 0 : 0), 0);
  const focusDate = selected?.startsWith(monthKey(index)) ? selected : today.startsWith(monthKey(index)) ? today : monthKey(index) + '-01';
  return <section className="calendar-month" data-month-index={index} aria-label={monthLabel(index)}>
    <header><h2>{monthLabel(index)}</h2><span>{data ? total : '—'} updates</span></header>
    <div className="activity-calendar" role="group" aria-label={`${monthLabel(index)} daily activity. Arrow keys move between dates; Enter opens activity.`}>
      <div className="activity-weekdays">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}</div>
      <div className="activity-days">{days.map(day => {
        if (!day.inMonth) return <span key={day.date} aria-hidden="true"/>;
        const activity = counts.get(day.date), count = activity?.count || 0, completed = activity?.todoCount || 0;
        const journals = activity?.journalCount || 0, due = dueCounts.get(day.date) || 0;
        const label = data ? `${dateLabel(day.date)}: ${count} updates, ${journals} journal ${journals === 1 ? 'entry' : 'entries'}, ${completed} completed tasks, ${due} open to-dos due${error ? '. Saved counts; refresh unavailable' : ''}` : `${dateLabel(day.date)}: activity counts ${error ? 'unavailable' : 'loading'}`;
        return <button type="button" key={day.date} data-date={day.date} tabIndex={day.date === focusDate ? 0 : -1} aria-label={label} title={label} aria-current={day.date === today ? 'date' : undefined} aria-pressed={day.date === selected} aria-haspopup="dialog"
          className={`activity-day level-${Math.min(4, count)} due-level-${Math.min(4, due)} ${due ? 'has-due' : ''} ${day.date > today && !due ? 'future' : ''} ${day.date === today ? 'today' : ''} ${day.date === selected ? 'selected' : ''}`}
          onClick={() => { onSelect(day.date); onOpen(day.date); }} onKeyDown={event => {
            const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
            if (!offset) return;
            event.preventDefault(); const next = shiftCalendarDate(day.date, offset); if (next) onMove(next);
          }}><span>{day.day}</span><i className="activity-due-band" aria-hidden="true"/></button>;
      })}</div>
    </div>
    <small className={error ? 'module-stale' : 'calendar-month-note'}>{error ? data ? 'Saved counts · refresh unavailable' : 'Counts unavailable · dates can still be opened' : data ? 'Updates & open to-dos by deadline' : 'Loading activity…'}</small>
  </section>;
}

export function CalendarPage({ api, Modal, canWrite, onEditTodo }) {
  const [now, setNow] = useState(() => new Date()), period = activityPeriod(now), currentMonth = period.year * 12 + period.month;
  const [range, setRange] = useState(() => calendarRange(currentMonth + 3)), [selected, setSelected] = useState(null), [detailDate, setDetailDate] = useState(null), [picker, setPicker] = useState(() => monthKey(currentMonth));
  const scroll = useRef(), top = useRef(), bottom = useRef(), toolbar = useRef(), pending = useRef(null), extending = useRef(false);
  const [toolbarHeight, setToolbarHeight] = useState(48), [conferenceOffset, setConferenceOffset] = useState(0);
  const scrollDirection = useRef(0);
  const scrollInset = 57 + toolbarHeight + 12;
  useLayoutEffect(() => {
    const node = toolbar.current, measure = () => setToolbarHeight(node.getBoundingClientRect().height);
    measure();
    if (!('ResizeObserver' in window)) { window.addEventListener('resize', measure); return () => window.removeEventListener('resize', measure); }
    const observer = new ResizeObserver(measure); observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const root = scroll.current, measure = () => setConferenceOffset(conferenceMonthOffset(root, currentMonth));
    measure();
    if (!('ResizeObserver' in window)) { window.addEventListener('resize', measure); return () => window.removeEventListener('resize', measure); }
    const observer = new ResizeObserver(measure); observer.observe(root);
    return () => observer.disconnect();
  }, [range, currentMonth]);
  useEffect(() => {
    let previous = window.scrollY;
    const track = () => { const next = window.scrollY; if (next !== previous) scrollDirection.current = Math.sign(next - previous); previous = next; };
    window.addEventListener('scroll', track, { passive: true });
    return () => window.removeEventListener('scroll', track);
  }, []);
  const years = calendarYears(range), feeds = useCalendarData(api, years);
  useEffect(() => {
    const update = () => setNow(new Date()), timer = setInterval(update, 60000); window.addEventListener('focus', update);
    return () => { clearInterval(timer); window.removeEventListener('focus', update); };
  }, []);
  const extend = useCallback(direction => {
    if (extending.current) return;
    const next = extendCalendarRange(range, direction);
    if (next.start === range.start && next.end === range.end) return;
    pending.current = captureCalendarAnchor(scroll.current, scrollInset);
    extending.current = true; setRange(next);
  }, [range, scrollInset]);
  useLayoutEffect(() => {
    const action = pending.current, root = scroll.current;
    if (!action || !root) { extending.current = false; return; }
    pending.current = null;
    if (action.anchor !== undefined) restoreCalendarAnchor(root, action);
    else reachCalendarTarget(root, action);
    extending.current = false;
  }, [range, selected]);
  useEffect(() => {
    if (!('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(entries => {
      const entry = entries.find(item => item.isIntersecting && (item.target !== top.current || scrollDirection.current < 0));
      if (entry) extend(entry.target === top.current ? -1 : 1);
    }, { root: null, rootMargin: '160px 0px' });
    observer.observe(top.current); observer.observe(bottom.current);
    return () => observer.disconnect();
  }, [extend]);
  const jump = index => { if (index === null) return; pending.current = { month: index }; setPicker(monthKey(index)); setRange(calendarRange(index + 3)); };
  const move = date => {
    const index = parseMonth(date.slice(0, 7)); pending.current = { focus: date }; setSelected(date);
    if (index < range.start || index > range.end) setRange(calendarRange(index));
  };
  const months = Array.from({ length: range.end - range.start + 1 }, (_, index) => range.start + index);
  return <div className="calendar-page-content" style={{ '--calendar-scroll-inset': `${scrollInset}px`, '--conference-offset': `${conferenceOffset}px` }}>
    <div className="calendar-toolbar" ref={toolbar}><p>Scroll the page to browse earlier or later months.</p><div><button type="button" className="button secondary" onClick={() => jump(currentMonth)}><CalendarDays size={14}/>Today</button><form onSubmit={event => { event.preventDefault(); jump(parseMonth(picker)); }}><label htmlFor="calendar-month-picker">Month</label><input id="calendar-month-picker" type="month" min="2000-01" max="2200-12" value={picker} required onChange={event => setPicker(event.target.value)}/><button type="submit" className="button secondary">Go</button></form><button type="button" className="module-icon-button" aria-label="Refresh calendar activity" disabled={feeds.loading} onClick={feeds.reload}><RefreshCw size={14} className={feeds.loading ? 'spin' : ''}/></button></div></div>
    <div className="calendar-layout"><div className="calendar-primary"><div className="calendar-scroll" ref={scroll} role="region" aria-label="Daily updates calendar">
      <div ref={top} className="calendar-edge"><button type="button" disabled={range.start === MIN_CALENDAR_MONTH} onClick={() => extend(-1)}><ChevronUp size={13}/>{range.start === MIN_CALENDAR_MONTH ? 'January 2000 · beginning of calendar' : 'Load earlier months'}</button></div>
      <div className="calendar-months">{months.map(index => <CalendarMonth key={index} index={index} data={feeds.data[monthParts(index).year]} error={feeds.errors[monthParts(index).year]} today={period.today} selected={selected} onSelect={setSelected} onOpen={setDetailDate} onMove={move}/>)}</div>
      <div ref={bottom} className="calendar-edge"><button type="button" disabled={range.end === MAX_CALENDAR_MONTH} onClick={() => extend(1)}><ChevronDown size={13}/>{range.end === MAX_CALENDAR_MONTH ? 'December 2200 · end of calendar' : 'Load later months'}</button></div>
    </div>
    <div className="calendar-page-footer"><span>America/New York · click a date to see its activity</span><div className="activity-legends">{[['updates', 'Updates'], ['due', 'Open to-dos due']].map(([kind, label]) => <div className={`activity-legend legend-${kind}`} key={kind} aria-label={`${label}: 0, 1, 2, 3, 4 or more`}><span>{label}</span>{[0, 1, 2, 3, 4].map(level => <i key={level} className={`activity-day level-${level} due-level-${level}`} aria-hidden="true"/>)}<span>4+</span></div>)}</div></div>
    </div><ConferenceDeadlines api={api} onLocate={milestone => { jump(parseMonth(milestone.date?.slice(0, 7) || milestone.month_start)); setSelected(milestone.date || null); }}/></div>
    {detailDate && <Modal title={dateLabel(detailDate)} eyebrow="DAILY UPDATES" className="activity-details-dialog" wide onClose={() => setDetailDate(null)}><ActivityDetails key={detailDate} date={detailDate} api={api} includeJournal canWrite={canWrite} onAddTodo={date => { setDetailDate(null); onEditTodo({ deadline: date }); }} onNavigate={() => setDetailDate(null)}/></Modal>}
  </div>;
}
