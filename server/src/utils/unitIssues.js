// The open issues in a unit: guests' damage reports (and issues logged through the
// cleaning helper) not yet resolved, plus repairs still open from earlier cleaners'
// reports. Shown at the top of the cleaner's report so she knows what to check, and
// on the host's Cleaning tab so Simon can close what's already fixed first. Either of
// them can mark one fixed (handoffs.markFixed, which also closes its repair jobs).
// Ids: damage:<report id>:<issue no> | repair:<repair job id>.
const prisma = require('../lib/prisma');

const SINCE_DAYS = 120;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

async function openIssues({ hostId, unitId }, db = prisma) {
  if (!hostId || !unitId) return [];
  const { OPEN } = require('./repairs');
  const since = new Date(Date.now() - SINCE_DAYS * 864e5);
  const [subs, repairs] = await Promise.all([
    db.formSubmission.findMany({
      where: { hostId, unitId, type: 'damage', status: { notIn: ['resolved', 'incomplete'] }, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, createdAt: true, answers: true },
    }),
    db.repairJob.findMany({
      where: { hostId, unitId, status: { in: OPEN }, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' }, take: 20,
      select: { id: true, issue: true, detail: true, source: true, submissionId: true, status: true, scheduledFor: true, providerName: true, trade: true, createdAt: true },
    }),
  ]);
  const repairNote = (r) => r.status === 'scheduled' && r.scheduledFor
    ? `${r.providerName || r.trade} booked for ${new Date(r.scheduledFor).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', timeZone: 'Africa/Johannesburg' })}`
    : r.status === 'sent' ? `${r.providerName || r.trade} asked to fix it` : 'Waiting for a repair';
  const out = [];
  for (const s of subs) {
    const a = s.answers || {};
    const list = Array.isArray(a.issues) ? a.issues : [];
    const linked = repairs.filter((r) => r.submissionId === s.id);
    const by = a._fromHelper ? 'cleaner' : 'guest';
    const repair = linked.length ? repairNote(linked[0]) : null;
    let any = false;
    list.forEach((i, n) => {
      if (!i || !String(i.description || '').trim()) return;
      any = true;
      if (i.resolvedAt) return;
      out.push({ id: `damage:${s.id}:${n}`, text: clip(i.description, 300), by, date: s.createdAt, repair });
    });
    // An older report with one description and no issue list.
    if (!any && String(a.d_what || '').trim()) out.push({ id: `damage:${s.id}:0`, text: clip(a.d_what, 300), by, date: s.createdAt, repair });
  }
  const seen = new Set(subs.map((s) => s.id));
  for (const r of repairs) {
    if (r.submissionId && seen.has(r.submissionId)) continue;
    if (r.source === 'damage' && r.submissionId) continue; // its report was already resolved
    out.push({ id: `repair:${r.id}`, text: clip(r.issue + (r.detail ? ': ' + r.detail : ''), 300), by: r.source === 'clean' ? 'cleaner' : 'guest', date: r.createdAt, repair: repairNote(r) });
  }
  return out.slice(0, 12);
}

// Mark one of a unit's open issues fixed. Only ids that are open in that unit.
async function markFixed({ hostId, unitId }, id, note, db = prisma) {
  const open = await openIssues({ hostId, unitId }, db);
  const issue = open.find((i) => i.id === String(id || ''));
  if (!issue) return { ok: false, error: 'not_open' };
  const r = await require('./handoffs').markFixed(hostId, [issue.id], note || null, db);
  return { ok: true, issue, result: r.result };
}

module.exports = { openIssues, markFixed };
