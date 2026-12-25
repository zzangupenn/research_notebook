import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { reviewLineDiff, reviewPreviewDiff } from './review-diff.mjs';
import { reviewDefaults, reviewWords, reviewLimit, reviewDisplayMarkdown, reviewExperimentLogGuidance } from '../reviews.mjs';

const label = kind => ({ review: 'Review', rebuttal: 'Rebuttal', reviewer_conclusion: 'Reviewer conclusion', proposer_conclusion: 'Proposer conclusion' }[kind] || kind);
const signatureDate = value => new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const fields = { maxRounds: 'Rounds', reviewWords: 'Review word limit', rebuttalWords: 'Rebuttal word limit', reviewerConclusionWords: 'Reviewer conclusion limit', proposerConclusionWords: 'Proposer conclusion limit' };

const reviewChatReply = {
  reviewer: 'After signing and verifying your conclusion and completing your assigned role, reply in this chat. List your major suggestions, then propose concrete new ideas or research directions. Explain why each is worth pursuing and how it could be tested. Identify ideas that are still hypotheses.',
  proposer: 'After signing and verifying your conclusion and completing your assigned role, reply in this chat. Explain what you actually changed in the shared review working version in response to the reviewer’s major suggestions. Reference finding IDs when available. Identify suggestions you deferred or declined, and say explicitly if nothing changed.',
};

function ReviewMessageCard({ title, signature, role, summary = false, defaultExpanded = false, children }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return <details className={`review-message ${role}${summary ? ' revision-summary' : ''}`} open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary className="review-message-toggle" aria-label={title}><span role="heading" aria-level="3" className="review-message-title">{title}</span><span className="review-message-signature">{signature}</span></summary>{children}</details>;
}

function ReviewVersionPreview({ original, edited }) {
  const blocks = useMemo(() => original == null ? null : reviewPreviewDiff(original, edited), [original, edited]);
  if (!blocks) return <>
    <p className="entry-tool-hint">The original review snapshot is unavailable.</p>
    <div className="markdown-preview" dangerouslySetInnerHTML={{ __html: edited }}/>
  </>;
  const changed = blocks.some(block => block.kind !== 'same');
  return <>
    <p className="entry-tool-hint">{changed ? 'Compared with the original review snapshot. + Added · − Removed' : 'No changes in the rendered content.'}</p>
    <div className="markdown-preview">
      {blocks.map(({ kind, text }, index) => kind === 'same'
        ? <div key={index} className="review-preview-unchanged" dangerouslySetInnerHTML={{ __html: text }}/>
        : <div key={index} className={`review-preview-change ${kind}`} role="group" aria-label={kind === 'added' ? 'Added content' : 'Removed content'}>
          <span className="review-preview-marker" aria-hidden="true">{kind === 'added' ? '+' : '−'}</span>
          <div className="review-preview-content" dangerouslySetInnerHTML={{ __html: text }}/>
        </div>)}
    </div>
  </>;
}

function ReviewWorkingVersion({ id, session, offerActions, api, post, notify, onApplied }) {
  const url = `/api/notes/${id}/review/sessions/${session.id}`;
  const [version, setVersion] = useState(null), [visible, setVisible] = useState(false);
  const [showChanges, setShowChanges] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const diff = useMemo(() => version?.base != null && visible && showChanges
    ? reviewLineDiff(version.base, version.raw) : null, [version, visible, showChanges]);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const current = action !== 'view' && visible && version ? version : await api(url + '/version');
      setVersion(current);
      if (action === 'view') {
        setVisible(true);
        return;
      }
      const publish = action === 'publish';
      if (!(publish ? current.canPublish : current.canDraft)) {
        if (current.alreadyPublished || (!publish && current.alreadyDraft)) return;
        setError('The latest completed review can be applied while the original entry is still current. You can also publish the unchanged reviewed draft.');
        return;
      }
      const saved = await post(url + '/' + action, {
        expectedEntryHash: current.entryHash, expectedWorkingHash: current.hash, requestId: crypto.randomUUID(),
      });
      setVersion({ ...current, entryHash: saved.hash, alreadyDraft: !publish, alreadyPublished: publish, canDraft: false, canPublish: !publish });
      notify(publish ? 'Reviewed version published.' : 'Reviewed version is now the main draft.');
      await onApplied();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  return <div className="review-version-controls">
    <div className="review-version-actions">
      <button type="button" className="button secondary" aria-expanded={visible} disabled={busy}
        onClick={() => visible ? setVisible(false) : run('view')}>{visible ? 'Hide shared version' : 'View shared version'}</button>
      {offerActions && !version?.alreadyDraft && !version?.alreadyPublished && <button type="button" className="button secondary" disabled={busy}
        title="Replace the displayed entry with this version and mark it Draft." onClick={() => run('draft')}>Display as main draft</button>}
      {offerActions && !version?.alreadyPublished && <button type="button" className="button primary" disabled={busy}
        onClick={() => run('publish')}>Publish edited version</button>}
      {version?.alreadyDraft && <span role="status">Main draft</span>}
      {version?.alreadyPublished && <span role="status">Published</span>}
    </div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {visible && version && <section className="review-version-panel" aria-label="Shared review version">
      <div className="review-version-actions">
        <button type="button" className="button secondary" aria-pressed={showChanges} onClick={() => setShowChanges(true)}>Changes</button>
        <button type="button" className="button secondary" aria-pressed={!showChanges} onClick={() => setShowChanges(false)}>Preview</button>
      </div>
      {showChanges ? diff ? <>
        <p className="entry-tool-hint">Compared with the original review snapshot. + Added · − Removed</p>
        <pre className="review-version-diff" tabIndex={0} aria-label="Markdown changes">{diff.map(({kind, text}, index) =>
          <span key={index} className={kind}><span aria-hidden="true">{kind === 'added' ? '+' : kind === 'removed' ? '−' : ' '}</span>{text}{'\n'}</span>)}</pre>
      </> : <p role="status">The original review snapshot is unavailable. Open Preview to read the shared version.</p>
        : <ReviewVersionPreview original={version.baseHtml} edited={version.html}/>}
    </section>}
  </div>;
}

export function EntryReview({ id, active, user, api, post, notify, statusTarget, onApplied }) {
  const [overrideOpen,setOverrideOpen]=useState(false),[overrideText,setOverrideText]=useState(''),[overrideReason,setOverrideReason]=useState(''),[overrideBase,setOverrideBase]=useState(''),[entryDraft,setEntryDraft]=useState(null),[entryBase,setEntryBase]=useState('');
  const [review, setReview] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState({ ...reviewDefaults }), [text, setText] = useState(''), [claim, setClaim] = useState(null), [name, setName] = useState(user.name || 'Notebook owner');
  const key = `notebook-review-participant-${id}`;
  const [identity, setIdentity] = useState(() => { try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; } });
  const refresh = useCallback(async () => {
    const value = await post(`/api/notes/${id}/review/read`, { ...(identity?.participantToken ? { participantToken: identity.participantToken } : {}) });
    setReview(value); setError(''); return value;
  }, [id, identity?.participantToken]);
  useEffect(() => {
    if (!active) return;
    let closed = false;
    const run = () => refresh().catch(error => { if (!closed) setError(error.message); });
    run(); const timer = setInterval(run, 5000);
    return () => { closed = true; clearInterval(timer); };
  }, [active, refresh]);
  const action = async callback => { setBusy(true); setError(''); try { await callback(); await refresh(); } catch (error) { setError(error.message); } finally { setBusy(false); } };
  const send = (kind, input) => post(`/api/notes/${id}/review/${kind}`, { ...input, requestId: crypto.randomUUID() });
  const fresh = async () => {
    const current = await refresh();
    return { id, participantToken: identity.participantToken, expectedHash: current.hash, contextToken: current.contextToken, protocolHash: current.protocolHash };
  };
  async function join(role) {
    const current = await refresh();
    const result = await send('join', { role, name, provider: 'Browser', capabilities: { wait: true }, expectedHash: current.hash });
    sessionStorage.setItem(key, JSON.stringify(result)); setIdentity(result); setClaim(null); setText('');
  }
  async function claimTurn() {
    const result = await send('claim', { ...await fresh(), ...(claim ? { generation: claim.generation } : {}) });
    setClaim(result);
  }
  const [summaryTitle,setSummaryTitle]=useState(''),[summaryText,setSummaryText]=useState(''),[summaryRole,setSummaryRole]=useState('proposer');
  const turn = review?.turn, myTurn = identity && turn?.status === 'ready' && turn.role === identity.role;
  const maxWords = review?.exists && turn?.kind ? reviewLimit({ settings: review.settings }, turn.kind) : 0;
  const words = reviewWords(text);
  const copyInstructions = async role => {
    const journalUrl = new URL(review.experimentLogs?.url || '/#/journal', location.origin).href;
    const instruction = `Participate in the notebook review for entry ${id} as ${role}. Start with notebook_review_read and read its protocol first. Join only this assigned role with a fresh requestId, your name/provider and capabilities.wait=true if you can continue the wait loop. Retain the private participantToken. Only top-level wait status ready grants a turn; nested readiness can belong to the other role. On needs_attention, reconnect by reading with your existing capability, reconcile and reclaim without changing identity. On ready, reread context and claim the turn; respond within the configured limits, sign and verify read-back. Then call notebook_review_wait with the latest cursor until your next turn or role_complete. Waiting timeouts are not permission to respond and do not finish this task. Edit only the shared review working version through notebook_review_entry_edit; never modify the displayed entry during review. Read the working Markdown from notebook_review_read.entry and use its hash for entryExpectedHash. In the proposer conclusion, summarize actual modifications, deferred suggestions and unresolved issues, or state that nothing changed. Complete all configured rounds and your own conclusion. Use the Linux authority. Entry: ${location.origin}/#/note/${id}?review=1

${reviewExperimentLogGuidance} Project Journal: ${journalUrl}

${reviewChatReply[role]}`;
    await navigator.clipboard.writeText(instruction); notify(`${role === 'reviewer' ? 'Reviewer' : 'Proposer'} instructions copied.`);
  };
  return <section className="entry-review" aria-label="Entry review space">
    {error && <div className="notice error" role="alert"><span>{error}</span>{identity && <button className="text-button" onClick={() => { sessionStorage.removeItem(key); setIdentity(null); setClaim(null); }}>Forget browser role</button>}</div>}
    {!review ? <p role="status">Loading review space…</p> : <>
      {active && statusTarget && createPortal(<span className="review-status-badges" role="status"><span className={`review-status-badge ${turn?.status || 'not_started'}`}>{!review.exists ? 'No review started' : turn.status === 'complete' ? 'Review complete' : turn.status === 'ready' ? `Round ${turn.round} · ${label(turn.kind)}` : ({awaiting_participants:'Waiting for participants',paused:'Paused',cancelled:'Session ended',needs_attention:'Connection needs attention'}[turn.status] || turn.status.replaceAll('_', ' '))}</span><span className="review-authority-badge" title={review.writable ? 'Linux review authority' : 'Mac replica · review submissions use Linux'}>{review.writable ? 'Linux' : 'Mac replica'}</span></span>, statusTarget)}
      {review.attention && <p className="notice" role="status">{review.attention.role} connection needs attention: {review.attention.reason.replaceAll('_',' ')}. The assigned agent can reconnect with its existing capability; the owner can pause and reassign if needed.</p>}
      {review.exists && !['complete','cancelled'].includes(turn.status) && <p className="entry-tool-hint">Strict review: ordinary entry edits are locked. Proposer changes affect only the shared review working version during a claimed rebuttal. The displayed entry stays unchanged.</p>}
      <p className="entry-tool-hint">New reviews use a shared working version. The displayed entry stays unchanged; the proposer conclusion summarizes modifications.</p>
      {review.stale && <p className="review-revision-notice">The entry differs from the last signed message. The next participant must assess the new revision.</p>}
      <details className="review-protocol"><summary>Agent protocol and settings</summary>{review.experimentLogs && <p className="entry-tool-hint">Reviewer and proposer can consult the <a href={review.experimentLogs.url} target="_blank" rel="noreferrer">project Experiment Journal</a> for experiment logs.</p>}<pre>{review.protocol}</pre>{review.exists && <dl>{Object.entries(review.settings).map(([key, value]) => <div key={key}><dt>{fields[key]}</dt><dd>{value}</dd></div>)}</dl>}</details>
      {(!review.exists || ['complete', 'cancelled'].includes(turn?.status)) && <form className="review-settings" onSubmit={event => { event.preventDefault(); action(async () => { await send('start', { settings, ...(review.hash ? { expectedHash: review.hash } : {}) }); setText(''); setClaim(null); setIdentity(null); sessionStorage.removeItem(key); }); }}>
        <h2>{review.exists ? 'Start a new review session' : 'Start review'}</h2><div className="review-setting-fields">{Object.entries(fields).filter(([key]) => key !== 'proposerConclusionWords').map(([key, title]) => <label key={key}><span>{title}</span><input type="number" min="1" max={key === 'maxRounds' ? 20 : 10000} value={settings[key]} onChange={event => setSettings(old => ({ ...old, [key]: Number(event.target.value) }))}/></label>)}<div className="review-settings-final-row"><label><span>{fields.proposerConclusionWords}</span><input type="number" min="1" max="10000" value={settings.proposerConclusionWords} onChange={event => setSettings(old => ({...old,proposerConclusionWords:Number(event.target.value)}))}/></label><div className="review-settings-actions"><button className="button primary" disabled={busy || !review.writable}>Start review</button></div></div></div>
      </form>}
      {review.exists && <>
        <div className="review-participants">{['reviewer', 'proposer'].map(role => <div key={role}><header><strong>{role === 'reviewer' ? 'Reviewer' : 'Proposer'}</strong><button type="button" className="button secondary review-copy-button" aria-label={`Copy ${role} instructions`} onClick={() => action(() => copyInstructions(role))}>Copy instructions</button></header><span>{review.participants[role]?.name || 'Waiting for an agent to join'}</span>{review.participants[role]?.provider && <small>{review.participants[role].provider}{review.participants[role].waitVerified ? ' · wait connection verified' : ' · waiting connection not yet verified'}</small>}</div>)}</div>
        <div className="review-transcript">{review.sessions.map((session, index) => { const postingRole = identity && session.id === review.sessionId ? identity.role : summaryRole; const summaryMaxWords = reviewLimit(session, `${postingRole}_conclusion`); return <section key={session.id} aria-label={`Review session ${index + 1}`}>
          {review.sessions.length > 1 && <h2>Session {index + 1}</h2>}
          {session.workingCopy && session.turn.status !== 'complete' && <details className="review-working-copy"><summary>Review working version · displayed entry unchanged</summary><p>Shared by the review agents. Completing the review does not apply these changes to the displayed entry.</p><pre className="review-text">{session.workingCopy.raw}</pre></details>}
          {!session.messages.length && <p className="small-empty">Signed reviews and rebuttals will appear here. Both roles must join before the first turn.</p>}
          {session.events?.length>0 && <details className="review-audit"><summary>Review activity · {session.events.length} events</summary>{session.events.map(event=><article key={event.id}><strong>{event.type.replaceAll('_',' ')}</strong><small>{event.actor} · {signatureDate(event.at)}</small><p>{event.text}</p>{event.details?.beforeHash&&<code>{event.details.beforeHash.slice(0,12)} → {event.details.afterHash?.slice(0,12)}</code>}</article>)}</details>}
          {session.messages.map(message => <ReviewMessageCard key={message.id} role={message.role} defaultExpanded={message.kind === 'reviewer_conclusion' || message.kind === 'proposer_conclusion'} title={`${label(message.kind)}${!message.kind.includes('conclusion') ? ` ${message.round}` : ''}`} signature={`Signed · ${message.name} · ${signatureDate(message.at)}`}>{message.html ? <div className="markdown-preview" dangerouslySetInnerHTML={{ __html: message.html }}/> : <pre className="review-text">{reviewDisplayMarkdown(message)}</pre>}<footer><a href={`/api/notes/${id}/review/revisions/${message.entryHash}`} target="_blank" rel="noopener noreferrer">Reviewed entry revision {message.entryHash.slice(0, 10)}</a></footer></ReviewMessageCard>)}
          {session.workingCopy && session.turn.status === 'complete' && <ReviewWorkingVersion id={id} session={session}
            offerActions={user.role === 'owner' && review.writable && session.id === review.sessionId}
            api={api} post={post} notify={notify} onApplied={async () => { await refresh(); await onApplied(); }}/>}
          {(session.summaries || []).map(summary => <ReviewMessageCard key={summary.id} role={summary.role} summary title={`Revision summary · ${summary.title}`} signature={`Posted · ${summary.name} · ${summary.role} · ${signatureDate(summary.at)}${summary.attribution === 'owner' ? ' · posted by owner' : ''}`}>{summary.html ? <div className="markdown-preview" dangerouslySetInnerHTML={{__html:summary.html}}/> : <pre className="review-text">{summary.text}</pre>}<footer><a href={`/api/notes/${id}/review/revisions/${summary.entryHash}`} target="_blank" rel="noopener noreferrer">Entry revision {summary.entryHash.slice(0,10)}</a>{summary.source && <span>Attached from {summary.source.title}</span>}</footer></ReviewMessageCard>)}
          {session.turn.status === 'complete' && ((identity && session.id === review.sessionId) || user.role === 'owner') && <details className="review-summary-composer"><summary>Post revision summary</summary><p>Append a summary after the conclusions. It records the current entry revision and does not change signed turns. Posted summaries are kept in review history and use the posting role’s conclusion word limit.</p><form onSubmit={event=>{event.preventDefault();action(async()=>{const current=await refresh();await send('summary',{expectedHash:current.hash,sessionId:session.id,...(identity?.participantToken && session.id === review.sessionId ? {participantToken:identity.participantToken} : {role:summaryRole}),title:summaryTitle,text:summaryText});setSummaryTitle('');setSummaryText('');notify('Revision summary posted.');});}}>{(!identity || session.id !== review.sessionId) && <label>Contribution role<select value={summaryRole} onChange={e=>setSummaryRole(e.target.value)}><option value="proposer">Proposer</option><option value="reviewer">Reviewer</option></select></label>}<label>Summary title<input value={summaryTitle} onChange={e=>setSummaryTitle(e.target.value)} maxLength="180" required/></label><label>Summary Markdown<textarea rows="10" value={summaryText} onChange={e=>setSummaryText(e.target.value)} required/></label><div className="review-composer-actions"><span className={reviewWords(summaryText) > summaryMaxWords ? 'error-text' : ''}>{reviewWords(summaryText)} / {summaryMaxWords} words</span><button className="button primary" disabled={busy || !review.writable || !summaryText.trim() || !summaryTitle.trim() || reviewWords(summaryText)>summaryMaxWords}>Post revision summary</button></div></form></details>}
        </section>; })}</div>
        {identity && <div className="review-composer"><h2>{myTurn ? label(turn.kind) : `Waiting as ${identity.role}`}</h2>{myTurn ? <>
          <button className="button secondary" disabled={busy} onClick={() => action(claimTurn)}>{claim ? 'Renew turn claim' : 'Claim this turn'}</button>
          {review.drafts?.[identity.role]&&<button className="text-button" onClick={()=>setText(review.drafts[identity.role].text)}>Restore saved unsigned draft</button>}
          {turn.kind==='rebuttal' && claim && <div className="review-proposer-edit"><button className="text-button" onClick={()=>action(async()=>{const value=await refresh();setEntryDraft(value.entry.raw);setEntryBase(value.entry.hash);})}>Edit review working version</button>{entryDraft!==null&&<><label>Review working Markdown<textarea rows="12" value={entryDraft} onChange={e=>setEntryDraft(e.target.value)}/></label><button className="button secondary" disabled={busy} onClick={()=>action(async()=>{await send('edit',{...await fresh(),generation:claim.generation,entryExpectedHash:entryBase,operation:'replace',text:entryDraft});setEntryDraft(null);notify('Review working version saved. Displayed entry unchanged. Sign the rebuttal separately.');})}>Save review working version</button></>}</div>}
          <textarea aria-label="Review Markdown response" value={text} onChange={event => setText(event.target.value)} placeholder={turn.kind === 'proposer_conclusion' ? 'Summarize actual changes to the review working version, deferred suggestions and unresolved issues. If nothing changed, say so. The displayed entry stays unchanged.' : 'Write your response in Markdown. Later reviews begin with fixed / partly fixed / unresolved findings.'} rows="12"/>
          <div className="review-composer-actions"><span className={words > maxWords ? 'error-text' : ''}>{words} / {maxWords} words</span><button className="button secondary" disabled={busy || !claim} onClick={() => action(async () => { await send('draft', { ...await fresh(), generation: claim.generation, text }); notify('Unsigned draft saved.'); })}>Save draft</button><button className="button primary" disabled={busy || !claim || !text.trim() || words > maxWords} onClick={() => action(async () => { await send('sign', { ...await fresh(), generation: claim.generation, text }); setText(''); setClaim(null); notify('Signed and handed over.'); })}>Sign and hand over</button></div>
        </> : <p>The next response is controlled by the signed turn sequence.</p>}</div>}
        {!identity && !['complete', 'cancelled'].includes(turn?.status) && <details className="review-browser-join"><summary>Participate from this browser</summary><p>Browser participation lets you write a response yourself. For automatic agent participation, use the copied instructions above.</p><label>Your signature name<input value={name} onChange={event => setName(event.target.value)} maxLength="180"/></label>{['reviewer', 'proposer'].filter(role => !review.participants[role]).map(role => <button key={role} className="button secondary" disabled={busy || !review.writable} onClick={() => action(() => join(role))}>Join as {role}</button>)}</details>}
        {user.role === 'owner' && !['complete', 'cancelled'].includes(turn?.status) && <div className="review-owner-actions"><button className="button secondary" disabled={busy || !review.writable} onClick={() => action(async () => { const value = await refresh(); await send('control', { action: turn.status === 'paused' ? 'resume' : 'pause', expectedHash: value.hash }); setClaim(null); })}>{turn.status === 'paused' ? 'Resume review' : 'Pause review'}</button><button className="text-button" disabled={busy || !review.writable} onClick={() => { if (confirm('Cancel this review session? Signed messages will be kept.')) action(async () => { const value = await refresh(); await send('control', { action: 'cancel', expectedHash: value.hash }); setClaim(null); }); }}>End session</button>{turn.status === 'paused' && ['reviewer', 'proposer'].filter(role => review.participants[role]).map(role => <button key={role} className="text-button" onClick={() => { if (confirm(`Release the ${role} role for another agent? Its previous messages will be kept.`)) action(async () => { const value = await refresh(); await send('control', { action: 'release_role', role, expectedHash: value.hash }); }); }}>Release {role} role</button>)}</div>}
        {user.role==='owner' && !['complete','cancelled'].includes(turn?.status) && <details className="review-owner-correction" open={overrideOpen} onToggle={e=>setOverrideOpen(e.currentTarget.open)}><summary onClick={()=>{if(!overrideOpen)action(async()=>{const value=await api(`/api/notes/${id}`);setOverrideText(value.raw);setOverrideBase(value.hash);});}}>Owner correction — pauses review</summary><p>Use this explicit override to correct the entry during review. The reason, owner and before/after revisions are recorded. The session stays paused afterward.</p><label>Reason<input value={overrideReason} maxLength="1000" onChange={e=>setOverrideReason(e.target.value)}/></label><label>Entry Markdown<textarea rows="12" value={overrideText} onChange={e=>setOverrideText(e.target.value)}/></label><button className="button secondary" disabled={busy||!review.writable||!overrideReason.trim()||!overrideText} onClick={()=>{if(!confirm('Save this owner correction and pause the review? The change will be recorded.'))return;action(async()=>{const [context,entry]=await Promise.all([refresh(),api(`/api/notes/${id}`)]);await send('override',{expectedHash:context.hash,entryExpectedHash:overrideBase,reason:overrideReason,text:overrideText});setOverrideOpen(false);setClaim(null);notify('Owner correction saved; review paused.');});}}>Save owner correction</button></details>}
      </>}
    </>}
  </section>;
}
