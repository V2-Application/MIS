import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Store, SlidersHorizontal, ListFilter, X, Trash2, FilePlus2, DatabaseZap, AlertTriangle, Download, GripVertical, ChevronLeft, ChevronRight, ChevronUp, ChevronDown, ArrowDownAZ, ArrowUpAZ, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getStoreMaster, getSyncStoreMasterCount, uploadStoreMaster, deleteStoreMaster, getTablePrefs, saveTablePrefs } from '../services/api';
import { masterDataApi, uploadedRowCount, isAks, sourceLabel } from '../services/akashApi';
import { Database } from 'lucide-react';
import BulkUpload from '../components/BulkUpload';
import { useLastLoad } from '../components/useLastLoad';
import TruncateButton from '../components/TruncateButton';
import TableNameBadge from '../components/TableNameBadge';
import { compareVals } from '../lib/compareVals';
import toast from 'react-hot-toast';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { cssRect, toCss, viewH, viewW } from '../lib/uiZoom';

/* ─── upload column definitions — 35 columns, the upload contract ───
   The grid (ALL_COLS below) is a SEPARATE, shorter list: it curates labels/widths and lets
   anything else fall through as a raw column name, so the two are not meant to match. */
const COLUMNS_DEF = [
  { name: 'ST_CD',            required: true,  note: 'Store Code (upsert key)' },
  { name: 'ST_NM',            required: false, note: 'Store Name' },
  { name: 'RDC_CD',           required: false },
  { name: 'RDC_NM',           required: false },
  { name: 'HUB_CD',           required: false },
  { name: 'HUB_NM',           required: false },
  { name: 'STATUS',           required: false, note: 'OLD / NEW / UPC' },
  { name: 'OP_DATE',          required: false, note: 'Opening date' },
  { name: 'AREA',             required: false },
  { name: 'STATE',            required: false },
  { name: 'CLUSTER',          required: false, note: 'Store cluster (e.g. R3-01)' },
  { name: 'REF_STATE',        required: false },
  { name: 'REF_ST_CD',        required: false },
  { name: 'REF_ST_NM',        required: false },
  { name: 'REF_GRP_NEW',      required: false },
  { name: 'REF_GRP_OLD',      required: false },
  { name: 'D_PUJA',           required: false, note: 'Y/N' },
  { name: 'DIWALI',           required: false, note: 'Y/N' },
  { name: 'CHHAT',            required: false, note: 'Y/N' },
  { name: 'EID',              required: false, note: 'Y/N' },
  { name: 'B_EID',            required: false, note: 'Y/N' },
  { name: 'UGADI',            required: false, note: 'Y/N' },
  { name: 'HOLI',             required: false, note: 'Y/N' },
  { name: 'G_PUJA',           required: false, note: 'Y/N' },
  { name: 'S_PUJA',           required: false, note: 'Y/N' },
  { name: 'P_ASTHMI',         required: false, note: 'Y/N' },
  { name: 'PONGAL',           required: false, note: 'Y/N' },
  { name: 'RAJJO',            required: false, note: 'Y/N' },
  { name: 'BIHU',             required: false, note: 'Y/N' },
  { name: 'CHAITRO',          required: false, note: 'Y/N' },
  { name: 'APF',             required: false, note: 'Area Per Fixture (numeric)' },
  { name: 'WINTER_GROUP',     required: false, note: 'Winter group' },
  { name: 'BK_FLD_STATUS',    required: false, note: 'NRML / BOOK-FOLD' },
  { name: 'IS_DIMAPUR_MODEL', required: false, note: 'Y/N — Dimapur model' },
  { name: 'PUJA_STAT',        required: false, note: 'PUJA / NON-PUJA' },
];

/* AKS variant only — 36 columns.
   AKS_SILVER.SLV_DIM_STORE is the single store master for the whole Snowflake side
   (db-script 256): BRONZE.ST_MASTER and BRONZE.PLANOGRAM_STORE_MASTER are views over
   it. Deliberately NOT offered on the legacy MSSQL variant, whose 35-column contract is unchanged.

   db-script 405 dropped ASP, OLD_CD/NM/AREA/DT, REF_ST_CD_1/REF_ST_NM_1/REF_GRP_NEW_1/
   REF_GRP_OLD_1, REGION_GRP_OLD and WINTER_GRP_STAT from the table (all 100% NULL, nothing
   read them). Do not re-add them here: the upload gate rejects headers the table lacks. */
const COLUMNS_DEF_AKS = [
  ...COLUMNS_DEF,
  { name: 'PLANT_TYPE',       required: false, note: "STORE / NA -- 'NA' = planned store, no SAP plant code yet" },
];

/* ─── MIS variant only — 24 columns, and NOT a subset of the two lists above ───
   The MIS module's store master is a DIFFERENT DOCUMENT, not a different copy:
   ST-MASTER.xlsx sheet 'ST', kept by the MIS team, 795 rows x 24 columns. It
   shares six names with the planning master's file and two of those mean
   something else entirely. db-scripts/377 rebuilt AKS_SILVER.SLV_MIS_STORE_MASTER
   on it; this list is that table.

   READ THESE FOUR BEFORE TOUCHING A LABEL:
     AREA        a REGION code — 'N2', 'E9', 'NA'. Text. NOT floor space, which is
                 why it is labelled "Area Cd" and ST_AREA is labelled "St Area".
     ST_STAT     the SAP PLANT status (ACT / IN-ACT / UPC / NA / SEDC / SEST).
     OLD_NEW     the OLD / NEW / UPC lifecycle flag — the column the planning
                 master calls STATUS. Eleven rows carry Excel's '#N/A'; the badge
                 greys anything it does not recognise rather than hiding it.
     ST_NM       the SHORT name (KPSHR). ST_FULL_NM is the readable one
                 (KAPASHERA) — the opposite way round from the planning grid, so
                 the full name is the column that defaults ON.

   Until 2026-09-16 this page rendered the AKS 31-column grid in the MIS module
   too. That was right while the table was a clone of the planning master and is
   now a grid of dashes over columns the table no longer has, so the MIS variant
   gets its own list, its own widths and its own saved-layout row. */
const COLUMNS_DEF_MIS = [
  { name: 'SN',               required: false, note: 'Serial no. in the workbook — presentation only' },
  { name: 'ZONE',             required: false, note: 'NORTH / EAST / NA' },
  { name: 'REG',              required: false, note: 'Region code R1..R17 / NA' },
  { name: 'AREA',             required: false, note: "Region AREA CODE (N2, E9) — text, NOT floor space" },
  { name: 'ST_FULL_NM',       required: false, note: 'Full store name, e.g. KAPASHERA' },
  { name: 'ST_CD',            required: true,  note: 'Store / plant code (upsert key)' },
  { name: 'ST_NM',            required: false, note: 'Short store name, e.g. KPSHR' },
  { name: 'ST_PART',          required: false, note: 'Part group PART1..PART19 / NA — header may read ST-PART' },
  { name: 'RDC_CD',           required: false, note: 'DH24 / DW01 / NA' },
  { name: 'RDC_NM',           required: false, note: 'FRK / KOL' },
  { name: 'ST_TYP',           required: false, note: 'STORE / NA / HUB / DC / OFFICE-OLD / OFFICE-NEW / PLANT / ZONAL_OFFICE' },
  { name: 'ST_FIX',           required: false, note: 'Fixture count (numeric)' },
  { name: 'AVG_AREA_PER_FIX', required: false, note: 'Sq ft per fixture (numeric)' },
  { name: 'AVG_PSF',          required: false, note: 'Average sale per sq ft (numeric)' },
  { name: 'EXCESS_DAYS',      required: false, note: 'Excess-cover days (numeric)' },
  { name: 'ST_STAT',          required: false, note: 'SAP plant status — ACT / IN-ACT / UPC / NA / SEDC / SEST' },
  { name: 'STATE',            required: false },
  { name: 'ST_AREA',          required: false, note: 'Leased area in sq ft — "NA" loads as blank' },
  { name: 'ST_OP_DT',         required: false, note: 'Opening date — "NA" loads as blank' },
  { name: 'ST_CL_DT',         required: false, note: 'Closing date — "NA" loads as blank' },
  { name: 'ZONE_RETAIL',      required: false, note: 'ZONE-1..ZONE-4 / NA — header may read ZONE-RETAIL' },
  { name: 'IN_TR_DAYS',       required: false, note: 'In-transit days (numeric)' },
  { name: 'OLD_NEW',          required: false, note: 'OLD / NEW / UPC / CLOSED — the lifecycle flag' },
  { name: 'ACT_ST_AREA',      required: false, note: 'Actual (carpet) area in sq ft' },
];

/* ─── badges ─── */
const STATUS_BADGE = v => {
  const map = { OLD: 'bg-blue-50 text-blue-700 border-blue-200', NEW: 'bg-green-50 text-green-700 border-green-200', UPC: 'bg-yellow-50 text-yellow-700 border-yellow-200' };
  return <span className={`px-1.5 py-0 rounded text-[10px] font-semibold border ${map[v] || 'bg-gray-100 text-gray-500 border-gray-200'}`}>{v || '—'}</span>;
};
const YN_BADGE = v => {
  if (!v) return <span className="text-gray-300 text-[10px]">—</span>;
  return v === 'YES'
    ? <span className="text-green-600 font-semibold text-[10px]">Y</span>
    : <span className="text-gray-400 text-[10px]">N</span>;
};

/* ─── column definitions ─── */
const ALL_COLS = [
  { key: 'ST_CD',            label: 'Store Code',      sticky: true, on: true },
  { key: 'ST_NM',            label: 'Store Name',      on: true },
  { key: 'RDC_CD',           label: 'RDC CD',          on: true },
  { key: 'RDC_NM',           label: 'RDC',             on: true },
  { key: 'HUB_CD',           label: 'Hub CD',          on: true },
  { key: 'HUB_NM',           label: 'Hub',             on: true },
  { key: 'STATUS',           label: 'Status',          render: STATUS_BADGE, on: true },
  { key: 'OP_DATE',          label: 'Opening Date',    render: v => v ? new Date(v).toLocaleDateString('en-IN') : '—', on: true },
  { key: 'AREA',             label: 'Area',            on: true },
  { key: 'STATE',            label: 'State',           on: true },
  { key: 'CLUSTER',          label: 'Cluster',         on: true },
  { key: 'REF_STATE',        label: 'Ref State',       on: true },
  { key: 'REF_ST_CD',        label: 'Ref St CD',       on: false },
  { key: 'REF_ST_NM',        label: 'Ref St NM',       on: false },
  { key: 'REF_GRP_NEW',      label: 'Ref Grp New',     on: false },
  { key: 'REF_GRP_OLD',      label: 'Ref Grp Old',     on: false },
  { key: 'D_PUJA',    label: 'D.Puja',   render: YN_BADGE, on: false },
  { key: 'DIWALI',    label: 'Diwali',   render: YN_BADGE, on: false },
  { key: 'CHHAT',     label: 'Chhat',    render: YN_BADGE, on: false },
  { key: 'EID',       label: 'Eid',      render: YN_BADGE, on: false },
  { key: 'B_EID',     label: 'B.Eid',    render: YN_BADGE, on: false },
  { key: 'UGADI',     label: 'Ugadi',    render: YN_BADGE, on: false },
  { key: 'HOLI',      label: 'Holi',     render: YN_BADGE, on: false },
  { key: 'G_PUJA',    label: 'G.Puja',   render: YN_BADGE, on: false },
  { key: 'S_PUJA',    label: 'S.Puja',   render: YN_BADGE, on: false },
  { key: 'P_ASTHMI',  label: 'P.Asthmi', render: YN_BADGE, on: false },
  { key: 'PONGAL',    label: 'Pongal',   render: YN_BADGE, on: false },
  { key: 'RAJJO',     label: 'Rajjo',    render: YN_BADGE, on: false },
  { key: 'BIHU',      label: 'Bihu',     render: YN_BADGE, on: false },
  { key: 'CHAITRO',   label: 'Chaitro',  render: YN_BADGE, on: false },
  { key: 'APF',       label: 'APF',                        on: true  },
];

/* The MIS master's SAP plant status. A second badge rather than a second entry in
   STATUS_BADGE's map, because the two columns answer different questions and one
   of the values — UPC — is legal in both while meaning the same thing in neither
   grid's neighbours. Anything unrecognised greys out rather than disappearing:
   ST_STAT's 'NA' (167 rows) is a real bucket, not an absence. */
const ST_STAT_BADGE = v => {
  const map = {
    ACT:      'bg-green-50 text-green-700 border-green-200',
    'IN-ACT': 'bg-red-50 text-red-700 border-red-200',
    UPC:      'bg-yellow-50 text-yellow-700 border-yellow-200',
  };
  return <span className={`px-1.5 py-0 rounded text-[10px] font-semibold border ${map[v] || 'bg-gray-100 text-gray-500 border-gray-200'}`}>{v || '—'}</span>;
};

/* The MIS grid. Defaults chosen for "who and where is this location" — the
   identity, geography and RDC block ON, the fixture/productivity numbers and the
   two housekeeping columns (SN, the closing date) OFF but one click away.
   ST_FULL_NM is ON and ST_NM is not: the short name is a code, and a grid of
   codes is unreadable. */
const MIS_ALL_COLS = [
  { key: 'ST_CD',            label: 'Store Code',   sticky: true, on: true },
  { key: 'ST_FULL_NM',       label: 'Store Name',   on: true },
  { key: 'ST_NM',            label: 'Short Nm',     on: false },
  { key: 'ST_TYP',           label: 'Plant Type',   on: true },
  { key: 'ST_STAT',          label: 'Status',       render: ST_STAT_BADGE, on: true },
  { key: 'OLD_NEW',          label: 'Old / New',    render: STATUS_BADGE,  on: true },
  { key: 'ZONE',             label: 'Zone',         on: true },
  { key: 'ZONE_RETAIL',      label: 'Retail Zone',  on: true },
  { key: 'REG',              label: 'Region',       on: true },
  // "Area Cd", never "Area" — this is N2 / E9, and the sq-ft columns are below.
  { key: 'AREA',             label: 'Area Cd',      on: true },
  { key: 'STATE',            label: 'State',        on: true },
  { key: 'RDC_CD',           label: 'RDC CD',       on: true },
  { key: 'RDC_NM',           label: 'RDC',          on: true },
  { key: 'ST_PART',          label: 'Part',         on: true },
  { key: 'ST_OP_DT',         label: 'Opening Date', render: v => v ? new Date(v).toLocaleDateString('en-IN') : '—', on: true },
  { key: 'ST_CL_DT',         label: 'Closing Date', render: v => v ? new Date(v).toLocaleDateString('en-IN') : '—', on: false },
  { key: 'ST_AREA',          label: 'St Area',      render: fmtN, on: true },
  { key: 'ACT_ST_AREA',      label: 'Act Area',     render: fmtN, on: true },
  // The workbook carries these to 12+ decimal places. Two is what anyone reads.
  { key: 'ST_FIX',           label: 'Fixtures',     render: fmt2, on: true },
  { key: 'AVG_AREA_PER_FIX', label: 'Area / Fix',   render: fmt2, on: false },
  { key: 'AVG_PSF',          label: 'Avg PSF',      render: fmt2, on: false },
  { key: 'EXCESS_DAYS',      label: 'Excess Days',  on: false },
  { key: 'IN_TR_DAYS',       label: 'In-Tr Days',   on: false },
  { key: 'SN',               label: 'SN',           on: false },
];

const MIS_COL_WIDTHS = {
  ST_CD: 88, ST_FULL_NM: 170, ST_NM: 90, ST_TYP: 96, ST_STAT: 72, OLD_NEW: 78,
  ZONE: 70, ZONE_RETAIL: 86, REG: 58, AREA: 66, STATE: 130,
  RDC_CD: 62, RDC_NM: 58, ST_PART: 70,
  ST_OP_DT: 92, ST_CL_DT: 92, ST_AREA: 78, ACT_ST_AREA: 82,
  ST_FIX: 74, AVG_AREA_PER_FIX: 82, AVG_PSF: 74, EXCESS_DAYS: 84,
  IN_TR_DAYS: 80, SN: 55,
};

// Internal/housekeeping columns never shown in the grid (surrogate key + audit stamps).
const INTERNAL_COLS = new Set(['_ROW_ID', 'ID', 'CREATED_AT', 'UPDATED_AT', 'SYNCED_AT']);
// Friendly labels for columns that exist in ST_MASTER but aren't in the curated ALL_COLS above.
// Any other unlisted column falls back to its raw name, so the grid always shows the full table.
const EXTRA_COL_LABELS = {
  BK_FLD_STATUS: 'Book-Fold', IS_DIMAPUR_MODEL: 'Dimapur Model', WINTER_GROUP: 'Winter Group',
  PUJA_STAT: 'Puja Stat',
  // db-script 334 - the SAP plant category, from the AUTOSALE store master export.
  PLANT_TYPE: 'Plant Type',
};

/* ─── default column widths (px) ─── */
const DEFAULT_COL_WIDTHS = {
  ST_CD: 88, ST_NM: 160, RDC_CD: 62, RDC_NM: 58,
  HUB_CD: 62, HUB_NM: 100, STATUS: 64, OP_DATE: 92,
  AREA: 70, STATE: 130, CLUSTER: 80, REF_STATE: 130,
  REF_ST_CD: 80, REF_ST_NM: 110, REF_GRP_NEW: 92, REF_GRP_OLD: 92,
  D_PUJA: 58, DIWALI: 58, CHHAT: 58, EID: 55, B_EID: 58,
  UGADI: 58, HOLI: 58, G_PUJA: 58, S_PUJA: 58, P_ASTHMI: 66,
  PONGAL: 60, RAJJO: 58, BIHU: 58, CHAITRO: 62, APF: 55,
  PUJA_STAT: 90, PLANT_TYPE: 88,
};

/* `uploadCols` is the variant's UPLOAD column list and `fileBase` its file-name
   stem. Both used to be the module-level COLUMNS_DEF and a hardcoded
   'store_master_export', which was right while every variant loaded the same
   file; the MIS variant loads a different document (COLUMNS_DEF_MIS), and an
   export written under the planning master's headers is a file that cannot be
   uploaded back to the page it came from. */
function exportDataCsv(rows, uploadCols = COLUMNS_DEF, fileBase = 'store_master_export') {
  if (!rows?.length) return;
  // The upload list is FIXED, so a column the table gained later shows in the grid
  // (which discovers columns from the rows) but drops out of the CSV. Append
  // whatever the rows carry beyond it, minus the housekeeping columns, so an export is the
  // whole table. Upload header names stay first, keeping the file re-uploadable.
  const defined = uploadCols.map(c => c.name);
  const known   = new Set(defined);
  const keys    = [...defined, ...Object.keys(rows[0]).filter(k => !known.has(k) && !INTERNAL_COLS.has(k))];
  const header = keys.join(',');
  const escape = v => {
    const s = v == null ? '' : String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = rows.map(row => keys.map(k => escape(row[k])).join(',')).join('\n');
  const csv  = `${header}\n${body}\n`;
  const blob = new Blob([csv], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `${fileBase}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function fmtN(n) {
  if (n == null) return '—';
  return Number(n).toLocaleString('en-IN');
}

/* Two decimals, and trailing zeros dropped so a whole number still reads as one.
   The MIS workbook stores its derived ratios at full float precision —
   AVG_AREA_PER_FIX arrives as 24.188781149231456 — which is fourteen digits of
   division artefact in a 82px column. A 0 stays "0": these columns carry real
   zeros for non-trading plants and blanking them would read as missing data. */
function fmt2(n) {
  if (n == null) return '—';
  const x = Number(n);
  if (!Number.isFinite(x)) return '—';
  return x.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/* ─────────────────────────────────────────────
   Excel-style column filter dropdown
   Positioned fixed so it doesn't get clipped
   by the overflow-auto scroll container.
──────────────────────────────────────────────*/
function ColFilterDropdown({ colKey, colLabel, anchorRect, allData, colFilters, setColFilters, onClose, onSort, sort }) {
  const ref       = useRef(null);
  const [search, setSearch] = useState('');

  const allVals = useMemo(() => {
    const s = new Set(allData.map(r => String(r[colKey] ?? '')));
    return [...s].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [allData, colKey]);

  const [localSel, setLocalSel] = useState(
    () => colFilters[colKey] ? new Set(colFilters[colKey]) : new Set(allVals)
  );

  const shown = search
    ? allVals.filter(v => v.toLowerCase().includes(search.toLowerCase()))
    : allVals;

  const allShownSel  = shown.length > 0 && shown.every(v => localSel.has(v));
  const someShownSel = shown.some(v => localSel.has(v));

  const toggleVal = v =>
    setLocalSel(prev => { const n = new Set(prev); n.has(v) ? n.delete(v) : n.add(v); return n; });

  const toggleAll = () =>
    setLocalSel(prev => {
      const n = new Set(prev);
      allShownSel ? shown.forEach(v => n.delete(v)) : shown.forEach(v => n.add(v));
      return n;
    });

  const apply = () => {
    const effectiveSel = search
      ? new Set(shown.filter(v => localSel.has(v)))
      : localSel;
    if (effectiveSel.size === 0 || effectiveSel.size >= allVals.length) {
      setColFilters(prev => { const n = { ...prev }; delete n[colKey]; return n; });
    } else {
      setColFilters(prev => ({ ...prev, [colKey]: effectiveSel }));
    }
    onClose();
  };

  const clearFilter = () => {
    setColFilters(prev => { const n = { ...prev }; delete n[colKey]; return n; });
    onClose();
  };

  useEffect(() => {
    const onKey  = e => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const id = setTimeout(() => {
      const onDown = e => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
      document.addEventListener('mousedown', onDown);
      return () => document.removeEventListener('mousedown', onDown);
    }, 80);
    return () => clearTimeout(id);
  }, [onClose]);

  const dropW = 210;
  let left = anchorRect.left;
  if (left + dropW > viewW() - 8) left = viewW() - dropW - 8;
  if (left < 8) left = 8;

  /* Vertical fit — the footer (Clear / Cancel / OK) must stay on screen. Opening at
     anchorRect.bottom unconditionally pushed OK below the viewport for any header low on the
     page, and because the popup is position:fixed the page cannot be scrolled to reach it: the
     only way to press OK was to zoom the browser out. So cap the popup to the room actually
     available, and flip it above the header when there is more room up there. The value list
     (not the footer) absorbs the difference — see the flex rules on it below.
     NOTE: this component is duplicated in components/DataTable.jsx and pages/ProductMaster.jsx;
     all three carry this same fix. */
  const GAP = 3, EDGE = 8, WANT = 240;
  const spaceBelow = viewH() - anchorRect.bottom - GAP - EDGE;
  const spaceAbove = anchorRect.top - GAP - EDGE;
  const flipUp     = spaceBelow < WANT && spaceAbove > spaceBelow;
  const vPos = flipUp
    ? { bottom: Math.max(EDGE, viewH() - anchorRect.top + GAP), maxHeight: Math.max(160, spaceAbove) }
    : { top: anchorRect.bottom + GAP, maxHeight: Math.max(160, spaceBelow) };

  return (
    <div
      ref={ref}
      style={{ position: 'fixed', left, width: dropW, zIndex: 9999, ...vPos }}
      className="bg-white border border-gray-200 rounded-lg shadow-2xl flex flex-col text-[11px] overflow-hidden"
    >
      <div className="shrink-0 flex items-center justify-between px-2.5 py-1.5 bg-gray-50 border-b border-gray-200">
        <span className="font-semibold text-gray-700 text-[11px]">Filter: {colLabel}</span>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>
      </div>
      {onSort && (
        <div className="shrink-0 flex border-b border-gray-100">
          <button
            onClick={() => { onSort(colKey, 'asc'); onClose(); }}
            className={`flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] hover:bg-blue-50 transition
              ${sort && sort.key === colKey && sort.dir === 'asc' ? 'text-blue-700 font-semibold bg-blue-50' : 'text-gray-600'}`}
          >
            <ArrowDownAZ size={12} /> Sort A→Z
          </button>
          <div className="w-px bg-gray-100" />
          <button
            onClick={() => { onSort(colKey, 'desc'); onClose(); }}
            className={`flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] hover:bg-blue-50 transition
              ${sort && sort.key === colKey && sort.dir === 'desc' ? 'text-blue-700 font-semibold bg-blue-50' : 'text-gray-600'}`}
          >
            <ArrowUpAZ size={12} /> Sort Z→A
          </button>
        </div>
      )}
      <div className="shrink-0 px-2 py-1.5 border-b border-gray-100">
        <input
          autoFocus
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search…"
          className="w-full border border-gray-200 rounded px-2 py-1 text-[11px] focus:outline-none focus:ring-1 focus:ring-blue-400"
        />
      </div>
      <label className="shrink-0 flex items-center gap-2 px-3 py-1 bg-gray-50/60 border-b border-gray-100 cursor-pointer hover:bg-gray-100">
        <input
          type="checkbox"
          checked={allShownSel}
          ref={el => { if (el) el.indeterminate = !allShownSel && someShownSel; }}
          onChange={toggleAll}
          className="accent-blue-600 w-3 h-3 shrink-0"
        />
        <span className="font-medium text-gray-700">
          {search ? `Select all matches (${shown.length})` : `Select All (${allVals.length})`}
        </span>
      </label>
      <div className="overflow-y-auto" style={{ flex: '1 1 auto', minHeight: 0, maxHeight: 200 }}>
        {shown.length === 0
          ? <p className="text-center text-gray-400 py-3 text-[10px]">No values match</p>
          : shown.map(val => (
            <label key={val} className="flex items-center gap-2 px-3 py-0.5 hover:bg-blue-50 cursor-pointer">
              <input
                type="checkbox"
                checked={localSel.has(val)}
                onChange={() => toggleVal(val)}
                className="accent-blue-600 w-3 h-3 shrink-0"
              />
              <span className="truncate text-gray-700" title={val}>
                {val === '' ? <span className="italic text-gray-400">(blank)</span> : val}
              </span>
            </label>
          ))
        }
      </div>
      <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 border-t border-gray-100 bg-gray-50">
        <button onClick={clearFilter}
          className="text-[11px] text-red-500 hover:text-red-700 hover:underline">
          Clear
        </button>
        <div className="flex gap-1.5">
          <button onClick={onClose}
            className="px-2.5 py-0.5 text-[11px] border border-gray-200 rounded text-gray-600 hover:bg-gray-100">
            Cancel
          </button>
          <button onClick={apply}
            className="px-2.5 py-0.5 text-[11px] bg-blue-600 text-white rounded hover:bg-blue-700 font-medium">
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   Main page
──────────────────────────────────────────────*/
/* ─────────────────────────────────────────────────────────────────────────────
   variant='mssql' (default) → the live page. `A` below IS the object of api.js
   helpers this file has always imported, handed back untouched by
   masterDataApi(), so the request set is identical.

   variant='aks' → the same UI over AKS_SILVER.SLV_DIM_STORE. Two capabilities the
   mirror does not have are hidden rather than faked:
     • DELETE — akash/masterData.js has no delete route (its write path is
       upload → Bronze → promote → assert), so "Delete All Records" is not shown.
     • the Append/Truncate toggle — merge behaviour is fixed per table by
       aksPromote's REGISTRY (ST_MASTER is MERGE), so the request cannot change it.
   Everything else — the 2,000-row fetch, the server `search`, and all the
   client-side column filtering/sorting/reordering built on top of it — works
   unchanged, because the mirror's grid supports exactly page/limit/search.

   variant='mis' → the same PAGE mounted in the MIS module at
   /sf-mis-store-master — the same grid machinery, the same fetch, the same
   filters, sort, column picker, export and uploader. What it is NOT, any more, is
   the same COLUMNS. MIS numbers are sliced by store attributes, and sending a
   reader into the AKASH module to look one up is the friction this removes.

   THREE CHANGES, IN ORDER, BECAUSE THE THIRD UNDOES A PREMISE OF THE FIRST TWO:

   1. It was a WINDOW (db-scripts/350). It read SILVER.VW_MIS_STORE_MASTER, a
      SELECT * view over the planning master, through a read-only slug: grid and
      export, no upload panel.
   2. It became a SECOND MASTER (2026-09-10, db-scripts/353). MIS asked to be able
      to LOAD its store master, so the slug got a real Bronze -> Silver pair and
      the page rendered the full uploader. The table was created LIKE
      SLV_DIM_STORE, so "same grid, same 47 columns" stayed true and this file
      needed one line changed: AKS_MASTER_CAPS['mis-store-master'] in akashApi.js
      from { readOnly: true } to { del: 'all' }.
   3. It became a DIFFERENT DOCUMENT (2026-09-16, db-scripts/377). Step 2's clone
      encoded an assumption nobody had checked — that MIS keeps the same file as
      planning. It does not. MIS keeps ST-MASTER.xlsx sheet 'ST', 795 rows x 24
      columns, sharing six names with the planning file and meaning something
      different by two of them. The table was rebuilt on those 24, so the AKS
      column set would now render a grid of dashes here.

   WHAT THAT COSTS THIS FILE: four constants and a prefs id, resolved once at the
   top of the component (gridColsDef / colWidthDefs / extraLabels / uploadCols)
   and read everywhere below. Nothing else branches on `mis`.

     • it reads and writes AKS_SILVER.SLV_MIS_STORE_MASTER through the
       'mis-store-master' slug and the MIS permission — so an MIS reader still
       needs nothing from the AKASH module, and now neither does an MIS loader.
     • THE UPLOAD PANEL STILL APPEARS ON ITS OWN. Nothing below tests `mis` to
       decide what may be WRITTEN: the panel renders on `A.upload` being defined
       and the delete on `A.del`. Keep it that way — a `mis &&` guard on a control
       is how the page and the server's route set start disagreeing. Deciding
       which COLUMNS to show is a different question and is allowed to branch.
     • IT IS NOT THE PLANNING MASTER, in shape or in rows. Uploading here cannot
       move a plan; the badge says which one you are looking at, and the upload
       panel now names which FILE it wants.
   ───────────────────────────────────────────────────────────────────────────── */
/* ─── "Add Column" dialog ────────────────────────────────────────────────────
   POST /store-master/columns (masterData.js handleAddColumn): ALTER Silver, then
   Bronze, then re-create every SELECT * view the new column broke. The name is
   normalised here exactly as the uploader normalises a header ("Region Grp" →
   REGION_GRP), so the preview shows the header the file must carry.
   ─────────────────────────────────────────────────────────────────────────── */
const ADD_COL_TYPES = [
  { v: 'TEXT',    label: 'Text',             hint: 'codes, names, flags (up to 200 chars)' },
  { v: 'NUMBER',  label: 'Number (decimal)', hint: 'area, APF, percentages' },
  { v: 'INTEGER', label: 'Number (whole)',   hint: 'counts, group numbers' },
  { v: 'DATE',    label: 'Date',             hint: 'YYYY-MM-DD or DD-MMM-YYYY in the file' },
];
const normColName = s => String(s || '').trim().toUpperCase().replace(/[\s-]+/g, '_').replace(/[[\]]/g, '');

function AddColumnDialog({ api, existing, onClose, onAdded }) {
  const [name, setName] = useState('');
  const [type, setType] = useState('TEXT');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const col = normColName(name);
  const nameErr = !col ? ''
    : !/^[A-Z][A-Z0-9_]{1,59}$/.test(col) ? 'Letters, digits and _ only, starting with a letter (2–60 chars).'
    : existing.includes(col) ? `${col} already exists.` : '';
  const canSave = !!col && !nameErr && !busy && !result;

  const save = async () => {
    setBusy(true); setError('');
    try {
      const r = await api.addColumn({ name: col, type, note });
      setResult(r.data);
      toast.success(`Column ${r.data.column} added`);
      onAdded?.();
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Add column failed');
    } finally {
      setBusy(false);
    }
  };

  const views = result?.views;
  return (
    <div className="fixed inset-0 z-[60] bg-black/30 flex items-center justify-center p-4"
      onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md border border-gray-200">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
          <span className="text-sm font-semibold text-gray-800 flex items-center gap-1.5"><Plus size={14} /> Add Column to Store Master</span>
          <button onClick={onClose} disabled={busy} className="text-gray-400 hover:text-gray-600 disabled:opacity-40"><X size={14} /></button>
        </div>

        <div className="p-4 flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="font-medium text-gray-700">Column name</span>
            <input autoFocus value={name} onChange={e => setName(e.target.value)} disabled={busy || !!result}
              placeholder="e.g. REGION_MANAGER"
              className="border border-gray-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono" />
            {col && (
              <span className={nameErr ? 'text-red-600' : 'text-gray-500'}>
                {nameErr || <>File header / DB column: <b className="font-mono text-gray-800">{col}</b></>}
              </span>
            )}
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-gray-700">Type</span>
            <select value={type} onChange={e => setType(e.target.value)} disabled={busy || !!result}
              className="border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
              {ADD_COL_TYPES.map(t => <option key={t.v} value={t.v}>{t.label} — {t.hint}</option>)}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-gray-700">Note <span className="font-normal text-gray-400">(optional; shown in the column list and in the sample's Column Guide)</span></span>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={200} disabled={busy || !!result}
              placeholder="What this column holds"
              className="border border-gray-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </label>

          {!result && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-2 text-amber-800 leading-relaxed">
              <b>This changes the table itself</b> (AKS_SILVER.SLV_DIM_STORE and AKS_BRONZE.BRZ_ST_MASTER) and cannot be
              undone from the page. Views that read the whole store master (VW_DIM_STORE_PLANNING and any others) are
              re-created automatically. The column starts empty for every store. To fill it, download the sample or an
              export, add the values and upload.
            </div>
          )}

          {error && <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-2 text-red-700 break-words">{error}</div>}

          {result && (
            <div className="rounded-lg bg-green-50 border border-green-200 px-2.5 py-2 text-green-800 leading-relaxed">
              <div><b className="font-mono">{result.column}</b> ({result.sfType}) added to Silver and Bronze.</div>
              {views && (
                <div className="mt-1">
                  Views checked: {views.checked.length} · re-created: {views.refreshed.length}
                  {views.refreshed.length > 0 && (
                    <span className="text-green-700"> ({views.refreshed.map(v => v.split('.').pop()).join(', ')})</span>
                  )}
                </div>
              )}
              {views?.failed?.length > 0 && (
                <div className="mt-1.5 text-red-700">
                  {views.failed.length} view(s) need attention:
                  <ul className="list-disc ml-4">
                    {views.failed.map(f => <li key={f.view}><span className="font-mono">{f.view}</span>: {f.error}</li>)}
                  </ul>
                </div>
              )}
              <div className="mt-1">Next: <b>Download Sample Excel</b> (it now carries this column), fill it in, then upload.</div>
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t border-gray-100 flex justify-end gap-2">
          <button onClick={onClose} disabled={busy}
            className="px-3 py-1.5 text-xs font-medium border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50 disabled:opacity-40">
            {result ? 'Close' : 'Cancel'}
          </button>
          {!result && (
            <button onClick={save} disabled={!canSave}
              className="px-3 py-1.5 text-xs font-semibold bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-40">
              {busy ? 'Adding… (re-creating views)' : 'Add Column'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function StoreMaster({ variant = 'mssql' }) {
  const aks = isAks(variant);
  // The MIS window. `aks` stays true for it — it is the same Snowflake column set
  // and the same mirror API — so this only marks what is DIFFERENT about it.
  const mis = variant === 'mis';
  const A0 = useMemo(() => masterDataApi(variant, {
    slug: mis ? 'mis-store-master' : 'store-master',
    // No row-count endpoint on the read-only slug; `count` is optional and the
    // page already treats its absence as "just don't show the sync count".
    countSlug: mis ? undefined : 'sync-store-master-count',
    mssql: {
      get:    getStoreMaster,
      upload: uploadStoreMaster,
      del:    deleteStoreMaster,
      count:  getSyncStoreMasterCount,
      supportsUploadMode: true,
    },
  }), [variant]);
  // RBAC (Role Management, per page): the page renders its upload panel on `A.upload` and its
  // Delete All / Truncate on `A.del`, so removing them here hides every one of those controls for
  // a role without this page's `upload` / `delete` - one switch each, no per-button edits to drift.
  const canUp = pageCan('upload'), canDel = pageCan('delete');
  const A = useMemo(() => ({ ...A0, upload: canUp ? A0.upload : undefined, del: canDel ? A0.del : undefined }),
    [A0, canUp, canDel]);

  /* "Last loaded <when> · <file> · <user> · <rows>" in the upload panel header.
     A.lastLoad is undefined on SQL Server (no upload log there), which switches
     the line off rather than firing a request that would 404. */
  const [loadStamp, setLoadStamp] = useState(0);   // bumped after an upload lands
  const { map: lastLoadMap, known: lastLoadKnown } = useLastLoad(A.lastLoad, loadStamp);
  /* ── THE VARIANT'S COLUMN SET ──────────────────────────────────────────────
     Everything below reads these four instead of the module-level constants, so
     adding a fourth variant is a row here rather than a `mis ?` scattered through
     the grid, the picker, the resizer and the export.

     The MIS variant is NOT the AKS variant with a different table name any more
     (db-scripts/377): AKS_SILVER.SLV_MIS_STORE_MASTER now carries ST-MASTER.xlsx's
     own 24 columns, of which the AKS grid's 31 would have matched six. */
  const gridColsDef  = mis ? MIS_ALL_COLS      : ALL_COLS;
  const colWidthDefs = mis ? MIS_COL_WIDTHS    : DEFAULT_COL_WIDTHS;
  const extraLabels  = mis ? {}                : EXTRA_COL_LABELS;
  const baseUploadCols = mis ? COLUMNS_DEF_MIS : (aks ? COLUMNS_DEF_AKS : COLUMNS_DEF);

  /* The LIVE column list, where the server offers one (A.columns, planning master
     only). The fixed lists above are the documented contract; a column added from
     "Add Column" exists only in the table, so it is appended here from the server's
     answer with its COMMENT as the note. That keeps "View expected columns" and the
     export in step with what the uploader will actually accept. */
  const [liveCols, setLiveCols] = useState([]);
  const [addColOpen, setAddColOpen] = useState(false);
  const loadLiveCols = () => {
    if (!A.columns) return;
    A.columns().then(r => setLiveCols(r.data?.columns || [])).catch(() => {});
  };
  useEffect(loadLiveCols, [A]);
  const uploadCols = useMemo(() => {
    if (!liveCols.length) return baseUploadCols;
    const known = new Set(baseUploadCols.map(c => c.name.toUpperCase()));
    const extra = liveCols
      .filter(c => !known.has(String(c.name).toUpperCase()))
      .map(c => ({ name: c.name, required: false, note: `${c.kind}${c.comment ? ` — ${c.comment}` : ''}` }));
    return extra.length ? [...baseUploadCols, ...extra] : baseUploadCols;
  }, [baseUploadCols, liveCols]);

  /* The sample is built by the SERVER (masterData.js handleSample): four dummy rows
     over the live column list, plus a Column Guide sheet. Its DUMMY-nn keys are
     refused by the uploader, so it cannot land in the plan universe by accident. */
  const downloadSample = (aks && !mis && A.sample) ? async () => {
    try {
      const r = await A.sample();
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Store_Master_SAMPLE.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Could not build the sample file');
    }
  } : null;

  // Column layout is per-user AND per-module: the grids expose different
  // columns, so sharing one prefs row would let one module's saved order hide a
  // column that only exists in the other.
  /* THE MIS GRID NOW KEEPS ITS OWN ROW. It used to share 'aks-store-master' on
     the stated grounds that the two were the same columns over the same shape —
     true then, false since 377. Sharing it now would replay an AKS order of
     STATUS / OP_DATE / CLUSTER onto a table that has none of them, and the merge
     in the prefs loader only APPENDS unknown keys, so the MIS columns would all
     land after a run of dead ones. A distinct id also means neither user's saved
     layout has to be reset by hand. */
  const prefsId = mis ? 'mis-store-master' : (aks ? 'aks-store-master' : 'store-master');

  const [data, setData]           = useState([]);
  const [extraCols, setExtraCols] = useState([]);   // columns present in the data but not in ALL_COLS
  const [total, setTotal]         = useState(0);
  const [search, setSearch]       = useState('');
  const [loading, setLoading]     = useState(false);
  const [counts, setCounts]       = useState({});
  const [uploadMode, setUploadMode] = useState('append');
  const [uploadOpen, setUploadOpen] = useState(true)   /* Back to OPEN. This page
    wraps BulkUpload in its own "Show Upload Panel" bar, and BulkUpload now collapses
    itself — two collapses in series meant two clicks to reach the drop zone. The
    wrapper stays mounted; BulkUpload's own header is the single control, matching
    the other 27 uploaders. */   /* Collapsed by default — the grid is what the page is for, and
                                      the panel is one click away. Was `window.innerWidth >= 1024`,
                                      which meant every desktop opened with the table pushed down. */;
  const [mobileUploadOpen, setMobileUploadOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting]   = useState(false);

  /* column visibility */
  const [hiddenCols, setHiddenCols] = useState(() => new Set(gridColsDef.filter(c => !c.on).map(c => c.key)));
  const [colMenuOpen, setColMenuOpen] = useState(false);
  const colMenuRef = useRef(null);

  /* column order (drag-to-reorder) */
  const [colOrder, setColOrder] = useState(() => gridColsDef.map(c => c.key));

  /* column widths (drag-to-resize) */
  const [colWidths, setColWidths] = useState(() => ({ ...colWidthDefs }));
  const resizingRef = useRef(null);

  /* drag state for column reorder */
  const [dragCol, setDragCol]       = useState(null);
  const [dragOverCol, setDragOverCol] = useState(null);

  /* prefs persistence — skip first render, then debounce save */
  const prefsReady  = useRef(false);   // true once loaded from DB
  const saveTimer   = useRef(null);

  /* load prefs on mount */
  useEffect(() => {
    getTablePrefs(prefsId)
      .then(res => {
        const p = res.data;
        if (p.col_order   && Array.isArray(p.col_order)) {
          // append any columns added after these prefs were saved (e.g. CLUSTER)
          const known = new Set(p.col_order);
          const merged = [...p.col_order, ...allCols.map(c => c.key).filter(k => !known.has(k))];
          setColOrder(merged);
        }
        if (p.col_widths  && typeof p.col_widths === 'object') {
          // clamp any saved widths to the current minimum (55px)
          const clamped = Object.fromEntries(
            Object.entries(p.col_widths).map(([k, v]) => [k, Math.max(55, v)])
          );
          setColWidths(clamped);
        }
        if (p.hidden_cols && Array.isArray(p.hidden_cols)) setHiddenCols(new Set(p.hidden_cols));
      })
      .catch(() => {})  // silent — defaults remain
      .finally(() => { prefsReady.current = true; });
  }, []);

  /* debounced save whenever layout changes */
  useEffect(() => {
    if (!prefsReady.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTablePrefs(prefsId, {
        col_order:   colOrder,
        col_widths:  colWidths,
        hidden_cols: [...hiddenCols],
      }).catch(() => {});
    }, 1000);
    return () => clearTimeout(saveTimer.current);
  }, [colOrder, colWidths, hiddenCols]);

  /* column filters */
  const [colFilters, setColFilters] = useState({});
  const [filterAnchor, setFilterAnchor] = useState(null);

  /* column sort (session-only) */
  const [sort, setSort] = useState(null); // { key, dir: 'asc' | 'desc' } | null
  const toggleSort = key =>
    setSort(prev => {
      if (!prev || prev.key !== key) return { key, dir: 'asc' };
      if (prev.dir === 'asc') return { key, dir: 'desc' };
      return null;
    });

  // Curated columns + any extra columns discovered in the data (e.g. BK_FLD_STATUS, IS_DIMAPUR_MODEL,
  // WINTER_GROUP) so the grid renders the FULL table, not just the hardcoded list.
  const allCols = useMemo(
    () => [...gridColsDef, ...extraCols.map(k => ({ key: k, label: extraLabels[k] || k, on: true }))],
    [extraCols, gridColsDef, extraLabels]
  );

  const visibleCols = useMemo(() => {
    const ordered  = colOrder.map(key => allCols.find(c => c.key === key)).filter(Boolean);
    const inOrder  = new Set(colOrder);
    const appended = allCols.filter(c => !inOrder.has(c.key));  // cols not yet in the (saved) order
    return [...ordered, ...appended].filter(c => !hiddenCols.has(c.key));
  }, [colOrder, hiddenCols, allCols]);

  /* exact pixel width so table-layout:fixed never stretches columns */
  const tableWidth = useMemo(() =>
    28 + visibleCols.reduce((sum, col) => sum + (colWidths[col.key] || colWidthDefs[col.key] || 80), 0),
    [visibleCols, colWidths]
  );

  const activeFilterCount = Object.keys(colFilters).length;

  const filteredRows = useMemo(() => {
    const entries = Object.entries(colFilters);
    if (entries.length === 0) return data;
    return data.filter(row =>
      entries.every(([key, selected]) => !selected || selected.has(String(row[key] ?? '')))
    );
  }, [data, colFilters]);

  const sortedRows = useMemo(() => {
    if (!sort) return filteredRows;
    const arr = [...filteredRows];
    arr.sort((r1, r2) => {
      const c = compareVals(r1[sort.key], r2[sort.key]);
      return sort.dir === 'asc' ? c : -c;
    });
    return arr;
  }, [filteredRows, sort]);

  const toggleCol = key =>
    setHiddenCols(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });

  /* close column-menu on outside click */
  useEffect(() => {
    const h = e => { if (colMenuRef.current && !colMenuRef.current.contains(e.target)) setColMenuOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  /* ── column resize ── */
  const handleResizeStart = (e, key) => {
    e.preventDefault();
    e.stopPropagation();
    const th = e.currentTarget.closest('th');
    const startW = th ? th.offsetWidth : (colWidths[key] || colWidthDefs[key] || 80);
    resizingRef.current = { key, startX: e.clientX, startW };

    const onMove = ev => {
      if (!resizingRef.current) return;
      const { key: k, startX, startW: sw } = resizingRef.current;
      const newW = Math.max(55, sw + toCss(ev.clientX - startX));
      setColWidths(prev => ({ ...prev, [k]: newW }));
    };
    const onUp = () => {
      resizingRef.current = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  /* ── column drag-to-reorder ── */
  const handleDragStart = (e, key) => {
    setDragCol(key);
    e.dataTransfer.effectAllowed = 'move';
    // Custom compact drag image
    const ghost = document.createElement('div');
    ghost.style.cssText = 'position:fixed;top:-200px;left:-200px;background:#2563eb;color:#fff;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;white-space:nowrap;';
    ghost.textContent = allCols.find(c => c.key === key)?.label || key;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 0, 0);
    setTimeout(() => document.body.removeChild(ghost), 0);
  };

  const handleDragOver = (e, key) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (key !== dragCol) setDragOverCol(key);
  };

  const handleDrop = (e, key) => {
    e.preventDefault();
    if (!dragCol || dragCol === key) { setDragCol(null); setDragOverCol(null); return; }
    setColOrder(prev => {
      const arr = [...prev];
      const from = arr.indexOf(dragCol);
      const to   = arr.indexOf(key);
      if (from === -1 || to === -1) return prev;
      arr.splice(from, 1);
      arr.splice(to, 0, dragCol);
      return arr;
    });
    setDragCol(null);
    setDragOverCol(null);
  };

  const handleDragEnd = () => { setDragCol(null); setDragOverCol(null); };

  const fetchData = async (s = search) => {
    setLoading(true);
    try {
      const res = await A.get({ page: 1, limit: 2000, search: s });
      const rows = res.data.data || [];
      setData(rows);
      setTotal(res.data.total);
      // Discover any columns the table has beyond the curated list (minus internal ones) and
      // surface them, so the grid always reflects the full ST_MASTER table.
      if (rows.length) {
        const known = new Set(gridColsDef.map(c => c.key));
        const found = Object.keys(rows[0]).filter(k => !known.has(k) && !INTERNAL_COLS.has(k));
        if (found.length) {
          setExtraCols(prev => { const m = [...prev]; for (const k of found) if (!m.includes(k)) m.push(k); return m; });
          setColOrder(prev => { const add = found.filter(k => !prev.includes(k)); return add.length ? [...prev, ...add] : prev; });
        }
      }
    } catch {
      toast.error('Failed to load store master data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    A.count?.().then(r => setCounts(r.data || {})).catch(() => {});
  }, [A]);

  /* debounced search on change */
  const searchDebounce = useRef(null);
  useEffect(() => {
    clearTimeout(searchDebounce.current);
    searchDebounce.current = setTimeout(() => fetchData(search), 300);
    return () => clearTimeout(searchDebounce.current);
  }, [search]);

  const handleUpload = async (file, onProgress) => {
    const res = await A.upload(file, onProgress, uploadMode);
    // upload.js returns { success: <rows> }; the mirror returns { success: true,
    // rowsInserted }. uploadedRowCount() reads both — `true > 0` is false, so a
    // raw `res.data.success > 0` would silently skip the toast AND the refetch.
    const rows = uploadedRowCount(res);
    if (rows > 0) {
      toast.success(`${rows} stores ${(!aks && uploadMode === 'truncate') ? 'replaced' : 'uploaded'}`);
      fetchData('');
      setLoadStamp(n => n + 1);   // re-read "Last loaded …" now that a load has landed
    }
    return res;
  };

  const handleDeleteAll = async () => {
    if (!A.del) return;           // not reachable: the button is not rendered
    setDeleting(true);
    try {
      await A.del();
      toast.success(mis ? 'All MIS store master records deleted' : 'All store master records deleted');
      fetchData('');
      A.count?.().then(r => setCounts(r.data || {})).catch(() => {});
    } catch {
      toast.error('Delete failed');
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  /* lock outer scroll container while this page is mounted */
  useEffect(() => {
    const el = document.getElementById('app-scroll-container');
    if (!el) return;
    const prev = el.style.overflowY;
    el.style.overflowY = 'hidden';
    return () => { el.style.overflowY = prev; };
  }, []);

  const openFilter = (col, e) => {
    e.stopPropagation();
    const rect = cssRect(e.currentTarget);
    setFilterAnchor({ key: col.key, colLabel: col.label, anchorRect: rect });
  };

  return (
    <div className="flex flex-col gap-2 flex-1 min-h-0 overflow-hidden">

      {/* ── title bar ── */}
      <div className="shrink-0 px-0.5 flex items-center justify-between">
        <h1 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
          <Store size={14} className="text-blue-600" /> Store Master
          {aks ? (
            <>
              {/* The object actually being read, spelled out. With the same grid
                  now mounted in two modules over two different Snowflake names, a
                  header saying only "Store Master" would leave a reader guessing
                  which one they are looking at. */}
              <span
                title={mis
                  ? 'Snowflake table: V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER — the MIS module\'s own store master, loaded from this page. Its own 24-column document (ST-MASTER.xlsx sheet ST), not a copy of the planning master (db-scripts/377).'
                  : 'Snowflake table: V2RETAIL.AKS_SILVER.SLV_DIM_STORE'}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-sky-200 bg-sky-50 text-sky-700 text-[10px] font-mono font-semibold leading-none"
              >
                <Database size={10} className="text-sky-400 shrink-0" />{' '}
                {mis ? 'AKS_SILVER.SLV_MIS_STORE_MASTER' : 'AKS_SILVER.SLV_DIM_STORE'}
              </span>
              <span className="text-[10px] font-normal text-sky-700/80">{sourceLabel(variant)}</span>
              {/* Says WHOSE master this is, now that there are two of them and both
                  are loadable. It replaces the old "read-only" chip, which described
                  the view this page used to read. */}
              {mis && (
                <span className="text-[10px] font-normal text-gray-400"
                      title="The MIS module's own store master — its own document (ST-MASTER.xlsx sheet ST, 24 columns), not a copy of the planning master (AKASH SIR MODULE → Master Data → Store Master, AKS_SILVER.SLV_DIM_STORE, 48 columns). The two share no uploader and no columns to speak of, so nothing here can move a plan. NOTE: 'AREA' on this page is a REGION CODE (N2, E9); floor space is 'St Area' / 'Act Area'.">
                  MIS master
                </span>
              )}
            </>
          ) : (
            <TableNameBadge table="ST_MASTER" />
          )}
        </h1>
        {/* Mobile-only: open upload drawer. Driven by `A.upload`, so a variant
            whose slug registers no POST simply does not get the button. */}
        <button
          hidden={!A.upload}
          onClick={() => setMobileUploadOpen(true)}
          className="md:hidden flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium bg-blue-50 border border-blue-200 text-blue-700 rounded-lg hover:bg-blue-100 transition"
        >
          <FilePlus2 size={11} /> Upload
        </button>
      </div>

      {/* ── body: upload panel ABOVE, table below ── */}
      <div className="flex flex-col gap-2 flex-1 min-h-0">

        {/* ── Upload panel (above the table) — hidden on mobile, shown on md+ ──
            Absent entirely when the variant cannot write. `A.upload` is the test
            rather than a `mis` flag, so the panel follows the API's actual
            capability and the two cannot drift apart — which is exactly what
            earned it: the MIS master grew this panel with no edit here at all when
            db-scripts/353 gave its slug a real table to load. */}
        <div className={`${A.upload ? 'hidden md:block' : 'hidden'} shrink-0`}>
          {uploadOpen ? (
            <div className="flex flex-col gap-2">
              {/* toolbar: mode + delete + hide (single full-width row) */}
              <div className="flex items-center flex-wrap gap-2 bg-white rounded-lg border border-gray-200 shadow-sm px-3 py-2">
                {A.supportsUploadMode ? (
                  <>
                    <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide shrink-0">Upload Mode</span>
                    <div className="flex rounded-lg border border-gray-200 overflow-hidden text-[11px] font-medium shrink-0">
                      <button onClick={() => setUploadMode('append')}
                        className={`flex items-center gap-1 px-2.5 py-1 transition ${uploadMode === 'append' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                        <FilePlus2 size={11} /> Append
                      </button>
                      <button onClick={() => setUploadMode('truncate')}
                        className={`flex items-center gap-1 px-2.5 py-1 border-l border-gray-200 transition ${uploadMode === 'truncate' ? 'bg-orange-500 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                        <DatabaseZap size={11} /> Truncate
                      </button>
                    </div>
                  </>
                ) : (
                  <span className="text-[11px] text-gray-500 shrink-0">
                    <span className="font-semibold uppercase tracking-wide">Upload Mode</span>{' '}
                    <span className="font-mono text-sky-700">MERGE</span> — fixed by the Bronze→Silver
                    promotion contract for this table, so there is no append/truncate choice.
                  </span>
                )}
                {A.del && !confirmDelete ? (
                  <button onClick={() => setConfirmDelete(true)}
                    className="flex items-center gap-1.5 px-3 py-1 text-[11px] font-medium text-red-600 border border-red-200 rounded-lg hover:bg-red-50 transition shrink-0">
                    <Trash2 size={11} /> Delete All Records
                  </button>
                ) : !A.del ? null : (
                  <div className="flex items-center gap-1.5 px-2 py-1 bg-red-50 border border-red-300 rounded-lg shrink-0">
                    <AlertTriangle size={11} className="text-red-600 shrink-0" />
                    <span className="text-[11px] text-red-700 font-medium">Delete all {fmtN(total)} records?</span>
                    <button onClick={handleDeleteAll} disabled={deleting}
                      className="px-2 py-0.5 text-[10px] font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50">
                      {deleting ? 'Deleting…' : 'Yes, Delete'}
                    </button>
                    <button onClick={() => setConfirmDelete(false)}
                      className="px-2 py-0.5 text-[10px] font-medium border border-gray-300 text-gray-600 rounded hover:bg-gray-100">
                      Cancel
                    </button>
                  </div>
                )}
                <button onClick={() => setUploadOpen(false)} title="Hide upload panel"
                  className="ml-auto p-1 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition shrink-0">
                  <ChevronUp size={14} />
                </button>
              </div>
              {/* bulk upload — full width, collapsible so it doesn't crowd the table */}
              <BulkUpload
                title={mis ? 'Bulk Upload MIS Store Master' : 'Bulk Upload Store Master'}
                /* Names the FILE and the TARGET TABLE. It used to name only the
                   table, on the reasoning that the two masters take the same file
                   — they do not, and that assumption is what put the planning
                   master's file into the MIS table on 10-Sep-2026. */
                description={aks
                  ? `Upload ${mis ? 'ST-MASTER.xlsx (sheet ST) — the MIS module\'s own 24-column store master, NOT the planning master\'s STORE MASTER.xlsx' : 'STORE MASTER.xlsx'} — loaded to AKS_BRONZE, then promoted and MERGEd into ${mis ? 'AKS_SILVER.SLV_MIS_STORE_MASTER (the planning master is not touched)' : 'AKS_SILVER.SLV_DIM_STORE'} by ST_CD in the same request. If the promotion or its uniqueness assertion fails the upload is rejected, so a success message always means Silver is current.`
                  : (uploadMode === 'truncate' ? 'Upload STORE MASTER.xlsx — truncate then replace all' : 'Upload STORE MASTER.xlsx — upsert by ST_CD')}
                columns={uploadCols}
                onTemplate={downloadSample}
                templateLabel="Download Sample Excel"
                sampleCsv={!downloadSample}
                onUpload={handleUpload}
                lastLoad={lastLoadMap[A.slug || 'store-master']}
                lastLoadKnown={lastLoadKnown}
                collapsible
              />
            </div>
          ) : (
            <button onClick={() => setUploadOpen(true)} title="Show upload panel"
              className="w-full flex items-center justify-center gap-2 py-1.5 bg-white border border-gray-200 rounded-lg shadow-sm text-gray-500 hover:text-blue-600 hover:border-blue-200 transition text-[11px] font-medium">
              <ChevronDown size={13} /> Show Upload Panel
            </button>
          )}
        </div>

        {/* ── data panel (full width, below) ── */}
        <div className="flex-1 min-w-0 flex flex-col gap-2 min-h-0">

          {/* search — live on change, no button needed */}
          <div className="shrink-0 flex gap-2 items-center">
            <div className="relative flex-1">
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search store code or name…"
                className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white pr-7"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          {/* ── table card ── */}
          <div className="flex-1 min-h-0 bg-white rounded-lg border border-gray-200 shadow-sm flex flex-col overflow-hidden">

        {/* toolbar */}
        <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-gray-100 bg-gray-50/60">
          <span className="text-[11px] text-gray-500 flex-1">
            {loading ? 'Loading…' : `${fmtN(filteredRows.length)} of ${fmtN(data.length)} stores`}
          </span>
          {activeFilterCount > 0 && (
            <button
              onClick={() => setColFilters({})}
              className="flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium bg-orange-50 border border-orange-200 text-orange-700 rounded hover:bg-orange-100"
            >
              <X size={9} /> Clear {activeFilterCount} filter{activeFilterCount > 1 ? 's' : ''}
            </button>
          )}

          <button title={!pageCan('export') ? pageDenyTitle('export') : undefined}
            onClick={() => exportDataCsv(sortedRows, uploadCols, mis ? 'mis_store_master_export' : 'store_master_export')}
            disabled={filteredRows.length === 0 || !pageCan('export')}
            className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-green-200 text-green-700 hover:bg-green-50 transition disabled:opacity-40"
          >
            <Download size={11} /> Export Data
          </button>

          <TruncateButton
            onDelete={A.del} total={total} label="store master"
            note={aks ? 'clears Silver and Bronze on the mirror' : undefined}
            onDone={() => { fetchData(''); A.count?.().then(r => setCounts(r.data || {})).catch(() => {}); }}
          />

          {A.addColumn && (
            <button
              onClick={() => setAddColOpen(true)}
              title="Add a new column to the store master (Silver + Bronze). It then shows in the grid, the sample file and the uploader."
              className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-blue-200 text-blue-700 hover:bg-blue-50 transition"
            >
              <Plus size={11} /> Add Column
            </button>
          )}

          {/* column visibility + order reset */}
          <div className="relative" ref={colMenuRef}>
            <button
              onClick={() => setColMenuOpen(v => !v)}
              className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border transition
                ${colMenuOpen ? 'bg-blue-50 border-blue-300 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-100'}`}
            >
              <SlidersHorizontal size={11} /> Columns
              <span className="ml-0.5 bg-blue-100 text-blue-700 text-[9px] font-bold px-1 rounded">{visibleCols.length}</span>
            </button>
            {colMenuOpen && (
              <div className="absolute right-0 top-full mt-1 z-50 bg-white border border-gray-200 rounded-lg shadow-xl w-52 flex flex-col" style={{ maxHeight: 340 }}>
                <div className="px-3 py-2 border-b border-gray-100 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-gray-700">Toggle Columns</span>
                  <div className="flex gap-2">
                    <button onClick={() => setHiddenCols(new Set())} className="text-[10px] text-blue-600 hover:underline">All</button>
                    <button onClick={() => setHiddenCols(new Set(allCols.map(c => c.key)))} className="text-[10px] text-gray-400 hover:underline">None</button>
                    <button
                      onClick={() => { setColOrder(allCols.map(c => c.key)); setColWidths({ ...colWidthDefs }); }}
                      className="text-[10px] text-orange-500 hover:underline"
                      title="Reset column order and widths"
                    >Reset</button>
                  </div>
                </div>
                <div className="overflow-y-auto flex-1 py-1">
                  {allCols.map(c => (
                    <label key={c.key} className="flex items-center gap-2 px-3 py-1 hover:bg-gray-50 cursor-pointer">
                      <input type="checkbox" checked={!hiddenCols.has(c.key)} onChange={() => toggleCol(c.key)} className="accent-blue-600 w-3 h-3" />
                      <span className="text-[11px] text-gray-700">{c.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* table */}
        {loading ? (
          <div className="flex-1 flex items-center justify-center text-gray-400 text-xs">Loading…</div>
        ) : data.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-gray-400 text-xs gap-1">
            <Store size={24} className="opacity-30" />
            {/* The DataV2 sync is an MSSQL operation — the wrong instruction on
                either Snowflake variant, and doubly so on the MIS master, which is
                loaded from a different file entirely. */}
            {aks ? 'No stores found.'
                 : <>No stores found. <Link to="/store-master-sync" className="text-blue-600 hover:underline">Sync from DataV2</Link></>}
          </div>
        ) : (
          <div className="flex-1 overflow-auto">
            <table
              className="text-[11px] border-collapse"
              style={{ tableLayout: 'fixed', width: tableWidth }}
            >
              <colgroup>
                <col style={{ width: 28 }} />
                {visibleCols.map(col => (
                  <col key={col.key} style={{ width: colWidths[col.key] || colWidthDefs[col.key] || 80 }} />
                ))}
              </colgroup>
              <thead className="sticky top-0 z-20">
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className="px-2 py-1.5 text-left font-semibold text-[10px] text-gray-500 uppercase tracking-wide bg-gray-50 select-none sticky left-0 z-30" style={{ width: 28 }}>#</th>
                  {visibleCols.map(col => {
                    const isFiltered  = !!colFilters[col.key];
                    const isSorted     = sort && sort.key === col.key;
                    const isDragTarget = dragOverCol === col.key && dragCol !== col.key;
                    const isDragging   = dragCol === col.key;
                    return (
                      <th
                        key={col.key}
                        draggable={!col.sticky}
                        onDragStart={!col.sticky ? e => handleDragStart(e, col.key) : undefined}
                        onDragOver={e => handleDragOver(e, col.key)}
                        onDrop={e => handleDrop(e, col.key)}
                        onDragEnd={handleDragEnd}
                        style={{ userSelect: 'none', width: colWidths[col.key] || colWidthDefs[col.key] || 80 }}
                        className={`py-1.5 text-left text-[10px] text-gray-500 uppercase tracking-wide bg-gray-50 group/col
                          ${col.sticky ? 'sticky left-7 z-30 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.08)]' : 'relative'}
                          ${isDragTarget ? 'border-l-2 border-blue-500' : ''}
                          ${isDragging  ? 'opacity-40' : ''}`}
                      >
                        {/* header content */}
                        <div style={{ position: 'relative', width: '100%', padding: '0 6px', boxSizing: 'border-box', minHeight: 18 }}>
                          {/* label — click to sort */}
                          <div
                            title={`${col.label} — click to sort`}
                            onClick={() => toggleSort(col.key)}
                            style={{
                              display: 'block',
                              width: '100%',
                              overflow: 'hidden',
                              cursor: 'pointer',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              lineHeight: '18px',
                              fontWeight: 600,
                              color: (isFiltered || isSorted) ? '#1d4ed8' : '#6b7280',
                              fontSize: 10,
                              textTransform: 'uppercase',
                              letterSpacing: '0.05em',
                              paddingRight: 22,
                            }}
                          >
                            {col.label}
                          </div>
                          {/* icons — always visible */}
                          <div
                            style={{
                              position: 'absolute', right: 0, top: 0, bottom: 0,
                              display: 'flex', alignItems: 'center', gap: 2, paddingRight: 2, paddingLeft: 4,
                              background: 'linear-gradient(to right, transparent, #f9fafb 40%)',
                            }}
                          >
                            {isSorted && (
                              sort.dir === 'asc'
                                ? <ChevronUp size={11} className="shrink-0 text-blue-600" />
                                : <ChevronDown size={11} className="shrink-0 text-blue-600" />
                            )}
                            {!col.sticky && (
                              <GripVertical size={10} className="shrink-0 cursor-grab active:cursor-grabbing text-gray-300 hover:text-gray-500" />
                            )}
                            <button
                              onClick={e => openFilter(col, e)}
                              title={`Filter by ${col.label}`}
                              className={`shrink-0 rounded p-0.5 transition
                                ${isFiltered ? 'text-blue-600 bg-blue-100' : 'text-gray-300 hover:text-blue-600 hover:bg-blue-50'}`}
                            >
                              <ListFilter size={10} />
                            </button>
                          </div>
                        </div>
                        {/* resize handle */}
                        <div
                          onMouseDown={e => handleResizeStart(e, col.key)}
                          title="Drag to resize"
                          style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 5, cursor: 'col-resize', zIndex: 2 }}
                          className="hover:bg-blue-400/50 active:bg-blue-500/60"
                        />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {sortedRows.map((row, i) => (
                  <tr key={row.ST_CD || i}
                    className={`border-b border-gray-100 hover:bg-blue-50/40 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : 'bg-white'}`}>
                    <td className={`px-2 py-1 text-gray-400 text-[10px] overflow-hidden sticky left-0 z-10 ${i % 2 === 1 ? 'bg-gray-50' : 'bg-white'}`}>{i + 1}</td>
                    {visibleCols.map(col => (
                      <td key={col.key}
                        className={`px-1.5 py-1 text-gray-700 overflow-hidden text-ellipsis whitespace-nowrap
                          ${col.sticky ? `sticky left-7 z-10 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.06)] font-mono font-semibold text-blue-800 ${i % 2 === 1 ? 'bg-gray-50' : 'bg-white'}` : ''}`}>
                        {col.render ? col.render(row[col.key]) : (row[col.key] ?? '—')}
                      </td>
                    ))}
                  </tr>
                ))}
                {filteredRows.length === 0 && (
                  <tr>
                    <td colSpan={visibleCols.length + 1} className="text-center py-8 text-gray-400 text-xs">
                      No rows match the active filters.
                      <button onClick={() => setColFilters({})} className="ml-2 text-blue-600 hover:underline">Clear filters</button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </div>{/* end RIGHT panel */}
      </div>{/* end two-column */}

      {/* ── Mobile upload bottom drawer (md:hidden so only rendered on mobile) ── */}
      {mobileUploadOpen && (
        <div className="md:hidden fixed inset-0 z-50 flex flex-col justify-end">
          {/* backdrop */}
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            onClick={() => setMobileUploadOpen(false)}
          />
          {/* sheet */}
          <div className="relative bg-white rounded-t-2xl shadow-2xl flex flex-col overflow-hidden" style={{ maxHeight: '85vh' }}>
            {/* sheet header */}
            <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-gray-200">
              <span className="text-sm font-semibold text-gray-800">Upload Store Master</span>
              <button
                onClick={() => setMobileUploadOpen(false)}
                className="p-1.5 text-gray-400 hover:text-gray-600 rounded-full hover:bg-gray-100 transition"
              >
                <X size={16} />
              </button>
            </div>
            {/* sheet content */}
            <div className="overflow-y-auto flex-1 p-4 flex flex-col gap-3">
              {/* upload mode + delete */}
              <div className="bg-gray-50 rounded-lg border border-gray-200 px-3 py-3 flex flex-col gap-2.5">
                <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Upload Mode</span>
                {A.supportsUploadMode ? (
                  <div className="flex rounded-lg border border-gray-200 overflow-hidden text-[11px] font-medium">
                    <button
                      onClick={() => setUploadMode('append')}
                      className={`flex-1 flex items-center justify-center gap-1 px-2.5 py-2 transition ${uploadMode === 'append' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                    >
                      <FilePlus2 size={11} /> Append
                    </button>
                    <button
                      onClick={() => setUploadMode('truncate')}
                      className={`flex-1 flex items-center justify-center gap-1 px-2.5 py-2 border-l border-gray-200 transition ${uploadMode === 'truncate' ? 'bg-orange-500 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                    >
                      <DatabaseZap size={11} /> Truncate
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-gray-500">
                    <span className="font-mono text-sky-700">MERGE</span> — fixed by the Bronze→Silver
                    promotion contract for this table.
                  </p>
                )}
                {A.del && !confirmDelete ? (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    className="flex items-center gap-1.5 px-3 py-2 text-[11px] font-medium text-red-600 border border-red-200 rounded-lg hover:bg-red-50 transition w-full justify-center"
                  >
                    <Trash2 size={11} /> Delete All Records
                  </button>
                ) : !A.del ? null : (
                  <div className="flex flex-col gap-1.5 px-2 py-2 bg-red-50 border border-red-300 rounded-lg">
                    <div className="flex items-center gap-1">
                      <AlertTriangle size={11} className="text-red-600 shrink-0" />
                      <span className="text-[11px] text-red-700 font-medium">Delete all {fmtN(total)} records?</span>
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        onClick={handleDeleteAll}
                        disabled={deleting}
                        className="flex-1 py-1 text-[10px] font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50"
                      >
                        {deleting ? 'Deleting…' : 'Yes, Delete'}
                      </button>
                      <button
                        onClick={() => setConfirmDelete(false)}
                        className="flex-1 py-1 text-[10px] font-medium border border-gray-300 text-gray-600 rounded hover:bg-gray-100"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <BulkUpload
                title={mis ? 'Bulk Upload MIS Store Master' : 'Bulk Upload Store Master'}
                description={aks
                  ? `Upload ${mis ? 'ST-MASTER.xlsx (sheet ST)' : 'STORE MASTER.xlsx'} — Bronze load, then MERGE into ${mis ? 'the MIS master' : 'Silver'} by ST_CD in the same request.`
                  : (uploadMode === 'truncate' ? 'Upload STORE MASTER.xlsx — truncate then replace all' : 'Upload STORE MASTER.xlsx — upsert by ST_CD')}
                columns={uploadCols}
                onTemplate={downloadSample}
                templateLabel="Download Sample Excel"
                sampleCsv={!downloadSample}
                onUpload={handleUpload}
                lastLoad={lastLoadMap[A.slug || 'store-master']}
                lastLoadKnown={lastLoadKnown}
              />
            </div>
          </div>
        </div>
      )}

      {addColOpen && (
        <AddColumnDialog
          api={A}
          existing={liveCols.map(c => String(c.name).toUpperCase())}
          onClose={() => setAddColOpen(false)}
          onAdded={() => { loadLiveCols(); fetchData(); }}
        />
      )}

      {/* ── Excel-style filter dropdown ── */}
      {filterAnchor && (
        <ColFilterDropdown
          colKey={filterAnchor.key}
          colLabel={filterAnchor.colLabel}
          anchorRect={filterAnchor.anchorRect}
          allData={data}
          colFilters={colFilters}
          setColFilters={setColFilters}
          onClose={() => setFilterAnchor(null)}
          onSort={(key, dir) => setSort({ key, dir })}
          sort={sort}
        />
      )}
    </div>
  );
}
