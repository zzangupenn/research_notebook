import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { setImmediate as yieldToRequests, setTimeout as delay } from 'node:timers/promises';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail } from './storage.mjs';
import { canonical, mergeFile } from './replica-merge.mjs';

export const protocol = 1;
export const meshProtocol = 2;
export const maxBlob = 51 * 1024 * 1024;
const peerRequestTimeoutMs = 60_000;
const manifestRequestTimeoutMs = 300_000;
const reciprocalSyncTimeoutMs = 240_000;
const whiteSyncDelayMs = 30 * 60_000;
const retryDelayMs = 60_000;
const downloadWorkers = 12;
const archivePrefix = 'content/_experiment-archive';
const archiveSignature = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const hashPattern = /^[a-f0-9]{64}$/;
const historyKinds = ['history', 'recovery', 'todo-history', 'settings-history', 'tool-requests', 'review-history', 'versions'];
const projectOf = name => name.match(/^content\/(projects\/[^/]+|inbox)\//)?.[1];
const dateStamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export function validatePath(name) {
  if (typeof name !== 'string' || name.length > 1000 || name.includes('\\') || name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..') || !/^(content\/|state\/(history|recovery|todo-history|settings-history|tool-requests|review-history|versions)\/|state\/requests\.json$)/.test(name)) fail(400, 'Invalid synchronization path.');
  if (name.split('/').some(part => /\.(tmp|swp)$/.test(part))) fail(400, 'Temporary files are not synchronized.');
  return name;
}
function fileAt(root, name) {
  validatePath(name);
  const file = path.join(root, name.startsWith('state/') ? '.' + name : name);
  let ancestor = file;
  while (ancestor !== root) {
    if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) fail(400, 'Symbolic links are not synchronized.');
    ancestor = path.dirname(ancestor);
  }
  return file;
}
const read = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
const hashOf = bytes => bytes === null ? null : digest(bytes);

function backupMetadata(file) {
  // The generated snapshot puts its label and timestamp before the file map.
  const prefix = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  let length;
  try { length = fs.readSync(fd, prefix, 0, prefix.length, 0); }
  finally { fs.closeSync(fd); }
  const header = prefix.toString('utf8', 0, length);
  const heads = header.startsWith('---\n') && /^heads:[ \t]*(?:\{\})?[ \t]*\r?$/m.exec(header);
  if (heads) {
    const { data } = matter(header.slice(0, heads.index) + '---\n', {});
    if (data.created_at && data.label) return data;
  }
  // Keep reading older or externally imported index layouts.
  return matter(fs.readFileSync(file, 'utf8'), {}).data;
}


export class Replica {
  constructor({ root, config, beforeSnapshot = () => {}, apply, fetcher = fetch, now = () => Date.now(), coordinator = false }) {
    this.root = path.resolve(root); this.folder = path.join(this.root, '.state/replication'); this.backups = path.join(this.root, '.state/backups');
    this.config = config || { enabled: false }; this.beforeSnapshot = beforeSnapshot; this.apply = apply; this.fetcher = fetcher; this.now = now;
    this.startedAt = this.now();
    this.node = this.config.nodeId || 'unpaired';
    this.heads = coordinator ? {} : this.load('heads.json', {}); this.state = this.load('status.json', {}); this.conflicts = coordinator ? {} : this.load('conflicts.json', {});
    this.running = null; this.timer = null; this.pending = new Set();
    this.reciprocalRuns = new Map();
    this.archivedBlobs = new Map();
    this.archiveCachePath = path.join(this.folder, 'archive-cache-v1.cache');
    this.archiveCacheLoaded = false;
    this.archiveCacheDirty = false;
    this.validateConfig();
  }
  peers() {
    if(this.config.peers)return this.config.peers;
    return this.config.enabled?[{nodeId:this.config.peerNodeId,name:this.config.peerName||'Other computer',url:this.config.peerUrl,key:this.config.key}]:[];
  }
  get staggered() { return this.config.syncSchedule === 'staggered'; }
  scheduledPeers() {
    if (!this.staggered || this.config.host === 'mac') return this.peers();
    return this.peers().filter(peer => peer.host === 'mac');
  }
  fallbackPeer() {
    if (!this.staggered || this.config.host === 'mac') return;
    const mac = this.peers().find(peer => peer.host === 'mac');
    if (!mac) return;
    const lastExchange = Date.parse(this.peerState(mac).lastSuccess) || this.startedAt;
    const grace = (this.config.intervalMs || 3600000) + whiteSyncDelayMs;
    if (this.now() - lastExchange >= grace) return this.peers().find(peer => peer.host !== 'mac');
  }
  validateConfig() {
    if(!this.config.enabled)return;
    if(this.policyHash()&&!this.config.peers)fail(422,'An allocation policy requires protocol 2; do not restart a legacy writer.');
    const uuid=/^[a-f0-9-]{36}$/;
    if(!uuid.test(this.node))fail(422,'Invalid local replica identity.');
    if(this.config.peers&&(!Array.isArray(this.config.peers)||!this.config.peers.length||this.config.protocol!==meshProtocol))fail(422,'Configure protocol 2 and at least one peer.');
    const seen=new Set([this.node]);
    for(const peer of this.peers()) {
      if(!uuid.test(peer.nodeId)||seen.has(peer.nodeId)||typeof peer.key!=='string'||peer.key.length<32||!/^https:\/\/[^/]+\.ts\.net$|^http:\/\/127\.0\.0\.1:\d+$/.test(peer.url||''))fail(422,'Invalid or duplicate private replica peer.');
      seen.add(peer.nodeId);
    }
    if(this.config.peers&&(!['linux','mac','white'].includes(this.config.host)||this.peers().some(p=>!['linux','mac','white'].includes(p.host)||p.host===this.config.host)||new Set(this.peers().map(p=>p.host)).size!==this.peers().length))fail(422,'Configure distinct known peer host IDs.');
    if (this.staggered && (!this.config.peers || this.scheduledPeers().length !== (this.config.host === 'mac' ? 2 : 1))) fail(422, 'Staggered synchronization requires Primary and gateway-b to be paired with Mac mini.');
  }
  policyHash() {
    const file=path.join(this.root,'content/_entry-codes/allocation-policy.md');
    return fs.existsSync(file)?digest(fs.readFileSync(file)):null;
  }
  manifestIdentity() { return this.config.peers ? {protocol:meshProtocol,host:this.config.host,allocationPolicy:this.policyHash()} : {protocol}; }
  verifyManifest(remote,peer) {
    const required=this.config.peers?meshProtocol:protocol;
    if(remote.protocol!==required||remote.nodeId!==peer.nodeId||(required===meshProtocol&&(!this.policyHash()||remote.allocationPolicy!==this.policyHash()||remote.host!==peer.host))||!remote.heads||Array.isArray(remote.heads)||typeof remote.heads!=='object')fail(422,'The other host has an incompatible identity, allocation policy or sync format.');
  }
  peerState(peer) {
    this.state.peers ||= {};
    if(!this.state.peers[peer.nodeId])this.state.peers[peer.nodeId]=!this.config.peers?{lastAttempt:this.state.lastAttempt,lastSuccess:this.state.lastSuccess,lastResult:this.state.lastResult,error:this.state.error||''}:{};
    return this.state.peers[peer.nodeId];
  }
  paired(node,key) { return this.peers().find(p=>p.nodeId===node&&typeof key==='string'&&Buffer.byteLength(key)===Buffer.byteLength(p.key)&&timingSafeEqual(Buffer.from(key),Buffer.from(p.key))); }
  load(name, fallback) { try { return JSON.parse(fs.readFileSync(path.join(this.folder, name), 'utf8')); } catch { return fallback; } }
  save(name, value) { atomicWrite(path.join(this.folder, name), JSON.stringify(value)); }
  blobFile(id) { if (!hashPattern.test(id || '')) fail(400, 'Invalid backup object.'); return path.join(this.folder, 'blobs', id); }
  revFile(id) { if (!hashPattern.test(id || '')) fail(400, 'Invalid revision.'); return path.join(this.folder, 'revisions', id + '.json'); }
  blob(id) { if (id === null) return null; const bytes = fs.readFileSync(this.blobFile(id)); if (digest(bytes) !== id) fail(422, 'A backup object failed its hash check.'); return bytes; }
  putBlob(bytes) { const hash = digest(bytes), file = this.blobFile(hash); if (!fs.existsSync(file)) atomicWrite(file, bytes); return hash; }
  putRevision(blob, parents = []) {
    const revision = { blob, parents: [...new Set(parents.filter(Boolean))].sort() }, id = digest(canonical(revision));
    if (!fs.existsSync(this.revFile(id))) atomicWrite(this.revFile(id), canonical(revision));
    return id;
  }
  revision(id) {
    const data = JSON.parse(fs.readFileSync(this.revFile(id), 'utf8'));
    if (digest(canonical(data)) !== id || (data.blob !== null && !hashPattern.test(data.blob || '')) || !Array.isArray(data.parents) || data.parents.length > 2 || data.parents.some(id => !hashPattern.test(id))) fail(422, 'A synchronization revision is damaged.');
    return data;
  }
  // This local, disposable index must never be part of a replicated snapshot.
  // Check the entire file before accepting any entries. The inventory still
  // walks the filesystem, so an absent file cannot be resurrected by the cache.
  loadArchiveCache() {
    if (this.archiveCacheLoaded) return;
    this.archiveCacheLoaded = true;
    try {
      const raw = fs.readFileSync(this.archiveCachePath, 'utf8');
      const payload = raw.slice(65);
      if (raw[64] !== '\n' || digest(payload) !== raw.slice(0, 64)) return;
      const [version, node, entries] = JSON.parse(payload);
      if (version !== 1 || node !== this.node || !Array.isArray(entries)) return;
      const restored = new Map();
      for (const [name, value] of entries) {
        if (!name.startsWith(archivePrefix + '/') || typeof value?.signature !== 'string' ||
            typeof value.blob !== 'string' || !hashPattern.test(value.blob)) return;
        restored.set(name, value);
      }
      this.archivedBlobs = restored;
    } catch {
      // Missing, unreadable, or truncated cache: rebuild from the source files.
    }
  }
  saveArchiveCache() {
    if (!this.archiveCacheDirty) return;
    try {
      const payload = JSON.stringify([1, this.node, [...this.archivedBlobs]]);
      atomicWrite(this.archiveCachePath, digest(payload) + '\n' + payload);
      this.archiveCacheDirty = false;
    } catch (error) {
      // An optional optimization must not prevent the real backup from finishing.
      console.warn('Could not persist archive cache:', error.message);
    }
  }
  captureBlob(name, file) {
    if (!name.startsWith(archivePrefix + '/')) {
      if (fs.statSync(file).size > maxBlob) fail(413, 'A notebook file is too large to back up.');
      return this.putBlob(fs.readFileSync(file));
    }
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) fail(422, 'Only regular files can be archived.');
    if (stat.size > BigInt(maxBlob)) fail(413, 'A notebook file is too large to back up.');
    this.loadArchiveCache();
    const signature = archiveSignature(stat);
    const previous = this.archivedBlobs.get(name);
    if (previous?.signature === signature && fs.existsSync(this.blobFile(previous.blob))) return previous.blob;
    const blob = this.putBlob(fs.readFileSync(file));
    if (archiveSignature(fs.lstatSync(file, { bigint: true })) !== signature) {
      fail(409, 'An archive file changed while it was being read. Retry synchronization.');
    }
    this.archivedBlobs.set(name, { signature, blob });
    this.archiveCacheDirty = true;
    return blob;
  }
  *filesUnder(directory, prefix) {
    if (!fs.existsSync(directory)) return;
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.endsWith('.tmp') || item.name.endsWith('.swp')) continue;
      const name = prefix + '/' + item.name, file = path.join(directory, item.name);
      validatePath(name);
      if (item.isSymbolicLink()) fail(422, 'Remove symbolic links from notebook content before synchronizing.');
      if (item.isDirectory()) yield* this.filesUnder(file, name);
      else if (item.isFile()) yield { name, file };
    }
  }
  // On a cold start the archive can take minutes to hash. Only prime the
  // cache here. The actual capture below rechecks every signature and takes
  // the snapshot without yielding, including edits made while we were busy.
  async prepareArchive() {
    if (this.archiveReady) return;
    if (!this.archivePreparation) {
      this.archivePreparation = this.primeArchive().then(() => { this.archiveReady = true; })
        .finally(() => { this.archivePreparation = null; });
    }
    return this.archivePreparation;
  }
  async primeArchive() {
    const prefix = archivePrefix;
    let deadline = performance.now() + 20;
    for (const { name, file } of this.filesUnder(fileAt(this.root, prefix), prefix)) {
      if (performance.now() >= deadline) {
        await yieldToRequests();
        fileAt(this.root, name); // Recheck ancestors after allowing other work.
        deadline = performance.now() + 20;
      }
      try {
        this.captureBlob(name, file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  collectFiles() {
    this.beforeSnapshot();
    this.loadArchiveCache();
    const files = new Map(), folded = new Set();
    const walk = (directory, prefix) => {
      for (const { name, file } of this.filesUnder(directory, prefix)) {
        const key = name.normalize('NFC').toLowerCase();
        if (folded.has(key)) fail(422, 'Two file names collide on the Mac. Rename one before synchronizing.');
        folded.add(key);
        files.set(name, this.captureBlob(name, file));
      }
    };
    walk(path.join(this.root, 'content'), 'content');
    for (const kind of historyKinds) walk(path.join(this.root, '.state', kind), 'state/' + kind);
    if (fs.existsSync(path.join(this.root, '.state/requests.json'))) files.set('state/requests.json', this.putBlob(fs.readFileSync(path.join(this.root, '.state/requests.json'))));
    return files;
  }
  capture(files = this.collectFiles()) {
    for (const name of this.archivedBlobs.keys()) {
      if (files.has(name)) continue;
      this.archivedBlobs.delete(name);
      this.archiveCacheDirty = true;
    }
    for (const name of new Set([...Object.keys(this.heads), ...files.keys()])) {
      const blob = files.get(name) ?? null, previous = this.heads[name];
      if (!previous || this.revision(previous).blob !== blob) this.heads[name] = this.putRevision(blob, previous ? [previous] : []);
    }
    this.save('heads.json', this.heads);
    this.saveArchiveCache();
    return { ...this.manifestIdentity(), nodeId: this.node, heads: { ...this.heads } };
  }
  captureForSync() { return this.capture(); }
  snapshot(label = 'hourly', inventory = this.capture()) {
    const last = this.state.lastBackup;
    // Startup/retry checks can reuse a snapshot from this hour if it is identical.
    if (label !== 'manual' && last && this.now() - new Date(last.createdAt).getTime() < 3600000 && last.digest === digest(canonical(inventory.heads))) return last;
    const id = dateStamp() + '-' + randomUUID().slice(0, 8), createdAt = new Date(this.now()).toISOString();
    const folder = path.join(this.backups, id);
    atomicWrite(path.join(folder, 'index.md'), matter.stringify('# Notebook recovery snapshot\n\nExport this snapshot to a separate folder with scripts/notebook-backup.mjs. Original Markdown and attachments are stored by their verified hashes. Login keys are excluded.\n', { id, created_at: createdAt, node: this.node, label, heads: inventory.heads }));
    const access = path.join(this.root, 'config/access.json'); if (fs.existsSync(access)) atomicWrite(path.join(folder, 'access.json'), fs.readFileSync(access));
    this.state.lastBackup = { id, createdAt, digest: digest(canonical(inventory.heads)) }; this.save('status.json', this.state);
    for (const backup of this.listBackups()) if (this.now() - new Date(backup.createdAt).getTime() > 30 * 86400000) fs.rmSync(path.join(this.backups, backup.id), { recursive: true, force: true });
    return this.state.lastBackup;
  }
  listBackups() {
    if (!fs.existsSync(this.backups)) return [];
    return fs.readdirSync(this.backups).flatMap(id => {
      try {
        const { created_at, label } = backupMetadata(path.join(this.backups, id, 'index.md'));
        return [{ id, createdAt: new Date(created_at).toISOString(), label }];
      } catch { return []; }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  exportBackup(id, destination) {
    if (!/^[a-zA-Z0-9-]{10,100}$/.test(id)) fail(400, 'Choose a recovery snapshot.');
    if (fs.existsSync(destination)) fail(409, 'Export into a new folder so existing files cannot be overwritten.');
    const manifest = matter(fs.readFileSync(path.join(this.backups, id, 'index.md'), 'utf8'), {}).data;
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const [name, head] of Object.entries(manifest.heads)) {
      const { blob } = this.revision(head); if (!blob) continue;
      const bytes = this.blob(blob); if (digest(bytes) !== blob) fail(422, 'A backup object is damaged.');
      atomicWrite(fileAt(path.resolve(destination), name), bytes);
    }
    const access = path.join(this.backups, id, 'access.json'); if (fs.existsSync(access)) atomicWrite(path.join(destination, 'config/access.json'), fs.readFileSync(access));
    return destination;
  }
  headers(peer=this.peers()[0]) { return { 'X-Notebook-Sync-Key': peer.key, 'X-Notebook-Node': this.node }; }
  async request(route, options = {},peer=this.peers()[0]) {
    if(!peer)fail(503,'No matching peer is configured.');
    // Large inventories and reciprocal pulls can outlast an ordinary object read.
    const timeouts = { '/manifest': manifestRequestTimeoutMs, '/run': reciprocalSyncTimeoutMs };
    const timeout = timeouts[route] ?? peerRequestTimeoutMs;
    let response;
    try {
      response = await this.fetcher(peer.url + '/api/replica' + route, {
        ...options, headers: { ...this.headers(peer), ...options.headers },
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
    } catch (error) {
      if (error.name === 'TimeoutError') {
        const phase = route === '/run' ? 'waiting for the peer to finish syncing' : 'reading synchronization data from the peer';
        throw new Error(`Timed out after ${timeout / 1000} seconds while ${phase}.`, { cause: error });
      }
      throw error;
    }
    if (!response.ok) throw new Error(`The other host returned ${response.status}.`);
    return response;
  }
  async readManifest(peer) {
    const response = await this.request('/manifest', { headers: { 'Accept-Encoding': 'gzip' } }, peer);
    try {
      return await response.json();
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        throw new Error(`Timed out after ${manifestRequestTimeoutMs / 1000} seconds while receiving the peer’s sync inventory.`, { cause: error });
      }
      throw error;
    }
  }
  async download(head, seen = new Set(), peer = this.peers()[0]) {
    const pending = [head];
    while (pending.length) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      // Claim the revision so overlapping histories share a single download.
      seen.add(id);
      if (!fs.existsSync(this.revFile(id))) {
        const value = await (await this.request('/revisions/' + id, {}, peer)).json();
        if (digest(canonical(value)) !== id) fail(422, 'A transferred revision failed its hash check.');
        atomicWrite(this.revFile(id), canonical(value));
      }
      const revision = this.revision(id);
      if (revision.blob && !fs.existsSync(this.blobFile(revision.blob))) {
        const response = await this.request('/blobs/' + revision.blob, {}, peer);
        let size = 0; const chunks = [];
        for await (const chunk of response.body) { size += chunk.length; if (size > maxBlob) fail(413, 'A transferred file is too large.'); chunks.push(chunk); }
        const bytes = Buffer.concat(chunks);
        if (digest(bytes) !== revision.blob) fail(422, 'A transferred file failed its hash check.');
        this.putBlob(bytes);
      }
      pending.push(...revision.parents);
    }
  }
  async downloadHeads(heads, peer) {
    const seen = new Set();
    const queue = heads.values();
    // Awaiting cached revisions alone only schedules microtasks. Let HTTP
    // requests run between batches even when every object is already local.
    let deadline = performance.now() + 20, pause;
    let error;
    const worker = async () => {
      try {
        for (const head of queue) {
          if (error) break;
          if (!pause && performance.now() >= deadline) {
            pause = yieldToRequests().then(() => { deadline = performance.now() + 20; pause = null; });
          }
          if (pause) await pause;
          await this.download(head, seen, peer);
        }
      } catch (failure) {
        error ??= failure;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.transferConcurrency || downloadWorkers, heads.length) }, worker));
    if (error) throw error;
  }
  ancestors(head) {
    const depths = new Map([[head, 0]]), queue = [head];
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index];
      for (const parent of this.revision(id).parents) {
        if (depths.has(parent)) continue;
        depths.set(parent, depths.get(id) + 1);
        queue.push(parent);
      }
    }
    return depths;
  }
  common(left, right) {
    const a = this.ancestors(left), b = this.ancestors(right);
    let best = null, distance = Infinity;
    for (const [id, depth] of a) {
      if (!b.has(id)) continue;
      const candidate = depth + b.get(id);
      if (candidate < distance || (candidate === distance && id.localeCompare(best) < 0)) {
        best = id;
        distance = candidate;
      }
    }
    return best;
  }
  bytes(head) { return head ? this.blob(this.revision(head).blob) : null; }
  recordConflict(name, local, remote, base, remoteHeads,peer=this.peers()[0]) {
    const id = digest(canonical({ name, peer:peer.nodeId, heads: [local, remote].sort() }));
    // Replace only superseded candidates from the same peer; other peers'
    // versions remain independently actionable, and prior files remain archived.
    for(const [previous,item]of Object.entries(this.conflicts))if(previous!==id&&item.path===name&&item.peerId===peer.nodeId&&this.ancestors(remote).has(item.remote))delete this.conflicts[previous];
    this.conflicts[id] = { id, path: name, project: projectOf(name) || null, local, remote, base, peerId:peer.nodeId,peerName:peer.name||peer.host||peer.nodeId, peerHeads: remoteHeads, detectedAt: new Date(this.now()).toISOString() };
    const folder = path.join(this.folder, 'conflicts', id);
    atomicWrite(path.join(folder, 'index.md'), matter.stringify('# Synchronization conflict\n\nBoth versions are preserved. Resolve this conflict in Settings → Backups & sync.\n', { id, path: name, local, remote, base, detected_at: this.conflicts[id].detectedAt }));
    for (const [label, head] of [['local', local], ['peer', remote], ['base', base]]) { const value = this.bytes(head); if (value) atomicWrite(path.join(folder, label + (name.endsWith('.md') ? '.md' : '.bin')), value); }
    return this.conflicts[id];
  }
  async commitSnapshot(label, changes) {
    const expected = changes.map(c => this.heads[c.path]);
    await this.snapshot(label);
    if (changes.some((c, i) => this.heads[c.path] !== expected[i])) fail(409, 'Local changes arrived during synchronization. Retrying from the latest revision.');
    await this.commit(changes);
  }
  async commit(changes) {
    if (!changes.length) return;
    if (!this.apply) fail(503, 'The notebook importer is unavailable.');
    await this.apply(changes.map(change => ({ ...change, bytes: this.blob(change.blob), expectedBlob: this.heads[change.path] ? this.revision(this.heads[change.path]).blob : null })));
    for (const change of changes) this.heads[change.path] = change.head;
    this.save('heads.json', this.heads);
  }
  async reconcile(remote,peer=this.peers()[0],{downloaded=false}={}) {
    this.verifyManifest(remote,peer);
    for (const [name, head] of Object.entries(remote.heads)) { validatePath(name); if (!hashPattern.test(head)) fail(422, 'Invalid remote revision.'); }
    if (!downloaded) await this.downloadHeads(Object.values(remote.heads), peer);
    await this.captureForSync(); // Re-read after the network transfer, including edits made while downloading.
    for(const [id,item]of Object.entries({...this.conflicts}))if(this.heads[item.path]&&this.heads[item.path]!==item.local){
      delete this.conflicts[id];const local=this.heads[item.path];
      if(!this.ancestors(local).has(item.remote)){const source=this.peers().find(p=>p.nodeId===item.peerId)||peer;this.recordConflict(item.path,local,item.remote,this.common(local,item.remote),item.peerHeads,source);}
    }
    const changes = [], conflicts = [], blocked = new Set();
    const sourcePeer=peer;
    for (const name of this.protectedPaths || []) {
      const project = projectOf(name);
      if (project && remote.heads[name] && remote.heads[name] !== this.heads[name]) blocked.add(project);
    }
    for (const [name, peer] of Object.entries(remote.heads)) {
      const local = this.heads[name]; if (local === peer) continue;
      const common = local ? this.common(local, peer) : null;
      if (common === peer) continue;
      let blob, head;
      try {
        if (!local || common === local) { blob = this.revision(peer).blob; head = peer; }
        else {
          const bytes = [common, local, peer].map(id => this.bytes(id));
          if (bytes.some(value => value !== null && !Buffer.from(value.toString('utf8')).equals(value))) throw new Error('Binary versions differ.');
          const merged = mergeFile(name, ...bytes.map(value => value?.toString('utf8') ?? null));
          blob = merged === null ? null : this.putBlob(Buffer.from(merged)); head = this.putRevision(blob, [local, peer]);
        }
        changes.push({ path: name, blob, head });
      } catch {
        conflicts.push(this.recordConflict(name, local, peer, common, remote.heads,sourcePeer));
        const project = projectOf(name); if (project) blocked.add(project);
      }
    }
    // A newly created file has no common path with a project deletion.
    // Check the resulting tree on both sides, including the side where the
    // overview is already a tombstone and the peer adds a new child.
    const proposed = new Map(changes.map(change => [change.path, change]));
    for (const [name, remoteHead] of Object.entries(remote.heads)) {
      if (!/^content\/projects\/[^/]+\/index\.md$/.test(name)) continue;
      const project = projectOf(name), local = this.heads[name];
      if (!local || local === remoteHead || blocked.has(project)) continue;
      const candidate = proposed.get(name)?.head || local;
      if (this.revision(candidate).blob !== null) continue;
      const prefix = name.slice(0, -'index.md'.length);
      const newChild = changes.some(c => c.path.startsWith(prefix) && c.blob !== null);
      const keptChild = Object.keys(this.heads).some(path => path.startsWith(prefix) && path !== name
        && !proposed.has(path) && this.revision(this.heads[path]).blob !== null);
      if (!newChild && !keptChild) continue;
      const base = this.common(local, remoteHead);
      conflicts.push(this.recordConflict(name, local, remoteHead, base, remote.heads, sourcePeer));
      blocked.add(project);
    }
    // A delete/edit conflict must never remove the containing project and hide
    // an edited note. Keep that project's pending changes together for review.
    // A move connects two project folders through one stable entry/task ID.
    // If either half conflicts, defer the other half as well.
    for(const item of Object.values(this.conflicts)){const candidate=changes.find(c=>c.path===item.path)?.head||this.heads[item.path]||item.local;if(item.project&&!this.ancestors(candidate).has(item.remote))blocked.add(item.project);}
    const related = new Map();
    for (const name of new Set([...changes.map(change => change.path), ...conflicts.map(item => item.path)])) {
      const project = projectOf(name); if (!project || !name.endsWith('.md') || name.includes('/attachments/')) continue;
      for (const head of [this.heads[name], remote.heads[name]]) {
        if (!head) continue;
        // A deletion's parent still identifies the item that moved.
        const revision = this.revision(head), heads = revision.blob ? [head] : revision.parents;
        for (const version of heads) {
          const bytes = this.bytes(version); if (!bytes) continue;
          try { const id = matter(bytes.toString('utf8'), {}).data.id; if (id) { const projects = related.get(id) || new Set(); projects.add(project); related.set(id, projects); } } catch {}
        }
      }
    }
    let expanded;
    do { expanded = false; for (const projects of related.values()) if ([...projects].some(project => blocked.has(project))) for (const project of projects) if (!blocked.has(project)) { blocked.add(project); expanded = true; } } while (expanded);
    const ready = changes.filter(change => !this.protectedPaths?.has(change.path) && !blocked.has(projectOf(change.path))&&!Object.values(this.conflicts).some(c=>c.path===change.path&&!this.ancestors(change.head).has(c.remote)));
    if (ready.length) await this.commitSnapshot('before-sync', ready);
    for (const [id, item] of Object.entries(this.conflicts)) if (!conflicts.some(current => current.id === id) && this.heads[item.path] && this.ancestors(this.heads[item.path]).has(item.remote)) delete this.conflicts[id];
    this.save('conflicts.json', this.conflicts);
    return { changed: ready.length, conflicts: conflicts.length, deferred: changes.length - ready.length };
  }
  startReciprocal(peer) {
    if (this.running || this.resolving) fail(423, 'The peer is busy synchronizing.');
    const receipt = { id: randomUUID(), status: 'running' };
    this.reciprocalRuns.set(peer.nodeId, receipt);
    void this.run({ notify: false, peerNodeId: peer.nodeId }).then(
      () => {
        // Only this exchange belongs in the receipt, not a different link's status.
        receipt.result = this.peerState(peer).lastResult;
        receipt.status = 'completed';
      },
      error => { Object.assign(receipt, { status: 'failed', error: error.message }); },
    );
    return { id: receipt.id };
  }
  reciprocalStatus(peer, id) {
    const receipt = this.reciprocalRuns.get(peer.nodeId);
    if (receipt?.id !== id) fail(404, 'This reciprocal exchange has expired.');
    return receipt;
  }
  async notifyPeer(peer) {
    const reply = await this.request('/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: false, ...(this.staggered ? { completion: 'receipt' } : {}) }),
    }, peer);
    if (reply.status !== 202) {
      const status = await reply.json();
      return status.peers?.find(item => item.nodeId === this.node)?.lastResult ?? status.lastResult;
    }
    if (!this.staggered) return { deferred: 1 };
    const { id } = await reply.json();
    if (!/^[a-f0-9-]{36}$/.test(id || '')) throw new Error('The peer queued its exchange. Waiting for it to finish before retrying.');
    // Each status request has its own deadline. A large exchange can stay
    // active for longer while still requiring confirmed completion.
    for (;;) {
      const receipt = await (await this.request('/run/' + id, {}, peer)).json();
      if (receipt.status === 'completed') return receipt.result;
      if (receipt.status !== 'running') throw new Error(receipt.error || 'The peer did not complete synchronization.');
      await delay(3000);
    }
  }
  async pull(peer) {
    await this.prepareArchive();
    await this.snapshot('hourly');
    return this.reconcile(await this.readManifest(peer), peer);
  }
  async run({ notify = true, peerNodeId, dueOnly=false } = {}) {
    if (!this.config.enabled) fail(503, 'Synchronization is not configured.');
    if (this.resolving) fail(423, 'Finish resolving the conflict before synchronizing.');
    if(peerNodeId&&!this.peers().some(p=>p.nodeId===peerNodeId))fail(400,'Unknown synchronization peer.');
    if (this.running) return this.running;
    const selected=peerNodeId ? this.peers().filter(p=>p.nodeId===peerNodeId)
      : this.scheduledPeers().filter(p=>!dueOnly||this.due(p));
    this.running=Promise.resolve().then(async()=>{
      const attempted=new Set(),errors=[];
      const exchange=async(peer,shouldNotify)=>{
        attempted.add(peer.nodeId);
        const state=this.peerState(peer);
        state.lastAttempt=new Date(this.now()).toISOString();state.error='';
        this.state.lastAttempt=state.lastAttempt;this.save('status.json',this.state);
        try {
          const result=await this.pull(peer);
          if (shouldNotify) {
            const reciprocal = await this.notifyPeer(peer);
            if (reciprocal?.deferred) result.peerDeferred = reciprocal.deferred;
            if (reciprocal?.conflicts) result.peerConflicts = reciprocal.conflicts;
          }
          const completed = new Date(this.now()).toISOString();
          await this.snapshot('after-sync');
          state.lastSuccess=completed;state.lastResult=result;
          this.state.lastResult=result;
        }catch(error){state.error=error.message;errors.push(error);}
        finally {this.save('status.json',this.state);}
      };
      for(const peer of selected)await exchange(peer,notify);
      // Inbound reciprocal pulls never notify another peer. Coalesce each peer
      // once per run, rather than awaiting another coordinator and forming cycles.
      for(const nodeId of this.pending){this.pending.delete(nodeId);if(!attempted.has(nodeId)){const peer=this.peers().find(p=>p.nodeId===nodeId);if(peer)await exchange(peer,false);}}
      Object.assign(this.state, this.scheduleHealth());
      this.save('status.json',this.state);
      if(errors.length===selected.length&&errors.length)throw errors[0];
    }).finally(()=>{this.running=null;}).then(()=>this.status());
    return this.running;
  }
  enqueue(peerNodeId){this.pending.add(peerNodeId);}
  scheduleHealth() {
    const peers = this.scheduledPeers();
    const states = peers.map(peer => this.peerState(peer));
    return {
      lastSuccess: states.length && states.every(state => state.lastSuccess) ? states.map(state => state.lastSuccess).sort()[0] : null,
      error: states.map((state, index) => state.error ? `${peers[index].name || peers[index].host || 'Peer'}: ${state.error}` : '').filter(Boolean).join('; '),
    };
  }
  canRetry(peer) { return this.now() - new Date(this.peerState(peer).lastAttempt || 0).getTime() >= retryDelayMs; }
  due(peer) { return this.canRetry(peer) && this.now() - new Date(this.peerState(peer).lastSuccess || 0).getTime() >= (this.config.intervalMs || 3600000); }
  whiteDueAt(linux, white) {
    const upstream = Date.parse(this.peerState(linux).lastSuccess);
    if (!Number.isFinite(upstream)) return null;
    const dueAt = upstream + whiteSyncDelayMs;
    return new Date(this.peerState(white).lastSuccess || 0).getTime() < dueAt ? dueAt : null;
  }
  start() {
    if (!this.config.enabled) return;
    this.timer=setInterval(()=>this.tick().catch(()=>{}),30000);this.timer.unref();
    this.tick().catch(()=>{});
  }
  async tick() {
    if (this.running || this.resolving || !this.config.enabled) return;
    if (!this.staggered) {
      if (this.peers().some(peer => this.due(peer))) return this.run({ dueOnly: true });
      return;
    }
    if (this.config.host !== 'mac') {
      const fallback = this.config.host === 'linux' && this.fallbackPeer();
      if (fallback && this.due(fallback)) return this.run({ peerNodeId: fallback.nodeId });
      return;
    }
    const linux = this.peers().find(peer => peer.host === 'linux');
    const white = this.peers().find(peer => peer.host === 'white');
    const whiteDue = this.whiteDueAt(linux, white);
    if (whiteDue !== null && whiteDue <= this.now() && this.canRetry(white)) return this.run({ peerNodeId: white.nodeId });
    if (this.due(linux)) return this.run({ peerNodeId: linux.nodeId });
  }
  async close() {clearInterval(this.timer);if(this.running)await this.running.catch(()=>{});}
  conflictSummary() {
    return Object.values(this.conflicts).map(({id,path,project,local,remote,detectedAt,peerId,peerName})=>({id,path,project,local,remote,detectedAt,peerId,peerName,localDeleted:this.revision(local).blob===null,peerDeleted:this.revision(remote).blob===null}));
  }
  status({ includeBackups = true } = {}) {
    const fallback = this.fallbackPeer();
    const displayedPeers = this.scheduledPeers();
    if (fallback) displayedPeers.push(fallback);
    const peers = displayedPeers.map(peer => {
      const state = this.peerState(peer);
      return {
        nodeId: peer.nodeId, host: peer.host, name: peer.name || peer.host || peer.nodeId, url: peer.url,
        lastAttempt: state.lastAttempt || null, lastSuccess: state.lastSuccess || null,
        error: state.error || '', lastResult: state.lastResult || null,
      };
    });
    const successful = peer => peer.lastSuccess && !peer.error;
    const freshnessWindow = (this.config.intervalMs || 3600000) + retryDelayMs;
    const fresh = peer => successful(peer) && !peer.lastResult?.deferred
      && !peer.lastResult?.peerDeferred && !peer.lastResult?.peerConflicts && this.now() - Date.parse(peer.lastSuccess) <= freshnessWindow;
    const allFresh = peers.length > 0 && peers.every(fresh);
    const healthy = peers.filter(fallback ? fresh : successful).length;
    return { enabled: this.config.enabled === true, host: this.config.name || 'This computer', nodeId: this.node, peer: peers[0]?.name||'Other computer',peerUrl:peers[0]?.url||null,peers,syncSchedule:this.config.syncSchedule ?? null,partial:healthy>0&&!allFresh,allFresh,intervalMinutes:(this.config.intervalMs||3600000)/60000,running:!!this.running,lastAttempt:this.state.lastAttempt||null,...this.scheduleHealth(),lastResult:this.state.lastResult||null,lastBackup:this.state.lastBackup||null,...(includeBackups ? { backups: this.listBackups() } : {}),retentionDays:30,conflicts:this.conflictSummary() };
  }
  conflictVersion(id, version) {
    const item = this.conflicts[id]; if (!item || !['local', 'peer', 'base'].includes(version)) fail(404, 'Conflict version not found.');
    return { ...item, bytes: this.bytes(version === 'peer' ? item.remote : item[version]) };
  }
  async resolve(id, input) {
    if (this.running || this.resolving) fail(423, 'Wait for synchronization to finish.');
    this.resolving = true;
    try {
    const item = this.conflicts[id]; if (!item) fail(404, 'Conflict not found.');
    await this.captureForSync();
    if (input.expectedHead !== this.heads[item.path] || this.heads[item.path] !== item.local) fail(409, 'The file changed. Synchronize again before resolving it.');
    if (!['local', 'peer', 'text'].includes(input.version)) fail(400, 'Choose a preserved version.');
    let bytes = input.version === 'text' && typeof input.text === 'string' ? Buffer.from(input.text) : this.bytes(input.version === 'peer' ? item.remote : item.local);
    if (bytes === null) fail(400, 'Keep an available version here. Use the normal named deletion confirmation to delete an item.');
    const changes = [{ path: item.path, blob: this.putBlob(bytes), head: this.putRevision(this.putBlob(bytes), [item.local, item.remote]) }];
    if (item.project) {
      // Keeping an edited project also acknowledges the peer's deletion of its
      // unchanged siblings/index, preserving the available project as a whole.
      for (const name of new Set([...Object.keys(this.heads), ...Object.keys(item.peerHeads)])) {
        if (name === item.path || projectOf(name) !== item.project) continue;
        const local = this.heads[name], peer = item.peerHeads[name]; if (!local || !peer || local === peer) continue;
        const a = this.bytes(local), b = this.bytes(peer);
        if ((a === null) === (b === null)) continue;
        const value = a || b, blob = this.putBlob(value);
        changes.push({ path: name, blob, head: this.putRevision(blob, [local, peer]) });
      }
    }
    await this.commitSnapshot('before-resolution', changes);
    delete this.conflicts[id];
    for(const [otherId,other]of Object.entries({...this.conflicts}))if(other.path===item.path){
      delete this.conflicts[otherId];const local=this.heads[item.path];
      if(!this.ancestors(local).has(other.remote)){const peer=this.peers().find(p=>p.nodeId===other.peerId)||this.peers()[0];this.recordConflict(other.path,local,other.remote,this.common(local,other.remote),other.peerHeads,peer);}
    }
    this.save('conflicts.json', this.conflicts);
    return this.status();
    } finally { this.resolving = false; }
  }
  async bootstrap(peer=this.peers()[0]) {
    const content = path.join(this.root, 'content');
    if (fs.existsSync(content) && fs.readdirSync(content).length) fail(409, 'Initial setup needs an empty content folder.');
    const remote = await this.readManifest(peer);
    // Empty destinations may adopt the policy from an authenticated v2 seed.
    if(this.config.peers&&!this.policyHash()){
      const policyHead=remote.heads?.['content/_entry-codes/allocation-policy.md'];
      if(remote.protocol!==meshProtocol||remote.nodeId!==peer.nodeId||!hashPattern.test(remote.allocationPolicy||'')||!hashPattern.test(policyHead||''))fail(422,'Unexpected initial host or policy.');
      await this.download(policyHead, undefined, peer);
      const bytes=this.bytes(policyHead);if(!bytes||digest(bytes)!==remote.allocationPolicy)fail(422,'Initial allocation policy failed verification.');
      const {validateAllocationPolicy}=await import('./entry-codes.mjs');validateAllocationPolicy(bytes.toString('utf8'));
      atomicWrite(path.join(this.root,'content/_entry-codes/allocation-policy.md'),bytes);
    }
    this.verifyManifest(remote,peer);
    const seen = new Set();
    for (const [name, head] of Object.entries(remote.heads)) { validatePath(name); await this.download(head, seen, peer); const bytes = this.bytes(head); if (bytes) atomicWrite(fileAt(this.root, name), bytes); }
    this.heads = remote.heads; this.save('heads.json', this.heads); this.snapshot('initial-copy');
    return { files: Object.keys(this.heads).length };
  }
}

export { fileAt, hashOf };
