import { useMemo, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { range, ymd, weekday, dayMonth, isWeekend, today } from '../dates.js';
import CleanerSelect from './CleanerSelect.jsx';
import { api } from '../api.js';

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
// Airbnb "Not available" nights with no guest (the same-day cutoff, e.g. after 8 pm, or a host block).
const CLOSED_TITLE = 'Closed for booking: not available on Airbnb, no guest (e.g. the same-day booking cutoff has passed, or blocked on Airbnb).\nNo clean needed. If a guest really is staying, open it and set a cleaner.';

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
      cell.name = b.closed ? 'Closed' : b.guestName || (b.source === 'manual' ? '(guest)' : 'Booked');
      cell.closed = !!b.closed;
      cell.red = !b.paid && !b.closed;
      cell.floating = floating;
      cell.booking = b;
    }

    // Early check-in → flag the check-in cell.
    if (b.earlyCheckIn) ensure(ymd(start)).early = true;

    // Check-out day: blue clean cell (no name), plus the checkout cleaner + late flag.
    // Airbnb closing nights (no guest) leaves nothing to clean.
    if (!floating && !b.closed) {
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

export default function Board({ properties, bookingsByUnit, floatingBookings = [], start, days, focus, onNewBooking, onEditBooking, onOpenUnit, onAddUnit, cleaners = [], onSetCleaner, rates = {}, onSetPrices, onBooked }) {
  const dates = useMemo(() => range(start, days), [start, days]);
  // Selected empty nights, for their price make-up and setting a price:
  // key `${unitId}|${iso}` -> { unitId, ds }. Click toggles; Shift-click fills a run in the row.
  const [sel, setSel] = useState(() => new Map());
  const [anchor, setAnchor] = useState(null);
  // Dragging with the mouse along a row selects (or unselects) every night it passes.
  const drag = useRef(null); // { unitId, from, base, adding }
  const mouseDone = useRef(false); // the click after a mouse press is already handled
  useEffect(() => {
    const up = () => { drag.current = null; };
    document.addEventListener('mouseup', up);
    return () => document.removeEventListener('mouseup', up);
  }, []);
  function pressNight(e, u, ds, cov) {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    mouseDone.current = true;
    if (e.shiftKey) { pickNight(u, ds, true, cov); return; }
    const k = `${u.id}|${ds}`;
    const adding = !sel.has(k);
    drag.current = { unitId: u.id, from: ds, base: new Map(sel), adding };
    const next = new Map(sel);
    if (adding) next.set(k, { unitId: u.id, ds }); else next.delete(k);
    setSel(next); setAnchor({ unitId: u.id, ds });
  }
  function dragOver(u, ds, cov) {
    const d = drag.current;
    if (!d || d.unitId !== u.id) return;
    const a = keys.indexOf(d.from), b = keys.indexOf(ds);
    if (a < 0 || b < 0) return;
    const next = new Map(d.base);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
      const k = `${u.id}|${keys[i]}`;
      if (cov && cov[keys[i]] && cov[keys[i]].name) continue; // only free nights
      if (d.adding) next.set(k, { unitId: u.id, ds: keys[i] }); else next.delete(k);
    }
    setSel(next); setAnchor({ unitId: u.id, ds });
  }
  useEffect(() => {
    if (!sel.size) return;
    const esc = (e) => { if (e.key === 'Escape') setSel(new Map()); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [sel.size]);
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
      const c = { name: b.closed ? 'Closed' : b.guestName || (b.source === 'manual' ? '(guest)' : 'Booked'), red: !b.paid && !b.closed, booking: b };
      const floating = b.status === 'floating';
      const cls = ['stay-bar'];
      if (startsHere || dayUse) cls.push('s');
      if (endsHere || dayUse) cls.push('e');
      if (floating) cls.push('yellow');
      if (b.closed) cls.push('closed');
      if (ymd(new Date(b.checkOut)) < TODAY) cls.push('past');
      const insta = b.status === 'confirmed' ? (b.cleans || []).filter((cl) => cl.date) : [];
      // The checkout clean lives in the bar's rounded end on the checkout day:
      // a broom, and a red outline on just that end while no cleaner is allocated.
      const cap = endsHere && !floating && !b.closed;
      const capW = cap ? Math.max(14, cols[c2].w / 2 - GAP) : 0;
      const cleaner = b.cleaner || u?.defaultCleaner || null;
      return (
        <div key={b.id} className={cls.join(' ')} style={{ left, width: Math.max(8, right - left), paddingRight: capW }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); setSel(new Map()); onEditBooking(b, floating ? null : u); }}
          title={b.closed ? CLOSED_TITLE : cellTitle(c) + (floating ? ' · FLOATING (does not block)' : '')}>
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
      const nr = u && !hasGuest ? rates[u.id]?.nights?.[key] : null;
      const picked = u && sel.has(`${u.id}|${key}`);
      if (picked) cls.push('psel');
      return (
        <td key={key} className={cls.join(' ')}
          onMouseDown={!hasGuest && u ? (e) => pressNight(e, u, key, cov) : undefined}
          onMouseEnter={!hasGuest && u ? () => dragOver(u, key, cov) : undefined}
          onClick={(e) => {
            if (hasGuest) { setSel(new Map()); onEditBooking(c.booking, c.floating ? null : u); return; }
            if (mouseDone.current) { mouseDone.current = false; return; }
            if (u) pickNight(u, key, e.shiftKey, cov);
          }}
          title={hasGuest ? (c.closed ? CLOSED_TITLE : cellTitle(c)) : (c?.blue ? 'Checkout day · free for a new check-in\n' : '') + (nr ? priceTitle(nr) + '\n' : '') + (u ? 'Click or drag to select nights (Shift-click for a run), then price or book them' : '')}>
          {i === 0 && bars}
          {nr && !c?.blue && nr.cents != null && (
            <span className={`cell-price${nr.overridden ? ' ovr' : ''}`}>{shortR(nr.cents)}{!nr.overridden && nr.bubblePercent > 0 ? <i className="trend up">↗</i> : !nr.overridden && nr.bubblePercent < 0 ? <i className="trend down">↘</i> : null}</span>
          )}
        </td>
      );
    });
  }
  // Select / unselect a free night; Shift-click selects every night from the last one picked in that row.
  function pickNight(u, ds, shift, cov) {
    setSel((prev) => {
      const next = new Map(prev);
      const k = `${u.id}|${ds}`;
      if (shift && anchor && anchor.unitId === u.id && anchor.ds !== ds) {
        const a = keys.indexOf(anchor.ds), b = keys.indexOf(ds);
        if (a >= 0 && b >= 0) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) { if (cov && cov[keys[i]] && cov[keys[i]].name) continue; next.set(`${u.id}|${keys[i]}`, { unitId: u.id, ds: keys[i] }); }
          return next;
        }
      }
      if (next.has(k)) next.delete(k); else next.set(k, { unitId: u.id, ds });
      return next;
    });
    setAnchor({ unitId: u.id, ds });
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
        <span><span className="cell-price static">R1 450</span> SimonStays nightly price <span className="cell-price ovr static">R1 200</span> price you set <span className="muted">(↗ ↘ bubble surge or drop; click or drag across empty nights to price or book them)</span></span>
        <span><b className="src-tag src-airbnb static">A</b> Airbnb <b className="src-tag src-website static">SS</b> SimonStays <b className="src-tag src-manual static">D</b> direct</span>
      </div>
      {sel.size > 0 && (
        <SelectionPanel sel={sel} rows={rows} rates={rates} onSetPrices={onSetPrices} onBooked={onBooked}
          bookingsOf={(id) => [...(bookingsByUnit[id] || []), ...(placedByUnit[id] || [])]}
          onEditBooking={(b, u) => { setSel(new Map()); onEditBooking(b, b.status === 'floating' ? null : u); }}
          onClear={() => setSel(new Map())}
          onNewBooking={(u, dates) => { setSel(new Map()); onNewBooking(u, dates); }} />
      )}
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

// "R1 450": whole rand, spaced thousands, for the small price in a cell.
function shortR(cents) { return 'R' + String(Math.round((cents || 0) / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u2009'); }
function moneyR(cents) { return (cents < 0 ? '−' : '') + 'R' + String(Math.abs(Math.round((cents || 0) / 100))).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }
function pct(p) { return `${p > 0 ? '+' : '−'}${Math.abs(p)}%`; }

function priceTitle(n) {
  if (n.overridden) return `SimonStays price: ${moneyR(n.cents)} (price you set)`;
  const parts = [`base ${moneyR(n.baseCents)}${n.weekend ? ' (weekend)' : ''}`];
  if (n.flexPercent) parts.push(`seasonal ${pct(n.flexPercent)}`);
  if (n.bubblePercent) parts.push(`bubble ${pct(n.bubblePercent)}`);
  return `SimonStays price: ${moneyR(n.cents)} = ${parts.join(', ')}`;
}

// The selected nights in one panel (the board's only pop-up for a cell), with tabs:
//   Price: what each night costs on SimonStays and why; set a price, or go back to the rate card.
//   New booking: a quick booking for exactly those nights (one unit, back to back).
//   Edit booking: only when a booking on that unit checks in or out on those nights;
//     opens it (in place of this panel).
// Nothing is booked unless "Create booking" is pressed. The last tab used is remembered.
const TAB_KEY = 'ss_nights_tab';
function SelectionPanel({ sel, rows, rates, onSetPrices, onClear, onNewBooking, onBooked, bookingsOf, onEditBooking }) {
  const [tab, setTabRaw] = useState(() => { try { return localStorage.getItem(TAB_KEY) === 'book' ? 'book' : 'price'; } catch { return 'price'; } });
  const setTab = (t) => { setTabRaw(t); try { localStorage.setItem(TAB_KEY, t); } catch { /* ignore */ } };
  const [price, setPrice] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { text, kind }
  const [guest, setGuest] = useState({ guestName: '', guestPhone: '', guestCount: '', paymentStatus: 'unpaid', quoted: '' });
  const [calc, setCalc] = useState(null); // rate-card total for the stay, from the server
  const wide = typeof window !== 'undefined' && window.innerWidth > 760; // no jumping keyboard on phones

  const order = new Map(rows.map((u, i) => [u.id, i]));
  const unitOf = new Map(rows.map((u) => [u.id, u]));
  const picked = [...sel.values()].sort((a, b) => (order.get(a.unitId) - order.get(b.unitId)) || (a.ds < b.ds ? -1 : a.ds > b.ds ? 1 : 0));
  const lines = picked.map((p) => ({ ...p, u: unitOf.get(p.unitId), n: rates[p.unitId]?.nights?.[p.ds] || null }));
  const total = lines.reduce((t, l) => t + (l.n ? l.n.cents : 0), 0);
  const anySet = lines.some((l) => l.n && l.n.overridden);
  const unitIds = [...new Set(picked.map((p) => p.unitId))];
  const groups = unitIds.map((id) => ({ unitId: id, dates: picked.filter((p) => p.unitId === id).map((p) => p.ds) }));
  const nextDay = (d) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };
  // One unit and back-to-back nights: those nights can be booked.
  let stay = null;
  if (unitIds.length === 1) {
    const ds = groups[0].dates;
    if (ds.every((d, i) => i === 0 || nextDay(ds[i - 1]) === d)) stay = { unit: unitOf.get(unitIds[0]), checkIn: ds[0], checkOut: nextDay(ds[ds.length - 1]) };
  }
  const day = (ds) => new Date(ds + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const weekly = Math.max(0, ...unitIds.map((id) => rates[id]?.weekly || 0));
  const monthly = Math.max(0, ...unitIds.map((id) => rates[id]?.monthly || 0));
  const stayKey = stay ? `${stay.unit?.id}|${stay.checkIn}|${stay.checkOut}` : '';
  // Bookings in play: on the one selected unit, checking in or out on (or around) those nights.
  const inPlay = unitIds.length === 1 && bookingsOf ? (() => {
    const ds = groups[0].dates, lo = ds[0], hi = ds[ds.length - 1];
    return bookingsOf(unitIds[0]).filter((b) => b.status !== 'cancelled' && String(b.checkIn).slice(0, 10) <= nextDay(hi) && String(b.checkOut).slice(0, 10) >= lo)
      .sort((a, b) => (a.checkIn < b.checkIn ? -1 : 1));
  })() : [];
  const tabNow = tab === 'edit' && !inPlay.length ? 'price' : tab;

  // The rate-card quote for the stay (as the full booking form shows it).
  useEffect(() => {
    setCalc(null);
    if (!stay || !stay.unit) return;
    let off = false;
    const t = setTimeout(() => {
      api.quoteUnit(stay.unit.id, { checkIn: stay.checkIn, checkOut: stay.checkOut, cleans: 1 })
        .then((r) => { if (!off) setCalc(r.quote ? r.quote.totalCents : null); }).catch(() => {});
    }, 250);
    return () => { off = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stayKey]);

  const rand = (v) => { const n = Number(String(v).replace(/[^\d.]/g, '')); return String(v).trim() && n >= 0 ? Math.round(n * 100) : null; };

  async function applyPrice(clear) {
    let cents = null;
    if (!clear) {
      cents = rand(price);
      if (!(cents > 0)) { setMsg({ text: 'Type the price per night first.', kind: 'err' }); return; }
    }
    setBusy(true); setMsg(null);
    try {
      await onSetPrices(groups, cents);
      setPrice('');
      setMsg({ text: clear ? '✓ Back on the rate card.' : `✓ ${moneyR(cents)} a night set for ${lines.length} night${lines.length === 1 ? '' : 's'}.`, kind: 'ok' });
    } catch (e) { setMsg({ text: 'Could not save: ' + ((e.data && e.data.message) || e.message), kind: 'err' }); }
    finally { setBusy(false); }
  }

  const g = (k) => (e) => setGuest({ ...guest, [k]: e.target.value });
  const quotedCents = rand(guest.quoted) != null ? rand(guest.quoted) : calc;
  const bookingPayload = () => ({
    checkIn: stay.checkIn, checkOut: stay.checkOut,
    guestName: guest.guestName.trim() || null,
    guestPhone: guest.guestPhone.trim() || null,
    guestCount: guest.guestCount === '' ? null : Number(guest.guestCount),
    paymentStatus: guest.paymentStatus,
    quotedCents: quotedCents != null ? quotedCents : null,
  });
  async function book() {
    if (!guest.guestName.trim()) { setMsg({ text: 'Add the guest’s name first.', kind: 'err' }); return; }
    setBusy(true); setMsg(null);
    try {
      await api.createBooking(stay.unit.id, bookingPayload());
      onBooked && onBooked();
      onClear();
    } catch (e) {
      setMsg({ text: e.status === 409 ? '⛔ Those nights clash with another booking on this unit.' : 'Could not book: ' + ((e.data && e.data.message) || e.message), kind: 'err' });
    } finally { setBusy(false); }
  }

  const head = stay
    ? <><b>{stay.unit ? `${stay.unit.propertyName} · ${stay.unit.name}` : ''}</b><span className="muted">{day(stay.checkIn)} → {day(stay.checkOut)}</span></>
    : <b>{lines.length} night{lines.length === 1 ? '' : 's'}{unitIds.length > 1 ? ` · ${unitIds.length} units` : ''}</b>;

  return (
    <div className="price-panel" role="dialog" aria-label="Selected nights">
      <div className="pp-head">
        <div className="pp-title">{head}</div>
        <span className="pp-total" title="SimonStays price for these nights">{lines.length} night{lines.length === 1 ? '' : 's'} · {moneyR(total)}</span>
        <button type="button" className="pp-x" onClick={onClear} aria-label="Clear selection" title="Clear selection (Esc)">×</button>
      </div>
      <div className="pp-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tabNow === 'price'} className={tabNow === 'price' ? 'on' : ''} onClick={() => { setTab('price'); setMsg(null); }}>💰 Price</button>
        <button type="button" role="tab" aria-selected={tabNow === 'book'} className={tabNow === 'book' ? 'on' : ''} onClick={() => { setTab('book'); setMsg(null); }}>📅 New booking</button>
        {inPlay.length > 0 && (
          <button type="button" role="tab" aria-selected={tabNow === 'edit'} className={tabNow === 'edit' ? 'on' : ''} onClick={() => { setTabRaw('edit'); setMsg(null); }}>✏️ Edit booking{inPlay.length > 1 ? ` (${inPlay.length})` : ''}</button>
        )}
      </div>

      {tabNow === 'edit' ? (
        <div className="pp-edit">
          {inPlay.map((b) => {
            const ci = String(b.checkIn).slice(0, 10), co = String(b.checkOut).slice(0, 10);
            const src = (SOURCE_TAG[b.source] || [null, b.source])[1];
            return (
              <button type="button" key={b.id} className="pp-edit-row" onClick={() => onEditBooking(b, unitOf.get(unitIds[0]))}>
                <span className="pp-edit-main">
                  <b>{b.closed ? 'Closed' : b.guestName || (b.source === 'manual' ? '(guest)' : 'Booked')}</b>
                  <span className="muted small">{day(ci)} → {day(co)}{src ? ` · ${src}` : ''}{b.status === 'floating' ? ' · floating' : ''}{b.paid ? ' · paid' : ''}</span>
                </span>
                <span className="pp-edit-go">Open ›</span>
              </button>
            );
          })}
        </div>
      ) : tabNow === 'price' ? (
        <>
          <div className="pp-scroll">
            <table className="pp-table">
              <thead><tr>{unitIds.length > 1 && <th>Unit</th>}<th>Night</th><th className="num">Base</th><th className="num">Seasonal</th><th className="num">Bubble</th><th className="num">Price</th></tr></thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.unitId + l.ds} className={l.n && l.n.overridden ? 'ovr' : ''}>
                    {unitIds.length > 1 && <td>{l.u ? `${l.u.propertyName} · ${l.u.name}` : ''}</td>}
                    <td>{day(l.ds)}</td>
                    {!l.n ? <td className="num muted" colSpan={4}>No rate card for this unit</td>
                      : l.n.overridden ? <><td className="num muted" colSpan={3}>Price you set</td><td className="num"><b>{moneyR(l.n.cents)}</b></td></>
                      : <>
                        <td className="num">{moneyR(l.n.baseCents)}{l.n.weekend ? <span className="muted"> wknd</span> : null}</td>
                        <td className="num">{l.n.flexPercent ? <>{pct(l.n.flexPercent)} <span className="muted">{moneyR(l.n.seasonalCents)}</span></> : <span className="muted">—</span>}</td>
                        <td className={`num${l.n.bubblePercent > 0 ? ' up' : l.n.bubblePercent < 0 ? ' down' : ''}`}>{l.n.bubblePercent ? <>{pct(l.n.bubblePercent)} <span className="muted">{moneyR(l.n.bubbleCents)}</span></> : <span className="muted">—</span>}</td>
                        <td className="num"><b>{moneyR(l.n.cents)}</b></td>
                      </>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small pp-note">
            SimonStays website prices (Airbnb’s are set on Airbnb).
            {(weekly || monthly) ? ` Stays of 7+ nights get ${weekly}% off${monthly ? `, 28+ nights ${monthly}% off` : ''}, on the whole stay.` : ''}
            {' '}A price you set replaces the base, seasonal and bubble changes for that night.
          </p>
          <div className="pp-actions">
            <label className="pp-price">New price per night
              <span className="pp-rand"><i>R</i><input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="1 200"
                onKeyDown={(e) => { if (e.key === 'Enter') applyPrice(false); }} disabled={busy} autoFocus={wide} /></span>
            </label>
            <button type="button" disabled={busy} onClick={() => applyPrice(false)}>{busy ? 'Saving…' : 'Set price'}</button>
            {anySet && <button type="button" className="secondary" disabled={busy} onClick={() => applyPrice(true)}>Use rate card again</button>}
          </div>
        </>
      ) : !stay ? (
        <div className="pp-empty">To book, select <b>back-to-back nights on one unit</b>. Then the guest’s details go here.</div>
      ) : (
        <>
          <div className="pp-book">
            <label className="pp-wide">Guest name<input value={guest.guestName} onChange={g('guestName')} placeholder="Who’s staying" autoFocus={wide} disabled={busy} /></label>
            <label>Phone<input type="tel" value={guest.guestPhone} onChange={g('guestPhone')} placeholder="WhatsApp number" disabled={busy} /></label>
            <label>People<input type="number" min="1" max="99" value={guest.guestCount} onChange={g('guestCount')} placeholder="2" disabled={busy} /></label>
            <label>Quote
              <span className="pp-rand"><i>R</i><input inputMode="decimal" value={guest.quoted} onChange={g('quoted')} placeholder={calc != null ? String(Math.round(calc / 100)) : '…'} disabled={busy} /></span>
            </label>
            <label>Payment
              <select value={guest.paymentStatus} onChange={g('paymentStatus')} disabled={busy}>
                <option value="unpaid">Not paid yet</option>
                <option value="paid">Paid</option>
              </select>
            </label>
          </div>
          <p className="muted small pp-note">
            {calc != null ? <>Rate card for the stay: <b>{moneyR(calc)}</b> (cleaning and deposit included). Leave Quote empty to use it. </> : null}
            Cleaner, requests and extras: use <b>More details</b>.
          </p>
          <div className="pp-actions">
            <button type="button" disabled={busy} onClick={book}>{busy ? 'Booking…' : 'Create booking'}</button>
            <button type="button" className="secondary" disabled={busy}
              onClick={() => onNewBooking(stay.unit, { checkIn: stay.checkIn, checkOut: stay.checkOut, guestName: guest.guestName, guestPhone: guest.guestPhone, guestCount: guest.guestCount, quoted: guest.quoted, paymentStatus: guest.paymentStatus })}>More details…</button>
          </div>
        </>
      )}
      {msg && <div className={`small pp-msg ${msg.kind}`}>{msg.text}</div>}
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
