// Translating short texts with Claude, saved in the Translation table so each
// text is translated once per language. Used for a cleaner's report in their
// language (and what they type, back into English); later for the shopfront.
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const claude = require('./claude');

// One Claude request takes at most 40 texts or about 6 000 characters, so its reply
// fits comfortably in 16 000 tokens. (A larger max_tokens makes the SDK insist on
// streaming: above ~21 000 it refuses a plain request outright.) Up to 4 requests
// run at once so a long page translates quickly.
const BATCH = 40;
const BATCH_CHARS = 6000;
const PARALLEL = 4;
const MAX_LEN = 600; // the cleaner's report; the shopfront allows listing descriptions (3000)
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

// A language the caller asked for: { code: 'zu', name: 'isiZulu' }. Null if unusable.
function cleanLang(lang) {
  const code = String((lang && lang.code) || '').trim().toLowerCase();
  const name = String((lang && lang.name) || '').trim().slice(0, 40);
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(code)) return null;
  return { code, name: name || code };
}

const SCHEMA = {
  type: 'object',
  properties: { translations: { type: 'array', items: { type: 'string' } } },
  required: ['translations'],
  additionalProperties: false,
};

const SHOPFRONT = (lang) => `You translate the text of the SimonStays website from English into ${lang.name} (language code ${lang.code}). SimonStays is a South African marketplace for short stays and monthly rentals, mostly in Johannesburg: the texts are menus, buttons, search and booking steps, policies, and listing and area descriptions. `
  + 'Write naturally for travellers and tenants, friendly and clear. Keep property, complex, street and area names, addresses, the names "SimonStays", "Township Stays", "Ride Eve", "Todd" and "Jeeves", prices (R…), dates as numbers, times, emoji and units (km, m²) unchanged. '
  + 'Keep any line breaks. Return one translation per input text, in the same order.';

function systemFor(lang, context) {
  if (context === 'shopfront' && lang.code !== 'en') return SHOPFRONT(lang);
  return lang.code === 'en'
    ? 'You translate short texts written by cleaners at SimonStays, a South African short-stay rental business, into plain English for the owner. '
      + 'The texts may be in any language, or a mix (isiZulu, Sesotho, Afrikaans, Shona, English and so on). Keep the meaning exactly, including '
      + 'anything about damage, missing items, amounts and times. Keep names, unit numbers, brand names and numbers as they are. If a text is already '
      + 'English, return it unchanged. Return one translation per input text, in the same order.'
    : `You translate the text of a cleaning report app used at SimonStays, a South African short-stay rental business, from English into ${lang.name} (language code ${lang.code}). `
      + 'Write the way everyday speakers talk: short, clear and friendly, not formal or academic. Keep emoji, numbers, times, prices (R…), '
      + 'unit numbers, names (such as Simon and Clement) and the brand "SimonStays" unchanged. Translate cleaning words naturally (linen, towels, fridge, toiletries); '
      + 'where a common English loanword is what people actually say, use it. Return one translation per input text, in the same order.';
}

async function translateBatch(lang, texts, context) {
  const resp = await claude.create({
    model: claude.MODEL,
    max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: systemFor(lang, context),
    messages: [{ role: 'user', content: JSON.stringify(texts) }],
  });
  const data = claude.jsonOf(resp);
  if (!data || !Array.isArray(data.translations) || data.translations.length !== texts.length) return null;
  return data.translations.map((t) => String(t || ''));
}

// { source text: translation } for each text. Uses saved translations; asks Claude
// for the rest and saves them. Texts it can't translate map to themselves.
// Options: context ('cleaning' | 'shopfront'), maxLen, maxNew (a cap on texts sent
// to Claude this call; the rest come back untranslated), onNew(count).
async function translateTexts(langIn, textsIn, opts = {}) {
  const lang = cleanLang(langIn);
  const maxLen = opts.maxLen || MAX_LEN;
  const texts = [...new Set((textsIn || []).map((t) => String(t || '').trim()).filter((t) => t && t.length <= maxLen))];
  const out = {};
  if (!lang || !texts.length) return out;
  const byHash = new Map(texts.map((t) => [hash(t), t]));
  const saved = await prisma.translation.findMany({ where: { lang: lang.code, srcHash: { in: [...byHash.keys()] } } });
  saved.forEach((r) => { out[byHash.get(r.srcHash)] = r.text; });
  let missing = texts.filter((t) => !(t in out));
  if (opts.maxNew != null) missing = missing.slice(0, Math.max(0, opts.maxNew));
  if (opts.onNew) opts.onNew(missing.length);
  if (missing.length && claude.enabled()) {
    const parts = [];
    let cur = [], size = 0;
    for (const t of missing) {
      if (cur.length && (cur.length >= BATCH || size + t.length > BATCH_CHARS)) { parts.push(cur); cur = []; size = 0; }
      cur.push(t); size += t.length;
    }
    if (cur.length) parts.push(cur);
    const one = async (part) => {
      let got = null;
      try { got = await translateBatch(lang, part, opts.context); } catch (e) { console.error('[translate] failed', lang.code, e.message); }
      if (!got) return;
      for (let k = 0; k < part.length; k++) {
        const text = got[k].trim();
        if (!text) continue;
        out[part[k]] = text;
        await prisma.translation.upsert({
          where: { lang_srcHash: { lang: lang.code, srcHash: hash(part[k]) } },
          create: { lang: lang.code, srcHash: hash(part[k]), src: part[k], text },
          update: { text },
        }).catch(() => {});
      }
    };
    for (let i = 0; i < parts.length; i += PARALLEL) await Promise.all(parts.slice(i, i + PARALLEL).map(one));
  }
  texts.forEach((t) => { if (!(t in out)) out[t] = t; });
  return out;
}

// A report filled in another language: turn what the cleaner typed into English
// for Simon. The original words are kept in answers._original { fieldId: text }.
// Only free-text questions; yes/no, choices, numbers and photos need nothing.
async function reportToEnglish(submissionId) {
  const sub = await prisma.formSubmission.findUnique({ where: { id: submissionId } });
  const a = sub && sub.answers && typeof sub.answers === 'object' ? sub.answers : null;
  if (!a || !a._lang || a._lang === 'en' || a._original) return { skipped: true };
  const tpl = sub.templateId ? await prisma.formTemplate.findUnique({ where: { id: sub.templateId } }) : null;
  const types = {};
  (tpl && Array.isArray(tpl.fields) ? tpl.fields : []).forEach((f) => { if (f && f.id) types[f.id] = f.type; });
  const free = (id) => { const t = types[String(id).split('__')[0]]; return t === 'textarea' || t === 'text' || t === undefined; };
  const ids = Object.keys(a).filter((k) => !k.startsWith('_') && k !== 'date' && typeof a[k] === 'string' && /\p{L}{2}/u.test(a[k]) && free(k));
  if (!ids.length) return { translated: 0 };
  const map = await translateTexts({ code: 'en', name: 'English' }, ids.map((k) => a[k]));
  const original = {};
  const next = { ...a };
  ids.forEach((k) => { const en = map[String(a[k]).trim()]; if (en && en !== String(a[k]).trim()) { original[k] = a[k]; next[k] = en; } });
  next._original = original;
  await prisma.formSubmission.update({ where: { id: sub.id }, data: { answers: next } });
  return { translated: Object.keys(original).length };
}

module.exports = { translateTexts, cleanLang, reportToEnglish };
