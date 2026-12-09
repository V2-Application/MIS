import React from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import ProtectedRoute from '../../components/ProtectedRoute';
import LibraryPage from './pages/LibraryPage';
import MasterPage from './pages/MasterPage';
import DashboardPage from './pages/DashboardPage';
import AdminPage from './pages/AdminPage';
import MisExplorerPage from './pages/MisExplorerPage';
import './v2pulse.css';

/* The V2Pulse module, mounted by App.jsx at /v2pulse/* (behind v2pulse:view) as ONE lazy chunk,
   so none of this is in the host bundle and none of it loads until someone opens the module.

     /v2pulse                  -> Report Library
     /v2pulse/reports          Report Library (folders, search, favourites, recent)
     /v2pulse/masters          Masters Library
     /v2pulse/dashboards/:id   a rebuilt V2Pulse dynamic report
     /v2pulse/masters/:code    a master grid
     /v2pulse/mis/:page        a V2Pulse MIS explorer (Planning / Allocation), V2Pulse's own page in a frame
     /v2pulse/admin            Catalogue Admin (v2pulse:admin) */
export default function V2PulseModule() {
  return (
    <Routes>
      <Route index element={<Navigate to="reports" replace />} />
      <Route path="reports" element={<LibraryPage key="reports" section="reports" />} />
      <Route path="masters" element={<LibraryPage key="masters" section="masters" />} />
      <Route path="masters/:code" element={<MasterPage />} />
      <Route path="dashboards/:id" element={<DashboardPage />} />
      <Route path="mis/:page" element={<MisExplorerPage />} />
      <Route path="admin" element={<ProtectedRoute perm="v2pulse:admin"><AdminPage /></ProtectedRoute>} />
      <Route path="*" element={<Navigate to="reports" replace />} />
    </Routes>
  );
}
