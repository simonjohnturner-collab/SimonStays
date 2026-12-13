const express = require('express');
const bcrypt = require('bcryptjs');
const prisma = require('../lib/prisma');
const { sign, signGuest } = require('../lib/jwt');
const { authHost, isAdminEmail } = require('../middleware/auth');

const router = express.Router();

// POST /auth/register { email, password, name, ref, referredBy } — ref: a referral code from
// the link they signed up through (/host?ref=CODE); referredBy: who told them, as typed.
router.post('/register', async (req, res) => {
  const { email, password, name, ref, referredBy } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email_and_password_required' });
  if (String(password).length < 8) return res.status(400).json({ error: 'password_too_short' });

  const existing = await prisma.host.findUnique({ where: { email: email.toLowerCase() } });
  if (existing) return res.status(409).json({ error: 'email_taken' });

  const passwordHash = await bcrypt.hash(password, 10);
  const host = await prisma.host.create({
    data: { email: email.toLowerCase(), passwordHash, name: name || null, referredBy: String(referredBy || '').trim().replace(/\s+/g, ' ').slice(0, 120) || null },
  });
  if (ref) await require('../utils/referrals').recordReferral(host, ref);
  res.status(201).json({ token: sign(host), host: publicHost(host), guest: await guestFor(host, password) });
});

// One sign-in for both sides: signing in to hosting also signs in the
// travelling side, as long as the password typed is that account's password
// too (or there's no travelling account yet: one is made, unconfirmed, so trips
// stay hidden until the emailed link is clicked). A different travelling
// password is never overridden, so a hosting account can't take over someone
// else's trips.
async function guestFor(host, password) {
  try {
    let acct = await prisma.guestAccount.findUnique({ where: { email: host.email } });
    if (acct && !(await bcrypt.compare(String(password), acct.passwordHash))) return null;
    if (!acct) {
      acct = await prisma.guestAccount.create({ data: { email: host.email, passwordHash: host.passwordHash, name: host.name || null, phone: host.contactPhone || null, referredBy: host.referredBy || null } });
      require('./guestAuth').sendConfirmation(acct).catch(() => {});
    }
    return { token: signGuest(acct), account: { id: acct.id, email: acct.email, name: acct.name || null, phone: acct.phone || null, referredBy: acct.referredBy || null, createdAt: acct.createdAt, emailVerified: !!acct.emailVerifiedAt } };
  } catch (e) { return null; }
}

// POST /auth/login { email, password }
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email_and_password_required' });
  const host = await prisma.host.findUnique({ where: { email: String(email).toLowerCase() } });
  if (!host) return res.status(401).json({ error: 'invalid_credentials' });
  const ok = await bcrypt.compare(password, host.passwordHash);
  if (!ok) return res.status(401).json({ error: 'invalid_credentials' });
  res.json({ token: sign(host), host: publicHost(host), guest: await guestFor(host, password) });
});

// GET /auth/referral — this host's referral link and who they've referred.
router.get('/referral', authHost, async (req, res, next) => {
  try {
    const r = require('../utils/referrals');
    const code = await r.codeFor({ hostId: req.hostId });
    res.json({ code, link: code ? r.linkFor(code) : null, rewardCents: r.REFERRAL_CENTS, referrals: await r.referralsOf({ hostId: req.hostId }) });
  } catch (e) { next(e); }
});

// GET /auth/me
router.get('/me', authHost, async (req, res) => {
  const host = await prisma.host.findUnique({ where: { id: req.hostId } });
  if (!host) return res.status(404).json({ error: 'not_found' });
  res.json({ host: publicHost(host) });
});

// POST /auth/guest-session — "Switch to travelling". One account: the host's
// travelling side shares their email and password. Made fresh (unconfirmed, so
// trips stay hidden until the emailed link is clicked) when there isn't one.
// An existing guest account is only reused if it was made this way (same
// password hash); otherwise the person signs in on the travelling side, so a
// hosting account can never take over someone else's trips.
router.post('/guest-session', authHost, async (req, res, next) => {
  try {
    const host = await prisma.host.findUnique({ where: { id: req.hostId } });
    if (!host) return res.status(404).json({ error: 'not_found' });
    let acct = await prisma.guestAccount.findUnique({ where: { email: host.email } });
    if (acct && acct.passwordHash !== host.passwordHash) return res.status(409).json({ error: 'sign_in_needed' });
    if (!acct) {
      acct = await prisma.guestAccount.create({ data: { email: host.email, passwordHash: host.passwordHash, name: host.name || null, phone: host.contactPhone || null, referredBy: host.referredBy || null } });
      require('./guestAuth').sendConfirmation(acct).catch(() => {});
    }
    res.json({ token: signGuest(acct), account: { id: acct.id, email: acct.email, name: acct.name || null, phone: acct.phone || null, referredBy: acct.referredBy || null, createdAt: acct.createdAt, emailVerified: !!acct.emailVerifiedAt } });
  } catch (e) { next(e); }
});

function publicHost(h) { return { id: h.id, email: h.email, name: h.name, createdAt: h.createdAt, isAdmin: isAdminEmail(h.email) }; }

module.exports = router;
