import test from 'node:test';
import assert from 'node:assert/strict';
import markdown from '../app/server/markdown.mjs';

test('front matter never executes JavaScript, including during serialization', () => {
  const marker = '__notebook_parser_audit_marker';
  try {
    for (const language of ['js', 'javascript']) {
      const raw = `---${language}\n(() => { globalThis.${marker} = true; return { title: 'Fixture' }; })()\n---\nBody.\n`;
      assert.throws(() => markdown(raw), /front matter|not supported/i);
      assert.equal(globalThis[marker], undefined);
      assert.throws(() => markdown.stringify(raw, { title: 'Safe title' }), /front matter|not supported/i);
      assert.equal(globalThis[marker], undefined);
    }
  } finally { delete globalThis[marker]; }
});

test('YAML and JSON front matter retain ordinary metadata and independent objects', () => {
  const raw = '---\ntitle: Fixture\ncustom:\n  field: preserved\n---\nBody.\n';
  const parsed = markdown(raw); parsed.data.custom.field = 'Changed in memory';
  assert.equal(markdown(raw).data.custom.field, 'preserved');
  assert.equal(markdown('---json\n{"title":"JSON fixture"}\n---\nBody.\n').data.title, 'JSON fixture');
  const saved = markdown.stringify(parsed.content, { title: 'Round trip', date: '2026-10-18', custom: { field: 'preserved' } });
  assert.equal(markdown(saved).data.date, '2026-10-18');
  assert.equal(markdown(saved).data.custom.field, 'preserved');
});
