import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { archiveCoverage, archiveExperimentProjects, archiveProjectCoverage, archiveProjectRows, filterArchiveRows } from '../app/file-archive-status.mjs';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { notebookRoute } from '../app/client/notebook-route.mjs';

const stamp = '2026-11-25T06:00:00+00:00';
const snapshot = {
  id: '20261125T055936Z', phase: 'Complete', startedAt: stamp,
  updatedAt: stamp, completedAt: stamp, verified: 2, planned: 2,
  logicalBytes: 1024, compressedBytes: 512, error: null,
};
const catalog = entries => ({ snapshot: snapshot.id, revision: '1'.repeat(18), entries });
const record = () => ({
  checkedAt: stamp, cache: null,
  primary: { reachable: true, observedAt: stamp, capacity: null },
  backup: { reachable: true, observedAt: stamp, capacity: null, latest: snapshot, history: [snapshot],
    staged: null, job: 'idle', timer: true,
    comparison: { checkedAt: stamp, failedAt: null, snapshot: snapshot.id, basis: 'inventory',
      counts: { covered: 2, changed: 0, removed: 0 }, covered: ['example/a', 'archive-metadata/b'], changed: [], removed: [] } },
});

const uploads = [
  { id: 'a'.repeat(32), batch: null, key: 'Example/runs', source: 'Primary', status: 'uploading',
    updatedAt: stamp, processedBytes: 8192, percent: 50, waitFor: null },
  { id: 'b'.repeat(32), batch: null, key: 'Second/datasets', source: 'Primary', status: 'queued',
    updatedAt: stamp, processedBytes: null, percent: null, waitFor: 'another archive job' },
];
test('archive coverage uses source comparison independently from staged and stale readings', () => {
  const now = Date.parse(stamp) + 30_000;
  const reading = record();
  const coverage = (data, authority = true, at = now) => archiveCoverage(data, authority, at).label;
  assert.equal(coverage(null), 'Unknown');
  assert.equal(coverage(reading), 'Up to date');
  reading.backup.job = 'running';
  reading.backup.staged = { ...snapshot, id: '20261125T060010Z', completedAt: null, verified: 1 };
  assert.equal(coverage(reading), 'Up to date');
  reading.backup.comparison.counts.changed = 1;
  assert.equal(coverage(reading), 'Changes detected');
  reading.backup.comparison.counts.changed = 0;
  reading.backup.comparison.counts.removed = 1;
  assert.equal(coverage(reading), 'Changes detected');
  assert.equal(coverage(reading, false, now + 41 * 60_000), 'Stale');
  reading.backup.comparison.failedAt = stamp;
  assert.equal(coverage(reading), 'Comparison failed');
  reading.primary.reachable = false;
  assert.equal(coverage(reading), 'Host unavailable');
  assert.equal(coverage(reading, true, now + 6 * 60_000), 'Stale');
  assert.equal(notebookRoute({ pathname: '/file-archive', search: '', hash: '' }), '/file-archive');
});

test('coverage groups artifact keys by notebook project and keeps unmatched or ambiguous keys in Others', () => {
  const projects = [
    { slug: 'sample-project', title: 'Sample Project', entryPrefix: 'SampleProject' },
    { slug: 'demo', title: 'DEMO', entryPrefix: 'Legacy' },
    { slug: 'one', title: 'Project One', entryPrefix: 'Shared' },
    { slug: 'two', title: 'Project Two', entryPrefix: 'Shared' },
    { slug: 'inbox', title: 'Inbox' },
  ];
  const groups = archiveProjectCoverage({
    covered: ['SampleProject/datasets/a', 'Legacy/example/a', 'Documents/a'],
    changed: ['Sample Project/runs/b', 'DEMO/runs/b', 'Shared/a'],
    removed: ['sample-project/old', 'archive-metadata/archive', 'Inbox/a'],
  }, projects);
  assert.deepEqual(groups.map(group => group.project?.slug ?? null), ['demo', 'sample-project', null]);
  assert.deepEqual(groups[0].artifacts, { covered: ['Legacy/example/a'], changed: ['DEMO/runs/b'], removed: [] });
  assert.deepEqual(groups[1].artifacts, { covered: ['SampleProject/datasets/a'], changed: ['Sample Project/runs/b'], removed: ['sample-project/old'] });
  assert.deepEqual(groups[2].artifacts, { covered: ['Documents/a'], changed: ['Shared/a'], removed: ['archive-metadata/archive', 'Inbox/a'] });
  assert.equal(archiveProjectCoverage({ covered: ['Legacy/a'] }, [])[0].project, null);
});

test('project catalogs join both hosts by experiment, with Others last and case-insensitive search', () => {
  const primary = catalog([['Others', 'Research-workspace', '', 50], ['DEMO', 'DEMO_J21', 'Example filtered test', 90],
    ['Q-Demo', 'QDemo_J22', 'Batch1 and Batch2', 500]]);
  const backup = catalog([['DEMO', 'DEMO_J21', '', 2], ['SampleProject', 'SampleProject_exp_10', 'Sample comparisons', 3]]);
  assert.deepEqual(archiveExperimentProjects(primary, backup).map(group => group.project),
    ['DEMO', 'Q-Demo', 'SampleProject', 'Others']);
  assert.deepEqual(archiveExperimentProjects(primary, backup, 'demo filtered')[0].experiments,
    [{ name: 'DEMO_J21', title: 'Example filtered test', primary: 90, backup: 2 }]);
  assert.equal(archiveExperimentProjects(primary, backup, 'exp_10')[0].experiments[0].primary, null);
});

async function fixture(t, id = 'linux') {
  const root = fs.mkdtempSync('/tmp/notebook-file-archive-test-');
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test',
    members: { 'reader@test': { role: 'reader', projects: ['general'] } } }));
  const app = await startNotebook({ root, port: 0, hostConfig: { id, reviewAuthority: 'linux' } });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (route, body, actor = 'owner@test') => fetch(`http://127.0.0.1:${app.port}/api/file-archive/${route}`, {
    method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(actor === 'collector'
      ? { Authorization: 'Bearer ' + app.localKey } : { 'Tailscale-User-Login': actor }) },
  });
  return { root, request };
}

test('owner-only status, bounded writes and manual refresh through a local marker', async t => {
  const { root, request } = await fixture(t);
  assert.equal((await request('status', undefined, 'reader@test')).status, 403);
  assert.equal((await request('refresh', {}, 'reader@test')).status, 403);
  assert.equal((await request('refresh', { host: 'cluster-c' })).status, 400);
  assert.equal((await request('refresh', {})).status, 202);
  assert.equal(fs.readFileSync(path.join(root, '.state/file-archive-monitor/refresh'), 'utf8'), '');
  assert.deepEqual(await (await request('status')).json(), { authority: true, reading: null });
  assert.equal((await request('snapshot', record())).status, 403);
  const bad = record(); bad.backup.comparison.removed = ['../unsafe'];
  assert.equal((await request('snapshot', bad, 'collector')).status, 422);
  const invalidCatalog = record(); invalidCatalog.primary.catalog = catalog([['DEMO', '../unsafe', '', 0]]);
  assert.equal((await request('snapshot', invalidCatalog, 'collector')).status, 422);
  assert.equal((await request('snapshot', { ...record(), uploads: [{ ...uploads[0], key: '/home/private', percent: 101 }] }, 'collector')).status, 422);
  assert.equal((await request('snapshot', { ...record(), uploads }, 'collector')).status, 200);
  const mirror = fs.readFileSync(path.join(root, 'content/_file-archive.md'), 'utf8');
  assert.match(mirror, /^# File Archive monitoring snapshot/);
  assert.deepEqual(await (await request('snapshot', record(), 'collector')).json(), { saved: false });
  atomicWrite(path.join(root, '.state/file-archive-monitor/status.json'), JSON.stringify({ ...record(), uploads }));
  assert.deepEqual((await (await request('status')).json()).reading, { ...record(), uploads });
});

test('replica reads mirrored Markdown and cannot trigger or publish a check', async t => {
  const { root, request } = await fixture(t, 'mac');
  const status = record();
  status.primary.archiveUsage = { bytes: 512, measuredAt: stamp };
  status.primary.catalog = catalog([['Q-Demo', 'QDemo_J22', 'Another sample', 400]]);
  status.backup.archiveUsage = { bytes: 256, measuredAt: stamp };
  status.backup.catalog = catalog([['Q-Demo', 'QDemo_J22', 'Another sample', 2], ['Others', 'Archive-metadata', '', 8]]);
  status.uploads = [
    { ...uploads[0], totalBytes: 16384, rateBytesPerSecond: 1024, etaSeconds: 8 },
    uploads[1],
  ];
  atomicWrite(path.join(root, 'content/_file-archive.md'), '# File Archive monitoring snapshot\n\n```json\n'
    + JSON.stringify(status) + '\n```\n');
  assert.deepEqual(await (await request('status')).json(), { authority: false, reading: status });
  assert.equal((await request('refresh', {})).status, 409);
  assert.equal((await request('snapshot', record(), 'collector')).status, 403);
  assert.equal(fs.existsSync(path.join(root, '.state/file-archive-monitor/refresh')), false);
});

test('combined archive keeps notebook colors, real directory names, and comparison-only projects', () => {
  const projects = [
    { slug: 'demo', title: 'DEMO', entryPrefix: 'Legacy', color: 'pink' },
    { slug: 'sample-project', title: 'Sample Project', entryPrefix: 'SampleProject', color: '#789abc' },
    { slug: 'other-lab', title: 'A Lab' },
  ];
  const primary = catalog([['Legacy', 'run', 'Example', 11], ['DEMO', 'run', 'Reach', 12],
    ['Unknown', 'run', 'Old', 3], ['SampleProject', 'J1', 'Tracking', 10]]);
  const backup = catalog([['SampleProject', 'J1', 'Tracking', 2], ['Others', 'run', 'Other', 1]]);
  const rows = archiveProjectRows(primary, backup, { covered: ['Legacy/a'], changed: ['Other-lab/b'], removed: ['Unknown/c'] }, projects);
  assert.deepEqual(rows.map(r => r.project?.title), ['A Lab', 'DEMO', 'Sample Project', undefined]);
  assert.equal(rows[0].experiments.length, 0);
  assert.equal(rows[1].project.color, 'pink');
  assert.deepEqual(rows[1].experiments.map(r => r.folder), ['DEMO', 'Legacy']);
  assert.deepEqual(rows[1].artifacts.covered, ['Legacy/a']);
  assert.equal(rows[2].project.color, '#789abc');
  assert.equal(rows[2].experiments[0].backup, 2);
  assert.equal(rows[2].artifacts, null);
  assert.equal(rows[3].experiments.length, 2);
  assert.deepEqual(filterArchiveRows(rows, 'sample project tracking')[0].experiments.map(e => e.folder), ['SampleProject']);
  assert.equal(filterArchiveRows(rows, 'demo EXAMPLE')[0].experiments[0].folder, 'Legacy');
  assert.equal(filterArchiveRows(rows, 'nothing').length, 0);
  assert.equal(archiveProjectRows(null, null, null, projects).length, 0);
});
