export const journalNoteFilename = '_experiment-journal-note.md';
export const journalNotePath = `content/${journalNoteFilename}`;
export const journalNoteLimit = 32 * 1024;
export function isJournalNotePath(name) {
  return name === journalNotePath ||
    /^content\/(?:inbox|projects\/[a-z0-9][a-z0-9_-]{0,99}|\.trash\/[a-f0-9-]{36}\/project)\/_experiment-journal-note\.md$/.test(name);
}
export const journalIdSuffixPattern = /^j[1-9][0-9]{0,15}$/i;
export const journalIdLookupPattern = /^[a-z][a-z0-9]{0,31}_j[1-9][0-9]{0,15}$/i;
export const journalTimezone = 'America/New_York';
export const journalStatuses = ['queued', 'running', 'completed', 'failed', 'canceled'];
export const journalMarks = ['none', 'star', 'check', 'minus', 'cross'];
export const journalMark = row => row.mark ?? (row.starred ? 'star' : 'none');
export const nextJournalMark = mark => journalMarks[(journalMarks.indexOf(mark) + 1) % journalMarks.length];
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: journalTimezone });
export const journalDay = instant => dayFormat.format(new Date(instant));
export const previousJournalDay = day => new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);

export function experimentTitleKey(title) {
  return typeof title === 'string' ? title.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
}

export function experimentReportFilename(title, kind) {
  let stem = title.replace(/[/\\]/gu, '-').replace(/^\./, '_.');
  // Leave room for the analysis prefix and the suffix of an atomic write.
  const encoder = new TextEncoder();
  while (Math.max(encoder.encode(stem).length, encoder.encode(stem.normalize('NFD')).length) > 201) {
    stem = Array.from(stem).slice(0, -1).join('');
  }
  if (kind === 'analysis') return `analysis_${stem}.md`;
  if (['_bundle', '_publication'].includes(stem.toLowerCase()) || (stem.toLowerCase() === 'report' && stem !== 'report')) stem = `_${stem}`;
  return `${stem}.md`;
}
