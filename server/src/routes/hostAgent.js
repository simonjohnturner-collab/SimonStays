// POST /host-agent { message, history } — the hosting app's assistant (utils/hostAgent.js).
// Signed-in hosts only. Each turn is a paid Claude call, so it's rate-limited per host.
const express = require('express');
const { authHost } = require('../middleware/auth');
const agent = require('../utils/hostAgent');
const claude = require('../utils/claude');

const router = express.Router();
router.use(authHost);

const hits = new Map();
function overLimit(key, max = 150) {
  const now = Date.now(), list = (hits.get(key) || []).filter((t) => t > now - 3600e3);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list); return false;
}

router.get('/status', (req, res) => res.json({ enabled: claude.enabled() }));

router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ error: 'empty', message: 'Say or type something first.' });
    if (message.length > 3000) return res.status(400).json({ error: 'too_long', message: 'Please keep it under 3 000 characters.' });
    if (overLimit(req.hostId)) return res.status(429).json({ error: 'rate_limited', message: 'That\'s a lot of messages this hour. Please try again a bit later.' });
    try {
      res.json(await agent.chat({ hostId: req.hostId, message, history: Array.isArray(b.history) ? b.history : [] }));
    } catch (e) {
      console.error('[host-agent] failed:', e.status || '', e.message);
      res.status(502).json({ error: 'failed', message: 'Simon couldn\'t answer just now. Please try again.' });
    }
  } catch (e) { next(e); }
});

module.exports = router;
