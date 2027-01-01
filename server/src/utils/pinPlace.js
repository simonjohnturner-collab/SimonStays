// Where a property really is, for matching outages: the address the host typed
// and the street and suburb of its map pin (OpenStreetMap's Nominatim, reverse
// lookup). The pin is the most exact, so it's used even when no address is typed.
// Lookups are cached in a PlatformSetting by pin, so each pin is looked up once.
const prisma = require('../lib/prisma');

const KEY = 'pin_places'; // { "lat,lng": { text, suburb, at } }
const UA = 'SimonStays outage check (+https://simonstays.co.za)';
const pinKey = (p) => `${Number(p.latitude).toFixed(5)},${Number(p.longitude).toFixed(5)}`;
const hasPin = (p) => p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One reverse lookup: "12 Fredman Drive, Sandown, Sandton, Johannesburg, Gauteng".
async function reverse(lat, lng) {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat}&lon=${lng}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('reverse lookup ' + r.status);
  const d = await r.json();
  const a = (d && d.address) || {};
  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const suburb = a.suburb || a.neighbourhood || a.quarter || a.residential || '';
  const parts = [d.name && d.name !== a.road ? d.name : '', a.residential && a.residential !== suburb ? a.residential : '', street,
    a.neighbourhood && a.neighbourhood !== suburb ? a.neighbourhood : '', suburb, a.city_district, a.city || a.town || a.village, a.municipality, a.state]
    .filter(Boolean);
  const text = [...new Set(parts)].join(', ');
  return text ? { text, suburb } : null;
}

// The pin's place for each property with a pin, looked up when it's new.
async function placesFor(properties, db = prisma, { lookup = true } = {}) {
  const row = await db.platformSetting.findUnique({ where: { key: KEY } }).catch(() => null);
  const cache = (row && row.value) || {};
  let changed = false;
  for (const p of properties.filter(hasPin)) {
    const k = pinKey(p);
    if (cache[k] || !lookup) continue;
    try {
      const got = await reverse(p.latitude, p.longitude);
      if (got) { cache[k] = { ...got, at: new Date().toISOString() }; changed = true; }
    } catch (e) { console.error('[pinPlace]', p.id, e.message); }
    await sleep(1100); // Nominatim asks for at most one request a second
  }
  if (changed) await db.platformSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: cache }, update: { value: cache } }).catch(() => {});
  const out = {};
  for (const p of properties.filter(hasPin)) if (cache[pinKey(p)]) out[p.id] = cache[pinKey(p)];
  return out;
}

// The text to match a property against outage notices, or '' when there's
// neither an address nor a pin.
function describe(p, place) {
  const typed = String(p.address || '').replace(/\s+/g, ' ').trim();
  const pin = hasPin(p) ? `map pin ${pinKey(p)}${place ? ' (' + place.text + ')' : ''}` : '';
  return [typed, pin].filter(Boolean).join(' · ');
}

// Replace each property's .address with its full location (typed address + pin),
// so the outage readers match on the pin too. Properties keep .typedAddress.
async function fill(properties, db = prisma, opts = {}) {
  const places = await placesFor(properties, db, opts);
  for (const p of properties) {
    p.typedAddress = p.address || null;
    p.address = describe(p, places[p.id]) || null;
  }
  return properties;
}

module.exports = { fill, placesFor, describe, reverse, hasPin };
