import { photoUrl } from '../api.js';

// The guests' damage reports for a stay, shown with its clean (live view and the
// submitted clean report). Photos open full size; each links to the full report.
const fmt = (d) => new Date(d).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Johannesburg' });

export default function GuestReports({ reports, onOpen, onZoom }) {
  if (!reports || !reports.length) return null;
  return (
    <section className="gr-card">
      <div className="gr-head"><b>🧾 Reported by the guest</b><span className="muted small">{reports.length} report{reports.length > 1 ? 's' : ''} for this stay</span></div>
      {reports.map((r) => (
        <div key={r.id} className="gr-item">
          <div className="small muted">{r.submitterName || 'Guest'} · {fmt(r.createdAt)}{r.bookingRef ? ` · ref ${r.bookingRef}` : ''}{r.status === 'resolved' ? ' · ✓ resolved' : ''}</div>
          <ol className="gr-issues">{r.issues.map((t, i) => <li key={i}>{t}</li>)}</ol>
          {r.photos && r.photos.length > 0 && (
            <div className="gr-thumbs">
              {r.photos.map((p) => (
                <button key={p.id} type="button" onClick={() => (onZoom ? onZoom(p.id, r.photos) : window.open(photoUrl(p.id), '_blank'))}>
                  <img src={`${photoUrl(p.id)}?w=320`} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {onOpen && <button type="button" className="mini" onClick={() => onOpen(r.id)}>Open the damage report →</button>}
        </div>
      ))}
    </section>
  );
}
