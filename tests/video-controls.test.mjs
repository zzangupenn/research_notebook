import test from 'node:test';
import assert from 'node:assert/strict';
import { mountVideoControls } from '../app/client/video-controls.mjs';

function fixture(loops = [false]) {
  const element = () => ({
    listeners: new Map(), children: [], attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(type, handler) { this.listeners.set(type, handler); },
    removeEventListener(type, handler) { if (this.listeners.get(type) === handler) this.listeners.delete(type); },
    append(...nodes) { this.children.push(...nodes); },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    change(checked) { this.checked = checked; this.listeners.get('change')?.(); },
  });
  const doc = { createElement: element, createTextNode: text => ({ text }) };
  const players = loops.map((loop, index) => {
    const video = { loop, src: `attachment-${index}.mp4`, getAttribute: () => `Clip ${index + 1}`, play() { assert.fail('Repeat must not start playback.'); } };
    const download = { href: video.src }, caption = {
      children: [download],
      querySelector(selector) { return selector === 'a' ? download : this.children.find(child => child.className === 'notebook-video-repeat'); },
      insertBefore(node, target) { node.parent = this; this.children.splice(this.children.indexOf(target), 0, node); },
    };
    const wrapper = { ownerDocument: doc, querySelector: selector => selector === 'video' ? video : caption };
    return { video, caption, wrapper, checkbox: () => caption.querySelector('.notebook-video-repeat')?.children[0] };
  });
  return { root: { querySelectorAll: () => players.map(player => player.wrapper) }, players };
}

test('Repeat toggles only its player without starting playback or modifying its attachment', () => {
  const f = fixture([false, true]), cleanup = mountVideoControls(f.root), [first, second] = f.players;
  assert.equal(first.checkbox().checked, false); assert.equal(second.checkbox().checked, true);
  assert.equal(first.checkbox().attrs['aria-label'], 'Repeat Clip 1');
  first.checkbox().change(true); assert.equal(first.video.loop, true); assert.equal(second.video.loop, true);
  second.checkbox().change(false); assert.equal(first.video.loop, true); assert.equal(second.video.loop, false);
  first.checkbox().change(false); assert.equal(first.video.loop, false);
  assert.equal(first.video.src, 'attachment-0.mp4'); assert.equal(second.caption.children.at(-1).href, 'attachment-1.mp4');
  cleanup();
});

test('video enhancement avoids duplicate controls and cleans up listeners while retaining mounted playback preferences', () => {
  const f = fixture(), cleanup = mountVideoControls(f.root), player = f.players[0];
  const checkbox = player.checkbox(); checkbox.change(true);
  const duplicateCleanup = mountVideoControls(f.root); assert.equal(player.caption.children.length, 2);
  duplicateCleanup(); assert.equal(player.checkbox(), checkbox);
  cleanup(); assert.equal(checkbox.listeners.size, 0); assert.equal(player.checkbox(), undefined);
  const remountCleanup = mountVideoControls(f.root); assert.equal(player.checkbox().checked, true);
  remountCleanup(); assert.equal(player.caption.children.length, 1);
  assert.doesNotThrow(() => mountVideoControls(null)());
});
