// Service providers the host works with — cleaners, electricians, plumbers,
// handymen, etc. Cleaners here also feed the checkout-cleaner dropdowns.
const express = require('express');
const prisma = require('../lib/prisma');
const { authHost } = require('../middleware/auth');

const router = express.Router();
router.use(authHost);

function fmt(p) {
  return {
    id: p.id, name: p.name, role: p.role, phone: p.phone || '', notes: p.notes || '', propertyIds: Array.isArray(p.propertyIds) ? p.propertyIds : [],
    goTo: !!p.goTo, // the host's go-to person for this trade (repairs suggest them first)
    // Confirmed by the cleaner in their report's helper chat.
    language: p.language || null, languageName: p.languageName || null, languageConfirmedAt: p.languageConfirmedAt || null,
  };
}
function clean(b) {
  return {
    name: String(b.name || '').trim(),
    role: String(b.role || 'Cleaner').trim() || 'Cleaner',
    phone: b.phone ? String(b.phone).trim() : null,
    notes: b.notes ? String(b.notes).trim() : null,
    propertyIds: Array.isArray(b.propertyIds) ? b.propertyIds.filter(Boolean) : [],
  };
}

router.get('/', async (req, res) => {
  const rows = await prisma.serviceProvider.findMany({ where: { hostId: req.hostId }, orderBy: [{ role: 'asc' }, { name: 'asc' }] });
  res.json({ providers: rows.map(fmt) });
});

router.post('/', async (req, res) => {
  const data = clean(req.body || {});
  if (!data.name) return res.status(400).json({ error: 'name_required' });
  const p = await prisma.serviceProvider.create({ data: { hostId: req.hostId, ...data } });
  res.status(201).json({ provider: fmt(p) });
});

router.put('/:id', async (req, res) => {
  const existing = await prisma.serviceProvider.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true } });
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const data = clean(req.body || {});
  if (!data.name) return res.status(400).json({ error: 'name_required' });
  const p = await prisma.serviceProvider.update({ where: { id: existing.id }, data });
  res.json({ provider: fmt(p) });
});

// POST /providers/:id/goto — make this the go-to person for their trade (or unset it).
router.post('/:id/goto', async (req, res) => {
  const p = await prisma.serviceProvider.findFirst({ where: { id: req.params.id, hostId: req.hostId } });
  if (!p) return res.status(404).json({ error: 'not_found' });
  const on = !p.goTo;
  if (on) await prisma.serviceProvider.updateMany({ where: { hostId: req.hostId, role: p.role, goTo: true }, data: { goTo: false } });
  const u = await prisma.serviceProvider.update({ where: { id: p.id }, data: { goTo: on } });
  res.json({ provider: fmt(u) });
});

// GET /providers/repairs — repair jobs Simon found in reports (utils/repairs), newest first.
router.get('/repairs', async (req, res) => {
  const repairs = require('../utils/repairs');
  const jobs = await prisma.repairJob.findMany({ where: { hostId: req.hostId }, orderBy: { createdAt: 'desc' }, take: 40 });
  const units = await prisma.unit.findMany({ where: { id: { in: [...new Set(jobs.map((j) => j.unitId).filter(Boolean))] } }, select: { id: true, name: true, property: { select: { name: true } } } });
  const at = new Map(units.map((u) => [u.id, `${u.property.name} · Unit ${u.name}`]));
  res.json({ jobs: jobs.map((j) => ({
    id: j.id, issue: j.issue, trade: j.trade, urgent: j.urgent, status: j.status, where: at.get(j.unitId) || '',
    providerName: j.providerName, scheduledFor: j.scheduledFor, createdAt: j.createdAt, link: repairs.hostLink(j),
  })) });
});

router.delete('/:id', async (req, res) => {
  const existing = await prisma.serviceProvider.findFirst({ where: { id: req.params.id, hostId: req.hostId }, select: { id: true } });
  if (!existing) return res.status(404).json({ error: 'not_found' });
  await prisma.serviceProvider.delete({ where: { id: existing.id } });
  res.json({ ok: true });
});

module.exports = router;
