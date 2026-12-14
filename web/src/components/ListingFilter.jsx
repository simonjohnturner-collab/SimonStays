import { useEffect, useRef, useState } from 'react';

// Calendar listing filter (like Airbnb's): a search box for property / unit names,
// and a Filters panel for rooms, guests and the features a listing has. Search
// applies as you type; the panel's changes apply when you press Apply.

export const EMPTY_FILTER = { q: '', bedrooms: 0, bathrooms: 0, guests: 0, features: [] };

const yes = (v) => !!(v && String(v).trim() && !/^\s*(no|none|n\/a|-)\b/i.test(String(v)));
export const FEATURES = [
  ['backupPower', 'Backup power', (u, p) => yes(u.backupPower || p.backupPower)],
  ['backupWater', 'Backup water', (u, p) => yes(u.backupWater || p.backupWater)],
  ['parking', 'Parking', (u, p) => (u.parkingBays != null ? u.parkingBays : p.parkingBays) > 0],
  ['lift', 'Lift', (u, p) => /lift/i.test(u.access || p.access || '')],
  ['ground', 'Ground floor', (u, p) => /ground/i.test(u.access || p.access || '')],
  ['smartLock', 'Smart lock', (u) => /smart/i.test(u.accessMethod || '') || !!u.lockDeviceId],
  ['wifi', 'Wi-Fi', (u) => !!(u.wifiName && u.wifiName.trim())],
  ['guard', 'Security guard on WhatsApp', (u, p) => !!(p.securityPhone && p.securityPhone.trim())],
];

export function filterActive(f) {
  return !!(f && ((f.q || '').trim() || f.bedrooms || f.bathrooms || f.guests || (f.features || []).length));
}
export function panelCount(f) {
  return (f.bedrooms ? 1 : 0) + (f.bathrooms ? 1 : 0) + (f.guests ? 1 : 0) + (f.features || []).length;
}

// Does a unit (in property p) pass the filter?
export function unitMatches(u, p, f) {
  if (!f) return true;
  const q = (f.q || '').trim().toLowerCase();
  if (q) {
    const hay = [p.name, u.name, p.address, p.areaName, `${p.name} ${u.name}`].filter(Boolean).join(' · ').toLowerCase();
    if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  if (f.bedrooms && !((u.bedrooms || 0) >= f.bedrooms)) return false;
  if (f.bathrooms && !((u.bathrooms || 0) >= f.bathrooms)) return false;
  if (f.guests && !((u.capacity || 0) >= f.guests)) return false;
  for (const key of f.features || []) {
    const def = FEATURES.find((x) => x[0] === key);
    if (def && !def[2](u, p)) return false;
  }
  return true;
}

// Properties with only their matching units (properties with none left out).
export function applyFilter(properties, f) {
  if (!filterActive(f)) return properties;
  return properties.map((p) => ({ ...p, units: p.units.filter((u) => unitMatches(u, p, f)) })).filter((p) => p.units.length);
}

function Stepper({ label, value, onChange }) {
  return (
    <div className="lf-step">
      <span>{label}</span>
      <div className="lf-step-ctl">
        <button type="button" className="lf-round" disabled={value <= 0} onClick={() => onChange(Math.max(0, value - 1))} aria-label={`Fewer ${label.toLowerCase()}`}>−</button>
        <span className="lf-val">{value ? `${value}+` : 'Any'}</span>
        <button type="button" className="lf-round" disabled={value >= 20} onClick={() => onChange(value + 1)} aria-label={`More ${label.toLowerCase()}`}>+</button>
      </div>
    </div>
  );
}

export default function ListingFilter({ value, onChange, shown, total }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const box = useRef(null);
  useEffect(() => { if (open) setDraft(value); /* eslint-disable-next-line */ }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const n = panelCount(value);
  const toggleFeature = (k) => setDraft((d) => ({ ...d, features: d.features.includes(k) ? d.features.filter((x) => x !== k) : [...d.features, k] }));

  return (
    <div className="lf" ref={box}>
      <div className="lf-search">
        <svg className="lf-ico" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="2" /><path d="M20 20l-4-4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        <input value={value.q} onChange={(e) => onChange({ ...value, q: e.target.value })} placeholder="Search listings…" aria-label="Search listings" />
        {value.q && <button type="button" className="lf-clear-q" onClick={() => onChange({ ...value, q: '' })} aria-label="Clear search">×</button>}
        <button type="button" className={`lf-btn${n ? ' on' : ''}`} onClick={() => setOpen((o) => !o)} aria-label="Filters" title="Filters">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M6 4v16M12 4v16M18 4v16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /><circle cx="6" cy="9" r="2.2" fill="#fff" stroke="currentColor" strokeWidth="1.8" /><circle cx="12" cy="15" r="2.2" fill="#fff" stroke="currentColor" strokeWidth="1.8" /><circle cx="18" cy="8" r="2.2" fill="#fff" stroke="currentColor" strokeWidth="1.8" /></svg>
          {n > 0 && <b className="lf-badge">{n}</b>}
        </button>
      </div>
      {filterActive(value) && <span className="lf-count muted small">{shown} of {total} listings</span>}
      {open && (
        <div className="lf-panel" role="dialog" aria-label="Filters">
          <div className="lf-body">
            <h3>Filters</h3>
            <h4>Rooms and guests</h4>
            <Stepper label="Bedrooms" value={draft.bedrooms} onChange={(v) => setDraft({ ...draft, bedrooms: v })} />
            <Stepper label="Bathrooms" value={draft.bathrooms} onChange={(v) => setDraft({ ...draft, bathrooms: v })} />
            <Stepper label="Guests" value={draft.guests} onChange={(v) => setDraft({ ...draft, guests: v })} />
            <hr />
            <h4>Features</h4>
            <div className="lf-feats">
              {FEATURES.map(([k, label]) => (
                <label key={k}><input type="checkbox" checked={draft.features.includes(k)} onChange={() => toggleFeature(k)} /> {label}</label>
              ))}
            </div>
            <p className="muted small">Taken from each listing’s details on the Listings page.</p>
          </div>
          <div className="lf-foot">
            <button type="button" className="secondary" onClick={() => { const c = { ...EMPTY_FILTER, q: value.q }; setDraft(c); onChange(c); setOpen(false); }}>Clear filters</button>
            <button type="button" onClick={() => { onChange({ ...draft, q: value.q }); setOpen(false); }}>Apply</button>
          </div>
        </div>
      )}
    </div>
  );
}
