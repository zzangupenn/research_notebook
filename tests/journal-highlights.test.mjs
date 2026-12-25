import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { entryHighlights, parseHighlights } from '../app/server/highlights.mjs';
import { mergeFile } from '../app/server/replica-merge.mjs';

test('journal annotations survive publication and archival without changing source, revision, or comments', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-highlights-'));
  const owner = 'owner@fixture',
    reader = 'reader@fixture';
  atomicWrite(
    path.join(root, 'config/access.json'),
    JSON.stringify({ owner, members: { [reader]: { role: 'reader', projects: ['general'] } } }),
  );
  const site = await startNotebook({ root, port: 0, journalNow: () => new Date('2026-11-21T15:00:00Z') });
  t.after(async () => {
    await site.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function request(route, body, status = 200, user = owner) {
    const res = await fetch('http://127.0.0.1:' + site.port + '/api/experiment-journal/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': user },
      body: body && JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, result.error);
    return result;
  }
  const title = 'Journal highlight fixture';
  const { runId, reportPath } = await request('reserve', {
    title,
    project: 'general',
    requestId: randomUUID(),
  });
  const run = { title, runId };
  await request('status', {
    ...run,
    status: 'running',
    eventAt: '2026-11-21T15:00:01Z',
    requestId: randomUUID(),
  });
  const publish = (n) =>
    request('publish', {
      ...run,
      markdown: '# ' + title + '\n\nComplete/total: ' + n + '/2\n\nImportant measurement.',
    });
  await publish(1);
  const route = 'general/' + runId + '/highlights';
  const input = {
    action: 'add',
    quote: 'Important measurement.',
    color: 'blue',
    start: 0,
    before: '',
    after: '',
    expectedHash: (await request(route)).hash,
  };
  await request(route, undefined, 403, reader);
  await request(route, input, 403, reader);
  await request('general/' + randomUUID() + '/highlights', input, 404);
  const before = fs.readFileSync(path.join(root, reportPath), 'utf8');
  const saved = await request(route, input);
  assert.equal(saved.items[0].quote, input.quote);
  assert.equal(fs.readFileSync(path.join(root, reportPath), 'utf8'), before);
  await request(route, input, 409);
  assert.equal(entryHighlights(path.join(root, 'content'), runId).items.length, 0);
  const final = await publish(2);
  await request('status', {
    ...run,
    status: 'completed',
    eventAt: '2026-11-21T15:02:00Z',
    finalReportHash: final.liveReportHash,
    requestId: randomUUID(),
  });
  assert.deepEqual(await request(route), saved);
  const history = 'general/' + runId + '/history',
    details = 'general/' + runId + '/details';
  const versions = await request(history),
    metadata = await request(details);
  const green = await request(route, {
    key: saved.items[0].key,
    action: 'recolor',
    color: 'green',
    expectedHash: saved.hash,
  });
  assert.equal(green.items[0].color, 'green');
  const sidecar = 'content/_journal-highlights/' + runId + '.md';
  const local = fs.readFileSync(path.join(root, sidecar), 'utf8');
  await request(route, { key: saved.items[0].key, action: 'remove', expectedHash: green.hash });
  const remote = await request(route, {
    ...input,
    expectedHash: (await request(route)).hash,
    quote: 'Another result.',
  });
  const merged = mergeFile(sidecar, null, local, fs.readFileSync(path.join(root, sidecar), 'utf8'));
  assert.deepEqual(
    Object.keys(parseHighlights(runId, merged)).sort(),
    [green.items[0].key, remote.items[0].key].sort(),
  );
  assert.deepEqual(await request(history), versions);
  assert.deepEqual(await request(details), metadata);
});
