// Joburg Water outages, for Jeeves. Johannesburg Water publishes a "Daily Water Notice"
// PDF (morning and afternoon) on its website. We look for the newest one every hour;
// when it's new, Claude reads it and matches the affected suburbs to every host's
// properties. Each match becomes a note for Jeeves (utils/handoffs notes, ending on the
// outage's last day), so he can tell guests. A notice that no longer appears is ended.
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const claude = require('./claude');

const SITE = 'https://www.johannesburgwater.co.za';
const KEY = 'joburg_water_last'; // PlatformSetting: the last notice read
const FROM = 'joburg_water'; // AgentHandoff.fromAgent for these notes
const MAX_PDF = 15 * 1024 * 1024;
const todaySAST = () => new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const validIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const clip = (s, n) => String(s || '').trim().slice(0, n);

// The newest daily notice PDF on their site: { id, url, uploaded, name } or null.
async function latestNotice() {
  const r = await fetch(`${SITE}/wp-json/wp/v2/media?per_page=30&mime_type=application/pdf&orderby=date&order=desc&_fields=id,date,source_url`, {
    headers: { 'User-Agent': 'SimonStays outage check (+https://simonstays.co.za)', Accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`media list ${r.status}`);
  const list = await r.json();
  const m = (Array.isArray(list) ? list : []).find((x) => x && /Daily-Water-Notice/i.test(String(x.source_url || '')));
  if (!m) return null;
  const url = String(m.source_url).startsWith('http') ? m.source_url : SITE + m.source_url;
  return { id: m.id, url, uploaded: String(m.date || '').slice(0, 10), name: decodeURIComponent(url.split('/').pop()).replace(/\.pdf$/i, '') };
}

const SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    notice_date: { type: 'string' },
    notices: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          title: { type: 'string' },
          areas: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
          guests_affected: { type: 'boolean' },
          property_ids: { type: 'array', items: { type: 'string' } },
          for_guests: { type: 'string' },
        },
        required: ['title', 'areas', 'start', 'end', 'guests_affected', 'property_ids', 'for_guests'],
      },
    },
  },
  required: ['notice_date', 'notices'],
};

const SYSTEM = `You read Johannesburg Water's daily water supply notice (a PDF) for SimonStays, a short-stay apartment business, so its concierge can tell guests about water outages at their apartment.

For every item in the notice (planned maintenance, unplanned outages, bursts, low pressure, reservoir or tower problems, Rand Water work, restrictions):
- title: a short name, e.g. "Planned maintenance, Region E" or "Burst pipe, Bryanston".
- areas: the suburbs, streets and regions affected, as the notice says.
- start and end: YYYY-MM-DD dates from the notice; "" when it doesn't say. For "until further notice", end is "".
- guests_affected: true if people there may be without water, have low pressure or intermittent supply, or should store water. False when the notice says supply carries on as normal (for example the reservoir is on bypass), or the item is already over.
- property_ids: the ids of the PROPERTIES below that are in an affected area. Use the property's address and map pin (the street and suburb it's in) and your knowledge of Johannesburg suburbs and Johannesburg Water's regions (A to G). If an item affects a whole region or a whole supply system, include every property in it. Only include a property when you're confident it's affected; a property with no usable address or pin is never included. Leave the list empty when none are.
- for_guests: one or two plain sentences a concierge could tell a guest: what's happening, when it should be back, and any tip in the notice (water tankers, store water). No phone numbers except Johannesburg Water's own. "" when guests_affected is false.

Leave out an item whose end date is before today. Don't invent anything the notice doesn't say. notice_date: the date the notice is for (YYYY-MM-DD).`;

// Read one notice PDF and match it to the properties. Returns the parsed JSON.
async function readNotice(pdf, properties, today) {
  const list = properties.map((p) => `- id ${p.id}: ${p.name} · ${p.address ? p.address.replace(/\s+/g, ' ') : '(no address or map pin)'}`).join('\n');
  const resp = await claude.create({
    model: claude.MODEL,
    max_tokens: 8000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } },
        { type: 'text', text: `Today is ${today}, South African time.\n\nPROPERTIES:\n${list}` },
      ],
    }],
  });
  return claude.jsonOf(resp);
}

// Turn what Claude read into notes for Jeeves. Exported for tests.
// source: { from, prefix } so other feeds (utils/espOutages) share this.
async function applyNotices(data, { properties, notice, today, db = prisma, source = { from: FROM, prefix: 'Johannesburg Water notice: ' } }) {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const wanted = new Map(); // key -> { property, text, until, title, areas }
  for (const n of (data && Array.isArray(data.notices) ? data.notices : [])) {
    if (!n || !n.guests_affected || !clip(n.for_guests, 600)) continue;
    const end = validIso(n.end) ? n.end : null, start = validIso(n.start) ? n.start : null;
    if (end && end < today) continue;
    if (start && start > addDays(today, 7)) continue; // too far ahead to mention yet
    for (const id of new Set(n.property_ids || [])) {
      const p = byId.get(id);
      if (!p) continue;
      const key = crypto.createHash('sha1').update([p.id, n.key ? String(n.key) : clip(n.areas, 300).toLowerCase(), start || ''].join('|')).digest('hex').slice(0, 20);
      wanted.set(key, {
        property: p, title: clip(n.title, 120), areas: clip(n.areas, 300),
        kind: n.kind || (source.from === FROM ? 'water' : null), start, end, forGuests: clip(n.for_guests, 600),
        text: `${source.prefix}${clip(n.for_guests, 600)}`,
        // No end date: keep it a couple of days, and the next notice renews or ends it.
        until: end || addDays(today, source.from === FROM ? 2 : 1),
      });
    }
  }
  const live = await db.agentHandoff.findMany({ where: { fromAgent: source.from, kind: 'note', endedAt: null } });
  const added = [], updated = [], ended = [];
  for (const [key, w] of wanted) {
    const was = live.find((h) => h.detail && h.detail.key === key);
    if (was) {
      if (was.note !== w.text || was.until !== w.until) {
        await db.agentHandoff.update({ where: { id: was.id }, data: { note: w.text, until: w.until, lines: [w.title, w.areas], detail: { ...was.detail, notice: notice.url } } });
        updated.push(w);
      }
      continue;
    }
    await db.agentHandoff.create({
      data: {
        hostId: w.property.hostId, fromAgent: source.from, toAgent: 'jeeves', kind: 'note', status: 'done',
        title: source.from === FROM ? `Water: ${w.title}` : w.title, lines: [w.title, w.areas], place: w.property.name, note: w.text, until: w.until,
        detail: { key, unitIds: w.property.unitIds, propertyId: w.property.id, source: source.from, kind: w.kind || null, notice: notice.url },
        approvedAt: new Date(), doneAt: new Date(),
      },
    });
    added.push(w);
  }
  // Gone from the newest notice: over (or never listed again), so Jeeves stops saying it.
  for (const h of live) {
    if (h.detail && wanted.has(h.detail.key)) continue;
    await db.agentHandoff.update({ where: { id: h.id }, data: { endedAt: new Date() } });
    ended.push(h);
  }
  if (added.length) await warnGuests(added, today, db).catch((e) => console.error('[outages] guest warning failed', e.message));
  return { added, updated, ended };
}

// A new water outage: tell the guests staying through it, kindly, to keep the taps closed
// (an open tap floods the apartment when the water comes back, and the guest is liable).
// Once per outage note; goes into their booking's Messages, and by email where we have one.
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || '';
async function warnGuests(added, today, db = prisma) {
  const day = (iso) => new Date(`${iso}T12:00:00Z`);
  for (const w of added) {
    if (w.kind !== 'water' || !w.property.unitIds || !w.property.unitIds.length) continue;
    const from = w.start && w.start > today ? w.start : today, to = w.end && w.end > from ? w.end : from;
    const stays = await db.booking.findMany({
      where: { unitId: { in: w.property.unitIds }, status: 'confirmed', dayUse: false, checkIn: { lte: day(to) }, checkOut: { gte: day(from) } },
      include: { unit: { select: { backupWater: true, property: { select: { backupWater: true } } } } },
    });
    for (const b of stays) {
      const backup = (b.unit && (b.unit.backupWater || (b.unit.property && b.unit.property.backupWater))) || '';
      const body = [
        `Hello${firstName(b.guestName) ? ` ${firstName(b.guestName)}` : ''}, a quick heads-up from Jeeves, your SimonStays concierge. ${w.forGuests}`,
        backup && !/^no\b/i.test(backup) ? `The building has backup water${backup.replace(/^yes[\s,.:;\u2013\u2014-]*/i, '') ? ` (${backup.replace(/^yes[\s,.:;\u2013\u2014-]*/i, '')})` : ''}, but it won't last forever, so please use it sparingly.` : null,
        'While the water is off, please make sure every tap in the apartment is fully closed, including any you may have opened to check. When the supply comes back on, an open tap can flood the apartment very quickly, and guests are responsible for any damage this causes. A quick check now saves everyone a lot of trouble.',
        'If you need anything, I\'m here day and night at simonstays.co.za/jeeves.',
      ].filter(Boolean).join('\n\n');
      const sent = await require('./messaging').sendHostMessage(b.id, body).catch((e) => ({ ok: false, reason: e.message }));
      if (!sent.ok) console.error('[outages] warning not sent', b.id, sent.reason || '');
    }
  }
}

function tellHost({ added, updated, ended }, notice, { quiet = false, prefix = 'Johannesburg Water notice: ', from = "Johannesburg Water's notice" } = {}) {
  if (quiet) { updated = []; ended = []; } // a busy feed: only new outages are emailed
  if (!added.length && !ended.length && !updated.length) return;
  const { ADMIN_EMAIL } = require('../middleware/auth');
  const lines = [`Jeeves read ${from} (${notice.name}):`, ''];
  for (const w of added) lines.push(`NEW · ${w.property.name}: ${w.text.slice(prefix.length)} (until ${w.until})`);
  for (const w of updated) lines.push(`CHANGED · ${w.property.name}: ${w.text.slice(prefix.length)} (until ${w.until})`);
  for (const h of ended) lines.push(`OVER · ${h.place || 'a property'}: no longer on the notice, so Jeeves has stopped mentioning it.`);
  lines.push('', `Notice: ${notice.url}`, 'Jeeves tells guests who ask. To stop a note, tell Becca, or end it under the AI team notes.');
  require('./mailer').sendMail({
    to: ADMIN_EMAIL,
    subject: added.length ? `${from === "Johannesburg Water's notice" ? 'Water outage' : 'Outage'}: Jeeves will tell guests at ${[...new Set(added.map((w) => w.property.name))].join(', ')}` : 'Water notices updated for Jeeves',
    text: lines.join('\n'),
  }).catch((e) => console.error('[joburg-water] email failed', e.message));
}

// The hourly check. force: read the newest notice even if it was read before.
async function run({ force = false } = {}) {
  if (!claude.enabled()) return { skipped: 'no_ai' };
  const notice = await latestNotice();
  if (!notice) return { skipped: 'no_notice' };
  const today = todaySAST();
  const last = await prisma.platformSetting.findUnique({ where: { key: KEY } }).catch(() => null);
  if (!force && last && last.value && last.value.id === notice.id && Array.isArray(last.value.list)) {
    // Same notice: note the check, so the agents can say when it was last looked at.
    await prisma.platformSetting.update({ where: { key: KEY }, data: { value: { ...last.value, checkedAt: new Date().toISOString() } } }).catch(() => {});
    return { skipped: 'same_notice', notice: notice.name };
  }
  if (notice.uploaded && notice.uploaded < addDays(today, -3)) return { skipped: 'stale_notice', notice: notice.name };
  const r = await fetch(notice.url, { headers: { 'User-Agent': 'SimonStays outage check (+https://simonstays.co.za)' }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`notice ${r.status}`);
  const pdf = Buffer.from(await r.arrayBuffer());
  if (!pdf.length || pdf.length > MAX_PDF || pdf.subarray(0, 4).toString() !== '%PDF') throw new Error('not a usable PDF');
  const properties = await prisma.property.findMany({ where: { kind: 'stay' }, select: { id: true, name: true, address: true, latitude: true, longitude: true, hostId: true, units: { select: { id: true } } } });
  await require('./pinPlace').fill(properties); // the map pin counts as the address
  for (const p of properties) p.unitIds = p.units.map((u) => u.id); // a note covers this property's units only
  const data = await readNotice(pdf, properties, today);
  if (!data) throw new Error('could not read the notice');
  const res = await applyNotices(data, { properties, notice, today });
  // Everything in the notice (not only what touches our properties), so Becca and Todd
  // can answer "any water problems in Sandton?" (utils/outages).
  const at = new Date().toISOString();
  const value = {
    id: notice.id, url: notice.url, name: notice.name, noticeDate: data.notice_date || notice.uploaded || null, readAt: at, checkedAt: at,
    items: (data.notices || []).length,
    list: (data.notices || []).slice(0, 60).map((n) => ({ title: clip(n.title, 160), areas: clip(n.areas, 600), start: n.start || '', end: n.end || '', affects_supply: !!n.guests_affected, summary: clip(n.for_guests, 400) })),
  };
  await prisma.platformSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  tellHost(res, notice);
  return { notice: notice.name, items: (data.notices || []).length, added: res.added.length, updated: res.updated.length, ended: res.ended.length };
}

module.exports = { run, latestNotice, readNotice, applyNotices, tellHost, SYSTEM, todaySAST, addDays };
