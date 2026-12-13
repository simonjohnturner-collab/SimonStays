import { useState } from 'react';
import { useAuth } from '../auth.jsx';
import { api } from '../api.js';
import { GUEST_SITE } from '../router.js';
import PasswordInput from './PasswordInput.jsx';

// The guest session from the travelling side (same domain when served at /hosting).
function readGuest() {
  try { const s = JSON.parse(localStorage.getItem('ss_guest') || 'null'); return s && s.token ? s : null; } catch { return null; }
}

export default function Login() {
  const { login, register, adopt } = useAuth();
  const guest = readGuest();
  // "Switch to hosting" / "Become a host" lands here with ?signup — start on register.
  const [mode, setMode] = useState(() => (/[?&]signup\b/.test(window.location.search) ? 'register' : 'login'));
  const [email, setEmail] = useState(guest?.account?.email || '');
  const [password, setPassword] = useState('');
  const [name, setName] = useState(guest?.account?.name || '');
  const [referredBy, setReferredBy] = useState(guest?.account?.referredBy || '');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState('');

  async function forgot() {
    setErr(''); setSent('');
    if (!email.trim()) { setErr('Type your email above first, then press Forgot your password.'); return; }
    setBusy(true);
    try { await api.forgotPassword(email.trim()); setSent(email.trim()); }
    catch (ex) { setErr((ex.data && ex.data.message) || 'Something went wrong. Please try again.'); }
    finally { setBusy(false); }
  }

  async function submit(e) {
    e.preventDefault();
    setErr(''); setBusy(true);
    try {
      if (mode === 'login') await login(email, password);
      else await register(email, password, name, referredBy);
    } catch (ex) {
      setErr(prettyError(ex));
    } finally { setBusy(false); }
  }

  // One account: a signed-in traveller opens hosting with the same login.
  async function startHosting() {
    setErr(''); setBusy(true);
    try {
      const r = await api.becomeHost(guest.token);
      adopt(r.token);
    } catch (ex) {
      if (ex.message === 'host_exists') { setMode('login'); setEmail(guest.account?.email || ''); }
      setErr((ex.data && ex.data.message) || prettyError(ex));
    } finally { setBusy(false); }
  }

  return (
    <div className="center">
      <div className="card auth">
        <div className="brand">Simon<span>Stays</span></div>
        <p className="muted small">Hosting: your calendar, listings, guests and payouts in one place.</p>

        {guest && (
          <div className="auth-guest">
            <p>You’re signed in to SimonStays as <b>{guest.account?.email}</b>.</p>
            <button type="button" disabled={busy} onClick={startHosting}>{busy ? '…' : 'Start hosting with this account'}</button>
            <p className="muted small">Already host with a different password? Sign in below.</p>
          </div>
        )}

        <form onSubmit={submit} className="auth-form">
          {mode === 'register' && (
            <input placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
          )}
          <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <PasswordInput placeholder="Password (min 8 chars)" value={password} onChange={(e) => setPassword(e.target.value)} required />
          {mode === 'register' && (
            <input placeholder="Referred by (optional): who told you about SimonStays?" value={referredBy} onChange={(e) => setReferredBy(e.target.value)} maxLength={120} />
          )}

          {err && <div className="error">{err}</div>}
          {sent && <div className="muted small">If <b>{sent}</b> has an account, a reset link is on its way. It works for one hour. Please check your spam folder too.</div>}
          <button disabled={busy} type="submit" className={guest ? 'secondary' : ''}>{busy ? '…' : mode === 'login' ? 'Log in' : 'Create hosting account'}</button>
        </form>

        <div className="muted small switch">
          {mode === 'login'
            ? <>New to hosting? <a onClick={() => setMode('register')}>Create an account</a></>
            : <>Have an account? <a onClick={() => setMode('login')}>Log in</a></>}
        </div>
        {mode === 'login' && <div className="muted small switch"><a onClick={forgot}>Forgot your password?</a></div>}
        <div className="muted small switch"><a href={GUEST_SITE + '/'}>← Back to travelling</a></div>
      </div>
    </div>
  );
}

function prettyError(ex) {
  const map = {
    invalid_credentials: 'Wrong email or password.',
    email_taken: 'That email is already registered.',
    password_too_short: 'Password must be at least 8 characters.',
    email_and_password_required: 'Email and password are required.',
    email_unverified: 'Please confirm your email first. Check your inbox for our link.',
    host_exists: 'You already have a hosting account. Sign in with your hosting password.',
  };
  return map[ex.message] || ex.message || 'Something went wrong.';
}
