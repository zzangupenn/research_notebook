import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, ChevronRight, Copy, RefreshCw, Search } from 'lucide-react';
import { archiveCoverage, archiveCoverageCategories as categories, archiveProjectRows, filterArchiveRows } from '../file-archive-status.mjs';
import { ProjectIcon } from './project-colors.jsx';
import './file-archive.css';

const url = '/api/file-archive/status';
const authorityUrl = import.meta.env.VITE_ARCHIVE_URL || '/#/file-archive';
const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', dateStyle: 'medium',
});
const easternTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});
const stamp = value => value ? `${eastern.format(new Date(value))}, ${easternTime.format(new Date(value))}` : '—';
const bytes = value => {
  if (value === undefined || value === null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const order = Math.min(Math.floor(Math.log2(Math.max(value, 1)) / 10), units.length - 1);
  return `${(value / 1024 ** order).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${units[order]}`;
};

function duration(seconds) {
  if (seconds < 60) return '<1 min';
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

function elapsed(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function FileArchiveToolbar({ result, refreshing, refresh }) {
  const [target, setTarget] = useState(null);
  useEffect(() => { setTarget(document.getElementById('file-archive-toolbar')); }, []);
  const toolbar = <div className="archive-toolbar">
    {result?.reading?.checkedAt && <time dateTime={result.reading.checkedAt} title={`Telemetry checked ${stamp(result.reading.checkedAt)}`}>
      {stamp(result.reading.checkedAt)}
    </time>}
    {result?.authority === false
      ? <a className="button" href={authorityUrl} title="Refresh live archive status on Primary">
        <RefreshCw size={14}/><span>Live status</span>
      </a>
      : <button className="button" onClick={refresh} disabled={!result || refreshing} title="Refresh status" aria-label="Refresh status">
        <RefreshCw size={14}/><span>{refreshing ? 'Checking…' : 'Refresh status'}</span>
      </button>}
  </div>;
  return target ? createPortal(toolbar, target) : toolbar;
}

function ArchivePanel({ title, detail, children, className = '' }) {
  return <section className={`archive-panel ${className}`} aria-label={title}>
    <div className="archive-panel-heading"><h2>{title}</h2>{detail}</div>
    {children}
  </section>;
}

function Capacity({ title, host, reading, capacity = reading?.capacity, unavailable = 'Filesystem capacity unavailable' }) {
  const archiveUsage = reading?.archiveUsage;
  const archiveShare = archiveUsage && capacity?.usedBytes
    ? Math.min(archiveUsage.bytes / capacity.usedBytes, 1) * 100
    : 0;
  const usageLabel = host ? `${host} filesystem used` : `${title} used`;
  return <ArchivePanel title={title} detail={host && <span>{host}</span>}>
    {capacity ? <>
      <div className="archive-capacity-numbers"><span>{bytes(capacity.freeBytes)} free</span><small>{bytes(capacity.totalBytes)} total</small></div>
      <progress className={`archive-meter${archiveUsage ? ' archive-filesystem-meter' : ''}`}
        style={archiveUsage ? { '--archive-share': `${archiveShare}%` } : undefined}
        aria-label={archiveUsage ? `${usageLabel}, including ${bytes(archiveUsage.bytes)} of archive data` : usageLabel}
        max={capacity.totalBytes || 1} value={capacity.usedBytes}/>
      <p>{capacity.filesystem.toUpperCase()} filesystem · {bytes(capacity.usedBytes)} used</p>
    </> : <p>{unavailable}</p>}
    {host && <p title={archiveUsage ? `Measured ${stamp(archiveUsage.measuredAt)}` : undefined}>
      {archiveUsage ? <><span className="archive-usage-dot" aria-hidden="true"/>Archive data uses {bytes(archiveUsage.bytes)}</> : 'Archive usage awaiting measurement'}
    </p>}
    {reading && !reading.reachable && <p className="archive-warning">Host unavailable{reading.observedAt ? ` · last seen ${stamp(reading.observedAt)}` : ''}</p>}
  </ArchivePanel>;
}

const activeUploads = new Set(['queued', 'preparing', 'uploading', 'verifying']);
const uploadLabels = {
  queued: 'Queued', preparing: 'Preparing', uploading: 'Uploading', verifying: 'Verifying on cluster-a',
  published: 'Published on cluster-a', paused: 'Paused', stopped: 'Stopped',
};

function UploadRow({ upload }) {
  const tone = upload.status === 'published' ? 'good' : upload.status === 'paused' ? 'warning' : 'neutral';
  return <li className="archive-upload-row">
    <div className="archive-upload-name"><code>{upload.key}</code><span>{upload.source} → cluster-a</span></div>
    <div className="archive-upload-progress">
      <span className={`archive-badge ${tone}`}>{uploadLabels[upload.status]}</span>
      {upload.percent !== null && <>
        <progress aria-label={`Transfer progress for ${upload.key}`} value={upload.percent} max={100}/>
        <span title="Approximate rsync progress, including any reused staged bytes">
          {upload.percent}% · {bytes(upload.processedBytes)} processed
        </span>
      </>}
      {upload.waitFor && <span>Waiting for {upload.waitFor}</span>}
    </div>
    <time dateTime={upload.updatedAt}>{stamp(upload.updatedAt)}</time>
    {upload.status === 'uploading' && <span className="archive-transfer-estimate" title="Recent progress rate and estimated time remaining at the last reading. Progress can include reused staged bytes.">
      {upload.rateBytesPerSecond ? `${bytes(upload.rateBytesPerSecond)}/s` : 'Estimating speed'}
      {upload.etaSeconds ? ` · ETA ${duration(upload.etaSeconds)}` : ' · ETA unavailable'}
    </span>}
  </li>;
}

function UploadQueue({ uploads }) {
  const active = uploads?.filter(upload => activeUploads.has(upload.status)) || [];
  const queued = active.filter(upload => upload.status === 'queued').length;
  const recent = uploads?.filter(upload => !activeUploads.has(upload.status)) || [];
  return <ArchivePanel title="Archive activity" className="archive-uploads" detail={<span>Uploads to cluster-a</span>}>
    {uploads && <p className="archive-caption">{active.length - queued} in progress · {queued} queued</p>}
    {active.length ? <ul aria-label="Upload jobs">{active.map(upload => <UploadRow key={upload.id} upload={upload}/>)}</ul>
      : <p className="archive-caption">{uploads ? 'No active or queued uploads reported.' : 'Waiting for upload status.'}</p>}
    {recent.length > 0 && <details className="archive-upload-history">
      <summary><ChevronRight size={14}/>Recent uploads <span>{recent.length}</span></summary>
      <ul>{recent.map(upload => <UploadRow key={upload.id} upload={upload}/>)}</ul>
    </details>}
  </ArchivePanel>;
}

function BackupActivity({ backup }) {
  const { latest, staged, job, timer } = backup;
  const jobLabel = !backup.reachable ? 'Last known' : job === 'running' ? 'In progress'
    : job === 'failed' || staged?.error ? 'Failed' : staged ? 'Waiting to resume' : 'Idle';
  return <ArchivePanel title="Backup activity" detail={<span className={`archive-badge ${job === 'failed' ? 'danger' : 'neutral'}`}>{jobLabel}</span>}>
      {staged ? <>
        <div className="archive-capacity-numbers"><span>{staged.verified} / {staged.planned} verified</span><code>{staged.id}</code></div>
        <progress className="archive-meter" aria-label="Staged bundles verified" max={staged.planned || 1} value={staged.verified}/>
        <p>{staged.phase} · Last progress {stamp(staged.updatedAt)}</p>
        {staged.error && <p className="archive-warning">{staged.error}</p>}
      </> : <p>{job === 'running' ? 'The backup worker is checking the source.' : job === 'failed'
        ? 'The backup job reported a failure on cluster-c.' : 'No staged snapshot observed.'}</p>}
      <p>{timer === true ? 'Scheduled every 15 minutes' : timer === false ? 'Backup timer inactive' : 'Backup timer status unavailable'}</p>
    <div className="archive-latest">
      <div className="archive-panel-heading"><h3>Latest completed backup</h3>{latest && <code>{latest.id}</code>}</div>
      {latest ? <>
        <div className="archive-capacity-numbers"><span>{latest.verified} / {latest.planned} verified</span><small>{bytes(latest.compressedBytes)} compressed</small></div>
        <p>Completed and verified {stamp(latest.completedAt)}</p>
        <p>{bytes(latest.logicalBytes)} source · Restore test not recorded</p>
      </> : <p>{backup.receiptError || 'No completed snapshot observed.'}</p>}
    </div>
    <History backup={backup}/>
  </ArchivePanel>;
}

function ArchiveLocation({ title, path, count, units, experiment }) {
  const [copyState, setCopyState] = useState('');
  return <div className="archive-location">
    <div className="archive-panel-heading"><h3>{title}</h3><span>{count.toLocaleString('en-US')} {units}</span></div>
    <code>{path}</code>
    <button type="button" className="button" aria-label={`Copy ${title} path for ${experiment}`} onClick={async () => {
      try { await navigator.clipboard.writeText(path); setCopyState('Copied'); }
      catch { setCopyState('Select and copy the path above.'); }
    }}><Copy size={13}/>Copy path</button>
    <span className="archive-caption" aria-live="polite">{copyState}</span>
  </div>;
}

function ArchiveProject({ project, experiments, artifacts, searching }) {
  const [limit, setLimit] = useState(40);
  const label = project?.title ?? 'Others';
  const kinds = categories.filter(([kind]) => artifacts?.[kind]?.length);
  return <details className="archive-project-folder" open={searching || undefined}>
    <summary><ChevronRight size={15}/>
      <span className="archive-project-name">
        <ProjectIcon color={project?.color ?? '#969da7'} size={13}/>
        <span className="archive-project-title">{label}</span>
        {project && <a href={`#/project/${project.slug}`} aria-label={`Open ${label} project`} title={`Open ${label} project`}><ArrowUpRight size={14}/></a>}
      </span>
      <span className="archive-collection-counts">
        {kinds.filter(([kind]) => kind !== 'covered').map(([kind, text]) =>
          <span key={kind} className="archive-warning">{artifacts[kind].length} {text.toLowerCase()}</span>)}
        {experiments.length > 0 && <span>{experiments.length.toLocaleString('en-US')} {project
          ? experiments.length === 1 ? 'experiment' : 'experiments'
          : experiments.length === 1 ? 'group' : 'groups'}</span>}
      </span>
    </summary>
    <div className="archive-experiments">
      {kinds.length > 0 && <details className="archive-bundles">
        <summary><ChevronRight size={14}/><span>Snapshot bundle comparison</span></summary>
        <div className="archive-collection-body">
          {kinds.map(([kind, text]) => <div key={kind}>
            <h3>{text} ({artifacts[kind].length.toLocaleString('en-US')})</h3>
            <ul>{artifacts[kind].map(name => <li key={name}><code>{name}</code></li>)}</ul>
          </div>)}
        </div>
      </details>}
      {experiments.slice(0, limit).map(({ folder, name, title, primary, backup }) => {
        const key = `Projects/${folder}/${name}`;
        const showFolder = folder !== 'Others' && folder !== project?.entryPrefix && folder.toLowerCase() !== label.toLowerCase();
        return <details key={key} className="archive-experiment">
          <summary><ChevronRight size={14}/><span><code>{showFolder && `${folder}/`}{name}</code>{title && <span className="archive-experiment-title">{title}</span>}</span>
            <span className="archive-experiment-hosts">{[primary !== null && 'cluster-a', backup !== null && 'cluster-c'].filter(Boolean).join(' · ')}</span>
          </summary>
          <div className="archive-locations">
            {primary !== null && <ArchiveLocation title="cluster-a archive" path={`cluster-a:~/Archives/${key}/`} count={primary}
              units="file and link paths" experiment={name}/>}
            {backup !== null && <ArchiveLocation title="cluster-c backup" path={`cluster-c:~/ArchiveBackups/cluster-a/${key}/RESTORE.tsv`} count={backup}
              units={backup === 1 ? 'bundle' : 'bundles'} experiment={name}/>}
          </div>
        </details>;
      })}
      {experiments.length > limit && <button type="button" className="button archive-more" onClick={() => setLimit(limit + 40)}>Show more experiments</button>}
    </div>
  </details>;
}

function Coverage({ reading, authority, projects }) {
  const [query, setQuery] = useState('');
  const primary = reading.primary.catalog;
  const backup = reading.backup.catalog;
  const coverage = archiveCoverage(reading, authority);
  const comparison = reading.backup.comparison;
  const counts = comparison?.counts;
  const rows = useMemo(() => archiveProjectRows(primary, backup, comparison, projects), [primary, backup, comparison, projects]);
  const groups = useMemo(() => filterArchiveRows(rows, query), [rows, query]);
  const listed = categories.reduce((n, [kind]) => n + (comparison?.[kind]?.length ?? 0), 0);
  const total = counts && categories.reduce((n, [kind]) => n + counts[kind], 0);
  const olderCatalog = backup && reading.backup.latest && backup.snapshot !== reading.backup.latest.id;
  return <ArchivePanel title="Backup coverage" className="archive-projects" detail={<span className={`archive-badge ${coverage.tone}`}>{coverage.label}</span>}>
    <p className="archive-caption">{comparison?.checkedAt
      ? <>Last successful comparison {stamp(comparison.checkedAt)}{comparison.snapshot && <> · Snapshot <code>{comparison.snapshot}</code></>}</>
      : 'Waiting for the backup worker’s first recorded source comparison.'}</p>
    {coverage.tone !== 'good' && comparison?.failedAt && <p className="archive-warning">Last comparison failure {stamp(comparison.failedAt)}</p>}
    {counts && <div className="archive-coverage-totals">
      {categories.map(([kind, label]) => <span key={kind}>{counts[kind]} {label.toLowerCase()}</span>)}
      {listed < total && <span>{listed} of {total} bundle names listed</span>}
    </div>}
    {!primary && <p>cluster-a project catalog unavailable.</p>}
    {!backup && <p>cluster-c project catalog unavailable.</p>}
    {backup && !olderCatalog && backup.snapshot !== comparison?.snapshot && <p>Backup catalog <code>{backup.snapshot}</code></p>}
    {olderCatalog &&
      <p className="archive-warning">The project catalog still shows snapshot <code>{backup.snapshot}</code> from an earlier backup.</p>}
    {primary && backup && primary.revision !== backup.revision &&
      <p className="archive-warning">cluster-a and cluster-c report different project catalog revisions.</p>}
    <label className="archive-project-search">
      <Search size={15} aria-hidden="true"/>
      <input type="search" aria-label="Find a project or experiment" placeholder="Find a project or experiment" value={query}
        onChange={event => setQuery(event.target.value)}/>
    </label>
    {!groups.length && query.trim() && <p role="status">No matching projects or experiments.</p>}
    <div className="archive-collection-list">
      {groups.map(group => <ArchiveProject key={group.project ? `project:${group.project.slug}` : 'unmatched'} {...group} searching={Boolean(query.trim())}/>)}
    </div>
  </ArchivePanel>;
}

function History({ backup }) {
  const rows = [
    ...(backup.staged ? [backup.staged] : []),
    ...(backup.latest ? [backup.latest] : []),
    ...(backup.history || []).filter(row => row.id !== backup.latest?.id),
  ].slice(0, 7);
  if (!rows.length) return null;
  return <details className="archive-history">
    <summary><ChevronRight size={14}/>Snapshot history</summary>
    <div className="archive-table"><table>
      <thead><tr><th>Snapshot</th><th>State</th><th>Last verification or progress</th><th>Verified</th><th>Source</th><th>Compressed</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td><code>{row.id}</code></td><td>{row.completedAt ? 'Complete' : 'Staged'}</td>
        <td>{stamp(row.completedAt || row.updatedAt)}</td><td>{row.verified} / {row.planned}</td>
        <td>{bytes(row.logicalBytes)}</td><td>{bytes(row.compressedBytes)}</td>
      </tr>)}</tbody>
    </table></div>
    <p className="archive-caption">Snapshot sizes describe their contents. Snapshots can share stored bundles.</p>
  </details>;
}

export function FileArchivePage({ api, post, projects }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(false);
  const pending = useRef(null);
  const latest = useRef(null);
  const load = () => {
    if (pending.current) return pending.current;
    pending.current = api(url).then(next => {
      if (mounted.current && (next.reading || !latest.current?.reading)) {
        latest.current = next;
        setResult(next);
      }
      return next;
    }).finally(() => { pending.current = null; });
    return pending.current;
  };
  useEffect(() => {
    mounted.current = true;
    let active = true;
    let timer;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try { await load(); if (active) setError(''); }
      catch (failure) { if (active) setError(failure.message); }
      polling = false;
      if (active) {
        const current = latest.current;
        const working = current?.reading?.backup.job === 'running'
          || current?.reading?.uploads?.some(upload => activeUploads.has(upload.status));
        const delay = current?.authority && working ? 30_000 : 120_000;
        timer = setTimeout(poll, delay);
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') { clearTimeout(timer); void poll(); } };
    void poll();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api]);
  const refresh = async () => {
    const prior = latest.current?.reading?.checkedAt;
    setRefreshing(true);
    setError('');
    try {
      await post('/api/file-archive/refresh', {});
      for (let attempt = 0; attempt < 18 && mounted.current; attempt++) {
        await elapsed(2000);
        if (!mounted.current) return;
        const next = await load();
        if (next.reading && next.reading.checkedAt !== prior) return;
      }
      if (mounted.current) setError('The archive collector has not returned another reading yet.');
    } catch (failure) {
      if (mounted.current) setError(failure.message);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };
  const reading = result?.reading;
  return <div className="dashboard file-archive">
    <FileArchiveToolbar result={result} refreshing={refreshing} refresh={refresh}/>
    <div className="page-heading"><h1>File Archive</h1></div>
    {reading && <p className="archive-caption archive-narrow-timestamp">Telemetry checked <time dateTime={reading.checkedAt}>{stamp(reading.checkedAt)}</time></p>}
    {result?.authority === false && <p className="archive-caption">Synced status from Primary. Open Live status for the latest check.</p>}
    {error && <p role="status" className="archive-warning">{error}</p>}
    {!reading ? <p className="archive-caption">{result ? 'No archive status has arrived yet.' : error ? 'Archive status unavailable.' : 'Checking archive status…'}</p> : <>
      <div className="archive-grid archive-activity-grid">
        <UploadQueue uploads={reading.uploads}/>
        <BackupActivity backup={reading.backup}/>
      </div>
      <div className="archive-grid archive-storage-grid">
        <Capacity title="Archive filesystem" host="cluster-a" reading={reading.primary}/>
        <Capacity title="Backup filesystem" host="cluster-c" reading={reading.backup}/>
        <Capacity title="Primary Archive cache" capacity={reading.cache} unavailable="Archive drive not mounted"/>
      </div>
      <Coverage reading={reading} authority={result.authority} projects={projects}/>
    </>}
  </div>;
}
