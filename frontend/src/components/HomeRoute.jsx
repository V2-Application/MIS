import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { firstAccessiblePage } from '../config/navTree';
import ProtectedRoute from './ProtectedRoute';

/**
 * Home is gated like every other page (home:view, Role Management → Home) — but it is also where
 * sign-in lands, so a role without it is sent to the first page in menu order it CAN open instead
 * of an Access Denied screen. Only a role that can open nothing at all sees the denial.
 */
export default function HomeRoute({ children }) {
  const { user, loading, hasPermission } = useAuth();
  if (!loading && user && !hasPermission('home:view')) {
    const to = firstAccessiblePage(hasPermission);
    if (to) return <Navigate to={to} replace />;
  }
  return <ProtectedRoute perm="home:view">{children}</ProtectedRoute>;
}
