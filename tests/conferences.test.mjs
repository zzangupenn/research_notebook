import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from '../app/server/markdown.mjs';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { readConferences } from '../app/server/conferences.mjs';
import { validateConferences, conferenceEntries, conferenceYears } from '../app/conferences.mjs';

const stage = date => ({ label: 'Submission', status: 'published', date, time_label: date });
const seed = () => ({
  source_file: 'sample.pdf', source_checked: '2026-01-01', notes: [],
  entries: [
    [stage('2026-06-01')],
    [stage('2026-09-01'), { ...stage('2027-04-01'), status: 'dated' }],
    [{ label: 'Submission', status: 'estimated', time_label: 'Early 2027', month_start: '2027-01', month_end: '2027-03' }],
  ].map((milestones, i) => ({ id: 'event-' + i, title: 'Event ' + i, source_url: 'https://example.test/', milestones })),
});

test('new calendars contain no imported deadlines and support exact and estimated stages', () => {
  const blank = matter(fs.readFileSync(new URL('../app/server/conference-deadlines.md', import.meta.url), 'utf8'), {}).data;
  assert.deepEqual(validateConferences(blank).entries, []);
  const data = validateConferences(seed());
  assert.equal(data.entries.length, 3);
  assert.equal(data.entries[1].milestones.length, 2);
  assert.equal(data.entries[2].milestones[0].date, undefined);
});

test('conference validation refuses invented exact estimates, impossible dates, unsafe sources and duplicate identities', () => {
  for (const change of [
    d => { d.entries[2].milestones[0].date = '2027-01-31'; },
    d => { d.entries[0].milestones[0].date = '2026-02-30'; },
    d => { d.entries[2].milestones[0].month_start = '2027-13'; },
    d => { d.entries[2].milestones[0].month_end = '2026-12'; },
    d => { d.entries[0].source_url = 'javascript:alert(1)'; },
    d => { d.entries[0].source_url = 'http://example.test'; },
    d => { d.entries[0].id = d.entries[1].id; },
    d => { d.entries[0].milestones[0].status = 'certain'; },
  ]) { const data = seed(); change(data); assert.throws(() => validateConferences(data)); }
});

test('submission-year filtering preserves multi-stage events without changing the source', () => {
  const entries = seed().entries;
  assert.deepEqual(conferenceYears(entries), [2026, 2027]);
  assert.equal(conferenceEntries(entries).length, 3);
  assert.equal(conferenceEntries(entries, '2026').length, 2);
  assert.deepEqual(conferenceEntries(entries, '2027').map(e => e.id), ['event-2', 'event-1']);
  assert.deepEqual(conferenceEntries(entries, '2027')[1].milestones.map(m => m.date), ['2027-04-01']);
  assert.deepEqual(conferenceEntries(entries, '2028'), []);
  assert.equal(entries[1].milestones.length, 2);
});

test('conference endpoint is authenticated and read-only, and custom Markdown survives restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-conferences-test-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] } } }));
  let notebook = await startNotebook({ root, port: 0 });
  t.after(async () => { await notebook.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (login, method = 'GET') => fetch(`http://127.0.0.1:${notebook.port}/api/calendar/conferences`, { method, headers: login ? { 'Tailscale-User-Login': login } : {} });
  assert.equal((await request()).status, 401);
  const activity = fs.readFileSync(path.join(root, 'content/_activity.md'), 'utf8');
  for (const login of ['owner@test', 'reader@test']) {
    const response = await request(login); assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).entries.length, 0);
  }
  assert.equal((await request('owner@test', 'POST')).status, 404);
  assert.equal(fs.readFileSync(path.join(root, 'content/_activity.md'), 'utf8'), activity);
  const file = path.join(root, 'content/_conferences.md'), original = matter(fs.readFileSync(file, 'utf8'), {});
  original.data = seed();
  original.data.entries[0].milestones[0].date = '2026-11-14'; original.data.entries[0].milestones[0].time_label = 'Nov 14, 2026';
  const custom = matter.stringify(original.content, original.data); atomicWrite(file, custom, 0o644);
  await notebook.close(); notebook = await startNotebook({ root, port: 0 });
  assert.equal(fs.readFileSync(file, 'utf8'), custom);
  assert.equal((await (await request('owner@test')).json()).entries[0].milestones[0].date, '2026-11-14');
  atomicWrite(file, '---\nentries: broken\n---\n');
  assert.equal((await request('owner@test')).status, 422);
  assert.throws(() => readConferences(path.join(root, 'content')), error => error.status === 422);
});
