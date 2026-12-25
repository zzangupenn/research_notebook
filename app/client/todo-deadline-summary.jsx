import React from 'react';
import { todoDeadlineStats } from '../todos.mjs';

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const percent = value => value === null ? '—' : number.format(value) + '%';

function DeadlinePie({ stats }) {
  const fraction = stats.measured ? stats.overdue / stats.measured : 0;
  const angle = fraction * Math.PI * 2, x = 60 + 50 * Math.sin(angle), y = 60 - 50 * Math.cos(angle);
  const description = stats.measured ? `${percent(stats.overduePercent)} overdue (${stats.overdue} ${stats.overdue === 1 ? 'task' : 'tasks'}); ${percent(stats.onTimePercent)} before or on deadline (${stats.onTime} ${stats.onTime === 1 ? 'task' : 'tasks'}).` : 'No tasks with enough deadline information in this view.';
  return <svg className="todo-deadline-pie" viewBox="0 0 120 120" role="img" aria-label={`Deadline pie chart. ${description}`}>
    <circle cx="60" cy="60" r="50" className={stats.measured ? 'deadline-pie-ontime' : 'deadline-pie-empty'}/>
    {fraction >= 1 ? <circle cx="60" cy="60" r="50" className="deadline-pie-overdue"/> : fraction > 0 ? <path d={`M 60 60 L 60 10 A 50 50 0 ${fraction > .5 ? 1 : 0} 1 ${x} ${y} Z`} className="deadline-pie-overdue"/> : null}
    {!stats.measured && <text x="60" y="65" textAnchor="middle">—</text>}
  </svg>;
}

export function TodoDeadlineSummary({ items, today, status }) {
  const stats = todoDeadlineStats(items, today), completed = status === 'completed';
  const date = new Date(today + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const scope = status === 'open' ? 'Unfinished tasks' : completed ? 'Completed tasks' : 'All tasks';
  return <section className="todo-deadline-summary" aria-label="To-do deadline summary">
    <header><h2>Deadline summary</h2><span>{scope} · {date}</span></header>
    <div className="todo-deadline-summary-body"><DeadlinePie stats={stats}/><dl className="todo-deadline-metrics">
      <div className="deadline-overdue"><dt><i aria-hidden="true"/>{completed ? 'Finished overdue' : 'Overdue'}</dt><dd>{percent(stats.overduePercent)}</dd><small>{stats.overdue} of {stats.measured} tasks</small></div>
      <div className="deadline-ontime"><dt><i aria-hidden="true"/>Before / on deadline</dt><dd>{percent(stats.onTimePercent)}</dd><small>{stats.onTime} of {stats.measured} tasks</small></div>
      <div><dt>Average overdue</dt><dd>{stats.averageOverdueDays === null ? '—' : number.format(stats.averageOverdueDays)}<span> {stats.averageOverdueDays === 1 ? 'day' : 'days'}</span></dd><small>Across overdue tasks only</small></div>
    </dl></div>
    <p>{completed ? 'Uses saved completion dates. Finishing on the deadline counts as on time.' : status === 'all' ? 'Unfinished tasks use today; completed tasks use their completion date. Due today counts as on time.' : 'Due today counts as on time. Overdue days are measured as of today.'} <span>America/New York.</span></p>
    {!stats.total && <p className="deadline-summary-empty">No tasks in this view yet.</p>}
    {stats.unknown > 0 && <p className="deadline-summary-empty">{stats.unknown} {stats.unknown === 1 ? 'task excluded' : 'tasks excluded'}: missing a valid deadline or completion date.</p>}
  </section>;
}
