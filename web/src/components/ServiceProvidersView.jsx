import { useEffect, useState } from 'react';
import { api } from '../api.js';

// Directory of service providers: cleaners, electricians, plumbers, handymen…
// Cleaners here feed the checkout-cleaner dropdowns. Units are the properties'
// units this provider works in.
const ROLES = ['Cleaner', 'Electrician', 'Plumber', 'Handyman', 'Appliance repair', 'Locksmith', 'Pest control', 'Gardener', 'Pool service', 'Security', 'Other'];

export default function ServiceProvidersView({ onClose, properties = [], onChanged }) {
  const [rows, setRows] = useState(null);
  const [msg, setMsg] = useState('');
  const [nw, setNw] = useState({ name: '', role: 'Cleaner', phone: '' });
  const flash = (t) => { setMsg(t); setTimeout(() => setMsg(''), 1500); };

  async function load() { try { const r = await api.listProviders(); setRows(r.providers); } catch (e) { setMsg(e.message); } }
  useEffect(() => { load(); }, []);

  const editLocal = (id, patch) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  async function addProvider() {
    if (!nw.name.trim()) { setMsg('Enter a name.'); return; }
    try { await api.createProvider({ ...nw, name: nw.name.trim() }); setNw({ name: '', role: nw.role, phone: '' }); await load(); onChanged && onChanged(); flash('Added.'); }
    catch (e) { setMsg(e.message); }
  }
  async function saveRow(r) {
    try { await api.updateProvider(r.id, { name: r.name, role: r.role, phone: r.phone, notes: r.notes, propertyIds: r.propertyIds }); onChanged && onChanged(); flash('Saved.'); }
    catch (e) { setMsg(e.message); }
  }
  async function removeRow(r) {
    if (!window.confirm(`Remove ${r.name}?`)) return;
    try { await api.deleteProvider(r.id); await load(); onChanged && onChanged(); }
    catch (e) { setMsg(e.message); }
  }
  function toggleProperty(r, pid) {
    const has = (r.propertyIds || []).includes(pid);
    const propertyIds = has ? r.propertyIds.filter((x) => x !== pid) : [...(r.propertyIds || []), pid];
    editLocal(r.id, { propertyIds });
    api.updateProvider(r.id, { name: r.name, role: r.role, phone: r.phone, notes: r.notes, propertyIds }).then(() => onChanged && onChanged()).catch((e) => setMsg(e.message));
  }

  return (
    <div className="invoices-view">
      <header className="topbar">
        <span className="host">Team</span>
        <div className="spacer" />
        {msg && <span className="small" style={{ marginRight: 8 }}>{msg}</span>}
      </header>

      <div className="sp-wrap">
        <p className="muted small">Your cleaners, electricians, plumbers, handymen and other providers. <b>Cleaner</b> names appear in the checkout-cleaner dropdowns.</p>

        <RepairJobs />

        <CleanRatesPanel properties={properties} onChanged={onChanged} />

        <div className="sp-add">
          <input placeholder="Name" value={nw.name} onChange={(e) => setNw({ ...nw, name: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') addProvider(); }} />
          <select value={nw.role} onChange={(e) => setNw({ ...nw, role: e.target.value })}>{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
          <input placeholder="Contact number" value={nw.phone} onChange={(e) => setNw({ ...nw, phone: e.target.value })} />
          <button onClick={addProvider}>➕ Add</button>
        </div>

        {!rows ? <p className="muted small">Loading…</p> : rows.length === 0 ? (
          <p className="muted small">No providers yet — add your first one above.</p>
        ) : rows.map((r) => (
          <section key={r.id} className="sp-card">
            <div className="sp-top">
              <input className="sp-name" value={r.name} onChange={(e) => editLocal(r.id, { name: e.target.value })} onBlur={() => saveRow(r)} />
              <select className="sp-role" value={ROLES.includes(r.role) ? r.role : 'Other'} onChange={(e) => { editLocal(r.id, { role: e.target.value }); setTimeout(() => saveRow({ ...r, role: e.target.value }), 0); }}>
                {ROLES.map((x) => <option key={x}>{x}</option>)}
              </select>
              <input className="sp-phone" placeholder="Contact number" value={r.phone || ''} onChange={(e) => editLocal(r.id, { phone: e.target.value })} onBlur={() => saveRow(r)} />
              <button type="button" className={`sp-goto${r.goTo ? ' on' : ''}`} title={r.goTo ? `Your go-to ${r.role.toLowerCase()}: Clement suggests them first for repairs` : `Make them your go-to ${r.role.toLowerCase()}`}
                onClick={() => api.toggleGoTo(r.id).then(load).catch((e) => setMsg(e.message))}>{r.goTo ? '⭐ Go-to' : '☆ Go-to'}</button>
              <button className="del" title="Remove" onClick={() => removeRow(r)}>🗑</button>
            </div>
            <input className="sp-notes" placeholder="Notes (rates, availability, speciality…)" value={r.notes || ''} onChange={(e) => editLocal(r.id, { notes: e.target.value })} onBlur={() => saveRow(r)} />
            {r.role === 'Cleaner' && (
              <div className="small sp-lang">
                {r.language
                  ? <>🌐 Language: <b>{r.languageName || r.language}</b> <span className="muted">✓ confirmed by {r.name.split(' ')[0]}{r.languageConfirmedAt ? ` on ${new Date(r.languageConfirmedAt).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</span></>
                  : <span className="muted">🌐 Language not confirmed yet: the cleaning helper asks on their next clean.</span>}
              </div>
            )}
            {properties.length > 0 && (
              <div className="sp-units">
                <span className="sp-units-label">Works at:</span>
                {properties.map((p) => (
                  <button key={p.id} type="button" className={`sp-unit ${(r.propertyIds || []).includes(p.id) ? 'on' : ''}`} onClick={() => toggleProperty(r, p.id)}>{p.name}</button>
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

// Repairs Clement found in reports: who it suggested, and where each one is at.
// "Review" opens the job's page (the same link as in the email and WhatsApp).
const STATUS = { suggested: ['Waiting for you', 'wait'], needs_contact: ['Needs a contact', 'wait'], sent: ['Sent', 'sent'], scheduled: ['Booked', 'sent'], done: ['Done', 'done'], declined: ['Not sending', 'off'] };
function RepairJobs() {
  const [jobs, setJobs] = useState(null);
  useEffect(() => { api.listRepairJobs().then((r) => setJobs(r.jobs || [])).catch(() => setJobs([])); }, []);
  if (!jobs || !jobs.length) return null;
  const day = (d) => new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });
  return (
    <section className="sp-repairs">
      <h3>🛠️ Repairs Clement found</h3>
      {jobs.map((j) => {
        const [label, cls] = STATUS[j.status] || [j.status, 'off'];
        return (
          <a key={j.id} className="sp-repair" href={j.link} target="_blank" rel="noopener noreferrer">
            <span className="sp-repair-main">
              <b>{j.urgent ? '⚠️ ' : ''}{j.issue}</b>
              <span className="muted small">{j.where}{j.where ? ' · ' : ''}{j.trade}{j.providerName ? ` · ${j.providerName}` : ''}{j.status === 'scheduled' && j.scheduledFor ? ` · ${day(j.scheduledFor)}` : ''} · found {day(j.createdAt)}</span>
            </span>
            <span className={`sp-repair-st ${cls}`}>{label}</span>
          </a>
        );
      })}
    </section>
  );
}

// What a cleaner is paid per checkout clean, set per property (the day's fee).
// This pre-fills the "Daily fee" on each clean submission's day-settlement.
function CleanRatesPanel({ properties = [], onChanged }) {
  const centsToStr = (c) => (c == null ? '' : (Number(c) / 100).toFixed(2));
  const [rates, setRates] = useState(() => {
    const m = {}; properties.forEach((p) => { m[p.id] = centsToStr(p.cleanRateCents); }); return m;
  });
  const [msg, setMsg] = useState('');

  async function save(p) {
    const raw = (rates[p.id] || '').trim();
    const cents = raw === '' ? null : Math.max(0, Math.round(parseFloat(raw) * 100));
    if (raw !== '' && !Number.isFinite(cents)) { setMsg('Enter a number.'); return; }
    try {
      await api.setCleanRate(p.id, cents);
      setRates((r) => ({ ...r, [p.id]: centsToStr(cents) }));
      setMsg(`Saved ${p.name}.`); setTimeout(() => setMsg(''), 1200);
      onChanged && onChanged();
    } catch (e) { setMsg(e.message); }
  }

  if (!properties.length) return null;
  return (
    <section className="sp-card" style={{ marginBottom: 14 }}>
      <div className="sp-top" style={{ display: 'block' }}>
        <b>💰 What a cleaner earns per clean</b>
        <p className="muted small" style={{ margin: '4px 0 0' }}>
          The day’s fee for a checkout clean at each property. Pre-fills the “Daily fee” on the cleaner’s day-settlement so you can see what you owe.
        </p>
      </div>
      <div className="clean-rates">
        {properties.map((p) => (
          <div key={p.id} className="clean-rate-row" style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '6px 0' }}>
            <span style={{ flex: 1 }}>{p.name}</span>
            <span className="muted">R</span>
            <input
              style={{ width: 90, textAlign: 'right' }} inputMode="decimal" placeholder="0.00"
              value={rates[p.id] ?? ''}
              onChange={(e) => setRates((r) => ({ ...r, [p.id]: e.target.value }))}
              onBlur={() => save(p)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
          </div>
        ))}
      </div>
      {msg && <span className="small muted">{msg}</span>}
    </section>
  );
}
