// The host's list of cleaner names, used to populate dropdowns on the booking
// editor and the checkout-clean form.
const express = require('express');
const prisma = require('../lib/prisma');
const { authHost } = require('../middleware/auth');

const router = express.Router();
router.use(authHost);

router.get('/', async (req, res) => {
  // Cleaner names now come from the ServiceProvider directory (role = Cleaner);
  // falls back to the legacy Host.cleaners list if none exist yet.
  const providers = await prisma.serviceProvider.findMany({ where: { hostId: req.hostId, role: 'Cleaner' }, orderBy: { name: 'asc' }, select: { name: true } });
  if (providers.length) return res.json({ cleaners: providers.map((p) => p.name) });
  const host = await prisma.host.findUnique({ where: { id: req.hostId }, select: { cleaners: true } });
  res.json({ cleaners: Array.isArray(host?.cleaners) ? host.cleaners : [] });
});

// GET /cleaners/day?date=YYYY-MM-DD — every clean that day (checkout and in-stay),
// with the cleaner, guest, expected start time and notes. Defaults to today (SAST).
router.get('/day', async (req, res, next) => {
  try {
    const jobs = require('../utils/cleaningJobs');
    const q = String(req.query.date || '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : jobs.todaySAST();
    const list = await jobs.jobsForDay(date, { hostId: req.hostId });
    // The host's "Try as cleaner": the same report, saving and sending nothing.
    list.forEach((j) => { j.practiceLink = jobs.practiceLink(j.key); });
    // The known issues each cleaner will see at the top of her report, so Simon can
    // close what's already fixed before she gets there.
    const { openIssues } = require('../utils/unitIssues');
    const byUnit = {};
    for (const j of list) {
      if (!j.unitId) { j.issues = []; continue; }
      if (!byUnit[j.unitId]) byUnit[j.unitId] = openIssues({ hostId: req.hostId, unitId: j.unitId }).catch(() => []);
      j.issues = await byUnit[j.unitId];
    }
    // Water or power outages at each unit that day.
    const outs = await require('../utils/outages').forUnits(list.map((j) => j.unitId), date).catch(() => ({}));
    list.forEach((j) => { j.outages = (j.unitId && outs[j.unitId]) || []; });
    res.json({ date, today: jobs.todaySAST(), jobs: list });
  } catch (e) { next(e); }
});

// POST /cleaners/issues/fixed { unitId, id } — Simon closes a known issue from the
// Cleaning tab (it's already been fixed), so the cleaner isn't asked about it.
router.post('/issues/fixed', async (req, res, next) => {
  try {
    const unitId = String((req.body && req.body.unitId) || ''), id = String((req.body && req.body.id) || '');
    const r = await require('../utils/unitIssues').markFixed({ hostId: req.hostId, unitId }, id, 'Marked fixed by the host on the Cleaning tab');
    if (!r.ok) return res.status(409).json({ error: r.error, message: 'That issue is already closed.' });
    res.json({ ok: true, id, result: r.result });
  } catch (e) { next(e); }
});

// GET /cleaners/job/:key — one clean as the cleaner fills it in: arrival, the report
// so far (typed answers also in English), photos, follow-up questions and replies,
// and her own questions. For the live view on the Cleaners tab.
router.get('/job/:key', async (req, res, next) => {
  try {
    const jobs = require('../utils/cleaningJobs');
    const found = await jobs.jobByKey(String(req.params.key));
    if (!found || found.job.hostId !== req.hostId) return res.status(404).json({ error: 'not_found' });
    const job = found.job;
    const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key } });
    const draft = (row && row.draft) || null;
    const photos = await prisma.photo.findMany({ where: { cleanJobKey: job.key }, select: { id: true, fieldId: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
    // Typed answers in another language, in English for Simon (saved translations make this cheap).
    let english = {};
    if (row && row.lang && row.lang !== 'en' && draft && draft.answers) {
      const texts = Object.values(draft.answers).filter((v) => typeof v === 'string' && /\p{L}{2}/u.test(v));
      if (texts.length) english = await require('../utils/translate').translateTexts({ code: 'en', name: 'English' }, texts).catch(() => ({}));
    }
    const sub = row && row.submissionId ? row.submissionId : job.reportId ? job.reportId
      : (await prisma.formSubmission.findFirst({ where: { hostId: req.hostId, status: { not: 'incomplete' }, answers: { path: ['_job'], equals: job.key } }, select: { id: true } }))?.id || null;
    res.set('Cache-Control', 'no-store');
    res.json({
      job, today: jobs.todaySAST(),
      arrival: row ? { arrivedAt: row.arrivedAt, condition: row.condition, guests: row.guests, lang: row.lang ? { code: row.lang, name: row.langName || row.lang } : null, nudgedAt: row.nudgedAt, alertedAt: row.alertedAt } : null,
      draft, draftAt: row ? row.draftAt : null, english,
      followups: row && Array.isArray(row.followups) ? row.followups : [],
      questions: row && Array.isArray(row.chat) ? row.chat : [],
      photos, submissionId: sub,
      // The guests' damage reports for this stay (for Simon; the cleaner doesn't see them).
      guestReports: await (async () => {
        try {
          const gr = require('../utils/guestReports');
          const bk = await prisma.booking.findUnique({ where: { id: job.bookingId }, include: { unit: { include: { property: { select: { hostId: true } } } } } });
          return await gr.reportsForBooking(bk);
        } catch (e) { return []; }
      })(),
    });
  } catch (e) { next(e); }
});

// PUT /cleaners/job/:key/cleaner { cleaner } — swap the cleaner on one clean
// (checkout or in-stay) from the Cleaning tab. Empty = back to no cleaner
// (or the property's default cleaner).
router.put('/job/:key/cleaner', async (req, res, next) => {
  try {
    const jobs = require('../utils/cleaningJobs');
    const found = await jobs.jobByKey(String(req.params.key));
    if (!found || found.job.hostId !== req.hostId) return res.status(404).json({ error: 'not_found' });
    const job = found.job;
    const cleaner = String((req.body && req.body.cleaner) || '').trim() || null;
    if (job.kind === 'checkout') await prisma.booking.update({ where: { id: job.bookingId }, data: { cleaner } });
    else if (job.cleanId) await prisma.clean.update({ where: { id: job.cleanId }, data: { cleaner } });
    else return res.status(400).json({ error: 'bad_job' });
    res.json({ ok: true, cleaner });
  } catch (e) { next(e); }
});

// POST /cleaners/job/:key/clear-report — the host wipes the report she's filling in
// (e.g. an old draft on her phone was loaded into this clean). Her answers, follow-ups
// and report photos go; her arrival, how she found the unit and arrival photos stay.
// Her phone throws away its saved copy next time it talks to us, and starts blank.
router.post('/job/:key/clear-report', async (req, res, next) => {
  try {
    const jobs = require('../utils/cleaningJobs');
    const found = await jobs.jobByKey(String(req.params.key));
    if (!found || found.job.hostId !== req.hostId) return res.status(404).json({ error: 'not_found' });
    const job = found.job;
    const { DbNull } = require('@prisma/client').Prisma;
    const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key }, select: { submissionId: true } });
    if (row && row.submissionId) return res.status(409).json({ error: 'submitted', message: 'This report was already submitted. Open it from Previous reports instead.' });
    const gone = await prisma.photo.deleteMany({ where: { cleanJobKey: job.key, formSubmissionId: null, NOT: { fieldId: 'arrival_photos' } } });
    await prisma.cleanArrival.upsert({
      where: { jobKey: job.key },
      create: { jobKey: job.key, hostId: job.hostId, date: job.date, cleaner: job.cleaner, resetAt: new Date() },
      update: { draft: DbNull, draftAt: null, followups: DbNull, checks: 0, checkSig: null, resetAt: new Date() },
    });
    console.log(`[cleaners] report cleared for ${job.key} (${gone.count} photos)`);
    res.json({ ok: true, photos: gone.count });
  } catch (e) { next(e); }
});

// POST /cleaners/job/:key/whatsapp — "Send WhatsApp now": this clean's message to
// its cleaner, straight away (also if she was already told).
router.post('/job/:key/whatsapp', async (req, res, next) => {
  try {
    const jobs = require('../utils/cleaningJobs');
    const found = await jobs.jobByKey(String(req.params.key));
    if (!found || found.job.hostId !== req.hostId) return res.status(404).json({ error: 'not_found' });
    const r = await require('../utils/checkoutReminders').sendNow(found.job, found.iso);
    if (r.ok) return res.json({ ok: true, cleaner: r.cleaner });
    const why = {
      no_cleaner: 'Choose a cleaner first.',
      no_phone: `${r.cleaner || 'This cleaner'} has no WhatsApp number in Service Providers (or isn’t in it: check the spelling).`,
      whatsapp_off: 'WhatsApp isn’t set up on the server.',
    }[r.reason] || `WhatsApp didn’t go: ${r.error || r.reason || 'unknown error'}${r.code ? ` (Twilio ${r.code})` : ''}.`;
    res.status(400).json({ error: r.reason || 'send_failed', message: why });
  } catch (e) { next(e); }
});

router.put('/', async (req, res) => {
  const list = Array.isArray(req.body?.cleaners) ? req.body.cleaners.map((s) => String(s).trim()).filter(Boolean) : [];
  const host = await prisma.host.update({ where: { id: req.hostId }, data: { cleaners: list }, select: { cleaners: true } });
  res.json({ cleaners: host.cleaners });
});

module.exports = router;
