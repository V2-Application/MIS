/* Auto Sale Plan (Ajay) - the algo of every grid column (template A..CI), base month and next months.
   Used by the header hover cards (DataTable `algo`) and the Ajay Info page. Keyed by the OLD engine name (the
   table column). Same text as the column reference page https://claude.ai/artifact/KeV6j89qcd4cPFZkUQLuSQ -
   keep the two in step.
   [template col, block, unit, base month, next months, header (row 3), new engine name] */
const AJ_COL_ALGO = {
  MONTH_YEAR: ["A","Store · category · days","","As-of month","Each later plan month","MONTH_YEAR","MONTH_YEAR"],
  MONTH_NO: ["B","Store · category · days","","0","1, 2, 3 …","MONTH_NO","MONTH_NO"],
  ST_CD: ["C","Store · category · days","","Store master (in scope, store × MAJ CAT with sale, budget, display or stock)","Same rows as base","ST_CD","ST_CD"],
  ST_NM: ["D","Store · category · days","","Store master","Same","ST_NM","ST_NM"],
  OP_DATE: ["E","Store · category · days","","MIS store master opening date, else store master OP_DATE","Same","OP DATE","OP_DATE"],
  MTD_DAYS: ["F","Store · category · days","days","MIN(DAY(as-of), MAX(as-of − OP DATE + 1, 0))","Same as base month","MTD DAYS","MTD_DAYS"],
  L7_DAYS: ["G","Store · category · days","days","MIN(7, open days) over the L-7 block","Same as base month","L-7 DAYS","L_7_DAYS"],
  REM_DAYS: ["H","Store · category · days","days","EOMONTH − MAX(as-of, OP DATE)","Calendar days of the month","REM DAYS","REM_DAYS"],
  MNTH_DAYS: ["I","Store · category · days","days","MTD DAYS + REM DAYS","Calendar days of the month","MNTH DAYS","MNTH_DAYS"],
  STAT: ["J","Store · category · days","","UPC if store STATUS = UPC; NEW-2 if opened within 28 days of as-of; else STATUS (blank = OLD)","Same","STAT","STAT"],
  REV_STS: ["K","Store · category · days","","NEW-2 if opened within 20 days of as-of (UPC if the store's last-7-day sale is 0); else store STATUS (blank = OLD)","Same","REV STS","REV_STS"],
  SEG: ["L","Store · category · days","","Product master SEG (first row per MAJ CAT by SSN)","Same","SEG","SEG"],
  DIV: ["M","Store · category · days","","Product master DIV","Same","DIV","DIV"],
  SUB_DIV: ["N","Store · category · days","","Product master SUB_DIV","Same","SUB_DIV","SUB_DIV"],
  MAJ_CAT: ["O","Store · category · days","","Product master MAJ_CAT","Same","MAJ_CAT","MAJ_CAT"],
  SSN: ["P","Store · category · days","","Product master SSN (HW / MW read as W in the season rules)","Same","SSN","SSN"],
  ASP: ["Q","Store · category · days","₹","Product master ASP","Same","ASP","ASP"],
  APF: ["R","Store · category · days","","Store master APF","Same as base month","APF","APF"],
  FINAL_DENSITY: ["S","Store · category · days","","Product master DENSITY_7FT","Same as base month","FINAL_DENSITY","FINAL_DENSITY"],
  STK_0001_Q: ["T","Store · category · days","qty","Store Stock load within 7 days of as-of: MAX(0001 + 0006 + 0017, 0); else SAP 0001 stock","Same as base month","STK_0001_Q","STK_0001_Q"],
  INT_FIX: ["U","Store · category · days","","STK_0001_Q ÷ FINAL_DENSITY","Same as base month","INT_FIX","INT_FIX"],
  L7_Q: ["V","Reference L-7","qty","SUM(sale qty) over the L-7 block (as-of − 6 … as-of) — SLV_FCT_DAY_REF","Same as base month","L7D SALE-QTY TTL","L7D_SALE_QTY_TTL"],
  L7_V: ["W","Reference L-7","₹","SUM(sale value) over the L-7 block (as-of − 6 … as-of)","Same as base month","L7D SALE-VAL TTL","L7D_SALE_VAL_TTL"],
  L7_GM_V: ["X","Reference L-7","₹","SUM(GM value) over the L-7 block (as-of − 6 … as-of)","Same as base month","L7D GM-VAL TTL","L7D_GM_VAL_TTL"],
  L7_AVG_Q_PD: ["Y","Reference L-7","qty","SALE-QTY TTL ÷ L-7 DAYS","Same as base month","L7D SALE-QTY PD","L7D_SALE_QTY_PD"],
  L7_AVG_V_PD: ["Z","Reference L-7","₹","SALE-VAL TTL ÷ L-7 DAYS","Same as base month","L7D SALE-VAL PD","L7D_SALE_VAL_PD"],
  L7_REV_PD: ["AA","Reference L-7","qty","GM% ≥ 30% ? QTY PD : QTY PD × MAX(30%, V ÷ ((V − GM) ÷ 0.70)), ≥ 0","Same as base month","L7D SALE-QTY REV-PD","L7D_SALE_QTY_REV_PD"],
  L7_GM_PCT: ["AB","Reference L-7","%","GM-VAL TTL ÷ SALE-VAL TTL","Same as base month","L7D GM %","L7D_GM_PCT"],
  AREA: ["AC","Reference L-7","sqft","INT_FIX × APF","Same as base month","L7D AREA","L7D_AREA"],
  L7_SALE_PSF: ["AD","Reference L-7","₹/sqft","SALE-VAL PD ÷ AREA","Same as base month","L7D GP-PSF","L7D_GP_PSF"],
  L7_ST_PSF: ["AE","Reference L-7","₹/sqft","store SUM(SALE-VAL PD) ÷ store SUM(AREA)","Same as base month","L7D-ST GP-PSF","L7D_ST_GP_PSF"],
  L7_ACH_PCT: ["AF","Reference L-7","%","GP-PSF ÷ MAX(20, ST GP-PSF)","Same as base month","L7D ACH%","L7D_ACH_PCT"],
  L7_AUTO_FIX: ["AG","Reference L-7","","INT_FIX × ACH%","Same as base month","L7D AUTO-FIX","L7D_AUTO_FIX"],
  MTD_Q: ["AH","Reference MTD","qty","SUM(sale qty) over the 1st of the month … as-of — SLV_FCT_DAY_REF","Same as base month","MTD SALE-QTY TTL","MTD_SALE_QTY_TTL"],
  MTD_V: ["AI","Reference MTD","₹","SUM(sale value) over the 1st of the month … as-of","Same as base month","MTD SALE-VAL TTL","MTD_SALE_VAL_TTL"],
  MTD_GM_V: ["AJ","Reference MTD","₹","SUM(GM value) over the 1st of the month … as-of","Same as base month","MTD GM-VAL TTL","MTD_GM_VAL_TTL"],
  MTD_AVG_Q_PD: ["AK","Reference MTD","qty","SALE-QTY TTL ÷ MTD DAYS","Same as base month","MTD SALE-QTY PD","MTD_SALE_QTY_PD"],
  MTD_AVG_V_PD: ["AL","Reference MTD","₹","SALE-VAL TTL ÷ MTD DAYS","Same as base month","MTD SALE-VAL PD","MTD_SALE_VAL_PD"],
  MTD_REV_PD: ["AM","Reference MTD","qty","GM% ≥ 30% ? QTY PD : QTY PD × MAX(30%, V ÷ ((V − GM) ÷ 0.70)), ≥ 0","Same as base month","MTD SALE-QTY REV-PD","MTD_SALE_QTY_REV_PD"],
  MTD_GM_PCT: ["AN","Reference MTD","%","GM-VAL TTL ÷ SALE-VAL TTL","Same as base month","MTD GM %","MTD_GM_PCT"],
  MTD_AREA: ["AO","Reference MTD","sqft","INT_FIX × APF","Same as base month","MTD AREA","MTD_AREA"],
  MTD_SALE_PSF: ["AP","Reference MTD","₹/sqft","SALE-VAL PD ÷ AREA","Same as base month","MTD GP-PSF","MTD_GP_PSF"],
  MTD_ST_PSF: ["AQ","Reference MTD","₹/sqft","store SUM(SALE-VAL PD) ÷ store SUM(AREA)","Same as base month","MTD-ST GP-PSF","MTD_ST_GP_PSF"],
  MTD_ACH_PCT: ["AR","Reference MTD","%","GP-PSF ÷ MAX(20, ST GP-PSF)","Same as base month","MTD ACH%","MTD_ACH_PCT"],
  MTD_AUTO_FIX: ["AS","Reference MTD","","INT_FIX × ACH%","Same as base month","MTD AUTO-FIX","MTD_AUTO_FIX"],
  L30_Q: ["AT","Reference L-30","qty","SUM(sale qty) over the L-30 block (as-of − 29 … as-of) — SLV_FCT_DAY_REF","Same as base month","L30D SALE-QTY TTL","L30D_SALE_QTY_TTL"],
  L30_V: ["AU","Reference L-30","₹","SUM(sale value) over the L-30 block (as-of − 29 … as-of)","Same as base month","L30D SALE-VAL TTL","L30D_SALE_VAL_TTL"],
  L30_GM_V: ["AV","Reference L-30","₹","SUM(GM value) over the L-30 block (as-of − 29 … as-of)","Same as base month","L30D GM-VAL TTL","L30D_GM_VAL_TTL"],
  L30_AVG_Q_PD: ["AW","Reference L-30","qty","SALE-QTY TTL ÷ L-30 days (30)","Same as base month","L30D SALE-QTY PD","L30D_SALE_QTY_PD"],
  L30_AVG_V_PD: ["AX","Reference L-30","₹","SALE-VAL TTL ÷ L-30 days (30)","Same as base month","L30D SALE-VAL PD","L30D_SALE_VAL_PD"],
  L30_REV_PD: ["AY","Reference L-30","qty","GM% ≥ 30% ? QTY PD : QTY PD × MAX(30%, V ÷ ((V − GM) ÷ 0.70)), ≥ 0","Same as base month","L30D SALE-QTY REV-PD","L30D_SALE_QTY_REV_PD"],
  L30_GM_PCT: ["AZ","Reference L-30","%","GM-VAL TTL ÷ SALE-VAL TTL","Same as base month","L30D GM %","L30D_GM_PCT"],
  L30_AREA: ["BA","Reference L-30","sqft","INT_FIX × APF","Same as base month","L30D AREA","L30D_AREA"],
  L30_SALE_PSF: ["BB","Reference L-30","₹/sqft","SALE-VAL PD ÷ AREA","Same as base month","L30D GP-PSF","L30D_GP_PSF"],
  L30_ST_PSF: ["BC","Reference L-30","₹/sqft","store SUM(SALE-VAL PD) ÷ store SUM(AREA)","Same as base month","L30D-ST GP-PSF","L30D_ST_GP_PSF"],
  L30_ACH_PCT: ["BD","Reference L-30","%","GP-PSF ÷ MAX(20, ST GP-PSF)","Same as base month","L30D ACH%","L30D_ACH_PCT"],
  L30_AUTO_FIX: ["BE","Reference L-30","","INT_FIX × ACH%","Same as base month","L30D AUTO-FIX","L30D_AUTO_FIX"],
  RXL_L: ["BF","Budget","L","Store RXL of the month (SLV_STORE_RXL)","Store RXL of that month","BGT RXL","BGT_RXL"],
  BGT_SALE_V: ["BG","Budget","L","Month Plan Live session: SUM(WITH STR FINAL V) of the month","Same, for that month","BGT-SALE VAL (TTL)","BGT_SALE_VAL_TTL"],
  BGT_SALE_Q: ["BH","Budget","qty","SUM(WITH STR FINAL Q) of the month","Same, for that month","BGT-SALE QTY (TTL)","BGT_SALE_QTY_TTL"],
  BGT_SALE_V_PD: ["BI","Budget","L","BGT-SALE VAL ÷ calendar days","BGT-SALE VAL ÷ calendar days","BGT-SALE VAL (PD)","BGT_SALE_VAL_PD"],
  BGT_SALE_Q_PD: ["BJ","Budget","qty","BGT-SALE QTY ÷ calendar days","BGT-SALE QTY ÷ calendar days","BGT-SALE QTY (PD)","BGT_SALE_QTY_PD"],
  REM_BGT_V_TTL: ["BK","Budget","L","Bottom-up of Day Wise Plan Live: SUM(WITH STR FINAL V) from as-of + 1 to month end. Month not in Live: BGT-SALE VAL × REM DAYS ÷ MNTH DAYS","= BGT-SALE VAL (TTL)","REM BGT-SALE VAL (TTL)","REM_BGT_SALE_VAL_TTL"],
  REM_BGT_Q_TTL: ["BL","Budget","qty","Bottom-up of Day Wise Plan Live: SUM(WITH STR FINAL Q) from as-of + 1 to month end. Fallback as BK","= BGT-SALE QTY (TTL)","REM BGT-SALE QTY (TTL)","REM_BGT_SALE_QTY_TTL"],
  REM_BGT_V_PD: ["BM","Budget","L","REM BGT-SALE VAL (TTL) ÷ REM DAYS","REM BGT-SALE VAL (TTL) ÷ month days","REM BGT-SALE VAL (PD)","REM_BGT_SALE_VAL_PD"],
  REM_BGT_Q_PD: ["BN","Budget","qty","REM BGT-SALE QTY (TTL) ÷ REM DAYS","REM BGT-SALE QTY (TTL) ÷ month days","REM BGT-SALE QTY (PD)","REM_BGT_SALE_QTY_PD"],
  FINAL_REM_AVG_Q: ["BO","Auto sale per day","qty","IFERROR(REM-AUTO-SALE QTY (TTL) (CB) ÷ REM DAYS, 0)","IFERROR(REM-AUTO-SALE QTY (TTL) (CB) ÷ REM DAYS, 0)","REM-AUTO-SALE QTY (PD)","REM_AUTO_SALE_QTY_PD"],
  FINAL_REM_AVG_V: ["BP","Auto sale per day","L","IFERROR(REM-AUTO-SALE VAL (TTL) (CC) ÷ REM DAYS, 0)","IFERROR(REM-AUTO-SALE VAL (TTL) (CC) ÷ REM DAYS, 0)","REM-AUTO-SALE VAL (PD)","REM_AUTO_SALE_VAL_PD"],
  AUTO_SALE_Q_PD: ["BQ","Auto sale per day","qty","IFERROR(INT-AUTO-SALE QTY (TTL) (CD) ÷ MNTH DAYS, 0)","IFERROR(INT-AUTO-SALE QTY (TTL) (CD) ÷ MNTH DAYS, 0)","AUTO-SALE QTY (PD)","AUTO_SALE_QTY_PD"],
  AUTO_SALE_V_PD: ["BR","Auto sale per day","L","IFERROR(INT-AUTO-SALE VAL (TTL) (CE) ÷ MNTH DAYS, 0)","IFERROR(INT-AUTO-SALE VAL (TTL) (CE) ÷ MNTH DAYS, 0)","AUTO-SALE VAL (PD)","AUTO_SALE_VAL_PD"],
  BGT_GR_PCT: ["BS","Growth","%","0, always","month BGT VAL PD ÷ base BGT VAL PD − 1; NA unless both ≥ ₹1 (OC ≥ 0)","BGT GR%","BGT_GR_PCT"],
  FINAL_GR_PCT: ["BT","Growth","%","0, always","NA ? −100% : MAX(APP −100% | other −50%, MIN(BGT GR%, month SSN cap)); cap from M TO M GR% CAP","M TO M GR%","M_TO_M_GR_PCT"],
  LW_VS_REM: ["BU","Growth","×","From the BGT SALE V (ST × MAJ CAT) page, its newest session for the as-of × L-7: FINAL GR% matched on store × MAJ CAT; not matched: SUB DIV SSN matched on store × SUB-DIV × SSN; neither: 0","Month avg day contri ÷ L-7 avg day contri (SLV_DAY_WISE_CONTRIBUTION)","LW VS REM GR%","LW_VS_REM_GR_PCT"],
  LW_GR_SALE_Q: ["BV","Sale build-up per day","qty","MAX(L7 REV-PD × age × MAX(season floor, LW VS REM), 0); age NEW-2 70% (W/PW 100%), NEW-1 90%, else 100%; NEW-2 skips the MAX. 0 when LW GR is off for the month","Same, with the base L7 REV-PD and that month's LW VS REM","LW GR% QTY (PD)","LW_GR_PCT_QTY_PD"],
  BGT_SALES_Q: ["BW","Sale build-up per day","qty","REM BGT-SALE QTY (PD) × BGT SALE CONS%; CONS% = the base month's table (REV STS × SSN)","REM BGT-SALE QTY (PD) × BGT SALE CONS%; CONS% = that month's table, else the season factor (W/PW 1, others 0.9; NEW stores 0.9 on M+1)","BGT-SALES QTY (PD)","BGT_SALES_QTY_PD"],
  ALGO_SALES_Q: ["BX","Sale build-up per day","qty","0","MAX(base AUTO-SALE QTY (PD) × (1 + M TO M GR%), 0)","ALGO-SALE QTY (PD)","ALGO_SALE_QTY_PD"],
  REM_BGT_SALE_Q: ["BY","Sale build-up per day","qty","MAX(BGT-SALES QTY, LW GR% QTY, 0)","MAX(BGT-SALES QTY, LW GR% QTY, ALGO-SALE QTY, 0)","AUTO-SALE QTY (PD) (MAX)","AUTO_SALE_QTY_PD_MAX"],
  REM_BGT_SALE_Q_CAP: ["BZ","Sale build-up per day","qty","L7 REV-PD > 0 ? MIN(BY, L7 REV-PD × cap) : MAX(L30 REV-PD × 30%, BY); cap = SSN % pop-up MAX by store STAT × SEG × SSN","No cap: = BY","AUTO-SALE QTY (PD) (WITH CAP)","AUTO_SALE_QTY_PD_WITH_CAP"],
  REM_BGT_SALE_V: ["CA","Sale build-up per day","L","BZ × ASP","BZ × ASP","AUTO-SALE VAL (PD) (WITH CAP)","AUTO_SALE_VAL_PD_WITH_CAP"],
  TTL_REM_SALE_Q: ["CB","Totals · RXL close","qty","AUTO-SALE QTY (PD) (WITH CAP) × REM DAYS (every store, UPC too)","AUTO-SALE QTY (PD) (WITH CAP) × REM DAYS (REM DAYS = the month's days)","REM-AUTO-SALE QTY (TTL)","REM_AUTO_SALE_QTY_TTL"],
  TTL_REM_SALE_V: ["CC","Totals · RXL close","L","CB × ASP","CB × ASP","REM-AUTO-SALE VAL (TTL)","REM_AUTO_SALE_VAL_TTL"],
  TTL_MONTH_SALE_Q: ["CD","Totals · RXL close","qty","MAX(MTD SALE-QTY + CB, 0)","= REM-AUTO-SALE QTY (TTL) (CB), no MTD","INT-AUTO-SALE QTY (TTL)","INT_AUTO_SALE_QTY_TTL"],
  TTL_MONTH_SALE_V: ["CE","Totals · RXL close","L","MAX(MTD SALE-VAL + CB × ASP, 0)","= REM-AUTO-SALE VAL (TTL) (CC), no MTD","INT-AUTO-SALE VAL (TTL)","INT_AUTO_SALE_VAL_TTL"],
  NEW_REF: ["CF","Totals · RXL close","","UPC BGT · CAP n X L7 · L30 FLOOR · NONE · BGT (BGT-SALES ≥ LW GR) · LW GR","NA","REF","REF"],
  BTM_UP_RXL: ["CG","Totals · RXL close","L","Store SUM(INT-AUTO-SALE VAL (TTL))","Store SUM(INT-AUTO-SALE VAL (TTL)) of that month","BTM UP AUTO-RXL","BTM_UP_AUTO_RXL"],
  SALE_V_RXL_CAP: ["CH","Totals · RXL close","L","= INT-AUTO-SALE VAL (TTL) (CE), no RXL step","MIN(BTM UP AUTO-RXL, BGT RXL × 110%) × INT-AUTO-SALE VAL (TTL) ÷ BTM UP AUTO-RXL; no RXL row: = INT-AUTO-SALE VAL (TTL)","AUTO-SALE VAL (TTL)","AUTO_SALE_VAL_TTL"],
  SALE_Q_RXL_CAP: ["CI","Totals · RXL close","qty","CH ÷ ASP","CH ÷ ASP","AUTO-SALE QTY (TTL)","AUTO_SALE_QTY_TTL"],
};
/* the blocks in template order: [title, template range] */
export const AJ_BLOCKS = [["Store · category · days","A – U"],["Reference L-7","V – AG"],["Reference MTD","AH – AS"],["Reference L-30","AT – BE"],["Budget","BF – BN"],["Auto sale per day","BO – BR"],["Growth","BS – BU"],["Sale build-up per day","BV – CA"],["Totals · RXL close","CB – CI"]];

const TONE = { 'Budget': 'emerald', 'Auto sale per day': 'violet', 'Growth': 'amber', 'Sale build-up per day': 'violet', 'Totals · RXL close': 'blue' };

/* DataTable algo for an old engine name, or undefined */
export function ajayColAlgo(oldKey) {
  const r = AJ_COL_ALGO[oldKey];
  if (!r) return undefined;
  const [col, block, unit, base, next] = r;
  return {
    what: `Template col ${col} · ${block}${unit ? ` · ${unit === 'L' ? 'lakhs' : unit}` : ''}`,
    formula: `Base month:
  ${base}

Next months (every month after base):
  ${next}`,
    src: `Engine column ${oldKey}`,
    tone: TONE[block] || 'slate',
  };
}

export default AJ_COL_ALGO;
