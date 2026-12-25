// Example inventory. Only logical aliases belong here. Keep connection details in private config.
export const resourceHosts = ['gateway-a', 'dedicated', 'cluster-c', 'cluster-d', 'cluster-a', 'gateway-b', 'primary']
  .map(id => ({ id, label: id }));
const gpuGroups = [
  { label: 'Group 0', members: [['cluster-c', [0, 1]], ['dedicated', [0]]] },
  { label: 'Group 1', members: [['cluster-d', [0, 1]]] },
  { label: 'Group 2', members: [['cluster-a', [0]]] },
];

export function isGpuInUse(utilizationPercent) {
  return Number.isFinite(utilizationPercent) && utilizationPercent > 0.1;
}

export function resourceGpuGroupUsage(hosts = []) {
  const byId = new Map(hosts.map(host => [host.id, host]));
  return gpuGroups.map(({ label, members }) => {
    let used = 0, total = 0, unavailable = 0;
    for (const [id, indices] of members) {
      total += indices.length;
      const host = byId.get(id);
      const devices = host && !host.stale && host.status !== 'unavailable' && host.sample?.gpu?.status !== 'unavailable'
        ? host.sample?.gpu?.devices || [] : [];
      const byIndex = new Map(devices.map(gpu => [gpu.index, gpu.utilizationPercent]));
      for (const index of indices) {
        const utilization = byIndex.get(index);
        if (!Number.isFinite(utilization)) unavailable++;
        else if (isGpuInUse(utilization)) used++;
      }
    }
    return { label, used, total, unavailable, members: members.map(([id]) => id).join(', ') };
  });
}

export const resourceCollectors = ['linux', 'mac'];
export const resourceInterval = 30 * 60 * 1000;
export const resourceStaleAfter = 40 * 60 * 1000;
export const resourceWindowSeconds = 2;
export const resourceSampleCount = 10;
export const resourceSampleIntervalSeconds = .2;
const number = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (value, max = 160) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f]/.test(value);
export function resourceStamp(value) {
  if (!(typeof value === 'string' || value instanceof Date)) throw new Error('Invalid resource timestamp.');
  const stamp = new Date(value);
  if (!Number.isFinite(stamp.getTime()) || stamp.getUTCFullYear() < 2020 || stamp.getUTCFullYear() > 2200) throw new Error('Invalid resource timestamp.');
  return stamp.toISOString();
}
export function resourceSpace(bytes) {
  if (!number(bytes, 0, 2 ** 55)) return '—';
  const [unit, divisor] = bytes >= 2 ** 40 ? ['TiB', 2 ** 40] : bytes >= 2 ** 30 ? ['GiB', 2 ** 30] : bytes >= 2 ** 20 ? ['MiB', 2 ** 20] : ['KiB', 2 ** 10];
  return `${(bytes / divisor).toFixed(1)} ${unit}`;
}
function cleanDiskSample(disk) {
  if (!disk || !['ok', 'partial', 'unavailable'].includes(disk.status) || !text(disk.error || '') || !Array.isArray(disk.filesystems) || disk.filesystems.length > 64) throw new Error('Invalid disk sample.');
  const seen = new Set();
  const filesystems = disk.filesystems.map(volume => {
    if (!text(volume.mountpoint, 1024) || !volume.mountpoint.startsWith('/') || seen.has(volume.mountpoint) || !text(volume.filesystem, 64) || !volume.filesystem) throw new Error('Invalid disk identity.');
    if (![volume.totalBytes, volume.usedBytes, volume.availableBytes].every(Number.isSafeInteger) || !number(volume.totalBytes, 1, 2 ** 55) || !number(volume.usedBytes, 0, volume.totalBytes) || !number(volume.availableBytes, 0, volume.totalBytes - volume.usedBytes)) throw new Error('Invalid disk capacity.');
    seen.add(volume.mountpoint);
    return { mountpoint: volume.mountpoint, filesystem: volume.filesystem, totalBytes: volume.totalBytes, usedBytes: volume.usedBytes, availableBytes: volume.availableBytes };
  });
  if (disk.status !== 'unavailable' && !filesystems.length || disk.status === 'unavailable' && filesystems.length) throw new Error('Incomplete disk sample.');
  return { status: disk.status, error: disk.error || '', filesystems };
}
function cleanCpuThermal(value, cores) {
  if (!value || !['observed', 'no_events', 'unavailable'].includes(value.status)) throw new Error('Invalid CPU thermal status.');
  const result = { status: value.status };
  for (const key of ['coreEvents', 'packageEvents', 'coreTimeMs', 'packageTimeMs']) {
    if (value[key] !== null && (!Number.isSafeInteger(value[key]) || value[key] < 0)) throw new Error('Invalid CPU thermal counters.');
    result[key] = value[key];
  }
  for (const kind of ['cores', 'packages']) {
    const checked = value[kind + 'Checked'], expected = value[kind + 'Expected'];
    if (!Number.isInteger(checked) || !Number.isInteger(expected) || !number(expected, 0, cores) || !number(checked, 0, expected)) throw new Error('Invalid CPU thermal coverage.');
    result[kind + 'Checked'] = checked; result[kind + 'Expected'] = expected;
  }
  const observed = ['coreEvents', 'packageEvents', 'coreTimeMs', 'packageTimeMs'].some(key => result[key] > 0);
  if (observed !== (result.status === 'observed')) throw new Error('Inconsistent CPU thermal status.');
  if (result.status === 'no_events' && (result.coreEvents !== 0 || result.packageEvents !== 0 || !result.coresExpected || !result.packagesExpected || result.coresChecked !== result.coresExpected || result.packagesChecked !== result.packagesExpected)) throw new Error('Incomplete CPU thermal counters.');
  return result;
}
function cleanGpuThermal(value, expectedCount) {
  const expectedSamples = value?.expectedSampleCount ?? expectedCount;
  if (!value || !Number.isInteger(expectedSamples) || !number(expectedSamples, 1, 10) || !['active', 'clear', 'unavailable'].includes(value.status) || !Number.isInteger(value.sampleCount) || !number(value.sampleCount, 0, expectedSamples) || !Number.isInteger(value.activeSamples) || !number(value.activeSamples, 0, value.sampleCount)) throw new Error('Invalid GPU thermal status.');
  if (!Array.isArray(value.reasons) || value.reasons.length > 2 || new Set(value.reasons).size !== value.reasons.length || value.reasons.some(reason => !['software', 'hardware'].includes(reason)) || (value.activeSamples > 0) !== (value.status === 'active') || Boolean(value.reasons.length) !== (value.status === 'active')) throw new Error('Invalid GPU thermal reasons.');
  if (value.temperatureC !== null && !number(value.temperatureC, 0, 200)) throw new Error('Invalid GPU temperature.');
  if (value.status === 'clear' && value.sampleCount !== expectedSamples || value.status === 'unavailable' && value.sampleCount === expectedSamples) throw new Error('Incomplete GPU thermal readings.');
  return { status: value.status, expectedSampleCount: expectedSamples, sampleCount: value.sampleCount, activeSamples: value.activeSamples, reasons: [...value.reasons].sort(), temperatureC: value.temperatureC };
}

export function resourceThermalSummary(sample) {
  const cpu = sample?.cpu?.thermal;
  const devices = sample?.gpu?.devices || [], active = devices.filter(device => device.thermal?.status === 'active').length;
  const unknown = devices.filter(device => !device.thermal || device.thermal.status === 'unavailable').length;
  return {
    active: cpu?.status === 'observed' || active > 0,
    cpu: !cpu ? 'Not checked' : cpu.status === 'observed' ? 'Observed' : cpu.status === 'no_events' ? 'No new events' : 'Unavailable',
    gpu: !devices.length ? 'Unavailable' : active ? `${active}/${devices.length} throttling` : devices.every(device => !device.thermal) ? 'Not checked' : unknown ? `Unavailable (${unknown}/${devices.length})` : 'Not detected',
  };
}
export function cpuThermalDetails(value) {
  if (!value) return 'Not checked yet.';
  if (value.status === 'unavailable') return `CPU thermal counters unavailable or incomplete (${value.coresChecked}/${value.coresExpected} cores, ${value.packagesChecked}/${value.packagesExpected} packages checked).`;
  return `${value.status === 'observed' ? 'Thermal activity observed' : 'No new thermal events observed'} during this check. Core counter increases: ${value.coreEvents ?? 'unavailable'}; package counter increases: ${value.packageEvents ?? 'unavailable'}. Core thermal time: ${value.coreTimeMs ?? 'unavailable'} ms; package thermal time: ${value.packageTimeMs ?? 'unavailable'} ms. These are counter changes, not an instantaneous CPU throttle flag.`;
}
export function gpuThermalDetails(value, expectedCount) {
  if (!value) return 'Thermal flags not checked yet.';
  const state = value.status === 'active' ? `Thermal throttling observed (${value.reasons.join(' + ')})` : value.status === 'clear' ? 'No thermal throttling detected' : 'Thermal flags unavailable or incomplete';
  return `${state}; ${value.sampleCount}/${value.expectedSampleCount ?? expectedCount} flag readings, ${value.activeSamples} active.${value.temperatureC === null ? '' : ` Peak GPU temperature: ${value.temperatureC} °C.`}`;
}
export function cleanResourceSample(value) {
  const windowSeconds = value?.windowSeconds ?? 5;
  const intervalSeconds = windowSeconds === 2 ? resourceSampleIntervalSeconds : 1;
  const expectedCount = windowSeconds === 2 ? resourceSampleCount : 5;
  if (!value || ![2, 5].includes(windowSeconds) || !number(value.durationSeconds, windowSeconds * .9, 20) || value.sampleCount !== expectedCount || value.sampleIntervalSeconds !== undefined && value.sampleIntervalSeconds !== intervalSeconds) throw new Error('Invalid resource sampling window or count.');
  const { cpu, ram, gpu } = value;
  if (!cpu || !text(cpu.model) || !Number.isInteger(cpu.threads) || !number(cpu.threads, 1, 16384) || !Number.isInteger(cpu.cores) || !number(cpu.cores, 1, cpu.threads) || !number(cpu.usagePercent, 0, 100)) throw new Error('Invalid CPU sample.');
  if (!ram || !number(ram.totalBytes, 1, 2 ** 55) || !number(ram.usedBytes, 0, ram.totalBytes) || !number(ram.availableBytes, 0, ram.totalBytes) || Math.abs(ram.usedBytes + ram.availableBytes - ram.totalBytes) > ram.totalBytes * .01) throw new Error('Invalid memory sample.');
  if (!gpu || !['ok', 'partial', 'unavailable'].includes(gpu.status) || !text(gpu.error || '') || !Array.isArray(gpu.devices) || gpu.devices.length > 64) throw new Error('Invalid GPU sample.');
  const seen = new Set();
  const devices = gpu.devices.map(device => {
    if (!Number.isInteger(device.index) || !number(device.index, 0, 255) || !text(device.uuid, 100) || !device.uuid || seen.has(device.uuid) || !text(device.name) || !device.name || !Number.isInteger(device.sampleCount) || !number(device.sampleCount, 1, expectedCount)) throw new Error('Invalid GPU identity.');
    if (device.utilizationPercent !== null && !number(device.utilizationPercent, 0, 100)) throw new Error('Invalid GPU utilization.');
    if (!number(device.memoryTotalBytes, 1, 2 ** 55) || device.memoryUsedBytes !== null && !number(device.memoryUsedBytes, 0, device.memoryTotalBytes)) throw new Error('Invalid GPU memory.');
    seen.add(device.uuid);
    return { index: device.index, uuid: device.uuid, name: device.name, sampleCount: device.sampleCount, utilizationPercent: device.utilizationPercent, memoryUsedBytes: device.memoryUsedBytes, memoryTotalBytes: device.memoryTotalBytes, ...(device.thermal === undefined ? {} : { thermal: cleanGpuThermal(device.thermal, expectedCount) }) };
  });
  if (gpu.status === 'ok' && (!devices.length || devices.some(device => device.sampleCount !== expectedCount || device.utilizationPercent === null || device.memoryUsedBytes === null))) throw new Error('Incomplete GPU sample.');
  // Older Markdown snapshots remain readable until their next collector check.
  const disk = value.disk === undefined ? undefined : cleanDiskSample(value.disk);
  return { startedAt: resourceStamp(value.startedAt), windowSeconds, sampleIntervalSeconds: intervalSeconds, durationSeconds: value.durationSeconds, sampleCount: expectedCount, cpu: { model: cpu.model, threads: cpu.threads, cores: cpu.cores, usagePercent: cpu.usagePercent, ...(cpu.thermal === undefined ? {} : { thermal: cleanCpuThermal(cpu.thermal, cpu.cores) }) }, ram: { totalBytes: ram.totalBytes, usedBytes: ram.usedBytes, availableBytes: ram.availableBytes }, ...(disk ? { disk } : {}), gpu: { status: gpu.status, error: gpu.error || '', devices } };
}
export function cleanResourceResult(value) {
  if (!value || !resourceHosts.some(host => host.id === value.id) || !['ok', 'partial', 'unavailable'].includes(value.status) || !text(value.error || '')) throw new Error('Invalid resource result.');
  const sample = value.sample ? cleanResourceSample(value.sample) : null;
  if (value.status !== 'unavailable' && !sample) throw new Error('Missing resource sample.');
  if (value.status === 'ok' && (sample.gpu.status !== 'ok' || sample.disk && sample.disk.status !== 'ok')) throw new Error('Incomplete host sample.');
  return { id: value.id, checkedAt: resourceStamp(value.checkedAt), status: value.status, error: value.error || '', sample };
}
export function nextResourceCheck(now = Date.now()) { return (Math.floor(now / resourceInterval) + 1) * resourceInterval; }
