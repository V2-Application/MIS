import React, { useState, useEffect } from 'react';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import { Eye, EyeOff, Lock, CheckCircle2, AlertCircle } from 'lucide-react';
import { resetPassword } from '../services/api';
import v2Logo from '../assets/v2-logo.png';

export default function ResetPassword() {
  const [searchParams]  = useSearchParams();
  const navigate        = useNavigate();
  const token           = searchParams.get('token');

  const [newPw,    setNewPw]    = useState('');
  const [confirm,  setConfirm]  = useState('');
  const [showPw,   setShowPw]   = useState(false);
  const [loading,  setLoading]  = useState(false);
  const [error,    setError]    = useState('');
  const [success,  setSuccess]  = useState(false);

  useEffect(() => {
    if (!token) setError('Invalid or missing reset token. Please request a new link.');
  }, [token]);

  // Auto-redirect to login 5 seconds after success
  useEffect(() => {
    if (!success) return;
    const t = setTimeout(() => navigate('/login', { replace: true }), 5000);
    return () => clearTimeout(t);
  }, [success, navigate]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (newPw !== confirm)   { setError('Passwords do not match'); return; }
    if (newPw.length < 8)    { setError('Password must be at least 8 characters'); return; }
    if (!/[A-Z]/.test(newPw) || !/[0-9]/.test(newPw)) {
      setError('Must contain at least one uppercase letter and one number');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await resetPassword(token, newPw);
      setSuccess(true);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to reset password. Please request a new link.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 flex items-center justify-center p-4">
      <div className="w-full max-w-sm">

        {/* Logo */}
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center bg-white rounded-xl px-5 py-2.5 shadow-lg mb-4">
            <img src={v2Logo} alt="V2 Retail" className="h-8 w-auto object-contain" />
          </div>
          <h1 className="text-2xl font-bold text-blue-400 tracking-tight mt-1">MIS Reporting System</h1>
        </div>

        <div className="bg-white/[0.04] border border-white/[0.08] rounded-xl p-6 shadow-2xl backdrop-blur-sm">

          {success ? (
            /* ── Success ── */
            <div className="flex flex-col items-center text-center gap-3 py-4">
              <div className="w-12 h-12 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                <CheckCircle2 size={22} className="text-emerald-400" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">Password Updated</p>
                <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
                  Your password has been reset successfully.<br />
                  Redirecting to login in 5 seconds…
                </p>
              </div>
              <Link to="/login"
                className="mt-2 w-full py-2 px-4 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white transition-colors text-center block">
                Sign in now
              </Link>
            </div>

          ) : !token ? (
            /* ── Invalid token ── */
            <div className="flex flex-col items-center text-center gap-3 py-4">
              <div className="w-10 h-10 rounded-full bg-red-500/15 border border-red-500/30 flex items-center justify-center">
                <AlertCircle size={18} className="text-red-400" />
              </div>
              <div>
                <p className="text-xs font-semibold text-white">Invalid Reset Link</p>
                <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                  This link is invalid or has expired. Please request a new one.
                </p>
              </div>
              <Link to="/login"
                className="mt-1 w-full py-2 px-4 rounded-lg text-xs font-medium border border-white/[0.10] text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors text-center block">
                Back to sign in
              </Link>
            </div>

          ) : (
            /* ── Form ── */
            <>
              <h2 className="text-sm font-semibold text-white mb-1">Set New Password</h2>
              <p className="text-[11px] text-slate-400 mb-4 leading-relaxed">
                Enter and confirm your new password below.
              </p>

              {error && (
                <div className="mb-3 px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-xs flex items-start gap-2">
                  <AlertCircle size={13} className="shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-3">
                <div>
                  <label className="block text-[10.5px] font-medium text-slate-400 mb-1">New Password</label>
                  <div className="relative">
                    <Lock size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                    <input type={showPw ? 'text' : 'password'} required minLength={8}
                      className="w-full bg-white/[0.06] border border-white/[0.10] rounded-lg pl-8 pr-8 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition"
                      placeholder="Min 8 chars, 1 uppercase, 1 number"
                      value={newPw} onChange={e => setNewPw(e.target.value)} />
                    <button type="button" tabIndex={-1}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 transition"
                      onClick={() => setShowPw(v => !v)}>
                      {showPw ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-[10.5px] font-medium text-slate-400 mb-1">Confirm Password</label>
                  <div className="relative">
                    <Lock size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                    <input type="password" required
                      className="w-full bg-white/[0.06] border border-white/[0.10] rounded-lg pl-8 pr-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition"
                      placeholder="Repeat new password"
                      value={confirm} onChange={e => setConfirm(e.target.value)} />
                  </div>
                </div>

                {/* Password strength hints */}
                <div className="flex gap-2 pt-0.5">
                  {[
                    { label: '8+ chars', ok: newPw.length >= 8 },
                    { label: 'Uppercase', ok: /[A-Z]/.test(newPw) },
                    { label: 'Number',    ok: /[0-9]/.test(newPw) },
                  ].map(h => (
                    <span key={h.label}
                      className={`text-[10px] px-1.5 py-0.5 rounded font-medium transition-colors ${
                        h.ok ? 'bg-emerald-500/15 text-emerald-400' : 'bg-white/[0.05] text-slate-600'
                      }`}>
                      {h.label}
                    </span>
                  ))}
                </div>

                <button type="submit" disabled={loading}
                  className="w-full mt-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed text-white font-medium py-2 px-4 rounded-lg text-xs transition-colors">
                  {loading ? 'Updating…' : 'Reset Password'}
                </button>
                <div className="text-center">
                  <Link to="/login" className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors">
                    Back to sign in
                  </Link>
                </div>
              </form>
            </>
          )}
        </div>

        <p className="text-center text-xs text-slate-600 mt-6">
          Internal use only · MIS Team
        </p>
      </div>
    </div>
  );
}
