/**
 * Admin panel API surface (Users, Roles, Permissions, Audit log).
 *
 * User Management and Role Management each declared their own inline `adminApi`
 * object over the shared axios instance, so the two disagreed about which
 * endpoints exist. One list, imported by both.
 */
import api from './api';

// ── Users ───────────────────────────────────────────────────────────────────
export const getUsers        = ()        => api.get('/admin/users');
export const createUser      = (data)    => api.post('/admin/users', data);
export const updateUser      = (id, d)   => api.put(`/admin/users/${id}`, d);
export const deleteUser      = (id)      => api.delete(`/admin/users/${id}`);
export const unlockUser      = (id)      => api.post(`/admin/users/${id}/unlock`);
export const resetPassword   = (id, pw)  => api.post(`/admin/users/${id}/reset-password`, { new_password: pw });
export const getUserPerms    = (id)      => api.get(`/admin/users/${id}/permissions`);

// ── Sessions (who is signed in, where) ──────────────────────────────────────
export const getSessions     = ()        => api.get('/admin/sessions');
export const revokeSession   = (id)      => api.post(`/admin/sessions/${id}/revoke`);
export const revokeAllSessions = (ids)   => api.post('/admin/sessions/revoke-all', { ids });
export const getBlockedUsers = ()        => api.get('/admin/sessions/blocked');
export const blockDevice     = (sessionId, reason) => api.post(`/admin/sessions/${sessionId}/block-device`, { reason });
export const unblockDevice   = (deviceHash) => api.post(`/admin/sessions/devices/${deviceHash}/unblock`);
export const unblockUser     = (uid)     => api.post(`/admin/sessions/users/${uid}/unblock`);

// ── Roles ───────────────────────────────────────────────────────────────────
export const getRoles        = ()        => api.get('/admin/roles');
export const createRole      = (data)    => api.post('/admin/roles', data);
export const updateRole      = (id, d)   => api.put(`/admin/roles/${id}`, d);
export const cloneRole       = (id, d)   => api.post(`/admin/roles/${id}/clone`, d);
export const deleteRole      = (id)      => api.delete(`/admin/roles/${id}`);
export const setRolePerms    = (id, ids) => api.put(`/admin/roles/${id}/permissions`, { permission_ids: ids });

// ── Catalogue & audit ───────────────────────────────────────────────────────
export const getPermissions  = ()        => api.get('/admin/permissions');
export const getAuditLog     = (params)  => api.get('/admin/audit-log', { params });
export const getAuditActions = ()        => api.get('/admin/audit-log/actions');
