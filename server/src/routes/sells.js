// SimonSells (/sells): units their hosts have put up for sale. A unit is live once
// the host has switched "For sale" on and set an asking price (Pricing tab).
// Buyers' enquiries come to SimonStays, not straight to the host.
const express = require('express');
const prisma = require('../lib/prisma');
const { authGuest, ADMIN_EMAIL } = require('../middleware/auth');
const { sendMail } = require('../utils/mailer');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const LIVE = { forSale: true, salePriceCents: { gt: 0 }, property: { kind: 'stay' } };
const PHOTOS = { select: { id: true }, orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] };
const SELECT = {
  id: true, name: true, propertyId: true, bedrooms: true, bathrooms: true, capacity: true, description: true,
  salePriceCents: true, saleMonthlyIncomeCents: true, saleNotes: true, photos: PHOTOS,
  property: { select: { name: true, address: true, description: true, photos: PHOTOS, host: { select: { name: true } } } },
};

function shape(u, full) {
  const photos = [...u.photos, ...u.property.photos].map((p) => p.id);
  const out = {
    id: u.id, propertyId: u.propertyId, name: `${u.property.name} · Unit ${u.name}`, address: u.property.address || '',
    bedrooms: u.bedrooms, bathrooms: u.bathrooms, sleeps: u.capacity,
    salePriceCents: u.salePriceCents, monthlyIncomeCents: u.saleMonthlyIncomeCents || null,
    coverPhotoId: photos[0] || null,
  };
  if (full) Object.assign(out, { photos, saleNotes: u.saleNotes || '', description: [u.description, u.property.description].filter((x) => x && x.trim()).join('\n\n') });
  return out;
}

// GET /public/sells — every unit for sale.
router.get('/', wrap(async (req, res) => {
  const units = await prisma.unit.findMany({ where: LIVE, select: SELECT, orderBy: { salePriceCents: 'asc' } });
  res.json({ listings: units.map((u) => shape(u, false)) });
}));

// GET /public/sells/:unitId — one unit for sale, with its photos and description.
router.get('/:unitId', wrap(async (req, res) => {
  const u = await prisma.unit.findFirst({ where: { ...LIVE, id: req.params.unitId }, select: SELECT });
  if (!u) return res.status(404).json({ error: 'not_found' });
  // What guests are saying: the building's star rating and latest written reviews, as on its stay listing.
  const ratings = require('../utils/ratings');
  const [rating, reviews] = await Promise.all([
    ratings.propertyRatingOf(u.propertyId).catch(() => null),
    ratings.propertyReviews(u.propertyId).catch(() => []),
  ]);
  res.json({ listing: { ...shape(u, true), rating: rating && rating.count ? { average: rating.average, count: rating.count } : null, reviews: reviews || [] } });
}));

// POST /public/sells/:unitId/enquire { phone?, message? } — a signed-in buyer is
// interested. Saved, and emailed to SimonStays.
router.post('/:unitId/enquire', authGuest, wrap(async (req, res) => {
  const u = await prisma.unit.findFirst({ where: { ...LIVE, id: req.params.unitId }, select: SELECT });
  if (!u) return res.status(404).json({ error: 'not_found', message: 'This place is no longer for sale.' });
  const acct = await prisma.guestAccount.findUnique({ where: { id: req.guestId }, select: { id: true, name: true, email: true, phone: true } });
  if (!acct) return res.status(401).json({ error: 'invalid_token' });
  const phone = String((req.body && req.body.phone) || acct.phone || '').trim().slice(0, 40);
  if (phone.replace(/\D/g, '').length < 9) return res.json({ status: 'need_phone' });
  if (!acct.phone) await prisma.guestAccount.update({ where: { id: acct.id }, data: { phone } }).catch(() => {});
  const message = String((req.body && req.body.message) || '').trim().slice(0, 2000) || null;
  // One enquiry per buyer per unit a day is plenty.
  const recent = await prisma.saleEnquiry.findFirst({ where: { unitId: u.id, guestAccountId: acct.id, createdAt: { gte: new Date(Date.now() - 864e5) } } });
  if (recent) return res.json({ status: 'sent' });
  await prisma.saleEnquiry.create({ data: { unitId: u.id, source: 'listing', guestAccountId: acct.id, name: acct.name, email: acct.email, phone, message } });
  const x = shape(u, false), rand = (c) => `R${Math.round(c / 100).toLocaleString('en-ZA')}`;
  const site = (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
  const lines = [
    `${acct.name || 'A buyer'} is interested in buying ${x.name}.`,
    `Asking price: ${rand(x.salePriceCents)}${x.monthlyIncomeCents ? ` · expected monthly rental ${rand(x.monthlyIncomeCents)} before SimonStays commission` : ''}`,
    `Host: ${u.property.host?.name || '-'}`,
    '', `Buyer: ${acct.name || '-'}`, `Phone: ${phone}`, `Email: ${acct.email}`,
    ...(message ? ['', `Their message: ${message}`] : []),
    '', `Listing: ${site}/sells/${encodeURIComponent(u.id)}`,
  ];
  sendMail({ to: ADMIN_EMAIL, replyTo: acct.email, subject: `SimonSells: ${acct.name || 'a buyer'} is interested in ${x.name}`, text: lines.join('\n') })
    .catch((e) => console.error('[sells] enquiry email failed', e.message));
  res.json({ status: 'sent' });
}));

module.exports = router;
