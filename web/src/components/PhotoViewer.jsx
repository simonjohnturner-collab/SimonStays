import { useEffect, useRef, useState } from 'react';

// Full-screen photo viewer for reports, like the listing photos: ‹ › arrows,
// a "3 / 12" counter, ← → and Esc on a keyboard, and swipe on a phone.
// urls: every photo in order; index: the one tapped.
export default function PhotoViewer({ urls, index = 0, onClose }) {
  const [i, setI] = useState(Math.min(Math.max(0, index), urls.length - 1));
  const n = urls.length;
  const go = (step) => setI((x) => (x + step + n) % n);
  const touch = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowRight' && n > 1) go(1);
      else if (e.key === 'ArrowLeft' && n > 1) go(-1);
    };
    window.addEventListener('keydown', onKey, true); // first, so Esc doesn't also close the panel behind
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey, true); document.body.style.overflow = prevOverflow; };
  }, [n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Have the next and previous photos ready so arrowing through is instant.
  useEffect(() => {
    if (n < 2) return;
    [urls[(i + 1) % n], urls[(i - 1 + n) % n]].forEach((u) => { const im = new Image(); im.src = u; });
  }, [i, n, urls]);

  const onTouchStart = (e) => { const t = e.touches[0]; touch.current = { x: t.clientX, y: t.clientY }; };
  const onTouchEnd = (e) => {
    const s = touch.current; touch.current = null;
    if (!s || n < 2) return;
    const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
  };

  if (!n) return null;
  return (
    <div className="photo-viewer" onClick={onClose} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} role="dialog" aria-label="Photos">
      <img key={urls[i]} src={urls[i]} alt={`Photo ${i + 1} of ${n}`} onClick={(e) => e.stopPropagation()} />
      {n > 1 && <div className="pv-count">{i + 1} / {n}</div>}
      <button type="button" className="pv-close" onClick={(e) => { e.stopPropagation(); onClose(); }} aria-label="Close">×</button>
      {n > 1 && <>
        <button type="button" className="pv-nav prev" onClick={(e) => { e.stopPropagation(); go(-1); }} aria-label="Previous photo">‹</button>
        <button type="button" className="pv-nav next" onClick={(e) => { e.stopPropagation(); go(1); }} aria-label="Next photo">›</button>
      </>}
    </div>
  );
}
