import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './storage.mjs';
import { experimentTitleKey, journalDay, journalIdLookupPattern, journalIdSuffixPattern, journalStatuses } from '../experiment-journal.mjs';

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function fingerprint(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const titleWords = value => experimentTitleKey(value).match(/[\p{L}\p{N}\p{M}]+/gu) || [];

const compare = (a, b) => b.instant.localeCompare(a.instant) || a.row.title.localeCompare(b.row.title) || a.row.id.localeCompare(b.row.id);

export class JournalIndex {
  constructor(folder, state, decode) {
    this.folder = folder;
    this.file = path.join(state, 'experiment-journal-index', 'rows.json');
    this.decode = decode;
    this.records = new Map();
    this.titles = new Map();
    this.sorted = null;
    this.timer = null;
    let saved = {};
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.version === 1 && data.rows && typeof data.rows === 'object') saved = data.rows;
    } catch { /* Markdown is the source of truth. */ }
    for (const project of entries(this.folder)) {
      if (!project.isDirectory()) continue;
      for (const item of entries(path.join(this.folder, project.name))) {
        if (!item.isFile() || !item.name.endsWith('.md')) continue;
        const id = item.name.slice(0, -3);
        this.refresh(project.name, id, saved[`${project.name}/${id}`]);
      }
    }
  }
  set(key, row, signature) {
    const previous = this.records.get(key);
    if (previous) {
      const matches = this.titles.get(experimentTitleKey(previous.row.title));
      matches.delete(previous);
      if (!matches.size) this.titles.delete(experimentTitleKey(previous.row.title));
    }
    if (row) {
      const instant = row.launchedAt || row.submittedAt;
      const record = { row, signature, instant, date: journalDay(instant), searchTitle: titleWords(row.title).join(' ') };
      const title = experimentTitleKey(row.title);
      if (!this.titles.has(title)) this.titles.set(title, new Set());
      this.titles.get(title).add(record);
      this.records.set(key, record);
    } else this.records.delete(key);
    this.sorted = null;
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 1000);
      this.timer.unref();
    }
  }
  refresh(project, id, cached) {
    const key = `${project}/${id}`;
    const file = path.join(this.folder, project, id + '.md');
    const signature = fingerprint(file);
    if (this.records.get(key)?.signature === signature) return;
    if (!signature) { if (this.records.has(key)) this.set(key, null); return; }
    try {
      const row = cached?.signature === signature && cached.row?.id === id && cached.row.project === project
        && typeof cached.row.title === 'string' && journalStatuses.includes(cached.row.status)
        && Number.isFinite(Date.parse(cached.row.launchedAt || cached.row.submittedAt))
        ? cached.row : this.decode(fs.readFileSync(file), project, id);
      this.set(key, row, signature);
    } catch (error) {
      if (this.records.has(key)) this.set(key, null);
      if (error.code !== 'ENOENT') console.warn('A journal record could not be indexed:', error.message);
    }
  }
  saved(row) {
    const key = `${row.project}/${row.id}`;
    this.set(key, row, fingerprint(path.join(this.folder, row.project, row.id + '.md')));
  }
  rows(projects) {
    this.sorted ||= [...this.records.values()].sort(compare);
    const allowed = new Set(projects);
    return this.sorted.filter(item => allowed.has(item.row.project));
  }
  search(query, projects) {
    const term = experimentTitleKey(query);
    if (!term || term.startsWith('#')) return { records: [], matchedId: false };
    const candidates = this.rows(projects);
    const fullId = journalIdLookupPattern.test(term);
    const bareNumber = /^[1-9][0-9]{0,15}$/.test(term);
    if (fullId || bareNumber || journalIdSuffixPattern.test(term)) {
      const id = bareNumber ? 'j' + term : term;
      const matches = candidates.filter(({ row }) => {
        const code = row.journalId?.toLowerCase();
        return fullId ? code === id : code?.endsWith('_' + id);
      });
      if (matches.length) return { records: matches, matchedId: true };
      if (!bareNumber) {
        const partial = candidates.filter(({ row }) => {
          const code = row.journalId?.toLowerCase();
          return fullId ? code?.startsWith(id) : code?.split('_')[1]?.startsWith(id);
        });
        if (partial.length) return { records: partial, matchedId: true };
      }
    }
    const words = titleWords(term);
    const records = words.length ? candidates.filter(({ searchTitle }) => words.every(word => searchTitle.includes(word))) : [];
    return { records, matchedId: false };
  }
  find(title, projects) {
    const matches = this.titles.get(experimentTitleKey(title));
    return matches && [...matches].find(item => projects.includes(item.row.project))?.row;
  }
  flush() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      const rows = Object.fromEntries([...this.records].map(([key, { row, signature }]) => [key, { row, signature }]));
      atomicWrite(this.file, JSON.stringify({ version: 1, rows }));
    } catch (error) { console.warn('Could not save the rebuildable journal index:', error.message); }
  }
}
