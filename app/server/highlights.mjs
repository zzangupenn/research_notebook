import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail } from './storage.mjs';

const colors = ['yellow', 'green', 'blue', 'pink'];
const valid = (h) =>
  h &&
  colors.includes(h.color) &&
  typeof h.quote === 'string' &&
  h.quote.trim() &&
  h.quote.length <= 16000 &&
  [h.before, h.after].every((s) => typeof s === 'string' && s.length <= 80) &&
  Number.isSafeInteger(h.start) &&
  h.start >= 0;
const validKey = (key) => typeof key === 'string' && /^[a-f0-9-]{36}$/.test(key);

export function parseHighlights(id, raw) {
  if (raw === null) return {};
  const { data } = matter(raw);
  if (
    data.entry !== id ||
    data.type !== 'entry-highlights' ||
    !data.marks ||
    typeof data.marks !== 'object' ||
    Array.isArray(data.marks) ||
    Object.entries(data.marks).some(([key, h]) => !validKey(key) || !valid(h))
  )
    fail(409, 'Invalid highlight file. The original was left intact.');
  return data.marks;
}

export function serializeHighlights(id, marks) {
  const sorted = Object.entries(marks).sort(([a, x], [b, y]) => x.start - y.start || a.localeCompare(b));
  const rows = sorted.map(
    ([, h]) =>
      '## ' +
      h.color[0].toUpperCase() +
      h.color.slice(1) +
      '\n\n' +
      h.quote
        .split('\n')
        .map((line) => '> ' + line)
        .join('\n'),
  );
  return matter.stringify('# Entry highlights\n\n' + rows.join('\n\n'), {
    type: 'entry-highlights',
    entry: id,
    marks: Object.fromEntries(sorted),
  });
}

export function entryHighlights(content, id, change, { journal = false } = {}) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) fail(400, 'Invalid entry ID.');
  const dir = path.join(content, journal ? '_journal-highlights' : '_highlights'),
    file = path.join(dir, id + '.md');
  for (const p of [dir, file])
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) fail(403, 'Invalid highlight path.');
  let raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const marks = parseHighlights(id, raw);
  if (change !== undefined) {
    if (!change || change.expectedHash !== digest(raw ?? ''))
      fail(409, 'Highlights changed elsewhere. Review the latest highlights and try again.');
    const { action, key, color, quote, before, after, start } = change;
    if (action === 'add') {
      const mark = { color, quote, before, after, start };
      if (!valid(mark)) fail(400, 'Select a valid passage of up to 16,000 characters.');
      marks[randomUUID()] = mark;
    } else {
      if (!validKey(key) || !Object.hasOwn(marks, key)) fail(404, 'Highlight not found.');
      if (action === 'remove') delete marks[key];
      else if (action === 'recolor' && colors.includes(color)) marks[key].color = color;
      else fail(400, 'Invalid highlight change.');
    }
    raw = serializeHighlights(id, marks);
    atomicWrite(file, raw);
  }
  return { hash: digest(raw ?? ''), items: Object.entries(marks).map(([key, mark]) => ({ ...mark, key })) };
}
