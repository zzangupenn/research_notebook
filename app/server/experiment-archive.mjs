import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail, moveSavedPath } from './storage.mjs';
import { attachmentLimit, attachmentTypes } from '../attachments.mjs';
import { validDeadline } from '../todos.mjs';
import { experimentReportFilename } from '../experiment-journal.mjs';

export const journalId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const journalProject = /^[a-z0-9][a-z0-9_-]{0,99}$/;
export const journalHash = /^[a-f0-9]{64}$/;
export const maxReportMarkdown = 512 * 1024;
export const maxCombinedMarkdown = 2 * maxReportMarkdown + 4096;
export const reportMarkdownType = 'text/markdown';
export const reportHtmlType = 'text/html';
const mimeTypes = { ...attachmentTypes, '.avif': 'image/avif' };
const archiveKinds = ['progress', 'analysis', 'report'];
const manifestName = '_bundle.md';
const publicationName = '_publication.md';
const publicationSources = ['completed', 'analysis', 'revision', 'backfill', 'recovered'];
const parser = new MarkdownIt({ html: false, linkify: true });

function allowedRelative(value) {
  return typeof value === 'string' && value.length <= 700 && !/[\\\p{Cc}]/u.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !/\.(?:tmp|swp)$/i.test(part));
}
export function protectedReportPath(root, relative, { create = false, directory = false } = {}) {
  if (!allowedRelative(relative)) fail(403, 'Invalid report path.');
  const parts = relative.split('/');
  let target = root;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) target = path.join(target, parts[i]);
    const isDir = i < parts.length - 1 || directory;
    let stat;
    try { stat = fs.lstatSync(target); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) fail(404, 'The report file is unavailable.');
      if (isDir) fs.mkdirSync(target, { mode: 0o700 });
      continue;
    }
    if (!(isDir ? stat.isDirectory() : stat.isFile())) fail(403, 'Invalid report path.');
  }
  return target;
}

export function reportAsset(value, parent) {
  if (typeof value !== 'string' || /[?#]/.test(value)) return null;
  let relative;
  try { relative = decodeURIComponent(value).replace(/^(?:\.\/)+/, ''); } catch { return null; }
  if (parent) {
    if (relative.startsWith('/') || /[\\\p{Cc}]/u.test(relative)) return null;
    relative = path.posix.join(path.posix.dirname(parent), relative);
    if (!relative.startsWith('attachments/')) return null;
  }
  return assetForPath(relative);
}
function assetForPath(relative) {
  if (!allowedRelative(relative)) return null;
  const ext = path.extname(relative).toLowerCase();
  if (relative.startsWith('attachments/')) {
    if (ext === '.md') return { relative, type: reportMarkdownType };
    if (ext === '.html' || ext === '.htm') return { relative, type: reportHtmlType };
  }
  return Object.hasOwn(mimeTypes, ext) ? { relative, type: mimeTypes[ext] } : null;
}

export function readReportFile(file, limit = maxReportMarkdown) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) fail(413, 'The report exceeds its file size limit.');
    const buffer = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, buffer, 0, buffer.length);
    if (count !== stat.size) fail(422, 'The report changed during the read. Try again.');
    return buffer.subarray(0, count).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function copyAsset(source, destination, limit = attachmentLimit) {
  const sourceFd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let destinationFd;
  try {
    const before = fs.fstatSync(sourceFd, { bigint: true });
    if (!before.isFile()) fail(403, 'Invalid report asset.');
    if (before.size > BigInt(limit)) fail(413, 'The report asset exceeds its file size limit.');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    destinationFd = fs.openSync(destination, 'wx', 0o644);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(Number(before.size) + 1, 1024 * 1024));
    let size = 0, bytes;
    while ((bytes = fs.readSync(sourceFd, buffer)) > 0) {
      size += bytes;
      if (size > limit) fail(413, 'The report asset exceeds its file size limit.');
      const chunk = buffer.subarray(0, bytes);
      hash.update(chunk);
      let offset = 0;
      while (offset < bytes) offset += fs.writeSync(destinationFd, chunk, offset, bytes - offset);
    }
    const after = fs.fstatSync(sourceFd, { bigint: true });
    if (BigInt(size) !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) fail(422, 'The report asset changed while copying.');
    fs.fsyncSync(destinationFd);
    syncDir(path.dirname(destination));
    return { size, hash: hash.digest('hex') };
  } finally {
    if (destinationFd !== undefined) fs.closeSync(destinationFd);
    fs.closeSync(sourceFd);
  }
}

export function referencedAssets(body, parent) {
  const result = new Map();
  function visit(tokens) {
    for (const token of tokens) {
      const url = token.type === 'image' ? token.attrGet('src') : token.type === 'link_open' ? token.attrGet('href') : null;
      if (url && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(url)) {
        const asset = reportAsset(url, parent);
        if (asset) result.set(asset.relative, asset);
      }
      if (token.children) visit(token.children);
    }
  }
  visit(parser.parse(body, {}));
  return [...result.values()].sort((a, b) => a.relative.localeCompare(b.relative, 'en'));
}
const manifestHash = manifest => digest(JSON.stringify({
  markdown: manifest.markdown,
  assets: manifest.assets.map(asset => [asset.path, asset.size, asset.hash]),
  warnings: manifest.warnings.map(warning => [warning.path, warning.reason]),
}));
const markdownSizeWarning = 'over 512 KiB';
const warningReasons = new Map([[403, 'unavailable'], [404, 'missing'], [413, 'over 50 MiB'], [422, 'changed during publication']]);

export function isJournalArchivePath(name) {
  if (!name.startsWith('content/_experiment-archive/')) return false;
  const [, , project, date, id, kind, revision, ...parts] = name.split('/');
  const file = parts.join('/');
  const markdown = parts.length === 1 && file.endsWith('.md') && allowedRelative(file) && Buffer.byteLength(file) <= 214;
  if (!journalProject.test(project || '') || !validDeadline(date) || !journalId.test(id || '')
    || !archiveKinds.includes(kind) || !journalHash.test(revision || '')
    || !(markdown || assetForPath(file))) fail(422, 'Invalid experiment archive path.');
  return true;
}

export class ExperimentArchive {
  constructor(content) { this.root = path.join(content, '_experiment-archive'); }
  prefix(row, kind, date) {
    if (!journalProject.test(row.project) || !journalId.test(row.id) || !archiveKinds.includes(kind) || !validDeadline(date)) fail(422, 'Invalid archive location.');
    return `${row.project}/${date}/${row.id}/${kind}`;
  }
  revisionDirectory(row, kind, pointer, revision = pointer?.revision) {
    if (!pointer || !journalHash.test(revision || '')) fail(404, 'Archived report revision not found.');
    return this.prefix(row, kind, pointer.date) + '/' + revision;
  }
  reportFilename(folder, row, kind) {
    const filename = experimentReportFilename(row.title, kind);
    const named = path.join(folder, filename);
    if (filename === 'report.md' || fs.lstatSync(named, { throwIfNoEntry: false })) return filename;
    return fs.existsSync(path.join(folder, 'report.md')) ? 'report.md' : filename;
  }
  bundle(row, kind, pointer, revision = pointer?.revision) {
    const relative = this.revisionDirectory(row, kind, pointer, revision);
    const folder = protectedReportPath(this.root, relative, { directory: true });
    const manifest = matter(readReportFile(protectedReportPath(folder, manifestName), maxReportMarkdown)).data;
    if (manifest.version !== 1 || !journalHash.test(manifest.markdown || '') || !Array.isArray(manifest.assets) || !Array.isArray(manifest.warnings)
      || manifest.assets.some(item => !item || !assetForPath(item.path) || !journalHash.test(item.hash || '') || !Number.isInteger(item.size) || item.size < 0 || item.size > attachmentLimit)
      || manifest.warnings.some(item => !item || !assetForPath(item.path) || ![...warningReasons.values(), markdownSizeWarning, 'case-conflicting path'].includes(item.reason))
      || manifestHash(manifest) !== revision) fail(422, 'The archived report manifest is invalid.');
    return { folder, manifest, revision, kind, filename: this.reportFilename(folder, row, kind) };
  }
  revisions(row, kind, pointer) {
    const revisions = new Set([pointer.revision]);
    let directory;
    try { directory = protectedReportPath(this.root, this.prefix(row, kind, pointer.date), { directory: true }); }
    catch (error) { if (error.status === 404) return [...revisions]; throw error; }
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      if (item.isDirectory() && journalHash.test(item.name)) revisions.add(item.name);
    }
    return [...revisions];
  }
  publication(bundle) {
    try {
      const file = protectedReportPath(bundle.folder, publicationName);
      const { data } = matter(readReportFile(file, 4096));
      if (data.version !== 1 || data.revision !== bundle.revision || typeof data.capturedAt !== 'string'
        || !Number.isFinite(Date.parse(data.capturedAt)) || !publicationSources.includes(data.provenance)) return null;
      return { capturedAt: data.capturedAt, provenance: data.provenance,
        ...(['live', 'analysis', 'migration'].includes(data.change) && { change: data.change }) };
    } catch (error) {
      if (error.status || error.code === 'ENOENT' || error.name === 'YAMLException') return null;
      throw error;
    }
  }
  versionMetadata(bundle, pointer) {
    const metadata = this.publication(bundle);
    if (bundle.revision !== pointer.revision) return metadata;
    return { capturedAt: pointer.capturedAt, provenance: pointer.provenance,
      ...(metadata?.change && { change: metadata.change }) };
  }
  versions(row, kind, pointer) {
    if (!pointer) return [];
    return this.revisions(row, kind, pointer).map(revision => {
      const current = revision === pointer.revision;
      let metadata = current ? pointer : null, available = false;
      try {
        const bundle = this.bundle(row, kind, pointer, revision);
        metadata = this.versionMetadata(bundle, pointer);
        protectedReportPath(bundle.folder, bundle.filename);
        this.ensureMedia(bundle);
        available = true;
      } catch (error) {
        if (!error.status && error.code !== 'ENOENT') throw error;
      }
      return { revision, current, available, capturedAt: metadata?.capturedAt || null, provenance: metadata?.provenance || null, ...(metadata?.change && { change: metadata.change }) };
    }).sort((a, b) => Number(b.current) - Number(a.current) || (b.capturedAt || '').localeCompare(a.capturedAt || '') || a.revision.localeCompare(b.revision));
  }
  writePublication(folder, revision, metadata) {
    atomicWrite(path.join(folder, publicationName), matter.stringify('# Archived experiment publication\n', { version: 1, revision, ...metadata }), 0o644);
  }
  backfillPublications(row, kind, pointer) {
    if (!pointer) return 0;
    let added = 0;
    for (const revision of this.revisions(row, kind, pointer)) {
      let bundle;
      try { bundle = this.bundle(row, kind, pointer, revision); }
      catch (error) { if (error.status === 404) continue; throw error; }
      const publication = path.join(bundle.folder, publicationName);
      if (fs.existsSync(publication)) continue;
      const metadata = revision === pointer.revision ? { capturedAt: pointer.capturedAt, provenance: pointer.provenance, ...('change' in (this.publication(bundle) || {}) && { change: this.publication(bundle).change }) }
        : { capturedAt: fs.statSync(path.join(bundle.folder, manifestName)).mtime.toISOString(), provenance: 'recovered' };
      this.writePublication(bundle.folder, revision, metadata);
      added++;
    }
    return added;
  }
  nameExistingReport(row, kind, bundle) {
    const filename = experimentReportFilename(row.title, kind);
    if (filename === bundle.filename) return false;
    const markdown = this.markdown(bundle);
    const target = protectedReportPath(bundle.folder, filename, { create: true });
    atomicWrite(target, markdown, 0o644);
    return true;
  }
  publish(row, kind, { date, markdown, body, getAsset, previous, beforeCommit, publication }) {
    const parent = protectedReportPath(this.root, this.prefix(row, kind, date), { create: true, directory: true });
    const staging = path.join(parent, randomUUID() + '.tmp');
    fs.mkdirSync(staging, { mode: 0o700 });
    const manifest = { version: 1, markdown: digest(markdown), assets: [], warnings: [] };
    const filename = experimentReportFilename(row.title, kind);
    try {
      const seen = new Set([manifestName, filename.normalize('NFC').toLowerCase()]);
      const pending = referencedAssets(body), visited = new Set();
      for (const asset of pending) {
        const relative = asset.relative;
        if (visited.has(relative)) continue;
        visited.add(relative);
        if (visited.size > 3000) fail(413, 'The report links to too many archive files.');
        const isMarkdown = asset.type === reportMarkdownType;
        const folded = relative.normalize('NFC').toLowerCase();
        if (seen.has(folded)) { manifest.warnings.push({ path: relative, reason: 'case-conflicting path' }); continue; }
        seen.add(folded);
        const target = path.join(staging, relative);
        try {
          let source;
          try { source = getAsset(relative); }
          catch (error) {
            if (!previous || error.status !== 404) throw error;
            const old = previous.manifest.assets.find(item => item.path === relative);
            if (!old) throw error;
            source = protectedReportPath(previous.folder, relative);
          }
          const metadata = copyAsset(source, target, isMarkdown ? maxReportMarkdown : attachmentLimit);
          if (isMarkdown) pending.push(...referencedAssets(readReportFile(target), relative));
          manifest.assets.push({ path: relative, ...metadata });
        } catch (error) {
          const reason = isMarkdown && error.status === 413 ? markdownSizeWarning
            : warningReasons.get(error.status) || (error.code === 'ENOENT' && 'missing');
          if (!reason) throw error;
          fs.rmSync(target, { force: true });
          manifest.warnings.push({ path: relative, reason });
        }
      }
      const manifestText = matter.stringify('# Archived experiment artifact\n', manifest);
      if (Buffer.byteLength(manifestText) > maxReportMarkdown) fail(413, 'The report links to too many archive files.');
      const revision = manifestHash(manifest);
      const pointer = { date, revision };
      beforeCommit?.(pointer);
      if (fs.existsSync(path.join(parent, revision))) {
        const existing = this.bundle(row, kind, pointer);
        this.markdown(existing);
        this.ensureMedia(existing);
        this.nameExistingReport(row, kind, existing);
        return pointer;
      }
      atomicWrite(path.join(staging, filename), markdown, 0o644);
      atomicWrite(path.join(staging, manifestName), manifestText, 0o644);
      this.writePublication(staging, revision, publication);
      moveSavedPath(staging, path.join(parent, revision));
      syncDir(parent);
      return pointer;
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  markdown(bundle) {
    const markdown = readReportFile(protectedReportPath(bundle.folder, bundle.filename), bundle.kind === 'report' ? maxCombinedMarkdown : maxReportMarkdown);
    if (digest(markdown) !== bundle.manifest.markdown) fail(422, 'The archived Markdown failed verification.');
    return markdown;
  }
  asset(bundle, asset) {
    const item = bundle.manifest.assets.find(record => record.path === asset.relative);
    if (!item) fail(404, 'This file was not included in the archive.');
    const file = protectedReportPath(bundle.folder, asset.relative);
    if (fs.statSync(file).size !== item.size) fail(422, 'The archived asset failed verification.');
    return { file, type: asset.type, hash: item.hash };
  }
  ensureMedia(bundle) {
    for (const item of bundle.manifest.assets) this.asset(bundle, assetForPath(item.path));
  }
}
