import GuestReports from './GuestReports.jsx';
import PhotoViewer from './PhotoViewer.jsx';
import StatementModal from './StatementModal.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, photoUrl, formLink } from '../api.js';
import { useAuth } from '../auth.jsx';

// Bar with the public, shareable links guests/cleaners use to FILL IN a form.
function FormLinks() {
  const { host } = useAuth();
  const [copied, setCopied] = useState('');
  function copy(type) {
    const url = formLink(type, host.id);
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject())
      .catch(() => { const t = document.createElement('textarea'); t.value = url; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); });
    setCopied(type); setTimeout(() => setCopied(''), 1500);
  }
  return (
    <div className="forms-links">
      <span className="fl-label">Send these links to fill in a form:</span>
      <span className="fl-group">
        <a className="fl-btn damage" href={formLink('damage', host.id)} target="_blank" rel="noreferrer">⚠️ Damage report ↗</a>
        <button className="fl-copy" onClick={() => copy('damage')}>{copied === 'damage' ? 'Copied ✓' : 'Copy link'}</button>
      </span>
      <span className="fl-group">
        <a className="fl-btn clean" href={formLink('clean', host.id)} target="_blank" rel="noreferrer">🧹 Cleaner report ↗</a>
        <button className="fl-copy" onClick={() => copy('clean')}>{copied === 'clean' ? 'Copied ✓' : 'Copy link'}</button>
      </span>
      <span className="fl-group">
        <a className="fl-btn repair" href={formLink('repair', host.id)} target="_blank" rel="noreferrer">🛠 Repair report ↗</a>
        <button className="fl-copy" onClick={() => copy('repair')}>{copied === 'repair' ? 'Copied ✓' : 'Copy link'}</button>
      </span>
    </div>
  );
}

const FIELD_TYPES = [
  ['section', '— Section heading —'],
  ['text', 'Short text'], ['textarea', 'Long text'], ['number', 'Number'], ['money', 'Money (R)'],
  ['select', 'Choice list'], ['checkbox', 'Yes / no'], ['date', 'Date'], ['rating', 'Rating (1–5)'], ['photos', 'Photo upload'],
];
const genId = () => 'f_' + Math.random().toString(36).slice(2, 9);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString() : '');

// One photo thumbnail. If the image bytes are missing/corrupt (older uploads
// that failed to encode on the phone), show a clear placeholder instead of the
// browser's broken-image icon.
function Thumb({ ph, onOpen, picking, picked, onPick }) {
  // ?v=2 busts the year-long "immutable" cache of the old broken HEIC bytes,
  // forcing one fresh fetch that the server transcodes to JPEG.
  const base = photoUrl(ph.id) + '?v=2';
  const [src, setSrc] = useState(base);
  const [triedHeal, setTriedHeal] = useState(false);
  const [err, setErr] = useState(false);
  // On error, retry once with a stronger cache-buster (in case ?v=2 was itself
  // cached), which makes the server transcode a legacy HEIC to JPEG on the fly.
  function onError() {
    if (!triedHeal) { setTriedHeal(true); setSrc(photoUrl(ph.id) + '?heal=' + Date.now()); }
    else setErr(true);
  }
  if (err) return <div className="thumb-btn thumb-broken" title={ph.filename || 'photo'}>⚠️<span>didn’t upload</span></div>;
  // In pick mode (choosing photos to download/share) a tap ticks the photo instead of zooming.
  return (
    <button type="button" className={`thumb-btn${picking ? ' picking' : ''}${picked ? ' picked' : ''}`} title={ph.filename || 'photo'}
      onClick={() => (picking ? onPick(ph.id) : onOpen(src))}>
      <img src={src} alt={ph.filename || 'photo'} loading="lazy" onError={onError} />
      {picking && <span className="thumb-tick">{picked ? '✓' : ''}</span>}
    </button>
  );
}

// A report's photos in the order they're shown: grouped by question, in the
// order each question first appears (so the viewer's arrows follow the page).
function inScreenOrder(photos) {
  const g = new Map();
  photos.forEach((p) => { const k = p.fieldId || ''; if (!g.has(k)) g.set(k, []); g.get(k).push(p); });
  return [...g.values()].flat();
}

// Fetch a photo's bytes as a File with a readable name (property-unit-type-date-N.jpg).
async function photoFile(sub, ph, n) {
  const res = await fetch(photoUrl(ph.id) + '?v=2');
  if (!res.ok) throw new Error('Could not fetch a photo');
  const blob = await res.blob();
  const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  const slug = (s) => String(s || '').trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const day = (sub.createdAt || '').slice(0, 10);
  const name = [slug(sub.propertyName), slug(sub.unitName), sub.type, day, n].filter(Boolean).join('-') + '.' + ext;
  return new File([blob], name, { type: blob.type || 'image/jpeg' });
}
const canShareFiles = () => {
  try { return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.jpg', { type: 'image/jpeg' })] })); } catch { return false; }
};

export default function FormsView({ onClose, properties = [], initialSubmissionId = null, onBack = null }) {
  const [tab, setTab] = useState('submissions'); // 'submissions' | 'summary' | 'design'
  const [forms, setForms] = useState(null); // { damage, cleanForms:[...] }
  const [focusId, setFocusId] = useState(initialSubmissionId); // submission to open in the list
  const [msg, setMsg] = useState('');
  const flash = (t) => { setMsg(t); setTimeout(() => setMsg(''), 1600); };
  // Jump from the damage summary straight to a submission's full detail.
  const openReport = (id) => { setFocusId(null); setTimeout(() => { setFocusId(id); setTab('submissions'); }, 0); };

  async function loadForms() { const r = await api.listFormTemplates(); setForms(r); }
  useEffect(() => { loadForms(); }, []);

  // fieldId → label, across every form, for rendering answers
  const labelById = useMemo(() => {
    const m = {};
    if (forms) {
      (forms.damage?.fields || []).forEach((f) => { m[f.id] = f.label; });
      (forms.repair?.fields || []).forEach((f) => { m[f.id] = f.label; });
      (forms.cleanForms || []).forEach((t) => (t.fields || []).forEach((f) => { m[f.id] = f.label; }));
    }
    return m;
  }, [forms]);

  return (
    <div className={`invoices-view${tab === 'submissions' ? ' reports-fixed' : ''}`}>
      <header className="topbar">
        <span className="host">Reports</span>
        <div className="forms-tabs">
          <button className={tab === 'submissions' ? 'active' : ''} onClick={() => setTab('submissions')}>📥 Submissions</button>
          <button className={tab === 'summary' ? 'active' : ''} onClick={() => setTab('summary')}>🧰 Damage summary</button>
          <button className={tab === 'design' ? 'active' : ''} onClick={() => setTab('design')}>🛠 Design forms</button>
        </div>
        <div className="spacer" />
        {msg && <span className="small" style={{ marginRight: 8 }}>{msg}</span>}
      </header>

      <FormLinks />

      <div className="forms-wrap">
        {tab === 'submissions'
          ? <Submissions properties={properties} labelById={labelById} forms={forms} initialSubmissionId={focusId} onBack={onBack} />
          : tab === 'summary'
          ? <DamageSummary properties={properties} onOpen={openReport} flash={flash} />
          : <Design forms={forms} properties={properties} onReload={loadForms} flash={flash} />}
      </div>
    </div>
  );
}

/* ---------------- Submissions: search + review ---------------- */
function Submissions({ properties, labelById, forms, initialSubmissionId, onBack = null }) {
  const [type, setType] = useState('');
  const [propertyId, setPropertyId] = useState('');
  const [unitId, setUnitId] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [sel, setSel] = useState(null); // full submission
  const [zoom, setZoom] = useState(null); // { urls, i }: photos open in the viewer
  const [selMode, setSelMode] = useState(false); // bulk-select on/off
  const [picked, setPicked] = useState(() => new Set()); // ids ticked for deletion
  const [busy, setBusy] = useState(false);
  const [toc, setToc] = useState([]); // side "jump to" index for the open submission
  const detailRef = useRef(null);
  // Choosing photos of the open submission to download / share: null = off, else a Set of photo ids.
  const [photoPick, setPhotoPick] = useState(null);
  const [photoBusy, setPhotoBusy] = useState('');
  const fileCache = useRef(new Map()); // photo id → File, so a second Share tap is instant
  const [history, setHistory] = useState(false); // "compare past reports" panel open
  useEffect(() => { setPhotoPick(null); setPhotoBusy(''); }, [sel?.id]);

  const togglePhoto = (id) => setPhotoPick((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  async function pickedFiles() {
    const list = (sel.photos || []).filter((ph) => photoPick.has(ph.id));
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const ph = list[i];
      if (!fileCache.current.has(ph.id)) fileCache.current.set(ph.id, await photoFile(sel, ph, i + 1));
      out.push(fileCache.current.get(ph.id));
    }
    return out;
  }
  async function downloadPhotos() {
    setPhotoBusy('Preparing…');
    try {
      const files = await pickedFiles();
      for (const f of files) {
        const url = URL.createObjectURL(f);
        const a = document.createElement('a');
        a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        await new Promise((r) => setTimeout(r, 350)); // browsers drop rapid-fire downloads
      }
      setPhotoBusy(`✓ ${files.length} downloaded`);
    } catch (e) { setPhotoBusy('⚠️ ' + (e.message || 'Download failed')); }
  }
  async function sharePhotos() {
    setPhotoBusy('Preparing…');
    try {
      const files = await pickedFiles();
      await navigator.share({ files, title: `${sel.propertyName || 'Photos'}${sel.unitName ? ' · ' + sel.unitName : ''}` });
      setPhotoBusy('');
    } catch (e) {
      if (e.name === 'AbortError') setPhotoBusy('');
      else if (e.name === 'NotAllowedError') setPhotoBusy('Photos ready — tap Share again');
      else setPhotoBusy('⚠️ ' + (e.message || 'Share failed'));
    }
  }

  useEffect(() => {
    if (!zoom || zoom.urls) return; // the photo viewer handles its own keys
    const onKey = (e) => { if (e.key === 'Escape') setZoom(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom]);

  // Build the "jump to" index by scanning the rendered section headers (so it
  // always matches what's on screen — no separate logic to keep in step).
  useEffect(() => {
    if (!sel) { setToc([]); return; }
    const root = detailRef.current;
    const items = [];
    if (sel.type === 'clean') items.push({ id: 'secjump-purchases', label: '🧾 Purchases & pay' });
    if (root) root.querySelectorAll('.ans-section-head[id]').forEach((n) => items.push({ id: n.id, label: (n.textContent || 'Section').trim() }));
    setToc(items);
  }, [sel && sel.id, sel && sel.templateId]);

  const jumpTo = (id) => { const el = document.getElementById(id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  const unitsOfProp = (properties.find((p) => p.id === propertyId) || {}).units || [];

  async function load() {
    const params = new URLSearchParams();
    if (type) params.set('type', type);
    if (propertyId) params.set('propertyId', propertyId);
    if (unitId) params.set('unitId', unitId);
    if (status) params.set('status', status);
    if (q.trim()) params.set('q', q.trim());
    const s = params.toString();
    const r = await api.listFormSubmissions(s ? `?${s}` : '');
    setRows(r.submissions);
  }
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [type, propertyId, unitId, status, q]);
  useEffect(() => { if (initialSubmissionId) open(initialSubmissionId); /* eslint-disable-next-line */ }, [initialSubmissionId]);

  async function open(id) { const r = await api.getFormSubmission(id); setSel(r.submission); }
  async function setStatusOf(id, s) { await api.updateFormSubmission(id, { status: s }); setSel((x) => (x && x.id === id ? { ...x, status: s } : x)); load(); }
  async function del(id) { if (!window.confirm('Delete this submission?')) return; await api.deleteFormSubmission(id); setSel(null); load(); }

  function togglePick(id) { setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; }); }
  function pickAll() { setPicked(new Set((rows || []).map((r) => r.id))); }
  function clearPicks() { setPicked(new Set()); }
  function exitSelMode() { setSelMode(false); clearPicks(); }
  async function deletePicked() {
    if (picked.size === 0) return;
    if (!window.confirm(`Delete ${picked.size} submission${picked.size > 1 ? 's' : ''}? This cannot be undone.`)) return;
    setBusy(true);
    try {
      for (const id of picked) { await api.deleteFormSubmission(id); }
      if (sel && picked.has(sel.id)) setSel(null);
      exitSelMode();
      await load();
    } finally { setBusy(false); }
  }

  return (
    <>
    <div className={`forms-cols${sel ? ' has-sel' : ''}`}>
      <aside className="forms-list">
        <div className="forms-filters">
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All forms</option>
            <option value="damage">Damage / issue</option>
            <option value="clean">Checkout clean</option>
            <option value="repair">Repair</option>
          </select>
          <select value={propertyId} onChange={(e) => { setPropertyId(e.target.value); setUnitId(''); }}>
            <option value="">All properties</option>
            {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {unitsOfProp.length > 1 && (
            <select value={unitId} onChange={(e) => setUnitId(e.target.value)}>
              <option value="">All units</option>
              {unitsOfProp.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          )}
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any status</option>
            <option value="new">New</option>
            <option value="reviewed">Reviewed</option>
            <option value="resolved">Resolved</option>
          </select>
          <input type="search" placeholder="Search name / contact…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="forms-bulk">
          {!selMode ? (
            <button className="mini secondary" onClick={() => setSelMode(true)}>☑ Select…</button>
          ) : (
            <>
              <button className="mini secondary" onClick={pickAll}>Select all</button>
              <button className="mini secondary" onClick={clearPicks}>None</button>
              <button className="mini danger" disabled={busy || picked.size === 0} onClick={deletePicked}>{busy ? 'Deleting…' : `🗑 Delete ${picked.size}`}</button>
              <button className="mini" onClick={exitSelMode}>Cancel</button>
            </>
          )}
        </div>
        {!rows ? <p className="muted small">Loading…</p> : rows.length === 0 ? (
          <p className="muted small">No submissions yet{type || propertyId || unitId || status || q ? ' match this filter' : ''}.</p>
        ) : rows.map((r) => (
          <div key={r.id} className={`forms-item-row ${selMode ? 'selecting' : ''}`}>
            {selMode && <input type="checkbox" className="fi-check" checked={picked.has(r.id)} onChange={() => togglePick(r.id)} />}
          <button className={`forms-item ${sel?.id === r.id ? 'active' : ''}`} onClick={() => (selMode ? togglePick(r.id) : open(r.id))}>
            <div className="fi-top">
              <span className={`ftag ${r.type}`}>{r.type === 'damage' ? 'Issue' : r.type === 'repair' ? 'Repair' : 'Clean'}</span>
              <span className={`fstatus ${r.status}`}>{r.status}</span>
            </div>
            <div className="fi-mid">{r.propertyName ? `${r.propertyName}${r.unitName ? ' · ' + r.unitName : ''}` : 'No property'}</div>
            <div className="fi-sub">{r.submitterName || '—'} · {fmtDate(r.createdAt)}{r.photoCount ? ` · 📷 ${r.photoCount}` : ''}</div>
          </button>
          </div>
        ))}
      </aside>

      <main className="forms-detail">
        {!sel ? <div className="center muted">Select a submission to view it.</div> : (
          <div className="sub-layout">
            {toc.length > 1 && (
              <aside className="sub-index">
                <div className="sub-index-title">Jump to</div>
                {toc.map((t) => <button key={t.id} className="sub-index-link" onClick={() => jumpTo(t.id)}>{t.label}</button>)}
              </aside>
            )}
          <div className="sub-card" ref={detailRef}>
            <div className="sub-sticky">
            {/* Phones: the report fills the screen; this goes back to the list. */}
            {onBack
              ? <button type="button" className="sub-back always" onClick={onBack}>← Cleaning</button>
              : <button type="button" className="sub-back" onClick={() => setSel(null)}>← All submissions</button>}
            <div className="sub-head">
              <div>
                <span className={`ftag ${sel.type}`}>{sel.type === 'damage' ? 'Damage / issue' : sel.type === 'repair' ? 'Repair report' : 'Checkout clean'}</span>
                <h3>{sel.propertyName ? `${sel.propertyName}${sel.unitName ? ' · ' + sel.unitName : ''}` : 'No property'}</h3>
                <p className="muted small">{sel.submitterName || 'Anonymous'}{sel.submitterContact ? ` · ${sel.submitterContact}` : ''} · {fmtDate(sel.createdAt)}</p>
                {sel.type === 'damage' && (sel.booking
                  ? <p className="small gr-booking">🔗 Booking: <b>{sel.booking.guestName || 'Guest'}</b> · {sel.booking.place} · {new Date(sel.booking.checkIn).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' })}–{new Date(sel.booking.checkOut).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' })}{sel.booking.ref ? ` · ${sel.booking.ref}` : ''}</p>
                  : (sel.answers && !sel.answers._fromHelper ? <p className="small muted gr-booking">🔗 Not linked to a booking (no stay found in this unit on that date)</p> : null))}
              </div>
              <div className="sub-actions">
                {['new', 'reviewed', 'resolved'].map((s) => (
                  <button key={s} className={`chip ${sel.status === s ? 'on' : ''}`} onClick={() => setStatusOf(sel.id, s)}>{s}</button>
                ))}
                {sel.type === 'clean' && sel.unitId && (
                  <button className="chip" title="Line this report up against the earlier ones for this unit" onClick={() => setHistory(true)}>🕘 Compare past</button>
                )}
                {(sel.photos || []).length > 0 && (
                  <button className={`chip ${photoPick ? 'on' : ''}`} title="Choose photos to download or share"
                    onClick={() => setPhotoPick((s) => (s ? null : new Set()))}>⬇ Photos</button>
                )}
                <button className="del" title="Delete" onClick={() => del(sel.id)}>🗑</button>
              </div>
            </div>

            {photoPick && (() => {
              const total = (sel.photos || []).length;
              const n = photoPick.size;
              return (
                <div className="photo-pick-bar">
                  <span className="muted small">{n ? `${n} of ${total} selected` : 'Tap photos to select them'}</span>
                  <button className="mini" onClick={() => setPhotoPick(new Set((sel.photos || []).map((p) => p.id)))}>Select all ({total})</button>
                  {n > 0 && <button className="mini" onClick={() => setPhotoPick(new Set())}>Clear</button>}
                  <span style={{ flex: 1 }} />
                  {photoBusy && <span className="muted small">{photoBusy}</span>}
                  {canShareFiles() && <button className="secondary" disabled={!n || photoBusy === 'Preparing…'} onClick={sharePhotos}>Share {n || ''}</button>}
                  <button className="save" disabled={!n || photoBusy === 'Preparing…'} onClick={downloadPhotos}>⬇ Download {n || ''}</button>
                  <button className="mini" onClick={() => setPhotoPick(null)}>Done</button>
                </div>
              );
            })()}
            </div>

            <div id="secjump-purchases">
              <GuestReports reports={sel.guestReports} onOpen={(id) => open(id)} onZoom={(id, list) => setZoom({ urls: list.map((p) => photoUrl(p.id)), i: Math.max(0, list.findIndex((p) => p.id === id)) })} />
              <PurchaseSummaryCard sub={sel} onUpdate={(patch) => setSel((x) => (x ? { ...x, ...patch } : x))} />
            </div>

            <ResolutionLink sub={sel} onOpen={open} onChanged={() => { open(sel.id); load(); }} />
            {sel.type === 'repair' && <RepairStatement sub={sel} />}

            {(() => {
              const answers = sel.answers || {};
              const issues = Array.isArray(answers.issues) ? answers.issues : null;
              const known = { date: 'Date', invoice_date_note: '⚠️ Invoice-date explanation (cleaner)' };
              const byField = {};
              (sel.photos || []).forEach((ph) => { const k = ph.fieldId || ''; (byField[k] = byField[k] || []).push(ph); });
              const Gallery = ({ photos }) => (
                <div className="sub-photo-grid">
                  {photos.map((ph) => <Thumb key={ph.id} ph={ph} onOpen={() => { const all = inScreenOrder(sel.photos || []); setZoom({ urls: all.map((p) => photoUrl(p.id) + '?v=2'), i: Math.max(0, all.findIndex((p) => p.id === ph.id)) }); }}
                    picking={!!photoPick} picked={!!photoPick?.has(ph.id)} onPick={togglePhoto} />)}
                </div>
              );
              const groupPhotos = (list) => {
                const g = {};
                list.forEach((ph) => { const k = ph.fieldId || ''; (g[k] = g[k] || []).push(ph); });
                return Object.entries(g).map(([fid, photos]) => (
                  <div className="sub-photos" key={fid || 'photos'}>
                    <div className="ans-label">{fid === 'arrival_photos' ? '📷 On arrival' : fid.startsWith('fu_') ? '📷 Sent for a follow-up question' : fid ? labelFor(fid, labelById) : 'Photos'} ({photos.length})</div>
                    <Gallery photos={photos} />
                  </div>
                ));
              };

              // Damage reports render as issue blocks (each with its own photos).
              if (issues) {
                const used = new Set(issues.map((_, i) => `issue-${i}`));
                const leftover = (sel.photos || []).filter((ph) => !used.has(ph.fieldId || ''));
                return (
                  <>
                    <div className="sub-answers">
                      {Object.entries(answers).filter(([k]) => k !== 'issues').map(([fid, val]) => (
                        <div key={fid} className="ans-row"><div className="ans-label">{known[fid] || labelFor(fid, labelById)}</div><div className="ans-val">{formatAnswer(val)}</div></div>
                      ))}
                    </div>
                    <div className="sub-issues">
                      {issues.map((iss, i) => (
                        <div key={i} className="issue-block">
                          <div className="ans-label">Issue {i + 1}{iss.resolvedAt && <span className="fstatus resolved" style={{ marginLeft: 8 }}>resolved {fmtDate(iss.resolvedAt)}</span>}</div>
                          {iss.resolvedNote && <div className="muted small">{iss.resolvedNote}</div>}
                          <div className="ans-val">{iss.description || ''}</div>
                          {byField[`issue-${i}`] && <Gallery photos={byField[`issue-${i}`]} />}
                        </div>
                      ))}
                    </div>
                    {leftover.length > 0 && groupPhotos(leftover)}
                  </>
                );
              }

              // Repair reports: contractor details up top, then a block per unit
              // (label · description · that unit's photos).
              if (sel.type === 'repair') {
                const repLabels = {
                  rp_invoices_total: 'Invoices & purchases (R)',
                  rp_labour: 'Labour & call-out charge (R)',
                  rp_amount: answers.rp_labour != null ? 'Total amount to be paid (R)' : 'Amount to be paid (R)',
                };
                const topKeys = ['date', 'rp_invoices_total', 'rp_labour', 'rp_amount', 'rp_pay_method', 'rp_pay_phone', 'rp_bank'];
                const topRows = topKeys
                  .filter((k) => answers[k] != null && answers[k] !== '')
                  .map((k) => (
                    <div key={k} className="ans-row"><div className="ans-label">{repLabels[k] || known[k] || labelFor(k, labelById)}</div><div className="ans-val">{k === 'rp_amount' ? <strong>{formatAnswer(answers[k])}</strong> : formatAnswer(answers[k])}</div></div>
                  ));
                const unitsArr = Array.isArray(answers.units) ? answers.units : null;
                const usedPh = new Set();
                const blocks = [];
                if (unitsArr) {
                  unitsArr.forEach((u, i) => {
                    const ph = (sel.photos || []).filter((p) => (p.fieldId || '') === `rp_photos__${i + 1}`);
                    ph.forEach((p) => usedPh.add(p.id));
                    blocks.push(
                      <div key={`u${i}`}>
                        <div className="ans-section-head" id={`secjump-u${i}`}>{u.unitLabel || u.unitId || `Unit ${i + 1}`}</div>
                        {u.desc && <div className="ans-row"><div className="ans-label">Repair</div><div className="ans-val">{u.desc}</div></div>}
                        <div className="sub-photos">
                          <div className="ans-label">Photos{ph.length ? ` (${ph.length})` : ''}</div>
                          {ph.length ? <Gallery photos={ph} /> : <span className="muted small">No photos.</span>}
                        </div>
                      </div>
                    );
                  });
                } else if (answers.rp_desc) {
                  // Legacy single-unit repair (before the multi-unit form).
                  blocks.push(<div key="legacy" className="ans-row"><div className="ans-label">Repair</div><div className="ans-val">{answers.rp_desc}</div></div>);
                }
                // Invoices the contractor photographed, itemised by the AI reader.
                const invs = Array.isArray(answers.rp_invoices) ? answers.rp_invoices : [];
                const invPh = (sel.photos || []).filter((p) => (p.fieldId || '') === 'rp_invoice');
                invPh.forEach((p) => usedPh.add(p.id));
                if (invs.length || invPh.length) {
                  const r = (c) => (c == null ? '—' : 'R' + (Number(c) / 100).toFixed(2));
                  const td = { padding: '5px 6px' }, num = { ...td, textAlign: 'right' };
                  blocks.push(
                    <div key="invoices">
                      <div className="ans-section-head" id="secjump-invoices">🧾 Invoices &amp; purchases</div>
                      {invs.map((iv, ii) => (
                        <div key={ii} style={{ margin: '8px 0 12px' }}>
                          <strong style={{ fontSize: 13 }}>
                            {iv.manual ? `Invoice ${ii + 1} · not readable — total typed by contractor` : `Invoice ${ii + 1}${iv.merchant ? ` · ${iv.merchant}` : ''}`}
                          </strong>
                          {!iv.manual && <div className="muted small">{[iv.invoiceNumber ? `#${iv.invoiceNumber}` : null, iv.purchaseDate, iv.purchaseTime].filter(Boolean).join(' · ')}</div>}
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                            {(iv.items || []).length > 0 && (
                              <thead><tr style={{ textAlign: 'left', color: '#6b7280', fontSize: 12 }}><th style={td}>Item</th><th style={num}>Qty</th><th style={num}>Amount</th></tr></thead>
                            )}
                            <tbody>
                              {(iv.items || []).map((it, i) => (
                                <tr key={i} style={{ borderTop: '1px solid #eef0ee' }}><td style={td}>{it.name}</td><td style={num}>{it.quantity ?? 1}</td><td style={num}>{r(it.lineTotalCents)}</td></tr>
                              ))}
                            </tbody>
                            <tfoot><tr style={{ borderTop: '2px solid #e3e6ea', fontWeight: 700 }}><td style={td} colSpan={2}>Invoice total</td><td style={num}>{r(iv.totalCents)}</td></tr></tfoot>
                          </table>
                        </div>
                      ))}
                      {invPh.length > 0 && <div className="sub-photos"><div className="ans-label">Invoice photos ({invPh.length})</div><Gallery photos={invPh} /></div>}
                    </div>
                  );
                }
                const orphan = (sel.photos || []).filter((p) => !usedPh.has(p.id));
                return (<><div className="sub-answers">{topRows}{blocks}</div>{orphan.length > 0 && groupPhotos(orphan)}</>);
              }

              // Clean reports: render in the form's own order (sections + inline photos),
              // so each room's photos sit with that room's questions.
              const template = (forms && forms.cleanForms || []).find((t) => t.id === sel.templateId);
              const ordered = template && Array.isArray(template.fields) ? template.fields : null;
              if (ordered) {
                const doneAns = new Set(), usedPh = new Set();
                // Group template fields into sections, exactly as the form does.
                const groups = []; let curG = { section: null, fields: [] };
                ordered.forEach((f) => {
                  if (f.type === 'section') { if (curG.section || curG.fields.length) groups.push(curG); curG = { section: f, fields: [] }; }
                  else curG.fields.push(f);
                });
                if (curG.section || curG.fields.length) groups.push(curG);

                // Which instances of a (repeated) section actually have data? Answers
                // and photos for instance N are keyed "<fieldId>__N" (base id = single).
                const instancesFor = (g) => {
                  const suf = new Set();
                  const scan = (key) => g.fields.forEach((f) => {
                    if (key === f.id) suf.add('');
                    else if (key.startsWith(f.id + '__')) suf.add(key.slice(f.id.length));
                  });
                  Object.keys(answers).forEach(scan);
                  (sel.photos || []).forEach((p) => scan(p.fieldId || ''));
                  const arr = [...suf].sort((a, b) => (a === '' ? 0 : +a.slice(2)) - (b === '' ? 0 : +b.slice(2)));
                  return arr.length ? arr : [''];
                };

                const rows = [];
                groups.forEach((g, gi) => {
                  const sec = g.section;
                  const repeat = sec && (sec.repeat === 'bedroom' || sec.repeat === 'bathroom' || sec.repeat === 'ondemand');
                  const insts = sec ? instancesFor(g) : [''];
                  const multi = insts.length > 1;
                  insts.forEach((sfx, idx) => {
                    if (sec) {
                      const head = (repeat && multi) ? `${sec.label} ${idx + 1}` : sec.label;
                      rows.push(<div key={`sec-${gi}-${idx}`} id={`secjump-${gi}-${idx}`} className="ans-section-head">{head}</div>);
                    }
                    g.fields.forEach((f) => {
                      const key = f.id + sfx;
                      if (f.type === 'photos') {
                        const ph = (sel.photos || []).filter((p) => (p.fieldId || '') === key);
                        ph.forEach((p) => usedPh.add(p.id));
                        rows.push(
                          <div key={key} className="sub-photos">
                            <div className="ans-label">{f.label}{ph.length ? ` (${ph.length})` : ''}</div>
                            {ph.length ? <Gallery photos={ph} /> : <span className="muted small">No photos uploaded.</span>}
                          </div>
                        );
                        return;
                      }
                      if (Object.prototype.hasOwnProperty.call(answers, key)) {
                        doneAns.add(key);
                        const orig = answers._original && answers._original[key];
                        rows.push(<div key={key} className="ans-row"><div className="ans-label">{f.label}</div><div className="ans-val">{formatAnswer(answers[key])}{orig ? <div className="muted small">In the cleaner’s words: {orig}</div> : null}</div></div>);
                      }
                    });
                  });
                });
                // Any answers not covered by the template (e.g. date) go up top.
                // (Keys starting with "_" are bookkeeping: the cleaner's language, the clean, originals.)
                Object.entries(answers).forEach(([k, v]) => { if (!doneAns.has(k) && !k.startsWith('_')) rows.unshift(<div key={'x-' + k} className="ans-row"><div className="ans-label">{known[k] || labelFor(k, labelById)}</div><div className="ans-val">{formatAnswer(v)}</div></div>); });
                const orphan = (sel.photos || []).filter((ph) => !usedPh.has(ph.id));
                if (Array.isArray(answers._followups) && answers._followups.length) rows.push(
                  <div key="x-fu" className="sub-photos"><div className="ans-label">💬 Follow-up questions</div>
                    {answers._followups.map((f, i) => <div key={i} className="ans-row"><div className="ans-label">{f.question}</div><div className="ans-val">{f.answer || '—'}{f.original ? <div className="muted small">In the cleaner’s words: {f.original}</div> : null}</div></div>)}
                  </div>);
                if (answers._arrival && answers._arrival.guests && answers._arrival.guests !== 'no') rows.unshift(<div key="x-guests" className="ans-row"><div className="ans-label">Guests on arrival</div><div className="ans-val">{answers._arrival.guests === 'simon' ? 'Still there: Simon asked to speak to them' : 'Still there, packing to leave'}</div></div>);
                if (answers._arrival) rows.unshift(<div key="x-arrival" className="ans-row"><div className="ans-label">On arrival</div><div className="ans-val">{answers._arrival.arrivedAt ? `Arrived ${new Date(answers._arrival.arrivedAt).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' })}` : ''}{answers._arrival.condition ? `${answers._arrival.arrivedAt ? ' · ' : ''}${answers._arrival.condition}` : ''}</div></div>);
                if (answers._lang) rows.unshift(<div key="x-lang" className="muted small" style={{ margin: '0 0 8px' }}>🌐 Filled in by the cleaner in another language ({answers._lang}); typed answers are shown in English.</div>);
                return (<><div className="sub-answers">{rows}</div>{orphan.length > 0 && groupPhotos(orphan)}</>);
              }

              // Fallback (template unknown): answers, then all photos grouped.
              return (
                <>
                  <div className="sub-answers">
                    {Object.entries(answers).filter(([fid]) => !fid.startsWith('_')).map(([fid, val]) => (
                      <div key={fid} className="ans-row"><div className="ans-label">{known[fid] || labelFor(fid, labelById)}</div><div className="ans-val">{formatAnswer(val)}</div></div>
                    ))}
                  </div>
                  {(sel.photos || []).length > 0 && groupPhotos(sel.photos)}
                </>
              );
            })()}
          </div>
          </div>
        )}
      </main>
    </div>
    {history && sel && (
      <UnitHistory sub={sel} forms={forms} labelById={labelById} onOpen={open} onZoom={setZoom} onClose={() => setHistory(false)} />
    )}
    {zoom && zoom.urls && <PhotoViewer urls={zoom.urls} index={zoom.i} onClose={() => setZoom(null)} />}
    {zoom && !zoom.urls && (
      <div className="img-lightbox" onClick={() => setZoom(null)}>
        <button className="img-lightbox-close" onClick={() => setZoom(null)} aria-label="Close image">×</button>
        <img src={zoom} alt="" onClick={(e) => e.stopPropagation()} />
      </div>
    )}
    </>
  );
}

/* ---------------- Damage summary: unresolved issues grouped by property ---------------- */
function DamageSummary({ properties, onOpen, flash }) {
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState('');

  async function load() {
    const r = await api.listFormSubmissions('?type=damage&limit=300');
    setRows(r.submissions.filter((s) => s.status !== 'resolved'));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  async function resolve(id) {
    setBusy(id);
    try { await api.updateFormSubmission(id, { status: 'resolved' }); flash && flash('Marked resolved.'); await load(); }
    finally { setBusy(''); }
  }

  // Group unresolved reports under their property, preserving the board order.
  const groups = useMemo(() => {
    if (!rows) return [];
    const byProp = new Map();
    rows.forEach((r) => {
      const key = r.propertyId || '__none__';
      if (!byProp.has(key)) byProp.set(key, { id: r.propertyId, name: r.propertyName || 'No property', reports: [] });
      byProp.get(key).reports.push(r);
    });
    const order = new Map(properties.map((p, i) => [p.id, i]));
    return Array.from(byProp.values()).sort((a, b) =>
      (order.has(a.id) ? order.get(a.id) : 999) - (order.has(b.id) ? order.get(b.id) : 999));
  }, [rows, properties]);

  const totalReports = rows ? rows.length : 0;
  const totalIssues = rows ? rows.reduce((n, r) => n + Math.max((r.issues || []).length, 1), 0) : 0;

  return (
    <div className="dmg-summary">
      <div className="dmg-head">
        <h3>Unresolved damage by property</h3>
        <div className="dmg-tools">
          {rows && <span className="muted small">{totalIssues} issue{totalIssues !== 1 ? 's' : ''} across {totalReports} report{totalReports !== 1 ? 's' : ''}</span>}
          <button className="ghost" onClick={load}>↻ Refresh</button>
        </div>
      </div>

      {!rows ? <p className="muted small">Loading…</p> : rows.length === 0 ? (
        <p className="muted small">🎉 No unresolved damage reports. Nothing waiting on a contractor.</p>
      ) : groups.map((g) => (
        <section key={g.id || 'none'} className="dmg-group">
          <div className="dmg-group-head">
            <span className="dmg-prop">{g.name}</span>
            <span className="dmg-count">{g.reports.length} open</span>
          </div>
          {g.reports.map((r) => (
            <div key={r.id} className="dmg-report">
              <div className="dmg-report-main">
                <div className="dmg-report-top">
                  {r.unitName && <span className="dmg-unit">{r.unitName}</span>}
                  <span className={`fstatus ${r.status}`}>{r.status}</span>
                  <span className="muted small">{r.submitterName || '—'} · {fmtDate(r.createdAt)}{r.photoCount ? ` · 📷 ${r.photoCount}` : ''}</span>
                </div>
                {(r.issues && r.issues.length > 0) ? (
                  <ul className="dmg-issues">{r.issues.map((d, i) => <li key={i}>{d}</li>)}</ul>
                ) : <p className="muted small dmg-noissue">No description provided — open the report for details.</p>}
              </div>
              <div className="dmg-report-actions">
                <button className="ghost sm" onClick={() => onOpen(r.id)}>Open</button>
                <button className="sm" disabled={busy === r.id} onClick={() => resolve(r.id)}>{busy === r.id ? '…' : '✓ Resolve'}</button>
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/* ---------------- Unit history: this clean report beside the earlier ones ----------------
   One row per question (rooms repeated as on the form), one column per report,
   oldest → newest, so a changed answer (fob "Yes" → "No") shows when and in which
   clean it happened. */
function UnitHistory({ sub, forms, labelById, onOpen, onZoom, onClose }) {
  const [limit, setLimit] = useState(6);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [find, setFind] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);

  useEffect(() => {
    let live = true;
    setErr('');
    api.getSubmissionHistory(sub.id, limit)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(e.message || 'Could not load the earlier reports.'); });
    return () => { live = false; };
  }, [sub.id, limit]);

  useEffect(() => {
    // Esc closes a zoomed photo first, then this panel.
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.img-lightbox, .photo-viewer')) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const cols = useMemo(() => (data ? [...data.submissions].reverse() : []), [data]); // oldest → newest

  // Rows follow the open report's form; keys only older reports used are added after.
  const rows = useMemo(() => {
    if (!cols.length) return [];
    const template = (forms && forms.cleanForms || []).find((t) => t.id === sub.templateId);
    const fields = template && Array.isArray(template.fields) ? template.fields : [];
    const keysOf = (s) => [...Object.keys(s.answers || {}), ...(s.photos || []).map((p) => p.fieldId || '')];
    const allKeys = new Set(cols.flatMap(keysOf));
    const out = [], covered = new Set();
    const groups = []; let cur = { section: null, fields: [] };
    fields.forEach((f) => {
      if (f.type === 'section') { if (cur.section || cur.fields.length) groups.push(cur); cur = { section: f, fields: [] }; }
      else cur.fields.push(f);
    });
    if (cur.section || cur.fields.length) groups.push(cur);
    groups.forEach((g) => {
      const suf = new Set();
      allKeys.forEach((k) => g.fields.forEach((f) => {
        if (k === f.id) suf.add('');
        else if (k.startsWith(f.id + '__')) suf.add(k.slice(f.id.length));
      }));
      const insts = [...suf].sort((a, b) => (a === '' ? 0 : +a.slice(2)) - (b === '' ? 0 : +b.slice(2)));
      const multi = insts.length > 1;
      insts.forEach((sfx, idx) => {
        const where = g.section ? (multi ? `${g.section.label} ${idx + 1}` : g.section.label) : '';
        g.fields.forEach((f) => {
          const key = f.id + sfx;
          if (!allKeys.has(key)) return;
          covered.add(key);
          out.push({ key, where, label: f.label, photos: f.type === 'photos' });
        });
      });
    });
    const isPlain = (v) => v == null || typeof v !== 'object' || (Array.isArray(v) && v.every((x) => x == null || typeof x !== 'object'));
    allKeys.forEach((k) => {
      if (!k || covered.has(k)) return;
      const photoKey = cols.some((s) => (s.photos || []).some((p) => (p.fieldId || '') === k));
      if (!photoKey && !cols.every((s) => isPlain((s.answers || {})[k]))) return; // skip structured data (invoices etc.)
      out.push({ key: k, where: '', label: labelFor(k, labelById), photos: photoKey });
    });
    return out;
  }, [cols, forms, sub.templateId, labelById]);

  const norm = (v) => (v == null ? '' : formatAnswer(v).trim().toLowerCase());
  const changedAt = (row, i) => {
    if (row.photos || i === 0) return false;
    const a = norm((cols[i - 1].answers || {})[row.key]), b = norm((cols[i].answers || {})[row.key]);
    return a !== '' && b !== '' && a !== b;
  };
  const term = find.trim().toLowerCase();
  const shown = rows.filter((r) =>
    (!term || `${r.where} ${r.label}`.toLowerCase().includes(term)) &&
    (!onlyChanged || cols.some((_, i) => changedAt(r, i))));
  const nChanged = rows.filter((r) => cols.some((_, i) => changedAt(r, i))).length;

  return (
    <div className="uh-overlay" onClick={onClose}>
      <div className="uh-panel" onClick={(e) => e.stopPropagation()}>
        <div className="uh-head">
          <div>
            <h3>🕘 {sub.propertyName || 'Unit'}{sub.unitName ? ' · ' + sub.unitName : ''}: past checkout reports</h3>
            <p className="muted small">Oldest on the left, this report on the right. <span className="uh-chg-key">Yellow</span> = the answer changed since the clean before.</p>
          </div>
          <button className="uh-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="uh-tools">
          <input placeholder="Find a question, e.g. fob, remote, towels" value={find} onChange={(e) => setFind(e.target.value)} />
          <label className="uh-toggle"><input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> Only what changed ({nChanged})</label>
          {data && data.more && <button className="mini secondary" onClick={() => setLimit((n) => n + 6)}>⟵ Load older reports</button>}
        </div>
        {err ? <p className="small" style={{ color: '#a11' }}>{err}</p> : !data ? <p className="muted small">Loading…</p> : cols.length < 2 ? (
          <p className="muted small">This is the only checkout report for this unit so far, so there's nothing to compare yet.</p>
        ) : (
          <div className="uh-scroll">
            <table className="uh-table">
              <thead>
                <tr>
                  <th className="uh-q">Question</th>
                  {cols.map((s) => (
                    <th key={s.id} className={s.id === sub.id ? 'uh-this' : ''}>
                      <button className="uh-colbtn" title="Open this report" onClick={() => { onOpen(s.id); onClose(); }}>
                        <b>{new Date(s.createdAt).toLocaleDateString()}</b>
                        <span>{new Date(s.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        <span>{s.submitterName || '—'}</span>
                        {s.id === sub.id && <span className="uh-thistag">This report</span>}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 && <tr><td colSpan={cols.length + 1} className="muted small">No questions match.</td></tr>}
                {shown.map((r) => (
                  <tr key={r.key}>
                    <td className="uh-q">{r.where && <span className="uh-where">{r.where}</span>}{r.label}</td>
                    {cols.map((s, i) => {
                      if (r.photos) {
                        const ph = (s.photos || []).filter((p) => (p.fieldId || '') === r.key);
                        return (
                          <td key={s.id} className={s.id === sub.id ? 'uh-this' : ''}>
                            {ph.length ? (
                              <span className="uh-thumbs">
                                {ph.slice(0, 3).map((p) => <img key={p.id} src={photoUrl(p.id) + '?w=200&v=2'} alt="" loading="lazy" onClick={() => onZoom({ urls: ph.map((x) => photoUrl(x.id) + '?v=2'), i: ph.indexOf(p) })} />)}
                                {ph.length > 3 && <span className="muted small">+{ph.length - 3}</span>}
                              </span>
                            ) : <span className="muted">—</span>}
                          </td>
                        );
                      }
                      const v = (s.answers || {})[r.key];
                      const txt = v == null || v === '' ? '' : formatAnswer(v);
                      return (
                        <td key={s.id} className={`${s.id === sub.id ? 'uh-this' : ''}${changedAt(r, i) ? ' uh-chg' : ''}`}>
                          {txt || <span className="muted">—</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function formatAnswer(v) {
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  if (Array.isArray(v)) return v.join(', ');
  return String(v ?? '');
}

// AI-read receipt breakdown for a checkout clean's purchases: an itemised table
// with a total, plus a "re-analyse" button for blurry slips — followed by the
// day-settlement (what I still owe the cleaner: purchases − reimbursed + fee).
function PurchaseSummaryCard({ sub, onUpdate }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!sub || sub.type !== 'clean') return null;
  const s = sub.purchaseSummary;
  const status = sub.purchaseStatus;
  const hasPurchase = !!s || (status && status !== 'none');

  const rand = (c) => (c == null ? '—' : 'R' + (Number(c) / 100).toFixed(2));
  async function reanalyze() {
    setBusy(true); setErr('');
    try { const r = await api.analyzePurchase(sub.id); onUpdate({ purchaseSummary: r.purchaseSummary, purchaseStatus: r.purchaseStatus, purchaseError: r.purchaseError }); }
    catch (e) { setErr(e.message || 'Could not analyse the receipt.'); }
    finally { setBusy(false); }
  }

  // Amount the cleaner spent on purchases (printed total, else the summed lines).
  const spentCents = s ? (s.totalCents != null ? s.totalCents
    : (s.items || []).reduce((a, it) => a + (Number(it.lineTotalCents != null ? it.lineTotalCents : it.unitPriceCents) || 0), 0))
    : 0;

  // Normalise to a list of receipts: the multi-invoice shape, or an old single
  // summary wrapped as one receipt so the same renderer handles both.
  const receipts = s
    ? (Array.isArray(s.receipts) && s.receipts.length
        ? s.receipts
        : [{ merchant: s.merchant, purchaseDate: s.purchaseDate, items: s.items || [], totalCents: s.totalCents, totalsMatch: s.totalsMatch, readable: s.readable, summary: s.summary }])
    : [];

  const box = { background: '#fff', border: '1px solid #e3e6ea', borderRadius: 12, padding: '12px 14px', margin: '12px 0' };
  const head = { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 };
  const btn = { marginLeft: 'auto', padding: '6px 12px', border: '1px solid #cdeede', background: '#eafaf0', color: '#14622f', borderRadius: 8, fontWeight: 700, fontSize: 13, cursor: 'pointer' };

  return (
    <div style={box}>
      {hasPurchase ? (
        <>
          <div style={head}>
            <strong>🧾 Purchases</strong>
            {receipts.length > 1 && <span className="muted small">{receipts.length} receipts</span>}
            <button style={btn} disabled={busy} onClick={reanalyze}>{busy ? 'Reading…' : (s ? '↻ Re-analyse' : 'Analyse receipt')}</button>
          </div>

          {status === 'pending' && !s && <p className="muted small">Reading the till slips…</p>}
          {status === 'failed' && !s && (
            <div style={{ background: '#fff4e5', border: '1px solid #f3c58b', borderRadius: 8, padding: '8px 10px', margin: '6px 0', fontSize: 13 }}>
              <strong>Receipt not read — expenses are missing for this clean.</strong>
              {sub.purchaseError && <div style={{ marginTop: 4, fontFamily: 'monospace', fontSize: 12, wordBreak: 'break-word' }}>{sub.purchaseError}</div>}
              <div className="muted" style={{ marginTop: 4 }}>It retries automatically every hour, or press “Analyse receipt”. A key or credit error has to be fixed on the Anthropic account / in Render first.</div>
            </div>
          )}
          {status === 'no_key' && !s && <p className="muted small">AI receipt reading is off — set <code>ANTHROPIC_API_KEY</code> in the server environment to switch it on.</p>}
          {err && <p className="muted small" style={{ color: '#a11' }}>{err}</p>}

          {s && (
            <>
              {receipts.map((r, ri) => (
                <div key={ri} style={{ margin: '10px 0', padding: receipts.length > 1 ? '2px 0 8px' : 0, borderTop: ri > 0 ? '1px dashed #e3e6ea' : 'none' }}>
                  {(() => {
                    const meta = [
                      r.invoiceNumber ? `Invoice #${r.invoiceNumber}` : null,
                      r.purchaseDate,
                      r.purchaseTime,
                    ].filter(Boolean).join(' · ');
                    const title = (receipts.length > 1 ? `Receipt ${ri + 1} of ${receipts.length}` : 'Receipt')
                      + (r.merchant ? ` · ${r.merchant}` : '');
                    return (
                      <div style={{ margin: '6px 0 2px' }}>
                        <strong style={{ fontSize: 13 }}>{title}</strong>
                        {meta && <div className="muted small" style={{ marginTop: 1 }}>{meta}</div>}
                      </div>
                    );
                  })()}
                  {r.summary && <p className="muted small" style={{ marginTop: 2 }}>{r.summary}</p>}
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                    <thead>
                      <tr style={{ textAlign: 'left', color: '#6b7280', fontSize: 12 }}>
                        <th style={{ padding: '4px 6px' }}>Item</th>
                        <th style={{ padding: '4px 6px' }}>Category</th>
                        <th style={{ padding: '4px 6px', textAlign: 'right' }}>Qty</th>
                        <th style={{ padding: '4px 6px', textAlign: 'right' }}>Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(r.items || []).map((it, i) => (
                        <tr key={i} style={{ borderTop: '1px solid #eef0ee' }}>
                          <td style={{ padding: '5px 6px' }}>{it.name}{it.isReplacement ? ' 🔁' : ''}</td>
                          <td style={{ padding: '5px 6px', color: '#6b7280' }}>{it.category || '—'}</td>
                          <td style={{ padding: '5px 6px', textAlign: 'right' }}>{it.quantity ?? 1}</td>
                          <td style={{ padding: '5px 6px', textAlign: 'right' }}>{rand(it.lineTotalCents != null ? it.lineTotalCents : it.unitPriceCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr style={{ borderTop: '2px solid #e3e6ea', fontWeight: 700 }}>
                        <td style={{ padding: '6px' }} colSpan={3}>{receipts.length > 1 ? `Invoice ${ri + 1} total` : 'Total'}</td>
                        <td style={{ padding: '6px', textAlign: 'right' }}>{rand(r.totalCents)}</td>
                      </tr>
                    </tfoot>
                  </table>
                  {r.totalsMatch === false && <p className="small" style={{ color: '#a15c00', margin: '6px 0 0' }}>⚠️ The printed total didn’t match the line items — worth an eyeball.</p>}
                  {r.readable === false && <p className="small" style={{ color: '#a15c00', margin: '4px 0 0' }}>⚠️ This slip was hard to read — double-check the figures.</p>}
                </div>
              ))}
              {receipts.length > 1 && (
                <div style={{ display: 'flex', borderTop: '2px solid #cbd5cf', paddingTop: 6, fontWeight: 800, fontSize: 15 }}>
                  <span style={{ flex: 1 }}>Total across {receipts.length} receipts</span>
                  <span>{rand(s.totalCents)}</span>
                </div>
              )}
              {s.duplicatesDropped > 0 && <p className="small" style={{ color: '#a15c00', margin: '6px 0 0' }}>ℹ️ {s.duplicatesDropped} duplicate invoice{s.duplicatesDropped > 1 ? 's' : ''} ignored (same invoice number) — not counted twice.</p>}
              <p className="muted small" style={{ margin: '6px 0 0' }}>🔁 = a durable item that gets replaced (tracked for “last replaced” history).</p>
            </>
          )}
        </>
      ) : (
        <div style={head}><strong>💰 Cleaner day-settlement</strong></div>
      )}

      <DaySettlement key={sub.id} sub={sub} spentCents={spentCents} onUpdate={onUpdate} />
    </div>
  );
}

// What I still owe the cleaner for this clean: purchases − what I've reimbursed +
// the day's fee (pre-filled from the property's per-clean rate, editable per clean).
function DaySettlement({ sub, spentCents, onUpdate }) {
  const centsToStr = (c) => (c == null ? '' : (Number(c) / 100).toFixed(2));
  const toCents = (str) => { const t = (str || '').trim(); if (t === '') return null; const n = Math.round(parseFloat(t) * 100); return Number.isFinite(n) ? Math.max(0, n) : null; };
  const feeDefault = sub.cleanerFeeCents != null ? sub.cleanerFeeCents : sub.propertyCleanRateCents;

  // Reimbursements are a list of part-payments made across the day. Seed from the
  // list, falling back to the single legacy value for older submissions.
  const seed = () => {
    if (Array.isArray(sub.reimbursements) && sub.reimbursements.length) {
      return sub.reimbursements.map((r) => ({ amount: centsToStr(r.amountCents), note: r.note || '', at: r.at || null }));
    }
    if (sub.reimbursedCents != null) return [{ amount: centsToStr(sub.reimbursedCents), note: '', at: null }];
    return [{ amount: '', note: '', at: null }]; // always show one amount box
  };
  const [lines, setLines] = useState(seed);
  const [fee, setFee] = useState(centsToStr(feeDefault));
  const [saving, setSaving] = useState('');

  const reimbursedCents = lines.reduce((a, l) => a + (toCents(l.amount) || 0), 0);
  const feeCents = toCents(fee) || 0;
  // Net: spent − total reimbursed + the day's fee. Over-reimbursing reduces the fee
  // owed (not clamped); a negative result means the cleaner owes YOU.
  const owedCents = (spentCents || 0) - reimbursedCents + feeCents;

  async function flash(fn) {
    setSaving('…');
    try { await fn(); setSaving('✓'); setTimeout(() => setSaving(''), 900); } catch (e) { setSaving('!'); }
  }
  function saveLines(next) {
    const payload = next
      .map((l) => ({ amountCents: toCents(l.amount), note: (l.note || '').trim() || null, at: l.at || new Date().toISOString() }))
      .filter((l) => l.amountCents != null && l.amountCents > 0);
    return flash(async () => {
      await api.updateFormSubmission(sub.id, { reimbursements: payload });
      onUpdate && onUpdate({ reimbursements: payload, reimbursedCents: payload.reduce((a, r) => a + r.amountCents, 0) });
    });
  }
  function saveFee() { return flash(async () => { await api.updateFormSubmission(sub.id, { cleanerFeeCents: toCents(fee) }); onUpdate && onUpdate({ cleanerFeeCents: toCents(fee) }); }); }

  const updateLine = (i, patch) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const addLine = () => setLines((ls) => [...ls, { amount: '', note: '', at: null, fresh: true }]);
  const removeLine = (i) => { const next = lines.filter((_, j) => j !== i); setLines(next); saveLines(next); };

  const rowS = { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0' };
  const lbl = { flex: 1, color: '#374151' };
  const rand = (c) => 'R' + (Number(c) / 100).toFixed(2);

  return (
    <div style={{ marginTop: 12, borderTop: '1px solid #eef0ee', paddingTop: 8 }}>
      <div style={{ ...rowS, color: '#6b7280', fontSize: 13 }}>
        <span style={lbl}>Spent on purchases</span>
        <span>{rand(spentCents || 0)}</span>
      </div>

      {/* One amount box per reimbursement; the + beside the last box opens another. */}
      {lines.map((l, i) => {
        const last = i === lines.length - 1;
        const iconBtn = { width: 26, height: 26, flex: '0 0 26px', borderRadius: 6, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 0, fontWeight: 700 };
        return (
          <div key={i} style={rowS}>
            <span style={lbl}>{i === 0 ? 'Reimbursed to cleaner' : `Reimbursement ${i + 1}`}</span>
            <span className="muted">R</span>
            <input style={{ width: 90, textAlign: 'right' }} inputMode="decimal" placeholder="0.00" autoFocus={!!l.fresh}
              value={l.amount} onChange={(e) => updateLine(i, { amount: e.target.value })}
              onBlur={() => saveLines(lines)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
            {last ? (
              <button type="button" title="Add another reimbursement" onClick={addLine}
                style={{ ...iconBtn, border: '1px solid #bcd3c2', background: '#f6faf7', color: '#1a7a3a' }}>+</button>
            ) : <span style={{ width: 26, flex: '0 0 26px' }} />}
            {lines.length > 1 ? (
              <button type="button" title="Remove this reimbursement" onClick={() => removeLine(i)}
                style={{ ...iconBtn, border: 'none', background: 'transparent', color: '#b91c1c' }}>×</button>
            ) : null}
          </div>
        );
      })}
      {lines.length > 1 && (
        <div style={{ ...rowS, color: '#6b7280', fontSize: 13 }}>
          <span style={lbl}>Total reimbursed</span>
          <span>{rand(reimbursedCents)}</span>
        </div>
      )}

      <div style={rowS}>
        <span style={lbl}>Daily fee</span>
        <span className="muted">R</span>
        <input style={{ width: 90, textAlign: 'right' }} inputMode="decimal" placeholder="0.00"
          value={fee} onChange={(e) => setFee(e.target.value)}
          onBlur={saveFee}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      </div>
      <div style={{ ...rowS, borderTop: '2px solid #e3e6ea', marginTop: 4, fontWeight: 700, fontSize: 15 }}>
        <span style={{ flex: 1 }}>{owedCents < 0 ? 'Cleaner owes you' : 'You owe the cleaner'}</span>
        <span>{rand(Math.abs(owedCents))}</span>
        {saving && <span className="muted small" style={{ marginLeft: 6 }}>{saving}</span>}
      </div>
      {sub.cleanerFeeCents == null && sub.propertyCleanRateCents == null && (
        <p className="muted small" style={{ margin: '4px 0 0' }}>Tip: set this property’s per-clean rate under Menu › Team to pre-fill the daily fee.</p>
      )}
    </div>
  );
}

// On a repair report: put it on a guest's statement of account (deposit less
// repairs). Lists the recent stays in the repaired unit(s) to choose from.
function RepairStatement({ sub }) {
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [err, setErr] = useState('');
  const show = () => { setErr(''); fetchList(); };
  const fetchList = () => api.statementBookingsForRepair(sub.id).then((r) => setList(r.bookings || [])).catch((e) => setErr(e.message || 'Could not load stays.'));
  const day = (s) => new Date(`${s}T12:00:00`).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });
  const label = { draft: 'draft', sent: 'sent', queried: 'query', agreed: 'agreed' };
  return (
    <div className="st-from-repair">
      {list == null
        ? <button type="button" className="mini" onClick={show}>📄 Statement of account for a guest</button>
        : (
          <div>
            <div className="small"><b>Whose deposit does this repair come off?</b></div>
            {list.length === 0 && <div className="muted small">No stays in this unit around the repair date.</div>}
            {list.map((b) => (
              <button key={b.id} type="button" className="st-pickbk" onClick={() => setOpenId(b.id)}>
                <b>{b.guestName || 'Guest'}</b> <span className="muted small">{b.place} · {day(b.checkIn)} → {day(b.checkOut)}{b.statement ? ` · statement ${label[b.statement]}` : ''}</span>
              </button>
            ))}
          </div>
        )}
      {err && <div className="msg err">{err}</div>}
      {openId && <StatementModal bookingId={openId} onClose={() => { setOpenId(null); fetchList(); }} />}
    </div>
  );
}

// Damage↔repair tie-up. On a damage report: shows the repair that resolved it.
// On a repair report: lets the host link it to a reported issue (which then marks
// that damage report resolved).
function ResolutionLink({ sub, onOpen, onChanged }) {
  const [cands, setCands] = useState(null);
  const [busy, setBusy] = useState(false);
  const isRepair = sub.type === 'repair';
  const isDamage = sub.type === 'damage';
  useEffect(() => {
    if (!isRepair) return;
    let live = true;
    api.listFormSubmissions('?type=damage&limit=200').then((r) => { if (live) setCands(r.submissions || []); }).catch(() => { if (live) setCands([]); });
    return () => { live = false; };
  }, [isRepair, sub.id]);
  if (!isRepair && !isDamage) return null;

  const money = (c) => (c == null ? '' : 'R' + (Number(c) / 100).toFixed(2));
  const box = { background: '#fff', border: '1px solid #e3e6ea', borderRadius: 12, padding: '12px 14px', margin: '12px 0' };
  const link = { background: 'none', border: 0, color: '#14622f', fontWeight: 700, cursor: 'pointer', padding: 0, textDecoration: 'underline' };

  if (isDamage) {
    const rb = sub.resolvedBy;
    return (
      <div style={box}>
        <strong>🔧 Resolution</strong>
        {rb ? (
          <div className="small" style={{ marginTop: 4 }}>
            ✅ Resolved by a repair on {fmtDate(rb.date)}{rb.submitterName ? ` · ${rb.submitterName}` : ''}{rb.amountCents != null ? ` · ${money(rb.amountCents)}` : ''}{' '}
            <button style={link} onClick={() => onOpen(rb.id)}>View repair →</button>
          </div>
        ) : <div className="muted small" style={{ marginTop: 4 }}>Not yet resolved — link a repair report from the repair’s page.</div>}
      </div>
    );
  }

  const options = (cands || []).filter((c) => c.status !== 'resolved' || c.id === sub.resolvesSubmissionId);
  async function pick(id) {
    setBusy(true);
    try { await api.updateFormSubmission(sub.id, { resolvesSubmissionId: id || null }); onChanged && onChanged(); }
    catch (e) { setBusy(false); }
  }
  return (
    <div style={box}>
      <strong>🔧 Resolves a reported issue</strong>
      {sub.resolvesInfo && (
        <div className="small" style={{ margin: '4px 0' }}>
          Linked to: {sub.resolvesInfo.where || 'a report'} · {fmtDate(sub.resolvesInfo.date)} — {sub.resolvesInfo.summary}{' '}
          <button style={link} onClick={() => onOpen(sub.resolvesInfo.id)}>View →</button>
        </div>
      )}
      <select disabled={busy} value={sub.resolvesSubmissionId || ''} onChange={(e) => pick(e.target.value)} style={{ marginTop: 6, width: '100%' }}>
        <option value="">— Not linked / general repair —</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {(c.propertyName || '?')}{c.unitName ? ` · ${c.unitName}` : ''} · {fmtDate(c.createdAt)} — {(c.issues && c.issues[0]) || '(no description)'}
          </option>
        ))}
      </select>
      <p className="muted small" style={{ margin: '4px 0 0' }}>Linking marks that damage report as resolved.</p>
    </div>
  );
}

// Field labels for answers/photos, resolving repeated per-room ids ("id__2").
function labelFor(fid, labelById = {}) {
  const parts = String(fid).split('__');
  const base = parts[0], idx = parts[1];
  const lbl = labelById[fid] || labelById[base] || base;
  return idx ? `${lbl} · #${idx}` : lbl;
}

/* ---------------- Design: the form builder ---------------- */
function Design({ forms, properties, onReload, flash }) {
  const [creating, setCreating] = useState(false);
  if (!forms) return <p className="muted small">Loading…</p>;
  async function addClean() {
    setCreating(true);
    try { await api.createCleanForm({ name: 'New clean form', unitIds: [], title: 'Checkout clean report', fields: [] }); onReload(); }
    finally { setCreating(false); }
  }
  return (
    <div className="design-wrap">
      <FormBuilder kind="damage" initial={forms.damage} properties={properties} onReload={onReload} flash={flash} />
      {forms.repair && <FormBuilder kind="repair" initial={forms.repair} properties={properties} onReload={onReload} flash={flash} />}
      <div className="clean-forms-head">Checkout clean forms <span className="muted small">— the cleaner gets the one matching the unit they pick</span></div>
      {(forms.cleanForms || []).map((t) => (
        <FormBuilder key={t.id} kind="clean" initial={t} properties={properties} onReload={onReload} flash={flash} />
      ))}
      <button className="wide secondary" disabled={creating} onClick={addClean}>＋ Add another clean form</button>
    </div>
  );
}

function FormBuilder({ kind, initial, properties, onReload, flash }) {
  const [name, setName] = useState(initial.name || '');
  const [title, setTitle] = useState(initial.title || '');
  const [description, setDescription] = useState(initial.description || '');
  const [fields, setFields] = useState(initial.fields || []);
  const [unitIds, setUnitIds] = useState(Array.isArray(initial.unitIds) ? initial.unitIds : []);
  const [busy, setBusy] = useState(false);
  const isClean = kind === 'clean';
  const isRepair = kind === 'repair';

  const setField = (i, patch) => setFields((fs) => fs.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const move = (i, d) => setFields((fs) => { const j = i + d; if (j < 0 || j >= fs.length) return fs; const c = [...fs]; [c[i], c[j]] = [c[j], c[i]]; return c; });
  const remove = (i) => setFields((fs) => fs.filter((_, j) => j !== i));
  const add = () => setFields((fs) => [...fs, { id: genId(), label: '', type: 'text', required: false }]);
  const toggleUnit = (id) => setUnitIds((u) => (u.includes(id) ? u.filter((x) => x !== id) : [...u, id]));

  async function save() {
    setBusy(true);
    try {
      if (isRepair) await api.saveRepairForm({ title, description, fields });
      else if (!isClean) await api.saveDamageForm({ title, description, fields });
      else if (initial.id) await api.updateCleanForm(initial.id, { name, unitIds, title, description, fields });
      else await api.createCleanForm({ name, unitIds, title, description, fields });
      flash('Saved.'); onReload();
    } catch (e) { flash(e.message); } finally { setBusy(false); }
  }
  async function del() {
    if (!window.confirm(`Delete the "${name}" clean form?`)) return;
    try { await api.deleteCleanForm(initial.id); onReload(); } catch (e) { flash(e.message); }
  }

  return (
    <section className="builder-card">
      <div className="builder-head">
        <span className={`ftag ${kind}`}>{isClean ? '🧹 Checkout clean' : isRepair ? '🛠 Repair (contractors)' : '⚠️ Damage / issue (guests)'}</span>
        <span className="bh-actions">
          {isClean && initial.id && <button className="del" title="Delete this form" onClick={del}>🗑</button>}
          <button className="ghost save" disabled={busy} onClick={save}>{busy ? 'Saving…' : '💾 Save'}</button>
        </span>
      </div>

      {isClean && <label className="bl">Form name <span className="muted small">(for you)</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Rosebank" /></label>}
      <label className="bl">Title shown to the person<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="bl">Intro text<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} /></label>

      {isClean && (
        <div className="assign-units">
          <div className="bl" style={{ margin: '8px 0 4px' }}>Applies to these units</div>
          <div className="unit-checks">
            {properties.map((p) => p.units.length > 0 && (
              <div key={p.id} className="uc-prop">
                <div className="uc-prop-name">{p.name}</div>
                {p.units.map((u) => (
                  <label key={u.id} className="uc"><input type="checkbox" checked={unitIds.includes(u.id)} onChange={() => toggleUnit(u.id)} /> {u.name}</label>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="builder-fields">
        {fields.length === 0 && <p className="muted small">No questions yet — add one below.</p>}
        {fields.map((f, i) => (
          <div key={f.id} className="bfield">
            <div className="bfield-row">
              <input className="bfield-label" placeholder="Question label" value={f.label} onChange={(e) => setField(i, { label: e.target.value })} />
              <select value={f.type} onChange={(e) => setField(i, { type: e.target.value })}>
                {FIELD_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              <label className="req"><input type="checkbox" checked={!!f.required} onChange={(e) => setField(i, { required: e.target.checked })} /> Req</label>
              <span className="bfield-move">
                <button className="del" title="Up" disabled={i === 0} onClick={() => move(i, -1)}>▲</button>
                <button className="del" title="Down" disabled={i === fields.length - 1} onClick={() => move(i, 1)}>▼</button>
                <button className="del" title="Remove" onClick={() => remove(i)}>×</button>
              </span>
            </div>
            {f.type === 'select' && (
              <input className="bfield-opts" placeholder="Choices, comma-separated (e.g. EFT, eWallet)"
                value={(f.options || []).join(', ')}
                onChange={(e) => setField(i, { options: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
            )}
            {isClean && (
              <label className="bfield-repeat">Ask
                <select value={f.repeat || ''} onChange={(e) => setField(i, { repeat: e.target.value || undefined })}>
                  <option value="">once</option>
                  <option value="bedroom">per bedroom</option>
                  <option value="bathroom">per bathroom</option>
                  <option value="ondemand">let cleaner add several</option>
                </select>
              </label>
            )}
          </div>
        ))}
        <button className="mini" onClick={add}>+ Add question</button>
      </div>
    </section>
  );
}
