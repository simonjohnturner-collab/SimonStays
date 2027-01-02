import { useEffect, useState } from 'react';
import { api, photoUrl } from '../api.js';
import { fmtR, randToCents, centsToRand } from '../money.js';
import { readFile } from './RefundEvidence.jsx';

// Statement of account for a booking's deposit: the deposit paid, less repairs
// and other costs (with photos and receipts), and the balance. Repair reports for
// the unit can be added in one tap. The guest gets a private link to see it, save
// it as a PDF, and agree or query it.
const STATUS = { draft: 'Draft', sent: 'Sent to guest', queried: 'Guest has a query', agreed: 'Agreed by guest' };
const TYPE = { clean: 'Checkout clean', damage: 'Damage report', repair: 'Repair' };
const fmtDay = (s) => (s ? new Date(`${s}T12:00:00`).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const newId = () => Math.random().toString(36).slice(2, 10);
const asText = (c) => (c == null ? '' : centsToRand(c).toFixed(2));

export default function StatementModal({ bookingId, onClose }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [deposit, setDeposit] = useState('');
  const [lines, setLines] = useState([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [picking, setPicking] = useState(null); // line id choosing photos
  const [shared, setShared] = useState(null); // after sending: { link, text, phone, messaged }
  const [copied, setCopied] = useState(false);

  const load = () => api.statementFor(bookingId).then((d) => {
    setData(d);
    const s = d.statement;
    setDeposit(asText(s ? s.depositCents : d.booking.depositCents || null));
    setLines(s ? s.lines.map((l) => ({ ...l, amount: asText(l.amountCents) })) : []);
    setNote(s ? s.note || '' : '');
  }).catch((e) => setErr(e.message || 'Could not load.'));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [bookingId]);

  if (err) return <Shell onClose={onClose}><div className="msg err">{err}</div></Shell>;
  if (!data) return <Shell onClose={onClose}><p className="muted">Loading…</p></Shell>;

  const b = data.booking, s = data.statement;
  const locked = s && s.status === 'agreed';
  const depositCents = randToCents(deposit);
  const deductCents = lines.reduce((t, l) => t + randToCents(l.amount), 0);
  const balance = depositCents - deductCents;
  const used = new Set(lines.filter((l) => !l.sourceKey).map((l) => l.submissionId).filter(Boolean));
  const usedBuys = new Set(lines.map((l) => l.sourceKey).filter(Boolean));

  const setLine = (id, patch) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const addRepair = (r) => setLines((ls) => [...ls, { id: newId(), submissionId: r.submissionId, date: r.date, description: r.description, amount: asText(r.amountCents), photoIds: [...r.photoIds, ...r.invoicePhotoIds] }]);
  const addPurchase = (p) => setLines((ls) => [...ls, { id: newId(), submissionId: p.submissionId, sourceKey: p.sourceKey, date: p.date, description: p.description, amount: p.amountCents ? asText(p.amountCents) : '', photoIds: [...p.photoIds] }]);
  const addBlank = () => setLines((ls) => [...ls, { id: newId(), submissionId: null, date: new Date().toISOString().slice(0, 10), description: '', amount: '', photoIds: [] }]);
  const togglePhoto = (lineId, pid) => setLines((ls) => ls.map((l) => (l.id !== lineId ? l : { ...l, photoIds: l.photoIds.includes(pid) ? l.photoIds.filter((x) => x !== pid) : [...l.photoIds, pid] })));

  const body = (ls = lines) => ({ depositCents, note, lines: ls.map((l) => ({ id: l.id, submissionId: l.submissionId, sourceKey: l.sourceKey || null, date: l.date, description: l.description, amountCents: randToCents(l.amount), photoIds: l.photoIds })) });
  const save = async (ls) => {
    const r = await api.saveStatement(bookingId, body(ls));
    setData((d) => ({ ...d, statement: r.statement }));
    return r.statement;
  };
  const run = async (fn) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ kind: 'err', text: e.message || 'Something went wrong.' }); }
    setBusy(false);
  };
  const onSave = () => run(async () => { await save(); setMsg({ kind: 'ok', text: 'Saved.' }); });
  const onSend = () => run(async () => {
    const st = await save();
    const r = await api.sendStatement(st.id);
    setShared(r); await load();
  });
  const onPreview = () => run(async () => { const st = await save(); window.open(st.link, '_blank', 'noopener'); });
  const onFiles = (files) => run(async () => {
    const st = s || await save();
    for (const f of files) await api.addStatementFile(st.id, await readFile(f));
    await load(); setMsg({ kind: 'ok', text: 'Attached.' });
  });
  // Photos from the host's phone or computer, onto one line (saved straight away).
  const onLinePhotos = (lineId, files) => run(async () => {
    const st = s || await save();
    const ids = [];
    for (const f of files) {
      const up = await api.addStatementPhoto(st.id, await readFile(f));
      ids.push(up.photo.id);
    }
    const next = lines.map((l) => (l.id === lineId ? { ...l, photoIds: [...l.photoIds, ...ids] } : l));
    setLines(next);
    await save(next);
    setMsg({ kind: 'ok', text: `${ids.length} photo${ids.length === 1 ? '' : 's'} added.` });
  });
  const onRemoveFile = (fid) => run(async () => { await api.removeStatementFile(s.id, fid); await load(); });
  const onDelete = () => { if (window.confirm('Delete this statement?')) run(async () => { await api.deleteStatement(s.id); onClose(); }); };
  const copy = (t) => { navigator.clipboard?.writeText(t).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  const waHref = (r) => { const p = String(r.phone || '').replace(/[^\d]/g, '').replace(/^0/, '27'); return `https://wa.me/${p}?text=${encodeURIComponent(r.text)}`; };

  // Photos to pick from: repair reports and the unit's other reports.
  const photoGroups = [
    ...data.repairs.map((r) => ({ key: r.submissionId, label: `Repair · ${fmtDay(r.date)}${r.submitterName ? ` · ${r.submitterName}` : ''}`, ids: [...r.photoIds, ...r.invoicePhotoIds] })),
    ...data.evidence.map((e) => ({ key: e.id, label: `${TYPE[e.type] || e.type} · ${fmtDay(e.date)}${e.submitterName ? ` · ${e.submitterName}` : ''}`, ids: e.photoIds })),
  ];

  return (
    <Shell onClose={onClose} title="Statement of account">
      <div className="st-head">
        <div><b>{b.guestName || 'Guest'}</b>{b.ref ? <span className="muted"> · {b.ref}</span> : null}</div>
        <div className="muted small">{b.place} · {fmtDay(b.checkIn)} → {fmtDay(b.checkOut)}</div>
        {s && <span className={`bm-pill st-${s.status}`}>{STATUS[s.status]}{s.number ? ` · ${s.number}` : ''}</span>}
      </div>

      {s && s.status === 'queried' && <div className="st-alert">💬 <b>The guest has a query:</b> “{s.guestComment}”<br /><span className="small">Change the statement if needed, then send it again.</span></div>}
      {locked && <div className="st-alert ok">✅ <b>Agreed by the guest.</b> {s.outcome}</div>}

      <label className="st-dep">Deposit paid by the guest (R)
        <input inputMode="decimal" value={deposit} disabled={locked} onChange={(e) => setDeposit(e.target.value)} placeholder="0.00" />
      </label>
      <div className="muted small">{b.heldBySimonStays ? `SimonStays holds a ${fmtR(b.depositCents)} deposit for this booking. When the guest agrees, their balance is refunded through SimonStays.` : 'You hold this deposit: when the guest agrees, you refund the balance yourself.'}</div>

      {!locked && data.repairs.length > 0 && (
        <div className="st-sec">
          <div className="st-sec-h">🛠 Repair reports for this unit</div>
          {data.repairs.map((r) => (
            <div key={r.submissionId} className="st-rep">
              <div>
                <b>{r.description}</b>
                <div className="muted small">{fmtDay(r.date)} · {fmtR(r.amountCents)}
                  {r.breakdown.labourCents != null ? ` (labour ${fmtR(r.breakdown.labourCents)}, materials ${fmtR(r.breakdown.materialsCents || 0)})` : ''}
                  {r.breakdown.units > 1 ? ` · split from ${fmtR(r.breakdown.totalCents)} across ${r.breakdown.units} units: check it` : ''}
                  {` · ${r.photoIds.length + r.invoicePhotoIds.length} photo${r.photoIds.length + r.invoicePhotoIds.length === 1 ? '' : 's'}`}</div>
              </div>
              <button type="button" className="mini" disabled={used.has(r.submissionId)} onClick={() => addRepair(r)}>{used.has(r.submissionId) ? 'Added ✓' : '+ Add'}</button>
            </div>
          ))}
        </div>
      )}

      {!locked && (data.purchases || []).length > 0 && (
        <div className="st-sec">
          <div className="st-sec-h">🛒 Purchases from checkout reports</div>
          {data.purchases.map((p) => (
            <div key={p.sourceKey} className="st-rep">
              <div>
                <b>{p.description}</b>
                <div className="muted small">{fmtDay(p.date)} · {p.unpriced ? 'no readable slip: enter the amount' : fmtR(p.amountCents)}
                  {` · ${p.photoIds.length} photo${p.photoIds.length === 1 ? '' : 's'}`}</div>
              </div>
              <button type="button" className="mini" disabled={usedBuys.has(p.sourceKey)} onClick={() => addPurchase(p)}>{usedBuys.has(p.sourceKey) ? 'Added ✓' : '+ Add'}</button>
            </div>
          ))}
        </div>
      )}

      {!locked && (data.missing || []).length > 0 && (
        <div className="st-sec">
          <div className="st-sec-h">🔎 Missing items from checkout reports</div>
          {data.missing.map((p) => (
            <div key={p.sourceKey} className="st-rep">
              <div>
                <b>{p.description}</b>
                <div className="muted small">{fmtDay(p.date)} · enter what it costs to replace
                  {` · ${p.photoIds.length} photo${p.photoIds.length === 1 ? '' : 's'}`}</div>
              </div>
              <button type="button" className="mini" disabled={usedBuys.has(p.sourceKey)} onClick={() => addPurchase(p)}>{usedBuys.has(p.sourceKey) ? 'Added ✓' : '+ Add'}</button>
            </div>
          ))}
        </div>
      )}

      <div className="st-sec">
        <div className="st-sec-h">Less: repairs and costs</div>
        {lines.length === 0 && <p className="muted small">No deductions yet. Add a repair, purchase or missing item above, or a line of your own.</p>}
        {lines.map((l) => (
          <div key={l.id} className="st-line">
            <div className="st-line-row">
              <input type="date" value={l.date || ''} disabled={locked} onChange={(e) => setLine(l.id, { date: e.target.value })} />
              <input className="st-amt" inputMode="decimal" value={l.amount} disabled={locked} placeholder="R 0.00" onChange={(e) => setLine(l.id, { amount: e.target.value })} />
              {!locked && <button type="button" className="del sm" title="Remove" onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))}>×</button>}
            </div>
            <textarea rows={2} value={l.description} disabled={locked} placeholder="What was done, e.g. Replaced broken bathroom tap (Graham)" onChange={(e) => setLine(l.id, { description: e.target.value })} />
            <div className="st-thumbs">
              {l.photoIds.map((pid) => (
                <span key={pid} className="st-thumb" style={{ backgroundImage: `url(${photoUrl(pid)}?w=200)` }}>
                  {!locked && <button type="button" title="Remove photo" onClick={() => togglePhoto(l.id, pid)}>×</button>}
                </span>
              ))}
              {!locked && photoGroups.length > 0 && <button type="button" className="mini" onClick={() => setPicking(picking === l.id ? null : l.id)}>{picking === l.id ? 'Done' : '📷 From reports'}</button>}
              {!locked && (
                <label className="mini st-upload" title="Upload photos from your phone or computer">📤 Upload photos
                  <input type="file" accept="image/*" multiple hidden disabled={busy} onChange={(e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) onLinePhotos(l.id, fs); }} />
                </label>
              )}
            </div>
            {picking === l.id && (
              <div className="st-pick">
                {photoGroups.map((g) => (
                  <div key={g.key}>
                    <div className="small muted">{g.label}</div>
                    <div className="st-thumbs">
                      {g.ids.map((pid) => (
                        <button key={pid} type="button" className={`st-thumb pick ${l.photoIds.includes(pid) ? 'on' : ''}`} style={{ backgroundImage: `url(${photoUrl(pid)}?w=200)` }} onClick={() => togglePhoto(l.id, pid)} aria-pressed={l.photoIds.includes(pid)} />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {!locked && <button type="button" className="secondary st-addline" onClick={addBlank}>+ Add your own line item</button>}
      </div>

      <div className="st-sec">
        <div className="st-sec-h">🧾 Receipts and invoices</div>
        {(s?.files || []).map((f) => (
          <div key={f.id} className="st-file"><span>📄 {f.filename}</span>{!locked && <button type="button" className="del sm" onClick={() => onRemoveFile(f.id)}>×</button>}</div>
        ))}
        {!locked && <label className="mini st-upload">+ Attach receipts (photo or PDF)<input type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) onFiles(fs); }} /></label>}
        <div className="muted small">Repair photos and invoice photos from the reports are added with each repair.</div>
      </div>

      <label className="st-note">Note to the guest (optional)
        <textarea rows={2} value={note} disabled={locked} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Thanks for your stay. Let us know if you have any questions." />
      </label>

      <div className="st-tot">
        <div><span>Deposit paid</span><span>{fmtR(depositCents)}</span></div>
        <div><span>Less repairs and costs</span><span>-{fmtR(deductCents)}</span></div>
        <div className={`big ${balance < 0 ? 'owe' : ''}`}><span>{balance > 0 ? 'Refund due to the guest' : balance < 0 ? 'Owing by the guest' : 'Balance'}</span><span>{fmtR(Math.abs(balance))}</span></div>
      </div>

      {shared && (
        <div className="st-shared">
          <b>{shared.messaged ? `Sent to ${b.guestName || 'the guest'} in their SimonStays messages${shared.email ? ` and by email (${shared.email})` : ''}.` : 'Ready to share. Send the guest this link:'}</b>
          <div className="st-link"><code>{shared.link}</code></div>
          <div className="bm-req-btns">
            <button type="button" className="mini" onClick={() => copy(shared.text)}>{copied ? 'Copied ✓' : 'Copy message'}</button>
            <a className="mini" href={shared.phone ? waHref(shared) : `https://wa.me/?text=${encodeURIComponent(shared.text)}`} target="_blank" rel="noreferrer">WhatsApp</a>
            <button type="button" className="mini" onClick={() => window.open(shared.link, '_blank', 'noopener')}>Open</button>
          </div>
        </div>
      )}
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}

      <div className="bm-actions">
        <div className="bm-actions-sub">
          {s && !locked && <button className="secondary" disabled={busy} onClick={onDelete}>Delete</button>}
          {!locked && <button className="secondary" disabled={busy} onClick={onPreview}>👁 Preview</button>}
          {locked && <button className="secondary" onClick={() => window.open(s.link, '_blank', 'noopener')}>Open statement</button>}
        </div>
        {!locked && (
          <div className="bm-actions-main">
            <button className="secondary" disabled={busy} onClick={onSave}>Save</button>
            <button className="save" disabled={busy} onClick={onSend}>{s && s.status !== 'draft' ? 'Send again' : 'Send to guest'}</button>
          </div>
        )}
      </div>
    </Shell>
  );
}

function Shell({ children, onClose, title = 'Statement of account' }) {
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal bm st" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>📄 {title}</h3><button className="x" onClick={onClose}>×</button></div>
        {children}
      </div>
    </div>
  );
}
