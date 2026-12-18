/* Custom Report Builder (/custom-reports) - ml-engine app/api/custom_reports.py.
   The page sends the report MODEL, never SQL; every call is checked on the server against custom_report:*. */
import api from './api';

const B = '/custom-reports';
const T = { timeout: 120000 };

export const crList          = ()                => api.get(`${B}/reports`, T);
export const crGet           = (id)              => api.get(`${B}/reports/${id}`, T);
export const crVersion       = (id, v)           => api.get(`${B}/reports/${id}/versions/${v}`, T);
export const crCreate        = (body)            => api.post(`${B}/reports`, body, T);
export const crSave          = (id, body)        => api.put(`${B}/reports/${id}`, body, T);
export const crCheck         = (model)           => api.post(`${B}/check`, { model }, T);
export const crValidate      = (id, quick=false) => api.post(`${B}/reports/${id}/validate`, { quick }, { timeout: 900000 });
export const crPublish       = (id, body)        => api.post(`${B}/reports/${id}/publish`, body, { timeout: 300000 });
export const crRestore       = (id, version)     => api.post(`${B}/reports/${id}/restore`, { version }, T);
export const crDelete        = (id)              => api.delete(`${B}/reports/${id}`, T);
export const crDatasets      = (all)             => api.get(`${B}/datasets`, { params: all ? { all: 1 } : {}, ...T });
export const crColumns       = (ds)              => api.get(`${B}/datasets/${ds}/columns`, T);
export const crSuggestKeys   = (model, dataset)  => api.post(`${B}/suggest-keys`, { model, dataset }, T);
export const crObjects       = (q)               => api.get(`${B}/objects`, { params: { q }, ...T });
export const crObjectCols    = (schema, name)    => api.get(`${B}/objects/columns`, { params: { schema, name }, ...T });
export const crAddDataset    = (body)            => api.post(`${B}/datasets`, body, T);
export const crEditDataset   = (id, body)        => api.put(`${B}/datasets/${id}`, body, T);
export const crVerifyDataset = (id)              => api.post(`${B}/datasets/${id}/verify`, {}, { timeout: 600000 });
export const crRelationships = (all)             => api.get(`${B}/relationships`, { params: all ? { all: 1 } : {}, ...T });
export const crAddRel        = (body)            => api.post(`${B}/relationships`, body, T);
export const crEditRel       = (id, body)        => api.put(`${B}/relationships/${id}`, body, T);
export const crVerifyRel     = (id)              => api.post(`${B}/relationships/${id}/verify`, {}, { timeout: 600000 });
