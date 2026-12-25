import React, { useEffect, useState } from 'react';
import { RefreshCw, CheckCheck, AlertCircle, Cloud } from 'lucide-react';
import { syncLabels } from '../sync-status.mjs';

const dateLabel = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
const timeLabel = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
const formatStamp = date => `${dateLabel.format(date)}, ${timeLabel.format(date)}`;

export function TopbarSyncStatus({ api }) {
  const [status, setStatus] = useState(null);
  useEffect(() => {
    let active = true, request = 0;
    const load = async () => {
      const current = ++request;
      try { const value = await api('/api/sync/status'); if (active && current === request) setStatus(value); }
      catch { if (active && current === request) setStatus(previous => ({ ...previous, state: 'unavailable' })); }
    };
    const refresh = () => { if (!document.hidden) load(); };
    load(); const timer = setInterval(refresh, 15000);
    window.addEventListener('focus', refresh); window.addEventListener('notebook-sync-changed', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { active = false; clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('notebook-sync-changed', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [api]);
  const state = status?.state || 'loading', label = syncLabels[state] || 'Checking sync';
  const time = status?.lastSuccess && Number.isFinite(Date.parse(status.lastSuccess)) ? new Date(status.lastSuccess) : null;
  const stamp = time ? formatStamp(time) : 'No successful sync yet';
  const peerDetails=(status?.peers||[]).map(p=>`${p.name}: ${p.error?'Sync delayed':p.lastSuccess?formatStamp(new Date(p.lastSuccess)):'No successful exchange'}`).join(' · ');
  const Icon = state === 'syncing' ? RefreshCw : state === 'ready' ? CheckCheck : ['conflict', 'partial', 'error', 'unavailable'].includes(state) ? AlertCircle : Cloud;
  return <a className={`topbar-sync sync-${state}`} href="#/settings" aria-label={`${label}. Last successful sync: ${stamp}`} title={`${label} · Last successful exchange: ${stamp}. ${peerDetails}. Open Backups & sync in Settings.`}>
    <Icon size={13} className={state === 'syncing' ? 'spin' : ''} aria-hidden="true"/>
    <strong>{label}</strong>
    {time && <time dateTime={time.toISOString()}>
      <span>{dateLabel.format(time)}</span>
      <span>{timeLabel.format(time)}</span>
    </time>}
  </a>;
}
