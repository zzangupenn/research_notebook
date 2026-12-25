import test from 'node:test';
import assert from 'node:assert/strict';
import { todoDeadlineStats } from '../app/todos.mjs';

test('open deadlines distinguish overdue from due today and future, averaging only overdue tasks', () => {
  const result = todoDeadlineStats([
    { deadline: '2026-10-15', completed: false },
    { deadline: '2026-10-18', completed: false },
    { deadline: '2026-10-19', completed: false },
    { deadline: '2026-11-01', completed: false },
  ], '2026-10-19');
  assert.deepEqual(result, { total: 4, measured: 4, overdue: 2, onTime: 2, unknown: 0, overduePercent: 50, onTimePercent: 50, averageOverdueDays: 2.5 });
});

test('completed tasks use their saved New York completion date, and reopened tasks use today', () => {
  const tasks = [
    { deadline: '2026-10-18', completed: true, completedAt: '2026-10-19T03:59:59Z' },
    { deadline: '2026-10-18', completed: true, completedAt: '2026-10-19T04:00:00Z' },
    { deadline: '2026-10-20', completed: true, completedAt: '2026-10-19T17:00:00Z' },
  ];
  const result = todoDeadlineStats(tasks, '2026-10-30');
  assert.equal(result.overdue, 1); assert.equal(result.onTime, 2); assert.equal(result.averageOverdueDays, 1);
  assert.ok(Math.abs(result.overduePercent - 100 / 3) < 1e-12);
  assert.ok(Math.abs(result.overduePercent + result.onTimePercent - 100) < 1e-12);
  assert.equal(todoDeadlineStats([{ ...tasks[0], completed: false, completedAt: null }], '2026-10-30').averageOverdueDays, 12);
  assert.deepEqual(todoDeadlineStats(tasks, '2026-11-20'), result);
});

test('calendar-day lateness is exact across DST, leap days and year boundaries', () => {
  for (const [deadline, today, days] of [['2026-03-07', '2026-03-09', 2], ['2026-10-31', '2026-11-02', 2], ['2028-02-28', '2028-03-01', 2], ['2026-12-31', '2027-01-01', 1]]) {
    assert.equal(todoDeadlineStats([{ deadline, completed: false }], today).averageOverdueDays, days);
  }
});

test('empty or incomplete data never becomes a fabricated zero rate or completion date', () => {
  const empty = todoDeadlineStats([], '2026-10-19');
  assert.equal(empty.overduePercent, null); assert.equal(empty.onTimePercent, null); assert.equal(empty.averageOverdueDays, null);
  const invalid = [{ deadline: '2026-10-18', completed: true, completedAt: null }, { deadline: '2026-10-18', completed: true, completedAt: 'invalid' }, { deadline: '2026-02-30', completed: false }];
  const summary = todoDeadlineStats(invalid, '2026-10-19');
  assert.equal(summary.unknown, 3); assert.equal(summary.measured, 0); assert.equal(summary.overduePercent, null);
  assert.throws(() => todoDeadlineStats([], '2026-02-30'), RangeError);
  assert.equal(todoDeadlineStats([{ deadline: '2026-10-19', completed: false }], '2026-10-19').averageOverdueDays, 0);
  const partial = todoDeadlineStats([...invalid, { deadline: '2026-10-18', completed: false }], '2026-10-19');
  assert.equal(partial.overduePercent, 100); assert.equal(partial.unknown, 3); assert.equal(partial.total, 4); assert.equal(partial.measured, 1);
});
