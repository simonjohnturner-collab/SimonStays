// A cleaner's private links, from their WhatsApp (no sign-in; the link is the key):
//   /public/cleaning/job/:token       one clean: where, when, guest, notes, arrival
//   /public/cleaning/job/:token/arrive "I've arrived"
//   /public/cleaning/day/:token       all of a cleaner's cleans on a day
const express = require('express');
const jobs = require('../utils/cleaningJobs');

const router = express.Router();
const invalid = (res) => res.status(404).json({ error: 'not_found', message: 'This link isn’t valid any more. Ask SimonStays for a new one.' });
const view = (j) => ({
  key: j.key, kind: j.kind, label: j.label, date: j.date, place: j.place, time: j.time,
  guestName: j.guestName, notes: j.notes, cleaner: j.cleaner, arrivedAt: j.arrivedAt,
  arrivalToday: !!j.arrivalToday, seq: j.seq || null, dayCount: j.dayCount || null, reportDone: !!j.reportDone,
});

// Was her report cleared by the host after this page loaded (body.loadedAt)?
async function clearedSince(job, body) {
  const row = await require('../lib/prisma').cleanArrival.findUnique({ where: { jobKey: job.key }, select: { resetAt: true } });
  if (!row || !row.resetAt) return false;
  const at = Date.parse((body && body.loadedAt) || '');
  return !at || row.resetAt.getTime() > at;
}

async function jobOf(req) {
  const key = jobs.keyFromJobToken(req.params.token);
  if (key) return jobs.jobByKey(key);
  // A practice link (the host trying the report): the real clean, as if not started yet.
  const pk = jobs.keyFromPracticeToken(req.params.token);
  const found = pk ? await jobs.jobByKey(pk) : null;
  if (!found) return null;
  return { ...found, practice: true, job: { ...found.job, arrivedAt: null, reportDone: false } };
}
const PRACTICE_ID = () => 'practice-' + require('crypto').randomBytes(6).toString('hex');

const { openIssues } = require('../utils/unitIssues');
// Water or power outages at this unit on the day of the clean (utils/outages).
const outagesAt = (j) => (j.unitId ? require('../utils/outages').forUnits([j.unitId], j.date).then((m) => m[j.unitId] || []).catch(() => []) : Promise.resolve([]));

router.get('/job/:token', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const j = found.job;
    if (found.practice) {
      res.set('Cache-Control', 'no-store');
      const day = await jobs.dayOf(found.job).catch(() => [j]);
      const issues = await openIssues(j).catch(() => []);
      const outages = await outagesAt(j);
      return res.json({
        practice: true, job: view(j), issues, outages, hostId: j.hostId, propertyId: j.propertyId, unitId: j.unitId,
        day: day.map((d) => ({ ...view({ ...d, arrivedAt: null, reportDone: false }), link: jobs.practiceLink(d.key), current: d.key === j.key })),
        lang: null, chat: [], arrival: { condition: null, guests: null }, followups: [], today: jobs.todaySAST(), dayLink: null,
        neuralVoice: require('../utils/tts').enabled(),
      });
    }
    const row = await require('../lib/prisma').cleanArrival.findUnique({ where: { jobKey: j.key }, select: { lang: true, langName: true, chat: true, condition: true, guests: true, followups: true, resetAt: true } });
    found.arrival = { condition: row ? row.condition : null, guests: row ? row.guests : null };
    found.followups = row && Array.isArray(row.followups) ? row.followups.map(forCleaner) : [];
    // This clean's language, or the one the cleaner confirmed before (team page).
    found.lang = row && row.lang ? { code: row.lang, name: row.langName || row.lang }
      : await require('../utils/cleanerAssistant').knownLanguage(j).catch(() => null);
    found.chat = row && Array.isArray(row.chat) ? row.chat.slice(-40).map((m) => ({ role: m.role, text: m.text })) : [];
    res.set('Cache-Control', 'no-store');
    const day = await jobs.dayOf(j).catch(() => [j]);
    const issues = await openIssues(j).catch((e) => { console.error('[cleanerJob] open issues', e.message); return []; });
    const outages = await outagesAt(j);
    res.json({
      job: view(j), issues, outages, hostId: j.hostId, propertyId: j.propertyId, unitId: j.unitId,
      // All of this cleaner's cleans that day, in order: the tabs at the top of the report.
      day: day.map((d) => ({ ...view(d), link: d.link, current: d.key === j.key })),
      lang: found.lang || null, chat: found.chat, arrival: found.arrival, followups: found.followups,
      today: jobs.todaySAST(), dayLink: j.cleaner ? jobs.dayLink(j.hostId, j.cleaner, j.date) : null,
      neuralVoice: require('../utils/tts').enabled(),
      // When the host cleared her report, and when this page loaded: a page opened
      // before the clear mustn't send its old answers back.
      resetAt: row && row.resetAt ? row.resetAt.toISOString() : null, loadedAt: new Date().toISOString(),
    });
  } catch (e) { next(e); }
});

// POST /job/:token/issue-fixed { id } — the cleaner says one of the unit's known
// issues is fixed. It's closed (with its repair job), and the host is told.
router.post('/job/:token/issue-fixed', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const j = found.job;
    const id = String((req.body && req.body.id) || '');
    if (found.practice) return res.json({ ok: true, practice: true, id });
    const who = j.cleaner || 'The cleaner';
    const r = await require('../utils/unitIssues').markFixed(j, id, `${who} said it's fixed at the clean on ${j.date}`);
    if (!r.ok) return res.status(409).json({ error: r.error, message: 'That issue is already closed.' });
    require('../utils/payments').alertHost({ hostId: j.hostId },
      `✅ ${who} marked an issue fixed at ${j.place}: "${r.issue.text}". It's closed on SimonStays. If it isn't really fixed, reopen it from the report or ask Becca.${/let them know/.test(r.result || '') ? ' ' + r.result.replace(/^Done:[^.]*\.\s*/, '') : ''}`).catch(() => {});
    console.log(`[cleanerJob] ${who} marked ${id} fixed at ${j.place}`);
    res.json({ ok: true, id });
  } catch (e) { next(e); }
});

// POST /job/:token/diag { stage, detail, ua } — what happened on the cleaner's phone
// while she added photos (picked, refused and why, uploaded, errors), kept on the
// clean (last 300) and logged, so a "photos won't work" can be traced.
router.post('/job/:token/diag', async (req, res) => {
  try {
    const found = await jobOf(req);
    const b = req.body || {};
    const entry = { at: new Date().toISOString(), stage: String(b.stage || '').slice(0, 40), detail: b.detail == null ? null : JSON.stringify(b.detail).slice(0, 800), ua: String(b.ua || req.get('user-agent') || '').slice(0, 300) };
    console.log('[clean-diag]', found ? `${found.practice ? '(practice) ' : ''}${found.job.cleaner} ${found.job.place}` : 'unknown job', entry.stage, entry.detail || '');
    if (found && !found.practice) {
      const prisma = require('../lib/prisma');
      const row = await prisma.cleanArrival.findUnique({ where: { jobKey: found.job.key }, select: { diag: true } });
      if (row) await prisma.cleanArrival.update({ where: { jobKey: found.job.key }, data: { diag: [...(Array.isArray(row.diag) ? row.diag : []), entry].slice(-300) } });
    }
  } catch (e) { /* diagnostics never fail the page */ }
  res.json({ ok: true });
});

router.post('/job/:token/arrive', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    if (found.practice) return res.json({ arrivedAt: new Date(), practice: true });
    if (found.job.arrivedAt) return res.json({ arrivedAt: found.job.arrivedAt, already: true });
    res.json({ arrivedAt: await jobs.markArrived(found.job) });
  } catch (e) { next(e); }
});

// POST /job/:token/translate { lang: { code, name }, strings: [...] } — the report's
// text in the cleaner's language (saved, so each text is translated once).
router.post('/job/:token/translate', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const { translateTexts, cleanLang } = require('../utils/translate');
    const lang = cleanLang((req.body || {}).lang);
    const strings = Array.isArray((req.body || {}).strings) ? req.body.strings.slice(0, 400) : [];
    if (!lang) return res.status(400).json({ error: 'bad_lang' });
    res.json({ lang, map: lang.code === 'en' ? {} : await translateTexts(lang, strings) });
  } catch (e) { next(e); }
});

// POST /job/:token/language { code, name } — remember the cleaner's language on the clean.
router.post('/job/:token/language', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const lang = require('../utils/translate').cleanLang(req.body || {});
    if (!lang) return res.status(400).json({ error: 'bad_lang' });
    if (found.practice) return res.json({ ok: true, lang });
    const assistant = require('../utils/cleanerAssistant');
    await assistant.saveTurns(found.job, [], lang);
    await assistant.confirmLanguage(found.job, lang).catch(() => {});
    res.json({ ok: true, lang });
  } catch (e) { next(e); }
});

// POST /job/:token/chat { messages: [{ role, text }], lang, progress } — the helper's reply.
router.post('/job/:token/chat', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    if (!job.arrivedAt && !found.practice) return res.status(409).json({ error: 'not_arrived', message: "Tap \"I've arrived\" first." });
    const b = req.body || {};
    const assistant = require('../utils/cleanerAssistant');
    const lang = require('../utils/translate').cleanLang(b.lang);
    const messages = Array.isArray(b.messages) ? b.messages : [];
    const last = messages[messages.length - 1];
    const start = !!b.start && !messages.length;
    if (!start && (!last || last.role !== 'cleaner' || !String(last.text || '').trim())) return res.status(400).json({ error: 'no_message' });
    let unitFacts = '';
    try { unitFacts = job.propertyId ? (await require('../utils/askSimon').factsFor(job.propertyId, job.unitId, 'clement')).text : ''; } catch (e) { /* facts optional */ }
    const day = await jobs.dayOf(job).catch(() => [job]);
    const out = await assistant.reply({ job, day, unitFacts, lang, progress: b.progress, messages, start });
    const text = out.reply || (out.offline
      ? 'The helper is resting right now. Carry on with your report, and WhatsApp Simon if you need anything.'
      : 'Sorry, I didn’t catch that. Could you say it again?');
    if (found.practice) return res.json({ reply: text, language: out.language || null, alerted: false, practice: true, wouldAlert: out.alert || null });
    const turns = start ? [{ role: 'helper', text }] : [{ role: 'cleaner', text: String(last.text).slice(0, 2000) }, { role: 'helper', text }];
    await assistant.saveTurns(job, turns, out.language || null, out.condition).catch(() => {});
    // The cleaner picked or switched language in the chat: remember it on the team page.
    if (out.language) await assistant.confirmLanguage(job, out.language).catch(() => {});
    if (out.alert) {
      await require('../utils/payments').alertHost({ hostId: job.hostId },
        `🚨 ${job.cleaner || 'Your cleaner'} at ${job.place}
${out.alert}
They said: "${String((last && last.text) || '').slice(0, 300)}"`).catch(() => {});
    }
    res.json({ reply: text, language: out.language || null, alerted: !!out.alert });
  } catch (e) { next(e); }
});

// POST /job/:token/photo { dataBase64, contentType } — a photo sent in the helper
// chat (for example the state of the unit on arrival). It's attached to this
// clean's report when the report is submitted.
router.post('/job/:token/photo', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    if (found.practice) return res.status(201).json({ id: PRACTICE_ID(), practice: true });
    if (!job.arrivedAt) return res.status(409).json({ error: 'not_arrived' });
    if (await clearedSince(job, req.body)) return res.status(409).json({ error: 'reset', reset: true });
    const prisma = require('../lib/prisma');
    const img = require('./public').decodeFormPhoto(req.body || {});
    if (!img) return res.status(400).json({ error: 'no_image', message: 'That doesn’t look like a photo.' });
    const n = await prisma.photo.count({ where: { cleanJobKey: job.key } });
    if (n >= 300) return res.status(400).json({ error: 'too_many', message: 'That’s a lot of photos for one clean. Please WhatsApp Simon.' });
    // Which question the photo answers (its field id in the report), or a photo on arrival.
    const fieldId = /^[\w-]{1,80}$/.test(String((req.body || {}).fieldId || '')) ? req.body.fieldId : 'arrival_photos';
    const { toRenderable } = require('../utils/imagePrep');
    const out = await toRenderable(img.buffer, img.contentType);
    const contentHash = require('crypto').createHash('sha256').update(out.buffer).digest('hex');
    const dup = await prisma.photo.findFirst({ where: { cleanJobKey: job.key, fieldId, contentHash, formSubmissionId: null }, select: { id: true } });
    if (dup) return res.json({ id: dup.id, duplicate: true });
    // A copy that only looks the same (re-picked, re-saved, or the same view twice) isn't kept either.
    const pf = require('../utils/photoFingerprint');
    const fingerprint = await pf.fingerprint(out.buffer);
    const lookalike = fingerprint && pf.matchIn(fingerprint, await prisma.photo.findMany({ where: { cleanJobKey: job.key, fieldId, formSubmissionId: null, fingerprint: { not: null } }, select: { id: true, fingerprint: true } }));
    if (lookalike) return res.json({ id: lookalike, duplicate: true });
    const photo = await prisma.photo.create({ data: { cleanJobKey: job.key, fieldId, data: out.buffer, contentHash, fingerprint, contentType: out.contentType, filename: (req.body && req.body.filename) || null } });
    // A photo for a follow-up question counts as her reply (if she hasn't typed one).
    if (fieldId.startsWith('fu_')) {
      const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key } });
      const fus = Array.isArray(row && row.followups) ? row.followups : [];
      const f = fus.find((x) => `fu_${x.id}` === fieldId);
      if (f) {
        f.photos = (f.photos || 0) + 1;
        if (!f.answer) { f.answer = '📷'; f.answerEn = '(sent a photo)'; f.answeredAt = new Date().toISOString(); }
        await prisma.cleanArrival.update({ where: { jobKey: job.key }, data: { followups: fus } });
      }
    }
    res.status(201).json({ id: photo.id });
  } catch (e) { next(e); }
});

// DELETE /job/:token/photo/:id — she removed a photo from the report before submitting.
router.delete('/job/:token/photo/:id', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    if (found.practice) return res.json({ ok: true });
    await require('../lib/prisma').photo.deleteMany({ where: { id: req.params.id, cleanJobKey: found.job.key, formSubmissionId: null } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /job/:token/arrival { condition: 'good'|'okay'|'bad', note, guests: 'no'|'packing'|'simon' }
// — the two quick questions after "I've arrived". 'simon' tells Simon to contact the guests.
router.post('/job/:token/arrival', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    if (found.practice) return res.json({ ok: true, practice: true });
    const b = req.body || {};
    const prisma = require('../lib/prisma');
    const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key } });
    const data = {};
    const LABEL = { good: 'Good', okay: 'Okay', bad: 'Bad' };
    if (LABEL[b.condition]) data.condition = `${LABEL[b.condition]}${b.note ? `: ${String(b.note).slice(0, 400)}` : ''}`;
    if (['no', 'packing', 'simon'].includes(b.guests)) data.guests = b.guests;
    const hadGuests = row ? row.guests : null; // before this answer: Simon is only told once
    await prisma.cleanArrival.upsert({ where: { jobKey: job.key }, create: { jobKey: job.key, hostId: job.hostId, date: job.date, cleaner: job.cleaner, ...data }, update: data });
    // Translate a note in another language for Simon (kept in the condition text).
    if (data.condition && b.note && row && row.lang && row.lang !== 'en') {
      require('../utils/translate').translateTexts({ code: 'en', name: 'English' }, [String(b.note)]).then((m) => {
        const en = m[String(b.note).trim()];
        if (en && en !== String(b.note).trim()) return prisma.cleanArrival.update({ where: { jobKey: job.key }, data: { condition: `${data.condition} (in English: ${en})` } });
      }).catch(() => {});
    }
    if (data.guests === 'simon' && hadGuests !== 'simon') {
      await require('../utils/payments').alertHost({ hostId: job.hostId },
        `🚪 The guests are still in ${job.place}\n${job.cleaner || 'Your cleaner'} arrived for the ${job.label.toLowerCase()} and needs you to speak to them.`).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /job/:token/draft { templateId, answers, fields, sections } — the report as she
// fills it in (for Simon's live view). May come back with a follow-up question.
router.post('/job/:token/draft', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    if (found.practice) return res.json({ ok: true, followups: [], practice: true });
    const b = req.body || {};
    if (await clearedSince(job, b)) return res.status(409).json({ error: 'reset', reset: true });
    const prisma = require('../lib/prisma');
    const clip = (a, n) => (Array.isArray(a) ? a.slice(0, n) : []);
    const draft = {
      templateId: b.templateId || null,
      answers: b.answers && typeof b.answers === 'object' ? b.answers : {},
      fields: clip(b.fields, 600).map((f) => ({ id: String(f.id).slice(0, 80), label: String(f.label || '').slice(0, 200), type: String(f.type || '').slice(0, 20) })),
      sections: clip(b.sections, 80).map((s) => ({ name: String(s.name || '').slice(0, 120), state: String(s.state || '').slice(0, 10), mode: String(s.mode || '').slice(0, 12), fieldIds: clip(s.fieldIds, 200).map(String) })),
    };
    if (JSON.stringify(draft).length > 200000) return res.status(413).json({ error: 'too_big' });
    const row = await prisma.cleanArrival.upsert({
      where: { jobKey: job.key },
      create: { jobKey: job.key, hostId: job.hostId, date: job.date, cleaner: job.cleaner, draft, draftAt: new Date() },
      update: { draft, draftAt: new Date() },
    });
    let followups = Array.isArray(row.followups) ? row.followups : [];
    // Is a follow-up question needed? Only when the report changed, not more than
    // MAX_CHECKS times a clean, and not while a question is waiting for her reply.
    const fu = require('../utils/cleanerFollowup');
    // The photos she has sent so far are part of what's checked: a new photo of a
    // damaged item makes the agent look again (and see it).
    const photos = await prisma.photo.findMany({ where: { cleanJobKey: job.key, formSubmissionId: null }, select: { id: true, fieldId: true }, orderBy: { createdAt: 'asc' } }).catch(() => []);
    const sig = `${fu.signature(draft, followups)}:${photos.map((p) => p.id).join(',')}`;
    const waiting = followups.some((f) => !f.answer);
    if (!waiting && sig !== row.checkSig && row.checks < fu.MAX_CHECKS) {
      await prisma.cleanArrival.update({ where: { jobKey: job.key }, data: { checkSig: sig, checks: { increment: 1 } } });
      const counts = {};
      photos.forEach((p) => { counts[p.fieldId] = (counts[p.fieldId] || 0) + 1; });
      const lang = row.lang ? { code: row.lang, name: row.langName || row.lang } : null;
      const images = [];
      for (const pick of fu.photosToShow(photos, draft, followups)) {
        try {
          const ph = await prisma.photo.findUnique({ where: { id: pick.id }, select: { data: true } });
          const jpg = await require('sharp')(Buffer.from(ph.data), { failOn: 'none' }).rotate().resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
          images.push({ id: pick.id, label: pick.label, data: jpg.toString('base64') });
        } catch (e) { /* skip a photo that can't be read */ }
      }
      const out = await fu.check({ job, draft, followups, condition: row.condition, lang, photoCounts: counts, images }).catch((e) => { console.error('[followup] check failed', e.message); return {}; });
      const added = out.followup ? out.followup
        : out.help ? await helpStep({ job, help: out.help, lang })
          : out.issue ? await issueStep({ job, issue: out.issue, lang, followups })
            : null;
      if (added) {
        followups = [...followups, added];
        await prisma.cleanArrival.update({ where: { jobKey: job.key }, data: { followups } });
      }
      if (out.urgent) await require('../utils/payments').alertHost({ hostId: job.hostId }, `🚨 ${job.cleaner || 'Your cleaner'} at ${job.place}\n${out.urgent}`).catch(() => {});
    }
    res.json({ ok: true, followups: followups.map(forCleaner) });
  } catch (e) { next(e); }
});

// What the cleaner's page needs to show a follow-up (question, suggested fix or logged issue).
const forCleaner = (f) => ({ id: f.id, kind: f.kind || 'question', fieldId: f.fieldId, question: f.question || f.text, answer: f.answer, wantsPhoto: !!f.wantsPhoto, photos: f.photos || 0 });

// In her language: English for Simon is kept alongside.
async function inHerLanguage(lang, en) {
  if (!lang || !lang.code || lang.code === 'en') return en;
  const m = await require('../utils/translate').translateTexts(lang, [en]).catch(() => ({}));
  return m[en.trim()] || en;
}

// HELP: the fix suggestions, looked up on the web for this model and fault.
async function helpStep({ job, help, lang }) {
  const fu = require('../utils/cleanerFollowup');
  const steps = await fu.helpFor({ help, job }).catch((e) => { console.error('[followup] help failed', e.message); return null; });
  if (!steps) return null;
  const first = String(job.cleaner || '').trim().split(/\s+/)[0];
  const textEn = `${first ? first + ', here' : 'Here'} are a few things to try on the ${help.item}:\n${steps}\nDid that fix it?`;
  return {
    id: require('crypto').randomUUID(), kind: 'help', fieldId: help.fieldId, item: help.item, problem: help.problem,
    textEn, text: await inHerLanguage(lang, textEn), at: new Date().toISOString(), answer: null, answerEn: null, answeredAt: null,
  };
}

// LOG AN ISSUE: a damage report for Simon (with the item's photos) and a WhatsApp, so
// he can call the supplier or a handyman. She's told to carry on with the clean.
async function issueStep({ job, issue, lang, followups }) {
  const prisma = require('../lib/prisma');
  let reportId = null;
  try {
    const sub = await prisma.formSubmission.create({ data: {
      hostId: job.hostId, type: 'damage', propertyId: job.propertyId || null, unitId: job.unitId || null,
      submitterName: `${job.cleaner || 'Cleaner'} (via the cleaning helper)`, status: 'new',
      answers: { issues: [{ description: issue.summary }], _job: job.key, _fromHelper: true },
    } });
    reportId = sub.id;
    // Copy the item's photos (damage photos, model plate, photos sent for the questions).
    const fuIds = new Set((followups || []).filter((f) => !issue.fieldId || f.fieldId === issue.fieldId).map((f) => `fu_${f.id}`));
    const pics = await prisma.photo.findMany({ where: { cleanJobKey: job.key, formSubmissionId: null }, select: { id: true, fieldId: true } });
    const wanted = pics.filter((p) => (issue.fieldId && p.fieldId === issue.fieldId) || fuIds.has(p.fieldId)).slice(-8);
    for (const p of wanted) {
      const full = await prisma.photo.findUnique({ where: { id: p.id } });
      await prisma.photo.create({ data: { formSubmissionId: sub.id, fieldId: 'issue-0', data: full.data, contentType: full.contentType, contentHash: full.contentHash, filename: full.filename } });
    }
  } catch (e) { console.error('[followup] issue not logged as a damage report', e.message); }
  // Simon works out who should fix it and asks the host (utils/repairs); the plain
  // alert is the fallback when it can't (no AI, or nothing found).
  const found = reportId ? await require('../utils/repairs').detect(reportId).catch((e) => { console.error('[repairs] detect failed', e.message); return 0; }) : 0;
  if (!found) await require('../utils/payments').alertHost({ hostId: job.hostId },
    `🛠️ Repair needed at ${job.place}\n${issue.summary}\nLogged by ${job.cleaner || 'your cleaner'} via the cleaning helper. See Reports.`).catch(() => {});
  const first = String(job.cleaner || '').trim().split(/\s+/)[0];
  const textEn = `Thank you${first ? ', ' + first : ''}. I've logged this for Simon, and he'll arrange a repair. Please carry on with your clean.`;
  return {
    id: require('crypto').randomUUID(), kind: 'issue', fieldId: issue.fieldId, item: issue.item, summary: issue.summary, reportId,
    textEn, text: await inHerLanguage(lang, textEn), at: new Date().toISOString(),
    answer: '✓', answerEn: '(logged for Simon)', answeredAt: new Date().toISOString(),
  };
}

// POST /job/:token/followup { id, answer } — her reply to a follow-up question,
// or 'fixed' / 'not_fixed' after a suggested fix.
router.post('/job/:token/followup', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    const b = req.body || {};
    const answer = String(b.answer || '').trim().slice(0, 1500);
    if (!answer) return res.status(400).json({ error: 'empty' });
    if (found.practice) return res.json({ ok: true });
    const prisma = require('../lib/prisma');
    const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key } });
    const followups = Array.isArray(row && row.followups) ? row.followups : [];
    const f = followups.find((x) => x.id === b.id);
    if (!f) return res.status(404).json({ error: 'not_found' });
    f.answer = answer; f.answeredAt = new Date().toISOString(); f.answerEn = answer;
    if (f.kind === 'help' && (answer === 'fixed' || answer === 'not_fixed')) {
      f.answerEn = answer === 'fixed' ? 'Fixed it' : 'Still not working';
      f.answer = (await inHerLanguage(row.lang ? { code: row.lang, name: row.langName || row.lang } : null, f.answerEn)) || f.answerEn;
    } else if (row.lang && row.lang !== 'en') {
      const m = await require('../utils/translate').translateTexts({ code: 'en', name: 'English' }, [answer]).catch(() => ({}));
      f.answerEn = m[answer] || answer;
    }
    await prisma.cleanArrival.update({ where: { jobKey: job.key }, data: { followups, checkSig: null } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /job/:token/voice { field: { label, type, options }, heard, lang } — the voice
// walk-through: what the phone heard, turned into the answer for one question.
// Saves nothing (the page fills in the form and saves it as usual), so practice links use it too.
const voiceHits = new Map();
router.post('/job/:token/voice', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const b = req.body || {};
    const now = Date.now(), list = (voiceHits.get(found.job.key) || []).filter((t) => t > now - 6 * 3600e3);
    if (list.length >= 400) return res.status(429).json({ error: 'rate_limited', understood: false, value: '', say: 'Please tap your answers for now.' });
    list.push(now); voiceHits.set(found.job.key, list);
    const f = b.field || {};
    const heard = String(b.heard || '').trim();
    if (!heard) return res.json({ understood: false, value: '', say: 'I didn’t hear anything. Please say it again.' });
    const lang = require('../utils/translate').cleanLang(b.lang) || null;
    res.json(await require('../utils/voiceAnswer').interpret({ field: { label: String(f.label || ''), type: String(f.type || 'text'), options: Array.isArray(f.options) ? f.options : [] }, heard, lang }));
  } catch (e) { next(e); }
});

// POST /job/:token/say { text } — the walk-through's spoken line as an mp3, in a
// natural (neural) voice when one is set up. 404 means: use the phone's own voice.
const sayHits = new Map();
router.post('/job/:token/say', async (req, res, next) => {
  try {
    const tts = require('../utils/tts');
    if (!tts.enabled()) return res.status(404).json({ error: 'tts_off' });
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const now = Date.now(), list = (sayHits.get(found.job.key) || []).filter((t) => t > now - 6 * 3600e3);
    if (list.length >= 800) return res.status(429).json({ error: 'rate_limited' });
    list.push(now); sayHits.set(found.job.key, list);
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'empty' });
    const mp3 = await tts.speak(text).catch((e) => { console.error('[tts]', e.message); return null; });
    if (!mp3) return res.status(502).json({ error: 'tts_failed' });
    res.set('Content-Type', 'audio/mpeg'); res.set('Cache-Control', 'no-store');
    res.send(mp3);
  } catch (e) { next(e); }
});

// POST /job/:token/ask { question } — the ❓ Ask button: a short answer.
router.post('/job/:token/ask', async (req, res, next) => {
  try {
    const found = await jobOf(req);
    if (!found) return invalid(res);
    const job = found.job;
    const question = String((req.body || {}).question || '').trim();
    if (!question) return res.status(400).json({ error: 'empty' });
    const assistant = require('../utils/cleanerAssistant');
    const prisma = require('../lib/prisma');
    const row = await prisma.cleanArrival.findUnique({ where: { jobKey: job.key }, select: { lang: true, langName: true } });
    const lang = row && row.lang ? { code: row.lang, name: row.langName || row.lang } : null;
    let unitFacts = '';
    try { unitFacts = job.propertyId ? (await require('../utils/askSimon').factsFor(job.propertyId, job.unitId, 'clement')).text : ''; } catch (e) { /* optional */ }
    const day = await jobs.dayOf(job).catch(() => [job]);
    const out = await assistant.answerQuestion({ job, day, unitFacts, lang, question });
    const text = out.reply || 'Sorry, I can’t answer that right now. Please WhatsApp Simon.';
    if (found.practice) return res.json({ reply: text, practice: true });
    await assistant.saveTurns(job, [{ role: 'cleaner', text: question.slice(0, 2000) }, { role: 'helper', text }], null).catch(() => {});
    if (out.alert) await require('../utils/payments').alertHost({ hostId: job.hostId }, `🚨 ${job.cleaner || 'Your cleaner'} at ${job.place}\n${out.alert}\nShe asked: "${question.slice(0, 300)}"`).catch(() => {});
    res.json({ reply: text });
  } catch (e) { next(e); }
});

router.get('/day/:token', async (req, res, next) => {
  try {
    const d = jobs.fromDayToken(req.params.token);
    if (!d) return invalid(res);
    const list = (await jobs.jobsForDay(d.date, { hostId: d.hostId }))
      .filter((j) => String(j.cleaner || '').trim().toLowerCase() === d.cleaner);
    res.set('Cache-Control', 'no-store');
    res.json({ date: d.date, today: jobs.todaySAST(), jobs: list.map((j) => ({ ...view(j), link: j.link })) });
  } catch (e) { next(e); }
});

module.exports = router;
