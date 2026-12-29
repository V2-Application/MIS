import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { Eye, EyeOff, Lock, User, Mail, CheckCircle2, ArrowRight } from 'lucide-react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { forgotPassword } from '../services/api';
import * as sfx from '../lib/sfx';
import { useMotionPrefs } from '../lib/motionPrefs';
import ThemeToggle from '../components/hud/ThemeToggle';
import BrandPanel from '../components/landing/BrandPanel';
import useIntro from '../components/landing/useIntro';
import { CardHeader, ErrorNote, Field, Spinner, INPUT, PRIMARY, LINK, ICON_BTN } from '../components/landing/SignInFrame';
import '../components/landing/signin.css';

/* Sign-in (redesigned 29-Dec-2026): a V2-red brand panel with a morphing garment
   (components/landing/BrandPanel) beside a plain, large-type form. The panel slides in from the left
   and the form from the right; after a successful sign-in they part again, then the app opens. */

const LEAVE_MS = 520;   // just under the 0.55 s closing animation in signin.css

const authApi = axios.create({ baseURL: '/api/auth', withCredentials: true });

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPw,   setShowPw]   = useState(false);
  const [loading,  setLoading]  = useState(false);
  const [error,    setError]    = useState('');

  // Change-password state (shown when must_change_password = true)
  const [mustChange,   setMustChange]   = useState(false);
  const [newPassword,  setNewPassword]  = useState('');
  const [newPassword2, setNewPassword2] = useState('');
  const [showNewPw,    setShowNewPw]    = useState(false);
  const [changingPw,   setChangingPw]   = useState(false);

  // Forgot-password state
  const [forgotPw,       setForgotPw]       = useState(false);
  const [fpUsername,     setFpUsername]     = useState('');
  const [fpLoading,      setFpLoading]      = useState(false);
  const [fpError,        setFpError]        = useState('');
  const [fpSent,         setFpSent]         = useState(false);
  const [fpMaskedEmail,  setFpMaskedEmail]  = useState('');

  const { login: authLogin, refresh, user, token } = useAuth();
  // Presentation only: the same login() call, plus one soft chime once it resolves (silent
  // unless sound is on - lib/sfx).
  const login = async (u, p) => { const r = await authLogin(u, p); sfx.chime(); return r; };
  const navigate = useNavigate();
  const location = useLocation();
  const rawFrom = location.state?.from?.pathname;
  const from = (!rawFrom || rawFrom === '/unauthorized' || rawFrom === '/login') ? '/' : rawFrom;

  // Open the app. After a sign-in made on this page the two halves slide apart first; an existing
  // session (or no motion) goes straight through.
  const { motionOK } = useMotionPrefs();
  const [leaving, setLeaving] = useState(false);
  const submitted = useRef(false);
  const left = useRef(false);
  const leave = () => {
    if (left.current) return;
    if (!submitted.current || !motionOK) { navigate(from, { replace: true }); return; }
    left.current = true;
    setLeaving(true);
    setTimeout(() => navigate(from, { replace: true }), LEAVE_MS);
  };

  useEffect(() => {
    if (user && !user.must_change_password) leave();
  }, [user]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    submitted.current = true;
    try {
      const u = await login(username.trim(), password);
      if (u.must_change_password) {
        setMustChange(true);
      } else {
        leave();
      }
    } catch (err) {
      // err.response: the server's answer; otherwise a message from encrypting the password (loginCrypto.js).
      const msg = err.response?.data?.error || (!err.response && !err.request && err.message)
        || 'Login failed. Please try again.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (newPassword !== newPassword2) { setError('Passwords do not match'); return; }
    if (newPassword.length < 8) { setError('Password must be at least 8 characters'); return; }
    if (!/[A-Z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      setError('Password must contain at least one uppercase letter and one number');
      return;
    }
    setChangingPw(true);
    setError('');
    try {
      await authApi.post('/change-password', {
        current_password: password,
        new_password: newPassword,
      }, { headers: { Authorization: `Bearer ${token}` } });

      // Re-issue access token so it reflects must_change_password=0; the
      // useEffect on `user` will then navigate to the original `from` route
      // without forcing the user to log in again.
      await refresh();
      toast.success('Password changed.');
      setMustChange(false);
      setPassword('');
      setNewPassword('');
      setNewPassword2('');
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to change password');
    } finally {
      setChangingPw(false);
    }
  };

  // ── Presentation: opening reveal + chime (no effect on the sign-in logic) ──
  const intro = useIntro(motionOK);
  const userRef = useRef(null);

  useEffect(() => sfx.armUnlock(), []);                      // sound only after a gesture

  // When the opening reveal hands over, put focus in the username field - unless the
  // viewer already clicked into a field during it.
  useEffect(() => {
    if (!intro.playing && intro.shown && document.activeElement === document.body) {
      userRef.current?.focus({ preventScroll: true });
    }
  }, [intro.playing, intro.shown]);

  const view = forgotPw ? (fpSent ? 'fp-sent' : 'fp') : mustChange ? 'change' : 'signin';

  return (
    <div className={`si-root min-h-screen lg:grid lg:grid-cols-[minmax(0,58fr)_minmax(0,42fr)] ${leaving ? 'si-leaving' : intro.playing ? 'si-intro' : ''}`}>
      <div className="si-in-left hidden lg:sticky lg:top-0 lg:block lg:h-screen"><BrandPanel play={motionOK && !intro.playing} /></div>
      <div className="si-in-left lg:hidden"><BrandPanel compact play={motionOK && !intro.playing} /></div>

      <main className="si-in-right relative flex flex-col items-center justify-center px-5 pb-10 pt-8 sm:px-10 lg:min-h-screen lg:py-16">
        <div className="absolute right-[20px] top-[20px] sm:right-[32px] sm:top-[32px]">
          <ThemeToggle />
        </div>

        <div className="mt-[48px] w-full max-w-[440px] lg:mt-0">
          <div>
            {/* MFA-ready: an OTP step slots in as one more view in this chain (e.g. a
                `mfaPending ? <CardHeader title="Verify code" /> + OTP form`
                branch between the sign-in and change-password views). CardHeader, ErrorNote,
                Field and the INPUT / PRIMARY classes are shared, so it only needs its form body. */}
            <div key={view} className="si-view">

              {/* ── Forgot Password Panel ── */}
              {forgotPw ? (
                <>
                  <CardHeader title="Reset password"
                    onBack={() => { setForgotPw(false); setFpSent(false); setFpError(''); setFpUsername(''); setFpMaskedEmail(''); }} />

                  {fpSent ? (
                    /* ── Success state ── */
                    <div className="flex flex-col items-center gap-4 py-2 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-full border border-success/40 bg-success/10">
                        <CheckCircle2 size={22} className="text-success" />
                      </div>
                      <div>
                        <p className="text-[19px] font-semibold text-content">Check your email</p>
                        <p className="mt-2 text-[16px] leading-relaxed text-content-secondary">
                          {/* The server answers the same for every name (it never says whether an account
                              exists), so this is its neutral message, not "sent to <address>". */}
                          {fpMaskedEmail || 'If that username or email belongs to an active account, a password reset link has been sent to its email address. It expires in 1 hour.'}
                        </p>
                      </div>
                      <button
                        onClick={() => { setForgotPw(false); setFpSent(false); setFpUsername(''); setFpMaskedEmail(''); }}
                        className={`${PRIMARY} mt-3`}>
                        Back to sign in
                      </button>
                    </div>
                  ) : (
                    /* ── Form state ── */
                    <>
                      <p className="-mt-[18px] mb-[28px] text-[17px] leading-relaxed text-content-secondary">
                        Enter your username or email. We'll send a reset link to your registered email address.
                      </p>
                      {fpError && <ErrorNote>{fpError}</ErrorNote>}
                      <form onSubmit={async (e) => {
                        e.preventDefault();
                        const id = fpUsername.trim();
                        setFpError('');
                        // Cheap checks first — a malformed address should not cost a round trip.
                        // An unknown, disabled or email-less account gets the SAME reply as a real one
                        // (security review 03-Dec-2026) - the server never says which names exist.
                        if (!id) return setFpError('Enter your username or email address.');
                        if (id.includes('@') && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(id)) {
                          return setFpError('Enter a valid email address (e.g. name@company.com).');
                        }
                        setFpLoading(true);
                        try {
                          const { data } = await forgotPassword(id);
                          setFpMaskedEmail(data?.message || '');   // the server's neutral wording
                          setFpSent(true);
                        } catch (err) {
                          setFpError(err.response?.data?.error || 'Failed to send reset email. Please try again.');
                        } finally {
                          setFpLoading(false);
                        }
                      }} className="space-y-[24px]">
                        <Field id="lp-fp-user" label="Username or email" icon={Mail}>
                          <input id="lp-fp-user" type="text" required autoComplete="username"
                            className={INPUT}
                            placeholder="Enter username or email"
                            value={fpUsername} onChange={e => setFpUsername(e.target.value)} />
                        </Field>
                        <button type="submit" disabled={fpLoading} aria-busy={fpLoading} className={PRIMARY}>
                          {fpLoading ? <><Spinner /> Sending…</> : <>Send reset link <ArrowRight size={19} className="si-arrow" aria-hidden="true" /></>}
                        </button>
                      </form>
                    </>
                  )}
                </>

              /* ── Force Change Password Panel ── */
              ) : mustChange ? (
                <>
                  <CardHeader title="Set a new password">
                    Your password must be changed before you can continue.
                  </CardHeader>
                  {error && <ErrorNote>{error}</ErrorNote>}
                  <form onSubmit={handleChangePassword} className="space-y-[24px]">
                    <Field id="lp-new-pw" label="New password" icon={Lock}>
                      <input id="lp-new-pw" type={showNewPw ? 'text' : 'password'} required minLength={8}
                        className={`${INPUT} !pr-[52px]`}
                        placeholder="Min 8 chars, 1 uppercase, 1 number"
                        value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                      <button type="button" className={ICON_BTN}
                        aria-label={showNewPw ? 'Hide password' : 'Show password'} aria-pressed={showNewPw}
                        onClick={() => setShowNewPw(v => !v)}>
                        {showNewPw ? <EyeOff size={19} /> : <Eye size={19} />}
                      </button>
                    </Field>
                    <Field id="lp-new-pw2" label="Confirm password" icon={Lock}>
                      <input id="lp-new-pw2" type="password" required
                        className={INPUT}
                        placeholder="Repeat new password"
                        value={newPassword2} onChange={e => setNewPassword2(e.target.value)} />
                    </Field>
                    <button type="submit" disabled={changingPw} aria-busy={changingPw} className={PRIMARY}>
                      {changingPw ? <><Spinner /> Saving…</> : <>Set new password <ArrowRight size={19} className="si-arrow" aria-hidden="true" /></>}
                    </button>
                  </form>
                </>

              /* ── Normal Sign In Panel ── */
              ) : (
                <>
                  <CardHeader title="Sign in">
                    Your stores, your season – all in one place.
                  </CardHeader>
                  {error && <ErrorNote>{error}</ErrorNote>}
                  <form id="lp-signin" onSubmit={handleLogin} className="space-y-[24px]">
                    <Field id="lp-user" label="Username" icon={User}>
                      <input
                        id="lp-user" ref={userRef}
                        type="text" autoComplete="username" required
                        className={INPUT}
                        placeholder="Enter username"
                        value={username} onChange={e => setUsername(e.target.value)} />
                    </Field>
                    <Field id="lp-pw" label="Password" icon={Lock}>
                      <input
                        id="lp-pw"
                        type={showPw ? 'text' : 'password'} autoComplete="current-password" required
                        className={`${INPUT} !pr-[52px]`}
                        placeholder="Enter password"
                        value={password} onChange={e => setPassword(e.target.value)} />
                      <button type="button" className={ICON_BTN}
                        aria-label={showPw ? 'Hide password' : 'Show password'} aria-pressed={showPw}
                        onClick={() => setShowPw(v => !v)}>
                        {showPw ? <EyeOff size={19} /> : <Eye size={19} />}
                      </button>
                    </Field>
                    <div className="pt-1">
                      <button type="submit" disabled={loading} aria-busy={loading} className={PRIMARY}>
                        {loading
                          ? <><Spinner /> Signing in…</>
                          : <>Sign in <ArrowRight size={19} className="si-arrow" aria-hidden="true" /></>}
                      </button>
                    </div>
                    <div className="text-center">
                      <button type="button"
                        onClick={() => { setForgotPw(true); setError(''); }}
                        className={LINK}>
                        Forgot password?
                      </button>
                    </div>
                  </form>
                </>
              )}
            </div>
          </div>

          <p className="mt-[40px] text-center text-[14px] text-content-muted">
            V2 Retail Ltd. Internal use only.
          </p>
        </div>
      </main>
    </div>
  );
}
