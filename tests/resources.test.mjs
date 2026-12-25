import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { ResourceStore, resourceBridge } from '../app/server/resources.mjs';
import { resourceHosts, cleanResourceSample, nextResourceCheck, resourceSpace, resourceThermalSummary, resourceGpuGroupUsage } from '../app/resources.mjs';
import { startResourceCollector, validateResourceConfig, resourceSSHArgs, sampleResourceHost } from '../scripts/notebook-resources.mjs';
import { notebookRoute } from '../app/client/notebook-route.mjs';

const stamp = '2026-10-21T18:00:05.000Z';
const sample = () => ({ startedAt: '2026-10-21T18:00:00.000Z', durationSeconds: 5.001, sampleCount: 5, cpu: { model: 'Fixture CPU', cores: 8, threads: 16, usagePercent: 25 }, ram: { totalBytes: 32 * 2 ** 30, usedBytes: 8 * 2 ** 30, availableBytes: 24 * 2 ** 30 }, disk: { status: 'ok', error: '', filesystems: [{ mountpoint: '/', filesystem: 'ext4', totalBytes: 100 * 2 ** 30, usedBytes: 30 * 2 ** 30, availableBytes: 65 * 2 ** 30 }] }, gpu: { status: 'ok', error: '', devices: [{ index: 0, uuid: 'GPU-fixture', name: 'Fixture GPU', sampleCount: 5, utilizationPercent: 15, memoryUsedBytes: 2 * 2 ** 30, memoryTotalBytes: 24 * 2 ** 30 }] } });
const results = (date = stamp) => resourceHosts.map(host => ({ id: host.id, checkedAt: date, status: 'ok', error: '', sample: sample() }));
const config = root => ({ collector: 'linux', keyFile: path.join(root, 'private-key'), knownHostsFile: path.join(root, 'known-hosts'), targets: resourceHosts.map((host, i) => ({ id: host.id, user: 'fixture', address: `100.64.0.${i + 1}` })) });
const denseSample = () => {
  const value = sample();
  return { ...value, windowSeconds: 2, sampleIntervalSeconds: .2, durationSeconds: 2.001, sampleCount: 10, gpu: { ...value.gpu, devices: value.gpu.devices.map(device => ({ ...device, sampleCount: 10 })) } };
};
const pythonProbeFixture = String.raw`
import importlib.util,json,sys,types,time
spec=importlib.util.spec_from_file_location('probe',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
ticks=[0]
def proc_text(file):
 if str(file)=='/proc/cpuinfo':return 'processor: 0\nphysical id: 0\ncore id: 0\nmodel name: Fixture CPU\n'
 if str(file)=='/proc/meminfo':return 'MemTotal: 100 kB\nMemAvailable: 40 kB\n'
 if str(file)=='/proc/self/mountinfo':return '1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
 if str(file)=='/proc/stat':
  ticks[0]+=100
  return 'cpu %s 0 10 60 10 5 5 0\ncpu0 1 0 1 1 0 0 0 0\n'%ticks[0]
 raise AssertionError('Unexpected probe file')
p.Path.read_text=proc_text
p.os.sched_getaffinity=lambda _: {0}
p.os.statvfs=lambda _:types.SimpleNamespace(f_frsize=1024,f_bsize=4096,f_blocks=100,f_bfree=40,f_bavail=35)
p.shutil.which=lambda _: '/fixture/nvidia-smi'
p.cpu_thermal_snapshot=lambda _: {'core':{},'package':{}}
p.THERMAL_SAMPLE_COUNT=0
`;
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync('/tmp/notebook-resource-test-');
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] }, 'editor@test': { role: 'editor', projects: ['general'] } }, blockedDevices: [{ name: 'cluster-c', addresses: ['192.0.2.11'] }] }));
  const app = await startNotebook({ root, port: 0, resourceCollectorId: 'linux', ...options });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (route, body, actor = 'owner@test', extra = {}) => fetch(`http://127.0.0.1:${app.port}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(actor === 'token' ? { Authorization: 'Bearer ' + app.localKey } : { 'Tailscale-User-Login': actor }), 'Content-Type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { root, app, request };
}

test('resource routes are owner-only and only the native local token can publish a complete snapshot', async t => {
  let commands = 0;
  const f = await fixture(t, { resourceControl: async action => { commands++; return { available: true, running: action === 'refresh' }; } });
  for (const actor of ['reader@test', 'editor@test', 'stranger@test']) {
    const expected = actor === 'stranger@test' ? 401 : 403;
    assert.equal((await f.request('/api/resources', undefined, actor)).status, expected);
    assert.equal((await f.request('/api/resources/refresh', {}, actor)).status, expected);
  }
  assert.equal(commands, 0);
  const payload = { collector: 'linux', results: results() };
  assert.equal((await f.request('/api/resources/snapshots', payload)).status, 403);
  assert.equal((await f.request('/api/resources/snapshots', payload, 'token')).status, 200);
  assert.equal((await f.request('/api/resources/refresh', { command: 'anything' })).status, 400);
  assert.equal((await f.request('/api/resources/refresh', {})).status, 202);
  const current = await (await f.request('/api/resources')).json();
  assert.deepEqual(current.hosts.map(host => host.id), resourceHosts.map(host => host.id));
  assert.equal(current.hosts[0].sample.cpu.usagePercent, 25);
  assert.match(fs.readFileSync(path.join(f.root, 'content/_resources/linux/cluster-c.md'), 'utf8'), /# cluster-c resources/);
  for (const id of ['cluster-a', 'gateway-b']) assert.match(fs.readFileSync(path.join(f.root, `content/_resources/linux/${id}.md`), 'utf8'), new RegExp(`# ${id} resources`));
  assert.equal((await f.request('/api/resources', undefined, 'owner@test', { 'X-Forwarded-For': '192.0.2.11' })).status, 403);
});

test('bad or foreign snapshots cannot partially overwrite valid readings, note totals or activity', async t => {
  const f = await fixture(t);
  const before = await (await f.request('/api/notes')).json(), activity = fs.readFileSync(path.join(f.root, 'content/_activity.md'), 'utf8');
  const good = { collector: 'linux', results: results() };
  assert.equal((await f.request('/api/resources/snapshots', good, 'token')).status, 200);
  const file = path.join(f.root, 'content/_resources/linux/cluster-c.md'), original = fs.readFileSync(file, 'utf8');
  for (const mutate of [value => { value.collector = 'mac'; }, value => { value.results[4].sample.ram.usedBytes = -1; }, value => { value.results[3].id = value.results[0].id; }, value => { value.results[4].sample.cpu.usagePercent = 101; }, value => { value.results[4].sample.sampleCount = 1; }, value => { value.results.pop(); }, value => { value.results.at(-1).id = 'unapproved-host'; }]) {
    const input = structuredClone(good); mutate(input);
    assert.equal((await f.request('/api/resources/snapshots', input, 'token')).status, 422);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  assert.deepEqual((await (await f.request('/api/notes')).json()).map(note => note.id), before.map(note => note.id));
  assert.equal(fs.readFileSync(path.join(f.root, 'content/_activity.md'), 'utf8'), activity);
});

test('failed checks retain labelled last readings, peer namespaces coexist, and delayed uploads never replace newer data', t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-store-'); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new ResourceStore(root, 'linux'), peer = new ResourceStore(root, 'mac');
  store.save({ collector: 'linux', results: results() }); peer.save({ collector: 'mac', results: results('2026-10-21T18:10:05.000Z') });
  const failedAt = '2026-10-21T18:30:05.000Z';
  const failed = results(failedAt).map(result => result.id === 'cluster-c'
    ? { ...result, status: 'unavailable', error: 'SSH unavailable.', sample: null }
    : result);
  store.save({ collector: 'linux', results: failed });
  let host = store.summary(Date.parse('2026-10-21T18:31:00Z')).find(row => row.id === 'cluster-c');
  assert.equal(host.status, 'unavailable'); assert.equal(host.sample.cpu.usagePercent, 25); assert.equal(host.lastSuccessAt, stamp); assert.equal(host.collector, 'linux');
  store.save({ collector: 'linux', results: results() }); assert.equal(store.summary().find(row => row.id === 'cluster-c').checkedAt, failedAt);
  host = store.summary(Date.parse('2026-10-21T18:41:00Z')).find(row => row.id === 'cluster-c'); assert.equal(host.stale, true);
  fs.unlinkSync(store.file('linux', 'cluster-d')); assert.equal(store.summary().find(row => row.id === 'cluster-d').collector, 'mac');
});

test('manual checks coalesce, use a private socket and reject arbitrary commands', async t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-daemon-'); let release, calls = 0, pushed;
  const wait = new Promise(resolve => { release = resolve; });
  const collector = await startResourceCollector({ root, config: config(root), automatic: false, probe: async () => { calls++; await wait; return sample(); }, push: async input => { pushed = input; } });
  t.after(async () => { release(); await collector.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(fs.statSync(path.join(root, '.state/resource-monitor.sock')).mode & 0o777, 0o600);
  const first = await resourceBridge(root, 'refresh'), second = await resourceBridge(root, 'refresh');
  assert.equal(first.running, true); assert.equal(second.startedAt, first.startedAt); assert.equal(calls, resourceHosts.length);
  const rejected = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, '.state/resource-monitor.sock'), path: '/refresh', method: 'POST' }, response => { response.resume(); resolve(response.statusCode); }); req.on('error', reject); req.end(JSON.stringify({ host: 'arbitrary' }));
  });
  assert.equal(rejected, 400); release(); await collector.sweep();
  assert.equal(pushed.results.length, resourceHosts.length); assert.equal(collector.status().running, false);
});

test('the native collector retains an outbox across unavailable websites and retries without resampling', async t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-outbox-'); let probes = 0, available = false;
  const collector = await startResourceCollector({ root, config: config(root), automatic: false, probe: async () => { probes++; return sample(); }, push: async () => { if (!available) throw new Error('fixture offline'); } });
  t.after(async () => { await collector.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await collector.sweep(); const pending = path.join(root, '.state/resource-monitor/pending.md');
  assert.ok(fs.existsSync(pending)); assert.match(collector.status().error, /save readings/);
  available = true; await collector.flush(); assert.equal(fs.existsSync(pending), false); assert.equal(probes, resourceHosts.length); assert.equal(collector.status().error, '');
});

test('automatic checks keep half-hour boundaries and the standard keys ignore the SSH agent and browser-supplied commands', () => {
  assert.equal(nextResourceCheck(Date.parse('2026-10-21T18:29:59Z')), Date.parse('2026-10-21T18:30:00Z'));
  assert.equal(nextResourceCheck(Date.parse('2026-10-21T18:30:00Z')), Date.parse('2026-10-21T19:00:00Z'));
  const c = config('/tmp/fixture'), args = resourceSSHArgs(c.targets[0], validateResourceConfig(c));
  assert.ok(args.includes('IdentityAgent=none')); assert.ok(args.includes('StrictHostKeyChecking=yes')); assert.equal(args.at(-1), 'resource-sample');
  assert.throws(() => validateResourceConfig({ ...c, targets: [{ ...c.targets[0], address: '-oProxyCommand=anything' }, ...c.targets.slice(1)] }));
  assert.throws(() => validateResourceConfig({ ...c, targets: c.targets.slice(0, -1) }));
  assert.throws(() => cleanResourceSample({ ...sample(), cpu: { ...sample().cpu, usagePercent: NaN } }));
  assert.equal(notebookRoute({ pathname: '/resources', hash: '', search: '' }), '/resources');
});

test('the configured dedicated key uses the pinned host and fixed probe without changing other targets', () => {
  const base = config('/tmp/fixture');
  const targets = base.targets.map(target => target.id === 'dedicated' ? { ...target, user: 'monitor' } : target);
  const key = '/tmp/fixture/monitor_key';
  const agent = '/tmp/fixture/agent.sock';
  const direct = validateResourceConfig({ ...base, targets, gcKeyFile: key, gcIdentityAgent: agent });
  const gc = targets.find(target => target.id === 'dedicated');
  const args = resourceSSHArgs(gc, direct);
  assert.equal(args[args.indexOf('-i') + 1], key);
  assert.equal(args.at(-1), '/usr/bin/python3 -I /home/monitor/.local/lib/research-notebook-monitor/probe.py');
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes(`IdentityAgent=${agent}`));
  for (const target of targets.filter(target => target.id !== 'dedicated')) {
    assert.deepEqual(resourceSSHArgs(target, direct), resourceSSHArgs(target, base));
  }
  assert.equal(resourceSSHArgs(gc, base).at(-1), 'resource-sample');
  assert.throws(() => validateResourceConfig({ ...direct, gcKeyFile: 'relative' }));
  assert.throws(() => validateResourceConfig({ ...direct, gcIdentityAgent: 'relative' }));
  assert.throws(() => validateResourceConfig({ ...base, gcKeyFile: key }));
});

test('Mac can show the synchronized Primary reading when dedicated is delegated', async t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-delegated-');
  const linux = new ResourceStore(root, 'linux'), mac = new ResourceStore(root, 'mac');
  linux.save({ collector: 'linux', results: results() });
  const collector = await startResourceCollector({ root, config: { ...config(root), collector: 'mac', gcViaLinux: true },
    automatic: false, probe: async target => { assert.notEqual(target.id, 'dedicated'); return sample(); }, push: reading => mac.save(reading) });
  t.after(async () => { await collector.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await collector.sweep();
  assert.equal(mac.read('mac', 'dedicated').sample, null);
  const gc = mac.summary().find(row => row.id === 'dedicated');
  assert.equal(gc.collector, 'linux');
  assert.ok(gc.sample);
  assert.equal(mac.summary().find(row => row.id === 'cluster-c').collector, 'mac');
});

test('the background timer samples on startup and the next half hour, then resumes without repeating a completed slot', async t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-schedule-'); let clock = Date.parse('2026-10-21T18:29:50Z'), calls = 0;
  const options = { root, config: config(root), now: () => clock, tickMs: 10, probe: async () => { calls++; return sample(); }, push: async () => {} };
  let collector = await startResourceCollector(options);
  t.after(async () => { await collector.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const settled = async expected => {
    for (let attempt = 0; attempt < 100 && (calls !== expected || collector.status().running); attempt++) await delay(10);
    assert.equal(calls, expected); assert.equal(collector.status().running, false);
  };
  await settled(resourceHosts.length); assert.equal(collector.status().nextCheckAt, '2026-10-21T18:30:00.000Z');
  clock = Date.parse('2026-10-21T18:30:00Z'); await settled(2 * resourceHosts.length);
  assert.equal(collector.status().nextCheckAt, '2026-10-21T19:00:00.000Z');
  await collector.close(); collector = await startResourceCollector(options);
  await delay(40); assert.equal(calls, 2 * resourceHosts.length);
});

test('resource reads keep last results when the native collector is stopped, and manual checks explain the failure', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/resources/snapshots', { collector: 'linux', results: results() }, 'token')).status, 200);
  const current = await (await f.request('/api/resources')).json(); assert.equal(current.hosts.length, resourceHosts.length); assert.equal(current.service.available, false);
  assert.equal((await f.request('/api/resources/refresh', {})).status, 503);
});

test('disk capacity is readable Markdown, validates every volume before writes, and preserves legacy snapshots', async t => {
  const f = await fixture(t), input = { collector: 'linux', results: results() };
  input.results.find(result => result.id === 'cluster-c').sample.disk.filesystems.push({ mountpoint: '/home', filesystem: 'xfs', totalBytes: 64 * 2 ** 40, usedBytes: 4 * 2 ** 40, availableBytes: 60 * 2 ** 40 });
  assert.equal((await f.request('/api/resources/snapshots', input, 'token')).status, 200);
  const file = path.join(f.root, 'content/_resources/linux/cluster-c.md'), original = fs.readFileSync(file, 'utf8');
  assert.match(original, /Disk \/home \| 6.3% · 4.0 TiB \/ 64.0 TiB used · 60.0 TiB available/);
  const read = await (await f.request('/api/resources')).json(); assert.equal(read.hosts.find(host => host.id === 'cluster-c').sample.disk.filesystems.length, 2);
  for (const mutate of [disk => { disk.filesystems[0].availableBytes = Infinity; }, disk => { disk.filesystems[0].usedBytes = -1; }, disk => { disk.filesystems[0].availableBytes = disk.filesystems[0].totalBytes; }, disk => { disk.filesystems[0].mountpoint = 'relative'; }, disk => { disk.filesystems.push({ ...disk.filesystems[0] }); }, disk => { disk.status = 'unavailable'; }]) {
    const bad = structuredClone(input); mutate(bad.results[4].sample.disk);
    assert.equal((await f.request('/api/resources/snapshots', bad, 'token')).status, 422);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  const legacy = results('2026-10-21T18:30:05Z'); legacy.forEach(result => { delete result.sample.disk; });
  assert.equal((await f.request('/api/resources/snapshots', { collector: 'linux', results: legacy }, 'token')).status, 200);
  const older = await (await f.request('/api/resources')).json(); assert.equal(older.hosts[0].sample.disk, undefined); assert.equal(older.hosts[0].sample.cpu.usagePercent, 25);
  assert.equal(resourceSpace(60 * 2 ** 40), '60.0 TiB'); assert.equal(resourceSpace(512 * 2 ** 20), '512.0 MiB'); assert.equal(resourceSpace(null), '—');
});

test('a disk failure reports partial readings without hiding successful CPU, RAM or GPU samples', async t => {
  const root = fs.mkdtempSync('/tmp/notebook-resource-disk-'); const store = new ResourceStore(root, 'linux');
  const collector = await startResourceCollector({ root, config: config(root), automatic: false, probe: async () => ({ ...sample(), disk: { status: 'unavailable', error: 'Disk readings unavailable.', filesystems: [] } }), push: async input => store.save(input) });
  t.after(async () => { await collector.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await collector.sweep(); const host = store.summary()[0];
  assert.equal(host.status, 'partial'); assert.match(host.error, /Disk readings unavailable/); assert.equal(host.sample.cpu.usagePercent, 25); assert.equal(host.sample.gpu.status, 'ok');
});

test('disk probes skip network, virtual and duplicate mounts, decode paths, and retain readable volumes on failure', async () => {
  const program = String.raw`
import importlib.util,json,sys,types
spec=importlib.util.spec_from_file_location('probe',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
mounts=r'''1 0 8:1 / / rw - ext4 /dev/sda1 rw
2 1 8:1 / /mnt/bind rw - ext4 /dev/sda1 rw
3 1 8:2 / /home rw - xfs /dev/sdb1 rw
4 1 8:3 / /media/My\040Drive rw - ntfs3 /dev/sdc1 rw
5 1 0:1 / /tmp rw - tmpfs tmpfs rw
6 1 0:2 / /srv/shared rw - nfs4 server:/data rw
7 1 0:3 / /docker/merged rw - overlay overlay rw
8 1 7:0 / /snap/tool ro - ext4 /dev/loop0 ro
'''
assert p.local_mounts(mounts)==[('/', 'ext4'),('/home','xfs'),('/media/My Drive','ntfs3')]
p.Path.read_text=lambda _:mounts
calls=[]
def statvfs(file):
 calls.append(file)
 if file=='/home':raise PermissionError('fixture')
 return types.SimpleNamespace(f_frsize=1024,f_bsize=4096,f_blocks=100,f_bfree=40,f_bavail=35)
p.os.statvfs=statvfs
value=p.disk_space();assert value['status']=='partial' and len(value['filesystems'])==2
assert calls==['/','/home','/media/My Drive']
assert value['filesystems'][0]['usedBytes']==61440 and value['filesystems'][0]['availableBytes']==35840
p.os.statvfs=lambda _:types.SimpleNamespace(f_frsize=1024,f_bsize=4096,f_blocks=100,f_bfree=10,f_bavail=-2)
assert p.disk_space()['filesystems'][0]['availableBytes']==0
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')]);
  assert.equal(cleanResourceSample({ ...sample(), disk: JSON.parse(stdout) }).disk.status, 'partial');
});

test('Linux counters avoid double-counting guest time and GPU errors preserve a two-second CPU/RAM window', async () => {
  const program = pythonProbeFixture + String.raw`
assert p.cpu_ticks('cpu 10 0 10 60 10 5 5 0 99 99') == (100,70)
assert p.cpu_percent((100,70),(200,120)) == 50
assert p.memory('MemTotal: 100 kB\nMemAvailable: 40 kB') == (102400,61440,40960)
rows=p.gpu_rows('0, GPU-test, Test GPU, N/A, 100, 1000, 580.173.02')
assert rows[0]['utilizationPercent'] is None
p.subprocess.run=lambda *args,**kwargs:types.SimpleNamespace(returncode=18,stdout='',stderr='Driver/library version mismatch')
print(json.dumps(p.sample()))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 15000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.equal(value.gpu.status, 'unavailable'); assert.match(value.gpu.error, /mismatch/); assert.ok(value.durationSeconds < 3); assert.equal(value.sampleCount, 10); assert.equal(value.windowSeconds, 2);
});

test('two-second checks average ten GPU readings spaced at 200 ms and persist the correct sampling profile', async t => {
  const program = pythonProbeFixture + String.raw`
calls=[]
def run(*args,**kwargs):
 calls.append((time.monotonic(),kwargs['timeout']))
 i=len(calls)
 return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, %s, %s, 1000, 580.173.02'%(i*5,i*10),stderr='')
p.subprocess.run=run
value=p.sample()
assert len(calls)==10 and 1.5<calls[-1][0]-calls[0][0]<2
assert all(0<timeout<=2 for _,timeout in calls) and calls[-1][1]<.5
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 10000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.ok(value.durationSeconds >= 1.9 && value.durationSeconds < 3);
  assert.equal(value.sampleCount, 10); assert.equal(value.sampleIntervalSeconds, .2); assert.equal(value.gpu.devices[0].sampleCount, 10);
  assert.equal(value.gpu.devices[0].utilizationPercent, 27.5); assert.equal(value.gpu.devices[0].memoryUsedBytes, 55 * 2 ** 20);
  const f = await fixture(t), payload = { collector: 'linux', results: results().map(result => ({ ...result, sample: value })) };
  assert.equal((await f.request('/api/resources/snapshots', payload, 'token')).status, 200);
  assert.match(fs.readFileSync(path.join(f.root, 'content/_resources/linux/cluster-c.md'), 'utf8'), /2-second averages with 10 readings at 200 ms intervals/);
  const read = await (await f.request('/api/resources')).json(); assert.equal(read.hosts[0].sample.sampleCount, 10);
});

test('slow GPU queries cannot stretch the sampling window or claim a complete ten-reading average', async () => {
  const program = pythonProbeFixture + String.raw`
calls=[0]
def run(*args,**kwargs):
 calls[0]+=1
 if calls[0]==4:
  time.sleep(kwargs['timeout'])
  raise p.subprocess.TimeoutExpired('fixture',kwargs['timeout'])
 return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02',stderr='')
p.subprocess.run=run
started=time.monotonic();value=p.sample();assert time.monotonic()-started<3
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 10000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.equal(value.sampleCount, 10); assert.equal(value.gpu.status, 'partial'); assert.equal(value.gpu.devices[0].sampleCount, 3); assert.equal(value.cpu.usagePercent, 100);
  assert.equal(value.gpu.error, 'Incomplete GPU sampling (3/10 readings).');
});

test('separate collectors serialize complete probe windows on the target instead of competing for NVML', async () => {
  const program = String.raw`
import importlib.util,json,os,subprocess,sys,tempfile,time
from pathlib import Path
worker=r'''
import importlib.util,json,os,sys,time
from pathlib import Path
spec=importlib.util.spec_from_file_location('probe',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
folder=Path(sys.argv[2]);requested=time.time()
def measure():
 start=time.monotonic();wall=time.time()
 # Exclusive creation simulates a GPU driver that cannot support concurrent
 # probe windows. A missing lock makes the second process fail immediately.
 fd=os.open(str(folder/'active'),os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600);os.close(fd)
 (folder/'entered').touch()
 for i in range(10):time.sleep(max(0,start+(i+1)*.2-time.monotonic()))
 (folder/'active').unlink()
 return {'requested':requested,'started':wall,'finished':time.time(),'duration':time.monotonic()-start,'sampleCount':10}
p.sample=measure
print(json.dumps(p.serialized_sample(folder/'probe.lock')))
'''
with tempfile.TemporaryDirectory() as folder:
 args=[sys.executable,'-c',worker,sys.argv[1],folder]
 first=subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
 deadline=time.monotonic()+3
 while not (Path(folder)/'entered').exists():
  assert time.monotonic()<deadline
  time.sleep(.01)
 second=subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
 a,ea=first.communicate(timeout=8);b,eb=second.communicate(timeout=8)
 assert first.returncode==0,ea
 assert second.returncode==0,eb
 a,b=json.loads(a),json.loads(b)
 assert b['requested']<a['finished']<=b['started']
 assert b['started']-b['requested']>1
 assert all(1.9<x['duration']<2.5 and x['sampleCount']==10 for x in [a,b])
 assert (os.stat(str(Path(folder)/'probe.lock')).st_mode & 0o777)==0o600
 print(json.dumps([a,b]))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 15000 });
  assert.equal(JSON.parse(stdout).length, 2);
});

test('probe locks have bounded waits, release on errors, and reject symlink destinations', async () => {
  const program = String.raw`
import importlib.util,sys,tempfile,time
from pathlib import Path
spec=importlib.util.spec_from_file_location('probe',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
with tempfile.TemporaryDirectory() as folder:
 lock=Path(folder)/'probe.lock'
 try:
  with p.probe_lock(lock):raise RuntimeError('fixture')
 except RuntimeError:pass
 with p.probe_lock(lock):
  start=time.monotonic()
  try:
   with p.probe_lock(lock,timeout=.05):raise AssertionError('Overlap permitted')
  except TimeoutError:pass
  assert .04<time.monotonic()-start<.5
 with p.probe_lock(lock,timeout=.05):pass
 victim=Path(folder)/'victim';victim.write_text('untouched')
 link=Path(folder)/'link';link.symlink_to(victim)
 try:
  with p.probe_lock(link):raise AssertionError('Symlink permitted')
 except OSError:pass
 assert victim.read_text()=='untouched'
`;
  await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 5000 });
});

test('legacy five-second snapshots remain readable and mixed sampling counts are rejected before writes', async t => {
  assert.equal(cleanResourceSample(sample()).windowSeconds, 5); assert.equal(cleanResourceSample(sample()).sampleIntervalSeconds, 1);
  const f = await fixture(t), input = { collector: 'linux', results: results().map(result => ({ ...result, sample: denseSample() })) };
  assert.equal((await f.request('/api/resources/snapshots', input, 'token')).status, 200);
  const file = path.join(f.root, 'content/_resources/linux/cluster-c.md'), original = fs.readFileSync(file, 'utf8');
  for (const mutate of [value => { value.sampleCount = 9; }, value => { value.windowSeconds = 5; }, value => { value.sampleIntervalSeconds = 1; }, value => { value.gpu.devices[0].sampleCount = 5; }, value => { value.gpu.devices[0].sampleCount = 11; }, value => { value.durationSeconds = 1; }]) {
    const bad = structuredClone(input); mutate(bad.results[4].sample);
    assert.equal((await f.request('/api/resources/snapshots', bad, 'token')).status, 422); assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  const legacy = results('2026-10-21T19:00:00Z');
  assert.equal((await f.request('/api/resources/snapshots', { collector: 'linux', results: legacy }, 'token')).status, 200);
  const read = await (await f.request('/api/resources')).json(); assert.equal(read.hosts[0].sample.windowSeconds, 5); assert.equal(read.hosts[0].sample.gpu.devices[0].sampleCount, 5);
});

test('CPU thermal counters inspect all SMT siblings, deduplicate broadcasts, and never treat missing/reset counters as quiet', async () => {
  const program = String.raw`
import importlib.util,json,sys,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('probe',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
blocks=[{'processor':str(i),'physical id':'0','core id':str(i%2)} for i in range(4)]
with tempfile.TemporaryDirectory() as folder:
 root=Path(folder)
 def write(cpu,kind,count,duration):
  d=root/('cpu'+str(cpu))/'thermal_throttle';d.mkdir(parents=True,exist_ok=True)
  (d/(kind+'_throttle_count')).write_text(str(count));(d/(kind+'_throttle_total_time_ms')).write_text(str(duration))
 for cpu in range(4):write(cpu,'core',100*cpu,1000*cpu);write(cpu,'package',100,1000)
 before=p.cpu_thermal_snapshot(blocks,root)
 for cpu,delta,elapsed in [(0,1,100),(1,2,200),(2,7,150),(3,2,200)]:
  write(cpu,'core',100*cpu+delta,1000*cpu+elapsed);write(cpu,'package',104,1400)
 after=p.cpu_thermal_snapshot(blocks,root);value=p.cpu_thermal_delta(before,after)
 assert value['status']=='observed' and value['coreEvents']==9 and value['packageEvents']==4
 assert value['coreTimeMs']==350 and value['packageTimeMs']==400
 assert value['coresChecked']==2 and value['packagesChecked']==1
 assert p.cpu_thermal_delta(after,after)['status']=='no_events'
 write(0,'core',0,0)
 assert p.cpu_thermal_delta(after,p.cpu_thermal_snapshot(blocks,root))['status']=='unavailable'
 empty=p.cpu_thermal_snapshot(blocks,root/'missing')
 assert p.cpu_thermal_delta(empty,empty)['status']=='unavailable'
 print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')]);
  const value = denseSample(); value.cpu.thermal = JSON.parse(stdout);
  assert.equal(cleanResourceSample(value).cpu.thermal.coreEvents, 9);
});

test('slow thermal queries preserve ten utilization readings, direct thermal flags, and conservative coverage', async () => {
  const program = pythonProbeFixture + String.raw`
p.THERMAL_SAMPLE_COUNT=1
import threading
calls=[];util=[];driver=threading.Lock()
def run(*args,**kwargs):
 begin=time.monotonic();thermal='clocks_event_reasons' in args[0][1]
 with driver:
  latency=.275 if thermal else .07
  remaining=kwargs['timeout']-(time.monotonic()-begin)
  if remaining<latency:
   time.sleep(max(0,remaining))
   raise p.subprocess.TimeoutExpired('fixture',kwargs['timeout'])
  time.sleep(latency)
  if not thermal:
   util.append(time.monotonic())
   return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02',stderr='')
  calls.append(time.monotonic());i=len(calls)
  assert 0<kwargs['timeout']<=2
  sw='Active' if i==1 else 'N/A' if i==3 else 'Not Active'
  hw='Active' if i==3 else 'Not Active'
  return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02, %s, %s, %s'%(70+i,sw,hw),stderr='')
p.subprocess.run=run
start=time.monotonic();value=p.sample();assert time.monotonic()-start<3
assert len(calls)==1 and len(util)==10 and 1.4<util[-1]-util[0]<2
assert calls[0]>util[-1]
thermal=value['gpu']['devices'][0]['thermal']
assert thermal=={'status':'active','expectedSampleCount':1,'sampleCount':1,'activeSamples':1,'reasons':['software'],'temperatureC':71}
rows=p.gpu_rows('0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02, 25, N/A, N/A')
assert p.gpu_thermal(rows*3,expected_count=3)['status']=='unavailable'
rows=p.gpu_rows('0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02, 25, Not Active, Not Active')
assert p.gpu_thermal(rows*3,expected_count=3)['status']=='clear'
assert p.gpu_thermal(rows*2,expected_count=3)['status']=='unavailable'
rows=p.gpu_rows('0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02, 25, N/A, Active')
assert p.gpu_thermal(rows)['status']=='active' and p.gpu_thermal(rows)['reasons']==['hardware']
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 10000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.equal(value.gpu.status, 'ok'); assert.equal(value.gpu.devices[0].sampleCount, 10);
  assert.equal(value.gpu.devices[0].thermal.activeSamples, 1); assert.equal(value.gpu.devices[0].thermal.expectedSampleCount, 1);
  assert.equal(resourceThermalSummary(value).active, true);
});

test('unsupported thermal query fields do not lose utilization readings or extend the sampling window', async () => {
  const program = pythonProbeFixture + String.raw`
p.THERMAL_SAMPLE_COUNT=1
calls=[]
def run(*args,**kwargs):
 calls.append(args[0][1])
 if 'clocks_event_reasons' in args[0][1]:return types.SimpleNamespace(returncode=2,stdout='',stderr='Field is not a valid field to query.')
 return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02',stderr='')
p.subprocess.run=run
start=time.monotonic();value=p.sample();assert time.monotonic()-start<3
assert len(calls)==11 and sum('clocks_event_reasons' in query for query in calls)==1
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 10000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.equal(value.gpu.status, 'ok'); assert.equal(value.gpu.devices[0].sampleCount, 10);
  assert.equal(value.gpu.devices[0].thermal.status, 'unavailable'); assert.equal(value.gpu.devices[0].thermal.sampleCount, 0);
  assert.equal(resourceThermalSummary(value).gpu, 'Unavailable (1/1)');
});

test('a thermal-query timeout after sampling preserves the complete CPU/RAM/utilization window', async () => {
  const program = pythonProbeFixture + String.raw`
p.THERMAL_SAMPLE_COUNT=1;p.THERMAL_QUERY_TIMEOUT_SECONDS=.2
util=[];snapshots=[]
p.cpu_thermal_snapshot=lambda _:snapshots.append(time.monotonic()) or {'core':{},'package':{}}
def run(*args,**kwargs):
 if 'clocks_event_reasons' in args[0][1]:
  assert len(util)==10 and len(snapshots)==2 and kwargs['timeout']==.2
  time.sleep(kwargs['timeout'])
  raise p.subprocess.TimeoutExpired('fixture',kwargs['timeout'])
 util.append(time.monotonic())
 return types.SimpleNamespace(returncode=0,stdout='0, GPU-fixture, Fixture GPU, 50, 100, 1000, 580.173.02',stderr='')
p.subprocess.run=run
start=time.monotonic();value=p.sample();assert 2.15<time.monotonic()-start<3
print(json.dumps(value))
`;
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-c', program, path.resolve('scripts/resource-probe.py')], { timeout: 10000 });
  const value = cleanResourceSample(JSON.parse(stdout));
  assert.ok(value.durationSeconds >= 1.9 && value.durationSeconds < 2.2);
  assert.equal(value.gpu.status, 'ok'); assert.equal(value.gpu.devices[0].sampleCount, 10);
  assert.equal(value.gpu.devices[0].thermal.status, 'unavailable');
  assert.equal(value.gpu.devices[0].thermal.expectedSampleCount, 1);
});

test('thermal readings round-trip in Markdown, reject false clear states before any writes, and preserve old snapshots', async t => {
  const f = await fixture(t), value = denseSample();
  value.cpu.thermal = { status: 'observed', coreEvents: 1, packageEvents: 0, coreTimeMs: 50, packageTimeMs: 0, coresChecked: 8, coresExpected: 8, packagesChecked: 1, packagesExpected: 1 };
  value.gpu.devices[0].thermal = { status: 'active', sampleCount: 10, activeSamples: 1, reasons: ['software'], temperatureC: 87 };
  const input = { collector: 'linux', results: results().map(result => ({ ...result, sample: structuredClone(value) })) };
  assert.equal((await f.request('/api/resources/snapshots', input, 'token')).status, 200);
  const file = path.join(f.root, 'content/_resources/linux/cluster-c.md'), original = fs.readFileSync(file, 'utf8');
  assert.match(original, /CPU thermal throttling/); assert.match(original, /Thermal throttling observed \(software\)/); assert.match(original, /Peak GPU temperature: 87 °C/);
  const read = await (await f.request('/api/resources')).json(); assert.equal(read.hosts[0].sample.gpu.devices[0].thermal.status, 'active'); assert.equal(read.hosts[0].status, 'ok');
  for (const mutate of [s => { s.cpu.thermal.status = 'no_events'; }, s => { s.cpu.thermal.coreEvents = -1; }, s => { s.cpu.thermal.coresChecked = 9; }, s => { s.gpu.devices[0].thermal.status = 'clear'; }, s => { s.gpu.devices[0].thermal.activeSamples = 0; }, s => { s.gpu.devices[0].thermal.sampleCount = 11; }, s => { s.gpu.devices[0].thermal.temperatureC = 201; }, s => { s.gpu.devices[0].thermal.reasons = ['power']; }]) {
    const bad = structuredClone(input); mutate(bad.results.at(-1).sample);
    assert.equal((await f.request('/api/resources/snapshots', bad, 'token')).status, 422); assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  const quiet = structuredClone(value); quiet.cpu.thermal = { ...quiet.cpu.thermal, status: 'no_events', coreEvents: 0, coreTimeMs: 0 }; quiet.gpu.devices[0].thermal = { ...quiet.gpu.devices[0].thermal, status: 'clear', activeSamples: 0, reasons: [] };
  assert.deepEqual(resourceThermalSummary(cleanResourceSample(quiet)), { active: false, cpu: 'No new events', gpu: 'Not detected' });
  const partial = structuredClone(quiet); partial.gpu.devices[0].thermal.sampleCount = 9; assert.throws(() => cleanResourceSample(partial));
  assert.deepEqual(resourceThermalSummary(denseSample()), { active: false, cpu: 'Not checked', gpu: 'Not checked' });
  assert.equal((await f.request('/api/resources/snapshots', { collector: 'linux', results: results('2026-10-21T19:00:05Z') }, 'token')).status, 200);
  const older = await (await f.request('/api/resources')).json(); assert.equal(older.hosts[0].sample.cpu.thermal, undefined); assert.equal(older.hosts[0].sample.gpu.devices[0].thermal, undefined);
});


test('GPU group counters require utilization above 0.1% and include only the assigned GPU indices', () => {
  const host = (id, utilization) => ({ id, status: 'ok', stale: false, sample: { gpu: { status: 'ok', devices: utilization.map((utilizationPercent, index) => ({ index, utilizationPercent })) } } });
  const groups = resourceGpuGroupUsage([
    host('cluster-c', [.1, .001]), host('dedicated', [.101, 90]),
    host('cluster-d', [10, 0, 0, 1]), host('cluster-a', [0, 1, 2, 3]),
    host('ignored', [100]), host('primary', [100]),
  ]);
  assert.deepEqual(groups.map(({ used, total, unavailable }) => [used, total, unavailable]), [[1, 3, 0], [1, 2, 0], [0, 1, 0]]);
});

test('gc contributes exactly one GPU to Group 0 and shares the same boundary as the usage badge', () => {
  for (const [utilizationPercent, expected] of [[0, 0], [0.099, 0], [0.1, 0], [0.101, 1], [100, 1], [null, 0]]) {
    const sample = { gpu: { status: 'ok', devices: [{ index: 0, utilizationPercent }] } };
    const groups = resourceGpuGroupUsage([{ id: 'dedicated', status: 'ok', stale: false, sample }]);
    assert.deepEqual(groups.map(g => g.used), [expected, 0, 0]);
    assert.equal(groups[0].unavailable, utilizationPercent === null ? 3 : 2);
  }
});

test('GPU group capacity remains stable when latest readings are stale, missing, or partial', () => {
  const sample = { gpu: { status: 'partial', devices: [{index: 0, utilizationPercent: 30}, {index: 1, utilizationPercent: null}] } };
  const groups = resourceGpuGroupUsage([
    { id: 'cluster-c', status: 'partial', stale: false, sample },
    { id: 'gateway-a', status: 'unavailable', stale: false, sample: {gpu: {status:'ok',devices:[{index:2,utilizationPercent:80}]}} },
    { id: 'cluster-d', status: 'ok', stale: true, sample },
  ]);
  assert.deepEqual(groups.map(({ used, total, unavailable }) => [used, total, unavailable]), [[1, 3, 2], [0, 2, 2], [0, 1, 1]]);
});

test('lab probes use pinned restricted gateways in order, with no direct tailnet fallback', async () => {
  const c = config('/tmp/fixture');
  c.labGatewayKeyFile = '/tmp/fixture/collector';
  for (const t of c.targets.filter(t => /^cluster-/.test(t.id))) {
    delete t.address;
    t.user = 'monitor';
  }
  validateResourceConfig(c);
  const targetHost = c.targets.find(t => t.id === 'cluster-a');
  const args = [];
  const read = async (_, argv) => {
    args.push(argv);
    if (args.length === 1) throw new Error('primary offline');
    return { stdout: JSON.stringify(sample()) };
  };
  const result = await sampleResourceHost(targetHost, c, undefined, read);
  assert.equal(result.cpu.model, 'Fixture CPU');
  assert.deepEqual(args.map(a => a.at(-2)), ['gateway-a', 'gateway-b'].map(id => 'fixture@' + c.targets.find(t => t.id === id).address));
  for (const a of args) {
    assert.equal(a.at(-1), 'cluster-a');
    assert.ok(a.includes(c.labGatewayKeyFile) && a.includes('StrictHostKeyChecking=yes') && a.includes('IdentityAgent=none'));
  }
  assert.throws(() => resourceSSHArgs(targetHost, c, 'primary'));
  assert.throws(() => validateResourceConfig({ ...c, labGatewayKeyFile: 'relative' }));
  let tries = 0;
  await assert.rejects(sampleResourceHost(targetHost, c, undefined, async () => { tries++; throw new Error('offline'); }));
  assert.equal(tries, 2);
  const controller = new AbortController();
  await assert.rejects(sampleResourceHost(targetHost, c, controller.signal, async () => { tries++; controller.abort(); throw new Error('abort'); }));
  assert.equal(tries, 3);
  targetHost.address = '192.0.2.12';
  assert.throws(() => validateResourceConfig(c));
});
