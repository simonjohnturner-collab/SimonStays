// Public (no-auth) API for the SimonStays shopfront booking site.
// Reuses the same availability + pricing engines as the admin app, so a public
// booking is priced and blocked identically and lands in the same calendar.

const express = require('express');
const prisma = require('../lib/prisma');
const { checkAvailability } = require('../utils/sync');
const { dateOnly, HOLDS_DATES } = require('../utils/ical');
const { quote } = require('../utils/pricing');
const payments = require('../utils/payments');
const locks = require('../utils/locks');
const { DEFAULT_CANCELLATION_POLICY } = require('../utils/policy');
const { sendMail } = require('../utils/mailer');
const { invoiceHtml } = require('../utils/invoiceHtml');
const { optionalGuest } = require('../middleware/auth');
const { onBookingConfirmed } = require('../utils/bookingConfirmed');
const { offerState, staysOf, firstClash, splitOf, saveExtraStays } = require('../utils/offers');
const { nextRef } = require('../utils/bookingRef');
const { addProof } = require('../utils/attachments');

const { eftFor } = require('../utils/eft');
const { bubbleAdjustments } = require('../utils/bubbles');
const { welcomeForQuote } = require('../utils/referrals');

// "Referred by" for a website booking. A guest who gave it at sign-up isn't
// asked again: it comes from their account. One who types it at booking while
// signed in has it kept on their account, so later bookings carry it too.
async function referredByFor(req, guestAccountId, typed) {
  const t = String(typed || '').trim().replace(/\s+/g, ' ').slice(0, 120) || null;
  if (!guestAccountId) return t;
  try {
    const acct = await prisma.guestAccount.findUnique({ where: { id: guestAccountId }, select: { referredBy: true } });
    if (acct && acct.referredBy) return acct.referredBy;
    if (t && acct && req.guestId === guestAccountId) await prisma.guestAccount.update({ where: { id: guestAccountId }, data: { referredBy: t } });
  } catch (e) { /* the booking matters more than this */ }
  return t;
}

// A shopfront quote, with the unit's pricing-bubble surge or drop. When a bubble
// changes the price, withoutBubble holds the price it would otherwise be (for the
// struck-through "was" price on a drop).
async function shopQuote(unitId, rc, opts) {
  const adj = await bubbleAdjustments(unitId, opts.checkIn, opts.checkOut).catch((e) => { console.error('[bubbles]', e.message); return null; });
  const q = quote(rc, { ...opts, bubble: adj ? adj.percents : null });
  if (q && adj) {
    const plain = quote(rc, opts);
    q.withoutBubble = { rentalCents: plain.rentalCents, totalCents: plain.totalCents };
    q.bubbleName = adj.bubbleName;
  }
  return q;
}

// Build + send the guest's invoice email. Non-blocking; swallows its own errors.
async function emailInvoice(data) {
  const business = await prisma.billerProfile.findUnique({ where: { hostId: data.hostId }, select: { companyName: true, registrationNo: true, addressLines: true, email: true, phone: true, website: true } });
  const eft = data.method === 'EFT' ? await eftFor(data.hostId) : null;
  const html = invoiceHtml({ ...data, business, eft });
  const ok = await sendMail({
    to: data.to,
    // Only a simulated card payment is confirmed at this point; EFT and real card
    // payments are confirmed once the money arrives.
    subject: data.awaitingPayment ? `Your SimonStays booking · ${data.ref} (awaiting payment)` : `Your SimonStays booking is confirmed · ${data.ref}`,
    html,
    text: `Thank you for booking ${data.propertyName} · Unit ${data.unitName}. Check-in ${data.checkIn} (from ${data.checkInTime || '15:00'}) → Check-out ${data.checkOut} (by ${data.checkOutTime || '10:00'}). Booking reference ${data.ref}. Total: R${((data.quote.totalCents || 0) / 100).toFixed(2)}.`,
  });
  if (!ok) console.warn(`[invoice email] not sent for ${data.ref} (mailer disabled or failed)`);
  return ok;
}

const router = express.Router();

const iso = (d) => new Date(d).toISOString().slice(0, 10);

// Which host a public form (cleaner, damage, repair) belongs to. Unlike the
// booking site these aren't shared, as they list a host's cleaners and clean
// rates. Each host's links carry ?host=; links sent before hosts had their own
// have none, and they all belong to the first host (or PUBLIC_HOST_ID if set).
async function formHostId(req) {
  const wanted = String((req.query && req.query.host) || '');
  if (wanted) {
    const h = await prisma.host.findUnique({ where: { id: wanted }, select: { id: true } });
    return h ? h.id : null;
  }
  if (process.env.PUBLIC_HOST_ID) return process.env.PUBLIC_HOST_ID;
  const first = await prisma.host.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } });
  return first ? first.id : null;
}

// What a guest sees of a property's host.
async function hostInfo(hostId) {
  const h = await prisma.host.findUnique({ where: { id: hostId }, select: { name: true } });
  const photo = await prisma.photo.findFirst({ where: { hostId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  const biller = await prisma.billerProfile.findUnique({ where: { hostId }, select: { companyName: true } });
  return { name: (h && h.name) || (biller && biller.companyName) || null, photoId: photo ? photo.id : null };
}

// Cheapest nightly rate on a pricing group, for a "from R…" badge.
function fromNightlyCents(rc) {
  if (!rc) return null;
  const vals = [rc.firstNightCents, rc.additionalNightCents].filter((v) => v != null);
  return vals.length ? Math.min(...vals) : null;
}

const unitInclude = { pricingGroup: true, photos: { orderBy: { sort: 'asc' } } };

// GET /public/host — whether card payments are switched on. Who hosts a property
// comes with the property itself.
router.get('/host', async (req, res, next) => {
  try {
    res.json({ host: { cardOnline: payments.isOnline() } });
  } catch (e) { next(e); }
});

// GET /public/proof — real numbers and recent 5-star written reviews for /concierge.
// Only what listings already show publicly (first names, review text). Kept an hour.
let proofCache = null;
router.get('/proof', async (req, res, next) => {
  try {
    if (proofCache && Date.now() - proofCache.at < 3600e3) return res.json(proofCache.value);
    const now = new Date();
    const [stays, nights, cleans, own, airbnb] = await Promise.all([
      prisma.booking.count({ where: { status: 'confirmed', checkOut: { lt: now } } }),
      prisma.booking.findMany({ where: { status: 'confirmed', checkOut: { lt: now } }, select: { checkIn: true, checkOut: true } }),
      prisma.formSubmission.count({ where: { type: 'clean' } }),
      prisma.rating.findMany({ where: { kind: 'host', average: { gte: 4.5 } }, select: { average: true, comment: true, createdAt: true, propertyId: true, booking: { select: { guestName: true } } }, orderBy: { createdAt: 'desc' }, take: 200 }),
      prisma.channelReview.findMany({ select: { stars: true, comment: true, reviewedAt: true, guestFirstName: true, propertyId: true }, orderBy: { reviewedAt: 'desc' }, take: 300 }).catch(() => []),
    ]);
    const allStars = [...own.map((r) => r.average), ...airbnb.map((r) => r.stars).filter((x) => x != null)];
    // Whole, glowing reviews only: nothing cut off (…), and nothing with a complaint in it.
    const MIXED = /\b(but|however|although|though|unfortunately|except|wish|don['’]?t like|didn['’]?t|did not|not (?:so|very|great|good|clean)|could be|should|dirty|noise|noisy|problem|issue|complain|disappoint|extort|outrageous|rude|broken|smell)/i;
    const good = (c) => { const t = String(c || '').trim(); return t.length >= 40 && t.length <= 420 && !/…|\.\.\.$/.test(t) && !MIXED.test(t); };
    const reviews = [
      ...own.filter((r) => good(r.comment)).map((r) => ({ stars: r.average, text: r.comment.trim(), name: String((r.booking && r.booking.guestName) || 'A guest').trim().split(/\s+/)[0], at: r.createdAt, source: 'SimonStays' })),
      ...airbnb.filter((r) => r.stars >= 5 && good(r.comment)).map((r) => ({ stars: r.stars, text: r.comment.trim(), name: r.guestFirstName || 'A guest', at: r.reviewedAt, source: 'Airbnb' })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 6).map(({ at, ...r }) => r);
    const value = {
      stays, nights: nights.reduce((n, b) => n + Math.max(0, Math.round((b.checkOut - b.checkIn) / 864e5)), 0), cleans,
      reviewCount: allStars.length, averageStars: allStars.length ? Math.round((allStars.reduce((a, b) => a + b, 0) / allStars.length) * 10) / 10 : null,
      reviews,
    };
    proofCache = { at: Date.now(), value };
    res.json(value);
  } catch (e) { next(e); }
});

// GET /public/geocode?q= — turn a place name into lat/lng (OpenStreetMap
// Nominatim), proxied server-side because the shopfront's CSP (connect-src
// 'self') blocks calling Nominatim directly. Used for "within X km" search.
const geocodeCache = new Map(); // q(lower) -> { result, at }
router.get('/geocode', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ result: null });
  const key = q.toLowerCase();
  const hit = geocodeCache.get(key);
  if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return res.json({ result: hit.result });
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q);
    const r = await fetch(url, { headers: { 'User-Agent': 'SimonStays/1.0 (booking site geocode)', Accept: 'application/json' } });
    const a = await r.json();
    const result = (Array.isArray(a) && a[0])
      ? { lat: parseFloat(a[0].lat), lng: parseFloat(a[0].lon), label: a[0].display_name }
      : null;
    geocodeCache.set(key, { result, at: Date.now() });
    res.json({ result });
  } catch (e) { res.json({ result: null }); }
});

// GET /public/properties?checkIn=&checkOut=&guests= — browse list.
// With dates, only properties with a free unit for that stay are returned, and
// stayFromCents is the cheapest available total for those dates, without the
// refundable breakage deposit (shown at checkout), so the price doesn't look inflated.
router.get('/properties', async (req, res, next) => {
  try {
    const { checkIn, checkOut, guests } = req.query;
    const filtering = !!(checkIn && checkOut);
    const minGuests = guests ? Number(guests) : 0;

    const props = await prisma.property.findMany({
      where: { kind: 'stay' }, // Township Stays have their own site
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { photos: { orderBy: { sort: 'asc' } }, units: { include: unitInclude } },
    });

    const out = [];
    for (const p of props) {
      let units = p.units;
      if (minGuests) units = units.filter((u) => !u.capacity || u.capacity >= minGuests);
      if (units.length === 0) continue;

      let stayFromCents = null;
      if (filtering) {
        let anyFree = false;
        for (const u of units) {
          const av = await checkAvailability(u.id, iso(checkIn), iso(checkOut), null);
          if (!av.available) continue;
          anyFree = true;
          if (u.pricingGroup) {
            const q = await shopQuote(u.id, u.pricingGroup, { checkIn: iso(checkIn), checkOut: iso(checkOut), cleans: 1 });
            if (q && (stayFromCents == null || q.rentalCents < stayFromCents)) stayFromCents = q.rentalCents;
          }
        }
        if (!anyFree) continue; // no free room for these dates → hide it
      }

      const cover = p.photos[0] || p.units.flatMap((u) => u.photos)[0] || null;
      const fromCents = units.map((u) => fromNightlyCents(u.pricingGroup)).filter((v) => v != null);
      out.push({
        id: p.id, name: p.name, address: p.address || null, description: p.description || null,
        latitude: p.latitude ?? null, longitude: p.longitude ?? null,
        coverPhotoId: cover ? cover.id : null,
        maxCapacity: p.units.reduce((m, u) => Math.max(m, u.capacity || 0), 0),
        beds: p.units.reduce((m, u) => Math.max(m, u.bedrooms || 0), 0),
        fromNightlyCents: fromCents.length ? Math.min(...fromCents) : null,
        unitCount: units.length,
        stayFromCents, // cheapest total for the chosen dates (only when searching)
      });
    }
    res.json({ properties: out, filtered: filtering });
  } catch (e) { next(e); }
});

// GET /public/properties/:id — detail (photos, description, bookable units)
router.get('/properties/:id', async (req, res, next) => {
  try {
    const p = await prisma.property.findFirst({
      where: { id: req.params.id, kind: 'stay' },
      include: { photos: { orderBy: { sort: 'asc' } }, units: { include: unitInclude } },
    });
    if (!p) return res.status(404).json({ error: 'not_found' });
    res.json({
      property: {
        id: p.id, name: p.name, address: p.address || null, description: p.description || null,
        host: { ...(await hostInfo(p.hostId)), rating: await require('../utils/ratings').hostRatingOf(p.hostId) },
        rating: await require('../utils/ratings').propertyRatingOf(p.id),
        reviews: await require('../utils/ratings').propertyReviews(p.id), // latest written reviews
        latitude: p.latitude ?? null, longitude: p.longitude ?? null,
        cancellationPolicy: p.cancellationPolicy || DEFAULT_CANCELLATION_POLICY,
        houseRules: p.houseRules || null,
        bookingMode: require('../utils/bookingMode').modeOf(p), // instant | rated | request
        photos: p.photos.map((ph) => ({ id: ph.id })),
        units: p.units.map((u) => ({
          id: u.id, name: u.name, capacity: u.capacity, description: u.description || null,
          bedrooms: u.bedrooms ?? null, bathrooms: u.bathrooms ?? null,
          // Guest-relevant amenities only — sensitive fields (wifi password,
          // smart-lock URL, access codes, lock battery) are deliberately omitted.
          checkInTime: u.checkInTime || null, checkOutTime: u.checkOutTime || null,
          access: u.access || null, security: u.security || null,
          backupPower: u.backupPower || null, backupWater: u.backupWater || null,
          parking: u.parkingNotes || null, wifi: u.wifiName ? true : false,
          photos: u.photos.map((ph) => ({ id: ph.id })),
          fromNightlyCents: fromNightlyCents(u.pricingGroup),
          hasPricing: !!u.pricingGroupId,
          minNights: u.minNights || 0,
        })),
      },
    });
  } catch (e) { next(e); }
});

// GET /public/units?checkIn=&checkOut=&guests= — flat, unit-level browse. Each
// bookable unit is its own listing (with its complex's name/location). Duplicate
// unit records are de-duped by property+name (keeping the richest: most photos).
router.get('/units', async (req, res, next) => {
  try {
    const { checkIn, checkOut, guests } = req.query;
    const filtering = !!(checkIn && checkOut);
    const minGuests = guests ? Number(guests) : 0;

    const props = await prisma.property.findMany({
      where: { kind: 'stay' }, // Township Stays have their own site
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { photos: { orderBy: { sort: 'asc' } }, units: { include: unitInclude } },
    });

    // Collect candidate (real) units, de-duped by property + unit name.
    const best = new Map(); // key -> { unit, prop, photos }
    for (const p of props) {
      for (const u of p.units) {
        const nPhotos = (u.photos || []).length;
        if (!(u.pricingGroupId || nPhotos)) continue; // skip empty duplicate shells
        const key = p.id + '|' + (u.name || '');
        const prev = best.get(key);
        if (!prev || nPhotos > prev.nPhotos) best.set(key, { u, p, nPhotos });
      }
    }

    const ratings = await require('../utils/ratings').ratingsByProperty();
    // Each host's name, looked up once per host for the "Hosted by" line on the cards.
    const hostNames = {};
    for (const { p } of best.values()) {
      if (p.hostId && !(p.hostId in hostNames)) hostNames[p.hostId] = (await hostInfo(p.hostId)).name;
    }
    const out = [];
    for (const { u, p } of best.values()) {
      if (minGuests && u.capacity && u.capacity < minGuests) continue;
      let stayFromCents = null, stayWasCents = null;
      if (filtering) {
        const av = await checkAvailability(u.id, iso(checkIn), iso(checkOut), null);
        if (!av.available) continue;
        if (u.pricingGroup) {
          const q = await shopQuote(u.id, u.pricingGroup, { checkIn: iso(checkIn), checkOut: iso(checkOut), cleans: 1 });
          if (q) {
            stayFromCents = q.rentalCents; // without the breakage deposit
            // A bubble price drop: the usual price, to show struck through.
            if (q.withoutBubble && q.withoutBubble.rentalCents > q.rentalCents) stayWasCents = q.withoutBubble.rentalCents;
          }
        }
      }
      const cover = u.photos[0] || p.photos[0] || null;
      out.push({
        unitId: u.id, unitName: u.name, propertyId: p.id, propertyName: p.name, rating: ratings[p.id] || null,
        hostName: hostNames[p.hostId] || null,
        address: p.address || null, latitude: p.latitude ?? null, longitude: p.longitude ?? null,
        capacity: u.capacity, bedrooms: u.bedrooms ?? null, bathrooms: u.bathrooms ?? null,
        coverPhotoId: cover ? cover.id : null,
        fromNightlyCents: fromNightlyCents(u.pricingGroup), hasPricing: !!u.pricingGroupId,
        minNights: u.minNights || 0,
        stayFromCents, stayWasCents,
      });
    }
    res.json({ units: out, filtered: filtering });
  } catch (e) { next(e); }
});

// GET /public/units/:unitId/calendar?from=&to= — booked ranges (to grey out)
router.get('/units/:unitId/calendar', async (req, res, next) => {
  try {
    const unit = await prisma.unit.findFirst({ where: { id: req.params.unitId }, select: { id: true } });
    if (!unit) return res.status(404).json({ error: 'not_found' });
    const from = req.query.from ? dateOnly(req.query.from) : new Date();
    const to = req.query.to ? dateOnly(req.query.to) : new Date(Date.now() + 365 * 864e5);
    const bookings = await prisma.booking.findMany({
      where: { unitId: unit.id, ...HOLDS_DATES, checkOut: { gt: from }, checkIn: { lt: to } },
      select: { checkIn: true, checkOut: true },
      orderBy: { checkIn: 'asc' },
    });
    res.json({ booked: bookings.map((b) => ({ checkIn: iso(b.checkIn), checkOut: iso(b.checkOut) })) });
  } catch (e) { next(e); }
});

// POST /public/quote — { unitId, checkIn, checkOut }. A signed-in guest due the
// welcome discount sees it taken off.
router.post('/quote', optionalGuest, async (req, res, next) => {
  try {
    const { unitId, checkIn, checkOut, earlyCheckIn, lateCheckOut } = req.body || {};
    if (!unitId || !checkIn || !checkOut) return res.status(400).json({ error: 'unitId_dates_required' });
    const unit = await prisma.unit.findFirst({ where: { id: unitId }, include: { pricingGroup: true } });
    if (!unit) return res.status(404).json({ error: 'not_found' });
    if (!unit.pricingGroup) return res.status(400).json({ error: 'no_pricing', message: 'This unit has no online pricing — please call to book.' });
    const overrides = await require('../utils/nightPrices').overridesFor(unit.id, iso(checkIn), iso(checkOut));
    // Another guest leaving (early) or arriving (late) that day: not sold here; Jeeves decides after booking.
    const busy = await require('../utils/turnover').forDates(unit.id, iso(checkIn), iso(checkOut)).catch(() => null);
    const tb = { early: !!(busy && busy.early.turnover), late: !!(busy && busy.late.turnover) };
    const q = await shopQuote(unit.id, unit.pricingGroup, { checkIn: iso(checkIn), checkOut: iso(checkOut), cleans: 1, overrides, earlyCheckIn: !!earlyCheckIn && !tb.early, lateCheckOut: !!lateCheckOut && !tb.late });
    if (!q) return res.status(400).json({ error: 'invalid_dates' });
    // Due the 5% welcome discount: taken off. Not yet: q.welcome says what's needed.
    await welcomeForQuote(q, req.guestId || null);
    q.turnover = { early: tb.early ? require('../utils/turnover').WARN.early : null, late: tb.late ? require('../utils/turnover').WARN.late : null };
    res.json({ quote: q, minNights: unit.minNights || 0 });
  } catch (e) { next(e); }
});

// POST /public/book — create a PENDING hold (does NOT block the calendar). The
// calendar is only blocked once payment succeeds (POST /public/book/:id/pay).
router.post('/book', optionalGuest, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.unitId || !b.checkIn || !b.checkOut) return res.status(400).json({ error: 'unitId_dates_required' });
    if (!b.guestName || !(b.guestEmail || b.guestPhone)) {
      return res.status(400).json({ error: 'guest_contact_required', message: 'Please give your name and an email or phone number.' });
    }
    const unit = await prisma.unit.findFirst({ where: { id: b.unitId }, include: { pricingGroup: true, property: true } });
    if (!unit) return res.status(404).json({ error: 'not_found' });
    if (!unit.pricingGroup) return res.status(400).json({ error: 'no_pricing', message: 'This unit has no online pricing — please call to book.' });
    // The host's booking setting: some listings only take requests they approve.
    const allowed = await require('../utils/bookingMode').instantAllowed(unit.property, req.guestId);
    if (!allowed.ok) return res.status(409).json({ error: 'request_required', mode: allowed.mode, message: `${allowed.reason} You can send the request on simonstays.co.za.` });

    const avail = await checkAvailability(unit.id, iso(b.checkIn), iso(b.checkOut), null);
    if (avail.error) return res.status(400).json({ error: avail.error });
    if (!avail.available) {
      return res.status(409).json({ error: 'dates_unavailable', message: 'Sorry — those dates were just taken. Please choose different dates.' });
    }

    const bookOverrides = await require('../utils/nightPrices').overridesFor(unit.id, iso(b.checkIn), iso(b.checkOut));
    // Early/late on a turnover day: not charged or promised; noted so Jeeves can sort it out.
    const busyDay = await require('../utils/turnover').forDates(unit.id, iso(b.checkIn), iso(b.checkOut)).catch(() => null);
    const askedFor = [];
    if (b.earlyCheckIn && busyDay && busyDay.early.turnover) { b.earlyCheckIn = false; askedFor.push('early check-in'); }
    if (b.lateCheckOut && busyDay && busyDay.late.turnover) { b.lateCheckOut = false; askedFor.push('late checkout'); }
    if (askedFor.length) b.message = `${b.message ? `${b.message} · ` : ''}Asked for ${askedFor.join(' and ')} on a turnover day (not charged): Jeeves to check the times`;
    const q = await shopQuote(unit.id, unit.pricingGroup, { checkIn: iso(b.checkIn), checkOut: iso(b.checkOut), cleans: 1, overrides: bookOverrides, earlyCheckIn: !!b.earlyCheckIn, lateCheckOut: !!b.lateCheckOut });
    // 5% off a fully signed-up guest's first SimonStays booking (SimonStays bears it).
    if (q) await welcomeForQuote(q, req.guestId || null);
    if (!q) return res.status(400).json({ error: 'invalid_dates' });
    // Enforce the unit's minimum-night stay (server-side guard).
    if (unit.minNights && q.nights < unit.minNights) {
      return res.status(400).json({ error: 'min_nights', minNights: unit.minNights, message: `This home has a ${unit.minNights}-night minimum stay — please choose ${unit.minNights} nights or more.` });
    }

    const contact = [b.guestEmail, b.guestPhone].filter(Boolean).join(' · ');
    const depoTxt = q.depositCents ? ` · Refundable deposit R${(q.depositCents / 100).toFixed(2)}` : '';
    // Payment choice from the checkout screen (card or EFT, no cash).
    const method = b.paymentMethod === 'eft' ? 'EFT' : 'Card';
    const split = b.paymentPlan === 'split';
    const SPLIT_FEE_CENTS = 25000; // R250 admin fee for the 50/50 split plan
    const adminFeeCents = split ? SPLIT_FEE_CENTS : 0;
    const payableCents = q.totalCents + adminFeeCents;
    const owingCents = split ? Math.round(payableCents / 2) : null; // 50% due at least 3 days before check-in
    // Human-friendly booking reference, numbered across the whole site. It's also
    // the reference an EFT guest pays with.
    const ref = await nextRef();
    const payTxt = ` · Pay: ${method}${split ? ` · 50/50 split (50% now, 50% at least 3 days before check-in) · +R${(SPLIT_FEE_CENTS / 100).toFixed(2)} admin fee` : ''}`;
    const comments = `Website booking ${ref} (awaiting payment) · Contact: ${contact} · Guests: ${b.guests || '—'} · Rental R${(q.rentalCents / 100).toFixed(2)}${depoTxt} · Payable R${(payableCents / 100).toFixed(2)}${payTxt}${b.message ? ` · Note: ${b.message}` : ''}`;

    const billing = (b.billing || b.billingDetails || '').trim() || null;
    const guestEmail = (b.guestEmail || '').trim().toLowerCase() || null;
    const guestPhone = (b.guestPhone || '').trim() || null;
    // Link to a signed-in guest account if one made this booking; otherwise fall
    // back to matching an existing account by email so it still shows in "my trips".
    let guestAccountId = req.guestId || null;
    if (!guestAccountId && guestEmail) {
      const acct = await prisma.guestAccount.findUnique({ where: { email: guestEmail }, select: { id: true } });
      if (acct) guestAccountId = acct.id;
    }
    const booking = await prisma.booking.create({
      data: {
        unitId: unit.id, hostId: unit.property.hostId, source: 'website', status: 'pending',
        guestName: b.guestName, ref, billingDetails: billing,
        guestEmail, guestPhone, recommendedBy: await referredByFor(req, guestAccountId, b.recommendedBy),
        guestCount: Math.min(99, Math.max(0, Math.round(Number(b.guests) || 0))) || null,
        welcomeDiscountCents: q.welcomeDiscountCents || null,
        totalCents: payableCents, splitFeeCents: split ? SPLIT_FEE_CENTS : null, guestAccountId,
        termsAcceptedAt: b.acceptedTerms ? new Date() : null,
        checkIn: dateOnly(iso(b.checkIn)), checkOut: dateOnly(iso(b.checkOut)),
        comments, paymentStatus: split ? 'partial' : 'unpaid', amountOwingCents: owingCents,
        depositCents: q.depositCents || null, depositStatus: q.depositCents ? 'held' : null,
        paymentLines: require('../utils/paymentInvoice').quoteLines(q, adminFeeCents),
        earlyCheckIn: !!b.earlyCheckIn, lateCheckOut: !!b.lateCheckOut,
      },
    });
    // Card: send the guest to Paygate for what's due now (the first half on a
    // 50/50 split). EFT is paid by hand, so no online checkout.
    const dueNowCents = split ? payableCents - owingCents : payableCents;
    const proofUrl = `${siteBase(req)}/proof/${booking.id}`;
    let checkout = { mode: 'eft', ref, amountCents: dueNowCents, proofUrl, eft: method === 'EFT' ? await eftFor(unit.property.hostId) : null };
    if (method === 'Card') {
      try { checkout = await payments.createCheckout(booking, dueNowCents, { base: siteBase(req), returnTo: b.appReturn }); }
      catch (e) {
        // Paygate refused (e.g. DATA_CHK = the PAYGATE_KEY doesn't match the PAYGATE_ID).
        // Don't leave a half-made booking behind; let the guest pick EFT instead.
        console.error('[paygate] checkout failed for', ref, '-', e.message);
        await prisma.booking.update({ where: { id: booking.id }, data: { status: 'cancelled', comments: `${comments} · Card checkout failed: ${e.message}` } }).catch(() => {});
        return res.status(502).json({ error: 'payment_unavailable', message: 'Card payments are temporarily unavailable. Please choose EFT, or try again a little later.' });
      }
    }

    // Email the guest their invoice (fire-and-forget — never block the booking).
    if (b.guestEmail) {
      emailInvoice({
        hostId: unit.property.hostId, to: b.guestEmail, ref, awaitingPayment: checkout.mode !== 'simulate',
        propertyName: unit.property.name, unitName: unit.name,
        checkIn: iso(booking.checkIn), checkOut: iso(booking.checkOut),
        checkInTime: unit.checkInTime || '15:00', checkOutTime: unit.checkOutTime || '10:00',
        cancellationPolicy: unit.property.cancellationPolicy || DEFAULT_CANCELLATION_POLICY,
        guestName: b.guestName, guestEmail: b.guestEmail, guestPhone: b.guestPhone,
        billing, quote: q, method, proofUrl, split, owingCents, adminFeeCents,
      }).catch((e) => console.error('[invoice email] failed:', e.message));
    }
    res.status(201).json({
      bookingId: booking.id, ref, amountCents: payableCents, quote: q,
      property: unit.property.name, unit: unit.name,
      checkIn: iso(booking.checkIn), checkOut: iso(booking.checkOut),
      payment: checkout, // { mode:'simulate' } | { mode:'form', action, fields } (Paygate) | { mode:'eft', ref, eft, proofUrl }
    });
  } catch (e) { next(e); }
});

// ---- Make a Plan Stan: a stay split across units of one pricing bubble ----

async function planLegQuote(unit, checkIn, checkOut) {
  if (!unit.pricingGroup) return null;
  const overrides = await require('../utils/nightPrices').overridesFor(unit.id, checkIn, checkOut);
  return shopQuote(unit.id, unit.pricingGroup, { checkIn, checkOut, cleans: 1, overrides });
}

// GET /public/plans?checkIn=&checkOut=&guests= — up to 4 plans that move the
// guest between units of the same bubble when no one unit is free throughout.
router.get('/plans', optionalGuest, async (req, res, next) => {
  try {
    const { checkIn, checkOut, guests } = req.query;
    if (!checkIn || !checkOut) return res.status(400).json({ error: 'dates_required' });
    const { instantAllowed } = require('../utils/bookingMode');
    const allowed = new Map();
    const allowUnit = async (u) => {
      if (!allowed.has(u.propertyId)) allowed.set(u.propertyId, (await instantAllowed(u.property, req.guestId)).ok);
      return allowed.get(u.propertyId);
    };
    // ?rooms=3&bedrooms=2 — a group wanting several units at once.
    const rooms = Math.min(8, Math.max(1, Number(req.query.rooms) || 1));
    const stan = require('../utils/plans');
    const plans = rooms > 1
      ? await stan.findGroupPlans({ checkIn: iso(checkIn), checkOut: iso(checkOut), rooms, bedrooms: Math.max(0, Number(req.query.bedrooms) || 0), quoteLeg: planLegQuote, allowUnit })
      : await stan.findPlans({ checkIn: iso(checkIn), checkOut: iso(checkOut), guests: Number(guests) || 0, quoteLeg: planLegQuote, allowUnit });
    res.json({ plans });
  } catch (e) { next(e); }
});

// POST /public/book-plan — { legs:[{unitId,checkIn,checkOut}], guest details,
// paymentMethod }. Every leg becomes a pending booking sharing one planId (each
// leg stays with its own host); the whole plan is paid in one checkout, on the
// first leg's booking. Card or, when one host has every leg, EFT. No 50/50 split.
router.post('/book-plan', optionalGuest, async (req, res, next) => {
  try {
    const b = req.body || {};
    // rooms: [{legs}] — units the guest has at the same time, each a run of
    // stays that follow on (a move). A plain split stay sends one room as legs.
    const roomsIn = Array.isArray(b.rooms) ? b.rooms.map((r) => (r && Array.isArray(r.legs) ? r.legs : [])) : [Array.isArray(b.legs) ? b.legs : []];
    const group = roomsIn.length > 1;
    const legsIn = [];
    roomsIn.forEach((r, ri) => r.forEach((l, i) => legsIn.push({ ...l, room: ri, first: i === 0 })));
    if (legsIn.length < 2 || legsIn.length > 16 || roomsIn.length > 8 || roomsIn.some((r) => !r.length || r.length > 4)) return res.status(400).json({ error: 'bad_plan', message: 'This plan can’t be booked. Please search again.' });
    if (!b.guestName || !(b.guestEmail || b.guestPhone)) {
      return res.status(400).json({ error: 'guest_contact_required', message: 'Please give your name and an email or phone number.' });
    }
    const { instantAllowed } = require('../utils/bookingMode');
    const legs = [];
    let bubbleId = null;
    for (let i = 0; i < legsIn.length; i++) {
      const l = legsIn[i];
      if (!l || !l.unitId || !l.checkIn || !l.checkOut) return res.status(400).json({ error: 'bad_plan' });
      const ci = iso(l.checkIn), co = iso(l.checkOut);
      if (!l.first && ci !== legs[i - 1].checkOut) return res.status(400).json({ error: 'bad_plan', message: 'The stays in a plan must follow on from each other.' });
      if (legs.some((x) => x.unit.id === l.unitId && x.checkIn < co && ci < x.checkOut)) return res.status(400).json({ error: 'bad_plan', message: 'This plan uses the same home twice on one night.' });
      const unit = await prisma.unit.findFirst({ where: { id: l.unitId }, include: { pricingGroup: true, property: true, bubbleMember: true } });
      if (!unit || !unit.pricingGroup || !unit.bubbleMember) return res.status(400).json({ error: 'bad_plan', message: 'One of these homes can no longer be booked online.' });
      if (bubbleId && unit.bubbleMember.bubbleId !== bubbleId) return res.status(400).json({ error: 'bad_plan', message: 'A plan can only mix homes in the same area.' });
      bubbleId = unit.bubbleMember.bubbleId;
      if (!group && b.guests && unit.capacity && unit.capacity < Number(b.guests)) return res.status(400).json({ error: 'capacity', message: `Unit ${unit.name} sleeps ${unit.capacity}.` });
      const ok = await instantAllowed(unit.property, req.guestId);
      if (!ok.ok) return res.status(409).json({ error: 'request_required', message: `${unit.property.name} · Unit ${unit.name}: ${ok.reason}` });
      const avail = await checkAvailability(unit.id, ci, co, null);
      if (avail.error) return res.status(400).json({ error: avail.error });
      if (!avail.available) return res.status(409).json({ error: 'dates_unavailable', message: `Sorry — ${unit.property.name} · Unit ${unit.name} was just booked for ${ci} to ${co}. Please search again.` });
      const q = await planLegQuote(unit, ci, co);
      if (!q) return res.status(400).json({ error: 'invalid_dates' });
      if (unit.minNights && q.nights < unit.minNights) return res.status(400).json({ error: 'min_nights', message: `Unit ${unit.name} has a ${unit.minNights}-night minimum.` });
      legs.push({ unit, checkIn: ci, checkOut: co, q });
    }

    const oneHost = new Set(legs.map((l) => l.unit.property.hostId)).size === 1;
    const method = b.paymentMethod === 'eft' && oneHost ? 'EFT' : 'Card';
    const totalCents = legs.reduce((s, l) => s + l.q.totalCents, 0);
    const baseRef = await nextRef();
    const planId = require('crypto').randomUUID();
    const contact = [b.guestEmail, b.guestPhone].filter(Boolean).join(' · ');
    const billing = (b.billing || b.billingDetails || '').trim() || null;
    const guestEmail = (b.guestEmail || '').trim().toLowerCase() || null;
    const guestPhone = (b.guestPhone || '').trim() || null;
    let guestAccountId = req.guestId || null;
    if (!guestAccountId && guestEmail) {
      const acct = await prisma.guestAccount.findUnique({ where: { email: guestEmail }, select: { id: true } });
      if (acct) guestAccountId = acct.id;
    }
    const referredBy = await referredByFor(req, guestAccountId, b.recommendedBy);
    const where = (l) => `${l.unit.property.name} · Unit ${l.unit.name} ${l.checkIn}→${l.checkOut}`;
    const route = legs.map(where).join(group ? ' + ' : ' then ');
    const bookings = [];
    for (let i = 0; i < legs.length; i++) {
      const l = legs[i];
      const ref = i === 0 ? baseRef : `${baseRef}-${i + 1}`;
      const depoTxt = l.q.depositCents ? ` · Refundable deposit R${(l.q.depositCents / 100).toFixed(2)}` : '';
      const comments = `Website booking ${ref} (awaiting payment) · Make a Plan Stan${group ? ` group (${roomsIn.length} homes at once)` : ''}: booking ${i + 1} of ${legs.length} (${route}) · Contact: ${contact} · Guests: ${b.guests || '—'} · Rental R${(l.q.rentalCents / 100).toFixed(2)}${depoTxt} · Payable R${(l.q.totalCents / 100).toFixed(2)} · Pay: ${method}${b.message ? ` · Note: ${b.message}` : ''}`;
      bookings.push(await prisma.booking.create({
        data: {
          unitId: l.unit.id, hostId: l.unit.property.hostId, source: 'website', status: 'pending',
          guestName: b.guestName, ref, planId, billingDetails: billing,
          guestEmail, guestPhone, recommendedBy: referredBy,
          // A group's party is counted once (on its first booking); a stay that moves keeps it on each.
          guestCount: (!group || i === 0) ? (Math.min(99, Math.max(0, Math.round(Number(b.guests) || 0))) || null) : null,
          totalCents: l.q.totalCents, guestAccountId,
          termsAcceptedAt: b.acceptedTerms ? new Date() : null,
          checkIn: dateOnly(l.checkIn), checkOut: dateOnly(l.checkOut),
          comments, paymentStatus: 'unpaid',
          depositCents: l.q.depositCents || null, depositStatus: l.q.depositCents ? 'held' : null,
          paymentLines: require('../utils/paymentInvoice').quoteLines(l.q, 0),
        },
      }));
    }
    const lead = bookings[0];
    const proofUrl = `${siteBase(req)}/proof/${lead.id}`;
    let checkout = { mode: 'eft', ref: baseRef, amountCents: totalCents, proofUrl, eft: method === 'EFT' ? await eftFor(legs[0].unit.property.hostId) : null };
    if (method === 'Card') {
      try { checkout = await payments.createCheckout(lead, totalCents, { base: siteBase(req), returnTo: b.appReturn }); }
      catch (e) {
        console.error('[paygate] plan checkout failed for', baseRef, '-', e.message);
        await prisma.booking.updateMany({ where: { planId }, data: { status: 'cancelled' } }).catch(() => {});
        return res.status(502).json({ error: 'payment_unavailable', message: 'Card payments are temporarily unavailable. Please try again a little later.' });
      }
    }
    if (b.guestEmail) {
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        emailInvoice({
          hostId: l.unit.property.hostId, to: b.guestEmail, ref: bookings[i].ref, awaitingPayment: checkout.mode !== 'simulate',
          propertyName: l.unit.property.name, unitName: l.unit.name, checkIn: l.checkIn, checkOut: l.checkOut,
          checkInTime: l.unit.checkInTime || '15:00', checkOutTime: l.unit.checkOutTime || '10:00',
          cancellationPolicy: l.unit.property.cancellationPolicy || DEFAULT_CANCELLATION_POLICY,
          guestName: b.guestName, guestEmail: b.guestEmail, guestPhone: b.guestPhone,
          billing, quote: l.q, method, proofUrl, split: false, owingCents: null, adminFeeCents: 0,
        }).catch((e) => console.error('[invoice email] failed:', e.message));
      }
    }
    res.status(201).json({
      bookingId: lead.id, ref: baseRef, planId, amountCents: totalCents,
      legs: legs.map((l, i) => ({ ref: bookings[i].ref, property: l.unit.property.name, unit: l.unit.name, checkIn: l.checkIn, checkOut: l.checkOut, totalCents: l.q.totalCents })),
      payment: checkout,
    });
  } catch (e) { next(e); }
});

// POST /public/book/:id/pay — confirm a pending booking once paid. In simulate
// mode this succeeds immediately; with a live vendor a validated webhook drives it.
router.post('/book/:id/pay', async (req, res, next) => {
  try {
    const booking = await prisma.booking.findFirst({
      where: { id: req.params.id, unitId: { not: null } },
      include: { unit: { include: { property: true } } },
    });
    if (!booking) return res.status(404).json({ error: 'not_found' });
    if (booking.status === 'confirmed') {
      return res.json({ confirmed: true, alreadyConfirmed: true, property: booking.unit.property.name, unit: booking.unit.name, booking: { id: booking.id, checkIn: iso(booking.checkIn), checkOut: iso(booking.checkOut) } });
    }
    if (booking.status !== 'pending') return res.status(400).json({ error: 'not_pending' });

    const paid = await payments.verifyPayment(booking, req.body);
    if (!paid.ok) return res.status(402).json({ error: 'payment_incomplete', message: paid.message || 'Payment not completed.' });
    if (booking.planId) {
      const r = await payments.confirmPlan(booking.planId, { method: 'card' });
      if (r.outcome !== 'confirmed') return res.status(409).json({ error: 'dates_unavailable', message: 'Part of your plan was taken while paying — please contact us to sort out a refund.' });
      return res.json({ confirmed: true, booking: { id: booking.id, checkIn: iso(booking.checkIn), checkOut: iso(booking.checkOut) }, property: booking.unit.property.name, unit: booking.unit.name });
    }

    // Re-check the calendar right before blocking it — the hold didn't reserve it.
    const avail = await checkAvailability(booking.unitId, iso(booking.checkIn), iso(booking.checkOut), booking.id);
    if (avail.error) return res.status(400).json({ error: avail.error });
    if (!avail.available) {
      return res.status(409).json({ error: 'dates_unavailable', message: 'Those dates were taken while paying — please contact us to sort out a refund.' });
    }

    const confirmed = await prisma.booking.update({
      where: { id: booking.id },
      data: { status: 'confirmed', paid: true, paymentStatus: 'paid' },
    });
    onBookingConfirmed(confirmed.id); // host WhatsApp + "on confirmation" guest messages

    // Smart-lock guest code (RemoteLock / Yale via a unified provider) — stubbed
    // until credentials are set; returns null and never blocks confirmation.
    let accessCode = null;
    try { accessCode = await locks.issueGuestCode(confirmed, booking.unit); } catch (_) {}

    res.json({
      confirmed: true,
      booking: { id: confirmed.id, checkIn: iso(confirmed.checkIn), checkOut: iso(confirmed.checkOut) },
      property: booking.unit.property.name, unit: booking.unit.name,
      accessCode, // null until the smart-lock integration is live
    });
  } catch (e) { next(e); }
});

// The site's own origin as the guest sees it (Paygate return + notify URLs).
// PAYMENT_BASE_URL overrides it — Paygate refuses non-public addresses like localhost.
const siteBase = (req) => (process.env.PAYMENT_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

// GET /public/book/:id/status — after Paygate sends the guest back. The booking
// id (a UUID) is the capability; only what the confirmation screen needs. If a
// payment is still pending, ask Paygate first in case its notify hasn't landed.
router.get('/book/:id/status', async (req, res, next) => {
  try {
    await payments.reconcileBooking(req.params.id);
    const b = await prisma.booking.findUnique({ where: { id: req.params.id }, include: { unit: { include: { property: true } } } });
    if (!b || b.source !== 'website') return res.status(404).json({ error: 'not_found' });
    res.json({
      status: b.status, paymentStatus: b.paymentStatus, ref: b.ref,
      property: b.unit ? b.unit.property.name : null, unit: b.unit ? b.unit.name : null,
      checkIn: iso(b.checkIn), checkOut: iso(b.checkOut),
      amountOwingCents: b.amountOwingCents || 0, guestEmail: b.guestEmail || null,
      legs: b.planId ? (await payments.planLegs(b.planId)).map((l) => ({ ref: l.ref, status: l.status, property: l.unit ? l.unit.property.name : null, unit: l.unit ? l.unit.name : null, checkIn: iso(l.checkIn), checkOut: iso(l.checkOut) })) : null,
    });
  } catch (e) { next(e); }
});

// POST /public/book/:id/proof { filename, data } — a guest's proof of EFT payment,
// from the link on their invoice, so it works without an account. It goes in the
// booking's message thread. The booking id is the capability, as for checkout.
router.post('/book/:id/proof', async (req, res, next) => {
  try {
    const b = await prisma.booking.findUnique({ where: { id: req.params.id }, include: { unit: { include: { property: true } } } });
    if (!b || b.source !== 'website' || !['pending', 'confirmed'].includes(b.status)) return res.status(404).json({ error: 'not_found', message: 'This booking can\'t take a proof of payment. Please message your host.' });
    const r = await addProof(b, req.body || {});
    if (r.error) return res.status(r.status).json({ error: r.error, message: r.message });
    payments.alertHost(b, `📎 Proof of payment received: ${b.unit ? `${b.unit.property.name} · Unit ${b.unit.name}` : 'a booking'}\n👤 ${b.guestName || 'Guest'} · ${b.ref || ''}\nCheck it has reached your account, then confirm the booking.`);
    res.status(201).json({ ok: true });
  } catch (e) { next(e); }
});

// POST /public/book/:id/checkout { kind } — (re)start a Paygate payment: retry
// after a cancelled payment ('booking'), or pay the rest of a 50/50 split ('balance').
router.post('/book/:id/checkout', async (req, res, next) => {
  try {
    if (!payments.isOnline()) return res.status(400).json({ error: 'offline', message: 'Online payment isn’t available right now. Please pay by EFT, or try again a little later.' });
    const b = await prisma.booking.findUnique({ where: { id: req.params.id }, include: { unit: { include: { property: true } } } });
    if (!b || b.source !== 'website') return res.status(404).json({ error: 'not_found' });
    const kind = (req.body || {}).kind === 'balance' ? 'balance' : 'booking';
    let amount;
    if (kind === 'balance') {
      if (b.status !== 'confirmed' || !(b.amountOwingCents > 0)) return res.status(400).json({ error: 'nothing_owing', message: 'There is no balance to pay on this booking.' });
      amount = b.amountOwingCents;
    } else {
      if (b.status !== 'pending') return res.status(400).json({ error: 'not_pending', message: b.status === 'confirmed' ? 'This booking is already paid and confirmed.' : 'This booking can no longer be paid.' });
      if (b.planId) {
        // Make a Plan Stan: the whole plan is paid on its first stay's booking.
        const legs = await payments.planLegs(b.planId);
        if (/-\d+$/.test(b.ref || '') || legs.some((l) => l.status !== 'pending')) return res.status(400).json({ error: 'not_pending', message: 'This plan can no longer be paid here. Please message us.' });
        for (const l of legs) {
          const av = await checkAvailability(l.unitId, iso(l.checkIn), iso(l.checkOut), l.id);
          if (!av.available) return res.status(409).json({ error: 'dates_unavailable', message: 'Sorry — part of this plan has since been booked. Please search again.' });
        }
        amount = legs.reduce((s, l) => s + (l.totalCents || 0), 0);
      } else {
        const avail = await checkAvailability(b.unitId, iso(b.checkIn), iso(b.checkOut), b.id);
        if (!avail.available) return res.status(409).json({ error: 'dates_unavailable', message: 'Sorry — those dates have since been booked. Please choose different dates.' });
        // What's due now: the whole stay, or the first half on a 50/50 split.
        amount = b.paymentStatus === 'partial' && b.amountOwingCents ? (b.totalCents || 0) - b.amountOwingCents : (b.totalCents || 0);
      }
    }
    if (!(amount > 0)) return res.status(400).json({ error: 'no_amount' });
    res.json({ payment: await payments.createCheckout(b, amount, { base: siteBase(req), kind, returnTo: (req.body || {}).appReturn }) });
  } catch (e) { next(e); }
});

// ---- Invoices sent in a conversation: the token in the link is the capability ----

async function loadOffer(token) {
  return prisma.priceOffer.findUnique({ where: { token: String(token) }, include: { booking: { include: { unit: { include: { property: true } } } } } });
}

// GET /public/offers/:token — the invoice page's data. ?check=1 asks Paygate about
// a payment still in flight, for the "confirming your payment" wait.
router.get('/offers/:token', async (req, res, next) => {
  try {
    let o = await loadOffer(req.params.token);
    if (!o || !o.booking.unit) return res.status(404).json({ error: 'not_found' });
    if (req.query.check) { await payments.reconcileBooking(o.bookingId); o = await loadOffer(req.params.token); }
    const b = o.booking, p = b.unit.property;
    res.set('Cache-Control', 'no-store').json({
      stays: staysOf(o).map((s) => ({ propertyName: s.propertyName, unitName: s.unitName, checkIn: s.checkIn, checkOut: s.checkOut, nights: s.nights, dayUse: !!s.dayUse })),
      state: offerState(o, b), kind: o.kind || 'booking', lines: o.lines, totalCents: o.totalCents, depositCents: o.depositCents || 0, expiresAt: o.expiresAt,
      change: require('../utils/offers').changeSummary(o, b),
      ref: b.ref || null, guestName: b.guestName || null, status: b.status,
      property: p.name, unit: b.unit.name, address: p.address || null,
      checkIn: iso(b.checkIn), checkOut: iso(b.checkOut),
      nights: Math.max(0, Math.round((new Date(b.checkOut) - new Date(b.checkIn)) / 864e5)),
      checkInTime: b.unit.checkInTime || '15:00', checkOutTime: b.unit.checkOutTime || '10:00',
      cancellationPolicy: p.cancellationPolicy || DEFAULT_CANCELLATION_POLICY,
      cardAvailable: payments.isOnline() || !process.env.RENDER,
    });
  } catch (e) { next(e); }
});

// POST /public/offers/:token/pay { method:'card'|'eft', acceptedTerms } — pay the
// invoice's total. Card goes to Paygate; EFT shows the bank details and waits for
// the host to confirm, like an EFT booking from the normal checkout.
router.post('/offers/:token/pay', async (req, res, next) => {
  try {
    const o = await loadOffer(req.params.token);
    if (!o || !o.booking.unit) return res.status(404).json({ error: 'not_found' });
    const b = o.booking, state = offerState(o, b);
    if (state !== 'open') return res.status(409).json({ error: `offer_${state}`, state, message: 'This invoice can no longer be paid. Please message your host.' });
    if (!(req.body || {}).acceptedTerms) return res.status(400).json({ error: 'terms_required', message: 'Please accept the cancellation policy and the Terms & Conditions.' });
    const isChange = o.kind === 'change';
    const newDates = isChange ? o.lines.find((l) => l.kind === 'change') : null;
    const stays = isChange
      ? (newDates ? [{ unitId: b.unitId, checkIn: newDates.checkIn, checkOut: newDates.checkOut }] : [])
      : (staysOf(o).length ? staysOf(o) : [{ unitId: b.unitId, checkIn: iso(b.checkIn), checkOut: iso(b.checkOut) }]);
    if (await firstClash(stays, b.id)) return res.status(409).json({ error: 'dates_unavailable', message: 'Sorry, those dates have since been booked, so no payment was taken. Please message your host.' });
    if (!isChange) await prisma.booking.update({ where: { id: b.id }, data: { termsAcceptedAt: new Date() } });

    if ((req.body || {}).method === 'eft') {
      const proofUrl = `${siteBase(req)}/proof/${b.id}`;
      // The booking stands as it is; the host marks the change paid when the money arrives.
      if (isChange) return res.json({ mode: 'eft', ref: b.ref || null, proofUrl, eft: await eftFor(b.unit.property.hostId) });
      // Now a real hold on the board, waiting for the host to confirm the money.
      const share = splitOf(o).primaryCents;
      const held = await prisma.booking.update({
        where: { id: b.id },
        data: { status: 'pending', totalCents: share, quotedCents: share, ...(b.status === 'enquiry' ? { comments: `${b.comments || ''} · Pay: EFT` } : {}) },
      });
      await saveExtraStays(o, held, 'pending');
      return res.json({ mode: 'eft', ref: b.ref || null, proofUrl, eft: await eftFor(b.unit.property.hostId) });
    }
    if (!payments.isOnline()) {
      if (process.env.RENDER) return res.status(400).json({ error: 'offline', message: 'Card payment isn\'t available right now. Please pay by EFT.' });
      await payments.completeSimulatedOffer(o, b);
      return res.json({ mode: 'simulate' });
    }
    res.json(await payments.createCheckout(b, o.totalCents, { base: siteBase(req), offerId: o.id, kind: isChange ? 'change' : 'booking' }));
  } catch (e) { next(e); }
});

// ---- Public forms (guest damage reports + cleaner checkout reports) ----

// GET /public/forms/units — properties + units (with bed/bath) for the cleaner picker.
router.get('/forms/units', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.json({ properties: [], cleaners: [] });
    const [properties, providers, host] = await Promise.all([
      prisma.property.findMany({
        where: { hostId, kind: 'stay' }, orderBy: { sortOrder: 'asc' },
        select: { id: true, name: true, cleanRateCents: true, units: { select: { id: true, name: true, bedrooms: true, bathrooms: true }, orderBy: { createdAt: 'asc' } } },
      }),
      prisma.serviceProvider.findMany({ where: { hostId, role: 'Cleaner' }, orderBy: { name: 'asc' }, select: { name: true } }),
      prisma.host.findUnique({ where: { id: hostId }, select: { cleaners: true } }),
    ]);
    const cleaners = providers.length ? providers.map((p) => p.name) : (Array.isArray(host?.cleaners) ? host.cleaners : []);
    res.json({ properties, cleaners });
  } catch (e) { next(e); }
});

// GET /public/forms/open-issues?unitId=&propertyId= — unresolved damage reports a
// contractor can mark their repair against. Scoped and read-only.
router.get('/forms/open-issues', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.json({ issues: [] });
    const where = { hostId, type: 'damage', status: { notIn: ['resolved', 'incomplete'] } };
    if (req.query.unitId) where.unitId = String(req.query.unitId);
    else if (req.query.propertyId) where.propertyId = String(req.query.propertyId);
    const subs = await prisma.formSubmission.findMany({
      where, orderBy: { createdAt: 'desc' }, take: 30,
      include: { property: { select: { name: true } }, unit: { select: { name: true } } },
    });
    const issues = subs.map((s) => {
      const list = s.answers && Array.isArray(s.answers.issues) ? s.answers.issues : [];
      const desc = list.filter((i) => !(i && i.resolvedAt)).map((i) => (i && i.description ? String(i.description) : '')).filter(Boolean).join('; ');
      return {
        id: s.id, date: s.createdAt,
        where: `${s.property ? s.property.name : ''}${s.unit ? ' · ' + s.unit.name : ''}`.trim(),
        summary: desc || '(no description)',
      };
    });
    // Water or power outages at the unit (shown on the cleaner's form).
    const outages = req.query.unitId ? ((await require('../utils/outages').forUnits([String(req.query.unitId)]).catch(() => ({})))[String(req.query.unitId)] || []) : [];
    res.json({ issues, outages });
  } catch (e) { next(e); }
});

// POST /public/forms/analyze-invoice — read invoice photo(s) and return the
// itemised receipt(s), WITHOUT storing anything. Lets the cleaner see a running
// summary + what she's owed as she uploads. Lightly rate-limited per IP because
// it's public and triggers an AI call. Silent no-op if the AI key isn't set.
const _invRate = new Map(); // ip -> { count, resetAt }
function invoiceRateOk(ip) {
  const now = Date.now(), WINDOW = 15 * 60 * 1000, MAX = 60;
  const e = _invRate.get(ip);
  if (!e || now > e.resetAt) { _invRate.set(ip, { count: 1, resetAt: now + WINDOW }); return true; }
  if (e.count >= MAX) return false;
  e.count++; return true;
}
router.post('/forms/analyze-invoice', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ ok: false, reason: 'not_available' });
    const ip = (req.headers['x-forwarded-for'] || req.ip || 'unknown').toString().split(',')[0].trim();
    if (!invoiceRateOk(ip)) return res.status(429).json({ ok: false, reason: 'rate_limited' });
    const images = Array.isArray(req.body && req.body.images) ? req.body.images.slice(0, 4) : [];
    if (!images.length) return res.json({ ok: false, reason: 'no_images' });
    const { analyzeInvoiceImages } = require('../utils/purchaseAnalyzer');
    const out = await analyzeInvoiceImages(images);
    res.json(out);
  } catch (e) { next(e); }
});

// GET /public/forms/clean-for-unit/:unitId — the clean form that applies to this
// unit (by the form's unitIds), plus the unit's bedroom/bathroom counts so the
// page can repeat per-room questions.
router.get('/forms/clean-for-unit/:unitId', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const unit = await prisma.unit.findFirst({
      where: { id: req.params.unitId, property: { hostId } },
      select: { id: true, name: true, bedrooms: true, bathrooms: true, capacity: true },
    });
    if (!unit) return res.status(404).json({ error: 'not_found' });
    const cleans = await prisma.formTemplate.findMany({ where: { hostId, type: 'clean', active: true } });
    let tpl = cleans.find((t) => Array.isArray(t.unitIds) && t.unitIds.includes(unit.id)) || cleans[0];
    if (!tpl) { const { defaultTemplate } = require('../utils/formDefaults'); tpl = { ...defaultTemplate('clean'), id: null, name: 'Checkout clean' }; }
    res.json({
      template: { id: tpl.id, name: tpl.name, title: tpl.title, description: tpl.description, fields: tpl.fields },
      unit,
    });
  } catch (e) { next(e); }
});

// GET /public/forms/:type — the active form definition + properties/units picker.
router.get('/forms/:type', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const type = req.params.type;
    const { defaultTemplate, TYPES } = require('../utils/formDefaults');
    // Not a form type (e.g. "clean-exists", registered further down) → let the
    // later, more specific route handle it instead of answering not_found.
    if (!TYPES.includes(type)) return next();
    let template = await prisma.formTemplate.findFirst({ where: { hostId, type, active: true } });
    if (!template) template = { ...defaultTemplate(type), id: null };
    const properties = await prisma.property.findMany({
      where: { hostId, kind: 'stay' }, orderBy: { sortOrder: 'asc' },
      select: { id: true, name: true, units: { select: { id: true, name: true }, orderBy: { createdAt: 'asc' } } },
    });
    res.json({
      template: { id: template.id, type: template.type, title: template.title, description: template.description, fields: template.fields },
      properties,
    });
  } catch (e) { next(e); }
});

// POST /public/forms — create a submission (answers only). Photos are uploaded
// one at a time afterwards, so no single request is huge.
router.post('/forms', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const b = req.body || {};
    const { TYPES } = require('../utils/formDefaults');
    if (!TYPES.includes(b.type)) return res.status(400).json({ error: 'invalid_type' });

    let propertyId = null, unitId = null;
    if (b.unitId) {
      const unit = await prisma.unit.findFirst({ where: { id: b.unitId, property: { hostId } }, select: { id: true, propertyId: true } });
      if (unit) { unitId = unit.id; propertyId = unit.propertyId; }
    } else if (b.propertyId) {
      const p = await prisma.property.findFirst({ where: { id: b.propertyId, hostId }, select: { id: true } });
      if (p) propertyId = p.id;
    }

    // A repair report may say which damage report(s) it resolves (the tie-up).
    // With multiple units, resolveIds carries one per unit; resolvesSubmissionId is
    // the primary link the admin shows.
    let resolvesSubmissionId = null, resolveIds = [];
    if (b.type === 'repair') {
      const want = [].concat(Array.isArray(b.resolveIds) ? b.resolveIds : [], b.resolvesSubmissionId ? [b.resolvesSubmissionId] : []).filter(Boolean);
      if (want.length) {
        const valid = await prisma.formSubmission.findMany({ where: { id: { in: want }, hostId, type: 'damage' }, select: { id: true } });
        resolveIds = valid.map((v) => v.id);
        resolvesSubmissionId = resolveIds[0] || null;
      }
    }

    const submission = await prisma.formSubmission.create({
      data: {
        hostId, type: b.type, templateId: b.templateId || null,
        propertyId, unitId,
        submitterName: b.submitterName || null, submitterContact: b.submitterContact || null,
        answers: b.answers && typeof b.answers === 'object' ? b.answers : {},
        resolvesSubmissionId,
        // Clean reports start "incomplete" and are only promoted to "new" once the
        // finalize step confirms the required room photos actually uploaded.
        status: b.type === 'clean' ? 'incomplete' : 'new',
      },
    });
    // A guest's damage report: find the booking it's about (reference, else unit + date,
    // else the guest's name), so Simon sees it with that stay's clean.
    if (b.type === 'damage') await require('../utils/guestReports').linkDamageReport(submission);
    // A damage report: Simon works out who should fix it and asks the host (utils/repairs).
    if (b.type === 'damage') setImmediate(() => require('../utils/repairs').detect(submission.id).catch((e) => console.error('[repairs] detect failed', e.message)));
    // A repair report sent from a repair job's link: that job is done.
    if (b.type === 'repair' && b.fixToken) await require('../utils/repairs').completed(b.fixToken, submission.id).catch((e) => console.error('[repairs] completion not recorded', e.message));
    // Linking a repair to damage report(s) marks them resolved.
    if (resolveIds.length) {
      await prisma.formSubmission.updateMany({ where: { id: { in: resolveIds }, hostId }, data: { status: 'resolved' } }).catch(() => {});
    }
    res.status(201).json({ ok: true, id: submission.id });
  } catch (e) { next(e); }
});

// POST /public/forms/:id/finalize — promote a clean submission to "new" only if
// every REQUIRED photo field actually has a photo. Otherwise 400 with what's
// missing, so a cleaner whose uploads failed can't accidentally submit blank.
router.post('/forms/:id/finalize', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const sub = await prisma.formSubmission.findFirst({
      where: { id: req.params.id, hostId },
      include: { photos: { select: { fieldId: true } } },
    });
    if (!sub) return res.status(404).json({ error: 'not_found' });
    const tpl = sub.templateId ? await prisma.formTemplate.findFirst({ where: { id: sub.templateId, hostId } }) : null;
    // Photos in an on-demand section (Damaged items) are optional — a clean with no
    // damage must still go through — so only fixed sections' required photos count.
    const reqPhotoFields = [];
    let inOnDemand = false;
    (tpl && Array.isArray(tpl.fields) ? tpl.fields : []).forEach((f) => {
      if (!f) return;
      if (f.type === 'section') { inOnDemand = f.repeat === 'ondemand'; return; }
      if (f.type === 'photos' && f.required && !inOnDemand) {
        // Shown only after a Yes (e.g. "Has the guest left any luggage?"): needed only then.
        if (Array.isArray(f.showIf) && f.showIf.length && !f.showIf.some((id) => (sub.answers || {})[id] === true)) return;
        reqPhotoFields.push(f);
      }
    });
    const have = sub.photos.map((p) => p.fieldId || '');
    const hasFor = (baseId) => have.some((fid) => fid === baseId || fid.startsWith(baseId + '__'));
    const missing = reqPhotoFields.filter((f) => !hasFor(f.id)).map((f) => f.label);
    // Photos the phone couldn't send, and why: kept on the report (and logged), so a
    // cleaner who "can't upload" can be helped without guessing.
    const uploadErrors = Array.isArray((req.body || {}).uploadErrors) ? req.body.uploadErrors.slice(0, 40).map((e) => ({
      field: String((e && e.field) || '').slice(0, 120), name: String((e && e.name) || '').slice(0, 120),
      size: Number(e && e.size) || 0, type: String((e && e.type) || '').slice(0, 60), why: String((e && e.why) || '').slice(0, 200),
    })) : [];
    if (uploadErrors.length) {
      console.error('[clean] photo uploads failed', sub.id, sub.submitterName || '', JSON.stringify(uploadErrors));
      const prev = Array.isArray(sub.answers && sub.answers._uploadErrors) ? sub.answers._uploadErrors : [];
      await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: { ...(sub.answers || {}), _uploadErrors: [...prev, { at: new Date().toISOString(), photos: uploadErrors }].slice(-10) } } }).catch(() => {});
      sub.answers = { ...(sub.answers || {}), _uploadErrors: [...prev, { at: new Date().toISOString(), photos: uploadErrors }].slice(-10) };
    }
    if (missing.length) {
      console.error('[clean] report held back: required photos missing', sub.id, sub.submitterName || '', missing.join(', '));
      return res.status(400).json({ error: 'photos_required', message: 'Please add the required photos.', missing });
    }
    if (sub.status === 'incomplete') await prisma.formSubmission.update({ where: { id: sub.id }, data: { status: 'new' } });
    // Opened from the cleaner's link: bring in the photos sent in the helper chat
    // and how they found the unit on arrival.
    const jobKey = sub.answers && sub.answers._job;
    if (jobKey) {
      try {
        // Photos taken on arrival join the report; the live copies of report photos
        // (uploaded as she went, for the live view) go, as the report has its own.
        await prisma.photo.updateMany({ where: { cleanJobKey: jobKey, formSubmissionId: null, OR: [{ fieldId: 'arrival_photos' }, { fieldId: { startsWith: 'fu_' } }] }, data: { formSubmissionId: sub.id } });
        await prisma.photo.deleteMany({ where: { cleanJobKey: jobKey, formSubmissionId: null } });
        const arr = await prisma.cleanArrival.findUnique({ where: { jobKey }, select: { condition: true, guests: true, arrivedAt: true, followups: true } });
        await prisma.cleanArrival.updateMany({ where: { jobKey }, data: { submissionId: sub.id } });
        if (arr) {
          const fus = Array.isArray(arr.followups) ? arr.followups : [];
          await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: { ...sub.answers,
            _arrival: { condition: arr.condition || null, guests: arr.guests || null, arrivedAt: arr.arrivedAt || null },
            ...(fus.length ? { _followups: fus.map((f) => ({
              fieldId: f.fieldId, kind: f.kind || 'question',
              question: f.kind === 'help' ? `🔧 Suggested fix (${f.item}): ${f.textEn}` : f.kind === 'issue' ? `🛠️ Logged for repair: ${f.summary}` : (f.questionEn || f.question),
              answer: f.answerEn || f.answer || null, original: f.answer && f.answerEn && f.answer !== f.answerEn && f.kind !== 'issue' ? f.answer : null,
            })) } : {}),
          } } });
        }
      } catch (e) { console.error('[clean] arrival details not attached', sub.id, e.message); }
    }
    res.json({ ok: true });

    // Something missing from the unit: WhatsApp the host straight away (once per
    // answer: a report added to later only alerts again if what's missing changed).
    (async () => {
      const cur = await prisma.formSubmission.findUnique({ where: { id: sub.id }, select: { answers: true, submitterName: true, unitId: true } });
      const a = (cur && cur.answers) || {};
      const what = typeof a.miss_what === 'string' ? a.miss_what.trim() : '';
      if (a.miss_any !== true || !what || a._missingAlerted === what) return;
      const unit = cur.unitId ? await prisma.unit.findUnique({ where: { id: cur.unitId }, select: { name: true, property: { select: { name: true } } } }) : null;
      const place = unit ? [unit.property && unit.property.name, unit.name].filter(Boolean).filter((x, i, l) => l.indexOf(x) === i).join(' · ') : 'a unit';
      await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: { ...a, _missingAlerted: what } } });
      // The stay that just checked out (the clean's job link says which), for the deposit claim.
      const bid = typeof a._job === 'string' && a._job.startsWith('co-') ? a._job.slice(3) : null;
      const bk = bid ? await prisma.booking.findUnique({ where: { id: bid }, select: { guestName: true, ref: true, depositCents: true, status: true, depositStatus: true } }) : null;
      const claim = !bk ? 'Check with the guest. To claim it from their deposit, open their booking → Deposit statement: it\'s listed there to add.'
        : (bk.depositCents || 0) > 0
          ? `Guest: ${bk.guestName || 'the guest'}${bk.ref ? ` (${bk.ref})` : ''}, deposit R${(bk.depositCents / 100).toFixed(0)}${require('../utils/statements').heldBySimonStays(bk) ? ' held by SimonStays' : ''}. To claim it, open the booking → Deposit statement: it's listed there to add, with a price.`
          : `Guest: ${bk.guestName || 'the guest'}${bk.ref ? ` (${bk.ref})` : ''}. No deposit on this booking: check with the guest, or open the booking → Deposit statement to bill them.`;
      await require('../utils/payments').alertHost({ hostId },
        `🔎 Missing at ${place}\n${cur.submitterName || 'The cleaner'} says at the clean${a.date ? ` on ${a.date}` : ''}: ${what}\n${claim}`);
    })().catch((e) => console.error('[clean] missing-items alert failed', sub.id, e.message));

    // Damages, issues or a dirty unit in the report: Simon works out who should fix
    // each and asks the host (utils/repairs). After responding.
    require('../utils/repairs').detect(sub.id).catch((e) => console.error('[repairs] detect failed', sub.id, e.message));

    // Filled in another language: what the cleaner typed is turned into English
    // for the host (originals kept), after responding.
    if (sub.answers && sub.answers._lang && sub.answers._lang !== 'en') {
      require('../utils/translate').reportToEnglish(sub.id).catch((e) => console.error('[translate] report failed', sub.id, e.message));
    }

    // Fire-and-forget: if this clean has a purchase receipt photo, read it with
    // the AI receipt analyzer (after responding, so the cleaner isn't kept waiting).
    try {
      const { analyzePurchase, hasPurchasePhotos } = require('../utils/purchaseAnalyzer');
      if (hasPurchasePhotos(sub.photos)) analyzePurchase(sub.id).catch(() => {});
    } catch (e) { /* analyzer optional */ }
  } catch (e) { next(e); }
});

// POST /public/forms/:id/photos — attach one photo (base64) to a submission.
router.post('/forms/:id/photos', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId }, select: { id: true } });
    if (!sub) return res.status(404).json({ error: 'not_found' });
    const img = decodeFormPhoto(req.body);
    if (!img) return res.status(400).json({ error: 'no_image' });
    // The same picture on the same question is only kept once (re-picked on the
    // phone, or re-sent on a retry). The first copy stays; the upload still succeeds.
    const contentHash = require('crypto').createHash('sha256').update(img.buffer).digest('hex');
    const fieldId = req.body.fieldId || null;
    const existing = await prisma.photo.findFirst({ where: { formSubmissionId: sub.id, fieldId, contentHash }, select: { id: true } });
    if (existing) return res.json({ id: existing.id, duplicate: true });
    // Transcode HEIC/HEIF (iPhone) to JPEG so it renders in every browser.
    const { toRenderable } = require('../utils/imagePrep');
    const out = await toRenderable(img.buffer, img.contentType);
    // …and nor is a copy that only LOOKS the same (re-picked, re-saved, restored
    // from the on-phone draft, or the same view shot twice).
    const pf = require('../utils/photoFingerprint');
    const fingerprint = await pf.fingerprint(out.buffer);
    const lookalike = fingerprint && pf.matchIn(fingerprint, await prisma.photo.findMany({ where: { formSubmissionId: sub.id, fieldId, fingerprint: { not: null } }, select: { id: true, fingerprint: true } }));
    if (lookalike) return res.json({ id: lookalike, duplicate: true });
    const photo = await prisma.photo.create({
      data: { formSubmissionId: sub.id, fieldId, data: out.buffer, contentHash, fingerprint, contentType: out.contentType, filename: req.body.filename || null },
      select: { id: true },
    });
    res.status(201).json({ id: photo.id });
  } catch (e) { next(e); }
});

// Recognise real image bytes by their magic number, so we never store a
// corrupt blob (e.g. an empty "data:," canvas result that decodes to 3 bytes).
// GET /public/forms/clean-exists — has this cleaner already submitted a checkout
// clean for this unit on this checkout day? Used to stop duplicate forms: the
// cleaner is offered to update the saved form instead of creating a new one.
router.get('/forms/clean-exists', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.json({ exists: false });
    const unitId = String(req.query.unitId || '');
    const checkoutDay = String(req.query.checkoutDay || '');
    const cleaner = String(req.query.cleaner || '').trim();
    if (!unitId || !checkoutDay || !cleaner) return res.json({ exists: false });
    const existing = await prisma.formSubmission.findFirst({
      where: {
        hostId, type: 'clean', unitId,
        status: { not: 'incomplete' },
        submitterName: { equals: cleaner, mode: 'insensitive' },
        answers: { path: ['date'], equals: checkoutDay },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, submitterName: true, createdAt: true },
    });
    if (!existing) return res.json({ exists: false });
    res.json({ exists: true, id: existing.id, submitterName: existing.submitterName, createdAt: existing.createdAt });
  } catch (e) { next(e); }
});

// PUT /public/forms/:id — update an existing clean's answers (used when a cleaner
// chooses to add to the saved form rather than create a duplicate). Existing
// answers are kept; only non-empty incoming values overwrite. New photos are
// appended via the normal /photos route; status returns to "new" so the host
// sees the update.
router.put('/forms/:id', async (req, res, next) => {
  try {
    const hostId = await formHostId(req);
    if (!hostId) return res.status(404).json({ error: 'not_available' });
    const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId, type: 'clean' }, select: { id: true, answers: true } });
    if (!sub) return res.status(404).json({ error: 'not_found' });
    const incoming = (req.body && typeof req.body.answers === 'object' && req.body.answers) || {};
    const merged = Object.assign({}, sub.answers || {});
    for (const k of Object.keys(incoming)) {
      const v = incoming[k];
      const empty = v == null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
      if (!empty) merged[k] = v;
    }
    await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: merged, status: 'new' } });
    res.json({ ok: true, id: sub.id });
  } catch (e) { next(e); }
});

function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'image/heic'; // heic/heif family
  return null;
}

router.decodeFormPhoto = (body) => decodeFormPhoto(body);
function decodeFormPhoto(body) {
  let { dataBase64, contentType } = body || {};
  if (!dataBase64) return null;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataBase64);
  if (m) { contentType = contentType || m[1]; dataBase64 = m[2]; }
  const buffer = Buffer.from(dataBase64, 'base64');
  // Reject anything that isn't a genuine image — this is what stopped the old
  // 3-byte "data:," uploads that rendered as broken thumbnails.
  const sniffed = sniffImage(buffer);
  if (!sniffed || buffer.length < 100) return null;
  return { buffer, contentType: sniffed || contentType || 'image/jpeg' };
}

module.exports = router;

// Shared with the Simon search agent (utils/simonSearch.js).
module.exports.helpers = { shopQuote, fromNightlyCents, hostInfo, unitInclude };
