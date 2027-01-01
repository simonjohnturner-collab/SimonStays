// Where the AI team gets local news for a property, worked out from its map pin and
// shown to the host to approve (Listings and Buzzy): the weather, power and water
// outages, estate and building notices, events and restaurants. Approving saves the
// proposal on Property.localSources, with when; the extra addresses the host forwards
// notices from go on Host.noticeEmails (utils/mailNotices).
const prisma = require('../lib/prisma');

const NOTICES = () => (process.env.NOTICES_ADDRESS || 'notices@simonstays.co.za').trim();
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const hasPin = (p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude);
// "/za/gauteng/city-of-tshwane" -> "City Of Tshwane" -> tidy.
const muniName = (slug) => String(slug || '').split('/').pop().split('-').map((w) => (/^(of|and)$/.test(w) ? w : w[0].toUpperCase() + w.slice(1))).join(' ');

async function proposal(propertyId, hostId, db = prisma) {
  const p = await db.property.findFirst({ where: { id: propertyId, hostId }, select: { id: true, name: true, address: true, latitude: true, longitude: true, localSources: true } });
  if (!p) return null;
  const host = await db.host.findUnique({ where: { id: hostId }, select: { email: true, noticeEmails: true } });
  if (!hasPin(p)) {
    return { property: { id: p.id, name: p.name }, ready: false, why: 'Drop the map pin first (Listings › Location): everything local is worked out from it.' };
  }
  const places = await require('./pinPlace').placesFor([p], db).catch(() => ({}));
  const where = (places[p.id] && places[p.id].text) || p.address || '';
  const province = await require('./weather').provinceAt(p.latitude, p.longitude).catch(() => '');
  let slug = '';
  try {
    const filled = await require('./pinPlace').fill([{ ...p }], db);
    const m = await require('./espOutages').municipalityOf(filled);
    slug = (m[p.id] && m[p.id].slug) || '';
  } catch (e) { /* no AI or ESP unreachable: power is left as "worked out at the first check" */ }
  // The municipality from EskomSePush's page, else from the pin's address ("City of Tshwane Metropolitan Municipality").
  const fromPin = (where.match(/([A-Z][\w' -]*?)\s+(?:Metropolitan|Local)\s+Municipality/) || [])[1] || '';
  const joburg = /city-of-johannesburg/.test(slug) || /City of Johannesburg/i.test(fromPin || where);
  const muni = slug ? muniName(slug) : fromPin.trim();
  const sources = [
    { key: 'weather', icon: '🌦️', label: 'Weather', auto: true,
      source: `yr.no forecast for your pin, up to 9 days ahead, and SA Weather Service warnings (storms, hail, floods)${province ? ` for ${province}` : ''}.` },
    { key: 'power', icon: '⚡', label: 'Power outages', auto: true,
      source: slug ? `EskomSePush reports for ${muni} (esp.info${slug}), checked every hour and matched to your street and suburb.` : 'EskomSePush (esp.info): your municipality is worked out at the first hourly check.' },
    { key: 'water', icon: '💧', label: 'Water outages', auto: joburg,
      source: joburg ? 'Johannesburg Water’s daily outage notice, read every hour and matched to your suburb.'
        : `We don’t read ${muni || 'your municipality'}’s water notices automatically yet. Forward their outage emails or SMS-to-email alerts to ${NOTICES()} and Jeeves tells your guests.` },
    { key: 'notices', icon: '📣', label: 'Estate, building and Wi-Fi notices', auto: false,
      source: `Forward emails from your estate, body corporate, building manager or internet provider to ${NOTICES()}. Outages go to guests straight away; rules and other news wait for your OK.` },
    { key: 'events', icon: '🎭', label: 'Events', auto: true,
      source: 'Computicket, Quicket, Howler, Webtickets, Ticketmaster, Ticketpro, Eventbrite and local what’s-on guides: concerts, sport, theatre, comedy, food and wine festivals within 50 km.' },
    { key: 'food', icon: '🍽️', label: 'Restaurants', auto: true,
      source: 'Eat Out (eatout.co.za) ratings and reviews first, then Google and TripAdvisor, searched live near your pin.' },
  ];
  return {
    property: { id: p.id, name: p.name }, ready: true, where: clip(where, 200), province, municipality: muni || null,
    sources, noticesAddress: NOTICES(), forwardFrom: [host.email, ...String(host.noticeEmails || '').split(/[\s,;]+/)].filter(Boolean),
    approvedAt: (p.localSources && p.localSources.approvedAt) || null,
  };
}

// The host said yes: keep what was proposed, and any extra forwarding addresses.
async function approve(propertyId, hostId, { noticeEmails } = {}, db = prisma) {
  const prop = await proposal(propertyId, hostId, db);
  if (!prop || !prop.ready) return prop;
  const value = { approvedAt: new Date().toISOString(), where: prop.where, province: prop.province, municipality: prop.municipality,
    sources: Object.fromEntries(prop.sources.map((s) => [s.key, s.source])) };
  await db.property.update({ where: { id: propertyId }, data: { localSources: value } });
  if (noticeEmails != null) {
    const list = [...new Set(String(noticeEmails).split(/[\s,;]+/).map((a) => a.trim().toLowerCase()).filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a)))].slice(0, 10);
    await db.host.update({ where: { id: hostId }, data: { noticeEmails: list.length ? list.join(', ') : null } });
  }
  return { ...prop, approvedAt: value.approvedAt };
}

module.exports = { proposal, approve, NOTICES };
