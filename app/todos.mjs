export const activityTimezone = 'America/New_York';
export function validDeadline(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T12:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && value >= '1900-01-01' && value <= '9999-12-31';
}
export const compareTodos = (a, b) => a.deadline.localeCompare(b.deadline) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
export const completionDate = value => new Intl.DateTimeFormat('en-CA', { timeZone: activityTimezone }).format(value);
export function deadlineInDays(days, now = new Date()) {
  if (!Number.isInteger(days) || days < 0) throw new RangeError('Choose a nonnegative number of calendar days.');
  const date = new Date(completionDate(now) + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  const value = date.toISOString().slice(0, 10);
  if (!validDeadline(value)) throw new RangeError('Choose a deadline within the supported date range.');
  return value;
}
export function deadlineThisMonth(now = new Date()) {
  const [year, month] = completionDate(now).split('-').map(Number);
  return new Date(Date.UTC(year, month, 0, 12)).toISOString().slice(0, 10);
}

// Compare date-only calendar days in the notebook zone, not 24-hour periods
// between local midnights (which vary at DST). Completed tasks stop aging on
// their saved completion date; reopening makes today's date apply again.
export function todoDeadlineStats(items, today) {
  if (!validDeadline(today)) throw new RangeError('Choose a valid summary date.');
  let overdue = 0, onTime = 0, overdueDays = 0, unknown = 0;
  for (const todo of items) {
    let reference = today;
    if (todo.completed) {
      const value = todo.completedAt;
      const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && validDeadline(value.slice(0, 10)) ? new Date(value) : value instanceof Date ? value : null;
      reference = at && Number.isFinite(at.getTime()) ? completionDate(at) : null;
    }
    if (!validDeadline(todo.deadline) || !validDeadline(reference)) { unknown++; continue; }
    const days = Math.round((Date.parse(reference + 'T00:00:00Z') - Date.parse(todo.deadline + 'T00:00:00Z')) / 86400000);
    if (days > 0) { overdue++; overdueDays += days; } else onTime++;
  }
  const measured = overdue + onTime;
  return { total: items.length, measured, overdue, onTime, unknown, overduePercent: measured ? overdue / measured * 100 : null, onTimePercent: measured ? onTime / measured * 100 : null, averageOverdueDays: measured ? (overdue ? overdueDays / overdue : 0) : null };
}
