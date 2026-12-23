// Airport lookup over the bundled OurAirports-derived dataset.

import { distanceKm } from './route.js';

let airports = null;

export async function loadAirports() {
  if (airports) return airports;
  const raw = globalThis.__AIRPORTS__ ?? (await (await fetch('data/airports.json')).json());
  airports = raw.airports.map(([iata, name, city, country, lat, lon, tz]) => ({
    iata,
    name,
    city,
    country,
    lat,
    lon,
    tz: raw.tz[tz],
  }));
  return airports;
}

export const byCode = (code) => airports?.find((a) => a.iata === code.trim().toUpperCase()) ?? null;

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Best matches for free text: exact code, then code prefix, city prefix, name/city substring. */
export function search(query, limit = 6) {
  const q = fold(query.trim());
  if (!q || !airports) return [];
  const scored = [];
  for (const a of airports) {
    const code = a.iata.toLowerCase();
    const city = fold(a.city);
    const name = fold(a.name);
    let score = 0;
    if (code === q) score = 100;
    else if (code.startsWith(q)) score = 60;
    else if (city.startsWith(q)) score = 50;
    else if (city.includes(q) || name.includes(q)) score = 20;
    if (score) scored.push([score + (/international/i.test(a.name) ? 1 : 0), a]);
  }
  return scored.sort((x, y) => y[0] - x[0] || x[1].iata.localeCompare(y[1].iata)).slice(0, limit).map((x) => x[1]);
}

/** Closest airport to a point, if within maxKm — a landmark for "where are we?". */
export function nearest(p, maxKm = 350) {
  let best = null;
  let bestKm = maxKm;
  for (const a of airports ?? []) {
    if (Math.abs(a.lat - p.lat) > 6) continue;
    const km = distanceKm(p, a);
    if (km < bestKm) [best, bestKm] = [a, km];
  }
  return best ? { airport: best, km: bestKm } : null;
}
