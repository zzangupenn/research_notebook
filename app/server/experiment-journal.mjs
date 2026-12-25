import fs from 'node:fs';
import { entryHighlights } from './highlights.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail } from './storage.mjs';
import { validDeadline } from '../todos.mjs';
import { journalMarks, journalMark, experimentReportFilename, experimentTitleKey, journalDay, journalIdLookupPattern, journalIdSuffixPattern, journalNoteFilename, journalNotePath, journalNoteLimit, journalStatuses, journalTimezone, previousJournalDay } from '../experiment-journal.mjs';

import { combinedMarkdown, combinedPreview, combinedSections, reportMediaTree, scopeReportMedia, sectionBody } from './experiment-report.mjs';
import { createOrbitReader } from './journal-orbit.mjs';
import { JournalIndex } from './experiment-journal-index.mjs';
import { ExperimentArchive, journalId as uuid, journalProject as slug, journalHash as sha, maxReportMarkdown as maxMarkdown, maxCombinedMarkdown, copyAsset, protectedReportPath, referencedAssets, reportAsset, reportHtmlType, reportMarkdownType, readReportFile } from './experiment-archive.mjs';

// Report HTML can run inline visualization scripts in an opaque browser origin.
const reportHtmlPolicy = [
  'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:',
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

const timestamp = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/;
const maxComment = 4000;
const archiveAsset = relative => reportAsset(relative.split('/').map(encodeURIComponent).join('/'));
const reportTextKey = text => text.replaceAll('\r\n', '\n').trim();
const primaryNotebookRoot = process.env.NOTEBOOK_PRIMARY_ROOT || process.env.NOTEBOOK_ROOT || process.cwd();
const transitions = {
  queued: ['queued', 'running', 'completed', 'failed', 'canceled'],
  running: ['running', 'completed', 'failed', 'canceled'],
  completed: ['completed'], failed: ['failed'], canceled: ['canceled'],
};
const titleField = z.string().min(1).max(240);
const journalIdPattern = /^[A-Za-z][A-Za-z0-9]{0,31}_J([1-9][0-9]*)$/;
const journalIdNumber = value => Number(journalIdPattern.exec(value)?.[1]);
const requestId = z.string().min(8).max(160);
const eventAt = z.string().max(35);
export const journalInputs = {
  list: { project: z.string().regex(slug).optional(), idSuffix: z.string().trim().regex(journalIdSuffixPattern).optional().describe('Journal ID suffix, such as J122. Returns all matches within accessible projects.'), from: z.string().max(10).optional(), to: z.string().max(10).optional(), status: z.enum(['all', 'active', ...journalStatuses]).optional(), limit: z.number().int().min(1).max(100).default(50), offset: z.number().int().min(0).default(0) },
  read: { title: titleField.optional(), journalId: z.string().trim().max(50).regex(journalIdLookupPattern).optional(), artifact: z.enum(['live', 'final', 'analysis', 'report']).optional(), revision: z.string().regex(sha).optional() },
  reserve: { title: titleField, project: z.string().regex(slug), requestId },
  release: { title: titleField, runId: z.string().regex(uuid), requestId },
  status: { title: titleField, runId: z.string().regex(uuid), status: z.enum(journalStatuses), eventAt, launchedAt: eventAt.optional(), finalReportHash: z.string().regex(sha).optional(), requestId },
  analysis: { title: titleField, markdown: z.string().min(1).max(maxMarkdown), expectedAnalysis: z.string().regex(sha).nullable(), requestId },
  archive: { title: titleField, markdown: z.string().min(1).max(maxMarkdown), expectedArchive: z.string().regex(sha).nullable(), requestId },
  star: { title: titleField, mark: z.enum(journalMarks).optional(), starred: z.boolean().optional(), requestId },
  comment: { title: titleField, comment: z.string().max(maxComment), expectedComment: z.string().regex(sha), requestId },
  progress: { title: titleField, runId: z.string().regex(uuid) },
  publish: { title: titleField, runId: z.string().regex(uuid), markdown: z.string().min(1).max(maxMarkdown) },
};
function parseInput(action, input) {
  if (!Object.hasOwn(journalInputs, action)) fail(404, 'Unknown journal action.');
  const parsed = z.strictObject(journalInputs[action]).safeParse(input);
  if (!parsed.success) fail(422, parsed.error.issues.map(issue => `${issue.path.join('.') || 'Input'}: ${issue.message}`).join(' '));
  if (action === 'star' && (parsed.data.mark === undefined) === (parsed.data.starred === undefined)) {
    fail(422, 'Specify exactly one journal mark or legacy star value.');
  }
  return parsed.data;
}

function canonicalTime(value) {
  const match = typeof value === 'string' && value.match(timestamp);
  if (!match || !validDeadline(match[1]) || !Number.isFinite(Date.parse(value))) fail(422, 'Use an ISO timestamp with seconds and a UTC offset.');
  return new Date(value).toISOString();
}
function validateTitle(title) {
  if (!experimentTitleKey(title) || title !== title.trim() || /[\r\n\p{Cc}]/u.test(title) || /\s+#+$/.test(title)) fail(422, 'Use a single-line experiment title without surrounding whitespace or Markdown closing hashes.');
}
function reportLines(raw) { return matter(raw).content.trimStart().split(/\r?\n/); }
function reportBody(raw, title) {
  const [heading, ...body] = reportLines(raw);
  if (heading !== '# ' + title) fail(422, 'The Markdown must start with the exact experiment title as its first-level heading.');
  return body;
}
export function reportFraction(raw, title) {
  const line = reportBody(raw, title).find(value => value.trim()) || '';
  if (/^\s*(?:\*{1,2})?analysis\b/i.test(line)) fail(422, 'Use journal analysis to attach analysis Markdown separately.');
  const labeled = line.match(/^\s*(?:\*\*)?(?:complete(?:d)?\s*\/\s*total|progress)\s*:/i);
  const primary = labeled ? line.slice(labeled[0].length).split(/[;|]/, 1)[0] : line;
  const matches = [...primary.matchAll(/(?<![\d,/])(\d{1,3}(?:,\d{3})+|\d+)\s*\/\s*(\d{1,3}(?:,\d{3})+|\d+)(?![\d,/])/g)];
  // Older reports put secondary measurements after a labeled primary count
  // and its units. Keep rejecting unlabeled sums, dates and competing counts.
  const namedPrimary = labeled && matches.length > 1
    && /^\s*(?:\*\*)?$/.test(primary.slice(0, matches[0].index))
    && /^(?:\*\*)?\s+[\p{L}][\p{L} -]*(?:[.(]|\band\b)/u.test(primary.slice(matches[0].index + matches[0][0].length));
  if (matches.length !== 1 && !namedPrimary) fail(422, 'The first line under the title must identify one primary finished/total fraction.');
  const [finishedText, totalText] = matches[0].slice(1);
  const [finished, total] = [finishedText, totalText].map(value => Number(value.replaceAll(',', '')));
  if (!Number.isSafeInteger(finished) || !Number.isSafeInteger(total) || total < 1 || finished > total) fail(422, 'The progress fraction is outside its valid range.');
  return `${finishedText}/${totalText}`;
}

function archivePointer(value) {
  if (!value || typeof value !== 'object' || !validDeadline(value.date) || !sha.test(value.revision || '')
    || !['completed', 'analysis', 'revision', 'backfill'].includes(value.provenance)
    || canonicalTime(value.capturedAt) !== value.capturedAt) fail(422, 'Invalid journal archive reference.');
  return { date: value.date, revision: value.revision, capturedAt: value.capturedAt, provenance: value.provenance };
}

export function journalReplicaPath(name) {
  if (!name.startsWith('content/_experiment-journal/')) return null;
  const match = name.match(/^content\/_experiment-journal\/([^/]+)\/([^/]+)\.md$/);
  if (!match || !slug.test(match[1]) || !uuid.test(match[2])) fail(422, 'Invalid experiment journal record path.');
  return { project: match[1], id: match[2] };
}
export function decodeJournal(bytes, project, id) {
  if (!uuid.test(id) || !slug.test(project) || Buffer.byteLength(bytes) > 32 * 1024) fail(422, 'Invalid experiment journal record path or size.');
  const { data, content } = matter(bytes.toString());
  const { type, title, status, submittedAt, launchedAt, eventAt, progress, progressVerifiedAt, progressWarning, analysis } = data;
  if (type !== 'experiment-journal' || data.id !== id || data.project !== project || typeof title !== 'string' || title.length > 240 ||
      !journalStatuses.includes(status) || (status === 'queued' && launchedAt !== null) ||
      (['running', 'completed'].includes(status) && launchedAt === null) ||
      (progress !== null && (typeof progress !== 'string' || !/^[\d,]+\/[\d,]+$/.test(progress))) ||
      (analysis !== null && (typeof analysis !== 'string' || !sha.test(analysis))) || typeof progressWarning !== 'boolean' ||
      content.trimEnd().length > maxComment) fail(422, 'Invalid experiment journal record.');
  validateTitle(title);
  for (const value of [submittedAt, eventAt, ...(launchedAt === null ? [] : [launchedAt]), ...(progressVerifiedAt === null ? [] : [progressVerifiedAt])]) {
    if (canonicalTime(value) !== value) fail(422, 'Experiment journal timestamps must be stored in UTC.');
  }
  const row = { id, project, title, status, submittedAt, launchedAt, eventAt, progress, progressVerifiedAt, progressWarning, analysis, comment: content.trimEnd() };
  if (data.starred !== undefined && typeof data.starred !== 'boolean') fail(422, 'Invalid journal star.');
  if (data.mark !== undefined && (!journalMarks.includes(data.mark) || data.starred)) fail(422, 'Invalid journal mark.');
  if (data.starred || data.mark === 'star') row.starred = true;
  else if (data.mark && data.mark !== 'none') row.mark = data.mark;
  if (data.journalId !== undefined) {
    if (typeof data.journalId !== 'string' || !Number.isSafeInteger(journalIdNumber(data.journalId))) fail(422, 'Invalid experiment journal ID.');
    row.journalId = data.journalId;
  }
  if (data.namedLive !== undefined) {
    if (data.namedLive !== true) fail(422, 'Invalid working report filename policy.');
    row.namedLive = true;
  }
  if (data.reportFormat !== undefined) {
    if (data.reportFormat !== 'combined') fail(422, 'Invalid journal report format.');
    row.reportFormat = data.reportFormat;
  }
  for (const field of ['liveSectionHash', 'liveContentHash', 'supersededInput']) {
    if (data[field] === undefined) continue;
    if (!sha.test(data[field] || '')) fail(422, 'Invalid live section revision.');
    row[field] = data[field];
  }
  if (data.reportArchive !== undefined) {
    if (status !== 'completed' || row.reportFormat !== 'combined') fail(422, 'Invalid combined report archive.');
    row.reportArchive = archivePointer(data.reportArchive);
  }
  if (data.workDate !== undefined) {
    if (!validDeadline(data.workDate)) fail(422, 'Invalid managed report date.');
    row.workDate = data.workDate;
  }
  if (data.finalReportHash !== undefined) {
    if (status !== 'completed' || (data.finalReportHash !== null && !sha.test(data.finalReportHash))) fail(422, 'Invalid final report hash.');
    row.finalReportHash = data.finalReportHash;
  }
  if (data.progressArchive !== undefined) {
    if (status !== 'completed') fail(422, 'A final report requires a completed run.');
    row.progressArchive = archivePointer(data.progressArchive);
  }
  if (data.analysisArchive !== undefined) {
    row.analysisArchive = archivePointer(data.analysisArchive);
    if (row.reportFormat !== 'combined' && row.analysisArchive.revision !== analysis) fail(422, 'The analysis archive does not match the journal row.');
  }
  return row;
}

export class ExperimentJournal {
  constructor(store, { now = () => new Date(), combined = true } = {}) {
    this.store = store;
    this.now = now;
    this.combined = combined;
    this.receipts = path.join(store.state, 'experiment-journal', 'titles');
    this.reports = path.join(store.state, 'experiment-reports');
    this.verified = new Map();
    this.index = new JournalIndex(path.join(store.content, '_experiment-journal'), store.state, decodeJournal);
    this.archive = new ExperimentArchive(store.content);
  }
  folder(project) { return path.join(this.store.content, '_experiment-journal', project); }
  rowFile(project, id) { return path.join(this.folder(project), id + '.md'); }
  titleFile(title) { return path.join(this.receipts, digest(experimentTitleKey(title)) + '.json'); }
  receipt(title) {
    try { return JSON.parse(fs.readFileSync(this.titleFile(title), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }
  saveReceipt(receipt) { atomicWrite(this.titleFile(receipt.title), JSON.stringify(receipt) + '\n'); }
  row(project, id) {
    if (!uuid.test(id)) fail(404, 'Experiment not found.');
    try { return decodeJournal(fs.readFileSync(this.rowFile(project, id)), project, id); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }
  rows(projects) { return this.index.rows(projects).map(item => item.row); }
  indexChanged(relative) {
    const record = journalReplicaPath(relative);
    if (record) this.index.refresh(record.project, record.id);
  }
  save(row) {
    const { comment, ...data } = row;
    atomicWrite(this.rowFile(row.project, row.id), matter.stringify(comment ? comment + '\n' : '', { type: 'experiment-journal', ...data }), 0o644);
    this.index.saved(row);
    return row;
  }
  assignJournalIds(project, newRow = null) {
    const records = this.index.rows([project]);
    const pending = records.filter(({ row }) => !row.journalId).sort((a, b) =>
      a.instant.localeCompare(b.instant) || a.row.id.localeCompare(b.row.id));
    if (!pending.length && !newRow) return { assigned: 0 };
    const prefix = this.store.codes.prefix(project);
    let number = records.reduce((max, { row }) => Math.max(max, journalIdNumber(row.journalId) || 0), 0);
    const assign = row => {
      if (number >= Number.MAX_SAFE_INTEGER) fail(409, 'This project has exhausted its journal IDs.');
      return this.save({ ...row, journalId: `${prefix}_J${++number}` });
    };
    for (const { row } of pending) {
      // Keep the status event in this call on the same row as its new ID.
      if (newRow?.id === row.id) newRow = assign(newRow);
      else assign(row);
    }
    if (newRow) return newRow.journalId ? newRow : assign(newRow);
    return { assigned: pending.length };
  }
  reserve({ project, title, requestId }, actor) {
    validateTitle(title);
    const prior = this.receipt(title);
    if (prior?.requestId === requestId && prior.login === actor.login && prior.project === project && prior.title === title) return prior;
    if (prior || this.index.find(title, this.store.projects().map(item => item.slug))) {
      fail(409, 'That experiment title is already in use. Choose a distinct title for a new launch.');
    }
    const receipt = { id: randomUUID(), project, title, requestId, login: actor.login, published: false, namedLive: true, ...(this.combined && { reportFormat: 'combined' }), workDate: journalDay(this.now()) };
    this.saveReceipt(receipt);
    return receipt;
  }
  release(receipt) {
    if (receipt.published || this.row(receipt.project, receipt.id)) fail(409, 'This experiment has already been registered.');
    fs.unlinkSync(this.titleFile(receipt.title));
    return { released: true, project: receipt.project, title: receipt.title };
  }
  status(receipt, input) {
    const { id, project, title } = receipt, row = this.row(project, id);
    const { status } = input, eventAt = canonicalTime(input.eventAt);
    if (!row && receipt.published) fail(409, 'Restore the experiment record before updating this launch.');
    if (!row && !['queued', 'running'].includes(status) && !input.launchedAt) fail(422, 'Register a queued or started run first, or include the verified launch time.');
    if (row && !transitions[row.status].includes(status)) fail(409, 'This status would reverse the experiment’s recorded state.');
    const suppliedLaunch = input.launchedAt ? canonicalTime(input.launchedAt) : null;
    const launchedAt = row?.launchedAt || suppliedLaunch || (status === 'running' ? eventAt : null);
    if (row && (eventAt < row.eventAt || (eventAt === row.eventAt && row.status !== status))) fail(409, 'This status event is older than or conflicts with the saved event.');
    if ((suppliedLaunch && row?.launchedAt && suppliedLaunch !== row.launchedAt) || (launchedAt && (launchedAt > eventAt || launchedAt < (row?.submittedAt || launchedAt))) ||
        (status === 'queued' && launchedAt) || (status === 'completed' && !launchedAt)) fail(422, 'The launch time must agree with the saved timeline and status.');
    if (input.finalReportHash && (status !== 'completed' || (row?.finalReportHash && row.finalReportHash !== input.finalReportHash))) {
      fail(409, 'The final report hash must match the completed launch.');
    }
    const nextRow = { id, project, title, submittedAt: row?.submittedAt || launchedAt || eventAt,
      progress: null, progressVerifiedAt: null, progressWarning: false, analysis: null, comment: '',
      ...(receipt.workDate ? { workDate: receipt.workDate } : {}),
      ...(receipt.namedLive ? { namedLive: true } : {}),
      ...(receipt.reportFormat ? { reportFormat: receipt.reportFormat } : {}), ...row, status, eventAt, launchedAt,
      ...(status === 'completed' ? { finalReportHash: row?.finalReportHash || input.finalReportHash || null } : {}) };
    const next = row?.journalId ? this.save(nextRow) : this.assignJournalIds(project, nextRow);
    if (!receipt.published) this.saveReceipt({ ...receipt, published: true });
    if (status !== 'completed' || next.reportArchive || next.progressArchive) return next;
    return this.finishReport(next);
  }
  finishReport(row) {
    if (row.status !== 'completed' || row.reportArchive || row.progressArchive) return row;
    if (row.reportFormat !== 'combined') return this.upgradeFinished(this.finalize(row));
    if (row.finalReportHash && row.finalReportHash !== row.liveSectionHash) {
      // Completion and the final atomic rename can arrive in either order.
      const input = this.stagedInput(row);
      if (!input) return row;
      const raw = readReportFile(input.file);
      return digest(raw) === row.finalReportHash ? this.publishCombined(row, raw) : row;
    }
    return this.finalizeCombined(row);
  }
  refresh(projects) {
    for (const row of this.rows(projects)) {
      try {
        if (row.status === 'running' || row.status === 'queued') this.progress(row, { automatic: true });
        else if (row.status === 'completed' && row.finalReportHash && !row.reportArchive && !row.progressArchive)
          this.finishReport(row);
      } catch (error) {
        // One interrupted writer must never starve older experiments.
        console.warn('Experiment journal refresh', row.journalId || row.id, error.message);
      }
    }
  }
  stagedInput(row) {
    try {
      const file = this.liveAssetPath(row, this.liveSource(row));
      const st = fs.lstatSync(file, { bigint: true });
      if (!st.isFile()) fail(403, 'Invalid report input.');
      const revision = digest([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'));
      return { file, revision, modified: Number(st.mtimeMs) };
    } catch (error) {
      if (error.status === 404 || error.code === 'ENOENT') return null;
      throw error;
    }
  }
  workPath(row) { return row.workDate ? `${row.workDate}/${row.id}` : row.id; }
  workingReportFilename(row, kind) {
    if (kind === 'analysis') return `analysis-${row.analysis}.md`;
    return row.namedLive ? experimentReportFilename(row.title, 'progress') : 'live.md';
  }
  liveSource(row) {
    return (row.reportFormat === 'combined' ? 'incoming/' : '') + this.workingReportFilename(row, 'live');
  }
  livePath(row) { return `.state/experiment-reports/${this.workPath(row)}/${this.liveSource(row)}`; }
  workingReport(row) { return experimentReportFilename(row.title, 'report'); }
  reportPath(row) { return `.state/experiment-reports/${this.workPath(row)}/${this.workingReport(row)}`; }
  combinedPointer(row, kind, revision) {
    if (!row.reportArchive) return false;
    if (!revision || kind === 'report') return true;
    const legacy = kind === 'analysis' ? row.analysisArchive : row.progressArchive;
    return revision === row.reportArchive.revision || (!legacy || !this.archive.revisions(row, kind === 'analysis' ? 'analysis' : 'progress', legacy).includes(revision));
  }
  reportFile(row) {
    if (!row.reportArchive) return path.posix.join(primaryNotebookRoot, this.reportPath(row));
    const directory = this.archive.revisionDirectory(row, 'report', row.reportArchive);
    return path.posix.join(primaryNotebookRoot, 'content/_experiment-archive', directory, this.workingReport(row));
  }
  primaryReportPath(row, artifact) {
    const pointer = artifact === 'live' ? row.progressArchive : row.analysisArchive;
    if (pointer) {
      const kind = artifact === 'live' ? 'progress' : 'analysis';
      const directory = this.archive.revisionDirectory(row, kind, pointer);
      const filename = this.archive.reportFilename(path.join(this.archive.root, directory), row, kind);
      return path.posix.join(primaryNotebookRoot, 'content/_experiment-archive', directory, filename);
    }
    return path.posix.join(primaryNotebookRoot, '.state/experiment-reports', this.workPath(row), this.workingReportFilename(row, artifact));
  }
  createMediaDirectory(row) {
    protectedReportPath(this.reports, `${this.workPath(row)}/attachments`, { create: true, directory: true });
    if (row.reportFormat === 'combined') protectedReportPath(this.reports, `${this.workPath(row)}/incoming`, { create: true, directory: true });
  }
  liveAssetPath(row, relative) { return protectedReportPath(this.reports, `${this.workPath(row)}/${relative}`); }
  readMarkdown(row, kind) {
    if (kind === 'analysis' && !row.analysis) fail(404, 'No analysis has been attached.');
    return readReportFile(this.liveAssetPath(row, this.workingReportFilename(row, kind)));
  }
  currentCombined(row) {
    try {
      const raw = row.reportArchive
        ? this.archive.markdown(this.archive.bundle(row, 'report', row.reportArchive))
        : readReportFile(this.liveAssetPath(row, this.workingReport(row)), maxCombinedMarkdown);
      return combinedSections(raw, row.title);
    } catch (error) {
      if (!row.reportArchive && (error.status === 404 || error.code === 'ENOENT')) return { completion: '', live: '', analysis: '' };
      throw error;
    }
  }
  combinedRaw(row, revision) {
    if (row.reportArchive) return this.archive.markdown(this.archive.bundle(row, 'report', row.reportArchive, revision));
    return readReportFile(this.liveAssetPath(row, this.workingReport(row)), maxCombinedMarkdown);
  }
  selectCombined(row, raw, kind) {
    if (kind === 'report') return raw;
    const { completion, live, analysis } = combinedSections(raw, row.title);
    if (kind === 'analysis' && !analysis) fail(404, 'No analysis has been attached.');
    return [`# ${row.title}`, ...(kind === 'analysis' ? [analysis] : [completion, live])].filter(Boolean).join('\n\n') + '\n';
  }
  combinedDocument(row, sections) {
    const raw = combinedMarkdown(row.title, sections);
    if (Buffer.byteLength(raw) > maxCombinedMarkdown) fail(413, 'The combined report exceeds its size limit.');
    // Reject a malformed section (for example an unclosed code fence) before saving.
    const stored = combinedSections(raw, row.title);
    if (stored.completion !== sections.completion || stored.live !== sections.live || stored.analysis !== sections.analysis) {
      fail(422, 'The journal report has an invalid analysis boundary. Close any open code fence before saving.');
    }
    const actual = new Set(referencedAssets(raw).map(asset => asset.relative));
    for (const section of [sections.live, sections.analysis]) {
      if (referencedAssets(section).some(asset => !actual.has(asset.relative))) {
        fail(422, 'Live and Analysis share a Markdown link label. Give each link a different label or use inline links.');
      }
    }
    return raw;
  }
  writeCombined(row, sections) {
    const raw = this.combinedDocument(row, sections);
    const file = protectedReportPath(this.reports, `${this.workPath(row)}/${this.workingReport(row)}`, { create: true });
    atomicWrite(file, raw);
  }
  progressSections(row, raw) {
    reportFraction(raw, row.title);
    const body = reportBody(raw, row.title);
    const at = body.findIndex(line => line.trim());
    return { completion: body[at].trim(), live: sectionBody(body.slice(at + 1).join('\n')) };
  }
  liveContentHash(sections) { return digest(JSON.stringify([sections.completion, sections.live])); }
  publishCombined(row, raw, supersededInput) {
    const liveReportHash = digest(raw);
    if (row.reportArchive) {
      if (row.finalReportHash === liveReportHash) return { ...row, liveReportHash };
      fail(409, 'Final Live progress is archived. Use journal archive to correct it.');
    }
    if (row.finalReportHash && row.finalReportHash !== liveReportHash) fail(409, 'Publish the exact final Progress Markdown recorded at completion.');
    const progress = reportFraction(raw, row.title);
    const sections = { ...this.currentCombined(row), ...this.progressSections(row, raw) };
    this.writeCombined(row, sections);
    const liveContentHash = this.liveContentHash(sections);
    this.verified.set(row.id, this.now().toISOString());
    // Commit the input fence with the row. A later staged rename (even with
    // identical text) is a new revision, and is eligible for the next refresh.
    const unchanged = row.liveSectionHash === liveReportHash && row.liveContentHash === liveContentHash
      && row.supersededInput === supersededInput && !row.progressWarning;
    let updated = row;
    if (!unchanged) {
      const next = { ...row, progress, liveSectionHash: liveReportHash, liveContentHash,
        progressWarning: false, progressVerifiedAt: this.verified.get(row.id) };
      if (supersededInput) next.supersededInput = supersededInput;
      else delete next.supersededInput;
      updated = this.save(next);
    }
    return { ...(updated.status === 'completed' ? this.finalizeCombined(updated) : updated), liveReportHash };
  }
  saveCombinedArchive(row, sections, provenance, getAsset, change) {
    const raw = this.combinedDocument(row, sections);
    const current = row.reportArchive;
    const capturedAt = this.now().toISOString();
    const pointer = this.archive.publish(row, 'report', {
      date: current?.date || journalDay(row.launchedAt || row.submittedAt),
      markdown: raw, body: this.body(raw, row), getAsset, publication: { capturedAt, provenance, change },
    });
    if (current?.revision === pointer.revision) return this.row(row.project, row.id) || row;
    return this.save({ ...row, reportFormat: 'combined', reportArchive: { ...pointer, capturedAt, provenance } });
  }
  finalizeCombined(row) {
    if (row.reportArchive || !row.liveSectionHash || (row.finalReportHash && row.finalReportHash !== row.liveSectionHash)) return row;
    const sections = this.currentCombined(row);
    if (!sections.completion || row.liveContentHash !== this.liveContentHash(sections)) return row;
    return this.saveCombinedArchive({ ...row, finalReportHash: row.liveSectionHash },
      sections, 'completed', relative => this.liveAssetPath(row, relative), 'live');
  }
  combinedAnalysis(row, input) {
    const original = reportLines(input.markdown);
    if (original[0] === '# ' + row.title) original.shift();
    const content = sectionBody(original.join('\n'));
    if (!content) fail(422, 'Write the analysis section before saving.');
    const current = this.currentCombined(row);
    if (current.live && content === current.live) fail(422, 'Analysis must contain its own findings.');
    const prefix = 'attachments/analysis-' + digest(input.requestId).slice(0, 24) + '/';
    const fromWork = relative => this.liveAssetPath(row, relative);
    const prior = row.reportArchive && this.archive.bundle(row, 'report', row.reportArchive);
    const fromPrior = relative => this.archive.asset(prior, archiveAsset(relative)).file;
    const retained = new Set([...reportMediaTree(current.analysis,
      item => readReportFile(prior ? fromPrior(item.relative) : fromWork(item.relative)))].map(asset => asset.relative));
    const analysis = scopeReportMedia(content, prefix, retained);
    const token = digest(analysis);
    if ((row.analysis || null) !== input.expectedAnalysis && row.analysis !== token) {
      fail(409, 'The analysis changed. Read the current journal row first.');
    }
    if (analysis === current.analysis) return row;
    const sections = { ...current, analysis };
    const updated = { ...row, analysis: token };
    if (!row.reportArchive) {
      for (const asset of reportMediaTree(content, item => readReportFile(fromWork(item.relative)))) {
        if (retained.has(asset.relative)) continue;
        let source;
        try { source = fromWork(asset.relative); }
        catch (error) { if (error.status === 404) continue; throw error; }
        const target = protectedReportPath(this.reports, `${this.workPath(row)}/${prefix}${asset.relative}`, { create: true });
        if (fs.existsSync(target)) continue;
        const temporary = target + '.' + randomUUID() + '.tmp';
        try {
          copyAsset(source, temporary, asset.type === reportMarkdownType ? maxMarkdown : undefined);
          fs.renameSync(temporary, target);
        } finally { fs.rmSync(temporary, { force: true }); }
      }
      this.writeCombined(updated, sections);
      return this.save(updated);
    }
    const getAsset = relative => relative.startsWith(prefix)
      ? fromWork(relative.slice(prefix.length)) : fromPrior(relative);
    return this.saveCombinedArchive(updated, sections, row.analysis ? 'revision' : 'analysis', getAsset, 'analysis');
  }
  combinedCorrection(row, input) {
    if (row.status !== 'completed') fail(409, 'Only completed progress reports can be revised in the archive.');
    const current = this.currentCombined(row);
    const progress = reportFraction(input.markdown, row.title);
    const sections = { ...current, ...this.progressSections(row, input.markdown) };
    if ((row.reportArchive?.revision || null) !== input.expectedArchive) {
      fail(409, 'The combined report changed. Read the current journal row first.');
    }
    const prior = row.reportArchive && this.archive.bundle(row, 'report', row.reportArchive);
    const analysisMedia = new Set([...reportMediaTree(current.analysis, item => {
      const source = prior ? this.archive.asset(prior, item).file : this.liveAssetPath(row, item.relative);
      return readReportFile(source);
    })].map(asset => asset.relative));
    return this.saveCombinedArchive({ ...row, progress, progressWarning: false, progressVerifiedAt: this.now().toISOString() }, sections, 'revision',
      relative => {
        if (prior && analysisMedia.has(relative)) return this.archive.asset(prior, archiveAsset(relative)).file;
        try { return this.liveAssetPath(row, relative); }
        catch (error) {
          if (!prior || error.status !== 404) throw error;
          return this.archive.asset(prior, archiveAsset(relative)).file;
        }
      }, 'live');
  }
  upgradeFinished(row) {
    if (!this.combined || row.reportFormat || !row.progressArchive) return row;
    try { return this.migrateCombined(row); }
    // A formatting or media issue must not invalidate an already saved completion.
    catch (error) {
      console.warn('Journal combined report migration deferred for ' + row.id + ': ' + error.message);
      return row;
    }
  }
  migrateCombined(row) {
    if (row.reportFormat || row.status !== 'completed' || !row.progressArchive || (row.analysis && !row.analysisArchive)) return row;
    const live = this.archive.bundle(row, 'progress', row.progressArchive);
    const analysis = row.analysisArchive && this.archive.bundle(row, 'analysis', row.analysisArchive);
    const rawLive = this.archive.markdown(live);
    let sections;
    try { sections = this.progressSections(row, rawLive); }
    catch (error) {
      if (error.status !== 422 || !row.progress) throw error;
      sections = { completion: 'Complete/total: ' + row.progress, live: sectionBody(this.body(rawLive, row)) };
    }
    const prefix = 'attachments/analysis-' + (analysis?.revision || '').slice(0, 24) + '/';
    sections.analysis = analysis ? scopeReportMedia(sectionBody(this.body(this.archive.markdown(analysis), row)), prefix) : '';
    return this.saveCombinedArchive(row, sections, 'backfill', relative => {
      const scoped = analysis && relative.startsWith(prefix);
      return this.archive.asset(scoped ? analysis : live, archiveAsset(scoped ? relative.slice(prefix.length) : relative)).file;
    }, 'migration');
  }
  artifactText(row, kind) {
    const pointer = kind === 'progress' ? row.progressArchive : row.analysisArchive;
    try {
      return pointer ? this.archive.markdown(this.archive.bundle(row, kind, pointer)) : this.readMarkdown(row, kind === 'progress' ? 'live' : 'analysis');
    } catch (error) {
      if (error.status !== 404 && error.code !== 'ENOENT') throw error;
      return null;
    }
  }
  checkSeparateReport(row, kind, markdown) {
    const other = this.artifactText(row, kind === 'progress' ? 'analysis' : 'progress');
    if (other !== null && reportTextKey(other) === reportTextKey(markdown)) {
      fail(422, 'Progress and Analysis need separate Markdown content. Save analysis with the journal analysis action.');
    }
  }
  publish(row, raw) {
    if (Buffer.byteLength(raw) > maxMarkdown) fail(413, 'Keep report Markdown under 512 KiB.');
    if (row.reportFormat === 'combined') return this.publishCombined(row, raw, this.stagedInput(row)?.revision);
    const liveReportHash = digest(raw);
    if (row.progressArchive) {
      const archived = this.archive.bundle(row, 'progress', row.progressArchive);
      if (archived.manifest.markdown === liveReportHash || row.finalReportHash === liveReportHash) return { ...row, liveReportHash };
      fail(409, 'Final Progress is already archived. Use journal analysis for analysis, or journal archive to correct Progress.');
    }
    if (row.finalReportHash && row.finalReportHash !== liveReportHash) fail(409, 'Publish the exact final Progress Markdown recorded at completion.');
    reportFraction(raw, row.title);
    this.checkSeparateReport(row, 'progress', raw);
    const file = protectedReportPath(this.reports, `${this.workPath(row)}/${this.workingReportFilename(row, 'live')}`, { create: true });
    atomicWrite(file, raw);
    return this.progress(row);
  }
  archiveReport(row, kind, raw, provenance, expected) {
    if (Buffer.byteLength(raw) > maxMarkdown) fail(413, 'Keep report Markdown under 512 KiB.');
    const body = this.body(raw, row);
    const current = kind === 'progress' ? row.progressArchive : row.analysisArchive;
    let previous;
    if (current) {
      try { previous = this.archive.bundle(row, kind, current); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    const currentRevision = kind === 'progress' ? current?.revision || null : row.analysis;
    const capturedAt = this.now().toISOString();
    const pointer = this.archive.publish(row, kind, {
      date: current?.date || journalDay(row.launchedAt || row.submittedAt), markdown: raw, body, previous, publication: { capturedAt, provenance },
      getAsset: relative => this.liveAssetPath(row, relative),
      beforeCommit(candidate) {
        if (expected !== undefined && currentRevision !== expected && currentRevision !== candidate.revision) {
          fail(409, 'The archived report changed. Read the current journal row first.');
        }
      },
    });
    if (current?.revision === pointer.revision) return row;
    if (kind === 'analysis') return this.save({ ...row, analysis: pointer.revision, analysisArchive: { ...pointer, capturedAt, provenance } });
    let progress = row.progress;
    try { progress = reportFraction(raw, row.title); }
    catch (error) { if (provenance !== 'backfill' || !error.status) throw error; }
    return this.save({ ...row, progress, progressVerifiedAt: capturedAt, progressWarning: false,
      progressArchive: { ...pointer, capturedAt, provenance } });
  }
  finalize(row, raw, provenance = 'completed') {
    try {
      raw ??= this.readMarkdown(row, 'live');
      if (provenance === 'backfill') this.body(raw, row);
      else reportFraction(raw, row.title);
    } catch (error) {
      if (error.status || error.code === 'ENOENT') return row;
      throw error;
    }
    const hash = digest(raw);
    if (row.finalReportHash && row.finalReportHash !== hash) return row;
    const analysis = this.artifactText(row, 'analysis');
    if (analysis !== null && reportTextKey(raw) === reportTextKey(analysis)) return row;
    // The accepted revision survives a retry even if the working file changes.
    if (provenance === 'completed' && !row.finalReportHash) row = this.save({ ...row, finalReportHash: hash });
    return this.archiveReport(row, 'progress', raw, provenance);
  }
  progress(row, { automatic = false } = {}) {
    if (row.reportFormat === 'combined') {
      if (row.reportArchive) return { ...row, liveReportHash: row.finalReportHash };
      const input = this.stagedInput(row);
      if (!input) {
        if (automatic) return row; // Queued runs and direct publishers may have no staging file.
        fail(404, 'The report file is unavailable.');
      }
      if (input.revision === row.supersededInput) return { ...row, liveReportHash: row.liveSectionHash };
      const raw = readReportFile(input.file);
      if (automatic && row.liveSectionHash && fs.existsSync(path.join(this.store.root, this.reportPath(row)))) {
        if (digest(raw) === row.liveSectionHash && !row.progressWarning) return row;
        // Protect pre-upgrade direct publications that have no recorded input revision.
        if (!row.supersededInput && input.modified < Date.parse(row.progressVerifiedAt)) return row;
      }
      if (automatic) {
        // Keep the last verified rendering and show the standard stale-progress
        // warning once per failure. Explicit publishers still get a validation error.
        try { reportFraction(raw, row.title); }
        catch (error) {
          if (error.status !== 422) throw error;
          if (row.progressWarning) return row;
          console.warn('Experiment journal refresh', row.journalId || row.id, error.message);
          return this.save({ ...row, progressWarning: true });
        }
      }
      return this.publishCombined(row, raw);
    }
    let raw, progress;
    try {
      raw = this.readMarkdown(row, 'live');
      progress = reportFraction(raw, row.title);
    } catch (error) {
      if (!error.status && error.code !== 'ENOENT') throw error;
      if (row.status === 'completed' || row.progressWarning) return row;
      return this.save({ ...row, progressVerifiedAt: this.verified.get(row.id) || row.progressVerifiedAt, progressWarning: true });
    }
    const liveReportHash = digest(raw);
    if (row.status === 'completed') {
      const final = !row.progressArchive && row.finalReportHash !== undefined ? this.finalize(row, raw) : row;
      return { ...this.upgradeFinished(final), liveReportHash };
    }
    const progressVerifiedAt = this.now().toISOString();
    this.verified.set(row.id, progressVerifiedAt);
    const saved = row.progress === progress && !row.progressWarning ? row : this.save({ ...row, progress, progressVerifiedAt, progressWarning: false });
    return { ...saved, liveReportHash };
  }
  analysis(row, input) {
    if (Buffer.byteLength(input.markdown) > maxMarkdown) fail(413, 'Keep section Markdown under 512 KiB.');
    if (row.reportFormat === 'combined') return this.combinedAnalysis(row, input);
    this.checkSeparateReport(row, 'analysis', input.markdown);
    return this.archiveReport(row, 'analysis', input.markdown, row.analysis ? 'revision' : 'analysis', input.expectedAnalysis);
  }
  reviseArchive(row, input) {
    if (Buffer.byteLength(input.markdown) > maxMarkdown) fail(413, 'Keep section Markdown under 512 KiB.');
    if (row.reportFormat === 'combined') return this.combinedCorrection(row, input);
    if (row.status !== 'completed') fail(409, 'Only completed progress reports can be revised in the archive.');
    reportFraction(input.markdown, row.title);
    this.checkSeparateReport(row, 'progress', input.markdown);
    return this.archiveReport(row, 'progress', input.markdown, 'revision', input.expectedArchive);
  }
  backfill(projects) {
    const result = { progress: 0, analyses: 0, unavailable: [] };
    for (let row of this.rows(projects)) {
      if (row.status === 'completed' && !row.progressArchive && row.finalReportHash === undefined) {
        row = this.finalize(row, undefined, 'backfill');
        if (row.progressArchive) result.progress++;
        else result.unavailable.push({ project: row.project, title: row.title, artifact: 'final' });
      }
      if (row.analysis && !row.analysisArchive) {
        let raw;
        try {
          raw = this.readMarkdown(row, 'analysis');
          if (digest(raw) !== row.analysis) fail(422, 'The analysis does not match its journal hash.');
          this.body(raw, row);
        } catch (error) {
          if (!error.status && error.code !== 'ENOENT') throw error;
          result.unavailable.push({ project: row.project, title: row.title, artifact: 'analysis' });
          continue;
        }
        this.archiveReport(row, 'analysis', raw, 'backfill');
        result.analyses++;
      }
    }
    return result;
  }
  backfillReportNames(projects) {
    const result = { working: 0, archived: 0, unavailable: 0 };
    for (const row of this.rows(projects)) {
      if (!row.namedLive && !row.progressArchive && !['queued', 'running'].includes(row.status)) {
        try {
          const raw = this.readMarkdown(row, 'live');
          const named = { ...row, namedLive: true };
          const target = protectedReportPath(this.reports, `${this.workPath(row)}/${this.workingReportFilename(named, 'live')}`, { create: true });
          if (target !== this.liveAssetPath(row, this.workingReportFilename(row, 'live'))) {
            if (!fs.existsSync(target)) atomicWrite(target, raw, 0o644);
            else if (readReportFile(target) !== raw) fail(409, 'The named report already contains different Markdown.');
          }
          this.save(named);
          result.working++;
        } catch (error) {
          if (error.status !== 404 && error.code !== 'ENOENT') throw error;
          result.unavailable++;
        }
      }
      for (const [kind, pointer] of [['progress', row.progressArchive], ['analysis', row.analysisArchive]]) {
        if (!pointer) continue;
        for (const revision of this.archive.revisions(row, kind, pointer)) {
          try {
            const bundle = this.archive.bundle(row, kind, pointer, revision);
            if (this.archive.nameExistingReport(row, kind, bundle)) result.archived++;
          } catch (error) {
            if (error.status !== 404 && error.code !== 'ENOENT') throw error;
            result.unavailable++;
          }
        }
      }
    }
    return result;
  }
  backfillPublications(projects) {
    let versions = 0;
    for (const row of this.rows(projects)) {
      versions += this.archive.backfillPublications(row, 'progress', row.progressArchive);
      versions += this.archive.backfillPublications(row, 'analysis', row.analysisArchive);
    }
    return { versions };
  }
  star(row, input) {
    const mark = journalMark(input);
    if (journalMark(row) === mark) return row;
    // Keep the original star format so older journal files need no migration.
    const { starred: _starred, mark: _mark, ...next } = row;
    if (mark === 'star') next.starred = true;
    else if (mark !== 'none') next.mark = mark;
    return this.save(next);
  }
  comment(row, input) {
    const comment = input.comment.trimEnd();
    if (row.comment === comment) return row;
    if (digest(row.comment) !== input.expectedComment) fail(409, 'This comment changed in another session. Reload the journal before editing it again.');
    return this.save({ ...row, comment });
  }
  body(raw, row) { return reportBody(raw, row.title).join('\n'); }
}

export function mountExperimentJournal({ app, journal, store, check, permitted, identity, assertWritable, requests, reportBase, localBase, syncTime, render }) {
  const base = () => identity.id === 'linux' ? '' : reportBase();
  const browse = (row, kind) => {
    if (row.reportFormat === 'combined') {
      const archived = row.reportArchive;
      const section = kind === 'analysis' ? '?section=analysis' : kind === 'live' ? '?section=live' : '';
      return `${archived ? '' : base()}/#/journal/report/${row.project}/${row.id}/report${section}`;
    }
    if (kind === 'report') kind = 'live';
    const archived = kind === 'live' ? row.progressArchive : row.analysisArchive;
    return `${archived ? '' : base()}/#/journal/report/${row.project}/${row.id}/${kind}`;
  };
  const details = row => ({ id: row.id, project: row.project, title: row.title, journalId: row.journalId, mark: journalMark(row), starred: Boolean(row.starred),
    comment: row.comment, commentHash: digest(row.comment) });
  const view = (row, date = journalDay(row.launchedAt || row.submittedAt)) => ({
    ...row, ...details(row), date,
    archivePending: row.status === 'completed' && !(row.reportArchive || row.progressArchive),
    ...(row.reportArchive && { progressArchive: row.reportArchive }),
    reportUrl: browse(row, 'report'),
    reportFilePath: row.reportFormat === 'combined' ? journal.reportFile(row) : journal.primaryReportPath(row, 'live'),
    liveUrl: browse(row, 'live'), analysisUrl: row.analysis ? browse(row, 'analysis') : null,
    progressFilePath: row.reportFormat === 'combined' ? journal.reportFile(row) : journal.primaryReportPath(row, 'live'),
    analysisFilePath: row.analysis ? (row.reportFormat === 'combined' ? journal.reportFile(row) : journal.primaryReportPath(row, 'analysis')) : null,
    hasVersionHistory: Boolean(
      (row.reportArchive && (row.progressArchive || journal.archive.revisions(row, 'report', row.reportArchive).length > 1)) ||
      (row.progressArchive && journal.archive.revisions(row, 'progress', row.progressArchive).length > 1) ||
      (row.analysisArchive && journal.archive.revisions(row, 'analysis', row.analysisArchive).length > 1)
    ),
  });
  const projects = actor => store.projects().map(item => item.slug).filter(project => permitted(actor, project));
  const isActive = row => row.status === 'queued' || row.status === 'running';
  const pageSize = 50;
  function list(input, actor, mode = 'all', pages = 1) {
    const { project, idSuffix, from, to, status, limit, offset } = parseInput('list', input);
    const suffix = idSuffix && '_' + idSuffix.toLowerCase();
    if ((from && !validDeadline(from)) || (to && !validDeadline(to)) || (from && to && from > to)) fail(422, 'Choose a valid Eastern date range.');
    if (project) { check(actor, project); store.requireProject(project); }
    const records = journal.index.rows(project ? [project] : projects(actor))
      .filter(({ row, date }) => (!suffix || row.journalId?.toLowerCase().endsWith(suffix))
        && (!from || date >= from) && (!to || date <= to)
        && (!status || status === 'all' || (status === 'active' ? isActive(row) : status === row.status)));
    const today = journalDay(journal.now()), yesterday = previousJournalDay(today);
    const result = { total: records.length, today, yesterday, timezone: journalTimezone,
      authority: identity.id === 'linux', authorityUrl: base(), lastSyncAt: syncTime() };
    if (mode === 'summary') {
      const groups = new Map(), items = [];
      for (const { row, date } of records) {
        if (!groups.has(date)) groups.set(date, { date, total: 0, projects: {}, included: 0 });
        const group = groups.get(date);
        group.total++;
        group.projects[row.project] = (Object.hasOwn(group.projects, row.project) ? group.projects[row.project] : 0) + 1;
        if (date === today || (group.included < pageSize && (date === yesterday || isActive(row)))) {
          items.push(view(row, date));
          group.included++;
        }
      }
      return { ...result, items, days: [...groups.values()].map(({ included, ...day }) => day), pageSize };
    }
    // The browser can refresh several loaded pages for one day in a single
    // consistent read. Keep ordinary API and assistant pagination unchanged.
    if (!Number.isSafeInteger(pages) || pages < 1 || (pages > 1 &&
        (mode !== 'page' || !from || from !== to || offset !== 0 || !Number.isSafeInteger(pages * limit))))
      fail(422, 'Multiple pages require one day and a zero offset.');
    const selected = mode === 'all' ? records : records.slice(offset, offset + limit * pages);
    return { ...result, items: selected.map(({ row, date }) => view(row, date)) };
  }
  function archiveSelection(row, artifact) {
    if (artifact === 'analysis') return { kind: 'analysis', pointer: row.analysisArchive };
    return { kind: 'progress', pointer: row.progressArchive };
  }
  function archivedBundle(row, kind, pointer, revision) {
    try { return journal.archive.bundle(row, kind, pointer, revision); }
    catch (error) {
      if (identity.id !== 'linux' && error.status === 404) fail(409, 'This archived revision has not synchronized to this notebook yet.');
      throw error;
    }
  }
  function read(input, actor) {
    const { title, journalId, artifact, revision } = parseInput('read', input);
    if (Boolean(title) === Boolean(journalId)) fail(422, 'Supply either the exact experiment title or the journal ID.');
    const allowed = projects(actor);
    const reference = journalId?.toLowerCase();
    const indexed = reference
      ? journal.index.rows(allowed).find(({ row }) => row.journalId?.toLowerCase() === reference)?.row
      : journal.index.find(title, allowed);
    const row = indexed && journal.row(indexed.project, indexed.id);
    if (!row || (reference ? row.journalId?.toLowerCase() !== reference : experimentTitleKey(row.title) !== experimentTitleKey(title))) {
      fail(404, 'Experiment not found. Use the exact title or ID copied from the journal.');
    }
    const result = view(row);
    result.reportUrl = new URL(result.reportUrl, localBase()).href;
    result.liveUrl = new URL(result.liveUrl, localBase()).href;
    if (result.analysisUrl) result.analysisUrl = new URL(result.analysisUrl, localBase()).href;
    if (identity.id === 'linux') {
      result.livePath = journal.livePath(row);
      result.mediaPath = path.posix.join('.state/experiment-reports', journal.workPath(row), 'attachments');
      if (row.reportFormat === 'combined') result.reportPath = journal.reportPath(row);
    }
    if (!artifact) {
      if (revision) fail(422, 'Select an archived artifact to read a revision.');
      return result;
    }
    const combined = row.reportFormat === 'combined' && (!revision || journal.combinedPointer(row, artifact, revision));
    if (combined) {
      if (!row.reportArchive && (artifact === 'final' || revision)) fail(404, 'No final report has been archived yet.');
      if (!row.reportArchive && identity.id !== 'linux') fail(409, 'Read this working report on Primary.');
      const bundle = row.reportArchive && archivedBundle(row, 'report', row.reportArchive, revision);
      const raw = bundle ? journal.archive.markdown(bundle) : journal.combinedRaw(row);
      const markdown = journal.selectCombined(row, raw, artifact);
      return { ...result, markdown, artifactHash: bundle?.revision || digest(markdown), archived: Boolean(bundle), archiveWarnings: bundle?.manifest.warnings };
    }
    const { kind, pointer } = archiveSelection(row, artifact === 'report' ? 'final' : artifact);
    if (pointer) {
      const bundle = archivedBundle(row, kind, pointer, revision);
      return { ...result, markdown: journal.archive.markdown(bundle), artifactHash: bundle.revision, archived: true, archiveWarnings: bundle.manifest.warnings };
    }
    if (artifact === 'final' || revision) fail(404, 'No final report has been archived yet.');
    if (identity.id !== 'linux') fail(409, 'Read this working report on Primary.');
    const markdown = journal.readMarkdown(row, artifact);
    return { ...result, markdown, artifactHash: digest(markdown), archived: false };
  }
  function byId(actor, project, id) {
    check(actor, project); store.requireProject(project);
    const row = journal.row(project, id);
    if (!row) fail(404, 'Experiment not found.');
    return row;
  }
  const retrySafe = { resumePending: true };
  function writable() {
    if (identity.id !== 'linux') fail(409, 'Experiment journal writes use the Primary notebook.');
    assertWritable();
  }
  async function mutate(action, payload, actor) {
    writable();
    const input = parseInput(action, payload);
    if (action === 'reserve') {
      check(actor, input.project, true); store.requireProject(input.project);
      return requests.run(actor, input.requestId, 'journal_reserve', input, () => {
        writable();
        const receipt = journal.reserve(input, actor);
        journal.createMediaDirectory(receipt);
        const livePath = journal.livePath(receipt);
        return { title: receipt.title, project: receipt.project, runId: receipt.id, livePath,
          ...(receipt.reportFormat && { reportFormat: receipt.reportFormat, reportPath: journal.reportPath(receipt) }),
          mediaPath: path.posix.join('.state/experiment-reports', journal.workPath(receipt), 'attachments') };
      }, retrySafe);
    }
    if (action === 'release' || action === 'status' || action === 'progress' || action === 'publish') {
      const receipt = journal.receipt(input.title);
      if (!receipt || receipt.id !== input.runId) {
        // If interrupted after removal, finish the same release receipt.
        const prior = action === 'release' && requests.status(actor, input.requestId);
        if (prior?.project && prior.operation === 'journal_release') {
          check(actor, prior.project, true);
          return requests.run(actor, input.requestId, 'journal_release', { ...input, project: prior.project },
            () => ({ released: true, title: input.title, project: prior.project }), retrySafe);
        }
        fail(404, 'Experiment reservation not found.');
      }
      check(actor, receipt.project, true); store.requireProject(receipt.project);
      if (action === 'publish') return view(journal.publish(byId(actor, receipt.project, receipt.id), input.markdown));
      if (action === 'progress') return view(journal.progress(byId(actor, receipt.project, receipt.id)));
      return requests.run(actor, input.requestId, 'journal_' + action, { ...input, project: receipt.project }, () => {
        writable();
        // Another queued action may have released and reused the title.
        const current = journal.receipt(input.title);
        if (current?.id !== receipt.id) fail(409, 'The experiment reservation changed.');
        return action === 'release' ? journal.release(current) : view(journal.status(current, input));
      }, retrySafe);
    }
    const row = read({ title: input.title }, actor);
    check(actor, row.project, true);
    return requests.run(actor, input.requestId, 'journal_' + action, { ...input, project: row.project }, () => {
      writable();
      const current = byId(actor, row.project, row.id);
      if (action === 'analysis') return view(journal.analysis(current, input));
      if (action === 'archive') return view(journal.reviseArchive(current, input));
      if (action === 'star') return view(journal.star(current, input));
      if (action === 'comment') return view(journal.comment(current, input));
      fail(404, 'Unknown journal mutation.');
    }, retrySafe);
  }
  function readJournalNote(actor, project) {
    if (actor.role !== 'owner') fail(403, 'Only the owner can access the Journal note.');
    if (project !== undefined && (typeof project !== 'string' || !slug.test(project))) fail(422, 'Choose a valid Journal project.');
    const file = project === undefined ? path.join(store.root, journalNotePath) : path.join(store.requireProject(project), journalNoteFilename);
    let text = '';
    try {
      if (!fs.lstatSync(file).isFile()) fail(403, 'Journal notes must be regular files.');
      text = fs.readFileSync(file, 'utf8');
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { text, hash: digest(text), file };
  }
  app.get('/api/experiment-journal/note', (req, res) => {
    const { text, hash } = readJournalNote(req.actor, req.query.project);
    res.json({ text, hash });
  });
  app.post('/api/experiment-journal/note', (req, res) => {
    const current = readJournalNote(req.actor, req.query.project);
    assertWritable();
    const { text, expectedHash } = req.body || {};
    if (typeof text !== 'string' || Buffer.byteLength(text) > journalNoteLimit) fail(422, 'Keep the Journal note under 32 KiB.');
    if (typeof expectedHash !== 'string' || !sha.test(expectedHash)) fail(422, 'Open the saved Journal note before editing.');
    if (text === current.text) return res.json({ text, hash: current.hash });
    if (expectedHash !== current.hash) fail(409, 'The saved note changed. Copy your draft before closing, then reopen the note to see the latest text.');
    atomicWrite(current.file, text, 0o644);
    res.json({ text, hash: digest(text) });
  });
  const readOrbit = createOrbitReader(journal, identity.id === 'linux');
  app.get('/api/experiment-journal/:project/orbit', async (req, res) => {
    const { project } = req.params;
    if (!slug.test(project)) fail(422, 'Choose a valid project.');
    check(req.actor, project);
    store.requireProject(project);
    const graph = await readOrbit(project);
    res.set('Cache-Control', 'private, no-store').json(graph.map(({ row, readable, links }) => ({
      id: row.id, journalId: row.journalId, title: row.title, mark: journalMark(row), reportUrl: browse(row, 'report'), readable, links,
    })));
  });
  app.get('/api/experiment-journal', (req, res) => {
    const { view: mode = 'all', pages = '1', ...input } = req.query;
    if (!['all', 'summary', 'page'].includes(mode)) fail(422, 'Choose a journal view.');
    // The unpaginated response remains available for existing local clients.
    const result = list(mode === 'all' ? { project: input.project, idSuffix: input.idSuffix, from: input.from, to: input.to, status: input.status } :
      { ...input, limit: input.limit === undefined ? pageSize : Number(input.limit), offset: input.offset === undefined ? 0 : Number(input.offset) },
    req.actor, mode, Number(pages));
    if (mode === 'all') return res.json(result);
    const payload = JSON.stringify(result), etag = '"' + digest(payload) + '"';
    if (req.get('if-none-match') === etag) return res.status(304).end();
    res.set('ETag', etag).type('json').send(payload);
  });
  app.post('/api/experiment-journal/:action', async (req, res) => {
    if (req.params.action === 'read') return res.json(read(req.body, req.actor));
    if (req.params.action === 'id-backfill') {
      if (req.actor.role !== 'owner') fail(403, 'Only the owner can backfill journal IDs.');
      writable();
      const assigned = projects(req.actor).reduce((total, project) => total + journal.assignJournalIds(project).assigned, 0);
      return res.json({ assigned });
    }
    if (req.params.action === 'combined-backfill') {
      if (req.actor.role !== 'owner') fail(403, 'Only the owner can migrate reports.');
      writable();
      const { ids } = req.body || {};
      if (!Array.isArray(ids) || !ids.length || ids.length > 10 ||
        ids.some(item => !slug.test(item?.project || '') || !uuid.test(item?.id || ''))) fail(422, 'Supply up to ten journal project/run IDs.');
      const results = [];
      for (const { project, id } of ids) {
        const row = byId(req.actor, project, id);
        try {
          const updated = journal.migrateCombined(row);
          results.push({ id, journalId: row.journalId, migrated: Boolean(updated.reportArchive), revision: updated.reportArchive?.revision });
        } catch (error) {
          if (!error.status && !['ENOENT', 'ENOSPC'].includes(error.code)) throw error;
          results.push({ id, journalId: row.journalId, migrated: false, reason: error.message });
        }
      }
      return res.json({ results });
    }
    if (['backfill', 'history-backfill', 'report-name-backfill'].includes(req.params.action)) {
      if (req.actor.role !== 'owner') fail(403, 'Only the owner can backfill archives.');
      writable();
      const allowed = projects(req.actor);
      if (req.params.action === 'report-name-backfill') return res.json(journal.backfillReportNames(allowed));
      return res.json(req.params.action === 'backfill' ? journal.backfill(allowed) : journal.backfillPublications(allowed));
    }
    res.json(await mutate(req.params.action, req.body, req.actor));
  });
  // Annotations belong to the owner, outside the immutable report and its versions.
  // Never write a working report or change journal status when annotating a replica.
  function journalHighlights(req, res) {
    if (req.actor.role !== 'owner') fail(403, 'Journal highlights are private to the notebook owner.');
    const row = byId(req.actor, req.params.project, req.params.id);
    if (req.method === 'POST') assertWritable();
    res.json(entryHighlights(store.content, row.id, req.method === 'POST' ? req.body ?? null : undefined, { journal: true }));
  }
  app.get('/api/experiment-journal/:project/:id/highlights', journalHighlights);
  app.post('/api/experiment-journal/:project/:id/highlights', journalHighlights);
  app.get('/api/experiment-journal/:project/:id/details', (req, res) => {
    const { project, id } = req.params;
    const row = byId(req.actor, project, id);
    res.json({ ...details(row), authority: identity.id === 'linux', authorityUrl: base() });
  });
  app.get('/api/experiment-journal/:project/:id/history', (req, res) => {
    const { project, id } = req.params, row = byId(req.actor, project, id);
    function versions(kind, pointer, routeKind) {
      return journal.archive.versions(row, kind, pointer).map(item => ({
        ...item,
        url: item.available ? `/#/journal/report/${project}/${id}/${routeKind}?revision=${item.revision}` : null,
      }));
    }
    const report = versions('report', row.reportArchive, 'report');
    const progress = versions('progress', row.progressArchive, 'live');
    const analysis = versions('analysis', row.analysisArchive, 'analysis');
    if (report.length) for (const item of [...progress, ...analysis]) item.current = false;
    res.json({ ...(report.length && { report }), progress, analysis });
  });
  const renderedReports = new Map();
  app.get('/api/experiment-journal/:project/:id/:kind', (req, res) => {
    const { project, id, kind } = req.params, row = byId(req.actor, project, id);
    if (!['live', 'analysis', 'report'].includes(kind)) fail(404, 'Experiment report not found.');
    if (kind === 'analysis' && !row.analysis) fail(404, 'No analysis has been attached.');
    const { revision, asset: rawAsset } = req.query;
    const historicalAsset = rawAsset !== undefined && !revision &&
      (kind === 'analysis' ? row.analysisArchive : kind === 'live' && row.progressArchive);
    const combined = row.reportFormat === 'combined' && !historicalAsset && (!revision || journal.combinedPointer(row, kind, revision));
    if (kind === 'report' && !combined) fail(404, 'No combined report is available.');
    const { kind: archiveKind, pointer } = combined ? { kind: 'report', pointer: row.reportArchive } : archiveSelection(row, kind);
    if (!pointer && identity.id !== 'linux') fail(409, 'This working report is hosted on Primary.');
    if (revision !== undefined && (typeof revision !== 'string' || !sha.test(revision) || !pointer)) fail(422, 'Choose a valid archived report revision.');
    const bundle = pointer && archivedBundle(row, archiveKind, pointer, revision);
    const reportPath = `/api/experiment-journal/${project}/${id}/${kind}`;
    const galleryPath = `/#/journal/report/${project}/${id}/${kind}`;
    const assetQuery = relative => {
      const query = new URLSearchParams({ asset: relative.split('/').map(encodeURIComponent).join('/') });
      if (bundle) query.set('revision', bundle.revision);
      return query;
    };
    let gallery, galleryMarkdown;
    if (rawAsset !== undefined) {
      const asset = reportAsset(rawAsset);
      if (!asset) fail(403, 'This report asset is unavailable.');
      const file = bundle ? journal.archive.asset(bundle, asset) : { file: journal.liveAssetPath(row, asset.relative), type: asset.type };
      if (file.type === reportHtmlType) {
        res.set('Content-Security-Policy', reportHtmlPolicy);
        res.set('Referrer-Policy', 'no-referrer');
      }
      if (file.type !== reportMarkdownType) return res.type(file.type).sendFile(file.file, {
        cacheControl: false, acceptRanges: file.type !== reportHtmlType, dotfiles: 'allow',
      });
      if (req.query.view !== 'report') return res.redirect(`${galleryPath}?${assetQuery(asset.relative)}`);
      gallery = asset.relative;
      galleryMarkdown = readReportFile(file.file);
      if (bundle && digest(galleryMarkdown) !== file.hash) fail(422, 'The archived Markdown attachment failed verification.');
    }
    const raw = galleryMarkdown ?? (combined
      ? journal.selectCombined(row, bundle ? journal.archive.markdown(bundle) : journal.combinedRaw(row), kind)
      : bundle ? journal.archive.markdown(bundle) : journal.readMarkdown(row, kind));
    if (bundle && !gallery) {
      try { journal.archive.ensureMedia(bundle); }
      catch (error) {
        if (identity.id !== 'linux' && error.status === 404) fail(409, 'This archived report’s media has not synchronized yet.');
        throw error;
      }
    }
    const contentHash = gallery ? digest(raw) : bundle?.revision || digest(raw);
    const metadata = bundle ? journal.archive.versionMetadata(bundle, pointer) : null;
    const previousVersion = Boolean(bundle && bundle.revision !== pointer.revision);
    const cacheKey = JSON.stringify([reportPath, row.title, bundle?.revision, gallery, contentHash]);
    const cached = renderedReports.get(cacheKey);
    const continuous = !gallery && combined && kind === 'report';
    let preview;
    const reportPreview = () => preview ??= continuous ? combinedPreview(raw, row.title) : { body: gallery ? raw : journal.body(raw, row) };
    const reportBody = () => reportPreview().body;
    const images = bundle ? [] : cached?.images ?? referencedAssets(reportBody(), gallery).filter(asset => asset.type.startsWith('image/'));
    const imageVersions = Object.fromEntries(images.map(({ relative }) => {
      try {
        const file = journal.liveAssetPath(row, relative);
        const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
        return [relative, digest(`${ino}:${size}:${mtimeNs}:${ctimeNs}`).slice(0, 20)];
      } catch (error) {
        if (error.status === 403 || error.status === 404 || error.code === 'ENOENT') return [relative, 'unavailable'];
        throw error;
      }
    }));
    const imageTag = JSON.stringify(imageVersions);
    const etag = '"' + digest(JSON.stringify([contentHash, bundle?.revision, gallery, row.title, row.journalId, row.analysis, metadata, previousVersion, imageTag, continuous])) + '"';
    res.set('ETag', etag);
    if (req.get('if-none-match') === etag) return res.status(304).end();

    // Cache sanitized HTML after checking access, the report, and its media.
    const html = cached?.imageTag === imageTag ? cached.html : render(reportBody(), url => {
      if (/^https?:/i.test(url)) return url;
      if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(url)) return '#';
      const asset = reportAsset(url, gallery);
      if (!asset) {
        return gallery ? '#' : `${reportPath}?${new URLSearchParams({ asset: url, ...(bundle && { revision: bundle.revision }) })}`;
      }
      const query = assetQuery(asset.relative);
      if (asset.type === reportMarkdownType) return `${galleryPath}?${query}`;
      if (!bundle && Object.hasOwn(imageVersions, asset.relative)) query.set('v', imageVersions[asset.relative]);
      return `${reportPath}?${query}`;
    }, reportPreview().analysisLine);
    renderedReports.delete(cacheKey);
    if (Buffer.byteLength(html) <= 512 * 1024) {
      renderedReports.set(cacheKey, { html, images, imageTag });
      if (renderedReports.size > 16) renderedReports.delete(renderedReports.keys().next().value);
    }
    res.json({ title: row.title, journalId: row.journalId, project, kind, archived: Boolean(bundle),
      reportUrl: browse(row, 'report'),
      liveUrl: browse(row, 'live'), analysisUrl: row.analysis ? browse(row, 'analysis') : null,
      revision: bundle?.revision, capturedAt: metadata?.capturedAt, provenance: metadata?.provenance,
      previousVersion, warnings: bundle?.manifest.warnings, html, gallery, ...(!bundle && { imageVersions }) });
  });
  function search(query, actor) {
    const { records, matchedId } = journal.index.search(query, projects(actor));
    const items = records.map(({ row, date, instant }) => ({
      kind: 'journal', type: 'experiment', id: row.id, title: row.title, project: row.project,
      journalId: row.journalId, status: row.status, date, updated: instant, reportUrl: browse(row, 'report'),
    }));
    return { items, matchedId };
  }
  return { list: (input, actor) => list(input, actor, 'page'), read, mutate, search, reportUrl: row => browse(row, 'report') };
}
