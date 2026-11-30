import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { Eye, EyeOff, Lock, User, Mail, CheckCircle2, ArrowLeft } from 'lucide-react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { forgotPassword } from '../services/api';
import v2Logo from '../assets/v2-logo.png';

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

  const { login, refresh, user, token } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const rawFrom = location.state?.from?.pathname;
  const from = (!rawFrom || rawFrom === '/unauthorized' || rawFrom === '/login') ? '/' : rawFrom;

  useEffect(() => {
    if (user && !user.must_change_password) navigate(from, { replace: true });
  }, [user]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const u = await login(username.trim(), password);
      if (u.must_change_password) {
        setMustChange(true);
      } else {
        navigate(from, { replace: true });
      }
    } catch (err) {
      const msg = err.response?.data?.error || 'Login failed. Please try again.';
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

  return (
    <div className="relative min-h-screen bg-base flex items-center justify-center p-4 overflow-hidden">
      {/* Ambient brand wash — pure CSS, derived from tokens so it reads correctly
          in both themes without a second hardcoded palette. */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0
        bg-[radial-gradient(60rem_40rem_at_50%_-10%,rgb(var(--c-brand)/0.16),transparent_70%),radial-gradient(40rem_30rem_at_90%_110%,rgb(var(--c-accent)/0.10),transparent_70%)]" />
      <div className="relative w-full max-w-sm">

        {/* Logo */}
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center bg-white rounded-xl px-5 py-2.5 shadow-lg mb-4">
            <img src={v2Logo} alt="V2 Retail" className="h-8 w-auto object-contain" />
          </div>
          <h1 className="text-2xl font-bold text-brand tracking-tight mt-1">MIS Reporting System</h1>
        </div>

        <div className="bg-card border border-line rounded-xl p-6 shadow-xl">

          {/* ── Forgot Password Panel ── */}
          {forgotPw ? (
            <>
              <div className="flex items-center gap-2 mb-4">
                <button type="button" onClick={() => { setForgotPw(false); setFpSent(false); setFpError(''); setFpUsername(''); setFpMaskedEmail(''); }}
                  className="p-1 text-content-muted hover:text-content rounded transition">
                  <ArrowLeft size={14} />
                </button>
                <h2 className="text-sm font-semibold text-content">Reset Password</h2>
              </div>

              {fpSent ? (
                /* ── Success state ── */
                <div className="flex flex-col items-center text-center gap-3 py-4">
                  <div className="w-10 h-10 rounded-full bg-success/15 border border-success/30 flex items-center justify-center">
                    <CheckCircle2 size={18} className="text-success" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-content">Check your email</p>
                    <p className="text-[11px] text-content-secondary mt-1 leading-relaxed">
                      A password reset link has been sent to{' '}
                      <span className="text-content font-medium">{fpMaskedEmail || 'your registered email address'}</span>.
                      It expires in 1 hour.
                    </p>
                  </div>
                  <button
                    onClick={() => { setForgotPw(false); setFpSent(false); setFpUsername(''); setFpMaskedEmail(''); }}
                    className="mt-1 w-full py-2 px-4 rounded-lg text-xs font-medium bg-brand hover:bg-brand-hover text-white transition-colors">
                    Back to sign in
                  </button>
                </div>
              ) : (
                /* ── Form state ── */
                <>
                  <p className="text-[11px] text-content-secondary mb-4 leading-relaxed">
                    Enter your username or email. We'll send a reset link to your registered email address.
                  </p>
                  {fpError && (
                    <div className="mb-3 px-3 py-2 bg-danger/10 border border-danger/25 rounded-lg text-danger text-xs">
                      {fpError}
                    </div>
                  )}
                  <form onSubmit={async (e) => {
                    e.preventDefault();
                    const id = fpUsername.trim();
                    setFpError('');
                    // Cheap checks first — a malformed address should not cost a round trip.
                    // An UNKNOWN account is the server's call (it owns the user table) and
                    // comes back as a 404 that lands in fpError below; no mail is sent.
                    if (!id) return setFpError('Enter your username or email address.');
                    if (id.includes('@') && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(id)) {
                      return setFpError('Enter a valid email address (e.g. name@company.com).');
                    }
                    setFpLoading(true);
                    try {
                      const { data } = await forgotPassword(id);
                      setFpMaskedEmail(data?.email || '');
                      setFpSent(true);
                    } catch (err) {
                      setFpError(err.response?.data?.error || 'Failed to send reset email. Please try again.');
                    } finally {
                      setFpLoading(false);
                    }
                  }} className="space-y-3">
                    <div>
                      <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Username or Email</label>
                      <div className="relative">
                        <Mail size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
                        <input type="text" required autoComplete="username"
                          className="w-full bg-subtle border border-line rounded-lg pl-8 pr-3 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand/30 transition"
                          placeholder="Enter username or email"
                          value={fpUsername} onChange={e => setFpUsername(e.target.value)} />
                      </div>
                    </div>
                    <button type="submit" disabled={fpLoading}
                      className="w-full bg-brand hover:bg-brand-hover disabled:opacity-60 disabled:cursor-not-allowed text-white font-medium py-2 px-4 rounded-lg text-xs transition-colors">
                      {fpLoading ? 'Sending…' : 'Send Reset Link'}
                    </button>
                  </form>
                </>
              )}
            </>

          /* ── Force Change Password Panel ── */
          ) : mustChange ? (
            <>
              <h2 className="text-sm font-semibold text-content mb-1">Change Your Password</h2>
              <p className="text-[11px] text-content-secondary mb-4">Your password must be changed before you can continue.</p>
              {error && (
                <div className="mb-3 px-3 py-2 bg-danger/10 border border-danger/25 rounded-lg text-danger text-xs">
                  {error}
                </div>
              )}
              <form onSubmit={handleChangePassword} className="space-y-3">
                <div>
                  <label className="block text-[10.5px] font-medium text-content-secondary mb-1">New Password</label>
                  <div className="relative">
                    <Lock size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input type={showNewPw ? 'text' : 'password'} required minLength={8}
                      className="w-full bg-subtle border border-line rounded-lg pl-8 pr-8 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand/30 transition"
                      placeholder="Min 8 chars, 1 uppercase, 1 number"
                      value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                    <button type="button" tabIndex={-1}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-content-muted hover:text-content transition"
                      onClick={() => setShowNewPw(v => !v)}>
                      {showNewPw ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Confirm Password</label>
                  <div className="relative">
                    <Lock size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input type="password" required
                      className="w-full bg-subtle border border-line rounded-lg pl-8 pr-3 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand/30 transition"
                      placeholder="Repeat new password"
                      value={newPassword2} onChange={e => setNewPassword2(e.target.value)} />
                  </div>
                </div>
                <button type="submit" disabled={changingPw}
                  className="w-full mt-1 bg-brand hover:bg-brand-hover disabled:opacity-60 disabled:cursor-not-allowed text-white font-medium py-2 px-4 rounded-lg text-xs transition-colors">
                  {changingPw ? 'Saving…' : 'Set New Password'}
                </button>
              </form>
            </>

          /* ── Normal Sign In Panel ── */
          ) : (
            <>
              <h2 className="text-sm font-semibold text-content mb-4">Sign in</h2>
              {error && (
                <div className="mb-3 px-3 py-2 bg-danger/10 border border-danger/25 rounded-lg text-danger text-xs">
                  {error}
                </div>
              )}
              <form onSubmit={handleLogin} className="space-y-3">
                <div>
                  <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Username</label>
                  <div className="relative">
                    <User size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input
                      type="text" autoComplete="username" required
                      className="w-full bg-subtle border border-line rounded-lg pl-8 pr-3 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand/30 transition"
                      placeholder="Enter username"
                      value={username} onChange={e => setUsername(e.target.value)} />
                  </div>
                </div>
                <div>
                  <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Password</label>
                  <div className="relative">
                    <Lock size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input
                      type={showPw ? 'text' : 'password'} autoComplete="current-password" required
                      className="w-full bg-subtle border border-line rounded-lg pl-8 pr-8 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand/30 transition"
                      placeholder="Enter password"
                      value={password} onChange={e => setPassword(e.target.value)} />
                    <button type="button" tabIndex={-1}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-content-muted hover:text-content transition"
                      onClick={() => setShowPw(v => !v)}>
                      {showPw ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>
                <button type="submit" disabled={loading}
                  className="w-full mt-1 bg-brand hover:bg-brand-hover disabled:opacity-60 disabled:cursor-not-allowed text-white font-medium py-2 px-4 rounded-lg text-xs transition-colors">
                  {loading ? 'Signing in…' : 'Sign in'}
                </button>
                <div className="text-center pt-1">
                  <button type="button"
                    onClick={() => { setForgotPw(true); setError(''); }}
                    className="text-[11px] text-content-secondary hover:text-brand transition-colors">
                    Forgot password?
                  </button>
                </div>
              </form>
            </>
          )}
        </div>

        <p className="text-center text-xs text-content-muted mt-6">
          Internal use only · MIS Team
        </p>
      </div>
    </div>
  );
}
