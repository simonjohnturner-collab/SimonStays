import { useEffect, useState } from 'react';
import { api } from '../api.js';
import CleanerSelect from './CleanerSelect.jsx';

// Who's cleaning where on a day: checkout and in-stay cleans grouped by cleaner,
// with the start time, guest and notes. Step forward or back a day at a time.
const addDays = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const hm = (t) => new Date(t).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' });
// What the cleaner was sent about this clean, or why she couldn't be.
function waLine(j, today) {
  const w = j.whatsapp || {};
  // A clean already past: "not sent yet" makes no sense; just say there's no record.
  if (w.status === 'not_yet' && today && j.date < today) return ['wait', 'No WhatsApp on record for this clean'];
  const at = w.at ? new Date(w.at).toLocaleString('en-ZA', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' }) : '';
  switch (w.status) {
    case 'evening': return ['ok', `✓ WhatsApp reminder ${at}`];
    case 'morning': return ['ok', `✓ In her 06:30 message ${at}`];
    case 'instant': return ['ok', `✓ WhatsApp when allocated ${at}`];
    case 'no_cleaner': return null;
    case 'not_in_team': return ['bad', `⚠️ No WhatsApp: “${j.cleaner}” isn’t in Service Providers (check the spelling)`];
    case 'no_phone': return ['bad', `⚠️ No WhatsApp: ${j.cleaner} has no phone number in Service Providers`];
    default: return ['wait', '⏳ Not sent yet: goes at 19:00 the night before, or within minutes if allocated later'];
  }
}

const fmtDay = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

export default function CleanersDay({ onClose, onOpenUnit, onOpenJob, onOpenReport, onDayChange, initialDate = null }) {
  const [date, setDate] = useState(initialDate); // null = today (the server decides, in SAST)
  useEffect(() => { if (date && onDayChange) onDayChange(date); }, [date]); // eslint-disable-line react-hooks/exhaustive-deps
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [reload, setReload] = useState(0);
  const [cleaners, setCleaners] = useState([]);
  const [busy, setBusy] = useState(null); // the job key whose cleaner is being saved
  useEffect(() => { api.listCleaners().then((c) => setCleaners(c.cleaners || [])).catch(() => {}); }, []);
  useEffect(() => {
    let live = true;
    setErr('');
    api.cleaningDay(date).then((d) => { if (live) { setData(d); if (!date) setDate(d.date); } })
      .catch((e) => { if (live) setErr((e.data && e.data.message) || e.message); });
    return () => { live = false; };
  }, [date, reload]);
  // "Send WhatsApp now": this clean's message to its cleaner, straight away.
  const [sending, setSending] = useState(null); // job key
  const [sentNote, setSentNote] = useState({}); // job key -> { ok, text }
  const sendNow = async (j) => {
    const again = j.whatsapp && ['evening', 'morning', 'instant'].includes(j.whatsapp.status);
    if (!window.confirm(`${again ? 'Send again' : 'Send'}: WhatsApp ${j.cleaner} about the ${j.label.toLowerCase()} at ${j.place} now?`)) return;
    setSending(j.key);
    try {
      await api.sendJobWhatsApp(j.key);
      setSentNote((m) => ({ ...m, [j.key]: { ok: true, text: `✓ Sent to ${j.cleaner} just now` } }));
      setReload((n) => n + 1);
    } catch (e) {
      setSentNote((m) => ({ ...m, [j.key]: { ok: false, text: '⚠️ ' + ((e.data && e.data.message) || e.message) } }));
    } finally { setSending(null); }
  };

  // Close a known issue that's already fixed, before the cleaner is asked about it.
  const [fixing, setFixing] = useState(null); // issue id
  const markFixed = async (j, i) => {
    if (!window.confirm(`Mark this fixed and close it?\n\n"${i.text}"\n\n${j.cleaner || 'The cleaner'} won't be asked about it.`)) return;
    setFixing(i.id);
    try { const r = await api.markIssueFixed(j.unitId, i.id); if (r && /let them know/.test(r.result || '')) window.alert(r.result); setReload((n) => n + 1); }
    catch (e) { if (e.status === 409) setReload((n) => n + 1); else setErr('Could not close the issue: ' + ((e.data && e.data.message) || e.message)); }
    finally { setFixing(null); }
  };

  const changeCleaner = async (j, name) => {
    setBusy(j.key);
    try { await api.setJobCleaner(j.key, name); setReload((n) => n + 1); }
    catch (e) { setErr('Could not change the cleaner: ' + ((e.data && e.data.message) || e.message)); }
    finally { setBusy(null); }
  };

  const shown = data && data.date === date ? data : null;
  const jobs = shown ? shown.jobs : [];
  const groups = {};
  jobs.forEach((j) => { const k = j.cleaner || ''; (groups[k] = groups[k] || []).push(j); });
  const names = Object.keys(groups).sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  const isToday = shown && shown.date === shown.today;
  const rel = !shown ? '' : isToday ? 'Today' : shown.date === addDays(shown.today, 1) ? 'Tomorrow' : shown.date === addDays(shown.today, -1) ? 'Yesterday' : '';

  return (
    <div className="invoices-view">
      <header className="topbar">
        <span className="host um-title">Cleaning</span>
        <div className="spacer" />
      </header>
      <div className="cd-wrap">
        <div className="cd-head">
          <button className="um-nav" aria-label="Previous day" disabled={!date} onClick={() => setDate(addDays(date, -1))}>‹</button>
          <div className="cd-day">
            <b>{date ? fmtDay(date) : 'Loading…'}</b>
            <span className="muted small">{rel}{rel && shown ? ' · ' : ''}{shown ? `${jobs.length} clean${jobs.length === 1 ? '' : 's'}` : ''}</span>
          </div>
          <button className="um-nav" aria-label="Next day" disabled={!date} onClick={() => setDate(addDays(date, 1))}>›</button>
        </div>
        {shown && !isToday && <div className="cd-today"><button className="um-today" onClick={() => setDate(shown.today)}>Back to today</button></div>}
        {err && <div className="msg-warn">{err}</div>}
        {!shown && !err && <p className="muted small">Loading…</p>}
        {shown && jobs.length === 0 && <p className="muted cd-empty">No cleans booked this day.</p>}
        {shown && names.map((name) => (
          <section key={name || 'none'} className={`cd-card${name ? '' : ' cd-none'}`}>
            <h3>{name ? `🧹 ${name}` : '⚠️ No cleaner allocated'} <span className="muted small">{groups[name].length} clean{groups[name].length === 1 ? '' : 's'}</span></h3>
            {groups[name].map((j) => (
              <div key={j.key}>
              <button className="cd-job" onClick={() => (j.reportId && onOpenReport ? onOpenReport(j.reportId, date) : onOpenJob ? onOpenJob(j.key) : onOpenUnit && j.unitId && onOpenUnit(j.unitId))}>
                <span className="cd-time">{j.time}{j.seq && j.dayCount > 1 ? <span className="muted small"> #{j.seq}</span> : null}</span>
                <span className="cd-main">
                  <b>{j.place}</b>
                  <span className={`cd-kind ${j.kind}`}>{j.label}</span>
                  <span className="small">👤 {j.guestName || '—'}{j.ref ? <span className="muted"> · {j.ref}</span> : null}</span>
                  {j.notes.map((n, i) => <span key={i} className="small cd-note">📋 {n}</span>)}
                  {j.condition && <span className="small cd-note">🔎 On arrival: {j.condition}</span>}
                  {(() => { const w = waLine(j, shown && shown.today); return w ? <span className={`small cd-wa ${w[0]}`}>{w[1]}</span> : null; })()}
                  <span className="small cd-open">{j.reportId ? 'Open report →' : j.arrivedAt ? 'View live →' : 'View report →'}</span>
                  {j.timeFrom === 'notes' && <span className="muted small">Start time taken from the checkout notes.</span>}
                </span>
                {j.cleaner && (
                  <span className="cd-status small">
                    {j.reportDone ? <span className="cd-sent on">✅ Report sent</span>
                      : j.arrivedAt ? <span className="cd-sent on">🟢 Arrived {hm(j.arrivedAt)}</span>
                      : j.alertedAt ? <span className="cd-late">🔴 Not arrived</span>
                        : j.nudgedAt ? <span className="cd-late">🟠 Late: asked if all is well</span> : null}
                    {j.reminded && <span className="cd-sent" title="The night-before WhatsApp was sent">✓ Reminded</span>}
                  </span>
                )}
              </button>
              {!j.reportDone && (
                <label className="cd-change" onClick={(e) => e.stopPropagation()}>
                  {j.cleaner ? 'Change cleaner' : 'Choose a cleaner'}
                  <CleanerSelect commit value={j.cleanerIsDefault ? '' : (j.cleaner || '')} cleaners={cleaners} disabled={busy === j.key}
                    placeholder={j.cleanerIsDefault ? `Default (${j.cleaner})` : '— No cleaner —'}
                    onChange={(v) => { if (v || !j.cleanerIsDefault) changeCleaner(j, v); }} />
                  {busy === j.key && <span className="small">Saving…</span>}
                </label>
              )}
              {!j.reportDone && j.cleaner && (
                <div className="cd-send">
                  <button type="button" className="mini" disabled={sending === j.key} onClick={(e) => { e.stopPropagation(); sendNow(j); }}
                    title={`WhatsApp ${j.cleaner} this clean's details and report link now`}>
                    {sending === j.key ? 'Sending…' : `📲 Send WhatsApp now`}
                  </button>
                  {sentNote[j.key] && <span className={`small ${sentNote[j.key].ok ? 'cd-wa ok' : 'cd-wa bad'}`}>{sentNote[j.key].text}</span>}
                </div>
              )}
              {j.outages && j.outages.length > 0 && j.outages.map((o, k) => (
                <div key={k} className={`cd-outage small ${o.kind === 'water' ? 'water' : 'power'}`}>
                  <b>{o.kind === 'water' ? '💧 Water outage' : o.kind === 'wifi' ? '📶 Wi-Fi problem' : '⚡ Power outage'}</b> {o.text || o.what}
                  <span className="muted"> · {o.source}{o.until ? `, until ${new Date(o.until + 'T12:00:00Z').toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', timeZone: 'UTC' })}` : ''} · {j.cleaner || 'The cleaner'} sees this on the report</span>
                </div>
              ))}
              {!j.reportDone && j.issues && j.issues.length > 0 && (
                <div className="cd-issues">
                  <b className="small">⚠️ Known issues {j.cleaner ? `${j.cleaner} will see` : 'the cleaner will see'} ({j.issues.length})</b>
                  {j.issues.map((i) => (
                    <div key={i.id} className="cd-issue small">
                      <span>{i.text}<span className="muted"> · {i.by === 'guest' ? 'guest' : 'clean'} {new Date(i.date).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', timeZone: 'Africa/Johannesburg' })}{i.repair ? ` · ${i.repair}` : ''}</span></span>
                      <button type="button" className="mini" disabled={fixing === i.id} onClick={(e) => { e.stopPropagation(); markFixed(j, i); }}>
                        {fixing === i.id ? 'Closing…' : '✓ Fixed'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {j.practiceLink && (
                <div className="cd-send">
                  <a className="mini cd-try" href={j.practiceLink} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                    title="Open this clean's report exactly as the cleaner sees it. Nothing you do there is saved or sent.">👁 Try as cleaner</a>
                </div>
              )}
              </div>
            ))}
          </section>
        ))}
        <p className="muted small">Cleaners get a WhatsApp at 19:00 the night before each clean with the guest, the kind of clean, the start time (10:00, or 13:30 after a late checkout, unless the checkout notes give a time), the notes and a link to their report. If anything changes overnight they get a summary at 06:30. On arrival they tap “I’ve arrived” in the report; 15 minutes late they’re asked if all is well, and at 30 minutes you’re told.</p>
      </div>
    </div>
  );
}
