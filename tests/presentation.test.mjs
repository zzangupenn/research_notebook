import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPresentation } from '../app/client/presentation.mjs';

function fixture({ native = true, inert = false, connected = true } = {}) {
  const media = () => ({ pauses: 0, pause() { this.pauses++; } });
  const backgroundVideo = media(), presentedVideo = media();
  const previous = { isConnected: connected, calls: [], focus(options) { this.calls.push(options); } };
  const shell = { inert, querySelectorAll: () => [backgroundVideo] };
  const doc = { activeElement: previous, body: { style: { overflow: 'auto' } }, querySelector: () => shell };
  const listeners = new Map();
  const dialog = {
    ownerDocument: doc, open: false, focused: false,
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
    querySelectorAll: () => [presentedVideo],
    setAttribute(name) { if (name === 'open') this.open = true; },
    removeAttribute(name) { if (name === 'open') this.open = false; },
    focus(options) { this.focused = true; this.focusOptions = options; },
    fire(type, extra = {}) {
      const event = { ...extra, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      listeners.get(type)?.(event); return event;
    },
  };
  if (native) {
    dialog.showModal = function () { this.open = true; };
    dialog.close = function () { this.open = false; this.fire('close'); };
  }
  return { dialog, doc, shell, previous, backgroundVideo, presentedVideo, listeners };
}

test('presentation isolates background focus, scroll and media, then restores the entry on exit', () => {
  const f = fixture(); let exits = 0;
  const cleanup = mountPresentation(f.dialog, () => exits++);
  assert.equal(f.dialog.open, true); assert.equal(f.dialog.focused, true); assert.equal(f.shell.inert, true);
  assert.equal(f.doc.body.style.overflow, 'hidden'); assert.equal(f.backgroundVideo.pauses, 1);
  const escape = f.dialog.fire('keydown', { key: 'Escape' });
  assert.equal(escape.prevented, true); assert.equal(escape.stopped, true); assert.equal(exits, 1);
  f.dialog.fire('cancel'); f.dialog.fire('keydown', { key: 'Escape' }); assert.equal(exits, 1);
  cleanup();
  assert.equal(f.dialog.open, false); assert.equal(f.shell.inert, false); assert.equal(f.doc.body.style.overflow, 'auto');
  assert.equal(f.presentedVideo.pauses, 1); assert.deepEqual(f.previous.calls, [{ preventScroll: true }]); assert.equal(f.listeners.size, 0);
});

test('presentation fallback and route cleanup preserve prior inert state and avoid focusing removed controls', () => {
  const f = fixture({ native: false, inert: true, connected: false });
  const cleanup = mountPresentation(f.dialog, () => {});
  assert.equal(f.dialog.open, true); cleanup();
  assert.equal(f.dialog.open, false); assert.equal(f.shell.inert, true); assert.equal(f.previous.calls.length, 0);
  assert.equal(f.doc.body.style.overflow, 'auto');
});

test('presentation consumes notebook shortcuts, reveals keyboard controls, and respects native close', () => {
  const f = fixture(); let exits = 0, activity = 0;
  const cleanup = mountPresentation(f.dialog, () => exits++, () => activity++);
  for (const key of ['n', 'k', 'Tab']) {
    const event = f.dialog.fire('keydown', { key, ctrlKey: key === 'k' });
    assert.equal(event.stopped, true); assert.equal(event.prevented, false);
  }
  assert.equal(activity, 1); assert.equal(exits, 0);
  f.dialog.close(); assert.equal(exits, 1); cleanup(); assert.equal(exits, 1);
});
