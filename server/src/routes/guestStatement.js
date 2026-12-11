// A guest's statement of account, from the private link the host shared. No
// account needed: the link is the key, and it only opens this statement.
const express = require('express');
const st = require('../utils/statements');

const router = express.Router();
const invalid = (res) => res.status(404).json({ error: 'not_found', message: 'This link isn’t valid.' });

router.get('/:token', async (req, res, next) => {
  try {
    const id = st.statementIdOf(req.params.token); if (!id) return invalid(res);
    const view = await st.guestView(id);
    if (!view) return invalid(res);
    res.set('Cache-Control', 'no-store');
    res.json(view);
  } catch (e) { next(e); }
});

router.get('/:token/file/:fileId', async (req, res, next) => {
  try {
    const id = st.statementIdOf(req.params.token); if (!id) return invalid(res);
    const f = await st.guestFile(id, req.params.fileId);
    if (!f) return invalid(res);
    res.set('Content-Type', f.contentType);
    res.set('Content-Disposition', `inline; filename="${f.filename.replace(/[^\w. -]/g, '_')}"`);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(f.data));
  } catch (e) { next(e); }
});

// POST /public/statement/:token { answer: 'agree' | 'query', comment }
router.post('/:token', async (req, res, next) => {
  try {
    const id = st.statementIdOf(req.params.token); if (!id) return invalid(res);
    const r = await st.guestAnswer(id, req.body || {});
    if (r.error) return res.status(r.status).json({ error: r.error, message: r.message });
    res.json(r);
  } catch (e) { next(e); }
});

module.exports = router;
