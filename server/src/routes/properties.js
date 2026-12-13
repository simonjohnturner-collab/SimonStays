const express = require('express');
const prisma = require('../lib/prisma');
const { authHost, requireOwnedProperty } = require('../middleware/auth');

const router = express.Router();
router.use(authHost);

// GET /properties — the host's bookable properties, with units. Township Stays
// (no units, no bookings) live on Listings and /township, not the calendar.
router.get('/', async (req, res) => {
  const properties = await prisma.property.findMany({
    where: { hostId: req.hostId, kind: 'stay' },
    include: {
      units: { orderBy: { createdAt: 'asc' }, include: { photos: { orderBy: { sort: 'asc' }, take: 1, select: { id: true } } } },
      photos: { orderBy: { sort: 'asc' }, take: 1, select: { id: true } },
    },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  });
  // Cover photo ids (for the phone calendar list) as flat fields, so the shapes
  // other screens send back on save stay the same.
  const out = properties.map(({ photos, units, ...p }) => ({
    ...p,
    coverPhotoId: photos[0]?.id || null,
    units: units.map(({ photos: up, ...u }) => ({ ...u, coverPhotoId: up[0]?.id || null })),
  }));
  res.json({ properties: out });
});

// PUT /properties/reorder { ids: [...] } — set the board order (index = position).
router.put('/reorder', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const owned = await prisma.property.findMany({ where: { id: { in: ids }, hostId: req.hostId }, select: { id: true } });
  const ownedSet = new Set(owned.map((o) => o.id));
  if (!ids.length || ids.some((id) => !ownedSet.has(id))) return res.status(400).json({ error: 'invalid_ids' });
  await prisma.$transaction(ids.map((id, i) => prisma.property.update({ where: { id }, data: { sortOrder: i } })));
  res.json({ ok: true });
});

// POST /properties { name, address, kind } — kind 'township' makes a Township Stay.
router.post('/', async (req, res) => {
  const { name, address, kind } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name_required' });
  const property = await prisma.property.create({
    data: { hostId: req.hostId, name, address: address || null, kind: kind === 'township' ? 'township' : 'stay' },
  });
  res.status(201).json({ property });
});

// PATCH /properties/:id { name, address }
router.patch('/:id', requireOwnedProperty, async (req, res) => {
  const b = req.body || {};
  const data = {
    name: b.name ?? req.property.name,
    address: b.address ?? req.property.address,
    description: b.description ?? req.property.description,
  };
  ['security', 'access', 'checkInTime', 'checkOutTime', 'backupPower', 'backupWater', 'parkingNotes', 'cancellationPolicy', 'houseRules',
    'areaName', 'areaDescription', 'contactName', 'contactPhone', 'contactEmail', 'defaultCleaner', 'securityName', 'securityPhone', 'securityPhone2']
    .forEach((k) => { if (k in b) data[k] = b[k] === '' || b[k] == null ? null : String(b[k]).trim() || null; });
  if ('securityLeadMins' in b) data.securityLeadMins = b.securityLeadMins === '' || b.securityLeadMins == null ? null : Math.min(360, Math.max(15, Math.round(Number(b.securityLeadMins)) || 120));
  // Township Stay rents, in cents.
  ['monthlyRentCents', 'weeklyRentCents', 'depositCents']
    .forEach((k) => { if (k in b) data[k] = (b[k] === '' || b[k] == null) ? null : Math.max(0, Math.round(Number(b[k]))) || null; });
  if ('tsHidden' in b) data.tsHidden = !!b.tsHidden;
  // Township Stay: the date it's available from ('YYYY-MM-DD', blank = not set).
  if ('availableFrom' in b) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(b.availableFrom || '')) ? new Date(`${b.availableFrom}T00:00:00Z`) : null;
    data.availableFrom = d && !isNaN(d) ? d : null;
  }
  ['latitude', 'longitude'].forEach((k) => { if (k in b) data[k] = (b[k] === '' || b[k] == null) ? null : Number(b[k]); });
  if ('parkingBays' in b) data.parkingBays = (b.parkingBays === '' || b.parkingBays == null) ? null : Number(b.parkingBays);
  if ('bookingMode' in b && require('../utils/bookingMode').MODES.includes(b.bookingMode)) data.bookingMode = b.bookingMode;
  if ('cleanRateCents' in b) data.cleanRateCents = (b.cleanRateCents === '' || b.cleanRateCents == null) ? null : Math.max(0, Math.round(Number(b.cleanRateCents)));
  const property = await prisma.property.update({ where: { id: req.property.id }, data });
  res.json({ property });
});

// POST /properties/:id/copy-from { fromId } — copy another of the host's listings
// into this one, so a similar unit is set up in one go: the listing details,
// photos, house documents, saved guest answers and cleaners, and its unit's
// details and prices. A property with no unit gets one (named from the listing,
// e.g. "Unit 322 - The Vantage" → "322"). Not copied: the name, bookings, the
// channel calendar links and smart-lock links. Photos and documents are added
// to any already there; nothing of this listing's is deleted.
const COPY_PROPERTY = ['description', 'latitude', 'longitude', 'security', 'access', 'checkInTime', 'checkOutTime', 'backupPower',
  'backupWater', 'parkingBays', 'parkingNotes', 'cancellationPolicy', 'houseRules', 'cleanRateCents', 'bookingMode', 'defaultCleaner'];
const COPY_UNIT = ['capacity', 'minNights', 'bedrooms', 'bathrooms', 'wifiName', 'wifiPassword', 'checkInTime', 'checkOutTime',
  'security', 'access', 'accessMethod', 'backupPower', 'backupWater', 'parkingBays', 'parkingNotes', 'description', 'pricingGroupId'];
const unitNameFrom = (propertyName) => (String(propertyName || '').match(/\b(\d{1,5}[A-Za-z]?)\b/) || [])[1] || 'Main';

// Copy photos across, skipping any already there (so copying twice doesn't double them).
async function copyPhotos(where, to, startSort) {
  const hash = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');
  const have = new Set((await prisma.photo.findMany({ where: to, select: { data: true } })).map((p) => hash(p.data)));
  const photos = await prisma.photo.findMany({ where, orderBy: { sort: 'asc' }, select: { data: true, contentType: true, filename: true } });
  let n = 0;
  for (const ph of photos) {
    if (have.has(hash(ph.data))) continue;
    await prisma.photo.create({ data: { ...to, ...ph, sort: startSort + n } });
    n++;
  }
  return n;
}
const nextSort = async (where) => ((await prisma.photo.aggregate({ where, _max: { sort: true } }))._max.sort ?? -1) + 1;

// POST /properties/:id/security-test — a sample arrival notice to this
// building's security number, to check the WhatsApp template works.
router.post('/:id/security-test', requireOwnedProperty, async (req, res, next) => {
  try {
    const r = await require('../utils/securityNotices').sendTest(req.property);
    if (!r.ok) return res.status(400).json({ error: 'not_sent', message: r.error || (r.skipped === 'bad_number' ? 'That number doesn’t look right.' : 'WhatsApp didn’t accept the message.') + (r.code ? ` (Twilio ${r.code})` : '') });
    if (r.failed && r.failed.length) return res.status(400).json({ error: 'partly_sent', message: `Sent to ${r.sentTo.join(', ')}, but not to ${r.failed.map((f) => `${f.to} (${f.res.skipped === 'bad_number' ? 'the number doesn’t look right' : f.res.code ? `Twilio ${f.res.code}` : f.res.error || 'not accepted'})`).join(', ')}.` });
    res.json({ ok: true, to: r.sentTo });
  } catch (e) { next(e); }
});

router.post('/:id/copy-from', requireOwnedProperty, async (req, res, next) => {
  try {
    const target = req.property;
    const src = await prisma.property.findFirst({
      where: { id: String(req.body?.fromId || ''), hostId: req.hostId },
      include: { units: { orderBy: { createdAt: 'asc' } } },
    });
    if (!src || src.id === target.id) return res.status(400).json({ error: 'Choose another of your listings to copy.' });
    if (src.kind !== 'stay' || target.kind !== 'stay') return res.status(400).json({ error: 'Only holiday listings can be copied.' });

    // 1. The listing's own details (the address only if this one has none yet).
    const data = {};
    COPY_PROPERTY.forEach((k) => { data[k] = src[k]; });
    if (!target.address && src.address) data.address = src.address;
    await prisma.property.update({ where: { id: target.id }, data });
    const out = { photos: 0, unitPhotos: 0, documents: 0, answers: 0, cleaners: 0, unitsCreated: [] };
    out.photos = await copyPhotos({ propertyId: src.id }, { propertyId: target.id }, await nextSort({ propertyId: target.id }));

    // 2. Units: details and prices from the source's first unit.
    const srcUnit = src.units[0] || null;
    let units = await prisma.unit.findMany({ where: { propertyId: target.id }, orderBy: { createdAt: 'asc' } });
    if (!units.length && srcUnit) {
      const u = await prisma.unit.create({ data: { propertyId: target.id, name: unitNameFrom(target.name) } });
      units = [u]; out.unitsCreated.push(u.name);
    }
    if (srcUnit) {
      const udata = {};
      COPY_UNIT.forEach((k) => { udata[k] = srcUnit[k]; });
      for (const u of units) {
        await prisma.unit.update({ where: { id: u.id }, data: udata });
        out.unitPhotos += await copyPhotos({ unitId: srcUnit.id }, { unitId: u.id }, await nextSort({ unitId: u.id }));
      }
    }

    // 3. House documents and saved answers for guests' questions (skipping any already there).
    const haveDocs = new Set((await prisma.document.findMany({ where: { propertyId: target.id }, select: { name: true } })).map((d) => d.name));
    const docs = await prisma.document.findMany({ where: { propertyId: src.id } });
    for (const d of docs) {
      if (haveDocs.has(d.name)) continue;
      await prisma.document.create({ data: { hostId: req.hostId, propertyId: target.id, name: d.name, contentType: d.contentType, sizeBytes: d.sizeBytes, data: d.data } });
      out.documents++;
    }
    const haveQs = new Set((await prisma.knowledgeEntry.findMany({ where: { propertyId: target.id }, select: { question: true } })).map((k) => k.question));
    const answers = await prisma.knowledgeEntry.findMany({ where: { propertyId: src.id } });
    for (const k of answers) {
      if (haveQs.has(k.question)) continue;
      await prisma.knowledgeEntry.create({ data: { hostId: req.hostId, propertyId: target.id, question: k.question, answer: k.answer } });
      out.answers++;
    }

    // 4. Cleaners and other team members who work at the source work here too.
    const team = await prisma.serviceProvider.findMany({ where: { hostId: req.hostId } });
    for (const p of team) {
      const ids = Array.isArray(p.propertyIds) ? p.propertyIds : [];
      if (ids.includes(src.id) && !ids.includes(target.id)) {
        await prisma.serviceProvider.update({ where: { id: p.id }, data: { propertyIds: [...ids, target.id] } });
        out.cleaners++;
      }
    }
    res.json({ ok: true, copied: out });
  } catch (e) { next(e); }
});

// DELETE /properties/:id
router.delete('/:id', requireOwnedProperty, async (req, res) => {
  await prisma.property.delete({ where: { id: req.property.id } });
  res.json({ ok: true });
});

module.exports = router;
