// Floating bookings on their last unit. A floating booking tagged with a pricing
// group (its "pool") shows on the first free unit in that group without holding
// one. When something else takes the other units (an overnight Airbnb booking, one
// the host missed), the pool can shrink to a single free unit for its dates. Then
// we put the floating booking on that unit, so it holds it before anyone else
// takes it too, and tell the host (email + WhatsApp) so they can review it.
//
// Never guesses:
//   • exactly 1 unit free, no other floating booking in the pool wanting those
//     dates                        → allocated, host told
//   • 1 unit free, but another floating booking in the pool overlaps → host
//     asked to choose (told once)
//   • no unit free                 → host warned it's overbooked (told once)
// Runs after each channel sync and every 15 minutes (index.js). Idempotent.
const prisma = require('../lib/prisma');
const { checkAvailability } = require('./sync');

const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const todaySAST = () => ymd(Date.now() + 2 * 3600e3);
const overlaps = (a, b) => a.checkIn < b.checkOut && b.checkIn < a.checkOut;
const fmt = (d) => new Date(d).toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const site = () => (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
const unitLabel = (u) => `${u.property.name} · Unit ${u.name}`;

async function freeUnits(units, b) {
  const free = [];
  for (const u of units) {
    const a = await checkAvailability(u.id, b.checkIn, b.checkOut).catch(() => ({ available: false }));
    if (a.available) free.push(u);
  }
  return free;
}

async function tellHost(b, subject, lines) {
  const text = lines.join('\n');
  const host = await prisma.host.findUnique({ where: { id: b.hostId }, select: { email: true } }).catch(() => null);
  if (host && host.email) {
    const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
    await require('./mailer').sendMail({
      to: host.email, subject,
      text: `${text}\n\nReview it on your board: ${site()}/hosting/`,
      html: `${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<p><a href="${site()}/hosting/">Review it on your board</a></p>`,
    }).catch((e) => console.error('[float] email failed', e.message));
  }
  await require('./payments').alertHost({ hostId: b.hostId }, `${subject}\n${lines.slice(1).join(' ')}`);
}

// One alert per situation: stored on the booking so a repeat run stays quiet.
async function alertOnce(b, key, subject, lines) {
  if (b.floatAlert === key) return false;
  await prisma.booking.update({ where: { id: b.id }, data: { floatAlert: key } });
  await tellHost(b, subject, lines);
  return true;
}

async function autoAllocate() {
  const today = todaySAST();
  const floating = await prisma.booking.findMany({
    where: { status: 'floating', unitId: null, pricingGroupId: { not: null }, checkOut: { gt: new Date(today + 'T00:00:00Z') } },
    orderBy: [{ checkIn: 'asc' }, { createdAt: 'asc' }],
  });
  const out = { allocated: [], choose: [], full: [] };
  if (!floating.length) return out;
  const groups = new Map();
  for (const b of floating) {
    // Taken by an earlier pass of this loop (allocated just now): skip.
    if (out.allocated.includes(b.id)) continue;
    if (!groups.has(b.pricingGroupId)) {
      groups.set(b.pricingGroupId, await prisma.pricingGroup.findUnique({
        where: { id: b.pricingGroupId },
        select: { name: true, units: { select: { id: true, name: true, property: { select: { name: true, hostId: true } } } } },
      }));
    }
    const g = groups.get(b.pricingGroupId);
    const units = g ? g.units.filter((u) => u.property.hostId === b.hostId) : [];
    if (!units.length) continue;
    const free = await freeUnits(units, b);
    const who = b.guestName || 'A guest';
    const when = `${fmt(b.checkIn)} → ${fmt(b.checkOut)}`;

    if (free.length === 0) {
      out.full.push(b.id);
      await alertOnce(b, 'full:' + ymd(b.checkIn) + ':' + ymd(b.checkOut), `⚠️ No unit left for ${who}'s floating booking`, [
        `⚠️ No unit left for a floating booking.`,
        `${who}, ${when}, is floating in ${g.name}, but every unit in ${g.name} is now booked for those dates. Please move a booking or find them another place.`,
      ]);
      continue;
    }
    if (free.length > 1) continue; // still room to spare: leave it floating
    const unit = free[0];
    const rivals = floating.filter((o) => o.id !== b.id && o.pricingGroupId === b.pricingGroupId && !out.allocated.includes(o.id) && overlaps(o, b));
    if (rivals.length) {
      out.choose.push(b.id);
      await alertOnce(b, 'choose:' + unit.id + ':' + rivals.map((r) => r.id).sort().join(','), `Floating bookings in ${g.name} need you to choose`, [
        `Floating bookings in ${g.name} need you to choose.`,
        `Only ${unitLabel(unit)} is still free for ${who}, ${when}, but ${rivals.map((r) => `${r.guestName || 'another guest'} (${fmt(r.checkIn)} → ${fmt(r.checkOut)})`).join(' and ')} also needs a unit in ${g.name} on those dates. I haven't moved either. Please allocate them yourself.`,
      ]);
      continue;
    }
    // Re-check this unit right before taking it (something may have landed since).
    const again = await checkAvailability(unit.id, b.checkIn, b.checkOut);
    if (!again.available) continue;
    const note = `Auto-allocated to Unit ${unit.name} by SimonStays on ${today}: it was the last free unit in ${g.name}.`;
    const updated = await prisma.booking.updateMany({
      where: { id: b.id, status: 'floating', unitId: null },
      data: { unitId: unit.id, status: 'confirmed', floatAlert: null, securityNotifiedAt: null, securityNoticeStatus: null, comments: b.comments ? `${b.comments}\n${note}` : note },
    });
    if (!updated.count) continue; // the host allocated it meanwhile
    out.allocated.push(b.id);
    console.log('[float] auto-allocated', b.id, '→', unitLabel(unit));
    require('./bookingConfirmed').onBookingConfirmed(b.id);
    await tellHost(b, `✅ ${who}'s floating booking is now on ${unitLabel(unit)}`, [
      `✅ Floating booking allocated for you.`,
      `${who}, ${when}, was floating in ${g.name}. Only ${unitLabel(unit)} was still free for those dates, so I've put the booking there to hold it. Please check it's right; you can move it on your board.`,
    ]);
  }
  return out;
}

let running = false;
async function run() {
  if (running) return null;
  running = true;
  try { return await autoAllocate(); }
  catch (e) { console.error('[float] auto-allocate failed', e.message); return null; }
  finally { running = false; }
}

module.exports = { autoAllocate, run };
