import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { attachmentMarkdown, attachmentAccept, videoAttachment } from '../app/attachments.mjs';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-video-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] } } }));
  const app = await startNotebook({ root, port: 0 }), base = `http://127.0.0.1:${app.port}`;
  const headers = { Authorization: 'Bearer ' + app.localKey };
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = async (route, body) => {
    const r = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { ...headers, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(r.ok, await r.clone().text()); return r.json();
  };
  const upload = async (id, name, bytes) => {
    const form = new FormData(); form.append('file', new Blob([bytes]), name);
    return fetch(`${base}/api/notes/${id}/attachments`, { method: 'POST', headers, body: form });
  };
  return { root, app, base, headers, request, upload };
}

test('only relative video attachment paths qualify and attachment labels remain literal Markdown', () => {
  assert.deepEqual(videoAttachment('../attachments/run.MP4'), { path: '../attachments/run.MP4', mime: 'video/mp4' });
  assert.deepEqual(videoAttachment('./attachments/a%20clip.webm'), { path: './attachments/a clip.webm', mime: 'video/webm' });
  for (const value of ['https://example.test/a.mp4', '//example.test/a.mp4', '/attachments/a.mp4', 'data:video/mp4;base64,abc', 'javascript:alert(1)', '../attachments/../secret.mp4', '../attachments/a.mp4?remote=1', '../attachments/a.mp4#t=2', '../attachments/a%ZZ.mp4', '../attachments/a%00.mp4', '../attachments/a.png']) assert.equal(videoAttachment(value), null, value);
  assert.match(attachmentAccept, /\.mp4,\.webm/);
  assert.equal(attachmentMarkdown({ name: 'run [1]*\n.mp4', path: '../attachments/run.mp4' }), '[run \\[1\\]\\* .mp4](../attachments/run.mp4)');
});

test('MP4 and WebM uploads stream with private access, byte ranges and browser media types', async t => {
  const f = await fixture(t), note = await f.request('/api/notes', { title: 'Video access', project: 'general', type: 'note' });
  for (const [name, mime] of [['clip.MP4', 'video/mp4'], ['clip.webm', 'video/webm']]) {
    const bytes = Buffer.from('A small video range fixture with exact bytes.');
    const response = await f.upload(note.id, name, bytes); assert.equal(response.status, 201);
    const uploaded = await response.json(); assert.equal(uploaded.isVideo, true); assert.equal(uploaded.isPdf, false);
    const url = `${f.base}/api/notes/${note.id}/file?path=${encodeURIComponent(uploaded.path)}`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { 'Tailscale-User-Login': 'reader@test', Range: 'bytes=0-4' } })).status, 404);
    const range = await fetch(url, { headers: { ...f.headers, Range: 'bytes=2-11' } });
    assert.equal(range.status, 206); assert.equal(range.headers.get('content-type'), mime);
    assert.equal(range.headers.get('accept-ranges'), 'bytes'); assert.equal(range.headers.get('content-range'), `bytes 2-11/${bytes.length}`);
    assert.match(range.headers.get('content-disposition'), /^inline;/); assert.equal(range.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(2, 12));
    const head = await fetch(url, { method: 'HEAD', headers: f.headers }); assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), bytes.length);
    const unsatisfied = await fetch(url, { headers: { ...f.headers, Range: 'bytes=9999-' } }); assert.equal(unsatisfied.status, 416);
  }
  const current = await f.request(`/api/notes/${note.id}`);
  await f.request(`/api/notes/${note.id}/edit`, { expectedHash: current.hash, operation: 'metadata', metadata: { status: 'published' } });
  const files = fs.readdirSync(path.join(f.root, 'content/projects/general/attachments'));
  const published = await fetch(`${f.base}/api/notes/${note.id}/file?path=${encodeURIComponent('../attachments/' + files[0])}`, { headers: { 'Tailscale-User-Login': 'reader@test', Range: 'bytes=0-4' } });
  assert.equal(published.status, 206);
  assert.equal((await f.upload(note.id, 'unsupported.html', Buffer.from('<script>bad</script>'))).status, 400);
});

test('standalone Markdown video links render accessible players without enabling HTML or remote media', async t => {
  const f = await fixture(t);
  const body = '# Playback\n\n[Run **one** & `two`](../attachments/a%20clip.mp4)\n\n[WebM](../attachments/clip.webm)\n\nInline [link](../attachments/inline.mp4) stays a link.\n\n[External](https://example.test/remote.mp4)\n\n`[Code](../attachments/code.mp4)`\n\n```md\n[Fenced](../attachments/fenced.mp4)\n```\n\n<video src="https://example.test/evil.mp4" autoplay onplay="alert(1)"></video>\n';
  const note = await f.request('/api/notes', { title: 'Playback', type: 'experiment', body });
  assert.equal((note.html.match(/<video\b/g) || []).length, 2);
  assert.match(note.html, /<video[^>]*\bcontrols\b/); assert.match(note.html, /<video[^>]*\bplaysinline\b/); assert.match(note.html, /preload="metadata"/);
  assert.match(note.html, /aria-label="Run one &amp; two"/);
  assert.match(note.html, /src="\/api\/notes\/[^/]+\/file\?path=\.\.%2Fattachments%2Fa%20clip.mp4"/);
  assert.match(note.html, /download="a clip.mp4"/); assert.match(note.html, /Download video/);
  assert.doesNotMatch(note.html, /<video[^>]+(?:autoplay|onplay)|src="https:\/\/example.test/);
  assert.match(note.html, /Inline <a /); assert.match(note.html, /&lt;video/);
  assert.ok(note.raw.includes('[Run **one** & `two`](../attachments/a%20clip.mp4)'));
  const source = note.html.match(/<p[^>]*data-source-from="(\d+)"[^>]*data-source-to="(\d+)"[^>]*><span class="notebook-video"/);
  assert.ok(source); assert.match(note.raw.slice(Number(source[1]), Number(source[2])), /Run \*\*one\*\*/);
  const list = await f.request('/api/notes'); assert.doesNotMatch(list.find(item => item.id === note.id).excerptHtml, /<video\b/);
});

test('a paper video attachment preserves the paper PDF and does not launch PDF source lookup', async t => {
  const f = await fixture(t), note = await f.request('/api/notes', { title: 'Paper demonstration', type: 'paper', metadata: { pdf_url: 'https://arxiv.org/pdf/1706.03762' } });
  const r = await f.upload(note.id, 'demo.mp4', Buffer.from('Video fixture')); assert.equal(r.status, 201);
  const current = await f.request(`/api/notes/${note.id}`); assert.equal(current.pdf_url, note.pdf_url); assert.equal(current.paperUrl, note.paperUrl); assert.equal(current.raw, note.raw);
});
