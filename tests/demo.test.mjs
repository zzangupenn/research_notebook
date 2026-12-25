import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { seed } from '../demo/seed.mjs';
import { startDemo } from '../demo/start.mjs';

test('demo generator refuses to seed an existing notebook', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'existing.md');
  fs.writeFileSync(marker, 'Keep this file');
  assert.throws(() => seed(dir), /empty temporary directory/);
  assert.deepEqual(fs.readdirSync(dir), ['existing.md']);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'Keep this file');
});

test('the demo serves a linked survey and a signed review on a separate draft', async (t) => {
  const demo = await startDemo();
  t.after(() => demo.close());
  assert.equal(new URL(demo.base).hostname, '127.0.0.1');
  const key = new URL(demo.login).hash.slice('#key='.length);
  async function read(route) {
    const res = await fetch(demo.base + '/api/' + route, {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
    });
    assert.equal(res.status, 200, route);
    return res.json();
  }

  const graph = await read('experiment-journal/deep-space/orbit');
  assert.equal(graph.length, 264);
  const ids = new Set(graph.map((row) => row.id));
  assert.equal(ids.size, graph.length);
  assert.ok(graph.every((row) => row.readable && row.links.every((id) => ids.has(id))));
  assert.ok(graph.reduce((sum, row) => sum + row.links.length, 0) > 1000);
  assert.equal(graph.find((row) => row.id === demo.report).journalId, 'Space_J264');

  const main = await read('notes/' + demo.note);
  const review = await read('notes/' + demo.note + '/review');
  assert.equal(review.turn.status, 'complete');
  assert.equal(review.messages.length, 6);
  assert.equal(review.entry.isReviewCopy, true);
  assert.match(review.entry.raw, /uniformly bright star/);
  assert.doesNotMatch(main.raw, /uniformly bright star/);
  assert.equal((await read('file-archive/status')).reading.backup.latest.verified, 62);
  assert.ok(
    (await read('resources')).hosts.some((host) => host.sample?.cpu.model === 'Simulated compute node'),
  );
});
