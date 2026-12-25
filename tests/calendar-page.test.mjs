import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarRange, extendCalendarRange, calendarYears, monthKey, parseMonth, shiftCalendarDate, MIN_CALENDAR_MONTH, MAX_CALENDAR_MONTH, MAX_RENDERED_MONTHS } from '../app/client/activity-calendar.mjs';
import { notebookRoute } from '../app/client/notebook-route.mjs';

test('continuous month windows grow in both directions across year boundaries with bounded rendering', () => {
  const center = parseMonth('2026-10'); let range = calendarRange(center);
  assert.equal(monthKey(range.start), '2026-07'); assert.equal(monthKey(range.end), '2027-06');
  for (let index = 0; index < 90; index++) {
    const previous = range; range = extendCalendarRange(range, -1);
    assert.ok(range.start <= previous.start); assert.ok(range.end - range.start + 1 <= MAX_RENDERED_MONTHS); assert.ok(range.start >= MIN_CALENDAR_MONTH);
  }
  assert.equal(range.start, MIN_CALENDAR_MONTH);
  for (let index = 0; index < 500; index++) {
    range = extendCalendarRange(range, 1);
    assert.ok(range.end - range.start + 1 <= MAX_RENDERED_MONTHS); assert.ok(range.end <= MAX_CALENDAR_MONTH);
  }
  assert.equal(range.end, MAX_CALENDAR_MONTH);
  assert.deepEqual(extendCalendarRange(range, 1), range);
  assert.equal(calendarRange(MAX_CALENDAR_MONTH).end, MAX_CALENDAR_MONTH);
  assert.equal(calendarRange(MIN_CALENDAR_MONTH).start, MIN_CALENDAR_MONTH);
});

test('month requests include every represented year once, and month input rejects invalid/out-of-range values', () => {
  const range = { start: parseMonth('2025-12'), end: parseMonth('2028-01') };
  assert.deepEqual(calendarYears(range), [2025, 2026, 2027, 2028]);
  for (const value of ['2026-00', '2026-13', '2026-1', '1999-12', '2201-01', '', 'invalid']) assert.equal(parseMonth(value), null);
  for (const value of ['2000-01', '2026-12', '2200-12']) assert.equal(monthKey(parseMonth(value)), value);
});

test('calendar keyboard dates cross months, leap days, DST and years within the API date range', () => {
  assert.equal(shiftCalendarDate('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftCalendarDate('2028-02-28', 1), '2028-02-29');
  assert.equal(shiftCalendarDate('2028-03-01', -1), '2028-02-29');
  assert.equal(shiftCalendarDate('2026-10-31', 7), '2026-11-07');
  assert.equal(shiftCalendarDate('2000-01-01', -1), null);
  assert.equal(shiftCalendarDate('2200-12-31', 1), null);
});

test('Calendar opens directly and retains existing hash and phone quick-add navigation', () => {
  assert.equal(notebookRoute({ pathname: '/calendar', search: '', hash: '' }), '/calendar');
  assert.equal(notebookRoute({ pathname: '/calendar/', search: '', hash: '' }), '/calendar');
  assert.equal(notebookRoute({ pathname: '/calendar', search: '', hash: '#/todos' }), '/todos');
  assert.equal(notebookRoute({ pathname: '/', search: '', hash: '#/calendar' }), '/calendar');
  assert.equal(notebookRoute({ pathname: '/todos/new', search: '?project=general', hash: '' }), '/todos/new?project=general');
});


test('page scrolling preserves the visible month when earlier months are inserted or old rows leave the window', async () => {
  const { captureCalendarAnchor, restoreCalendarAnchor } = await import('../app/client/calendar-scroll.mjs');
  let shift = 0, pageDelta = 0;
  const nodes = [
    { dataset: { monthIndex: '24321' }, getBoundingClientRect: () => ({ top: -280 + shift, bottom: 26 + shift }) },
    { dataset: { monthIndex: '24322' }, getBoundingClientRect: () => ({ top: 90 + shift, bottom: 396 + shift }) },
  ];
  const root = { querySelectorAll: () => nodes, querySelector: selector => selector.includes('24322') ? nodes[1] : null };
  Object.defineProperty(root, 'scrollTop', { set() { throw new Error('The month module must not own scrolling.'); } });
  const anchor = captureCalendarAnchor(root); assert.deepEqual(anchor, { anchor: '24322', offset: 90 });
  const view = { scrollBy({ top, behavior }) { assert.equal(behavior, 'instant'); pageDelta += top; shift -= top; } };
  shift = 640; restoreCalendarAnchor(root, anchor, view);
  assert.equal(pageDelta, 640); assert.equal(nodes[1].getBoundingClientRect().top, 90);
  shift = -320; restoreCalendarAnchor(root, anchor, view);
  assert.equal(pageDelta, 320); assert.equal(nodes[1].getBoundingClientRect().top, 90);
  const previous = pageDelta; restoreCalendarAnchor(root, anchor, view); assert.equal(pageDelta, previous);
  assert.equal(captureCalendarAnchor({ querySelectorAll: () => [] }), null);
});

test('month jumps and keyboard movement reach page targets without resetting a nested scroll area', async () => {
  const { reachCalendarTarget } = await import('../app/client/calendar-scroll.mjs');
  const calls = [], node = { focus: options => calls.push(['focus', options]), scrollIntoView: options => calls.push(['scroll', options]) };
  const root = { querySelector(selector) { calls.push(['selector', selector]); return node; } };
  reachCalendarTarget(root, { month: 24322 });
  assert.deepEqual(calls, [['selector', '[data-month-index="24322"]'], ['scroll', { block: 'start', behavior: 'instant' }]]);
  calls.length = 0; reachCalendarTarget(root, { focus: '2026-11-30' });
  assert.deepEqual(calls, [['selector', '[data-date="2026-11-30"]'], ['focus', { preventScroll: true }], ['scroll', { block: 'nearest', behavior: 'instant' }]]);
  assert.doesNotThrow(() => reachCalendarTarget({ querySelector: () => null }, { month: 24322 }));
});


test('conference list aligns with the current month card below the load controls during loading and reflow', async () => {
  const { conferenceMonthOffset, captureCalendarAnchor } = await import('../app/client/calendar-scroll.mjs');
  let tops = [200, 520, 840, 1160];
  const nodes = tops.map((_, index) => ({ dataset: { monthIndex: String(24320 + index) }, getBoundingClientRect: () => ({ top: tops[index], bottom: tops[index] + 306 }) }));
  const root = { querySelectorAll: () => nodes, getBoundingClientRect: () => ({ top: tops[0] - 39 }) };
  assert.equal(conferenceMonthOffset(root, 24322), 679);
  tops = tops.map(top => top - 300); assert.equal(conferenceMonthOffset(root, 24322), 679);
  tops = [100, 100, 420, 420]; assert.equal(conferenceMonthOffset(root, 24322), 359);
  assert.equal(conferenceMonthOffset(root, 20000), 39);
  assert.equal(conferenceMonthOffset(root, 30000), 359);
  assert.equal(conferenceMonthOffset({ querySelectorAll: () => [] }, 24322), 0);
  // A wrapped sticky toolbar can cover a whole short row; skip that row as an anchor.
  tops = [-200, -200, 120, 120];
  assert.deepEqual(captureCalendarAnchor(root, 140), { anchor: '24322', offset: 120 });
});
