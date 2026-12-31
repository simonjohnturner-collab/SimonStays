// How the agents pass work to one another. Becca (the host's chat) prepares a
// handoff; nothing happens until the host approves it (the card's button, or
// "go ahead" in the chat). Then the agent whose job it is updates their own records:
//   Clement      damage reports and repair jobs: fixed, not fixed after all, new damage
//   Todd, Jeeves answering the guest questions they passed on to the host
//   any of them  a note to keep in mind (they read it with the facts of the stay)
// Every handoff is kept (AgentHandoff), with what the agent did. Everything is
// checked against the host's own data, when it's prepared and again when it's done.
const prisma = require('../lib/prisma');
const repairs = require('./repairs');
const { agentOf } = require('./agents');

const DAY = 864e5, SAST_MS = 2 * 3600e3;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const isoOf = (d) => new Date(new Date(d).getTime() + SAST_MS).toISOString().slice(0, 10);
const todaySAST = () => isoOf(Date.now());
const validIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const NAMES = { clement: 'Clement', todd: 'Todd', jeeves: 'Jeeves', becca: 'Becca' };
const ACTIONS = ['damage_resolved', 'damage_reopened', 'damage_new', 'answer_question', 'note', 'note_end'];
// An error the host can read as it is.
const plain = (m) => Object.assign(new Error(m), { plain: true });

// ---------------------------------------------------------------------------
// Clement's records: each issue in a damage report, with the repair job for it, and
// repair jobs he found in cleaners' reports. Ids: damage:<report>:<issue no>, repair:<job>.
const issuesOf = (sub) => {
  const a = sub.answers || {}, list = Array.isArray(a.issues) ? a.issues : [];
  const out = list.map((i, n) => ({ n, text: clip(i && i.description, 300), resolvedAt: (i && i.resolvedAt) || null })).filter((i) => i.text);
  return out.length ? out : [{ n: 0, text: clip(a.d_what, 300) || '(no description)', resolvedAt: null, whole: true }];
};
const isOpen = (job) => repairs.OPEN.includes(job.status);
// Which of a report's issues a repair job is about (none if we can't tell).
const issuesOfJob = (job, issues) => {
  const f = Array.isArray(job.photoFields) ? job.photoFields : [];
  const hit = issues.filter((i) => f.includes(`issue-${i.n}`));
  return hit.length ? hit : issues.length === 1 ? issues : [];
};
const placeOf = (r) => [r.property && r.property.name, r.unit && r.unit.name && `Unit ${r.unit.name}`].filter(Boolean).join(' · ') || 'no unit given';

async function load(hostId, db = prisma, only = null) {
  const [subs, jobs] = await Promise.all([
    db.formSubmission.findMany({
      where: { hostId, type: 'damage', status: { not: 'incomplete' }, ...(only ? { id: { in: only.subIds } } : {}) }, orderBy: { createdAt: 'desc' }, take: 300,
      select: { id: true, status: true, answers: true, createdAt: true, submitterName: true, unitId: true, property: { select: { name: true } }, unit: { select: { name: true } } },
    }),
    db.repairJob.findMany({ where: { hostId, ...(only ? { OR: [{ id: { in: only.jobIds } }, { submissionId: { in: only.subIds } }] } : {}) }, orderBy: { createdAt: 'desc' }, take: 300 }),
  ]);
  return { subs, jobs };
}

const JOB_STATE = { suggested: 'waiting for the host to choose who fixes it', needs_contact: 'waiting: no contact for this trade yet', sent: 'sent to the contractor', scheduled: 'contractor booked', done: 'done', declined: 'host chose not to send anyone' };
const jobOut = (j) => ({
  record_id: `repair:${j.id}`, repair: j.issue, trade: j.trade, urgent: j.urgent || undefined, state: JOB_STATE[j.status] || j.status,
  contractor: j.providerName || undefined, booked_for: j.status === 'scheduled' && j.scheduledFor ? isoOf(j.scheduledFor) : undefined,
});

// What's broken (or, with `resolved`, what's been fixed), for Becca.
async function damageRecords(hostId, { unitIds = null, resolved = false } = {}) {
  const { subs, jobs } = await load(hostId);
  const here = (r) => !unitIds || unitIds.includes(r.unitId);
  const units = new Map((await prisma.unit.findMany({ where: { property: { hostId } }, select: { id: true, name: true, property: { select: { name: true } } } })).map((u) => [u.id, u]));
  const out = [], used = new Set();
  for (const s of subs.filter(here)) {
    const issues = issuesOf(s), mine = jobs.filter((j) => j.submissionId === s.id);
    for (const i of issues) {
      const js = mine.filter((j) => issuesOfJob(j, issues).includes(i));
      js.forEach((j) => used.add(j.id));
      const fixed = s.status === 'resolved' || !!i.resolvedAt;
      // A report marked resolved can still have its repair job open: that's worth showing.
      if (!(resolved ? fixed : !fixed || js.some(isOpen))) continue;
      out.push({
        record_id: `damage:${s.id}:${i.n}`, where: placeOf(s), what: i.text, reported: isoOf(s.createdAt), by: s.submitterName || undefined,
        status: fixed ? 'marked resolved' : 'open', repair_jobs: js.length ? js.map(jobOut) : undefined,
      });
    }
  }
  for (const j of jobs.filter((x) => !used.has(x.id) && here(x) && (resolved ? x.status === 'done' : isOpen(x)))) {
    const u = units.get(j.unitId);
    out.push({ ...jobOut(j), where: u ? `${u.property.name} · Unit ${u.name}` : 'no unit given', what: clip(j.detail || j.issue, 300), reported: isoOf(j.createdAt), by: j.source === 'clean' ? 'a cleaning report' : 'a damage report' });
  }
  out.sort((a, b) => b.reported.localeCompare(a.reported));
  return { records: out.slice(0, 40), note: out.length > 40 ? `Only the newest 40 of ${out.length}: ask about one unit.` : undefined };
}

// Record ids → the reports, issues and jobs they mean. Anything not this host's is refused.
async function targets(hostId, recordIds, db = prisma) {
  const ids = [...new Set((recordIds || []).map(String))].slice(0, 20), subIds = [], jobIds = [];
  if (!ids.length) throw plain('no damage record was chosen');
  for (const id of ids) {
    const d = id.match(/^damage:([\w-]+):(\d+)$/), r = id.match(/^repair:([\w-]+)$/);
    if (d) subIds.push(d[1]); else if (r) jobIds.push(r[1]); else throw plain('I couldn\'t match that to a damage record');
  }
  const chosen = jobIds.length ? await db.repairJob.findMany({ where: { hostId, id: { in: jobIds } }, select: { submissionId: true } }) : [];
  const { subs, jobs } = await load(hostId, db, { subIds: [...new Set([...subIds, ...chosen.map((j) => j.submissionId).filter(Boolean)])], jobIds });
  const issues = new Map(), picked = new Map(); // report id → Set of issue numbers; job id → job
  const add = (sid, n) => issues.set(sid, (issues.get(sid) || new Set()).add(n));
  for (const id of ids) {
    const [kind, key, n] = id.split(':');
    if (kind === 'damage') {
      const s = subs.find((x) => x.id === key);
      if (!s || !issuesOf(s).some((i) => i.n === Number(n))) throw plain('I couldn\'t find that damage record');
      add(s.id, Number(n));
    } else {
      const j = jobs.find((x) => x.id === key);
      if (!j) throw plain('I couldn\'t find that repair job');
      picked.set(j.id, j);
    }
  }
  return { subs, jobs, issues, picked, add };
}

// Fixed: the issues (and the report, once nothing in it is left) and their repair jobs.
// A chosen job settles its issue too, unless another job for that issue is still open.
function expandFixed(t) {
  for (const [sid, ns] of t.issues) {
    const s = t.subs.find((x) => x.id === sid), all = issuesOf(s);
    const left = s.status === 'resolved' ? [] : all.filter((i) => !i.resolvedAt && !ns.has(i.n));
    for (const j of t.jobs.filter((x) => x.submissionId === sid && isOpen(x))) {
      const about = issuesOfJob(j, all);
      if (about.length ? about.every((i) => !left.includes(i)) : !left.length) t.picked.set(j.id, j);
    }
  }
  for (const j of [...t.picked.values()]) {
    const s = j.submissionId && t.subs.find((x) => x.id === j.submissionId);
    if (!s) continue;
    const all = issuesOf(s);
    const others = t.jobs.filter((x) => x.submissionId === s.id && isOpen(x) && !t.picked.has(x.id));
    for (const i of issuesOfJob(j, all)) if (!others.some((x) => issuesOfJob(x, all).includes(i))) t.add(s.id, i.n);
  }
  return t;
}
const callOff = (jobs) => jobs.filter((j) => ['sent', 'scheduled'].includes(j.status) && j.providerName)
  .map((j) => `${j.providerName} ${j.status === 'scheduled' && j.scheduledFor ? `is booked for ${isoOf(j.scheduledFor)}` : 'was asked to do this'}: let them know if they're no longer needed.`).join(' ');

async function markFixed(hostId, recordIds, note, db) {
  const t = expandFixed(await targets(hostId, recordIds, db)), at = new Date(), before = { jobs: [] };
  let reports = 0, partly = 0;
  for (const [sid, ns] of t.issues) {
    const s = t.subs.find((x) => x.id === sid);
    if (s.status === 'resolved') continue;
    const a = { ...(s.answers || {}) };
    if (Array.isArray(a.issues)) a.issues = a.issues.map((i, n) => (i && ns.has(n) && !i.resolvedAt ? { ...i, resolvedAt: at.toISOString(), ...(note ? { resolvedNote: note } : {}) } : i));
    const done = issuesOf({ answers: a }).every((i) => i.whole || i.resolvedAt);
    await db.formSubmission.update({ where: { id: sid }, data: { answers: a, ...(done ? { status: 'resolved' } : {}) } });
    if (done) reports++; else partly++;
  }
  const jobs = [...t.picked.values()].filter((j) => j.status !== 'done');
  for (const j of jobs) {
    before.jobs.push({ id: j.id, status: j.status });
    await db.repairJob.update({ where: { id: j.id }, data: { status: 'done', doneAt: at } });
  }
  const did = [
    reports && `${reports === 1 ? 'the damage report is' : `${reports} damage reports are`} marked resolved`,
    partly && 'that issue is marked fixed, and its report stays open for the rest of what\'s in it',
    jobs.length && `${jobs.length === 1 ? 'the repair job is' : `${jobs.length} repair jobs are`} closed`,
  ].filter(Boolean);
  return { result: did.length ? `Done: ${did.join(', and ')}. ${callOff(jobs)}`.trim() : 'That was already marked fixed, so there was nothing to change.', before };
}

async function markOpen(hostId, recordIds, db) {
  const t = await targets(hostId, recordIds, db);
  for (const j of t.picked.values()) {
    const s = j.submissionId && t.subs.find((x) => x.id === j.submissionId);
    if (s) for (const i of issuesOfJob(j, issuesOf(s))) t.add(s.id, i.n);
  }
  let reports = 0, opened = 0;
  for (const [sid, ns] of t.issues) {
    const s = t.subs.find((x) => x.id === sid), a = { ...(s.answers || {}) }, all = issuesOf(s);
    if (s.status !== 'resolved' && !all.some((i) => ns.has(i.n) && i.resolvedAt)) continue;
    // Only the chosen issues reopen: the rest of a resolved report stays fixed.
    if (Array.isArray(a.issues)) a.issues = a.issues.map((i, n) => {
      if (!i) return i;
      if (ns.has(n)) { const { resolvedAt, resolvedNote, ...rest } = i; return rest; }
      return s.status === 'resolved' && !i.resolvedAt ? { ...i, resolvedAt: new Date().toISOString() } : i;
    });
    await db.formSubmission.update({ where: { id: sid }, data: { status: 'reviewed', answers: a } });
    for (const j of t.jobs.filter((x) => x.submissionId === sid && x.status === 'done' && issuesOfJob(x, all).some((i) => ns.has(i.n)))) t.picked.set(j.id, j);
    reports++;
  }
  // Repair jobs go back to where they were before they were closed.
  const past = await db.agentHandoff.findMany({ where: { hostId, kind: 'damage_resolved', status: 'done' }, orderBy: { doneAt: 'desc' }, take: 100, select: { detail: true } });
  for (const j of t.picked.values()) {
    if (j.status !== 'done') continue;
    const was = past.flatMap((h) => (h.detail && h.detail.before && h.detail.before.jobs) || []).find((x) => x.id === j.id);
    const status = was && repairs.OPEN.includes(was.status) ? was.status : j.providerId ? 'suggested' : 'needs_contact';
    await db.repairJob.update({ where: { id: j.id }, data: { status, doneAt: null } });
    opened++;
  }
  return { result: reports || opened ? `Done: it's back on the list as not fixed${opened ? ', and the repair job is open again under Service Providers' : ''}.` : 'That one was already open, so there was nothing to change.' };
}

// ---------------------------------------------------------------------------
// Notes: what Todd, Jeeves and Clement have been told to keep in mind, read with the
// facts about a property. Clement's are for the team; the other two talk to guests.
const activeNotes = (where = {}) => prisma.agentHandoff.findMany({
  where: { kind: 'note', status: 'done', endedAt: null, OR: [{ until: null }, { until: { gte: todaySAST() } }], ...where }, orderBy: { createdAt: 'asc' }, take: 200,
});
const noteUnits = (h) => (h.detail && Array.isArray(h.detail.unitIds) ? h.detail.unitIds : []);
const noteLine = (h) => `${h.note}${h.until ? ` (until ${h.until})` : ''}`;
async function notesFor(agent, property) {
  const lines = [];
  for (const h of await activeNotes({ hostId: property.hostId, toAgent: agent })) {
    const ids = noteUnits(h), at = property.units.filter((u) => ids.includes(u.id));
    if (ids.length && !at.length) continue;
    lines.push(`- ${ids.length && at.length < property.units.length ? `Unit ${at.map((u) => u.name).join(', ')}: ` : ''}${noteLine(h)}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// What's on the other agents' desks, for Becca.
async function desk(hostId) {
  const [qs, notes, recent] = await Promise.all([
    prisma.askQuestion.findMany({ where: { hostId, status: 'needs_answer' }, orderBy: { createdAt: 'asc' }, take: 25, include: { property: { select: { name: true } } } }),
    activeNotes({ hostId }),
    prisma.agentHandoff.findMany({ where: { hostId, status: { in: ['done', 'failed'] } }, orderBy: { createdAt: 'desc' }, take: 10 }),
  ]);
  return {
    guest_questions_waiting: qs.map((q) => ({
      question_id: q.id, passed_on_by: agentOf(q), place: q.property ? q.property.name : 'asked on the front page', asked: isoOf(q.createdAt), question: clip(q.question, 400),
      kind: q.kind === 'discount' ? 'discount request: the host answers it under Inbox, Todd & Jeeves' : undefined,
    })),
    notes_in_force: notes.map((h) => ({ note_id: h.id, to: NAMES[h.toAgent], where: h.place || 'all units', note: noteLine(h) })),
    recent_handoffs: recent.map((h) => ({ to: NAMES[h.toAgent], what: h.title, about: (h.lines || []).slice(0, 2), when: isoOf(h.createdAt), status: h.status, result: h.result })),
  };
}

// ---------------------------------------------------------------------------
const shown = (h) => ({ id: h.id, to: h.toAgent, toName: NAMES[h.toAgent], title: h.title, lines: h.lines, status: h.status, result: h.result });

// Prepare: check what Becca asked for and store it, waiting for the host's go-ahead.
// Throws a plain error when it doesn't add up.
async function prepare(hostId, ctx, p) {
  if (!p || !ACTIONS.includes(p.action)) return null;
  const text = clip(p.text, 1200), lines = [], detail = {};
  const units = (p.units || []).map((c) => ctx.byCode[String(c).replace(/[[\]\s]/g, '')]);
  if (units.some((u) => !u)) throw plain('I don\'t know one of those units');
  const place = units.map((u) => u.label).join(', ') || null;
  let to = 'clement', title, warning = null, button = 'Yes, go ahead', until = null;

  if (p.action === 'damage_resolved' || p.action === 'damage_reopened') {
    const fixed = p.action === 'damage_resolved';
    let t = await targets(hostId, p.record_ids);
    if (fixed) t = expandFixed(t);
    for (const [sid, ns] of t.issues) {
      const s = t.subs.find((x) => x.id === sid);
      issuesOf(s).filter((i) => ns.has(i.n)).forEach((i) => lines.push(`${placeOf(s)}: ${clip(i.text, 160)} (reported ${isoOf(s.createdAt)})`));
    }
    for (const j of t.picked.values()) {
      const at = ctx.byId[j.unitId], linked = j.submissionId && t.issues.has(j.submissionId);
      lines.push(linked ? `${fixed ? 'Close' : 'Reopen'} the repair job: ${j.issue}` : `${at ? at.label + ': ' : ''}${j.issue} (repair job)`);
    }
    if (fixed && text) lines.push(`Note: ${text}`);
    if (fixed) warning = callOff([...t.picked.values()]) || null;
    title = fixed ? 'Mark as fixed' : 'Put back as not fixed';
    detail.recordIds = [...new Set(p.record_ids.map(String))];
  } else if (p.action === 'damage_new') {
    if (units.length !== 1) throw plain('I need to know which unit it\'s in');
    if (!text) throw plain('I need to know what\'s wrong');
    title = 'Log new damage'; detail.unitId = units[0].id;
    lines.push(units[0].label, text, 'Clement works out who should fix it, and asks you before anyone is sent');
  } else if (p.action === 'answer_question') {
    const q = await prisma.askQuestion.findFirst({ where: { id: String(p.question_id || ''), hostId, status: 'needs_answer' } });
    if (!q) throw plain('I couldn\'t find that question, or it\'s been answered');
    if (q.kind === 'discount') throw plain('discount requests are answered under Inbox, Todd & Jeeves, where you can set a price');
    if (!text) throw plain('I need your answer first');
    to = agentOf(q).toLowerCase(); title = 'Answer a guest'; button = 'Send the answer'; detail.questionId = q.id;
    lines.push(`They asked: ${clip(q.question, 300)}`, `Your answer: ${text}`, 'Also used when other guests ask the same');
  } else if (p.action === 'note') {
    to = String(p.to || '').toLowerCase();
    if (!['clement', 'todd', 'jeeves'].includes(to)) throw plain('I don\'t know who to pass that to');
    if (!text) throw plain('the note is empty');
    if (p.until) { if (!validIso(p.until) || p.until < todaySAST()) throw plain('the end date isn\'t clear'); until = p.until; }
    title = 'Pass on a note'; detail.unitIds = units.map((u) => u.id);
    lines.push(place || 'All your units', text, until ? `Until ${until}` : 'Until you say otherwise');
    if (to !== 'clement') warning = `${NAMES[to]} may repeat this to guests.`;
  } else {
    const h = (await activeNotes({ hostId, id: String(p.note_id || '') }))[0];
    if (!h) throw plain('I couldn\'t find that note');
    to = h.toAgent; title = 'Drop a note'; detail.noteId = h.id;
    lines.push(`${h.place || 'All your units'}: ${h.note}`);
  }
  const row = await prisma.agentHandoff.create({ data: { hostId, toAgent: to, kind: p.action, title, lines, note: text || null, until, place, detail } });
  return { ...shown(row), warning, button };
}

// The agent does the work. Returns what they say about it, and the detail to keep.
async function carryOut(hostId, h) {
  const d = h.detail || {};
  if (h.kind === 'damage_resolved') {
    const r = await prisma.$transaction((db) => markFixed(hostId, d.recordIds, h.note, db), { timeout: 20000 });
    return { result: r.result, detail: { ...d, before: r.before } };
  }
  if (h.kind === 'damage_reopened') return prisma.$transaction((db) => markOpen(hostId, d.recordIds, db), { timeout: 20000 });
  if (h.kind === 'damage_new') {
    const u = await prisma.unit.findFirst({ where: { id: d.unitId, property: { hostId } }, select: { id: true, propertyId: true } });
    if (!u) throw plain('that unit isn\'t there any more');
    const sub = await prisma.formSubmission.create({ data: { hostId, type: 'damage', propertyId: u.propertyId, unitId: u.id, submitterName: 'Host (via Becca)', answers: { issues: [{ description: h.note }], _fromHelper: true } } });
    repairs.detect(sub.id).catch((e) => console.error('[handoffs] repair not detected', e.message));
    return { result: 'Done: it\'s logged as a damage report. I\'ll work out who should fix it, and ask you before anyone is sent.', detail: { ...d, submissionId: sub.id } };
  }
  if (h.kind === 'answer_question') {
    const q = await prisma.askQuestion.findFirst({ where: { id: d.questionId, hostId, status: 'needs_answer' }, select: { id: true } });
    if (!q) return { result: 'That question has already been answered, so I sent nothing.' };
    const r = await require('./askSimon').teach(hostId, q.id, { answer: h.note });
    r.retry.catch(() => {});
    return { result: r.delivered ? 'Done: I\'ve sent the guest your answer, and I\'ll remember it.' : 'Done: I\'ll remember your answer. I couldn\'t message this guest directly, so they\'ll see it in their chat if they come back.' };
  }
  if (h.kind === 'note') return { result: `Noted${h.until ? `, until ${h.until}` : ''}.` };
  if (h.kind === 'note_end') {
    await prisma.agentHandoff.updateMany({ where: { id: d.noteId, hostId, kind: 'note' }, data: { endedAt: new Date() } });
    return { result: 'Done: I\'ve dropped that note.' };
  }
  throw new Error('unknown handoff ' + h.kind);
}

// The host said yes: done once, however often it's tapped. Null if it isn't theirs.
async function approve(hostId, id, { maxAge = 7 * DAY } = {}) {
  const h = await prisma.agentHandoff.findFirst({ where: { id: String(id || ''), hostId } });
  if (!h) return null;
  if (h.status === 'proposed' && Date.now() - h.createdAt > maxAge) return { ...shown(h), status: 'failed', result: 'That was a while ago, so please ask Becca again.' };
  const got = await prisma.agentHandoff.updateMany({ where: { id: h.id, status: 'proposed' }, data: { status: 'working', approvedAt: new Date() } });
  if (!got.count) return shown(await prisma.agentHandoff.findUnique({ where: { id: h.id } }));
  let status = 'done', out;
  try { out = await carryOut(hostId, h); } catch (e) {
    if (!e.plain) console.error('[handoffs]', h.kind, h.id, e.message);
    status = 'failed'; out = { result: `I couldn't do that: ${e.plain ? e.message : 'something went wrong on my side'}. Please ask Becca to try again.` };
  }
  const row = await prisma.agentHandoff.update({ where: { id: h.id }, data: { status, result: out.result, doneAt: new Date(), ...(out.detail ? { detail: out.detail } : {}) } });
  if (/^note/.test(h.kind) && h.toAgent === 'todd') { try { require('./simonSearch').forget(); } catch (e) { /* in the next rebuild */ } }
  return shown(row);
}

const decline = async (hostId, id) => (await prisma.agentHandoff.updateMany({ where: { id: String(id || ''), hostId, status: 'proposed' }, data: { status: 'declined' } })).count > 0;

module.exports = { markFixed, damageRecords, desk, prepare, approve, decline, notesFor, activeNotes, noteUnits, noteLine, NAMES, ACTIONS };
