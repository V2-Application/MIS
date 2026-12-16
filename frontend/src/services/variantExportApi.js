/* Variant Art Export (/variant-art-export) - ml-engine app/api/variant_export.py. Every call is checked on the server. */
import api from './api';

const B = '/variant-export';
const SLOW = { timeout: 1800000 };

export const vxHome        = ()           => api.get(B, { timeout: 60000 });
export const vxCheck       = (body)       => api.post(`${B}/check`, body, { timeout: 180000 });
export const vxDownload    = (body)       => api.post(`${B}/download`, body, { ...SLOW, responseType: 'blob' });
export const vxCreate      = (body)       => api.post(`${B}/lists`, body, { timeout: 180000 });
export const vxReplaceFile = (id, body)   => api.put(`${B}/lists/${id}/file`, body, { timeout: 180000 });
export const vxSchedule    = (id, body)   => api.put(`${B}/lists/${id}/schedule`, body, { timeout: 120000 });
export const vxDelete      = (id)         => api.delete(`${B}/lists/${id}`, { timeout: 60000 });
export const vxRows        = (id)         => api.get(`${B}/lists/${id}/rows`, { responseType: 'blob', timeout: 120000 });
