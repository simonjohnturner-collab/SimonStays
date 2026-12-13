import { createContext, useContext, useEffect, useState } from 'react';
import { api, setToken, getToken } from './api.js';

const AuthCtx = createContext(null);
const ADMIN_TOKEN_KEY = 'staysync_admin_token'; // the admin's own token, stashed while impersonating

// One sign-in for both sides: signed in to hosting means signed in on the
// travelling side of this browser too, so that side never shows "Sign in"
// while hosting is open. Not while an admin is impersonating someone.
function keepGuest(g) {
  if (g && g.token) try { localStorage.setItem('ss_guest', JSON.stringify({ token: g.token, account: g.account })); } catch { /* ignore */ }
}
async function pairGuest() {
  try {
    if (localStorage.getItem('ss_guest') || localStorage.getItem(ADMIN_TOKEN_KEY)) return;
    const r = await api.guestSession();
    if (r && r.token) localStorage.setItem('ss_guest', JSON.stringify({ token: r.token, account: r.account }));
  } catch { /* separate travelling password: the travelling side will end this session on its next visit */ }
}

export function AuthProvider({ children }) {
  const [host, setHost] = useState(null);
  const [loading, setLoading] = useState(true);
  // We're impersonating iff the admin's own token is stashed away.
  const [impersonating, setImpersonating] = useState(() => !!localStorage.getItem(ADMIN_TOKEN_KEY));

  useEffect(() => {
    if (!getToken()) { setLoading(false); return; }
    api.me()
      .then((r) => { setHost(r.host); pairGuest(); })
      .catch(() => logout())
      .finally(() => setLoading(false));
  }, []);

  // Another tab (here or on the travelling side) signing out signs this one out;
  // signing in there (including saving a reset password) signs this one in.
  // Only a removed session counts as signing out: a tab that is itself signed
  // out never clears anything, so it can't undo a sign-in made in another tab.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== null && e.key !== 'staysync_token' && e.key !== 'ss_guest') return;
      const signedInHere = !!getToken();
      const hostTok = localStorage.getItem('staysync_token');
      if (signedInHere && (!hostTok || !localStorage.getItem('ss_guest'))) { logout(); window.location.replace('/hosting/'); return; }
      if (!signedInHere && hostTok) window.location.replace('/hosting/');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  async function login(email, password) {
    const r = await api.login(email, password);
    setToken(r.token); keepGuest(r.guest); setHost(r.host); pairGuest();
  }
  async function register(email, password, name, referredBy) {
    const r = await api.register(email, password, name, referredBy);
    setToken(r.token); keepGuest(r.guest); setHost(r.host); pairGuest();
  }
  // A hosting session made elsewhere (e.g. "Start hosting with this account").
  async function adopt(token) {
    setToken(token);
    const r = await api.me();
    setHost(r.host); pairGuest();
  }
  // Signing out of hosting signs out of the travelling side too.
  function logout() {
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    try { localStorage.removeItem('ss_guest'); } catch { /* ignore */ }
    setToken(null); setHost(null);
  }

  // Admin: sign in as another host. Stash our own token so we can come back,
  // switch to the host's token, then reload so every view refetches as them.
  async function impersonate(hostId) {
    const mine = getToken();
    const r = await api.adminImpersonate(hostId);
    if (mine) localStorage.setItem(ADMIN_TOKEN_KEY, mine);
    setToken(r.token);
    window.location.reload();
  }
  function stopImpersonating() {
    const mine = localStorage.getItem(ADMIN_TOKEN_KEY);
    if (mine) setToken(mine);
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    window.location.reload();
  }

  return (
    <AuthCtx.Provider value={{ host, loading, login, register, adopt, logout, impersonating, impersonate, stopImpersonating }}>
      {children}
    </AuthCtx.Provider>
  );
}

export const useAuth = () => useContext(AuthCtx);
