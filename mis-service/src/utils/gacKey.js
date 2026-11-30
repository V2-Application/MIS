'use strict';
/* ============================================================================
   utils/gacKey.js — the Gen-Art x Colour (GAC) key, in ONE place (04-Nov-2026)
   ----------------------------------------------------------------------------
   Auto Sale Sub-Grid level GAC keys every row on "<gen-art> | <colour>". The same
   string has to come out of three places or the rows never meet:
     * the product master, per article        autoSaleGrid.js LEVELS.GAC (grid value),
                                              autoPr.js / dcStockLoc.js (DC stock by value),
                                              transferInMonth.js GAC Generate (store-held set)
     * the Bulk Upload contribution file      transferInMonth.js composeGac (two columns)
   Gen-art: trimmed, leading zeros dropped, upper-cased. Colour: COLOR_CODE (the column the
   Sub-Grid Colour level uses), trimmed, upper-cased, blank = 'NA'.
   ========================================================================== */

/* SQL over a VW_PRODUCT_MASTER row; `a` = its alias ('' = unqualified) */
const gacSql = (a = '') => {
  const p = a ? `${a}.` : '';
  return `UPPER(LTRIM(TRIM(${p}GEN_ARTICLE_NUMBER), '0')) || ' | ' || COALESCE(NULLIF(UPPER(TRIM(${p}COLOR_CODE)), ''), 'NA')`;
};

const NULL_LITERALS = new Set(['', 'NULL', '(NULL)', 'N/A', '#N/A', 'NA']);

/* JS: the same key from a file's gen-art and colour cells; null when there is no gen-art */
function gacKey(ga, clr) {
  const g = String(ga == null ? '' : ga).trim().replace(/^0+(?=.)/, '').toUpperCase();
  if (!g || NULL_LITERALS.has(g)) return null;
  const c = String(clr == null ? '' : clr).trim().toUpperCase();
  return `${g} | ${NULL_LITERALS.has(c) ? 'NA' : c}`;
}

module.exports = { gacSql, gacKey };
