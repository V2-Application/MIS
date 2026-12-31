/* Variant Art Export (/variant-art-export) and Gen Art Export (/gen-art-export) - ml-engine app/api/variant_export.py.
 * The two pages have the same endpoints under their own base. Every call is checked on the server. */
import api from './api';

const SLOW = { timeout: 1800000 };

export function exportApi(B) {
  return {
    home:        ()         => api.get(B, { timeout: 60000 }),
    check:       (body)     => api.post(`${B}/check`, body, { timeout: 180000 }),
    download:    (body)     => api.post(`${B}/download`, body, { ...SLOW, responseType: 'blob' }),
    tablePrepare: (body)    => api.post(`${B}/table/prepare`, body, SLOW),
    tableChoices: ()        => api.get(`${B}/table/choices`, { timeout: 120000 }),
    tablePage:    (body)    => api.post(`${B}/table/page`, body, { timeout: 300000 }),
    tableValues:  (body)    => api.post(`${B}/table/values`, body, { timeout: 180000 }),
    tableExport:  (body)    => api.post(`${B}/table/export`, body, { ...SLOW, responseType: 'blob' }),
    create:      (body)     => api.post(`${B}/lists`, body, { timeout: 180000 }),
    replaceFile: (id, body) => api.put(`${B}/lists/${id}/file`, body, { timeout: 180000 }),
    schedule:    (id, body) => api.put(`${B}/lists/${id}/schedule`, body, { timeout: 120000 }),
    remove:      (id)       => api.delete(`${B}/lists/${id}`, { timeout: 60000 }),
    rows:        (id)       => api.get(`${B}/lists/${id}/rows`, { responseType: 'blob', timeout: 120000 }),
  };
}

export const variantApi = exportApi('/variant-export');
export const genApi = exportApi('/gen-art-export');
