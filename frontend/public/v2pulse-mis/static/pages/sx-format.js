// [MERGED FROM V2PULSE - pulse/mis_ui/pages/sx-format.js @78d1658, unchanged.]
// Excel-style formatting for the MIS explorers (V2Pulse addition, 6-Nov-2026) - loaded by stmj-explorer.js.
//
// A MIS admin formats the grid for everyone, the way Excel's Home tab formats a selection, and it is kept in the
// explorer's config row (config.formats, shape in pulse/modules/mis_xl_format.py) - every user, every login, every PC
// sees it, and the Excel downloads carry it as real Excel formatting.
//
// SELECTION (format mode, like Excel): click a cell, drag over cells, Shift+click to extend, Ctrl+click to add; the #
// column (Detail) or a row's name (Tree) selects rows (drag / Shift / Ctrl for more); a heading selects its column
// (Shift / Ctrl for more); the # corner selects everything. Right-click the selection or a heading for a menu.
// WHAT A FORMAT STICKS TO: columns by id; rows and cells by the row's DATA - the store x maj-cat (Detail) or the tree
// path (Tree) - never its place on screen, so a marked cell stays on its store x maj-cat through sorting, filters,
// paging and every daily rebuild. Priority as in Excel: column < row < cell, conditional rules over all of them.
// Number formats and conditional rules belong to columns (the selection's columns).
(function () {
  "use strict";
  var M = window.MIS, el = M.el;

  // ── colours: Excel's Office theme (with its tints and shades), standard colours, rule presets ──
  var THEME = ["#FFFFFF", "#000000", "#E7E6E6", "#44546A", "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"];
  var STD = ["#C00000", "#FF0000", "#FFC000", "#FFFF00", "#92D050", "#00B050", "#00B0F0", "#0070C0", "#002060", "#7030A0"];
  function rgb(h) { h = String(h).replace("#", ""); return [parseInt(h.substr(0, 2), 16), parseInt(h.substr(2, 2), 16), parseInt(h.substr(4, 2), 16)]; }
  function hex(c) { return "#" + c.map(function (x) { x = Math.max(0, Math.min(255, Math.round(x))); return (x < 16 ? "0" : "") + x.toString(16); }).join("").toUpperCase(); }
  function tint(h, t) { return hex(rgb(h).map(function (x) { return t > 0 ? x + (255 - x) * t : x * (1 + t); })); }
  function lum(h) { var c = rgb(h); return (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255; }
  function mix(a, b, t) { var x = rgb(a), y = rgb(b); return hex(x.map(function (v, i) { return v + (y[i] - v) * t; })); }
  function themeRows() {
    var steps = THEME.map(function (h) { var l = lum(h); return l > 0.95 ? [-0.05, -0.15, -0.25, -0.35, -0.5] : l < 0.05 ? [0.5, 0.35, 0.25, 0.15, 0.05] : [0.8, 0.6, 0.4, -0.25, -0.5]; });
    var rows = [THEME.slice()];
    for (var i = 0; i < 5; i++) rows.push(THEME.map(function (h, j) { return tint(h, steps[j][i]); }));
    return rows;
  }
  var PRESETS = [
    { id: "lr", label: "Light red fill with dark red text", s: { bg: "#FFC7CE", fc: "#9C0006" } },
    { id: "ye", label: "Yellow fill with dark yellow text", s: { bg: "#FFEB9C", fc: "#9C5700" } },
    { id: "gr", label: "Green fill with dark green text", s: { bg: "#C6EFCE", fc: "#006100" } },
    { id: "lrf", label: "Light red fill", s: { bg: "#FFC7CE" } },
    { id: "rt", label: "Red text", s: { fc: "#FF0000" } },
    { id: "bd", label: "Bold red text", s: { b: 1, fc: "#C00000" } },
    { id: "cu", label: "Custom format…", s: null }];
  var SCALES = [
    { id: "gyr", label: "Green - yellow - red", c: ["#63BE7B", "#FFEB84", "#F8696B"] },
    { id: "ryg", label: "Red - yellow - green", c: ["#F8696B", "#FFEB84", "#63BE7B"] },
    { id: "gwr", label: "Green - white - red", c: ["#63BE7B", "#FCFCFF", "#F8696B"] },
    { id: "rwg", label: "Red - white - green", c: ["#F8696B", "#FCFCFF", "#63BE7B"] },
    { id: "bwr", label: "Blue - white - red", c: ["#5A8AC6", "#FCFCFF", "#F8696B"] },
    { id: "rwb", label: "Red - white - blue", c: ["#F8696B", "#FCFCFF", "#5A8AC6"] },
    { id: "wg", label: "White - green", c: ["#FCFCFF", "#63BE7B"] },
    { id: "gw", label: "Green - white", c: ["#63BE7B", "#FCFCFF"] },
    { id: "wr", label: "White - red", c: ["#FCFCFF", "#F8696B"] },
    { id: "rw", label: "Red - white", c: ["#F8696B", "#FCFCFF"] },
    { id: "gy", label: "Green - yellow", c: ["#63BE7B", "#FFEF9C"] },
    { id: "yg", label: "Yellow - green", c: ["#FFEF9C", "#63BE7B"] }];
  var BARS = [["Blue", "#638EC6"], ["Green", "#63C384"], ["Red", "#FF555A"], ["Orange", "#FFB628"], ["Light blue", "#008AEF"], ["Purple", "#D6007B"]];
  var ICONS = {
    arrows: { label: "3 arrows", g: [["▲", "#00B050"], ["▶", "#FFC000"], ["▼", "#C00000"]] },
    traffic: { label: "3 traffic lights", g: [["●", "#00B050"], ["●", "#FFC000"], ["●", "#C00000"]] },
    flags: { label: "3 flags", g: [["⚑", "#00B050"], ["⚑", "#FFC000"], ["⚑", "#C00000"]] },
    signs: { label: "3 symbols", g: [["✔", "#00B050"], ["!", "#FFC000"], ["✖", "#C00000"]] } };
  var OPS = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=", ne: "≠", between: "between", nbetween: "not between" };
  var OP_WORD = { gt: "greater than", gte: "greater than or equal to", lt: "less than", lte: "less than or equal to", eq: "equal to", ne: "not equal to", between: "between", nbetween: "not between" };
  var TXT_WORD = { contains: "contains", ncontains: "does not contain", is: "is exactly", starts: "begins with", ends: "ends with", blank: "is blank", notblank: "is not blank" };
  var SEP = "\u0001";

  function css() {
    if (document.getElementById("sxf-css")) return;
    document.head.appendChild(el("style", { id: "sxf-css", text: [
      // the ribbon: ONE slim row, icon buttons with tooltips, thin dividers; scrolls sideways on a narrow screen
      ".sxf-bar{display:flex;flex-wrap:nowrap;align-items:center;gap:0;padding:5px 8px;border-bottom:1px solid var(--line-2);background:var(--surface-2);overflow-x:auto;min-height:42px}",
      ".sxf-g{display:flex;gap:2px;align-items:center;padding:0 6px;border-right:1px solid var(--line);flex:none}.sxf-g:last-child{border-right:0;margin-left:auto}",
      ".sxf-b{min-width:30px;height:30px;padding:0 6px;border:1px solid transparent;border-radius:5px;background:none;color:var(--fg);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:3px;font:inherit;font-size:12.5px;line-height:1;flex:none}",
      ".sxf-b:hover:not(:disabled){background:var(--surface);border-color:var(--line)}.sxf-b[aria-pressed=true]{background:var(--brand-soft);border-color:var(--brand);color:var(--brand)}",
      ".sxf-b:disabled{opacity:.35;cursor:default}.sxf-b .sw{display:block;width:16px;height:3px;margin-top:1px}.sxf-b.col{flex-direction:column;gap:0;padding:3px 6px}",
      ".sxf-b .car{font-size:9px;color:var(--muted)}.sxf-b.txt{padding:0 8px}",
      ".sxf-seg{border:1px solid var(--line);border-radius:6px;padding:1px;gap:0}.sxf-seg .sxf-b{border-radius:4px}",
      ".sxf-ff{width:128px;height:28px;font-size:12.5px}.sxf-fs{width:58px;height:28px;font-size:12.5px}.sxf-b sup{font-size:8px;margin-left:1px}.sxf-b small{font-size:10px}",
      ".sxf-chip{display:flex;flex-direction:column;justify-content:center;max-width:210px;min-width:150px;padding:0 10px 0 4px;font-size:12px;line-height:1.25}",
      ".sxf-chip b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sxf-chip span{color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".sxf-g select{font:inherit;font-size:12px;height:30px;padding:0 2px;border:1px solid var(--line);border-radius:5px;background:var(--surface);color:var(--fg)}",
      // menus opened from inside a dialog sit ABOVE the dialog (the shared .pop layer is below .modal-bg)
      ".modal-bg ~ .pop{z-index:75}",
      ".sxf-pal{display:grid;gap:8px;padding:10px;min-width:248px}.sxf-pal .grid{display:grid;grid-template-columns:repeat(10,20px);gap:3px}",
      ".sxf-pal .grid.th{gap:0 3px}.sxf-pal .grid.th button{border-radius:0}.sxf-pal .grid button{width:20px;height:18px;border:1px solid rgba(0,0,0,.15);padding:0;cursor:pointer;border-radius:2px}",
      ".sxf-pal .grid button:hover{outline:2px solid var(--brand);outline-offset:1px;z-index:1}.sxf-pal .t{font-size:11px;color:var(--muted)}",
      ".sxf-pal .row{display:flex;gap:6px;align-items:center}.sxf-pal input[type=color]{width:34px;height:24px;padding:0;border:1px solid var(--line);background:none}",
      ".sxf-cm{display:grid;gap:2px;padding:6px;min-width:280px}.sxf-cm .h{font-size:11px;color:var(--muted);font-weight:600;padding:6px 8px 2px;text-transform:uppercase;letter-spacing:.04em}",
      ".sxf-cm button.i{display:flex;gap:8px;align-items:center;width:100%;text-align:left;border:0;background:none;padding:5px 8px;border-radius:5px;cursor:pointer;color:var(--fg);font:inherit;font-size:13px}",
      ".sxf-cm button.i:hover{background:var(--surface-2)}.sxf-cm button.i .ck{width:14px;color:var(--brand)}.sxf-cm hr{border:0;border-top:1px solid var(--line-2);margin:4px 0}",
      ".sxf-cm .sw{display:flex;flex-wrap:wrap;gap:4px;padding:2px 8px 6px}.sxf-cm .sw button{width:44px;height:20px;border:1px solid var(--line);border-radius:3px;cursor:pointer;padding:0}",
      ".sxf-cm .sw button:hover{outline:2px solid var(--brand);outline-offset:1px}.sxf-cm .ic button{width:auto;padding:0 6px;background:var(--surface);font-size:13px;letter-spacing:2px}",
      ".sxf-cm .note{font-size:11.5px;color:var(--muted);padding:4px 8px}",
      ".sxf-prev{display:inline-flex;align-items:center;justify-content:center;min-width:110px;height:26px;padding:0 10px;border:1px solid var(--line);border-radius:4px;background:#fff;color:#1F2328;font-size:12.5px}",
      ".sxf-dlg{display:grid;gap:10px;min-width:380px}.sxf-dlg .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
      ".sxf-dlg input,.sxf-dlg select{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg)}",
      ".sxf-dlg input[type=number]{width:120px}.sxf-dlg .cust{display:flex;gap:6px;align-items:center;padding:8px;border:1px dashed var(--line);border-radius:6px}",
      ".sxf-dlg .cust .sxf-b{border-color:var(--line)}",
      ".sxf-rl{display:grid;gap:6px;max-height:52vh;overflow:auto}.sxf-rl .rr{display:grid;grid-template-columns:120px 1fr auto;gap:10px;align-items:center;border:1px solid var(--line);border-radius:6px;padding:6px 8px}",
      ".sxf-rl .rr .d{font-size:12.5px}.sxf-rl .rr .d .c{color:var(--muted);font-size:11.5px}.sxf-rl .rr .a{display:flex;gap:4px;align-items:center}",
      // the selection: Excel's light blue wash over the cells (their own fill still shows through); headings and row
      // numbers of the selection darker
      "table.sx td.sxf-on{box-shadow:inset 0 0 0 9999px rgba(38,110,235,.16)}",
      "table.sx th.sxf-on,table.sx td.sxf-gut.sxf-on,table.sx td.sxf-rh.sxf-on{box-shadow:inset 0 0 0 9999px rgba(38,110,235,.22)}",
      "table.sx th.sxf-on .nm,table.sx td.sxf-gut.sxf-on{color:var(--brand)}",
      // the # column (Detail, format mode): row numbers - click / drag to select rows
      "table.sx td.sxf-gut,table.sx th.sxf-gut{position:sticky!important;left:0;z-index:3;background:var(--surface-3)!important;text-align:center!important;color:var(--muted);font-size:11px;padding:4px 2px;cursor:e-resize;user-select:none}",
      "table.sx thead th.sxf-gut{z-index:6;cursor:se-resize}",
      ".sxf-mode table.sx td{cursor:cell;user-select:none}.sxf-mode table.sx th.c .nm{cursor:s-resize}.sxf-mode table.sx td.sxf-rh{cursor:e-resize}",
      ".sxf-paint table.sx td,.sxf-paint table.sx th.c .nm{cursor:copy!important}",
      "table.sx td .sxf-ico{float:left;margin-right:6px;font-size:11px;line-height:inherit}",
      // Format Cells dialog (Excel's look: tabs, category list, sample, fieldsets) - compact Calibri 8-9 pt
      "table.sx td .sxf-sym{float:left;margin-right:6px}",
      ".sxfc{display:grid;gap:8px;min-width:min(640px,86vw);font-size:12px}.sxfc-tabs{display:flex;gap:2px;border-bottom:1px solid var(--line)}",
      ".sxfc-tabs button{border:1px solid transparent;border-bottom:0;background:none;padding:5px 12px;font:inherit;cursor:pointer;color:var(--fg);border-radius:5px 5px 0 0;margin-bottom:-1px}",
      ".sxfc-tabs button.on{border-color:var(--line);background:var(--surface);font-weight:700;color:var(--brand)}",
      ".sxfc-pane{display:grid;gap:10px;min-height:300px;align-content:start}.sxfc fieldset{border:1px solid var(--line);border-radius:6px;padding:6px 10px 8px;margin:0;display:grid;gap:6px}",
      ".sxfc legend{font-size:11px;color:var(--muted);padding:0 4px}.sxfc-l{display:grid;gap:3px}.sxfc-l>span,.sxfc-h{font-size:11px;color:var(--muted)}",
      ".sxfc select,.sxfc input[type=number]{font:inherit;padding:4px 6px;border:1px solid var(--line);border-radius:5px;background:var(--surface);color:var(--fg)}.sxfc input[type=number]{width:80px}",
      ".sxfc-c{display:flex;gap:6px;align-items:center}.sxfc-row{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap}",
      ".sxfc-num{display:grid;grid-template-columns:150px 1fr;gap:14px}.sxfc-cats,.sxfc-neg,.sxfc-lines{display:grid;border:1px solid var(--line);border-radius:5px;padding:2px;align-content:start;background:var(--surface)}",
      ".sxfc-cats button,.sxfc-neg button,.sxfc-lines button{border:0;background:none;text-align:left;padding:4px 8px;font:inherit;cursor:pointer;border-radius:3px;color:inherit}",
      ".sxfc-cats button.on,.sxfc-neg button.on,.sxfc-lines button.on{background:var(--brand);color:#fff!important}.sxfc-cats button:hover:not(.on),.sxfc-neg button:hover:not(.on),.sxfc-lines button:hover:not(.on){background:var(--surface-2)}",
      ".sxfc-neg{max-width:200px}.sxfc-r{display:grid;gap:8px;align-content:start}.sxfc-smp span{font-variant-numeric:tabular-nums;font-size:13px}.sxfc-desc{margin:0}",
      ".sxfc-font{display:grid;grid-template-columns:1.6fr 1fr .7fr;gap:10px}.sxfc-font select{width:100%}",
      ".sxfc-pv{display:flex;align-items:center;justify-content:center;min-height:46px;border:1px solid var(--line);background:#fff;color:#1F2328;border-radius:4px}",
      ".sxfc-colb{display:inline-flex;gap:6px;align-items:center}.sxfc-sw{display:inline-block;width:16px;height:12px;border:1px solid rgba(0,0,0,.25)}",
      ".sxfc-bd{display:grid;grid-template-columns:160px 1fr;gap:16px}.sxfc-lines button{display:grid;gap:2px}.sxfc-lines button span{display:block;width:100%;height:0;margin-top:6px}",
      ".sxfc-bgrid{display:grid;grid-template-columns:auto 170px auto;grid-template-rows:auto 80px auto;gap:6px;align-items:center;justify-items:center}",
      ".sxfc-bgrid .btn.on{border-color:var(--brand);color:var(--brand);font-weight:700}.sxfc-bbox{width:170px;height:80px;display:flex;align-items:center;justify-content:center;background:#fff;color:#1F2328}",
      ".sxfc-fill{display:grid;grid-template-columns:auto 1fr;gap:16px;align-items:start}.sxfc-fill .grid{display:grid;grid-template-columns:repeat(10,20px);gap:3px;margin-top:4px}.sxfc-fill .grid.th{gap:0 3px}",
      ".sxfc-fill .grid button{width:20px;height:18px;border:1px solid rgba(0,0,0,.15);padding:0;cursor:pointer;border-radius:2px}.sxfc-fill .grid button.on{outline:2px solid var(--brand);outline-offset:1px}",
      ".sxfc-fs{height:90px;border:1px solid var(--line);border-radius:4px}", ".sxfc-r select{max-width:280px}.sxfc-r .sxfc-smp{max-width:420px}",
      "html.mis-phone .sxfc-num,html.mis-phone .sxfc-bd,html.mis-phone .sxfc-fill,html.mis-phone .sxfc-font{grid-template-columns:1fr}"
    ].join("\n") }));
  }

  var NF = {};
  function nf(dec, grp) { var k = dec + "|" + grp; return NF[k] || (NF[k] = new Intl.NumberFormat("en-IN", { minimumFractionDigits: dec, maximumFractionDigits: dec, useGrouping: !!grp })); }
  // General (Format Cells, 12-Nov-2026): up to the decimals, no trailing zeros
  function nfg(dec, grp) { var k = "g" + dec + "|" + grp; return NF[k] || (NF[k] = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: dec, useGrouping: !!grp })); }
  // Format Cells › Number categories (num.cat) and currency symbols (num.sym, "none" = no symbol)
  var CATS = [["gen", "General", "General format cells have no fixed decimals - up to the decimal places, no trailing zeros."],
    ["num", "Number", "Number is used for general display of numbers - fixed decimal places, separator and negative numbers."],
    ["cur", "Currency", "Currency formats are used for general monetary values - the symbol sits next to the number."],
    ["acc", "Accounting", "Accounting formats line up the currency symbols and the numbers; negatives in brackets."],
    ["pct", "Percentage", "Percentage formats show the cell value multiplied by 100 with a percent symbol (a % column stays as it is)."],
    ["sci", "Scientific", "Scientific formats show the number as a power of ten, e.g. 1.23E+05."],
    ["txt", "Text", "Text format cells show the value exactly as it is in the data (no unit, separator or rounding)."]];
  var SYMS = [["₹", "₹ Indian Rupee"], ["$", "$ US Dollar"], ["€", "€ Euro"], ["£", "£ Pound"], ["none", "None"]];
  // Format Cells › Border: line styles (bx: {t,r,b,l: style}, bc: colour)
  var LINES = [["thin", "Thin", "1px solid"], ["medium", "Medium", "2px solid"], ["thick", "Thick", "3px solid"], ["dashed", "Dashed", "1px dashed"], ["dotted", "Dotted", "1px dotted"], ["double", "Double", "3px double"]];
  function lineCss(st, c) { var x = LINES.filter(function (l) { return l[0] === st; })[0]; return x ? x[2] + " " + (c || "#000") : ""; }
  function blankV(v) { return v === null || v === undefined || v === "" || (typeof v === "number" && !isFinite(v)); }
  function clone(x) { return JSON.parse(JSON.stringify(x || {})); }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }

  // o: { admin, formats, list() -> columns shown in order [{k, l, f}], byKey(k), viewerUnit() -> "1"|"L"|"C", redraw(),
  //      save(formats) -> Promise, headEl(k), card (gets the mode classes), wrap (the scrolling grid box; set later) }
  function create(o) {
    css();
    var FMT = clone(o.formats), mode = false, target = "cell", painter = null, undo = [], redo = [], saveT = null;
    // the selection: whole columns, whole rows (row keys), single cells ("rowkey\u0001colkey"), or everything
    var sel = { cols: [], rows: [], cells: {}, all: false }, anchor = null, drag = null;
    function F(k) { return FMT[k] || {}; }
    function colOf(k) { return o.byKey(k); }
    function isNum(m) { return m && m.f !== "t"; }
    function rowFmt(rk) { return (FMT["@r"] || {})[rk]; }
    function cellFmt(rk, k) { return ((FMT["@c"] || {})[rk] || {})[k]; }

    // ── number format ──
    function unit(m) { if (m && m.qu && o.qtyUnit) { var q = o.qtyUnit(); return q && q !== "1" ? q : null; }   // a quantity column (T&A GRC, 19-Nov-2026)
      if (!m || m.f !== "v") return null; return (F(m.k).num || {}).unit || o.viewerUnit(); }
    function div(m) { var u = unit(m); return u === "C" ? 1e7 : u === "L" ? 1e5 : u === "K" ? 1e3 : 1; }
    function defDec(m) { if (m && m.qu) return div(m) === 1 ? 0 : 2; return m.f === "p" ? 1 : m.f === "x" ? 2 : m.f === "v" ? (div(m) === 1 ? 0 : 2) : 0; }
    function decOf(m) { var d = (F(m.k).num || {}).dec; return d === undefined || d === null ? defDec(m) : d; }
    function fmt(m, v) {
      if (m.f === "t") return { t: blankV(v) ? "" : String(v) };
      var n = F(m.k).num || {}, cat = n.cat || "num", grp = n.sep !== "none", dec = decOf(m);
      if (blankV(v) || !isFinite(Number(v))) { if (n.blank === "dash") return { t: "–" }; if (n.blank !== "zero") return { t: "" }; v = 0; }
      if (cat === "txt") return { t: String(v) };
      var x, s;
      if (cat === "pct" && m.f !== "p") { x = Number(v) * 100; s = nf(dec, grp).format(Math.abs(x)) + "%"; }
      else if (cat === "sci") { x = Number(v) / div(m); s = Math.abs(x).toExponential(dec).toUpperCase().replace(/E([+-])(\d)$/, "E$10$2"); }
      else { x = Number(v) / div(m); s = (cat === "gen" ? nfg(dec, grp) : nf(dec, grp)).format(Math.abs(x)); if (m.f === "p") s += "%"; }
      var sym = cat === "cur" || cat === "acc" ? (n.sym === undefined ? "₹" : n.sym === "none" ? "" : n.sym) : "";
      var neg = x < 0 && /[1-9]/.test(s), how = n.neg || (cat === "acc" ? "paren" : "red"), par = how === "paren" || how === "redparen";
      if (cat === "cur") s = sym + s;
      if (neg) s = par ? "(" + s + ")" : "-" + s;
      return { t: s, red: neg && (how === "red" || how === "redparen"), sym: cat === "acc" ? sym : "" };
    }
    function text(m, v) { var r = fmt(m, v); return (r.sym ? r.sym + " " : "") + r.t; }
    function plainCat(m) { var c = (F(m.k).num || {}).cat; return c === "txt" || (c === "pct" && m.f !== "p"); }
    function unitTag(m) { if (plainCat(m)) return ""; var u = unit(m); return u === "C" ? " (Cr)" : u === "L" ? " (L)" : ""; }

    // ── rule evaluation ──
    function cmp(op, x, a, b) {
      switch (op) {
        case "gt": return x > a; case "gte": return x >= a; case "lt": return x < a; case "lte": return x <= a;
        case "eq": return Math.abs(x - a) <= 1e-9 * Math.max(1, Math.abs(a)); case "ne": return Math.abs(x - a) > 1e-9 * Math.max(1, Math.abs(a));
        case "between": return x >= Math.min(a, b) && x <= Math.max(a, b);
        case "nbetween": return x < Math.min(a, b) || x > Math.max(a, b);
      }
      return false;
    }
    function hit(r, m, v, row, S) {
      var blank = blankV(v);
      if (r.t === "text") {
        var s = blank ? "" : String(v).toLowerCase(), q = String(r.v1 || "").toLowerCase();
        switch (r.op) {
          case "contains": return s.indexOf(q) >= 0; case "ncontains": return s.indexOf(q) < 0; case "is": return s === q;
          case "starts": return s.indexOf(q) === 0; case "ends": return q.length <= s.length && s.slice(s.length - q.length) === q;
          case "blank": return blank; case "notblank": return !blank;
        }
        return false;
      }
      if (r.t === "cell") { if (r.op === "blank") return blank; if (r.op === "notblank") return !blank; return !blank && cmp(r.op, Number(v), Number(r.v1), Number(r.v2)); }
      if (blank) return false;
      var x = Number(v);
      if (r.t === "cmp") { var w = row ? row[r.col] : null; return !blankV(w) && cmp(r.op, x, Number(w)); }
      var st = S && S[m.k]; if (!st) return false;
      if (r.t === "top" || r.t === "bottom") {
        var k = r.pct ? Math.max(1, Math.floor(st.a.length * r.n / 100)) : Math.min(r.n, st.a.length);
        return r.t === "top" ? x >= st.a[st.a.length - k] : x <= st.a[k - 1];
      }
      if (r.t === "avg") return r.above ? x > st.avg : x < st.avg;
      return false;
    }
    function stats(cols, rows) {
      var S = {};
      cols.forEach(function (m) {
        var rs = F(m.k).rules; if (!rs || m.f === "t") return;
        if (!rs.some(function (r) { return /^(top|bottom|avg|scale|bar|icons)$/.test(r.t); })) return;
        var a = []; rows.forEach(function (rv) { var v = rv && rv[m.k]; if (!blankV(v) && isFinite(Number(v))) a.push(Number(v)); });
        if (!a.length) return;
        a.sort(function (x, y) { return x - y; });
        var sum = 0; a.forEach(function (x) { sum += x; });
        var mid = a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
        S[m.k] = { a: a, min: a[0], max: a[a.length - 1], avg: sum / a.length, mid: mid, amax: Math.max(Math.abs(a[0]), Math.abs(a[a.length - 1])) };
      });
      return S;
    }
    function scaleColour(c, st, x) {
      if (c.length === 2) { var p = st.max === st.min ? 0.5 : (x - st.min) / (st.max - st.min); return mix(c[0], c[1], Math.max(0, Math.min(1, p))); }
      if (x <= st.mid) { var q = st.mid === st.min ? 1 : (x - st.min) / (st.mid - st.min); return mix(c[0], c[1], Math.max(0, Math.min(1, q))); }
      var r = st.max === st.mid ? 0 : (x - st.mid) / (st.max - st.mid); return mix(c[1], c[2], Math.max(0, Math.min(1, r)));
    }
    function applyStyle(node, s, isHead) {
      node.style.fontWeight = s.b ? "700" : "";
      node.style.fontStyle = s.i ? "italic" : "";
      var dl = []; if (s.u) dl.push("underline"); if (s.s) dl.push("line-through");
      node.style.textDecoration = dl.join(" "); node.style.textDecorationStyle = s.u === 2 ? "double" : "";
      node.style.verticalAlign = s.va ? { t: "top", m: "middle", b: "bottom" }[s.va] : "";
      node.style.whiteSpace = s.wr ? "normal" : ""; node.style.overflowWrap = s.wr ? "anywhere" : "";
      node.style.paddingLeft = s.ind && s.al !== "r" ? (6 + s.ind * 9) + "px" : ""; node.style.paddingRight = s.ind && s.al === "r" ? (6 + s.ind * 9) + "px" : "";
      if (s.bg) node.style.backgroundColor = s.bg;
      var fc = s.fc || (s.bg ? (lum(s.bg) > 0.55 ? "#1F2328" : "#FFFFFF") : "");
      node.style.color = fc;
      if (s.al) node.style.textAlign = s.al === "l" ? "left" : s.al === "c" ? "center" : "right";
      if (isHead && s.al) { var nm = node.querySelector(".nm"); if (nm) nm.style.textAlign = node.style.textAlign; }
      node.style.fontFamily = s.ff ? '"' + s.ff + '", sans-serif' : "";
      node.style.fontSize = s.fs ? s.fs + "pt" : "";
      var bd = BORDER_CSS[s.bd] || {}, bx = s.bx || null;
      ["Top", "Right", "Bottom", "Left"].forEach(function (sd) { node.style["border" + sd] = bx ? lineCss(bx[sd.charAt(0).toLowerCase()], s.bc) : bd[sd] || ""; });
    }
    // Font group (6-Nov-2026): the fonts / sizes offered (the server keeps the same list) and the border styles
    var FONTS = ["Calibri", "Arial", "Arial Narrow", "Segoe UI", "Tahoma", "Verdana", "Cambria", "Times New Roman", "Consolas", "Courier New"];
    var SIZES = [6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 36];
    var BORDER_CSS = { a: { Top: "1px solid #000", Right: "1px solid #000", Bottom: "1px solid #000", Left: "1px solid #000" },
      b: { Bottom: "1px solid #000" }, t: { Top: "1px solid #000" },
      k: { Top: "2.5px solid #000", Right: "2.5px solid #000", Bottom: "2.5px solid #000", Left: "2.5px solid #000" }, d: { Bottom: "3px double #000" } };
    var BORDERS = [["a", "All borders"], ["b", "Bottom border"], ["t", "Top border"], ["k", "Thick box border"], ["d", "Double bottom border"], ["", "No border"]];
    var BASE_PT = 8;   // the grid's own text size, in points (13px)
    function uniqN(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }).sort(function (x, y) { return x - y; }); }
    // the direct style of one cell: column < row < cell
    function direct(m, rk) { return Object.assign({}, F(m.k).cell || {}, rk ? rowFmt(rk) || {} : {}, rk ? cellFmt(rk, m.k) || {} : {}); }
    // one grid cell: text, number colour, direct style, the rules that hit. rk = the row's key. Returns {bg} (true = the
    // page leaves its heat colour off this cell)
    function cell(td, m, v, row, S, isTotal, rk) {
      var r = fmt(m, v), f = F(m.k);
      td.textContent = r.t; td._sv = v;
      if (r.sym) td.insertBefore(el("span", { "class": "sxf-sym", text: r.sym }), td.firstChild);
      td.classList.toggle("neg", !!r.red);
      td.setAttribute("data-k", m.k);
      var s = direct(m, rk), got = {}, icon = null, bar = null;
      if (!isTotal && f.rules) {
        for (var i = 0; i < f.rules.length; i++) {
          var ru = f.rules[i], st = S && S[m.k], x = Number(v);
          if (ru.t === "scale" || ru.t === "bar" || ru.t === "icons") {
            if (blankV(v) || !st || !isFinite(x)) continue;
            if (ru.t === "scale" && !got.bg) got.bg = scaleColour(ru.c, st, x);
            else if (ru.t === "bar" && !bar) bar = { c: ru.c, p: st.amax ? Math.abs(x) / st.amax : 0, neg: x < 0 };
            else if (ru.t === "icons" && !icon) {
              var p = st.max === st.min ? 0.5 : (x - st.min) / (st.max - st.min), idx = p >= 0.67 ? 0 : p >= 0.33 ? 1 : 2;
              if (ru.rev) idx = 2 - idx; icon = ICONS[ru.set].g[idx];
            }
            continue;
          }
          if (hit(ru, m, v, row, S)) {
            Object.keys(ru.s || {}).forEach(function (p) { if (got[p] === undefined) got[p] = ru.s[p]; });
            if (ru.stop) break;
          }
        }
      }
      Object.keys(got).forEach(function (p) { s[p] = got[p]; });
      if (s.fc) td.classList.remove("neg");
      applyStyle(td, s, false);
      if (bar) {
        var c = bar.neg ? "#FF0000" : bar.c, w = Math.round(Math.max(0, Math.min(1, bar.p)) * 100);
        td.style.backgroundImage = "linear-gradient(90deg," + c + " 0%," + mix(c, "#FFFFFF", 0.75) + " " + w + "%,transparent " + w + "%)";
      }
      if (icon) td.insertBefore(el("span", { "class": "sxf-ico", style: { color: icon[1] }, "aria-hidden": "true", text: icon[0] }), td.firstChild);
      return { bg: !!s.bg };
    }
    function textCell(td, m, v, row, rk) { return cell(td, m, v, row, null, false, rk); }
    function head(th, m) { var h = F(m.k).head; if (h) applyStyle(th, h, true); }
    // the tree's name cell of a row: the row's own style (it is that row's heading)
    function rowHead(td, rk) { td.classList.add("sxf-rh"); var s = rowFmt(rk); if (s) applyStyle(td, s, false); }

    // ── changes: undo / redo, saved for everyone (the server keeps it - same formatting at every login) ──
    function prune() {
      Object.keys(FMT).forEach(function (k) {
        var f = FMT[k];
        if (k === "@r") { Object.keys(f).forEach(function (rk) { if (!Object.keys(f[rk]).length) delete f[rk]; }); }
        else if (k === "@c") { Object.keys(f).forEach(function (rk) { Object.keys(f[rk]).forEach(function (c) { if (!Object.keys(f[rk][c]).length) delete f[rk][c]; }); if (!Object.keys(f[rk]).length) delete f[rk]; }); }
        else {
          ["cell", "head", "num"].forEach(function (p) { if (f[p] && !Object.keys(f[p]).length) delete f[p]; });
          if (f.rules && !f.rules.length) delete f.rules;
        }
        if (!Object.keys(f).length) delete FMT[k];
      });
    }
    var savedOnce = false;
    function change(fn) {
      undo.push(JSON.stringify(FMT)); if (undo.length > 60) undo.shift(); redo = [];
      fn(); prune(); queueSave(); drawBar(); o.redraw();
    }
    function queueSave() {
      clearTimeout(saveT);
      saveT = setTimeout(function () {
        o.save(clone(FMT)).then(function () { if (!savedOnce) { savedOnce = true; M.toast(o.saveMsg ? o.saveMsg() : "Formatting saved - everyone sees it, at every login.", "ok"); } },
          function (e) { M.toast("The formatting could not be saved: " + e.message, "bad"); });
      }, 700);
    }
    function doUndo() { if (!undo.length) return; redo.push(JSON.stringify(FMT)); FMT = JSON.parse(undo.pop()); queueSave(); drawBar(); o.redraw(); }
    function doRedo() { if (!redo.length) return; undo.push(JSON.stringify(FMT)); FMT = JSON.parse(redo.pop()); queueSave(); drawBar(); o.redraw(); }

    // ── what is selected ──
    function shownKeys() { return o.list().map(function (c) { return c.k; }); }
    function cellList() { return Object.keys(sel.cells).map(function (x) { var i = x.indexOf(SEP); return { rk: x.slice(0, i), k: x.slice(i + 1) }; }); }
    function empty() { return !sel.all && !sel.cols.length && !sel.rows.length && !Object.keys(sel.cells).length; }
    function selCols() { return (sel.all ? shownKeys() : sel.cols).map(colOf).filter(Boolean); }
    // the columns number formats and rules act on: whole columns picked, or the columns of the picked cells
    function ruleCols() {
      var ks = sel.all ? shownKeys() : sel.cols.concat(cellList().map(function (c) { return c.k; }));
      return uniq(ks).map(colOf).filter(Boolean);
    }
    function isSel(rk, k) { return sel.all || sel.cols.indexOf(k) >= 0 || (rk && sel.rows.indexOf(rk) >= 0) || !!sel.cells[rk + SEP + k]; }
    function clearSel() { sel = { cols: [], rows: [], cells: {}, all: false }; }
    // the format of the first thing selected, for the buttons' pressed state
    function cur(prop) {
      var cs = cellList();
      if (cs.length) { var m = colOf(cs[0].k); return m ? direct(m, cs[0].rk)[prop] : undefined; }
      if (sel.rows.length) return (rowFmt(sel.rows[0]) || {})[prop];
      var c = selCols()[0]; return c ? (F(c.k)[target] || {})[prop] : undefined;
    }
    // font / fill / alignment onto everything selected, each at its own level
    function setStyle(prop, val) { var o2 = {}; o2[prop] = val; setStyles(o2); }
    function setStyles(props, numProps) {
      change(function () {
        function put(o2) { Object.keys(props).forEach(function (prop) { var val = props[prop]; if (val === null || val === undefined || val === false || val === "") delete o2[prop]; else o2[prop] = val; }); }
        if (numProps) eachCol(function (f) { f.num = f.num || {}; Object.keys(numProps).forEach(function (k) { var val = numProps[k]; if (val === null || val === undefined || val === "") delete f.num[k]; else f.num[k] = val; }); }, true);
        selCols().forEach(function (m) { FMT[m.k] = FMT[m.k] || {}; FMT[m.k][target] = FMT[m.k][target] || {}; put(FMT[m.k][target]); });
        if (!sel.all) {
          sel.rows.forEach(function (rk) { FMT["@r"] = FMT["@r"] || {}; FMT["@r"][rk] = FMT["@r"][rk] || {}; put(FMT["@r"][rk]); });
          cellList().forEach(function (c) { FMT["@c"] = FMT["@c"] || {}; var r = FMT["@c"][c.rk] = FMT["@c"][c.rk] || {}; r[c.k] = r[c.k] || {}; put(r[c.k]); });
        }
      });
    }
    // 24-Nov-2026: the selection is only TOTAL / SUB TOTAL cells or rows (row keys _tot0 / _tot1)
    function totOnly() {
      if (sel.all || sel.cols.length) return false;
      var rs = sel.rows.slice(); Object.keys(sel.cells).forEach(function (k) { rs.push(k.split(SEP)[0]); });
      return rs.length > 0 && rs.every(function (r) { return /^_tot\d$/.test(r); });
    }
    function eachCol(fn, numOnly) { ruleCols().forEach(function (m) { if (numOnly && !isNum(m)) return; FMT[m.k] = FMT[m.k] || {}; fn(FMT[m.k], m); }); }
    function setNum(prop, val) { change(function () { eachCol(function (f) { f.num = f.num || {}; if (val === null || val === undefined || val === "") delete f.num[prop]; else f.num[prop] = val; }, true); }); }

    // ── selection on the grid (format mode) ──
    function gridRows() { var w = o.wrap; return w ? [].slice.call(w.querySelectorAll("tbody tr[data-rk]")) : []; }
    function rowKeys() { return gridRows().map(function (tr) { return tr.getAttribute("data-rk"); }); }
    function rect(a, b) {
      var rks = rowKeys(), ks = shownKeys(), r0 = rks.indexOf(a.rk), r1 = rks.indexOf(b.rk), c0 = ks.indexOf(a.k), c1 = ks.indexOf(b.k), out = {};
      if (r0 < 0 || r1 < 0 || c0 < 0 || c1 < 0) { out[b.rk + SEP + b.k] = 1; return out; }
      for (var i = Math.min(r0, r1); i <= Math.max(r0, r1); i++) for (var j = Math.min(c0, c1); j <= Math.max(c0, c1); j++) out[rks[i] + SEP + ks[j]] = 1;
      return out;
    }
    function rowRange(a, b) { var rks = rowKeys(), i = rks.indexOf(a), j = rks.indexOf(b); return i < 0 || j < 0 ? [b] : rks.slice(Math.min(i, j), Math.max(i, j) + 1); }
    function colRange(a, b) { var ks = shownKeys(), i = ks.indexOf(a), j = ks.indexOf(b); return i < 0 || j < 0 ? [b] : ks.slice(Math.min(i, j), Math.max(i, j) + 1); }
    // paint the selection without rebuilding the table (fast while dragging)
    function paint() {
      var w = o.wrap; if (!w) return;
      [].forEach.call(w.querySelectorAll("tbody tr[data-rk]"), function (tr) {
        var rk = tr.getAttribute("data-rk"), rowOn = mode && (sel.all || sel.rows.indexOf(rk) >= 0);
        [].forEach.call(tr.cells, function (td) {
          var k = td.getAttribute("data-k");
          if (k) td.classList.toggle("sxf-on", mode && isSel(rk, k));
          else if (td.classList.contains("sxf-gut") || td.classList.contains("sxf-rh")) td.classList.toggle("sxf-on", rowOn);
        });
      });
      [].forEach.call(w.querySelectorAll("thead th[data-k]"), function (th) { var k = th.getAttribute("data-k"); th.classList.toggle("sxf-on", mode && (sel.all || sel.cols.indexOf(k) >= 0)); });
    }
    function selected() { paint(); drawBar(); if (painter && !drag) applyPaint(); }
    function onDown(e) {
      if (!mode || e.button !== 0) return;
      var t = e.target;
      if (t.closest && t.closest("button, input, select, .sx-rz, .sx-car")) return;
      var th = t.closest ? t.closest("th") : null, td = t.closest ? t.closest("td") : null;
      var multi = e.ctrlKey || e.metaKey;
      if (th) {
        if (th.classList.contains("sxf-gut")) { e.preventDefault(); clearSel(); sel.all = true; selected(); return; }
        var k = th.getAttribute("data-k"); if (!k || k === "_tree" || !colOf(k)) return;
        e.preventDefault();
        if (e.shiftKey && anchor && anchor.col) { var keep = multi ? sel.cols : []; clearSel(); sel.cols = uniq(keep.concat(colRange(anchor.col, k))); }
        else if (multi) { sel.all = false; var i = sel.cols.indexOf(k); if (i >= 0) sel.cols.splice(i, 1); else sel.cols.push(k); anchor = { col: k }; }
        else { clearSel(); sel.cols = [k]; anchor = { col: k }; drag = { kind: "col", from: k }; }
        selected(); return;
      }
      if (!td || !td.parentNode || !td.parentNode.getAttribute) return;
      var rk = td.parentNode.getAttribute("data-rk"); if (!rk) return;
      e.preventDefault();
      if (td.classList.contains("sxf-gut") || td.classList.contains("sxf-rh")) {
        if (e.shiftKey && anchor && anchor.row) { var keepR = multi ? sel.rows : []; clearSel(); sel.rows = uniq(keepR.concat(rowRange(anchor.row, rk))); }
        else if (multi) { sel.all = false; var j = sel.rows.indexOf(rk); if (j >= 0) sel.rows.splice(j, 1); else sel.rows.push(rk); anchor = { row: rk }; }
        else { clearSel(); sel.rows = [rk]; anchor = { row: rk }; drag = { kind: "row", from: rk }; }
        selected(); return;
      }
      var ck = td.getAttribute("data-k"); if (!ck) return;
      var here = { rk: rk, k: ck };
      if (e.shiftKey && anchor && anchor.cell) { var keepC = multi ? sel.cells : {}; clearSel(); sel.cells = Object.assign({}, keepC, rect(anchor.cell, here)); }
      else if (multi) { sel.all = false; var key = rk + SEP + ck; if (sel.cells[key]) delete sel.cells[key]; else sel.cells[key] = 1; anchor = { cell: here }; }
      else { clearSel(); sel.cells[rk + SEP + ck] = 1; anchor = { cell: here }; drag = { kind: "cell", from: here }; }
      selected();
    }
    function onOver(e) {
      if (!drag || !mode) return;
      var t = e.target, th = t.closest ? t.closest("th") : null, td = t.closest ? t.closest("td") : null;
      if (drag.kind === "col" && th && th.getAttribute("data-k") && colOf(th.getAttribute("data-k"))) { sel.cols = colRange(drag.from, th.getAttribute("data-k")); paint(); return; }
      if (!td || !td.parentNode || !td.parentNode.getAttribute) return;
      var rk = td.parentNode.getAttribute("data-rk"); if (!rk) return;
      if (drag.kind === "row") { sel.rows = rowRange(drag.from, rk); paint(); }
      else if (drag.kind === "cell" && td.getAttribute("data-k")) { sel.cells = rect(drag.from, { rk: rk, k: td.getAttribute("data-k") }); paint(); }
    }
    function onUp() { if (!drag) return; drag = null; drawBar(); if (painter) applyPaint(); }
    function onCtx(e) {
      if (!mode) return;
      var td = e.target.closest ? e.target.closest("td") : null;
      if (!td || !td.parentNode || !td.parentNode.getAttribute || !td.parentNode.getAttribute("data-rk")) return;
      e.preventDefault();
      var rk = td.parentNode.getAttribute("data-rk"), k = td.getAttribute("data-k");
      if (k && !isSel(rk, k)) { clearSel(); sel.cells[rk + SEP + k] = 1; anchor = { cell: { rk: rk, k: k } }; selected(); }
      else if (!k && sel.rows.indexOf(rk) < 0) { clearSel(); sel.rows = [rk]; anchor = { row: rk }; selected(); }
      selMenu(td);
    }
    var attached = null;
    function attach(w) {
      if (attached === w || !w) return;
      attached = w;
      w.addEventListener("mousedown", onDown);
      w.addEventListener("mouseover", onOver);
      w.addEventListener("contextmenu", onCtx);
    }
    document.addEventListener("mouseup", onUp);

    function setMode(on) {
      mode = !!on; if (!mode) { clearSel(); painter = null; anchor = null; }
      btn.setAttribute("aria-pressed", String(mode));
      bar.style.display = mode ? "" : "none";
      if (o.card) { o.card.classList.toggle("sxf-mode", mode); o.card.classList.toggle("sxf-paint", !!painter); }
      attach(o.wrap);
      drawBar(); o.redraw();
    }
    // a heading's name was clicked: in format mode the mousedown already selected the column - no sort
    function pick() { return mode; }

    // ── format painter: copies the first selected thing's format onto the next selection ──
    function startPaint(sticky) {
      if (painter) { painter = null; if (o.card) o.card.classList.remove("sxf-paint"); drawBar(); return; }
      var cs = cellList(), src = null;
      if (cs.length && colOf(cs[0].k)) src = { style: clone(direct(colOf(cs[0].k), cs[0].rk)), label: "the cell" };
      else if (sel.rows.length) src = { style: clone(rowFmt(sel.rows[0]) || {}), label: "the row" };
      else if (selCols().length) src = { col: selCols()[0].k, style: clone(F(selCols()[0].k).cell || {}), label: "“" + selCols()[0].l + "”" };
      if (!src) return;
      painter = Object.assign(src, { sticky: sticky, armed: false });
      if (o.card) o.card.classList.add("sxf-paint");
      M.toast("Format painter: select where " + src.label + "'s format goes" + (sticky ? " - Esc to stop." : "."));
      drawBar();
      setTimeout(function () { if (painter) painter.armed = true; }, 0);
    }
    function applyPaint() {
      if (!painter || !painter.armed || empty()) return;
      var p = painter;
      change(function () {
        selCols().forEach(function (m) {
          if (p.col && p.col !== m.k) {
            var c = clone(F(p.col)), sm = colOf(p.col);
            if (c.num && (!isNum(m) || (sm && sm.f === "v") !== (m.f === "v"))) { if (!isNum(m)) delete c.num; else delete c.num.unit; }
            if (c.rules) c.rules = c.rules.filter(function (r) { return isNum(m) ? r.t !== "text" : r.t === "text"; });
            FMT[m.k] = c;
          } else if (!p.col) { FMT[m.k] = FMT[m.k] || {}; FMT[m.k].cell = clone(p.style); }
        });
        if (!sel.all) {
          sel.rows.forEach(function (rk) { FMT["@r"] = FMT["@r"] || {}; FMT["@r"][rk] = clone(p.style); });
          cellList().forEach(function (c) { FMT["@c"] = FMT["@c"] || {}; var r = FMT["@c"][c.rk] = FMT["@c"][c.rk] || {}; r[c.k] = clone(p.style); });
        }
      });
      if (!p.sticky) { painter = null; if (o.card) o.card.classList.remove("sxf-paint"); drawBar(); }
    }

    // ── COPY / PASTE SPECIAL (03-Dec-2026, user: "paste special feature"): Ctrl+C (or right-click › Copy) copies the selection:
    // the first cell / row / column's look (font, fill, border, alignment), its column's number format, rules, width and
    // TOTAL / SUB TOTAL unit - and the selected cells' values as text, so they paste into Excel too. Ctrl+V pastes all of the
    // format onto the selection; Ctrl+Alt+V, the bar's Paste ▾ or right-click › Paste Special… picks what to paste, like Excel.
    var clip = null;
    var PS_OPTS = [["all", "All", "look + number format + rules + width + totals unit"],
      ["fmt", "Formats", "font, fill, border, alignment"],
      ["nobd", "All except borders", "everything but the borders"],
      ["num", "Number format", "decimals, unit (₹ / Lakh / Cr), negatives, empty cells"],
      ["rules", "Conditional formatting", "the column's rules (added after the target's own, or replacing them)"],
      ["width", "Column widths", "the copied column's width"],
      ["tot", "TOTAL / SUB TOTAL unit", "the column's own 000 / Lakh / Cr / decimals in the total rows"]];
    function copyText() {
      var w = o.wrap; if (!w || !navigator.clipboard) return 0;
      var lines = [];
      [].forEach.call(w.querySelectorAll("tbody tr[data-rk]"), function (tr) {
        var rk = tr.getAttribute("data-rk"), vals = [];
        [].forEach.call(tr.cells, function (td) { var k = td.getAttribute("data-k"); if (k && isSel(rk, k)) vals.push(td.textContent.trim()); });
        if (vals.length) lines.push(vals.join("\t"));
      });
      if (lines.length) navigator.clipboard.writeText(lines.join("\n")).catch(function () {});
      return lines.length;
    }
    function copySel() {
      if (empty()) { M.toast("Select cells, rows or a column first, then Ctrl+C.", "bad"); return; }
      var cs = cellList(), sc = selCols(), m = ruleCols()[0] || null, src = null;
      if (cs.length && colOf(cs[0].k)) src = { style: clone(direct(colOf(cs[0].k), cs[0].rk)), label: "the cell" };
      else if (sel.rows.length) src = { style: clone(rowFmt(sel.rows[0]) || {}), label: "the row" };
      else if (sc.length) { src = { style: clone(F(sc[0].k).cell || {}), label: "“" + sc[0].l + "”" }; m = sc[0]; }
      if (!src) return;
      src.col = m ? m.k : null; src.f = m ? m.f : null;
      src.head = m && F(m.k).head ? clone(F(m.k).head) : null;
      src.num = m && F(m.k).num ? clone(F(m.k).num) : null;
      src.rules = m && F(m.k).rules ? clone(F(m.k).rules) : null;
      src.width = m && o.widths ? o.widths.get(m.k) : null;
      src.tot = m && o.totNum && o.totNum.own ? o.totNum.own(m.k) : null;
      clip = src;
      var n = copyText();
      M.toast("Copied " + src.label + (n ? " (" + n + " row" + (n === 1 ? "" : "s") + " of values to the clipboard)" : "") + " - select where it goes: Ctrl+V pastes the format, Ctrl+Alt+V = Paste Special.", "ok");
      drawBar();
    }
    function pasteClip(what, rulesMode) {
      var c = clip;
      if (!c) { M.toast("Copy a cell, row or column first (Ctrl+C).", "bad"); return; }
      if (empty()) { M.toast("Select where the format goes first.", "bad"); return; }
      var look = what === "all" || what === "fmt" || what === "nobd", style = clone(c.style);
      if (what === "nobd") ["bd", "bx", "bc"].forEach(function (p) { delete style[p]; });
      var cols = ruleCols(), wholeCols = selCols();
      change(function () {
        if (look) {
          wholeCols.forEach(function (m) { FMT[m.k] = FMT[m.k] || {}; FMT[m.k].cell = clone(style); if (what === "all" && c.head) FMT[m.k].head = clone(c.head); });
          if (!sel.all) {
            sel.rows.forEach(function (rk) { FMT["@r"] = FMT["@r"] || {}; FMT["@r"][rk] = clone(style); });
            cellList().forEach(function (x) { FMT["@c"] = FMT["@c"] || {}; var r = FMT["@c"][x.rk] = FMT["@c"][x.rk] || {}; r[x.k] = clone(style); });
          }
        }
        if (what === "all" || what === "num") cols.forEach(function (m) {
          if (!isNum(m)) return; FMT[m.k] = FMT[m.k] || {};
          if (!c.num) { delete FMT[m.k].num; return; }
          var n = clone(c.num); if ((c.f === "v") !== (m.f === "v")) delete n.unit;
          FMT[m.k].num = n;
        });
        if (what === "all" || what === "rules") cols.forEach(function (m) {
          if (m.k === c.col) return;
          var rs = (c.rules || []).filter(function (r) { return isNum(m) ? r.t !== "text" : r.t === "text"; });
          FMT[m.k] = FMT[m.k] || {};
          var keep = rulesMode === "add" ? (FMT[m.k].rules || []) : [];
          var out = keep.concat(clone(rs));
          if (out.length) FMT[m.k].rules = out; else delete FMT[m.k].rules;
        });
      });
      var ks = cols.map(function (m) { return m.k; });
      if ((what === "all" || what === "width") && o.widths && c.width && ks.length) o.widths.set(ks, c.width);
      if ((what === "all" || what === "tot") && o.totNum && ks.length) {
        var nk = cols.filter(function (m) { return isNum(m) && m.f !== "p"; }).map(function (m) { return m.k; });
        if (nk.length && (c.tot || what === "tot")) o.totNum.set({ u: c.tot && c.tot.u !== undefined ? c.tot.u : null, d: c.tot && c.tot.d !== undefined ? c.tot.d : null }, nk);
      }
      var lab = (PS_OPTS.filter(function (x) { return x[0] === what; })[0] || ["", "Format"])[1];
      M.toast("Pasted: " + lab + " (from " + c.label + ").", "ok");
    }
    function pasteSpecial() {
      if (!clip) { M.toast("Copy a cell, row or column first (Ctrl+C), then Paste Special.", "bad"); return; }
      if (empty()) { M.toast("Select where the format goes first, then Paste Special.", "bad"); return; }
      var pickV = "all", rulesMode = "replace";
      var list = el("div", { style: "display:flex;flex-direction:column;gap:6px" });
      PS_OPTS.forEach(function (x, i) {
        var r = el("input", { type: "radio", name: "sxps", value: x[0], checked: i === 0 ? "checked" : null });
        r.addEventListener("change", function () { if (r.checked) pickV = x[0]; });
        list.appendChild(el("label", { style: "display:flex;gap:8px;align-items:baseline;cursor:pointer" }, [r, el("b", { text: x[1] }), el("span", { "class": "muted tiny", text: x[2] })]));
      });
      var rm = el("select", { "aria-label": "Rules" }, [el("option", { value: "replace", text: "Replace the target's rules" }), el("option", { value: "add", text: "Add to the target's rules" })]);
      rm.addEventListener("change", function () { rulesMode = rm.value; });
      var ok = el("button", { type: "button", "class": "btn primary", text: "OK" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var dlg = M.modal("Paste Special", [el("div", { "class": "sxf-dlg" }, [
        el("div", { "class": "muted tiny", style: "margin-bottom:8px", text: "From " + clip.label + (clip.col && colOf(clip.col) ? " (column " + colOf(clip.col).l + ")" : "") + " onto the selection. Number format, rules, width and totals unit go to the selected cells' columns." }),
        el("b", { "class": "small", text: "Paste" }), list,
        el("div", { style: "display:flex;gap:8px;align-items:center;margin-top:10px" }, [el("span", { "class": "small", text: "Conditional formatting:" }), rm])])], [cancel, ok]);
      cancel.addEventListener("click", function () { dlg.close(); });
      ok.addEventListener("click", function () { dlg.close(); pasteClip(pickV, rulesMode); });
    }

    // ── clear ──
    function clearSelection() {
      change(function () {
        selCols().forEach(function (m) { if (FMT[m.k]) { delete FMT[m.k].cell; delete FMT[m.k].head; delete FMT[m.k].num; } });
        sel.rows.forEach(function (rk) { if (FMT["@r"]) delete FMT["@r"][rk]; if (FMT["@c"]) delete FMT["@c"][rk]; });
        cellList().forEach(function (c) { if (FMT["@c"] && FMT["@c"][c.rk]) delete FMT["@c"][c.rk][c.k]; });
      });
    }
    function clearMenu(anchorEl) {
      M.menu(anchorEl, [{ label: "Clear formats of the selection", fn: clearSelection },
        { label: "Clear rules of the selected columns", fn: function () { change(function () { ruleCols().forEach(function (m) { if (FMT[m.k]) delete FMT[m.k].rules; }); }); } },
        "-",
        { label: "Clear every cell and row format (whole report)", fn: function () { M.confirm("Clear every cell and row format?", "All single-cell and row formatting goes, for everyone. Column formats and rules stay.", "Clear", true).then(function (ok) { if (ok) change(function () { delete FMT["@r"]; delete FMT["@c"]; }); }); } },
        { label: "Clear ALL formatting (whole report)", fn: function () { M.confirm("Clear all formatting?", "Every column, row and cell format and every rule goes, for everyone. Undo can bring it back while this page is open.", "Clear all", true).then(function (ok) { if (ok) change(function () { FMT = {}; }); }); } }]);
    }

    // ── the ribbon: one row ──
    var btn = el("button", { type: "button", "class": "btn sm sx-fmtbtn", "aria-pressed": "false", title: "Format cells, rows and columns for everyone - like Excel's Home tab (MIS admin)" },
      [brush(14), el("span", { text: "Format" })]);
    btn.addEventListener("click", function () { setMode(!mode); });
    var bar = el("div", { "class": "sxf-bar", role: "toolbar", "aria-label": "Format the selection", style: { display: "none" } });
    function brush(sz) { return svgPath("M4 20c2 0 4-1 4-3a2 2 0 0 0-4 0 M8 15l9-9a2 2 0 0 1 3 3l-9 9", sz || 14); }
    function svgPath(d, sz) {
      var s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2");
      s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); s.setAttribute("width", sz); s.setAttribute("height", sz); s.setAttribute("aria-hidden", "true");
      String(d).split(" M").forEach(function (seg, i) { var p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", (i ? "M" : "") + seg); s.appendChild(p); });
      return s;
    }
    var IC = {
      l: "M4 6h16 M4 10h10 M4 14h16 M4 18h10", c: "M4 6h16 M7 10h10 M4 14h16 M7 18h10", r: "M4 6h16 M10 10h10 M4 14h16 M10 18h10",
      fill: "M5 11l7-7 7 7-7 7z M19 15c0 1.5 1 2.5 1 3.5a1 1 0 0 1-2 0c0-1 1-2 1-3.5", head: "M4 5h16v5H4z M4 14h16 M4 19h16",
      rules: "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M14 17h6 M17 14v6", clear: "M5 19h14 M7 15l8-11 5 4-7 9H8z", undo: "M9 14L4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-3",
      fc: "M4 4h16v16H4z M4 9h16 M9 9v11 M12 13h5 M12 16h3",
      redo: "M15 14l5-5-5-5 M20 9H10a6 6 0 0 0 0 12h3", bd: "M4 4h16v16H4z M4 12h16 M12 4v16", done: "M5 12l5 5 9-11", grp: "M4 5h16 M4 5v4 M20 5v4 M7 13h10 M7 17h10", ugrp: "M4 5h16 M7 13h10 M5 19L19 9" };
    function B(content, title, fn, opt) {
      opt = opt || {};
      var b = el("button", { type: "button", "class": "sxf-b" + (opt.cls ? " " + opt.cls : ""), title: title, "aria-label": title,
        "aria-pressed": opt.pressed === undefined ? null : String(!!opt.pressed), disabled: opt.disabled ? "disabled" : null }, content);
      b.addEventListener("click", function (e) { fn(b, e); });
      return b;
    }
    function G(items) { return el("div", { "class": "sxf-g" }, items); }
    function selText() {
      if (sel.all) return ["Everything", "every column on screen"];
      var cs = cellList(), parts = [];
      if (sel.cols.length) parts.push(sel.cols.length === 1 ? (colOf(sel.cols[0]) || {}).l : sel.cols.length + " columns");
      if (sel.rows.length) parts.push(sel.rows.length + (sel.rows.length === 1 ? " row" : " rows"));
      if (cs.length) parts.push(cs.length + (cs.length === 1 ? " cell" : " cells"));
      if (!parts.length) return [painter ? "Format painter" : "Nothing selected", painter ? "select where it goes" : "click cells, # rows or headings"];
      var sub = cs.length === 1 ? (colOf(cs[0].k) || {}).l + " · " + cs[0].rk.replace(/^[DT]:/, "").replace(/\|/g, " · ")
        : sel.rows.length === 1 && !cs.length && !sel.cols.length ? sel.rows[0].replace(/^[DT]:/, "").replace(/\|/g, " · ") : painter ? "select where it goes" : "Ctrl / Shift for more";
      return [parts.join(" + "), sub];
    }
    function drawBar() {
      M.clear(bar);
      var none = empty(), rc = ruleCols(), nums = rc.filter(isNum), vals = rc.filter(function (m) { return m.f === "v"; });
      var colsOnly = !none && !sel.rows.length && !cellList().length;
      var st = selText();
      bar.title = st.join(" - ");   // what is selected: on hover (no box on the bar - room for the buttons)
      var tp = target === "head" && colsOnly ? "head" : "cell";
      if (target === "head" && !colsOnly) target = "cell";
      var ffSel = el("select", { "class": "sxf-ff", "aria-label": "Font", title: "Font", disabled: none ? "disabled" : null },
        [el("option", { value: "", text: "Font" })].concat(FONTS.map(function (f) { return el("option", { value: f, text: f, style: { fontFamily: f }, selected: !none && cur("ff") === f ? "selected" : null }); })));
      ffSel.addEventListener("change", function () { setStyle("ff", ffSel.value || null); });
      var fsNow = !none && cur("fs"), fsSel = el("select", { "class": "sxf-fs", "aria-label": "Font size", title: "Font size", disabled: none ? "disabled" : null },
        [el("option", { value: "", text: "Size" })].concat(uniqN(SIZES.concat(fsNow ? [fsNow] : [])).map(function (n) { return el("option", { value: String(n), text: String(n), selected: fsNow === n ? "selected" : null }); })));
      fsSel.addEventListener("change", function () { setStyle("fs", fsSel.value ? Number(fsSel.value) : null); });
      function grow(d) {
        var now = cur("fs") || BASE_PT, next;
        if (d > 0) { next = SIZES.filter(function (n) { return n > now; })[0]; } else { var lo = SIZES.filter(function (n) { return n < now; }); next = lo[lo.length - 1]; }
        if (next) setStyle("fs", next === BASE_PT ? null : next);
      }
      var bdB = B([svgPath(IC.bd, 15), el("span", { "class": "car", text: "▾" })], "Borders", function (b) {
        M.menu(b, BORDERS.map(function (x) { return { label: (cur("bd") || "") === x[0] && x[0] ? "✓ " + x[1] : x[1], fn: function () { setStyle("bd", x[0] || null); } }; }));
      }, { cls: "txt", disabled: none });
      bar.appendChild(G([ffSel, fsSel,
        B(el("span", { html: 'A<sup>▴</sup>' }), "Increase font size", function () { grow(1); }, { cls: "txt", disabled: none }),
        B(el("span", { html: '<small>A</small><sup>▾</sup>' }), "Decrease font size", function () { grow(-1); }, { cls: "txt", disabled: none })]));
      bar.appendChild(G([
        B(el("b", { text: "B" }), "Bold (Ctrl+B)", function () { setStyle("b", cur("b") ? null : 1); }, { pressed: !none && !!cur("b"), disabled: none }),
        B(el("i", { text: "I" }), "Italic (Ctrl+I)", function () { setStyle("i", cur("i") ? null : 1); }, { pressed: !none && !!cur("i"), disabled: none }),
        B(el("u", { text: "U" }), "Underline (Ctrl+U)", function () { setStyle("u", cur("u") ? null : 1); }, { pressed: !none && !!cur("u"), disabled: none }),
        B([el("span", { style: { fontWeight: "700", fontSize: "13px" }, text: "A" }), el("span", { "class": "sw", style: { background: (!none && cur("fc")) || "#FF0000" } })], "Font colour", function (b) {
          palette(b, cur("fc"), "Automatic", function (c) { setStyle("fc", c); }); }, { cls: "col", disabled: none }),
        B([svgPath(IC.fill, 15), el("span", { "class": "sw", style: { background: (!none && cur("bg")) || "#FFFF00" } })], "Fill colour", function (b) {
          palette(b, cur("bg"), "No fill", function (c) { setStyle("bg", c); }); }, { cls: "col", disabled: none }), bdB]));
      bar.appendChild(G(["l", "c", "r"].map(function (a) {
        return B(svgPath(IC[a], 15), { l: "Align left", c: "Centre", r: "Align right" }[a], function () { setStyle("al", cur("al") === a ? null : a); }, { pressed: !none && cur("al") === a, disabled: none });
      }).concat([B([svgPath(IC.fc, 15), el("span", { text: "Format Cells" })], "Format Cells (Ctrl+Shift+F) - Number, Alignment, Font, Border, Fill", function () { formatCells(); }, { cls: "txt", disabled: none })])));
      // whole columns picked (a heading clicked): format their CELLS or just their HEADING - every button then works on it
      if (colsOnly) bar.appendChild(el("div", { "class": "sxf-g sxf-seg", title: "Apply the formatting to the column's cells or only to its heading" },
        [["cell", "Cells"], ["head", "Heading"]].map(function (x) {
          return B([x[0] === "head" ? svgPath(IC.head, 14) : null, el("span", { text: x[1] })], x[0] === "head" ? "Format only the selected columns' HEADING" : "Format the selected columns' cells",
            function () { target = x[0]; drawBar(); }, { cls: "txt", pressed: tp === x[0] }); })));
      // number: unit, decimals, and the rest in one small menu
      var uSel = el("select", { "aria-label": "Value unit", title: "Value columns in ₹, Lakh or Cr (whole column)", disabled: vals.length ? null : "disabled" },
        [["", "₹/L/Cr"], ["1", "₹"], ["L", "Lakh"], ["C", "Cr"]].map(function (u) { return el("option", { value: u[0], text: u[1], selected: (vals[0] && (F(vals[0].k).num || {}).unit || "") === u[0] ? "selected" : null }); }));
      uSel.addEventListener("change", function () { var v = uSel.value; change(function () { eachCol(function (f, m) { if (m.f !== "v") return; f.num = f.num || {}; if (v) f.num.unit = v; else delete f.num.unit; }, true); }); });
      function decBy(d) { change(function () { eachCol(function (f, m) { f.num = f.num || {}; f.num.dec = Math.max(0, Math.min(6, decOf(m) + d)); }, true); }); }
      var n0 = nums[0] ? (F(nums[0].k).num || {}) : {};
      // 24-Nov-2026 (user: "where do I change the total / subtotal number format - those cells are not selectable"): with only
      // TOTAL / SUB TOTAL cells selected, the number buttons set the totals' unit / decimals (the viewer's own view)
      if (o.totNum && totOnly()) {
        // 03-Dec-2026 (user: "few columns divide by thousand, few by lakh, few show as rows"): TOTAL / SUB TOTAL CELLS picked
        // (not the whole row) -> the unit / decimals go to those columns only; a whole TOTAL row picked -> every column
        var tKeys = [];
        if (!sel.rows.length) cellList().forEach(function (c) { var m = colOf(c.k); if (isNum(m) && m.f !== "p" && tKeys.indexOf(c.k) < 0) tKeys.push(c.k); });
        var tf = (tKeys.length ? o.totNum.get(tKeys[0]) : o.totNum.get()) || {}, dNow = tf.d === "" || tf.d === undefined || tf.d === null ? 2 : Number(tf.d);
        var tWho = tKeys.length ? "the selected column" + (tKeys.length > 1 ? "s' (" + tKeys.length + ")" : "'s") + " TOTAL / SUB TOTAL cells" : "every column of TOTAL / SUB TOTAL";
        var tOpts = (tKeys.length ? [["*", "Same as totals"]] : []).concat([["", "As rows"], ["K", "000"], ["L", "Lakh"], ["C", "Cr"]]);
        var tCur = tKeys.length && !tf.own ? "*" : (tf.u || "");
        var tu = el("select", { "aria-label": "Totals unit", title: tWho + ": as the rows show them, or in 000 / Lakh / Cr (your view)" },
          tOpts.map(function (u) { return el("option", { value: u[0], text: u[1], selected: tCur === u[0] ? "selected" : null }); }));
        tu.addEventListener("change", function () { o.totNum.set({ u: tu.value === "*" ? null : tu.value }, tKeys); drawBar(); });
        bar.appendChild(G([tu,
          B(el("span", { text: ".0←" }), "Fewer decimals - " + tWho + " (your view)", function () { o.totNum.set({ d: String(Math.max(0, dNow - 1)) }, tKeys); drawBar(); }, { cls: "txt" }),
          B(el("span", { text: ".00→" }), "More decimals - " + tWho + " (your view)", function () { o.totNum.set({ d: String(Math.min(4, dNow + 1)) }, tKeys); drawBar(); }, { cls: "txt" }),
          B([el("span", { text: "123" }), el("span", { "class": "car", text: "▾" })], "TOTAL / SUB TOTAL number format - unit, decimals, which columns (your view)", function (b) { o.totNum.menu(b); }, { cls: "txt" })]));
      } else bar.appendChild(G([uSel,
        B(el("span", { text: ".0←" }), "Fewer decimals (whole column)", function () { decBy(-1); }, { cls: "txt", disabled: !nums.length }),
        B(el("span", { text: ".00→" }), "More decimals (whole column)", function () { decBy(1); }, { cls: "txt", disabled: !nums.length }),
        B([el("span", { text: "123" }), el("span", { "class": "car", text: "▾" })], "Number format: separator, negatives, empty cells (whole column)", function (b) { numMenu(b, n0); }, { cls: "txt", disabled: !nums.length })]));
      bar.appendChild(G([B([svgPath(IC.rules, 15), el("span", { text: "Rules" }), el("span", { "class": "car", text: "▾" })], "Conditional formatting (on the selected columns)", function (b) { condMenu(b); }, { cls: "txt", disabled: !rc.length })]));
      // OUTLINE (Excel's Data › Group): the selected columns fold away under a [-] / [+] above the headings, for everyone
      if (o.outline) {
        var gks = rc.map(function (m) { return m.k; });
        bar.appendChild(G([
          B([svgPath(IC.grp, 15), el("span", { text: "Group" })], "Group the selected columns - they fold under [−]/[+] above the headings (Shift+Alt+→)", function () { o.outline.set(gks, true); drawBar(); }, { cls: "txt", disabled: !gks.length }),
          B([svgPath(IC.ugrp, 15), el("span", { text: "Ungroup" })], "Ungroup the selected columns (Shift+Alt+←)", function () { o.outline.set(gks, false); drawBar(); }, { cls: "txt", disabled: !gks.some(function (k) { return o.outline.has(k); }) })]));
      }
      var pB = B([brush(15)], "Format painter - copy the selection's format (double-click: keep painting until Esc)", function () {}, { pressed: !!painter, disabled: none && !painter });
      var clk = null;
      pB.addEventListener("click", function () { clearTimeout(clk); clk = setTimeout(function () { startPaint(false); }, 220); });
      pB.addEventListener("dblclick", function () { clearTimeout(clk); startPaint(true); });
      var psB = B([el("span", { text: "Paste" }), el("span", { "class": "car", text: "▾" })], clip ? "Paste the copied format (Ctrl+V) or pick what to paste (Ctrl+Alt+V)" : "Copy a cell, row or column first (Ctrl+C), then Paste / Paste Special", function (b) {
        M.menu(b, [{ label: "Copy  (Ctrl+C)", fn: copySel }, "-", { label: "Paste  (Ctrl+V)", fn: function () { pasteClip("all"); } }, { label: "Paste Special…  (Ctrl+Alt+V)", fn: pasteSpecial }, "-"].concat(
          PS_OPTS.slice(1).map(function (x) { return { label: "Paste " + x[1].toLowerCase(), fn: function () { pasteClip(x[0], "replace"); } }; })));
      }, { cls: "txt", disabled: none && !clip });
      bar.appendChild(G([pB, psB,
        B([svgPath(IC.clear, 15), el("span", { "class": "car", text: "▾" })], "Clear", function (b) { clearMenu(b); }),
        B(svgPath(IC.undo, 15), "Undo (Ctrl+Z)", doUndo, { disabled: !undo.length }),
        B(svgPath(IC.redo, 15), "Redo (Ctrl+Y)", doRedo, { disabled: !redo.length })]));
      bar.appendChild(G([B([svgPath(IC.done, 15), el("span", { text: "Done" })], "Leave format mode (Esc)", function () { setMode(false); }, { cls: "txt" })]));
    }
    function numMenu(anchorEl, n0) {
      var box = el("div", { "class": "sxf-cm", role: "menu" });
      function item(label, on, fn) { var b = el("button", { type: "button", "class": "i", role: "menuitemradio", "aria-checked": String(!!on) }, [el("span", { "class": "ck", text: on ? "✓" : "" }), el("span", { text: label })]); b.addEventListener("click", function () { M.closePop(); fn(); }); box.appendChild(b); }
      function h(t) { box.appendChild(el("div", { "class": "h", text: t })); }
      h("Thousands separator");
      item("1,23,456 (Indian)", n0.sep !== "none", function () { setNum("sep", null); });
      item("123456 (none)", n0.sep === "none", function () { setNum("sep", "none"); });
      h("Negative numbers");
      [["red", "-1,234 in red"], ["minus", "-1,234"], ["paren", "(1,234)"], ["redparen", "(1,234) in red"]].forEach(function (x) { item(x[1], (n0.neg || "red") === x[0], function () { setNum("neg", x[0] === "red" ? null : x[0]); }); });
      h("Empty cells");
      [["", "Empty"], ["dash", "–"], ["zero", "0"]].forEach(function (x) { item(x[1], (n0.blank || "") === x[0], function () { setNum("blank", x[0] || null); }); });
      box.appendChild(el("div", { "class": "note", text: "Number formats apply to the whole column." }));
      M.popover(anchorEl, [box]);
    }


    // ══ FORMAT CELLS (12-Nov-2026, user: "format feature like Excel's Format Cells - think before develop") ══
    // Excel's dialog on the selection: Number (whole columns, as Excel's number formats here), Alignment, Font, Border,
    // Fill. Everything is applied together on OK - one Undo step - at the selection's own level (column / heading / row /
    // cell, as the bar's buttons). Esc or Cancel changes nothing.
    function formatCells(tab0) {
      if (empty()) { M.toast("Select cells, rows or a column first (format mode).", "bad"); return; }
      var rc = ruleCols(), nums = rc.filter(isNum), m0 = nums[0] || null, vals = nums.filter(function (c) { return c.f === "v"; });
      var S0 = {}; ["b", "i", "u", "s", "fc", "bg", "al", "va", "wr", "ind", "ff", "fs", "bd", "bx", "bc"].forEach(function (p) { S0[p] = cur(p); });
      var D = clone(S0), N0 = m0 ? clone(F(m0.k).num || {}) : {}, N = clone(N0);
      if (!D.bx && D.bd) D.bx = { a: { t: "thin", r: "thin", b: "thin", l: "thin" }, b: { b: "thin" }, t: { t: "thin" }, k: { t: "thick", r: "thick", b: "thick", l: "thick" }, d: { b: "double" } }[D.bd] || null;
      var tabs = [["num", "Number"], ["al", "Alignment"], ["font", "Font"], ["bd", "Border"], ["fill", "Fill"]], on = tab0 || (m0 ? "num" : "font");
      var strip = el("div", { "class": "sxfc-tabs", role: "tablist" }), pane = el("div", { "class": "sxfc-pane" });
      function lab(t, ctl) { return el("label", { "class": "sxfc-l" }, [el("span", { text: t }), ctl]); }
      function sel2(opts, val, fn, size) {
        var x = el("select", size ? { size: String(size) } : {}, opts.map(function (o2) { return el("option", { value: o2[0], text: o2[1], selected: String(val === undefined || val === null ? "" : val) === o2[0] ? "selected" : null }); }));
        x.addEventListener("change", function () { fn(x.value); }); return x;
      }
      function chk(t, val, fn) { var c = el("input", { type: "checkbox" }); c.checked = !!val; c.addEventListener("change", function () { fn(c.checked); }); return el("label", { "class": "sxfc-c" }, [c, el("span", { text: t })]); }
      function colBtn(val, auto, fn) {
        var sw = el("span", { "class": "sxfc-sw", style: { background: val || "transparent" } });
        var b = el("button", { type: "button", "class": "btn sm sxfc-colb" }, [sw, el("span", { text: val || auto }), el("span", { "class": "muted", text: " ▾" })]);
        b.addEventListener("click", function () { palette(b, val, auto, function (c) { fn(c); draw(); }); }); return b;
      }
      // the sample: the first selected value of the column, formatted with the dialog's number format
      function sampleText() {
        if (!m0) return "";
        var v = null; [].some.call((o.wrap || document).querySelectorAll('td[data-k="' + m0.k + '"]'), function (td) { if (td._sv !== undefined && !blankV(td._sv)) { v = td._sv; return true; } return false; });
        if (v === null) v = m0.f === "p" ? 12.345 : 1234567.891;
        FMT[m0.k] = FMT[m0.k] || {}; var keep = FMT[m0.k].num; FMT[m0.k].num = N;
        var r1 = fmt(m0, v), r2 = fmt(m0, -Math.abs(Number(v)) || -1234.5);
        FMT[m0.k].num = keep; if (keep === undefined) delete FMT[m0.k].num;
        return [(r1.sym ? r1.sym + " " : "") + r1.t, r2];
      }
      function numTab() {
        if (!m0) return [el("p", { "class": "muted", text: "Number formats work on value / quantity / % columns - the selection has none (store / product columns are text)." })];
        var cat = N.cat || "num", left = el("div", { "class": "sxfc-cats", role: "listbox", "aria-label": "Category" });
        CATS.forEach(function (c) { var b2 = el("button", { type: "button", "class": c[0] === cat ? "on" : "", role: "option", "aria-selected": String(c[0] === cat), text: c[1] }); b2.addEventListener("click", function () { if (c[0] === "num") delete N.cat; else N.cat = c[0]; if (c[0] === "acc" && !N.neg) N.neg = "paren"; draw(); }); left.appendChild(b2); });
        var smp = sampleText(), right = el("div", { "class": "sxfc-r" }, [el("fieldset", { "class": "sxfc-smp" }, [el("legend", { text: "Sample" }),
          el("span", { text: smp[0] }), el("span", { "class": smp[1].red ? "neg" : "", style: { marginLeft: "18px", color: smp[1].red ? "#C00000" : "" }, text: (smp[1].sym ? smp[1].sym + " " : "") + smp[1].t })])]);
        function decIn() { var x = el("input", { type: "number", min: "0", max: "6", value: String(N.dec !== undefined ? N.dec : decOf(m0)) }); x.addEventListener("input", function () { var d = Math.max(0, Math.min(6, parseInt(x.value, 10) || 0)); N.dec = d; var sp = pane.querySelector(".sxfc-smp span"); var r = sampleText(); if (sp) sp.textContent = r[0]; }); x.addEventListener("change", draw); return lab("Decimal places:", x); }
        var unitSel = vals.length && cat !== "pct" && cat !== "txt" ? lab("Show values in:", sel2([["", "As the viewer picks (₹ / L / Cr)"], ["1", "₹"], ["L", "Lakh"], ["C", "Crore"]], N.unit || "", function (v) { if (v) N.unit = v; else delete N.unit; draw(); })) : null;
        var negList = el("div", { "class": "sxfc-neg", role: "listbox", "aria-label": "Negative numbers" });
        [["red", "-1,234.10", true], ["minus", "-1,234.10", false], ["paren", "(1,234.10)", false], ["redparen", "(1,234.10)", true]].forEach(function (x) {
          var now = N.neg || (cat === "acc" ? "paren" : "red"), b2 = el("button", { type: "button", "class": x[0] === now ? "on" : "", style: { color: x[2] ? "#C00000" : "" }, text: x[1] });
          b2.addEventListener("click", function () { N.neg = x[0]; draw(); }); negList.appendChild(b2); });
        var blank = lab("Empty cells:", sel2([["", "Leave empty"], ["dash", "– (dash)"], ["zero", "0"]], N.blank || "", function (v) { if (v) N.blank = v; else delete N.blank; draw(); }));
        var sep = chk("Use 1000 separator (1,23,456)", N.sep !== "none", function (v) { if (v) delete N.sep; else N.sep = "none"; draw(); });
        var sym = lab("Symbol:", sel2(SYMS, N.sym || "₹", function (v) { N.sym = v; draw(); }));
        var desc = el("p", { "class": "muted sxfc-desc", text: CATS.filter(function (c) { return c[0] === cat; })[0][2] });
        if (cat === "num") [decIn(), sep, unitSel, el("span", { "class": "sxfc-h", text: "Negative numbers:" }), negList, blank].forEach(function (x) { if (x) right.appendChild(x); });
        else if (cat === "cur") [decIn(), sym, sep, unitSel, el("span", { "class": "sxfc-h", text: "Negative numbers:" }), negList, blank].forEach(function (x) { if (x) right.appendChild(x); });
        else if (cat === "acc") [decIn(), sym, unitSel, blank].forEach(function (x) { if (x) right.appendChild(x); });
        else if (cat === "gen") [decIn(), unitSel, blank].forEach(function (x) { if (x) right.appendChild(x); });
        else if (cat === "pct" || cat === "sci") right.appendChild(decIn());
        right.appendChild(desc);
        right.appendChild(el("p", { "class": "muted tiny", text: "Number formats apply to the whole column" + (nums.length > 1 ? "s (" + nums.length + " selected)" : "") + "." }));
        return [el("div", { "class": "sxfc-num" }, [el("div", {}, [el("span", { "class": "sxfc-h", text: "Category:" }), left]), right])];
      }
      function alTab() {
        return [el("fieldset", {}, [el("legend", { text: "Text alignment" }),
            lab("Horizontal:", sel2([["", "General"], ["l", "Left (Indent)"], ["c", "Center"], ["r", "Right (Indent)"]], D.al || "", function (v) { D.al = v || null; draw(); })),
            lab("Vertical:", sel2([["", "Center (grid default)"], ["t", "Top"], ["m", "Center"], ["b", "Bottom"]], D.va || "", function (v) { D.va = v || null; })),
            lab("Indent:", (function () { var x = el("input", { type: "number", min: "0", max: "10", value: String(D.ind || 0) }); x.addEventListener("input", function () { D.ind = Math.max(0, Math.min(10, parseInt(x.value, 10) || 0)) || null; }); return x; })())]),
          el("fieldset", {}, [el("legend", { text: "Text control" }), chk("Wrap text", D.wr, function (v) { D.wr = v ? 1 : null; })])];
      }
      function preview() {
        var pv = el("div", { "class": "sxfc-pv" }, [el("span", { text: "AaBbCcYyZz 1,23,456.78" })]);
        applyStyle(pv, { b: D.b, i: D.i, u: D.u, s: D.s, fc: D.fc, bg: D.bg, ff: D.ff, fs: D.fs, al: "c", bx: D.bx, bc: D.bc }, false);
        return pv;
      }
      function fontTab() {
        var fst = D.b && D.i ? "bi" : D.b ? "b" : D.i ? "i" : "";
        return [el("div", { "class": "sxfc-font" }, [
            lab("Font:", sel2([["", "(grid font - Calibri)"]].concat(FONTS.map(function (f) { return [f, f]; })), D.ff || "", function (v) { D.ff = v || null; draw(); }, 7)),
            lab("Font style:", sel2([["", "Regular"], ["i", "Italic"], ["b", "Bold"], ["bi", "Bold Italic"]], fst, function (v) { D.b = /b/.test(v) ? 1 : null; D.i = /i/.test(v) ? 1 : null; draw(); }, 7)),
            lab("Size:", sel2([["", "8 (grid)"]].concat(SIZES.map(function (n) { return [String(n), String(n)]; })), D.fs ? String(D.fs) : "", function (v) { D.fs = v ? Number(v) : null; draw(); }, 7))]),
          el("div", { "class": "sxfc-row" }, [
            lab("Underline:", sel2([["", "None"], ["1", "Single"], ["2", "Double"]], D.u ? String(D.u) : "", function (v) { D.u = v ? Number(v) : null; draw(); })),
            lab("Colour:", colBtn(D.fc, "Automatic", function (c) { D.fc = c; }))]),
          el("div", { "class": "sxfc-row" }, [el("fieldset", {}, [el("legend", { text: "Effects" }), chk("Strikethrough", D.s, function (v) { D.s = v ? 1 : null; draw(); })]),
            el("fieldset", { style: { flex: "1" } }, [el("legend", { text: "Preview" }), preview()])])];
      }
      var lineNow = "thin";
      function bdTab() {
        var bx = D.bx || {};
        function setAll(sides) { D.bx = {}; sides.forEach(function (sd) { D.bx[sd] = lineNow; }); if (!sides.length) D.bx = null; D.bd = null; draw(); }
        function side(sd, t) { var b2 = el("button", { type: "button", "class": "btn sm" + (bx[sd] ? " on" : ""), title: t, text: t });
          b2.addEventListener("click", function () { D.bx = Object.assign({}, D.bx || {}); if (D.bx[sd] === lineNow) delete D.bx[sd]; else D.bx[sd] = lineNow; if (!Object.keys(D.bx).length) D.bx = null; D.bd = null; draw(); }); return b2; }
        var styles = el("div", { "class": "sxfc-lines", role: "listbox", "aria-label": "Line style" });
        LINES.forEach(function (l) { var b2 = el("button", { type: "button", "class": l[0] === lineNow ? "on" : "", title: l[1] }, [el("span", { style: { borderTop: lineCss(l[0], D.bc) } }), el("small", { text: l[1] })]);
          b2.addEventListener("click", function () { lineNow = l[0]; draw(); }); styles.appendChild(b2); });
        var box = el("div", { "class": "sxfc-bbox" }, [el("span", { text: "Text" })]);
        ["Top", "Right", "Bottom", "Left"].forEach(function (sd) { box.style["border" + sd] = bx[sd.charAt(0).toLowerCase()] ? lineCss(bx[sd.charAt(0).toLowerCase()], D.bc) : "1px dashed #cfd5dd"; });
        return [el("div", { "class": "sxfc-bd" }, [
          el("div", {}, [el("span", { "class": "sxfc-h", text: "Line style:" }), styles, lab("Colour:", colBtn(D.bc, "Automatic (black)", function (c) { D.bc = c; }))]),
          el("div", {}, [el("span", { "class": "sxfc-h", text: "Presets:" }), el("div", { "class": "sxfc-row" }, [
              (function () { var b2 = el("button", { type: "button", "class": "btn sm", text: "None" }); b2.addEventListener("click", function () { setAll([]); }); return b2; })(),
              (function () { var b2 = el("button", { type: "button", "class": "btn sm", text: "Outline" }); b2.addEventListener("click", function () { setAll(["t", "r", "b", "l"]); }); return b2; })(),
              (function () { var b2 = el("button", { type: "button", "class": "btn sm", text: "Bottom only" }); b2.addEventListener("click", function () { setAll(["b"]); }); return b2; })()]),
            el("span", { "class": "sxfc-h", text: "Border (click a side - pick the line style first):" }),
            el("div", { "class": "sxfc-bgrid" }, [el("span"), side("t", "Top"), el("span"), side("l", "Left"), box, side("r", "Right"), el("span"), side("b", "Bottom"), el("span")])])]),
          el("p", { "class": "muted tiny", text: "Each selected cell gets these borders (a column / row selection: every cell in it)." })];
      }
      function fillTab() {
        function sw(c) { var b2 = el("button", { type: "button", title: c, "aria-label": c, "class": D.bg === c ? "on" : "", style: { background: c } }); b2.addEventListener("click", function () { D.bg = c; draw(); }); return b2; }
        var rows = themeRows(), pk = el("input", { type: "color", value: D.bg || "#FFFF00", "aria-label": "More colours" });
        pk.addEventListener("change", function () { D.bg = pk.value.toUpperCase(); draw(); });
        var none = el("button", { type: "button", "class": "btn sm", text: "No colour" }); none.addEventListener("click", function () { D.bg = null; draw(); });
        return [el("div", { "class": "sxfc-fill" }, [el("div", {}, [el("span", { "class": "sxfc-h", text: "Background colour:" }), none,
            el("div", { "class": "grid" }, rows[0].map(sw)), el("div", { "class": "grid th" }, [].concat.apply([], rows.slice(1)).map(sw)),
            el("div", { "class": "grid" }, STD.map(sw)), el("div", { "class": "sxfc-row" }, [el("span", { text: "More colours…" }), pk])]),
          el("fieldset", {}, [el("legend", { text: "Sample" }), el("div", { "class": "sxfc-fs", style: { background: D.bg || "transparent" } })])])];
      }
      function draw() {
        M.clear(strip); M.clear(pane);
        tabs.forEach(function (t) { var b2 = el("button", { type: "button", role: "tab", "aria-selected": String(t[0] === on), "class": t[0] === on ? "on" : "", text: t[1] }); b2.addEventListener("click", function () { on = t[0]; draw(); }); strip.appendChild(b2); });
        (on === "num" ? numTab() : on === "al" ? alTab() : on === "font" ? fontTab() : on === "bd" ? bdTab() : fillTab()).forEach(function (x) { pane.appendChild(x); });
      }
      draw();
      var what = selText().join(" - ");
      var ok = el("button", { type: "button", "class": "btn primary", text: "OK" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var dlg = M.modal("Format Cells", [el("div", { "class": "sxfc" }, [el("div", { "class": "muted tiny", text: what }), strip, pane])], [cancel, ok], { wide: true });
      cancel.addEventListener("click", function () { dlg.close(); });
      ok.addEventListener("click", function () {
        var ch = {}; Object.keys(D).forEach(function (p) { if (p === "bd") return; if (JSON.stringify(D[p] || null) !== JSON.stringify(S0[p] || null)) ch[p] = D[p]; });
        if (ch.bx !== undefined) ch.bd = null;   // the side borders replace the bar's border preset
        var nch = null; if (m0 && JSON.stringify(N) !== JSON.stringify(N0)) { nch = {}; ["cat", "sym", "dec", "sep", "neg", "blank", "unit"].forEach(function (k) { nch[k] = N[k] === undefined ? null : N[k]; }); }
        dlg.close();
        if (!Object.keys(ch).length && !nch) return;
        setStyles(ch, nch);
      });
    }

    // ── colour palette (Excel's) ──
    function palette(anchorEl, curC, autoLabel, onPick) {
      function sw(c) { var b = el("button", { type: "button", title: c, "aria-label": c, style: { background: c } }); b.addEventListener("click", function () { M.closePop(); onPick(c); }); return b; }
      var rows = themeRows(), th = el("div", { "class": "grid" }, rows[0].map(sw)), tints = el("div", { "class": "grid th" });
      rows.slice(1).forEach(function (r) { r.forEach(function (c) { tints.appendChild(sw(c)); }); });
      var auto = el("button", { type: "button", "class": "btn sm", text: autoLabel }); auto.addEventListener("click", function () { M.closePop(); onPick(null); });
      var pk = el("input", { type: "color", value: curC || "#4472C4", "aria-label": "More colours" });
      var use = el("button", { type: "button", "class": "btn sm", text: "Use" }); use.addEventListener("click", function () { M.closePop(); onPick(pk.value.toUpperCase()); });
      M.popover(anchorEl, [el("div", { "class": "sxf-pal" }, [auto, el("span", { "class": "t", text: "Theme colours" }), th, tints,
        el("span", { "class": "t", text: "Standard colours" }), el("div", { "class": "grid" }, STD.map(sw)),
        el("div", { "class": "row" }, [el("span", { "class": "t", text: "More colours" }), pk, use])])]);
    }

    // ── right-click on the selection ──
    function selMenu(anchorEl) {
      var rc = ruleCols();
      var items = [{ label: "Format Cells…  (Ctrl+Shift+F)", fn: function () { formatCells(); } }, "-", { label: "Bold", fn: function () { setStyle("b", cur("b") ? null : 1); } },
        { label: "Italic", fn: function () { setStyle("i", cur("i") ? null : 1); } },
        { label: "Fill colour…", fn: function () { palette(anchorEl, cur("bg"), "No fill", function (c) { setStyle("bg", c); }); } },
        { label: "Font colour…", fn: function () { palette(anchorEl, cur("fc"), "Automatic", function (c) { setStyle("fc", c); }); } }];
      if (rc.length) items.push("-", { label: "Conditional formatting…", fn: function () { condMenu(anchorEl); } }, { label: "Manage rules…", fn: manageRules });
      items.push("-", { label: "Copy  (Ctrl+C)", fn: copySel }, { label: "Paste  (Ctrl+V)", fn: function () { pasteClip("all"); } }, { label: "Paste Special…  (Ctrl+Alt+V)", fn: pasteSpecial },
        "-", { label: "Copy format (painter)", fn: function () { startPaint(false); } }, { label: "Clear formats", fn: clearSelection });
      M.menu(anchorEl, items);
    }
    // right-click a heading (admin): format mode on, that column selected, the menu
    function headMenu(m, e) {
      if (!o.admin) return false;
      e.preventDefault();
      if (!mode) setMode(true);
      if (!(sel.all || sel.cols.indexOf(m.k) >= 0)) { clearSel(); sel.cols = [m.k]; anchor = { col: m.k }; selected(); }
      var a = o.headEl(m.k) || btn;
      var items = [{ label: "Format Cells…  (Ctrl+Shift+F)", fn: function () { formatCells(); } }, "-", { label: "Bold", fn: function () { setStyle("b", cur("b") ? null : 1); } },
        { label: "Fill colour…", fn: function () { palette(o.headEl(m.k) || btn, cur("bg"), "No fill", function (c) { setStyle("bg", c); }); } },
        { label: "Font colour…", fn: function () { palette(o.headEl(m.k) || btn, cur("fc"), "Automatic", function (c) { setStyle("fc", c); }); } },
        { label: "Heading fill colour…", fn: function () { palette(o.headEl(m.k) || btn, (F(m.k).head || {}).bg, "No fill", function (c) { var keep = target; target = "head"; setStyle("bg", c); target = keep; drawBar(); }); } }];
      if (isNum(m)) items.push({ label: "More decimals", fn: function () { change(function () { eachCol(function (f, c) { f.num = f.num || {}; f.num.dec = Math.min(6, decOf(c) + 1); }, true); }); } },
        { label: "Fewer decimals", fn: function () { change(function () { eachCol(function (f, c) { f.num = f.num || {}; f.num.dec = Math.max(0, decOf(c) - 1); }, true); }); } });
      if (o.outline) items.push("-", o.outline.has(m.k)
        ? { label: "Ungroup column(s)", fn: function () { o.outline.set(ruleCols().map(function (c) { return c.k; }), false); drawBar(); } }
        : { label: "Group column(s) - fold under [−]/[+]", fn: function () { o.outline.set(ruleCols().map(function (c) { return c.k; }), true); drawBar(); } });
      items.push("-", { label: "Conditional formatting…", fn: function () { condMenu(o.headEl(m.k) || btn); } }, { label: "Manage rules…", fn: manageRules },
        "-", { label: "Copy  (Ctrl+C)", fn: copySel }, { label: "Paste  (Ctrl+V)", fn: function () { pasteClip("all"); } }, { label: "Paste Special…  (Ctrl+Alt+V)", fn: pasteSpecial },
        "-", { label: "Copy format (painter)", fn: function () { startPaint(false); } }, { label: "Clear formats", fn: clearSelection });
      M.menu(a, items);
      return true;
    }

    // ── conditional formatting menu (on the selection's columns) ──
    function condMenu(anchorEl) {
      var cs = ruleCols(), txt = cs.length && cs.every(function (m) { return m.f === "t"; });
      var box = el("div", { "class": "sxf-cm", role: "menu" });
      function item(label, fn) { var b = el("button", { type: "button", "class": "i", role: "menuitem", text: label }); b.addEventListener("click", function () { M.closePop(); fn(); }); box.appendChild(b); }
      function h(t) { box.appendChild(el("div", { "class": "h", text: t })); }
      if (cellList().length || sel.rows.length) box.appendChild(el("div", { "class": "note", text: "Rules work on whole columns: " + cs.map(function (m) { return m.l; }).slice(0, 4).join(", ") + (cs.length > 4 ? "…" : "") }));
      h("Highlight cells rules");
      if (txt) {
        ["contains", "ncontains", "is", "starts", "ends"].forEach(function (op) { item("Text that " + TXT_WORD[op] + "…", function () { ruleDialog({ t: "text", op: op }); }); });
        item("Blank cells", function () { ruleDialog({ t: "text", op: "blank" }); });
      } else {
        item("Greater than…", function () { ruleDialog({ t: "cell", op: "gt" }); });
        item("Less than…", function () { ruleDialog({ t: "cell", op: "lt" }); });
        item("Between…", function () { ruleDialog({ t: "cell", op: "between" }); });
        item("Equal to…", function () { ruleDialog({ t: "cell", op: "eq" }); });
        item("Compare with another column…", function () { ruleDialog({ t: "cmp", op: "lt" }); });
        item("Blank cells", function () { ruleDialog({ t: "cell", op: "blank" }); });
        h("Top / bottom rules");
        item("Top 10 items…", function () { ruleDialog({ t: "top", n: 10 }); });
        item("Top 10 %…", function () { ruleDialog({ t: "top", n: 10, pct: true }); });
        item("Bottom 10 items…", function () { ruleDialog({ t: "bottom", n: 10 }); });
        item("Bottom 10 %…", function () { ruleDialog({ t: "bottom", n: 10, pct: true }); });
        item("Above average…", function () { ruleDialog({ t: "avg", above: true }); });
        item("Below average…", function () { ruleDialog({ t: "avg", above: false }); });
        h("Data bars");
        box.appendChild(el("div", { "class": "sw" }, BARS.map(function (b) {
          var x = el("button", { type: "button", title: b[0] + " data bar", "aria-label": b[0] + " data bar", style: { background: "linear-gradient(90deg," + b[1] + "," + mix(b[1], "#FFFFFF", 0.75) + " 70%,#fff 70%)" } });
          x.addEventListener("click", function () { M.closePop(); addRule({ t: "bar", c: b[1] }); }); return x; })));
        h("Colour scales");
        box.appendChild(el("div", { "class": "sw" }, SCALES.map(function (s) {
          var x = el("button", { type: "button", title: s.label, "aria-label": s.label + " colour scale", style: { background: "linear-gradient(90deg," + s.c.join(",") + ")" } });
          x.addEventListener("click", function () { M.closePop(); addRule({ t: "scale", c: s.c.slice() }); }); return x; })));
        h("Icon sets");
        box.appendChild(el("div", { "class": "sw ic" }, Object.keys(ICONS).map(function (k) {
          var x = el("button", { type: "button", title: ICONS[k].label, "aria-label": ICONS[k].label }, ICONS[k].g.map(function (g) { return el("span", { style: { color: g[1] }, text: g[0] }); }));
          x.addEventListener("click", function () { M.closePop(); addRule({ t: "icons", set: k, rev: false }); }); return x; })));
      }
      box.appendChild(el("hr"));
      item("Manage rules…", manageRules);
      item("Clear rules from these columns", function () { change(function () { cs.forEach(function (m) { if (FMT[m.k]) delete FMT[m.k].rules; }); }); });
      M.popover(anchorEl, [box]);
    }
    // a bar / scale / icon set replaces the column's own of the same kind, like picking again in Excel
    function addRule(r) {
      change(function () { eachCol(function (f) { f.rules = (f.rules || []).filter(function (x) { return x.t !== r.t; }); f.rules.push(clone(r)); }, true); });
    }

    // ── one rule: Excel's "Greater than…" etc. dialog, also Manage rules' Edit / New ──
    function describe(r, m) {
      var u = m && m.f === "v" ? (r.u === "C" ? " Cr" : r.u === "L" ? " L" : r.u === "1" ? " ₹" : "") : m && m.f === "p" ? "%" : "";
      function val(x) { if (!m || m.f !== "v") return String(+Number(x).toFixed(4)); var d = r.u === "C" ? 1e7 : r.u === "L" ? 1e5 : 1; return String(+(Number(x) / d).toFixed(4)); }
      switch (r.t) {
        case "cell": return r.op === "blank" ? "Cell is blank" : r.op === "notblank" ? "Cell is not blank" : "Cell value " + OPS[r.op] + " " + val(r.v1) + (r.op === "between" || r.op === "nbetween" ? " and " + val(r.v2) : "") + u;
        case "cmp": var c = colOf(r.col); return "Cell value " + OPS[r.op] + " column “" + (c ? c.l : r.col) + "”";
        case "text": return "Text " + TXT_WORD[r.op] + (r.op === "blank" || r.op === "notblank" ? "" : " “" + r.v1 + "”");
        case "top": case "bottom": return (r.t === "top" ? "Top " : "Bottom ") + r.n + (r.pct ? " %" : " items");
        case "avg": return (r.above ? "Above" : "Below") + " average";
        case "scale": var s = SCALES.filter(function (x) { return x.c.join() === r.c.join(); })[0]; return "Colour scale" + (s ? " (" + s.label.toLowerCase() + ")" : "");
        case "bar": var b = BARS.filter(function (x) { return x[1] === r.c; })[0]; return "Data bar" + (b ? " (" + b[0].toLowerCase() + ")" : "");
        case "icons": return "Icon set (" + ICONS[r.set].label + (r.rev ? ", reversed" : "") + ")";
      }
      return r.t;
    }
    function preview(r) {
      var p = el("span", { "class": "sxf-prev", text: "AaBbCcYyZz" });
      if (r.t === "scale") { p.textContent = ""; p.style.background = "linear-gradient(90deg," + r.c.join(",") + ")"; }
      else if (r.t === "bar") { p.textContent = ""; p.style.background = "linear-gradient(90deg," + r.c + "," + mix(r.c, "#FFFFFF", 0.75) + " 70%,#fff 70%)"; }
      else if (r.t === "icons") { p.textContent = ""; ICONS[r.set].g.forEach(function (g) { p.appendChild(el("span", { style: { color: g[1], margin: "0 3px" }, text: g[0] })); }); }
      else applyStyle(p, r.s || {}, false);
      return p;
    }
    function ruleDialog(r0, onDone, forCol) {
      var r = clone(r0), m = forCol || ruleCols().filter(function (c) { return r.t === "text" ? c.f === "t" : isNum(c); })[0];
      if (!m) { M.toast(r.t === "text" ? "Select a store / product column." : "Select a value column.", "bad"); return; }
      var d = m.f === "v" ? div(m) : 1, uLab = m.f === "v" ? (d === 1e7 ? "Cr" : d === 1e5 ? "Lakh" : "₹") : m.f === "p" ? "%" : "";
      var body = el("div", { "class": "sxf-dlg" }), row = el("div", { "class": "row" });
      var opSel = null, a = null, b = null, colSel = null, nIn = null, pctSel = null, tIn = null, aboveSel = null, iconRev = null;
      function num(v) { return el("input", { type: "number", step: "any", value: v === undefined || v === null ? "" : String(+(Number(v) / d).toFixed(6)) }); }
      if (r.t === "cell") {
        opSel = el("select", {}, Object.keys(OP_WORD).concat(["blank", "notblank"]).map(function (k) { return el("option", { value: k, text: OP_WORD[k] || (k === "blank" ? "blank" : "not blank"), selected: k === r.op ? "selected" : null }); }));
        a = num(r.v1); b = num(r.v2);
        var andW = el("span", { text: "and" });
        row.appendChild(el("span", { text: "Format cells whose value is" })); row.appendChild(opSel); row.appendChild(a); row.appendChild(andW); row.appendChild(b);
        if (uLab) row.appendChild(el("span", { "class": "muted", text: "(" + uLab + ")" }));
        var shape = function () { var o2 = opSel.value; a.style.display = o2 === "blank" || o2 === "notblank" ? "none" : ""; var two = o2 === "between" || o2 === "nbetween"; b.style.display = two ? "" : "none"; andW.style.display = two ? "" : "none"; };
        opSel.addEventListener("change", shape); shape();
      } else if (r.t === "cmp") {
        opSel = el("select", {}, ["gt", "gte", "lt", "lte", "eq", "ne"].map(function (k) { return el("option", { value: k, text: OP_WORD[k], selected: k === r.op ? "selected" : null }); }));
        var others = o.list().filter(function (c) { return isNum(c) && c.k !== m.k; });
        colSel = el("select", {}, others.map(function (c) { return el("option", { value: c.k, text: c.l, selected: c.k === r.col ? "selected" : null }); }));
        row.appendChild(el("span", { text: "Format cells whose value is" })); row.appendChild(opSel); row.appendChild(el("span", { text: "the same row's" })); row.appendChild(colSel);
        body.appendChild(el("p", { "class": "muted small", style: { margin: 0 }, text: "Compares the actual values (₹ with ₹, whatever unit each column shows). Example: CURRENT GND less than ST-MDL → short." }));
      } else if (r.t === "text") {
        opSel = el("select", {}, Object.keys(TXT_WORD).map(function (k) { return el("option", { value: k, text: TXT_WORD[k], selected: k === r.op ? "selected" : null }); }));
        tIn = el("input", { type: "text", value: r.v1 || "", placeholder: "text" });
        row.appendChild(el("span", { text: "Format cells whose text" })); row.appendChild(opSel); row.appendChild(tIn);
        var tshape = function () { tIn.style.display = opSel.value === "blank" || opSel.value === "notblank" ? "none" : ""; }; opSel.addEventListener("change", tshape); tshape();
      } else if (r.t === "top" || r.t === "bottom") {
        opSel = el("select", {}, [["top", "Top"], ["bottom", "Bottom"]].map(function (x) { return el("option", { value: x[0], text: x[1], selected: x[0] === r.t ? "selected" : null }); }));
        nIn = el("input", { type: "number", min: "1", step: "1", value: String(r.n || 10) });
        pctSel = el("select", {}, [["", "items"], ["1", "%"]].map(function (x) { return el("option", { value: x[0], text: x[1], selected: !!x[0] === !!r.pct ? "selected" : null }); }));
        row.appendChild(el("span", { text: "Format cells that rank in the" })); row.appendChild(opSel); row.appendChild(nIn); row.appendChild(pctSel);
        body.appendChild(el("p", { "class": "muted small", style: { margin: 0 }, text: "Ranked among the rows on screen (the Detail page, or each tree level)." }));
      } else if (r.t === "avg") {
        aboveSel = el("select", {}, [["1", "above"], ["", "below"]].map(function (x) { return el("option", { value: x[0], text: x[1], selected: !!x[0] === !!r.above ? "selected" : null }); }));
        row.appendChild(el("span", { text: "Format cells that are" })); row.appendChild(aboveSel); row.appendChild(el("span", { text: "the average of the rows on screen" }));
      } else if (r.t === "scale" || r.t === "bar" || r.t === "icons") {
        var vs = el("select", {}, (r.t === "scale" ? SCALES.map(function (s) { return [s.c.join(","), s.label]; }) : r.t === "bar" ? BARS.map(function (x) { return [x[1], x[0]]; })
          : Object.keys(ICONS).map(function (k) { return [k, ICONS[k].label]; })).map(function (x) {
          return el("option", { value: x[0], text: x[1], selected: (r.t === "scale" ? r.c.join(",") : r.t === "bar" ? r.c : r.set) === x[0] ? "selected" : null }); }));
        vs.addEventListener("change", function () { if (r.t === "scale") r.c = vs.value.split(","); else if (r.t === "bar") r.c = vs.value; else r.set = vs.value; });
        row.appendChild(el("span", { text: r.t === "scale" ? "Colour scale" : r.t === "bar" ? "Data bar colour" : "Icon set" })); row.appendChild(vs);
        if (r.t === "icons") { iconRev = el("input", { type: "checkbox", checked: r.rev ? "checked" : null }); row.appendChild(el("label", {}, [iconRev, " reverse (red = high)"])); }
      }
      body.appendChild(row);
      var styleSel = null, cust = null, pv = null, s = clone(r.s || PRESETS[0].s);
      if (/^(cell|cmp|text|top|bottom|avg)$/.test(r.t)) {
        var preset = PRESETS.filter(function (p) { return p.s && JSON.stringify(p.s) === JSON.stringify(r.s); })[0];
        styleSel = el("select", {}, PRESETS.map(function (p) { return el("option", { value: p.id, text: p.label, selected: (preset ? preset.id : (r.s ? "cu" : "lr")) === p.id ? "selected" : null }); }));
        pv = el("span"); cust = el("div", { "class": "cust" });
        var drawCust = function () {
          M.clear(cust); M.clear(pv).appendChild(preview({ t: "cell", s: s }));
          var bb = el("button", { type: "button", "class": "sxf-b", "aria-pressed": String(!!s.b) }, [el("b", { text: "B" })]); bb.addEventListener("click", function () { if (s.b) delete s.b; else s.b = 1; drawCust(); });
          var ii = el("button", { type: "button", "class": "sxf-b", "aria-pressed": String(!!s.i) }, [el("i", { text: "I" })]); ii.addEventListener("click", function () { if (s.i) delete s.i; else s.i = 1; drawCust(); });
          var fcB = el("button", { type: "button", "class": "sxf-b col", title: "Font colour" }, [el("span", { style: { fontWeight: "700" }, text: "A" }), el("span", { "class": "sw", style: { background: s.fc || "transparent" } })]);
          fcB.addEventListener("click", function () { palette(fcB, s.fc, "Automatic", function (c) { if (c) s.fc = c; else delete s.fc; drawCust(); }); });
          var bgB = el("button", { type: "button", "class": "sxf-b col", title: "Fill" }, [el("span", { text: "Fill" }), el("span", { "class": "sw", style: { background: s.bg || "transparent" } })]);
          bgB.addEventListener("click", function () { palette(bgB, s.bg, "No fill", function (c) { if (c) s.bg = c; else delete s.bg; drawCust(); }); });
          cust.appendChild(el("span", { "class": "muted small", text: "Custom:" })); [bb, ii, fcB, bgB].forEach(function (x) { cust.appendChild(x); });
          cust.style.display = styleSel.value === "cu" ? "" : "none";
        };
        styleSel.addEventListener("change", function () { var p = PRESETS.filter(function (x) { return x.id === styleSel.value; })[0]; if (p && p.s) s = clone(p.s); drawCust(); });
        drawCust();
        body.appendChild(el("div", { "class": "row" }, [el("span", { text: "with" }), styleSel, pv]));
        body.appendChild(cust);
      }
      var stop = el("input", { type: "checkbox", checked: r.stop ? "checked" : null });
      if (!/^(scale|bar|icons)$/.test(r.t)) body.appendChild(el("label", { "class": "muted small" }, [stop, " Stop if true (rules below it are not checked for a cell this one formats)"]));
      var targets = ruleCols().filter(function (c) { return r.t === "text" ? c.f === "t" : isNum(c); });
      if (!onDone && targets.length > 1) body.appendChild(el("p", { "class": "muted tiny", style: { margin: 0 }, text: "Added to each of " + targets.length + " columns: " + targets.map(function (c) { return c.l; }).join(", ") }));
      var ok = el("button", { type: "button", "class": "btn primary", text: "OK" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var title = r.t === "cell" ? (OP_WORD[r.op] ? OP_WORD[r.op].charAt(0).toUpperCase() + OP_WORD[r.op].slice(1) : "Blank cells") : r.t === "cmp" ? "Compare with another column"
        : r.t === "text" ? "Text that " + TXT_WORD[r.op] : r.t === "avg" ? (r.above ? "Above" : "Below") + " average" : r.t === "top" || r.t === "bottom" ? (r.t === "top" ? "Top" : "Bottom") + " rules" : describe(r, m);
      var dlg = M.modal(title + " · " + m.l, [body], [cancel, ok]);
      cancel.addEventListener("click", function () { dlg.close(); });
      ok.addEventListener("click", function () {
        var out = { t: r.t };
        if (r.t === "cell") {
          out.op = opSel.value;
          if (out.op !== "blank" && out.op !== "notblank") {
            if (a.value === "" || ((out.op === "between" || out.op === "nbetween") && b.value === "")) { M.toast("Type a value.", "bad"); return; }
            out.v1v = Number(a.value); if (out.op === "between" || out.op === "nbetween") out.v2v = Number(b.value);
          }
        } else if (r.t === "cmp") { if (!colSel.value) { M.toast("Pick a column to compare with.", "bad"); return; } out.op = opSel.value; out.col = colSel.value; }
        else if (r.t === "text") { out.op = opSel.value; out.v1 = tIn.value.trim(); if (!out.v1 && out.op !== "blank" && out.op !== "notblank") { M.toast("Type the text.", "bad"); return; } }
        else if (r.t === "top" || r.t === "bottom") { out.t = opSel.value; out.n = Math.max(1, Math.round(Number(nIn.value) || 10)); out.pct = !!pctSel.value; }
        else if (r.t === "avg") out.above = !!aboveSel.value;
        else if (r.t === "scale") out.c = r.c; else if (r.t === "bar") out.c = r.c; else if (r.t === "icons") { out.set = r.set; out.rev = !!(iconRev && iconRev.checked); }
        if (styleSel) { if (!Object.keys(s).length) { M.toast("Pick a format.", "bad"); return; } out.s = clone(s); }
        if (stop.checked && styleSel) out.stop = true;
        function forCol(c) {
          var x = clone(out);
          if (x.v1v !== undefined) { var dd = c.f === "v" ? div(c) : 1; x.v1 = x.v1v * dd; if (x.v2v !== undefined) x.v2 = x.v2v * dd; if (c.f === "v") x.u = unit(c); }
          delete x.v1v; delete x.v2v; return x;
        }
        dlg.close();
        if (onDone) { onDone(forCol(m)); return; }
        change(function () { targets.forEach(function (c) {
          if (out.t === "cmp" && out.col === c.k) return;
          FMT[c.k] = FMT[c.k] || {}; FMT[c.k].rules = FMT[c.k].rules || []; FMT[c.k].rules.push(forCol(c));
        }); });
      });
    }

    // ── Manage rules: every rule of a column, in priority order ──
    function manageRules() {
      var withRules = Object.keys(FMT).filter(function (k) { return k.charAt(0) !== "@" && (FMT[k].rules || []).length && colOf(k); });
      var mine = ruleCols().map(function (m) { return m.k; });
      var choices = mine.concat(withRules.filter(function (k) { return mine.indexOf(k) < 0; })).filter(function (k) { return colOf(k); });
      if (!choices.length) { M.toast("No rules yet - select a column and add one from Rules.", "bad"); return; }
      var work = clone(FMT), curK = choices[0];
      var pickSel = el("select", { "aria-label": "Column" }, choices.map(function (k) { return el("option", { value: k, text: colOf(k).l + ((work[k] && work[k].rules || []).length ? " (" + work[k].rules.length + ")" : ""), selected: k === curK ? "selected" : null }); }));
      var list = el("div", { "class": "sxf-rl" });
      pickSel.addEventListener("change", function () { curK = pickSel.value; draw(); });
      function rulesOf() { work[curK] = work[curK] || {}; work[curK].rules = work[curK].rules || []; return work[curK].rules; }
      function draw() {
        M.clear(list);
        var rs = rulesOf(), m = colOf(curK);
        if (!rs.length) list.appendChild(el("div", { "class": "muted small", text: "No rules on this column - add one with New rule." }));
        rs.forEach(function (r, i) {
          var up = el("button", { type: "button", "class": "sxf-b", title: "Higher priority", "aria-label": "Move up", disabled: i ? null : "disabled", text: "▲" });
          up.addEventListener("click", function () { rs.splice(i - 1, 0, rs.splice(i, 1)[0]); draw(); });
          var dn = el("button", { type: "button", "class": "sxf-b", title: "Lower priority", "aria-label": "Move down", disabled: i < rs.length - 1 ? null : "disabled", text: "▼" });
          dn.addEventListener("click", function () { rs.splice(i + 1, 0, rs.splice(i, 1)[0]); draw(); });
          var ed = el("button", { type: "button", "class": "sxf-b", title: "Edit rule", "aria-label": "Edit rule" }, [M.icon("edit", 13)]);
          ed.addEventListener("click", function () { ruleDialog(r, function (nr) { rs[i] = nr; draw(); }, m); });
          var del = el("button", { type: "button", "class": "sxf-b", title: "Delete rule", "aria-label": "Delete rule" }, [M.icon("trash", 13)]);
          del.addEventListener("click", function () { rs.splice(i, 1); draw(); });
          var stopCb = /^(scale|bar|icons)$/.test(r.t) ? null : el("input", { type: "checkbox", checked: r.stop ? "checked" : null, title: "Stop if true" });
          if (stopCb) stopCb.addEventListener("change", function () { if (stopCb.checked) r.stop = true; else delete r.stop; });
          list.appendChild(el("div", { "class": "rr" }, [preview(r), el("div", { "class": "d" }, [el("div", { text: describe(r, m) }), el("div", { "class": "c", text: "Priority " + (i + 1) + (r.stop ? " · stop if true" : "") })]),
            el("div", { "class": "a" }, [stopCb ? el("label", { "class": "muted tiny", title: "Stop if true" }, [stopCb, "Stop"]) : null, up, dn, ed, del])]));
        });
      }
      var add = el("button", { type: "button", "class": "btn sm" }, [M.icon("plus", 13), "New rule"]);
      add.addEventListener("click", function () {
        var m = colOf(curK);
        var kinds = m.f === "t" ? [["Text contains…", { t: "text", op: "contains" }], ["Blank cells", { t: "text", op: "blank" }]]
          : [["Cell value…", { t: "cell", op: "gt" }], ["Compare with another column…", { t: "cmp", op: "lt" }], ["Top / bottom…", { t: "top", n: 10 }], ["Above / below average…", { t: "avg", above: true }],
             ["Colour scale…", { t: "scale", c: SCALES[0].c.slice() }], ["Data bar…", { t: "bar", c: BARS[0][1] }], ["Icon set…", { t: "icons", set: "arrows", rev: false }]];
        M.menu(add, kinds.map(function (x) { return { label: x[0], fn: function () { ruleDialog(x[1], function (nr) { rulesOf().push(nr); draw(); }, m); } }; }));
      });
      draw();
      var save = el("button", { type: "button", "class": "btn primary", text: "Apply for everyone" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var dlg = M.modal("Conditional formatting rules", [el("div", { "class": "sxf-dlg" }, [
        el("div", { "class": "row" }, [el("span", { text: "Show the rules of" }), pickSel, add]),
        el("p", { "class": "muted tiny", style: { margin: 0 }, text: "Rules apply top to bottom; where two set the same thing (fill, font colour…) the higher one wins. Stop if true: rules below are skipped for cells this rule formats." }),
        list])], [cancel, save], { wide: true });
      cancel.addEventListener("click", function () { dlg.close(); });
      save.addEventListener("click", function () { dlg.close(); change(function () { Object.keys(work).forEach(function (k) { if (k.charAt(0) !== "@") FMT[k] = work[k]; }); }); });
    }

    // keyboard, while in format mode
    function onKey(e) {
      if (!mode || document.querySelector(".modal-bg")) return;
      var t = e.target, typing = t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA");
      if (e.key === "Escape") {
        if (document.querySelector(".pop")) return;
        if (painter) { painter = null; if (o.card) o.card.classList.remove("sxf-paint"); drawBar(); }
        else if (!empty()) { clearSel(); anchor = null; paint(); drawBar(); }
        else setMode(false);
        return;
      }
      if (!typing && o.outline && e.shiftKey && e.altKey && (e.key === "ArrowRight" || e.key === "ArrowLeft") && !empty()) {
        e.preventDefault(); o.outline.set(ruleCols().map(function (c) { return c.k; }), e.key === "ArrowRight"); drawBar(); return;
      }
      if (typing || !(e.ctrlKey || e.metaKey)) return;
      var k = e.key.toLowerCase();
      // Ctrl+1 (Excel) - Chrome / Edge keep Ctrl+1..8 for their tabs, so Ctrl+Shift+F (Excel's other Format Cells key) too
      if (k === "1" || (e.shiftKey && k === "f")) { e.preventDefault(); if (empty()) M.toast("Select cells, rows or a column first, then Ctrl+Shift+F.", "bad"); else formatCells(); return; }
      if (k === "c" && !e.shiftKey && !e.altKey && !empty()) { e.preventDefault(); copySel(); return; }
      if (k === "v" && e.altKey) { e.preventDefault(); pasteSpecial(); return; }
      if (k === "v" && !e.shiftKey && clip) { e.preventDefault(); pasteClip("all"); return; }
      if (k === "z") { e.preventDefault(); doUndo(); } else if (k === "y") { e.preventDefault(); doRedo(); }
      else if (!empty() && (k === "b" || k === "i" || k === "u")) { e.preventDefault(); setStyle(k, cur(k) ? null : 1); }
      else if (k === "a" && !typing) { e.preventDefault(); clearSel(); sel.all = true; paint(); drawBar(); }
    }
    document.addEventListener("keydown", onKey);

    drawBar();
    return {
      button: o.admin ? btn : null, bar: bar, text: text, fmt: fmt, unit: unit, div: div, unitTag: unitTag,
      stats: stats, cell: cell, textCell: textCell, head: head, rowHead: rowHead, pick: pick, headMenu: headMenu,
      mode: function () { return mode; }, gutter: function () { return mode ? 40 : 0; },
      afterDraw: function () { attach(o.wrap); paint(); }, formats: function () { return FMT; },
      destroy: function () { document.removeEventListener("keydown", onKey); document.removeEventListener("mouseup", onUp); clearTimeout(saveT); }
    };
  }

  window.SXF = { create: create };
})();
