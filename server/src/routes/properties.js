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
    'areaName', 'areaDescription', 'contactName', 'contactPhone', 'contactEmail', 'defaultCleaner']
    .forEach((k) => { if (k in b) data[k] = b[k] === '' || b[k] == null ? null : String(b[k]); });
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

// DELETE /properties/:id
router.delete('/:id', requireOwnedProperty, async (req, res) => {
  await prisma.property.delete({ where: { id: req.property.id } });
  res.json({ ok: true });
});

module.exports = router;
