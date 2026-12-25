export const dashboardModules = [
  { id: 'todos', title: 'To-do list', description: 'Unfinished tasks, nearest deadline first.' },
  { id: 'activity', title: 'Daily updates', description: 'This month’s updates and open to-dos by deadline.' },
  { id: 'info', title: 'Info', description: 'Time, weather and your remaining weekly Codex allowance.' },
  { id: 'totals', title: 'Notebook totals', description: 'Separate counts for Brainstorms, Experiments, Papers and Thoughts.' },
];
export const validZone = value => { try { new Intl.DateTimeFormat('en', { timeZone: value }).format(); return typeof value === 'string' && !!value; } catch { return false; } };
export const validSymbol = value => typeof value === 'string' && /^[A-Z0-9^][A-Z0-9.^=_-]{0,19}$/.test(value);
export function roundedLocation(latitude, longitude) {
  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('Choose a valid location.');
  return { latitude: Math.round(latitude * 100) / 100, longitude: Math.round(longitude * 100) / 100 };
}
export function normalizeDashboard(input = {}) {
  const ids = dashboardModules.map(module => module.id);
  const city = input.weather?.city;
  let location = null;
  try { if (city && typeof city.label === 'string') location = { ...roundedLocation(city.latitude, city.longitude), label: city.label.slice(0, 120), ...(validZone(city.timezone) ? { timezone: city.timezone } : {}) }; } catch {}
  return {
    modules: Array.isArray(input.modules) ? [...new Set(input.modules.map(id => ['clock', 'weather', 'local', 'markets'].includes(id) ? 'info' : id).filter(id => ids.includes(id)))] : ['todos', 'activity', 'info'],
    timezone: validZone(input.timezone) ? input.timezone : 'America/New_York',
    hour12: input.hour12 === true,
    weather: { mode: input.weather?.mode === 'city' ? 'city' : 'browser', unit: input.weather?.unit === 'fahrenheit' ? 'fahrenheit' : 'celsius', city: location },
    symbols: Array.isArray(input.symbols) ? [...new Set(input.symbols.map(symbol => String(symbol).trim().toUpperCase()).filter(validSymbol))].slice(0, 6) : ['^GSPC', '^IXIC', '^DJI'],
  };
}
// Forecasts use the same coordinates as the selected location. Never substitute
// a device's or a formerly configured clock zone for an unresolved location.
export function locationTimeZone(config, weather) {
  if (validZone(weather?.timezone)) return weather.timezone;
  const city = config.weather?.mode === 'city' ? config.weather.city : null;
  return validZone(city?.timezone) ? city.timezone : null;
}
export function validateDashboard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['modules', 'timezone', 'hour12', 'weather', 'symbols'].includes(key))) throw new Error('Choose valid dashboard settings.');
  if (!Array.isArray(input.modules) || input.modules.some(id => !dashboardModules.some(module => module.id === id)) || new Set(input.modules).size !== input.modules.length) throw new Error('Choose modules from the available list.');
  if (!validZone(input.timezone)) throw new Error('Enter a valid time zone, such as America/New_York.');
  if (typeof input.hour12 !== 'boolean') throw new Error('Choose a clock format.');
  if (!input.weather || !['browser', 'city'].includes(input.weather.mode) || !['celsius', 'fahrenheit'].includes(input.weather.unit)) throw new Error('Choose weather location and units.');
  if (input.weather.city) { roundedLocation(input.weather.city.latitude, input.weather.city.longitude); if (typeof input.weather.city.label !== 'string' || !input.weather.city.label.trim() || input.weather.city.label.length > 120) throw new Error('Choose a city from the search results.'); }
  if (input.weather.city?.timezone !== undefined && !validZone(input.weather.city.timezone)) throw new Error('Choose a city with a valid time zone.');
  if (input.weather.mode === 'city' && !input.weather.city) throw new Error('Choose a city from the search results.');
  if (!Array.isArray(input.symbols) || input.symbols.length > 6 || input.symbols.some(symbol => !validSymbol(symbol)) || new Set(input.symbols).size !== input.symbols.length) throw new Error('Invalid legacy market settings.');
  return normalizeDashboard(input);
}
