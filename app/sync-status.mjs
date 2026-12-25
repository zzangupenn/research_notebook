export function syncSummary(status) {
  const state = !status.enabled ? 'unconfigured' : status.running ? 'syncing' : status.conflicts?.length ? 'conflict' : status.partial ? 'partial' : status.error ? 'error' : status.lastSuccess && status.allFresh!==false ? 'ready' : 'waiting';
  return { enabled: !!status.enabled, state, lastSuccess: status.lastSuccess || null, lastAttempt: status.lastAttempt || null,peers:(status.peers||[]).map(({name,lastSuccess,lastAttempt,error})=>({name,lastSuccess,lastAttempt,error})),allFresh:status.allFresh??null };
}
export const syncLabels = Object.freeze({ ready: 'Synced', partial:'Partly synced', syncing: 'Syncing', conflict: 'Sync needs review', error: 'Sync delayed', waiting: 'Waiting for sync', unconfigured: 'Sync not set up', unavailable: 'Sync status unavailable' });
