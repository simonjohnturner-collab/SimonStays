// The hosting-side agent (Becca, host support). The host types or dictates:
// "floating booking for Thandi, 10 to 14 January, early check-in, extra
// mattress, clean on the 12th", or "have all the cleaners arrived?". Simon
// looks things up with tools (bookings, free units, today's cleans and
// reports) and, for a booking change, returns a proposal. Nothing is saved
// here: the app shows the proposal as a card and the host taps Save, which
// calls the normal booking endpoints (same checks as the booking form).
const prisma = require('../lib/prisma');
const claude = require('./claude');
const { checkAvailability } = require('./sync');

const DAY = 864e5;
const isoOf = (d) => new Date(d).toISOString().slice(0, 10);
const SAST_MS = 2 * 3600e3;
const todaySAST = () => isoOf(Date.now() + SAST_MS);
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const validIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const nights = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
const dayName = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
const timeSAST = (d) => (d ? new Date(new Date(d).getTime() + SAST_MS).toISOString().slice(11, 16) : null);

// What the agent knows about this host: units (as codes U1..), cleaners.
async function contextFor(hostId) {
  const props = await prisma.property.findMany({
    where: { hostId }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, units: { orderBy: { createdAt: 'asc' }, select: { id: true, name: true, bedrooms: true, capacity: true } } },
  });
  const units = [];
  for (const p of props) for (const u of p.units) units.push({ code: 'U' + (units.length + 1), id: u.id, label: `${p.name}${u.name ? ' · Unit ' + u.name : ''}`, bedrooms: u.bedrooms, capacity: u.capacity });
  const prov = await prisma.serviceProvider.findMany({ where: { hostId, role: 'Cleaner' }, orderBy: { name: 'asc' }, select: { name: true } }).catch(() => []);
  let cleaners = prov.map((p) => p.name);
  if (!cleaners.length) {
    const h = await prisma.host.findUnique({ where: { id: hostId }, select: { cleaners: true } });
    cleaners = Array.isArray(h && h.cleaners) ? h.cleaners : [];
  }
  return {
    units, cleaners,
    byCode: Object.fromEntries(units.map((u) => [u.code, u])),
    byId: Object.fromEntries(units.map((u) => [u.id, u])),
    text: `YOUR UNITS (refer to them by code):\n${units.map((u) => `[${u.code}] ${u.label}${u.bedrooms != null ? `, ${u.bedrooms} bed` : ''}${u.capacity ? `, sleeps ${u.capacity}` : ''}`).join('\n') || '(none)'}\n\nCLEANERS: ${cleaners.join(', ') || '(none set up)'}`,
  };
}

const BOOKING_SELECT = {
  id: true, guestName: true, guestPhone: true, guestEmail: true, guestCount: true, arrivalTime: true, ref: true, source: true, status: true,
  unitId: true, checkIn: true, checkOut: true, earlyCheckIn: true, lateCheckOut: true, extraMattress: true, hairDryer: true,
  cleaner: true, checkoutNotes: true, comments: true, cleans: { select: { date: true, cleaner: true, paymentMethod: true }, orderBy: { date: 'asc' } },
};
function bookingOut(b, ctx) {
  return {
    booking_id: b.id, guest: b.guestName || '(no name)', ref: b.ref || null, source: b.source, status: b.status,
    unit: b.unitId ? (ctx.byId[b.unitId] ? `${ctx.byId[b.unitId].code} ${ctx.byId[b.unitId].label}` : 'another unit') : 'floating (no unit yet)',
    check_in: isoOf(b.checkIn), check_out: isoOf(b.checkOut),
    extras: [b.earlyCheckIn && 'early check-in', b.lateCheckOut && 'late checkout', b.extraMattress && 'extra mattress', b.hairDryer && 'hair dryer'].filter(Boolean),
    in_stay_cleans: (b.cleans || []).filter((c) => c.date).map((c) => `${isoOf(c.date)}${c.cleaner ? ' (' + c.cleaner + ')' : ''}`),
    checkout_cleaner: b.cleaner || null, guests: b.guestCount || null, arrival_time: b.arrivalTime || null,
    checkout_notes: b.checkoutNotes ? clip(b.checkoutNotes, 200) : null,
  };
}
const owned = (hostId) => ({ OR: [{ hostId }, { unit: { property: { hostId } } }] });

async function toolFindBookings(hostId, ctx, input) {
  const q = clip(input.guest_or_ref, 80);
  const where = { AND: [owned(hostId), { status: { not: 'cancelled' } }] };
  if (q) where.AND.push({ OR: [{ guestName: { contains: q, mode: 'insensitive' } }, { ref: { contains: q, mode: 'insensitive' } }, { comments: { contains: q, mode: 'insensitive' } }] });
  if (validIso(input.from)) where.AND.push({ checkOut: { gt: new Date(input.from + 'T00:00:00Z') } });
  if (validIso(input.to)) where.AND.push({ checkIn: { lte: new Date(input.to + 'T00:00:00Z') } });
  const unit = ctx.byCode[String(input.unit || '').replace(/[[\]\s]/g, '')];
  if (unit) where.AND.push({ unitId: unit.id });
  if (!q && !validIso(input.from) && !unit) where.AND.push({ checkOut: { gte: new Date(todaySAST() + 'T00:00:00Z') } });
  const list = await prisma.booking.findMany({ where, orderBy: { checkIn: 'asc' }, take: 15, select: BOOKING_SELECT });
  return { bookings: list.map((b) => bookingOut(b, ctx)), note: list.length === 15 ? 'Only the first 15 shown: narrow the search.' : undefined };
}

async function toolFreeUnits(ctx, input) {
  if (!validIso(input.check_in) || !validIso(input.check_out) || input.check_out <= input.check_in) return { error: 'Use YYYY-MM-DD dates with check_out after check_in.' };
  const free = [], booked = [];
  for (const u of ctx.units) {
    if (input.bedrooms && u.bedrooms != null && u.bedrooms < input.bedrooms) continue;
    const a = await checkAvailability(u.id, input.check_in, input.check_out, null).catch(() => ({ available: false }));
    (a.available ? free : booked).push(`${u.code} ${u.label}`);
  }
  return { check_in: input.check_in, check_out: input.check_out, free, booked };
}

// Today's (or a day's) cleans: who, when, arrived, report state, how the unit was found.
async function toolCleaningDay(hostId, input) {
  const jobs = require('./cleaningJobs');
  const date = validIso(input.date) ? input.date : jobs.todaySAST();
  const list = await jobs.jobsForDay(date, { hostId });
  const rows = await prisma.cleanArrival.findMany({ where: { jobKey: { in: list.map((j) => j.key) } } });
  const byKey = Object.fromEntries(rows.map((r) => [r.jobKey, r]));
  const nowHM = new Date(Date.now() + SAST_MS).toISOString().slice(11, 16);
  const out = list.map((j) => {
    const r = byKey[j.key] || {};
    const secs = r.draft && Array.isArray(r.draft.sections) ? r.draft.sections : [];
    const done = secs.filter((s) => s.state === 'done').length;
    const waiting = (Array.isArray(r.followups) ? r.followups : []).filter((f) => !f.answeredAt).length;
    return {
      job_key: j.key, place: j.place, kind: j.label, guest: j.guestName || null, start_time: j.time, cleaner: j.cleaner || '(no cleaner)',
      arrived: j.arrivedAt ? `yes, at ${timeSAST(j.arrivedAt)}` : (date === todaySAST() && j.time && nowHM > j.time ? 'NO, and it is past the start time' : 'not yet'),
      report: j.reportDone ? 'submitted' : secs.length ? `in progress (${done} of ${secs.length} sections done)` : 'not started',
      found_unit: r.condition ? clip(r.condition, 200) : null,
      guests_still_there: r.guests && r.guests !== 'no' ? r.guests : null,
      unanswered_follow_up_questions: waiting || null,
      notes: (j.notes || []).slice(0, 4),
    };
  });
  // Damage reports from guests (and repair forms) still open.
  const open = await prisma.formSubmission.findMany({
    where: { hostId, type: 'damage', status: { notIn: ['resolved', 'incomplete'] } }, orderBy: { createdAt: 'desc' }, take: 8,
    include: { property: { select: { name: true } }, unit: { select: { name: true } } },
  }).catch(() => []);
  return {
    date, now: date === todaySAST() ? nowHM : undefined, cleans: out,
    open_damage_reports: open.map((s) => ({
      where: `${s.property ? s.property.name : ''}${s.unit ? ' · ' + s.unit.name : ''}`, reported: isoOf(s.createdAt),
      what: clip((Array.isArray(s.answers && s.answers.issues) ? s.answers.issues : []).map((i) => i && i.description).filter(Boolean).join('; ') || '(no description)', 200),
    })),
  };
}

// One clean's report so far: answers with their questions, follow-ups and the cleaner's questions.
async function toolCleaningReport(hostId, input) {
  const jobs = require('./cleaningJobs');
  const found = await jobs.jobByKey(String(input.job_key || ''));
  if (!found || found.job.hostId !== hostId) return { error: 'No such clean. Use a job_key from cleaning_day.' };
  const r = await prisma.cleanArrival.findUnique({ where: { jobKey: found.job.key } });
  if (!r) return { place: found.job.place, report: 'The cleaner hasn\'t opened this clean yet.' };
  const d = r.draft || {};
  const label = Object.fromEntries((d.fields || []).map((f) => [f.id, f.label]));
  const answers = Object.entries(d.answers || {})
    .filter(([, v]) => v !== '' && v != null && typeof v !== 'object')
    .slice(0, 60).map(([k, v]) => `${clip(label[k] || label[k.replace(/__\d+$/, '')] || k, 80)}: ${clip(v === true ? 'yes' : v === false ? 'no' : v, 160)}`);
  return {
    place: found.job.place, cleaner: r.cleaner || found.job.cleaner, arrived: timeSAST(r.arrivedAt),
    found_unit: r.condition || null, guests_on_arrival: r.guests || null, language: r.langName || null,
    sections: (d.sections || []).map((s) => `${s.name}: ${s.state}`), answers,
    follow_ups: (Array.isArray(r.followups) ? r.followups : []).map((f) => ({ q: clip(f.questionEn || f.question, 160), a: f.answeredAt ? clip(f.answerEn || f.answer, 160) : '(no answer yet)' })),
    cleaner_questions: (Array.isArray(r.chat) ? r.chat : []).slice(-6).map((m) => `${m.role}: ${clip(m.text, 160)}`),
    submitted: !!r.submissionId,
  };
}

const TOOLS = [
  {
    name: 'find_bookings', strict: true,
    description: 'Search this host\'s bookings (not cancelled) by guest name or reference, dates and unit. With no guest and no dates it lists current and upcoming ones. Use it before proposing an update, to get the booking_id.',
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: {
        guest_or_ref: { type: 'string', description: 'Guest name, Airbnb code or reference; empty for any' },
        from: { type: 'string', description: 'YYYY-MM-DD: bookings still running on or after this day; empty for any' },
        to: { type: 'string', description: 'YYYY-MM-DD: bookings starting by this day; empty for any' },
        unit: { type: 'string', description: 'Unit code like U3; empty for any' },
      },
      required: ['guest_or_ref', 'from', 'to', 'unit'],
    },
  },
  {
    name: 'free_units', strict: true,
    description: 'Which of the host\'s units are free for exact dates.',
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: { check_in: { type: 'string' }, check_out: { type: 'string' }, bedrooms: { type: 'integer', description: 'Minimum bedrooms, 0 for any' } },
      required: ['check_in', 'check_out', 'bedrooms'],
    },
  },
  {
    name: 'cleaning_day', strict: true,
    description: 'The cleans on a day: who, start time, whether the cleaner has arrived (and if they are late), report progress, how they found the unit, guests still there, unanswered follow-up questions; plus open damage reports.',
    input_schema: { type: 'object', additionalProperties: false, properties: { date: { type: 'string', description: 'YYYY-MM-DD; empty for today' } }, required: ['date'] },
  },
  {
    name: 'cleaning_report', strict: true,
    description: 'One clean\'s report as the cleaner fills it in: every answer so far, section progress, follow-up questions and answers, and the cleaner\'s own questions.',
    input_schema: { type: 'object', additionalProperties: false, properties: { job_key: { type: 'string' } }, required: ['job_key'] },
  },
];

const TRI = { type: 'string', enum: ['', 'yes', 'no'] };
const REPLY_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    message: { type: 'string' },
    proposal: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['none', 'create', 'update', 'cancel'] },
        booking_id: { type: 'string' },
        unit: { type: 'string' },
        guest_name: { type: 'string' }, guest_phone: { type: 'string' }, guest_email: { type: 'string' },
        guest_count: { type: 'integer' }, arrival_time: { type: 'string' },
        check_in: { type: 'string' }, check_out: { type: 'string' },
        early_check_in: TRI, late_check_out: TRI, extra_mattress: TRI, hair_dryer: TRI,
        add_cleans: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { date: { type: 'string' }, cleaner: { type: 'string' } }, required: ['date', 'cleaner'] } },
        remove_clean_dates: { type: 'array', items: { type: 'string' } },
        checkout_cleaner: { type: 'string' }, checkout_notes: { type: 'string' }, comments: { type: 'string' },
      },
      required: ['action', 'booking_id', 'unit', 'guest_name', 'guest_phone', 'guest_email', 'guest_count', 'arrival_time', 'check_in', 'check_out',
        'early_check_in', 'late_check_out', 'extra_mattress', 'hair_dryer', 'add_cleans', 'remove_clean_dates', 'checkout_cleaner', 'checkout_notes', 'comments'],
    },
  },
  required: ['message', 'proposal'],
};

const SYSTEM = `You are Becca, the AI host-support agent inside SimonStays' hosting app: organised, warm and quick, with a cheerful, practical streak and the odd one-line quip when things are calm (never in a problem, and never padding a busy host's answer). You look after bookings and calendars; your colleague Clement runs cleaning and repairs, and you can read his reports; Todd sells to guests and Jeeves looks after them. Simon is the human founder. ${require('./agents').HONEST}

 The host (who runs short-stay apartments in South Africa) types or dictates to you, often in a hurry and from a phone, so dictated text may have small speech-to-text mistakes: read it sensibly.

You help with two things for now:
1. Bookings: create a booking (on a unit, or floating with no unit yet), or update or cancel one: guest name, phone, email, number of guests, arrival time, dates, early check-in, late checkout, extra mattress, hair dryer, in-stay cleans (date and cleaner), the checkout cleaner, notes for the checkout cleaner, and comments.
2. Cleaning: whether the cleaners have arrived, who is late, how reports are going, how units were found, issues raised, and what a report says.

Bookings:
- You never save anything yourself. Put the change in "proposal"; the app shows it to the host as a card to check and Save. In "message", say briefly what you've prepared and ask them to check and tap Save.
- To update or cancel, first find the booking with find_bookings and use its booking_id. If several match, ask which one (don't propose).
- "Floating" means no unit yet: unit is "". For a unit, use its code (e.g. U4). If they ask for a unit type but not a unit, you may check free_units and suggest one, or make it floating if they said so.
- Dates are YYYY-MM-DD. Work out relative dates ("next Friday", "the 12th") from today's date. check_out is the morning they leave. In-stay cleans fall between check-in and check-out.
- In a proposal, fields you aren't setting or changing are empty ("" , 0, [] or "" for yes/no fields). For a create, fill what the host said. For an update, fill only what changes; add_cleans adds cleans and remove_clean_dates removes them by date.
- Cleaners' names must match the CLEANERS list (fix obvious mishearings to the closest name; ask if unsure).
- If something important is missing for a create (dates at least), ask for it instead of proposing.
- action "none" when there's no booking change in this reply.

Cleaning:
- Use cleaning_day (today unless they say another day) and cleaning_report for detail. Be specific: name each place and cleaner. Lead with what needs attention: cleaners late or not arrived, guests still there, issues and damage, unanswered follow-ups. If all is well, say so plainly.

Style: short and practical, plain text, no markdown headings or bullet symbols (use short lines). South African English, Rands like R1 250, dates like "Fri 10 Jan". Name units by their name, never by code.`;

async function chat({ hostId, message, history = [] }) {
  if (!claude.enabled()) return { message: 'The assistant isn\'t switched on (no AI key).', proposal: null };
  const ctx = await contextFor(hostId);
  const turns = [];
  for (const h of (history || []).slice(-14)) {
    const role = h && h.role === 'assistant' ? 'assistant' : 'user';
    const text = clip(h && h.text, 2000);
    if (!text || (!turns.length && role !== 'user')) continue;
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].content += '\n' + text;
    else turns.push({ role, content: text });
  }
  if (turns.length && turns[turns.length - 1].role === 'user') turns.pop();
  const messages = [...turns, { role: 'user', content: String(message) }];
  const today = todaySAST();
  const base = {
    model: claude.MODEL, max_tokens: 8000, thinking: { type: 'adaptive' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: REPLY_SCHEMA } },
    tools: TOOLS,
    system: [
      { type: 'text', text: SYSTEM },
      { type: 'text', text: ctx.text },
      { type: 'text', text: `Today is ${new Date(today + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} (${today}); the time is ${new Date(Date.now() + SAST_MS).toISOString().slice(11, 16)}, South African time.` },
    ],
  };
  let resp = null;
  for (let round = 0; round < 6; round++) {
    resp = await claude.create({ ...base, messages, ...(round === 5 ? { tool_choice: { type: 'none' } } : {}) });
    if (!resp || resp.stop_reason !== 'tool_use') break;
    messages.push({ role: 'assistant', content: resp.content });
    const results = [];
    for (const b of resp.content.filter((x) => x.type === 'tool_use')) {
      let out;
      try {
        const i = b.input || {};
        out = b.name === 'find_bookings' ? await toolFindBookings(hostId, ctx, i)
          : b.name === 'free_units' ? await toolFreeUnits(ctx, i)
            : b.name === 'cleaning_day' ? await toolCleaningDay(hostId, i)
              : b.name === 'cleaning_report' ? await toolCleaningReport(hostId, i)
                : { error: 'Unknown tool' };
      } catch (e) { out = { error: e.message }; }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out), ...(out && out.error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  const data = claude.jsonOf(resp);
  if (!data || !String(data.message || '').trim()) return { message: 'Sorry, I lost track there. Could you say that again?', proposal: null };
  const msg = data.message.trim().replace(/\[?\b(U\d{1,4})\b\]?/g, (m, c) => (ctx.byCode[c] ? ctx.byCode[c].label : m));
  let proposal = null;
  try { proposal = await buildProposal(hostId, ctx, data.proposal); } catch (e) { proposal = { error: e.message }; }
  if (proposal && proposal.error) return { message: `${msg}\n\n(I couldn't prepare that change: ${proposal.error})`, proposal: null };
  return { message: msg, proposal };
}

// Turn the model's proposal into the exact request the app will make on Save,
// plus plain lines for the confirm card. Checked against the host's own data.
async function buildProposal(hostId, ctx, p) {
  if (!p || !['create', 'update', 'cancel'].includes(p.action)) return null;
  const yes = (v) => v === 'yes', set = (v) => v === 'yes' || v === 'no';
  const lines = [], body = {};
  const cleanerOk = (n) => { const t = clip(n, 60); if (!t) return ''; const hit = ctx.cleaners.find((c) => c.toLowerCase() === t.toLowerCase()); return hit || t; };
  const flags = [['early_check_in', 'earlyCheckIn', 'Early check-in'], ['late_check_out', 'lateCheckOut', 'Late checkout'], ['extra_mattress', 'extraMattress', 'Extra mattress'], ['hair_dryer', 'hairDryer', 'Hair dryer']];

  if (p.action === 'create') {
    if (!validIso(p.check_in) || !validIso(p.check_out) || p.check_out <= p.check_in) return { error: 'the dates aren\'t clear' };
    const unit = p.unit ? ctx.byCode[String(p.unit).replace(/[[\]\s]/g, '')] : null;
    if (p.unit && !unit) return { error: `I don't know unit ${p.unit}` };
    Object.assign(body, { checkIn: p.check_in, checkOut: p.check_out, guestName: clip(p.guest_name, 120) || null });
    if (p.guest_phone) body.guestPhone = clip(p.guest_phone, 40);
    if (p.guest_email) body.guestEmail = clip(p.guest_email, 160);
    if (p.guest_count > 0) body.guestCount = p.guest_count;
    if (/^\d{1,2}:\d{2}$/.test(p.arrival_time || '')) body.arrivalTime = p.arrival_time;
    for (const [k, f] of flags) if (yes(p[k])) body[f] = true;
    const cleans = (p.add_cleans || []).filter((c) => validIso(c.date) && c.date > p.check_in && c.date < p.check_out).map((c) => ({ date: c.date, cleaner: cleanerOk(c.cleaner) || null, paymentMethod: 'prepaid' }));
    if (cleans.length) body.cleans = cleans;
    if (p.checkout_cleaner) body.cleaner = cleanerOk(p.checkout_cleaner);
    if (p.checkout_notes) body.checkoutNotes = clip(p.checkout_notes, 500);
    if (p.comments) body.comments = clip(p.comments, 1000);
    lines.push(unit ? `New booking: ${unit.label}` : 'New floating booking (no unit yet)');
    lines.push(`Guest: ${body.guestName || '(no name)'}${body.guestCount ? `, ${body.guestCount} guest${body.guestCount === 1 ? '' : 's'}` : ''}`);
    if (body.guestPhone || body.guestEmail) lines.push(`Contact: ${[body.guestPhone, body.guestEmail].filter(Boolean).join(' · ')}`);
    lines.push(`Dates: ${dayName(p.check_in)} → ${dayName(p.check_out)} (${nights(p.check_in, p.check_out)} night${nights(p.check_in, p.check_out) === 1 ? '' : 's'})${body.arrivalTime ? `, arriving ${body.arrivalTime}` : ''}`);
    const ex = flags.filter(([, f]) => body[f]).map(([, , l]) => l);
    if (ex.length) lines.push(`Extras: ${ex.join(', ')}`);
    for (const c of cleans) lines.push(`In-stay clean: ${dayName(c.date)}${c.cleaner ? ` (${c.cleaner})` : ''}`);
    if (body.cleaner) lines.push(`Checkout cleaner: ${body.cleaner}`);
    if (body.checkoutNotes) lines.push(`Checkout notes: ${body.checkoutNotes}`);
    if (body.comments) lines.push(`Comments: ${body.comments}`);
    let warning = null;
    if (unit) {
      const a = await checkAvailability(unit.id, p.check_in, p.check_out, null).catch(() => ({ available: true }));
      if (!a.available) warning = `${unit.label} isn't free for those dates, so saving will fail. Pick another unit or make it floating.`;
    }
    return { kind: unit ? 'create_unit' : 'create_floating', unitId: unit ? unit.id : null, body, title: unit ? 'New booking' : 'New floating booking', lines, warning };
  }

  const b = await prisma.booking.findFirst({ where: { id: String(p.booking_id || ''), ...owned(hostId) }, select: BOOKING_SELECT });
  if (!b) return { error: 'I couldn\'t find that booking' };
  const who = `${b.guestName || 'the booking'} (${isoOf(b.checkIn)} → ${isoOf(b.checkOut)})`;
  if (p.action === 'cancel') return { kind: 'update', bookingId: b.id, body: { status: 'cancelled' }, title: 'Cancel booking', lines: [`Cancel ${who}`, b.unitId && ctx.byId[b.unitId] ? ctx.byId[b.unitId].label : 'Floating booking'], danger: true };

  const ci = validIso(p.check_in) ? p.check_in : isoOf(b.checkIn), co = validIso(p.check_out) ? p.check_out : isoOf(b.checkOut);
  if (co <= ci) return { error: 'check-out would be before check-in' };
  if (ci !== isoOf(b.checkIn)) { body.checkIn = ci; lines.push(`Check-in: ${dayName(isoOf(b.checkIn))} → ${dayName(ci)}`); }
  if (co !== isoOf(b.checkOut)) { body.checkOut = co; lines.push(`Check-out: ${dayName(isoOf(b.checkOut))} → ${dayName(co)}`); }
  if (p.unit) {
    const code = String(p.unit).replace(/[[\]\s]/g, '');
    const unit = /^floating$/i.test(code) ? null : ctx.byCode[code];
    if (!unit && !/^floating$/i.test(code)) return { error: `I don't know unit ${p.unit}` };
    if ((unit ? unit.id : null) !== b.unitId) { body.unitId = unit ? unit.id : null; lines.push(`Unit: ${b.unitId && ctx.byId[b.unitId] ? ctx.byId[b.unitId].label : 'floating'} → ${unit ? unit.label : 'floating'}`); }
  }
  if (p.guest_name && p.guest_name !== b.guestName) { body.guestName = clip(p.guest_name, 120); lines.push(`Guest: ${b.guestName || '—'} → ${body.guestName}`); }
  if (p.guest_phone) { body.guestPhone = clip(p.guest_phone, 40); lines.push(`Phone: ${body.guestPhone}`); }
  if (p.guest_email) { body.guestEmail = clip(p.guest_email, 160); lines.push(`Email: ${body.guestEmail}`); }
  if (p.guest_count > 0 && p.guest_count !== b.guestCount) { body.guestCount = p.guest_count; lines.push(`Guests: ${body.guestCount}`); }
  if (/^\d{1,2}:\d{2}$/.test(p.arrival_time || '')) { body.arrivalTime = p.arrival_time; lines.push(`Arriving: ${p.arrival_time}`); }
  const fieldOf = { earlyCheckIn: 'earlyCheckIn', lateCheckOut: 'lateCheckOut', extraMattress: 'extraMattress', hairDryer: 'hairDryer' };
  for (const [k, f, l] of flags) if (set(p[k]) && yes(p[k]) !== !!b[fieldOf[f]]) { body[f] = yes(p[k]); lines.push(`${l}: ${yes(p[k]) ? 'add' : 'remove'}`); }
  const adds = (p.add_cleans || []).filter((c) => validIso(c.date)), removes = (p.remove_clean_dates || []).filter(validIso);
  if (adds.length || removes.length) {
    let cleans = (b.cleans || []).map((c) => ({ date: c.date ? isoOf(c.date) : null, cleaner: c.cleaner, paymentMethod: c.paymentMethod }));
    cleans = cleans.filter((c) => !removes.includes(c.date));
    for (const c of adds) {
      if (c.date <= ci || c.date >= co) return { error: `the clean on ${c.date} is outside the stay` };
      cleans = cleans.filter((x) => x.date !== c.date).concat({ date: c.date, cleaner: cleanerOk(c.cleaner) || null, paymentMethod: 'prepaid' });
    }
    cleans.sort((a, z) => String(a.date).localeCompare(String(z.date)));
    body.cleans = cleans;
    for (const d of removes) lines.push(`Remove in-stay clean: ${dayName(d)}`);
    for (const c of adds) lines.push(`In-stay clean: ${dayName(c.date)}${c.cleaner ? ` (${cleanerOk(c.cleaner)})` : ''}`);
  }
  if (p.checkout_cleaner) { body.cleaner = cleanerOk(p.checkout_cleaner); lines.push(`Checkout cleaner: ${body.cleaner}`); }
  if (p.checkout_notes) { body.checkoutNotes = clip(p.checkout_notes, 500); lines.push(`Checkout notes: ${body.checkoutNotes}`); }
  if (p.comments) { body.comments = clip(p.comments, 1000); lines.push(`Comments: ${body.comments}`); }
  if (!lines.length) return null;
  let warning = null;
  const unitAfter = 'unitId' in body ? body.unitId : b.unitId;
  if (unitAfter && (body.checkIn || body.checkOut || 'unitId' in body)) {
    const a = await checkAvailability(unitAfter, ci, co, b.id).catch(() => ({ available: true }));
    if (!a.available) warning = 'Those dates clash with another booking on that unit.';
  }
  return { kind: 'update', bookingId: b.id, body, title: `Update ${who}`, lines, warning };
}

module.exports = { chat, buildProposal, contextFor, toolCleaningDay, toolFindBookings, TOOLS, REPLY_SCHEMA };
