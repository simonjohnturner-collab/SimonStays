// Buzzy, the setup guide (utils/buzzy.js), and the local sources a host approves
// (utils/localSources.js). Signed-in hosts only; Buzzy only ever changes this host's
// own account. Each chat turn is a paid Claude call, so it's rate-limited per host.
const express = require('express');
const prisma = require('../lib/prisma');
const { authHost } = require('../middleware/auth');
const claude = require('../utils/claude');

// Mounted at the root, so the sign-in check is on each route (not router.use), or it
// would stop every request that passes through.
const router = express.Router();

const hits = new Map();
function overLimit(key, max = 120) {
  const now = Date.now(), list = (hits.get(key) || []).filter((t) => t > now - 3600e3);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list); return false;
}

// GET /setup-agent/status — is Buzzy on, and has this host finished guided setup?
router.get('/setup-agent/status', authHost, async (req, res, next) => {
  try {
    const h = await prisma.host.findUnique({ where: { id: req.hostId }, select: { setupDoneAt: true } });
    res.json({ enabled: claude.enabled(), setupDoneAt: (h && h.setupDoneAt) || null });
  } catch (e) { next(e); }
});

// POST /setup-agent { message, history } -> { message, saved: [{ text, to }] }
router.post('/setup-agent', authHost, async (req, res, next) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ error: 'empty', message: 'Say or type something first.' });
    if (message.length > 4000) return res.status(400).json({ error: 'too_long', message: 'Please keep it under 4 000 characters.' });
    if (overLimit(req.hostId)) return res.status(429).json({ error: 'rate_limited', message: 'That\'s a lot of messages this hour. Please try again a bit later.' });
    try {
      res.json(await require('../utils/buzzy').chat({ hostId: req.hostId, message, history: Array.isArray(b.history) ? b.history : [] }));
    } catch (e) {
      console.error('[buzzy] failed:', e.status || '', e.message);
      res.status(502).json({ error: 'failed', message: 'Buzzy couldn\'t answer just now. Please try again.' });
    }
  } catch (e) { next(e); }
});

// GET /local-sources/:propertyId — where Jeeves will get local news for this property.
router.get('/local-sources/:propertyId', authHost, async (req, res, next) => {
  try {
    const r = await require('../utils/localSources').proposal(req.params.propertyId, req.hostId);
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json(r);
  } catch (e) { next(e); }
});
// POST /local-sources/:propertyId/approve { noticeEmails }
router.post('/local-sources/:propertyId/approve', authHost, async (req, res, next) => {
  try {
    const b = req.body || {};
    const r = await require('../utils/localSources').approve(req.params.propertyId, req.hostId, { noticeEmails: b.noticeEmails == null ? null : String(b.noticeEmails) });
    if (!r) return res.status(404).json({ error: 'not_found' });
    if (!r.ready) return res.status(400).json({ error: 'no_pin', message: r.why });
    res.json(r);
  } catch (e) { next(e); }
});

module.exports = router;
