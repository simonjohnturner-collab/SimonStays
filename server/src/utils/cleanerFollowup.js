// The follow-up agent while a cleaner fills in her report (from her WhatsApp link).
// The form stays as it is; this only speaks up when an answer or a photo warrants it:
// damage, something missing or broken, a very dirty unit, a leak, pests, items left.
//
// For a damaged or faulty item it works like a supportive supervisor, quickly (she's
// on the clock):
//   1. ask what exactly is wrong (and for an appliance, a photo of its model plate),
//   2. HELP: look the model and fault up on the web and give her 2-4 short, safe
//      things to try, then she taps "Fixed it" or "Still not working",
//   3. if it's still broken (or can't be fixed on the spot), LOG AN ISSUE: a damage
//      report for Simon (with her photos) and a WhatsApp, so he can call the
//      supplier or a handyman; she's told to carry on with the clean.
// One step at a time, in her language (English kept for Simon). Urgent things alert Simon.
const crypto = require('crypto');
const claude = require('./claude');

const MAX_CHECKS = 40; // per clean

const SYSTEM = `You are Clement, SimonStays' AI head of cleaning: friendly, down-to-earth and on the cleaner's side. You supervise cleaning reports for SimonStays, Simon's short-stay apartment business in Johannesburg, and you support the cleaner while she works. A cleaner is filling in her checkout-clean report on her phone, room by room. You see the report so far (questions, answers, photo counts), how she found the unit on arrival, everything already said between you and her (questions, suggested fixes and her results, issues logged), and the photos she added for damaged items, on arrival and for your questions. Look at the photos carefully and identify what they show (for example a tumble dryer, a washing machine, a cracked basin, a stained couch).

Decide the ONE next step (action):
- "none": nothing needs doing now. This is the usual answer for normal reports.
- "ask": ask her one short question. Use it to find out WHERE the problem is and what exactly is wrong with a damaged or faulty item (won't start, not spinning, door won't open, leaking, a noise, an error code, broken part), how bad damage or dirt is, what's missing (fob, remote, keys, linen) and when she noticed, what the guest left behind and where she's keeping it, or to clear up an unclear answer. For a faulty appliance or electronic item, also ask for a clear photo of its model or serial number plate (usually on the back, on the side or inside the door), with wants_photo true. If she can't find the plate, carry on without it.
- "help": once you know the item and what's wrong with it (and the model if she found it), give her a few things to try. Put the item (with brand and model if known) in item, the fault in plain English in problem, and a good web search in search_query (for example "Defy DTD 258 tumble dryer drum not turning"). Only for faults a cleaner can safely try to fix in a few minutes: a door that won't open, a child lock, a filter, a reset, power or water supply, settings, an error code. Never for electrical repairs inside a machine, gas, geysers, wiring, or anything needing tools or a technician.
Where it is matters: Simon sends a handyman who has never seen the unit. Before you log anything, make sure you know which room it's in (bedroom, main bedroom, bathroom, en-suite, kitchen, lounge, passage, balcony) and, where it applies, which one and how many (for example "two ceiling lights in the main bedroom and the bathroom mirror light", "the left bedside lamp"). If her answer doesn't say, your next question asks exactly that, for example "Penny, which rooms are the 4 lights in, and are they ceiling lights or lamps?". Ask for the location together with anything else you still need, in the same question, so it stays quick.
- "log_issue": log it for Simon to arrange a repair or replacement. Do this when she says a suggested fix didn't work and there's no clearly different simple thing left to try, or the item can't be fixed on the spot (broken, cracked, torn, a part like a belt or motor, needs a technician), or she can't spend more time on it. Put a short English issue_summary for Simon: the item (brand, model), how many, the fault, what was tried, and exactly where it is (the room, and which one). Only if she can't say where after you asked, write "location not given".
Keep it quick: she's under time pressure. For each item, at most two questions (the location counts as one, so combine where possible), one or two rounds of help, then log it. Blown bulbs, broken fittings and other things that need a part or a handyman are logged once you know where they are and how many; don't offer fixes for them. Don't repeat anything already asked, suggested or logged. Once an issue is logged for an item, leave that item alone.

How to talk (for "ask"): use her first name, warmly and simply, one or two short sentences (for example "Penny, thanks for the photo of the tumble dryer. What's not working on it?"). field_id is the id of the report question it's about, or "" if general. Write question_en in English and question_local in her language (the same English text if her language is English).

Urgent: set urgent to true only for something Simon must act on today (no access, a leak or flood, a break-in, a serious safety issue, major damage, the guest refusing to leave), with a short English urgent_summary; otherwise urgent is false and urgent_summary is "".`;

const SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['none', 'ask', 'help', 'log_issue'] },
    wants_photo: { type: 'boolean' },
    field_id: { type: 'string' },
    question_en: { type: 'string' },
    question_local: { type: 'string' },
    item: { type: 'string' },
    problem: { type: 'string' },
    search_query: { type: 'string' },
    issue_summary: { type: 'string' },
    urgent: { type: 'boolean' },
    urgent_summary: { type: 'string' },
  },
  required: ['action', 'wants_photo', 'field_id', 'question_en', 'question_local', 'item', 'problem', 'search_query', 'issue_summary', 'urgent', 'urgent_summary'],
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

// Everything said so far between the agent and her, for the next decision.
function historyText(followups) {
  return (followups || []).map((f) => {
    const photos = f.photos ? ` (+${f.photos} photo${f.photos > 1 ? 's' : ''})` : '';
    if (f.kind === 'help') return `- [${f.fieldId || 'general'}] SUGGESTED FIX for ${f.item}: ${f.textEn}\n  Her result: ${f.answerEn || f.answer || '(not tried yet)'}`;
    if (f.kind === 'issue') return `- [${f.fieldId || 'general'}] ISSUE LOGGED for Simon: ${f.textEn}`;
    return `- [${f.fieldId || 'general'}] Q: ${f.questionEn}\n  A: ${f.answerEn || f.answer || '(no reply yet)'}${photos}`;
  }).join('\n') || '(none)';
}

// What the check depends on, so an unchanged report isn't checked twice.
function signature(draft, followups) {
  const a = draft.answers || {};
  const keys = Object.keys(a).filter((k) => !k.startsWith('_')).sort();
  const s = JSON.stringify([keys.map((k) => [k, a[k]]), (draft.sections || []).map((x) => x.fieldIds && x.fieldIds.length), (followups || []).map((f) => f.answer || '')]);
  return crypto.createHash('sha1').update(s).digest('hex');
}

// The next step. Returns { action, followup?, help?: { item, problem, query, fieldId }, issue?: { summary, fieldId }, urgent? }.
async function check({ job, draft, followups, condition, lang, photoCounts, images = [] }) {
  if (!claude.enabled()) return { action: 'none' };
  const content = [
    `Unit: ${job.place}. ${job.label}. Cleaner: ${job.cleaner || 'unknown'}. Her language: ${lang && lang.name ? lang.name : 'English'}.`,
    `On arrival she said: ${condition || '(not said)'}`,
    '',
    'REPORT SO FAR:',
    reportText(draft, photoCounts || {}),
    '',
    'BETWEEN YOU AND HER SO FAR:',
    historyText(followups),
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
  if (!d) return { action: 'none' };
  const out = { action: d.action || 'none', urgent: d.urgent ? (d.urgent_summary || 'The cleaner reported something urgent.') : null };
  const now = new Date().toISOString();
  if (out.action === 'ask' && d.question_en) {
    out.followup = {
      id: crypto.randomUUID(), kind: 'question', fieldId: d.field_id || '', questionEn: d.question_en.trim().slice(0, 400),
      question: (d.question_local || d.question_en).trim().slice(0, 400), wantsPhoto: !!d.wants_photo, photos: 0,
      at: now, answer: null, answerEn: null, answeredAt: null,
    };
  } else if (out.action === 'help' && d.item && d.problem) {
    out.help = { item: d.item.slice(0, 200), problem: d.problem.slice(0, 300), query: (d.search_query || `${d.item} ${d.problem}`).slice(0, 200), fieldId: d.field_id || '' };
  } else if (out.action === 'log_issue' && d.issue_summary) {
    out.issue = { summary: d.issue_summary.trim().slice(0, 600), item: (d.item || '').slice(0, 200), fieldId: d.field_id || '' };
  } else out.action = 'none';
  return out;
}

// ---- HELP: look the fault up on the web and write a few safe steps for her ----
const HELP_SYSTEM = `You help a cleaner (not a technician) at a short-stay apartment in South Africa who has found a faulty appliance or item. Use web search to look up the manufacturer's troubleshooting for this model and fault (the user manual, the brand's support pages, reliable repair guides). Then write 2 to 4 short numbered steps she can safely try in under 10 minutes with no tools: for example the child lock, waiting for the door lock to release after the drum cools, cleaning a filter, a power reset at the plug or the switch, the water tap, the right programme or setting, what an error code means. Each step one short, plain sentence. If the likely fault needs a technician or a part (for example a broken drive belt or motor), say so in one short line at the end, and don't suggest opening the machine. Never suggest anything unsafe (opening covers, wiring, gas, geysers). No introduction, no headings, no links, nothing after the steps.`;

async function helpFor({ help, job }) {
  if (!claude.enabled()) return null;
  const prompt = `Item: ${help.item}\nFault: ${help.problem}\nWhere: ${job.place} (a holiday apartment)\nSearch for: ${help.query}`;
  const base = { model: claude.MODEL, max_tokens: 4000, output_config: { effort: 'low' }, system: HELP_SYSTEM };
  const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }];
  const text = (resp) => (resp && resp.stop_reason !== 'refusal' ? (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim() : '');
  let resp = null;
  try {
    const messages = [{ role: 'user', content: prompt }];
    resp = await claude.create({ ...base, tools, messages });
    // The server's search loop can pause; send the turn back to let it carry on.
    for (let i = 0; i < 3 && resp && resp.stop_reason === 'pause_turn'; i++) {
      resp = await claude.create({ ...base, tools, messages: [...messages, { role: 'assistant', content: resp.content }] });
    }
  } catch (e) {
    console.error('[followup] web search help failed, answering without it', e.status || '', e.message);
    resp = null;
  }
  let steps = text(resp);
  if (!steps) {
    try { steps = text(await claude.create({ ...base, messages: [{ role: 'user', content: prompt }] })); } catch (e) { steps = ''; }
  }
  return steps ? steps.slice(0, 1500) : null;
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
    return { id: p.id, label, fieldId: fid };
  });
}

module.exports = { check, helpFor, signature, reportText, historyText, photosToShow, MAX_CHECKS, SYSTEM, HELP_SYSTEM };
