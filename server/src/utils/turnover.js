// Early check-in and late checkout against the calendar. A unit needs 4 hours between
// one guest leaving and the next arriving (the clean). So early check-in is possible
// when no one leaves that day, or the guest leaving is out 4 hours before the early
// time; late checkout when no one arrives that day, or they arrive 4 hours after.
// "ask" = someone leaves or arrives that day and we don't know when: find out first.
const prisma = require('../lib/prisma');

const TURNAROUND_MIN = 4 * 60;
const LATE_CHECKOUT = '13:30'; // what a paid late checkout means (the shopfront says so)
const HOLDS = { OR: [{ status: 'confirmed' }, { status: 'pending', paymentStatus: 'paid' }] };
const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim()); return m ? +m[1] * 60 + +m[2] : null; };
const toHM = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

const timesOf = (b) => {
  const u = b.unit || {}, p = u.property || {};
  return { checkInTime: u.checkInTime || p.checkInTime || '14:00', checkOutTime: u.checkOutTime || p.checkOutTime || '10:00' };
};

// b: a booking with unit (and unit.property). Returns what's possible on each end of the stay.
async function forBooking(b, db = prisma) {
  const { checkInTime, checkOutTime } = timesOf(b);
  const [leaving, arriving] = await Promise.all([
    db.booking.findFirst({ where: { unitId: b.unitId, id: { not: b.id }, checkOut: b.checkIn, ...HOLDS }, select: { departureTime: true, lateCheckOut: true } }),
    db.booking.findFirst({ where: { unitId: b.unitId, id: { not: b.id }, checkIn: b.checkOut, ...HOLDS }, select: { arrivalTime: true, earlyCheckIn: true } }),
  ]);
  const inMin = toMin(checkInTime), outMin = toMin(checkOutTime);

  // Early check-in: the earliest the unit is ready is 4 hours after the other guest leaves.
  let early;
  if (!leaving) early = { turnover: false, possible: 'yes', from: null };
  else {
    const left = toMin(leaving.departureTime) ?? (leaving.lateCheckOut ? toMin(LATE_CHECKOUT) : null);
    if (left == null) early = { turnover: true, possible: 'ask', from: null, otherTime: null };
    else {
      const ready = left + TURNAROUND_MIN;
      early = { turnover: true, possible: inMin != null && ready < inMin ? 'yes' : 'no', from: toHM(ready), otherTime: toHM(left) };
    }
  }
  // Late checkout: they must be out 4 hours before the next guest arrives.
  let late;
  if (!arriving) late = { turnover: false, possible: 'yes', until: LATE_CHECKOUT };
  else {
    const due = toMin(arriving.arrivalTime);
    if (due == null) late = { turnover: true, possible: 'ask', until: null, otherTime: null };
    else {
      const out = Math.min(due - TURNAROUND_MIN, toMin(LATE_CHECKOUT)); // never later than a normal late checkout
      late = { turnover: true, possible: outMin != null && out > outMin ? 'yes' : 'no', until: toHM(Math.max(out, 0)), otherTime: toHM(due) };
    }
  }
  return { checkInTime, checkOutTime, early, late };
}

// For a new booking (no id yet): is anyone leaving on its check-in day or arriving on its check-out day?
async function forDates(unitId, checkIn, checkOut, db = prisma) {
  const day = (s) => new Date(`${String(s).slice(0, 10)}T12:00:00Z`);
  const unit = await db.unit.findUnique({ where: { id: unitId }, include: { property: true } });
  return forBooking({ id: '__new__', unitId, checkIn: day(checkIn), checkOut: day(checkOut), unit: unit || {} }, db);
}

// What the guest is told when someone else leaves or arrives that day.
const WARN = {
  early: 'Another guest checks out of this apartment that morning, so early check-in is unlikely. Ask Jeeves, our concierge: he’ll find out when they leave and let you know if it’s possible (the apartment needs about 4 hours to be cleaned). You won’t be charged for it now.',
  late: 'A new guest checks in to this apartment that day, so a late checkout is unlikely. Ask Jeeves, our concierge: he’ll find out when they arrive and let you know if it’s possible (the apartment needs about 4 hours to be cleaned). You won’t be charged for it now.',
};

module.exports = { forBooking, forDates, WARN, TURNAROUND_MIN, LATE_CHECKOUT, toMin, toHM };
