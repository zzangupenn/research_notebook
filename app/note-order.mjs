const stamp = value => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };
export function compareNotes(a, b) {
  const pinned = Number(!!b.pinned) - Number(!!a.pinned);
  if (pinned) return pinned;
  if (a.pinned && b.pinned) {
    const order = stamp(b.pinnedAt || b.pinned_at) - stamp(a.pinnedAt || a.pinned_at);
    if (order) return order;
  }
  return String(b.date || '').localeCompare(String(a.date || '')) || String(b.updated || '').localeCompare(String(a.updated || '')) || String(a.id).localeCompare(String(b.id));
}
