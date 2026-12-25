export const reviewDefaults = Object.freeze({ maxRounds: 3, reviewWords: 600, rebuttalWords: 600, reviewerConclusionWords: 300, proposerConclusionWords: 300 });
export const reviewRoles = ['reviewer', 'proposer'];
export const reviewExperimentLogGuidance = 'Both reviewer and proposer can consult the project Experiment Journal. Use notebook_journal_list with the project slug to find a run, then notebook_journal_read on Linux with the exact experiment title and artifact: "live" or "analysis". Cite the exact title and report you used. Identify preliminary or unavailable evidence.';
export const reviewWords = text => [...new Intl.Segmenter('en', { granularity: 'word' }).segment(String(text || '').replace(/<!--[^]*?-->/g, ''))].filter(item => item.isWordLike).length;
export function reviewSettings(value = {}) {
  const result = { ...reviewDefaults };
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(result, key)) throw new Error('Unknown review setting.');
    const max = key === 'maxRounds' ? 20 : 10000;
    if (!Number.isInteger(value[key]) || value[key] < 1 || value[key] > max) throw new Error(`Choose ${key} between 1 and ${max}.`);
    result[key] = value[key];
  }
  return result;
}
export function reviewTurn(session) {
  if (!session) return { status: 'not_started' };
  if (session.terminated) return { status: 'cancelled' };
  if (session.paused) return { status: 'paused' };
  if (session.attention) return { status: 'needs_attention', ...session.attention };
  const count = session.messages.length, rounds = session.stopAfterRound || session.settings.maxRounds;
  if (count >= rounds * 2 + 2) return { status: 'complete' };
  const conclusion = count >= rounds * 2;
  const role = count % 2 === 0 ? 'reviewer' : 'proposer';
  const kind = conclusion ? `${role}_conclusion` : role === 'reviewer' ? 'review' : 'rebuttal';
  const round = conclusion ? rounds : Math.floor(count / 2) + 1;
  return { status: reviewRoles.every(role => session.participants[role]) ? 'ready' : 'awaiting_participants', role, kind, round, index: count, predecessor: session.messages.at(-1)?.id || session.id };
}
export function reviewLimit(session, kind) {
  return session.settings[{ review: 'reviewWords', rebuttal: 'rebuttalWords', reviewer_conclusion: 'reviewerConclusionWords', proposer_conclusion: 'proposerConclusionWords' }[kind]];
}


// Display-only: signed Markdown remains byte-for-byte unchanged.
export function reviewDisplayMarkdown(message) {
  const text = String(message.text || '');
  const label = {review:'Review',rebuttal:'Rebuttal',reviewer_conclusion:'Reviewer conclusion',proposer_conclusion:'Proposer conclusion'}[message.kind];
  if (!label) return text;
  const expected = (label + (message.kind.includes('conclusion') ? '' : ` ${message.round}`)).toLowerCase();
  const heading = text.match(/^(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+([^\r\n]*)(?:\r?\n|$)/)
    || text.match(/^(?:[ \t]*\r?\n)*([^\r\n]+)\r?\n {0,3}(?:=+|-+)[ \t]*(?:\r?\n|$)/);
  if (!heading) return text;
  const title = heading[1].replace(/[ \t]+#+[ \t]*$/,'').replace(/[`*_]/g,'').trim().toLowerCase().replace(/\s+/g,' ');
  const duplicate = title === expected || (title.startsWith(expected) && /^\s+[—–:-]\s*(?:entry|reviewed entry) revision\b/.test(title.slice(expected.length)));
  return duplicate ? text.slice(heading[0].length).replace(/^(?:[ \t]*\r?\n)+/,'') : text;
}
