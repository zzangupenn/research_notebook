export const appearanceDefaults = Object.freeze({ interface_font: 'system', reading_font: 'system', reading_size: 14, text_color: '#d4d4d4', activity_color: '#71c1d6', todo_color: '#f2c46e' });
export const validAppearanceColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export const heatmapPresets = Object.freeze([
  { id: 'blue-amber', label: 'Blue & amber', activity_color: '#71c1d6', todo_color: '#f2c46e' },
  { id: 'teal-violet', label: 'Teal & violet', activity_color: '#63c7b2', todo_color: '#b79ced' },
  { id: 'green-rose', label: 'Green & rose', activity_color: '#89c995', todo_color: '#e49aab' },
  { id: 'lavender-peach', label: 'Lavender & peach', activity_color: '#b79ced', todo_color: '#e8ad82' },
]);
export const fontChoices = Object.freeze({
  system: { label: 'Arial (default)', family: 'Arial, "Liberation Sans", sans-serif' },
  humanist: { label: 'Humanist sans', family: '"Trebuchet MS", Verdana, sans-serif' },
  serif: { label: 'Serif', family: 'Georgia, "Times New Roman", serif' },
  mono: { label: 'Monospace', family: '"Cascadia Code", "Fira Code", Consolas, monospace' },
});
export function normalizeAppearance(value = {}) {
  return {
    interface_font: Object.hasOwn(fontChoices, value?.interface_font) ? value.interface_font : appearanceDefaults.interface_font,
    reading_font: Object.hasOwn(fontChoices, value?.reading_font) ? value.reading_font : appearanceDefaults.reading_font,
    reading_size: Number.isInteger(value?.reading_size) && value.reading_size >= 12 && value.reading_size <= 22 ? value.reading_size : appearanceDefaults.reading_size,
    ...Object.fromEntries(['text_color', 'activity_color', 'todo_color'].map(key => [key, validAppearanceColor(value?.[key]) ? value[key].toLowerCase() : appearanceDefaults[key]])),
  };
}

const rgb = color => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16));
const mix = (color, background, weight) => '#' + rgb(color).map((channel, i) => Math.round(channel * weight + rgb(background)[i] * (1 - weight)).toString(16).padStart(2, '0')).join('');
export function heatmapTextColor(color) {
  const channels = rgb(color).map(channel => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; });
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? '#000000' : '#ffffff';
}
export function heatmapColors(value) {
  const appearance = normalizeAppearance(value);
  const scale = (color, original, defaults) => color === original ? defaults : [0.25, 0.5, 0.75, 1].map(weight => mix(color, '#1e1e1e', weight));
  return {
    activity: scale(appearance.activity_color, appearanceDefaults.activity_color, ['#274a59', '#286a7f', '#348eab', '#71c1d6']),
    todo: scale(appearance.todo_color, appearanceDefaults.todo_color, ['#69512c', '#a47735', '#d19a49', '#f2c46e']),
    outline: mix(appearance.activity_color, '#ffffff', 0.5),
  };
}
