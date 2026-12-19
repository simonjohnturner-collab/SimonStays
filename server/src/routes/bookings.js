const express = require('express');
const prisma = require('../lib/prisma');
const { Prisma } = require('@prisma/client');
const { authHost, requireOwnedUnit } = require('../middleware/auth');
const { checkAvailability, syncUnit } = require('../utils/sync');
const { dateOnly } = require('../utils/ical');
const { quote } = require('../utils/pricing');
const { onBookingConfirmed } = require('../utils/bookingConfirmed');
const { confirmByHost } = require('../utils/payments');
const messaging = require('../utils/messaging');

const LIVE_STATUSES = ['confirmed', 'pending'];
// A booking added or changed may leave a floating booking's pool with one unit: allocate it (utils/floatingAllocate).
const floatCheck = () => setImmediate(() => require('../utils/floatingAllocate').run());
const CANCELLED_TEXT = 'Your booking at [Property] has been cancelled. If you have any questions, please message us on SimonStays or email support@simonstays.co.za.';
const logTellFailure = (id) => (e) => console.error('[bookings] guest notice failed', id, e.message);

const router = express.Router();
router.use(authHost);

// GET /units/:unitId/availability?checkIn=&checkOut=  (live: syncs channels first)
router.get('/units/:unitId/availability', requireOwnedUnit, async (req, res) => {
  const { checkIn, checkOut } = req.query;
  if (!checkIn || !checkOut) return res.status(400).json({ error: 'checkIn_and_checkOut_required' });
  try { await syncUnit(req.unit.id); } catch (e) { /* best-effort live refresh */ }
  const result = await checkAvailability(req.unit.id, checkIn, checkOut, null);
  res.json(result);
});

// POST /units/:unitId/bookings — create a manual booking.
// A unit-less floating booking is created via POST /bookings/floating below.
router.post('/units/:unitId/bookings', requireOwnedUnit, async (req, res) => {
  const b = req.body || {};
  if (!b.checkIn || !b.checkOut) return res.status(400).json({ error: 'dates_required' });

  if (!b.override) {
    const avail = await checkAvailability(req.unit.id, b.checkIn, b.checkOut, null);
    if (avail.error) return res.status(400).json({ error: avail.error });
    if (!avail.available) return res.status(409).json({ error: 'dates_unavailable', conflicts: avail.conflicts });
  }

  const booking = await prisma.booking.create({
    data: {
      unitId: req.unit.id, hostId: req.hostId, source: 'manual', status: 'confirmed',
      guestName: b.guestName || null, recommendedBy: b.recommendedBy || null,
      ...(await guestContactFields(b)),
      checkIn: dateOnly(b.checkIn), checkOut: dateOnly(b.checkOut),
      cleaner: b.cleaner || null, comments: b.comments || null, checkoutNotes: b.checkoutNotes || null,
      leavingEarly: !!b.leavingEarly,
      earlyCheckIn: !!b.earlyCheckIn, lateCheckOut: !!b.lateCheckOut,
      extraMattress: !!b.extraMattress, hairDryer: !!b.hairDryer,
      ...paymentFields(b),
      cleans: { create: normalizeCleans(b.cleans) },
    },
    include: { cleans: true },
  });
  onBookingConfirmed(booking.id);
  res.status(201).json({ booking });
  floatCheck();
});

// POST /bookings/floating — a booking not tied to a unit (shows yellow; blocks nothing).
router.post('/bookings/floating', async (req, res) => {
  const b = req.body || {};
  if (!b.checkIn || !b.checkOut) return res.status(400).json({ error: 'dates_required' });
  const booking = await prisma.booking.create({
    data: {
      unitId: null, hostId: req.hostId, source: 'manual', status: 'floating',
      guestName: b.guestName || null, recommendedBy: b.recommendedBy || null,
      ...(await guestContactFields(b)),
      checkIn: dateOnly(b.checkIn), checkOut: dateOnly(b.checkOut),
      cleaner: b.cleaner || null, comments: b.comments || null, checkoutNotes: b.checkoutNotes || null,
      leavingEarly: !!b.leavingEarly,
      earlyCheckIn: !!b.earlyCheckIn, lateCheckOut: !!b.lateCheckOut,
      extraMattress: !!b.extraMattress, hairDryer: !!b.hairDryer,
      pricingGroupId: await validGroup(req.hostId, b.pricingGroupId),
      ...paymentFields(b),
      cleans: { create: normalizeCleans(b.cleans) },
    },
    include: { cleans: true },
  });
  res.status(201).json({ booking });
  floatCheck();
});

// Guest email/phone typed on a manual booking. The email links the booking to
// the guest's shopfront account (if they have one) so they can read messages.
async function guestContactFields(b) {
  const out = {};
  if ('guestPhone' in b) out.guestPhone = String(b.guestPhone || '').trim() || null;
  // Expected arrival ("HH:MM") and party size: they time and fill the security guard's WhatsApp.
  if ('arrivalTime' in b) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(b.arrivalTime || '').trim()); out.arrivalTime = m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null; }
  if ('guestCount' in b) out.guestCount = Math.min(99, Math.max(0, Math.round(Number(b.guestCount) || 0))) || null;
  if ('guestEmail' in b) {
    out.guestEmail = String(b.guestEmail || '').trim().toLowerCase() || null;
    const acct = out.guestEmail ? await prisma.guestAccount.findUnique({ where: { email: out.guestEmail }, select: { id: true } }) : null;
    out.guestAccountId = acct ? acct.id : null;
  }
  return out;
}

// Return groupId if it belongs to the host, else null.
async function validGroup(hostId, groupId) {
  if (!groupId) return null;
  const g = await prisma.pricingGroup.findUnique({ where: { id: groupId } });
  return g && g.hostId === hostId ? groupId : null;
}

// GET /bookings/floating?from=&to= — the host's floating (unallocated) bookings.
router.get('/bookings/floating', async (req, res) => {
  const { from, to } = req.query;
  const where = { hostId: req.hostId, status: 'floating' };
  if (from) where.checkOut = { gte: new Date(from) };
  if (to) where.checkIn = { lte: new Date(to) };
  const bookings = await prisma.booking.findMany({ where, orderBy: { checkIn: 'asc' }, include: { cleans: true } });
  res.json({ bookings });
});

// GET /bookings/search?q= — find the host's bookings by guest name or Airbnb
// confirmation code (also comments), so the board can jump straight to one.
router.get('/bookings/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json({ results: [] });
  const bookings = await prisma.booking.findMany({
    where: {
      status: { notIn: ['cancelled', 'enquiry'] },
      OR: [
        { guestName: { contains: q, mode: 'insensitive' } },
        { resCode: { contains: q, mode: 'insensitive' } },
        { comments: { contains: q, mode: 'insensitive' } },
      ],
      // owned either directly (manual/floating) or via the unit's property
      AND: [{ OR: [{ hostId: req.hostId }, { unit: { property: { hostId: req.hostId } } }] }],
    },
    include: { unit: { include: { property: true } } },
    orderBy: { checkIn: 'asc' },
    take: 25,
  });
  const results = bookings.map((b) => ({
    id: b.id, unitId: b.unitId, status: b.status,
    guestName: b.guestName, resCode: b.resCode,
    checkIn: b.checkIn, checkOut: b.checkOut,
    unitName: b.unit ? b.unit.name : null,
    propertyName: b.unit ? b.unit.property.name : null,
  }));
  res.json({ results });
});

// Payment fields. Three amounts drive it:
//   quotedCents      — what the guest was actually quoted (source of truth for owed)
//   amountPaidCents  — what they've paid so far
//   amountOwingCents — outstanding, DERIVED here as quoted − paid (kept for board/invoice)
// paymentStatus ('paid'|'partial'|'unpaid') drives `paid` (fully paid only).
function paymentFields(b) {
  const out = {};
  const toCents = (v) => (v === '' || v == null ? null : Math.round(Number(v)));
  if ('paymentStatus' in b) {
    out.paymentStatus = ['paid', 'partial', 'unpaid'].includes(b.paymentStatus) ? b.paymentStatus : 'unpaid';
    out.paid = out.paymentStatus === 'paid';
  } else if ('paid' in b) {
    out.paid = !!b.paid; out.paymentStatus = b.paid ? 'paid' : 'unpaid';
  }
  if ('quotedCents' in b) out.quotedCents = toCents(b.quotedCents);
  if ('amountPaidCents' in b) out.amountPaidCents = toCents(b.amountPaidCents);

  const status = out.paymentStatus;
  const quoted = 'quotedCents' in b ? toCents(b.quotedCents) : undefined;
  const paidAmt = 'amountPaidCents' in b ? toCents(b.amountPaidCents) : undefined;
  if (status === 'paid') {
    out.amountOwingCents = 0;
    if (quoted != null) out.amountPaidCents = quoted; // fully paid = the quoted amount
  } else if (status === 'unpaid') {
    if (quoted != null) out.amountOwingCents = quoted; // whole quote outstanding
    else if ('amountOwingCents' in b) out.amountOwingCents = toCents(b.amountOwingCents);
    if ('amountPaidCents' in b || quoted != null) out.amountPaidCents = 0;
  } else if (status === 'partial') {
    if (quoted != null && paidAmt != null) out.amountOwingCents = Math.max(0, quoted - paidAmt);
    else if ('amountOwingCents' in b) out.amountOwingCents = toCents(b.amountOwingCents);
  } else if ('amountOwingCents' in b) {
    out.amountOwingCents = toCents(b.amountOwingCents);
  }
  return out;
}

// Normalize insta-clean rows from the client into Prisma create-inputs.
function normalizeCleans(cleans) {
  if (!Array.isArray(cleans)) return [];
  return cleans
    .filter((c) => c && (c.date || c.cleaner || c.paymentMethod))
    .map((c) => ({
      date: c.date ? dateOnly(c.date) : null,
      paymentMethod: c.paymentMethod === 'direct' ? 'direct' : 'prepaid',
      cleaner: c.cleaner || null,
    }));
}

// POST /bookings/:id/guestbook-link — the host is sure the guest who filled in
// the guestbook (unverified: their phone didn't match) is the real guest: link
// the booking to their account so it shows in their trips.
router.post('/bookings/:id/guestbook-link', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  if (!booking.guestbookAccountId) return res.status(400).json({ error: 'no_guestbook', message: 'Nobody has filled in the guestbook for this booking yet.' });
  const updated = await prisma.booking.update({ where: { id: booking.id }, data: { guestAccountId: booking.guestbookAccountId, guestbookVerified: true } });
  res.json({ booking: updated });
});

// POST /bookings/:id/extras-paid — the host has received the guestbook extras
// (an EFT, or paid through Airbnb). Card payments are marked by Paygate.
router.post('/bookings/:id/extras-paid', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  if (!(booking.extrasCents > 0)) return res.status(400).json({ error: 'no_extras', message: 'There are no guestbook extras to pay on this booking.' });
  const updated = await prisma.booking.update({ where: { id: booking.id }, data: { extrasPaidAt: booking.extrasPaidAt ? null : new Date() } });
  res.json({ booking: updated });
});

// PATCH /bookings/:id — edit any field the host owns (guest, paid, cleaner, dates, status…).
router.patch('/bookings/:id', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  const b = req.body || {};
  const data = {};
  ['guestName', 'cleaner', 'comments', 'accessCode', 'recommendedBy', 'checkoutNotes'].forEach((k) => { if (k in b) data[k] = b[k]; });
  ['leavingEarly', 'earlyCheckIn', 'lateCheckOut', 'extraMattress', 'hairDryer']
    .forEach((k) => { if (k in b) data[k] = !!b[k]; });
  // The host has added the guest's requested cleans (or dismissed them).
  if ('requestedCleans' in b && b.requestedCleans === null) data.requestedCleans = Prisma.DbNull;
  Object.assign(data, paymentFields(b));
  Object.assign(data, await guestContactFields(b));
  if ('status' in b) data.status = b.status;
  if ('checkIn' in b) data.checkIn = dateOnly(b.checkIn);
  if ('checkOut' in b) data.checkOut = dateOnly(b.checkOut);
  // Stretched past its one stored night, a day-use booking becomes an ordinary stay.
  if (booking.dayUse && Math.round(((data.checkOut || booking.checkOut) - (data.checkIn || booking.checkIn)) / 864e5) !== 1) data.dayUse = false;
  if ('cleans' in b) data.cleans = { deleteMany: {}, create: normalizeCleans(b.cleans) };
  // Moved to another day or unit: the guard there hasn't been told yet.
  if ((data.checkIn && data.checkIn.getTime() !== booking.checkIn.getTime()) || ('unitId' in b && b.unitId !== booking.unitId)) { data.securityNotifiedAt = null; data.securityNoticeStatus = null; }
  if ('pricingGroupId' in b) data.pricingGroupId = await validGroup(req.hostId, b.pricingGroupId);
  // Allocate a floating booking to a unit (or unassign it back to floating).
  if ('unitId' in b) {
    if (b.unitId) {
      const unit = await prisma.unit.findUnique({ where: { id: b.unitId }, include: { property: true } });
      if (!unit || unit.property.hostId !== req.hostId) return res.status(400).json({ error: 'invalid_unit' });
      data.unitId = b.unitId;
      if (!('status' in b)) data.status = 'confirmed';
    } else { data.unitId = null; data.status = 'floating'; }
  }
  const updated = await prisma.booking.update({ where: { id: booking.id }, data, include: { cleans: true } });
  if (updated.status === 'confirmed' && booking.status !== 'confirmed') onBookingConfirmed(updated.id);
  // Tell the guest when the host moves or cancels their stay from here.
  if (messaging.noticeable(updated)) {
    const moved = updated.unitId !== booking.unitId
      || updated.checkIn.getTime() !== booking.checkIn.getTime()
      || updated.checkOut.getTime() !== booking.checkOut.getTime();
    if (updated.status === 'cancelled' && LIVE_STATUSES.includes(booking.status)) {
      messaging.sendHostMessage(updated.id, CANCELLED_TEXT, { notice: 'cancelled' }).catch(logTellFailure(updated.id));
    } else if (updated.status === 'confirmed' && booking.status === 'confirmed' && moved) {
      messaging.sendHostMessage(updated.id, 'Your booking has been updated: [Property], Unit [Unit], [Check In] to [Check Out].', { notice: 'changed' }).catch(logTellFailure(updated.id));
    }
  }
  res.json({ booking: updated });
  floatCheck();
});

// POST /bookings/:id/confirm — the host has received an EFT for a pending booking.
router.post('/bookings/:id/confirm', async (req, res, next) => {
  try {
    const booking = await loadOwned(req, res); if (!booking) return;
    const r = await confirmByHost(booking.id);
    if (r.error) return res.status(r.status).json({ error: r.error, message: r.message, conflicts: r.conflicts });
    res.json({ booking: r.booking });
  } catch (e) { next(e); }
});

// POST /bookings/:id/remind-cleaner — send the checkout cleaner's WhatsApp reminder
// now (the same message the 19:00 job sends). Handy for testing / re-sending.
router.post('/bookings/:id/remind-cleaner', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  const reminders = require('../utils/checkoutReminders');
  if (!reminders.enabled()) return res.status(400).json({ error: 'no_whatsapp', message: 'WhatsApp reminders are off — set TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM in the server environment.' });
  const result = await reminders.remindForBooking(booking, { force: true });
  if (!result.ok) return res.status(400).json({ error: result.reason || 'send_failed', message: result.error || result.reason, ...result });
  res.json({ ok: true, ...result });
});

// GET /bookings/:id/whatsapp-confirmation — preview the guest's WhatsApp confirmation;
// POST sends it (for a booking confirmed before guest WhatsApps were on).
router.get('/bookings/:id/whatsapp-confirmation', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  const r = await require('../utils/bookingConfirmed').sendGuestConfirmation(booking.id, { dryRun: true });
  if (r.error) return res.status(r.status).json(r);
  res.json(r);
});
router.post('/bookings/:id/whatsapp-confirmation', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  const r = await require('../utils/bookingConfirmed').sendGuestConfirmation(booking.id);
  if (r.error) return res.status(r.status).json(r);
  res.json(r);
});

// GET /bookings/:id/quote — price this booking from its unit's rate card.
router.get('/bookings/:id/quote', async (req, res) => {
  const booking = await loadOwnedWithCleans(req, res); if (!booking) return;
  if (!booking.unit || !booking.unit.pricingGroupId) return res.status(404).json({ error: 'no_rate_card' });
  const rc = await prisma.pricingGroup.findUnique({ where: { id: booking.unit.pricingGroupId } });
  if (!rc) return res.status(404).json({ error: 'no_rate_card' });
  const iso = (d) => new Date(d).toISOString().slice(0, 10);
  const prepaidCleans = (booking.cleans || []).filter((c) => c.paymentMethod !== 'direct').length;
  const { overridesFor } = require('../utils/nightPrices');
  const overrides = await overridesFor(booking.unitId, iso(booking.checkIn), iso(booking.checkOut));
  const q = quote(rc, {
    checkIn: iso(booking.checkIn), checkOut: iso(booking.checkOut),
    mattress: booking.extraMattress, earlyCheckIn: booking.earlyCheckIn, lateCheckOut: booking.lateCheckOut,
    cleans: 1 + prepaidCleans, overrides,
  });
  res.json({ quote: q });
});

async function loadOwnedWithCleans(req, res) {
  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { unit: { include: { property: true } }, cleans: true },
  });
  if (!booking) { res.status(404).json({ error: 'not_found' }); return null; }
  const owner = booking.unit ? booking.unit.property.hostId : booking.hostId;
  if (owner !== req.hostId) { res.status(403).json({ error: 'forbidden' }); return null; }
  return booking;
}

// DELETE /bookings/:id — "Cancel booking". A SimonStays website booking is
// marked cancelled (frees the dates, keeps the record + payment history, and the
// guest sees it as cancelled in My trips); other bookings are deleted.
router.delete('/bookings/:id', async (req, res) => {
  const booking = await loadOwned(req, res); if (!booking) return;
  const tell = LIVE_STATUSES.includes(booking.status) && messaging.noticeable(booking);
  if (booking.source === 'website') {
    await prisma.booking.update({ where: { id: booking.id }, data: { status: 'cancelled' } });
    if (tell) messaging.sendHostMessage(booking.id, CANCELLED_TEXT, { notice: 'cancelled' }).catch(logTellFailure(booking.id));
    return res.json({ ok: true, cancelled: true });
  }
  // The conversation goes with the booking, so this one is email only.
  if (tell) {
    const full = await prisma.booking.findUnique({ where: { id: booking.id }, include: { ...messaging.BOOKING_INCLUDE, guestAccount: { select: { email: true } } } });
    messaging.emailBookingNotice(full, 'cancelled', CANCELLED_TEXT).catch(logTellFailure(booking.id));
  }
  await prisma.booking.delete({ where: { id: booking.id } });
  res.json({ ok: true });
});

async function loadOwned(req, res) {
  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { unit: { include: { property: true } } },
  });
  if (!booking) { res.status(404).json({ error: 'not_found' }); return null; }
  const owner = booking.unit ? booking.unit.property.hostId : booking.hostId;
  if (owner !== req.hostId) { res.status(403).json({ error: 'forbidden' }); return null; }
  return booking;
}

module.exports = router;
