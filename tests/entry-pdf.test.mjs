import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { entryPdfHTML, createPdfExporter, pdfBrowserPath } from '../app/server/entry-pdf.mjs';

async function fixture(t, pdfExport) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-entry-pdf-'));
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: { 'reader@test': { role: 'reader', projects: ['general'] } } }));
  const instance = await startNotebook({ root, port: 0, pdfExport });
  t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (route, body, login = 'owner@test') => fetch(`http://127.0.0.1:${instance.port}${route}`, { method: body ? 'POST' : 'GET', headers: { 'Tailscale-User-Login': login, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { root, instance, request, create: async input => (await request('/api/notes', input)).json() };
}

test('PDF download uses rendered Markdown with math/colors and preserves the original entry', async t => {
  let received;
  const f = await fixture(t, async html => { received = html; return Buffer.from('%PDF-1.7\nfixture'); });
  const note = await f.create({ title: 'Export <&> / research', type: 'idea', body: 'A **rendered** entry. $\\textcolor{#ff6b6b}{\\text{Red result}}$\n\n$$x_{t+1}=Ax_t+Bu_t$$\n\n[Attached file](../attachments/result.pdf)\n\n<script>malicious()</script>' });
  const response = await f.request(`/api/notes/${note.id}/pdf`);
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /^application\/pdf/);
  assert.match(response.headers.get('content-disposition'), /^attachment; filename="[^/\\]+\.pdf"; filename\*=UTF-8''/);
  assert.equal(response.headers.get('x-notebook-revision'), note.hash);
  assert.match(received, /Export &lt;&amp;&gt; \/ research/); assert.match(received, /<strong>rendered<\/strong>/);
  assert.match(received, /class="katex"/); assert.match(received, /color:#ff6b6b/); assert.doesNotMatch(received, /<script/);
  assert.match(received, /data:font\/woff2;base64,/); assert.match(received, /Brainstorms/);
  assert.match(received, /href="http:\/\/127\.0\.0\.1:\d+\/api\/notes\/[^/]+\/file\?path=/);
  const after = await (await f.request(`/api/notes/${note.id}`)).json();
  assert.equal(after.raw, note.raw); assert.equal(after.hash, note.hash);
});

test('PDF export checks project, publication and current access before returning any bytes', async t => {
  let calls = 0, entered, finish;
  const f = await fixture(t, async () => { calls++; entered?.(); if (finish) await new Promise(resolve => { finish.resolve = resolve; }); return Buffer.from('%PDF-fixture'); });
  const draft = await f.create({ title: 'Private draft' });
  assert.equal((await f.request(`/api/notes/${draft.id}/pdf`, undefined, 'reader@test')).status, 404);
  assert.equal((await f.request(`/api/notes/${draft.id}/pdf`, undefined, 'unknown@test')).status, 401);
  assert.equal(calls, 0);
  const published = await f.create({ title: 'Published entry' });
  assert.equal((await f.request(`/api/notes/${published.id}/edit`, { expectedHash: published.hash, operation: 'metadata', metadata: { status: 'published' } })).status, 200);
  assert.equal((await f.request(`/api/notes/${published.id}/pdf`, undefined, 'reader@test')).status, 200);
  const project = await (await f.request('/api/projects', { title: 'Private project' })).json();
  const privateNote = await f.create({ title: 'Other project', project: project.slug });
  assert.equal((await f.request(`/api/notes/${privateNote.id}/pdf`, undefined, 'reader@test')).status, 403);
  const ready = new Promise(resolve => { entered = resolve; }); finish = {};
  const pending = f.request(`/api/notes/${published.id}/pdf`, undefined, 'reader@test'); await ready;
  atomicWrite(path.join(f.root, 'config/access.json'), JSON.stringify({ owner: 'owner@test', members: {} }));
  finish.resolve(); const response = await pending;
  assert.equal(response.status, 401); assert.doesNotMatch(response.headers.get('content-type'), /pdf/);
});

test('PDF embeds only validated local images and leaves external or inaccessible images as placeholders', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-images-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const image = path.join(root, 'pixel.png'); fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jv1sAAAAASUVORK5CYII=', 'base64'));
  const requested = [], note = { id: 'fixture', title: 'Images', project: 'general', type: 'note', html: '<img src="/api/notes/fixture/file?path=..%2Fattachments%2Fpixel.png" alt="Local"><img src="https://example.test/image.png"><img src="file:///etc/passwd"><img src="/api/notes/other/file?path=secret.png">' };
  const html = entryPdfHTML({ note, attachment: relative => { requested.push(relative); return image; } });
  assert.deepEqual(requested, ['../attachments/pixel.png']);
  assert.equal((html.match(/<img /g) || []).length, 1); assert.match(html, /src="data:image\/png;base64,/);
  assert.match(html, /Open linked image/); assert.doesNotMatch(html, /file:\/\/\/etc\/passwd|src="https:/);
});

test('PDF export retains video captions and protected links without embedding or fetching the video', async t => {
  let received;
  const f = await fixture(t, async html => { received = html; return Buffer.from('%PDF-video-links'); });
  const note = await f.create({ title: 'Video in export', body: '[Experiment recording](../attachments/experiment.mp4)\n' });
  const r = await f.request(`/api/notes/${note.id}/pdf`); assert.equal(r.status, 200);
  assert.match(received, /Video attachment/); assert.match(received, /Experiment recording/); assert.match(received, /Download video/);
  assert.match(received, /href="http:\/\/127\.0\.0\.1:\d+\/api\/notes\//); assert.doesNotMatch(received, /<video\b|data:video\//);
});

test('PDF renderer limits concurrent work and releases its slot after renderer failures', async () => {
  const pending = [];
  const render = createPdfExporter({ launch: () => new Promise((_resolve, reject) => pending.push(reject)) });
  const first = render('one'), second = render('two');
  await assert.rejects(render('three'), error => error.status === 503 && /Two PDF/.test(error.message));
  pending.shift()(new Error('fixture launch failure')); await assert.rejects(first, error => error.status === 503);
  const replacement = render('replacement'); assert.equal(pending.length, 2);
  for (const reject of pending) reject(new Error('fixture launch failure'));
  await Promise.all([assert.rejects(second), assert.rejects(replacement)]);
});

test('native PDF export creates searchable pages with pagination, equations and a blocked external request', { skip: !pdfBrowserPath() }, async t => {
  const f = await fixture(t);
  const body = '# PDF verification\n\n## Equations and color\n\nA searchable result and $\\textcolor{#ff6b6b}{\\text{Red result}}$.\n\n$$\\sum_{t=0}^{T-1} \\|x_t\\|^2 + \\|u_t\\|^2\\tag{42}$$\n\n| Method | Result |\n| --- | --- |\n| Bayesian model | Verified |\n\n```python\nresult = model.predict(state)\n```\n\n![Online diagram](https://127.0.0.1:9/should-never-be-fetched.png)\n\n' + Array.from({ length: 35 }, (_, i) => `### Section ${i + 1}\n\nThis research paragraph verifies readable pages, natural page breaks, and a searchable PDF export. It keeps the notebook entry unchanged.\n`).join('\n');
  const note = await f.create({ title: 'PDF verification', type: 'experiment', body });
  const response = await f.request(`/api/notes/${note.id}/pdf`);
  if (!response.ok) assert.fail(JSON.stringify(await response.json()));
  const pdf = path.join(f.root, 'verification.pdf'); fs.writeFileSync(pdf, Buffer.from(await response.arrayBuffer()));
  assert.match(fs.readFileSync(pdf).subarray(0, 8).toString(), /^%PDF-/);
  const poppler = name => ['/usr/bin/', '/opt/homebrew/bin/'].map(prefix => prefix + name).find(file => fs.existsSync(file)) || name;
  const info = execFileSync(poppler('pdfinfo'), [pdf], { encoding: 'utf8' }), text = execFileSync(poppler('pdftotext'), [pdf, '-'], { encoding: 'utf8' });
  const bounds = execFileSync(poppler('pdftotext'), ['-bbox', pdf, '-'], { encoding: 'utf8' });
  const tag = bounds.match(/<word xMin="([\d.]+)"[^>]*>\(42\)<\/word>/);
  assert.ok(tag && Number(tag[1]) > 500, 'Equation number must sit in the right margin without overlapping the formula.');
  assert.ok(Number(info.match(/Pages:\s+(\d+)/)?.[1]) >= 3); assert.match(text, /searchable result/); assert.match(text, /Section 35/); assert.match(text, /Red result/); assert.match(text, /Open linked image/); assert.doesNotMatch(text, /relativePath|Saved to Markdown/);
});
