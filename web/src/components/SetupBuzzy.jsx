import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router.js';
import Face from './AgentFace.jsx';

// Buzzy, the setup guide: a chat that walks a new host through getting their listing
// live, one question at a time, saving each answer as it goes (utils/buzzy.js). The
// Getting started steps sit beside it and tick off as things are saved.
const KEY = 'ss_buzzy_v1';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
const keep = (t) => { try { localStorage.setItem(KEY, JSON.stringify(t.slice(-60))); } catch { /* full */ } };
const MIC = (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" />
  </svg>
);
const STOP = <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg>;
const PLAY = <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" fill="currentColor" /></svg>;
const HELLO = 'Hi, I’m Buzzy, your AI setup guide. 🐝 I’ll get your place ready for guests in about 15 minutes: I ask, you answer, and I save it as we go.\n\nYou keep selling on Airbnb and Booking.com. SimonStays adds an AI team around your guests: Jeeves, their concierge day and night (restaurants, events, the weather, outages), plus cleaners’ WhatsApps and reports, repairs and host support. It’s free for now; we take 10% only on bookings made on SimonStays.\n\nShall we start? What’s your property called, and how many units do guests book there?';
const CHIPS = ['Let’s start', 'I have one house, let as a whole', 'I have a few apartments in one building'];

export default function SetupBuzzy() {
  const [thread, setThread] = useState(load);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [steps, setSteps] = useState(null);
  const [enabled, setEnabled] = useState(true);
  const [listening, setListening] = useState(false);
  const rec = useRef(null), base = useRef(''), endRef = useRef(null), taRef = useRef(null);
  const SR = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

  const refresh = () => api.onboarding().then(setSteps).catch(() => {});
  useEffect(() => { refresh(); api.setupAgentStatus().then((r) => setEnabled(!!(r && r.enabled))).catch(() => {}); }, []);
  useEffect(() => { keep(thread); }, [thread]);
  useEffect(() => { if (endRef.current) endRef.current.scrollIntoView({ block: 'end' }); }, [thread, busy]);
  useEffect(() => { const ta = taRef.current; if (ta) { ta.style.height = 'auto'; ta.style.height = Math.min(160, ta.scrollHeight) + 'px'; } }, [text]);

  async function send(raw) {
    const msg = String(raw ?? text).trim();
    if (!msg || busy) return;
    if (listening && rec.current) { try { rec.current.stop(); } catch { /* */ } }
    const history = [{ role: 'assistant', text: HELLO }, ...thread].map((m) => ({ role: m.role, text: m.text + ((m.saved || []).length ? `\n(Saved: ${m.saved.map((x) => x.text).join('; ')})` : '') }));
    setThread((t) => [...t, { role: 'user', text: msg }]);
    setText(''); setNote(''); setBusy(true);
    try {
      const r = await api.setupAgent({ message: msg, history });
      setThread((t) => [...t, { role: 'assistant', text: r.message, saved: r.saved || [] }]);
      if ((r.saved || []).length) refresh();
    } catch (e) {
      setThread((t) => t.slice(0, -1)); setText(msg);
      setNote((e.data && e.data.message) || 'Buzzy couldn’t answer just now. Please try again.');
    } finally { setBusy(false); }
  }

  function mic() {
    if (!SR) { setNote('Voice isn’t supported in this browser. Use Chrome, or your keyboard’s microphone.'); return; }
    if (listening) { try { rec.current.stop(); } catch { /* */ } return; }
    const r = new SR();
    r.lang = 'en-ZA'; r.continuous = true; r.interimResults = true;
    base.current = text.trim() ? text.trim() + ' ' : '';
    r.onresult = (e) => { let said = ''; for (let k = 0; k < e.results.length; k++) said += e.results[k][0].transcript; setText(base.current + said); };
    r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') setNote('Please allow the microphone for this site, then tap it again.'); };
    r.onend = () => { setListening(false); setNote((n) => n || 'Check the text, then tap ▶.'); };
    try { r.start(); } catch { setNote('The microphone didn’t start. Please try again.'); return; }
    rec.current = r; setListening(true); setNote('Listening… tap ■ when you’re done.');
  }

  const required = steps ? steps.steps.filter((s) => !s.optional) : [];
  const doneCount = required.filter((s) => s.done).length;

  return (
    <div className="invoices-view">
      <header className="topbar">
        <span className="host um-title">Set up with Buzzy</span>
        <div className="spacer" />
        {thread.length > 0 && <button className="ghost" onClick={() => { if (window.confirm('Clear this chat? Everything Buzzy saved stays saved.')) setThread([]); }}>Clear chat</button>}
        <button className="ghost" onClick={() => navigate('/')}>← Today</button>
      </header>
      <div className="bz-wrap">
        <section className="bz-chat">
          <div className="ha-thread">
            <div className="ha-from"><span className="ha-face"><Face id="buzzy" name="Buzzy" /></span><div className="ha-b si">{HELLO}</div></div>
            {!enabled && <p className="msg-warn">Buzzy isn’t available right now. Use the steps on the right: each one links to its page.</p>}
            {thread.length === 0 && enabled && <div className="ha-chips">{CHIPS.map((x) => <button key={x} className="secondary" onClick={() => send(x)}>{x}</button>)}</div>}
            {thread.map((m, i) => (
              <div key={i}>
                {m.role === 'user' ? <div className="ha-b me">{m.text}</div>
                  : <div className="ha-from"><span className="ha-face"><Face id="buzzy" name="Buzzy" /></span><div className="ha-b si">{m.text}</div></div>}
                {(m.saved || []).map((x, k) => (
                  <div key={k} className="bz-saved small">✅ {x.text} <button className="linklike" onClick={() => navigate(x.to)}>Check →</button></div>
                ))}
              </div>
            ))}
            {busy && <div className="ha-b si wait">Buzzy is saving and thinking…</div>}
            <div ref={endRef} />
          </div>
          <div className="ha-input">
            <textarea ref={taRef} rows={1} value={text} placeholder="Tell Buzzy…" disabled={!enabled} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !window.matchMedia('(pointer:coarse)').matches) { e.preventDefault(); send(); } }} />
            <button className={`ha-mic${listening ? ' on' : ''}`} onClick={mic} disabled={!enabled} aria-label={listening ? 'Stop listening' : 'Dictate'}>{listening ? STOP : MIC}</button>
            <button className="ha-go" onClick={() => send()} disabled={busy || !text.trim()} aria-label="Send">{PLAY}</button>
          </div>
          {note && <div className="ha-note">{note}</div>}
        </section>
        <aside className="bz-steps">
          <h3>Getting started <span className="muted small">{steps ? `${doneCount} of ${required.length} done` : ''}</span></h3>
          {steps && <div className="onb-bar"><span style={{ width: `${required.length ? Math.round((doneCount / required.length) * 100) : 0}%` }} /></div>}
          <ol className="bz-list">
            {(steps ? steps.steps : []).map((s) => (
              <li key={s.key} className={s.done ? 'done' : ''}>
                <span>{s.done ? '✓' : s.optional ? '○' : '•'}</span>
                <button className="linklike" onClick={() => navigate(s.to)}>{s.title}</button>
              </li>
            ))}
          </ol>
          <p className="muted small">Photos, bank details and guest messages are done on their own pages: Buzzy will tell you when. Everything you tell Buzzy can be changed later on Listings.</p>
        </aside>
      </div>
    </div>
  );
}
