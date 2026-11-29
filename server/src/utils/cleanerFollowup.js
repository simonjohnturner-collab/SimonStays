// Follow-up questions while a cleaner fills in her report (from her WhatsApp link).
// The form stays as it is; this only speaks up when an answer warrants more detail:
// damage, something missing or broken, a very dirty unit, a leak, pests, items the
// guest left. One short question at a time, under the question it's about, in the
// cleaner's language (with an English copy for Simon). Urgent things alert Simon.
const crypto = require('crypto');
const claude = require('./claude');

const MAX_CHECKS = 40; // per clean

const SYSTEM = `You supervise cleaning reports for SimonStays, Simon's short-stay apartment business in Johannesburg. A cleaner is filling in her checkout-clean report on her phone, room by room. You see the report so far (questions, answers, photo counts), how she found the unit on arrival, and the follow-up questions already asked with her replies.

Decide whether ONE new follow-up question is needed now. Ask only when an answer signals something Simon needs more detail on, for a repair, a deposit claim or the next guest:
- damage or something broken (what exactly, how bad, can it still be used, a photo if none yet),
- something missing (an access fob, remote, keys, linen, appliances: when noticed, where she looked),
- the unit very dirty, smelly, stained, or with pests or a leak (how bad, photos),
- items the guest left behind (what, where she's keeping them),
- an answer that is unclear or contradicts another one.
Do not ask about normal answers ("Yes", "All fine", rooms done), do not repeat or rephrase a question already asked, and do not ask when she has already given the detail and the photos. Most of the time no question is needed: then set ask to false.

If you ask: keep it to one short, kind sentence a cleaner understands easily. If you want a photo, say which question to add it to (use its label). field_id is the id of the question it's about (from the report), or "" if general. Write question_en in English and question_local in the cleaner's language (the same English text if her language is English).

Set urgent to true only for something Simon must act on today (no access, a leak or flood, a break-in, a serious safety issue, major damage, the guest refusing to leave), with a short English urgent_summary; otherwise urgent is false and urgent_summary is "".`;

const SCHEMA = {
  type: 'object',
  properties: {
    ask: { type: 'boolean' },
    field_id: { type: 'string' },
    question_en: { type: 'string' },
    question_local: { type: 'string' },
    urgent: { type: 'boolean' },
    urgent_summary: { type: 'string' },
  },
  required: ['ask', 'field_id', 'question_en', 'question_local', 'urgent', 'urgent_summary'],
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

// Returns { followup: {...} | null, urgent: string | null }.
async function check({ job, draft, followups, condition, lang, photoCounts }) {
  if (!claude.enabled()) return { followup: null };
  const asked = (followups || []).map((f) => `- [${f.fieldId || 'general'}] Q: ${f.questionEn}\n  A: ${f.answerEn || f.answer || '(no reply yet)'}`).join('\n') || '(none)';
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
  const resp = await claude.create({
    model: claude.MODEL,
    max_tokens: 2000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content }],
  });
  const d = claude.jsonOf(resp);
  if (!d) return { followup: null };
  const followup = d.ask && d.question_en ? {
    id: crypto.randomUUID(), fieldId: d.field_id || '', questionEn: d.question_en.trim().slice(0, 400),
    question: (d.question_local || d.question_en).trim().slice(0, 400), at: new Date().toISOString(), answer: null, answerEn: null, answeredAt: null,
  } : null;
  return { followup, urgent: d.urgent ? (d.urgent_summary || 'The cleaner reported something urgent.') : null };
}

module.exports = { check, signature, reportText, MAX_CHECKS, SYSTEM };
