export const projectColorPresets = Object.freeze([
  { id: 'blue', label: 'Blue', hex: '#75beff' },
  { id: 'green', label: 'Green', hex: '#89c995' },
  { id: 'purple', label: 'Purple', hex: '#b79ced' },
  { id: 'orange', label: 'Orange', hex: '#e8ad82' },
  { id: 'pink', label: 'Pink', hex: '#e49aab' },
]);
export const validProjectColor = value => typeof value === 'string' && (projectColorPresets.some(preset => preset.id === value) || /^#[0-9a-f]{6}$/i.test(value));
export function projectColorHex(value) {
  const preset = projectColorPresets.find(preset => preset.id === value);
  return preset?.hex || (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : projectColorPresets[0].hex);
}


// Muted colors selected for readable project symbols on charcoal backgrounds.
export const generatedProjectColors = Object.freeze([
  '#6dbcae', '#d9b176', '#b4a1de', '#d49a93',
  '#8db3d3', '#a1bc8f', '#c69db7', '#86b7bf',
  '#b9b982', '#a7a5d2', '#c6a18a', '#93b9ad',
  '#d0a7bd', '#9fb4c9', '#c2b391', '#aaaec1',
]);

export function randomProjectColor(current) {
  const previous = projectColorHex(current);
  const choices = generatedProjectColors.filter(color => color !== previous);
  return choices[Math.floor(Math.random() * choices.length)];
}
