import { useEffect, useState } from 'react';
import { api } from '../api.js';

// Teaching Todd (sales, on the shopfront) and Jeeves (concierge, during a trip): the host's side.
//   Waiting      — questions they couldn't answer; your answer is saved, sent to the guest,
//                  and Todd re-tries the other waiting questions with what it just learned
//   Answered     — what they told guests; correct anything it got wrong
//   What they know — every saved answer, per property or for all properties
export default function TeachSimon({ properties = [], onCountChange }) {
  const [view, setView] = useState('waiting');
  const [status, setStatus] = useState(null);
  const [count, setCount] = useState(0);

  const refreshCount = () => api.teachCount().then((r) => { setCount(r.count); onCountChange && onCountChange(); }).catch(() => {});
  useEffect(() => { api.teachStatus().then(setStatus).catch(() => {}); refreshCount(); /* eslint-disable-next-line */ }, []);

  return (
    <div className="gb-wrap">
      <p className="muted small">
        <b>Todd</b> sells your stays on the website, and <b>Jeeves</b> looks after guests once they’ve booked. Both answer from your listing details and everything you teach them here.
        When they don’t know, the question waits here for you. Answer once, and they both know it from then on.
      </p>
      {status && !status.enabled && (
        <div className="msg-warn" style={{ margin: '0 0 12px' }}>Todd and Jeeves are switched off on this server (no ANTHROPIC_API_KEY), so every question comes straight to you.</div>
      )}
      <div className="msg-tabs sub">
        <button className={view === 'waiting' ? 'on' : ''} onClick={() => setView('waiting')}>❓ Waiting{count ? ` (${count})` : ''}</button>
        <button className={view === 'answered' ? 'on' : ''} onClick={() => setView('answered')}>✅ Answered</button>
        <button className={view === 'knowledge' ? 'on' : ''} onClick={() => setView('knowledge')}>🧠 What they know</button>
      </div>
      {view === 'knowledge'
        ? <Knowledge properties={properties} />
        : <Questions key={view} status={view === 'waiting' ? 'needs_answer' : 'answered'} onChanged={refreshCount} />}
    </div>
  );
}

function fmtWhen(d) { return new Date(d).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }

function Questions({ status, onChanged }) {
  const [rows, setRows] = useState(null);
  const [drafts, setDrafts] = useState({}); // id -> { answer, scope, open }
  const [msg, setMsg] = useState('');
  const waiting = status === 'needs_answer';

  const load = () => api.teachQuestions(status).then((r) => setRows(r.questions)).catch((e) => setMsg(e.message));
  useEffect(() => {
    load();
    // Todd re-tries waiting questions in the background after you teach it — pick those up.
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
    // eslint-disable-next-line
  }, [status]);
  const setDraft = (id, patch) => setDrafts((d) => ({ ...d, [id]: { scope: 'property', answer: '', ...d[id], ...patch } }));

  async function teach(q) {
    const d = drafts[q.id] || {};
    if (!(d.answer || '').trim()) return;
    try {
      const r = await api.teachAnswer(q.id, { answer: d.answer, scope: d.scope || 'property' });
      setMsg(q.discount
        ? (r.delivered ? 'Sent to the guest. It hasn’t been learnt as a rule.' : 'Sent: the guest will see it in their chat. It hasn’t been learnt as a rule.')
        : r.delivered ? 'Saved. Todd and Jeeves know this now, and the guest has been messaged.' : 'Saved. Todd and Jeeves know this now. The guest will see it next time they open the chat.');
      setDrafts((x) => ({ ...x, [q.id]: undefined }));
      await load(); onChanged();
    } catch (e) { setMsg((e.data && e.data.message) || e.message); }
  }
  // A discount request answered with the host's own price: the guest gets a link to accept and pay.
  async function sendOffer(q) {
    const d = drafts[q.id] || {};
    const cents = Math.round(Number(String(d.price || '').replace(/[^\d.]/g, '')) * 100);
    if (!(cents > 0)) return setMsg('Type your price for the stay in Rands.');
    try {
      const r = await api.teachOffer(q.id, { totalCents: cents, note: d.answer || '' });
      setMsg(r.delivered ? 'Offer sent: the guest can accept and pay it for the next 48 hours (also emailed to them).' : 'Offer sent: it shows in the guest’s chat with Todd, with an Accept button, for 48 hours.');
      setDrafts((x) => ({ ...x, [q.id]: undefined }));
      await load(); onChanged();
    } catch (e) { setMsg((e.data && e.data.message) || e.message); }
  }
  async function dismiss(q) {
    try { await api.teachDismiss(q.id); await load(); onChanged(); } catch (e) { setMsg(e.message); }
  }

  if (!rows) return <p className="muted small">Loading…</p>;
  return (
    <>
      {msg && <p className="small"><b>{msg}</b></p>}
      {rows.length === 0 && <p className="muted small">{waiting ? 'Nothing waiting. Todd and Jeeves have answered everything so far. 🎉' : 'No questions answered yet.'}</p>}
      {rows.map((q) => {
        const d = drafts[q.id] || {};
        const open = waiting || d.open;
        return (
          <section key={q.id} className="sp-card">
            <div className="muted small">{q.propertyName} · {fmtWhen(q.createdAt)}{q.guest ? ` · ${q.guest}` : ' · visitor'} · asked {q.agent || 'Todd'}{q.contact ? ` · 📇 ${q.contact}` : ''}</div>
            <div className="teach-q">“{q.question}”</div>
            {!waiting && <div className="msg-preview small"><b>{q.agent || 'Todd'}:</b> {q.answer}</div>}
            {open ? (
              <>
                <textarea className="msg-tpl-body" rows={3} autoFocus={!waiting}
                  placeholder={q.discount ? 'Your reply to this guest: yes, no, or a counter-offer' : waiting ? 'Your answer: Todd and Jeeves will use it for every guest from now on' : 'The correct answer'}
                  value={d.answer || ''} onChange={(e) => setDraft(q.id, { answer: e.target.value })} />
                <div className="msg-send-row">
                  {q.discount ? <span className="muted small">💸 Price offer</span> : (
                  <select value={d.scope || (q.propertyId ? 'property' : 'all')} onChange={(e) => setDraft(q.id, { scope: e.target.value })}>
                    {q.propertyId && <option value="property">Applies to {q.propertyName}</option>}
                    <option value="all">Applies to all my properties</option>
                  </select>)}
                  <span>
                    {waiting
                      ? <button className="secondary" onClick={() => dismiss(q)} title="Spam or not worth answering">Dismiss</button>
                      : <button className="secondary" onClick={() => setDraft(q.id, { open: false })}>Cancel</button>}{' '}
                    <button disabled={!(d.answer || '').trim()} onClick={() => teach(q)}>{q.discount ? '✉️ Reply to guest' : '🧠 Teach them'}</button>
                  </span>
                </div>
                {q.discount && <p className="muted small">A discount request. Your reply goes to this guest only; Todd won’t learn it or offer it to anyone else.</p>}
                {q.discount && q.unitId && q.checkIn && q.checkOut && (
                  <div className="msg-send-row" style={{ marginTop: 6 }}>
                    <span className="small">
                      {q.offered ? <>Guest offered <b>{q.offered}</b>. </> : null}
                      {q.quotedCents != null ? <>Our price <b>R{Math.round(q.quotedCents / 100).toLocaleString('en-ZA')}</b>. </> : null}
                      Offer them:{' '}
                      <input type="text" inputMode="decimal" placeholder="R price for the stay" style={{ width: 150 }}
                        value={d.price || ''} onChange={(e) => setDraft(q.id, { price: e.target.value })} />
                    </span>
                    <button disabled={!String(d.price || '').trim()} onClick={() => sendOffer(q)}>💸 Send offer</button>
                  </div>
                )}
                {q.discount && q.unitId && q.checkIn && <p className="muted small">Your price is for the stay ({q.checkIn} to {q.checkOut}), before the refundable deposit. The guest gets an Accept button to pay it by card or EFT within 48 hours; your message above (optional) goes with it. Nothing is blocked until they pay.</p>}
                {q.fromSearch && <p className="muted small">Asked in the front-page chat with Todd. Your answer shows in their chat{q.contact && q.contact.includes('@') ? ' and is emailed to them' : q.contact ? '; they left a number, so you can also WhatsApp them' : ''}.</p>}
                {q.hasBooking && <p className="muted small">This guest has a booking — your answer is also sent to their messages.</p>}
              </>
            ) : (
              <button className="mini" onClick={() => setDraft(q.id, { open: true })}>✏️ Correct this answer</button>
            )}
          </section>
        );
      })}
    </>
  );
}

function Knowledge({ properties }) {
  const [rows, setRows] = useState(null);
  const [filter, setFilter] = useState('');
  const [nw, setNw] = useState({ question: '', answer: '', propertyId: '' });
  const [msg, setMsg] = useState('');
  const flash = (t) => { setMsg(t); setTimeout(() => setMsg(''), 1600); };

  const load = () => api.listKnowledge().then((r) => setRows(r.entries)).catch((e) => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const edit = (id, patch) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch, dirty: true } : r)));

  async function add() {
    if (!nw.question.trim() || !nw.answer.trim()) { setMsg('Add both a question and an answer.'); return; }
    try { await api.createKnowledge({ ...nw, propertyId: nw.propertyId || null }); setNw({ question: '', answer: '', propertyId: nw.propertyId }); await load(); flash('Saved.'); }
    catch (e) { setMsg((e.data && e.data.message) || e.message); }
  }
  async function save(r) {
    if (!r.dirty) return;
    try { await api.updateKnowledge(r.id, { question: r.question, answer: r.answer, propertyId: r.propertyId || null }); await load(); flash('Saved.'); }
    catch (e) { setMsg((e.data && e.data.message) || e.message); }
  }
  async function remove(r) {
    if (!window.confirm('Delete this answer? Todd and Jeeves will stop using it.')) return;
    try { await api.deleteKnowledge(r.id); await load(); } catch (e) { setMsg(e.message); }
  }

  const PropSelect = ({ value, onChange }) => (
    <select value={value || ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">All my properties</option>
      {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
  const shown = (rows || []).filter((r) => !filter || (filter === 'all' ? !r.propertyId : r.propertyId === filter));

  return (
    <>
      <p className="muted small">They also read your listing details (descriptions, check-in times, parking, backup power, policies) — add here anything guests ask that those don’t cover. {msg && <b>{msg}</b>}</p>
      <section className="sp-card">
        <input className="sp-name" placeholder="Question, e.g. Is there a pool?" value={nw.question} onChange={(e) => setNw({ ...nw, question: e.target.value })} />
        <textarea className="msg-tpl-body" rows={3} placeholder="Answer, e.g. Yes — a heated rooftop pool, open 7am–9pm." value={nw.answer} onChange={(e) => setNw({ ...nw, answer: e.target.value })} />
        <div className="msg-send-row">
          <PropSelect value={nw.propertyId} onChange={(v) => setNw({ ...nw, propertyId: v })} />
          <button onClick={add}>➕ Teach them</button>
        </div>
      </section>

      {rows && rows.length > 0 && (
        <div className="msg-sched-row" style={{ marginBottom: 10 }}>
          <span className="msg-lbl">Show</span>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">Everything ({rows.length})</option>
            <option value="all">For all properties</option>
            {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
      )}
      {!rows ? <p className="muted small">Loading…</p> : shown.length === 0 ? <p className="muted small">Nothing here yet.</p> : shown.map((r) => (
        <section key={r.id} className="sp-card">
          <div className="sp-top">
            <input className="sp-name" value={r.question} onChange={(e) => edit(r.id, { question: e.target.value })} onBlur={() => save(r)} />
            <button className="del" title="Delete" onClick={() => remove(r)}>🗑</button>
          </div>
          <textarea className="msg-tpl-body" rows={2} value={r.answer} onChange={(e) => edit(r.id, { answer: e.target.value })} onBlur={() => save(r)} />
          <PropSelect value={r.propertyId} onChange={(v) => { const next = { ...r, propertyId: v || null, dirty: true }; edit(r.id, { propertyId: v || null }); save(next); }} />
        </section>
      ))}
    </>
  );
}
