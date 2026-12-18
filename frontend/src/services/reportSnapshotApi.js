/* Report Snapshots (/report-snapshots) - ml-engine app/api/report_snapshots.py.
   Every call is checked on the server against report_snap:* ; the page only hides what cannot be used. */
import api from './api';

const B = '/report-snapshots';

export const rsList        = ()                => api.get(`${B}/reports`, { timeout: 60000 });
export const rsGet         = (id)              => api.get(`${B}/reports/${id}`, { timeout: 60000 });
export const rsVersion     = (id, v)           => api.get(`${B}/reports/${id}/versions/${v}`, { timeout: 60000 });
export const rsAudit       = (id)              => api.get(`${B}/reports/${id}/audit`, { timeout: 60000 });
export const rsPreview     = (id)              => api.get(`${B}/reports/${id}/preview`, { timeout: 330000 });
export const rsDashboard   = ()                => api.get(`${B}/dashboard`, { timeout: 60000 });
export const rsHistory     = (params)          => api.get(`${B}/history`, { params, timeout: 60000 });
export const rsHistoryXlsx = (params)          => api.get(`${B}/history/export`, { params, responseType: 'blob', timeout: 120000 });
export const rsBatches     = ()                => api.get(`${B}/batches`, { timeout: 60000 });
export const rsBatch       = (id)              => api.get(`${B}/batches/${id}`, { timeout: 60000 });
export const rsValidate    = (sql)             => api.post(`${B}/validate`, { sql }, { timeout: 660000 });
export const rsCreate      = (body)            => api.post(`${B}/reports`, body, { timeout: 120000 });
export const rsUpdate      = (id, body)        => api.put(`${B}/reports/${id}`, body, { timeout: 120000 });
export const rsSetActive   = (id, active)      => api.post(`${B}/reports/${id}/active`, { active }, { timeout: 60000 });
export const rsRollback    = (id, version)     => api.post(`${B}/reports/${id}/rollback`, { version }, { timeout: 60000 });
export const rsDelete      = (id)              => api.delete(`${B}/reports/${id}`, { timeout: 60000 });
export const rsRun         = (reportIds)       => api.post(`${B}/run`, { reportIds: reportIds?.length ? reportIds : null }, { timeout: 120000 });
export const rsStop        = (batchId)         => api.post(`${B}/batches/${batchId}/stop`, {}, { timeout: 60000 });
export const rsSources     = ()                => api.get(`${B}/sources`, { timeout: 120000 });
export const rsRegister    = (items, defaults) => api.post(`${B}/reports/register`, { items, defaults }, { timeout: 600000 });
export const rsSchedules   = ()                => api.get(`${B}/schedules`, { timeout: 60000 });
export const rsSetSchedule = (id, body)        => api.put(`${B}/reports/${id}/schedule`, body, { timeout: 120000 });
export const rsRemoveSchedule = (id)           => api.delete(`${B}/reports/${id}/schedule`, { timeout: 60000 });
export const rsNewTable    = (id)              => api.post(`${B}/reports/${id}/new-table`, {}, { timeout: 120000 });
export const rsColumns     = (src)             => api.post(`${B}/columns`, src, { timeout: 660000 });
export const rsReportColumns = (id)            => api.get(`${B}/reports/${id}/columns`, { timeout: 660000 });
export const rsColumnValues = (id, column, q) => api.get(`${B}/reports/${id}/values`, { params: { column, q: q || undefined }, timeout: 150000 });
