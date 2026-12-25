import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import * as Y from 'yjs';
import { yCollab } from 'y-codemirror.next';
import { editorHistoryKeymap } from '../app/client/editor-history.mjs';

function fixture(t, readOnly = false) {
  const doc = new Y.Doc(), text = doc.getText('markdown');
  const localOrigin = {}, remoteOrigin = {};
  text.insert(0, 'Saved baseline.');
  const undoManager = new Y.UndoManager(text, { trackedOrigins: new Set([localOrigin]) });
  const state = EditorState.create({ extensions: [yCollab(text, null, { undoManager }), EditorState.readOnly.of(readOnly)] });
  t.after(() => { undoManager.destroy(); doc.destroy(); });
  const append = (value, origin) => doc.transact(() => text.insert(text.length, value), origin);
  return { text, undoManager, local: value => append(value, localOrigin), remote: value => append(value, remoteOrigin), run: key => editorHistoryKeymap.find(binding => binding.key === key).run({ state, dispatch() {} }) };
}

test('editor undo and both redo shortcuts change only local typing, preserving concurrent remote edits', t => {
  const f = fixture(t);
  f.local(' My typing.'); f.undoManager.stopCapturing(); f.remote(' Agent edit.');
  assert.equal(f.run('Mod-z'), true);
  assert.equal(f.text.toString(), 'Saved baseline. Agent edit.');
  f.run('Mod-Shift-z');
  assert.equal(f.text.toString(), 'Saved baseline. My typing. Agent edit.');
  f.run('Mod-z'); f.run('Mod-y');
  assert.equal(f.text.toString(), 'Saved baseline. My typing. Agent edit.');
});

test('undo never removes the initial saved document or edits from other clients', t => {
  const f = fixture(t); f.remote(' Someone else typed this.');
  assert.equal(f.run('Mod-z'), true);
  assert.equal(f.text.toString(), 'Saved baseline. Someone else typed this.');
  assert.equal(f.undoManager.undoStack.length, 0);
});

test('locked or read-only editors consume history shortcuts without changing the shared document', t => {
  const f = fixture(t, true); f.local(' Pending local edit.');
  for (const binding of editorHistoryKeymap) { assert.equal(binding.preventDefault, true); assert.equal(f.run(binding.key), true); }
  assert.equal(f.text.toString(), 'Saved baseline. Pending local edit.');
  assert.equal(f.undoManager.undoStack.length, 1);
});
