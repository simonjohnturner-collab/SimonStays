// Statements of account for a guest's deposit: the deposit held, less repairs
// and other costs (each with photos, plus receipts), and the balance to refund
// to the guest, or still owed by them.
//
// The host builds it on a booking (repair reports for that unit fill in the
// lines), then shares a private link. The guest sees the statement with the
// evidence, can save it as a PDF, and agrees or queries it. When they agree:
//   - a deposit SimonStays holds (a website booking) is refunded through the
//     Refunds flow, back to the card where it can be;
//   - a deposit the host holds (Airbnb, direct, a tenant) is the host's to pay
//     by EFT, and the host is told.
const prisma = require('../lib/prisma');
const { shownCheckOut } = require('./ical');
const { statementLink, bookingIdOf } = require('./guestThread');
const { sendMail } = require('./mailer');

const iso = (d) => new Date(d).toISOString().slice(0, 10);
const rand = (c) => `${c < 0 ? '-' : ''}R${(Math.abs(c) / 100).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const DAY = 864e5;
const MAX_LINES = 30, MAX_PHOTOS = 60, MAX_FILES = 10;
const FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_FILE_BYTES = 6 * 1024 * 1024;
// Repairs and reports from a few days before checkout to two months after.
const WINDOW_BEFORE = 3, WINDOW_AFTER = 60;

const WITH_PLACE = { unit: { include: { property: { select: { name: true, hostId: true, address: true } } } } };
const placeOf = (b) => [b.unit?.property?.name, b.unit?.name && `Unit ${b.unit.name}`].filter(Boolean).join(' · ') || 'your stay';
const hostOf = (b) => b.hostId || b.unit?.property?.hostId || null;
const toCents = (v) => { const n = Math.round(parseFloat(String(v ?? '').replace(/[^\d.-]/g, '')) * 100); return Number.isFinite(n) ? n : null; };
const numberOf = (s, b) => `SOA-${b.ref || s.id.slice(0, 6).toUpperCase()}`;

// A deposit SimonStays collected and still holds (refunds go through the Refunds tab).
const heldBySimonStays = (b) => b.status === 'confirmed' && (b.depositCents || 0) > 0 && b.depositStatus === 'held';

async function bookingFor(hostId, bookingId) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId }, include: { ...WITH_PLACE, depositStatement: { include: { files: { select: { id: true, filename: true, contentType: true, sizeBytes: true }, orderBy: { createdAt: 'asc' } } } }, depositRefund: { select: { id: true, status: true } } } });
  if (!b || hostOf(b) !== hostId) return null;
  return b;
}

const totals = (s) => {
  const lines = Array.isArray(s.lines) ? s.lines : [];
  const deductCents = lines.reduce((t, l) => t + (l.amountCents || 0), 0);
  return { deductCents, balanceCents: (s.depositCents || 0) - deductCents };
};

// Repair reports that mention this unit, near the stay, as ready-made lines:
// one per unit block, with that unit's photos and the invoice photos.
async function repairsFor(hostId, b) {
  if (!b.unitId) return [];
  const out = new Date(shownCheckOut(b)).getTime();
  const subs = await prisma.formSubmission.findMany({
    where: { hostId, type: 'repair', status: { not: 'incomplete' }, createdAt: { gte: new Date(out - WINDOW_BEFORE * DAY), lte: new Date(out + WINDOW_AFTER * DAY) } },
    include: { photos: { select: { id: true, fieldId: true }, orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  const lines = [];
  for (const s of subs) {
    const a = s.answers || {};
    const units = Array.isArray(a.units) ? a.units : (s.unitId ? [{ unitId: s.unitId, desc: a.rp_desc }] : []);
    const idx = units.findIndex((u) => u && u.unitId === b.unitId);
    if (idx < 0) continue;
    const u = units[idx];
    const total = toCents(a.rp_amount);
    const labour = toCents(a.rp_labour), materials = toCents(a.rp_invoices_total);
    const share = units.length > 1 && total != null ? Math.round(total / units.length) : total;
    const unitPhotos = s.photos.filter((p) => p.fieldId === `rp_photos__${idx + 1}` || (units.length === 1 && /^rp_photos/.test(p.fieldId || '')));
    const invoicePhotos = s.photos.filter((p) => p.fieldId === 'rp_invoice');
    const who = s.submitterName ? ` by ${s.submitterName}` : '';
    lines.push({
      submissionId: s.id,
      date: a.date || iso(s.createdAt),
      description: `${String(u.desc || a.rp_desc || 'Repair').trim()}${who}`.slice(0, 500),
      amountCents: share != null ? share : 0,
      breakdown: { labourCents: labour, materialsCents: materials, totalCents: total, units: units.length },
      photoIds: unitPhotos.map((p) => p.id),
      invoicePhotoIds: invoicePhotos.map((p) => p.id),
      submitterName: s.submitterName || null,
    });
  }
  return lines;
}

// Purchases logged on checkout cleans (and damage reports) near the stay: one
// candidate per item read off the till slip, with the slip and item photos. A
// report with a purchase but no readable slip gives one line to price by hand.
const isPurchasePhoto = (f) => /^buy_(items|invoice)(__\d+)?$/.test(f || '') || /purchase/i.test(f || '');
async function purchasesFor(hostId, b) {
  if (!b.unitId) return [];
  const out = new Date(shownCheckOut(b)).getTime();
  const reps = await prisma.formSubmission.findMany({
    where: { hostId, unitId: b.unitId, type: { in: ['clean', 'damage'] }, status: { not: 'incomplete' }, createdAt: { gte: new Date(out - 1 * DAY), lte: new Date(out + WINDOW_AFTER * DAY) } },
    include: { photos: { select: { id: true, fieldId: true }, orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  const list = [];
  for (const r of reps) {
    const photoIds = r.photos.filter((p) => isPurchasePhoto(p.fieldId)).map((p) => p.id);
    const a = r.answers || {};
    const typed = Object.keys(a).filter((k) => /^(buy_desc|c_purchases)(__\d+)?$/.test(k)).map((k) => String(a[k] || '').trim()).filter(Boolean).join('; ');
    const by = r.submitterName ? `bought by ${r.submitterName}` : 'bought';
    const ps = r.purchaseSummary || {};
    const receipts = Array.isArray(ps.receipts) ? ps.receipts : (Array.isArray(ps.items) ? [{ items: ps.items, merchant: ps.merchant, purchaseDate: ps.purchaseDate }] : []);
    let n = 0;
    receipts.forEach((rc, ri) => (rc.items || []).forEach((it, ii) => {
      if (!it || !it.name) return;
      n++;
      list.push({
        sourceKey: `${r.id}:${ri}:${ii}`, submissionId: r.id, type: r.type,
        date: rc.purchaseDate || iso(r.createdAt),
        description: `${it.quantity > 1 ? `${it.quantity} × ` : ''}${it.name} (${by}${rc.merchant ? ` at ${rc.merchant}` : ''})`.slice(0, 500),
        amountCents: Number.isInteger(it.lineTotalCents) ? it.lineTotalCents : 0,
        photoIds, submitterName: r.submitterName || null,
      });
    }));
    if (!n && (typed || photoIds.length)) {
      list.push({ sourceKey: `${r.id}:typed`, submissionId: r.id, type: r.type, date: iso(r.createdAt), description: `${typed || 'Purchase'} (${by})`.slice(0, 500), amountCents: 0, photoIds, submitterName: r.submitterName || null, unpriced: true });
    }
  }
  return list;
}

// Missing items the cleaner confirmed at the checkout clean (the "Missing items"
// section: miss_any Yes + miss_what), from the day before checkout to 3 days after,
// so a later guest's clean isn't offered. One line each, for the host to price,
// with the photo of where it should be and the report's other photos as evidence.
const MISSING_AFTER = 3;
async function missingFor(hostId, b) {
  if (!b.unitId) return [];
  const out = new Date(shownCheckOut(b)).getTime();
  const reps = await prisma.formSubmission.findMany({
    where: { hostId, unitId: b.unitId, type: 'clean', status: { not: 'incomplete' }, createdAt: { gte: new Date(out - 1 * DAY), lte: new Date(out + MISSING_AFTER * DAY) } },
    include: { photos: { select: { id: true, fieldId: true }, orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  const list = [];
  for (const r of reps) {
    const a = r.answers || {};
    // This clean is for another booking (opened from its job link): not this guest's.
    if (typeof a._job === 'string' && a._job.startsWith('co-') && a._job !== `co-${b.id}`) continue;
    const what = typeof a.miss_what === 'string' ? a.miss_what.trim() : '';
    if (a.miss_any !== true || !what) continue;
    list.push({
      sourceKey: `${r.id}:missing`, submissionId: r.id,
      date: a.date || iso(r.createdAt),
      description: `Missing: ${what} (found missing by ${r.submitterName || 'the cleaner'} at the checkout clean)`.slice(0, 500),
      amountCents: 0, unpriced: true,
      photoIds: r.photos.filter((p) => /^miss_photo/.test(p.fieldId || '')).map((p) => p.id),
      submitterName: r.submitterName || null,
    });
  }
  return list;
}

// Other reports on the unit with photos (checkout cleans, damage reports), to
// add as evidence on a line.
async function evidenceFor(hostId, b) {
  if (!b.unitId) return [];
  const out = new Date(shownCheckOut(b)).getTime();
  const reps = await prisma.formSubmission.findMany({
    where: { hostId, unitId: b.unitId, type: { in: ['clean', 'damage'] }, status: { not: 'incomplete' }, createdAt: { gte: new Date(out - 1 * DAY), lte: new Date(out + WINDOW_AFTER * DAY) } },
    select: { id: true, type: true, submitterName: true, createdAt: true, photos: { select: { id: true }, orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  return reps.filter((r) => r.photos.length).map((r) => ({ id: r.id, type: r.type, submitterName: r.submitterName, date: iso(r.createdAt), photoIds: r.photos.map((p) => p.id) }));
}

function hostView(b) {
  const s = b.depositStatement;
  return s ? {
    id: s.id, depositCents: s.depositCents, lines: s.lines, note: s.note, status: s.status,
    sentAt: s.sentAt, guestComment: s.guestComment, guestAt: s.guestAt, outcome: s.outcome,
    files: s.files, ...totals(s), number: numberOf(s, b), link: statementLink(s.id),
  } : null;
}

// GET for the host: the booking, its statement (if any), and what can go on it.
async function forBooking(hostId, bookingId) {
  const b = await bookingFor(hostId, bookingId);
  if (!b) return { error: 'not_found', status: 404, message: 'Booking not found.' };
  return {
    booking: {
      id: b.id, ref: b.ref, guestName: b.guestName, guestEmail: b.guestEmail, guestPhone: b.guestPhone,
      place: placeOf(b), checkIn: iso(b.checkIn), checkOut: iso(shownCheckOut(b)), source: b.source,
      depositCents: b.depositCents || 0, heldBySimonStays: heldBySimonStays(b), refundStarted: !!b.depositRefund,
    },
    statement: hostView(b),
    repairs: await repairsFor(hostId, b),
    purchases: await purchasesFor(hostId, b),
    missing: await missingFor(hostId, b),
    evidence: await evidenceFor(hostId, b),
  };
}

// Photos on a statement must be from this host's own reports, or uploaded onto
// this statement.
async function checkPhotos(hostId, ids, statementId = null) {
  if (!ids.length) return true;
  const found = await prisma.photo.findMany({ where: { id: { in: ids } }, select: { id: true, statementId: true, formSubmission: { select: { hostId: true } } } });
  return found.length === ids.length && found.every((p) => (p.formSubmission && p.formSubmission.hostId === hostId) || (statementId && p.statementId === statementId));
}

// A photo the host uploads onto a statement line (one not in any report).
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
async function addPhoto(hostId, statementId, f = {}) {
  const s = await prisma.depositStatement.findUnique({ where: { id: statementId }, include: { _count: { select: { photos: true } } } });
  if (!s || s.hostId !== hostId) return { error: 'not_found', status: 404, message: 'Statement not found.' };
  if (s.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has agreed this statement.' };
  if (s._count.photos >= MAX_PHOTOS) return { error: 'too_many_photos', status: 400, message: `Upload at most ${MAX_PHOTOS} photos.` };
  let { filename, contentType, dataBase64 } = f;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(String(dataBase64 || ''));
  if (m) { contentType = contentType || m[1]; dataBase64 = m[2]; }
  contentType = String(contentType || '').toLowerCase();
  if (!PHOTO_TYPES.includes(contentType)) return { error: 'bad_photo', status: 400, message: `${filename || 'That file'} isn’t a JPEG, PNG or WebP photo.` };
  const data = Buffer.from(String(dataBase64 || ''), 'base64');
  if (!data.length) return { error: 'bad_photo', status: 400, message: 'That photo is empty.' };
  if (data.length > MAX_FILE_BYTES) return { error: 'file_too_big', status: 400, message: `${filename || 'That photo'} is over 6 MB.` };
  const photo = await prisma.photo.create({ data: { statementId, data, contentType, filename: String(filename || 'photo').slice(0, 120) } });
  return { ok: true, photo: { id: photo.id } };
}

async function save(hostId, bookingId, body = {}) {
  const b = await bookingFor(hostId, bookingId);
  if (!b) return { error: 'not_found', status: 404, message: 'Booking not found.' };
  if (b.depositStatement && b.depositStatement.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has agreed this statement, so it can’t be changed.' };
  const depositCents = Math.round(Number(body.depositCents));
  if (!Number.isFinite(depositCents) || depositCents < 0 || depositCents > 100000000) return { error: 'bad_deposit', status: 400, message: 'Enter the deposit the guest paid.' };
  const raw = Array.isArray(body.lines) ? body.lines : [];
  if (raw.length > MAX_LINES) return { error: 'too_many_lines', status: 400, message: `A statement can have at most ${MAX_LINES} lines.` };
  const lines = [];
  for (const l of raw) {
    const description = String(l.description || '').trim().slice(0, 500);
    const amountCents = Math.round(Number(l.amountCents));
    if (!description) return { error: 'bad_line', status: 400, message: 'Every line needs a description.' };
    if (!Number.isFinite(amountCents) || amountCents < 0 || amountCents > 100000000) return { error: 'bad_line', status: 400, message: `Enter an amount for “${description.slice(0, 40)}”.` };
    const photoIds = [...new Set((Array.isArray(l.photoIds) ? l.photoIds : []).map(String))];
    lines.push({
      id: String(l.id || require('crypto').randomUUID()).slice(0, 60),
      submissionId: l.submissionId ? String(l.submissionId) : null,
      sourceKey: l.sourceKey ? String(l.sourceKey).slice(0, 120) : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(l.date || '')) ? String(l.date) : null,
      description, amountCents, photoIds,
    });
  }
  const allPhotos = [...new Set(lines.flatMap((l) => l.photoIds))];
  if (allPhotos.length > MAX_PHOTOS) return { error: 'too_many_photos', status: 400, message: `Attach at most ${MAX_PHOTOS} photos.` };
  if (!(await checkPhotos(hostId, allPhotos, b.depositStatement && b.depositStatement.id))) return { error: 'bad_photo', status: 400, message: 'Some of those photos aren’t from your reports.' };
  const note = String(body.note || '').trim().slice(0, 2000) || null;
  const data = { depositCents, lines, note };
  const s = b.depositStatement
    ? await prisma.depositStatement.update({ where: { id: b.depositStatement.id }, data })
    : await prisma.depositStatement.create({ data: { ...data, hostId, bookingId } });
  return { ok: true, statement: hostView(await bookingFor(hostId, bookingId)), id: s.id };
}

async function addFile(hostId, statementId, f = {}) {
  const s = await prisma.depositStatement.findUnique({ where: { id: statementId }, include: { files: { select: { id: true } } } });
  if (!s || s.hostId !== hostId) return { error: 'not_found', status: 404, message: 'Statement not found.' };
  if (s.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has agreed this statement.' };
  if (s.files.length >= MAX_FILES) return { error: 'too_many_files', status: 400, message: `Attach at most ${MAX_FILES} files.` };
  let { filename, contentType, dataBase64 } = f;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(String(dataBase64 || ''));
  if (m) { contentType = contentType || m[1]; dataBase64 = m[2]; }
  contentType = String(contentType || '').toLowerCase();
  if (!FILE_TYPES.includes(contentType)) return { error: 'bad_file', status: 400, message: `${filename || 'That file'} isn’t a PDF or photo.` };
  const data = Buffer.from(String(dataBase64 || ''), 'base64');
  if (!data.length) return { error: 'bad_file', status: 400, message: 'That file is empty.' };
  if (data.length > MAX_FILE_BYTES) return { error: 'file_too_big', status: 400, message: `${filename || 'That file'} is over 6 MB.` };
  const file = await prisma.statementFile.create({ data: { statementId, filename: String(filename || 'receipt').slice(0, 120), contentType, sizeBytes: data.length, data } });
  return { ok: true, file: { id: file.id, filename: file.filename, contentType: file.contentType, sizeBytes: file.sizeBytes } };
}

async function removeFile(hostId, statementId, fileId) {
  const s = await prisma.depositStatement.findUnique({ where: { id: statementId } });
  if (!s || s.hostId !== hostId) return { error: 'not_found', status: 404, message: 'Statement not found.' };
  if (s.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has agreed this statement.' };
  await prisma.statementFile.deleteMany({ where: { id: fileId, statementId } });
  return { ok: true };
}

async function remove(hostId, statementId) {
  const s = await prisma.depositStatement.findUnique({ where: { id: statementId } });
  if (!s || s.hostId !== hostId) return { error: 'not_found', status: 404, message: 'Statement not found.' };
  if (s.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has agreed this statement, so it’s kept.' };
  await prisma.depositStatement.delete({ where: { id: statementId } });
  return { ok: true };
}

// The text that goes to the guest with their link.
function messageFor(s, b) {
  const { deductCents, balanceCents } = totals(s);
  const first = String(b.guestName || '').trim().split(/\s+/)[0] || 'there';
  const owed = balanceCents > 0 ? `${rand(balanceCents)} is due back to you` : balanceCents < 0 ? `${rand(-balanceCents)} is still owing` : 'nothing is owed either way';
  return `Hi ${first}, here is the statement of account for the ${rand(s.depositCents)} deposit for your stay at ${placeOf(b)}. `
    + `${deductCents ? `Repairs and costs come to ${rand(deductCents)}, so ${owed}.` : `There are no deductions, so ${owed}.`} `
    + `You can see what was done, with photos and receipts, here: ${statementLink(s.id)}\n\nPlease let us know on the link whether you agree.`;
}

// Mark sent, and send the guest the link in their SimonStays messages (and by
// email when there's an address). The host can also share the link themselves.
async function send(hostId, statementId, { message = true } = {}) {
  const s = await prisma.depositStatement.findUnique({ where: { id: statementId }, include: { booking: { include: WITH_PLACE } } });
  if (!s || s.hostId !== hostId) return { error: 'not_found', status: 404, message: 'Statement not found.' };
  if (s.status === 'agreed') return { error: 'agreed', status: 409, message: 'The guest has already agreed this statement.' };
  const b = s.booking;
  const text = messageFor(s, b);
  let sent = null;
  if (message && (b.guestEmail || b.guestAccountId)) {
    sent = await require('./messaging').sendHostMessage(b.id, text, { bookerOnly: true })
      .catch((e) => { console.error('[statement] message failed', e.message); return null; });
  }
  await prisma.depositStatement.update({ where: { id: s.id }, data: { status: 'sent', sentAt: new Date(), guestComment: null, guestAt: null } });
  return { ok: true, link: statementLink(s.id), text, messaged: !!(sent && sent.ok), email: b.guestEmail || null, phone: b.guestPhone || null };
}

// ---- The guest's side (the link is the key) ----
const statementIdOf = (token) => bookingIdOf(token, 'guest-statement');

async function loadForGuest(statementId) {
  return prisma.depositStatement.findUnique({ where: { id: statementId }, include: { booking: { include: WITH_PLACE }, files: { select: { id: true, filename: true, contentType: true }, orderBy: { createdAt: 'asc' } } } });
}

async function guestView(statementId) {
  const s = await loadForGuest(statementId);
  if (!s) return null; // a draft shows as a preview for the host, without the answer buttons
  const b = s.booking;
  const hostId = hostOf(b);
  const biller = hostId && await prisma.billerProfile.findUnique({ where: { hostId }, select: { companyName: true, email: true, phone: true, addressLines: true } });
  const host = hostId && await prisma.host.findUnique({ where: { id: hostId }, select: { name: true } });
  const t = totals(s);
  // A guest who owes money pays the host by EFT.
  const eft = t.balanceCents < 0 && hostId ? await require('./eft').eftFor(hostId) : null;
  return {
    number: numberOf(s, b), issued: iso(s.sentAt || s.updatedAt),
    from: { name: (biller && biller.companyName) || (host && host.name) || 'SimonStays', email: (biller && biller.email) || null, phone: (biller && biller.phone) || null },
    guestName: b.guestName || null, ref: b.ref || null, place: placeOf(b), address: b.unit?.property?.address || null,
    checkIn: iso(b.checkIn), checkOut: iso(shownCheckOut(b)),
    depositCents: s.depositCents,
    lines: (s.lines || []).map((l) => ({ description: l.description, date: l.date || null, amountCents: l.amountCents, photoIds: l.photoIds || [] })),
    ...t, note: s.note || null,
    files: s.files.map((f) => ({ id: f.id, filename: f.filename, contentType: f.contentType })),
    state: s.status, guestComment: s.guestComment || null,
    eft: eft ? { accountName: eft.accountName, bankName: eft.bankName, accountNumber: eft.accountNumber, branch: eft.branch, reference: b.ref || numberOf(s, b) } : null,
  };
}

// A file attached to this statement, for its own link only.
async function guestFile(statementId, fileId) {
  const f = await prisma.statementFile.findUnique({ where: { id: fileId } });
  return f && f.statementId === statementId ? f : null;
}

async function tellHost(b, subject, lines) {
  try {
    const hostId = hostOf(b);
    const host = hostId && await prisma.host.findUnique({ where: { id: hostId }, select: { id: true, email: true } });
    if (!host) return;
    if (host.email) await sendMail({ to: host.email, subject, text: lines.join('\n\n') }).catch(() => {});
    await require('./payments').alertHost({ hostId: host.id }, `🧾 ${subject}\n${lines.join('\n')}`);
  } catch (e) { console.error('[statement] host notice failed', e.message); }
}

// When a deposit SimonStays holds is agreed: the balance goes into the Refunds
// flow as a guest-agreed refund (sent to the card when it's due and possible).
async function refundHeldDeposit(s, b, balanceCents, now) {
  const refunds = require('./depositRefunds');
  const ADMIN = process.env.REFUNDS_ALERT_EMAIL || 'support@simonstays.co.za';
  const mailAdmin = (subject, text) => sendMail({ to: ADMIN, subject, text }).catch(() => {});
  const who = `${b.guestName || 'Guest'} (${placeOf(b)}${b.ref ? `, ${b.ref}` : ''})`;
  if (b.depositRefund) {
    await mailAdmin(`Statement agreed, refund already started: ${b.guestName || 'guest'}`, `${who} agreed statement ${numberOf(s, b)}: balance ${rand(balanceCents)}. A refund for this deposit already exists in the Refunds tab, so check it matches.`);
    return 'A refund was already started for this deposit in the Refunds tab; SimonStays will check it matches.';
  }
  const amount = Math.min(balanceCents, refunds.refundableOf(b));
  if (amount <= 0) {
    await mailAdmin(`Statement agreed, deposit fully kept: ${b.guestName || 'guest'}`, `${who} agreed statement ${numberOf(s, b)}: the whole deposit is kept${balanceCents < 0 ? ` and ${rand(-balanceCents)} more is owed to the host` : ''}. Record it in the Refunds tab.`);
    return balanceCents < 0 ? `The whole deposit is kept, and the guest owes ${rand(-balanceCents)} more (paid to the host).` : 'The whole deposit is kept.';
  }
  const photoIds = [...new Set((s.lines || []).flatMap((l) => l.photoIds || []))].slice(0, 30);
  const reason = `Statement of account ${numberOf(s, b)}: ${(s.lines || []).map((l) => `${l.description} ${rand(l.amountCents)}`).join('; ')}`.slice(0, 1500);
  const refund = await prisma.depositRefund.create({ data: { bookingId: b.id, amountCents: amount, note: reason, photoIds, startedBy: 'statement of account', status: 'guest', guestAskedAt: now } });
  const files = await prisma.statementFile.findMany({ where: { statementId: s.id }, take: 6 });
  for (const f of files) await prisma.refundFile.create({ data: { refundId: refund.id, filename: f.filename, contentType: f.contentType, sizeBytes: f.sizeBytes, data: f.data } });
  if (refunds.today(now) >= refunds.dueOn(b)) {
    const r = await refunds.guestAnswer(b.id, { answer: 'agree' }, now);
    return r.state === 'paid' ? `${rand(amount)} has been sent back to the guest’s card.` : `${rand(amount)} is approved for refund; SimonStays will pay it.`;
  }
  await prisma.depositRefund.update({ where: { id: refund.id }, data: { status: 'approved', guestReply: 'agreed', guestAt: now, approvedBy: `guest: ${b.guestName || 'agreed on statement'}`, approvedAt: now } });
  await mailAdmin(`Statement agreed, refund due ${refunds.dueOn(b)}: ${b.guestName || 'guest'}`, `${who} agreed statement ${numberOf(s, b)}. Their refund of ${rand(amount)} is approved in the Refunds tab and can be paid from ${refunds.dueOn(b)}.`);
  return `${rand(amount)} is approved for refund and will be paid from ${refunds.dueOn(b)}.`;
}

async function guestAnswer(statementId, { answer, comment } = {}, now = new Date()) {
  const s = await loadForGuest(statementId);
  if (!s) return { error: 'not_found', status: 404, message: 'This link isn’t valid.' };
  if (s.status === 'draft') return { error: 'not_sent', status: 409, message: 'This statement hasn’t been sent yet.' };
  if (s.status === 'agreed') return { error: 'answered', status: 409, message: 'You’ve already agreed this statement.' };
  const b = await prisma.booking.findUnique({ where: { id: s.bookingId }, include: { ...WITH_PLACE, depositRefund: true } });
  const { balanceCents } = totals(s);
  const who = `${b.guestName || 'The guest'} (${placeOf(b)}${b.ref ? `, ${b.ref}` : ''})`;
  if (answer === 'query') {
    const why = String(comment || '').trim().slice(0, 1000);
    if (!why) return { error: 'reason_required', status: 400, message: 'Please tell us what you’d like to query.' };
    await prisma.depositStatement.update({ where: { id: s.id }, data: { status: 'queried', guestComment: why, guestAt: now } });
    await tellHost(b, `Statement queried: ${b.guestName || 'guest'}`, [`${who} has a query about statement ${numberOf(s, b)}:`, `“${why}”`, 'Open the booking’s statement of account to change it and send it again.']);
    return { ok: true, state: 'queried' };
  }
  if (answer !== 'agree') return { error: 'bad_answer', status: 400, message: 'Say whether you agree.' };
  const claimed = await prisma.depositStatement.updateMany({ where: { id: s.id, status: { in: ['sent', 'queried'] } }, data: { status: 'agreed', guestAt: now, guestComment: null } });
  if (!claimed.count) return { error: 'answered', status: 409, message: 'This has already been answered.' };
  let outcome;
  if (heldBySimonStays(b)) {
    outcome = await refundHeldDeposit(s, b, balanceCents, now).catch((e) => { console.error('[statement] refund failed', e.message); return 'Agreed. SimonStays will arrange the refund.'; });
  } else if (balanceCents > 0) {
    outcome = `Please refund ${rand(balanceCents)} to the guest by EFT (you hold this deposit).`;
  } else if (balanceCents < 0) {
    outcome = `The guest agreed they owe ${rand(-balanceCents)}; your bank details are on their statement.`;
  } else {
    outcome = 'Nothing is owed either way.';
  }
  await prisma.depositStatement.update({ where: { id: s.id }, data: { outcome } });
  await tellHost(b, `Statement agreed: ${b.guestName || 'guest'}`, [`${who} agreed statement ${numberOf(s, b)}.`, outcome]);
  return { ok: true, state: 'agreed', balanceCents, held: heldBySimonStays(b) };
}

// From a repair report: the recent stays in its units, to pick whose statement it goes on.
async function bookingsForRepair(hostId, submissionId) {
  const sub = await prisma.formSubmission.findUnique({ where: { id: submissionId } });
  if (!sub || sub.hostId !== hostId || sub.type !== 'repair') return { error: 'not_found', status: 404, message: 'Repair report not found.' };
  const a = sub.answers || {};
  const unitIds = [...new Set([...(Array.isArray(a.units) ? a.units.map((u) => u && u.unitId) : []), sub.unitId].filter(Boolean))];
  const when = /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || '')) ? new Date(`${a.date}T12:00:00Z`) : sub.createdAt;
  const bookings = await prisma.booking.findMany({
    where: { unitId: { in: unitIds }, status: 'confirmed', guestName: { not: 'Blocked' }, checkIn: { lte: new Date(when.getTime() + 3 * DAY) }, checkOut: { gte: new Date(when.getTime() - WINDOW_AFTER * DAY) } },
    include: { ...WITH_PLACE, depositStatement: { select: { id: true, status: true } } },
    orderBy: { checkOut: 'desc' }, take: 12,
  });
  return { bookings: bookings.filter((b) => hostOf(b) === hostId).map((b) => ({ id: b.id, guestName: b.guestName, ref: b.ref, place: placeOf(b), checkIn: iso(b.checkIn), checkOut: iso(shownCheckOut(b)), statement: b.depositStatement ? b.depositStatement.status : null })) };
}

module.exports = { missingFor, heldBySimonStays, bookingsForRepair, forBooking, save, addFile, addPhoto, removeFile, remove, send, statementIdOf, guestView, guestFile, guestAnswer, totals, messageFor };
