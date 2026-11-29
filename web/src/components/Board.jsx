import { useMemo, useState, useEffect } from 'react';
import { range, ymd, weekday, dayMonth, isWeekend, today } from '../dates.js';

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

// Group the date cells into render items: a multi-night "stay" (consecutive
// occupied nights of the same booking, merged into one block) or a single cell
// (blue checkout day, or empty).
function buildSegments(cov, dates, TODAY) {
  const segs = [];
  let i = 0;
  while (i < dates.length) {
    const c = cov[ymd(dates[i])];
    const isStay = !!(c && c.name && !c.blue); // occupancy night, not a checkout cell
    if (isStay) {
      const bid = c.booking && c.booking.id;
      let j = i, early = false, hasToday = false;
      const insta = []; // { at: night index in this block, cleans }
      while (j < dates.length) {
        const kj = ymd(dates[j]);
        const cj = cov[kj];
        if (cj && cj.name && !cj.blue && cj.booking && cj.booking.id === bid) {
          if (cj.insta && cj.insta.length) insta.push({ at: j - i, cleans: cj.insta });
          if (cj.early) early = true;
          if (kj === TODAY) hasToday = true;
          j++;
        } else break;
      }
      segs.push({ type: 'stay', len: j - i, c, insta, early, hasToday });
      i = j;
    } else {
      segs.push({ type: 'cell', d: dates[i], c });
      i++;
    }
  }
  return segs;
}

export default function Board({ properties, bookingsByUnit, floatingBookings = [], start, days, focus, onNewBooking, onEditBooking, onOpenUnit, onAddUnit }) {
  const dates = useMemo(() => range(start, days), [start, days]);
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

  // Render a row's cells: multi-night stays become one bordered block with a
  // sticky name; blue/empty days stay individual. u = the row's unit (null on a
  // floating row, where empty cells aren't clickable-to-add).
  function renderCells(cov, u) {
    return buildSegments(cov, dates, TODAY).map((s, k) => {
      if (s.type === 'stay') {
        const c = s.c;
        const cls = ['cell', 'stay'];
        if (c.floating) cls.push('yellow');
        if (s.hasToday) cls.push('has-today');
        return (
          <td key={k} colSpan={s.len} className={cls.join(' ')}
            onClick={() => onEditBooking(c.booking, c.floating ? null : u)}
            title={cellTitle(c) + (c.floating ? ' · FLOATING (does not block)' : '')}>
            <SourceTag b={c.booking} />
            <span className={`stay-name ${c.red ? 'red' : ''}`}>
              {c.booking.status === 'pending' && <span className="badge-inline" title={c.booking.paymentStatus === 'paid' ? 'Marked paid, dates blocked. Press Confirm booking to confirm it and tell the guest' : "Awaiting payment — not confirmed, doesn't block the calendar"}>⏳ </span>}
              {s.early && <span className="badge-inline" title="Early check-in">⏰ </span>}
              {c.name}
            </span>
            {s.insta.map((x) => (
              <span key={x.at} className="stay-broom" style={{ left: `calc(${((x.at + 0.5) * 100) / s.len}% - 8px)` }} title={instaTitle(x.cleans)}>🧹</span>
            ))}
          </td>
        );
      }
      const c = s.c, d = s.d, key = ymd(d);
      const hasGuest = !!(c && c.name);
      const cls = ['cell'];
      if (isWeekend(d)) cls.push('weekend');
      if (key === TODAY) cls.push('today');
      if (c?.blue) cls.push('blue');
      if (c?.floating) cls.push('yellow');
      if (c?.early) cls.push('early');
      if (c?.blue && c?.lateCheckout) cls.push('late');
      if (c?.blue && !c?.cleanerCheckout) cls.push('needs-cleaner');
      return (
        <td key={key} className={cls.join(' ')}
          onClick={() => (hasGuest ? onEditBooking(c.booking, c.floating ? null : u) : (u ? onNewBooking(u) : null))}
          title={hasGuest ? cellTitle(c) : c?.blue ? 'Checkout — clean needed · free for a new check-in' : (u ? 'Click to add a booking' : '')}>
          {c?.early && <span className="badge early" title="Early check-in">⏰</span>}
          {hasGuest && <span className={c.red ? 'name red' : 'name'}>{c.name}</span>}
          {c?.insta?.length > 0 && <span className="cico insta" title={instaTitle(c.insta)}>🧹</span>}
          {c?.blue && (
            <span
              className={`cico clean ${c.cleanerCheckout ? '' : 'unassigned'} ${hasGuest ? '' : 'centered'}`}
              title={(c.cleanerCheckout ? `Checkout clean: ${c.cleanerCheckout}` : 'Checkout clean — click to assign a cleaner')
                + (c.lateCheckout ? '\n⏰ Late checkout' : '')}
              onClick={(e) => { e.stopPropagation(); onEditBooking(c.checkoutBooking, u); }}
            >🧹</span>
          )}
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
          <tr>
            <th className="corner" colSpan={2}>Unit</th>
            {dates.map((d) => (
              <th key={ymd(d)} className={`${isWeekend(d) ? 'weekend' : ''}${ymd(d) === TODAY ? ' today' : ''}`}>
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
            const cov = coverage([...(bookingsByUnit[u.id] || []), ...(placedByUnit[u.id] || [])], u.defaultCleaner || null);
            return (
              <tr key={u.id} id={`urow-${u.id}`}>
                <th className={`prop-cell ${first ? 'sep' : ''}`}>{first ? u.propertyName : ''}</th>
                <th className="unit-cell">
                  <button className="unit-link" onClick={() => onOpenUnit(u)} title="Channels & feed">{u.name}</button>
                </th>
                {renderCells(cov, u)}
              </tr>
            );
          })}

          {unplaced.length > 0 && (
            <tr className="float-sec"><th className="prop-cell" colSpan={2 + dates.length}>Floating / unallocated</th></tr>
          )}
          {unplaced.map((b) => {
            const cov = coverage([b]);
            return (
              <tr key={b.id} id={`frow-${b.id}`}>
                <th className="prop-cell">Floating</th>
                <th className="unit-cell">
                  <button className="unit-link" onClick={() => onEditBooking(b, null)}>{b.guestName || '(guest)'}</button>
                </th>
                {renderCells(cov, null)}
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="legend">
        <span><i className="sw blue" /> Checkout — clean needed</span>
        <span><i className="sw needs-cleaner-sw" /> cleaner not allocated</span>
        <span>🧹 clean: checkout or in-stay <span className="muted">(hover for the cleaner)</span></span>
        <span><i className="sw early-sw" /> ⏰ early check-in</span>
        <span><i className="sw late-sw" /> late checkout</span>
        <span><i className="sw red-text">Aa</i> unpaid</span>
        <span>⏳ awaiting payment</span>
        <span><b className="src-tag src-airbnb static">A</b> Airbnb <b className="src-tag src-website static">SS</b> SimonStays <b className="src-tag src-manual static">D</b> direct</span>
      </div>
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
