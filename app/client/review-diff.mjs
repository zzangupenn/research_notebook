// Keep large replacements bounded. Matching lines at either end still provide context.
export function reviewLineDiff(original, edited) {
  return reviewSequenceDiff(original.split('\n'), edited.split('\n'));
}

function previewBlocks(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  // The renderer includes editor offsets. Moving a block does not change its content.
  for (const node of template.content.querySelectorAll('[data-source-from]')) {
    node.removeAttribute('data-source-from');
    node.removeAttribute('data-source-to');
    node.removeAttribute('data-source-kind');
  }
  return Array.from(template.content.children, node => node.outerHTML);
}

export function reviewPreviewDiff(original, edited) {
  return reviewSequenceDiff(previewBlocks(original), previewBlocks(edited));
}

function reviewSequenceDiff(before, after) {
  let start = 0, end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const left = before.slice(start, before.length - end), right = after.slice(start, after.length - end);
  const lines = before.slice(0, start).map(text => ({ kind: 'same', text }));
  const append = (values, kind) => { for (const text of values) lines.push({ kind, text }); };
  const columns = right.length + 1;
  if (left.length && right.length && (left.length + 1) * columns <= 2000000) {
    const lengths = new Uint32Array((left.length + 1) * columns);
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        const at = i * columns + j;
        lengths[at] = left[i] === right[j] ? 1 + lengths[at + columns + 1] : Math.max(lengths[at + columns], lengths[at + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < left.length && j < right.length) {
      const at = i * columns + j;
      if (left[i] === right[j]) {
        lines.push({ kind: 'same', text: left[i++] });
        j++;
      } else if (lengths[at + columns] >= lengths[at + 1]) lines.push({ kind: 'removed', text: left[i++] });
      else lines.push({ kind: 'added', text: right[j++] });
    }
    append(left.slice(i), 'removed');
    append(right.slice(j), 'added');
  } else {
    append(left, 'removed');
    append(right, 'added');
  }
  append(before.slice(before.length - end), 'same');
  return lines;
}
