import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { DashboardFeeds, marketQuote } from '../app/server/dashboard-feeds.mjs';
import { calendarDays, monthDays, activityPeriod } from '../app/client/activity-calendar.mjs';
import { normalizeDashboard, validateDashboard, locationTimeZone } from '../app/dashboard.mjs';

const payload = closes => ({ chart: { result: [{ meta: { currency: 'USD', exchangeTimezoneName: 'America/New_York', regularMarketTime: 1792183328 }, timestamp: [1791811800, 1791898200, 1791984600], indicators: { quote: [{ close: closes }] } }] } });
function cacheRoot(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-dashboard-test-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return { state: path.join(root, '.state') }; }

test('market changes use consecutive valid sessions, not the range-start price, and never turn missing values into zero', () => {
  const data = payload([90, 100, 110]); data.chart.result[0].meta.chartPreviousClose = 70;
  const quote = marketQuote(data, 'AAPL');
  assert.equal(quote.price, 110); assert.equal(quote.previousClose, 100); assert.equal(quote.change, 10); assert.ok(Math.abs(quote.changePercent - 10) < 0.0001);
  assert.equal(marketQuote(payload([100, 90, null]), 'AAPL').changePercent, -9.999999999999998);
  assert.throws(() => marketQuote(payload([null, null, 100]), 'AAPL'));
  assert.throws(() => marketQuote({ chart: { error: { description: 'Missing symbol' } } }, 'INVALID'));
});

test('weather snapshots are Markdown, requests are rounded and deduplicated, and expired data is explicitly stale after provider failure', async t => {
  const store = cacheRoot(t); let calls = 0, offline = false;
  const feeds = new DashboardFeeds(store, async url => { calls++; if (offline) throw new Error('offline'); const parsed = new URL(url); assert.equal(parsed.hostname, 'api.open-meteo.com'); assert.equal(parsed.searchParams.get('latitude'), '52.52'); return new Response(JSON.stringify({ current: { temperature_2m: 13, apparent_temperature: 12, weather_code: 2, is_day: 1, time: '2026-10-18T12:00' }, daily: { temperature_2m_max: [16], temperature_2m_min: [9] }, timezone: 'Europe/Berlin' })); });
  const [first, second] = await Promise.all([feeds.weather(52.524, 13.404, 'celsius'), feeds.weather(52.524, 13.404, 'celsius')]);
  assert.equal(calls, 1); assert.deepEqual(first, second); assert.equal(first.stale, false);
  await feeds.weather(52.524, 13.404, 'celsius'); assert.equal(calls, 1);
  const directory = path.join(store.state, 'dashboard-cache'), file = path.join(directory, fs.readdirSync(directory)[0]);
  assert.ok(file.endsWith('.md')); const parsed = matter(fs.readFileSync(file, 'utf8')); parsed.data.fetchedAt = '2000-01-01T00:00:00.000Z'; fs.writeFileSync(file, matter.stringify(parsed.content, parsed.data));
  offline = true; const stale = await feeds.weather(52.524, 13.404, 'celsius'); assert.equal(stale.stale, true); assert.equal(stale.temperature, 13);
  assert.throws(() => feeds.weather(Infinity, 13, 'celsius'), /valid location/);
});

test('market fetches keep per-symbol failures separate and reject arbitrary URLs', async t => {
  const feeds = new DashboardFeeds(cacheRoot(t), async url => { const parsed = new URL(url); assert.equal(parsed.hostname, 'query1.finance.yahoo.com'); if (parsed.pathname.endsWith('/MISSING')) return new Response('{}', { status: 404 }); return new Response(JSON.stringify(payload([100, 101, 102]))); });
  const result = await feeds.markets(['AAPL', 'MISSING']);
  assert.equal(result.quotes[0].price, 102); assert.equal(result.quotes[1].unavailable, true); assert.equal(result.quotes[1].price, undefined);
  await assert.rejects(feeds.markets(['https://example.org']), /valid market symbols/);
});

test('activity calendar includes every date once in leap and ordinary years with complete Sunday-first weeks', () => {
  for (const [year, count] of [[2024, 366], [2026, 365]]) {
    const days = calendarDays(year), dates = days.filter(day => day.inYear).map(day => day.date);
    assert.equal(dates.length, count); assert.equal(new Set(dates).size, count); assert.equal(days.length % 7, 0);
    assert.equal(new Date(days[0].date + 'T12:00:00Z').getUTCDay(), 0);
    assert.equal(dates[0], `${year}-01-01`); assert.equal(dates.at(-1), `${year}-12-31`);
  }
});

test('monthly activity calendars preserve every date once and omit dates from other months', () => {
  for (let year = 2020; year <= 2032; year++) {
    const expected = calendarDays(year).filter(day => day.inYear).map(day => day.date);
    const months = Array.from({ length: 12 }, (_, month) => monthDays(year, month));
    const displayed = months.flatMap(days => days.filter(day => day.inMonth).map(day => day.date));
    assert.deepEqual(displayed, expected);
    assert.equal(new Set(displayed).size, expected.length);
    for (const [month, days] of months.entries()) {
      assert.equal(days.length % 7, 0);
      assert.equal(new Date(days[0].date + 'T12:00:00Z').getUTCDay(), 0);
      assert.equal(days.filter(day => day.inMonth).length, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
      assert.ok(days.filter(day => day.inMonth).every(day => day.month === month && day.inYear));
    }
  }
  assert.deepEqual(activityPeriod(new Date('2026-11-01T03:59:59Z')), { year: 2026, month: 9, today: '2026-10-31' });
  assert.deepEqual(activityPeriod(new Date('2026-11-01T04:00:00Z')), { year: 2026, month: 10, today: '2026-11-01' });
  assert.deepEqual(activityPeriod(new Date('2027-01-01T05:00:00Z')), { year: 2027, month: 0, today: '2027-01-01' });
});

test('legacy clock, weather and market choices combine into Info without changing saved preferences', () => {
  assert.deepEqual(normalizeDashboard().modules, ['todos', 'activity', 'info']);
  const previous = { ...normalizeDashboard(), modules: ['markets', 'weather', 'activity', 'clock', 'totals'], timezone: 'Europe/Berlin', hour12: true, symbols: ['AAPL'], weather: { mode: 'city', unit: 'fahrenheit', city: { latitude: 52.52, longitude: 13.41, label: 'Berlin' } } };
  const migrated = normalizeDashboard(previous);
  assert.deepEqual(migrated.modules, ['info', 'activity', 'totals']);
  for (const key of ['timezone', 'hour12', 'symbols', 'weather']) assert.deepEqual(migrated[key], previous[key]);
  assert.deepEqual(validateDashboard(migrated), migrated);
  for (const id of ['clock', 'weather', 'local', 'markets']) assert.deepEqual(normalizeDashboard({ modules: [id] }).modules, ['info']);
  assert.deepEqual(normalizeDashboard({ modules: ['todos', 'activity', 'local', 'markets', 'totals'] }).modules, ['todos', 'activity', 'info', 'totals']);
  assert.deepEqual(normalizeDashboard({ modules: [] }).modules, []);
  assert.deepEqual(validateDashboard({ ...migrated, symbols: [] }).symbols, []);
});

test('time follows the weather location, with no fallback to a different device or saved clock zone', () => {
  const config = normalizeDashboard({ timezone: 'America/New_York', weather: { mode: 'city', city: { latitude: 35.68, longitude: 139.69, label: 'Tokyo', timezone: 'Asia/Tokyo' } } });
  assert.equal(locationTimeZone(config, { timezone: 'Asia/Tokyo' }), 'Asia/Tokyo');
  assert.equal(locationTimeZone(config, null), 'Asia/Tokyo');
  assert.equal(locationTimeZone({ ...config, weather: { ...config.weather, city: { ...config.weather.city, timezone: undefined } } }, null), null);
  const browser = { ...config, weather: { ...config.weather, mode: 'browser' } };
  assert.equal(locationTimeZone(browser, null), null);
  assert.equal(locationTimeZone(browser, { timezone: 'Europe/Berlin' }), 'Europe/Berlin');
  assert.equal(locationTimeZone(browser, { timezone: 'invalid' }), null);
  assert.equal(validateDashboard(config).weather.city.timezone, 'Asia/Tokyo');
  assert.throws(() => validateDashboard({ ...config, weather: { ...config.weather, city: { ...config.weather.city, timezone: 'invalid' } } }), /valid time zone/);
});

test('city search retains valid location zones and forecasts reject invalid provider zones', async t => {
  const feeds = new DashboardFeeds(cacheRoot(t), async url => {
    if (new URL(url).hostname === 'geocoding-api.open-meteo.com') return new Response(JSON.stringify({ results: [{ name: 'Tokyo', country: 'Japan', latitude: 35.676, longitude: 139.69, timezone: 'Asia/Tokyo' }, { name: 'Missing zone', latitude: 1, longitude: 2 }] }));
    return new Response(JSON.stringify({ current: { temperature_2m: 12, weather_code: 0 }, timezone: 'invalid' }));
  });
  const { locations } = await feeds.locations('Tokyo');
  assert.deepEqual(locations[0], { latitude: 35.68, longitude: 139.69, label: 'Tokyo, Japan', timezone: 'Asia/Tokyo' });
  assert.equal(locations[1].timezone, undefined);
  await assert.rejects(feeds.weather(35.68, 139.69, 'celsius'), /unavailable/);
});

test('incomplete provider weather cannot reach the clock and crash its update label', async t => {
  for (const current of [{ temperature_2m: 12, weather_code: 0 }, { temperature_2m: 12, weather_code: 0, time: 'invalid' }, { temperature_2m: 12, weather_code: -1, time: '2026-10-18T12:00' }]) {
    const feeds = new DashboardFeeds(cacheRoot(t), async () => new Response(JSON.stringify({ current, timezone: 'America/New_York' })));
    await assert.rejects(feeds.weather(40.7, -74, 'celsius'), /unavailable/);
  }
});
