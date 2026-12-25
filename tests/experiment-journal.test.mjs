import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite, digest, NotebookStore } from '../app/server/storage.mjs';
import matter from '../app/server/markdown.mjs';
import { ExperimentJournal, reportFraction } from '../app/server/experiment-journal.mjs';
import { experimentReportFilename, journalDay, journalNotePath, previousJournalDay } from '../app/experiment-journal.mjs';

test('report progress reads the first line, keeps zero, and rejects ambiguous or invalid values', () => {
  const parse = body => reportFraction('# Title\n\n' + body, 'Title');
  assert.equal(parse('**Completed** 0 / 21\n\n70/80'), '0/21');
  assert.equal(parse('Complete/total: **126,219/1,000,000 overall**; online **1,000/20,000**.'), '126,219/1,000,000');
  assert.equal(parse('Complete/total: 4/4 runs (400,000/400,000 measurements)'), '4/4');
  assert.equal(parse('Complete/total: 2/2 runs and 10/10 steps'), '2/2');
  assert.equal(parse('Complete/total: 248/300 attempts | arm stopped at 98/150'), '248/300');
  assert.equal(parse('Progress: 70,000/70,000 steps. Evaluations 20/20'), '70,000/70,000');
  for (const body of ['Complete/total: 2/3 + 4/5', '2/3 runs and 4/5 runs', '6/5', '0/0', '10/20/2026', '3/5 + 2/9', 'Other text\n\n3/5']) assert.throws(() => parse(body), { status: 422 });
  assert.throws(() => reportFraction('# Other\n\n3/5', 'Title'), { status: 422 });
  assert.equal(journalDay('2026-11-01T03:59:59Z'), '2026-10-31');
  assert.equal(journalDay('2026-11-01T04:00:00Z'), '2026-11-01');
  assert.equal(previousJournalDay('2026-11-01'), '2026-10-31');
  assert.equal(experimentReportFilename('Rollout: 1/4 — Café', 'progress'), 'Rollout: 1-4 — Café.md');
  assert.equal(experimentReportFilename('Rollout: 1/4 — Café', 'analysis'), 'analysis_Rollout: 1-4 — Café.md');
  assert.equal(experimentReportFilename('_Bundle', 'progress'), '__Bundle.md');
  assert.ok(Buffer.byteLength(experimentReportFilename('é'.repeat(200), 'analysis').normalize('NFD')) <= 214);
});

test('launch registration, file progress, analysis by title and comments share one access-controlled record', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-'));
  const owner = 'owner@fixture', reader = 'reader@fixture';
  const config = { owner, members: { [reader]: { role: 'reader', projects: ['inbox'] } } };
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify(config));
  const app = await startNotebook({ root, port: 0, journalCombined: false, journalNow: () => new Date('2026-11-12T16:00:00Z') });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.port}`;
  app.origins.add(base);
  const journalUrl = base + '/api/experiment-journal';
  const get = (url, login = owner, headers = {}) => fetch(journalUrl + url, { headers: { 'Tailscale-User-Login': login, ...headers } });
  const post = async (action, body, login = owner) => {
    const response = await fetch(journalUrl + '/' + action, { method: 'POST',
      headers: { 'Tailscale-User-Login': login, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ...(await response.json()), http: response.status };
  };
  const write = (action, body) => post(action, { requestId: randomUUID(), ...body });
  const emptyNote = await (await get('/note')).json();
  assert.equal(emptyNote.text, '');
  assert.equal((await get('/note', reader)).status, 403);
  const noteText = '  Compare the controller settings.\n\n---\nplain text: keep it as entered\n';
  const noteInput = { text: noteText, expectedHash: emptyNote.hash };
  assert.equal((await post('note', noteInput, reader)).http, 403);
  const savedNote = await post('note', noteInput);
  assert.equal(savedNote.http, 200, savedNote.error);
  assert.equal((await post('note', noteInput)).hash, savedNote.hash);
  assert.equal((await post('note', { ...noteInput, text: 'stale change' })).http, 409);
  assert.equal((await (await get('/note')).json()).text, noteText);
  assert.equal(fs.readFileSync(path.join(root, journalNotePath), 'utf8'), noteText);
  assert.equal((await post('note', { text: '', expectedHash: savedNote.hash })).text, '');
  const generalNote = '---\nid: journal-note-fixture\nproject: general\ntype: note\n---\nPrivate scratch text.';
  const general = await post('note?project=general', { text: generalNote, expectedHash: emptyNote.hash });
  assert.equal(general.text, generalNote);
  assert.equal((await (await get('/note')).json()).text, '');
  assert.equal((await (await get('/note?project=inbox')).json()).text, '');
  assert.equal((await (await get('/note?project=general')).json()).hash, general.hash);
  assert.equal((await get('/note?project=inbox', reader)).status, 403);
  assert.equal((await post('note?project=inbox', { text: 'Private', expectedHash: emptyNote.hash }, reader)).http, 403);
  assert.equal((await post('note?project=general', { text: 'Stale', expectedHash: emptyNote.hash })).http, 409);
  assert.equal((await get('/note?project=missing-project')).status, 404);
  assert.equal((await get('/note?project=../general')).status, 422);
  const noteApi = `http://127.0.0.1:${app.port}/api/notes`;
  assert.equal((await fetch(`${noteApi}/journal-note-fixture`, { headers: { 'Tailscale-User-Login': owner } })).status, 404);
  assert.equal((await fetch(`${noteApi}/project-general/file?path=_experiment-journal-note.md`, { headers: { 'Tailscale-User-Login': owner } })).status, 404);
  const title = 'Control Sweep — Seed 4', project = 'general';
  const reservation = { project, title, requestId: randomUUID() };
  const [first, duplicate] = await Promise.all([
    post('reserve', reservation),
    write('reserve', { project: 'inbox', title: 'control  sweep — seed 4' }),
  ]);
  assert.equal(first.http, 200, first.error);
  assert.equal(duplicate.http, 409);
  assert.equal((await post('reserve', reservation)).runId, first.runId);
  assert.equal((await (await get('')).json()).total, 0);
  const launch = { title, runId: first.runId };
  const queued = await write('status', { ...launch, status: 'queued', eventAt: '2026-11-12T04:59:58Z' });
  assert.equal(queued.http, 200, queued.error);
  assert.equal(queued.launchedAt, null);
  assert.equal(queued.date, '2026-11-11');
  const start = { ...launch, requestId: randomUUID(), status: 'running', eventAt: '2026-11-12T05:00:02Z' };
  const running = await post('status', start);
  assert.equal(running.http, 200, running.error);
  assert.equal(running.date, '2026-11-12');
  assert.equal(queued.journalId, 'General_J1');
  assert.equal(running.journalId, queued.journalId);
  assert.equal((await post('read', { journalId: running.journalId })).id, first.runId);
  assert.equal((await post('read', { journalId: ` ${running.journalId.toLowerCase()} ` })).id, first.runId);
  assert.equal((await post('read', { journalId: 'General_J999' })).http, 404);
  assert.equal((await post('read', { journalId: running.journalId }, reader)).http, 404);
  assert.equal((await post('read', { title, journalId: running.journalId })).http, 422);
  assert.equal(path.basename(first.livePath), title + '.md');
  assert.equal(running.progressFilePath, (process.env.NOTEBOOK_PRIMARY_ROOT || process.env.NOTEBOOK_ROOT || process.cwd()) + '/' + first.livePath);
  assert.equal((await post('status', start)).replayed, true);
  const file = path.join(root, first.livePath), url = `/${project}/${first.runId}/live`;
  atomicWrite(file, `# ${title}\n\n**Progress: 2/5**\n\nExperiment snapshot. ![plot](plot.png)\n\n<img src=x onerror="alert(1)">\n`);
  atomicWrite(path.join(path.dirname(file), 'plot.png'), 'fixture image');
  const original = fs.readFileSync(file, 'utf8');
  assert.equal((await post('publish', { ...launch, markdown: `# ${title}\n\nAnalysis of 2/5 trials.\n` })).http, 422);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const analysisWithFraction = `# ${title}\n\n3/5\n\nSeparate interpretation.\n`;
  const attachedWhileRunning = await write('analysis', { title, markdown: analysisWithFraction, expectedAnalysis: null });
  assert.equal(attachedWhileRunning.http, 200, attachedWhileRunning.error);
  assert.equal((await post('publish', { ...launch, markdown: analysisWithFraction })).http, 422);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const published = await post('publish', { ...launch, markdown: original });
  assert.equal(published.http, 200, published.error);
  assert.equal(published.liveReportHash, digest(original));
  assert.equal((await write('analysis', { title, markdown: original, expectedAnalysis: attachedWhileRunning.analysis })).http, 422);
  assert.equal((await post('progress', launch)).progress, '2/5');
  const rendered = await get(url);
  const etag = rendered.headers.get('etag'), { html, journalId } = await rendered.json();
  assert.equal(journalId, running.journalId);
  assert.match(html, /Experiment snapshot/);
  assert.match(html, /asset=plot.png/);
  assert.match(html, /<img[^>]+loading="lazy"[^>]+decoding="async"/);
  assert.doesNotMatch(html, /<img[^>]+onerror/);
  assert.equal((await get(url, owner, { 'If-None-Match': etag })).status, 304);
  assert.equal((await get(url, reader, { 'If-None-Match': etag })).status, 403);
  assert.equal((await get(url + '?asset=plot.png')).status, 200);
  atomicWrite(path.join(path.dirname(file), 'plot.png'), 'updated image');
  const refreshed = await get(url, owner, { 'If-None-Match': etag });
  assert.equal(refreshed.status, 200);
  const refreshedTag = refreshed.headers.get('etag');
  const refreshedReport = await refreshed.json();
  assert.match(refreshedReport.html, /Experiment snapshot/);
  assert.notEqual(refreshedReport.html, html);
  assert.match(refreshedReport.imageVersions['plot.png'], /^[a-f0-9]{20}$/);
  const refreshedImage = url + '?asset=plot.png&v=' + refreshedReport.imageVersions['plot.png'];
  assert.equal(await (await get(refreshedImage)).text(), 'updated image');
  assert.equal((await get(url, owner, { 'If-None-Match': refreshedTag })).status, 304);
  fs.symlinkSync(path.join(root, 'config/access.json'), path.join(path.dirname(file), 'outside.png'));
  assert.equal((await get(url + '?asset=outside.png')).status, 403);
  assert.equal((await get(url + '?asset=..%2Fplot.png')).status, 403);
  const workingGallery = path.join(path.dirname(file), 'attachments/Live Gallery.md');
  atomicWrite(workingGallery, '# Live Gallery\n\n![Figure](figure.png)\n');
  atomicWrite(path.join(path.dirname(workingGallery), 'figure.png'), 'live gallery image');
  const redirected = await fetch(journalUrl + url + '?asset=attachments%2FLive%2520Gallery.md', {
    headers: { 'Tailscale-User-Login': owner }, redirect: 'manual',
  });
  assert.equal(redirected.status, 302);
  assert.match(redirected.headers.get('location'), /#\/journal\/report\//);
  const liveGalleryUrl = url + '?asset=attachments%2FLive%2520Gallery.md&view=report';
  assert.equal((await get(liveGalleryUrl, reader)).status, 403);
  const liveGalleryResponse = await get(liveGalleryUrl);
  assert.equal(liveGalleryResponse.status, 200);
  const liveGallery = await liveGalleryResponse.json();
  assert.equal(liveGallery.gallery, 'attachments/Live Gallery.md');
  assert.match(liveGallery.html, /<h1[^>]*>Live Gallery<\/h1>/);
  assert.match(liveGallery.html, /asset=attachments%2Ffigure.png/);
  assert.equal(await (await get(url + '?asset=attachments%2Ffigure.png')).text(), 'live gallery image');
  assert.equal((await get(url + '?asset=..%2Fattachments%2FLive%2520Gallery.md&view=report')).status, 403);
  fs.symlinkSync(workingGallery, path.join(path.dirname(workingGallery), 'alias.md'));
  assert.equal((await get(url + '?asset=attachments%2Falias.md&view=report')).status, 403);
  atomicWrite(file, `# ${title}\n\n5/5\n\nUpdated snapshot.\n`);
  assert.equal((await get(url, owner, { 'If-None-Match': etag })).status, 200);
  const full = await post('progress', launch);
  assert.equal(full.status, 'running');
  assert.equal(full.progress, '5/5');
  atomicWrite(file, `# ${title}\n\nInvalid fraction 6/5\n`);
  const stale = await post('progress', launch);
  assert.equal(stale.progress, '5/5');
  assert.equal(stale.progressWarning, true);
  const finished = await write('status', { ...launch, status: 'completed', eventAt: '2026-11-12T05:04:02Z' });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.journalId, running.journalId);
  const client = new Client({ name: 'analysis-fixture', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { 'Tailscale-User-Login': owner } } }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), false, result.content?.[0]?.text);
    return result.structuredContent;
  };
  const row = await call('notebook_journal_read', { journalId: running.journalId });
  assert.equal(row.title, title);
  const analysis = `# ${title}\n\n## Main findings\n\n- The five trials completed.\n`;
  const [comment, attached] = await Promise.all([
    write('comment', { title, comment: 'Follow up next week.', expectedComment: row.commentHash }),
    call('notebook_journal_analysis', { title, markdown: analysis, expectedAnalysis: row.analysis, requestId: randomUUID() }),
  ]);
  assert.equal(comment.http, 200, comment.error);
  const checked = await call('notebook_journal_read', { title, artifact: 'analysis' });
  assert.equal(checked.analysis, attached.analysis);
  assert.equal(checked.markdown, analysis);
  assert.equal(checked.comment, 'Follow up next week.');
  assert.equal((await post('read', { title }, reader)).http, 404);
  assert.equal((await (await get('', reader)).json()).total, 0);
  assert.equal((await (await get('?project=general&from=2026-11-11&to=2026-11-11')).json()).total, 0);
  assert.equal((await (await get('?project=general&from=2026-11-12&to=2026-11-12')).json()).total, 1);
  assert.match(fs.readFileSync(path.join(root, 'content/_experiment-journal/general', first.runId + '.md'), 'utf8'), /Follow up next week/);
  assert.equal(app.store.notes().some(note => note.title === title), false);

  const otherTitle = 'Second project’s experiment';
  const other = await write('reserve', { project: 'inbox', title: otherTitle });
  const otherRow = await write('status', {
    title: otherTitle, runId: other.runId, status: 'queued', eventAt: '2026-11-12T05:05:00Z',
  });
  assert.equal(otherRow.journalId, 'Inbox_J1');
  const suffix = '?idSuffix=%20j1%20';
  const matches = await (await get(suffix)).json();
  assert.equal(matches.total, 2);
  assert.deepEqual(matches.items.map(row => row.journalId).sort(), ['General_J1', 'Inbox_J1']);
  assert.deepEqual((await (await get(suffix, reader)).json()).items.map(row => row.journalId), ['Inbox_J1']);
  assert.equal((await (await get('?idSuffix=J12')).json()).total, 0);

});

test('completion archives only the final report, media follows revision, and the ready index serves summaries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-archive-'));
  let clock = new Date('2026-11-12T04:45:00Z');
  const app = await startNotebook({ root, port: 0, journalCombined: false, journalNow: () => clock });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.port}/api/experiment-journal`;
  const headers = { Authorization: 'Bearer ' + app.localKey, 'Content-Type': 'application/json' };
  const get = (suffix, extra = {}) => fetch(base + suffix, { headers: { ...headers, ...extra } });
  async function post(action, body, expectedStatus = 200) {
    const response = await fetch(base + '/' + action, { method: 'POST', headers, body: JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, expectedStatus, value.error);
    return value;
  }
  const write = (action, body, expected) => post(action, { ...body, requestId: randomUUID() }, expected);
  const title = 'Archived policy rollout';
  const reserve = await write('reserve', { title, project: 'general' });
  assert.match(reserve.livePath, /experiment-reports\/2026-11-11\//);
  assert.match(reserve.mediaPath, /attachments$/);
  const run = { title, runId: reserve.runId };
  clock = new Date('2026-11-12T05:30:00Z');
  await write('status', { ...run, status: 'running', eventAt: '2026-11-12T05:00:00Z' });
  const liveFile = path.join(root, reserve.livePath), media = path.join(root, reserve.mediaPath);
  const old = `# ${title}\n\n1/8\n\nWorking text.\n`;
  const final = `# ${title}\n\n8/8\n\nFinal text.\n\n[Rollout](attachments/video.mp4)\n\n[Gallery](attachments/galleries/Gallery.md)\n\n[Interactive plot](attachments/plots/chart.html)\n\n![Missing figure](attachments/missing.png)\n`;
  atomicWrite(liveFile, old);
  atomicWrite(path.join(media, 'video.mp4'), Buffer.from('test-video-range'));
  const htmlFile = path.join(media, 'plots/chart.html');
  const html = '<!doctype html><output></output><script>document.querySelector("output").textContent="Rendered";</script>';
  atomicWrite(htmlFile, html);
  atomicWrite(path.join(media, 'unlinked.html'), html);
  atomicWrite(path.join(path.dirname(liveFile), 'outside.html'), html);
  const galleryFile = path.join(media, 'galleries/Gallery.md');
  atomicWrite(galleryFile, '# Archived gallery\n\n[Case](Case.md)\n\n[Outside](../../outside.png)\n\n<script>alert(1)</script>\n');
  atomicWrite(path.join(media, 'galleries/Case.md'), '# Case A\n\n![Figure](../figure.png)\n\n[Gallery](Gallery.md)\n');
  atomicWrite(path.join(media, 'figure.png'), 'original gallery figure');

  const progress = await post('progress', run);
  assert.equal(progress.progress, '1/8');
  const htmlQuery = '?asset=attachments%2Fplots%2Fchart.html';
  const reportRoute = '/general/' + reserve.runId + '/live';
  const liveHtml = await get(reportRoute + htmlQuery);
  assert.equal(liveHtml.status, 200);
  assert.match(liveHtml.headers.get('content-type'), /^text\/html/);
  assert.match(liveHtml.headers.get('content-security-policy'), /sandbox allow-scripts;/);
  assert.match(liveHtml.headers.get('content-security-policy'), /default-src 'none'/);
  assert.doesNotMatch(liveHtml.headers.get('content-security-policy'), /allow-same-origin/);
  assert.equal(liveHtml.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(await liveHtml.text(), html);
  assert.equal((await fetch(base + reportRoute + htmlQuery)).status, 401);
  assert.equal((await get(reportRoute + '?asset=outside.html')).status, 403);
  assert.equal((await get(reportRoute + '?asset=..%2Fattachments%2Fplots%2Fchart.html')).status, 403);
  const complete = await write('status', { ...run, status: 'completed', eventAt: '2026-11-12T05:30:00Z', finalReportHash: digest(final) });
  assert.equal(complete.archivePending, true);
  assert.equal((await post('progress', run)).archivePending, true);
  await post('publish', { ...run, markdown: old }, 409);
  assert.equal(fs.readFileSync(liveFile, 'utf8'), old);
  const archived = await post('publish', { ...run, markdown: final });
  assert.equal(archived.archivePending, false);
  assert.equal(archived.progressArchive.date, '2026-11-12');
  assert.equal(archived.progressArchive.provenance, 'completed');
  assert.equal(archived.hasVersionHistory, false);
  const revision = archived.progressArchive.revision;
  await post('publish', { ...run, markdown: `# ${title}\n\n8/8\n\nWould overwrite the archived run's working file.\n` }, 409);
  assert.equal(fs.readFileSync(liveFile, 'utf8'), final);
  assert.equal((await post('publish', { ...run, markdown: final })).progressArchive.revision, revision);
  await write('analysis', { title, markdown: final, expectedAnalysis: null }, 422);

  const archiveFolder = path.join(root, 'content/_experiment-archive/general/2026-11-12', reserve.runId, 'progress', revision);
  const namedArchive = path.join(archiveFolder, title + '.md');
  const legacyArchive = path.join(archiveFolder, 'report.md');
  assert.equal(fs.readFileSync(namedArchive, 'utf8'), final);
  fs.renameSync(namedArchive, legacyArchive);
  assert.match((await (await get('')).json()).items[0].progressFilePath, /\/report\.md$/);
  assert.deepEqual(await post('report-name-backfill', {}), { working: 0, archived: 1, unavailable: 0 });
  assert.deepEqual(await post('report-name-backfill', {}), { working: 0, archived: 0, unavailable: 0 });
  assert.equal(fs.readFileSync(legacyArchive, 'utf8'), final);
  assert.equal(fs.readFileSync(namedArchive, 'utf8'), final);
  atomicWrite(liveFile, old);
  const route = '/general/' + reserve.runId + '/live';
  const render = await (await get(route)).json();
  assert.equal(render.archived, true);
  assert.equal(render.journalId, archived.journalId);
  assert.match(render.html, /<video /);
  assert.match(render.html, /Final text/);
  assert.match(render.html, /asset=attachments%2Fplots%2Fchart.html.*Interactive plot/);
  atomicWrite(htmlFile, 'New working plot');
  const archivedHtml = await get(route + htmlQuery + '&revision=' + revision, { Range: 'bytes=0-3' });
  assert.equal(archivedHtml.status, 200);
  assert.match(archivedHtml.headers.get('content-security-policy'), /sandbox allow-scripts;/);
  assert.equal(await archivedHtml.text(), html);
  assert.equal((await get(route + '?asset=attachments%2Funlinked.html')).status, 404);
  assert.deepEqual(render.warnings, [{ path: 'attachments/missing.png', reason: 'missing' }]);
  const range = await get(route + '?asset=attachments%2Fvideo.mp4&revision=' + revision, { Range: 'bytes=0-3' });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'test');
  assert.equal((await get(route + '?asset=..%2F..%2Fvideo.mp4')).status, 403);
  const galleryUrl = route + '?asset=attachments%2Fgalleries%2FGallery.md&view=report&revision=' + revision;
  assert.match(render.html, /#\/journal\/report\/[^"]+asset=attachments%2Fgalleries%2FGallery.md/);
  atomicWrite(galleryFile, '# Changed gallery\n');
  atomicWrite(path.join(media, 'figure.png'), 'new working figure');
  const archivedGallery = await (await get(galleryUrl)).json();
  assert.match(archivedGallery.html, /Archived gallery/);
  assert.doesNotMatch(archivedGallery.html, /Changed gallery|<script|asset=outside/);
  const caseGallery = await (await get(galleryUrl.replace('Gallery.md', 'Case.md'))).json();
  assert.match(caseGallery.html, /Case A/);
  assert.match(caseGallery.html, /asset=attachments%2Ffigure.png/);
  const figureUrl = route + '?asset=attachments%2Ffigure.png&revision=' + revision;
  assert.equal(await (await get(figureUrl)).text(), 'original gallery figure');
  assert.equal((await get(galleryUrl.replace('Gallery.md', 'Unarchived.md'))).status, 404);
  assert.equal((await get(route + '?asset=_bundle.md&view=report')).status, 403);
  // An old gallery reference stays on its own revision when the report is revised.
  assert.equal(fs.readFileSync(path.join(archiveFolder, 'attachments/galleries/Gallery.md'), 'utf8').startsWith('# Archived gallery'), true);

  const revised = final.replace('Final text.', 'Corrected final text.');
  await write('archive', { title, markdown: revised, expectedArchive: 'a'.repeat(64) }, 409);
  fs.unlinkSync(path.join(media, 'video.mp4'));
  const updated = await write('archive', { title, markdown: revised, expectedArchive: revision });
  assert.notEqual(updated.progressArchive.revision, revision);
  assert.equal(updated.hasVersionHistory, true);
  assert.match((await (await get(route)).json()).html, /Corrected final text/);
  const originalAnalysis = await write('analysis', { title, markdown: `# ${title}\n\nOriginal analysis.\n`, expectedAnalysis: null });
  const correctedAnalysis = await write('analysis', { title, markdown: `# ${title}\n\nCorrected analysis.\n`, expectedAnalysis: originalAnalysis.analysis });
  await write('archive', { title, markdown: `# ${title}\n\nAnalysis of 8/8 trials.\n`, expectedArchive: updated.progressArchive.revision }, 422);
  const historyRoute = '/general/' + reserve.runId + '/history';
  const history = await (await get(historyRoute)).json();
  assert.deepEqual(history.progress.map(item => item.revision), [updated.progressArchive.revision, revision]);
  assert.deepEqual(history.analysis.map(item => item.revision), [correctedAnalysis.analysis, originalAnalysis.analysis]);
  for (const versions of [history.progress, history.analysis]) {
    assert.deepEqual(versions.map(item => item.current), [true, false]);
    assert.ok(versions.every(item => item.available && item.capturedAt === '2026-11-12T05:30:00.000Z'));
  }
  const previousUrl = route + '?revision=' + revision;
  const previousResponse = await get(previousUrl);
  const previousTag = previousResponse.headers.get('etag');
  const oldReport = await previousResponse.json();
  assert.equal((await get(previousUrl, { 'If-None-Match': previousTag })).status, 304);
  assert.equal(oldReport.previousVersion, true);
  assert.equal(oldReport.journalId, updated.journalId);
  const analysisReport = await (await get('/general/' + reserve.runId + '/analysis')).json();
  assert.equal(analysisReport.journalId, updated.journalId);
  assert.equal(updated.journalId, 'General_J1');
  assert.equal(correctedAnalysis.journalId, updated.journalId);
  assert.equal(oldReport.capturedAt, history.progress[1].capturedAt);
  assert.match(oldReport.html, /Final text/);
  const publication = path.join(archiveFolder, '_publication.md');
  fs.unlinkSync(publication);
  assert.equal((await (await get(historyRoute)).json()).progress[1].capturedAt, null);
  const missingDate = await get(previousUrl, { 'If-None-Match': previousTag });
  assert.equal(missingDate.status, 200);
  const missingDateTag = missingDate.headers.get('etag');
  const withoutPublication = await missingDate.json();
  assert.equal(withoutPublication.capturedAt, undefined);
  assert.equal(withoutPublication.html, oldReport.html);
  assert.equal((await post('history-backfill', {})).versions, 1);
  const recovered = (await (await get(historyRoute)).json()).progress[1];
  assert.ok(recovered.capturedAt);
  assert.equal(recovered.provenance, 'recovered');
  const recoveredReport = await get(previousUrl, { 'If-None-Match': missingDateTag });
  assert.equal(recoveredReport.status, 200);
  assert.equal((await recoveredReport.json()).capturedAt, recovered.capturedAt);
  assert.equal((await post('history-backfill', {})).versions, 0);
  assert.equal((await post('read', { title, artifact: 'final', revision })).markdown, final);
  const latest = await post('read', { title, artifact: 'final' });
  assert.equal(latest.markdown, revised);
  assert.match((await (await get(route + '?asset=attachments%2Fvideo.mp4')).text()), /test-video-range/);
  const summary = '?view=summary&status=completed';
  let recordReads = 0;
  const readFile = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    if (typeof file === 'string' && file.includes('/content/_experiment-journal/')) recordReads++;
    return readFile.call(this, file, ...args);
  };
  try {
    const response = await get(summary);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.items.length, 1);
    assert.equal(result.days[0].projects.general, 1);
    assert.equal((await get(summary, { 'If-None-Match': response.headers.get('etag') })).status, 304);
    assert.equal(recordReads, 0);
  } finally { fs.readFileSync = readFile; }
});

test('the summary includes every experiment for today and paginates earlier days', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-today-'));
  const today = '2026-11-17', yesterday = '2026-11-16';
  for (const date of [today, yesterday]) {
    for (let i = 0; i < 52; i++) {
      const id = randomUUID(), eventAt = `${date}T16:00:00.000Z`;
      const row = { type: 'experiment-journal', id, project: 'general', title: `Run ${date} ${i}`, status: 'running',
        submittedAt: eventAt, launchedAt: eventAt, eventAt, progress: null, progressVerifiedAt: null, progressWarning: false, analysis: null };
      atomicWrite(path.join(root, 'content/_experiment-journal/general', id + '.md'), matter.stringify('', row));
    }
  }
  const app = await startNotebook({ root, port: 0, journalCombined: false, journalNow: () => new Date('2026-11-17T16:00:00Z') });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const query = async filters => {
    const params = new URLSearchParams({ project: 'general', ...filters });
    const res = await fetch(`http://127.0.0.1:${app.port}/api/experiment-journal?${params}`,
      { headers: { Authorization: 'Bearer ' + app.localKey } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const summary = await query({ view: 'summary' });
  assert.equal(summary.today, today);
  assert.equal(summary.items.filter(row => row.date === today).length, 52);
  assert.equal(summary.items.filter(row => row.date === yesterday).length, 50);
  const later = await query({ view: 'page', from: yesterday, to: yesterday, offset: '50' });
  assert.equal(later.total, 52);
  assert.equal(later.items.length, 2);
  const expanded = await query({ view: 'page', from: yesterday, to: yesterday, pages: '2' });
  assert.equal(expanded.items.length, 52);
  assert.equal(new Set(expanded.items.map(row => row.id)).size, 52);
});

test('filename migration preserves live paths for active legacy runs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-legacy-paths-'));
  const app = await startNotebook({ root, port: 0, journalCombined: false, journalNow: () => new Date('2026-11-12T16:00:00Z') });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.port}/api/experiment-journal/`;
  const headers = { Authorization: 'Bearer ' + app.localKey, 'Content-Type': 'application/json' };
  async function post(action, body) {
    const response = await fetch(base + action, { method: 'POST', headers, body: JSON.stringify(['read', 'progress', 'report-name-backfill'].includes(action) ? body : { requestId: randomUUID(), ...body }) });
    const data = await response.json();
    assert.ok(response.ok, data.error);
    return data;
  }
  const title = 'Legacy / Trial: Seed 1', project = 'general', date = '2026-11-12';
  const reserve = await post('reserve', { title, project });
  const receiptPath = path.join(root, '.state/experiment-journal/titles', fs.readdirSync(path.join(root, '.state/experiment-journal/titles'))[0]);
  const receipt = JSON.parse(fs.readFileSync(receiptPath));
  delete receipt.namedLive;
  atomicWrite(receiptPath, JSON.stringify(receipt));

  const run = { title, runId: reserve.runId };
  await post('status', { ...run, status: 'running', eventAt: date + 'T16:01:00Z' });
  const oldPath = `.state/experiment-reports/${date}/${run.runId}/live.md`;
  const namedPath = `.state/experiment-reports/${date}/${run.runId}/Legacy - Trial: Seed 1.md`;
  const raw = `# ${title}\n\n1/2\n`;
  atomicWrite(path.join(root, oldPath), raw);
  assert.equal((await post('read', { title })).livePath, oldPath);
  assert.equal((await post('report-name-backfill', {})).working, 0);
  assert.equal((await post('progress', run)).progress, '1/2');
  const failed = await post('status', { ...run, status: 'failed', eventAt: date + 'T16:02:00Z' });
  assert.equal(failed.status, 'failed');
  assert.equal((await post('report-name-backfill', {})).working, 1);
  assert.equal((await post('report-name-backfill', {})).working, 0);
  assert.equal((await post('read', { title, artifact: 'live' })).livePath, namedPath);
  assert.equal(fs.readFileSync(path.join(root, namedPath), 'utf8'), raw);
  assert.equal(fs.readFileSync(path.join(root, oldPath), 'utf8'), raw);
});


test('journal IDs backfill oldest first, persist in Markdown, and advance independently per project', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-ids-'));
  const store = { content: path.join(root, 'content'), state: path.join(root, 'state'),
    codes: { prefix: project => ({ 'sample-project': 'SampleProject', demo: 'DEMO' })[project] } };
  const journal = new ExperimentJournal(store);
  let reopened;
  t.after(() => { journal.index.flush(); reopened?.index.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  function legacy(title, project, day) {
    const launchedAt = `2026-11-${day}T16:00:00.000Z`;
    return { id: randomUUID(), project, title, status: 'running', launchedAt, submittedAt: launchedAt, eventAt: launchedAt,
      progress: '1/2', progressVerifiedAt: null, progressWarning: false, analysis: null, comment: 'Keep this comment.' };
  }
  const later = journal.save(legacy('Later', 'sample-project', '13'));
  const earlier = journal.save(legacy('Earlier', 'sample-project', '12'));
  const older = journal.save(legacy('Older', 'demo', '10'));
  assert.equal(journal.row(earlier.project, earlier.id).journalId, undefined);
  assert.deepEqual(journal.assignJournalIds('sample-project'), { assigned: 2 });
  assert.deepEqual(journal.assignJournalIds('demo'), { assigned: 1 });
  assert.deepEqual(journal.assignJournalIds('sample-project'), { assigned: 0 });
  journal.index.flush();
  reopened = new ExperimentJournal(store);
  assert.deepEqual(reopened.row(earlier.project, earlier.id), { ...earlier, journalId: 'SampleProject_J1' });
  assert.equal(reopened.row(later.project, later.id).journalId, 'SampleProject_J2');
  assert.equal(reopened.row(older.project, older.id).journalId, 'DEMO_J1');
  const next = legacy('New registration', 'sample-project', '14');
  const started = reopened.status({ id: next.id, project: next.project, title: next.title, published: false },
    { status: 'running', eventAt: next.eventAt });
  assert.equal(started.journalId, 'SampleProject_J3');
});

test('one journal report preserves both sections, media and historical revisions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-combined-journal-'));
  const owner = 'owner@fixture';
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({ owner, members: {} }));
  const app = await startNotebook({ root, port: 0, journalNow: () => new Date('2026-11-21T15:00:00Z') });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.port}/api/experiment-journal`;
  const headers = { 'Tailscale-User-Login': owner };
  const post = async (action, body, status = 200) => {
    const response = await fetch(base + '/' + action, { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID(), ...body,
        ...(['read', 'publish', 'progress', 'combined-backfill'].includes(action) && { requestId: undefined }) }) });
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    return result;
  };
  const title = 'Unified report · 5 trials', project = 'general';
  const { runId, livePath, reportPath, mediaPath } = await post('reserve', { title, project });
  assert.equal(path.basename(reportPath), title + '.md');
  assert.notEqual(livePath, reportPath);
  const run = { title, runId };
  const get = (artifact = 'report', revision) => post('read', { title, artifact, revision });
  await post('status', { ...run, status: 'running', eventAt: '2026-11-21T15:00:02Z' });
  const image = path.join(root, mediaPath, 'same image.png');
  atomicWrite(image, 'live bytes');
  const progress = (n, label) => `# ${title}\n\nComplete/total: ${n}/5 · Estimated finish: 11:00 ET\n\n## Sample\n\n${label} ![live](attachments/same%20image.png)\n`;
  atomicWrite(path.join(root, livePath), progress(1, 'First sample.'));
  await post('progress', run);
  // A report created before this release remains editable through the same API.
  atomicWrite(path.join(root, reportPath), progress(1, 'First sample.')
    .replace('## Sample', '## Live\n\n### Sample') + '\n## Analysis\n');
  atomicWrite(image, 'analysis bytes');
  const analysis = await post('analysis', { title, expectedAnalysis: null,
    markdown: `# ${title}\n\n## Findings\n\nFirst interpretation. ![analysis](<attachments/same image.png>)\n` });
  atomicWrite(image, 'final live bytes');
  const final = await post('publish', { ...run, markdown: progress(5, 'Final sample.') });
  const working = await get();
  assert.match(working.markdown, /^# Unified[^\n]+\n\nComplete\/total: 5\/5[^\n]*\n\n## Sample\n/);
  assert.match(working.markdown, /Final sample[\s\S]+<!-- notebook:analysis -->\n\n## Findings/);
  assert.doesNotMatch(working.markdown, /^## (Live|Analysis)$/m);
  assert.doesNotMatch((await get('live')).markdown, /First interpretation/);
  assert.doesNotMatch((await get('analysis')).markdown, /Final sample/);
  assert.equal(working.markdown, fs.readFileSync(path.join(root, reportPath), 'utf8'));
  assert.match(working.markdown, /First interpretation/);
  const completed = await post('status', { ...run, status: 'completed', eventAt: '2026-11-21T15:02:00Z', finalReportHash: final.liveReportHash });
  assert.equal(completed.archivePending, false);
  const star = await post('star', { title, starred: true });
  const noted = await post('comment', { title, comment: 'Review this run.', expectedComment: star.commentHash });
  assert.equal(noted.starred, true);
  assert.equal(noted.reportArchive.revision, completed.reportArchive.revision);
  const details = await fetch(`${base}/${project}/${runId}/details`, { headers }).then(r => r.json());
  assert.equal(details.authority, true);
  assert.equal(details.starred, true);
  assert.equal(details.comment, 'Review this run.');
  assert.equal(details.mark, 'star');
  for (const invalid of [{}, { mark: 'other' }, { mark: 'check', starred: true }]) {
    await post('star', { title, ...invalid }, 422);
  }
  for (const mark of ['check', 'minus', 'cross', 'none', 'star']) {
    const saved = await post('star', { title, mark });
    assert.equal(saved.mark, mark);
    assert.equal(saved.starred, mark === 'star');
    assert.equal(saved.reportArchive.revision, completed.reportArchive.revision);
    const fresh = await fetch(`${base}/${project}/${runId}/details`, { headers }).then(r => r.json());
    assert.equal(fresh.mark, mark);
    assert.equal(fresh.comment, details.comment);
    assert.equal((await get()).mark, mark);
  }
  assert.equal((await post('star', { title, starred: false })).comment, details.comment);
  const prior = completed.reportArchive.revision;
  const finalBefore = await get('final');
  assert.equal((await fetch(`${base}/${project}/${runId}/report?asset=attachments%2Fsame%2520image.png`, { headers }).then(r => r.text())), 'final live bytes');
  const analysisAsset = /\(attachments\/analysis-[^)]+\)/.exec(working.markdown)[0].slice(1, -1);
  assert.equal(await fetch(`${base}/${project}/${runId}/report?` + new URLSearchParams({ asset: analysisAsset }), { headers }).then(r => r.text()), 'analysis bytes');
  const next = await post('analysis', { title, expectedAnalysis: analysis.analysis, markdown: 'New interpretation.' });
  assert.notEqual(next.reportArchive.revision, prior);
  assert.equal((await get('final')).markdown, finalBefore.markdown);
  assert.match((await get('report', prior)).markdown, /First interpretation/);
  assert.match((await get()).markdown, /New interpretation/);
  await post('analysis', { title, expectedAnalysis: analysis.analysis, markdown: 'Stale interpretation.' }, 409);
  await post('publish', { ...run, markdown: progress(5, 'Unapproved rewrite.') }, 409);
  const corrected = await post('archive', { title, expectedArchive: next.progressArchive.revision, markdown: progress(5, 'Corrected live sample.') });
  assert.match((await get()).markdown, /Corrected live sample[\s\S]+New interpretation/);
  const history = await fetch(`${base}/${project}/${runId}/history`, { headers }).then(r => r.json());
  assert.equal(history.report[0].revision, corrected.reportArchive.revision);
  assert.deepEqual(new Set(history.report.map(item => item.change)), new Set(['live', 'analysis']));
  const rendered = await fetch(`${base}/${project}/${runId}/report`, { headers }).then(r => r.json());
  assert.doesNotMatch(rendered.html, /<h2[^>]*>(Live|Analysis)<\/h2>|notebook:analysis/);
  assert.match(rendered.html, /<h2[^>]*>Sample<\/h2>[\s\S]+Corrected live sample[\s\S]+<hr[^>]*class="journal-analysis-start"[^>]*>[\s\S]+New interpretation/);
});

test('notebook search combines accessible Journal titles and IDs with ordinary notes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-journal-search-'));
  const owner = 'owner@fixture';
  const reader = 'reader@fixture';
  atomicWrite(path.join(root, 'config/access.json'), JSON.stringify({
    owner, members: { [reader]: { role: 'reader', projects: ['inbox'] } },
  }));
  const app = await startNotebook({ root, port: 0 });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.port}/api`;
  const post = async (route, body) => {
    const response = await fetch(base + route, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Tailscale-User-Login': owner, 'Content-Type': 'application/json' } });
    const data = await response.json();
    assert.ok(response.ok, data.error);
    return data;
  };
  const title = 'Spectrum — Sample Tracking with Trial 702';
  const project = 'general';
  const reserve = await post('/experiment-journal/reserve', { title, project, requestId: randomUUID() });
  const row = await post('/experiment-journal/status', { title, runId: reserve.runId, status: 'running',
    eventAt: new Date().toISOString(), requestId: randomUUID() });
  const note = await post('/notes', { title: 'Spectrum tuning', project, body: 'Controller notes.' });
  const search = async (query, login = owner) => {
    const response = await fetch(base + '/search?' + new URLSearchParams({ q: query }), { headers: { 'Tailscale-User-Login': login } });
    assert.ok(response.ok);
    return response.json();
  };
  assert.deepEqual(new Set((await search('spectrum')).map(item => item.id)), new Set([row.id, note.id]));
  assert.deepEqual((await search('702 spectrum TRACKING')).map(item => item.id), [row.id]);
  for (const query of [row.journalId, 'j1', '1']) {
    const [item, ...otherItems] = await search(query);
    assert.equal(item.kind, 'journal');
    assert.deepEqual(otherItems, []);
    assert.equal(item.id, row.id);
    assert.equal(item.title, title);
    assert.match(item.reportUrl, /\/report$/);
  }
  assert.deepEqual(await search('spectrum', reader), []);
  assert.deepEqual(await search(row.journalId, reader), []);
  assert.deepEqual(await search('totally absent'), []);
});

test('direct publishing survives restart, absent inputs and later staged updates with the same fraction', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-staged-'));
  let journal = new ExperimentJournal(new NotebookStore(root));
  t.after(() => { journal.index.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const launch = title => {
    const receipt = journal.reserve({ project: 'general', title, requestId: randomUUID() }, { login: 'test' });
    journal.createMediaDirectory(receipt);
    const row = journal.status(receipt, { status: 'running', eventAt: '2026-11-21T15:00:01Z' });
    return {
      receipt, current: () => journal.row('general', row.id),
      file: path.join(root, journal.livePath(row)),
      body: text => '# ' + title + '\n\nComplete/total: 5/5\n\n' + text + '\n',
    };
  };
  const a = launch('Revision order'), b = launch('Missing input'), c = launch('Delayed file');
  atomicWrite(a.file, a.body('Old'));
  journal.progress(a.current());
  journal.publish(a.current(), a.body('New'));
  journal.publish(b.current(), b.body('Direct'));
  const final = c.body('Ready');
  atomicWrite(c.file, c.body('Interim'));
  journal.status(c.receipt, { status: 'completed', eventAt: '2026-11-21T15:10:01Z', finalReportHash: digest(final) });
  journal.index.flush();
  journal = new ExperimentJournal(new NotebookStore(root));
  journal.refresh(['general']);
  assert.equal(a.current().liveSectionHash, digest(a.body('New')));
  assert.equal(b.current().liveSectionHash, digest(b.body('Direct')));
  assert.ok(!c.current().reportArchive);
  atomicWrite(a.file, a.body('Later'));
  atomicWrite(c.file, final);
  journal.refresh(['general']);
  assert.equal(a.current().liveSectionHash, digest(a.body('Later')));
  assert.equal(c.current().finalReportHash, digest(final));
  assert.ok(c.current().reportArchive);
  atomicWrite(a.file, a.body('Invalid').replace('5/5', '6/5'));
  journal.refresh(['general']);
  assert.equal(a.current().progressWarning, true);
  assert.equal(a.current().liveSectionHash, digest(a.body('Later')));
  assert.throws(() => journal.progress(a.current()), { status: 422 });
  atomicWrite(a.file, a.body('Latest'));
  journal.refresh(['general']);
  assert.equal(a.current().progressWarning, false);
  assert.equal(a.current().liveSectionHash, digest(a.body('Latest')));
});
