// Guests' damage reports, tied to their booking, so Simon sees them with the clean of
// that stay (the live view on the Cleaning tab and the submitted clean report).
// The cleaner doesn't see them.
//
// Which booking a damage report is about, most reliable first:
//   1. the booking reference she typed (SimonStays ref like SS1005, or the Airbnb
//      confirmation code, e.g. HM4K3J8A2X),
//   2. the unit + the date: the stay in that unit covering that date,
//   3. with more than one such stay (a checkout and check-in the same day), the
//      guest's name decides (Airbnb often hides full names, so it's only a tie-breaker).
// Reports from before the booking link was kept are matched by unit and stay dates.
const prisma = require('../lib/prisma');
const { shownCheckOut } = require('./ical');

const DAY_MS = 864e5, SAST_MS = 2 * 3600e3;
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
const sastDay = (d) => isoDay(new Date(d).getTime() + SAST_MS);
const ownedBy = (hostId) => ({ OR: [{ hostId }, { unit: { property: { hostId } } }] });
const norm = (s) => String(s || '').trim().toLowerCase();
const nameFits = (bookingName, name) => {
  const a = norm(bookingName), b = norm(name);
  if (!a || !b) return false;
  const words = b.split(/\s+/).filter((w) => w.length > 1);
  return words.some((w) => a.includes(w));
};
// The day a damage report is about: the date on the form, else the day it was sent.
const reportDay = (s) => (s.answers && /^\d{4}-\d{2}-\d{2}$/.test(String(s.answers.date || '')) ? s.answers.date : sastDay(s.createdAt));

async function bookingForDamage({ hostId, unitId, date, name, ref }) {
  const code = String(ref || '').trim();
  if (code) {
    const byRef = await prisma.booking.findFirst({
      where: { AND: [ownedBy(hostId), { OR: [{ ref: { equals: code, mode: 'insensitive' } }, { resCode: { equals: code, mode: 'insensitive' } }] }] },
      select: { id: true },
    });
    if (byRef) return byRef.id;
  }
  if (!unitId || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  const day = Date.parse(date + 'T12:00:00Z');
  // Stays in that unit that cover the date (checkout day included: guests report as they leave).
  const stays = await prisma.booking.findMany({
    where: { unitId, status: { in: ['confirmed', 'cancelled'] }, checkIn: { lte: new Date(day + DAY_MS / 2) }, checkOut: { gte: new Date(day - DAY_MS / 2) } },
    select: { id: true, guestName: true, status: true, checkIn: true, checkOut: true },
    orderBy: { checkIn: 'asc' },
  });
  const live = stays.filter((b) => b.status === 'confirmed');
  const pool = live.length ? live : stays;
  if (pool.length <= 1) return pool[0] ? pool[0].id : null;
  const byName = pool.find((b) => nameFits(b.guestName, name));
  if (byName) return byName.id;
  // A checkout and a check-in on the same day: it's most likely the guest who's leaving.
  const leaving = pool.find((b) => isoDay(b.checkOut) === date);
  return (leaving || pool[0]).id;
}

// Link a new guest damage report to its booking (kept in answers._booking).
async function linkDamageReport(sub) {
  try {
    const a = sub.answers || {};
    const bookingId = await bookingForDamage({ hostId: sub.hostId, unitId: sub.unitId, date: a.date, name: sub.submitterName, ref: a.bookingRef });
    if (bookingId) await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: { ...a, _booking: bookingId } } });
    return bookingId;
  } catch (e) { console.error('[guest-report] not linked', sub.id, e.message); return null; }
}

// The guests' damage reports for a booking: linked to it, or (older reports, not
// linked to any booking) in its unit during the stay.
async function reportsForBooking(booking) {
  if (!booking) return [];
  const hostId = booking.hostId || (booking.unit && booking.unit.property && booking.unit.property.hostId);
  const from = new Date(new Date(booking.checkIn).getTime() - DAY_MS), to = new Date(new Date(shownCheckOut(booking)).getTime() + 3 * DAY_MS);
  const subs = await prisma.formSubmission.findMany({
    where: {
      type: 'damage', ...(hostId ? { hostId } : {}),
      OR: [{ answers: { path: ['_booking'], equals: booking.id } }, { unitId: booking.unitId, createdAt: { gte: from, lt: to } }],
    },
    include: { photos: { select: { id: true, fieldId: true }, orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  const first = isoDay(booking.checkIn), last = isoDay(shownCheckOut(booking));
  return subs.filter((s) => {
    const a = s.answers || {};
    if (a._booking) return a._booking === booking.id;
    if (a._fromHelper) return false; // logged by the cleaning helper, not the guest
    const d = reportDay(s);
    return d >= first && d <= last;
  }).map((s) => ({
    id: s.id, createdAt: s.createdAt, submitterName: s.submitterName, status: s.status, date: (s.answers || {}).date || null,
    bookingRef: (s.answers || {}).bookingRef || null,
    issues: Array.isArray((s.answers || {}).issues) ? s.answers.issues.map((i) => (i && i.description) || '').filter(Boolean) : [],
    photos: s.photos,
  }));
}

// The booking a clean report belongs to: from her job link, else the stay in that
// unit that checked out on the clean day (or covered it, for an in-stay clean).
async function bookingForClean(sub) {
  const a = sub.answers || {};
  const BOOKING = { unit: { include: { property: { select: { hostId: true, name: true } } } } };
  const m = /^(?:co|in)-(.{36})/.exec(String(a._job || ''));
  if (m) return prisma.booking.findUnique({ where: { id: m[1] }, include: BOOKING });
  if (!sub.unitId) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || '')) ? a.date : sastDay(sub.createdAt);
  const t = Date.parse(day + 'T12:00:00Z');
  const out = await prisma.booking.findFirst({ where: { unitId: sub.unitId, status: 'confirmed', checkOut: { gte: new Date(t - DAY_MS / 2), lt: new Date(t + DAY_MS / 2) } }, include: BOOKING });
  if (out) return out;
  return prisma.booking.findFirst({ where: { unitId: sub.unitId, status: 'confirmed', checkIn: { lte: new Date(t) }, checkOut: { gt: new Date(t) } }, include: BOOKING });
}

module.exports = { bookingForDamage, linkDamageReport, reportsForBooking, bookingForClean, reportDay };
