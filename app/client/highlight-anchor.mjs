// The exact excerpt survives edits elsewhere. Neighbouring text disambiguates repeats.
// Keep ambiguous excerpts in the list rather than jumping to an arbitrary occurrence.
export function locatePassage(text, { quote, before, after, start }) {
  const scoreAt = (i) => {
    let left = 0,
      right = 0;
    while (left < before.length && text[i - 1 - left] === before[before.length - 1 - left]) left++;
    while (right < after.length && text[i + quote.length + right] === after[right]) right++;
    return left + right;
  };
  if (text.startsWith(quote, start) && scoreAt(start) === before.length + after.length) return start;
  let best = -1,
    score = -1;
  for (let i = text.indexOf(quote); i !== -1; i = text.indexOf(quote, i + 1)) {
    const match = scoreAt(i);
    if (match > score) {
      best = i;
      score = match;
    } else if (match === score) best = -1;
  }
  return best;
}
