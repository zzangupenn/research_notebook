import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import matter from './markdown.mjs';
import { atomicWrite, fail } from './storage.mjs';
import { resourceCollectors, resourceHosts, resourceStamp, resourceStaleAfter, cleanResourceResult, resourceSpace, cpuThermalDetails, gpuThermalDetails } from '../resources.mjs';

export class ResourceStore {
  constructor(root, collector = process.platform === 'darwin' ? 'mac' : 'linux') {
    if (!resourceCollectors.includes(collector)) throw new Error('Invalid resource collector.');
    this.root = root; this.collector = collector;
  }
  file(collector, id) { return path.join(this.root, 'content/_resources', collector, id + '.md'); }
  read(collector, id) {
    try {
      const file = this.file(collector, id);
      if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 65536) return null;
      const { data } = matter(fs.readFileSync(file, 'utf8'));
      if (data.type !== 'resource_snapshot' || data.collector !== collector || data.id !== id) return null;
      const result = cleanResourceResult(data);
      return { ...result, collector, lastSuccessAt: data.lastSuccessAt ? resourceStamp(data.lastSuccessAt) : null };
    } catch { return null; }
  }
  save(input) {
    if (input?.collector !== this.collector || !Array.isArray(input.results) || input.results.length !== resourceHosts.length) fail(422, 'Expected a complete local resource check.');
    let results;
    try { results = input.results.map(cleanResourceResult); } catch (error) { fail(422, error.message); }
    if (new Set(results.map(result => result.id)).size !== resourceHosts.length) fail(422, 'Each machine must appear once.');
    for (const result of results) {
      const previous = this.read(this.collector, result.id);
      // A delayed outbox must never replace a newer sample after a restart.
      if (previous && Date.parse(previous.checkedAt) > Date.parse(result.checkedAt)) continue;
      const available = result.status !== 'unavailable';
      const value = { type: 'resource_snapshot', collector: this.collector, ...result, sample: available ? result.sample : previous?.sample || null, lastSuccessAt: available ? result.checkedAt : previous?.lastSuccessAt || null };
      const sample = value.sample, gib = bytes => (bytes / 2 ** 30).toFixed(1);
      const rows = sample ? [`| CPU | ${sample.cpu.usagePercent.toFixed(1)}% · ${sample.cpu.threads} threads |`, `| RAM | ${gib(sample.ram.usedBytes)} / ${gib(sample.ram.totalBytes)} GiB |`, ...sample.gpu.devices.map(gpu => `| GPU ${gpu.index} | ${gpu.name.replace(/\|/g, '/')} · ${gpu.utilizationPercent ?? 'unavailable'}% · ${gpu.memoryUsedBytes === null ? 'unavailable' : gib(gpu.memoryUsedBytes)} / ${gib(gpu.memoryTotalBytes)} GiB |`)] : ['| Reading | Unavailable |'];
      if (sample?.disk) rows.splice(2, 0, ...sample.disk.filesystems.map(volume => `| Disk ${volume.mountpoint.replace(/\|/g, '\\|')} | ${(100 * volume.usedBytes / volume.totalBytes).toFixed(1)}% · ${resourceSpace(volume.usedBytes)} / ${resourceSpace(volume.totalBytes)} used · ${resourceSpace(volume.availableBytes)} available |`), ...(sample.disk.error ? [`| Disk status | ${sample.disk.error} |`] : []));
      if (sample?.cpu.thermal) rows.push(`| CPU thermal throttling | ${cpuThermalDetails(sample.cpu.thermal)} |`);
      for (const gpu of sample?.gpu.devices || []) if (gpu.thermal) rows.push(`| GPU ${gpu.index} thermal throttling | ${gpuThermalDetails(gpu.thermal, sample.sampleCount)} |`);
      const body = `# ${resourceHosts.find(host => host.id === result.id).label} resources\n\nChecked: ${result.checkedAt}. Status: ${result.status}. Collector: ${this.collector}.\n\n${sample ? `${sample.windowSeconds}-second averages with ${sample.sampleCount} readings at ${Math.round(sample.sampleIntervalSeconds * 1000)} ms intervals` : 'Resource readings unavailable'}, sampled every 30 minutes or on a manual check. CPU use is normalized across all threads. RAM uses MemAvailable. Disk space is read at the end of the check, once per local filesystem; its percentage is used / total capacity.\n\n| Resource | Last successful reading |\n| --- | --- |\n${rows.join('\n')}\n${value.error ? `\n${value.error}\n` : ''}`;
      atomicWrite(this.file(this.collector, result.id), matter.stringify(body, value), 0o644);
    }
  }
  summary(now = Date.now()) {
    return resourceHosts.map(host => {
      const own = this.read(this.collector, host.id), other = this.read(this.collector === 'linux' ? 'mac' : 'linux', host.id);
      // The local collector owns this site's current status. Peer readings are a
      // labelled fallback only when this collector has never sampled the host.
      // On the Mac collector, dedicated can use Primary's readings until a local sample exists.
      const useGcPeer = this.collector === 'mac' && host.id === 'dedicated' && !own?.sample && other?.sample;
      const result = useGcPeer ? other : own || other;
      return { ...host, ...(result || { collector: this.collector, status: 'unavailable', error: 'No readings yet.', checkedAt: null, lastSuccessAt: null, sample: null }), stale: !result?.lastSuccessAt || now - Date.parse(result.lastSuccessAt) > resourceStaleAfter, markdownPath: result ? `content/_resources/${result.collector}/${host.id}.md` : null };
    });
  }
}

export function resourceBridge(root, action, { timeout = 1800 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, '.state/resource-monitor.sock'), path: action === 'refresh' ? '/refresh' : '/status', method: action === 'refresh' ? 'POST' : 'GET' }, res => {
      let body = ''; res.on('data', bytes => { body += bytes; if (body.length > 16384) req.destroy(new Error('Invalid monitoring response.')); });
      res.on('end', () => {
        try {
          if (res.statusCode >= 400) throw new Error();
          const value = JSON.parse(body);
          resolve({ available: true, collector: resourceCollectors.includes(value.collector) ? value.collector : null, running: value.running === true, startedAt: value.startedAt ? resourceStamp(value.startedAt) : null, lastCompletedAt: value.lastCompletedAt ? resourceStamp(value.lastCompletedAt) : null, nextCheckAt: value.nextCheckAt ? resourceStamp(value.nextCheckAt) : null, error: value.error ? 'Some readings could not be saved. Retrying automatically.' : '' });
        } catch { reject(new Error('Background monitoring is unavailable on this host.')); }
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error('Background monitoring is unavailable on this host.')));
    req.on('error', () => reject(new Error('Background monitoring is unavailable on this host.'))); req.end();
  });
}
