export const thoughtInterval = 60 * 60 * 1000;

export function rotateThought(thoughts, previous, now = Date.now(), { refresh = false, random = Math.random } = {}) {
  if (!thoughts?.length) return null;
  if (!refresh && previous && thoughts.some(thought => thought.text === previous.text) && Number.isFinite(previous.changedAt) && now >= previous.changedAt && now - previous.changedAt < thoughtInterval) return previous;
  const alternatives = thoughts.filter(thought => thought.text !== previous?.text);
  const choices = alternatives.length ? alternatives : thoughts;
  return { text: choices[Math.floor(random() * choices.length)].text, changedAt: now };
}
