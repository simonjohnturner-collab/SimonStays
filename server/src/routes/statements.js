// Statements of account (deposit less repairs) — the host's side.
const express = require('express');
const { authHost } = require('../middleware/auth');
const st = require('../utils/statements');

const router = express.Router();
router.use(authHost);
const reply = (res, r) => (r && r.error ? res.status(r.status || 400).json({ error: r.error, message: r.message }) : res.json(r));

// GET /statements/booking/:bookingId — the statement (if any), repairs and evidence to add.
router.get('/booking/:bookingId', async (req, res, next) => {
  try { reply(res, await st.forBooking(req.hostId, req.params.bookingId)); } catch (e) { next(e); }
});
// GET /statements/repair/:submissionId — recent stays in the repair's units.
router.get('/repair/:submissionId', async (req, res, next) => {
  try { reply(res, await st.bookingsForRepair(req.hostId, req.params.submissionId)); } catch (e) { next(e); }
});
// PUT /statements/booking/:bookingId { depositCents, lines, note } — create or update.
router.put('/booking/:bookingId', async (req, res, next) => {
  try { reply(res, await st.save(req.hostId, req.params.bookingId, req.body || {})); } catch (e) { next(e); }
});
// POST /statements/:id/files { filename, contentType, dataBase64 } — a receipt or photo.
router.post('/:id/files', express.json({ limit: '10mb' }), async (req, res, next) => {
  try { reply(res, await st.addFile(req.hostId, req.params.id, req.body || {})); } catch (e) { next(e); }
});
// POST /statements/:id/photos { filename, contentType, dataBase64 } — a photo for a line.
router.post('/:id/photos', async (req, res, next) => {
  try { reply(res, await st.addPhoto(req.hostId, req.params.id, req.body || {})); } catch (e) { next(e); }
});
router.delete('/:id/files/:fileId', async (req, res, next) => {
  try { reply(res, await st.removeFile(req.hostId, req.params.id, req.params.fileId)); } catch (e) { next(e); }
});
// POST /statements/:id/send { message } — mark sent; message the guest the link.
router.post('/:id/send', async (req, res, next) => {
  try { reply(res, await st.send(req.hostId, req.params.id, { message: (req.body || {}).message !== false })); } catch (e) { next(e); }
});
router.delete('/:id', async (req, res, next) => {
  try { reply(res, await st.remove(req.hostId, req.params.id)); } catch (e) { next(e); }
});

module.exports = router;
