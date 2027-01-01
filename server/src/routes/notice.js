// /notice/:token — the host's OK for a forwarded notice before guests are told
// (utils/mailNotices.js). The secret token in the link is the key; no sign-in.
const express = require('express');
const prisma = require('../lib/prisma');
const notices = require('../utils/mailNotices');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '16kb' });
const TOK = /^[a-f0-9]{48}$/;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const page = (inner) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Notice for guests · SimonStays</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f6f4;color:#1d2b22;margin:0;padding:20px 12px}
.box{max-width:640px;margin:0 auto;background:#fff;border:1px solid #dfe8e2;border-radius:16px;padding:20px}h1{font-size:21px;margin:0 0 6px}h2{font-size:16px;margin:20px 0 8px}
p{line-height:1.5;margin:8px 0}.muted{color:#66736b;font-size:14px}.msg{background:#f6faf7;border-radius:12px;padding:12px 14px;white-space:pre-wrap;line-height:1.5}
ul{padding-left:20px}button{font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px 18px;cursor:pointer}.go{background:#1e7d43;color:#fff;width:100%}.alt{background:#eef2ef;color:#1d2b22;width:100%;margin-top:8px}
.ok{background:#eef6f0;border-radius:10px;padding:10px 14px}</style></head><body><div class="box">${inner}</div></body></html>`;

async function load(token) {
  if (!TOK.test(token)) return null;
  return prisma.mailNotice.findUnique({ where: { token } });
}

router.get('/notice/:token', async (req, res, next) => {
  try {
    const rec = await load(req.params.token);
    res.set('Cache-Control', 'no-store');
    if (!rec) return res.status(404).send(page('<h1>Link not valid</h1><p>This link isn’t valid any more.</p>'));
    const items = Array.isArray(rec.items) ? rec.items : [];
    const plan = Array.isArray(rec.bookingIds) ? rec.bookingIds : [];
    const ids = [...new Set(plan.map((p) => p.bookingId))];
    const stays = ids.length ? await prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true, guestName: true, checkIn: true, checkOut: true, unit: { select: { name: true, property: { select: { name: true } } } } } }) : [];
    const day = (d) => new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const blocks = items.map((it, i) => {
      const mine = plan.filter((p) => p.item === i).map((p) => stays.find((b) => b.id === p.bookingId)).filter(Boolean);
      if (!mine.length) return '';
      return `<h2>${esc(it.title)}</h2><p class="muted">Each guest gets this, starting “Hello [first name], a quick note from Jeeves…”${['water', 'power'].includes(it.kind) ? ', plus the usual tip about taps or switching off at the wall' : ''}:</p>
<div class="msg">${esc(it.forGuests)}</div><p class="muted">To:</p><ul>${mine.map((b) => `<li>${esc(b.guestName || 'Guest')} · ${esc(b.unit ? `${b.unit.property.name} · ${b.unit.name}` : '')} · ${day(b.checkIn)}–${day(b.checkOut)}</li>`).join('')}</ul>`;
    }).join('');
    const head = `<h1>Notice for guests</h1><p class="muted">From the email “${esc(rec.subject || '(no subject)')}”${rec.fromAddr ? ` from ${esc(rec.fromAddr)}` : ''}. Jeeves already has it in his notes.</p>`;
    if (rec.status !== 'pending') {
      const done = { sent: `✓ Sent to ${rec.sentCount} guest${rec.sentCount === 1 ? '' : 's'}.`, sending: 'Sending…', declined: 'You chose not to tell guests. Jeeves still has it in his notes.' }[rec.status] || 'Already decided.';
      return res.send(page(`${head}<p class="ok">${esc(done)}</p>${blocks}`));
    }
    res.send(page(`${head}${blocks}<form method="post" action="/notice/${rec.token}"><input type="hidden" name="yes" value="1"><button class="go">Send to these guests</button></form>
<form method="post" action="/notice/${rec.token}"><input type="hidden" name="yes" value="0"><button class="alt">Don’t tell guests</button></form>`));
  } catch (e) { next(e); }
});

router.post('/notice/:token', form, async (req, res, next) => {
  try {
    const rec = await load(req.params.token);
    if (!rec) return res.status(404).send(page('<h1>Link not valid</h1>'));
    await notices.decide(rec.token, String(req.body && req.body.yes) === '1');
    res.redirect(303, `/notice/${rec.token}`);
  } catch (e) { next(e); }
});

module.exports = router;
