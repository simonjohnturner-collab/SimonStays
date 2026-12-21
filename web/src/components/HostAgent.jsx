import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import Face from './AgentFace.jsx';

// Becca, host support: a floating chat (type or dictate) that prepares booking
// changes for the host to check and Save, and reports on today's cleans.
// The server never saves a change itself: Save calls the normal booking API.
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

const EXAMPLES = [
  'Have all the cleaners arrived today? Any issues?',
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
    const history = thread.map((m) => ({ role: m.role, text: m.text + (m.proposal ? `\n(Prepared: ${m.proposal.title}: ${m.proposal.lines.join('; ')}${m.done ? ` [${m.done}]` : ' [not saved yet]'})` : '') }));
    setThread((t) => [...t, { role: 'user', text: msg }]);
    setText(''); setNote(''); setBusy(true);
    try {
      const r = await api.hostAgent({ message: msg, history });
      setThread((t) => [...t, { role: 'assistant', text: r.message, proposal: r.proposal || null }]);
    } catch (e) {
      setThread((t) => t.slice(0, -1)); setText(msg);
      setNote((e.data && e.data.message) || 'Becca couldn’t answer just now. Please try again.');
    } finally { setBusy(false); }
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
            <div><b>Becca</b><span>AI host support · bookings and cleaners</span></div>
            {thread.length > 0 && <button className="ha-x secondary" onClick={() => setThread([])} title="Start over">Clear</button>}
            <button className="ha-x secondary" onClick={() => setOpen(false)} aria-label="Close">✕</button>
          </div>
          <div className="ha-thread">
            {thread.length === 0 && (
              <>
                <div className="ha-b si">Hi, I’m Becca, your AI host support. {line}{'\n\n'}Tell me a booking to add or change (dates, unit or floating, early check-in, late checkout, mattress, in-stay cleans…), or ask how today’s cleans are going: Clement tells me everything.</div>
                <div className="ha-chips">{EXAMPLES.map((x) => <button key={x} className="secondary" onClick={() => send(x)}>{x}</button>)}</div>
              </>
            )}
            {thread.map((m, i) => (
              <div key={i}>
                <div className={`ha-b ${m.role === 'user' ? 'me' : 'si'}`}>{m.text}</div>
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
