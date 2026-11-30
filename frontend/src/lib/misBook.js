/* The MIS multi-report WORKBOOK plan: an ordered list of { slug, sheet, format }.
 *
 * ORDER is the tab order. `sheet` is the tab's name, `format` is 'raw' or 'template' - per report,
 * because one report may have a formatted template and the next may not. Shared by the MIS Reports
 * page and the Dump Scheduler so both build the same plan the server validates (validate() in
 * routes/dumpScheduler.js and _startMisBookInternal in routes/saleplan.js).
 */

// Excel's own rules for a tab name: at most 31 characters, none of : \ / ? * [ ].
export const SHEET_MAX = 31;
export const sheetSafe = (s) => String(s == null ? '' : s)
  .replace(/[:\\/?*[\]]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, SHEET_MAX);

// A new row for a report just ticked: named after the report, in the book's default format.
export const sheetRow = (report, format = 'raw') => ({
  slug: report.slug, sheet: sheetSafe(report.name || report.slug), format,
});

/* The plan a config holds. `sheets` is the current shape; a config saved before per-sheet options
   carries `slugs` + one `format` (or a single `slug`), and is read as that. */
export const sheetsOf = (cfg, reports = []) => {
  if (cfg && Array.isArray(cfg.sheets) && cfg.sheets.length) return cfg.sheets;
  const slugs = (cfg && Array.isArray(cfg.slugs) && cfg.slugs.length) ? cfg.slugs
    : (cfg && cfg.slug ? [cfg.slug] : []);
  const fmt = cfg && cfg.format === 'template' ? 'template' : 'raw';
  return slugs.map(s => sheetRow(reports.find(r => r.slug === s) || { slug: s, name: s }, fmt));
};

/* Keeps the rows of reports still picked (their names and formats as edited) in their order, and
   appends the newly picked ones - so re-ticking in a dropdown never throws away a renamed tab. */
export const syncSheets = (rows, slugs, reports, format = 'raw') => {
  const keep = rows.filter(r => slugs.includes(r.slug));
  const have = new Set(keep.map(r => r.slug));
  const add = slugs.filter(s => !have.has(s))
    .map(s => sheetRow(reports.find(r => r.slug === s) || { slug: s, name: s }, format));
  return [...keep, ...add];
};

// The first problem with a plan, or '' when it is good to send.
export const sheetsProblem = (rows) => {
  const seen = new Set();
  for (const r of rows) {
    const n = sheetSafe(r.sheet);
    if (!n) return 'Every sheet needs a name';
    if (seen.has(n.toUpperCase())) return `Two sheets are both called "${n}" — names must differ`;
    seen.add(n.toUpperCase());
  }
  return '';
};
