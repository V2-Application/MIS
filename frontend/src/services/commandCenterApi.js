/* Command Center API client (planning-service /api/saleplan/ceo -> ml-engine /sf-ceo).
   Its own file so services/api.js stays untouched. */
import api from './api';

const clean = (p) => Object.fromEntries(Object.entries(p || {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));

export const getCcPulse = (params) => api.get('/saleplan/ceo/pulse', { params: clean(params) }).then((r) => r.data);
export const getCcOptions = (params) => api.get('/saleplan/ceo/options', { params: clean(params) }).then((r) => r.data);
export const getCcKpis = (params) => api.get('/saleplan/ceo/kpis', { params: clean(params) }).then((r) => r.data);
export const getCcYesterday = (params) => api.get('/saleplan/ceo/yesterday', { params: clean(params) }).then((r) => r.data);
export const getCcTieout = (params) => api.get('/saleplan/ceo/tieout', { params: clean(params), timeout: 300000 }).then((r) => r.data);
export const getCcDrill = (params) => api.get('/saleplan/ceo/drill', { params: clean(params) }).then((r) => r.data);
export const getCcWhy = (params) => api.get('/saleplan/ceo/why', { params: clean(params) }).then((r) => r.data);
export const getCcStore = (stCd, params) => api.get(`/saleplan/ceo/store/${encodeURIComponent(stCd)}`, { params: clean(params) }).then((r) => r.data);
// Phase D - any level down to variant article (store x variant table).
export const getCcFilterOptions = (params) => api.get('/saleplan/ceo/filter-options', { params: clean(params), timeout: 300000 }).then((r) => r.data);
export const getCcDeep = (params) => api.get('/saleplan/ceo/deep', { params: clean(params), timeout: 300000 }).then((r) => r.data);
export const getCcArticle = (art, params) => api.get(`/saleplan/ceo/article/${encodeURIComponent(art)}`, { params: clean(params), timeout: 300000 }).then((r) => r.data);
// P4 - My Reports, Excel exports, board pack, presentation data.
export const getCcViews = () => api.get('/saleplan/ceo/views').then((r) => r.data);
export const saveCcView = (body) => api.post('/saleplan/ceo/views', body).then((r) => r.data);
export const deleteCcView = (id) => api.delete(`/saleplan/ceo/views/${id}`).then((r) => r.data);
export const runCcReport = (def, filters, asof) => api.post('/saleplan/ceo/report/run', { def, filters, asof }, { timeout: 300000 }).then((r) => r.data);
export const getCcRows = (params) => api.get('/saleplan/ceo/rows', { params: clean(params) }).then((r) => r.data);
export const exportCcTable = (body) => api.post('/saleplan/ceo/export/table', body, { responseType: 'blob', timeout: 300000 }).then((r) => r.data);
export const exportCcBoardpack = (params) => api.get('/saleplan/ceo/export/boardpack', { params: clean(params), responseType: 'blob', timeout: 600000 }).then((r) => r.data);
// P3 - insights and the Action Tracker.
// Operations band - one card per MIS module outside the snapshot (ml-engine routes/sf_ceo_ops.py).
export const getCcOps = (params) => api.get('/saleplan/ceo/ops', { params: clean(params), timeout: 120000 }).then((r) => r.data);
export const getCcInsights = (params) => api.get('/saleplan/ceo/insights', { params: clean(params) }).then((r) => r.data);
export const getCcActions = (status = 'open') => api.get('/saleplan/ceo/actions', { params: { status } }).then((r) => r.data);
export const createCcAction = (body) => api.post('/saleplan/ceo/actions', body).then((r) => r.data);
export const updateCcAction = (id, body) => api.post(`/saleplan/ceo/actions/${id}/update`, body).then((r) => r.data);
// The Ask assistant. Answers can take a while (several data lookups), so the timeouts are generous.
export const getCcChatStatus = (check = false) => api.get('/saleplan/ceo/chat/status', { params: check ? { check: 1 } : {}, timeout: 60000 }).then((r) => r.data);
export const exportCcChatVisuals = (body) => api.post('/saleplan/ceo/chat/visuals-excel', body, { responseType: 'blob', timeout: 300000 }).then((r) => r.data);
// cfg: optional axios config, e.g. { signal } so a caller can stop waiting (the server finishes on its own).
export const askCc = (body, cfg = {}) => api.post('/saleplan/ceo/chat', body, { timeout: 600000, ...cfg }).then((r) => r.data);
// Ask voice -> text (Sarvam, ml-engine app/api/ask_stt.py): the recorded question in, { text, language } out.
// Voice Call (07-Dec-2026): a single-use 30 s ticket that signs the call's WebSocket in (the token never goes in a URL).
// Each user's Ask settings (08-Dec-2026): answer model for typed questions, voice for calls.
export const getAskPrefs = () => api.get('/saleplan/ceo/chat/prefs').then((r) => r.data);
export const saveAskPrefs = (patch) => api.put('/saleplan/ceo/chat/prefs', patch).then((r) => r.data);
export const getVoiceTicket = () => api.post('/saleplan/ceo/voice/ticket', {}, { timeout: 15000 }).then((r) => r.data);
export const getAskSttStatus = (check = false) => api.get('/saleplan/ceo/chat/stt/status', { params: check ? { check: 1 } : {} }).then((r) => r.data);
export const transcribeAsk = (blob, lang, { diag, ...cfg } = {}) => {
  const fd = new FormData();
  if (diag) fd.append('diag', JSON.stringify(diag));   // logged with the result: what the phone recorded
  const ext = /mp4|aac|m4a/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : 'webm';
  fd.append('audio', blob, `question.${ext}`);
  if (lang) fd.append('lang', lang);
  return api.post('/saleplan/ceo/chat/stt', fd, { timeout: 45000, ...cfg }).then((r) => r.data);
};
export const askCcWithWorkbook =(file, message, convId, context, cfg = {}) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('message', message || '');
  if (convId) fd.append('conv_id', convId);
  fd.append('context', JSON.stringify(context || {}));
  return api.post('/saleplan/ceo/chat/template', fd, { timeout: 900000, ...cfg }).then((r) => r.data);
};
export const downloadCcChatFile = (id) => api.get(`/saleplan/ceo/chat/file/${id}`, { responseType: 'blob', timeout: 120000 }).then((r) => r.data);
export const resetCcChat = (convId) => api.post('/saleplan/ceo/chat/reset', { conv_id: convId }).then((r) => r.data);
export const rebuildCc = (asof) => api.post('/saleplan/ceo/rebuild', { asof: asof || null }, { timeout: 1800000 }).then((r) => r.data);
