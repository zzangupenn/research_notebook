import { validDeadline } from './todos.mjs';

export const conferenceStatusLabels = { published: 'Published', dated: 'Date in PDF', estimated: 'Estimated', provisional: 'Provisional' };
export const validConferenceMonth = value => typeof value === 'string' && /^(20\d\d|21\d\d|2200)-(0[1-9]|1[0-2])$/.test(value);
export function conferenceWindow(milestone) {
  if (milestone.date) return { start: milestone.date.slice(0, 7), end: milestone.date.slice(0, 7) };
  return { start: milestone.month_start, end: milestone.month_end };
}
export function validateConferences(data) {
  if (!data || typeof data.source_file !== 'string' || !validDeadline(data.source_checked) || !Array.isArray(data.entries) || !Array.isArray(data.notes) || data.notes.some(note => typeof note !== 'string')) throw new Error('Check the conference calendar metadata.');
  const ids = new Set();
  for (const entry of data.entries) {
    if (!/^[a-z0-9-]{1,100}$/.test(entry.id || '') || ids.has(entry.id) || typeof entry.title !== 'string' || !entry.title.trim() || !Array.isArray(entry.milestones) || !entry.milestones.length) throw new Error('Check the conference identity and submission stages.');
    ids.add(entry.id);
    if (typeof entry.source_url !== 'string' || new URL(entry.source_url).protocol !== 'https:') throw new Error('Conference sources must use HTTPS.');
    if (entry.notes !== undefined && typeof entry.notes !== 'string') throw new Error('Conference notes must be text.');
    for (const milestone of entry.milestones) {
      if (!Object.hasOwn(conferenceStatusLabels, milestone.status) || typeof milestone.label !== 'string' || !milestone.label.trim() || typeof milestone.time_label !== 'string' || !milestone.time_label.trim()) throw new Error('Check the submission time and its status.');
      if (milestone.status === 'published' || milestone.status === 'dated') {
        if (!validDeadline(milestone.date) || milestone.month_start !== undefined || milestone.month_end !== undefined || !validConferenceMonth(milestone.date.slice(0, 7))) throw new Error('A dated submission needs one valid date.');
      } else if (milestone.date !== undefined || !validConferenceMonth(milestone.month_start) || !validConferenceMonth(milestone.month_end) || milestone.month_start > milestone.month_end) throw new Error('Keep estimated submissions as month windows, without an invented day.');
    }
  }
  return data;
}
export function conferenceYears(entries) {
  const years = new Set();
  for (const entry of entries) for (const milestone of entry.milestones) {
    const { start, end } = conferenceWindow(milestone);
    for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) years.add(year);
  }
  return [...years].sort((a, b) => a - b);
}
export function conferenceEntries(entries, year = '') {
  return entries.map(entry => ({ ...entry, milestones: entry.milestones.filter(milestone => { const { start, end } = conferenceWindow(milestone); return !year || Number(year) >= Number(start.slice(0, 4)) && Number(year) <= Number(end.slice(0, 4)); }) })).filter(entry => entry.milestones.length)
    .map((entry, index) => ({ entry, index })).sort((a, b) => {
      const first = entry => [...entry.milestones].sort((x, y) => conferenceWindow(x).start.localeCompare(conferenceWindow(y).start) || (x.date && y.date ? x.date.localeCompare(y.date) : 0))[0];
      const left = first(a.entry), right = first(b.entry);
      // Within an approximate month, retain source order instead of inventing
      // a day that could put a late-month estimate before a published date.
      return conferenceWindow(left).start.localeCompare(conferenceWindow(right).start) || (left.date && right.date ? left.date.localeCompare(right.date) : 0) || a.index - b.index;
    }).map(({ entry }) => entry);
}
