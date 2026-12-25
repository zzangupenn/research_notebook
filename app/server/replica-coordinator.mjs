// Only the scheduler, authentication and small status records live with the
// HTTP server. Inventory, ancestry and recovery objects belong to the child.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import path from 'node:path';
import { Replica, fileAt } from './replica.mjs';
import { fail } from './storage.mjs';
import { isJournalArchivePath } from './experiment-archive.mjs';

const saves = channel('notebook:replica-save');
const errorInfo = e => ({ message: e.message, status: e.status || 503 });
export class ReplicaCoordinator extends Replica {
  constructor(options) {
    super({ ...options, coordinator: true });
    this.jobs = new Map();
    this.summaries = [];
    this.backupList = [];
    this.sequence = 0;
    this.testLogin = options.testLogin;
    this.track = file => {
      if (!this.changed) return;
      const rel = path.relative(this.root, file);
      if (rel.split('/').some(part => /\.(tmp|swp)$/.test(part))) return;
      if (rel.startsWith('content/')) this.changed.add(rel);
      else if (/^\.state\/(history|recovery|todo-history|settings-history|tool-requests|review-history|versions|requests\.json)(\/|$)/.test(rel)) this.changed.add(rel.slice(1));
      else return;
      this.sequence++;
    };
    saves.subscribe(this.track);
    let previous = performance.now();
    this.monitor = setInterval(() => {
      const now = performance.now();
      if (now-previous > 290 && this.child?.connected) this.child.send({kind:'pressure'});
      previous = now;
    },250);
    this.monitor.unref();
    this.spawn();
  }
  spawn() {
    if (this.closing || this.child) return;
    const child = this.child = fork(new URL('./replica-worker.mjs', import.meta.url), [], {
      execArgv: [], serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    this.workerError = 'Starting background synchronization.';
    child.on('message', msg => {
      if (this.child !== child) return;
      if (msg.kind === 'info') {
        this.summaries = msg.conflicts;
        if (msg.backups) this.backupList = msg.backups;
        if (msg.lastBackup && this.state.lastBackup?.id !== msg.lastBackup.id) {
          this.state.lastBackup = msg.lastBackup;
          try { this.save('status.json', this.state); } catch (e) { console.warn('Backup status:',e.message); }
        }
        this.workerError = msg.error || '';
      } else if (msg.kind === 'request') {
        const task = this.respond(msg, child);
        if (msg.op === 'apply') this.applying = task;
        task.then(value => this.reply(child, msg.id, {value}), e => this.reply(child,msg.id,{error:errorInfo(e)}));
      } else {
        const job = this.jobs.get(msg.id);
        if (!job) return;
        this.jobs.delete(msg.id);
        if (msg.error) job.reject(Object.assign(new Error(msg.error.message),msg.error));
        else job.resolve(msg.value);
      }
    });
    const exited = () => {
      if (this.child !== child) return;
      this.child = null;
      this.changed = null;
      this.workerError = 'Background synchronization interrupted. Retrying.';
      for (const job of this.jobs.values()) job.reject(Object.assign(new Error(this.workerError),{status:503}));
      this.jobs.clear();
      if (!this.closing) setTimeout(async () => { await this.applying?.catch(()=>{}); this.spawn(); }, 2000).unref();
    };
    child.once('exit',exited);
    child.on('error', error => {
      console.warn('Background synchronization:',error.message);
      if (!child.pid) exited();
    });
    child.send({kind:'init',root:this.root,config:this.config,testLogin:this.testLogin});
  }
  reply(child, id, body) {
    if (this.child === child && child.connected) child.send({kind:'reply',id,...body});
  }
  requestWork(op, args = {}) {
    const child = this.child;
    if (!child?.connected) fail(503, 'Background synchronization is restarting.');
    const id = randomUUID();
    return new Promise((resolve,reject) => {
      this.jobs.set(id,{resolve,reject});
      child.send({kind:'work',id,op,args}, error => {
        if (error) { this.jobs.delete(id); reject(error); }
      });
    });
  }
  async respond({op,args}, child) {
    if (op === 'begin') {
      const protectedFiles = this.beforeSnapshot();
      this.changed = new Set();
      return {sequence:this.sequence, protectedFiles};
    }
    if (op === 'drain') {
      const paths = [...this.changed];
      this.changed.clear();
      if (!paths.length) this.changed = null;
      const protectedFiles = paths.length ? [] : this.beforeSnapshot();
      if (protectedFiles.length) this.held = protectedFiles.length;
      else if (!paths.length) this.held = 0;
      return {paths, sequence:this.sequence, protectedFiles};
    }
    if (op === 'apply') return this.importChanges(args, child);
    fail(400, 'Unknown sync request.');
  }
  async importChanges({changes, token, offset=0}, child) {
    const temporary = [];
    try {
      // Immutable archive files are prepared asynchronously outside the
      // destination. Only the server can publish them, after final validation.
      for (const c of changes) {
        if (c.blob === null) { c.bytes = null; continue; }
        const src = this.blobFile(c.blob);
        if (c.expectedBlob === null && isJournalArchivePath(c.path)) {
          fileAt(this.root,c.path);
          const tmp = path.join(this.root,'content','.sync-'+token+'-'+(offset+temporary.length)+'.tmp');
          await fs.promises.copyFile(src,tmp,fs.constants.COPYFILE_EXCL);
          temporary.push(tmp);
          const fd = await fs.promises.open(tmp,'r');
          try { await fd.chmod(0o644); await fd.sync(); } finally { await fd.close(); }
          c.staged = tmp;
          c.bytes = Buffer.alloc(0);
        } else c.bytes = await fs.promises.readFile(src);
        if (this.child !== child) fail(503,'Worker restarted during preparation.');
      }
      await this.apply(changes, () => this.child === child);
    } finally {
      for (const tmp of temporary) await fs.promises.rm(tmp,{force:true}).catch(()=>{});
    }
  }
  conflictSummary() { return this.summaries; }
  listBackups() { return this.backupList; }
  status(options) {
    const s = super.status(options);
    if (this.workerError) Object.assign(s,{error:this.workerError,allFresh:false,partial:false});
    if (this.held) s.pendingEdits = this.held;
    if (this.jobs.size) { s.phase = this.phase || 'preparing'; s.running = true; }
    if (this.held || s.peers.some(p => p.lastResult?.deferred)) { s.allFresh = false; s.partial = true; }
    return s;
  }
  async work(op,args) {
    try { this.phase = op; return await this.requestWork(op,args); }
    finally { this.phase = null; }
  }
  async pull(peer) {
    return this.work('pull',{peer});
  }
  snapshot(label) { return this.work('snapshot',{label}); }
  async prepareArchive() {} // The worker primes its cache on demand.
  async resolve(id,input) {
    if (this.running || this.resolving) fail(423,'Wait for synchronization to finish.');
    this.resolving = true;
    try { await this.work('resolve',{id,input}); return this.status(); }
    finally { this.resolving = false; }
  }
  async close() {
    await super.close();
    this.closing = true;
    clearInterval(this.monitor);
    saves.unsubscribe(this.track);
    const child = this.child;
    if (!child) return;
    await new Promise(resolve => {
      child.once('exit',resolve);
      if (child.connected) child.disconnect();
    });
  }
}
