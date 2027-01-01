// What the outage checks know, for any agent: the water and power outages matched to
// SimonStays properties (the notes Jeeves tells guests from), plus what the latest
// Johannesburg Water notice and EskomSePush pages say for every area, and when each
// was last checked. Becca (host chat) and Todd (sales) read this with their
// "outages" tool; Jeeves gets the property notes with his facts.
const prisma = require('../lib/prisma');

const SOURCE = { joburg_water: 'Johannesburg Water', esp: 'EskomSePush', mail_notice: 'an emailed notice' };
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const when = (d) => (d ? new Date(d).toLocaleString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' }) : null);

const TOOL = {
  name: 'outages', strict: true,
  description: 'Water, power and Wi-Fi outages and other notices (from emailed estate and building notices too): the ones matched to SimonStays properties right now (what Jeeves is telling guests), what the latest Johannesburg Water daily notice and the EskomSePush (esp.info) reports say for each area, and when each was last checked. Use it for any question about water, power, load-shedding or outages, at a property or in a suburb.',
  input_schema: { type: 'object', additionalProperties: false, properties: { area: { type: 'string', description: 'A suburb or property the question is about, e.g. "Sandton"; empty for all' } }, required: ['area'] },
};

// hostId: only that host's properties (Becca); null: every property (Todd).
// forGuests: for Todd, who talks to the public: no property addresses.
async function status({ hostId = null, area = '', forGuests = false } = {}, db = prisma) {
  const [notes, jwRow, espRow, props] = await Promise.all([
    db.agentHandoff.findMany({
      where: { kind: 'note', status: 'done', endedAt: null, fromAgent: { in: ['joburg_water', 'esp', 'mail_notice'] }, ...(hostId ? { hostId } : {}) },
      orderBy: { createdAt: 'asc' }, take: 100,
    }),
    db.platformSetting.findUnique({ where: { key: 'joburg_water_last' } }).catch(() => null),
    db.platformSetting.findUnique({ where: { key: 'esp_last' } }).catch(() => null),
    db.property.findMany({ where: { kind: 'stay', ...(hostId ? { hostId } : {}) }, select: { id: true, name: true, address: true, latitude: true, longitude: true } }).then((ps) => require('./pinPlace').fill(ps, db, { lookup: false })),
  ]);
  const today = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
  const jw = (jwRow && jwRow.value) || {}, esp = (espRow && espRow.value) || {};
  const a = String(area || '').trim().toLowerCase();
  const pageText = (t) => {
    const s = String(t || '');
    if (!a) return clip(s, 5000);
    // Around each mention of the area, so the answer is in what the agent reads.
    const out = [], low = s.toLowerCase();
    let i = low.indexOf(a);
    while (i >= 0 && out.length < 8) { out.push(s.slice(Math.max(0, i - 400), i + 400)); i = low.indexOf(a, i + 400); }
    // Not named as such: the whole page (suburbs inside it, like Morningside in Sandton, may be).
    return out.length ? clip(out.join(' … '), 5000) : `("${area}" isn't named on this page; check its suburbs) ` + clip(s, 5000);
  };
  return {
    today,
    at_simonstays_properties: notes.filter((h) => !h.until || h.until >= today).map((h) => ({
      property: h.place, source: SOURCE[h.fromAgent] || 'Johannesburg Water',
      what: clip((h.lines || [])[0] || h.title, 160), areas: clip((h.lines || [])[1], 300),
      for_guests: clip(String(h.note || '').replace(/^[^:]{0,40}:\s*/, ''), 600), until: h.until || null, noted: when(h.createdAt),
    })),
    properties_checked: props.map((p) => (forGuests ? p.name : { property: p.name, address: p.address ? clip(p.address, 160) : '(no address or map pin: outages can\'t be matched)' })),
    johannesburg_water: jw.id ? {
      notice: jw.name || null, link: jw.url || null, notice_date: jw.noticeDate || null,
      read: when(jw.readAt), last_checked: when(jw.checkedAt || jw.readAt),
      items: Array.isArray(jw.list) ? jw.list : '(details not saved yet: they will be after the next check)',
    } : '(not checked yet)',
    eskomsepush: esp.readAt ? {
      read: when(esp.readAt), last_checked: when(esp.checkedAt || esp.readAt),
      pages: Array.isArray(esp.pages) ? esp.pages.map((p) => ({ page: p.url, text: pageText(p.text) })) : '(page text not saved yet: it will be after the next check)',
    } : '(not checked yet)',
    how_to_use: 'Outages at SimonStays properties are matched by each property\'s own address and map pin. For a suburb, look for it in the notice items and pages. Say what is reported, where, until when, and when it was last checked. If nothing is reported, say so and when it was checked, never that there is definitely no outage. Never invent outages or restoration times.',
  };
}

// The outages at some units on a day, for the cleaners (their report and the host's
// Cleaning tab): { unitId: [{ kind: 'water'|'power', source, what, text, until }] }.
const kindOf = (h) => (h.detail && h.detail.kind) || (h.fromAgent === 'joburg_water' ? 'water'
  : /water|tap|pressure|burst|reservoir/i.test(`${h.title} ${(h.lines || [])[0] || ''}`) ? 'water' : 'power');
async function forUnits(unitIds, onDate = null, db = prisma) {
  const ids = [...new Set((unitIds || []).filter(Boolean))], out = {};
  if (!ids.length) return out;
  const day = onDate || new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
  const notes = await db.agentHandoff.findMany({
    where: { kind: 'note', status: 'done', endedAt: null, fromAgent: { in: ['joburg_water', 'esp', 'mail_notice'] }, OR: [{ until: null }, { until: { gte: day } }] },
    orderBy: { createdAt: 'asc' }, take: 200,
  });
  for (const h of notes) {
    if (!['water', 'power', 'wifi'].includes(kindOf(h))) continue; // cleaners: outages only
    const on = h.detail && Array.isArray(h.detail.unitIds) ? h.detail.unitIds : [];
    const item = {
      kind: kindOf(h), source: SOURCE[h.fromAgent] || 'Johannesburg Water',
      what: clip((h.lines || [])[0] || h.title, 160),
      text: clip(String(h.note || '').replace(/^[^:]{0,40}:\s*/, ''), 400), until: h.until || null,
    };
    for (const u of ids) if (on.includes(u)) (out[u] = out[u] || []).push(item);
  }
  return out;
}

module.exports = { TOOL, status, forUnits };
