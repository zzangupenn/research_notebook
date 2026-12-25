import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';

// Resolve a clicked word only within its parser-mapped block. Nearby words
// disambiguate repetitions while Markdown formatting and link URLs are skipped.
export function sourcePosition(source, from, to, renderedText = '', offset = 0) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > source.length) return null;
  const words = text => [...text.matchAll(/[\p{L}\p{N}_]+/gu)].map(match => ({ text: match[0], at: match.index }));
  const shown = words(renderedText), original = words(source.slice(from, to));
  if (!shown.length || !original.length) return from;
  offset = Math.max(0, Math.min(renderedText.length, offset));
  let selected = shown.findIndex(word => word.at <= offset && word.at + word.text.length >= offset);
  if (selected < 0) selected = shown.findIndex(word => word.at > offset);
  if (selected < 0) selected = shown.length - 1;
  const word = shown[selected];
  let best = null, bestScore = -Infinity;
  for (let i = 0; i < original.length; i++) {
    if (original[i].text !== word.text) continue;
    let score = 0;
    for (let distance = 1; distance <= 5; distance++) {
      if (shown[selected - distance] && shown[selected - distance].text === original[i - distance]?.text) score += 6 - distance;
      if (shown[selected + distance] && shown[selected + distance].text === original[i + distance]?.text) score += 6 - distance;
    }
    score -= Math.abs(original[i].at / Math.max(1, to - from) - word.at / Math.max(1, renderedText.length));
    if (score > bestScore) { bestScore = score; best = original[i]; }
  }
  return best ? from + best.at + Math.max(0, Math.min(best.text.length, offset - word.at)) : from;
}

export function previewClickPosition(event, root, source) {
  let target = event.target instanceof Element ? event.target : event.target?.parentElement;
  if (target?.closest('a,button,input,select,textarea,video,audio,summary,.notebook-video') || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button > 0 || event.detail > 1) return null;
  const selection = window.getSelection();
  if (event.type === 'click' && selection && !selection.isCollapsed) return null;
  if (event.type === 'keydown') {
    target = selection?.anchorNode && root.contains(selection.anchorNode) ? selection.anchorNode.parentElement : root;
  }
  let block = target?.closest('[data-source-from]');
  if (!block && event.type === 'keydown') block = [...root.querySelectorAll('[data-source-from]')].find(el => el.getBoundingClientRect().bottom > 0);
  if (!block || !root.contains(block)) return null;
  const from = Number(block.dataset.sourceFrom), to = Number(block.dataset.sourceTo);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > source.length) return null;
  if (block.dataset.sourceKind === 'literal') return from;
  let node, offset = 0;
  if (event.type === 'keydown' && selection?.anchorNode) { node = selection.anchorNode; offset = selection.anchorOffset; }
  else {
    const point = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (point) { node = point.offsetNode; offset = point.offset; }
    else {
      const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (range) { node = range.startContainer; offset = range.startOffset; }
    }
  }
  if (node && block.contains(node)) {
    const before = document.createRange(); before.selectNodeContents(block); before.setEnd(node, offset);
    offset = before.toString().length;
  } else offset = 0;
  return sourcePosition(source, from, to, block.textContent || '', offset);
}

export const sourceJumpMarker = StateEffect.define();
export const sourceJumpHighlight = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    value = value.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(sourceJumpMarker)) {
      value = effect.value === null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-source-jump' }).range(transaction.state.doc.lineAt(Math.min(effect.value, transaction.state.doc.length)).from)]);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});

export function jumpToSource(view, position) {
  const anchor = Math.max(0, Math.min(view.state.doc.length, position));
  view.dispatch({ selection: { anchor }, effects: [sourceJumpMarker.of(anchor), EditorView.scrollIntoView(anchor, { y: 'center' })] });
  view.focus();
}
