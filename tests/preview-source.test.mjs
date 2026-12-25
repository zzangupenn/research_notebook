import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EditorState } from '@codemirror/state';
import { startNotebook } from '../app/server/index.mjs';
import { markdownSource } from '../app/server/preview-source.mjs';
import { sourcePosition, sourceJumpHighlight, sourceJumpMarker, jumpToSource, previewClickPosition } from '../app/client/preview-source.mjs';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-source-map-'));
  const instance = await startNotebook({ root, port: 0 });
  t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const key = fs.readFileSync(path.join(root, '.state/local-login.key'), 'utf8').trim();
  const request = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${instance.port}/api${route}`, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.ok, true); return response.json();
  };
  return { request };
}

const ranges = html => [...html.matchAll(/<([\w-]+)\b[^>]*data-source-from="(\d+)"[^>]*data-source-to="(\d+)"[^>]*>/g)].map(match => ({ tag: match[1], from: Number(match[2]), to: Number(match[3]) }));

test('rendered source ranges retain full-file offsets through metadata, hidden titles, CRLF, Unicode, and repeated paragraphs', async t => {
  const f = await fixture(t);
  const note = await f.request('/notes', { title: 'Source fixture', type: 'idea', body: '# Source fixture\n\n😀 First paragraph with **bold target**.\n\nRepeated target.\n\nRepeated target.\n' });
  for (const raw of [note.raw, note.raw.replace(/\n/g, '\r\n')]) {
    const rendered = await f.request(`/notes/${note.id}/render`, { raw });
    const paragraphs = ranges(rendered.html).filter(range => range.tag === 'p');
    assert.equal(paragraphs.length, 3);
    assert.equal(raw.slice(paragraphs[0].from, paragraphs[0].to).trim(), '😀 First paragraph with **bold target**.');
    assert.equal(raw.slice(paragraphs[2].from, paragraphs[2].to).trim(), 'Repeated target.');
    assert.ok(paragraphs[2].from > paragraphs[1].from);
    const position = sourcePosition(raw, paragraphs[2].from, paragraphs[2].to, 'Repeated target.', 12);
    assert.equal(position, raw.lastIndexOf('Repeated target.') + 12);
    assert.doesNotMatch(rendered.html, /<h1/);
    assert.equal(raw.slice(markdownSource(raw).from), markdownSource(raw).body);
  }
});

test('code, nested lists, table cells and KaTeX carry sanitized source locations without exposing executable HTML', async t => {
  const f = await fixture(t);
  const note = await f.request('/notes', { title: 'Mapped structures', body: '# Mapped structures\n\n- First item\n  - Nested target\n\n| One | Two |\n| --- | --- |\n| same | same |\n\n```js\nconst target = 42;\n```\n\nFormula $z_t = f(x_t)$ and again $z_t = f(x_t)$.\n\n$$\nx_{t+1} = A x_t\n$$\n\n<script>alert(1)</script>\n' });
  const rendered = note.html, mapped = ranges(rendered);
  assert.ok(mapped.some(range => range.tag === 'li' && note.raw.slice(range.from, range.to).includes('Nested target')));
  const cells = mapped.filter(range => range.tag === 'td');
  assert.equal(cells.length, 2); assert.equal(note.raw.slice(cells[0].from, cells[0].to), 'same');
  assert.equal(note.raw.slice(cells[1].from, cells[1].to), 'same'); assert.ok(cells[1].from > cells[0].from);
  assert.ok(mapped.some(range => range.tag === 'pre' && note.raw.slice(range.from, range.to).includes('const target = 42;')));
  const equations = mapped.filter(range => range.tag === 'eq');
  assert.equal(equations.length, 2);
  for (const range of equations) assert.equal(note.raw.slice(range.from, range.to), 'z_t = f(x_t)');
  assert.ok(equations[1].from > equations[0].from);
  assert.ok(mapped.some(range => range.tag === 'section' && note.raw.slice(range.from, range.to).includes('x_{t+1}')));
  assert.match(rendered, /class="katex"/); assert.doesNotMatch(rendered, /<script|onclick=/);
});

test('clicked word resolution stays inside its mapped block, tolerates formatting and rejects invalid ranges', () => {
  const source = 'First target.\n\nA **bold target** and another target.\n';
  const from = source.indexOf('A **'), to = source.length, visible = 'A bold target and another target.';
  const offset = visible.lastIndexOf('target') + 3;
  assert.equal(sourcePosition(source, from, to, visible, offset), source.lastIndexOf('target') + 3);
  assert.equal(sourcePosition(source, from, to, visible, visible.indexOf('bold') + 2), source.indexOf('bold') + 2);
  assert.equal(sourcePosition(source, -1, to, visible, 1), null);
  assert.equal(sourcePosition(source, from, to + 1, visible, 1), null);
});

test('jumping selects and highlights the source line without editing text or granting write access', () => {
  let state = EditorState.create({ doc: 'Metadata\n\nSource target.\n', extensions: [sourceJumpHighlight, EditorState.readOnly.of(true)] });
  const original = state.doc.toString(), position = original.indexOf('target'); let focused = false;
  jumpToSource({ get state() { return state; }, dispatch: spec => { state = state.update(spec).state; }, focus: () => { focused = true; } }, position);
  assert.equal(state.selection.main.head, position); assert.equal(focused, true);
  assert.equal(state.doc.toString(), original); assert.equal(state.facet(EditorState.readOnly), true);
  assert.equal(state.field(sourceJumpHighlight).size, 1);
  state = state.update({ effects: sourceJumpMarker.of(null) }).state;
  assert.equal(state.field(sourceJumpHighlight).size, 0);
});

test('video controls, repeat labels and keyboard events never navigate to the Markdown source', () => {
  const original = globalThis.Element;
  try {
    globalThis.Element = class {
      constructor(selector = 'video') { this.selector = selector; }
      closest(selector) { return selector.split(',').includes(this.selector) ? this : null; }
    };
    for (const selector of ['video', '.notebook-video', 'input']) for (const type of ['click', 'keydown']) assert.equal(previewClickPosition({ type, target: new Element(selector) }, {}, 'source'), null);
  } finally {
    if (original === undefined) delete globalThis.Element; else globalThis.Element = original;
  }
});
