import fs from 'node:fs';
import path from 'node:path';
import matter from './markdown.mjs';
import { atomicWrite, digest, fail } from './storage.mjs';
import { roundedLocation, validSymbol, validZone } from '../dashboard.mjs';

export function marketQuote(payload, symbol) {
  const result = payload?.chart?.result?.[0], closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(result?.timestamp) || !Array.isArray(closes)) throw new Error('Quote unavailable.');
  const bars = result.timestamp.map((time, index) => ({ time, close: closes[index] })).filter(bar => Number.isFinite(bar.time) && Number.isFinite(bar.close) && bar.close >= 0).sort((a, b) => a.time - b.time);
  if (bars.length < 2 || bars.at(-2).close <= 0) throw new Error('Two sessions are needed to calculate a change.');
  const last = bars.at(-1), previous = bars.at(-2), meta = result.meta || {};
  let zone = meta.exchangeTimezoneName || 'America/New_York';
  try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { zone = 'America/New_York'; }
  const date = stamp => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(stamp * 1000));
  const asOf = Number.isFinite(meta.regularMarketTime) && date(meta.regularMarketTime) === date(last.time) ? meta.regularMarketTime : last.time;
  const names = { '^GSPC': 'S&P 500', '^IXIC': 'Nasdaq', '^DJI': 'Dow Jones' };
  return { symbol, name: names[symbol] || String(meta.shortName || symbol).slice(0, 80), currency: String(meta.currency || ''), timezone: zone, price: last.close, previousClose: previous.close, change: last.close - previous.close, changePercent: (last.close / previous.close - 1) * 100, asOf: new Date(asOf * 1000).toISOString(), sessionDate: date(last.time), sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/` };
}

export class DashboardFeeds {
  constructor(store, fetcher = fetch) { this.store = store; this.fetcher = fetcher; this.pending = new Map(); }
  async json(url) {
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'ResearchNotebook/1.0', Accept: 'application/json' } });
    if (!response.ok) throw new Error('Data provider unavailable.');
    return response.json();
  }
  async cached(key, ttl, producer) {
    const file = path.join(this.store.state, 'dashboard-cache', `${digest(key)}.md`);
    let saved; try { saved = matter(fs.readFileSync(file, 'utf8')).data; } catch {}
    if (saved?.value && Date.now() - new Date(saved.fetchedAt).getTime() < ttl) return { ...saved.value, fetchedAt: saved.fetchedAt, stale: false };
    if (this.pending.has(key)) return this.pending.get(key);
    const task = (async () => {
      try {
        const value = await producer(), fetchedAt = new Date().toISOString();
        atomicWrite(file, matter.stringify('# Dashboard data snapshot\n\nA cached provider response. The interface shows its source and update time.\n', { fetchedAt, value }), 0o600);
        return { ...value, fetchedAt, stale: false };
      } catch {
        if (saved?.value) return { ...saved.value, fetchedAt: saved.fetchedAt, stale: true };
        fail(503, 'The data source is unavailable. Try again later.');
      }
    })();
    this.pending.set(key, task);
    try { return await task; } finally { this.pending.delete(key); }
  }
  weather(latitude, longitude, unit) {
    let location; try { location = roundedLocation(latitude, longitude); } catch (error) { fail(400, error.message); }
    if (!['celsius', 'fahrenheit'].includes(unit)) fail(400, 'Choose Celsius or Fahrenheit.');
    return this.cached(`weather:${location.latitude}:${location.longitude}:${unit}`, 15 * 60000, async () => {
      const params = new URLSearchParams({ ...location, current: 'temperature_2m,apparent_temperature,weather_code,is_day', daily: 'temperature_2m_max,temperature_2m_min', forecast_days: '1', timezone: 'auto', temperature_unit: unit });
      const data = await this.json('https://api.open-meteo.com/v1/forecast?' + params), current = data.current;
      if (!Number.isFinite(current?.temperature_2m) || !Number.isInteger(current?.weather_code) || current.weather_code < 0 || current.weather_code > 99 || !validZone(data.timezone) || typeof current.time !== 'string' || !current.time.includes('T') || !Number.isFinite(Date.parse(current.time))) throw new Error('Weather unavailable.');
      return { ...location, temperature: current.temperature_2m, feelsLike: Number.isFinite(current.apparent_temperature) ? current.apparent_temperature : null, code: current.weather_code, isDay: current.is_day === 1, high: data.daily?.temperature_2m_max?.[0] ?? null, low: data.daily?.temperature_2m_min?.[0] ?? null, unit, asOf: current.time, timezone: data.timezone, sourceUrl: 'https://open-meteo.com/' };
    });
  }
  async locations(query) {
    const q = String(query || '').trim(); if (q.length < 2 || q.length > 80) fail(400, 'Enter a city name of 2–80 characters.');
    return this.cached(`locations:v2:${q.toLowerCase()}`, 24 * 3600000, async () => {
      const data = await this.json('https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({ name: q, count: '5', language: 'en', format: 'json' }));
      return { locations: (data.results || []).filter(place => Number.isFinite(place.latitude) && Number.isFinite(place.longitude)).map(place => ({ ...roundedLocation(place.latitude, place.longitude), label: [place.name, place.admin1, place.country].filter(Boolean).filter((part, index, all) => all.indexOf(part) === index).join(', ').slice(0, 120), ...(validZone(place.timezone) ? { timezone: place.timezone } : {}) })) };
    });
  }
  async markets(symbols) {
    if (!Array.isArray(symbols) || !symbols.length || symbols.length > 6 || symbols.some(symbol => !validSymbol(symbol))) fail(400, 'Choose one to six valid market symbols.');
    const quotes = await Promise.all(symbols.map(async symbol => {
      try { return await this.cached(`market:${symbol}`, 5 * 60000, async () => marketQuote(await this.json(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`), symbol)); }
      catch { return { symbol, name: symbol, unavailable: true }; }
    }));
    return { quotes, source: 'Yahoo Finance', delayed: true };
  }
}
