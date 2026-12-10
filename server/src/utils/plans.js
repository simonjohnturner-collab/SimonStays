// Make a Plan Stan: when no single unit is free for a guest's whole stay, offer
// plans that move them between units of the same pricing bubble partway through
// (e.g. Unit 120 for 2 nights, then Unit 320). Only units in one bubble are
// mixed, so the guest stays in the same area at comparable prices.
const prisma = require('../lib/prisma');
const { dateOnly, HOLDS_DATES } = require('./ical');
const { DEFAULT_CANCELLATION_POLICY } = require('./policy');

const DAY = 864e5;
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
const MAX_LEGS = 4;
const MAX_PLANS = 4;

// Nights of the stay as noon-UTC dates: [checkIn, checkIn+1, … checkOut-1].
function nightsOf(checkIn, checkOut) {
  const a = dateOnly(checkIn).getTime(), b = dateOnly(checkOut).getTime();
  const out = [];
  for (let t = a; t < b; t += DAY) out.push(t);
  return out;
}

// free[i] for each night: no booking that holds dates covers it.
function freeNights(nights, bookings) {
  return nights.map((t) => !bookings.some((b) => dateOnly(b.checkIn).getTime() <= t && dateOnly(b.checkOut).getTime() > t));
}

// Every way to cover nights [0, n) with runs of free nights, switching unit at
// most MAX_LEGS - 1 times. Each leg runs as long as its unit stays free (so the
// guest moves as little as possible), or to the end of the stay.
function coverings(units, n) {
  const found = [];
  const walk = (i, legs) => {
    if (i === n) { if (legs.length > 1) found.push(legs); return; }
    if (legs.length >= MAX_LEGS || found.length > 200) return;
    const prev = legs.length ? legs[legs.length - 1].unit.id : null;
    for (const u of units) {
      if (u.id === prev || !u.free[i]) continue;
      let j = i;
      while (j < n && u.free[j]) j++;
      if (u.minNights && j - i < u.minNights) continue;
      walk(j, [...legs, { unit: u, from: i, to: j }]);
    }
  };
  walk(0, []);
  return found;
}

// Up to 4 plans for checkIn→checkOut, fewest moves first, then cheapest.
// `quoteLeg(unit, checkIn, checkOut)` prices one leg (null = can't be priced).
// `allowUnit(unit)` filters out units this guest can't book instantly.
async function findPlans({ checkIn, checkOut, guests = 0, quoteLeg, allowUnit = async () => true }) {
  const nights = nightsOf(checkIn, checkOut);
  if (nights.length < 2 || nights.length > 60) return [];
  const members = await prisma.bubbleMember.findMany({
    include: {
      bubble: { select: { id: true, name: true, area: true } },
      unit: { include: { pricingGroup: true, property: true, photos: { orderBy: { sort: 'asc' }, take: 1 } } },
    },
  });
  const byBubble = new Map();
  for (const m of members) {
    const u = m.unit;
    if (!u || !u.pricingGroup || !u.property || u.property.kind !== 'stay') continue;
    if (guests && u.capacity && u.capacity < guests) continue;
    if (!byBubble.has(m.bubbleId)) byBubble.set(m.bubbleId, { bubble: m.bubble, units: [] });
    byBubble.get(m.bubbleId).units.push(u);
  }

  const inD = dateOnly(checkIn), outD = dateOnly(checkOut);
  let candidates = [];
  for (const { bubble, units } of byBubble.values()) {
    if (units.length < 2) continue;
    const bookings = await prisma.booking.findMany({
      where: { unitId: { in: units.map((u) => u.id) }, ...HOLDS_DATES, checkIn: { lt: outD }, checkOut: { gt: inD } },
      select: { unitId: true, checkIn: true, checkOut: true },
    });
    const withFree = [];
    for (const u of units) {
      const free = freeNights(nights, bookings.filter((b) => b.unitId === u.id));
      if (free.every(Boolean)) continue; // free throughout: the normal search shows it
      if (free.some(Boolean) && await allowUnit(u)) withFree.push({ ...u, free });
    }
    for (const legs of coverings(withFree, nights.length)) candidates.push({ bubble, legs });
  }

  // Fewest moves first; price only the most promising few.
  candidates.sort((a, b) => a.legs.length - b.legs.length);
  candidates = candidates.slice(0, 24);
  const plans = [];
  for (const c of candidates) {
    const legs = [];
    let ok = true;
    for (const l of c.legs) {
      const ci = isoDay(nights[l.from]), co = isoDay(nights[l.to - 1] + DAY);
      const q = await quoteLeg(l.unit, ci, co);
      if (!q) { ok = false; break; }
      const cover = l.unit.photos[0] || null;
      legs.push({
        unitId: l.unit.id, unitName: l.unit.name, propertyId: l.unit.property.id, propertyName: l.unit.property.name,
        address: l.unit.property.address || null, latitude: l.unit.property.latitude ?? null, longitude: l.unit.property.longitude ?? null,
        cancellationPolicy: l.unit.property.cancellationPolicy || DEFAULT_CANCELLATION_POLICY, capacity: l.unit.capacity, bedrooms: l.unit.bedrooms ?? null,
        coverPhotoId: cover ? cover.id : null, hostId: l.unit.property.hostId,
        checkIn: ci, checkOut: co, nights: l.to - l.from,
        rentalCents: q.rentalCents, depositCents: q.depositCents || 0, totalCents: q.totalCents,
      });
    }
    if (!ok) continue;
    plans.push({
      bubbleName: c.bubble.name, area: c.bubble.area || null, legs,
      moves: legs.length - 1,
      rentalCents: legs.reduce((s, l) => s + l.rentalCents, 0),
      totalCents: legs.reduce((s, l) => s + l.totalCents, 0),
      oneHost: new Set(legs.map((l) => l.hostId)).size === 1,
    });
  }
  plans.sort((a, b) => a.moves - b.moves || a.totalCents - b.totalCents);
  // Drop plans that repeat the same units in the same order.
  const seen = new Set();
  return plans.filter((p) => {
    const k = p.legs.map((l) => `${l.unitId}:${l.checkIn}`).join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, MAX_PLANS).map((p) => ({ ...p, legs: p.legs.map(({ hostId, ...l }) => l) }));
}

module.exports = { findPlans, nightsOf, freeNights, coverings };
