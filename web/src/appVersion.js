// Keeps open tabs on the latest deploy. The app loads its code once, so a tab
// left open (phones keep them for days) carries on running the old version
// after a deploy. We ask the server which build is current when the tab comes
// back into view and every 10 minutes; if it's newer, the next in-app
// navigation loads that page fresh instead (never mid-typing).
const BASE = window.location.pathname.startsWith('/hosting') ? '/hosting' : '';
const BUILD_RE = /assets\/index-[\w-]+\.js/;

const loadedScript = document.querySelector('script[type="module"][src*="assets/index-"]');
const loaded = loadedScript ? (loadedScript.getAttribute('src').match(BUILD_RE) || [])[0] : null;
let stale = false;

async function check() {
  if (!loaded || stale) return;
  try {
    const r = await fetch(`${BASE}/`, { cache: 'no-store' });
    if (!r.ok) return;
    const live = ((await r.text()).match(BUILD_RE) || [])[0];
    if (live && live !== loaded) stale = true;
  } catch { /* offline: try again later */ }
}

// True once a newer build is live; navigate() then does a full page load.
export function isStale() { return stale; }

if (loaded) {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  setInterval(() => { if (document.visibilityState === 'visible') check(); }, 10 * 60 * 1000);
  check();
}
