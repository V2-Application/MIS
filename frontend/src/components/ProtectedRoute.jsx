import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ShieldOff, ArrowLeft } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { useNavigate } from 'react-router-dom';
import v2Logo from '../assets/v2-logo.png';

/**
 * Wraps a route to require authentication (and optionally a permission).
 *
 * Usage:
 *   <ProtectedRoute>               — just needs login
 *   <ProtectedRoute perm="planogram:view"> — needs login + permission
 *   <ProtectedRoute anyPerm={['a:view','b:view']}> — needs login + ANY of them
 *
 * anyPerm mirrors the sidebar's own `anyPerm`, which several nodes already use.
 * Without it a page reachable under two permissions had to either pick one
 * (locking out half its audience) or pass none (guarding nothing).
 */
export default function ProtectedRoute({ children, perm, anyPerm }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0f1117]">
        <div className="flex flex-col items-center gap-4">
          <img src={v2Logo} alt="V2 Retail" className="h-12 w-auto object-contain opacity-90" />
          <div className="w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-xs text-slate-500 animate-pulse">Connecting…</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  const held = user.permissions || [];
  const denied = (perm && !held.includes(perm))
              || (Array.isArray(anyPerm) && anyPerm.length > 0 && !anyPerm.some(p => held.includes(p)));
  if (denied) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center px-4">
        <div className="w-14 h-14 bg-red-50 rounded-2xl flex items-center justify-center mb-4">
          <ShieldOff size={24} className="text-red-400" />
        </div>
        <h2 className="text-base font-semibold text-gray-800 mb-1">Access Denied</h2>
        <p className="text-sm text-gray-500 mb-5 max-w-xs">
          You don't have permission to view this page. Contact your administrator to request access.
        </p>
        <button
          onClick={() => navigate('/', { replace: true })}
          className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-white text-xs font-semibold rounded-lg hover:bg-blue-700 transition"
        >
          <ArrowLeft size={13} /> Go to Home
        </button>
      </div>
    );
  }

  return children;
}
