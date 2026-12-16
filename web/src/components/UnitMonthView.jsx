import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { centsToRand, randToCents, fmtR } from '../money.js';
import BookingModal from './BookingModal.jsx';

// A single-unit monthly calendar: click a unit number on the board to see just
// that unit's bookings. Edit/create bookings in place, and select empty nights
// to override their base price (rate-card price otherwise).
// Local calendar date (YYYY-MM-DD). Not toISOString(): in South Africa that
// turns local midnight into the previous day, which shifted every box by one.
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const firstOfMonth = () => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d; };

export default function UnitMonthView({ unit, propertyName, onClose, units = [], groups = [], cleaners = [], onBookingsChanged }) {
  const [month, setMonth] = useState(firstOfMonth());
  const [bookings, setBookings] = useState(null);
  const [rates, setRates] = useState({}); // iso -> { cents, overridden }
  const [hasPricing, setHasPricing] = useState(true);
  const [sel, setSel] = useState(() => new Set()); // selected free nights (iso)
  const [priceInput, setPriceInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [edit, setEdit] = useState(null); // { booking } or { neww:true } for the modal

  const y = month.getFullYear(), mo = month.getMonth();
  const rangeFrom = iso(new Date(y, mo, -6));
  const rangeTo = iso(new Date(y, mo + 1, 7));

  async function load() {
    try {
      const [b, r] = await Promise.all([
        api.unitBookings(unit.id, rangeFrom, rangeTo),
        api.getNightRates(unit.id, iso(new Date(y, mo, 1)), iso(new Date(y, mo + 1, 0))).catch(() => ({ nights: [], hasPricing: false })),
      ]);
      setBookings((b.bookings || b || []).filter((x) => x.status !== 'cancelled'));
      const m = {}; (r.nights || []).forEach((nr) => { m[nr.date] = nr; }); setRates(m); setHasPricing(r.hasPricing);
    } catch (e) { setMsg(e.message); setBookings([]); }
  }
  useEffect(() => { load(); setSel(new Set()); /* eslint-disable-next-line */ }, [unit.id, month]);

  const nights = useMemo(() => {
    const m = {};
    (bookings || []).forEach((b) => {
      const s = new Date(b.checkIn.slice(0, 10) + 'T00:00:00'), e = new Date(b.checkOut.slice(0, 10) + 'T00:00:00');
      for (let d = new Date(s); d < e; d.setDate(d.getDate() + 1)) m[iso(d)] = b;
    });
    return m;
  }, [bookings]);

  // Clean days: each booking's checkout day, and its booked in-stay cleans.
  const cleanDays = useMemo(() => {
    const m = {};
    const add = (ds, what) => { (m[ds] = m[ds] || []).push(what); };
    (bookings || []).forEach((b) => {
      if (b.status !== 'confirmed' || b.closed) return; // closed Airbnb nights: nothing to clean
      add((b.dayUse ? b.checkIn : b.checkOut).slice(0, 10), `Checkout clean${b.cleaner ? `: ${b.cleaner}` : ' (no cleaner yet)'}`);
      (b.cleans || []).forEach((c) => { if (c.date) add(c.date.slice(0, 10), `In-stay clean${c.cleaner ? `: ${c.cleaner}` : ' (no cleaner yet)'}`); });
    });
    return m;
  }, [bookings]);

  const startDow = new Date(y, mo, 1).getDay();
  const days = new Date(y, mo + 1, 0).getDate();
  const label = month.toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' });
  const todayISO = iso(new Date());
  const isRed = (b) => b && b.paymentStatus && b.paymentStatus !== 'paid' && b.source !== 'airbnb';

  function toggle(ds) { setSel((s) => { const n = new Set(s); n.has(ds) ? n.delete(ds) : n.add(ds); return n; }); }

  async function applyPrice(clear) {
    if (sel.size === 0) return;
    if (!clear && priceInput === '') { setMsg('Enter a price first.'); return; }
    setBusy(true); setMsg('');
    try {
      await api.setNightPrices(unit.id, [...sel], clear ? null : randToCents(priceInput));
      setSel(new Set()); setPriceInput('');
      await load();
      flash(clear ? 'Override cleared.' : 'Price updated for selected nights.');
    } catch (e) { setMsg(e.message); } finally { setBusy(false); }
  }
  function flash(t) { setMsg(t); setTimeout(() => setMsg(''), 1600); }

  async function onSaved() { setEdit(null); await load(); onBookingsChanged && onBookingsChanged(); }

  // Day slots for the month, padded to whole weeks (null = outside the month).
  const slots = [];
  for (let i = 0; i < startDow; i++) slots.push(null);
  for (let day = 1; day <= days; day++) slots.push({ day, ds: iso(new Date(y, mo, day)) });
  while (slots.length % 7) slots.push(null);

  // Each booking is one unbroken bar per week row, from the middle of the
  // check-in day to the middle of the check-out day (rounded at both). A stay
  // that runs past Saturday carries on, square-ended, on the next row.
  const dsOf = (v) => iso(new Date(v.slice(0, 10) + 'T00:00:00'));
  const stays = (bookings || []).map((b) => ({ b, ci: dsOf(b.checkIn), co: dsOf(b.checkOut) }));
  const at = (n, c) => `calc(${n} * var(--um-cw) + ${c} * var(--um-gap))`;

  const weeks = [];
  for (let w = 0; w < slots.length / 7; w++) {
    const row = slots.slice(w * 7, w * 7 + 7);
    const cells = row.map((sl, col) => {
      if (!sl) return <div key={'p' + w + '-' + col} className="um-day pad" />;
      const { day, ds } = sl;
      const b = nights[ds];
      const isPast = ds < todayISO;
      const nr = rates[ds];
      const selected = sel.has(ds);
      return (
        <div key={ds}
          className={`um-day ${b ? 'booked' : 'free'} ${selected ? 'sel' : ''} ${ds === todayISO ? 'is-today' : ''}${isPast ? ' past' : ''}`}
          onClick={() => (b ? setEdit({ booking: b }) : toggle(ds))}
          title={b ? `${b.guestName || 'Booking'} · ${b.checkIn.slice(0, 10)} → ${b.checkOut.slice(0, 10)}` : (selected ? 'Selected — set a price below' : 'Click to select this night')}>
          <span className="um-num">{day}</span>
          {cleanDays[ds] && <span className="um-clean" title={cleanDays[ds].join('\n')}>🧹</span>}
          {!b && nr && nr.cents != null ? <span className={`um-price ${nr.overridden ? 'ovr' : ''}`}>{fmtR(nr.cents)}</span> : null}
        </div>
      );
    });
    const bars = [];
    stays.forEach(({ b, ci, co }) => {
      const cols = [];
      row.forEach((sl, col) => { if (sl && sl.ds >= ci && sl.ds <= co) cols.push(col); });
      if (!cols.length) return;
      const c1 = cols[0], c2 = cols[cols.length - 1];
      const startsHere = row[c1].ds === ci, endsHere = row[c2].ds === co;
      // Bar edges in column units: .5 = middle of a day, whole = its edge.
      let n1 = c1 + (startsHere ? 0.5 : 0), n2 = c2 + (endsHere ? 0.5 : 1);
      if (co <= ci) { n1 = c1; n2 = c1 + 1; } // same-day use: fill the day
      const inL = startsHere ? 3 : 0, inR = endsHere ? 3 : 0; // gap between back-to-back stays
      const cls = `um-bar${b.closed ? ' closed' : ''}${startsHere ? ' s' : ''}${endsHere ? ' e' : ''}${co < todayISO ? ' past' : ''}${isRed(b) ? ' owe' : ''}`;
      bars.push(
        <div key={'bar' + b.id + '-' + w} className={cls} role="button"
          style={{ left: `calc(${at(n1, c1)} + ${inL}px)`, width: `calc(${at(n2 - n1, c2 - c1)} - ${inL + inR}px)` }}
          onClick={() => setEdit({ booking: b })}
          title={b.closed ? `Closed for booking (not available on Airbnb, no guest) · ${b.checkIn.slice(0, 10)} → ${b.checkOut.slice(0, 10)}` : `${b.guestName || 'Booking'} · ${b.checkIn.slice(0, 10)} → ${b.checkOut.slice(0, 10)}`}>
          {n2 - n1 >= 1 && <span>{b.closed ? 'Closed' : b.guestName || '(guest)'}</span>}{/* no name on a half-day stub */}
        </div>
      );
    });
    weeks.push(<div key={'w' + w} className="um-grid um-week">{cells}{bars}</div>);
  }

  return (
    <div className="invoices-view">
      <header className="topbar">
        <button className="ghost um-back" onClick={onClose} aria-label="Back to calendars">←</button>
        <span className="host um-title">{propertyName ? propertyName + ' · ' : ''}Unit {unit.name}</span>
        <div className="spacer" />
        {msg && <span className="small" style={{ marginRight: 8 }}>{msg}</span>}
        <button className="ghost" onClick={() => setEdit({ neww: true })}>＋ Booking</button>
        <button className="ghost um-backw" onClick={onClose}>← Calendar</button>
      </header>

      <div className="um-wrap">
        <div className="um-head">
          <button className="um-nav" aria-label="Previous month" onClick={() => setMonth(new Date(y, mo - 1, 1))}>‹<span className="um-navw"> Previous month</span></button>
          <h3>{label} <button className="um-today" onClick={() => setMonth(firstOfMonth())}>Today</button></h3>
          <button className="um-nav" aria-label="Next month" onClick={() => setMonth(new Date(y, mo + 1, 1))}><span className="um-navw">Next month </span>›</button>
        </div>

        {sel.size > 0 && (
          <div className="um-pricebar">
            <span><b>{sel.size}</b> night{sel.size > 1 ? 's' : ''} selected · set the base nightly price</span>
            <span className="spacer" />
            <span className="rand-in">R<input type="number" min="0" value={priceInput} placeholder="0.00" onChange={(e) => setPriceInput(e.target.value)} /></span>
            <button disabled={busy} onClick={() => applyPrice(false)}>{busy ? '…' : 'Apply'}</button>
            <button className="secondary" disabled={busy} onClick={() => applyPrice(true)}>Clear override</button>
            <button className="ghost dark" onClick={() => setSel(new Set())}>Cancel</button>
          </div>
        )}

        {!bookings ? <p className="muted small">Loading…</p> : (
          <>
            <div className="um-grid um-dows">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="um-dow">{d}</div>)}</div>
            <div className="um-weeks">{weeks}</div>
            <p className="muted small um-help" style={{ marginTop: 10 }}>
              Click a <b>booked</b> day to edit it, or <b>＋ Booking</b> to add one. Click <b>empty</b> days to select them, then set a custom base price (overrides the rate card for those nights only — cleaning, deposit &amp; fees are unchanged).
              {!hasPricing && <> This unit has no pricing group, so rate-card prices aren’t shown.</>}
            </p>
          </>
        )}
      </div>

      {edit && (
        <BookingModal
          unit={unit}
          booking={edit.booking || null}
          units={units}
          groups={groups}
          cleaners={cleaners}
          onClose={() => setEdit(null)}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}
