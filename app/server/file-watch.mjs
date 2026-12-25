import { EventEmitter } from 'node:events';
import path from 'node:path';
import chokidar from 'chokidar';

export function contentWatchIgnored(root) {
  const trash = path.join(root, '.trash');
  return (file, stat) => file === trash || file.startsWith(trash + path.sep) || !!(stat?.isFile() && !file.endsWith('.md'));
}

// fs.watch quotas are shared with editors and other applications. A quota
// error must not terminate the notebook or silently disable file monitoring.
export function watchNotebookFiles(paths, options = {}, controls = {}) {
  const { watch = (paths, options) => chokidar.watch(paths, options), retryMs = 2000, label = 'files', onUnavailable = () => {}, warn = message => console.warn(message) } = controls;
  const events = new EventEmitter();
  let current = null, stopped = false, generation = 0, timer = null, closing = Promise.resolve();
  let status = { mode: 'native', state: 'starting', errorCode: null };
  const stop = async watcher => { try { await watcher?.close(); } catch {} };
  function start(polling) {
    if (stopped) return;
    const version = ++generation;
    status = { mode: polling ? 'polling' : 'native', state: 'starting', errorCode: null };
    const fail = error => {
      if (stopped || version !== generation) return;
      generation++; // Ignore queued events from the failed watcher.
      status = { mode: polling ? 'polling' : 'native', state: 'recovering', errorCode: error?.code || 'WATCH_ERROR' };
      onUnavailable();
      warn(`Notebook ${label} monitoring interrupted (${status.errorCode}); ${polling ? 'retrying polling' : 'switching to polling'}.`);
      events.emit('unavailable', { ...status });
      const previous = current; current = null;
      closing = stop(previous).then(() => {
        if (stopped) return;
        if (!polling) start(true);
        else {
          timer = setTimeout(() => { timer = null; start(true); }, retryMs);
          timer.unref?.();
        }
      });
    };
    try {
      const watcher = watch(paths, { interval: 1000, ...options, usePolling: polling });
      current = watcher;
      watcher.on('error', fail);
      for (const name of ['all', 'change', 'add', 'unlink', 'addDir', 'unlinkDir']) watcher.on(name, (...args) => { if (!stopped && version === generation) events.emit(name, ...args); });
      watcher.on('ready', () => { if (!stopped && version === generation) { status = { ...status, state: 'ready', errorCode: null }; events.emit('ready'); } });
    } catch (error) { fail(error); }
  }
  const forced = process.env.CHOKIDAR_USEPOLLING?.toLowerCase();
  queueMicrotask(() => start(options.usePolling ?? (!!forced && !['0', 'false'].includes(forced))));
  events.status = () => ({ ...status });
  events.close = async () => {
    stopped = true; generation++; clearTimeout(timer);
    const previous = current; current = null;
    await Promise.all([stop(previous), closing]);
    status = { ...status, state: 'closed' };
  };
  return events;
}
