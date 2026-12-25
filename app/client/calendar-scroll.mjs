// Month positions are relative to the browser viewport; the page owns scrolling.
export function captureCalendarAnchor(root, inset = 72) {
  const month = [...root.querySelectorAll('[data-month-index]')].find(node => node.getBoundingClientRect().bottom > inset);
  return month ? { anchor: month.dataset.monthIndex, offset: month.getBoundingClientRect().top } : null;
}
export function restoreCalendarAnchor(root, action, view = window) {
  const month = root.querySelector(`[data-month-index="${action.anchor}"]`);
  if (!month) return;
  const delta = month.getBoundingClientRect().top - action.offset;
  if (delta) view.scrollBy({ top: delta, behavior: 'instant' });
}
export function reachCalendarTarget(root, action) {
  const node = root.querySelector(action.focus ? `[data-date="${action.focus}"]` : `[data-month-index="${action.month}"]`);
  if (!node) return;
  if (action.focus) node.focus({ preventScroll: true });
  node.scrollIntoView({ block: action.focus ? 'nearest' : 'start', behavior: 'instant' });
}

// Keep the conference list aligned with the current month as rows are added.
// This is a normal-flow margin, not a sticky or fixed panel.
export function conferenceMonthOffset(root, month) {
  const months = [...root.querySelectorAll('[data-month-index]')];
  if (!months.length) return 0;
  const index = Math.max(Number(months[0].dataset.monthIndex), Math.min(Number(months.at(-1).dataset.monthIndex), month));
  const target = months.find(node => Number(node.dataset.monthIndex) === index);
  return target ? Math.max(0, target.getBoundingClientRect().top - root.getBoundingClientRect().top) : 0;
}
