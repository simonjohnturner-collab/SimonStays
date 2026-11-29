// Follow-up questions while a cleaner fills in her report (from her WhatsApp link).
// The form stays as it is; this only speaks up when an answer warrants more detail:
// damage, something missing or broken, a very dirty unit, a leak, pests, items the
// guest left. One short question at a time, under the question it's about, in the
// cleaner's language (with an English copy for Simon). Urgent things alert Simon.
const crypto = require('crypto');
const claude = require('./claude');

const MAX_CHECKS = 40; // per clean

const SYSTEM = `You supervise cleaning reports for SimonStays, Simon's short-stay apartment business in Johannesburg. A cleaner is filling in her checkout-clean report on her phone, room by room. You see the report so far (questions, answers, photo counts), how she found the unit on arrival, the follow-up questions already asked with her replies, and the photos she has added for damaged items, on arrival and for your follow-ups. Look at those photos carefully: identify what they show (for example a tumble dryer, a cracked basin, a stained couch).

Decide whether ONE new follow-up question is needed now. Ask only when an answer signals something Simon needs more detail on, for a repair, a deposit claim or the next guest:
- damage or something broken (what exactly, how bad, can it still be used, a photo if none yet),
- something missing (an access fob, remote, keys, linen, appliances: when noticed, where she looked),
- the unit very dirty, smelly, stained, or with pests or a leak (how bad, photos),
- items the guest left behind (what, where she's keeping them),
- an answer that is unclear or contradicts another one.
- a damaged item shown in a photo with little or no description: name the item from the photo and ask what is wrong with it.
For a damaged or faulty appliance or electronic item (tumble dryer, washing machine, fridge, microwave, kettle, TV, geyser and so on): ask what exactly is not working (won't start, makes a noise, leaks, a broken door or part, an error code), and ask for a clear photo of its model or serial number plate (usually on the back, on the side, or inside the door), so Simon can get it repaired.
Be interactive: carry on with her, one question at a time, each building on her last reply, until Simon has what he needs for a repair or a deposit claim (what, how bad, a photo of it, and for appliances the model plate). Up to about four questions per item; then stop.
Do not ask about normal answers ("Yes", "All fine", rooms done), do not repeat or rephrase a question already asked, and do not ask when she has already given the detail and the photos. When nothing is worth asking, set ask to false.

If you ask: talk to her by her first name, warmly and simply, in one or two short sentences a cleaner understands easily (for example "Penny, thanks for the photo of the tumble dryer. What's not working on it?"). Set wants_photo to true when you are asking her for a photo; she gets a camera button right under your question. field_id is the id of the report question it's about, or "" if general. Write question_en in English and question_local in the cleaner's language (the same English text if her language is English).

Set urgent to true only for something Simon must act on today (no access, a leak or flood, a break-in, a serious safety issue, major damage, the guest refusing to leave), with a short English urgent_summary; otherwise urgent is false and urgent_summary is "".`;

const SCHEMA = {
  type: 'object',
  properties: {
    ask: { type: 'boolean' },
    wants_photo: { type: 'boolean' },
    field_id: { type: 'string' },
    question_en: { type: 'string' },
    question_local: { type: 'string' },
    urgent: { type: 'boolean' },
    urgent_summary: { type: 'string' },
  },
  required: ['ask', 'wants_photo', 'field_id', 'question_en', 'question_local', 'urgent', 'urgent_summary'],
  additionalProperties: false,
};

const show = (v) => (v === true ? 'Yes' : v === false ? 'No' : v == null || v === '' ? '(not answered)' : String(v).slice(0, 600));

// The report so far as text: sections, each question with its answer.
function reportText(draft, photoCounts) {
  const fields = new Map((draft.fields || []).map((f) => [f.id, f]));
  const a = draft.answers || {};
  const lines = [];
  (draft.sections || []).forEach((s) => {
    lines.push(`\n## ${s.name} [${s.state}]`);
    (s.fieldIds || []).forEach((id) => {
      const f = fields.get(id);
      if (!f) return;
      if (f.type === 'photos') lines.push(`- (${id}) ${f.label}: ${photoCounts[id] || 0} photo(s)`);
      else lines.push(`- (${id}) ${f.label}: ${show(a[id])}`);
    });
  });
  return lines.join('\n').trim();
}

// What the check depends on, so an unchanged report isn't checked twice.
function signature(draft, followups) {
  const a = draft.answers || {};
  const keys = Object.keys(a).filter((k) => !k.startsWith('_')).sort();
  const s = JSON.stringify([keys.map((k) => [k, a[k]]), (draft.sections || []).map((x) => x.fieldIds && x.fieldIds.length), (followups || []).map((f) => f.answer || '')]);
  return crypto.createHash('sha1').update(s).digest('hex');
}

// Returns { followup: {...} | null, urgent: string | null }. `images`: photos to
// look at [{ id, label, data (base64 JPEG) }].
async function check({ job, draft, followups, condition, lang, photoCounts, images = [] }) {
  if (!claude.enabled()) return { followup: null };
  const asked = (followups || []).map((f) => `- [${f.fieldId || 'general'}] Q: ${f.questionEn}\n  A: ${f.answerEn || f.answer || '(no reply yet)'}${f.photos ? ` (+${f.photos} photo${f.photos > 1 ? 's' : ''})` : ''}`).join('\n') || '(none)';
  const content = [
    `Unit: ${job.place}. ${job.label}. Cleaner: ${job.cleaner || 'unknown'}. Her language: ${lang && lang.name ? lang.name : 'English'}.`,
    `On arrival she said: ${condition || '(not said)'}`,
    '',
    'REPORT SO FAR:',
    reportText(draft, photoCounts || {}),
    '',
    'FOLLOW-UP QUESTIONS ALREADY ASKED:',
    asked,
  ].join('\n');
  const blocks = [];
  images.forEach((img) => {
    blocks.push({ type: 'text', text: `Photo (${img.label}):` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } });
  });
  blocks.push({ type: 'text', text: content });
  const resp = await claude.create({
    model: claude.MODEL,
    max_tokens: 2000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: blocks }],
  });
  const d = claude.jsonOf(resp);
  if (!d) return { followup: null };
  const followup = d.ask && d.question_en ? {
    id: crypto.randomUUID(), fieldId: d.field_id || '', questionEn: d.question_en.trim().slice(0, 400), wantsPhoto: !!d.wants_photo, photos: 0,
    question: (d.question_local || d.question_en).trim().slice(0, 400), at: new Date().toISOString(), answer: null, answerEn: null, answeredAt: null,
  } : null;
  return { followup, urgent: d.urgent ? (d.urgent_summary || 'The cleaner reported something urgent.') : null };
}

// The photos worth showing the agent: damaged items (on-demand sections), anything
// labelled as damage, arrival photos and photos sent for its questions. Newest first.
const WORTH = /damag|broken|missing|stain|fault|faulty|crack|leak/i;
function photosToShow(photos, draft, followups) {
  const fields = new Map((draft.fields || []).map((f) => [f.id, f]));
  const onDemand = new Set();
  (draft.sections || []).forEach((s) => { if (s.mode === 'ondemand' || WORTH.test(s.name || '')) (s.fieldIds || []).forEach((id) => onDemand.add(id)); });
  const fuById = new Map((followups || []).map((f) => [`fu_${f.id}`, f]));
  return photos.filter((p) => {
    const fid = p.fieldId || '';
    return fid === 'arrival_photos' || fuById.has(fid) || onDemand.has(fid) || WORTH.test((fields.get(fid) || {}).label || '');
  }).slice(-6).map((p) => {
    const fid = p.fieldId || '';
    const label = fid === 'arrival_photos' ? 'the unit on arrival'
      : fuById.has(fid) ? `sent for your question "${fuById.get(fid).questionEn}"`
        : `for "${(fields.get(fid) || {}).label || fid}" (${fid})`;
    return { id: p.id, label };
  });
}

module.exports = { check, signature, reportText, photosToShow, MAX_CHECKS, SYSTEM };
