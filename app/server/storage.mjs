import fs from 'node:fs';
import { channel } from 'node:diagnostics_channel';
const savedPaths = channel('notebook:replica-save');
export function recordDiskImport(file) { savedPaths.publish(file); }
export function moveSavedPath(from,to) {
  fs.renameSync(from,to);
  savedPaths.publish(from);
  savedPaths.publish(to);
}
export function unlinkSavedPath(file) {
  fs.unlinkSync(file);
  savedPaths.publish(file);
}
import {EntryCodeStore,entryPrefix,codeCategories,codeFields} from './entry-codes.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import matter from './markdown.mjs';
import * as Y from 'yjs';
import MarkdownIt from 'markdown-it';
import { normalizeAppearance, appearanceDefaults, validAppearanceColor, fontChoices } from '../appearance.mjs';
import { normalizeDashboard, validateDashboard } from '../dashboard.mjs';
import { validProjectColor, projectColorHex } from '../project-colors.mjs';
import { validDeadline } from '../todos.mjs';
import { isJournalNotePath, journalNoteFilename } from '../experiment-journal.mjs';

export const digest = text => createHash('sha256').update(text).digest('hex');
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
export const slugify = value => String(value).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 65);
export function fail(status, message) { const error = new Error(message); error.status = status; throw error; }
export function atomicWrite(filename, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', mode);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temp, filename); savedPaths.publish(filename); const dir = fs.openSync(path.dirname(filename), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
export function replaceText(doc, next) {
  const text = doc.getText('markdown'), old = text.toString();
  let start = 0, end = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  if (old.length - start - end) text.delete(start, old.length - start - end);
  if (next.length - start - end) text.insert(start, next.slice(start, next.length - end));
}
const types = new Set(['journal', 'paper', 'experiment', 'idea', 'note', 'overview']);
const validID = id => /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const pinStamp = value => { const time = value instanceof Date ? value.getTime() : Date.parse(value || ''); return Number.isFinite(time) ? new Date(time).toISOString() : null; };
function normalizePin(raw, previous = '') {
  const parsed = matter(raw), before = previous ? matter(previous).data : {};
  if (parsed.data.pinned) {
    if (pinStamp(parsed.data.pinned_at)) return raw;
    parsed.data.pinned_at = (before.pinned && pinStamp(before.pinned_at)) || new Date().toISOString();
  } else {
    if (!Object.hasOwn(parsed.data, 'pinned_at')) return raw;
    delete parsed.data.pinned_at;
  }
  return matter.stringify(parsed.content, parsed.data);
}

export class NotebookStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.content = path.join(this.root, 'content');
    this.state = path.join(this.root, '.state');
    this.records = new Map();
    this.catalog = new Map();
    fs.mkdirSync(this.state, { recursive: true, mode: 0o700 });
    this.recoverRelocations();
    const firstRun=this.seed();
    this.scan();
    this.initializeActivity();
    this.codes = new EntryCodeStore(this);
    if(firstRun)for(const note of this.notes()){
      const parsed=matter(note.raw);Object.assign(parsed.data,this.codes.data(parsed.data,note.project,note.type,{consecutive:true}));
      atomicWrite(note.file,matter.stringify(parsed.content,parsed.data),0o644);this.lastScan=0;
    }
  }
  seed() {
    const firstRun = !fs.existsSync(path.join(this.content, '_site.md'));
    const put = (relative, body, data) => { const name = path.join(this.content, relative); if (!fs.existsSync(name)) atomicWrite(name, matter.stringify(body, data), 0o644); };
    put('_site.md', 'A private place for research, papers, and the work in between.\n', { title: 'Research Notebook', subtitle: 'Small steps. Connected ideas.', theme: 'vscode-dark', appearance: normalizeAppearance() });
    const thoughtsFile = path.join(this.content, '_thoughts.md');
    put('_dashboard.md', '# Overview modules\n\nChoose modules from the Overview page. The weather browser-location mode asks each browser for permission; its coordinates are not saved in these shared settings.\n', normalizeDashboard());
    if (!fs.existsSync(thoughtsFile)) atomicWrite(thoughtsFile, fs.readFileSync(new URL('./daily-thoughts.md', import.meta.url), 'utf8'), 0o644);
    const conferencesFile = path.join(this.content, '_conferences.md');
    if (!fs.existsSync(conferencesFile)) atomicWrite(conferencesFile, fs.readFileSync(new URL('./conference-deadlines.md', import.meta.url), 'utf8'), 0o644);
    const templates = {
      journal: '## Progress\n\n\n## Findings\n\n\n## Next steps\n\n- [ ] \n',
      paper: '## The question\n\n\n## The method\n\n\n## Evidence and results\n\n\n## Limitations\n\n\n## Why it matters\n\n\n## Ideas to try\n\n- [ ] \n',
      experiment: '## Question\n\n\n## Setup\n\n```yaml\n# Configuration and run links\n```\n\n## Results\n\n\n## Interpretation\n\n\n## Next experiment\n\n',
      idea: '## Context\n\n\n## The idea\n\n\n## Next steps\n\n- [ ] \n',
      note: '## Notes\n\n',
    };
    for (const [type, body] of Object.entries(templates)) put(`templates/${type}.md`, body, { title: `${type[0].toUpperCase()}${type.slice(1)} template`, type: 'template' });
    for (const [slug, title, description] of [['general', 'General', 'Research, reflections, and everything in between.'], ['inbox', 'Inbox', 'Capture an idea now. Find its home later.']]) {
      if (!firstRun && slug === 'general') continue;
      put(slug === 'inbox' ? 'inbox/index.md' : `projects/${slug}/index.md`, `# ${title}\n\n${description}\n`, { id: `project-${slug}`, project: slug, title, type: 'overview', description, color: 'blue', date: today(), status: 'published' });
    }
    if (firstRun) put('projects/general/journal/welcome.md', '# Welcome to your notebook\n\nA quiet place to keep the thread of your research. Write down what you tried, what you learned, and what you want to explore next.\n\n## Make a little progress\n\n- Create a **project** to give a line of research its own home.\n- Use **Thoughts** for the day’s work and **Brainstorms** for new ideas.\n- Add a **paper** with a PDF and keep your reading notes beside it.\n\n## Your notes are real files\n\nEvery entry is a Markdown file in this notebook’s `content/` folder. Titles, dates, tags, and paper links live in its front matter. You can read them with any Markdown editor.\n\nBrowser edits and assistant edits share the same document and save back to that file. The editor supports code, tables, checklists, and equations such as $a^2 + b^2 = c^2$.\n\n## A place for papers\n\nA paper’s title opens your Markdown reading note. The smaller **PDF** link opens an attached local PDF first, or its saved direct online PDF link. Install [Google Scholar PDF Reader](https://chromewebstore.google.com/detail/google-scholar-pdf-reader/dahenjhkoodjbpjheillcadbppiidmhp) in Chrome for the Scholar reading experience.\n\n*One useful observation is enough to start.*\n', { id: 'welcome', title: 'Welcome to your notebook', project: 'general', type: 'journal', date: today(), tags: ['getting-started'], status: 'published', author: 'Notebook' });
    return firstRun;
  }
  projectRoot(slug) {
    if (!/^[a-z0-9][a-z0-9-]{0,64}$/.test(slug)) fail(400, 'Invalid project name.');
    return path.join(this.content, slug === 'inbox' ? 'inbox' : `projects/${slug}`);
  }
  site() {
    const raw = fs.readFileSync(path.join(this.content, '_site.md'), 'utf8'), { data, content } = matter(raw);
    let dailyThoughts = [];
    try {
      const thoughts = matter(fs.readFileSync(path.join(this.content, '_thoughts.md'), 'utf8')).data;
      if (Array.isArray(thoughts.quotes)) dailyThoughts = thoughts.quotes.flatMap(quote => {
        if (!quote || typeof quote.text !== 'string' || !quote.text.trim() || typeof quote.reference !== 'string' || !quote.reference.trim()) return [];
        const author = quote.author ?? thoughts.author, work = quote.work ?? thoughts.work, sourceUrl = quote.source_url ?? thoughts.source_url, translator = quote.translator ?? thoughts.translator ?? '';
        if (typeof author !== 'string' || !author.trim() || typeof work !== 'string' || !work.trim() || typeof translator !== 'string' || typeof sourceUrl !== 'string') return [];
        try { if (new URL(sourceUrl).protocol !== 'https:') return []; } catch { return []; }
        return [{ text: quote.text, reference: quote.reference, author, work, translator, sourceUrl }];
      });
    } catch {}
    const dashboardRaw = fs.readFileSync(path.join(this.content, '_dashboard.md'), 'utf8');
    return { ...data, appearance: normalizeAppearance(data.appearance), settingsHash: digest(raw), description: content.trim(), dailyThoughts, dashboard: normalizeDashboard(matter(dashboardRaw).data), dashboardHash: digest(dashboardRaw) };
  }
  saveDashboard(expectedHash, input) {
    const file = path.join(this.content, '_dashboard.md'), raw = fs.readFileSync(file, 'utf8');
    if (!expectedHash) fail(428, 'Read the dashboard settings before saving.');
    if (expectedHash !== digest(raw)) fail(409, 'Dashboard settings changed. Reload them before saving.');
    let settings; try { settings = validateDashboard(input); } catch (error) { fail(400, error.message); }
    const parsed = matter(raw), next = matter.stringify(parsed.content, { ...parsed.data, ...settings });
    if (next !== raw) { atomicWrite(path.join(this.state, 'settings-history', `${Date.now()}-${randomUUID()}-dashboard.md`), raw); atomicWrite(file, next, 0o644); }
    return this.site();
  }
  initializeActivity() {
    const file = path.join(this.content, '_activity.md');
    if (fs.existsSync(file)) return;
    const days = {};
    const add = (note, stamp) => { const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(stamp)); const entries = days[date] ||= []; if (!entries.some(entry => entry.id === note.id)) entries.push({ id: note.id, project: note.project }); };
    for (const note of this.notes()) {
      add(note, fs.statSync(note.file).mtime);
      const history = path.join(this.state, 'history', note.id);
      if (fs.existsSync(history)) for (const name of fs.readdirSync(history).filter(name => name.endsWith('.md'))) add(note, fs.statSync(path.join(history, name)).mtime);
    }
    atomicWrite(file, matter.stringify('# Daily entry updates\n\nEach date lists unique entries saved in America/New_York. Initial dates were reconstructed from existing file modification times and local revision history; earlier activity without evidence is not inferred. An entry counts once per day, including metadata updates.\n', { title: 'Daily entry updates', timezone: 'America/New_York', tracking_started: new Date().toISOString(), days }), 0o644);
  }
  recordActivity(note, { date = today() } = {}) {
    if (note.type === 'overview') return;
    const file = path.join(this.content, '_activity.md');
    this.initializeActivity();
    const parsed = matter(fs.readFileSync(file, 'utf8'), {}), days = parsed.data.days ||= {}, entries = days[date] ||= [];
    const id = note.type === 'todo' ? `todo:${note.id}` : note.id;
    if (entries.some(entry => entry.id === id)) return;
    entries.push({ id, project: note.project, ...(note.type === 'todo' ? { kind: 'todo' } : {}) });
    atomicWrite(file, matter.stringify(parsed.content, parsed.data), 0o644);
  }
  activity(year, permitted) {
    const { data } = matter(fs.readFileSync(path.join(this.content, '_activity.md'), 'utf8'), {});
    const days = Object.entries(data.days || {}).filter(([date]) => date.startsWith(year + '-')).map(([date, entries]) => { const visible = entries.filter(permitted), todoCount = visible.filter(entry => entry.kind === 'todo').length; return { date, count: visible.length, entryCount: visible.length - todoCount, todoCount }; }).filter(day => day.count).sort((a, b) => a.date.localeCompare(b.date));
    return { year, timezone: data.timezone, days, total: days.reduce((sum, day) => sum + day.count, 0), todoTotal: days.reduce((sum, day) => sum + day.todoCount, 0), entryTotal: days.reduce((sum, day) => sum + day.entryCount, 0), activeDays: days.length, trackingStarted: data.tracking_started };
  }
  activityEntries(date) {
    const { data } = matter(fs.readFileSync(path.join(this.content, '_activity.md'), 'utf8'), {});
    const entries = data.days?.[date];
    return Array.isArray(entries) ? entries.filter(entry => entry && typeof entry.id === 'string') : [];
  }
  saveAppearance(expectedHash, appearance) {
    const file = path.join(this.content, '_site.md'), raw = fs.readFileSync(file, 'utf8');
    if (!expectedHash) fail(428, 'Read the settings and include expectedHash before saving.');
    if (expectedHash !== digest(raw)) fail(409, 'Settings changed. Reload the saved settings before applying your changes.');
    if (!appearance || typeof appearance !== 'object' || Array.isArray(appearance)) fail(400, 'Choose appearance settings.');
    const allowed = Object.keys(appearanceDefaults);
    if (Object.keys(appearance).some(key => !allowed.includes(key))) fail(400, 'Unknown appearance setting.');
    for (const key of ['interface_font', 'reading_font']) if (Object.hasOwn(appearance, key) && !Object.hasOwn(fontChoices, appearance[key])) fail(400, 'Choose one of the available fonts.');
    if (Object.hasOwn(appearance, 'reading_size') && (!Number.isInteger(appearance.reading_size) || appearance.reading_size < 12 || appearance.reading_size > 22)) fail(400, 'Choose a reading size between 12 and 22.');
    for (const key of ['text_color', 'activity_color', 'todo_color']) if (Object.hasOwn(appearance, key) && !validAppearanceColor(appearance[key])) fail(400, 'Use a six-digit hex color for ' + key.replaceAll('_', ' ') + '.');
    const parsed = matter(raw);
    const next = matter.stringify(parsed.content, { ...parsed.data, appearance: { ...parsed.data.appearance, ...normalizeAppearance({ ...normalizeAppearance(parsed.data.appearance), ...appearance }) } });
    if (next !== raw) {
      atomicWrite(path.join(this.state, 'settings-history', `${Date.now()}-${randomUUID()}.md`), raw);
      atomicWrite(file, next, 0o644);
    }
    return this.site();
  }
  scan() {
    if (this.lastScan && Date.now() - this.lastScan < 400) return [...this.catalog.values()];
    const catalog = new Map();
    const roots = [path.join(this.content, 'projects'), path.join(this.content, 'inbox')];
    const walk = folder => {
      if (!fs.existsSync(folder)) return;
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        if (item.isSymbolicLink() || item.name.startsWith('.')) continue;
        const file = path.join(folder, item.name);
        if (item.isDirectory()) { if (!['attachments', 'reviews'].includes(item.name)) walk(file); continue; }
        if (!item.name.endsWith('.md')) continue;
        if (item.name === journalNoteFilename && isJournalNotePath(path.relative(this.root, file).split(path.sep).join('/'))) continue;
        try {
          const raw = fs.readFileSync(file, 'utf8');
          const parsed = matter(raw), data = parsed.data;
          if (!validID(data.id || '') || !data.project || !types.has(data.type)) continue;
          const root = this.projectRoot(data.project);
          if (!file.startsWith(root + path.sep)) continue;
          if (catalog.has(data.id)) fail(409, `Duplicate note ID: ${data.id}`);
          catalog.set(data.id, { ...data, title: String(data.title || item.name), tags: Array.isArray(data.tags) ? data.tags.map(String) : [], file, relativePath: path.relative(this.content, file), body: parsed.content, raw, hash: digest(raw), updated: fs.statSync(file).mtime.toISOString() });
        } catch (error) { if (error.status === 409) throw error; }
      }
    };
    roots.forEach(walk);
    for (const [id, rec] of this.records) if (!catalog.has(id) && fs.existsSync(rec.file)) {
      const previous = this.catalog.get(id);
      if (previous) catalog.set(id, { ...previous, metadataError: 'Check the Markdown front matter.' });
    }
    this.catalog = catalog;
    this.lastScan = Date.now();
    return [...catalog.values()];
  }
  get(id) { this.scan(); const note = this.catalog.get(id); if (!note) fail(404, 'Note not found.'); return note; }
  notes() { return this.scan().filter(n => n.type !== 'overview'); }
  projects() { return this.scan().filter(n => n.type === 'overview').map(n => ({ slug: n.project, title: n.title, description: n.description || '', color: n.color || 'blue', colorHex: projectColorHex(n.color), noteId: n.id, entryPrefix: this.codes?.registeredPrefix(n.project) || n.entry_prefix || entryPrefix(n.title,n.project) })); }
  requireProject(project) {
    if (typeof project !== 'string' || !this.projects().some(item => item.slug === project)) fail(404, 'Project not found.');
    const root = this.projectRoot(project);
    if (fs.realpathSync(root) !== path.join(fs.realpathSync(this.content), path.relative(this.content, root))) fail(403, 'Project folders cannot be symbolic links.');
    return root;
  }
  finishRelocation(journal) {
    const change = JSON.parse(fs.readFileSync(journal, 'utf8'));
    const resolve = relative => {
      if (typeof relative !== 'string' || path.isAbsolute(relative)) fail(422, 'Invalid pending project move.');
      const file = path.resolve(this.content, relative);
      if (!file.startsWith(this.content + path.sep) || !file.endsWith('.md')) fail(422, 'Invalid pending project move.');
      let parent = path.dirname(file);
      while (!fs.existsSync(parent)) parent = path.dirname(parent);
      if (!fs.realpathSync(parent).startsWith(fs.realpathSync(this.content) + path.sep)) fail(422, 'Invalid project folder.');
      return file;
    };
    const batch = [change, ...(change.companions || [])].map(item => ({ ...item, source: resolve(item.source), destination: resolve(item.destination) }));
    for (const item of batch) {
      if (item.source === item.destination || typeof item.raw !== 'string') fail(422, 'Invalid pending project move.');
      if (fs.existsSync(item.source)) {
        if (digest(fs.readFileSync(item.source)) !== item.beforeHash || fs.existsSync(item.destination)) fail(409, 'A pending project move needs recovery before editing.');
      } else if (!fs.existsSync(item.destination) || ![item.beforeHash, digest(item.raw)].includes(digest(fs.readFileSync(item.destination)))) fail(409, 'A pending project move needs recovery before editing.');
    }
    for (const item of batch) {
      fs.mkdirSync(path.dirname(item.destination), { recursive: true });
      if (fs.existsSync(item.source)) moveSavedPath(item.source, item.destination);
      atomicWrite(item.destination, item.raw, 0o644);
    }
    fs.unlinkSync(journal); this.lastScan = 0;
    return batch[0].destination;
  }
  recoverRelocations() {
    const folder = path.join(this.state, 'relocations');
    if (fs.existsSync(folder)) for (const name of fs.readdirSync(folder).filter(name => name.endsWith('.json'))) this.finishRelocation(path.join(folder, name));
  }
  relocateMarkdown(source, destination, raw, beforeHash, companions = []) {
    if (fs.existsSync(destination)) fail(409, 'A file with this name already exists in the destination project.');
    let parent = path.dirname(destination);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    if (fs.realpathSync(parent) !== path.join(fs.realpathSync(this.content), path.relative(this.content, parent))) fail(403, 'The destination folder cannot be a symbolic link.');
    const journal = path.join(this.state, 'relocations', randomUUID() + '.json');
    for (const item of companions) if (fs.existsSync(item.destination)) fail(409, 'A paired review already exists in the destination project.');
    atomicWrite(journal, JSON.stringify({ source: path.relative(this.content, source), destination: path.relative(this.content, destination), raw, beforeHash, companions: companions.map(item => ({ ...item, source: path.relative(this.content, item.source), destination: path.relative(this.content, item.destination) })) }));
    return this.finishRelocation(journal);
  }
  moveEntry(id, project, raw, type) {
    const note = this.get(id), destinationRoot = this.requireProject(project);
    if (note.type === 'overview') fail(400, 'Project overview pages cannot change project.');
    this.validate(id, raw);
    type ||= note.type;
    if (!codeCategories[type]) fail(422,'Choose an ordinary entry category.');
    if (note.project === project && note.type === type) return note;
    const folder = {journal:'journal',idea:'ideas',experiment:'experiments',paper:'papers',note:'notes'}[type];
    const sourceRoot = this.projectRoot(note.project), destination = path.join(destinationRoot,folder,path.basename(note.file));
    const parsed = matter(raw), urls = new Set(typeof parsed.data.pdf_file === 'string' ? [parsed.data.pdf_file] : []);
    const visit = tokens => { for (const token of tokens) { if (token.type === 'image') urls.add(token.attrGet('src')); if (token.type === 'link_open') urls.add(token.attrGet('href')); if (token.children) visit(token.children); } };
    visit(new MarkdownIt().parse(parsed.content, {}));
    const copies = new Map();
    for (const url of urls) {
      if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) continue;
      let relative; try { relative = decodeURIComponent(url.split(/[?#]/)[0]); } catch { fail(422, 'Check the attachment links before moving this entry.'); }
      const file = this.attachment(id, relative), attachmentRoot = path.join(fs.realpathSync(sourceRoot), 'attachments');
      if (!file.startsWith(attachmentRoot + path.sep)) fail(422, 'Use notebook links for other entries before moving this entry. Local attachments must be in the attachments folder.');
      const target = path.resolve(path.dirname(destination), relative);
      if (!target.startsWith(path.join(destinationRoot, 'attachments') + path.sep)) fail(422, 'Check the attachment path before moving this entry.');
      let parent = path.dirname(target);
      while (!fs.existsSync(parent)) parent = path.dirname(parent);
      if (fs.realpathSync(parent) !== path.join(fs.realpathSync(this.content), path.relative(this.content, parent))) fail(403, 'The attachment folder cannot be a symbolic link.');
      const bytes = fs.readFileSync(file);
      if (fs.existsSync(target) && (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isFile() || !fs.readFileSync(target).equals(bytes))) fail(409, 'An attachment with this name already exists in the destination project. Rename it before moving.');
      copies.set(target, bytes);
    }
    if (fs.existsSync(destination)) fail(409, 'An entry file with this name already exists in the destination project.');
    const reservation = this.codes.prepareData(parsed.data, project, type);
    Object.assign(parsed.data, reservation.data, { project, type });
    const next = matter.stringify(parsed.content, parsed.data);
    if (Buffer.byteLength(next) > 512 * 1024) fail(413, 'Keep each Markdown note below 512 KB.');
    for (const [target, bytes] of copies) if (!fs.existsSync(target)) atomicWrite(target, bytes, 0o644);
    this.snapshot(id, raw, true);
    const reviewSource = path.join(sourceRoot, 'reviews', id + '.review.md'), companions = [];
    if (note.project !== project && fs.existsSync(reviewSource)) {
      if (fs.lstatSync(reviewSource).isSymbolicLink() || fs.lstatSync(path.dirname(reviewSource)).isSymbolicLink()) fail(403, 'Review paths cannot be symbolic links.');
      const reviewRaw = fs.readFileSync(reviewSource, 'utf8'), review = matter(reviewRaw);
      review.data.project = project;
      companions.push({ source: reviewSource, destination: path.join(destinationRoot, 'reviews', id + '.review.md'), raw: matter.stringify(review.content, review.data), beforeHash: digest(reviewRaw) });
    }
    this.versions?.capture('entry',id,raw,{source:'baseline'});this.versions?.prepare('entry',id,next);
    reservation.commit();
    this.relocateMarkdown(note.file, destination, next, note.hash, companions);
    this.versions?.capture('entry',id,next,{source:'project-move',actor:'not recorded',previousHash:digest(raw)});
    for(const item of companions)this.versions?.capture('review',id,item.raw,{source:'project-move',protected:true});
    this.records.delete(id); this.lastScan = 0;
    return this.get(id);
  }
  createProject(title, description = '', color = 'blue', prefix) {
    if (!validProjectColor(color)) fail(400, 'Choose a project color or a six-digit hex color.');
    color = color.toLowerCase();
    const slug = slugify(title); if (!slug) fail(400, 'Give your project a name.');
    prefix ||= entryPrefix(title,slug);this.codes?.checkPrefix(slug,prefix);
    const reserved=this.codes?.registeredPrefix(slug);if(reserved && reserved!==prefix)fail(409,'This project slug retains its original entry prefix. Use that prefix or a different project name.');
    const file = path.join(this.projectRoot(slug), 'index.md');
    if (fs.existsSync(file)) fail(409, 'A project with this name already exists.');
    atomicWrite(file, matter.stringify(`# ${title}\n\n${description}\n`, { id: `project-${slug}`, project: slug, title, description, color, entry_prefix: prefix, type: 'overview', date: today(), status: 'published' }), 0o644);
    this.lastScan = 0;this.codes?.prefix(slug);
    return this.projects().find(p => p.slug === slug);
  }
  create({ project = 'general', title, type = 'note', metadata = {}, body }, actor = 'Notebook') {
    if (typeof title !== 'string' || !title.trim() || title.length > 250) fail(400, 'Enter a title of up to 250 characters.');
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) fail(400, 'Include a metadata object.');
    if (body !== undefined && typeof body !== 'string') fail(400, 'Include Markdown text for the entry body.');
    if (!types.has(type) || type === 'overview') fail(400, 'Choose a valid entry type.');
    if (!this.projects().some(p => p.slug === project)) fail(404, 'Project not found.');
    const id = randomUUID(), folder = { journal: 'journal', paper: 'papers', experiment: 'experiments', idea: 'ideas', note: 'notes' }[type];
    const file = path.join(this.projectRoot(project), folder, `${today()}-${slugify(title) || 'note'}-${id.slice(0, 8)}.md`);
    const template = matter(fs.readFileSync(path.join(this.content, 'templates', `${type}.md`), 'utf8')).content;
    const extra = Object.fromEntries(Object.entries(metadata).filter(([key]) => !['id', 'project', 'type', 'author', '__proto__', 'constructor', ...codeFields].includes(key)));
    const data = { ...extra, id, title: title.trim(), project, type, date: today(), tags: Array.isArray(metadata.tags) ? metadata.tags : [], status: 'draft', author: actor };
    const reservation = this.codes.prepareData(data, project, type);
    Object.assign(data, reservation.data);
    const raw = normalizePin(matter.stringify(body ?? `# ${title.trim()}\n\n${template}`, data));
    if (Buffer.byteLength(raw) > 512 * 1024) fail(413, 'Keep each Markdown note below 512 KB.');
    reservation.commit();
    atomicWrite(file, raw, 0o644);
    this.lastScan = 0;
    const note = this.get(id); this.versions?.capture('entry', id, raw, { source: 'created', actor }); this.recordActivity(note); return note;
  }
  record(id) {
    if (this.records.has(id)) { const rec = this.records.get(id); const note = this.get(id); rec.file = note.file; return rec; }
    const note = this.get(id), filename = path.join(this.state, 'collaboration', `${id}.json`);
    let old;
    try { old = JSON.parse(fs.readFileSync(filename, 'utf8')); } catch {}
    const doc = new Y.Doc(); let epoch = old?.epoch;
    try {
      if (!old || old.hash !== note.hash) throw new Error('File changed outside the editor.');
      Y.applyUpdate(doc, Buffer.from(old.update, 'base64'));
      if (doc.getText('markdown').toString() !== note.raw) throw new Error('Checkpoint mismatch.');
    } catch {
      doc.destroy();
      const fresh = new Y.Doc(); fresh.getText('markdown').insert(0, note.raw);
      epoch = randomUUID();
      if (old?.raw && old.raw !== note.raw) this.recover(id, old.raw, 'previous-session');
      const rec = { id, file: note.file, raw: note.raw, hash: note.hash, epoch, update: Y.encodeStateAsUpdate(fresh), savedAt: note.updated, doc: null, lease: null, conflict: null };
      fresh.destroy(); this.records.set(id, rec); this.checkpoint(rec); return rec;
    }
    const rec = { id, file: note.file, raw: note.raw, hash: note.hash, epoch, update: Y.encodeStateAsUpdate(doc), savedAt: note.updated, doc: null, lease: null, conflict: null };
    doc.destroy(); this.records.set(id, rec); return rec;
  }
  checkpoint(rec) { atomicWrite(path.join(this.state, 'collaboration', `${rec.id}.json`), JSON.stringify({ epoch: rec.epoch, hash: rec.hash, raw: rec.raw, update: Buffer.from(rec.update).toString('base64') })); }
  validate(id, raw, {allowCodes=false} = {}) {
    if (Buffer.byteLength(raw) > 512 * 1024) fail(413, 'Keep each Markdown note below 512 KB.');
    let data; try { data = matter(raw).data; } catch { fail(422, 'Finish the YAML front matter before saving.'); }
    const old = this.get(id);
    this.codes?.protect(old,data,allowCodes || !!this.records.get(id)?.codePermit);
    this.codes?.validateMetadata(data);
    if (data.id !== id || data.project !== old.project || data.type !== old.type) fail(422, 'Keep the note ID, project, and type unchanged.');
    if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 250) fail(422, 'Enter a title of up to 250 characters.');
    return data;
  }
  recover(id, raw, label = 'recovery') {
    const file = path.join(this.state, 'recovery', id, `${Date.now()}-${label}-${digest(raw).slice(0, 10)}.md`);
    atomicWrite(file, raw); return path.basename(file);
  }
  snapshot(id, raw, force = false) {
    const rec = this.records.get(id), folder = path.join(this.state, 'history', id);
    if (!force && rec?.lastSnapshot && Date.now() - rec.lastSnapshot < 15000) return;
    fs.mkdirSync(folder, { recursive: true });
    atomicWrite(path.join(folder, `${Date.now()}-${digest(raw).slice(0, 12)}.md`), raw);
    if (rec) rec.lastSnapshot = Date.now();
    const files = fs.readdirSync(folder).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 100))) unlinkSavedPath(path.join(folder, f));
  }
  persist(id, doc, { forceHistory = false, recordActivity = true } = {}) {
    const rec = this.record(id); let raw = doc.getText('markdown').toString();
    if (rec.normalizingPin) return rec;
    if (rec.lease) fail(423, 'This note is open in a file-edit session.');
    if (rec.conflict) fail(409, 'Resolve the file conflict before continuing.');
    this.validate(id,raw,{allowCodes:!!rec.importing});
    const disk = fs.readFileSync(rec.file, 'utf8');
    if (digest(disk) !== rec.hash) {
      this.recover(id, raw, 'editor'); this.recover(id, disk, 'disk'); rec.conflict = true;
      fail(409, 'The file changed outside the notebook. Both versions have been preserved.');
    }
    const normalized = normalizePin(raw, rec.raw);
    if (normalized !== raw) {
      rec.normalizingPin = true;
      try { doc.transact(() => replaceText(doc, normalized)); raw = normalized; }
      finally { rec.normalizingPin = false; }
    }
    if (raw !== rec.raw) {
      this.beforePersist?.(id, raw, rec);
      this.versions?.capture('entry', id, rec.raw, { source: 'baseline', actor: 'not recorded' });
      this.versions?.prepare('entry', id, raw);
      this.snapshot(id, rec.raw, forceHistory);
      const previousHash = rec.hash, update = Y.encodeStateAsUpdate(doc), nextHash = digest(raw);
      // The checkpoint is recoverable if the process stops before the Markdown rename.
      this.checkpoint({ ...rec, raw, hash: nextHash, update });
      atomicWrite(rec.file, raw, 0o644);
      this.lastScan = 0;
      Object.assign(rec, { raw, hash: nextHash, update, savedAt: new Date().toISOString() });
      this.versions?.capture('entry', id, raw, { source: rec.writePermit?.source || (rec.importing ? 'replica' : 'browser'), actor: rec.writePermit?.actor || rec.lastEditor || 'browser', previousHash });
      if (recordActivity) this.recordActivity(this.get(id));
    } else { rec.update = Y.encodeStateAsUpdate(doc); this.checkpoint(rec); }
    return rec;
  }
  normalizePin(raw, previous) { return normalizePin(raw, previous); }
  deletionState(kind, key) {
    this.lastScan = 0;
    const catalog = this.scan();
    let notes, source, title, project;
    if (kind === 'entry') {
      const note = this.get(key);
      if (note.type === 'overview') fail(400, 'Delete the project instead of its overview.');
      notes = [note]; source = note.file; title = note.title; project = note.project;
    } else if (kind === 'project') {
      if (key === 'inbox') fail(400, 'Inbox is a permanent capture space. Delete its entries individually.');
      const overview = catalog.find(note => note.project === key && note.type === 'overview');
      if (!overview) fail(404, 'Project not found.');
      notes = catalog.filter(note => note.project === key);
      source = this.projectRoot(key); title = overview.title; project = key;
    } else fail(400, 'Choose an entry or project.');
    const files = [];
    const walk = file => {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name));
      else files.push([path.relative(source, file), stat.size, stat.mtimeMs, stat.ino]);
    };
    walk(source);
    const reviewFiles = notes.map(note => path.join(this.projectRoot(note.project), 'reviews', note.id + '.review.md')).filter(file => fs.existsSync(file));
    if (kind === 'entry') for (const file of reviewFiles) {
      if (fs.lstatSync(file).isSymbolicLink() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) fail(403, 'Review paths cannot be symbolic links.');
      const stat = fs.statSync(file); files.push(['paired-review', stat.size, stat.mtimeMs, stat.ino]);
    }
    const revisions = notes.map(note => {
      const rec = this.records.get(note.id);
      return [note.id, digest(rec?.doc?.getText('markdown').toString() ?? note.raw), digest(fs.readFileSync(note.file, 'utf8'))];
    }).sort((a, b) => a[0].localeCompare(b[0]));
    const preview = { kind, key, title, project, reviewCount: reviewFiles.length, entryCount: notes.filter(note => note.type !== 'overview').length, revision: digest(JSON.stringify({ kind, key, files, revisions })) };
    return { notes, source, preview };
  }
  deleteItem(kind, key, input, actor) {
    if (input.confirmed !== true) fail(400, 'Confirm deletion before continuing.');
    if (!input.expectedRevision) fail(428, 'Review the item before confirming deletion.');
    const { notes, source, preview } = this.deletionState(kind, key);
    if (input.expectedRevision !== preview.revision) fail(409, 'This item changed. Review it and confirm deletion again.');
    for (const note of notes) {
      const rec = this.records.get(note.id);
      if (rec?.lease || rec?.conflict) fail(423, 'Finish file editing or resolve conflicts before deleting.');
      if (rec?.doc) this.persist(note.id, rec.doc);
      else if (rec && digest(fs.readFileSync(note.file, 'utf8')) !== rec.hash) fail(409, 'A file changed outside the notebook. Reload before deleting.');
    }
    const id = randomUUID(), folder = path.join(this.content, '.trash', id);
    const manifest = { id, kind, title: preview.title, project: preview.project, original_path: path.relative(this.content, source), deleted_at: new Date().toISOString(), deleted_by: actor, note_ids: notes.map(note => note.id), entry_count: preview.entryCount };
    const payload = path.join(folder, kind === 'entry' ? 'entry.md' : 'project');
    const reviewSource = kind === 'entry' ? path.join(this.projectRoot(preview.project), 'reviews', key + '.review.md') : null;
    if (reviewSource && fs.existsSync(reviewSource)) manifest.review_original_path = path.relative(this.content, reviewSource);
    atomicWrite(path.join(folder, 'index.md'), matter.stringify(`# ${manifest.title}\n\nDeleted items can be restored from Settings.\n`, manifest), 0o644);
    try { moveSavedPath(source, payload); if (manifest.review_original_path) moveSavedPath(reviewSource, path.join(folder, 'review.md')); }
    catch (error) { if (fs.existsSync(payload)) moveSavedPath(payload, source); fs.rmSync(folder, { recursive: true }); throw error; }
    const sessions = [];
    for (const note of notes) {
      const rec = this.records.get(note.id);
      if (rec) { rec.deleted = true; sessions.push({ name: `${note.id}@${rec.epoch}`, doc: rec.doc }); }
      this.records.delete(note.id); this.catalog.delete(note.id);
      // Restoring must start a new collaboration epoch; old browser updates stay retired.
      const checkpoint = path.join(this.state, 'collaboration', `${note.id}.json`);
      if (fs.existsSync(checkpoint)) fs.unlinkSync(checkpoint);
    }
    this.lastScan = 0;
    return { item: this.trashItem(id).data, sessions };
  }
  trashItem(id) {
    if (!/^[a-f0-9-]{36}$/.test(id || '')) fail(400, 'Invalid deleted item.');
    const folder = path.join(this.content, '.trash', id), file = path.join(folder, 'index.md');
    if (!fs.existsSync(file)) fail(404, 'Deleted item not found.');
    const data = matter(fs.readFileSync(file, 'utf8')).data;
    if (data.id !== id || !['entry', 'project', 'todo'].includes(data.kind) || !Array.isArray(data.note_ids)) fail(400, 'Invalid deleted item.');
    if (data.kind === 'todo' && (!Array.isArray(data.todo_ids) || data.todo_ids.length !== 1 || !/^[a-f0-9-]{36}$/.test(data.todo_ids[0]) || data.note_ids.length)) fail(400, 'Invalid deleted to-do.');
    return { folder, data };
  }
  deletedItems(activeTodoIds = []) {
    const root = path.join(this.content, '.trash');
    if (!fs.existsSync(root)) return [];
    const active = new Set([...this.scan().map(note => note.id), ...activeTodoIds]);
    return fs.readdirSync(root).flatMap(id => { try { const data = this.trashItem(id).data; return [...data.note_ids, ...(data.todo_ids || [])].some(id => active.has(id)) ? [] : [data]; } catch { return []; } }).sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)));
  }
  restoreDeleted(id, activeTodoIds = []) {
    const { folder, data } = this.trashItem(id), projectRoot = this.projectRoot(data.project);
    const target = path.resolve(this.content, data.original_path);
    if (data.kind === 'project' ? target !== projectRoot : !target.startsWith(projectRoot + path.sep) || !target.endsWith('.md')) fail(400, 'Invalid restore path.');
    if (data.kind === 'todo' && target !== path.join(projectRoot, 'todos', data.todo_ids[0] + '.md')) fail(400, 'Invalid to-do restore path.');
    this.lastScan = 0;
    const collision = () => fail(409, 'An item with this path or ID already exists. Nothing was overwritten.');
    if (this.scan().some(note => data.note_ids.includes(note.id))) collision();
    // A peer deletes the files individually, leaving empty subdirectories.
    // Only accept a completely empty tree. Never follow links or remove files.
    const empty = [];
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      if (data.kind !== 'project') collision();
      const inspect = dir => {
        if (!fs.lstatSync(dir).isDirectory()) collision();
        for (const name of fs.readdirSync(dir)) inspect(path.join(dir, name));
        empty.push(dir);
      };
      inspect(target);
    }
    if (data.kind === 'todo' && activeTodoIds.some(id => data.todo_ids.includes(id))) fail(409, 'A to-do with this ID already exists. Nothing was overwritten.');
    if (data.kind !== 'project' && !this.projects().some(project => project.slug === data.project)) fail(409, 'Restore or recreate the parent project first.');
    const payload = path.join(folder, data.kind === 'entry' ? 'entry.md' : data.kind === 'todo' ? 'todo.md' : 'project');
    if (!fs.existsSync(payload)) fail(404, 'The deleted files are missing.');
    const reviewTarget = data.review_original_path && path.join(projectRoot, 'reviews', data.note_ids[0] + '.review.md');
    if (reviewTarget && (data.review_original_path !== path.relative(this.content, reviewTarget) || fs.existsSync(reviewTarget) || !fs.existsSync(path.join(folder, 'review.md')))) fail(409, 'The paired review cannot be restored without overwriting an existing file.');
    if (reviewTarget && fs.existsSync(path.dirname(reviewTarget)) && fs.lstatSync(path.dirname(reviewTarget)).isSymbolicLink()) fail(403, 'Review paths cannot be symbolic links.');
    let todoRaw;
    if (data.kind === 'todo') {
      const stat = fs.lstatSync(payload);
      if (!stat.isFile() || stat.isSymbolicLink()) fail(400, 'Invalid deleted to-do file.');
      todoRaw = fs.readFileSync(payload, 'utf8');
      const saved = matter(todoRaw, {}).data, deadline = saved.deadline instanceof Date ? saved.deadline.toISOString().slice(0, 10) : saved.deadline;
      if (saved.type !== 'todo' || saved.id !== data.todo_ids[0] || saved.project !== data.project || typeof saved.title !== 'string' || !saved.title.trim() || saved.title.length > 250 || /[\r\n]/.test(saved.title) || !validDeadline(deadline)) fail(400, 'Invalid deleted to-do metadata.');
    }
    let ancestor = path.dirname(target);
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    const boundary = fs.realpathSync(data.kind === 'project' ? this.content : projectRoot), realAncestor = fs.realpathSync(ancestor);
    if (realAncestor !== boundary && !realAncestor.startsWith(boundary + path.sep)) fail(403, 'The restore path is outside the notebook.');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    for (const dir of empty) {
      try { fs.rmdirSync(dir); } // Refuses any concurrent arrival.
      catch (error) {
        if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) collision();
        throw error;
      }
    }
    // A restored task gets a fresh file identity so an older deletion preview
    // cannot remove it again, even when its Markdown is unchanged.
    if (data.kind === 'todo') atomicWrite(target, todoRaw, 0o644);
    else moveSavedPath(payload, target);
    if (reviewTarget) { fs.mkdirSync(path.dirname(reviewTarget), { recursive: true }); moveSavedPath(path.join(folder, 'review.md'), reviewTarget); }
    fs.rmSync(folder, { recursive: true });
    this.lastScan = 0;
    for(const id of data.note_ids || []) {
      const note=this.get(id);if(note.type==='overview'||note.entry_code)continue;
      const parsed=matter(note.raw);Object.assign(parsed.data,this.codes.data(parsed.data,note.project,note.type));
      atomicWrite(note.file,matter.stringify(parsed.content,parsed.data),0o644);this.lastScan=0;
    }
    return { restored: true, kind: data.kind, project: data.project, id: data.kind === 'entry' ? data.note_ids[0] : data.kind === 'todo' ? data.todo_ids[0] : undefined };
  }
  history(id) {
    this.get(id);
    const output = [];
    for (const kind of ['history', 'recovery']) {
      const dir = path.join(this.state, kind, id); if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.md'))) {
        const raw = fs.readFileSync(path.join(dir, name), 'utf8');
        output.push({ key: `${kind}/${name}`, date: fs.statSync(path.join(dir, name)).mtime.toISOString(), preview: raw.slice(0, 160), kind });
      }
    }
    return output.sort((a, b) => b.date.localeCompare(a.date));
  }
  historyRaw(id, key) {
    this.get(id);
    if (!/^(history|recovery)\/[a-zA-Z0-9_.-]+\.md$/.test(key)) fail(400, 'Invalid revision.');
    const [kind, name] = key.split('/');
    const file = path.join(this.state, kind, id, name);
    if (!fs.existsSync(file)) fail(404, 'Revision not found.');
    return fs.readFileSync(file, 'utf8');
  }
  attachment(id, relative) {
    const note = this.get(id), root = fs.realpathSync(this.projectRoot(note.project));
    if (typeof relative !== 'string' || relative.includes('\0')) fail(400, 'Invalid file path.');
    let file; try { file = fs.realpathSync(path.resolve(path.dirname(note.file), relative)); } catch { fail(404, 'File not found.'); }
    if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile()) fail(403, 'This file is outside the project.');
    if (isJournalNotePath(path.relative(this.root, file).split(path.sep).join('/'))) fail(404, 'File not found.');
    return file;
  }
}
