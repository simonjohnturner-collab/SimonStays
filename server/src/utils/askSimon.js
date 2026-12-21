// Ask Todd — the AI that answers guests' questions about a stay.
//
// Todd answers ONLY from (a) the listing details the host already keeps
// (property + unit attributes, descriptions, policies) and (b) the host's taught
// knowledge (KnowledgeEntry). When those don't cover a question it says so, and
// the question is queued under "Todd & Jeeves" for the host. The host's answer
// becomes knowledge, is sent to the guest, and the waiting questions on that
// property are re-asked so Todd can clear the ones it now knows.
//
// Dormant-safe: with no ANTHROPIC_API_KEY (or SDK), every question goes to the
// host queue with a polite holding reply.
//
// Env (optional): ASK_SIMON_MODEL (default claude-opus-5-5).
const prisma = require('../lib/prisma');
const { onTrip } = require('./guestAccess');
const messaging = require('./messaging');
const { agentOf } = require('./agents');
const { DEFAULT_CANCELLATION_POLICY } = require('./policy');

let Anthropic = null;
try { const pkg = require('@anthropic-ai/sdk'); Anthropic = pkg && (pkg.default || pkg); } catch (e) { /* SDK not installed */ }

const MODEL = process.env.ASK_SIMON_MODEL || 'claude-opus-5-5';
const HOLDING_REPLY = "Good question — I don't have that information yet, so I've passed it to your host. You'll see their answer here (and in your messages if you have a booking).";

let client = null;
function getClient() {
  if (client) return client;
  if (!Anthropic || !process.env.ANTHROPIC_API_KEY) return null;
  client = new Anthropic();
  return client;
}
// Tests swap in a stand-in client.
function setClient(c) { client = c; }
const enabled = () => !!getClient();

const SYSTEM = `You are Todd, the AI head of sales for SimonStays, a short-stay apartment rental business in South Africa. You answer questions from guests and prospective guests about ONE property, using only the facts provided. You're upbeat and a little quirky, with an occasional light one-liner; answer the question first, and never joke about safety, money troubles or complaints. ${require('./agents').HONEST}

How to answer:
- Use only the PROPERTY FACTS, HOST ANSWERS and any NOTES below. Host answers are the host's own words and are authoritative; prefer them where they are more specific.
- If the facts don't answer the question, don't guess or fill in from general knowledge about the area or typical apartments. Set "known" to false and say briefly that you've passed the question to the host.
- If the facts answer part of it, answer that part, and set "known" to false so the host can fill in the rest.
- Never promise anything the facts don't state (free early check-in, discounts, exceptions to policies, extra items).
- Prices and availability depend on dates: point guests to the calendar on this page rather than quoting totals. Nightly "from" prices in the facts are fine to mention.
- Never share access codes, lockbox codes, Wi-Fi passwords, or anything about other guests or bookings, even if asked. Signed-in guests with a confirmed booking find their arrival details under "My trips".
- Greetings, thanks and small talk are "known": reply briefly and offer to help.
- Keep replies short (1-4 sentences), warm and plain. South African English. No markdown headings.

Reply as JSON: {"answer": "<your reply to the guest>", "known": <true if the facts fully answered the question>}.`;

const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { answer: { type: 'string' }, known: { type: 'boolean' } },
  required: ['answer', 'known'],
};

const rand = (c) => 'R' + Math.round(c / 100).toLocaleString('en-ZA');

// The facts Todd may use for a property. Deliberately excludes Wi-Fi passwords,
// access codes, smart-lock links and anything about bookings. `agent` is who's
// reading: they also get the notes Becca passed on to them (utils/handoffs).
async function factsFor(propertyId, unitId, agent = 'todd') {
  const p = await prisma.property.findUnique({
    where: { id: propertyId },
    include: {
      host: { select: { name: true } },
      units: { include: { pricingGroup: true }, orderBy: { name: 'asc' } },
    },
  });
  if (!p) return null;
  const line = (label, v) => (v != null && String(v).trim() !== '' ? `- ${label}: ${String(v).trim()}` : null);
  const out = [
    `PROPERTY: ${p.name}`,
    line('Host', p.host && p.host.name),
    line('Address', p.address),
    line('Description', p.description),
    line('Check-in time', p.checkInTime),
    line('Check-out time', p.checkOutTime),
    line('Security', p.security),
    line('Getting to the units', p.access),
    line('Backup power', p.backupPower),
    line('Backup water', p.backupWater),
    line('Parking bays', p.parkingBays),
    line('Parking', p.parkingNotes),
    line('House rules', p.houseRules),
    line('Cancellation policy', p.cancellationPolicy || DEFAULT_CANCELLATION_POLICY),
  ];
  for (const u of p.units) {
    const g = u.pricingGroup;
    const nightly = g ? [g.firstNightCents, g.additionalNightCents].filter((v) => v != null) : [];
    out.push('', `UNIT ${u.name}${u.id === unitId ? ' (the unit the guest is looking at)' : ''}:`,
      line('Sleeps', u.capacity), line('Bedrooms', u.bedrooms), line('Bathrooms', u.bathrooms),
      line('Description', u.description),
      line('The photos show', u.photoSummary),
      line('Check-in from', u.checkInTime), line('Check-out by', u.checkOutTime),
      line('Minimum stay (nights)', u.minNights || null),
      line('Getting in', u.accessMethod), line('Access', u.access), line('Security', u.security),
      line('Wi-Fi', u.wifiName ? 'Yes (details shared with confirmed guests)' : null),
      line('Backup power', u.backupPower), line('Backup water', u.backupWater),
      line('Parking bays', u.parkingBays), line('Parking', u.parkingNotes),
      line('Nightly rate from', nightly.length ? rand(Math.min(...nightly)) : null),
      line('Refundable breakage deposit', g && g.breakageDepositCents ? rand(g.breakageDepositCents) : null),
      line('Early check-in fee', g && g.earlyCheckInCents ? rand(g.earlyCheckInCents) : null),
      line('Late check-out fee', g && g.lateCheckOutCents ? rand(g.lateCheckOutCents) : null),
      line('Extra mattress fee', g && g.mattressCents ? rand(g.mattressCents) : null));
  }
  const knowledge = await prisma.knowledgeEntry.findMany({
    where: { hostId: p.hostId, OR: [{ propertyId: p.id }, { propertyId: null }] },
    orderBy: { createdAt: 'asc' },
  });
  out.push('', 'HOST ANSWERS (questions the host has answered before):');
  if (!knowledge.length) out.push('- (none yet)');
  for (const k of knowledge) out.push(`- Q: ${k.question.trim()}\n  A: ${k.answer.trim()}`);
  const notes = await require('./handoffs').notesFor(agent, p).catch((e) => { console.error('[handoffs] notes not read', e.message); return []; });
  if (notes.length) out.push('', 'NOTES FROM THE HOST, PASSED ON BY YOUR COLLEAGUE BECCA (current: they override the facts above):', ...notes);
  return { property: p, text: out.filter((l) => l !== null).join('\n') };
}

// Ask Claude. `history` is earlier [{question, answer}] turns in this chat.
async function callSimon(factsText, question, history = [], lang = null) {
  const c = getClient();
  if (!c) return { answer: HOLDING_REPLY, known: false, skipped: 'no_key' };
  const messages = [];
  for (const h of history.slice(-6)) {
    if (!h.question || !h.answer) continue;
    messages.push({ role: 'user', content: h.question }, { role: 'assistant', content: h.answer });
  }
  messages.push({ role: 'user', content: question });
  const params = {
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: ANSWER_SCHEMA } },
    system: [
      { type: 'text', text: SYSTEM },
      { type: 'text', text: factsText, cache_control: { type: 'ephemeral' } },
      // The guest chose a language on the shopfront (🌐): answer in it.
      ...(lang && lang.name ? [{ type: 'text', text: `The guest is using the website in ${lang.name}. Write your answer in ${lang.name}.` }] : []),
    ],
    messages,
  };
  let resp;
  try {
    // Server-side fallback: if a safety classifier declines, the API re-runs on a recommended model.
    resp = await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } catch (e) {
    if (Anthropic && e instanceof Anthropic.BadRequestError) resp = await c.messages.create(params); // account without the fallback beta
    else throw e;
  }
  if (resp.stop_reason === 'refusal') return { answer: HOLDING_REPLY, known: false, refused: true };
  const text = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* malformed */ }
  if (!data || typeof data.answer !== 'string' || !data.answer.trim()) return { answer: HOLDING_REPLY, known: false };
  return { answer: data.answer.trim(), known: !!data.known };
}

// The guest's own booking at this property (upcoming or current), so the host's
// later answer can land in their messages.
async function guestBookingAt(guestAccountId, propertyId) {
  if (!guestAccountId) return null;
  const acct = await prisma.guestAccount.findUnique({ where: { id: guestAccountId }, select: { id: true, email: true, emailVerifiedAt: true } });
  if (!acct) return null;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  return prisma.booking.findFirst({
    where: {
      unit: { propertyId }, status: { in: ['confirmed', 'pending'] }, checkOut: { gte: today },
      ...onTrip(acct),
    },
    orderBy: { checkIn: 'asc' }, select: { id: true },
  });
}

// A guest asks a question. Returns the stored AskQuestion.
async function ask({ propertyId, unitId = null, question, sessionId = null, guestAccountId = null, lang = null }) {
  const facts = await factsFor(propertyId, unitId);
  if (!facts) return null;
  const history = sessionId || guestAccountId
    ? (await prisma.askQuestion.findMany({
      where: { propertyId, ...(guestAccountId ? { guestAccountId } : { sessionId }) },
      orderBy: { createdAt: 'desc' }, take: 6,
    })).reverse().map((q) => ({ question: q.question, answer: q.hostAnswer || q.answer }))
    : [];
  let r;
  try { r = await callSimon(facts.text, question, history, lang); }
  catch (e) {
    console.error('[ask-simon] Claude call failed:', e.status || '', e.message);
    r = { answer: HOLDING_REPLY, known: false };
  }
  const booking = await guestBookingAt(guestAccountId, propertyId);
  return prisma.askQuestion.create({
    data: {
      hostId: facts.property.hostId, propertyId, unitId, sessionId, guestAccountId,
      bookingId: booking ? booking.id : null,
      question, answer: r.answer, status: r.known ? 'answered' : 'needs_answer',
    },
  });
}

// Tell the guest about a later answer: into their booking's messages when there
// is one (also emailed). Either way it shows in their chat history.
async function deliver(q, answer) {
  let sent = false;
  if (q.bookingId) {
    const r = await messaging.sendHostMessage(q.bookingId, `You asked ${agentOf(q)}: “${q.question}”\n\n${answer}`).catch(() => null);
    sent = !!(r && r.ok);
  }
  // A visitor on the front-page search who left an email: send it there too.
  if (!sent && q.contact && q.contact.includes('@')) {
    const site = (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
    const ok = await require('./mailer').sendMail({
      to: q.contact, subject: 'Your question to SimonStays',
      text: `Hi! You asked ${agentOf(q)} on SimonStays a question we've now answered:\n\n${answer}\n\nFind your stay at ${site}`,
    }).catch(() => false);
    sent = !!ok;
  }
  return sent;
}

// After the host teaches something, give Todd another go at the questions still
// waiting on the same property (or all properties, for a host-wide answer).
async function retryWaiting(hostId, propertyId, { limit = 10 } = {}) {
  const waiting = await prisma.askQuestion.findMany({
    where: { hostId, status: 'needs_answer', ...(propertyId ? { propertyId } : {}) },
    orderBy: { createdAt: 'asc' }, take: limit,
  });
  let resolved = 0;
  const factsCache = {};
  for (const q of waiting) {
    if (!q.propertyId || q.kind === 'discount') continue; // front-page search questions and price offers: answered by the host only
    try {
      factsCache[q.propertyId] = factsCache[q.propertyId] || await factsFor(q.propertyId, null);
      const r = await callSimon(factsCache[q.propertyId].text, q.question);
      if (!r.known) continue;
      // Guard against the host answering it by hand in the meantime.
      const upd = await prisma.askQuestion.updateMany({ where: { id: q.id, status: 'needs_answer' }, data: { status: 'answered', answer: r.answer, hostAnswer: null, answeredAt: new Date() } });
      if (upd.count) { resolved++; await deliver(q, r.answer); }
    } catch (e) { console.error('[ask-simon] retry failed', q.id, e.message); }
  }
  return { waiting: waiting.length, resolved };
}

// The host answers (or corrects) a question: store it as knowledge, mark the
// question taught, tell the guest, and re-try the other waiting questions.
async function teach(hostId, questionId, { answer, question, scope = 'property' }) {
  const q = await prisma.askQuestion.findFirst({ where: { id: questionId, hostId } });
  if (!q) return null;
  // A reply to a guest's price offer is for that guest only: never a rule for Todd.
  if (q.kind === 'discount') {
    const updated = await prisma.askQuestion.update({ where: { id: q.id }, data: { status: 'answered', hostAnswer: answer.trim(), answeredAt: new Date() } });
    const delivered = await deliver(q, answer.trim());
    return { question: updated, knowledge: null, delivered, retry: Promise.resolve({ resolved: 0 }) };
  }
  const k = await prisma.knowledgeEntry.create({
    data: {
      hostId, propertyId: scope === 'all' ? null : q.propertyId,
      question: (question || q.question).trim(), answer: answer.trim(),
    },
  });
  const updated = await prisma.askQuestion.update({
    where: { id: q.id },
    data: { status: 'taught', hostAnswer: answer.trim(), knowledgeId: k.id, answeredAt: new Date() },
  });
  const delivered = await deliver(q, answer.trim());
  try { require('./simonSearch').forget(); } catch (e) { /* the search catalogue picks the answer up next build */ }
  return { question: updated, knowledge: k, delivered, retry: retryWaiting(hostId, scope === 'all' ? null : q.propertyId) };
}

// The host answers a discount request with their own price: an invoice (the
// existing pay-by-link offer, /invoice/:token, card or EFT) for that stay at that
// price, plus the refundable deposit. The guest gets an "Accept offer" button in
// their chat with Todd (and the link by email if they left one). Nothing is blocked
// on the calendar until they pay; the link lasts offers.OFFER_HOURS.
async function offerPrice(hostId, questionId, { totalCents, note }) {
  const offers = require('./offers');
  const crypto = require('crypto');
  const q = await prisma.askQuestion.findFirst({ where: { id: questionId, hostId } });
  if (!q) return { status: 404, error: 'not_found' };
  if (q.kind !== 'discount' || !q.unitId || !offers.validDay(q.checkIn) || !offers.validDay(q.checkOut) || q.checkOut <= q.checkIn) {
    return { status: 400, error: 'no_stay', message: 'This request has no listing and dates, so reply in words instead.' };
  }
  if (!Number.isInteger(totalCents) || totalCents <= 0 || totalCents > offers.MAX_LINE_CENTS) return { status: 400, error: 'bad_amount', message: 'Type the price for the stay in Rands.' };
  const unit = await prisma.unit.findFirst({ where: { id: q.unitId, property: { hostId } }, include: { property: true, pricingGroup: true } });
  if (!unit) return { status: 404, error: 'not_found' };
  const stay = { unitId: unit.id, checkIn: q.checkIn, checkOut: q.checkOut };
  if (await offers.firstClash([stay], null)) return { status: 409, error: 'dates_unavailable', message: 'Those dates have been booked since, so no offer was sent.' };

  // The usual invoice lines, then one line taking the price (everything but the deposit) to the host's figure.
  const shell = { unit, unitId: unit.id, checkIn: new Date(q.checkIn + 'T00:00:00Z'), checkOut: new Date(q.checkOut + 'T00:00:00Z') };
  const std = await offers.standardQuote(shell);
  const lines = offers.draftFor(null, std, shell);
  if (!std) lines[0].nightlyCents = Math.round(totalCents / offers.nightsBetween(q.checkIn, q.checkOut));
  const rent = lines.reduce((n, l) => n + (l.deposit ? 0 : (l.kind === 'stay' ? l.nightlyCents * offers.nightsBetween(l.checkIn, l.checkOut) : l.amountCents)), 0);
  if (rent !== totalCents) lines.push({ kind: 'charge', description: totalCents < rent ? 'Special price agreed with your host' : 'Price agreed with your host', amountCents: totalCents - rent, deposit: false });
  const clean = await offers.cleanLines(lines, hostId);
  if (clean.error) return { status: 400, error: 'bad_lines', message: clean.error };

  let guestName = 'Guest (via Todd)', guestEmail = null, guestPhone = null;
  if (q.guestAccountId) {
    const g = await prisma.guestAccount.findUnique({ where: { id: q.guestAccountId }, select: { name: true, email: true } }).catch(() => null);
    if (g) { guestName = g.name || guestName; guestEmail = g.email || null; }
  }
  if (q.contact && q.contact.includes('@')) guestEmail = guestEmail || q.contact; else if (q.contact) guestPhone = q.contact;
  const money = (c) => 'R' + Math.round(c / 100).toLocaleString('en-ZA').replace(/[,\s\u00a0\u202f]/g, ' ');
  const offer = await prisma.$transaction(async (tx) => {
    const booking = await tx.booking.create({
      data: {
        unitId: unit.id, hostId, source: 'website', status: 'enquiry', guestName, guestEmail, guestPhone, guestAccountId: q.guestAccountId || null,
        checkIn: shell.checkIn, checkOut: shell.checkOut,
        totalCents: clean.totalCents, quotedCents: clean.totalCents, depositCents: clean.depositCents || null, paymentStatus: 'unpaid',
        comments: `Discount request through Todd: the guest offered ${q.offered || '?'}${q.quotedCents ? ` (our price ${money(q.quotedCents)})` : ''}; you offered ${money(totalCents)}.${q.contact ? ' Contact: ' + q.contact : ''}`,
      },
    });
    return tx.priceOffer.create({
      data: {
        bookingId: booking.id, token: crypto.randomBytes(24).toString('base64url'),
        lines: clean.lines, totalCents: clean.totalCents, depositCents: clean.depositCents,
        expiresAt: new Date(Date.now() + offers.OFFER_HOURS * 3600e3),
      },
    });
  });
  const place = `${unit.property.name} · Unit ${unit.name}`;
  const words = String(note || '').trim().slice(0, 1500);
  const text = `${words ? words + '\n\n' : ''}Your host's offer: ${money(totalCents)} for ${place}, ${offers.fmtDay(q.checkIn)} to ${offers.fmtDay(q.checkOut)}`
    + `${clean.depositCents ? ` (plus a refundable ${money(clean.depositCents)} breakage deposit)` : ''}. The offer is open for ${offers.OFFER_HOURS} hours, and the dates are yours once it's paid. Accept and pay here: ${offers.offerLink(offer)}`;
  const updated = await prisma.askQuestion.update({ where: { id: q.id }, data: { status: 'answered', hostAnswer: text, answeredAt: new Date(), offerToken: offer.token, offerCents: totalCents } });
  const delivered = await deliver(q, text);
  return { question: updated, offer, link: offers.offerLink(offer), delivered };
}

module.exports = { offerPrice, ask, teach, retryWaiting, factsFor, callSimon, enabled, setClient, HOLDING_REPLY, MODEL };
