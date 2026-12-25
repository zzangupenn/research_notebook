import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Cpu, MemoryStick, HardDrive, Gpu, Monitor, RefreshCw, AlertCircle, CheckCheck, Clock3 } from 'lucide-react';
import { resourceHosts, resourceSpace, resourceWindowSeconds, resourceSampleIntervalSeconds, resourceStaleAfter, resourceThermalSummary, gpuThermalDetails, isGpuInUse, resourceGpuGroupUsage } from '../resources.mjs';

import { CodexUsageReading } from './overview.jsx';

const percent = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
const gib = value => Number.isFinite(value) ? (value / 2 ** 30).toFixed(1) : '—';
const resourcesUrl = '/api/resources';
const stampFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const stamp = value => value && Number.isFinite(Date.parse(value)) ? stampFormat.format(new Date(value)) : 'No successful check yet';
function Meter({ value, label }) {
  return <div className="resource-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number.isFinite(value) ? value : undefined} aria-valuetext={percent(value)}><span style={{ width: `${Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0}%` }}/></div>;
}
function ResourceCard({ host }) {
  const { sample } = host, thermal = resourceThermalSummary(sample);
  const status = !host.checkedAt ? 'Waiting' : host.status === 'unavailable' ? 'Unavailable' : host.stale ? 'Stale' : thermal.active ? 'Thermal throttling' : host.status === 'partial' ? 'Partial readings' : 'Available';
  const old = host.status === 'unavailable' || host.stale;
  const disks = (sample?.disk?.filesystems || []).filter(({ mountpoint }) => {
    const mount = mountpoint.replace(/\/+$/, '') || '/';
    return !/^\/(?:boot\/)?efi$/i.test(mount) && (host.id !== 'primary' || ['/', '/mnt/data'].includes(mount));
  });
  return <article className={`resource-card resource-${old ? 'unavailable' : host.status}`} aria-label={`${host.label} resources`}>
    <header className="resource-card-heading">
      <div className="resource-card-identity">
        <h2><Monitor size={17}/>{host.label}</h2>
        <span className="resource-checked">Last checked <time dateTime={host.checkedAt || undefined}>{stamp(host.checkedAt)}</time></span>
      </div>
      <span className={`resource-status ${old || host.status === 'partial' || thermal.active ? 'warning' : 'ok'}`}>
        {status === 'Available' ? <CheckCheck size={12}/> : <Clock3 size={12}/>} {status}
      </span>
    </header>
    {host.error && <p className="resource-warning"><AlertCircle size={14}/><span>{host.error}</span></p>}
    {old && sample && <p className="resource-old">Last known readings from {stamp(host.lastSuccessAt)}.</p>}
    {sample ? <div className={old ? 'resource-values old' : 'resource-values'}>
      <div className="resource-main-metrics">
        <section className="resource-metric" aria-label="CPU">
          <h3><Cpu size={15} aria-hidden="true"/><span className="resource-metric-name">{sample.cpu.model}</span><span className="resource-metric-value">{percent(sample.cpu.usagePercent)}</span></h3>
          <Meter value={sample.cpu.usagePercent} label={`${host.label} CPU utilization`}/>
          <small>{sample.cpu.cores} cores · {sample.cpu.threads} threads</small>
        </section>
        <section className="resource-metric" aria-label="RAM">
          <h3><MemoryStick size={15} aria-hidden="true"/><span className="resource-metric-name">{gib(sample.ram.usedBytes)} / {gib(sample.ram.totalBytes)} GiB used</span><span className="resource-metric-value">{percent(100 * sample.ram.usedBytes / sample.ram.totalBytes)}</span></h3>
          <Meter value={100 * sample.ram.usedBytes / sample.ram.totalBytes} label={`${host.label} RAM used`}/>
          <small>{gib(sample.ram.availableBytes)} GiB available</small>
        </section>
      </div>
      <section className="resource-disks"><h3><HardDrive size={14}/>Disk space <span>{disks.length ? `${disks.length} ${disks.length === 1 ? 'volume' : 'volumes'}` : 'No reading'}</span></h3>
        {disks.map(volume => {
          const usage = 100 * volume.usedBytes / volume.totalBytes;
          const usedSpace = resourceSpace(volume.usedBytes);
          const totalSpace = resourceSpace(volume.totalBytes);
          const unit = totalSpace.slice(totalSpace.indexOf(' '));
          const used = `${usedSpace.endsWith(unit) ? usedSpace.slice(0, -unit.length) : usedSpace} / ${totalSpace}`;
          const available = resourceSpace(volume.availableBytes);
          return <div className="resource-disk" key={volume.mountpoint}>
            <strong className="resource-disk-heading" title={`${volume.mountpoint} (${volume.filesystem})`}>{volume.mountpoint}</strong>
            <div className="resource-disk-metrics">
              <div className="resource-disk-usage">
                <span>{percent(usage)}</span>
                <Meter value={usage} label={`${host.label} ${volume.mountpoint} disk space used`}/>
              </div>
              <div className="resource-disk-details">
                <span title={`${used} used`}>{used}<span className="resource-disk-used-label"> used</span></span>
                <span title={`${available} available`}>{available} free</span>
              </div>
            </div>
          </div>;
        })}
        {(!sample.disk || sample.disk.status !== 'ok') && <p className="resource-disk-error">{sample.disk?.error || 'Disk readings will appear after the next check.'}</p>}
      </section>
      <section className="resource-gpus"><h3><Gpu size={14} aria-hidden="true"/>GPU <span>{sample.gpu.devices.length ? `${sample.gpu.devices.length} ${sample.gpu.devices.length === 1 ? 'device' : 'devices'}` : 'No reading'}</span></h3>
        {sample.gpu.devices.map(gpu => {
          const thermalStatus = gpu.thermal?.status || 'unavailable';
          const details = gpuThermalDetails(gpu.thermal, sample.sampleCount);
          const inUse = !old && sample.gpu.status !== 'unavailable' && isGpuInUse(gpu.utilizationPercent);
          const badge = thermalStatus === 'active' ? 'Throttling' : thermalStatus === 'clear' ? (inUse ? 'In Use' : 'Clear') : 'Unknown';
          const memory = `${gib(gpu.memoryUsedBytes)} / ${gib(gpu.memoryTotalBytes)} GiB`;
          return <div className="resource-gpu" key={gpu.uuid}>
            <div className="resource-gpu-name">
              <strong>GPU {gpu.index}<span className={`resource-gpu-thermal ${thermalStatus}`} title={details}
                aria-label={`GPU ${gpu.index}: ${badge}. ${details}`}>{badge}</span></strong>
              <span title={gpu.name}>{gpu.name.replace(/^NVIDIA\s+(?:GeForce\s+)?/, '')}</span>
              {gpu.sampleCount < sample.sampleCount && <small title={`${gpu.sampleCount}/${sample.sampleCount} samples`}>{gpu.sampleCount}/{sample.sampleCount}<span> samples</span></small>}
            </div>
            <div className="resource-gpu-metrics">
              <div className="resource-gpu-usage">
                <span><span className="resource-gpu-reading-label">Use</span><b>{percent(gpu.utilizationPercent)}</b></span>
                <Meter value={gpu.utilizationPercent} label={`${host.label} GPU ${gpu.index} utilization`}/>
              </div>
              <div className="resource-gpu-memory">
                <span title={`VRAM ${memory}`}><b>{memory}</b></span>
                <Meter value={gpu.memoryUsedBytes === null ? null : 100 * gpu.memoryUsedBytes / gpu.memoryTotalBytes} label={`${host.label} GPU ${gpu.index} memory used`}/>
              </div>
            </div>
          </div>;
        })}
        {sample.gpu.status !== 'ok' && <p className="resource-gpu-error">{sample.gpu.error || 'Some GPU readings are unavailable.'}</p>}
      </section>
    </div> : <p className="resource-empty">A reading will appear after this machine responds to a check.</p>}
  </article>;
}

function ResourceGpuGroups({ hosts, loading }) {
  return <section className="resource-gpu-groups" aria-label="GPU group usage">
    <div className="resource-gpu-group-grid">{resourceGpuGroupUsage(hosts).map(group => {
      const noReadings = group.unavailable === group.total;
      const count = noReadings ? '—' : group.used;
      return <div className="resource-gpu-group" role="group" key={group.label} title={group.members} aria-label={`${group.label}: ${noReadings ? 'usage unavailable' : `${group.used} in use`} out of ${group.total} GPUs${group.unavailable && !loading ? `, ${group.unavailable} readings unavailable` : ''}`}>
        <span>{group.label}</span><strong>{count}<span> / {group.total}</span></strong>
        {!loading && group.unavailable > 0 && <small>{group.unavailable} unavailable</small>}
      </div>;
    })}</div>
  </section>;
}

export function ResourcesPage({ api, post, canManage, cache, thought }) {
  const [data, setData] = useState(() => canManage ? cache.get(resourcesUrl) || null : null);
  const [error, setError] = useState(''), [refreshError, setRefreshError] = useState(''), [requesting, setRequesting] = useState(false);
  const [toolbarTarget, setToolbarTarget] = useState(null);
  useEffect(() => { setToolbarTarget(document.getElementById('resources-toolbar-actions')); }, []);
  const pending = useRef(null), active = useRef(false), codexUsage = useRef(null);
  const load = useCallback(async () => {
    if (pending.current || !active.current) return;
    const controller = new AbortController();
    pending.current = controller;
    try {
      const value = await api(resourcesUrl, { signal: controller.signal });
      if (controller.signal.aborted) return;
      cache.set(resourcesUrl, value);
      setData(value);
      setError('');
    } catch (failure) {
      if (controller.signal.aborted) return;
      if ([401, 403].includes(failure.status)) { cache.delete(resourcesUrl); setData(null); }
      setError(failure.message);
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [api, cache]);
  const refresh = useCallback(() => { if (!document.hidden) void load(); }, [load]);
  useEffect(() => {
    if (!canManage) return;
    active.current = true;
    void load();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active.current = false;
      pending.current?.abort();
      pending.current = null;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [canManage, load, refresh]);
  const running = Boolean(requesting || data?.service?.running);
  useEffect(() => {
    if (!canManage) return;
    const timer = setInterval(refresh, running ? 1000 : 15000);
    return () => clearInterval(timer);
  }, [canManage, refresh, running]);
  if (!canManage) return <div className="dashboard"><div className="empty-state"><h1>Owner access required</h1><p>Machine resources are available to the notebook owner.</p></div></div>;
  const now = Date.now();
  const hosts = data?.hosts?.map(host => !host.stale && now - Date.parse(host.lastSuccessAt) > resourceStaleAfter ? { ...host, stale: true } : host);
  const actions = <div className="resource-heading-actions"><button className="button primary" disabled={!data || running} aria-label="Check server resources and refresh Codex usage" title="Check server resources and refresh Codex usage" onClick={async () => {
    setRequesting(true); setRefreshError('');
    const checkResources = async () => {
      try {
        if (!data.service?.available) throw new Error('Resource collector unavailable. Codex usage is refreshed independently.');
        const service = await post('/api/resources/refresh', {});
        const current = cache.get(resourcesUrl);
        if (current) {
          const updated = { ...current, service };
          cache.set(resourcesUrl, updated);
          if (active.current) setData(updated);
        }
        if (active.current) {
          pending.current?.abort();
          pending.current = null;
          void load();
        }
      } catch (error) { if (active.current) setRefreshError(error.message); }
    };
    try { await Promise.allSettled([checkResources(), codexUsage.current?.refresh()]); }
    finally { if (active.current) setRequesting(false); }
  }}><RefreshCw size={16} className={running ? 'spin' : ''}/><span className="resource-check-label">{running ? 'Checking…' : 'Check now'}</span></button></div>;
  return <div className="dashboard resources-page"><div className="page-heading"><div>{thought}<h1>Resources</h1></div><div className="resource-heading-actions"><CodexUsageReading api={api} cache={cache} ref={codexUsage} showRefresh={false} compact/></div>{toolbarTarget ? createPortal(actions, toolbarTarget) : actions}</div>
    <div className="resources-overview-status">
    <div className="resources-summary"><span><Cpu size={14}/>{resourceHosts.length} machines</span><span>Checks every 30 minutes</span><span>{resourceWindowSeconds}-second averages · {resourceSampleIntervalSeconds * 1000} ms sampling</span><span className="resource-collector-name">{data?.collector === 'mac' ? 'Mac mini' : 'Primary'} collector</span></div>
    {(refreshError || error) && <p className="resource-page-notice" role="alert"><AlertCircle size={15}/>{refreshError || error}</p>}
    {data?.service?.error && <p className="resource-page-notice" role="status"><AlertCircle size={15}/>{data.service.error}</p>}
    <div className="resource-check-status" role="status" aria-live="polite">{requesting ? 'Refreshing server resources and Codex usage…' : data?.service?.running ? `Checking all ${resourceHosts.length} machines. Current readings remain visible while the check runs.` : data?.service?.lastCompletedAt ? `Last check finished ${stamp(data.service.lastCompletedAt)}.` : data ? 'Waiting for the first check.' : error ? '' : 'Loading resource readings…'}{data?.service?.nextCheckAt && <span>Next scheduled check {stamp(data.service.nextCheckAt)}.</span>}</div>
    </div>
    <ResourceGpuGroups hosts={hosts} loading={!data && !error}/>
    <div className="resources-grid">{hosts?.map(host => <ResourceCard key={host.id} host={host}/>)}</div>
  </div>;
}
