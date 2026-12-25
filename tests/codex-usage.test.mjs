import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import matter from '../app/server/markdown.mjs';
import { weeklyUsageSnapshot, usagePace, WEEK_MINUTES, USAGE_FRESH_MS } from '../app/codex-usage.mjs';
import { readCodexUsage, usageFile, usageSocket, refreshCodexUsage } from '../app/server/codex-usage.mjs';
import { collectUsage, readRateLimits, startUsageCollector } from '../scripts/notebook-codex-usage.mjs';
import { startNotebook } from '../app/server/index.mjs';

const now = Date.parse('2026-10-19T16:00:00Z');
const weekly = { usedPercent: 20, windowDurationMins: WEEK_MINUTES, resetsAt: now / 1000 + 3.5 * 86400 };
const limits = { rateLimits: { primary: { ...weekly, usedPercent: 99 } }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 10, windowDurationMins: 300 }, secondary: weekly } }, accountId: 'PRIVATE', credits: { balance: 'PRIVATE' } };
const tempRoot = t => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-usage-test-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; };

test('usage selects the shared weekly window in either slot and keeps only allowance fields', () => {
  const snapshot = weeklyUsageSnapshot(limits, now);
  assert.deepEqual(snapshot, { ...weekly, fetchedAt: new Date(now).toISOString() });
  assert.equal(weeklyUsageSnapshot({ rateLimits: { primary: weekly } }, now).usedPercent, 20);
  assert.equal(weeklyUsageSnapshot({ rateLimitsByLimitId: { codex: { primary: weekly } } }, now).usedPercent, 20);
  for (const bad of [null, { rateLimits: { primary: { ...weekly, usedPercent: null } } }, { rateLimits: { limitId: 'model_other', primary: weekly } }, { rateLimits: { primary: { ...weekly, resetsAt: now / 1000 } } }, { rateLimits: { primary: { ...weekly, windowDurationMins: 300 } } }]) assert.throws(() => weeklyUsageSnapshot(bad, now), /unavailable/);
});

test('weekly pace uses exact remaining time; stale or reset-expired data never becomes a fresh full allowance', () => {
  const sample = weeklyUsageSnapshot(limits, now), view = usagePace(sample, now);
  assert.equal(view.remainingPercent, 80); assert.equal(view.expectedRemainingPercent, 50); assert.equal(view.paceDifference, 30); assert.equal(view.stale, false);
  assert.equal(usagePace(sample, now + USAGE_FRESH_MS + 1).stale, true);
  assert.equal(usagePace({ ...sample, refreshUnavailable: true }, now).stale, true);
  assert.deepEqual(usagePace(sample, weekly.resetsAt * 1000), { available: false, expired: true, fetchedAt: sample.fetchedAt });
  for (const bad of [{}, { ...sample, usedPercent: null }, { ...sample, usedPercent: -1 }, { ...sample, fetchedAt: new Date(now + 120000).toISOString() }, { ...sample, resetsAt: null }]) assert.equal(usagePace(bad, now).available, false);
  assert.equal(usagePace({ ...sample, usedPercent: 100 }, now).remainingPercent, 0);
  assert.equal(usagePace({ ...sample, usedPercent: 0 }, now).remainingPercent, 100);
});

test('native collector saves safe Markdown, preserves successful readings after failure and labels them stale', async t => {
  const root = tempRoot(t), state = path.join(root, '.state');
  assert.equal(await collectUsage({ root, binary: '/unused', read: async () => limits, now: () => now }), true);
  assert.equal(readCodexUsage(state, now).usedPercent, 20);
  assert.doesNotMatch(fs.readFileSync(usageFile(state), 'utf8'), /PRIVATE|accountId|balance/);
  assert.equal(await collectUsage({ root, binary: '/unused', read: async () => { throw new Error('PRIVATE'); }, now: () => now + 60000 }), false);
  const saved = readCodexUsage(state, now + 60000);
  assert.equal(saved.refreshUnavailable, true); assert.equal(saved.fetchedAt, new Date(now).toISOString()); assert.equal(saved.checkedAt, new Date(now + 60000).toISOString());
  assert.equal(usagePace(saved, now + 60000).stale, true);
  fs.writeFileSync(usageFile(state), matter.stringify('text', { type: 'codex_usage', ...saved, accountId: 'PRIVATE', credits: 'PRIVATE' }));
  assert.equal(readCodexUsage(state, now + 60000).accountId, undefined);
  fs.writeFileSync(usageFile(state), '---\nusedPercent: null\n---\n'); assert.equal(readCodexUsage(state, now), null);
});

test('read-only app-server client waits for initialization and never sends a turn, login or reset request', async () => {
  const fake = `const rl=require('readline').createInterface({input:process.stdin});let stage=0;rl.on('line',line=>{const m=JSON.parse(line);if(stage===0&&m.method==='initialize'){stage++;console.log(JSON.stringify({id:0,result:{userAgent:'fixture'}}));}else if(stage===1&&m.method==='initialized'){stage++;}else if(stage===2&&m.method==='account/rateLimits/read'){stage++;console.log(JSON.stringify({id:1,result:${JSON.stringify(limits)}}));}else process.exit(2);});`;
  const result = await readRateLimits('/unused', { spawnProcess: (_binary, args, options) => { assert.deepEqual(args, ['app-server']); return spawn(process.execPath, ['-e', fake], options); } });
  assert.deepEqual(result, limits);
  await assert.rejects(readRateLimits('/missing-notebook-codex'), /refresh unavailable/);
  await assert.rejects(readRateLimits('/unused', { timeout: 50, spawnProcess: (_binary, _args, options) => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], options) }), /refresh unavailable/);
});

test('usage endpoint requires owner access and sends no private account fields or cacheable response', async t => {
  const root = tempRoot(t);
  // This fixture uses current timestamps so the production reader validates it.
  const at = Date.now(), current = { rateLimits: { primary: { ...weekly, resetsAt: Math.floor(at / 1000) + 86400 } } };
  await collectUsage({ root, binary: '/unused', read: async () => current });
  const server = await startNotebook({ root, port: 0 }); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}/api/dashboard/codex-usage`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + server.assistantKey } })).status, 403);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + server.localKey } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const value = await response.json(); assert.equal(value.sample.usedPercent, 20); assert.equal(value.sample.accountId, undefined);
});

const socketCall = (root, route, body = '') => new Promise((resolve, reject) => {
  const req = http.request({ socketPath: usageSocket(root), path: route, method: 'POST' }, res => {
    let text = ''; res.on('data', bytes => { text += bytes; });
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
  });
  req.on('error', reject); req.end(body);
});
const currentLimits = () => ({ rateLimits: { primary: { ...weekly, resetsAt: Math.floor(Date.now() / 1000) + 86400 } }, accountId: 'PRIVATE' });

test('manual refresh collects a new safe reading, shares concurrent work, and retains the sample on failure', async t => {
  const root = tempRoot(t); let calls = 0, release, failed = false;
  const gate = new Promise(resolve => { release = resolve; });
  const collector = await startUsageCollector({ root, binary: '/unused', automatic: false, read: async () => { calls++; await gate; if (failed) throw new Error('PRIVATE'); return currentLimits(); } });
  t.after(() => collector.close());
  assert.equal(fs.statSync(usageSocket(root)).mode & 0o777, 0o600);
  let arrivals = 0;
  const arrived = new Promise(resolve => collector.server.on('request', () => { if (++arrivals === 2) resolve(); }));
  const first = refreshCodexUsage(root), second = refreshCodexUsage(root);
  await arrived; await new Promise(setImmediate); assert.equal(calls, 1); release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.refreshed, true); assert.deepEqual(a, b); assert.equal(a.sample.usedPercent, 20);
  assert.doesNotMatch(JSON.stringify(a), /PRIVATE|accountId/);
  failed = true;
  const failure = await refreshCodexUsage(root);
  assert.equal(failure.refreshed, false); assert.equal(failure.sample.fetchedAt, a.sample.fetchedAt); assert.equal(failure.sample.refreshUnavailable, true);
  assert.equal((await socketCall(root, '/refresh', '{"binary":"PRIVATE"}')).status, 400);
  assert.equal((await socketCall(root, '/refresh', '[]')).status, 400);
  assert.equal((await socketCall(root, '/refresh', 'x'.repeat(1025))).status, 413);
  assert.equal((await socketCall(root, '/other')).status, 404);
  assert.equal(calls, 2);
  await assert.rejects(startUsageCollector({ root, automatic: false }), /already running/);
});

test('the native automatic check and a manual request share one collection', async t => {
  const root = tempRoot(t); let clock = Date.now(), calls = 0, release, began;
  await collectUsage({ root, read: async () => currentLimits(), now: () => clock });
  const started = new Promise(resolve => { began = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const collector = await startUsageCollector({ root, automatic: true, interval: 1000, tickMs: 5, now: () => clock, read: async () => { calls++; began(); await gate; return currentLimits(); } });
  t.after(() => collector.close()); clock += 1001; await started;
  const arrived = new Promise(resolve => collector.server.once('request', resolve));
  const manual = refreshCodexUsage(root); await arrived; await new Promise(setImmediate); release();
  assert.equal((await manual).refreshed, true); assert.equal(calls, 1);
});

test('owner-only refresh reaches the native collector; invalid requests and missing services never expose credentials', async t => {
  const root = tempRoot(t); let calls = 0;
  const collector = await startUsageCollector({ root, automatic: false, read: async () => { calls++; return currentLimits(); } });
  const server = await startNotebook({ root, port: 0 });
  t.after(async () => { await server.close(); await collector.close(); });
  const url = `http://127.0.0.1:${server.port}/api/dashboard/codex-usage/refresh`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + server.assistantKey } })).status, 403);
  const headers = { Authorization: 'Bearer ' + server.localKey, 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{"command":"PRIVATE"}' })).status, 400);
  assert.equal(calls, 0);
  const response = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const value = await response.json(); assert.equal(value.refreshed, true); assert.equal(value.sample.usedPercent, 20); assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE|accountId/);
  await collector.close();
  const absent = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(absent.status, 503); assert.match((await absent.json()).error, /saved reading is retained/);
  assert.equal(readCodexUsage(path.join(root, '.state')).usedPercent, 20);
});

test('usage collector refuses a symlink or unrelated control file and bridge requests have a bounded wait', async t => {
  const root = tempRoot(t); fs.mkdirSync(path.join(root, '.state'));
  fs.writeFileSync(usageSocket(root), 'keep');
  await assert.rejects(startUsageCollector({ root, automatic: false }), /Invalid usage control socket/);
  assert.equal(fs.readFileSync(usageSocket(root), 'utf8'), 'keep'); fs.unlinkSync(usageSocket(root));
  const file = path.join(root, 'unrelated'); fs.writeFileSync(file, 'keep'); fs.symlinkSync(file, usageSocket(root));
  await assert.rejects(startUsageCollector({ root, automatic: false }), /Invalid usage control socket/);
  fs.unlinkSync(usageSocket(root));
  const server = http.createServer(() => {}); await new Promise(resolve => server.listen(usageSocket(root), resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await assert.rejects(refreshCodexUsage(root, { timeout: 30 }), /refresh is unavailable/);
});
