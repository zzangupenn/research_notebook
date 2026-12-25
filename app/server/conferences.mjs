import fs from 'node:fs';
import path from 'node:path';
import matter from './markdown.mjs';
import { fail } from './storage.mjs';
import { validateConferences } from '../conferences.mjs';

export function readConferences(content) {
  try { return validateConferences(matter(fs.readFileSync(path.join(content, '_conferences.md'), 'utf8'), {}).data); }
  catch { fail(422, 'The conference deadline list is unavailable. Check content/_conferences.md.'); }
}
