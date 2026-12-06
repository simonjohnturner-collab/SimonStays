// A host's "Getting started" checklist: the steps to get a listing live and
// running smoothly, each ticked off from what's actually set up. Shown on Today
// until every required step is done (so a step added later shows existing hosts
// what they're missing). The public guide (/host/guide) has more detail.
const express = require('express');
const prisma = require('../lib/prisma');
const { authHost } = require('../middleware/auth');

const router = express.Router();
router.use(authHost);

const isCleaner = (p) => /clean/i.test(p.role || '');

// GET /onboarding — the steps, in order, with whether each is done.
router.get('/', async (req, res, next) => {
  try {
    const hostId = req.hostId;
    const [host, props, biller, providers, schedules, documents, lockProvider, bubbles, cleanReports, unreviewedCleans] = await Promise.all([
      prisma.host.findUnique({ where: { id: hostId }, select: { contactPhone: true } }),
      prisma.property.findMany({
        where: { hostId, kind: 'stay' },
        select: { description: true, latitude: true, houseRules: true, defaultCleaner: true, cleanRateCents: true, _count: { select: { photos: true } },
          units: { select: { pricingGroupId: true, wifiName: true, accessMethod: true, lockDeviceId: true,
            _count: { select: { photos: true, channels: { where: { importUrl: { not: null } } } } } } } },
      }),
      prisma.billerProfile.findUnique({ where: { hostId }, select: { bankName: true, accountNumber: true } }),
      prisma.serviceProvider.findMany({ where: { hostId }, select: { name: true, role: true, phone: true } }),
      prisma.messageSchedule.count({ where: { hostId } }),
      prisma.document.count({ where: { hostId } }),
      prisma.lockProvider.findUnique({ where: { hostId }, select: { id: true } }),
      prisma.bubbleMember.count({ where: { hostId } }),
      prisma.formSubmission.count({ where: { hostId, type: 'clean' } }),
      prisma.formSubmission.count({ where: { hostId, type: 'clean', status: 'new' } }),
    ]);
    const units = props.flatMap((p) => p.units);
    const photos = props.reduce((n, p) => n + p._count.photos + p.units.reduce((m, u) => m + u._count.photos, 0), 0);
    const cleaners = providers.filter(isCleaner);
    const cleanerNames = new Set(cleaners.map((c) => c.name));
    const all = (xs, f) => xs.length > 0 && xs.every(f);

    const steps = [
      // Your listing
      { key: 'property', title: 'Add your property and its units', how: 'A property is the building or house; each unit is one place guests book.', to: '/listings', done: units.length > 0 },
      { key: 'photos', title: 'Upload your photos', how: 'Bright, landscape photos of every room. Star your best one as the cover.', to: '/listings', done: photos >= 5 },
      { key: 'describe', title: 'Describe it and drop the map pin', how: 'What’s special, what’s nearby, then click the map to place your pin.', to: '/listings', done: props.some((p) => (p.description || '').trim().length >= 80 && p.latitude != null) },
      { key: 'arrival', title: 'Add Wi-Fi and how guests get in', how: 'Each unit’s Wi-Fi name and password, and how guests get in: lockbox, smart lock or garage remote. Check your check-in and check-out times too.', to: '/listings', done: all(units, (u) => u.wifiName && u.accessMethod) },
      { key: 'rules', title: 'Add your house rules', how: 'Smoking, parties, quiet hours, extra guests. Guests see them before they book.', to: '/listings', done: all(props, (p) => (p.houseRules || '').trim().length > 0) },
      // Prices and availability
      { key: 'pricing', title: 'Set your prices', how: 'Create a pricing group (nightly rate, cleaning, discounts, deposit, minimum nights) and assign your units.', to: '/listings/pricing', done: all(units, (u) => u.pricingGroupId) },
      { key: 'calendar', title: 'Link your Airbnb calendar', how: 'Paste each unit’s Airbnb calendar link, so a night sold there closes here. Block any nights you don’t want to rent on the calendar.', to: '/listings', done: all(units, (u) => u._count.channels > 0) },
      // Money
      { key: 'bank', title: 'Add your bank details', how: 'So we can pay you out, and so they show on your invoices.', to: '/money/billing', done: !!(biller && (biller.bankName || biller.accountNumber)) },
      // Your team
      { key: 'phone', title: 'Add your phone number', how: 'New bookings, changes, cancellations and payments are sent to you on WhatsApp.', to: '/settings', done: !!(host && (host.contactPhone || '').trim()) },
      { key: 'cleaners', title: 'Add your cleaners with their phone numbers', how: 'They get a WhatsApp reminder the night before each checkout, so add a number for each one.', to: '/team', done: all(cleaners, (c) => (c.phone || '').trim()) },
      { key: 'defaultCleaner', title: 'Choose a cleaner for each property', how: 'They clean every checkout there unless you choose someone else on a booking.', to: '/listings', done: all(props, (p) => p.defaultCleaner && cleanerNames.has(p.defaultCleaner)) },
      { key: 'cleanRate', title: 'Set what your cleaner is paid per clean', how: 'So you can see what each clean costs and what you owe your cleaners.', to: '/team', done: all(props, (p) => p.cleanRateCents != null) },
      // Guests
      { key: 'messages', title: 'Set up guest messages', how: 'A welcome, check-in details and your guestbook link, sent automatically.', to: '/inbox/scheduled', done: schedules > 0 },
      { key: 'documents', title: 'Add house documents (optional)', how: 'House manual, appliance guides or directions, sent to guests before they arrive.', to: '/listings/documents', done: documents > 0, optional: true },
      { key: 'locks', title: 'Connect your smart lock (optional)', how: 'Guests get their own access code for their stay, with no keys to hand over.', to: '/listings/locks', done: !!lockProvider || units.some((u) => u.lockDeviceId), optional: true },
      { key: 'bubble', title: 'Join a pricing bubble (optional)', how: 'Your price rises when the area is busy and drops when it’s quiet.', to: '/listings/bubbles', done: bubbles > 0, optional: true },
      // After your first stays
      { key: 'reports', title: 'Review your cleaning reports', how: 'After each checkout your cleaner sends photos and notes. Check them and fix anything they flag.', to: '/reports', done: cleanReports > 0 && unreviewedCleans === 0, optional: true },
    ];
    res.json({ steps, done: steps.filter((s) => !s.optional).every((s) => s.done) });
  } catch (e) { next(e); }
});

module.exports = router;
