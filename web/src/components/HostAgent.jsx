import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import Face from './AgentFace.jsx';

// Becca, host support: a floating chat (type or dictate) that prepares booking
// changes for the host to check and Save, and reports on today's cleans.
// The server never saves a change itself: Save calls the normal booking API.
// Work for another agent (Clement, Todd, Jeeves) comes as a handoff card: once the
// host approves it, that agent does it and answers in the chat.
const KEY = 'ss_host_agent_v1';
const load = () => { try { return JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch { return []; } };
const save = (t) => { try { sessionStorage.setItem(KEY, JSON.stringify(t.slice(-40))); } catch { /* full */ } };

const MIC = (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" />
  </svg>
);
const STOP = <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg>;
const PLAY = <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" fill="currentColor" /></svg>;

// How Becca breaks the ice: one line per visit.
const LINES = [
  'Double booking? Not on my calendar.',
  'I colour-code for fun. Yes, I’m software. Yes, it’s still fun.',
  'I keep a pencil in my bun and forty bookings in my head. One of those is a drawing.',
];
const line = LINES[Math.floor(Math.random() * LINES.length)];

// What Becca is told about her earlier handoffs, so "go ahead" can approve one.
const HAND = { done: 'approved and done', failed: 'did not go through', declined: 'the host said no', working: 'being done' };
const handText = (h) => `\n(Handoff for ${h.toName}, id ${h.id}: ${h.title}: ${h.lines.join('; ')} [${HAND[h.status] || 'waiting for the host’s yes'}])`;

const EXAMPLES = [
  'Have all the cleaners arrived today? Any issues?',
  'What’s still broken, and what’s on the team’s desks?',
  'Floating booking for Thandi, 10 to 14 January, early check-in, extra mattress, in-stay clean on the 12th',
];

export default function HostAgent({ onBookingsChanged }) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [thread, setThread] = useState(load);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [listening, setListening] = useState(false);
  const rec = useRef(null), base = useRef(''), endRef = useRef(null), taRef = useRef(null);
  const SR = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

  useEffect(() => { api.hostAgentStatus().then((r) => setEnabled(!!(r && r.enabled))).catch(() => {}); }, []);
  useEffect(() => { save(thread); }, [thread]);
  useEffect(() => { if (open && endRef.current) endRef.current.scrollIntoView({ block: 'end' }); }, [thread, open, busy]);
  useEffect(() => { const ta = taRef.current; if (ta) { ta.style.height = 'auto'; ta.style.height = Math.min(160, ta.scrollHeight) + 'px'; } }, [text, open]);

  if (!enabled) return null;

  async function send(raw) {
    const msg = String(raw ?? text).trim();
    if (!msg || busy) return;
    if (listening && rec.current) { try { rec.current.stop(); } catch { /* */ } }
    const history = thread.map((m) => ({ role: m.role, text: (m.from ? `${m.fromName} answered: ` : '') + m.text + (m.handoffs || []).map(handText).join('') + (m.proposal ? `\n(Prepared: ${m.proposal.title}: ${m.proposal.lines.join('; ')}${m.done ? ` [${m.done}]` : ' [not saved yet]'})` : '') }));
    setThread((t) => [...t, { role: 'user', text: msg }]);
    setText(''); setNote(''); setBusy(true);
    try {
      const r = await api.hostAgent({ message: msg, history });
      setThread((t) => answered([...t, { role: 'assistant', text: r.message, proposal: r.proposal || null, handoffs: r.handoffs || [] }], r.approved || []));
    } catch (e) {
      setThread((t) => t.slice(0, -1)); setText(msg);
      setNote((e.data && e.data.message) || 'Becca couldn’t answer just now. Please try again.');
    } finally { setBusy(false); }
  }

  // Another agent has dealt with a handoff: update its card, and add their answer to the chat.
  const setHand = (t, id, patch) => t.map((m) => (m.handoffs ? { ...m, handoffs: m.handoffs.map((x) => (x.id === id ? { ...x, busy: false, error: null, ...patch } : x)) } : m));
  function answered(t, list) {
    return list.reduce((acc, h) => [...setHand(acc, h.id, h), ...(h.result ? [{ role: 'assistant', from: h.to, fromName: h.toName, text: h.result }] : [])], t);
  }
  async function decide(h, yes) {
    setThread((t) => setHand(t, h.id, { busy: true }));
    try {
      if (yes) { const r = await api.approveHandoff(h.id); setThread((t) => answered(t, [r.handoff])); }
      else { await api.declineHandoff(h.id); setThread((t) => setHand(t, h.id, { status: 'declined' })); }
    } catch (e) { setThread((t) => setHand(t, h.id, { error: (e.data && e.data.message) || 'That didn’t go through. Please try again.' })); }
  }

  async function apply(i) {
    const m = thread[i], p = m && m.proposal;
    if (!p || m.done) return;
    setThread((t) => t.map((x, k) => (k === i ? { ...x, saving: true, error: null } : x)));
    try {
      if (p.kind === 'create_unit') await api.createBooking(p.unitId, p.body);
      else if (p.kind === 'create_floating') await api.createFloating(p.body);
      else await api.updateBooking(p.bookingId, p.body);
      setThread((t) => t.map((x, k) => (k === i ? { ...x, saving: false, done: 'saved' } : x)));
      if (onBookingsChanged) onBookingsChanged();
    } catch (e) {
      const why = e.status === 409 ? 'Those dates clash with another booking on that unit.' : (e.data && e.data.message) || e.message;
      setThread((t) => t.map((x, k) => (k === i ? { ...x, saving: false, error: why } : x)));
    }
  }
  const discard = (i) => setThread((t) => t.map((x, k) => (k === i ? { ...x, done: 'discarded' } : x)));

  function mic() {
    if (!SR) { setNote('Voice isn’t supported in this browser. Use Chrome, or your keyboard’s microphone.'); return; }
    if (listening) { try { rec.current.stop(); } catch { /* */ } return; }
    const r = new SR();
    r.lang = 'en-ZA'; r.continuous = true; r.interimResults = true;
    base.current = text.trim() ? text.trim() + ' ' : '';
    r.onresult = (e) => { let said = ''; for (let k = 0; k < e.results.length; k++) said += e.results[k][0].transcript; setText(base.current + said); };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') setNote('Please allow the microphone for this site, then tap it again.');
      else if (e.error !== 'no-speech' && e.error !== 'aborted') setNote(`I couldn’t hear that (${e.error}).`);
    };
    r.onend = () => { setListening(false); setNote((n) => n || 'Check the text, then tap ▶.'); };
    try { r.start(); } catch { setNote('The microphone didn’t start. Please try again.'); return; }
    rec.current = r; setListening(true); setNote('Listening… tap ■ when you’re done.');
  }

  return (
    <>
      {!open && (
        <button className="ha-fab" onClick={() => setOpen(true)} title="Ask Becca: bookings and cleaners" aria-label="Chat to Becca">
          <span className="ha-face" aria-hidden="true"><Face id="becca" name="Becca" /></span><b>Becca</b>
        </button>
      )}
      {open && (
        <div className="ha-panel" role="dialog" aria-label="Becca">
          <div className="ha-head">
            <span className="ha-av"><Face id="becca" name="Becca" /></span>
            <div><b>Becca</b><span>AI host support · bookings, cleaners and the team</span></div>
            {thread.length > 0 && <button className="ha-x secondary" onClick={() => setThread([])} title="Start over">Clear</button>}
            <button className="ha-x secondary" onClick={() => setOpen(false)} aria-label="Close">✕</button>
          </div>
          <div className="ha-thread">
            {thread.length === 0 && (
              <>
                <div className="ha-b si">Hi, I’m Becca, your AI host support. {line}{'\n\n'}Tell me a booking to add or change (dates, unit or floating, early check-in, late checkout, mattress, in-stay cleans…), or ask how today’s cleans are going.{'\n\n'}Something been fixed, or a guest waiting for an answer? Tell me, and once you say yes I’ll pass it to Clement, Todd or Jeeves.</div>
                <div className="ha-chips">{EXAMPLES.map((x) => <button key={x} className="secondary" onClick={() => send(x)}>{x}</button>)}</div>
              </>
            )}
            {thread.map((m, i) => (
              <div key={i}>
                {m.from ? (
                  <div className="ha-from"><span className="ha-face"><Face id={m.from} name={m.fromName} /></span><div className="ha-b si"><b>{m.fromName}</b>{'\n'}{m.text}</div></div>
                ) : <div className={`ha-b ${m.role === 'user' ? 'me' : 'si'}`}>{m.text}</div>}
                {(m.handoffs || []).map((h) => (
                  <div key={h.id} className={`ha-card${h.status === 'declined' ? ' discarded' : ''}`}>
                    <div className="ha-to"><span className="ha-face"><Face id={h.to} name={h.toName} /></span><b>For {h.toName}: {h.title.toLowerCase()}</b></div>
                    <ul>{h.lines.map((l, k) => <li key={k}>{l}</li>)}</ul>
                    {h.warning && h.status === 'proposed' && <p className="ha-warn">⚠️ {h.warning}</p>}
                    {h.error && <p className="ha-warn">⚠️ {h.error}</p>}
                    {h.status === 'done' ? <p className="ha-ok">✅ {h.toName} has answered</p>
                      : h.status === 'failed' ? <p className="ha-warn">⚠️ Not done</p>
                        : h.status === 'declined' ? <p className="muted small">Not passed on</p>
                          : h.status === 'working' ? <p className="muted small">{h.toName} is on it</p>
                            : (
                              <div className="ha-actions">
                                <button className="secondary" disabled={h.busy} onClick={() => decide(h, false)}>No</button>
                                <button disabled={h.busy} onClick={() => decide(h, true)}>{h.busy ? 'One moment…' : h.button || 'Yes, go ahead'}</button>
                              </div>
                            )}
                  </div>
                ))}
                {m.proposal && (
                  <div className={`ha-card${m.proposal.danger ? ' danger' : ''}${m.done ? ' ' + m.done : ''}`}>
                    <b>{m.proposal.title}</b>
                    <ul>{m.proposal.lines.map((l, k) => <li key={k}>{l}</li>)}</ul>
                    {m.proposal.warning && <p className="ha-warn">⚠️ {m.proposal.warning}</p>}
                    {m.error && <p className="ha-warn">⚠️ {m.error}</p>}
                    {m.done === 'saved' ? <p className="ha-ok">✅ Saved</p>
                      : m.done === 'discarded' ? <p className="muted small">Not saved</p>
                        : (
                          <div className="ha-actions">
                            <button className="secondary" onClick={() => discard(i)}>Discard</button>
                            <button disabled={m.saving} onClick={() => apply(i)}>{m.saving ? 'Saving…' : m.proposal.danger ? 'Cancel booking' : 'Save'}</button>
                          </div>
                        )}
                  </div>
                )}
              </div>
            ))}
            {busy && <div className="ha-b si wait">Becca is checking…</div>}
            <div ref={endRef} />
          </div>
          <div className="ha-input">
            <textarea ref={taRef} rows={1} value={text} placeholder="Tell Becca…" onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !window.matchMedia('(pointer:coarse)').matches) { e.preventDefault(); send(); } }} />
            <button className={`ha-mic${listening ? ' on' : ''}`} onClick={mic} aria-label={listening ? 'Stop listening' : 'Dictate'} title={listening ? 'Stop' : 'Dictate'}>{listening ? STOP : MIC}</button>
            <button className="ha-go" onClick={() => send()} disabled={busy || !text.trim()} aria-label="Send" title="Send">{PLAY}</button>
          </div>
          {note && <div className="ha-note">{note}</div>}
        </div>
      )}
    </>
  );
}
