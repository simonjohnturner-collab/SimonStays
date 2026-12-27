/**
 * Channel import + availability.
 *  - syncUnit(unitId): pull every channel connection's iCal into the unit's
 *    bookings (idempotent upsert by externalUid; removes cancelled ones).
 *  - checkAvailability(...): does a date range clash with a booking that holds its dates?
 */
const prisma = require('../lib/prisma');
const { parseFeed, isGenericTitle, dateOnly, overlaps, HOLDS_DATES, holdsDates } = require('./ical');
const { onBookingConfirmed } = require('./bookingConfirmed');

const SOURCE_FOR = { airbnb: 'airbnb', booking: 'booking', lekkeslaap: 'lekkeslaap', other: 'import', manual: 'manual' };

async function fetchText(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Import all channel calendars for one unit. Returns a summary. */
async function syncUnit(unitId) {
  const channels = await prisma.channelConnection.findMany({
    where: { unitId, importUrl: { not: null } },
  });
  const summary = { unitId, channels: channels.length, added: 0, updated: 0, removed: 0, failed: 0 };

  // Guest names harvested from this host's Airbnb emails, keyed by reservation code.
  const unitRec = await prisma.unit.findUnique({ where: { id: unitId }, include: { property: true } });
  const hostId = unitRec?.property?.hostId;
  const nameByCode = {};
  if (hostId) {
    const lookups = await prisma.guestLookup.findMany({ where: { hostId } });
    lookups.forEach((l) => { nameByCode[l.resCode] = l.guestName; });
  }

  for (const ch of channels) {
    const source = SOURCE_FOR[ch.type] || 'import';
    let events;
    try {
      events = parseFeed(await fetchText(ch.importUrl));
    } catch (e) {
      summary.failed++;
      await prisma.channelConnection.update({
        where: { id: ch.id },
        data: { lastStatus: `error: ${e.message}`.slice(0, 200), lastSyncedAt: new Date() },
      });
      await prisma.syncLog.create({ data: { unitId, channelType: ch.type, ok: false, message: e.message } });
      continue;
    }

    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const seen = new Set();
    // Has this channel imported successfully before? If not, this is its first
    // import and every booking in it is "new" — don't alert the host for those.
    const importedBefore = !!(await prisma.syncLog.findFirst({ where: { unitId, channelType: ch.type, ok: true }, select: { id: true } }));
    let added = 0, updated = 0;
    // Every uid in this feed (current/future stays), so a stay that comes back
    // under a NEW uid can be told apart from one that's still listed.
    const feedUids = new Set(events.filter((ev) => ev.end >= startOfToday)
      .map((ev) => ev.uid || `${ch.type}|${ev.start.toISOString()}|${ev.end.toISOString()}`));
    const claimed = new Set(); // bookings already taken over by an event in this feed
    for (const ev of events) {
      // Only sync current/future stays. Past events are left entirely alone —
      // never created, updated, or (below) deleted — so completed bookings stay
      // as history and Airbnb never churns past days.
      if (ev.end < startOfToday) continue;
      const uid = ev.uid || `${ch.type}|${ev.start.toISOString()}|${ev.end.toISOString()}`;
      seen.add(uid);
      const code = ev.resCode || null;
      const guestName = resolveName(ev, code, nameByCode, ch.type);

      let existing = await prisma.booking.findUnique({
        where: { unitId_externalUid: { unitId, externalUid: uid } },
      });
      // Airbnb sometimes re-issues a stay (blocks especially) under a new uid. Keep
      // the SAME booking and just take the new uid: deleting and re-creating it
      // gave it a new id, so a booking open on the board failed to save with
      // "not_found", and its mid-stay cleans, messages and payments went with it.
      // It can come back with different dates too: Airbnb trims the nights already
      // past off a block (24-27 Dec came back as 25-27 overnight, so Aggie's clean
      // on it vanished and she was told it was cancelled). So the booking it
      // replaces is this channel's booking whose uid has left the feed and that is:
      //   - a reservation: the one with the same reservation code, whatever the dates;
      //   - a block: a block (no code) overlapping it with the same check-in or the
      //     same check-out.
      if (!existing) {
        const gone = { unitId, source, externalUid: { not: null, notIn: [...feedUids] }, checkOut: { gte: startOfToday }, id: { notIn: [...claimed] } };
        existing = await prisma.booking.findFirst({
          where: code
            ? { ...gone, resCode: code }
            : { ...gone, resCode: null, checkIn: { lt: ev.end }, checkOut: { gt: ev.start }, OR: [{ checkIn: ev.start }, { checkOut: ev.end }] },
          orderBy: { createdAt: 'desc' },
        });
      }
      if (existing) claimed.add(existing.id);
      if (existing) {
        await prisma.booking.update({
          where: { id: existing.id },
          data: {
            externalUid: uid,
            checkIn: ev.start, checkOut: ev.end,
            // keep a hand-typed name; only fill placeholders
            guestName: isPlaceholder(existing.guestName) ? guestName : existing.guestName,
            resCode: code || existing.resCode,
            comments: code ? mergeResCode(existing.comments, code) : existing.comments,
            status: 'confirmed',
            // channel bookings (esp. Airbnb) are collected up front → always paid
            paid: true, paymentStatus: 'paid',
          },
        });
        updated++;
      } else {
        // A modified reservation can arrive under a NEW uid (its old record is
        // then removed as stale). Carry over the cleaner (and a hand-typed guest
        // name) from the booking it's replacing so a sync never drops them.
        const prior = await prisma.booking.findFirst({
          where: { unitId, checkIn: ev.start, checkOut: ev.end },
          orderBy: { createdAt: 'desc' },
        });
        const created = await prisma.booking.create({
          data: {
            unitId, source, channelType: ch.type, status: 'confirmed',
            guestName: prior && !isPlaceholder(prior.guestName) ? prior.guestName : guestName,
            checkIn: ev.start, checkOut: ev.end, paid: true, paymentStatus: 'paid',
            externalUid: uid, resCode: code, comments: code ? `ResCode: ${code}` : null,
            cleaner: prior ? prior.cleaner : null,
          },
        });
        // A genuinely new reservation → tell the host. Skipped for host blocks
        // (no guest), on a channel's first import (every existing booking would
        // alert at once), and for a modified reservation replacing an earlier
        // record of the same stay.
        if (importedBefore && !prior && created.guestName !== 'Blocked') onBookingConfirmed(created.id);
        added++;
      }
    }

    // Remove this channel's bookings that vanished from the feed (cancellations),
    // but ONLY upcoming/current ones. Past bookings drop off the Airbnb feed after
    // checkout — they are completed history, not cancellations — so a booking that
    // has already checked out is never deleted. (This is what previously wiped
    // past reservations on every sync.)
    const stale = await prisma.booking.findMany({
      where: { unitId, source, externalUid: { not: null }, checkOut: { gte: startOfToday } },
      select: { id: true, externalUid: true },
    });
    const toRemove = stale.filter((b) => !seen.has(b.externalUid)).map((b) => b.id);
    if (toRemove.length) await prisma.booking.deleteMany({ where: { id: { in: toRemove } } });

    summary.added += added; summary.updated += updated; summary.removed += toRemove.length;
    await prisma.channelConnection.update({
      where: { id: ch.id },
      data: { lastStatus: `ok: +${added} ~${updated} -${toRemove.length}`, lastSyncedAt: new Date() },
    });
    await prisma.syncLog.create({
      data: { unitId, channelType: ch.type, ok: true, added, updated, removed: toRemove.length },
    });
  }
  return summary;
}

/** Sync every unit that has at least one importable channel. */
async function syncAll() {
  const units = await prisma.unit.findMany({
    where: { channels: { some: { importUrl: { not: null } } } },
    select: { id: true },
  });
  const results = [];
  for (const u of units) {
    try { results.push(await syncUnit(u.id)); }
    catch (e) { results.push({ unitId: u.id, error: e.message }); }
  }
  return results;
}

/**
 * Does [checkIn, checkOut) clash with any confirmed booking on the unit?
 * Returns { available, conflicts:[{id,guestName,source,checkIn,checkOut}] }.
 */
async function checkAvailability(unitId, checkIn, checkOut, excludeBookingId) {
  const inD = dateOnly(checkIn), outD = dateOnly(checkOut);
  if (!(outD.getTime() > inD.getTime())) {
    return { available: false, conflicts: [], error: 'check-out must be after check-in' };
  }
  // Pull candidates that could overlap, then apply half-open overlap precisely.
  const candidates = await prisma.booking.findMany({
    where: {
      unitId, ...HOLDS_DATES,
      id: excludeBookingId ? { not: excludeBookingId } : undefined,
      checkIn: { lt: outD }, checkOut: { gt: inD },
    },
  });
  // A channel can send our own block back to us as a guestless "Blocked" on the same
  // dates. That copy mustn't stop the booking it came from.
  const self = excludeBookingId ? await prisma.booking.findUnique({ where: { id: excludeBookingId } }) : null;
  const isEcho = (b) => self && holdsDates(self) && b.externalUid && b.guestName === 'Blocked'
    && dateOnly(b.checkIn).getTime() === dateOnly(self.checkIn).getTime()
    && dateOnly(b.checkOut).getTime() === dateOnly(self.checkOut).getTime();
  const conflicts = candidates
    .filter((b) => overlaps(inD, outD, b.checkIn, b.checkOut) && !isEcho(b))
    .map((b) => ({ id: b.id, guestName: b.guestName, source: b.source, checkIn: b.checkIn, checkOut: b.checkOut }));
  return { available: conflicts.length === 0, conflicts };
}

/**
 * Decide a booking's display name:
 *   1. real guest name from the email lookup (best)
 *   2. a name the channel actually put in the feed (rare)
 *   3. a reservation with unknown name  → the channel label ("Airbnb")
 *   4. no reservation code = a host block → "Blocked" (there is no guest)
 */
function resolveName(ev, code, nameByCode, type) {
  if (code && nameByCode[code]) return nameByCode[code];
  if (!isGenericTitle(ev.summary)) return ev.summary;
  if (code) return channelLabel(type);
  return 'Blocked';
}

/**
 * Re-apply harvested guest names to existing bookings (used right after an email
 * is ingested, so the board updates without waiting for the next sync).
 * Returns how many bookings were renamed.
 */
async function applyGuestNames(hostId, onlyCode) {
  const where = { hostId };
  if (onlyCode) where.resCode = onlyCode;
  const lookups = await prisma.guestLookup.findMany({ where });
  let updated = 0;
  for (const l of lookups) {
    const bookings = await prisma.booking.findMany({
      where: { resCode: l.resCode, unit: { property: { hostId } } },
    });
    for (const b of bookings) {
      if (isPlaceholder(b.guestName)) {
        await prisma.booking.update({ where: { id: b.id }, data: { guestName: l.guestName } });
        updated++;
      }
    }
  }
  return updated;
}

function channelLabel(type) {
  return ({ airbnb: 'Airbnb', booking: 'Booking.com', lekkeslaap: 'LekkeSlaap', other: 'External' })[type] || 'External';
}
function isPlaceholder(name) {
  const t = (name || '').trim().toLowerCase();
  return t === '' || ['airbnb', 'booking.com', 'lekkeslaap', 'external', 'reserved', 'blocked', 'booked'].indexOf(t) !== -1;
}
function mergeResCode(comments, code) {
  const s = comments || '';
  if (s.indexOf(code) !== -1) return s;
  if (/ResCode:\s*\S+/.test(s)) return s.replace(/ResCode:\s*\S+/, `ResCode: ${code}`);
  return (s ? `${s} | ` : '') + `ResCode: ${code}`;
}

module.exports = { syncUnit, syncAll, checkAvailability, applyGuestNames };
