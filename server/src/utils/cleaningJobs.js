// Every clean on a day, for the Cleaners tab and the night-before WhatsApp:
// checkout cleans (the day a confirmed booking checks out) and in-stay cleans
// (a Clean booked for a date during the stay). Each job carries the cleaner, the
// guest, what kind of clean it is, the expected start time and the notes.
//
// Start time: 10:00, or 13:30 after a late checkout (guests are told late
// checkout is by 13:30), unless the checkout notes give a time ("start 11:30",
// "12h00", "12.00", "start at 12", "noon"), which wins.
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { shownCheckOut, isClosedBlock } = require('./ical');

// ---- Private links for cleaners (no sign-in): one per clean, one per cleaner's day ----
const SITE = () => (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
const mac = (s, purpose) => crypto.createHmac('sha256', `${purpose}:${process.env.JWT_SECRET || 'dev-secret'}`).update(s).digest('base64url').slice(0, 22);
const jobToken = (key) => `${key}.${mac(key, 'cleaner-job')}`;
const jobLink = (key) => `${SITE()}/team/job/${jobToken(key)}`;
// A practice copy of a clean's link, for the host to try the report as the cleaner
// sees it: signed differently, and nothing done through it is saved or sent.
const practiceToken = (key) => `${key}.${mac(key, 'cleaner-practice')}`;
const practiceLink = (key) => `${SITE()}/team/job/${practiceToken(key)}`;
function keyFromPracticeToken(token) {
  const t = String(token || ''), i = t.lastIndexOf('.');
  if (i < 1) return null;
  const key = t.slice(0, i), given = t.slice(i + 1), want = mac(key, 'cleaner-practice');
  return given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? key : null;
}
function keyFromJobToken(token) {
  const t = String(token || '');
  const i = t.lastIndexOf('.');
  if (i < 1) return null;
  const key = t.slice(0, i), given = t.slice(i + 1);
  const want = mac(key, 'cleaner-job');
  return given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? key : null;
}
const dayPayload = (hostId, cleaner, date) => `${hostId}~${date}~${Buffer.from(String(cleaner || '').trim().toLowerCase()).toString('base64url')}`;
const dayToken = (hostId, cleaner, date) => { const p = dayPayload(hostId, cleaner, date); return `${p}.${mac(p, 'cleaner-day')}`; };
const dayLink = (hostId, cleaner, date) => `${SITE()}/team/day/${dayToken(hostId, cleaner, date)}`;
function fromDayToken(token) {
  const t = String(token || '');
  const i = t.lastIndexOf('.');
  if (i < 1) return null;
  const p = t.slice(0, i), given = t.slice(i + 1), want = mac(p, 'cleaner-day');
  if (given.length !== want.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))) return null;
  const [hostId, date, c] = p.split('~');
  return { hostId, date, cleaner: Buffer.from(c || '', 'base64url').toString() };
}

const DAY_MS = 864e5;
const SAST_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TIME = '10:00';
const LATE_TIME = '13:30';

const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
// Today in South Africa, as YYYY-MM-DD.
const todaySAST = (now = new Date()) => isoDay(now.getTime() + SAST_MS);
const addDays = (iso, n) => isoDay(Date.parse(iso + 'T12:00:00Z') + n * DAY_MS);
// Dates are stored at noon UTC, so a day is its UTC calendar day.
const rangeOf = (iso) => { const s = Date.parse(iso + 'T00:00:00Z'); return { gte: new Date(s), lt: new Date(s + DAY_MS) }; };

// The cleaner's start time written in the notes, as HH:MM, or null. Understands
// "12:00", "12h00", "12.00", "12pm", "12 o'clock", "noon"/"midday", and a bare hour
// straight after a start or checkout word ("start at 12", "leaves at 11"). A time next to a start
// word wins over one next to a checkout word ("guest leaves at 11, start at 12");
// a checkout-only time is used when nothing else is given (start once they're out).
const START_WORDS = /\b(start|starts|starting|begin|begins|arrive|arrives|arrival|come|comes|clean(?:ing|er)?\s+(?:at|from)|be\s+there|from|after)\b[^.\n\d]{0,20}$/i;
const LEAVE_WORDS = /\b(check(?:s|ing)?[\s-]?out|leave|leaves|leaving|depart|departs|departing|out\s+by|gone\s+by)\b[^.\n\d]{0,20}$/i;
function timeInNotes(text) {
  const s = String(text || '');
  const found = [];
  const add = (index, h, min, ap) => {
    ap = (ap || '').toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (!ap && h >= 1 && h <= 5) h += 12; // "start at 2" means the afternoon
    if (h > 23 || min > 59) return;
    const before = s.slice(Math.max(0, index - 40), index);
    found.push({ index, time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
      start: START_WORDS.test(before), leave: LEAVE_WORDS.test(before) });
  };
  let m;
  const clock = /(?<![\dR.,:])([01]?\d|2[0-3])\s*[:h.]\s*([0-5]\d)(?!\d)\s*(a\.?m\.?|p\.?m\.?)?/gi;
  while ((m = clock.exec(s))) add(m.index, Number(m[1]), Number(m[2]), m[3]);
  const ampm = /(?<![\d:.])(1[0-2]|0?[1-9])\s*(a\.?m\.?|p\.?m\.?|o'?\s?clock)(?![a-z])/gi;
  while ((m = ampm.exec(s))) add(m.index, Number(m[1]), 0, /o/i.test(m[2]) ? '' : m[2]);
  const words = /\b(noon|midday|mid-day)\b/gi;
  while ((m = words.exec(s))) add(m.index, 12, 0, 'pm');
  // A bare hour only counts right after a start or checkout word, so "Unit 209" or "2 towels" don't.
  const bare = /(?<![\d:.R])(1[0-9]|2[0-3]|0?[1-9])(?![\d:.h]|\s*(?:am|pm|a\.m|p\.m|o'?\s?clock|h\d))/gi;
  while ((m = bare.exec(s))) {
    const pre = s.slice(Math.max(0, m.index - 40), m.index);
    if ((START_WORDS.test(pre) || LEAVE_WORDS.test(pre)) && !found.some((f) => f.index === m.index)) add(m.index, Number(m[1]), 0, '');
  }
  if (!found.length) return null;
  found.sort((a, b) => a.index - b.index);
  const pick = found.find((f) => f.start) || found.find((f) => !f.leave) || found[0];
  return pick.time;
}

const placeOf = (b) => [b.unit?.property?.name, b.unit?.name && `Unit ${b.unit.name}`].filter(Boolean).join(' · ') || 'the unit';
const hostIdOf = (b) => b.hostId || b.unit?.property?.hostId || null;
const ownedBy = (hostId) => ({ OR: [{ hostId }, { unit: { property: { hostId } } }] });
const UNIT = { unit: { include: { property: { select: { name: true, hostId: true, checkInTime: true, defaultCleaner: true } } } } };
// The booking's cleaner, or the property's default cleaner when none was chosen.
const cleanerOf = (chosen, b) => (chosen && String(chosen).trim()) || (b.unit && b.unit.property && b.unit.property.defaultCleaner) || null;
const checkInOf = (b) => (b.unit && (b.unit.checkInTime || (b.unit.property && b.unit.property.checkInTime))) || '15:00';

function checkoutJob(b, arrivals) {
  const fromNotes = timeInNotes(b.checkoutNotes);
  const time = fromNotes || (b.lateCheckOut ? LATE_TIME : DEFAULT_TIME);
  const notes = [];
  if (b.lateCheckOut) notes.push(`Late checkout: the guest leaves by ${LATE_TIME}`);
  if (b.extraMattress) notes.push('Collect the extra mattress');
  const arrivalToday = arrivals.has(b.unitId);
  if (arrivalToday) notes.push(`⚡ Do this clean first: a new guest checks in from ${checkInOf(b)}`);
  if (b.checkoutNotes && b.checkoutNotes.trim()) notes.push(b.checkoutNotes.trim());
  return {
    key: `co-${b.id}`, kind: 'checkout', label: 'Checkout clean', date: isoDay(shownCheckOut(b)),
    dayUse: !!b.dayUse,
    bookingId: b.id, cleanId: null, hostId: hostIdOf(b), unitId: b.unitId, propertyId: b.unit?.propertyId || null,
    place: placeOf(b), guestName: b.guestName || null, ref: b.ref || null,
    cleaner: cleanerOf(b.cleaner, b), cleanerIsDefault: !b.cleaner && !!cleanerOf(null, b),
    time, timeFrom: fromNotes ? 'notes' : b.lateCheckOut ? 'late' : 'default',
    notes, reminded: !!b.checkoutReminderAt, arrivalToday,
  };
}

function instayJob(c) {
  const b = c.booking;
  const notes = ['The guest is staying: clean around them'];
  if (c.paymentMethod === 'direct') notes.push('The guest pays you for this clean');
  // Keyed by booking + date, not the clean's id: editing a booking re-creates its
  // cleans, and the cleaner's link and what they were told must survive that.
  return {
    key: `in-${b.id}-${isoDay(c.date)}`, kind: 'instay', label: 'In-stay clean', date: isoDay(c.date),
    bookingId: b.id, cleanId: c.id, hostId: hostIdOf(b), unitId: b.unitId, propertyId: b.unit?.propertyId || null,
    place: placeOf(b), guestName: b.guestName || null, ref: b.ref || null,
    cleaner: cleanerOf(c.cleaner, b), cleanerIsDefault: !c.cleaner && !!cleanerOf(null, b),
    time: DEFAULT_TIME, timeFrom: 'default',
    notes, reminded: !!c.reminderAt, arrivalToday: false,
  };
}

// One unit needs one clean a day. Overlapping bookings make copies: a block
// echoed back by a second channel as another guestless "Blocked" (two checkout
// cleans), or a block over a stay (a checkout clean and an in-stay clean). The
// copies become one clean:
//   kept = the copy the cleaner already started (arrived, so photos sit under
//   its key), else the one the host gave a cleaner, else a checkout clean, else
//   one with a real guest name; it takes the others' cleaner, notes, guest name
//   and reminder. Links to the other copies open the kept one (see jobByKey),
//   so a link a cleaner already has keeps working.
// Day-use cleans aren't merged (a day use can follow a checkout on the same day).
const PLACEHOLDER_NAME = /^(blocked|reserved|booked|not available|airbnb( \(not available\))?|external)$/i;
const STAYING_NOTE = 'The guest is staying: clean around them';
function mergeJobs(list, arrivedKeys) {
  const byUnit = new Map(), out = [];
  for (const j of list) {
    if (!j.unitId || j.dayUse) { out.push(j); continue; }
    (byUnit.get(j.unitId) || byUnit.set(j.unitId, []).get(j.unitId)).push(j);
  }
  const real = (j) => !!(j.guestName && j.guestName.trim() && !PLACEHOLDER_NAME.test(j.guestName.trim()));
  const own = (j) => !!(j.cleaner && !j.cleanerIsDefault);
  for (const group of byUnit.values()) {
    if (group.length === 1) { out.push(group[0]); continue; }
    const score = (j) => (arrivedKeys.has(j.key) ? 100 : 0) + (own(j) ? 8 : 0) + (j.kind === 'checkout' ? 4 : 0) + (real(j) ? 2 : 0);
    const sorted = [...group].sort((x, y) => score(y) - score(x));
    const keep = sorted[0];
    const co = sorted.find((j) => j.kind === 'checkout');
    const named = group.find(own);
    if (!own(keep) && named) { keep.cleaner = named.cleaner; keep.cleanerIsDefault = false; }
    if (!real(keep)) { const r = group.find(real); if (r) keep.guestName = r.guestName; }
    if (co && keep !== co) {
      // Really the unit's checkout clean: say so, with its start time.
      keep.label = co.label;
      if (keep.timeFrom === 'default') { keep.time = co.time; keep.timeFrom = co.timeFrom; }
    }
    const notes = [];
    for (const j of [keep, ...sorted.slice(1)]) for (const n of j.notes) if (!notes.includes(n) && !(co && n === STAYING_NOTE)) notes.push(n);
    keep.notes = notes;
    keep.reminded = group.some((j) => j.reminded);
    keep.arrivalToday = group.some((j) => j.arrivalToday);
    keep.mergedKeys = group.filter((j) => j !== keep).map((j) => j.key);
    out.push(keep);
  }
  return out;
}

// All cleans on `iso` (YYYY-MM-DD), for one host or (hostId null) everyone.
async function jobsForDay(iso, { hostId = null } = {}) {
  const day = rangeOf(iso);
  const mine = hostId ? [ownedBy(hostId)] : [];
  const [leaving, dayUse, arriving, cleans] = await Promise.all([
    prisma.booking.findMany({ where: { AND: [...mine, { status: 'confirmed', dayUse: false, checkOut: day, unitId: { not: null } }] }, include: UNIT }),
    prisma.booking.findMany({ where: { AND: [...mine, { status: 'confirmed', dayUse: true, checkIn: day, unitId: { not: null } }] }, include: UNIT }),
    prisma.booking.findMany({ where: { AND: [...mine, { status: 'confirmed', checkIn: day, unitId: { not: null } }] }, select: { id: true, unitId: true } }),
    prisma.clean.findMany({ where: { date: day, booking: { AND: [...mine, { status: 'confirmed' }] } }, include: { booking: { include: UNIT } } }),
  ]);
  // Airbnb closing a night (no guest) isn't a stay, so it has no checkout clean.
  const out = [...leaving.filter((b) => !isClosedBlock(b)), ...dayUse];
  const raw = out.map((b) => checkoutJob(b, new Set(arriving.filter((a) => a.id !== b.id).map((a) => a.unitId))))
    .concat(cleans.map(instayJob));
  // Arrival and late-nudge state (looked up for every copy, so the merge keeps the one she started).
  const seen = raw.length ? await prisma.cleanArrival.findMany({ where: { jobKey: { in: raw.map((j) => j.key) } } }) : [];
  const jobs = mergeJobs(raw, new Set(seen.filter((x) => x.arrivedAt).map((x) => x.jobKey)));
  // Each clean's arrival state and private link.
  for (const j of jobs) {
    const a = seen.find((x) => x.jobKey === j.key);
    j.arrivedAt = a ? a.arrivedAt : null;
    j.nudgedAt = a ? a.nudgedAt : null;
    j.alertedAt = a ? a.alertedAt : null;
    j.condition = a ? a.condition || null : null;
    j.link = jobLink(j.key);
  }
  // Which cleans already have their report in.
  const keys = jobs.flatMap((j) => [j.key, ...(j.mergedKeys || [])]);
  const sent = keys.length ? await prisma.formSubmission.findMany({
    where: { type: 'clean', status: { not: 'incomplete' }, OR: keys.map((k) => ({ answers: { path: ['_job'], equals: k } })) },
    select: { id: true, answers: true },
  }) : [];
  const byKey = new Map(sent.map((s) => [s.answers && s.answers._job, s.id]));
  // Reports filled in from the general cleaner link (not her WhatsApp link) aren't
  // tied to a clean: match those by unit and day (the day she chose on the form,
  // or the day it was submitted, in SA time).
  const reportOf = (j) => byKey.get(j.key) || (j.mergedKeys || []).map((k) => byKey.get(k)).find(Boolean) || null;
  const loose = jobs.filter((j) => !reportOf(j) && j.unitId);
  let others = [];
  if (loose.length) {
    // Reports are often submitted a day or two after the clean, so look a few days on.
    const from = new Date(Date.parse(iso + 'T00:00:00Z') - DAY_MS), to = new Date(Date.parse(iso + 'T00:00:00Z') + 5 * DAY_MS);
    others = await prisma.formSubmission.findMany({
      where: { type: 'clean', status: { not: 'incomplete' }, unitId: { in: [...new Set(loose.map((j) => j.unitId))] }, createdAt: { gte: from, lt: to } },
      select: { id: true, unitId: true, answers: true, createdAt: true, submitterName: true },
      orderBy: { createdAt: 'desc' },
    });
  }
  // The day a report is for: the clean day the cleaner picked on the form, else the
  // day she submitted it (SA time).
  const reportDay = (s) => (s.answers && /^\d{4}-\d{2}-\d{2}$/.test(String(s.answers.date || '')) ? s.answers.date : isoDay(new Date(s.createdAt).getTime() + SAST_MS));
  const sameCleaner = (s, j) => {
    const a = String(s.submitterName || '').trim().toLowerCase(), b = String(j.cleaner || '').trim().toLowerCase();
    return !!a && !!b && (a === b || a.split(/\s+/)[0] === b.split(/\s+/)[0]);
  };
  const used = new Set();
  jobs.forEach((j) => {
    let id = reportOf(j);
    if (!id && j.unitId) {
      // Same unit, same day. A report sent before the cleaner arrived for this clean
      // isn't its report (it's an earlier one), and when the clean has a cleaner, only
      // her own report counts: someone else's loose report never ticks her clean off.
      const fits = others.filter((s) => !used.has(s.id) && s.unitId === j.unitId && !(s.answers && s.answers._job) && reportDay(s) === iso
        && !(j.arrivedAt && new Date(s.createdAt) < new Date(j.arrivedAt)));
      const hit = j.cleaner ? fits.find((s) => sameCleaner(s, j)) : fits[0];
      if (hit) { id = hit.id; used.add(hit.id); }
    }
    j.reportId = id;
    j.reportDone = !!id;
  });
  // WhatsApp: was the cleaner told about this clean, and when? If not, why not?
  const told = new Map(); // host|cleaner|key -> { kind, at }
  (await prisma.cleanerNotice.findMany({ where: { date: iso } }).catch(() => [])).forEach((n) => {
    (n.jobs || []).forEach((x) => {
      const k = `${n.hostId}|${n.cleaner}|${x.key}`;
      const prev = told.get(k);
      if (!prev || new Date(n.sentAt) < new Date(prev.at)) told.set(k, { kind: n.kind, at: n.sentAt });
    });
  });
  const hosts = [...new Set(jobs.map((j) => j.hostId).filter(Boolean))];
  const team = hosts.length ? await prisma.serviceProvider.findMany({ where: { hostId: { in: hosts } }, select: { hostId: true, name: true, phone: true } }).catch(() => []) : [];
  jobs.forEach((j) => {
    if (!j.cleaner) { j.whatsapp = { status: 'no_cleaner' }; return; }
    const who = String(j.cleaner).trim().toLowerCase();
    const t = told.get(`${j.hostId}|${who}|${j.key}`);
    if (t) { j.whatsapp = { status: t.kind, at: t.at }; return; }
    const member = team.find((p) => p.hostId === j.hostId && String(p.name).trim().toLowerCase() === who);
    j.whatsapp = !member ? { status: 'not_in_team' } : !member.phone ? { status: 'no_phone' } : { status: 'not_yet' };
  });
  // The order: by start time, and among cleans starting at the same time, a unit
  // with a guest arriving today first (that's the pressure point). A late-checkout
  // unit can't jump ahead: the cleaner can't get in before its start time.
  jobs.sort(byPriority);
  // Each cleaner's clean N of M for the day.
  const per = {};
  jobs.forEach((j) => {
    if (!j.cleaner) { j.seq = null; j.dayCount = null; return; }
    const k = `${j.hostId}|${String(j.cleaner).trim().toLowerCase()}`;
    j.seq = (per[k] = (per[k] || 0) + 1);
  });
  jobs.forEach((j) => { if (j.cleaner) j.dayCount = per[`${j.hostId}|${String(j.cleaner).trim().toLowerCase()}`]; });
  return jobs;
}
function byPriority(a, b) {
  return a.time.localeCompare(b.time) || (b.arrivalToday ? 1 : 0) - (a.arrivalToday ? 1 : 0) || a.place.localeCompare(b.place);
}

// A cleaner's cleans on the day of `job`, in order (for the tabs and the helper).
async function dayOf(job) {
  if (!job.cleaner) return [job];
  const who = String(job.cleaner).trim().toLowerCase();
  return (await jobsForDay(job.date, { hostId: job.hostId })).filter((j) => String(j.cleaner || '').trim().toLowerCase() === who);
}

// One clean by its key (from a cleaner's link), with its day.
async function jobByKey(key) {
  let iso = null;
  const m = /^in-(.{36})-(\d{4}-\d{2}-\d{2})$/.exec(key || '');
  if (m) iso = m[2];
  else if (/^co-.{36}$/.test(key || '')) {
    const b = await prisma.booking.findUnique({ where: { id: key.slice(3) } });
    if (b) iso = isoDay(shownCheckOut(b));
  }
  if (!iso) return null;
  const day = await jobsForDay(iso);
  // A link to a copy merged into another clean opens that clean.
  const job = day.find((j) => j.key === key) || day.find((j) => (j.mergedKeys || []).includes(key));
  return job ? { iso, job } : null;
}

// The cleaner has arrived (from their link). Returns the arrival time.
async function markArrived(job) {
  const now = new Date();
  const row = await prisma.cleanArrival.upsert({
    where: { jobKey: job.key },
    create: { jobKey: job.key, hostId: job.hostId, date: job.date, cleaner: job.cleaner, arrivedAt: now },
    update: { arrivedAt: now, cleaner: job.cleaner },
  });
  return row.arrivedAt;
}

// The checkout clean for one booking (its own checkout day).
async function checkoutJobOf(bookingId) {
  const found = await jobByKey(`co-${bookingId}`);
  if (found) return found;
  const b = await prisma.booking.findUnique({ where: { id: bookingId }, include: UNIT });
  if (!b || !b.unitId) return null;
  const iso = isoDay(shownCheckOut(b));
  const arriving = await prisma.booking.findMany({ where: { status: 'confirmed', checkIn: rangeOf(iso), unitId: b.unitId, id: { not: b.id } }, select: { unitId: true } });
  return { iso, job: checkoutJob(b, new Set(arriving.map((a) => a.unitId))) };
}

module.exports = { practiceLink, practiceToken, keyFromPracticeToken, jobsForDay, dayOf, checkoutJobOf, jobByKey, markArrived, jobLink, jobToken, keyFromJobToken, dayLink, dayToken, fromDayToken, timeInNotes, todaySAST, addDays, DEFAULT_TIME, LATE_TIME };
