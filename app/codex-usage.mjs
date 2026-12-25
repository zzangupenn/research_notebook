export const WEEK_MINUTES = 7 * 24 * 60;
export const USAGE_FRESH_MS = 10 * 60 * 1000;
const clamp = value => Math.max(0, Math.min(100, value));
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : NaN;

// Only the shared Codex bucket is relevant. A weekly window may be primary or
// secondary; never substitute a shorter window or a model-specific allowance.
export function weeklyUsageSnapshot(limits, now = Date.now()) {
  const legacy = limits?.rateLimits;
  const bucket = limits?.rateLimitsByLimitId?.codex || ((!legacy?.limitId || legacy.limitId === 'codex') ? legacy : null);
  const window = [bucket?.primary, bucket?.secondary].find(value => value?.windowDurationMins === WEEK_MINUTES);
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent) || !Number.isSafeInteger(window.resetsAt) || window.resetsAt * 1000 <= now || window.resetsAt * 1000 > now + WEEK_MINUTES * 60000 + 60000) throw new Error('Weekly Codex usage is unavailable.');
  return { usedPercent: clamp(window.usedPercent), windowDurationMins: WEEK_MINUTES, resetsAt: window.resetsAt, fetchedAt: new Date(now).toISOString() };
}

// Whitelist fields before the snapshot leaves the native collector or API.
export function cleanUsageSnapshot(input, now = Date.now()) {
  if (!input || input.windowDurationMins !== WEEK_MINUTES || typeof input.usedPercent !== 'number' || !Number.isFinite(input.usedPercent) || input.usedPercent < 0 || input.usedPercent > 100 || !Number.isSafeInteger(input.resetsAt)) return null;
  const fetched = stamp(input.fetchedAt), reset = input.resetsAt * 1000;
  if (!Number.isFinite(fetched) || fetched > now + 60000 || reset <= fetched || reset > fetched + WEEK_MINUTES * 60000 + 60000) return null;
  const checked = stamp(input.checkedAt);
  return { usedPercent: input.usedPercent, windowDurationMins: WEEK_MINUTES, resetsAt: input.resetsAt, fetchedAt: new Date(fetched).toISOString(), checkedAt: new Date(Number.isFinite(checked) && checked >= fetched && checked <= now + 60000 ? checked : fetched).toISOString(), refreshUnavailable: input.refreshUnavailable === true };
}

export function usagePace(input, now = Date.now()) {
  const sample = cleanUsageSnapshot(input, now);
  if (!sample) return { available: false, expired: false };
  const secondsRemaining = (sample.resetsAt * 1000 - now) / 1000;
  const stale = sample.refreshUnavailable || now - Date.parse(sample.fetchedAt) > USAGE_FRESH_MS;
  if (secondsRemaining <= 0) return { available: false, expired: true, fetchedAt: sample.fetchedAt };
  const remainingPercent = clamp(100 - sample.usedPercent), expectedRemainingPercent = clamp(secondsRemaining / (WEEK_MINUTES * 60) * 100);
  return { ...sample, available: true, stale, remainingPercent, expectedRemainingPercent, secondsRemaining, paceDifference: remainingPercent - expectedRemainingPercent };
}
