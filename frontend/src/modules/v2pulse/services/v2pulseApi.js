/* V2Pulse module API - every call goes through the app's own axios instance (token, refresh,
   error handling unchanged) to /api/v2pulse/*. */
import api from '../../../services/api';

const B = '/v2pulse';
const data = (p) => p.then(r => r.data?.data ?? r.data);

export const v2p = {
  config:        () => data(api.get(`${B}/config`)),
  trees:         (section) => data(api.get(`${B}/trees`, { params: { section } })),
  tree:          (section, tree) => data(api.get(`${B}/tree`, { params: { section, tree } })),
  search:        (q) => data(api.get(`${B}/search`, { params: { q } })),

  dashboard:     (id) => data(api.get(`${B}/dashboards/${encodeURIComponent(id)}`)),
  query:         (report, q, signal) => data(api.post(`${B}/query`, { ...q, report }, { signal, timeout: 600000 })),
  values:        (id, dim, q = '') => data(api.get(`${B}/dashboards/${encodeURIComponent(id)}/values`, { params: { dim, q }, timeout: 300000 })),
  exportVisual:  (id, body) => api.post(`${B}/dashboards/${encodeURIComponent(id)}/export`, body, { responseType: 'blob', timeout: 900000 }),

  master:        (code) => data(api.get(`${B}/masters/${encodeURIComponent(code)}`)),
  masterRows:    (code, params, signal) => api.get(`${B}/masters/${encodeURIComponent(code)}/rows`, { params, signal, timeout: 600000 }).then(r => r.data),
  masterValues:  (code, params) => data(api.get(`${B}/masters/${encodeURIComponent(code)}/values`, { params, timeout: 300000 })),
  masterExport:  (code, params) => api.get(`${B}/masters/${encodeURIComponent(code)}/export`, { params, responseType: 'blob', timeout: 1800000 }),
  masterViews:   (code) => data(api.get(`${B}/masters/${encodeURIComponent(code)}/views`)),
  saveView:      (code, name, state) => data(api.post(`${B}/masters/${encodeURIComponent(code)}/views`, { name, state })),
  deleteView:    (code, id) => api.delete(`${B}/masters/${encodeURIComponent(code)}/views/${encodeURIComponent(id)}`),

  favorites:     () => data(api.get(`${B}/me/favorites`)),
  addFavorite:   (kind, ref, title) => api.post(`${B}/me/favorites`, { kind, ref, title }),
  removeFavorite:(kind, ref) => api.delete(`${B}/me/favorites/${kind}/${encodeURIComponent(ref)}`),
  recent:        () => data(api.get(`${B}/me/recent`)),

  adminSummary:  () => data(api.get(`${B}/admin/summary`)),
  adminDashboards:(q) => data(api.get(`${B}/admin/dashboards`, { params: { q } })),
  adminMasters:  (q) => data(api.get(`${B}/admin/masters`, { params: { q } })),
  createFolder:  (body) => data(api.post(`${B}/admin/folders`, body)),
  renameFolder:  (id, name) => api.put(`${B}/admin/folders/${id}`, { name }),
  deleteFolder:  (id) => api.delete(`${B}/admin/folders/${id}`),
  addItem:       (folderId, body) => data(api.post(`${B}/admin/folders/${folderId}/items`, body)),
  deleteItem:    (id) => api.delete(`${B}/admin/items/${id}`),
  dashboardStatus:(id, status) => api.put(`${B}/admin/dashboards/${id}/status`, { status }),
  masterStatus:  (code, status) => api.put(`${B}/admin/masters/${encodeURIComponent(code)}/status`, { status }),
  clearCache:    () => api.post(`${B}/admin/cache/clear`),
};

/** Save a blob download (Excel exports). */
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The server's {error} text, or a fallback. */
export const errText = (e, fallback = 'Something went wrong') =>
  e?.response?.data?.error || e?.message || fallback;
