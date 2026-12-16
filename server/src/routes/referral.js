// The host's approve page for a referral email Simon drafted (utils/simonSearch.js).
// The secret token in the link (emailed only to the host) is the key: nothing is
// sent to the other accommodation until the host taps Send here.
const express = require('express');
const prisma = require('../lib/prisma');

const router = express.Router();
router.use(express.urlencoded({ extended: false, limit: '64kb' }));

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const isEmail = (e) => /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(String(e || '').trim());

function page(title, inner) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · SimonStays</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f6f4;color:#1d2b22;margin:0;padding:24px 14px}
.box{max-width:680px;margin:0 auto;background:#fff;border:1px solid #dfe8e2;border-radius:16px;padding:22px}
h1{font-size:21px;margin:0 0 6px} p{line-height:1.5} .muted{color:#66736b;font-size:14px}
label{display:block;font-weight:700;font-size:14px;margin:14px 0 5px}
input,textarea{width:100%;box-sizing:border-box;font:inherit;font-size:15px;padding:10px 12px;border:1px solid #cfdcd4;border-radius:10px}
textarea{min-height:300px;line-height:1.45}
.row{display:flex;gap:10px;margin-top:18px;flex-wrap:wrap}
button{font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px 18px;cursor:pointer}
.send{background:#1e7d43;color:#fff}.no{background:#eef2ef;color:#1d2b22}
.facts{background:#f6faf7;border-radius:10px;padding:10px 14px;font-size:14px;line-height:1.6}
.ok{color:#1e7d43}.warn{color:#8a1f1f}
</style></head><body><div class="box">${inner}</div></body></html>`;
}

async function load(req) {
  const t = String(req.params.token || '');
  if (!/^[a-f0-9]{48}$/.test(t)) return null;
  return prisma.webReferral.findUnique({ where: { token: t } });
}

router.get('/:token', async (req, res, next) => {
  try {
    const r = await load(req);
    if (!r) return res.status(404).send(page('Not found', '<h1>Link not found</h1><p>This referral link is wrong or has expired.</p>'));
    if (r.status !== 'pending') {
      return res.send(page('Referral', `<h1>${r.status === 'sent' ? '✅ Already sent' : 'Not sent'}</h1><p>The referral email to <b>${esc(r.placeName)}</b> ${r.status === 'sent' ? `went to ${esc(r.placeEmail)} on ${esc(new Date(r.sentAt).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg' }))}` : 'was not sent'}.</p>`));
    }
    res.send(page('Approve referral', `
<h1>Send this referral email?</h1>
<p class="muted">A guest chose a place Simon found on the web. Nothing has been sent yet: check the address and wording, then send it or skip it.</p>
<div class="facts"><b>${esc(r.placeName)}</b>${r.placeWebsite ? `<br>Website: <a href="${esc(r.placeWebsite)}" target="_blank" rel="noopener noreferrer">${esc(r.placeWebsite)}</a>` : ''}${r.placePhone ? `<br>Phone: ${esc(r.placePhone)}` : ''}${r.guestName ? `<br>Guest: ${esc(r.guestName)}` : ''}${r.checkIn ? `<br>Dates: ${esc(r.checkIn)} to ${esc(r.checkOut || '')}` : ''}</div>
<form method="post">
<label for="to">To</label><input id="to" name="to" type="email" value="${esc(r.placeEmail || '')}" placeholder="Their email address (Simon didn't find one)">
<label for="subject">Subject</label><input id="subject" name="subject" value="${esc(r.subject)}">
<label for="body">Email</label><textarea id="body" name="body">${esc(r.body)}</textarea>
<div class="row"><button class="send" name="action" value="send">Send email</button><button class="no" name="action" value="skip" formnovalidate>Don't send</button></div>
</form>`));
  } catch (e) { next(e); }
});

router.post('/:token', async (req, res, next) => {
  try {
    const r = await load(req);
    if (!r) return res.status(404).send(page('Not found', '<h1>Link not found</h1>'));
    if (r.status !== 'pending') return res.redirect(303, req.originalUrl);
    const b = req.body || {};
    if (b.action === 'skip') {
      await prisma.webReferral.update({ where: { id: r.id }, data: { status: 'dismissed' } });
      return res.send(page('Not sent', `<h1>Not sent</h1><p>Nothing went to ${esc(r.placeName)}.</p>`));
    }
    const to = String(b.to || '').trim(), subject = String(b.subject || '').trim().slice(0, 200), body = String(b.body || '').trim().slice(0, 8000);
    if (!isEmail(to) || !subject || !body) {
      return res.status(400).send(page('Check the email', `<h1 class="warn">Please add a valid email address</h1><p>Go back and fill in the To address, subject and email.</p><p><a href="">Back</a></p>`));
    }
    const host = await prisma.host.findUnique({ where: { id: r.hostId }, select: { email: true } });
    const { sendMail } = require('../utils/mailer');
    const ok = await sendMail({
      to, subject, text: body, replyTo: host && host.email ? host.email : undefined,
      html: `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.55;white-space:pre-wrap">${esc(body)}</div>`,
    });
    if (!ok) return res.status(502).send(page('Not sent', '<h1 class="warn">The email didn’t send</h1><p>Please try again in a minute.</p><p><a href="">Back</a></p>'));
    await prisma.webReferral.update({ where: { id: r.id }, data: { status: 'sent', sentAt: new Date(), placeEmail: to, subject, body } });
    res.send(page('Sent', `<h1 class="ok">✅ Sent</h1><p>${esc(r.placeName)} has been told SimonStays referred a guest (sent to ${esc(to)}). Replies come to your email.</p>`));
  } catch (e) { next(e); }
});

module.exports = router;
