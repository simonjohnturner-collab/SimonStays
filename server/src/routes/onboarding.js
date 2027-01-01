// A host's "Getting started" checklist: the steps to get a listing live and
// running smoothly, each ticked off from what's actually set up. Shown on Today
// until every required step is done (so a step added later shows existing hosts
// what they're missing). The public guide (/host/guide) has more detail.
const express = require('express');
const { authHost } = require('../middleware/auth');

const router = express.Router();
router.use(authHost);

// GET /onboarding — the steps, in order, with whether each is done (utils/setupSteps).
router.get('/', async (req, res, next) => {
  try { res.json(await require('../utils/setupSteps').steps(req.hostId)); } catch (e) { next(e); }
});

module.exports = router;
