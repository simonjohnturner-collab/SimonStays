// The weather for Jeeves and Todd: the yr.no forecast (MET Norway's free
// Locationforecast API, CC BY 4.0: say "Forecast from yr.no") for a listing's map
// pin or a place the guest names, and the South African Weather Service's warnings
// (severe thunderstorms, hail, damaging wind, floods…) for that province.
// Forecasts are cached an hour per spot, as MET Norway's terms ask; SAWS 30 minutes.
const UA = 'simonstays.co.za weather for guests (+https://simonstays.co.za)';
const TZ = 'Africa/Johannesburg';
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const round = (x, n = 0) => (x == null || !Number.isFinite(x) ? null : Number(x.toFixed(n)));

const TOOL = {
  name: 'weather', strict: true,
  description: 'The weather forecast from yr.no: now, the next 24 hours, and day by day for up to 9 days (temperature, feels-like, wind, rain, thunderstorms, cloud, UV), plus any South African Weather Service warnings (severe thunderstorms, hail, damaging wind, floods, heat, fire danger) for the province. Use it for any question about the weather, or planning around it (a braai, a game drive, a flight, a run, what to pack).',
  input_schema: {
    type: 'object', additionalProperties: false,
    properties: {
      place: { type: 'string', description: 'A town, suburb or place the guest names, e.g. "Hartbeespoort" or "Kruger Park Skukuza". "" for the listing / the guest\'s stay.' },
      listing: { type: 'string', description: 'The listing code (Todd only) when asking about a listing; otherwise "".' },
    },
    required: ['place', 'listing'],
  },
};

async function getJson(url, ms = 12000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}

// A place name to lat/lng and its province (OpenStreetMap Nominatim).
const placeCache = new Map();
async function findPlace(q) {
  const k = q.toLowerCase();
  if (placeCache.has(k)) return placeCache.get(k);
  const a = await getJson('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&countrycodes=za&q=' + encodeURIComponent(q), 8000);
  const hit = a && a[0] ? { lat: Number(a[0].lat), lng: Number(a[0].lon), label: clip(a[0].display_name.replace(/, South Africa$/, ''), 140), province: (a[0].address || {}).state || '' } : null;
  placeCache.set(k, hit);
  return hit;
}
// The province a map pin is in.
const provCache = new Map();
async function provinceAt(lat, lng) {
  const k = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  if (provCache.has(k)) return provCache.get(k);
  let p = '';
  try { const d = await getJson(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=5&lat=${lat}&lon=${lng}`, 8000); p = (d && d.address && d.address.state) || ''; } catch (e) { /* no province: warnings are skipped */ }
  provCache.set(k, p);
  return p;
}

// ---- yr.no ----
const fcCache = new Map(); // "lat,lng" -> { at, data }
async function forecastRaw(lat, lng) {
  const k = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  const hit = fcCache.get(k);
  if (hit && Date.now() - hit.at < 3600e3) return hit.data;
  const data = await getJson(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`);
  fcCache.set(k, { at: Date.now(), data });
  if (fcCache.size > 200) fcCache.delete(fcCache.keys().next().value);
  return data;
}
// yr.no's symbol codes in words: "heavyrainandthunder_day" -> "heavy rain and thunder".
const words = (c) => String(c || '').replace(/_(day|night|polartwilight)$/, '')
  .replace('clearsky', 'clear sky').replace('partlycloudy', 'partly cloudy').replace('fair', 'mostly clear')
  .replace(/(light|heavy)?(rain|sleet|snow)(showers)?(and)?(thunder)?/, (m, i, w, s, a, t) => [i, w, s && 'showers', t && 'and thunder'].filter(Boolean).join(' '));
const stormy = (c) => /thunder/.test(String(c || ''));
const kmh = (ms) => (ms == null ? null : Math.round(ms * 3.6));
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const dir = (deg) => (deg == null ? '' : COMPASS[Math.round(deg / 45) % 8]);
const local = (iso) => new Date(iso).toLocaleString('en-ZA', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const dayOf = (iso) => new Date(new Date(iso).getTime() + 2 * 3600e3).toISOString().slice(0, 10);
const hourOf = (iso) => new Date(new Date(iso).getTime() + 2 * 3600e3).getUTCHours();

function summarise(data) {
  const ts = (data && data.properties && data.properties.timeseries) || [];
  if (!ts.length) return null;
  const now = ts[0], d0 = now.data.instant.details;
  const s = (t, n) => t.data[n] && t.data[n].summary && t.data[n].summary.symbol_code;
  const rainOf = (t, n) => (t.data[n] && t.data[n].details ? t.data[n].details.precipitation_amount : null);
  // The next 24 hours, every 3 hours.
  const next = ts.filter((t) => new Date(t.time) - new Date(now.time) < 24 * 3600e3).filter((t, i) => i % 3 === 0).map((t) => ({
    at: local(t.time), temp_c: round(t.data.instant.details.air_temperature),
    wind_kmh: kmh(t.data.instant.details.wind_speed), wind_from: dir(t.data.instant.details.wind_from_direction),
    sky: words(s(t, 'next_1_hours') || s(t, 'next_6_hours')), rain_mm_next_hour: rainOf(t, 'next_1_hours'),
  }));
  // Day by day (SA time): high/low, rain total, strongest wind, what the sky does.
  const days = new Map();
  for (const t of ts) {
    const k = dayOf(t.time), x = t.data.instant.details;
    const d = days.get(k) || { date: k, hi: -99, lo: 99, rain: 0, wind: 0, skies: [], thunder: false, uv: 0, lastRainEnd: null };
    d.hi = Math.max(d.hi, x.air_temperature); d.lo = Math.min(d.lo, x.air_temperature);
    d.wind = Math.max(d.wind, x.wind_speed || 0); d.uv = Math.max(d.uv, x.ultraviolet_index_clear_sky || 0);
    // Rain: hourly amounts where there are hourly steps, else the 6-hour blocks (not double-counted).
    const end = new Date(t.time).getTime() + (t.data.next_1_hours ? 1 : 6) * 3600e3;
    const amt = t.data.next_1_hours ? rainOf(t, 'next_1_hours') : rainOf(t, 'next_6_hours');
    if (amt != null && (d.lastRainEnd == null || new Date(t.time).getTime() >= d.lastRainEnd)) { d.rain += amt; d.lastRainEnd = end; }
    const sym = s(t, 'next_1_hours') || s(t, 'next_6_hours');
    if (sym) { if (stormy(sym)) d.thunder = true; const h = hourOf(t.time); if (h >= 6 && h <= 21) d.skies.push(`${String(h).padStart(2, '0')}h ${words(sym)}`); }
    days.set(k, d);
  }
  const daily = [...days.values()].slice(0, 10).map((d) => ({
    date: d.date, day: new Date(d.date + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' }),
    high_c: round(d.hi), low_c: round(d.lo), rain_mm: round(d.rain, 1), max_wind_kmh: kmh(d.wind), thunderstorms: d.thunder,
    uv_max_clear_sky: round(d.uv), daytime: [...new Set(d.skies.map((x) => x.slice(4)))].slice(0, 4).join(', then ') || null,
  }));
  return {
    updated: data.properties.meta && data.properties.meta.updated_at ? local(data.properties.meta.updated_at) : null,
    now: {
      at: local(now.time), temp_c: round(d0.air_temperature), feels_like_c: round(d0.apparent_air_temperature),
      wind_kmh: kmh(d0.wind_speed), wind_from: dir(d0.wind_from_direction), humidity_pct: round(d0.relative_humidity),
      cloud_pct: round(d0.cloud_area_fraction), sky: words(s(now, 'next_1_hours')), uv: round(d0.ultraviolet_index_clear_sky),
    },
    next_24_hours: next,
    daily,
  };
}

// ---- SA Weather Service warnings (their public RSS feed) ----
const PROV = { 'gauteng': 'GP', 'western cape': 'WC', 'eastern cape': 'EC', 'kwazulu-natal': 'KZN', 'free state': 'FS', 'limpopo': 'LP', 'mpumalanga': 'MP', 'north west': 'NW', 'northern cape': 'NC' };
let sawsCache = null;
const unxml = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
async function sawsItems() {
  if (sawsCache && Date.now() - sawsCache.at < 30 * 60e3) return sawsCache.items;
  const r = await fetch('https://caps.weathersa.co.za/Home/RssFeed', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('SAWS ' + r.status);
  const xml = await r.text();
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const get = (tag) => { const x = m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return x ? unxml(x[1]).trim() : ''; };
    const link = get('link') || get('guid');
    const file = link.split('/').pop() || '';
    const at = new Date(get('pubDate'));
    if (!Number.isFinite(at.getTime())) continue;
    items.push({ province: file.split('_')[0].toUpperCase(), title: clip(get('title'), 120), impacts: clip(get('description'), 600), at });
  }
  sawsCache = { at: Date.now(), items };
  return items;
}
// Warnings issued in the last 36 hours for the province (they run a day or two).
async function warningsFor(province) {
  const code = PROV[String(province || '').toLowerCase()];
  if (!code) return { note: 'Province unknown: SA Weather Service warnings not checked.' };
  const since = Date.now() - 36 * 3600e3;
  const list = (await sawsItems()).filter((i) => i.province === code && i.at.getTime() >= since)
    .sort((a, b) => b.at - a.at)
    .filter((i, n, all) => all.findIndex((j) => j.title === i.title) === n) // the latest of each kind
    .slice(0, 5)
    .map((i) => ({ warning: i.title, issued: local(i.at.toISOString()), likely_impacts: i.impacts }));
  return { province, warnings: list, ...(list.length ? { note: 'The feed gives only the province: the warning may be for another part of it. Say it is for parts of ' + province + ' and to check weathersa.co.za for the exact areas.' } : {}) };
}

// The tool. `spot` is the listing or stay: { lat, lng, name }. Nothing here is
// private: only the place name (for the listing, its area) goes in the answer.
async function lookup({ place = '', spot = null } = {}) {
  let at = null, label = '';
  if (String(place || '').trim()) {
    at = await findPlace(String(place).trim()).catch(() => null);
    if (!at) return { error: `Couldn't find "${clip(place, 80)}" on the map. Ask for the town or suburb.` };
    label = at.label;
  } else if (spot && Number.isFinite(spot.lat) && Number.isFinite(spot.lng)) {
    at = { lat: spot.lat, lng: spot.lng, province: await provinceAt(spot.lat, spot.lng) };
    label = spot.name || 'the listing';
  } else {
    return { error: 'This listing has no map location, so there is no forecast for it. Ask which town or suburb to check.' };
  }
  const [fc, saws] = await Promise.all([
    forecastRaw(at.lat, at.lng).then(summarise),
    warningsFor(at.province).catch((e) => ({ note: 'SA Weather Service warnings could not be read right now (' + e.message + ').' })),
  ]);
  if (!fc) return { error: 'The forecast is not available right now.' };
  return {
    forecast_for: label, source: 'Forecast from yr.no (MET Norway); warnings from the South African Weather Service.',
    ...fc, sa_weather_service: saws,
    how_to_use: 'Answer what they asked, for the days they care about (their stay, or the day of their plans), in plain words: highs and lows in °C, rain in mm and when, wind in km/h, and thunderstorms. Give a practical tip when it helps (an umbrella, sunscreen for UV 8+, an indoor plan for storms). Mention any SA Weather Service warning plainly, with what it says may happen. Hail is only ever in those warnings: never predict hail from the forecast. Forecasts more than 3 days ahead can change: say so. Say "Forecast from yr.no" once. Never invent numbers.',
  };
}

module.exports = { TOOL, lookup, summarise, warningsFor, words, provinceAt };
