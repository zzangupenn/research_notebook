// Keep Markdown type IDs stable while presenting four ordered categories.
export const entryCategories = Object.freeze([
  { id: 'idea', label: 'Brainstorms' },
  { id: 'experiment', label: 'Experiments' },
  { id: 'paper', label: 'Papers' },
  { id: 'note', label: 'Thoughts' },
].map(Object.freeze));

export function entryCategoryId(type) {
  if (type === 'journal') return 'note';
  return entryCategories.some(category => category.id === type) ? type : null;
}

export function entryCategoryTotals(entries) {
  const counts = new Map(entryCategories.map(category => [category.id, 0]));
  for (const entry of entries) {
    const id = entryCategoryId(entry.type);
    if (id) counts.set(id, counts.get(id) + 1);
  }
  return entryCategories.map(category => ({ ...category, count: counts.get(category.id) }));
}
