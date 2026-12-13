// WhatsApp the building's security guard before a guest arrives, so the guard
// knows who to let in: the guest, the unit(s), how many people, the expected
// arrival time and the guest's number. Every message ends with a line telling
// the guard they can earn by referring guests and hosts to SimonStays.
//
// The number is set per building on the Listings page (Property.securityPhone,
// plus an optional second number, securityPhone2, that gets the same message),
// with how long before arrival to send (Property.securityLeadMins, default 2h).
// The arrival time is the one the guest gave in the guestbook
// (Booking.arrivalTime), else the unit's check-in time, else the building's,
// else 14:00. A booking confirmed after that time is sent straight away. Sent once per stay (Booking.securityNotifiedAt); a group arriving
// together (one plan, same building) gets one message listing every unit.
//
// Template TWILIO_WHATSAPP_SECURITY_CONTENT_SID ("copy_of_simonstays_security_arrival_1"):
//   {{1}} building · {{2}} guest · {{3}} unit(s) · {{4}} party size
//   {{5}} expected arrival · {{6}} the guest's number
// Without it the message goes as plain text, which WhatsApp only delivers
// inside the 24-hour window after the guard last messaged the business number.
//
// Dormant-safe: does nothing unless Twilio WhatsApp creds are set.
const prisma = require('../lib/prisma');
const wa = require('./whatsapp');

const SAST_MS = 2 * 3600e3;
const DEFAULT_ARRIVAL = '14:00';
const DEFAULT_LEAD_MINS = 120;
// Once a guest-given arrival time is this far past, a notice no longer helps the
// guard: skip it (unless the booking was only confirmed after that).
const TOO_LATE_MINS = 60;

const todaySAST = (now = new Date()) => new Date(now.getTime() + SAST_MS).toISOString().slice(0, 10);
const minsSAST = (now = new Date()) => { const d = new Date(now.getTime() + SAST_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const hhmm = (s) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };
const toMins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const oneLine = (s, max) => String(s || '').replace(/\s*\n+\s*/g, ' · ').trim().slice(0, max);

// No guest to announce: a host's block or a channel's "not available".
const NOT_A_GUEST = /^(blocked|not available|unavailable|closed - not available|airbnb \(not available\))$/i;
// A channel reservation whose name we don't know yet ("Airbnb").
const NAMELESS = /^(airbnb|booking\.com|lekkeslaap|reserved|booked|external)$/i;

const INCLUDE = { unit: { include: { property: true } } };

// When this stay's guests are expected, and whether the guest said so.
function arrivalOf(b) {
  const given = hhmm(b.arrivalTime);
  const time = given || hhmm(b.unit && b.unit.checkInTime) || hhmm(b.unit && b.unit.property.checkInTime) || DEFAULT_ARRIVAL;
  return { time, given: !!given };
}

const REFER_LINE = '💰 Refer a guest to SimonStays and earn R100. Refer a host and earn R1 000. Just ask them to put your name and number under "Referred by" when they sign up or book.';

// The message for one arrival (one booking, or a group's bookings in one building).
function buildMessage(list, nowM = null) {
  const b = list[0], p = b.unit.property;
  const name = String(b.guestName || '').trim();
  const guest = !name || NAMELESS.test(name) ? 'Name not given yet' : name;
  const units = list.map((x) => `Unit ${x.unit.name}`).join(', ');
  const total = list.reduce((n, x) => n + (x.guestCount || 0), 0);
  const party = total ? `${total} ${total === 1 ? 'person' : 'people'}` : 'Not given';
  const a = arrivalOf(b);
  // Already past check-in (a booking made late in the day): they may come any time.
  const when = a.given ? `about ${a.time} (the guest's time)`
    : nowM != null && nowM >= toMins(a.time) ? `any time now (check-in is from ${a.time})` : `from ${a.time} (check-in time)`;
  const phone = list.map((x) => x.guestPhone).find(Boolean) || 'Not given';
  const body = [
    `Hi, SimonStays here with a guest arriving at ${p.name} today.`,
    '',
    `👤 Guest: ${guest}`,
    `🏠 Going to: ${units}`,
    `👥 Party: ${party}`,
    `🕑 Expected: ${when}`,
    `📞 Guest's number: ${phone}`,
    '',
    'Thank you for letting them in.',
    '',
    REFER_LINE,
  ].join('\n');
  const contentVariables = { 1: oneLine(p.name, 100), 2: oneLine(guest, 100), 3: oneLine(units, 200), 4: party, 5: when, 6: oneLine(phone, 40) };
  return { body, contentVariables };
}

// The building's guard numbers: the main one, then the second if set (no repeats).
function guardNumbers(p) {
  const seen = new Set(), out = [];
  [p.securityPhone, p.securityPhone2].forEach((n) => { const e = n && (wa.toE164(n) || n); if (e && !seen.has(e)) { seen.add(e); out.push(n); } });
  return out;
}

// One message to every guard number. ok when at least one went; `failed` lists the rest.
async function send(p, list, nowM = null) {
  const { body, contentVariables } = buildMessage(list, nowM);
  const sid = String(process.env.TWILIO_WHATSAPP_SECURITY_CONTENT_SID || '').trim() || null;
  const results = [];
  for (const to of guardNumbers(p)) results.push({ to, res: await wa.sendWhatsApp({ to, body, contentSid: sid, contentVariables: sid ? contentVariables : undefined }) });
  const failed = results.filter((r) => !r.res.ok);
  const first = (failed[0] || results[0] || {}).res || { ok: false, error: 'no number' };
  return { ok: results.some((r) => r.res.ok), sentTo: results.filter((r) => r.res.ok).map((r) => r.res.to || r.to), failed, skipped: first.skipped, code: first.code, error: first.error };
}

// Today's arrivals whose time to notify has come. Run every few minutes.
async function run(now = new Date()) {
  const out = { sent: 0, failed: 0, waiting: 0, skipped: 0 };
  if (!wa.enabled()) return { ...out, dormant: true };
  const iso = todaySAST(now), nowM = minsSAST(now);
  const bookings = await prisma.booking.findMany({
    where: {
      status: 'confirmed', securityNotifiedAt: null, unitId: { not: null },
      checkIn: { gte: new Date(`${iso}T00:00:00Z`), lte: new Date(`${iso}T23:59:59Z`) },
      unit: { property: { securityPhone: { not: null } } },
    },
    include: INCLUDE,
  });
  // One message per arrival: a plan's units in the same building go together.
  const groups = new Map();
  for (const b of bookings) {
    if (NOT_A_GUEST.test(String(b.guestName || '').trim())) { out.skipped++; continue; }
    const k = `${b.unit.propertyId}|${b.planId || b.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  for (const list of groups.values()) {
    const p = list[0].unit.property;
    const lead = p.securityLeadMins != null ? p.securityLeadMins : DEFAULT_LEAD_MINS;
    const a = arrivalOf(list[0]);
    const arriveM = toMins(a.time);
    if (nowM < arriveM - lead) { out.waiting++; continue; }
    const ids = list.map((x) => x.id);
    // Past the arrival time. With no time from the guest (only the check-in
    // time), or a booking confirmed only after that time had passed, the guest
    // is still on their way: tell the guard straight away. Only an arrival time
    // the guest gave, for a booking confirmed in good time, is given up once
    // it's over an hour past (the server was down when it was due).
    const confirmedM = (() => { const t = list[0].confirmedAt || list[0].createdAt; return t && todaySAST(new Date(t)) === iso ? minsSAST(new Date(t)) : -1; })();
    if (nowM > arriveM + TOO_LATE_MINS && a.given && confirmedM <= arriveM + TOO_LATE_MINS) {
      // Too late to help: mark it so it isn't sent later in the day.
      await prisma.booking.updateMany({ where: { id: { in: ids } }, data: { securityNotifiedAt: new Date(), securityNoticeStatus: 'too_late' } }).catch(() => {});
      out.skipped++; continue;
    }
    const res = await send(p, list, nowM);
    if (res.ok) {
      // Sent to at least one guard; say so if the other number failed.
      const status = res.failed.length ? `sent (not to ${res.failed.map((f) => f.to).join(', ')})` : 'sent';
      await prisma.booking.updateMany({ where: { id: { in: ids } }, data: { securityNotifiedAt: new Date(), securityNoticeStatus: status } }).catch(() => {});
      out.sent++;
    } else {
      // Not retried (it would repeat every few minutes); the booking shows why.
      const why = res.skipped === 'bad_number' ? 'failed: the security number looks wrong' : `failed: ${oneLine(res.error || res.skipped || 'unknown', 200)}`;
      await prisma.booking.updateMany({ where: { id: { in: ids } }, data: { securityNotifiedAt: new Date(), securityNoticeStatus: why } }).catch(() => {});
      out.failed++;
      console.error('[security-notice] not sent', p.name, res.skipped || res.code || res.error);
    }
  }
  return out;
}

// "Send a test" from the Listings page: a sample arrival to this building's guard.
async function sendTest(property) {
  if (!wa.enabled()) return { ok: false, error: 'WhatsApp isn’t set up on the server yet.' };
  if (!property.securityPhone) return { ok: false, error: 'Add the security number first.' };
  const sample = {
    guestName: 'Test Guest (sample, no one is arriving)', guestPhone: '082 000 0000', guestCount: 2,
    arrivalTime: '15:00', unit: { name: 'TEST', checkInTime: null, property },
  };
  return send(property, [sample]);
}

module.exports = { run, sendTest, buildMessage, arrivalOf, DEFAULT_LEAD_MINS };
