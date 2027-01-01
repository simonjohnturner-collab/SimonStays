// Public "Ask Todd" API for the shopfront. Anyone viewing a stay can ask; a
// signed-in guest's questions are tied to their account (and booking, if any).
// Each question is a paid Claude call, so it's rate-limited per IP and session.
const express = require('express');
const prisma = require('../lib/prisma');
const { optionalGuest } = require('../middleware/auth');
const askSimon = require('../utils/askSimon');

const router = express.Router();
router.use(optionalGuest);

const MAX_LEN = 500;
const LIMITS = { ip: 40, session: 25 }; // questions per hour
const hits = new Map(); // key -> [timestamps]
function overLimit(key, max) {
  const now = Date.now(), cutoff = now - 60 * 60 * 1000;
  const list = (hits.get(key) || []).filter((t) => t > cutoff);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > cutoff)) hits.delete(k);
  return false;
}
const cleanSession = (s) => (typeof s === 'string' && /^[\w-]{8,64}$/.test(s) ? s : null);

const out = (q) => ({
  id: q.id, question: q.question, createdAt: q.createdAt,
  // Once the host has answered, the guest sees the host's answer.
  answer: q.hostAnswer || q.answer, waiting: q.status === 'needs_answer', fromHost: !!q.hostAnswer,
});

// POST /public/ask { propertyId, unitId?, question, sessionId }
router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    const question = String(b.question || '').trim();
    const sessionId = cleanSession(b.sessionId);
    if (!question) return res.status(400).json({ error: 'empty', message: 'Type a question first.' });
    if (question.length > MAX_LEN) return res.status(400).json({ error: 'too_long', message: `Please keep it under ${MAX_LEN} characters.` });
    if (overLimit('ip:' + req.ip, LIMITS.ip) || (sessionId && overLimit('s:' + sessionId, LIMITS.session))) {
      return res.status(429).json({ error: 'rate_limited', message: "You've asked a lot of questions — please try again a bit later, or message your host." });
    }
    const property = await prisma.property.findUnique({ where: { id: String(b.propertyId || '') }, select: { id: true } });
    if (!property) return res.status(404).json({ error: 'not_found' });
    const unit = b.unitId ? await prisma.unit.findFirst({ where: { id: String(b.unitId), propertyId: property.id }, select: { id: true } }) : null;
    const LANG_NAMES = { af: 'Afrikaans', zu: 'isiZulu', xh: 'isiXhosa', st: 'Sesotho', fr: 'French', de: 'German', pt: 'Portuguese', es: 'Spanish', zh: 'Mandarin Chinese (Simplified Chinese characters)' };
    const lc = String((b.lang && b.lang.code) || '').toLowerCase();
    const lang = LANG_NAMES[lc] ? { code: lc, name: LANG_NAMES[lc] } : null;
    const q = await askSimon.ask({ propertyId: property.id, unitId: unit ? unit.id : null, question, sessionId, guestAccountId: req.guestId || null, lang });
    res.status(201).json({ question: out(q) });
  } catch (e) { next(e); }
});

// GET /public/ask/history?propertyId=&sessionId= — this visitor's earlier questions
// on a property, including answers the host has since given.
router.get('/history', async (req, res, next) => {
  try {
    const sessionId = cleanSession(req.query.sessionId);
    if (!req.guestId && !sessionId) return res.json({ questions: [] });
    const who = [];
    if (req.guestId) who.push({ guestAccountId: req.guestId });
    if (sessionId) who.push({ sessionId });
    const qs = await prisma.askQuestion.findMany({
      where: { propertyId: String(req.query.propertyId || ''), status: { not: 'dismissed' }, OR: who },
      orderBy: { createdAt: 'asc' }, take: 50,
    });
    res.json({ questions: qs.map(out) });
  } catch (e) { next(e); }
});

// ---- Todd: the front-page search chat (utils/simonSearch.js) ----
const simon = require('../utils/simonSearch');
const SEARCH_LIMITS = { ip: 40, session: 40 }; // chat turns per hour
const LANG_NAMES = { af: 'Afrikaans', zu: 'isiZulu', xh: 'isiXhosa', st: 'Sesotho', fr: 'French', de: 'German', pt: 'Portuguese', es: 'Spanish', zh: 'Mandarin Chinese (Simplified Chinese characters)' };

// GET /public/ask/simon/status — is the AI search on? (No key → classic search only.)
router.get('/simon/status', (req, res) => res.json({ enabled: simon.enabled() }));

// POST /public/ask/simon { message, history:[{role,text}], sessionId, focusUnitId?, lang? }
router.post('/simon', async (req, res, next) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    const sessionId = cleanSession(b.sessionId);
    if (!message) return res.status(400).json({ error: 'empty', message: 'Tell Todd what you’re looking for first.' });
    if (message.length > 1500) return res.status(400).json({ error: 'too_long', message: 'Please keep it under 1 500 characters.' });
    if (overLimit('sip:' + req.ip, SEARCH_LIMITS.ip) || (sessionId && overLimit('ss:' + sessionId, SEARCH_LIMITS.session))) {
      return res.status(429).json({ error: 'rate_limited', message: 'You’ve sent Todd a lot of messages. Please try again a bit later, or use the search.' });
    }
    // A contact left after Todd asked for one: attach it to their waiting question.
    const contact = simon.contactIn(message);
    if (contact && (sessionId || req.guestId)) {
      await prisma.askQuestion.updateMany({
        where: { source: 'search', status: 'needs_answer', contact: null, ...(req.guestId ? { guestAccountId: req.guestId } : { sessionId }) },
        data: { contact },
      }).catch(() => {});
    }
    const lc = String((b.lang && b.lang.code) || '').toLowerCase();
    const lang = LANG_NAMES[lc] ? { code: lc, name: LANG_NAMES[lc] } : null;
    // On SimonSells, Todd sells property (utils/toddSales.js), not stays.
    if (b.mode === 'sales') {
      try {
        const r = await require('../utils/toddSales').chat({ message, history: Array.isArray(b.history) ? b.history : [], lang, key: sessionId || req.guestId || req.ip });
        if (r.callback) {
          const hist = (Array.isArray(b.history) ? b.history : []).slice(-10).map((h) => `${h && h.role === 'assistant' ? 'Todd' : 'Visitor'}: ${String((h && h.text) || '').slice(0, 600)}`);
          const conversation = [...hist, `Visitor: ${message}`, `Todd: ${r.message}`].join('\n');
          await require('../utils/toddSales').logCallback(r.callback, { guestAccountId: req.guestId || null, conversation }).catch((e) => console.error('[todd-sales] callback not saved', e.message));
        }
        return res.json({ message: r.message, recommendations: [], webPlaces: [], saleListings: r.saleListings, callback: !!r.callback, waiting: null });
      } catch (e) {
        console.error('[todd-sales] chat failed:', e.status || '', e.message);
        return res.status(502).json({ error: 'failed', message: 'Todd couldn’t answer just now. Please try again.' });
      }
    }
    let reply;
    try {
      reply = await simon.chat({ message, history: Array.isArray(b.history) ? b.history : [], focusUnitId: b.focusUnitId ? String(b.focusUnitId) : null, lang, key: sessionId || req.guestId || req.ip });
    } catch (e) {
      console.error('[simon-search] chat failed:', e.status || '', e.message);
      return res.status(502).json({ error: 'failed', message: 'Todd couldn’t answer just now. Please try again, or use the search.' });
    }
    // A guest who has booked and needs help with the stay: Todd hands them to Jeeves.
    if (reply.stayHelp) {
      const handoff = await jeevesHandoff(req.guestId, message).catch((e) => { console.error('[todd->jeeves] handoff failed', e.message); return { signIn: !req.guestId }; });
      return res.json({ message: reply.message, recommendations: [], webPlaces: [], waiting: null, handoff });
    }
    let waiting = null;
    if (reply.needs_host) {
      const q = await simon.escalate({ reply, question: message, sessionId, guestAccountId: req.guestId || null, contact }).catch((e) => { console.error('[simon-search] escalate failed', e.message); return null; });
      waiting = q ? q.id : null;
    }
    if (reply.referral) {
      await simon.createReferral({ referral: reply.referral, sessionId }).catch((e) => console.error('[simon-search] referral failed', e.message));
    }
    res.json({ message: reply.message, recommendations: reply.recommendations, webPlaces: reply.web_places || [], waiting });
  } catch (e) { next(e); }
});

// Todd -> Jeeves. Signed in with a stay: Jeeves answers the message straight away, on
// that trip, and the page opens his chat. Not signed in (an Airbnb guest, say): the page
// sends them to /jeeves, which finds their booking first and then asks Jeeves.
async function jeevesHandoff(guestId, message) {
  if (!guestId) return { signIn: true, message };
  const concierge = require('../utils/concierge');
  const stays = (await concierge.staysFor(guestId)).filter((x) => !x.demo);
  if (!stays.length) return { signIn: true, message };
  const today = new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10); // SAST
  const s = stays.find((x) => x.checkIn <= today) || stays[0]; // the stay they're on, else the next
  const trip = await concierge.tripFor(guestId, s.id);
  if (!trip) return { signIn: true, message };
  const reply = await concierge.chat({ trip, message, history: [] });
  let q = null;
  if (reply.needs_host) q = await concierge.escalate({ trip, reply, question: message, guestId }).catch((e) => { console.error('[concierge] escalate failed', e.message); return null; });
  return {
    bookingId: s.id, name: s.name, message,
    reply: { message: reply.message, webPlaces: reply.places || [], waiting: q && trip.known && !trip.demo ? q.id : null },
  };
}

// POST /public/ask/concierge { bookingId, message, history } — Jeeves, for a signed-in
// guest from booking to check-out (utils/concierge.js).
router.post('/concierge', async (req, res, next) => {
  try {
    if (!req.guestId) return res.status(401).json({ error: 'sign_in', message: 'Please sign in to chat to Jeeves.' });
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ error: 'empty', message: 'Tell Jeeves what you need first.' });
    if (message.length > 1500) return res.status(400).json({ error: 'too_long', message: 'Please keep it under 1 500 characters.' });
    if (overLimit('cg:' + req.guestId, 60)) return res.status(429).json({ error: 'rate_limited', message: 'That’s a lot of messages. Please try again a bit later, or message your host.' });
    const concierge = require('../utils/concierge');
    const trip = await concierge.tripFor(req.guestId, b.bookingId);
    if (!trip) return res.status(404).json({ error: 'not_on_trip', message: 'Jeeves is there for you once your booking is confirmed, until you check out.' });
    let reply;
    try { reply = await concierge.chat({ trip, message, history: Array.isArray(b.history) ? b.history : [] }); } catch (e) {
      console.error('[concierge] chat failed:', e.status || '', e.message);
      return res.status(502).json({ error: 'failed', message: 'Jeeves couldn’t answer just now. Please try again, or message your host.' });
    }
    let q = null;
    if (reply.needs_host) q = await concierge.escalate({ trip, reply, question: message, guestId: req.guestId }).catch((e) => { console.error('[concierge] escalate failed', e.message); return null; });
    res.json({ message: reply.message, recommendations: [], webPlaces: reply.places, waiting: q && trip.known && !trip.demo ? q.id : null, passedToHost: !!q });
  } catch (e) { next(e); }
});

// GET /public/ask/concierge/stays — the stays a signed-in guest can talk to Jeeves about.
router.get('/concierge/stays', async (req, res, next) => {
  try {
    if (!req.guestId) return res.status(401).json({ error: 'sign_in' });
    res.json({ stays: await require('../utils/concierge').staysFor(req.guestId) });
  } catch (e) { next(e); }
});

// GET /public/ask/concierge/answers?bookingId= — the host's replies, for Jeeves's chat.
router.get('/concierge/answers', async (req, res, next) => {
  try {
    if (!req.guestId) return res.status(401).json({ error: 'sign_in' });
    const concierge = require('../utils/concierge');
    const trip = await concierge.tripFor(req.guestId, req.query.bookingId);
    res.json({ answers: trip ? await concierge.answersFor(req.guestId, trip) : [] });
  } catch (e) { next(e); }
});

// GET /public/ask/simon/answers?sessionId= — the host's replies to this visitor's
// search questions, for the chat to show.
router.get('/simon/answers', async (req, res, next) => {
  try {
    const sessionId = cleanSession(req.query.sessionId);
    if (!req.guestId && !sessionId) return res.json({ answers: [] });
    const who = [];
    if (req.guestId) who.push({ guestAccountId: req.guestId });
    if (sessionId) who.push({ sessionId });
    const qs = await prisma.askQuestion.findMany({
      where: { source: 'search', OR: who, status: { in: ['needs_answer', 'taught', 'answered'] } },
      orderBy: { createdAt: 'asc' }, take: 30,
    });
    const site = (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
    res.json({ answers: qs.map((q) => ({
      id: q.id, waiting: q.status === 'needs_answer', answer: q.status === 'needs_answer' ? null : (q.hostAnswer || q.answer), answeredAt: q.answeredAt,
      offer: q.offerToken ? { link: `${site}/invoice/${q.offerToken}`, cents: q.offerCents } : null,
    })) });
  } catch (e) { next(e); }
});

// POST /public/ask/jeeves-demo { message, history } — the public Jeeves demo on
// /concierge (a made-up apartment in Sandton). Paid Claude calls with web search, so
// tightly limited: per IP, and for the whole site per day.
let demoDay = { day: '', n: 0 };
router.post('/jeeves-demo', async (req, res, next) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ error: 'empty', message: 'Ask Jeeves something first.' });
    if (message.length > 600) return res.status(400).json({ error: 'too_long', message: 'Please keep it under 600 characters.' });
    const day = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
    if (demoDay.day !== day) demoDay = { day, n: 0 };
    if (overLimit('jd:' + req.ip, 12) || demoDay.n >= Number(process.env.JEEVES_DEMO_DAILY || 300)) {
      return res.status(429).json({ error: 'rate_limited', message: 'Jeeves has had a busy day of demos. Sign up free to try him with your own place.' });
    }
    demoDay.n++;
    let reply;
    try { reply = await require('../utils/concierge').demoChat({ message, history: Array.isArray(b.history) ? b.history.slice(-10) : [] }); } catch (e) {
      console.error('[jeeves-demo] failed:', e.status || '', e.message);
      return res.status(502).json({ error: 'failed', message: 'Jeeves couldn’t answer just now. Please try again.' });
    }
    res.json({ message: reply.message, webPlaces: reply.places || [] });
  } catch (e) { next(e); }
});

module.exports = router;
