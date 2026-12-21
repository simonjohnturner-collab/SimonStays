// Repair jobs Clement found in reports (utils/repairs.js), two pages, no sign-in:
//   /fix/:token       the host's review link (emailed/WhatsApped only to them):
//                     send the suggested go-to person, pick someone else, add a
//                     contact, search the web for one, or don't send anyone.
//   /team/fix/:token  the contractor's link: the issue and photos, choose when
//                     they'll do the work, then send the repair report.
// The secret token in each link is the key.
const express = require('express');
const prisma = require('../lib/prisma');
const repairs = require('../utils/repairs');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '64kb' });
const TOK = /^[a-f0-9]{48}$/;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const lc = (s) => String(s || '').toLowerCase();
const when = (d) => new Date(d).toLocaleString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' });
const todaySAST = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);

function page(title, inner) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · SimonStays</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f6f4;color:#1d2b22;margin:0;padding:20px 12px}
.box{max-width:640px;margin:0 auto;background:#fff;border:1px solid #dfe8e2;border-radius:16px;padding:20px}
h1{font-size:21px;margin:0 0 4px} h2{font-size:16px;margin:22px 0 8px} p{line-height:1.5;margin:8px 0} .muted{color:#66736b;font-size:14px}
.tag{display:inline-block;background:#eef6f0;color:#1e7d43;border-radius:999px;padding:3px 10px;font-size:13px;font-weight:700;margin-right:6px}
.tag.red{background:#fdecec;color:#b42318}
.facts{background:#f6faf7;border-radius:12px;padding:12px 14px;line-height:1.6}
.pics{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px} .pics img{width:104px;height:104px;object-fit:cover;border-radius:10px;border:1px solid #dfe8e2}
label{display:block;font-weight:700;font-size:14px;margin:12px 0 5px}
input,select,textarea{width:100%;box-sizing:border-box;font:inherit;font-size:15px;padding:10px 12px;border:1px solid #cfdcd4;border-radius:10px;background:#fff}
textarea{min-height:70px} .chk{display:flex;gap:8px;align-items:center;font-weight:400} .chk input{width:auto}
button,.btn{display:inline-block;font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px 18px;cursor:pointer;text-decoration:none;text-align:center}
.go{background:#1e7d43;color:#fff;width:100%} .alt{background:#eef2ef;color:#1d2b22} .wa{background:#25d366;color:#fff}
.card{border:1px solid #dfe8e2;border-radius:12px;padding:12px 14px;margin-top:10px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:10px} .row > *{flex:1;min-width:140px}
details{margin-top:14px;border-top:1px solid #edf1ee;padding-top:8px} summary{cursor:pointer;font-weight:700;padding:6px 0}
.ok{background:#eef6f0;border-radius:10px;padding:10px 14px} .err{background:#fdecec;color:#b42318;border-radius:10px;padding:10px 14px}
</style></head><body><div class="box">${inner}</div></body></html>`;
}

async function photosOf(job) {
  if (!job.submissionId) return [];
  const fields = Array.isArray(job.photoFields) ? job.photoFields : [];
  if (!fields.length) return [];
  return prisma.photo.findMany({ where: { formSubmissionId: job.submissionId, fieldId: { in: fields } }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 12 });
}
const picsHtml = (pics) => (pics.length ? `<div class="pics">${pics.map((p) => `<a href="/photos/${p.id}" target="_blank" rel="noopener"><img src="/photos/${p.id}?w=320" alt="Photo"></a>`).join('')}</div>` : '');

function head(job) {
  return `<h1>🛠️ ${esc(job.issue)}</h1>
<p class="muted">${esc(repairs.placeOf(job))} · found ${esc(when(job.createdAt))} in ${job.source === 'clean' ? 'the cleaner’s report' : 'a damage report'}</p>
<p>${job.urgent ? '<span class="tag red">⚠️ Urgent</span>' : ''}<span class="tag">${esc(job.trade)}</span></p>
${job.detail ? `<div class="facts">${esc(job.detail)}</div>` : ''}`;
}

// ---------------------------------------------------------------------------
// The host's page.
async function hostJob(req) {
  const t = String(req.params.token || '');
  return TOK.test(t) ? repairs.withPlace({ hostToken: t }) : null;
}

async function renderHost(job, note) {
  const pics = await photosOf(job);
  const providers = await prisma.serviceProvider.findMany({ where: { hostId: job.hostId }, orderBy: { name: 'asc' } });
  const same = (p) => lc(p.role) === lc(job.trade);
  const sorted = [...providers.filter(same), ...providers.filter((p) => !same(p))];
  const opts = sorted.map((p) => `<option value="${p.id}"${p.id === job.providerId ? ' selected' : ''}>${esc(p.name)} · ${esc(p.role)}${p.goTo ? ' ⭐' : ''}${p.phone ? '' : ' (no phone)'}</option>`).join('');
  const msg = note ? `<p class="${note.err ? 'err' : 'ok'}">${esc(note.text)}</p>` : '';

  const chooser = `
${providers.length ? `<form method="post"><input type="hidden" name="action" value="send">
<label>Who should do it?</label><select name="providerId">${opts}</select>
<div class="row"><button class="go">✅ Yes, send them the job</button></div></form>` : ''}
<details${job.status === 'needs_contact' && !providers.some(same) ? ' open' : ''}><summary>➕ Add your go-to ${esc(lc(job.trade))}</summary>
<form method="post"><input type="hidden" name="action" value="add">
<label>Name</label><input name="name" required maxlength="80" placeholder="e.g. Sipho Dlamini">
<label>WhatsApp number</label><input name="phone" required maxlength="30" inputmode="tel" placeholder="082 123 4567">
<label>Trade</label><select name="role">${repairs.TRADES.map((t) => `<option${t === job.trade ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>
<label class="chk"><input type="checkbox" name="goTo" value="1" checked> Make them my go-to for this trade</label>
<div class="row"><button class="go">Save and send them the job</button></div></form></details>
<details${job.webOptions ? ' open' : ''}><summary>🔎 Find a ${esc(lc(job.trade))} on the web</summary>
${Array.isArray(job.webOptions) && job.webOptions.length ? job.webOptions.map((c, i) => `<div class="card"><b>${esc(c.name)}</b>${c.area ? ` <span class="muted">· ${esc(c.area)}</span>` : ''}
${c.why ? `<p class="muted">${esc(c.why)}</p>` : ''}<p class="muted">${c.phone ? `📞 ${esc(c.phone)}` : 'No phone number found'}${c.website ? ` · <a href="${esc(c.website)}" target="_blank" rel="noopener">website</a>` : ''}</p>
${c.phone ? `<form method="post"><input type="hidden" name="action" value="pick"><input type="hidden" name="i" value="${i}"><button class="alt">Use ${esc(c.name)} and send the job</button></form>` : ''}</div>`).join('')
    : Array.isArray(job.webOptions) ? '<p class="muted">Nothing suitable found. Try again, or add someone you know.</p>' : ''}
<form method="post"><input type="hidden" name="action" value="web"><div class="row"><button class="alt">${Array.isArray(job.webOptions) ? 'Search again' : 'Search near the property'} (takes about 30 seconds)</button></div></form></details>
<form method="post"><input type="hidden" name="action" value="decline"><div class="row"><button class="alt">✖ No, don’t send anyone</button></div></form>`;

  let body;
  if (job.status === 'suggested' || job.status === 'needs_contact') {
    body = job.status === 'suggested'
      ? `<h2>Clement’s suggestion</h2><p>We think the best person to fix it is <b>${esc(job.providerName)}</b> (${esc(job.trade)}${job.why ? `: ${esc(job.why)}` : ''}). Shall we send ${esc(job.providerName.split(' ')[0])} a WhatsApp asking them to book a time to do the work?</p>${chooser}`
      : `<h2>Who should fix it?</h2><p>This looks like a job for a ${esc(lc(job.trade))}${job.why ? ` (${esc(job.why)})` : ''}, and you don’t have one in Service Providers yet. Add your go-to ${esc(lc(job.trade))}, search the web for one, or choose someone else.</p>${chooser}`;
  } else if (job.status === 'sent' || job.status === 'scheduled') {
    const wa = repairs.waLink(job);
    const sent = job.sendStatus === 'whatsapp_sent';
    if (job.status === 'sent' && job.sendStatus === 'manual') {
      // Sent from the host's own WhatsApp (for now): one tap, the message is ready.
      body = `<h2>Last step: send it from your WhatsApp</h2>
<p>Tap below and WhatsApp opens a chat with <b>${esc(job.providerName)}</b>${job.providerPhone ? ` (${esc(job.providerPhone)})` : ''} with the message ready. Just press send. It has the unit, the issue and their link to book a time.</p>
${wa ? `<a class="btn wa" style="width:100%;box-sizing:border-box;font-size:17px;padding:15px" href="${esc(wa)}" target="_blank" rel="noopener">💬 Open WhatsApp and send to ${esc(job.providerName.split(' ')[0])}</a>` : '<p class="err">There’s no valid WhatsApp number for them. Fix it under Service Providers.</p>'}
<details><summary>The message</summary><div class="facts" style="white-space:pre-wrap">${esc(repairs.contractorText(job))}</div></details>
<p class="muted">You’ll hear from us when they choose a time.</p>
<details><summary>Send someone else instead</summary>${chooser}</details>`;
      return page(job.issue, `${msg}${head(job)}${picsHtml(pics)}${body}`);
    }
    body = `<h2>${job.status === 'scheduled' ? '📅 Booked' : '📤 Sent'}</h2>
${job.status === 'scheduled' ? `<p><b>${esc(job.providerName)}</b> will come on <b>${esc(when(job.scheduledFor))}</b>.${job.scheduleNote ? ` They said: “${esc(job.scheduleNote)}”` : ''}</p>`
    : `<p>Sent to <b>${esc(job.providerName)}</b> ${job.sentAt ? esc(when(job.sentAt)) : ''}. ${sent ? 'The WhatsApp went out.' : 'The WhatsApp couldn’t be sent automatically.'} You’ll hear from us when they choose a time.</p>`}
${wa ? `<p class="muted">${sent ? 'If they haven’t seen it, send' : 'Send'} the same message from your own WhatsApp:</p><a class="btn wa" href="${esc(wa)}" target="_blank" rel="noopener">💬 Send from my WhatsApp</a>` : ''}
<p class="muted">Their link: ${esc(repairs.workLink(job))}</p>
<details><summary>Send someone else instead</summary>${chooser}</details>`;
  } else if (job.status === 'done') {
    body = !job.repairSubmissionId ? `<h2>✅ Fixed</h2><p>You said this is fixed, so Clement closed the job${job.doneAt ? ` ${esc(when(job.doneAt))}` : ''}. If it isn’t, tell Becca in the hosting app and it goes back on the list.</p>`
      : `<h2>✅ Done</h2><p>${esc(job.providerName || 'The contractor')} sent their repair report ${job.doneAt ? esc(when(job.doneAt)) : ''}. You’ll find it with its photos and invoice under Reports in the hosting app.</p>`;
  } else {
    body = `<h2>Not sending anyone</h2><p>You chose not to send anyone for this.</p><form method="post"><input type="hidden" name="action" value="reopen"><button class="alt">Undo</button></form>`;
  }
  return page(job.issue, `${msg}${head(job)}${picsHtml(pics)}${body}`);
}

router.get('/fix/:token', async (req, res, next) => {
  try {
    const job = await hostJob(req);
    if (!job) return res.status(404).type('html').send(page('Not found', '<h1>Link not found</h1><p>This repair link isn’t valid.</p>'));
    res.set('Cache-Control', 'no-store');
    res.type('html').send(await renderHost(job));
  } catch (e) { next(e); }
});

async function sendWith(job, p) {
  if (!p.phone) return { err: true, text: `${p.name} has no WhatsApp number. Add one under Service Providers, or choose someone else.` };
  await prisma.repairJob.update({ where: { id: job.id }, data: { providerId: p.id, providerName: p.name, providerPhone: p.phone, decidedAt: new Date() } });
  const r = await repairs.sendToContractor(job.id);
  if (r.manual) return null; // the page's "Send from my WhatsApp" button is the next step
  return r.ok ? { text: `✓ Sent to ${p.name} on WhatsApp.` } : { err: true, text: `Saved, but the WhatsApp to ${p.name} couldn’t be sent automatically. Use “Send from my WhatsApp” below.` };
}

router.post('/fix/:token', form, async (req, res, next) => {
  try {
    let job = await hostJob(req);
    if (!job) return res.status(404).type('html').send(page('Not found', '<h1>Link not found</h1>'));
    const b = req.body || {};
    let note = null;
    if (b.action === 'send') {
      const p = await prisma.serviceProvider.findFirst({ where: { id: String(b.providerId || ''), hostId: job.hostId } });
      note = p ? await sendWith(job, p) : { err: true, text: 'Choose who should do it.' };
    } else if (b.action === 'add') {
      const name = clip(b.name, 80), phone = clip(b.phone, 30);
      const role = repairs.TRADES.includes(b.role) ? b.role : job.trade;
      if (!name || !phone) note = { err: true, text: 'Add their name and WhatsApp number.' };
      else {
        if (b.goTo) await prisma.serviceProvider.updateMany({ where: { hostId: job.hostId, role, goTo: true }, data: { goTo: false } });
        const p = await prisma.serviceProvider.create({ data: { hostId: job.hostId, name, phone, role, goTo: !!b.goTo, propertyIds: job.propertyId ? [job.propertyId] : [] } });
        note = await sendWith(job, p);
      }
    } else if (b.action === 'web') {
      const found = await repairs.searchWeb(job).catch((e) => { console.error('[fix] web search failed', e.message); return []; });
      await prisma.repairJob.update({ where: { id: job.id }, data: { webOptions: found } });
      note = found.length ? { text: `Found ${found.length} near the property. Check them before you send the job.` } : { err: true, text: 'Nothing suitable found on the web.' };
    } else if (b.action === 'pick') {
      const c = Array.isArray(job.webOptions) ? job.webOptions[Number(b.i)] : null;
      if (!c || !c.phone) note = { err: true, text: 'That contractor has no phone number.' };
      else {
        const p = await prisma.serviceProvider.create({ data: { hostId: job.hostId, name: c.name, phone: c.phone, role: job.trade, notes: `Found on the web by Clement${c.website ? ': ' + c.website : ''}`, propertyIds: job.propertyId ? [job.propertyId] : [] } });
        note = await sendWith(job, p);
      }
    } else if (b.action === 'decline') {
      await prisma.repairJob.update({ where: { id: job.id }, data: { status: 'declined', decidedAt: new Date() } });
      note = { text: 'OK, no one will be sent.' };
    } else if (b.action === 'reopen') {
      await prisma.repairJob.update({ where: { id: job.id }, data: { status: job.providerId ? 'suggested' : 'needs_contact' } });
    }
    job = await repairs.withPlace({ id: job.id });
    res.set('Cache-Control', 'no-store');
    res.type('html').send(await renderHost(job, note));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// The contractor's page.
async function workJob(req) {
  const t = String(req.params.token || '');
  return TOK.test(t) ? repairs.withPlace({ workToken: t }) : null;
}

function reportLink(job) {
  const q = new URLSearchParams({ host: job.hostId, fix: job.workToken });
  if (job.unitId) q.set('unit', job.unitId);
  if (job.submissionId && job.source === 'damage') q.set('resolve', job.submissionId);
  if (job.providerName) q.set('name', job.providerName);
  return `/team/repair?${q.toString()}`;
}

async function renderWork(job, note) {
  const pics = await photosOf(job);
  const msg = note ? `<p class="${note.err ? 'err' : 'ok'}">${esc(note.text)}</p>` : '';
  if (job.status === 'declined' || job.status === 'suggested' || job.status === 'needs_contact') {
    return page('Repair job', '<h1>This job isn’t open</h1><p>This repair isn’t needed from you any more. Thank you.</p>');
  }
  const addr = job.property && job.property.address;
  const map = addr ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}` : null;
  const times = [];
  for (let h = 7; h <= 18; h++) for (const m of ['00', '30']) times.push(`${String(h).padStart(2, '0')}:${m}`);
  const cur = job.scheduledFor ? new Date(new Date(job.scheduledFor).getTime() + 2 * 3600e3).toISOString() : null;
  const curDate = cur ? cur.slice(0, 10) : '', curTime = cur ? cur.slice(11, 16) : '09:00';
  let body;
  if (job.status === 'done') {
    body = job.repairSubmissionId ? '<h2>✅ Thank you</h2><p>Your repair report has been sent to the host.</p>'
      : `<h2>This job is closed</h2><p>The host has marked it as fixed, so there’s no need to come. If you did the work, please still send your repair report, with your invoice.</p><a class="btn go" href="${esc(reportLink(job))}">📋 Send my repair report</a>`;
  } else {
    body = `${job.status === 'scheduled' ? `<p class="ok">📅 You’re booked for <b>${esc(when(job.scheduledFor))}</b>. You can change it below.</p>` : ''}
<h2>1. When can you do it?</h2>
<form method="post"><input type="hidden" name="action" value="schedule">
<div class="row"><div><label>Date</label><input type="date" name="date" required min="${todaySAST()}" value="${esc(curDate)}"></div>
<div><label>Time</label><select name="time">${times.map((t) => `<option${t === curTime ? ' selected' : ''}>${t}</option>`).join('')}</select></div></div>
<label>Anything the host should know? (optional)</label><textarea name="note" maxlength="400" placeholder="e.g. I’ll need to switch the water off for an hour.">${esc(job.scheduleNote || '')}</textarea>
<div class="row"><button class="go">${job.status === 'scheduled' ? 'Change the time' : 'Book this time'}</button></div></form>
<h2>2. When the work is done</h2>
<p>Send your repair report: photos of the finished work, your invoice or slips, and how you’d like to be paid.</p>
<a class="btn go" href="${esc(reportLink(job))}">📋 Send my repair report</a>`;
  }
  return page('Repair job', `${msg}<p class="muted">SimonStays repair job${job.providerName ? ` for ${esc(job.providerName)}` : ''}</p>${head(job)}
${addr ? `<p>📍 ${esc(addr)}${map ? ` · <a href="${esc(map)}" target="_blank" rel="noopener">Open in Maps</a>` : ''}</p>` : ''}${picsHtml(pics)}${body}`);
}

router.get('/team/fix/:token', async (req, res, next) => {
  try {
    const job = await workJob(req);
    if (!job) return res.status(404).type('html').send(page('Not found', '<h1>Link not found</h1><p>This job link isn’t valid.</p>'));
    res.set('Cache-Control', 'no-store');
    res.type('html').send(await renderWork(job));
  } catch (e) { next(e); }
});

router.post('/team/fix/:token', form, async (req, res, next) => {
  try {
    let job = await workJob(req);
    if (!job) return res.status(404).type('html').send(page('Not found', '<h1>Link not found</h1>'));
    const b = req.body || {};
    let note = null;
    if (b.action === 'schedule' && (job.status === 'sent' || job.status === 'scheduled')) {
      const d = String(b.date || ''), t = String(b.time || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}$/.test(t) || d < todaySAST()) note = { err: true, text: 'Choose a date from today, and a time.' };
      else {
        const at = new Date(`${d}T${t}:00+02:00`);
        await prisma.repairJob.update({ where: { id: job.id }, data: { status: 'scheduled', scheduledFor: at, scheduleNote: clip(b.note, 400) || null } });
        job = await repairs.withPlace({ id: job.id });
        await repairs.scheduled(job).catch((e) => console.error('[fix] host not told of schedule', e.message));
        note = { text: `Thank you, you’re booked for ${when(at)}. The host has been told.` };
      }
    }
    job = await repairs.withPlace({ id: job.id });
    res.set('Cache-Control', 'no-store');
    res.type('html').send(await renderWork(job, note));
  } catch (e) { next(e); }
});

module.exports = router;
