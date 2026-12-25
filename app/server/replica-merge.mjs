import { parseHighlights, serializeHighlights } from './highlights.mjs';
import matter from './markdown.mjs';
import { isJournalNotePath, journalNoteLimit } from '../experiment-journal.mjs';

export const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) && !(item instanceof Date) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const same = (a, b) => canonical(a) === canonical(b);
const object = value => value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
const conflict = () => { throw new Error('Both computers changed the same part.'); };
const dateText = value => value instanceof Date ? value.toISOString() : String(value);

function mergeValue(base, left, right, key = '') {
  if (same(left, right)) return left;
  if (['completion_dates'].includes(key) && Array.isArray(left) && Array.isArray(right)) return [...new Set([...left, ...right].map(value => value instanceof Date ? value.toISOString().slice(0, 10) : value))].sort();
  if (same(base, left)) return right;
  if (same(base, right)) return left;
  if (key === 'updated_at' && left && right) return [dateText(left), dateText(right)].sort().at(-1);
  if (key === 'completion_event' && left?.completed === right?.completed && typeof left?.completed === 'boolean') return [left, right].sort((a, b) => canonical(a).localeCompare(canonical(b)))[0];
  if (object(left) && object(right) && (base === undefined || object(base))) {
    const result = {};
    for (const name of [...new Set([...Object.keys(base || {}), ...Object.keys(left), ...Object.keys(right)])].sort()) {
      const value = mergeValue(base?.[name], left[name], right[name], name);
      if (value !== undefined) result[name] = value;
    }
    return result;
  }
  return conflict();
}

// Conservative three-way merge: independent contiguous edits combine; an
// ambiguous overlap is kept for review instead of guessing at the user's text.
export function mergeText(base, left, right) {
  if (left === right) return left;
  if (left === base) return right;
  if (right === base) return left;
  const edit = text => {
    let start = 0, end = 0;
    while (start < base.length && start < text.length && base[start] === text[start]) start++;
    while (end < base.length - start && end < text.length - start && base[base.length - end - 1] === text[text.length - end - 1]) end++;
    return { start, end: base.length - end, text: text.slice(start, text.length - end) };
  };
  const edits = [edit(left), edit(right)].sort((a, b) => a.start - b.start || a.end - b.end);
  if (edits[0].end > edits[1].start || edits[0].start === edits[1].start) return conflict();
  let result = base;
  for (const item of edits.reverse()) result = result.slice(0, item.start) + item.text + result.slice(item.end);
  return result;
}

export function mergeFile(name, base, left, right) {
  if (left === right) return left;
  if (left === base) return right;
  if (right === base) return left;
  // Signed transcripts and their pinned entry revisions never receive a line merge.
  if (name.startsWith('content/_entry-codes/') || name.endsWith('.review.md') || name.startsWith('state/review-history/') || name.startsWith('state/versions/')) return conflict();
  // Merge by annotation ID, including first highlights made independently on two hosts.
  const sidecar = /^content\/_(?:journal-)?highlights\/([A-Za-z0-9_-]+)\.md$/.exec(name);
  if (sidecar && left !== null && right !== null) {
    const [before, local, remote] = [base, left, right].map(raw => parseHighlights(sidecar[1], raw));
    return serializeHighlights(sidecar[1], mergeValue(before, local, remote));
  }
  if (base === null || left === null || right === null) return conflict();
  if (name.endsWith('.json')) return JSON.stringify(mergeValue(JSON.parse(base), JSON.parse(left), JSON.parse(right)));
  if (isJournalNotePath(name)) {
    const merged = mergeText(base, left, right);
    return Buffer.byteLength(merged) <= journalNoteLimit ? merged : conflict();
  }
  if (!name.endsWith('.md')) return conflict();
  const versions = [base, left, right].map(raw => matter(raw, {}));
  const [before, local, peer] = versions;
  if (name === 'content/_activity.md') {
    const days = {};
    for (const version of versions) for (const [date, entries] of Object.entries(version.data.days || {})) {
      const combined = new Map((days[date] || []).map(entry => [entry.id, entry]));
      for (const entry of entries) {
        if (combined.has(entry.id) && !same(combined.get(entry.id), entry)) return conflict();
        combined.set(entry.id, entry);
      }
      days[date] = [...combined.values()].sort((a, b) => a.id.localeCompare(b.id));
    }
    const metadata = versions.map(version => { const { days, ...rest } = version.data; return rest; });
    return matter.stringify(mergeText(before.content, local.content, peer.content), { ...mergeValue(...metadata), days: Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b))) });
  }
  const todo = local.data.type === 'todo' && peer.data.type === 'todo';
  if (todo && local.data.completion_event && peer.data.completion_event && !same(local.data.completion_event, before.data.completion_event) && !same(peer.data.completion_event, before.data.completion_event) && local.data.completed !== peer.data.completed) return conflict();
  const metadata = versions.map(version => {
    const data = { ...version.data };
    if (todo) delete data.completed_at;
    return data;
  });
  const data = mergeValue(...metadata);
  const block = /<!-- todo-summary:start -->[\s\S]*?<!-- todo-summary:end -->/;
  const bodies = versions.map(version => todo ? version.content.replace(block, '<!-- todo-summary -->') : version.content);
  let body = mergeText(...bodies);
  if (todo) {
    data.completed_at = data.completed ? [local.data, peer.data].filter(item => item.completed && item.completed_at).map(item => dateText(item.completed_at)).sort()[0] || null : null;
    const summary = `<!-- todo-summary:start -->\n# ${data.title}\n\n- [${data.completed ? 'x' : ' '}] ${data.title}\n\nDeadline: ${data.deadline instanceof Date ? data.deadline.toISOString().slice(0, 10) : data.deadline}\n${data.completed_at ? `\nCompleted: ${data.completed_at}\n` : ''}<!-- todo-summary:end -->`;
    body = body.replace('<!-- todo-summary -->', () => summary);
  }
  return matter.stringify(body, data);
}
