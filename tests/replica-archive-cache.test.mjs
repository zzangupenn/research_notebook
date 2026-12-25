import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Replica } from '../app/server/replica.mjs';
import { atomicWrite, digest } from '../app/server/storage.mjs';

const prefix = 'content/_experiment-archive/project/run/';
function archive(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cache-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nodeId = randomUUID();
  const file = name => path.join(root, prefix, name);
  const open = (id = nodeId) => new Replica({ root, config: { nodeId: id } });
  const write = (name, data) => atomicWrite(file(name), data);
  write('report.md', 'report');
  write('clip.mp4', 'video');
  const initial = open();
  const first = initial.capture().heads;
  const reads = [];
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (filename, ...args) {
    if (String(filename).startsWith(file(''))) reads.push(path.basename(filename));
    return original.call(this, filename, ...args);
  });
  return { open, file, write, first, reads, cache: initial.archiveCachePath };
}

test('restarting skips unchanged archive contents and does not rewrite or replicate the local cache', async t => {
  const { open, first, cache, reads } = archive(t);
  const before = fs.statSync(cache);
  assert.equal(before.mode & 0o777, 0o600);
  const next = open();
  await next.prepareArchive();
  assert.deepEqual(next.capture().heads, first);
  assert.deepEqual(reads, []);
  assert.equal(fs.statSync(cache).ino, before.ino);
  assert.deepEqual(Object.keys(first).sort(), [prefix + 'clip.mp4', prefix + 'report.md']);
});

test('restart rehashes only additions and replacements and records deletions', t => {
  const { open, file, write, reads, first } = archive(t);
  write('report.md', 'edited');
  write('new.png', 'new');
  const next = open();
  const { heads } = next.capture();
  assert.deepEqual(reads.sort(), ['new.png', 'report.md']);
  assert.equal(heads[prefix+'clip.mp4'], first[prefix+'clip.mp4']);
  assert.equal(next.bytes(heads[prefix+'report.md']).toString(), 'edited');
  reads.length = 0;
  fs.unlinkSync(file('clip.mp4'));
  const third = open();
  assert.equal(third.bytes(third.capture().heads[prefix+'clip.mp4']), null);
  assert.equal(third.archivedBlobs.has(prefix+'clip.mp4'), false);
  assert.deepEqual(reads, []);
  const last = open();
  last.loadArchiveCache();
  assert.equal(last.archivedBlobs.has(prefix+'clip.mp4'), false);
});

test('same-size edits with a restored modification time invalidate cached content', t => {
  const { open, file, reads } = archive(t);
  const name = file('report.md');
  const old = fs.statSync(name);
  fs.writeFileSync(name, 'edited');
  fs.utimesSync(name, old.atime, old.mtime);
  const r = open();
  assert.equal(r.bytes(r.capture().heads[prefix+'report.md']).toString(), 'edited');
  assert.deepEqual(reads, ['report.md']);
});

test('a missing backup object is restored even when metadata still matches', t => {
  const { open, reads, first } = archive(t);
  const r = open();
  fs.unlinkSync(r.blobFile(digest('video')));
  assert.deepEqual(r.capture().heads, first);
  assert.deepEqual(reads, ['clip.mp4']);
  assert.equal(r.blob(digest('video')).toString(), 'video');
});

test('malformed and foreign caches are discarded without changing revisions', t => {
  const { open, reads, first, cache } = archive(t);
  const data = fs.readFileSync(cache, 'utf8');
  for (const invalid of ['incomplete', data.replace(digest('video'), digest('other'))]) {
    fs.writeFileSync(cache, invalid);
    assert.deepEqual(open().capture().heads, first);
    assert.deepEqual(reads.splice(0).sort(), ['clip.mp4', 'report.md']);
  }
  assert.deepEqual(open(randomUUID()).capture().heads, first);
  assert.deepEqual(reads.sort(), ['clip.mp4', 'report.md']);
});

test('archive modified during its read cannot poison the cache', t => {
  const { open, write, first } = archive(t);
  write('report.md', 'change');
  const r = open(), put = r.putBlob.bind(r);
  r.putBlob = bytes => {
    if (bytes.toString() === 'change') write('report.md', 'newest');
    return put(bytes);
  };
  assert.throws(() => r.capture(), /changed while it was being read/);
  const next = open();
  assert.deepEqual(next.heads, first);
  assert.equal(next.bytes(next.capture().heads[prefix+'report.md']).toString(), 'newest');
});
