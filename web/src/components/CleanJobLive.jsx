import { useEffect, useState } from 'react';
import { api, photoUrl } from '../api.js';
import GuestReports from './GuestReports.jsx';
import PhotoViewer from './PhotoViewer.jsx';

// One clean, live, as the cleaner fills in her report (from the Cleaners tab):
// arrival, every question with her answer (typed answers also in English), photos
// as she takes them, the follow-up questions and her replies, and her own questions.
// Refreshes every 10 seconds until the report is submitted.
const hm = (t) => (t ? new Date(t).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' }) : '');
const show = (v) => (v === true ? 'Yes' : v === false ? 'No' : v == null || v === '' ? null : String(v));
const STATE = { done: ['Complete', 'cl-done'], part: ['In progress', 'cl-part'], todo: ['Not started', 'cl-todo'], opt: ['Optional', 'cl-opt'] };
const GUESTS = { no: 'No guests there', packing: 'Guests still there, packing to leave', simon: 'Guests still there: you were asked to speak to them' };

export default function CleanJobLive({ jobKey, onClose, onOpenReport }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState(null); // { ids, i }: photos open in the viewer
  const [clearing, setClearing] = useState(false);
  const [tick, setTick] = useState(0); // bumped to reload straight away
  useEffect(() => {
    let live = true;
    const load = () => api.cleaningJob(jobKey).then((x) => { if (live) { setD(x); setErr(''); } }).catch((e) => { if (live) setErr((e.data && e.data.message) || e.message); });
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 10000);
    return () => { live = false; clearInterval(t); };
  }, [jobKey, tick]);

  // The report is in: open the submitted report (the same one as in Reports) in its place.
  useEffect(() => { if (d && d.submissionId) onOpenReport(d.submissionId, d.job && d.job.date); }, [d && d.submissionId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!d) return <div className="invoices-view"><header className="topbar"><span className="host">Clean</span><div className="spacer" /><button className="ghost" onClick={() => onClose()}>← Cleaning</button></header><div className="cl-wrap">{err ? <div className="msg-warn">{err}</div> : <p className="muted">Loading…</p>}</div></div>;

  const j = d.job, a = d.arrival || {}, draft = d.draft || {};
  const answers = draft.answers || {};
  const fields = new Map((draft.fields || []).map((f) => [f.id, f]));
  const photosBy = {};
  (d.photos || []).forEach((p) => { (photosBy[p.fieldId || ''] = photosBy[p.fieldId || ''] || []).push(p); });
  const fusBy = {};
  (d.followups || []).forEach((f) => { (fusBy[f.fieldId || ''] = fusBy[f.fieldId || ''] || []).push(f); });
  const general = fusBy[''] || [];
  const thumbs = (list) => (list && list.length ? (
    <div className="cl-thumbs">{list.map((p) => <button key={p.id} type="button" onClick={() => { const all = Object.values(photosBy).flat(); setZoom({ ids: all.map((x) => x.id), i: Math.max(0, all.indexOf(p)) }); }}><img src={`${photoUrl(p.id)}?w=320`} alt="" loading="lazy" /></button>)}</div>
  ) : null);
  const followup = (f) => (f.kind === 'help' ? (
    <div key={f.id} className="cl-fu cl-help">
      <div><b>🔧 Suggested fix</b> ({f.item}: {f.problem})</div>
      <div className="cl-pre">{f.textEn}</div>
      {f.answer ? <div className="cl-fu-a">↳ {f.answerEn || f.answer}</div> : <div className="muted small">Waiting: is it fixed?</div>}
    </div>
  ) : f.kind === 'issue' ? (
    <div key={f.id} className="cl-fu cl-issue">
      <div><b>🛠️ Logged for you to repair:</b> {f.summary}</div>
      {f.reportId && <button className="mini" onClick={() => onOpenReport(f.reportId)}>Open the damage report →</button>}
    </div>
  ) : (
    <div key={f.id} className="cl-fu">
      <div><b>💬 Follow-up:</b> {f.questionEn || f.question}</div>
      {thumbs(photosBy[`fu_${f.id}`])}
      {f.answer ? <div className="cl-fu-a">↳ {f.answerEn || f.answer}{f.answerEn && f.answerEn !== f.answer ? <div className="muted small">In her words: {f.answer}</div> : null}</div>
        : <div className="muted small">Waiting for her reply…</div>}
    </div>
  ));
  const done = (draft.sections || []).filter((s) => s.state === 'done').length;
  const total = (draft.sections || []).filter((s) => s.state !== 'opt').length;

  return (
    <div className="invoices-view">
      <header className="topbar">
        <button className="ghost um-back" onClick={() => onClose(j.date)} aria-label="Back to cleaning">←</button>
        <span className="host um-title">{j.place} · {j.cleaner || 'No cleaner'}</span>
        <div className="spacer" />
        <button className="ghost um-backw" onClick={() => onClose(j.date)}>← Cleaning</button>
      </header>
      <div className="cl-wrap">
        <section className="cl-card">
          <div className="cl-top">
            <div>
              <b>{j.label}</b> · {j.date} · start {j.time}
              {j.guestName && <div className="muted small">Guest: {j.guestName}</div>}
              {(j.notes || []).map((n, i) => <div key={i} className="muted small">📋 {n}</div>)}
            </div>
            <div className="cl-live">{d.submissionId ? '✅ Submitted' : a.arrivedAt ? '🟢 Live' : '⏳ Not arrived'}<div className="muted small">updates every 10 s</div></div>
          </div>
          <div className="cl-facts">
            <span>{a.arrivedAt ? `Arrived ${hm(a.arrivedAt)}` : a.alertedAt ? '🔴 Not arrived (you were alerted)' : a.nudgedAt ? '🟠 Late: she was asked if all is well' : 'Not arrived yet'}</span>
            {a.condition && <span>Unit on arrival: <b>{a.condition}</b></span>}
            {a.guests && <span>{GUESTS[a.guests] || a.guests}</span>}
            {a.lang && <span>🌐 {a.lang.name}</span>}
            {d.draftAt && <span>Last update {hm(d.draftAt)}</span>}
            {total > 0 && <span>{done} of {total} sections complete</span>}
          </div>
          {thumbs(photosBy.arrival_photos)}
          {d.submissionId && <button className="mini" onClick={() => onOpenReport(d.submissionId, j.date)}>Open the submitted report →</button>}
          {!d.submissionId && draft.sections && (
            <div style={{ marginTop: 10 }}>
              <button className="mini" disabled={clearing} onClick={async () => {
                if (!window.confirm(`Clear ${j.cleaner || 'the cleaner'}'s report for this clean?\n\nHer answers, follow-up questions and report photos are deleted, and her phone starts the form again from blank. Her arrival and arrival photos stay.`)) return;
                setClearing(true);
                try { await api.clearJobReport(j.key); setTick((x) => x + 1); }
                catch (e) { window.alert((e.data && e.data.message) || e.message); }
                setClearing(false);
              }}>{clearing ? 'Clearing…' : '🗑 Clear report: she starts again'}</button>
            </div>
          )}
        </section>

        <GuestReports reports={d.guestReports} onZoom={(id, list) => setZoom({ ids: list.map((x) => x.id), i: Math.max(0, list.findIndex((x) => x.id === id)) })} onOpen={(id) => onOpenReport(id, j.date)} />
        {general.length > 0 && <section className="cl-card">{general.map(followup)}</section>}

        {!draft.sections ? <p className="muted">She hasn’t started the report yet.</p> : draft.sections.map((s, si) => {
          const [label, cls] = STATE[s.state] || [s.state, ''];
          return (
            <section key={si} className="cl-card">
              <div className="cl-sec"><b>{s.name}</b><span className={`cl-pill ${cls}`}>{label}</span></div>
              {(s.fieldIds || []).map((id) => {
                const f = fields.get(id);
                if (!f) return null;
                const v = show(answers[id]);
                const en = v && d.english && d.english[v.trim()] && d.english[v.trim()] !== v.trim() ? d.english[v.trim()] : null;
                const ph = photosBy[id];
                if (f.type === 'photos' && !ph && !fusBy[id]) return <div key={id} className="cl-row empty"><span>{f.label}</span><span className="muted small">no photos yet</span></div>;
                if (f.type !== 'photos' && !v && !fusBy[id]) return <div key={id} className="cl-row empty"><span>{f.label}</span><span className="muted small">—</span></div>;
                return (
                  <div key={id} className="cl-row">
                    <span>{f.label}</span>
                    <span className="cl-ans">
                      {f.type === 'photos' ? (ph ? `${ph.length} photo${ph.length > 1 ? 's' : ''}` : '') : (en || v)}
                      {en && <div className="muted small">In her words: {v}</div>}
                    </span>
                    {thumbs(ph)}
                    {(fusBy[id] || []).map(followup)}
                  </div>
                );
              })}
            </section>
          );
        })}

        {(d.questions || []).length > 0 && (
          <section className="cl-card">
            <b>Questions she asked</b>
            {d.questions.map((m, i) => <div key={i} className={`cl-q ${m.role}`}>{m.role === 'cleaner' ? '🙋 ' : '🤖 '}{m.text}<span className="muted small"> {hm(m.at)}</span></div>)}
          </section>
        )}
      </div>
      {zoom && <PhotoViewer urls={zoom.ids.map((id) => photoUrl(id))} index={zoom.i} onClose={() => setZoom(null)} />}
    </div>
  );
}
