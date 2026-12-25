import test from 'node:test';
import assert from 'node:assert/strict';
import { entryCategories, entryCategoryId, entryCategoryTotals } from '../app/entry-categories.mjs';
import { NotebookStore } from '../app/server/storage.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('category counts use the requested order and include legacy journals once under Thoughts', () => {
  assert.deepEqual(entryCategories.map(category => category.label), ['Brainstorms', 'Experiments', 'Papers', 'Thoughts']);
  const entries = ['paper', 'journal', 'idea', 'note', 'paper', 'experiment', 'overview', 'todo'].map(type => ({ type }));
  assert.deepEqual(entryCategoryTotals(entries).map(category => category.count), [1, 1, 2, 2]);
  assert.deepEqual(entryCategoryTotals([]).map(category => category.count), [0, 0, 0, 0]);
  assert.equal(entries[1].type, 'journal');
});

test('Thoughts filtering includes both historical Progress and general notes without including project overviews', () => {
  const entries = ['journal', 'paper', 'note', 'overview'].map(type => ({ type }));
  assert.deepEqual(entries.filter(entry => entryCategoryId(entry.type) === 'note').map(entry => entry.type), ['journal', 'note']);
  assert.equal(entryCategoryId('idea'), 'idea');
  assert.equal(entryCategoryId('overview'), null);
  assert.equal(entryCategoryId('unknown'), null);
});

test('new default entries are Thoughts while existing Markdown types remain intact', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-categories-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new NotebookStore(root);
  const thought = store.create({ title: 'A thought' });
  assert.equal(thought.type, 'note');
  assert.match(thought.relativePath, /\/notes\//);
  const legacy = store.create({ title: 'Earlier progress', type: 'journal', body: 'Keep this content.' });
  assert.equal(legacy.type, 'journal'); assert.match(legacy.raw, /Keep this content/);
  assert.equal(entryCategoryTotals([thought, legacy]).find(category => category.id === 'note').count, 2);
});
