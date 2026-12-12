import { useMemo, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { range, ymd, weekday, dayMonth, isWeekend, today } from '../dates.js';
import CleanerSelect from './CleanerSelect.jsx';

// Where a booking came from, as a small letter in the block's top-left corner.
const SOURCE_TAG = {
  airbnb: ['A', 'Airbnb'], website: ['SS', 'SimonStays website'], manual: ['D', 'Direct'],
  booking: ['B', 'Booking.com'], lekkeslaap: ['L', 'LekkeSlaap'], import: ['C', 'Other channel'],
};
function SourceTag({ b }) {
  const [tag, label] = SOURCE_TAG[b.source] || ['?', b.source];
  return <span className={`src-tag src-${b.source}`} title={label}>{tag}</span>;
}

// Build a per-date cell map for one unit's bookings.
// Occupancy (guest name) covers the nights stayed: check-in .. check-out-1.
// The check-out day itself is the departure morning — clean needed, and free for
// a new check-in — so it gets a blue highlight with NO guest name.
function coverage(bookings, defaultCleaner = null) {
  const map = {}; // ymd -> { name, blue, red, floating, booking, early, lateCheckout, cleanerCheckout, checkoutBooking, insta[] }
  const ensure = (key) => (map[key] = map[key] || {});
  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    const start = new Date(b.checkIn);
    const end = new Date(b.checkOut);
    const floating = b.status === 'floating';

    // Nights actually occupied (name shown).
    for (let d = new Date(start); d.getTime() < end.getTime(); d.setUTCDate(d.getUTCDate() + 1)) {
      const cell = ensure(ymd(d));
      cell.name = b.guestName || (b.source === 'manual' ? '(guest)' : 'Booked');
      cell.red = !b.paid;
      cell.floating = floating;
      cell.booking = b;
    }

    // Early check-in → flag the check-in cell.
    if (b.earlyCheckIn) ensure(ymd(start)).early = true;

    // Check-out day: blue clean cell (no name), plus the checkout cleaner + late flag.
    if (!floating) {
      const cell = ensure(ymd(end));
      cell.blue = true;
      cell.cleanerCheckout = b.cleaner || defaultCleaner || null;
      cell.lateCheckout = !!b.lateCheckOut;
      cell.checkoutBooking = b;
      if (!cell.booking) cell.booking = b;
    }

    // Insta (mid-stay) cleans → a broom on their date, once the booking is confirmed.
    if (b.status === 'confirmed') (b.cleans || []).forEach((cl) => {
      if (!cl.date) return;
      const cell = ensure(ymd(new Date(cl.date)));
      (cell.insta = cell.insta || []).push({ cleaner: cl.cleaner || defaultCleaner, paymentMethod: cl.paymentMethod });
    });
  }
  return map;
}

// One bar per booking on a row, in day columns: from the middle of the check-in
// day to the middle of the check-out day, so on a changeover day the two stays
// meet with a gap instead of overlapping (as on the phone). Clipped to the
// visible window, where that end is square. Day use fills its one day.
function stayBars(bookings, keys) {
  const first = keys[0], last = keys[keys.length - 1];
  const out = [];
  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    const ci = ymd(new Date(b.checkIn)), co = ymd(new Date(b.checkOut));
    if (co < first || ci > last) continue;
    const c1 = ci < first ? 0 : keys.indexOf(ci);
    const c2 = co > last ? keys.length - 1 : keys.indexOf(co);
    if (c1 < 0 || c2 < 0) continue;
    out.push({ b, c1, c2, startsHere: ci >= first, endsHere: co <= last, dayUse: co <= ci });
  }
  return out;
}

export default function Board({ properties, bookingsByUnit, floatingBookings = [], start, days, focus, onNewBooking, onEditBooking, onOpenUnit, onAddUnit, cleaners = [], onSetCleaner }) {
  const dates = useMemo(() => range(start, days), [start, days]);
  // The quick cleaner picker, opened from a bar's broom end: { booking, x, y, value }.
  const [pick, setPick] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!pick) return;
    const close = (e) => { if (!e.target.closest || !e.target.closest('.cleaner-pop')) setPick(null); };
    const esc = (e) => { if (e.key === 'Escape') setPick(null); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [pick]);
  const saveCleaner = async (name) => {
    if (!pick || !onSetCleaner) return;
    setSaving(true);
    try { await onSetCleaner(pick.booking, name); setPick(null); }
    catch (e) { window.alert('Could not change the cleaner: ' + ((e.data && e.data.message) || e.message)); }
    finally { setSaving(false); }
  };
  const TODAY = ymd(today()); // recomputed each render, so the highlight follows the date

  // Jump-to-reservation: scroll the target row into view, reset to the window's
  // left edge (so the check-in is near the start), and flash the row.
  useEffect(() => {
    if (!focus) return;
    const domId = focus.unitId ? `urow-${focus.unitId}` : `frow-${focus.bookingId}`;
    const t = setTimeout(() => {
      const el = document.getElementById(domId);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      const wrap = document.querySelector('.board-wrap') || document.querySelector('.board-scroll');
      if (wrap) wrap.scrollLeft = 0;
      el.classList.add('row-flash');
      setTimeout(() => el.classList.remove('row-flash'), 2200);
    }, 140);
    return () => clearTimeout(t);
  }, [focus?.key]);
  // Re-render right after the next local midnight so an open tab rolls the
  // "today" highlight over without needing a manual refresh.
  const [, setDayTick] = useState(0);
  useEffect(() => {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    const id = setTimeout(() => setDayTick((t) => t + 1), nextMidnight - now);
    return () => clearTimeout(id);
  });

  // Where each date column sits (from the header), so booking bars can be laid
  // over a row's day cells. Re-measured when the window or the table changes.
  const keys = useMemo(() => dates.map(ymd), [dates]);
  const headRef = useRef(null);
  const [cols, setCols] = useState(null); // [{ x, w }] relative to the first date column
  useLayoutEffect(() => {
    const tr = headRef.current;
    if (!tr) return;
    const measure = () => {
      const ths = [...tr.querySelectorAll('th.dcol')];
      if (!ths.length) return;
      const x0 = ths[0].offsetLeft;
      const next = ths.map((th) => ({ x: th.offsetLeft - x0, w: th.offsetWidth }));
      setCols((prev) => (prev && prev.length === next.length && prev.every((c, i) => c.x === next[i].x && c.w === next[i].w) ? prev : next));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(tr);
    return () => ro && ro.disconnect();
  }, [keys, properties]);

  // A row: one cell per day (checkout colour + broom, today, click to add),
  // with each booking drawn over them as one unbroken rounded bar.
  // u = the row's unit (null on a floating row: empty cells don't add).
  function renderCells(cov, u, bookings) {
    const bars = cols ? stayBars(bookings, keys).map(({ b, c1, c2, startsHere, endsHere, dayUse }) => {
      const GAP = 2; // half the gap between back-to-back stays
      const left = cols[c1].x + (dayUse || !startsHere ? 0 : cols[c1].w / 2 + GAP);
      const right = cols[c2].x + (dayUse || !endsHere ? cols[c2].w : cols[c2].w / 2 - GAP);
      const c = { name: b.guestName || (b.source === 'manual' ? '(guest)' : 'Booked'), red: !b.paid, booking: b };
      const floating = b.status === 'floating';
      const cls = ['stay-bar'];
      if (startsHere || dayUse) cls.push('s');
      if (endsHere || dayUse) cls.push('e');
      if (floating) cls.push('yellow');
      if (ymd(new Date(b.checkOut)) < TODAY) cls.push('past');
      const insta = b.status === 'confirmed' ? (b.cleans || []).filter((cl) => cl.date) : [];
      // The checkout clean lives in the bar's rounded end on the checkout day:
      // a broom, and a red outline on just that end while no cleaner is allocated.
      const cap = endsHere && !floating;
      const capW = cap ? Math.max(14, cols[c2].w / 2 - GAP) : 0;
      const cleaner = b.cleaner || u?.defaultCleaner || null;
      return (
        <div key={b.id} className={cls.join(' ')} style={{ left, width: Math.max(8, right - left), paddingRight: capW }}
          onClick={(e) => { e.stopPropagation(); onEditBooking(b, floating ? null : u); }}
          title={cellTitle(c) + (floating ? ' · FLOATING (does not block)' : '')}>
          <SourceTag b={b} />
          <span className={`stay-name ${c.red ? 'red' : ''}`}>
            {b.status === 'pending' && <span className="badge-inline" title={b.paymentStatus === 'paid' ? 'Marked paid, dates blocked. Press Confirm booking to confirm it and tell the guest' : "Awaiting payment — not confirmed, doesn't block the calendar"}>⏳ </span>}
            {b.earlyCheckIn && startsHere && <span className="badge-inline" title="Early check-in">⏰ </span>}
            {c.name}
          </span>
          {insta.map((cl, i) => {
            const k = keys.indexOf(ymd(new Date(cl.date)));
            if (k < 0) return null;
            return <span key={i} className="stay-broom" style={{ left: cols[k].x + cols[k].w / 2 - left - 8 }} title={instaTitle([{ cleaner: cl.cleaner || u?.defaultCleaner, paymentMethod: cl.paymentMethod }])}>🧹</span>;
          })}
          {cap && (
            <span className={`bar-end${cleaner ? '' : ' unassigned'}${b.lateCheckOut ? ' late' : ''}${onSetCleaner ? ' pickable' : ''}`} style={{ width: capW + 2 }}
              onClick={onSetCleaner ? (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setPick({ booking: b, value: b.cleaner || '', fallback: u?.defaultCleaner || null, x: Math.min(r.left, window.innerWidth - 250), y: r.bottom + 4 }); } : undefined}
              title={(cleaner ? `Checkout clean: ${cleaner}. Click to change the cleaner` : 'Checkout clean — no cleaner allocated. Click to choose one')
                + (b.lateCheckOut ? '\n⏰ Late checkout' : '')}>🧹</span>
          )}
        </div>
      );
    }) : null;

    return dates.map((d, i) => {
      const key = keys[i];
      const c = cov[key];
      const hasGuest = !!(c && c.name);
      const cls = ['cell'];
      if (i === 0) cls.push('bars-host');
      if (isWeekend(d)) cls.push('weekend');
      if (key === TODAY) cls.push('today');
      if (c?.early) cls.push('early');
      return (
        <td key={key} className={cls.join(' ')}
          onClick={() => (hasGuest ? onEditBooking(c.booking, c.floating ? null : u) : (u ? onNewBooking(u) : null))}
          title={hasGuest ? cellTitle(c) : c?.blue ? 'Checkout day · free for a new check-in' : (u ? 'Click to add a booking' : '')}>
          {i === 0 && bars}
        </td>
      );
    });
  }
  // Include properties with no units as a placeholder row, so adding one is visible.
  const rows = properties.flatMap((p) =>
    p.units.length
      ? p.units.map((u) => ({ ...u, propertyName: p.name, defaultCleaner: p.defaultCleaner || null }))
      : [{ placeholder: true, id: `empty-${p.id}`, propertyId: p.id, name: '', propertyName: p.name }]
  );

  // Place group-tagged floating bookings on the first free unit in their group
  // (display only — they stay floating and never block a channel).
  const { placedByUnit, unplaced } = useMemo(() => {
    const overlap = (aIn, aOut, bIn, bOut) => new Date(aIn) < new Date(bOut) && new Date(bIn) < new Date(aOut);
    const unitsByGroup = {};
    properties.forEach((p) => p.units.forEach((u) => { if (u.pricingGroupId) (unitsByGroup[u.pricingGroupId] = unitsByGroup[u.pricingGroupId] || []).push(u); }));
    const placed = {}; const rest = [];
    for (const b of floatingBookings) {
      const cands = b.pricingGroupId ? unitsByGroup[b.pricingGroupId] : null;
      if (!cands || !cands.length) { rest.push(b); continue; }
      let chosen = null;
      for (const u of cands) {
        const existing = [...(bookingsByUnit[u.id] || []), ...(placed[u.id] || [])];
        if (!existing.some((x) => x.status !== 'cancelled' && overlap(b.checkIn, b.checkOut, x.checkIn, x.checkOut))) { chosen = u; break; }
      }
      if (chosen) (placed[chosen.id] = placed[chosen.id] || []).push(b);
      else rest.push(b);
    }
    return { placedByUnit: placed, unplaced: rest };
  }, [floatingBookings, properties, bookingsByUnit]);

  return (
    <div className="board-scroll">
      <table className="board">
        <thead>
          <tr ref={headRef}>
            <th className="corner" colSpan={2}>Unit</th>
            {dates.map((d) => (
              <th key={ymd(d)} className={`dcol${isWeekend(d) ? ' weekend' : ''}${ymd(d) === TODAY ? ' today' : ''}`}>
                <div className="wd">{weekday(d)}</div>
                <div className="dm">{dayMonth(d)}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((u, i) => {
            const first = i === 0 || rows[i - 1].propertyName !== u.propertyName;
            if (u.placeholder) {
              return (
                <tr key={u.id}>
                  <th className={`prop-cell ${first ? 'sep' : ''}`}>{first ? u.propertyName : ''}</th>
                  <th className="unit-cell">
                    <button className="unit-link add" onClick={() => onAddUnit(u.propertyId)}>+ unit</button>
                  </th>
                  <td className="cell empty-row" colSpan={dates.length}>No units yet — click “+ unit” to add one.</td>
                </tr>
              );
            }
            const list = [...(bookingsByUnit[u.id] || []), ...(placedByUnit[u.id] || [])];
            const cov = coverage(list, u.defaultCleaner || null);
            return (
              <tr key={u.id} id={`urow-${u.id}`}>
                <th className={`prop-cell ${first ? 'sep' : ''}`}>{first ? u.propertyName : ''}</th>
                <th className="unit-cell">
                  <button className="unit-link" onClick={() => onOpenUnit(u)} title="Channels & feed">{u.name}</button>
                </th>
                {renderCells(cov, u, list)}
              </tr>
            );
          })}

          {unplaced.length > 0 && (
            <tr className="float-sec"><th className="prop-cell" colSpan={2 + dates.length}>Floating / unallocated</th></tr>
          )}
          {unplaced.map((b) => {
            const cov = coverage([b]);
            const list = [b];
            return (
              <tr key={b.id} id={`frow-${b.id}`}>
                <th className="prop-cell">Floating</th>
                <th className="unit-cell">
                  <button className="unit-link" onClick={() => onEditBooking(b, null)}>{b.guestName || '(guest)'}</button>
                </th>
                {renderCells(cov, null, list)}
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="legend">
        <span><i className="sw bar-end-sw">🧹</i> checkout clean (end of the bar)</span>
        <span><i className="sw bar-end-sw unassigned">🧹</i> no cleaner allocated <span className="muted">(click a broom end to choose or change the cleaner)</span></span>
        <span>🧹 mid-bar: in-stay clean <span className="muted">(hover for the cleaner)</span></span>
        <span><i className="sw early-sw" /> ⏰ early check-in</span>
        <span><i className="sw bar-end-sw late">🧹</i> late checkout</span>
        <span><i className="sw red-text">Aa</i> unpaid</span>
        <span>⏳ awaiting payment</span>
        <span><b className="src-tag src-airbnb static">A</b> Airbnb <b className="src-tag src-website static">SS</b> SimonStays <b className="src-tag src-manual static">D</b> direct</span>
      </div>
      {pick && (
        <div className="cleaner-pop" style={{ left: pick.x, top: pick.y }}>
          <b>Checkout cleaner</b>
          <span className="muted small">{pick.booking.guestName || 'Guest'} · out {ymd(new Date(pick.booking.checkOut))}</span>
          <CleanerSelect commit autoFocus value={pick.value} cleaners={cleaners} disabled={saving}
            placeholder={pick.fallback ? `Default (${pick.fallback})` : '— No cleaner —'}
            onChange={(v) => { setPick({ ...pick, value: v }); if (v) saveCleaner(v); }} />
          <div className="cleaner-pop-btns">
            {pick.value && pick.booking.cleaner && <button type="button" className="mini" disabled={saving} onClick={() => saveCleaner('')}>Remove cleaner</button>}
            <button type="button" className="mini" disabled={saving} onClick={() => setPick(null)}>{saving ? 'Saving…' : 'Close'}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function cellTitle(c) {
  const b = c.booking;
  const paid = b.paid ? 'paid' : 'UNPAID';
  const reqs = [];
  if (b.earlyCheckIn) reqs.push('early check-in');
  if (b.lateCheckOut) reqs.push('late check-out');
  if (b.extraMattress) reqs.push('extra mattress');
  if (b.hairDryer) reqs.push('hair dryer');
  if (b.cleans?.length) reqs.push(`${b.cleans.length} in-stay clean${b.cleans.length > 1 ? 's' : ''}`);
  const source = (SOURCE_TAG[b.source] || [null, b.source])[1];
  return `${c.name} · ${b.dayUse ? `${b.checkIn.slice(0, 10)} · day use` : `${b.checkIn.slice(0, 10)} → ${b.checkOut.slice(0, 10)}`} · ${source} · ${paid}${b.status === 'pending' && b.paymentStatus !== 'paid' ? ' · AWAITING PAYMENT' : ''}` +
    (b.cleaner ? ` · checkout cleaner: ${b.cleaner}` : '') +
    (reqs.length ? `\nRequests: ${reqs.join(', ')}` : '') +
    (b.comments ? `\n${b.comments}` : '');
}

function instaTitle(insta) {
  return 'In-stay clean:\n' + insta.map((c) =>
    `• ${c.cleaner || 'cleaner TBD'} — ${c.paymentMethod === 'direct' ? 'paid directly to cleaner' : 'paid for'}`
  ).join('\n');
}
