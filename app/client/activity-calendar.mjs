export function calendarDays(year) {
  const first = new Date(Date.UTC(year, 0, 1)), last = new Date(Date.UTC(year, 11, 31));
  const start = first.getTime() - first.getUTCDay() * 86400000, count = Math.ceil(((last.getTime() - start) / 86400000 + 1) / 7) * 7;
  return Array.from({ length: count }, (_, index) => { const day = new Date(start + index * 86400000); return { date: day.toISOString().slice(0, 10), inYear: day.getUTCFullYear() === year, month: day.getUTCMonth(), day: day.getUTCDate() }; });
}

export function monthDays(year, month) {
  const days = calendarDays(year);
  const belongs = day => day.inYear && day.month === month;
  const first = days.findIndex(belongs), last = days.findLastIndex(belongs);
  return days.slice(Math.floor(first / 7) * 7, Math.ceil((last + 1) / 7) * 7).map(day => ({ ...day, inMonth: belongs(day) }));
}

export function activityPeriod(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month) - 1, today: `${parts.year}-${parts.month}-${parts.day}` };
}

export const MIN_CALENDAR_MONTH = 2000 * 12;
export const MAX_CALENDAR_MONTH = 2200 * 12 + 11;
export const MAX_RENDERED_MONTHS = 36;
export const monthParts = index => ({ year: Math.floor(index / 12), month: index % 12 });
export const monthKey = index => { const { year, month } = monthParts(index); return `${year}-${String(month + 1).padStart(2, '0')}`; };
export function parseMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const index = Number(value.slice(0, 4)) * 12 + Number(value.slice(5)) - 1;
  return index >= MIN_CALENDAR_MONTH && index <= MAX_CALENDAR_MONTH ? index : null;
}
export function calendarRange(center) {
  const start = Math.max(MIN_CALENDAR_MONTH, Math.min(MAX_CALENDAR_MONTH - 11, center - 3));
  return { start, end: start + 11 };
}
export function extendCalendarRange(range, direction) {
  if (direction < 0) {
    const start = Math.max(MIN_CALENDAR_MONTH, range.start - 6);
    return { start, end: Math.min(range.end, start + MAX_RENDERED_MONTHS - 1) };
  }
  const end = Math.min(MAX_CALENDAR_MONTH, range.end + 6);
  return { start: Math.max(range.start, end - MAX_RENDERED_MONTHS + 1), end };
}
export function calendarYears(range) {
  return Array.from({ length: Math.floor(range.end / 12) - Math.floor(range.start / 12) + 1 }, (_, index) => Math.floor(range.start / 12) + index);
}
export function shiftCalendarDate(date, days) {
  const at = new Date(date + 'T12:00:00Z'); at.setUTCDate(at.getUTCDate() + days);
  const value = at.toISOString().slice(0, 10), index = parseMonth(value.slice(0, 7));
  return index === null ? null : value;
}
