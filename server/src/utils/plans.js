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

function legInfo(unit, checkIn, checkOut, nights, q) {
  const cover = unit.photos[0] || null;
  return {
    unitId: unit.id, unitName: unit.name, propertyId: unit.property.id, propertyName: unit.property.name,
    address: unit.property.address || null, latitude: unit.property.latitude ?? null, longitude: unit.property.longitude ?? null,
    cancellationPolicy: unit.property.cancellationPolicy || DEFAULT_CANCELLATION_POLICY, capacity: unit.capacity, bedrooms: unit.bedrooms ?? null,
    coverPhotoId: cover ? cover.id : null, hostId: unit.property.hostId,
    checkIn, checkOut, nights,
    rentalCents: q.rentalCents, depositCents: q.depositCents || 0, totalCents: q.totalCents,
  };
}

// A plan: one or more rooms (units the guest has at the same time), each a run
// of legs (a move between units when there is more than one). `legs` is every
// leg of every room, which is what gets booked.
function planOf(bubble, rooms, kind, extra = {}) {
  const legs = rooms.flat();
  return {
    kind, bubbleName: bubble.name, area: bubble.area || null,
    rooms: rooms.map((r) => ({ legs: r })), legs,
    moves: rooms.reduce((s, r) => s + r.length - 1, 0),
    rentalCents: legs.reduce((s, l) => s + l.rentalCents, 0),
    totalCents: legs.reduce((s, l) => s + l.totalCents, 0),
    oneHost: new Set(legs.map((l) => l.hostId)).size === 1,
    ...extra,
  };
}
const stripHost = ({ hostId, ...l }) => l;
const publicPlan = (p) => ({ ...p, legs: p.legs.map(stripHost), rooms: p.rooms.map((r) => ({ ...r, legs: r.legs.map(stripHost) })) });

// Units in pricing bubbles that can be sold online, grouped by bubble.
async function bubbleUnits(guests = 0) {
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
  return byBubble;
}

// Make a Plan Stan for groups: `rooms` units of `bedrooms` bedrooms each (0 =
// any size), all for the same dates, from one bubble. In order of preference:
//   exact — enough matching units free for the whole stay (same building first)
//   near  — bigger units, then smaller ones that add up to the bedrooms needed
//   moves — last resort: a room that has to switch unit partway through
async function findGroupPlans({ checkIn, checkOut, rooms: want, bedrooms: beds = 0, quoteLeg, allowUnit = async () => true }) {
  const nights = nightsOf(checkIn, checkOut);
  if (!nights.length || nights.length > 60 || !(want >= 2 && want <= 8)) return [];
  const inD = dateOnly(checkIn), outD = dateOnly(checkOut);
  const n = nights.length;
  const fits = (u) => !beds || (u.bedrooms != null && u.bedrooms === beds);
  const plans = [];
  for (const { bubble, units: all } of (await bubbleUnits(0)).values()) {
    const bookings = await prisma.booking.findMany({
      where: { unitId: { in: all.map((u) => u.id) }, ...HOLDS_DATES, checkIn: { lt: outD }, checkOut: { gt: inD } },
      select: { unitId: true, checkIn: true, checkOut: true },
    });
    const units = [];
    for (const u of all) {
      if (beds && u.bedrooms == null) continue; // size unknown: can't promise it fits
      const free = freeNights(nights, bookings.filter((b) => b.unitId === u.id));
      if (free.some(Boolean) && await allowUnit(u)) units.push({ ...u, free });
    }
    // Units free for the whole stay, priced.
    const whole = [];
    for (const u of units.filter((x) => x.free.every(Boolean))) {
      const q = await quoteLeg(u, checkIn, checkOut);
      if (q) whole.push({ u, leg: legInfo(u, checkIn, checkOut, n, q) });
    }
    const byPrice = (a, b) => a.leg.totalCents - b.leg.totalCents;
    const exact = whole.filter((w) => fits(w.u)).sort(byPrice);
    const room = (w, fit) => [{ ...w.leg, fit }];
    const sets = [];
    if (exact.length >= want) {
      sets.push({ tier: 0, rooms: exact.slice(0, want).map((w) => room(w, 'exact')) });
      // Everyone in one building, where a building has enough.
      const byProp = new Map();
      for (const w of exact) byProp.set(w.u.propertyId, [...(byProp.get(w.u.propertyId) || []), w]);
      for (const ws of byProp.values()) if (ws.length >= want) sets.push({ tier: 0, sameBuilding: true, rooms: ws.slice(0, want).map((w) => room(w, 'exact')) });
    } else if (beds) {
      // Near matches: bigger units first (smallest of those), then smaller ones
      // until there are enough bedrooms for everyone.
      const bigger = whole.filter((w) => w.u.bedrooms > beds).sort((a, b) => a.u.bedrooms - b.u.bedrooms || byPrice(a, b));
      const smaller = whole.filter((w) => w.u.bedrooms < beds).sort((a, b) => b.u.bedrooms - a.u.bedrooms || byPrice(a, b));
      const picked = exact.map((w) => room(w, 'exact'));
      let bedsSoFar = exact.length * beds;
      for (const w of bigger) { if (picked.length >= want) break; picked.push(room(w, 'bigger')); bedsSoFar += w.u.bedrooms; }
      for (const w of smaller) {
        if (picked.length >= want && bedsSoFar >= want * beds) break;
        if (picked.length >= want + 3) break;
        picked.push(room(w, 'smaller')); bedsSoFar += w.u.bedrooms;
      }
      if (picked.length >= want && bedsSoFar >= want * beds) sets.push({ tier: 1, rooms: picked });
    }
    // Last resort: whole-stay matches plus rooms that switch unit partway through.
    if (!sets.length) {
      const taken = new Map(); // unitId -> nights already given to a room in this plan
      const rooms = [];
      const good = whole.filter((w) => fits(w.u) || (beds && w.u.bedrooms > beds)).sort(byPrice).slice(0, want);
      for (const w of good) { rooms.push(room(w, fits(w.u) ? 'exact' : 'bigger')); taken.set(w.u.id, new Array(n).fill(true)); }
      let stuck = false;
      while (rooms.length < want && !stuck) {
        const pool = units.filter((u) => !beds || u.bedrooms >= beds).map((u) => {
          const t = taken.get(u.id);
          return { ...u, free: u.free.map((f, i) => f && !(t && t[i])) };
        }).filter((u) => u.free.some(Boolean));
        const options = coverings(pool, n).sort((a, b) => a.length - b.length).slice(0, 12);
        let best = null;
        for (const c of options) {
          const legs = [];
          for (const l of c) {
            const ci = isoDay(nights[l.from]), co = isoDay(nights[l.to - 1] + DAY);
            const q = await quoteLeg(l.unit, ci, co);
            if (!q) { legs.length = 0; break; }
            legs.push({ ...legInfo(l.unit, ci, co, l.to - l.from, q), fit: fits(l.unit) ? 'exact' : 'bigger', _from: l.from, _to: l.to });
          }
          if (!legs.length) continue;
          const cost = legs.reduce((s, l) => s + l.totalCents, 0);
          if (!best || legs.length < best.legs.length || (legs.length === best.legs.length && cost < best.cost)) best = { legs, cost };
        }
        if (!best) { stuck = true; break; }
        for (const l of best.legs) {
          const t = taken.get(l.unitId) || new Array(n).fill(false);
          for (let i = l._from; i < l._to; i++) t[i] = true;
          taken.set(l.unitId, t);
        }
        rooms.push(best.legs.map(({ _from, _to, ...l }) => l));
      }
      if (!stuck && rooms.length >= want) sets.push({ tier: 2, rooms });
    }
    for (const st of sets) plans.push({ ...planOf(bubble, st.rooms, 'group', { sameBuilding: !!st.sameBuilding, wanted: { rooms: want, bedrooms: beds || null } }), tier: st.tier });
  }
  plans.sort((a, b) => a.tier - b.tier || (b.sameBuilding - a.sameBuilding) || a.moves - b.moves || a.totalCents - b.totalCents);
  const seen = new Set();
  return plans.filter((p) => {
    const k = p.legs.map((l) => `${l.unitId}:${l.checkIn}`).sort().join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, MAX_PLANS).map(({ tier, ...p }) => publicPlan({ ...p, match: ['exact', 'near', 'moves'][tier] }));
}

// Up to 4 plans for checkIn→checkOut, fewest moves first, then cheapest.
// `quoteLeg(unit, checkIn, checkOut)` prices one leg (null = can't be priced).
// `allowUnit(unit)` filters out units this guest can't book instantly.
async function findPlans({ checkIn, checkOut, guests = 0, quoteLeg, allowUnit = async () => true }) {
  const nights = nightsOf(checkIn, checkOut);
  if (nights.length < 2 || nights.length > 60) return [];
  const byBubble = await bubbleUnits(guests);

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
      legs.push(legInfo(l.unit, ci, co, l.to - l.from, q));
    }
    if (!ok) continue;
    plans.push(planOf(c.bubble, [legs], 'split'));
  }
  plans.sort((a, b) => a.moves - b.moves || a.totalCents - b.totalCents);
  // Drop plans that repeat the same units in the same order.
  const seen = new Set();
  return plans.filter((p) => {
    const k = p.legs.map((l) => `${l.unitId}:${l.checkIn}`).join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, MAX_PLANS).map(publicPlan);
}

module.exports = { findPlans, findGroupPlans, nightsOf, freeNights, coverings };
