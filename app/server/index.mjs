import {entrySections,appendEntryText,entryWordCount,renderEntrySections} from './entry-appendix.mjs';
import { reviewDisplayMarkdown } from '../reviews.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID as cryptoNumberRequest, createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { Hocuspocus } from '@hocuspocus/server';
import * as Y from 'yjs';
import matter from './markdown.mjs';
import { entryHighlights } from './highlights.mjs';
import MarkdownIt from 'markdown-it';
import texmath from 'markdown-it-texmath';
import katex from 'katex';
import sanitizeHtml from 'sanitize-html';
import { attachmentTypes, videoTypes, attachmentLimit, attachmentMarkdown } from '../attachments.mjs';
import { installVideoMarkdown, embedVideoLinks } from './video-markdown.mjs';
import { entryExcerpt } from './entry-excerpt.mjs';
import { NotebookStore, atomicWrite, recordDiskImport, digest, replaceText, slugify, fail, today } from './storage.mjs';
import { lookupPaperSource } from './paper-source.mjs';
import { compareNotes } from '../note-order.mjs';
import { DashboardFeeds } from './dashboard-feeds.mjs';
import { readCodexUsage, refreshCodexUsage } from './codex-usage.mjs';
import { notebookMcp, MAX_TOOL_ATTACHMENT } from './notebook-mcp.mjs';
import { ToolRequests } from './tool-requests.mjs';
import { ExperimentJournal, mountExperimentJournal, journalReplicaPath, decodeJournal } from './experiment-journal.mjs';
import { isJournalNotePath, journalNoteLimit } from '../experiment-journal.mjs';
import { isJournalArchivePath } from './experiment-archive.mjs';
import { TodoStore } from './todos.mjs';
import { validDeadline } from '../todos.mjs';
import { hostIdentity } from './host-identity.mjs';
import { ReplicaCoordinator } from './replica-coordinator.mjs';
import { Replica, fileAt, hashOf } from './replica.mjs';
import { validProjectColor } from '../project-colors.mjs';
import { syncSummary } from '../sync-status.mjs';
import { blockedDevice, forwardedAddress } from './device-access.mjs';
import { installPreviewSourceMapping, previewTokens } from './preview-source.mjs';
import { watchNotebookFiles, contentWatchIgnored } from './file-watch.mjs';
import { createPdfExporter, entryPdfHTML } from './entry-pdf.mjs';
import { ResourceStore, resourceBridge } from './resources.mjs';
import { mountFileArchive } from './file-archive.mjs';
import { readConferences } from './conferences.mjs';
import { ReviewStore, decodeReview } from './reviews.mjs';
import { VersionStore, validateVersionImport } from './versions.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookieValue = (header, name) => (header || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1);
const execFile = promisify(execFileCallback);
const gzipManifest = promisify(gzip);

export async function startNotebook(options = {}) {
  const root = path.resolve(options.root || process.env.NOTEBOOK_ROOT || defaultRoot);
  const port = options.port ?? Number(process.env.PORT || 4177);
  const host = options.host || process.env.HOST || '127.0.0.1';
  const identity=hostIdentity(root,options);
  const store = new NotebookStore(root), configFile = path.join(root, 'config/access.json');
  const todos = new TodoStore(store, options.todoNow), toolRequests = new ToolRequests(store.state);
  const journal = new ExperimentJournal(store, { now: options.journalNow, combined: options.journalCombined });
  const dashboardFeeds = new DashboardFeeds(store, options.dashboardFetch);
  const exportPdf = options.pdfExport || createPdfExporter();
  const resources = new ResourceStore(root, options.resourceCollectorId);
  const resourceControl = options.resourceControl || (action => resourceBridge(root, action));
  let syncApplying = false;
  const reviewAuthority = () => identity.id==='linux' && (options.reviewAuthority ?? true);
  store.codes.host=identity.id;
  if(store.codes.policy()&&!identity.explicit)throw new Error('Migrated notebooks require explicit config/host.json identity.');
  if(identity.id==='white'&&!identity.staged&&!store.codes.policy())throw new Error('White requires a migrated allocation policy before becoming writable.');
  const writePaused=()=>identity.staged||fs.existsSync(path.join(root,'config/write-pause.json'));
  function assertWritesEnabled(){if(writePaused())fail(423,'Notebook writes are paused for maintenance. Reads remain available.');}
  const versions = new VersionStore(store, { host: identity.id, now: options.reviewNow }); store.versions = versions;
  const reviews = new ReviewStore(store, {
    versions, now: options.reviewNow, idleMs: options.reviewIdleMs || 180000,
    onLock: id => { const rec=store.records.get(id); rec?.doc?.broadcastStateless(JSON.stringify({type:'locked',message:'This entry is locked by an active review. Use Review for proposer edits or an explicit owner correction.'})); if(rec)hocuspocus.closeConnections(liveName(rec)); },
    readEntry: (id, actor) => noteJSON(authorizeNote({ actor, params: { id } }), true),
    editEntry: (input, actor, reviewGuard) => editNote({ actor, params: { id: input.id }, body: { ...input, expectedHash: input.entryExpectedHash }, reviewGuard }),
    authorize: (actor, id, write) => { const note=store.get(id); check(actor,note.project,write); if(actor.role==='reader'&&note.status!=='published')fail(404,'Note not found.'); },
    writable: () => reviewAuthority() && !syncApplying && !writePaused(),
  });
  store.beforePersist = (id,raw,rec) => { if(!rec.importing && !rec.numberMigration && raw!==rec.raw)assertWritesEnabled(); if(!rec.writePermit && !(rec.importing && !reviewAuthority())) reviews.assertEntryWritable(id); };
  if (!fs.existsSync(configFile)) atomicWrite(configFile, JSON.stringify({ owner: process.env.NOTEBOOK_OWNER || '', members: {} }, null, 2) + '\n');
  const access = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  function secret(name) { const f = path.join(store.state, name); if (!fs.existsSync(f)) atomicWrite(f, randomBytes(32).toString('base64url') + '\n'); return fs.readFileSync(f, 'utf8').trim(); }
  const localKey = secret('local-login.key'), assistantKey = secret('assistant.key');
  const origins = new Set(options.origins || (process.env.NOTEBOOK_ORIGINS || `http://127.0.0.1:${port},http://localhost:${port}`).split(',').map(s => s.trim()).filter(Boolean));
  const loginCookie = 'notebook_session';
  const makeCookie = () => { const stamp = String(Date.now()); return `${stamp}.${createHmac('sha256', localKey).update(stamp).digest('hex')}`; };
  const goodCookie = value => { if (!value) return false; const [stamp, mac] = value.split('.'); return /^\d+$/.test(stamp) && Date.now() - Number(stamp) < 12 * 3600000 && Number(stamp) <= Date.now() && equal(mac, createHmac('sha256', localKey).update(stamp).digest('hex')); };
  function authenticate(headers) {
    const get = name => headers instanceof Headers ? headers.get(name) : headers[name];
    const conf = access(), deviceAddress = forwardedAddress(headers);
    if (blockedDevice(headers, conf)) return null;
    const bearer = get('authorization')?.replace(/^Bearer /i, '');
    if (equal(bearer, localKey)) return { login: conf.owner || 'local-owner', name: 'You', role: 'owner', projects: ['*'], via: 'token', deviceAddress };
    if (equal(bearer, assistantKey)) return { login: 'notebook-assistant', name: 'Assistant', role: 'editor', projects: ['*'], via: 'token', deviceAddress };
    const login = get('tailscale-user-login');
    if (login) {
      if (conf.owner && login === conf.owner) return { login, name: get('tailscale-user-name') || login, role: 'owner', projects: ['*'], via: 'tailnet', deviceAddress };
      const member = conf.members?.[login];
      if (member && ['reader', 'editor'].includes(member.role)) return { login, name: get('tailscale-user-name') || login, projects: member.projects || [], role: member.role, via: 'tailnet', deviceAddress };
      return null;
    }
    if (goodCookie(cookieValue(get('cookie'), loginCookie))) return { login: conf.owner || 'local-owner', name: 'You', role: 'owner', projects: ['*'], via: 'cookie', deviceAddress };
    return null;
  }
  function check(actor, project, write = false) {
    if (!actor) fail(401, 'Sign in to your notebook.');
    if (actor.role !== 'owner' && !actor.projects.includes('*') && !actor.projects.includes(project)) fail(403, 'You do not have access to this project.');
    if (write && actor.role === 'reader') fail(403, 'This account has read-only access.');
  }
  const permitted = (actor, project) => { try { check(actor, project); return true; } catch { return false; } };
  function freshActor(actor) {
    if (!actor || (actor.deviceAddress && blockedDevice({ 'x-forwarded-for': actor.deviceAddress }, access()))) return null;
    if (actor.via !== 'tailnet') return actor;
    return authenticate({ 'tailscale-user-login': actor.login, 'tailscale-user-name': actor.name, 'x-forwarded-for': actor.deviceAddress || undefined });
  }
  const markdown = new MarkdownIt({ html: false, linkify: true, typographer: false }).use(texmath, { engine: katex, delimiters: 'dollars', katexOptions: { throwOnError: false, trust: false, output: 'html' } });
  installPreviewSourceMapping(markdown);
  installVideoMarkdown(markdown);
  function render(raw, id, {entry=false, linkFor, lazyImages=false, analysisLine}={}) {
    const tokens = previewTokens(markdown, raw);
    if (analysisLine !== undefined) {
      tokens.find(token => token.type === 'hr' && token.level === 0 && token.map?.[0] === analysisLine)
        ?.attrSet('class', 'journal-analysis-start');
    }
    const link = linkFor || (url => {
      if (/^(https?:|mailto:|#)/i.test(url)) return url;
      if (/^[a-z]+:/i.test(url) || url.startsWith('//')) return '#';
      return `/api/notes/${encodeURIComponent(id)}/file?path=${encodeURIComponent(url)}`;
    });
    const visit = list => { for (const t of list) { if (t.type === 'image') {
      t.attrSet('src', link(t.attrGet('src') || ''));
      if (lazyImages) { t.attrSet('loading', 'lazy'); t.attrSet('decoding', 'async'); }
    } if (t.type === 'link_open') { t.attrSet('href', link(t.attrGet('href') || '')); t.attrSet('target', '_blank'); t.attrSet('rel', 'noopener noreferrer'); } if (t.children) visit(t.children); } };
    embedVideoLinks(tokens, link);
    visit(tokens);
    return sanitizeRendered(entry?renderEntrySections(markdown,tokens):markdown.renderer.render(tokens, markdown.options, {}));
  }
  function sanitizeRendered(html) {
    return sanitizeHtml(html, {
      allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'video', 'input', 'section', 'eq', 'eqn', 'details', 'summary'],
      allowedAttributes: { ...sanitizeHtml.defaults.allowedAttributes, '*': ['class', 'data-source-from', 'data-source-to', 'data-source-kind'], a: ['href', 'target', 'rel', 'download'], img: ['src', 'alt', 'title', 'loading', 'decoding'], video: ['src', 'controls', 'playsinline', 'preload', 'aria-label'], span: ['class', 'style', 'aria-hidden'], input: ['type', 'checked', 'disabled'], th: ['style'], td: ['style'] },
      allowedSchemes: ['http', 'https', 'mailto'],
      allowedStyles: { '*': { color: [/^#[0-9a-f]+$/i], 'text-align': [/^(left|right|center)$/], 'vertical-align': [/^-?[\d.]+em$/], height: [/^[\d.]+em$/], width: [/^[\d.]+em$/], 'min-width': [/^[\d.]+em$/], top: [/^-?[\d.]+em$/], left: [/^-?[\d.]+em$/], 'margin-left': [/^-?[\d.]+em$/], 'margin-right': [/^-?[\d.]+em$/], 'padding-left': [/^-?[\d.]+em$/], 'border-bottom-width': [/^[\d.]+em$/], 'border-right-width': [/^[\d.]+em$/], position: [/^(relative|absolute)$/] } },
    });
  }
  const liveName = rec => `${rec.id}@${rec.epoch}`;
  const retiredSessions = new Set();
  function fromName(name) {
    if (retiredSessions.has(name)) fail(410, 'This entry was deleted. Open it again after restoring.');
    const [id, epoch] = name.split('@'); const rec = store.record(id);
    if (epoch !== rec.epoch) fail(409, 'The document session changed. Reload to reconnect; your pending text is kept locally.');
    return rec;
  }
  const hocuspocus = new Hocuspocus({
    quiet: true, debounce: 500, maxDebounce: 1500, timeout: 90000,
    async onAuthenticate({ documentName, context, connectionConfig }) {
      const rec = fromName(documentName), note = store.get(rec.id), actor = freshActor(context.actor);
      check(actor, note.project);
      if (rec.lease || rec.conflict) fail(423, 'The document is paused for a file edit or conflict.');
      connectionConfig.readOnly = actor.role === 'reader' || !!reviews.active(note.id); return { actor };
    },
    async beforeHandleMessage({ documentName, context }) {
      if (writePaused())assertWritesEnabled();
      if (syncApplying) fail(423, 'A synchronized revision is being saved. Try again shortly.');
      const rec = fromName(documentName); check(freshActor(context.actor), store.get(rec.id).project);
      if (rec.lease || rec.conflict) fail(423, 'This document is paused.');
    },
    async onLoadDocument({ documentName, document }) {
      const rec = fromName(documentName); Y.applyUpdate(document, rec.update); rec.doc = document; return document;
    },
    async onChange({ documentName, document, context }) {
      if (retiredSessions.has(documentName)) return;
      const rec = fromName(documentName);
      if (rec.importing || rec.normalizingPin) return;
      if (reviews.active(rec.id) && !rec.writePermit && !rec.importing && document.getText('markdown').toString() !== rec.raw) {
        rec.normalizingPin=true; try { document.transact(()=>replaceText(document,rec.raw)); } finally { rec.normalizingPin=false; }
        document.broadcastStateless(JSON.stringify({type:'locked',message:'Active review: use the claimed proposer edit operation.'})); return;
      }
      rec.lastEditor=freshActor(context?.actor)?.login || 'browser';
      try { store.persist(rec.id, document); document.broadcastStateless(JSON.stringify({ type: 'saved', hash: rec.hash, at: rec.savedAt })); }
      catch (error) { document.broadcastStateless(JSON.stringify({ type: 'save-error', message: error.message, conflict: !!rec.conflict })); }
    },
    async onStoreDocument({ documentName, document }) {
      if (retiredSessions.has(documentName)) return;
      const rec = fromName(documentName);
      if (!rec.lease && !rec.conflict) { try { store.persist(rec.id, document); } catch {} }
    },
  });
  const direct = new Map();
  async function live(id) {
    const rec = store.record(id), name = liveName(rec);
    if (!direct.has(name)) direct.set(name, hocuspocus.openDirectConnection(name, { actor: { login: 'system', role: 'owner', projects: ['*'] } }).catch(error => { direct.delete(name); throw error; }));
    const connection = await direct.get(name);
    if (retiredSessions.has(name) || store.records.get(id) !== rec) fail(410, 'This editing session was deleted. Reload the notebook.');
    return connection.document;
  }
  function noteSnapshot(note, track = false) {
    const rec = store.records.get(note.id) || (track ? store.record(note.id) : { hash: note.hash, savedAt: note.updated });
    const raw = rec.doc?.getText('markdown').toString() ?? note.raw;
    return { rec, raw };
  }
  function noteMetadata(note, raw) {
    try { return matter(raw); }
    catch { return { data: note, content: note.body }; }
  }
  function noteOrder(note, data, updated) {
    const pinTime = data.pinned_at instanceof Date ? data.pinned_at.getTime() : Date.parse(data.pinned_at || '');
    return {
      id: note.id,
      date: data.date instanceof Date ? data.date.toISOString().slice(0, 10) : String(data.date || note.date),
      pinned: !!data.pinned,
      pinnedAt: data.pinned && Number.isFinite(pinTime) ? new Date(pinTime).toISOString() : null,
      updated,
    };
  }
  function noteJSON(note, includeRaw = false, { includeExcerpts = true, includeHtml = includeRaw, snapshot, parsed } = {}) {
    const { rec, raw } = snapshot || noteSnapshot(note, includeRaw);
    const { data } = parsed || noteMetadata(note, raw);
    const reviewLocked = !!reviews.active(note.id);
    const response = { ...noteOrder(note, data, rec.savedAt), entryCode: data.entry_code || null, entryCodePending: !data.entry_code && !!data.entry_code_pending, entryCodeAliases: data.entry_code_aliases || [], title: String(data.title || note.title), project: note.project, type: note.type, status: String(data.status || 'draft'), tags: Array.isArray(data.tags) ? data.tags.map(String) : [], author: String(data.author || ''), relativePath: note.relativePath, hash: raw === note.raw ? note.hash : digest(raw), savedHash: rec.hash, documentName: rec.epoch ? liveName(rec) : undefined, locked: !!rec.lease || reviewLocked, reviewLocked, conflict: !!rec.conflict };
    if (note.type === 'paper') {
      response.authors = Array.isArray(data.authors) ? data.authors.map(String).join(', ') : String(data.authors || ''); response.venue = String(data.venue || ''); response.year = String(data.year || ''); response.doi = String(data.doi || ''); response.pdf_url = String(data.pdf_url || ''); response.pdf_file = String(data.pdf_file || ''); response.scholar_url = String(data.scholar_url || '');
      response.source_url = /^https?:\/\//i.test(data.source_url || '') ? String(data.source_url) : ''; response.source_lookup = data.source_lookup || null;
      response.paperUrl = data.pdf_file ? `/api/notes/${note.id}/file?path=${encodeURIComponent(data.pdf_file)}` : /^https?:\/\//i.test(data.pdf_url || '') ? data.pdf_url : null;
    }
    if (includeExcerpts || includeRaw) {
      const parts = entrySections(markdown, raw);
      if (includeExcerpts) {
        response.excerpt = parts.main.replace(/^#+\s+.*\n/, '').replace(/[#*`\[\]>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 210);
        response.excerptHtml = sanitizeRendered(entryExcerpt(markdown, parts.main));
        response.wordCount = entryWordCount(parts.main);
      }
      if (includeRaw) {
        response.raw = raw;
        response.metadata = data;
        response.appendix = { exists: parts.exists, markdown: parts.appendix };
      }
    }
    if (includeHtml) response.html = render(raw, note.id, { entry: note.type !== 'overview' });
    return response;
  }
  const app = express(); app.disable('x-powered-by');
  const server = http.createServer(app);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self' chrome-extension://dahenjhkoodjbpjheillcadbppiidmhp");
    if (blockedDevice(req.headers, access())) return res.status(403).json({ error: 'This device no longer has notebook access.' });
    const origin = req.get('origin');
    const readerFile = req.method === 'GET' && req.path.endsWith('/file') && origin === 'chrome-extension://dahenjhkoodjbpjheillcadbppiidmhp';
    if (origin && !origins.has(origin) && !readerFile) return res.status(403).json({ error: 'This origin is not allowed.' });
    req.actor = authenticate(req.headers); next();
  });
  app.use('/mcp', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.post('/api/session', (req, res) => {
    if (!equal(req.body.key, localKey)) return res.status(401).json({ error: 'Invalid local access link.' });
    if (!req.get('origin') || !origins.has(req.get('origin'))) return res.status(403).json({ error: 'Open the local sign-in link in your browser.' });
    res.setHeader('Set-Cookie', `${loginCookie}=${makeCookie()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.get('host')?.includes('.ts.net') ? '; Secure' : ''}`);
    res.json({ ok: true });
  });
  app.get('/api/session', (req, res) => res.json({ authenticated: !!req.actor, user: req.actor ? { name: req.actor.name, login: req.actor.login, role: req.actor.role } : null }));
  app.use('/api', (req, res, next) => {
    if (!req.actor) return res.status(401).json({ error: 'This notebook is private. Sign in through your tailnet or use your local access link.' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.actor.via === 'cookie' && !origins.has(req.get('origin'))) return res.status(403).json({ error: 'A same-origin request is required.' });
    if(writePaused()&&!['GET','HEAD','OPTIONS'].includes(req.method)&&!req.path.startsWith('/replica/')&&!req.path.startsWith('/sync/')&&req.path!=='/session')assertWritesEnabled();
    if (syncApplying && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.path.startsWith('/replica/')) return res.status(423).json({ error: 'A synchronized revision is being saved. Try again shortly.' });
    next();
  });
  let replicaConfig = options.replicaConfig;
  if (!replicaConfig) { try { replicaConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/replica.json'), 'utf8')); } catch { replicaConfig = { enabled: false }; } }
  if (!replicaConfig.peers && replicaConfig.enabled && (!/^[a-f0-9-]{36}$/.test(replicaConfig.nodeId || '') || !/^[a-f0-9-]{36}$/.test(replicaConfig.peerNodeId || '') || typeof replicaConfig.key !== 'string' || replicaConfig.key.length < 32 || !/^https:\/\/[^/]+\.ts\.net$|^http:\/\/127\.0\.0\.1:\d+$/.test(replicaConfig.peerUrl || ''))) throw new Error('Check private replica configuration.');
  if(replicaConfig.peers&&replicaConfig.host!==identity.id)throw new Error('Host and replica configuration identities disagree.');
  const background = replicaConfig.enabled && (options.backgroundSync ?? (!options.replicaManual && !options.replicaFetch && process.env.NOTEBOOK_BACKGROUND_SYNC !== '0'));
  const SyncEngine = background ? ReplicaCoordinator : Replica;
  const replica = new SyncEngine({ root, config: replicaConfig, fetcher: options.replicaFetch, testLogin: options.replicaTestLogin,
    beforeSnapshot() {
      if (syncApplying) fail(423, 'A synchronized revision is being committed. Try again shortly.');
      const protectedFiles = [];
      for (const rec of store.records.values()) {
        if (background) {
          if (rec.lease || rec.conflict || rec.importing || (rec.doc && rec.doc.getText('markdown').toString() !== rec.raw))
            protectedFiles.push({ path: path.relative(root, rec.file), raw: rec.raw, hash: rec.hash });
          continue;
        }
        if (rec.lease || rec.conflict) fail(423, 'Finish the open file edit or file conflict before synchronizing.');
        if (rec.doc && !rec.importing) store.persist(rec.id, rec.doc);
      }
      return protectedFiles;
    },
    async apply(changes, stillCurrent = () => true) {
      if (syncApplying) fail(423, 'Synchronization is already saving.');
      const touchesNotes = changes.some(c => /^content\/(projects\/|inbox\/|_entry-codes\/)/.test(c.path));
      const readKnown = () => {
        if (!touchesNotes) return new Map();
        store.lastScan = 0;
        return new Map([...store.scan(), ...todos.list()].map(item => [path.relative(root, item.file).split(path.sep).join('/'), item]));
      };
      const prior = readKnown(), docs = new Map();
      for (const change of changes) {
        const previous = prior.get(change.path);
        if (previous && previous.type !== 'todo' && !previous.deadline) docs.set(change.path, await live(previous.id));
      }
      // Only this synchronous validation/publication section is protected.
      // Never await I/O or an editor connection with the write guard held.
      if (writePaused()) fail(423,'Synchronization is paused for maintenance.');
      if (!stillCurrent()) fail(503, 'Sync worker restarted before commit.');
      const known = docs.size ? readKnown() : prior;
      const movedSessions = [], retiring = [];
      syncApplying = true;
      try {
        const changedPaths = new Set(changes.map(change => change.path));
        const deletedPaths = new Set(changes.filter(change => change.bytes === null).map(change => change.path));
        // Recheck after the worker snapshot and the asynchronous import setup.
        // A new local child may have arrived while retrieving the peer's files.
        for (const name of deletedPaths) {
          if (!/^content\/projects\/[^/]+\/index\.md$/.test(name)) continue;
          const prefix = path.posix.dirname(name) + '/';
          const verifyRemoval = dir => {
            for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
              const target = path.join(dir, file.name);
              if (file.isDirectory()) verifyRemoval(target);
              else if (!deletedPaths.has(path.relative(root, target)))
                fail(409, 'The project has new files. Synchronize again to review the deletion.');
            }
          };
          const dir = path.dirname(fileAt(root, name));
          if (fs.existsSync(dir)) verifyRemoval(dir);
          if (changes.some(c => c.bytes !== null && c.path.startsWith(prefix)))
            fail(409, 'Cannot add files to a deleted project.');
        }
        const future = new Map([...known].filter(([name]) => !changedPaths.has(name)).map(([name, item]) => [item.id, name]));
        const folded = new Map();
        if (!background) for (const name of Object.keys(replica.heads)) if (!deletedPaths.has(name) && replica.revision(replica.heads[name]).blob) folded.set(name.normalize('NFC').toLowerCase(), name);
        for (const change of changes) {
          const target = fileAt(root, change.path), previous = known.get(change.path);
          if (previous?.id !== prior.get(change.path)?.id) fail(409,'The local entry changed during sync.');
          if (change.staged) {
            if (!isJournalArchivePath(change.path) || fs.existsSync(target)) fail(409,'The archive changed during synchronization.');
            continue;
          }
          const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
          if (hashOf(current) !== change.expectedBlob) fail(409, 'A file changed during synchronization. The next run will retry it.');
          if (previous) {
            const rec = store.records.get(previous.id);
            if (rec?.lease || rec?.conflict || (rec?.doc && rec.doc.getText('markdown').toString() !== rec.raw)) fail(423, 'Finish the open editor or file edit before synchronizing.');
          }
          if(previous && !previous.deadline && reviewAuthority() && (!change.bytes || !current?.equals(change.bytes)))reviews.assertEntryWritable(previous.id);
          if(change.path.startsWith('state/versions/') && current && !change.bytes?.equals(current) && !(change.bytes===null && versions.allowReplicaDelete(change.path,changes)))fail(423,'Immutable or protected saved versions cannot be replaced or deleted by a peer.');
          if(change.path.startsWith('content/_entry-codes/')){
            if(current && !current.equals(change.bytes||Buffer.alloc(0)))fail(423,'Entry reference reservations are immutable.');
            store.codes.validateRecord(change.path,change.bytes);
          }
          if (isJournalArchivePath(change.path) && current && !current.equals(change.bytes || Buffer.alloc(0))) {
            fail(423, 'Archived experiment revisions are immutable.');
          }
          const journalPath = journalReplicaPath(change.path);
          if (journalPath && current) {
            const previousId = decodeJournal(current, journalPath.project, journalPath.id).journalId;
            if (previousId && (!change.bytes || decodeJournal(change.bytes, journalPath.project, journalPath.id).journalId !== previousId)) {
              fail(423, 'A saved journal ID cannot be changed or removed.');
            }
          }
          if (change.bytes === null) continue;
          const foldedName = change.path.normalize('NFC').toLowerCase();
          if (folded.has(foldedName) && folded.get(foldedName) !== change.path) fail(422, 'File names collide on the Mac. Rename one before synchronizing.');
          folded.set(foldedName, change.path);
          if (isJournalNotePath(change.path)) {
            if (change.bytes.length > journalNoteLimit) fail(413, 'Keep the Journal note under 32 KiB.');
            continue;
          }
          if (!change.path.endsWith('.md')) continue;
          if(change.path.startsWith('state/versions/')){validateVersionImport(change.path,change.bytes);if(change.path.startsWith('state/versions/review/')&&change.path.includes('/snapshots/'))decodeReview(change.bytes.toString('utf8'),change.path.split('/')[3]);}
          const raw = change.bytes.toString('utf8'), { data } = matter(raw, {});
          if (change.path.includes('/reviews/') && change.path.endsWith('.review.md')) {
            const entryId = path.basename(change.path).replace(/\.review\.md$/, '');
            const review = decodeReview(raw, entryId);
            const reviewProject = change.path.startsWith('content/inbox/') ? 'inbox' : change.path.split('/')[2];
            if (review.project !== reviewProject) fail(422, 'A review is paired with the wrong project.');
            if (reviewAuthority() && current && !current.equals(change.bytes)) fail(423, 'The Linux review authority cannot import a different signed review. Resolve the replica conflict first.');
          }
          if (journalPath) {
            const row = decodeJournal(change.bytes, journalPath.project, journalPath.id);
            if (identity.id === 'linux' && !current?.equals(change.bytes)) {
              const receipt = journal.receipt(row.title);
              if (current || receipt?.id !== row.id || receipt.project !== row.project) fail(423, 'Only Primary can publish journal revisions.');
            }
            continue;
          }
          if (change.path.startsWith('state/review-history/') && (digest(raw) !== path.basename(change.path, '.md') || data.id !== change.path.split('/')[2])) fail(422, 'A pinned review entry revision is invalid.');
          if (/^content\/(projects\/[^/]+|inbox)\//.test(change.path) && !change.path.includes('/attachments/') && !change.path.includes('/reviews/')) {
            if (change.bytes.length > 512 * 1024) fail(413, 'Keep each synchronized Markdown entry below 512 KB.');
            const project = change.path.startsWith('content/inbox/') ? 'inbox' : change.path.split('/')[2];
            if (!/^[a-zA-Z0-9_-]{1,100}$/.test(data.id || '') || data.project !== project || !['journal', 'paper', 'experiment', 'idea', 'note', 'overview', 'todo'].includes(data.type)) fail(422, 'A synchronized note has invalid identity metadata.');
            if (future.has(data.id) && future.get(data.id) !== change.path) fail(409, 'The same notebook ID exists at two different paths.');
            future.set(data.id, change.path);
            if(data.type!=='todo'&&data.type!=='overview'){store.codes.validateMetadata(data);if(previous?.entry_code&&!data.entry_code)fail(422,'A peer cannot remove a managed entry reference.');}
            if (data.type === 'todo') todos.validate(data.title, data.deadline instanceof Date ? data.deadline.toISOString().slice(0, 10) : data.deadline);
            else if (previous) { store.validate(previous.id, raw,{allowCodes:true}); if (store.normalizePin(raw, previous.raw) !== raw) fail(422, 'The synchronized pin is missing its original date.'); }
          }
          if (change.path === 'content/_activity.md' && (!data.days || typeof data.days !== 'object' || Object.values(data.days).some(entries => !Array.isArray(entries) || entries.some(item => !item.id || !item.project)))) fail(422, 'The synchronized activity ledger is invalid.');
        }
        if (touchesNotes) store.codes.validateBatch(changes);
        // A project move has one stable ID at a new path. Commit both halves
        // together before scanning or persisting any other live document.
        const movedPaths = new Set();
        for (const change of changes) {
          const previous = known.get(change.path), destination = previous && future.get(previous.id);
          if (change.bytes !== null || !destination || destination === change.path) continue;
          const arrival = changes.find(item => item.path === destination && item.bytes !== null);
          if (!arrival) continue;
          if (!previous.deadline) store.snapshot(previous.id, previous.raw, true);
          store.relocateMarkdown(fileAt(root, change.path), fileAt(root, destination), arrival.bytes.toString('utf8'), digest(previous.raw));
          movedPaths.add(change.path); movedPaths.add(destination);
          const rec = store.records.get(previous.id);
          if (rec) {
            const name = liveName(rec); retiredSessions.add(name); store.records.delete(previous.id);
            movedSessions.push({ name, doc: rec.doc, project: matter(arrival.bytes.toString('utf8')).data.project });
          }
          const checkpoint = path.join(store.state, 'collaboration', previous.id + '.json');
          if (fs.existsSync(checkpoint)) fs.unlinkSync(checkpoint);
        }
        const ordered = changes.filter(change => !movedPaths.has(change.path)).sort((a, b) => Number(a.bytes === null) - Number(b.bytes === null) || Number(!a.path.endsWith('/index.md')) - Number(!b.path.endsWith('/index.md')) || a.path.localeCompare(b.path));
        for (const change of ordered) {
          const target = fileAt(root, change.path), previous = known.get(change.path), rec = previous && store.records.get(previous.id);
          if (change.staged) {
            fs.mkdirSync(path.dirname(target),{recursive:true});
            fs.linkSync(change.staged,target);
          } else if (change.bytes === null) {
            if (rec) { const name = liveName(rec); retiredSessions.add(name); rec.deleted = true; rec.doc?.broadcastStateless(JSON.stringify({ type: 'deleted', project: previous.project })); hocuspocus.closeConnections(name); store.records.delete(rec.id); const connection = direct.get(name); direct.delete(name); if (connection) retiring.push(connection); }
            if (fs.existsSync(target)) fs.unlinkSync(target);
            if (previous && !previous.deadline) { const checkpoint = path.join(store.state, 'collaboration', previous.id + '.json'); if (fs.existsSync(checkpoint)) fs.unlinkSync(checkpoint); }
          } else if (docs.has(change.path)) {
            const doc = docs.get(change.path); rec.importing = true;
            try { doc.transact(() => replaceText(doc, change.bytes.toString('utf8'))); store.persist(previous.id, doc, { recordActivity: false, forceHistory: true }); }
            finally { rec.importing = false; }
            doc.broadcastStateless(JSON.stringify({ type: 'saved', hash: rec.hash, at: rec.savedAt }));
          } else atomicWrite(target, change.bytes, change.path.startsWith('content/') ? 0o644 : 0o600);
        }
        for (const change of changes) journal.indexChanged(change.path);
        if (touchesNotes) store.lastScan = 0;
      } finally { syncApplying = false; }
      for (const connection of retiring) { try { await (await connection).disconnect(); } catch {} }
      for (const { name, doc, project } of movedSessions) {
          doc?.broadcastStateless(JSON.stringify({ type: 'moved', project })); hocuspocus.closeConnections(name);
          const connection = direct.get(name); direct.delete(name); if (connection) { try { await (await connection).disconnect(); } catch {} }
      }
    },
  });
  const syncOwner = req => { if (req.actor?.role !== 'owner') fail(403, 'Only the owner can manage backups and synchronization.'); };
  app.use('/api/replica', (req, _res, next) => { syncOwner(req); if (!replicaConfig.enabled || !(req.replicaPeer=replica.paired(req.get('x-notebook-node'),req.get('x-notebook-sync-key')))) fail(403, 'This device is not paired for synchronization.'); next(); });
  app.get('/api/replica/manifest', async (req, res) => {
    if (background) {
      const gzip = req.acceptsEncodings('gzip','identity') === 'gzip';
      const file = await replica.work('manifest',{gzip});
      res.vary('Accept-Encoding').type('json');
      if (gzip) res.set('Content-Encoding','gzip');
      if (res.destroyed) { fs.rmSync(file,{force:true}); return; }
      return res.sendFile(file,{dotfiles:'allow'},error=>{
        fs.rm(file,{force:true},()=>{});
        if (error && !res.headersSent && !res.destroyed) res.sendStatus(503);
      });
    }
    await replica.prepareArchive();
    const manifest = replica.capture();
    res.vary('Accept-Encoding');
    if (req.acceptsEncodings('gzip', 'identity') !== 'gzip') return res.json(manifest);
    const compressed = await gzipManifest(JSON.stringify(manifest));
    res.type('json').set('Content-Encoding', 'gzip').send(compressed);
  });
  app.get('/api/replica/revisions/:id', (req, res) => res.json(replica.revision(req.params.id)));
  app.get('/api/replica/blobs/:id', (req, res) => { res.type('application/octet-stream').sendFile(replica.blobFile(req.params.id), { dotfiles: 'allow' }); });
  app.post('/api/replica/run', async (req, res) => {
    if (req.body?.completion === 'receipt') return res.status(202).json(replica.startReciprocal(req.replicaPeer));
    if (replica.running) {replica.enqueue(req.replicaPeer.nodeId);return res.status(202).json({ running: true });}
    await replica.run({ notify: false,peerNodeId:req.replicaPeer.nodeId });
    res.json(replica.status());
  });
  app.get('/api/replica/run/:id', (req, res) => res.json(replica.reciprocalStatus(req.replicaPeer, req.params.id)));
  app.get('/api/sync', (req, res) => { syncOwner(req); res.json(replica.status()); });
  app.get('/api/sync/status', (_req, res) => res.json(syncSummary(replica.status({ includeBackups: false }))));
  app.post('/api/sync/run', async (req, res) => { syncOwner(req); await replica.run({peerNodeId:req.body.peerNodeId}); res.json(replica.status()); });
  app.post('/api/sync/backup', async (req, res) => { syncOwner(req); await replica.prepareArchive(); await replica.snapshot('manual'); res.json(replica.status()); });
  app.get('/api/sync/backups/:id/download', async (req, res) => {
    syncOwner(req); const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-export-'));
    try {
      const destination = background ? await replica.requestWork('export',{id:req.params.id,destination:path.join(folder,'notebook')}) : replica.exportBackup(req.params.id, path.join(folder, 'notebook'));
      atomicWrite(path.join(destination, 'RECOVERY.md'), '# Recover your notebook\n\nThis archive contains ordinary Markdown, attachments, local revision history, and owner access settings. Login keys are deliberately excluded.\n\n1. Keep the current notebook folder as a separate copy.\n2. Extract this archive into a new folder.\n3. Install the notebook application from the matching saved application release.\n4. Start it using this folder as NOTEBOOK_ROOT, then verify notes, PDFs and task activity before replacing the running copy.\n5. Re-pair synchronization only after checking both copies. Do not overwrite a running notebook with these files.\n');
      const archive = path.join(folder, 'notebook.tar.gz'); await execFile('tar', ['-czf', archive, '-C', destination, '.'], { timeout: 60000, env: { ...process.env, COPYFILE_DISABLE: '1' } });
      res.download(archive, `notebook-backup-${req.params.id}.tar.gz`, () => fs.rmSync(folder, { recursive: true, force: true }));
    } catch (error) { fs.rmSync(folder, { recursive: true, force: true }); throw error; }
  });
  const conflictVersion = (id,version) => background ? replica.requestWork('conflict',{id,version}) : replica.conflictVersion(id,version);
  app.get('/api/sync/conflicts/:id', async (req, res) => {
    syncOwner(req); const local = await conflictVersion(req.params.id, 'local'), peer = await conflictVersion(req.params.id, 'peer');
    res.json({ id: local.id, path: local.path, expectedHead: background ? local.expectedHead : replica.heads[local.path], localDeleted: local.bytes === null, peerDeleted: peer.bytes === null, editable: local.path.endsWith('.md'), localText: local.path.endsWith('.md') ? local.bytes?.toString('utf8') || '' : '', peerText: local.path.endsWith('.md') ? peer.bytes?.toString('utf8') || '' : '' });
  });
  app.get('/api/sync/conflicts/:id/version', async (req, res) => { syncOwner(req); const item = await conflictVersion(req.params.id, req.query.version); if (!item.bytes) fail(404, 'This version records a deletion.'); res.type(item.path.endsWith('.md') ? 'text/plain' : 'application/octet-stream').send(item.bytes); });
  app.post('/api/sync/conflicts/:id/resolve', async (req, res) => { syncOwner(req); res.json(await replica.resolve(req.params.id, req.body)); });
  for (const filename of ['notebook.mjs', 'notebook-bridge.mjs']) app.get('/api/client/' + filename, (_req, res) => { res.type('text/javascript'); res.setHeader('Content-Disposition', `attachment; filename="${filename}"`); res.sendFile(path.join(defaultRoot, 'scripts', filename)); });
  const siteJSON = actor => ({ ...store.site(), contentRoot: actor.role === 'owner' ? store.content : undefined, user: { name: actor.name, login: actor.login, role: actor.role }, features: { backup: !!replicaConfig.enabled, members: false, reader: 'google-scholar' } });
  app.get('/api/site', (req, res) => res.json(siteJSON(req.actor)));
  const resourceOwner = req => { if (req.actor.role !== 'owner') fail(403, 'Only the owner can view machine resources.'); };
  app.get('/api/resources', async (req, res) => {
    resourceOwner(req);
    let service;
    try { service = await resourceControl('status'); }
    catch { service = { available: false, running: false, error: 'Background monitoring is unavailable on this host.' }; }
    res.json({ collector: resources.collector, hosts: resources.summary(), service });
  });
  app.post('/api/resources/refresh', async (req, res) => {
    resourceOwner(req);
    if (Object.keys(req.body || {}).length) fail(400, 'Check now accepts no machine names or commands.');
    try { res.status(202).json(await resourceControl('refresh')); }
    catch { fail(503, 'Background monitoring is unavailable on this host.'); }
  });
  app.post('/api/resources/snapshots', (req, res) => {
    resourceOwner(req);
    if (!equal(req.get('authorization')?.replace(/^Bearer /i, ''), localKey)) fail(403, 'Only the local collector can save readings.');
    resources.save(req.body); res.json({ saved: true });
  });
  mountFileArchive(app, { root, hostId: identity.id,
    authenticateCollector: req => equal(req.get('authorization')?.replace(/^Bearer /i, ''), localKey) });
  app.post('/api/site/dashboard', (req, res) => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can change dashboard settings.');
    store.saveDashboard(req.body.expectedHash, req.body.dashboard); res.json(siteJSON(req.actor));
  });
  app.get('/api/dashboard/weather', async (req, res) => {
    if (!req.query.latitude || !req.query.longitude) fail(400, 'Choose a weather location.');
    res.json(await dashboardFeeds.weather(Number(req.query.latitude), Number(req.query.longitude), req.query.unit || 'celsius'));
  });
  app.get('/api/calendar/conferences', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(readConferences(store.content));
  });
  app.get('/api/dashboard/locations', async (req, res) => res.json(await dashboardFeeds.locations(req.query.q)));
  app.get('/api/dashboard/markets', async (req, res) => res.json(await dashboardFeeds.markets(store.site().dashboard.symbols)));
  app.get('/api/dashboard/codex-usage', (req, res) => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can view Codex usage.');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sample: readCodexUsage(store.state) });
  });
  app.post('/api/dashboard/codex-usage/refresh', async (req, res) => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can refresh Codex usage.');
    res.setHeader('Cache-Control', 'no-store');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) fail(400, 'This command accepts no parameters.');
    try { res.json(await (options.refreshCodexUsage || refreshCodexUsage)(root)); }
    catch { fail(503, 'Codex usage refresh is unavailable on this host. The saved reading is retained.'); }
  });
  app.get('/api/dashboard/activity', (req, res) => {
    const year = Number(req.query.year || today().slice(0, 4));
    if (!Number.isInteger(year) || year < 2000 || year > 2200) fail(400, 'Choose a valid year.');
    const published = new Set(store.notes().filter(note => note.status === 'published').map(note => note.id));
    const visibleTasks = todos.list().filter(todo => permitted(req.actor, todo.project));
    const taskIds = new Set(visibleTasks.map(todo => `todo:${todo.id}`)), dueCounts = new Map();
    for (const task of visibleTasks) if (!task.completed && task.deadline.startsWith(year + '-')) dueCounts.set(task.deadline, (dueCounts.get(task.deadline) || 0) + 1);
    const activity = store.activity(year, entry => permitted(req.actor, entry.project) && (req.actor.role !== 'reader' || (entry.kind === 'todo' ? taskIds.has(entry.id) : published.has(entry.id))));
    if (req.query.journal === '1') {
      const slugs = store.projects().filter(project => permitted(req.actor, project.slug)).map(project => project.slug);
      const days = new Map(activity.days.map(day => [day.date, { ...day, journalCount: 0 }]));
      let journalTotal = 0;
      for (const { date } of journal.index.rows(slugs)) {
        if (!date.startsWith(year + '-')) continue;
        const day = days.get(date) || { date, count: 0, entryCount: 0, todoCount: 0, journalCount: 0 };
        day.count++;
        day.journalCount++;
        days.set(date, day);
        journalTotal++;
      }
      Object.assign(activity, {
        days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
        journalTotal, total: activity.total + journalTotal, activeDays: days.size,
      });
    }
    res.json({ ...activity, dueDays: [...dueCounts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count })) });
  });
  app.get('/api/dashboard/activity/:date', (req, res) => {
    const date = req.params.date;
    if (!validDeadline(date) || date < '2000-01-01' || date > '2200-12-31') fail(400, 'Choose a valid calendar date between 2000 and 2200.');
    const events = store.activityEntries(date), entryIds = new Set(events.filter(entry => entry.kind !== 'todo').map(entry => entry.id));
    const completedIds = new Set(events.filter(entry => entry.kind === 'todo').map(entry => entry.id));
    const projects = new Map(store.projects().map(project => [project.slug, project]));
    // Join against current records before returning titles/links. Historical
    // project membership must never reveal an entry that has since moved.
    const entries = store.notes().filter(note => entryIds.has(note.id) && permitted(req.actor, note.project) && (req.actor.role !== 'reader' || note.status === 'published')).sort(compareNotes).map(note => ({
      id: note.id, title: note.title, type: note.type, project: note.project, projectTitle: projects.get(note.project)?.title || note.project, color: projects.get(note.project)?.color || 'blue', url: `/#/note/${encodeURIComponent(note.id)}`,
    }));
    const tasks = todos.list().filter(todo => permitted(req.actor, todo.project) && (todo.deadline === date || completedIds.has(`todo:${todo.id}`))).map(todo => ({
      id: todo.id, title: todo.title, project: todo.project, projectTitle: projects.get(todo.project)?.title || todo.project, color: projects.get(todo.project)?.color || 'blue', deadline: todo.deadline, completed: todo.completed, due: todo.deadline === date, completedOnDate: completedIds.has(`todo:${todo.id}`), url: `/#/todos?task=${encodeURIComponent(todo.id)}`,
    }));
    const journals = req.query.journal === '1' ? journal.index.rows(
      [...projects.keys()].filter(project => permitted(req.actor, project)),
    ).filter(record => record.date === date).map(({ row }) => ({
      id: row.id, journalId: row.journalId, title: row.title, project: row.project,
      projectTitle: projects.get(row.project).title, color: projects.get(row.project).color,
      url: journalOperations.reportUrl(row),
    })) : undefined;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ date, timezone: 'America/New_York', entries, todos: tasks, journals });
  });
  const publicBase = () => options.publicUrl || [...origins].find(origin => origin.startsWith('https://')) || `http://127.0.0.1:${server.address().port}`;
  const journalOperations = mountExperimentJournal({
    app, journal, store, check, permitted, identity, requests: toolRequests,
    assertWritable() { assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.'); },
    reportBase: () => replicaConfig.peers?.find(peer => peer.host === 'linux')?.url || process.env.NOTEBOOK_JOURNAL_AUTHORITY_URL || publicBase(),
    localBase: publicBase,
    syncTime: () => {
      if (identity.id === 'linux') return null;
      const peer = replica.peers().find(item => item.host === 'linux');
      return peer ? replica.peerState(peer).lastSuccess || null : replica.state.lastSuccess || null;
    },
    render: (raw, linkFor, analysisLine) => render(raw, null, { linkFor, lazyImages: true, analysisLine }),
  });
  function todoJSON(todo, includeRaw = false) {
    const { file, raw, ...data } = todo;
    return { ...data, ...(includeRaw ? { raw } : {}), url: `${publicBase()}/#/todos?task=${todo.id}`, markdownUrl: `${publicBase()}/api/todos/${todo.id}/raw?view=1` };
  }
  function authorizeTodo(actor, id, write = false) { const todo = todos.get(id); check(actor, todo.project, write); return todo; }
  function listTodos(input, actor) {
    let items = todos.list().filter(todo => permitted(actor, todo.project));
    if (input.project) items = items.filter(todo => todo.project === input.project);
    if (input.status === 'open') items = items.filter(todo => !todo.completed);
    else if (input.status === 'completed') items = items.filter(todo => todo.completed);
    else if (input.status && input.status !== 'all') fail(400, 'Choose open, completed or all tasks.');
    const offset = Number(input.offset || 0), limit = Number(input.limit || items.length || 1);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) fail(400, 'Choose a valid task page.');
    return { items: items.slice(offset, offset + limit).map(todo => todoJSON(todo)), total: items.length, today: today(), timezone: 'America/New_York' };
  }
  function createTodo(input, actor) { assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.'); check(actor, input.project || 'general', true); return todoJSON(todos.create(input, actor.login), true); }
  function updateTodo(input, actor) { assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.'); authorizeTodo(actor, input.id, true); if (input.project !== undefined) check(actor, input.project, true); return todoJSON(todos.update(input.id, input), true); }
  async function todoMutation(req, operation) {
    const input = { ...req.body, ...(req.params.id ? { id: req.params.id } : {}) };
    if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 160) fail(400, 'Include a unique requestId of 8–160 characters for this change.');
    if (input.id) authorizeTodo(req.actor, input.id, true); else check(req.actor, input.project || 'general', true);
    return toolRequests.run(req.actor, input.requestId, operation, input, () => operation === 'todo_create' ? createTodo(input, req.actor) : updateTodo(input, req.actor));
  }
  app.get('/api/todos', (req, res) => res.json(listTodos(req.query, req.actor)));
  app.post('/api/todos', async (req, res) => res.status(201).json(await todoMutation(req, 'todo_create')));
  app.get('/api/todos/:id', (req, res) => res.json(todoJSON(authorizeTodo(req.actor, req.params.id), true)));
  app.post('/api/todos/:id', async (req, res) => res.json(await todoMutation(req, 'todo_update')));
  app.get('/api/todos/:id/raw', (req, res) => { const todo = authorizeTodo(req.actor, req.params.id); res.type(req.query.view === '1' ? 'text/plain' : 'text/markdown').send(todo.raw); });
  app.post('/api/site/appearance', (req, res) => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can change notebook settings.');
    store.saveAppearance(req.body.expectedHash, req.body.appearance); res.json(siteJSON(req.actor));
  });
  function projectsJSON(actor) {
    const projects = store.projects().filter(project => permitted(actor, project.slug)).map(project => ({
      ...project, todoCounts: { unfinished: 0, finished: 0, total: 0 }, entryCounts: { entries: 0, journals: 0 },
    }));
    const bySlug = new Map(projects.map(project => [project.slug, project]));
    for (const todo of todos.list()) {
      const project = bySlug.get(todo.project);
      if (!project) continue;
      project.todoCounts[todo.completed ? 'finished' : 'unfinished']++;
      project.todoCounts.total++;
    }
    for (const note of store.notes()) {
      const project = bySlug.get(note.project);
      if (project && (actor.role !== 'reader' || note.status === 'published')) project.entryCounts.entries++;
    }
    for (const { row } of journal.index.rows(bySlug.keys())) bySlug.get(row.project).entryCounts.journals++;
    return projects;
  }
  app.get('/api/projects', (req, res) => res.json(projectsJSON(req.actor)));
  app.post('/api/projects/:slug/color', async (req, res) => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can change project colors.');
    if (!validProjectColor(req.body.color)) fail(400, 'Choose a project color or a six-digit hex color.');
    const project = store.projects().find(project => project.slug === req.params.slug);
    if (!project) fail(404, 'Project not found.');
    await editNote({ actor: req.actor, params: { id: project.noteId }, body: { operation: 'metadata', expectedHash: req.body.expectedHash, metadata: { color: req.body.color.toLowerCase() } } });
    res.json(projectsJSON(req.actor).find(item => item.slug === project.slug));
  });
  app.post('/api/projects', (req, res) => { if (req.actor.role !== 'owner') fail(403, 'Only the owner can create projects.'); res.status(201).json(store.createProject(String(req.body.title || '').slice(0, 100), String(req.body.description || '').slice(0, 1000), req.body.color, req.body.entryPrefix)); });
  const requireOwner = req => { if (req.actor.role !== 'owner') fail(403, 'Only the owner can delete or restore notebook items.'); };
  app.get('/api/todos/:id/deletion', (req, res) => { requireOwner(req); res.json(todos.deletionState(req.params.id).preview); });
  app.post('/api/todos/:id/delete', async (req, res) => {
    requireOwner(req);
    const input = { ...req.body, id: req.params.id };
    if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 160) fail(400, 'Include a unique requestId of 8–160 characters for this change.');
    // Check the durable receipt before looking up a task that may already be in trash.
    res.json(await toolRequests.run(req.actor, input.requestId, 'todo_delete', input, () => ({ deleted: true, item: todos.deleteItem(input.id, input, req.actor.login) })));
  });
  for (const [resource, kind] of [['notes', 'entry'], ['projects', 'project']]) {
    app.get(`/api/${resource}/:key/deletion`, (req, res) => { requireOwner(req); res.json(store.deletionState(kind, req.params.key).preview); });
    app.post(`/api/${resource}/:key/delete`, async (req, res) => {
      requireOwner(req);
      for(const note of store.deletionState(kind,req.params.key).notes)reviews.assertEntryWritable(note.id);
      const { item, sessions } = store.deleteItem(kind, req.params.key, req.body, req.actor.login);
      for (const { name } of sessions) retiredSessions.add(name);
      for (const { name, doc } of sessions) {
        doc?.broadcastStateless(JSON.stringify({ type: 'deleted', project: item.project, projectDeleted: kind === 'project' }));
        hocuspocus.closeConnections(name);
        const connection = direct.get(name); direct.delete(name);
        if (connection) { try { await (await connection).disconnect(); } catch {} }
      }
      res.json({ deleted: true, item });
    });
  }
  app.get('/api/trash', (req, res) => { requireOwner(req); res.json(store.deletedItems(todos.list().map(todo => todo.id))); });
  app.post('/api/trash/:id/restore', (req, res) => {
    requireOwner(req);
    const result = store.restoreDeleted(req.params.id, todos.list().map(todo => todo.id));
    if (result.kind === 'todo') todos.recordCompletions(todos.get(result.id));
    res.json(result);
  });
  function matchingEntries(notes, query, { idsOnly = false } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return notes;
    if (q.startsWith('#')) return notes.filter(note => note.tags.some(tag => tag.toLowerCase() === q.slice(1)));
    const matchesId = id => typeof id === 'string' && id.toLowerCase() === q;
    const exact = notes.filter(note => matchesId(note.id) || matchesId(note.entry_code) ||
      (Array.isArray(note.entry_code_aliases) && note.entry_code_aliases.some(matchesId)));
    return idsOnly || exact.length ? exact : notes.filter(note => note.raw.toLowerCase().includes(q));
  }
  function searchableNotes(actor) {
    return store.notes().filter(note => permitted(actor, note.project) && (actor.role !== 'reader' || note.status === 'published'));
  }
  app.get('/api/notes', (req, res) => {
    let notes = searchableNotes(req.actor);
    if (req.query.project) notes = notes.filter(n => n.project === req.query.project);
    if (req.query.type) notes = notes.filter(n => n.type === req.query.type);
    res.json(matchingEntries(notes, req.query.q).map(n => noteJSON(n)).sort(compareNotes));
  });
  app.get('/api/search', (req, res) => {
    const query = req.query.q;
    if (typeof query !== 'string' || !query.trim()) return res.json([]);
    const { items: runs, matchedId } = journalOperations.search(query, req.actor);
    const notes = matchingEntries(searchableNotes(req.actor), query, { idsOnly: matchedId }).map(note => noteJSON(note));
    res.json([...notes, ...runs].sort(compareNotes));
  });
  const authorizeNote = (req, write = false) => { const note = store.get(req.params.id); check(req.actor, note.project, write); if (req.actor.role === 'reader' && note.status !== 'published') fail(404, 'Note not found.'); if(write && !req.reviewGuard)reviews.assertEntryWritable(note.id); return note; };
  function createNote(req) {
    assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.');
    check(req.actor, req.body.project || 'general', true);
    const key = req.get('idempotency-key'), file = path.join(store.state, 'requests.json');
    let requests = {}; try { requests = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    const scoped = key ? digest(req.actor.login + ':' + key) : null, fingerprint = digest(JSON.stringify(req.body));
    if (scoped && requests[scoped]) { if (requests[scoped].fingerprint !== fingerprint) fail(409, 'This request ID was already used for different content.'); return noteJSON(store.get(requests[scoped].id), true); }
    const note = store.create(req.body, req.actor.login);
    if (scoped) { requests[scoped] = { id: note.id, fingerprint }; requests = Object.fromEntries(Object.entries(requests).slice(-1000)); atomicWrite(file, JSON.stringify(requests)); }
    kickNumbering();
    return noteJSON(note, true);
  }
  app.post('/api/notes', (req, res) => res.status(201).json(createNote(req)));
  function highlightsFor(req, res) {
    if (req.actor.role !== 'owner') fail(403, 'Entry highlights are private to the notebook owner.');
    const note = authorizeNote(req);
    res.json(entryHighlights(store.content, note.id, req.method === 'POST' ? req.body ?? null : undefined));
  }
  app.get('/api/notes/:id/highlights', highlightsFor);
  app.post('/api/notes/:id/highlights', highlightsFor);
  app.get('/api/notes/:id', (req, res) => { res.json(noteJSON(authorizeNote(req), true)); });
  app.get('/api/notes/:id/pdf', async (req, res) => {
    const source = authorizeNote(req), note = noteJSON(source, true);
    const html = entryPdfHTML({ note, projectTitle: store.projects().find(project => project.slug === note.project)?.title, attachment: relative => store.attachment(note.id, relative), baseURL: publicBase() });
    const bytes = await exportPdf(html);
    // Recheck access after the render: a project may move or access may be revoked.
    req.actor = freshActor(req.actor); authorizeNote(req);
    res.setHeader('X-Notebook-Revision', note.hash);
    res.setHeader('Content-Disposition', `attachment; filename="${slugify(note.title) || 'entry'}.pdf"; filename*=UTF-8''${encodeURIComponent(note.title.replace(/[\x00-\x1f\x7f/\\]/g, '-').slice(0, 150) || 'entry')}.pdf`);
    res.type('application/pdf').send(bytes);
  });
  app.get('/api/notes/:id/raw', (req, res) => {
    const note = authorizeNote(req);
    if (req.query.view === '1') { res.type('text/plain'); res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(note.file))}`); return res.send(fs.readFileSync(note.file, 'utf8')); }
    res.type('text/markdown').send(noteJSON(note, true).raw);
  });
  app.get('/api/notes/:id/status', (req, res) => { const note = authorizeNote(req); store.record(note.id); res.json(noteJSON(note)); });
  app.post('/api/notes/:id/render', (req, res) => { const note=authorizeNote(req); if (typeof req.body.raw !== 'string') fail(400, 'Markdown text is required.'); res.json({ html: render(req.body.raw, req.params.id,{entry:note.type!=='overview'}) }); });
  function commitEntry(id,doc,next,actor,source,guard,recordActivity=true) {
    if(guard)guard();else reviews.assertEntryWritable(id);
    const rec=store.record(id);
    if (rec.lease || rec.conflict) fail(423, 'Resolve the paused editing session first.');
    versions.prepare('entry',id,next);
    rec.writePermit={actor:actor.login,source};
    try { doc.transact(()=>replaceText(doc,next),{source:'local',context:{actor}}); store.persist(id,doc,{recordActivity}); }
    finally {delete rec.writePermit;}
  }
  function noteSection(content, name) {
    const lines = content.split('\n'), tokens = markdown.parse(content, {});
    // Source maps handle setext headings and ignore headings inside code blocks.
    const headings = tokens.flatMap((token, index) => token.type === 'heading_open' && token.map ? [{
      start: token.map[0], end: token.map[1], depth: Number(token.tag.slice(1)), title: tokens[index + 1]?.content.trim(),
    }] : []);
    const index = headings.findIndex(heading => heading.title === name);
    if (index < 0) fail(404, 'Section not found.');
    const heading = headings[index], end = headings.slice(index + 1).find(next => next.depth <= heading.depth)?.start ?? lines.length;
    return { lines, start: heading.start, headingEnd: heading.end, end };
  }
  async function editNote(req) {
    const note = authorizeNote(req, true), rec = store.record(note.id), doc = await live(note.id);
    if(req.reviewGuard)req.reviewGuard();else reviews.assertEntryWritable(note.id);
    if(!req.reviewGuard)reviews.assertEntryWritable(note.id);
    assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.');
    if (rec.lease || rec.conflict) fail(423, 'This note is paused for a file edit or conflict.');
    const old = doc.getText('markdown').toString(), input = req.body;
    if (!input.expectedHash) fail(428, 'Read the note and include its expectedHash before editing.');
    if (input.expectedHash !== digest(old)) fail(409, 'The note has changed. Read it again before applying your edit.');
    if (input.operation === 'move') {
      input.project ||= note.project;
      check(req.actor, input.project, true); store.requireProject(input.project);
      if (note.type === 'overview') fail(400, 'Project overview pages cannot change project.');
      if (note.project === input.project && (!input.type || input.type === note.type)) return noteJSON(store.get(note.id), true);
      store.persist(note.id, doc);
      const name = liveName(rec), saved = store.moveEntry(note.id, input.project, doc.getText('markdown').toString(), input.type);
      retiredSessions.add(name); doc.broadcastStateless(JSON.stringify({ type: 'moved', project: saved.project })); hocuspocus.closeConnections(name);
      const connection = direct.get(name); direct.delete(name); if (connection) void connection.then(connection => connection.disconnect()).catch(() => {});
      kickNumbering();
      return noteJSON(saved, true);
    }
    let next;
    if (input.operation === 'append' || input.operation === 'appendix') {
      if(typeof input.text!=='string')fail(400,'Include Markdown text.');
      if(input.operation==='appendix'&&note.type==='overview')fail(400,'Appendices belong to ordinary entries.');
      next=note.type==='overview' ? old.trimEnd()+'\n\n'+input.text+'\n' : appendEntryText(markdown,old,input.text,{appendix:input.operation==='appendix'});
    }
    else if (input.operation === 'replace') next = String(input.text ?? '');
    else if (input.operation === 'metadata') { if (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) fail(400, 'Include a metadata object.'); const parsed = matter(old); const metadata = { ...parsed.data, ...input.metadata }; next = matter.stringify(parsed.content, metadata); }
    else if (input.operation === 'section') {
      const parsed = matter(old);
      const { lines, headingEnd, end } = noteSection(parsed.content, input.section);
      lines.splice(headingEnd, end - headingEnd, '', String(input.text || ''), '');
      next = matter.stringify(lines.join('\n'), parsed.data);
    } else fail(400, 'Choose append, appendix, replace, metadata, section or move.');
    store.validate(note.id, next); store.snapshot(note.id, old, true);
    commitEntry(note.id,doc,next,req.actor,req.body.ownerOverride?'owner-override':req.reviewGuard?'review-proposer':'api',req.reviewGuard); return noteJSON(store.get(note.id), true);
  }
  let numberingTask=null,numberSyncAt=0,numberKick=null,numberingClosed=false;
  async function assignPendingNumbers(){
    if(numberingTask)return numberingTask;
    numberingTask=(async()=>{
      const assigned=[];
      if(store.codes.policy()?.version!==3||identity.id!=='linux'||writePaused()||syncApplying||replica.running)return assigned;
      const targets=store.notes().filter(n=>!n.entry_code).sort((a,b)=>String(a.date).localeCompare(String(b.date))||a.id.localeCompare(b.id));
      for(const candidate of targets){
        try{
          if(writePaused()||syncApplying||replica.running)break;
          reviews.assertEntryWritable(candidate.id);
          const rec=store.record(candidate.id),doc=await live(candidate.id);
          if(writePaused()||syncApplying||replica.running)break;
          if(rec.lease||rec.conflict||doc.getText('markdown').toString()!==rec.raw)continue;
          const note=store.get(candidate.id),parsed=matter(rec.raw);if(parsed.data.entry_code)continue;
          reviews.assertEntryWritable(note.id);
          // Persist a retry identity before allocating, so a failed save reuses its reservation.
          if(!parsed.data.entry_code_pending){parsed.data.entry_code_pending=cryptoNumberRequest();rec.codePermit=true;try{commitEntry(note.id,doc,matter.stringify(parsed.content,parsed.data),{login:'numbering-authority'},'number-request',null,false);}finally{delete rec.codePermit;}}
          const current=matter(rec.raw);Object.assign(current.data,store.codes.data(current.data,note.project,note.type,{recoverUncoded:true}));
          rec.codePermit=true;try{commitEntry(note.id,doc,matter.stringify(current.content,current.data),{login:'numbering-authority'},'entry-number-assignment',null,false);}finally{delete rec.codePermit;}
          assigned.push({id:note.id,entryCode:current.data.entry_code});
        }catch(error){if(![409,423].includes(error.status))console.error('Entry number assignment deferred:',error.message);}
      }
      return assigned;
    })();
    try{return await numberingTask;}finally{numberingTask=null;}
  }
  async function numberingTick(){
    if(numberingClosed||store.codes.policy()?.version!==3||writePaused()||syncApplying||replica.running)return;
    const assigned=await assignPendingNumbers();
    if (replica.staggered) return;
    const pending=store.notes().some(n=>!n.entry_code);
    if(!options.replicaManual&&replicaConfig.enabled&&(assigned.length||pending)&&Date.now()-numberSyncAt>=60000){numberSyncAt=Date.now();await replica.run();}
  }
  function kickNumbering(){if(numberingClosed||options.numberingManual||numberKick)return;numberKick=setTimeout(()=>{numberKick=null;void numberingTick().catch(()=>{});},300);numberKick.unref();}
  // Owner-authorized policy migration only: choose an already reserved replacement,
  // never accept arbitrary renumbering through ordinary edit or assistant tools.
  app.post('/api/sync/entry-codes/correction',async(req,res)=>{
    requireOwner(req);if(identity.id!=='linux'||store.codes.policy()?.version!==3||!writePaused()||syncApplying||replica.running)fail(423,'Number correction requires the paused Linux migration authority.');
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'config/sequential-numbering-migration.json'),'utf8'));
    const expected=manifest.corrections?.find(c=>c.id===req.body.id);if(!expected)fail(403,'This entry has no approved migration correction.');
    const note=authorizeNote({actor:req.actor,params:{id:expected.id}},true),rec=store.record(note.id),doc=await live(note.id),parsed=matter(rec.raw);
    if(req.body.expectedHash!==digest(doc.getText('markdown').toString()))fail(409,'Read the current entry before correcting its number.');
    if(rec.lease||rec.conflict||doc.getText('markdown').toString()!==rec.raw)fail(423,'Finish the active edit before number correction.');
    reviews.assertEntryWritable(note.id);
    if(parsed.data.entry_code===expected.to)return res.json(noteJSON(note,true));
    if(parsed.data.entry_code!==expected.from)fail(409,'The entry number changed before migration.');
    const reservation=store.codes.reservations().find(r=>r.code===expected.to&&r.entry_id===note.id);if(!reservation)fail(409,'The replacement is not reserved for this entry.');
    parsed.data.entry_code=expected.to;parsed.data.entry_code_aliases=(parsed.data.entry_code_aliases||[]).filter(c=>c!==expected.from&&c!==expected.to);parsed.data.entry_code_pending=null;
    rec.codePermit=true;rec.numberMigration=true;
    try{commitEntry(note.id,doc,matter.stringify(parsed.content,parsed.data),req.actor,'sequential-number-migration',null,false);}finally{delete rec.codePermit;delete rec.numberMigration;}
    res.json(noteJSON(store.get(note.id),true));
  });
  app.post('/api/entry-codes/backfill',async(req,res)=>{
    requireOwner(req);if(!reviewAuthority())fail(423,'Run initial numbering on Linux, then synchronize to Mac.');
    assertWritesEnabled(); if(syncApplying)fail(423,'Synchronization is saving. Retry after it finishes.');
    const targets=store.notes().filter(n=>!n.entry_code).sort((a,b)=>(a.date instanceof Date?a.date.toISOString():String(a.date)).localeCompare(b.date instanceof Date?b.date.toISOString():String(b.date))||a.id.localeCompare(b.id));
    const prepared=[];
    for(const note of targets){
      reviews.assertEntryWritable(note.id);const rec=store.record(note.id),doc=await live(note.id);
      if(rec.lease||rec.conflict||doc.getText('markdown').toString()!==rec.raw)fail(423,'Finish open edits before initial numbering.');
      prepared.push({note,rec,doc,hash:rec.hash});
    }
    for(const item of prepared){reviews.assertEntryWritable(item.note.id);if(item.rec.hash!==item.hash||item.doc.getText('markdown').toString()!==item.rec.raw)fail(409,'An entry changed. Retry initial numbering.');}
    const assigned=[];
    for(const {note,rec,doc} of prepared){
      const parsed=matter(rec.raw);Object.assign(parsed.data,store.codes.data(parsed.data,note.project,note.type,{consecutive:true,recoverUncoded:true}));
      rec.codePermit=true;
      try{commitEntry(note.id,doc,matter.stringify(parsed.content,parsed.data),req.actor,'entry-code-backfill',null,false);}finally{delete rec.codePermit;}
      assigned.push({id:note.id,entryCode:parsed.data.entry_code});
    }
    res.json({assigned,total:assigned.length});
  });
  app.post('/api/notes/:id/edit', async (req, res) => res.json(await editNote(req)));
  app.post('/api/notes/:id/move', async (req, res) => {
    const moving=authorizeNote(req, true); check(req.actor, req.body.project || moving.project, true);
    if (typeof req.body.requestId !== 'string' || req.body.requestId.length < 8 || req.body.requestId.length > 160) fail(400, 'Include a unique requestId before moving this entry.');
    const input = { ...req.body, id: req.params.id, operation: 'move' };
    res.json(await toolRequests.run(req.actor, input.requestId, 'edit', input, () => editNote({ ...req, body: input })));
  });
  const visibleRevision = (actor, raw) => { if (actor.role !== 'reader') return true; try { return matter(raw).data.status === 'published'; } catch { return false; } };
  const noteHistory = (actor, id) => store.history(id).filter(item => visibleRevision(actor, store.historyRaw(id, item.key)));
  function noteRevision(actor, id, key, kind='entry') { if(kind==='review' && actor.role==='reader')fail(403,'Reviews are available only to editors.'); const raw = String(key).startsWith('version/') ? versions.read(kind,id,key.slice(8)).raw : store.historyRaw(id, key); if (!visibleRevision(actor, raw)) fail(404, 'Revision not found.'); return raw; }
  app.get('/api/notes/:id/history', (req, res) => { authorizeNote(req); res.json(noteHistory(req.actor, req.params.id)); });
  app.get('/api/notes/:id/history/raw', (req, res) => { authorizeNote(req); res.type('text/markdown').send(noteRevision(req.actor, req.params.id, req.query.key)); });
  const versionList = (id,actor,kind='entry') => {
    authorizeNote({actor,params:{id}});
    if(kind==='entry')versions.ensureEntry(id);
    else {reviews.access(id,actor);const r=reviews.read({id},actor);if(r.exists)versions.capture('review',id,r.raw,{source:'baseline',protected:!!r.messages.length});}
    return {items:versions.records(kind,id).filter(v=>visibleRevision(actor,versions.blob(kind,id,v.hash))).map(v=>({...v,protected:v.protected||(kind==='entry'&&versions.pinned(id).has(v.hash)),key:'version/'+v.id})),retention:versions.prune(id)};
  };
  app.get('/api/notes/:id/versions',(req,res)=>res.json(versionList(req.params.id,req.actor,req.query.kind || 'entry')));
  app.get('/api/notes/:id/versions/:version',(req,res)=>{ const kind=req.query.kind||'entry';authorizeNote(req);if(kind==='review')reviews.access(req.params.id,req.actor); const item=versions.read(kind,req.params.id,req.params.version);if(!visibleRevision(req.actor,item.raw))fail(404,'Version not found.');res.json(item); });
  app.post('/api/notes/:id/versions/:version/restore',async(req,res)=>{
    const note=authorizeNote(req,true),doc=await live(note.id);reviews.assertEntryWritable(note.id);
    if(req.body.expectedHash!==digest(doc.getText('markdown').toString()))fail(409,'Entry changed. Read it again before restoring.');
    const saved=versions.read('entry',note.id,req.params.version),parsed=matter(saved.raw);Object.assign(parsed.data,{project:note.project,type:note.type,entry_code:note.entry_code,entry_code_aliases:note.entry_code_aliases,...(Object.hasOwn(note,'entry_code_pending')?{entry_code_pending:note.entry_code_pending}:{})});
    const raw=matter.stringify(parsed.content,parsed.data);store.validate(note.id,raw);commitEntry(note.id,doc,raw,req.actor,'version-restore');res.json(noteJSON(store.get(note.id),true));
  });
  app.get('/api/review-protocol',(req,res)=>{requireOwner(req);const text=reviews.rules();res.json({text,hash:digest(text)});});
  app.post('/api/review-protocol',(req,res)=>{requireOwner(req);const old=reviews.rules();if(req.body.expectedHash!==digest(old))fail(409,'Default review rules changed. Read them again.');if(typeof req.body.text!=='string'||!req.body.text.trim()||Buffer.byteLength(req.body.text)>64000)fail(422,'Provide protocol Markdown below 64 KiB.');atomicWrite(path.join(store.state,'settings-history',Date.now()+'-review-rules.md'),old);atomicWrite(reviews.rulesFile,req.body.text,0o644);res.json({hash:digest(req.body.text)});});
  app.get('/api/history-policy',(req,res)=>{requireOwner(req);res.json(versions.policy());});
  app.post('/api/history-policy',(req,res)=>{requireOwner(req);res.json(versions.savePolicy(req.body));});
  app.post('/api/notes/:id/restore', async (req, res) => {
    const note = authorizeNote(req, true), rec = store.record(note.id), doc = await live(note.id);
    if (rec.lease || rec.conflict) fail(423, 'Resolve the paused editing session first.');
    const old = doc.getText('markdown').toString();
    if (!req.body.expectedHash || req.body.expectedHash !== digest(old)) fail(409, 'The note has changed. Refresh before restoring.');
    const revision = matter(store.historyRaw(note.id, req.body.key)); Object.assign(revision.data,{project:note.project,type:note.type,entry_code:note.entry_code,entry_code_aliases:note.entry_code_aliases,...(Object.hasOwn(note,'entry_code_pending')?{entry_code_pending:note.entry_code_pending}:{})});
    const raw = matter.stringify(revision.content, revision.data); store.validate(note.id, raw); store.snapshot(note.id, old, true);
    commitEntry(note.id,doc,raw,req.actor,'restore'); res.json(noteJSON(store.get(note.id), true));
  });
  app.post('/api/notes/:id/file-edit', async (req, res) => {
    const note = authorizeNote(req, true), rec = store.record(note.id), doc = await live(note.id);
    reviews.assertEntryWritable(note.id);
    if (rec.lease || rec.conflict) fail(423, 'This document is already paused.');
    store.persist(note.id, doc); rec.lease = { key: randomBytes(24).toString('base64url'), login: req.actor.login };
    doc.broadcastStateless(JSON.stringify({ type: 'locked', message: 'This note is being edited as a file.' })); hocuspocus.closeConnections(liveName(rec));
    res.json({ lease: rec.lease.key, path: note.file });
  });
  async function importDisk(rec) {
    const original = fs.readFileSync(rec.file, 'utf8');
    if(reviews.active(rec.id) && digest(original)!==rec.hash){store.recover(rec.id,original,'review-rejected-disk');atomicWrite(rec.file,rec.raw,0o644);fail(423,'External edit preserved in recovery; the active review entry was restored.');}
    store.validate(rec.id, original); const disk = store.normalizePin(original, rec.raw), doc = await live(rec.id);
    const changed = disk !== rec.raw;
    if (changed) { versions.capture('entry',rec.id,rec.raw,{source:'baseline'}); versions.prepare('entry',rec.id,disk);store.snapshot(rec.id, rec.raw, true); }
    rec.importing = true;
    try { if (disk !== original) atomicWrite(rec.file, disk, 0o644); doc.transact(() => replaceText(doc, disk)); Object.assign(rec, { raw: disk, hash: digest(disk), update: Y.encodeStateAsUpdate(doc), savedAt: new Date().toISOString(), conflict: null }); store.checkpoint(rec); store.lastScan = 0; }
    finally { rec.importing = false; }
    recordDiskImport(rec.file);
    if (changed) {versions.capture('entry',rec.id,disk,{source:'file-import',actor:'filesystem'});}
    if (changed) store.recordActivity(store.get(rec.id));
    doc.broadcastStateless(JSON.stringify({ type: 'saved', hash: rec.hash, at: rec.savedAt }));
  }
  app.post('/api/notes/:id/file-edit/finish', async (req, res) => {
    const note = authorizeNote(req, true), rec = store.record(note.id);
    if (!rec.lease || !equal(req.body.lease, rec.lease.key) || req.actor.login !== rec.lease.login) fail(403, 'Invalid file-edit session.');
    await importDisk(rec); rec.lease = null; res.json(noteJSON(store.get(note.id), true));
  });
  app.post('/api/notes/:id/conflict', async (req, res) => {
    const note = authorizeNote(req, true), rec = store.record(note.id); if (!rec.conflict) fail(409, 'There is no file conflict.');
    if (req.body.strategy !== 'disk') fail(400, 'Reload the disk version; the editor version remains in recovery history.');
    await importDisk(rec); res.json(noteJSON(store.get(note.id), true));
  });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: attachmentLimit, files: 1 } });
  async function paperMetadata(req, update) {
    const note = authorizeNote(req, true), rec = store.record(note.id), doc = await live(note.id);
    if(!req.reviewGuard)reviews.assertEntryWritable(note.id);
    assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.');
    if (rec.lease || rec.conflict) fail(423, 'This note is paused for a file edit or conflict.');
    const old = doc.getText('markdown').toString(), parsed = matter(old), patch = update(parsed.data);
    if (!patch) return noteJSON(store.get(note.id), true);
    const next = matter.stringify(parsed.content, { ...parsed.data, ...patch }); store.validate(note.id, next); store.snapshot(note.id, old, true);
    commitEntry(note.id,doc,next,req.actor,'paper-metadata');
    return noteJSON(store.get(note.id), true);
  }
  const lookups = new Map();
  async function findPaperSource(req, pdfPath, filename) {
    const note = authorizeNote(req, true), file = store.attachment(note.id, pdfPath), key = `${note.id}:${pdfPath}`;
    if (path.extname(file).toLowerCase() !== '.pdf') fail(400, 'Choose an attached PDF.');
    if (!lookups.has(key)) {
      const current = noteJSON(note, true);
      const task = (options.paperLookup || lookupPaperSource)({ pdf: fs.readFileSync(file), filename, metadata: current.metadata });
      lookups.set(key, Promise.resolve(task).finally(() => lookups.delete(key)));
    }
    let result;
    try { result = await lookups.get(key); }
    catch { result = { lookup: { status: 'unavailable', message: 'Online lookup is unavailable. Your PDF is saved; try again later.', checked_at: new Date().toISOString() } }; }
    // Re-read the shared text after the network request. Preserve concurrent edits and manually entered links.
    const saved = await paperMetadata(req, data => {
      if (data.pdf_file !== pdfPath) return null;
      const patch = { source_lookup: result.lookup };
      if (result.lookup.status === 'matched') for (const field of ['source_url', 'pdf_url', 'doi', 'arxiv_id']) if (result[field] && !data[field]) patch[field] = result[field];
      return patch;
    });
    return saved;
  }
  app.post('/api/notes/:id/source-lookup', async (req, res) => {
    const note = authorizeNote(req, true), current = noteJSON(note, true);
    if (note.type !== 'paper' || !current.pdf_file) fail(400, 'Attach a PDF to a paper entry first.');
    res.json(await findPaperSource(req, current.pdf_file, path.basename(current.pdf_file).replace(/-[a-f0-9]{8}(?=\.pdf$)/i, '')));
  });
  async function attachFile(req) {
    assertWritesEnabled(); if (syncApplying) fail(423, 'Synchronization is saving. Try again shortly.');
    const note = authorizeNote(req, true); if (!req.file) fail(400, 'Choose a PDF, image, MP4, or WebM video.');
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!Object.hasOwn(attachmentTypes, ext)) fail(400, 'Upload a PDF, PNG, JPEG, GIF, WebP, MP4, or WebM file.');
    const filename = `${slugify(path.basename(req.file.originalname, ext)) || 'attachment'}-${randomBytes(4).toString('hex')}${ext}`;
    const target = path.join(store.projectRoot(note.project), 'attachments', filename); atomicWrite(target, req.file.buffer, 0o644);
    const pdfPath = path.relative(path.dirname(note.file), target).split(path.sep).join('/'); let paper;
    if (ext === '.pdf' && note.type === 'paper') {
      await paperMetadata(req, () => ({ pdf_file: pdfPath, source_lookup: { status: 'searching', message: 'PDF saved. Looking for its online source…' } }));
      paper = await findPaperSource(req, pdfPath, req.file.originalname);
    }
    return { path: pdfPath, name: req.file.originalname, isPdf: ext === '.pdf', isVideo: Object.hasOwn(videoTypes, ext), ...(paper ? { note: paper } : {}) };
  }
  app.post('/api/notes/:id/attachments', (req, _res, next) => { authorizeNote(req, true); next(); }, upload.single('file'), async (req, res) => res.status(201).json(await attachFile(req)));
  app.get('/api/notes/:id/file', (req, res) => {
    const note = authorizeNote(req), file = store.attachment(note.id, req.query.path);
    if (req.actor.role === 'reader' && path.extname(file).toLowerCase() === '.md') {
      const linked = store.scan().find(item => item.file === file);
      if (!linked || linked.status !== 'published') fail(404, 'Note not found.');
      check(req.actor, linked.project);
    }
    const ext = path.extname(file).toLowerCase();
    res.type(attachmentTypes[ext] || 'text/plain');
    if (ext === '.pdf' || Object.hasOwn(videoTypes, ext)) res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`);
    res.sendFile(file, { cacheControl: false, acceptRanges: true, dotfiles: 'deny' });
  });
  const toolReq = (actor, input) => ({ actor, params: { id: input.id }, body: input, get: () => undefined });
  const toolAuthorize = (actor, input, write = false, operation = '') => {if(write)assertWritesEnabled();return input.id ? operation.startsWith('todo_') ? authorizeTodo(actor, input.id, write) : authorizeNote(toolReq(actor, input), write) : check(actor, input.project || 'general', write);};
  const toolNote = note => {
    const { html, documentName, ...data } = note;
    const base = options.publicUrl || [...origins].find(origin => origin.startsWith('https://')) || `http://127.0.0.1:${server.address().port}`;
    return { ...data, url: `${base}/#/note/${encodeURIComponent(note.id)}`, markdownUrl: `${base}/api/notes/${encodeURIComponent(note.id)}/raw?view=1` };
  };
  const reviewRead = (input, actor) => {
    const value = reviews.read(input, actor);
    const rendered = message => ({ ...message, html: render(reviewDisplayMarkdown(message), input.id) });
    return { ...value, messages: value.messages?.map(rendered), summaries: value.summaries?.map(rendered), sessions: value.sessions?.map(session => ({ ...session, messages: session.messages.map(rendered), summaries: session.summaries?.map(rendered) })) };
  };
  const reviewCall = async (action, input, actor) => {
    assertWritesEnabled();
    reviews.access(input.id, actor, true);
    if (!['start', 'join', 'claim', 'draft', 'sign', 'edit', 'control', 'override', 'summary'].includes(action)) fail(404, 'Unknown review operation.');
    if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 160) fail(422, 'Include a unique review requestId.');
    if(action==='start'){const rec=store.record(input.id);if(rec.lease||rec.conflict)fail(423,'Finish file editing/conflicts before starting a review.'); const doc=await live(input.id);store.persist(input.id,doc);}
    const result = await toolRequests.run(actor, input.requestId, 'review_' + action, input, () => reviews[action](input, actor));
    return action === 'join' ? reviews.capability(input, actor, result) : result;
  };
  app.get('/api/notes/:id/review', (req, res) => res.json(reviewRead({ id: req.params.id }, req.actor)));
  app.get('/api/notes/:id/review/raw', (req, res) => {
    const data = reviews.read({ id: req.params.id }, req.actor); if (!data.exists) fail(404, 'No review has been started.');
    res.type(req.query.view ? 'text/plain' : 'text/markdown').send(data.raw);
  });
  app.get('/api/notes/:id/review/revisions/:hash', (req, res) => {
    reviews.access(req.params.id, req.actor);
    if (!/^[a-f0-9]{64}$/.test(req.params.hash)) fail(422, 'Invalid entry revision.');
    const file = path.join(store.state, 'review-history', req.params.id, req.params.hash + '.md');
    if (!fs.existsSync(file)) fail(404, 'Reviewed entry revision not found.');
    res.type('text/plain').send(fs.readFileSync(file, 'utf8'));
  });
  app.get('/api/notes/:id/review/sessions/:sessionId/version', (req, res) => {
    const { id, sessionId } = req.params;
    reviews.access(id, req.actor);
    const { draft, published, ...version } = reviews.workingVersion(id, sessionId, req.actor);
    const preview = raw => {
      const title = markdown.utils.escapeHtml(String(matter(raw).data.title || ''));
      return `<h1>${title}</h1>` + render(raw, id, { entry: true });
    };
    const html = preview(version.raw);
    const baseHtml = version.base === null ? null : version.base === version.raw ? html : preview(version.base);
    res.json({ ...version, html, baseHtml });
  });
  async function applyReviewedVersion(req, res, status) {
    const { id, sessionId } = req.params, actor = req.actor;
    reviews.access(id, actor, true);
    if (actor.role !== 'owner') fail(403, 'Only the notebook owner can apply a reviewed version.');
    const { requestId, expectedEntryHash, expectedWorkingHash } = req.body || {};
    if (typeof requestId !== 'string' || requestId.length < 8 || requestId.length > 160 ||
        ![expectedEntryHash, expectedWorkingHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
      fail(422, 'Open the review comparison before applying the reviewed version.');
    }
    const publish = status === 'published';
    const input = { id, sessionId, expectedEntryHash, expectedWorkingHash };
    const result = await toolRequests.run(actor, requestId, publish ? 'review_publish' : 'review_draft', input, async () => {
      const doc = await live(id);
      reviews.access(id, actor, true);
      const version = reviews.workingVersion(id, sessionId, actor);
      if (!version.latest || !version.complete || version.hash !== expectedWorkingHash) fail(409, 'Only the latest completed review with matching signed conclusions can be applied.');
      if (publish ? version.alreadyPublished : version.alreadyDraft) return { hash: version.entryHash };
      if (!(publish ? version.canPublish : version.canDraft) || version.entryHash !== expectedEntryHash || digest(doc.getText('markdown').toString()) !== expectedEntryHash) {
        fail(409, 'The displayed entry changed since this review began. Your edits were preserved.');
      }
      const rec = store.record(id);
      if (rec.lease || rec.conflict) fail(423, 'Finish file editing or resolve the file conflict before applying the reviewed version.');
      const next = version[status];
      store.validate(id, next);
      commitEntry(id, doc, next, actor, publish ? 'review-publication' : 'review-draft');
      return { hash: store.record(id).hash };
    }, { resumePending: true });
    res.json(result);
  }
  app.post('/api/notes/:id/review/sessions/:sessionId/draft', (req, res) => applyReviewedVersion(req, res, 'draft'));
  app.post('/api/notes/:id/review/sessions/:sessionId/publish', (req, res) => applyReviewedVersion(req, res, 'published'));
  app.post('/api/notes/:id/review/:action', async (req, res) => {
    const input = { ...req.body, id: req.params.id };
    if (req.params.action === 'read') return res.json(reviewRead(input, req.actor));
    if (req.params.action === 'wait') return res.json(await reviews.wait(input, req.actor, () => authenticate(req.headers)));
    res.json(await reviewCall(req.params.action, input, req.actor));
  });
  app.all('/mcp', notebookMcp({
    // Never elevate a reader or a project-limited member. Owner identities are
    // reduced to editors at this boundary; no administrative tools are exposed.
    actorFor(req) { const actor = authenticate(req.headers); return !actor || actor.via === 'cookie' ? null : { ...actor, role: actor.role === 'owner' ? 'editor' : actor.role }; },
    requests: toolRequests, authorize: toolAuthorize,
    allowedHosts: () => [...new Set([...origins].map(origin => new URL(origin).host))],
    operations: {
      reviewRead: (input, actor) => reviews.read(input, actor),
      reviewWait: (input, actor) => reviews.wait(input, actor, () => freshActor(actor)),
      reviewCall,
      journal: journalOperations,
      todoList: listTodos,
      todoRead: (input, actor) => todoJSON(authorizeTodo(actor, input.id), true),
      todoCreate: createTodo,
      todoUpdate: updateTodo,
      projects: projectsJSON,
      search(input, actor) {
        let notes = store.notes().filter(note => permitted(actor, note.project) && (actor.role !== 'reader' || note.status === 'published'));
        if (input.project) notes = notes.filter(note => note.project === input.project);
        if (input.type) notes = notes.filter(note => note.type === input.type);
        const ordered = matchingEntries(notes, input.query).map(note => {
          const snapshot = noteSnapshot(note);
          const data = snapshot.raw === note.raw ? note : noteMetadata(note, snapshot.raw).data;
          return { note, snapshot, order: noteOrder(note, data, snapshot.rec.savedAt) };
        }).sort((a, b) => compareNotes(a.order, b.order));
        const items = ordered.slice(input.offset, input.offset + input.limit)
          .map(({ note, snapshot }) => toolNote(noteJSON(note, false, { snapshot })));
        return { total: ordered.length, offset: input.offset, items };
      },
      read(input, actor) {
        const note = toolAuthorize(actor, input);
        if ((input.mode === 'section') !== (input.section !== undefined)) fail(422, 'Supply section only with section mode.');
        if (!input.mode || input.mode === 'full') return toolNote(noteJSON(note, true, { includeHtml: false }));
        const snapshot = noteSnapshot(note, true);
        const parsed = noteMetadata(note, snapshot.raw);
        const result = toolNote(noteJSON(note, false, { includeExcerpts: false, snapshot, parsed }));
        if (input.mode === 'metadata') return { ...result, metadata: parsed.data };
        const { lines, start, end } = noteSection(parsed.content, input.section);
        return { ...result, section: input.section, markdown: lines.slice(start, end).join('\n').trimEnd() };
      },
      create: (input, actor) => toolNote(createNote(toolReq(actor, input))),
      edit: async (input, actor) => {
        if (['section', 'replace', 'appendix'].includes(input.operation) && typeof input.text !== 'string') fail(400, 'Include the replacement Markdown text.');
        return toolNote(await editNote(toolReq(actor, input)));
      },
      history(input, actor) { toolAuthorize(actor, input); return input.kind==='review' ? versionList(input.id,actor,'review') : {items:noteHistory(actor,input.id),versions:versionList(input.id,actor,'entry').items}; },
      revision(input, actor) { toolAuthorize(actor, input); return { id: input.id, key: input.key, raw: noteRevision(actor, input.id, input.key, input.kind || 'entry') }; },
      async attach(input, actor) {
        const buffer = Buffer.from(input.data, 'base64'); if (buffer.length > MAX_TOOL_ATTACHMENT) fail(413, 'Tool uploads must be at most 10 MiB. Use the browser for larger files.');
        const result = await attachFile({ ...toolReq(actor, input), file: { originalname: input.filename, buffer } });
        const note = toolNote(result.note || noteJSON(store.get(input.id), true));
        return { ...result, note, fileUrl: new URL(`/api/notes/${encodeURIComponent(input.id)}/file?path=${encodeURIComponent(result.path)}`, note.url).href, markdown: attachmentMarkdown({ name: input.filename, path: result.path }) };
      },
    },
  }));
  const dist = path.join(defaultRoot, 'dist');
  app.use(express.static(dist, { index: false, dotfiles: 'deny', setHeaders(res, filename) { if (filename.includes('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); } }));
  app.get('/{*path}', (req, res) => { if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' }); res.sendFile(path.join(dist, 'index.html')); });
  app.use((error, _req, res, _next) => { if (res.headersSent) return; res.status(error.status || (error instanceof multer.MulterError ? 400 : 500)).json({ error: error.status || error instanceof multer.MulterError ? error.message : 'The notebook could not complete this request.' }); if (!error.status) console.error(error.message); });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    try {
      if (new URL(req.url, 'http://localhost').pathname !== '/collaboration') fail(404, 'Not found.');
      const origin = req.headers.origin, actor = authenticate(req.headers);
      if (!actor) fail(401, 'Not authorized.');
      if ((origin && !origins.has(origin)) || (!origin && actor.via === 'cookie')) fail(403, 'Origin not allowed.');
      wss.handleUpgrade(req, socket, head, ws => {
        const request = new Request(`http://localhost${req.url}`, { headers: req.headers });
        const connection = hocuspocus.handleConnection(ws, request, { actor });
        ws.on('message', data => connection.handleMessage(new Uint8Array(data)));
        ws.on('close', (code, reason) => connection.handleClose({ code, reason: reason.toString() }));
        ws.on('pong', () => connection.touch()); ws.on('error', () => {});
      });
    } catch (error) { socket.end(`HTTP/1.1 ${error.status || 403} Forbidden\r\nConnection: close\r\n\r\n`); }
  });
  const reviewHealth = setInterval(()=>reviews.tick(),15000);reviewHealth.unref();
  const heartbeat = setInterval(() => { for (const ws of wss.clients) { if (ws.readyState === 1) ws.ping(); } }, 25000); heartbeat.unref();
  const closeAccessSessions = () => { for (const ws of wss.clients) ws.close(1008, 'Access settings changed. Reconnect to verify access.'); };
  const accessWatcher = watchNotebookFiles(configFile, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 250 } }, { label: 'access', watch: options.watchFactory, onUnavailable: closeAccessSessions });
  accessWatcher.on('change', closeAccessSessions);
  const watcher = watchNotebookFiles(store.content, { ignoreInitial: true, ignored: contentWatchIgnored(store.content), awaitWriteFinish: { stabilityThreshold: 350, pollInterval: 100 } }, { label: 'content', watch: options.watchFactory });
  watcher.on('all', async (_event, file) => {
    if (background) replica.track(file);
    if (!file.endsWith('.md')) return;
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative.startsWith('content/_experiment-journal/')) {
      try { journal.indexChanged(relative); } catch (error) { console.warn('Journal index refresh:', error.message); }
      return;
    }
    store.lastScan = 0;
    for (const rec of store.records.values()) {
      if (rec.file !== file || rec.lease || rec.importing || rec.conflict || !fs.existsSync(file)) continue;
      try {
        const disk = fs.readFileSync(file, 'utf8'); if (digest(disk) === rec.hash) continue;
        if (rec.doc && rec.doc.getText('markdown').toString() !== rec.raw) {
          store.recover(rec.id, rec.doc.getText('markdown').toString(), 'editor'); store.recover(rec.id, disk, 'disk'); rec.conflict = true;
          rec.doc.broadcastStateless(JSON.stringify({ type: 'save-error', message: 'A file edit conflicts with unsaved editor text. Both versions are preserved.', conflict: true }));
        } else await importDisk(rec);
      } catch (error) { rec.doc?.broadcastStateless(JSON.stringify({ type: 'save-error', message: error.message })); }
    }
  });
  await new Promise(resolve => server.listen(port, host, resolve));
  const address = server.address();
  if (replicaConfig.enabled && !options.replicaManual) replica.start();
  const journalTimer = identity.id === 'linux' && setInterval(() => {
    if (writePaused() || syncApplying) return;
    try {
      journal.refresh(store.projects().map(project => project.slug));
    } catch (error) { console.warn('Experiment journal progress refresh:', error.message); }
  }, 30000);
  journalTimer?.unref?.();
  const numberTimer=setInterval(()=>kickNumbering(),15000);numberTimer.unref();kickNumbering();
  const close = async () => { numberingClosed=true;clearInterval(journalTimer);clearInterval(numberTimer);clearTimeout(numberKick);if(numberingTask)await numberingTask; reviews.close(); clearInterval(reviewHealth); clearInterval(heartbeat); await replica.close(); await watcher.close(); await accessWatcher.close(); journal.index.flush(); for (const ws of wss.clients) ws.terminate(); for (const promise of direct.values()) { try { await (await promise).disconnect(); } catch {} } hocuspocus.closeConnections(); hocuspocus.flushPendingStores(); await new Promise(resolve => server.close(resolve)); };
  return { app, server, store, reviews, versions, hocuspocus, replica, port: address.port, close, assignPendingNumbers, localKey, assistantKey, origins };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const notebook = await startNotebook();
  console.log(`Research Notebook listening on http://${process.env.HOST || '127.0.0.1'}:${notebook.port}`);
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await notebook.close(); process.exit(0); });
}
