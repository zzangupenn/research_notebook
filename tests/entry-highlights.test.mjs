import test from 'node:test';
import assert from 'node:assert/strict';
import { locatePassage } from '../app/client/highlight-anchor.mjs';
test('highlight anchors follow insertions, distinguish repeated quotes and leave ambiguous or missing ones detached', () => {
  const mark = { quote: 'result', start: 6, before: 'First ', after: '.' };
  assert.equal(locatePassage('First result.', mark), 6);
  assert.equal(locatePassage('New result. First result.', mark), 18);
  assert.equal(locatePassage('Different text.', mark), -1);
  assert.equal(locatePassage('New result. New result.', mark), -1);
});
