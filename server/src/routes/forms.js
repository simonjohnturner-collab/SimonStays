// Admin (auth) API for Forms: design the questions (one Damage form + any
// number of Checkout-clean forms, each scoped to a set of units) and
// review/search the completed submissions.
const express = require('express');
const prisma = require('../lib/prisma');
const { authHost } = require('../middleware/auth');
const { defaultTemplate } = require('../utils/formDefaults');

const router = express.Router();
router.use(authHost);

// ---- Form design ----

// GET /forms/templates → the single Damage form + all Clean forms.
router.get('/templates', async (req, res) => {
  const all = await prisma.formTemplate.findMany({ where: { hostId: req.hostId }, orderBy: { createdAt: 'asc' } });
  const damage = all.find((t) => t.type === 'damage') || { ...defaultTemplate('damage'), id: null, name: 'Damage report', unitIds: [], hostId: req.hostId, unsaved: true };
  const repair = all.find((t) => t.type === 'repair') || { ...defaultTemplate('repair'), id: null, name: 'Repair report', unitIds: [], hostId: req.hostId, unsaved: true };
  const cleanForms = all.filter((t) => t.type === 'clean');
  res.json({ damage, repair, cleanForms });
});

// PUT /forms/templates/repair — upsert the single repair (contractor) form.
router.put('/templates/repair', async (req, res) => {
  const b = req.body || {};
  const data = {
    title: b.title || defaultTemplate('repair').title,
    description: b.description || null,
    fields: Array.isArray(b.fields) ? b.fields : [],
    active: b.active !== false,
  };
  const existing = await prisma.formTemplate.findFirst({ where: { hostId: req.hostId, type: 'repair' } });
  const template = existing
    ? await prisma.formTemplate.update({ where: { id: existing.id }, data })
    : await prisma.formTemplate.create({ data: { hostId: req.hostId, type: 'repair', name: 'Repair report', unitIds: [], ...data } });
  res.json({ template });
});

// PUT /forms/templates/damage — upsert the single damage form.
router.put('/templates/damage', async (req, res) => {
  const b = req.body || {};
  const data = {
    title: b.title || defaultTemplate('damage').title,
    description: b.description || null,
    fields: Array.isArray(b.fields) ? b.fields : [],
    active: b.active !== false,
  };
  const existing = await prisma.formTemplate.findFirst({ where: { hostId: req.hostId, type: 'damage' } });
  const template = existing
    ? await prisma.formTemplate.update({ where: { id: existing.id }, data })
    : await prisma.formTemplate.create({ data: { hostId: req.hostId, type: 'damage', name: 'Damage report', unitIds: [], ...data } });
  res.json({ template });
});

// POST /forms/clean-forms — create a checkout-clean form.
router.post('/clean-forms', async (req, res) => {
  const b = req.body || {};
  const template = await prisma.formTemplate.create({
    data: {
      hostId: req.hostId, type: 'clean',
      name: b.name || 'Checkout clean',
      unitIds: Array.isArray(b.unitIds) ? b.unitIds : [],
      title: b.title || 'Checkout clean report',
      description: b.description || null,
      fields: Array.isArray(b.fields) ? b.fields : [],
      active: b.active !== false,
    },
  });
  res.status(201).json({ template });
});

// PUT /forms/clean-forms/:id — update a checkout-clean form.
router.put('/clean-forms/:id', async (req, res) => {
  const existing = await prisma.formTemplate.findFirst({ where: { id: req.params.id, hostId: req.hostId, type: 'clean' } });
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const data = {};
  if ('name' in b) data.name = b.name || 'Checkout clean';
  if ('unitIds' in b) data.unitIds = Array.isArray(b.unitIds) ? b.unitIds : [];
  if ('title' in b) data.title = b.title || 'Checkout clean report';
  if ('description' in b) data.description = b.description || null;
  if ('fields' in b) data.fields = Array.isArray(b.fields) ? b.fields : [];
  if ('active' in b) data.active = b.active !== false;
  const template = await prisma.formTemplate.update({ where: { id: existing.id }, data });
  res.json({ template });
});

// DELETE /forms/clean-forms/:id
router.delete('/clean-forms/:id', async (req, res) => {
  const existing = await prisma.formTemplate.findFirst({ where: { id: req.params.id, hostId: req.hostId, type: 'clean' }, select: { id: true } });
  if (!existing) return res.status(404).json({ error: 'not_found' });
  await prisma.formTemplate.delete({ where: { id: existing.id } });
  res.json({ ok: true });
});

// ---- Submissions (search + review) ----

router.get('/submissions', async (req, res) => {
  const { type, propertyId, unitId, status, q } = req.query;
  const where = { hostId: req.hostId };
  if (type) where.type = type;
  if (propertyId) where.propertyId = propertyId;
  // A repair can cover several units (answers.units[]), so match those too.
  if (unitId) where.AND = [{ OR: [{ unitId }, { answers: { path: ['units'], array_contains: [{ unitId }] } }] }];
  // Hide "incomplete" submissions (created but never finalised — required photos
  // didn't upload) unless explicitly requested.
  if (status) where.status = status; else where.status = { not: 'incomplete' };
  if (q && q.trim()) {
    const term = q.trim();
    where.OR = [
      { submitterName: { contains: term, mode: 'insensitive' } },
      { submitterContact: { contains: term, mode: 'insensitive' } },
    ];
  }
  const subs = await prisma.formSubmission.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: { property: { select: { name: true } }, unit: { select: { name: true } }, _count: { select: { photos: true } } },
    take: Math.min(Number(req.query.limit) || 300, 300),
  });
  res.json({ submissions: subs.map(fmtSub) });
});

router.get('/submissions/:id', async (req, res) => {
  const sub = await prisma.formSubmission.findFirst({
    where: { id: req.params.id, hostId: req.hostId },
    include: {
      property: { select: { name: true, cleanRateCents: true } },
      unit: { select: { name: true } },
      photos: { select: { id: true, fieldId: true, filename: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!sub) return res.status(404).json({ error: 'not_found' });

  // Damage↔repair tie-up: for a repair, the issue it resolves; for a damage, the
  // repair (if any) that resolved it.
  let resolvesInfo = null, resolvedBy = null;
  if (sub.type === 'repair' && sub.resolvesSubmissionId) {
    const d = await prisma.formSubmission.findFirst({
      where: { id: sub.resolvesSubmissionId, hostId: req.hostId },
      include: { property: { select: { name: true } }, unit: { select: { name: true } } },
    });
    if (d) resolvesInfo = { id: d.id, date: d.createdAt, where: fmtWhere(d), summary: firstIssueText(d) };
  }
  if (sub.type === 'damage') {
    const rep = await prisma.formSubmission.findFirst({ where: { hostId: req.hostId, type: 'repair', resolvesSubmissionId: sub.id }, orderBy: { createdAt: 'desc' } });
    if (rep) resolvedBy = { id: rep.id, date: rep.createdAt, submitterName: rep.submitterName, amountCents: moneyToCents(rep.answers && rep.answers.rp_amount) };
  }

  // A clean: the guests' damage reports for that stay. A damage report: its booking.
  const gr = require('../utils/guestReports');
  let guestReports = [], booking = null;
  try {
    if (sub.type === 'clean') guestReports = await gr.reportsForBooking(await gr.bookingForClean(sub));
    // (Reports sent before bookings were linked: work the booking out now, from the unit, date and name.)
    const bookingId = sub.type === 'damage' && sub.answers && !sub.answers._fromHelper
      ? (sub.answers._booking || await gr.bookingForDamage({ hostId: req.hostId, unitId: sub.unitId, date: sub.answers.date, name: sub.submitterName, ref: sub.answers.bookingRef }))
      : null;
    if (bookingId) {
      const bk = await prisma.booking.findUnique({ where: { id: bookingId }, include: { unit: { include: { property: { select: { name: true } } } } } });
      if (bk) booking = { id: bk.id, guestName: bk.guestName, ref: bk.ref || bk.resCode || null, place: [bk.unit?.property?.name, bk.unit?.name].filter(Boolean).join(' · '), checkIn: bk.checkIn, checkOut: bk.checkOut, source: bk.source };
    }
  } catch (e) { console.error('[guest-report] lookup failed', sub.id, e.message); }
  res.json({ submission: {
    ...fmtSub(sub), answers: sub.answers, photos: sub.photos, guestReports, booking,
    purchaseSummary: sub.purchaseSummary, purchaseStatus: sub.purchaseStatus, purchaseError: sub.purchaseError,
    reimbursedCents: sub.reimbursedCents, reimbursements: sub.reimbursements, cleanerFeeCents: sub.cleanerFeeCents,
    propertyCleanRateCents: sub.property ? sub.property.cleanRateCents : null,
    resolvesSubmissionId: sub.resolvesSubmissionId, resolvesInfo, resolvedBy,
  } });
});

// GET /forms/submissions/:id/history?limit=6 — this report and the earlier ones
// of the same kind for the same unit (newest first), with answers and photo ids,
// so the host can line them up and see when something (a fob, a remote) went missing.
router.get('/submissions/:id/history', async (req, res) => {
  const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true, unitId: true, type: true, createdAt: true } });
  if (!sub) return res.status(404).json({ error: 'not_found' });
  if (!sub.unitId) return res.json({ submissions: [], more: false });
  const limit = Math.min(Math.max(Number(req.query.limit) || 6, 2), 30);
  const rows = await prisma.formSubmission.findMany({
    where: { hostId: req.hostId, unitId: sub.unitId, type: sub.type, status: { not: 'incomplete' }, createdAt: { lte: sub.createdAt } },
    orderBy: { createdAt: 'desc' },
    take: limit + 1,
    include: {
      property: { select: { name: true } }, unit: { select: { name: true } },
      photos: { select: { id: true, fieldId: true, filename: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  res.json({
    more: rows.length > limit,
    submissions: rows.slice(0, limit).map((s) => ({ ...fmtSub(s), answers: s.answers, photos: s.photos })),
  });
});

// POST /forms/submissions/:id/analyze — (re)read this submission's purchase
// receipt with the AI analyzer and return the fresh summary. Runs inline so the
// admin button gets a result; a few seconds is fine for a manual action.
router.post('/submissions/:id/analyze', async (req, res) => {
  const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true } });
  if (!sub) return res.status(404).json({ error: 'not_found' });
  const { analyzePurchase, enabled } = require('../utils/purchaseAnalyzer');
  if (!enabled()) return res.status(400).json({ error: 'no_key', message: 'AI receipt reading is off — set ANTHROPIC_API_KEY in the server environment to enable it.' });
  // A manual run also resets the automatic retry budget.
  await prisma.formSubmission.update({ where: { id: sub.id }, data: { purchaseAttempts: 0 } });
  await analyzePurchase(sub.id);
  const fresh = await prisma.formSubmission.findFirst({ where: { id: sub.id, hostId: req.hostId }, select: { purchaseSummary: true, purchaseStatus: true, purchaseError: true } });
  res.json({ purchaseSummary: fresh && fresh.purchaseSummary, purchaseStatus: fresh && fresh.purchaseStatus, purchaseError: fresh && fresh.purchaseError });
});

router.patch('/submissions/:id', async (req, res) => {
  const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true } });
  if (!sub) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const data = {};
  if ('status' in b) data.status = b.status;
  const money = (v) => (v === '' || v == null ? null : Math.max(0, Math.round(Number(v))));
  if ('reimbursedCents' in b) data.reimbursedCents = money(b.reimbursedCents);
  if ('cleanerFeeCents' in b) data.cleanerFeeCents = money(b.cleanerFeeCents);
  // Several part-payments across the day. Store the list and keep reimbursedCents
  // as the running sum so all the existing settlement maths still works.
  if ('reimbursements' in b) {
    const list = Array.isArray(b.reimbursements) ? b.reimbursements : [];
    const clean = list
      .map((r) => ({
        amountCents: money(r && r.amountCents),
        note: (r && typeof r.note === 'string') ? r.note.trim().slice(0, 200) : null,
        at: (r && r.at) || new Date().toISOString(),
      }))
      .filter((r) => r.amountCents != null && r.amountCents > 0);
    data.reimbursements = clean;
    data.reimbursedCents = clean.reduce((a, r) => a + r.amountCents, 0);
  }

  // Link/unlink a repair to the damage report it resolves (marks that damage resolved).
  let linkDamageId = null;
  if ('resolvesSubmissionId' in b) {
    if (b.resolvesSubmissionId) {
      const dmg = await prisma.formSubmission.findFirst({ where: { id: b.resolvesSubmissionId, hostId: req.hostId, type: 'damage' }, select: { id: true } });
      data.resolvesSubmissionId = dmg ? dmg.id : null;
      linkDamageId = dmg ? dmg.id : null;
    } else {
      data.resolvesSubmissionId = null;
    }
  }
  const updated = await prisma.formSubmission.update({ where: { id: sub.id }, data });
  if (linkDamageId) await prisma.formSubmission.update({ where: { id: linkDamageId }, data: { status: 'resolved' } }).catch(() => {});
  res.json({ submission: { id: updated.id, status: updated.status, reimbursedCents: updated.reimbursedCents, reimbursements: updated.reimbursements, cleanerFeeCents: updated.cleanerFeeCents, resolvesSubmissionId: updated.resolvesSubmissionId } });
});

router.delete('/submissions/:id', async (req, res) => {
  const sub = await prisma.formSubmission.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true } });
  if (!sub) return res.status(404).json({ error: 'not_found' });
  await prisma.formSubmission.delete({ where: { id: sub.id } });
  res.json({ ok: true });
});

function fmtWhere(s) {
  return `${s.property ? s.property.name : ''}${s.unit ? ' · ' + s.unit.name : ''}`.trim() || null;
}
function firstIssueText(s) {
  const list = s.answers && Array.isArray(s.answers.issues) ? s.answers.issues : [];
  const desc = list.map((i) => (i && i.description ? String(i.description) : '')).filter(Boolean).join('; ');
  return desc || (s.answers && (s.answers.d_what || '')) || '(no description)';
}
function moneyToCents(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function fmtSub(s) {
  return {
    id: s.id, type: s.type, status: s.status, templateId: s.templateId,
    propertyId: s.propertyId, propertyName: s.property ? s.property.name : null,
    unitId: s.unitId, unitName: s.unit ? s.unit.name : null,
    submitterName: s.submitterName, submitterContact: s.submitterContact,
    photoCount: s._count ? s._count.photos : (s.photos ? s.photos.length : 0),
    // Issue descriptions (damage reports only) so the summary view can list
    // what needs fixing without loading each submission's full detail.
    issues: s.type === 'damage' && s.answers && Array.isArray(s.answers.issues)
      ? s.answers.issues.filter((i) => s.status === 'resolved' || !(i && i.resolvedAt)).map((i) => (i && i.description ? String(i.description) : '')).filter(Boolean)
      : null,
    createdAt: s.createdAt,
  };
}

module.exports = router;
