import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import matter from './markdown.mjs';
import MarkdownIt from 'markdown-it';
import { appendEntryText } from './entry-appendix.mjs';
const workingMarkdown = new MarkdownIt();
import { atomicWrite, digest, fail } from './storage.mjs';
import { canonical } from './replica-merge.mjs';
import { reviewDefaults, reviewRoles, reviewSettings, reviewTurn, reviewLimit, reviewWords, reviewExperimentLogGuidance } from '../reviews.mjs';

const uuid = /^[a-f0-9-]{36}$/;
const block = /<!-- review:block:([a-f0-9-]{36}) -->\n([^]*?)\n<!-- review:end:\1 -->/g;
const clean = value => String(value || '').replace(/[\r\n]/g, ' ').slice(0, 180);
const stripped = object => Object.fromEntries(Object.entries(object).filter(([key]) => key !== 'text' && key !== 'hash'));
const messageHash = message => digest(canonical({ ...stripped(message), text: message.text }));
const anchorHash = data => digest(canonical({ ...data, project: null }));
const safe = (left, right) => typeof left === 'string' && typeof right === 'string' && Buffer.byteLength(left) === Buffer.byteLength(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const textBlock = (id, text) => `<!-- review:block:${id} -->\n${text}\n<!-- review:end:${id} -->`;
const stamp = at => new Date(at).toLocaleString('en-US', { timeZone: 'America/New_York', timeZoneName: 'short', dateStyle: undefined, year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function encodeReview(data) {
  const metadata = structuredClone(data);
  let body = '# Review space\n\nPaired with entry `' + data.entry_id + '`. Signatures hand over the turn; drafts do not.\n';
  for (let i = 0; i < data.sessions.length; i++) {
    const session = data.sessions[i], saved = metadata.sessions[i];
    delete saved.protocol;
    if (session.workingCopy) {
      delete saved.workingCopy.raw;
      body += `\n### Review working version\n\nSeparate from the displayed entry. Base revision: \`${session.workingCopy.baseHash}\`. Working revision: \`${session.workingCopy.hash}\`.\n\n${textBlock(session.workingCopy.id, session.workingCopy.raw)}\n`;
    }
    body += `\n## Session ${i + 1}\n\n### Review protocol\n\n${textBlock(session.id, session.protocol)}\n`;
    for (let j = 0; j < session.messages.length; j++) {
      const message = session.messages[j]; delete saved.messages[j].text;
      body += `\n### ${message.kind.replaceAll('_', ' ')}${message.kind.includes('conclusion') ? '' : ' ' + message.round}\n\nSigned by **${clean(message.name)}** (${message.role}), ${stamp(message.at)}. Message: \`${message.id}\`. Entry revision: \`${message.entryHash}\`.\n\n${textBlock(message.id, message.text)}\n`;
    }
    for (let j = 0; j < (session.summaries || []).length; j++) {
      const summary = session.summaries[j]; delete saved.summaries[j].text;
      body += `\n### Revision summary: ${clean(summary.title)}\n\nPosted by **${clean(summary.name)}** (${summary.role}), ${stamp(summary.at)}. Attribution: ${summary.attribution}. Entry revision: \`${summary.entryHash}\`.\n\n${textBlock(summary.id, summary.text)}\n`;
    }
    if (saved.events) saved.events = saved.events.map(({text, ...event}) => event);
    for (const event of session.events || []) body += `\n### Review event: ${clean(event.type)}\n\n${textBlock(event.id, event.text)}\n`;
    for (const [role, draft] of Object.entries(session.drafts)) {
      delete saved.drafts[role].text;
      body += `\n### Unsigned ${role} draft\n\n${textBlock(draft.id, draft.text)}\n`;
    }
  }
  return matter.stringify(body, metadata);
}

export function decodeReview(raw, entryId) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) fail(413, 'Keep the review below 4 MiB.');
  const { data, content } = matter(raw);
  if (data.type !== 'entry_review' || data.entry_id !== entryId || !Array.isArray(data.sessions) || data.sessions.length > 100 || !Number.isInteger(data.revision)) fail(422, 'Invalid review identity or session metadata.');
  const texts = new Map();
  for (const match of content.matchAll(block)) { if (texts.has(match[1])) fail(422, 'Duplicate review text block.'); texts.set(match[1], match[2]); }
  const take = id => { if (!uuid.test(id || '') || !texts.has(id)) fail(422, 'Review text block is missing.'); const text = texts.get(id); texts.delete(id); return text; };
  for (const session of data.sessions) {
    session.protocol = take(session.id);
    if (session.workingCopy) {
      const copy = session.workingCopy; copy.raw = take(copy.id);
      const metadata = matter(copy.raw).data;
      if (!/^[a-f0-9]{64}$/.test(copy.baseHash || '') || digest(copy.raw) !== copy.hash || metadata.id !== entryId || Buffer.byteLength(copy.raw) > 512 * 1024) fail(422, 'Invalid review working version.');
    }
    if (digest(session.protocol) !== session.protocolHash) fail(422, 'The signed review protocol was changed.');
    reviewSettings(session.settings);
    if (!Array.isArray(session.messages) || !session.participants || !session.drafts) fail(422, 'Invalid review session.');
    const history = [];
    let stopped;
    for (const message of session.messages) {
      message.text = take(message.id);
      const turn = reviewTurn({ ...session, participants: { reviewer: {}, proposer: {} }, paused: false, terminated: false, attention: null, messages: history, stopAfterRound: stopped });
      if (turn.status !== 'ready' || message.role !== turn.role || message.kind !== turn.kind || message.round !== turn.round || message.predecessor !== turn.predecessor || message.previousHash !== (history.at(-1)?.hash || null) || message.protocolHash !== session.protocolHash || message.settingsHash !== digest(canonical(session.settings)) || message.hash !== messageHash(message)) fail(422, 'Signed review history is inconsistent. Restore or resolve it before continuing.');
      if (message.kind === 'rebuttal' && message.earlyFinish && history.at(-1)?.earlyFinish) stopped = message.round;
      history.push(message);
    }
    if (session.stopAfterRound !== stopped) fail(422, 'Invalid early-finish state.');
    if (session.summaries !== undefined && (!Array.isArray(session.summaries) || session.summaries.length > 100)) fail(422, 'Invalid revision summaries.');
    let previousSummary = null;
    for (const summary of session.summaries || []) {
      summary.text = take(summary.id);
      if (!reviewRoles.includes(summary.role) || !summary.title || !summary.name || !summary.actor || !['participant','owner'].includes(summary.attribution) || !/^[a-f0-9]{64}$/.test(summary.entryHash || '') || summary.previousHash !== previousSummary || summary.hash !== messageHash(summary)) fail(422, 'Revision summary history is inconsistent.');
      previousSummary = summary.hash;
    }
    let previousEvent = null;
    for (const event of session.events || []) {
      event.text = take(event.id);
      const { hash: savedHash, ...fields } = event;
      if (event.previousHash !== previousEvent || digest(canonical(fields)) !== savedHash) fail(422, 'Review audit events are inconsistent.');
      previousEvent = savedHash;
    }
    for (const draft of Object.values(session.drafts)) draft.text = take(draft.id);
  }
  if (texts.size) fail(422, 'Unrecognized review text blocks.');
  if (matter(encodeReview(data)).content !== content) fail(422, 'Review text outside its signed/draft blocks was changed.');
  return data;
}

export class ReviewStore {
  constructor(store, { readEntry, editEntry, authorize, writable = () => true, now = () => Date.now(), versions, idleMs = 180000, onLock = () => {} }) {
    Object.assign(this, { store, readEntry, editEntry, authorize, writable, now, versions, idleMs, onLock });
    this.boot = randomUUID(); this.runtimeFile = path.join(store.state, 'review-runtime.json');
    try { this.runtime = JSON.parse(fs.readFileSync(this.runtimeFile, 'utf8')); } catch { this.runtime = {}; }
    this.runtimeSavedAt = 0;
    this.events = new EventEmitter(); this.events.setMaxListeners(200); this.claims = new Map(); this.clients = new Map(); this.closed = false;
    const file = path.join(store.state, 'review-signing.key');
    if (!fs.existsSync(file)) atomicWrite(file, randomBytes(32).toString('hex'));
    this.key = fs.readFileSync(file, 'utf8');
    this.rulesFile = path.join(store.content, '_review-rules.md');
    if (!fs.existsSync(this.rulesFile)) atomicWrite(this.rulesFile, fs.readFileSync(new URL('./review-protocol.md', import.meta.url), 'utf8'), 0o644);
  }
  location(id) {
    const note = this.store.get(id); this.store.requireProject(note.project);
    const file = path.join(this.store.projectRoot(note.project), 'reviews', id + '.review.md');
    let ancestor = file;
    while (ancestor !== this.store.content) { if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) fail(403, 'Review paths cannot be symbolic links.'); ancestor = path.dirname(ancestor); }
    return file;
  }
  access(id, actor, write = false) {
    this.authorize(actor, id, write);
    if (actor.role === 'reader') fail(403, 'Review discussion is available only to notebook editors.');
    if (write && !this.writable()) fail(423, 'Review submissions use the Linux authority. Use the Linux notebook; the Mac copy is read-only for reviews.');
  }
  rules() { return fs.readFileSync(this.rulesFile, 'utf8'); }
  load(id) {
    const file = this.location(id);
    if (!fs.existsSync(file)) return null;
    const data = decodeReview(fs.readFileSync(file, 'utf8'), id);
    const anchorFile = path.join(this.store.state, 'review-anchors', id + '.json');
    if (this.writable() && fs.existsSync(anchorFile)) {
      const anchor = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
      if (anchor.hash !== anchorHash(data)) {
        const journalFile = path.join(this.store.state, 'review-journals', id + '.json');
        const journal = fs.existsSync(journalFile) && JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        if (!journal || journal.after !== anchorHash(data)) fail(423, 'The review changed outside its coordinated editor. Resolve the file before signing.');
        atomicWrite(anchorFile, JSON.stringify({ hash: journal.after })); fs.unlinkSync(journalFile);
      }
    }
    return data;
  }
  save(id, data, version = {}) {
    data.revision++; data.updated_at = new Date(this.now()).toISOString();
    const raw = encodeReview(data); decodeReview(raw, id);
    if (fs.existsSync(this.location(id))) this.versions?.capture('review', id, fs.readFileSync(this.location(id),'utf8'), { source: 'baseline', protected: data.sessions.some(s => s.messages.length) });
    this.versions?.prepare('review', id, raw);
    const journalFile = path.join(this.store.state, 'review-journals', id + '.json');
    atomicWrite(journalFile, JSON.stringify({ after: anchorHash(data) }));
    atomicWrite(this.location(id), raw, 0o644);
    atomicWrite(path.join(this.store.state, 'review-anchors', id + '.json'), JSON.stringify({ hash: anchorHash(data) }));
    fs.unlinkSync(journalFile);
    this.versions?.capture('review', id, raw, { source: version.source || 'review-update', actor: version.actor || 'system', protected: !!version.protected });
    this.events.emit(id);
    return { id, hash: digest(raw), savedHash: digest(raw), cursor: data.revision, sessionId: data.sessions.at(-1)?.id, turn: reviewTurn(data.sessions.at(-1)) };
  }
  token(kind, value) { const encoded = Buffer.from(canonical(value)).toString('base64url'); return encoded + '.' + createHmac('sha256', this.key).update(kind + ':' + encoded).digest('base64url'); }
  unpack(kind, token) {
    if (typeof token !== 'string' || token.length > 8000) fail(403, 'A valid review capability is required.');
    const [encoded, signature] = token.split('.');
    if (!safe(signature, createHmac('sha256', this.key).update(kind + ':' + encoded).digest('base64url'))) fail(403, 'Invalid review capability.');
    try { return JSON.parse(Buffer.from(encoded, 'base64url')); } catch { fail(403, 'Invalid review capability.'); }
  }
  participant(data, input, actor, reconnect = false) {
    const session = data.sessions.at(-1), identity = this.unpack('participant', input.participantToken);
    const participant = session?.participants[identity.role];
    if (identity.entry !== input.id || identity.session !== session?.id || identity.actor !== actor.login || identity.participant !== participant?.id) fail(403, 'The participant capability does not match this review role.');
    this.seen(session, participant);
    if (reconnect && session.attention?.role === identity.role && this.writable()) {
      this.audit(session, 'participant_reconnected', actor.login, `The assigned ${identity.role} reconnected. Fresh context and a new claim are required.`, { reason: session.attention.reason });
      delete session.attention; this.save(input.id, data, {source:'reconnected',actor:actor.login});
    }
    return { session, participant, role: identity.role };
  }
  capability(input, actor, result) {
    const data = this.load(input.id), session = data.sessions.at(-1), participant = session.participants[result.role];
    if (participant?.id !== result.participantId || participant.actor !== actor.login) fail(403, 'This participant has been replaced.');
    return { ...result, participantToken: this.token('participant', { entry: input.id, session: session.id, participant: participant.id, role: result.role, actor: actor.login }) };
  }
  ensureHash(input, data) { if (!input.expectedHash) fail(428, 'Read the review and include expectedHash.'); if (input.expectedHash !== digest(encodeReview(data))) fail(409, 'The review changed. Read its context again.'); }
  requireData(id) { const data = this.load(id); if (!data) fail(404, 'Start a review for this entry first.'); return data; }
  reviewEntry(session, displayed) {
    if (!session?.workingCopy) return displayed;
    const copy = session.workingCopy;
    return { ...displayed, title: matter(copy.raw).data.title, raw: copy.raw, hash: copy.hash, savedHash: copy.hash, isReviewCopy: true, baseHash: copy.baseHash };
  }
  workingVersion(id, sessionId, actor) {
    const data = this.requireData(id);
    const latest = data.sessions.at(-1);
    const session = data.sessions.find(item => item.id === sessionId);
    if (!session?.workingCopy) fail(404, 'This session has no shared working version.');
    const { raw, hash, baseHash } = session.workingCopy;
    const file = path.join(this.store.state, 'review-history', id, baseHash + '.md');
    const base = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (base !== null && digest(base) !== baseHash) fail(422, 'The original review snapshot failed verification.');
    const entry = this.readEntry(id, actor);
    const parsed = matter(raw);
    const original = matter(base ?? entry.raw).data;
    const metadata = { ...parsed.data };
    for (const field of ['pinned', 'pinned_at']) {
      if (Object.hasOwn(original, field)) metadata[field] = original[field];
      else delete metadata[field];
    }
    const withStatus = status => {
      const next = { ...metadata, status };
      return canonical(next) === canonical(parsed.data) ? raw : matter.stringify(parsed.content, next);
    };
    const draft = withStatus('draft'), published = withStatus('published');
    const matchesEntry = candidate => {
      const revision = digest(candidate);
      return entry.hash === revision && entry.savedHash === revision;
    };
    const alreadyDraft = matchesEntry(draft), alreadyPublished = matchesEntry(published);
    const signed = session.messages.filter(message => message.kind.endsWith('_conclusion'));
    const complete = reviewTurn(session).status === 'complete' && signed.length === 2 && signed.every(message => message.entryHash === hash);
    const mayApply = actor.role === 'owner' && this.writable() && session === latest && complete && base !== null;
    const isOriginal = entry.hash === baseHash && entry.savedHash === baseHash;
    const canDraft = mayApply && isOriginal && !alreadyDraft && !alreadyPublished;
    const canPublish = mayApply && (isOriginal || alreadyDraft) && !alreadyPublished;
    return { raw, hash, base, baseHash, entryHash: entry.hash, canDraft, canPublish, alreadyDraft, alreadyPublished, draft, published, complete, latest: session === latest };
  }
  newWorkingCopy(entry) {
    return { id: randomUUID(), baseHash: entry.hash, hash: entry.hash, raw: entry.raw, updated_at: new Date(this.now()).toISOString() };
  }
  pinEntry(id, entry) {
    this.versions?.prepare('entry', id, entry.raw);
    const file = path.join(this.store.state, 'review-history', id, entry.hash + '.md');
    if (!fs.existsSync(file)) atomicWrite(file, entry.raw, 0o644);
  }
  start(input, actor) {
    this.access(input.id, actor, true);
    const note = this.readEntry(input.id, actor); if (note.hash !== note.savedHash) fail(423, 'Wait for the entry to finish saving before starting a review.'); if (note.type === 'overview') fail(400, 'Start reviews on individual entries.');
    let data = this.load(input.id);
    if (data) { this.ensureHash(input, data); if (!['complete', 'cancelled'].includes(reviewTurn(data.sessions.at(-1)).status)) fail(409, 'This entry already has an active review.'); }
    let settings; try { settings = reviewSettings(input.settings); } catch (error) { fail(422, error.message); }
    const protocol = this.rules();
    data ||= { id: 'review-' + input.id, entry_id: input.id, project: note.project, type: 'entry_review', schema: 1, revision: 0, sessions: [] };
    this.pinEntry(input.id, note);
    data.sessions.push({ workingCopy: this.newWorkingCopy(note), strict: true, events: [], id: randomUUID(), created_at: new Date(this.now()).toISOString(), protocol, protocolHash: digest(protocol), settings, participants: {}, messages: [], drafts: {}, paused: false, terminated: false });
    const result = this.save(input.id, data, {source:'session-start',actor:actor.login}); this.onLock(input.id); return result;
  }
  read(input, actor) {
    this.access(input.id, actor);
    const displayedEntry = this.readEntry(input.id, actor), data = this.load(input.id), protocol = data?.sessions.at(-1)?.protocol || this.rules();
    const project = displayedEntry.project;
    const experimentLogs = { project, url: project ? `/#/project/${encodeURIComponent(project)}/journal` : '/#/journal', guidance: reviewExperimentLogGuidance };
    if (!data) return { protocol, protocolHash: digest(protocol), experimentLogs, id: input.id, exists: false, defaults: reviewDefaults, authority: 'linux', writable: this.writable(), entryHash: displayedEntry.hash };
    this.health(input.id, data);
    const session = data.sessions.at(-1), entry = this.reviewEntry(session, displayedEntry);
    let identity;
    if (input.participantToken) identity = this.participant(data, input, actor, true);
    const hash = digest(encodeReview(data)), turn = reviewTurn(session), last = session.messages.at(-1);
    const claim = this.claims.get(session.id);
    const participants = Object.fromEntries(Object.entries(session.participants).map(([role, participant]) => [role, { id: participant.id, name: participant.name, provider: participant.provider, capabilities: participant.capabilities, lastSeen: this.clients.get(participant.id)?.lastSeen || null, waitVerified: !!this.clients.get(participant.id)?.waitVerified }]));
    return { protocol, protocolHash: session.protocolHash, experimentLogs, id: input.id, exists: true, authority: 'linux', writable: this.writable(), hash, savedHash: hash, cursor: data.revision, sessionId: session.id, turn,
      settings: session.settings, strict: session.strict !== false, attention: session.attention || null, events: session.events || [], retention: this.versions?.prune(input.id), participants, role: identity?.role, summaries: session.summaries || [], messages: session.messages, drafts: session.drafts, sessions: data.sessions.map(s => ({ id: s.id, created_at: s.created_at, turn: reviewTurn(s), settings: s.settings, messages: s.messages, summaries: s.summaries || [], events: s.events || [], workingCopy: s.workingCopy || null })),
      entryPolicy: 'Review edits change only the shared review working version. Never edit the displayed entry as part of a review. Proposer conclusion must summarize modifications, deferred suggestions and unresolved issues; say explicitly when nothing changed. Completion leaves the displayed entry alone. The owner can make the signed working version the main draft or publish it after the review.',
      displayedEntry: { id: displayedEntry.id, hash: displayedEntry.hash, title: displayedEntry.title },
      entry: { id: entry.id, title: entry.title, hash: entry.hash, savedHash: entry.savedHash, raw: entry.raw, isReviewCopy: !!entry.isReviewCopy, baseHash: entry.baseHash || null },
      contextToken: this.token('context', { entry: input.id, session: session.id, reviewHash: hash, entryHash: entry.hash, displayedEntryHash: displayedEntry.hash, protocolHash: session.protocolHash, at: this.now() }),
      stale: !!last && last.entryHash !== entry.hash, finalEntryHash: session.messages.find(m => m.kind === 'reviewer_conclusion')?.entryHash || null,
      claim: claim && claim.until > this.now() ? { participantId: claim.participantId, generation: claim.generation, expiresAt: new Date(claim.until).toISOString() } : null,
      raw: encodeReview(data), relativePath: path.relative(this.store.content, this.location(input.id)), url: `/#/note/${input.id}?review=1`, markdownUrl: `/api/notes/${input.id}/review/raw?view=1` };
  }
  join(input, actor) {
    this.access(input.id, actor, true); const data = this.requireData(input.id); this.ensureHash(input, data);
    const session = data.sessions.at(-1);
    if (!reviewRoles.includes(input.role)) fail(422, 'Choose reviewer or proposer.');
    if (['complete', 'cancelled'].includes(reviewTurn(session).status)) fail(409, 'This review session has ended.');
    if (session.participants[input.role]) fail(409, 'This role is already assigned. Resume with its participant token, or ask the owner to release the role.');
    if (input.capabilities?.wait !== true && input.capabilities?.resume !== true) fail(422, 'This participant needs a wait or authorized resume connection for automatic review.');
    const participant = { id: randomUUID(), name: clean(input.name).trim(), provider: clean(input.provider || 'unspecified'), capabilities: input.capabilities, actor: actor.login };
    if (!participant.name) fail(422, 'Give the participant a name.');
    session.participants[input.role] = participant; this.seen(session,participant);
    this.runtime[session.id] ||= {}; this.runtime[session.id][participant.id]={lastSeen:this.now()};this.persistRuntime(true);
    return { ...this.save(input.id, data), participantId: participant.id, role: input.role };
  }
  context(data, input, actor) {
    const identity = this.participant(data, input, actor), context = this.unpack('context', input.contextToken), displayedEntry = this.readEntry(input.id, actor), entry = this.reviewEntry(identity.session, displayedEntry);
    this.ensureHash(input, data);
    if (input.protocolHash !== identity.session.protocolHash || context.protocolHash !== identity.session.protocolHash || context.reviewHash !== input.expectedHash || context.entry !== input.id || context.session !== identity.session.id || context.entryHash !== entry.hash || context.displayedEntryHash !== displayedEntry.hash || this.now() - context.at > 30 * 60 * 1000) fail(409, 'Read the protocol and current entry again before continuing.');
    if (entry.hash !== entry.savedHash) fail(423, 'Wait for the entry to finish saving before signing.');
    return { ...identity, entry, displayedEntry };
  }
  claim(input, actor) {
    this.access(input.id, actor, true); const data = this.requireData(input.id), identity = this.context(data, input, actor), turn = reviewTurn(identity.session);
    if (turn.status !== 'ready' || turn.role !== identity.role) fail(409, 'Wait for your signed turn signal before claiming this review.');
    const current = this.claims.get(identity.session.id);
    if (current && current.until > this.now() && current.participantId !== identity.participant.id) fail(409, 'Another participant holds this turn.');
    if (current && current.until > this.now() && current.participantId === identity.participant.id) {
      if (input.generation !== current.generation) fail(409, 'This turn is already claimed. Use its current generation or wait for it to expire.');
      current.until = this.now() + 15 * 60 * 1000;
      this.runtime[identity.session.id] ||= {}; this.runtime[identity.session.id].claim = {participantId:current.participantId,until:current.until,turn:current.turn,boot:this.boot}; this.persistRuntime(true);
      return { id: input.id, hash: input.expectedHash, generation: current.generation, expiresAt: new Date(current.until).toISOString(), turn };
    }
    const claim = { participantId: identity.participant.id, generation: randomUUID(), turn: turn.index, until: this.now() + 15 * 60 * 1000 };
    this.claims.set(identity.session.id, claim);
    this.runtime[identity.session.id] ||= {}; this.runtime[identity.session.id].claim = {participantId:claim.participantId,until:claim.until,turn:claim.turn,boot:this.boot}; this.persistRuntime(true);
    return { id: input.id, hash: input.expectedHash, generation: claim.generation, expiresAt: new Date(claim.until).toISOString(), turn };
  }
  guard(data, input, actor, withContext = true) {
    const identity = withContext ? this.context(data, input, actor) : this.participant(data, input, actor), turn = reviewTurn(identity.session), claim = this.claims.get(identity.session.id);
    if (turn.status !== 'ready' || turn.role !== identity.role || !claim || claim.participantId !== identity.participant.id || claim.generation !== input.generation || claim.until <= this.now() || claim.turn !== turn.index) fail(409, 'Your turn claim is stale or this is not your turn. Read and claim the current turn.');
    return { ...identity, turn, claim };
  }
  draft(input, actor) {
    this.access(input.id, actor, true); const data = this.requireData(input.id), { session, participant, role } = this.guard(data, input, actor);
    if (typeof input.text !== 'string' || Buffer.byteLength(input.text) > 128 * 1024 || input.text.includes('<!-- review:')) fail(422, 'Use ordinary review Markdown below 128 KiB.');
    session.drafts[role] = { id: session.drafts[role]?.id || randomUUID(), participantId: participant.id, text: input.text, at: new Date(this.now()).toISOString() };
    return this.save(input.id, data);
  }
  sign(input, actor) {
    this.access(input.id, actor, true); const data = this.requireData(input.id), { session, participant, role, turn, entry, displayedEntry } = this.guard(data, input, actor);
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.includes('<!-- review:') || Buffer.byteLength(input.text) > 128 * 1024) fail(422, 'Provide the complete response as Markdown below 128 KiB.');
    if (reviewWords(input.text) > reviewLimit(session, turn.kind)) fail(422, `This response exceeds the ${reviewLimit(session, turn.kind)} word limit.`);
    const final = session.messages.find(message => message.kind === 'reviewer_conclusion');
    if (final && (final.entryHash !== entry.hash || (final.displayedEntryHash && final.displayedEntryHash !== displayedEntry.hash))) fail(409, 'The entry changed between conclusions. Restore the reviewed revision or start a new session after terminating this one.');
    const previous = session.messages.at(-1);
    const message = { id: randomUUID(), requestId: input.requestId, participantId: participant.id, name: participant.name, role, kind: turn.kind, round: turn.round, at: new Date(this.now()).toISOString(), predecessor: turn.predecessor, previousHash: previous?.hash || null, protocolHash: session.protocolHash, settingsHash: digest(canonical(session.settings)), entryHash: entry.hash, displayedEntryHash: displayedEntry.hash, text: input.text, earlyFinish: !!input.earlyFinish };
    message.hash = messageHash(message);
    // Immutable entry snapshots are Markdown and included in backup/replication.
    this.pinEntry(input.id, entry);
    if (turn.kind === 'rebuttal' && message.earlyFinish && previous?.earlyFinish) session.stopAfterRound = turn.round;
    session.messages.push(message); delete session.drafts[role];
    const result = this.save(input.id, data, {source:'review-sign',actor:actor.login,protected:true}); this.claims.delete(session.id);
    if(this.runtime[session.id]) delete this.runtime[session.id].claim; this.persistRuntime(true);
    return { ...result, message };
  }
  summary(input, actor) {
    this.access(input.id, actor, true);
    const data = this.requireData(input.id); this.ensureHash(input, data);
    const session = data.sessions.find(item => item.id === input.sessionId);
    if (!session) fail(404, 'Choose an existing review session.');
    if (reviewTurn(session).status !== 'complete') fail(409, 'Revision summaries follow both conclusions. Finish the review first.');
    if ((session.summaries || []).length >= 100) fail(422, 'Keep each session below 100 revision summaries.');
    let participant, role = input.role, attribution = 'owner';
    if (input.participantToken) {
      const identity = this.unpack('participant', input.participantToken);
      participant = session.participants[identity.role];
      if (identity.entry !== input.id || identity.session !== session.id || identity.actor !== actor.login || identity.participant !== participant?.id || (role && role !== identity.role)) fail(403, 'Use the capability for your own assigned role and session.');
      role = identity.role; attribution = 'participant';
    } else if (actor.role !== 'owner') fail(403, 'Use your private participant capability to post a revision summary.');
    if (!reviewRoles.includes(role)) fail(422, 'Choose proposer or reviewer attribution.');
    let text = input.text, title = clean(input.title || 'Revision summary').trim(), source;
    if (input.sourceEntryId) {
      if (actor.role !== 'owner') fail(403, 'Only the owner can attach an existing notebook entry.');
      if (input.sourceEntryId === input.id) fail(422, 'The reviewed entry cannot be its own summary source.');
      const entry = this.readEntry(input.sourceEntryId, actor);
      if (entry.hash !== input.sourceExpectedHash) fail(409, 'The source entry changed. Read it again.');
      text = matter(entry.raw).content.trim(); title = clean(input.title || entry.title).trim();
      source = { entryId: entry.id, title: entry.title, hash: entry.hash };
    }
    if (!title || typeof text !== 'string' || !text.trim() || text.includes('<!-- review:') || Buffer.byteLength(text) > 128 * 1024) fail(422, 'Provide a title and summary Markdown below 128 KiB.');
    const wordLimit = reviewLimit(session, `${role}_conclusion`);
    if (reviewWords(text) > wordLimit) fail(422, `This revision summary exceeds the ${wordLimit}-word ${role} conclusion limit.`);
    const entry = this.readEntry(input.id, actor);
    const summary = { id: randomUUID(), requestId: input.requestId, title, name: participant?.name || clean(actor.name || actor.login), actor: actor.login, participantId: participant?.id || null, role, attribution, at: new Date(this.now()).toISOString(), entryHash: entry.hash, previousHash: session.summaries?.at(-1)?.hash || null, ...(source ? {source} : {}), text };
    summary.hash = messageHash(summary);
    this.versions?.prepare('entry', input.id, entry.raw);
    const snapshot = path.join(this.store.state, 'review-history', input.id, entry.hash + '.md');
    if (!fs.existsSync(snapshot)) atomicWrite(snapshot, entry.raw, 0o644);
    (session.summaries ||= []).push(summary);
    return { ...this.save(input.id, data, {source:'revision-summary', actor:actor.login, protected:true}), summary };
  }
  async edit(input, actor) {
    this.access(input.id, actor, true); const data = this.requireData(input.id); const identity = this.guard(data, input, actor);
    if (identity.role !== 'proposer' || identity.turn.kind !== 'rebuttal') fail(403, 'Only the proposer can change the entry during its rebuttal turn.');
    const { session, entry } = identity;
    if (!input.entryExpectedHash) fail(428, 'Read the review working version and include entryExpectedHash.');
    if (input.entryExpectedHash !== entry.hash) fail(409, 'The review working version changed. Read review context again.');
    if (typeof input.text !== 'string') fail(422, 'Include Markdown text.');
    const old = entry.raw;
    let next;
    if (input.operation === 'append' || input.operation === 'appendix') next = appendEntryText(workingMarkdown, old, input.text, { appendix: input.operation === 'appendix' });
    else if (input.operation === 'replace') next = input.text;
    else if (input.operation === 'section') {
      const parsed = matter(old), lines = parsed.content.split('\n'), tokens = workingMarkdown.parse(parsed.content, {});
      const headings = tokens.flatMap((token, index) => token.type === 'heading_open' && token.map ? [{ start: token.map[0], end: token.map[1], depth: Number(token.tag.slice(1)), title: tokens[index + 1]?.content.trim() }] : []);
      const at = headings.findIndex(heading => heading.title === input.section);
      if (at < 0) fail(404, 'Section not found.');
      const heading = headings[at], end = headings.slice(at + 1).find(item => item.depth <= heading.depth)?.start ?? lines.length;
      lines.splice(heading.end, end - heading.end, '', input.text, ''); next = matter.stringify(lines.join('\n'), parsed.data);
    } else fail(422, 'Choose append, appendix, replace or section.');
    if (next.includes('<!-- review:')) fail(422, 'Review working Markdown cannot contain review control markers.');
    this.store.validate(input.id, next);
    // Preserve legacy signed sessions: create a copy on their first new edit,
    // without rewriting their protocol or any previous signed statement.
    if (!session.workingCopy) {
      session.workingCopy = this.newWorkingCopy(entry);
      this.audit(session, 'working_copy_created', actor.login, 'Further proposer edits use a separate review working version; the displayed entry remains unchanged.', { baseHash: entry.hash });
    }
    this.pinEntry(input.id, entry);
    session.workingCopy.raw = next; session.workingCopy.hash = digest(next); session.workingCopy.updated_at = new Date(this.now()).toISOString();
    this.save(input.id, data, { source: 'review-working-edit', actor: actor.login });
    return { id: input.id, hash: digest(next), savedHash: digest(next), raw: next, isReviewCopy: true, baseHash: session.workingCopy.baseHash, displayedEntryHash: this.readEntry(input.id, actor).hash };
  }
  control(input, actor) {
    this.access(input.id, actor, true); if (actor.role !== 'owner') fail(403, 'Only the owner can pause, resume, cancel or reassign a review.');
    const data = this.requireData(input.id); this.ensureHash(input, data); const session = data.sessions.at(-1);
    if (input.action === 'pause') session.paused = true;
    else if (input.action === 'resume') { session.paused = false; delete session.attention; for (const p of Object.values(session.participants)) this.seen(session,p); }
    else if (input.action === 'cancel') session.terminated = true;
    else if (input.action === 'release_role' && reviewRoles.includes(input.role)) {
      if (!session.paused) fail(409, 'Pause the review before handing a role to a different agent.');
      delete session.participants[input.role];
    } else fail(422, 'Choose pause, resume, cancel or release_role.');
    this.audit(session, 'owner_'+input.action, actor.login, `Owner action: ${input.action}${input.role ? ' '+input.role : ''}.`);
    this.claims.delete(session.id); if(this.runtime[session.id])delete this.runtime[session.id].claim; this.persistRuntime(true); return this.save(input.id, data, {source:'owner-control',actor:actor.login,protected:true});
  }
  async wait(input, actor, recheck = () => actor) {
    this.access(input.id, actor); const data = this.requireData(input.id), identity = this.participant(data, input, actor);
    if (!Number.isInteger(input.cursor) || input.cursor < 0 || input.cursor > data.revision) fail(409, 'Read the current review cursor before waiting.');
    const deadline = this.now() + Math.min(55000, Math.max(0, input.timeoutMs ?? 25000));
    while (!this.closed) {
      this.access(input.id, recheck());
      const current = this.requireData(input.id); this.health(input.id, current); const session = current.sessions.at(-1);
      if (session.id !== identity.session.id || session.participants[identity.role]?.id !== identity.participant.id) return { id: input.id, status: 'revoked', cursor: current.revision };
      const turn = reviewTurn(session), count = session.messages.filter(m => m.role === identity.role && m.kind.endsWith('conclusion')).length;
      const status = count ? 'role_complete' : turn.status === 'complete' ? 'session_complete' : ['paused', 'cancelled', 'needs_attention'].includes(turn.status) ? turn.status : turn.status === 'ready' && turn.role === identity.role ? 'ready' : 'waiting';
      this.clients.set(identity.participant.id, { lastSeen: this.now(), waitVerified: true }); this.seen(session,identity.participant);
      if (status !== 'waiting' || this.now() >= deadline) return { id: input.id, status, attention: session.attention || null, cursor: current.revision, sessionId: session.id, participantId: identity.participant.id, signalId: `${session.id}:${turn.index ?? status}`, transcriptHead: session.messages.at(-1)?.hash || session.id, turn, protocolHash: session.protocolHash, message: 'Only ready authorizes a fresh read and turn claim. A timeout is still waiting.' };
      await new Promise(resolve => { let timer; const done = () => { clearTimeout(timer); this.events.off(input.id, done); resolve(); }; this.events.once(input.id, done); timer = setTimeout(done, Math.min(1000, Math.max(1, deadline - this.now()))); });
    }
    return { id: input.id, status: 'disconnected', cursor: input.cursor };
  }
  audit(session, type, actor, text, details = {}) {
    const event = {id:randomUUID(),type,actor,at:new Date(this.now()).toISOString(),text,details,previousHash:session.events?.at(-1)?.hash || null};
    event.hash=digest(canonical(event)); (session.events ||= []).push(event); return event;
  }
  persistRuntime(force=false) { if(force || this.now()-this.runtimeSavedAt>10000){atomicWrite(this.runtimeFile,JSON.stringify(this.runtime));this.runtimeSavedAt=this.now();} }
  seen(session,participant) {
    this.clients.set(participant.id,{...this.clients.get(participant.id),lastSeen:this.now()});
    this.runtime[session.id] ||= {}; this.runtime[session.id][participant.id]={lastSeen:this.now()};this.persistRuntime();
  }
  active(id) {
    const data=this.load(id),session=data?.sessions.at(-1);
    return session && !['complete','cancelled','not_started'].includes(reviewTurn(session).status) && session.strict !== false ? session : null;
  }
  assertEntryWritable(id) { if(this.active(id))fail(423,'This entry is locked by an active review. Use the claimed proposer edit tool, or an explicit owner correction in Review.'); }
  health(id,data=this.requireData(id)) {
    if(!this.writable())return;
    const session=data.sessions.at(-1),turn=reviewTurn(session);
    if(!['ready','awaiting_participants'].includes(turn.status))return;
    const participant=session.participants[turn.role];if(!participant)return;
    const runtime=this.runtime[session.id]||{},claim=this.claims.get(session.id),saved=runtime.claim;
    let reason;
    if(saved&&saved.turn===turn.index&&saved.boot!==this.boot)reason='server_restart';
    else if(claim&&claim.until<=this.now())reason='claim_expired';
    else if(!claim && this.now()-(runtime[participant.id]?.lastSeen || Date.parse(session.created_at))>this.idleMs)reason='participant_idle';
    if(!reason)return;
    session.attention={reason,role:turn.role,at:new Date(this.now()).toISOString()};
    this.audit(session,'needs_attention','system',`The ${turn.role} needs to reconnect and reconcile (${reason}).`,session.attention);
    this.claims.delete(session.id);if(this.runtime[session.id])delete this.runtime[session.id].claim;this.persistRuntime(true);
    this.save(id,data,{source:'connection-health',actor:'system',protected:true});
  }
  tick() { if(!this.writable())return;for(const note of this.store.notes())try{if(this.load(note.id))this.health(note.id);}catch{} }
  async override(input,actor) {
    this.access(input.id,actor,true);if(actor.role!=='owner')fail(403,'Only the owner can make a review override.');
    if(!input.reason?.trim()||input.reason.length>1000)fail(422,'Give a reason for the owner correction.');
    const data=this.requireData(input.id);this.ensureHash(input,data);const session=data.sessions.at(-1);
    if(!this.active(input.id))fail(409,'There is no active review to override.');
    const entry=this.readEntry(input.id,actor);if(input.entryExpectedHash!==entry.hash)fail(409,'The entry changed. Read it again before making a correction.');
    this.store.validate(input.id,input.text);session.paused=true;this.claims.delete(session.id);
    const beforeHash=entry.hash,afterHash=digest(input.text);
    const event=this.audit(session,'override_intent',actor.login,input.reason.trim(),{beforeHash,afterHash});
    this.save(input.id,data,{source:'owner-override-intent',actor:actor.login,protected:true});
    try {
      const result=await this.editEntry({...input,operation:'replace',ownerOverride:true},actor,()=>{const current=this.requireData(input.id);if(!current.sessions.at(-1).paused)fail(409,'Owner correction requires the review to remain paused.');});
      const updated=this.requireData(input.id);this.audit(updated.sessions.at(-1),'override_committed',actor.login,input.reason.trim(),{intent:event.id,beforeHash,afterHash:result.hash});
      this.save(input.id,updated,{source:'owner-override',actor:actor.login,protected:true});return result;
    } catch(error) {
      const updated=this.requireData(input.id);this.audit(updated.sessions.at(-1),'override_failed',actor.login,'Owner correction failed; reconcile the intended and current revisions.',{intent:event.id,beforeHash,afterHash});this.save(input.id,updated,{source:'owner-override-failed',actor:actor.login,protected:true});throw error;
    }
  }
  close() { this.closed = true; for (const name of this.events.eventNames()) this.events.emit(name); }
}
