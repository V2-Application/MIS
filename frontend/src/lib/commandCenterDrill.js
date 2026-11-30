/* Command Center drill navigation - pure helpers over the URL params.

   Geography is two chains that share the top and the bottom:  zone > reg > area > store, and
   state > store (a region spans many states in the store master, so state is its own axis).
   Merchandise is one chain:  seg > div > sub > mj (PATH keys: APP, APP|MENS, ...) > gen (style =
   generic article) > art (variant = 13-digit article). Product ATTRIBUTES (colour, size, fabric ...)
   are filters on top of any of these. Every drill target carries all its ancestors, so the
   breadcrumb rebuilds from the URL alone. Phase D (any level) - docs/CEO_COMMAND_CENTER_PLAN.md. */

export const GEO_CHAIN = ['zone', 'reg', 'area', 'store'];
export const MERCH_CHAIN = ['seg', 'div', 'sub', 'mj', 'gen', 'art'];
// Attribute filters sit on top of any node: product attributes, then store attributes (RDC, retail zone, old / new).
export const ATTR_PARAMS = ['size', 'range_seg', 'vendor', 'yarn', 'fabric', 'fit', 'color', 'mrp_band', 'season', 'rdc', 'zone_retail', 'oldnew'];
export const ALL_NODE_PARAMS = [...GEO_CHAIN, 'state', ...MERCH_CHAIN, ...ATTR_PARAMS];

export const LEVEL_LABEL = {
  COMPANY: 'Company', ZONE: 'Zone', REG: 'Region', AREA: 'Area', STATE: 'State', STORE: 'Store',
  ALL: 'All merchandise', SEG: 'Segment', DIV: 'Division', SUB_DIV: 'Sub-division', MAJ_CAT: 'Category',
  // The seven grids carry the sub-grid codes the planning pages use (SZ / SEG / VND / YRN / WVE / FIT / CLR).
  GEN_ART: 'Style', VARIANT: 'Variant', COLOR: 'Colour (CLR)', SIZE: 'Size (SZ)', FABRIC: 'Weave (WVE)', FIT: 'Fit (FIT)',
  VENDOR: 'Vendor (VND)', YARN: 'Yarn (YRN)', MRP_BAND: 'MRP band', SEASON: 'Season', RANGE_SEG: 'Range segment (SEG)',
  RDC: 'RDC', ZONE_RETAIL: 'Retail zone', OLD_NEW: 'Old / New',
};

// Slice-by choices on the breakdown table: level sent to /deep -> the filter param a row click sets.
export const SLICES = [
  ['SIZE', 'size'], ['RANGE_SEG', 'range_seg'], ['VENDOR', 'vendor'], ['YARN', 'yarn'], ['FABRIC', 'fabric'],
  ['FIT', 'fit'], ['COLOR', 'color'], ['MRP_BAND', 'mrp_band'], ['SEASON', 'season'],
  ['RDC', 'rdc'], ['ZONE_RETAIL', 'zone_retail'], ['OLD_NEW', 'oldnew'],
];
export const ATTR_LABEL = {
  color: 'Colour', size: 'Size', fabric: 'Weave', yarn: 'Yarn', fit: 'Fit', vendor: 'Vendor', mrp_band: 'MRP', season: 'Season', range_seg: 'Range seg',
  rdc: 'RDC', zone_retail: 'Retail zone', oldnew: 'Stores',
};

const last = (k) => String(k).split('|').pop();

/** The URL patch for drilling into a child: set its params, clear anything deeper on the same axis. */
export function drillPatch(drill) {
  const patch = { ...drill };
  const keys = Object.keys(drill);
  if (keys.some((k) => ATTR_PARAMS.includes(k))) return { ...patch, slice: null };   // a slice row adds a filter
  if (keys.some((k) => MERCH_CHAIN.includes(k))) {
    const deepest = Math.max(...keys.map((k) => MERCH_CHAIN.indexOf(k)));
    MERCH_CHAIN.slice(deepest + 1).forEach((k) => { if (!(k in patch)) patch[k] = null; });
    return patch;
  }
  if ('state' in drill) {
    ['zone', 'reg', 'area', 'store'].forEach((k) => { if (!(k in patch)) patch[k] = null; });
  } else if (keys.some((k) => ['zone', 'reg', 'area'].includes(k))) {
    patch.state = null;
  }
  const deepest = Math.max(-1, ...keys.map((k) => GEO_CHAIN.indexOf(k)));
  GEO_CHAIN.slice(deepest + 1).forEach((k) => { if (!(k in patch)) patch[k] = null; });
  return patch;
}

/** Breadcrumbs for both axes, each crumb with the patch that goes back to it. */
export function crumbs(p, storeName, names = {}) {
  const geo = [{ label: 'Company', patch: { zone: null, reg: null, area: null, state: null, store: null } }];
  if (p.state) {
    geo.push({ label: p.state, level: 'State', patch: { store: null } });
  } else {
    if (p.zone) geo.push({ label: p.zone, level: 'Zone', patch: { reg: null, area: null, store: null } });
    if (p.reg) geo.push({ label: last(p.reg), level: 'Region', patch: { area: null, store: null } });
    if (p.area) geo.push({ label: last(p.area), level: 'Area', patch: { store: null } });
  }
  if (p.store) geo.push({ label: storeName || p.store, level: 'Store', patch: {} });

  const merch = [{ label: 'All merchandise', patch: { seg: null, div: null, sub: null, mj: null, gen: null, art: null } }];
  const mLevels = [['seg', 'Segment', { div: null, sub: null, mj: null, gen: null, art: null }],
    ['div', 'Division', { sub: null, mj: null, gen: null, art: null }], ['sub', 'Sub-division', { mj: null, gen: null, art: null }],
    ['mj', 'Category', { gen: null, art: null }], ['gen', 'Style', { art: null }], ['art', 'Variant', {}]];
  mLevels.forEach(([k, level, patch]) => {
    if (p[k]) merch.push({ label: names[k] || last(p[k]), level, patch });
  });
  const attrs = ATTR_PARAMS.filter((k) => p[k]).map((k) => ({ key: k, label: `${ATTR_LABEL[k]}: ${p[k]}`, patch: { [k]: null } }));
  return { geo, merch, attrs };
}

export const nodeParams = (p) => Object.fromEntries(ALL_NODE_PARAMS.map((k) => [k, p[k] || null]));

/** The geography child level of a node (what "By geography" lists). */
export function geoChildLevel(p) {
  if (p.store) return null;
  if (p.area || p.state) return 'STORE';
  if (p.reg) return 'AREA';
  if (p.zone) return 'REG';
  return 'ZONE';
}

/** The merchandise child level of a node (what "By merchandise" lists). */
export function merchChildLevel(p) {
  if (p.art) return null;
  if (p.gen) return 'VARIANT';
  if (p.mj) return 'GEN_ART';
  if (p.sub) return 'MAJ_CAT';
  if (p.div) return 'SUB_DIV';
  if (p.seg) return 'DIV';
  return 'SEG';
}

/** True when the node itself is below what the category snapshot carries (style / variant / attribute,
    or a store crossed with sub-division and below): tiles then come from the article-level data. */
export function isDeepScope(p) {
  return !!(p.gen || p.art || ATTR_PARAMS.some((k) => p[k]) || (p.store && (p.sub || p.mj)));
}

/** True when the breakdown the user asked for must come from the article-level data. */
export function needsDeep(p, by, slice) {
  if (slice || isDeepScope(p)) return true;
  if (by === 'merch') return merchChildLevel(p) === 'GEN_ART' || merchChildLevel(p) === 'VARIANT' || (!!p.store && !!p.div);
  return geoChildLevel(p) === 'STORE' && !!(p.sub || p.mj);
}
