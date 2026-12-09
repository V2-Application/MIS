// [MERGED FROM V2PULSE - pulse/mis_ui/pages/stmj-explorer.js @78d1658 into the MIS app's V2Pulse module. Changes: static paths
// /mis/static/ -> /v2pulse-mis/static/; two full-page jumps (Allocation ARS session) -> M.go. API calls are routed by ../v2p-shim.js.]
// ST-MJ Explorer (V2Pulse addition): the DFS saved MIS report ST-MJ (store x maj-cat, "MRST") as a drill-down tree.
// Reads V2RETAIL.PULSE.STMJ_EXP - DFS's published view SILVER.VW_MIS_ST_MJ re-dated to the newest loaded day and
// built once a day by the worker job stmj_explorer_build (pulse/modules/mis_stmj_explorer.py). API:
// /api/v1/mis/stmj-explorer/{meta, nodes, values, search, rebuild, config, export}.
//
// The same page serves the Vertical Explorer and the ALL-GRID Explorer (pulse/modules/mis_inv_vert_explorer.py, one
// server engine for all three: mis_explorer_engine.py) - see PAGES at the bottom for what differs per explorer. The
// ALL-GRID one has a PICK (meta.pick): one grid attribute in force at a time, sent with every request's filters.
//
// Same interaction as the Variant Explorer (pages/var-explorer.js): draggable drill path, presets, slicers, jump-to,
// drill into / up, Excel outline. The COLUMNS are not the viewer's choice: a MIS admin picks them for everyone out of
// every column of the report (each sale window, sale plan, the 30 stock tags, Plan Store Live and Disp vs Sale per
// month) with "Set columns for everyone"; the server reads only those.
(function () {
  "use strict";
  var M = window.MIS, el = M.el;
  // 04-Dec-2026 (Pinku: "T&A all changes to appear me but not other"): T&A PREVIEW gate - new T&A behaviour (gap grid QTY
  // (000) / totals, #4 REVISED revision-count buckets) only for viewers whose MIS name matches TNA_PV_RE; everyone else keeps
  // the live behaviour. Go-live for everyone = TNA_PV_ALL true. MIS.me is loaded before any page renders (core.js boot).
  var TNA_PV_ALL = true, TNA_PV_RE = /pinku/i;   // 04-Dec-2026 Pinku: "visible every user" -> everyone
  function tnaPv() { return TNA_PV_ALL || TNA_PV_RE.test(String((M.me && M.me.name) || "")); }

  function css() {
    if (!document.getElementById("sx-ro-css")) document.head.appendChild(el("style", { id: "sx-ro-css", text: ".sx-robar{display:flex;gap:6px;align-items:center;padding:5px 10px;font-size:12px;background:#fff7e0;border-bottom:1px solid var(--line)}" +
      "@media (prefers-color-scheme: dark){:root:not([data-theme=light]) .sx-robar{background:#3a3020}}:root[data-theme=dark] .sx-robar{background:#3a3020}" +
      "html.sx-ro-embed header.mast,html.sx-ro-embed .sx-robar{display:none!important}html.sx-ro-embed .content{padding-top:4px!important}.sx-ro .sx-tb>:not([data-ro-ok]):not(.sp):not(.lbl){display:none!important}.sx-ro .sx-prstrip{display:none!important}.sx-ro thead .ic>*:not([data-ro-ok]){display:none!important}" +
      // 19-Nov-2026 (user: "hover on column filter showing where; sorting not working; the preset's drill path not showing"):
      // view only - the column filter sits IN its heading (Excel style), not in the hover pop-up over the TOTAL row; the drill
      // path shows read-only (its ▶ Rows by and double-click drill-down work - only for this viewer)
      ".sx-ro .sx-wrap:not(.sx-noic) table.sx th.c .ic{position:static!important;display:flex!important;justify-content:flex-end;background:none;border:0;box-shadow:none;padding:0;margin-top:2px!important}" +
      ".sx-ro .sx-pathrow .sx-chip{cursor:default}.sx-ro .sx-svb{display:none!important}.sx-ro .sx-frow button,.sx-ro .sx-frow input,.sx-ro .sx-frow select{opacity:1;cursor:pointer}" }));
    if (document.getElementById("sx-css")) return;
    document.head.appendChild(el("style", { id: "sx-css", text: [
      ".sx-bar{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:flex-end;padding:12px 16px;border-bottom:1px solid var(--line-2)}",
      ".sx-path{display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-height:32px}",
      ".sx-chip{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);background:var(--surface-2);border-radius:999px;padding:3px 6px 3px 10px;font-size:12.5px;cursor:grab;user-select:none}",
      ".sx-chip.drag{opacity:.4}.sx-chip.over{border-color:var(--brand-2);box-shadow:0 0 0 2px var(--brand-soft)}",
      ".sx-chip b{font-weight:600}.sx-chip .n{color:var(--muted);font-size:11px;margin-right:2px}",
      ".sx-chip button{border:0;background:none;color:var(--muted);cursor:pointer;padding:0 2px;line-height:1}",
      ".sx-arrow{color:var(--muted);font-size:12px}",
      ".sx-sl{display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
      ".sx-crumb{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--line-2);font-size:13px}",
      ".sx-crumb a{cursor:pointer}.sx-crumb .sep{color:var(--muted)}",
      ".sx-wrap{overflow:auto;max-height:calc(100vh - 330px);min-height:320px}",
      "table.sx{border-collapse:separate;border-spacing:0;width:100%;font-size:12.5px}",
      "table.sx th{position:sticky;top:0;z-index:2;background:var(--surface-3);color:var(--fg-2);font-weight:600;text-align:right;padding:7px 10px;border-bottom:1px solid var(--line);white-space:nowrap;cursor:pointer}",
      "table.sx th.g{text-align:center;cursor:default;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--line-2);border-left:1px solid var(--line-2)}",
      "table.sx thead tr:nth-child(2) th{top:27px}",
      // only the tree column is pinned: the level header (first cell of the FIRST header row) and each row's name cell
      "table.sx thead tr:first-child th:first-child,table.sx tbody td:first-child{position:sticky;left:0;text-align:left;border-right:1px solid var(--line)}",
      "table.sx thead tr:first-child th:first-child{z-index:4;background:var(--surface-3)}",
      "table.sx tbody td:first-child{z-index:1;background:var(--surface)}",
      "table.sx td{padding:5px 10px;border-bottom:1px solid var(--line-2);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}",
      "table.sx tr.tot td{font-weight:700;background:var(--surface-2)}table.sx tr.tot td:first-child{background:var(--surface-2)}",
      "table.sx tr.sel td{background:var(--brand-soft)}table.sx tr.sel td:first-child{background:var(--brand-soft)}",
      "table.sx tr:hover td{background:var(--surface-2)}",
      "table.sx td.neg{color:var(--bad)}",
      ".sx-name{display:flex;align-items:center;gap:6px;overflow:hidden}",
      ".sx-name .t{overflow:hidden;text-overflow:ellipsis}.sx-name .s{color:var(--muted);font-size:11.5px;overflow:hidden;text-overflow:ellipsis}",
      ".sx-car{width:20px;height:20px;flex:none;border:0;background:none;color:var(--fg-2);cursor:pointer;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;transition:transform .12s}",
      ".sx-car:hover{background:var(--surface-3)}.sx-car.open{transform:rotate(90deg)}.sx-car.leaf{visibility:hidden}",
      ".sx-lv{font-size:10.5px;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 4px;flex:none}",
      ".sx-more td{color:var(--brand);cursor:pointer;text-align:left !important}",
      ".sx-res{max-height:340px;overflow:auto;min-width:340px}.sx-res button{display:flex;gap:8px;width:100%;text-align:left;border:0;background:none;padding:6px 8px;border-radius:6px;cursor:pointer;color:var(--fg)}",
      ".sx-res button:hover{background:var(--surface-2)}.sx-res .lv{color:var(--muted);font-size:11px;min-width:76px}",
      ".sx-foot{display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding:8px 16px;color:var(--muted);font-size:12px;border-top:1px solid var(--line-2)}",
      ".sx-cfg{max-height:62vh;overflow:auto;padding-right:6px}",
      ".sx-cb{display:grid;grid-template-columns:210px minmax(0,1fr);border:1px solid var(--line-2);border-radius:8px;height:62vh;min-height:320px}",
      ".sx-cb .nav{border-right:1px solid var(--line-2);padding:6px;overflow:auto}.sx-cb .nav .h{font-size:10.5px;letter-spacing:.06em;color:var(--muted);font-weight:600;padding:6px 8px 4px;text-transform:uppercase}",
      ".sx-cb .nav button{display:flex;align-items:center;gap:6px;width:100%;text-align:left;border:0;background:none;border-radius:6px;padding:6px 8px;font:inherit;font-size:13px;color:var(--fg);cursor:pointer}",
      ".sx-cb .nav button:hover{background:var(--surface-2)}.sx-cb .nav button.on{background:var(--brand-soft);color:var(--brand);font-weight:600}",
      ".sx-cb .nav .cnt{margin-left:auto;background:var(--brand);color:#fff;border-radius:999px;padding:0 7px;font-size:10.5px}.sx-cb .nav .cnt.z{background:none;color:var(--muted)}",
      ".sx-cb .main{display:flex;flex-direction:column;min-width:0;min-height:0}.sx-cb .bar{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--line-2)}",
      ".sx-cb .bar input{flex:1;min-width:0}.sx-cb .lk{border:0;background:none;color:var(--brand);font:inherit;font-size:12.5px;cursor:pointer;padding:0}.sx-cb .pk{font-size:12px;font-weight:600;color:var(--brand);white-space:nowrap}",
      ".sx-cb .vl{flex:1;overflow:auto;padding:4px 10px 10px}.sx-cb .sh{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line-2);background:none;font:inherit;font-size:10.5px;letter-spacing:.06em;font-weight:700;color:var(--muted);text-transform:uppercase;padding:10px 0 3px;cursor:pointer}",
      ".sx-cb .sh:hover{color:var(--brand)}.sx-cb .cbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:1px 10px;padding-top:4px}",
      ".sx-cb label{display:flex;gap:7px;align-items:center;font-size:12.5px;padding:3px 6px;border-radius:5px;cursor:pointer;overflow:hidden}.sx-cb label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".sx-cb label:hover{background:var(--surface-2)}.sx-cb label.on{background:var(--brand-soft);color:var(--brand);font-weight:600}",
      ".sx-cfg .grp{margin:12px 0 4px;display:flex;gap:8px;align-items:center}",
      ".sx-cfg .cbs{display:flex;flex-wrap:wrap;gap:6px 12px}",
      ".sx-cfg label{display:inline-flex;gap:6px;align-items:center;min-width:170px;font-size:13px}",
      // DFS-style column header: name (click = sort), then pin / move / filter (/ rename for an admin), resize grip
      "table.sx{table-layout:fixed;width:max-content;touch-action:manipulation}",
      "table.sx th.c{position:sticky;vertical-align:top;padding:6px 8px 4px;overflow:hidden}",
      "table.sx th.c .nm{display:block;overflow:hidden;text-overflow:ellipsis;cursor:pointer}",
      "table.sx th.c .ic{display:flex;gap:3px;justify-content:flex-end;margin-top:4px}",
      "table.sx th.c .ic button{width:22px;height:22px;border:1px solid var(--line);border-radius:5px;background:var(--surface);color:var(--muted);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}",
      "table.sx th.c .ic button:hover{color:var(--fg);border-color:var(--brand-2)}",
      "table.sx th.c .ic button.on{color:var(--brand);border-color:var(--brand);background:var(--brand-soft)}",
      "table.sx th.c .ic button.grip{cursor:grab}",
      "table.sx th.c.over{box-shadow:inset 3px 0 0 var(--brand)}table.sx th.c.drag{opacity:.45}",
      ".sx-calc{display:grid;gap:8px;font-size:8pt;min-width:min(560px,90vw)}.sx-calc label,.sx-calc>div:not(.sx-cops):not(.sx-cw):not(.sx-cm){display:grid;gap:3px}.sx-calc input[type=search]{width:100%;box-sizing:border-box}.sx-calc input,.sx-calc select,.sx-calc textarea{font-size:8pt}.sx-cops{display:flex;flex-wrap:wrap;gap:4px}.sx-cops .btn{min-width:34px;justify-content:center}.sx-cw{color:var(--fg-2);font-weight:700;min-height:12px}.sx-cm.ok{color:var(--ok)}.sx-cm.bad{color:var(--bad)}",
      "table.sx th.c .sx-fxl{font-size:7pt;font-weight:400;color:var(--muted);font-family:Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:text;margin-top:1px}table.sx th.c .sx-fxl:hover{color:var(--brand)}",
      "table.sx th.c.sx-fxon{overflow:visible;z-index:20}table.sx th.c input.sx-fxi{position:relative;z-index:21;min-width:260px;width:100%;box-sizing:border-box;font:7.5pt Consolas,monospace;padding:2px 4px;border:1px solid var(--brand);border-radius:3px;background:var(--surface);color:var(--fg);box-shadow:0 2px 10px rgba(0,0,0,.18)}table.sx th.c input.sx-fxi.bad{border-color:var(--bad);box-shadow:0 0 0 2px var(--bad-soft)}",
      "table.sx th.c .sx-fxs{position:absolute;z-index:22;left:4px;min-width:240px;max-height:200px;overflow:auto;background:var(--surface);border:1px solid var(--line);border-radius:6px;box-shadow:var(--shadow-2);display:none;text-align:left}table.sx th.c .sx-fxs button{display:block;width:100%;border:0;background:none;text-align:left;padding:4px 8px;font:8pt Calibri,sans-serif;cursor:pointer;color:var(--fg)}table.sx th.c .sx-fxs button:hover{background:var(--hover)}table.sx th.c .sx-fxs span{color:var(--muted)}",
      ".sx-fxbar{display:grid;gap:3px;padding:5px 8px;border-bottom:1px solid var(--line-2);background:var(--surface-2);font-size:8pt}.sx-fxbar .r1{display:flex;align-items:center;gap:6px}.sx-fxbar .fx{font:italic 700 9pt Cambria,Georgia,serif;color:var(--brand);padding:0 4px}.sx-fxbar .nm{font-weight:700;white-space:nowrap;max-width:200px;overflow:hidden;text-overflow:ellipsis}",
      ".sx-fxbar .box{position:relative;flex:1;min-width:0}.sx-fxbar input.sx-fxi{width:100%;box-sizing:border-box;height:24px;font:8pt Consolas,monospace;padding:2px 6px;border:1px solid var(--brand);border-radius:4px;background:var(--surface);color:var(--fg)}.sx-fxbar input.sx-fxi.bad{border-color:var(--bad);box-shadow:0 0 0 2px var(--bad-soft)}",
      ".sx-fxbar .sx-fxs{position:absolute;left:0;top:26px;z-index:40;min-width:320px;max-height:240px;overflow:auto;background:var(--surface);border:1px solid var(--line);border-radius:6px;box-shadow:var(--shadow-2);display:none}.sx-fxbar .sx-fxs button{display:block;width:100%;border:0;background:none;text-align:left;padding:4px 8px;font:8pt Calibri,sans-serif;cursor:pointer;color:var(--fg)}.sx-fxbar .sx-fxs button:hover,.sx-fxbar .sx-fxs button.on{background:var(--hover)}.sx-fxbar .sx-fxs span{color:var(--muted)}",
      ".sx-fxbar .r2{display:flex;gap:12px;align-items:baseline;padding-left:30px}.sx-fxm.ok{color:var(--ok)}.sx-fxm.bad{color:var(--bad);font-weight:700}.sx-fxh{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}html.mis-phone .sx-fxh{display:none}html.mis-phone .sx-fxbar .r2{padding-left:0}",
      ".sx-fxbar .sx-fxs button.fn b{color:var(--brand);font-family:Consolas,monospace}",
      ".sx-fxtb i{font:italic 700 10pt Cambria,Georgia,serif;color:var(--brand)}",
      ".card.sx-tbhid .sx-pathrow,.card.sx-tbhid .sxf-bar{display:none!important}",
      "table.sx th.c .ic button.add{font-size:15px;line-height:1;font-weight:700;color:var(--brand)}body.sx-page .pop .menu button,body.sx-page .pop .menu a{font-size:8pt;padding:5px 9px}",
      ".sx-acp{width:320px;max-width:100%;display:grid;gap:6px;font-size:8pt}.sx-acp input{font-size:8pt;padding:4px 8px}body.sx-page .sx-mv,body.sx-page .sx-mv .nm,body.sx-page .sx-mv .btn{font-size:8pt}.sx-acl{max-height:46vh;overflow:auto;display:grid;border:1px solid var(--line);border-radius:6px;padding:2px}",
      ".sx-acl .fam{position:sticky;top:0;background:var(--surface-2);font-weight:700;color:var(--muted);padding:3px 6px;font-size:7.5pt;text-transform:uppercase;letter-spacing:.04em}",
      ".sx-acl button{display:flex;gap:8px;align-items:baseline;border:0;background:none;text-align:left;padding:4px 6px;border-radius:4px;cursor:pointer;font:inherit;color:var(--fg)}.sx-acl button:hover{background:var(--hover)}.sx-acl button .muted{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      "html.mis-phone .sx-acp{width:auto}html.mis-phone .sx-acl{max-height:50vh}html.mis-phone .sx-acl button{padding:7px 6px}",
      ".sx-xlb{display:inline-flex;align-items:center;justify-content:center;cursor:pointer;line-height:0}.sx-tb .btn.sx-xlb{padding:2px 6px!important}.sx-tbshow{align-items:center;gap:8px}.sx-tbshow .sx-xlb{padding:2px 4px;border-radius:4px}.sx-tbshow .sx-xlb{color:var(--brand)}.sx-tbshow .sx-xlb:hover{background:var(--brand-soft)}",
      ".sx-mv .sx-mvs{display:flex;align-items:center;gap:6px;width:100%;margin-top:4px;padding:6px 6px;border-radius:6px;background:var(--surface-2)}.sx-mvs .cnt{font-size:10px;padding:0 6px;border-radius:9px;background:var(--brand-soft);color:var(--brand);font-weight:700}.sx-mvs .muted{margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:55%}.sx-mvb{padding:2px 0 4px}.sx-mv .svtop{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 4px}",
      ".sx-mvp .sx-mvq{position:sticky;top:-8px;z-index:2;display:block;width:100%;box-sizing:border-box;margin:0 0 6px;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface)}",
      // RESPONSIVE (12-Nov-2026): phone / tablet layout (html.mis-phone / mis-tablet from core.js); desktop unchanged
      "html.mis-phone .sx-tb,html.mis-phone .sx-frow,html.mis-phone .sx-pathrow,html.mis-phone .sx-crumb,html.mis-phone .sx-path{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}",
      "html.mis-phone .sx-tb::-webkit-scrollbar,html.mis-phone .sx-frow::-webkit-scrollbar,html.mis-phone .sx-pathrow::-webkit-scrollbar,html.mis-phone .sx-crumb::-webkit-scrollbar,html.mis-phone .sx-path::-webkit-scrollbar{display:none}",
      "html.mis-phone .sx-tb>*,html.mis-phone .sx-frow>*,html.mis-phone .sx-frow .sx-sl>*,html.mis-phone .sx-pathrow>*,html.mis-phone .sx-crumb>*,html.mis-phone .sx-path>*{flex:none}",
      "html.mis-phone .sx-tb,html.mis-phone .sx-frow,html.mis-phone .sx-pathrow{padding:4px 6px;gap:5px}html.mis-phone .sx-tb .sp{display:none}",
      "html.mis-phone .sx-frow .sx-chips{flex-wrap:nowrap}html.mis-phone .sx-path .muted.tiny{display:none}",
      "html.mis-phone body.sx-page .sx-tb,html.mis-phone body.sx-page .sx-tb .btn,html.mis-phone body.sx-page .sx-tb .seg button,html.mis-phone body.sx-page .sx-frow .sx-pill,html.mis-phone .sx-pathrow .sx-chip,html.mis-phone .sx-crumb,html.mis-phone .sx-xm button,html.mis-phone .sx-vl label{font-size:8pt}",
      "html.mis-phone .sx-tb .btn,html.mis-phone .sx-tb .btn.sm{padding:3px 8px;min-height:24px}html.mis-phone .sx-tb .seg button{padding:3px 8px}html.mis-phone .sx-pill{height:26px;padding:0 8px}",
      "html.mis-phone .sx-tb input[type=search]{width:120px;padding:3px 6px}",
      "html.mis-phone .sxf-bar,html.mis-phone .sx-fmtbtn{display:none!important}",
      "html.mis-phone table.sx td.frz~td.frz{position:static}html.mis-phone table.sx th.frz~th.frz{left:auto!important;z-index:3}",
      "html.mis-phone .sx-wrap{min-height:55vh}html.mis-phone .sx-foot{flex-wrap:wrap;row-gap:3px;padding:3px 8px}",
      "html.mis-phone table.sx th.c .ic button{width:26px;height:26px}",
      "html.mis-phone .sx-cf.sx-xl{width:auto;max-width:none}html.mis-phone .sx-xm button{padding:7px 8px}",
      "html.mis-phone .sx-vl{max-height:36vh}html.mis-phone .sx-vl label{padding:4px 0}html.mis-phone .sx-xf .btn{min-height:30px;flex:1}",
      "html.mis-tablet .sx-tb .btn,html.mis-tablet .sx-tb .btn.sm{min-height:24px}html.mis-tablet .sx-pill{height:26px}",
      // a soft fade at the right edge says the bar swipes on; tablets get the same one-line bars (no wrapped heaps)
      "html.mis-phone .sx-tb,html.mis-phone .sx-frow,html.mis-phone .sx-pathrow,html.mis-phone .sx-crumb{padding-right:30px;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 26px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 26px),transparent)}",
      "html.mis-tablet .sx-tb,html.mis-tablet .sx-frow,html.mis-tablet .sx-pathrow,html.mis-tablet .sx-crumb{padding-right:30px;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 26px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 26px),transparent)}",
      // 24-Nov-2026 (user: "in mobile view the filters section is not visible"): on a phone the toolbar was one swiping line -
      // Filters sat just past the right edge (x 426 of 400 px) behind a faint fade, with 13 more buttons after it, and the
      // Period box was 515 px wide. On a phone both now WRAP onto as many rows as they need, so every control is on screen.
      "html.mis-phone body.sx-page .sx-tb{flex-wrap:wrap;overflow-x:visible;row-gap:5px;padding-right:6px;-webkit-mask-image:none;mask-image:none}",
      "html.mis-phone body.sx-page .sx-tb input[type=search]{flex:1 1 140px;width:auto;min-width:120px}",
      "html.mis-phone body.sx-page .sx-per{flex-wrap:wrap!important;max-width:100%;row-gap:4px;min-height:0}",
      "html.mis-phone body.sx-page .sx-per input[type=month],html.mis-phone body.sx-page .sx-per input[type=date]{width:112px}html.mis-phone body.sx-page .sx-per select{max-width:100%}",
      "html.mis-tablet .sx-tb,html.mis-tablet .sx-frow,html.mis-tablet .sx-pathrow,html.mis-tablet .sx-crumb,html.mis-tablet .sx-path{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}",
      "html.mis-tablet .sx-tb::-webkit-scrollbar,html.mis-tablet .sx-frow::-webkit-scrollbar,html.mis-tablet .sx-pathrow::-webkit-scrollbar,html.mis-tablet .sx-crumb::-webkit-scrollbar,html.mis-tablet .sx-path::-webkit-scrollbar{display:none}",
      "html.mis-tablet .sx-tb>*,html.mis-tablet .sx-frow>*,html.mis-tablet .sx-frow .sx-sl>*,html.mis-tablet .sx-pathrow>*,html.mis-tablet .sx-crumb>*,html.mis-tablet .sx-path>*{flex:none}",
      "html.mis-tablet .sx-tb .sp{display:none}html.mis-tablet .sx-frow .sx-chips{flex-wrap:nowrap}",
      ".sx-cf.sx-xl{width:320px;max-width:320px;min-width:0;display:grid;gap:6px;padding:6px 8px 8px}",
      ".sx-xm{display:grid}.sx-xm hr{border:0;border-top:1px solid var(--line);margin:4px 0}",
      ".sx-xm button{display:flex;align-items:center;gap:8px;width:100%;border:0;background:none;padding:5px 6px;border-radius:4px;font:inherit;color:var(--fg);text-align:left;cursor:pointer}",
      ".sx-xm button:hover:not([disabled]){background:var(--surface-3)}.sx-xm button[disabled]{color:var(--muted);opacity:.6;cursor:default}",
      ".sx-xm button.on{font-weight:700;color:var(--brand)}.sx-xm .i{width:28px;flex:none;font-size:10px;font-weight:700;color:var(--brand);letter-spacing:-.02em}",
      ".sx-xm .ar{margin-left:auto;color:var(--muted);transition:transform .12s}.sx-xm button.open .ar{transform:rotate(90deg)}",
      ".sx-xl .sx-cond{padding:6px;border:1px solid var(--line);border-radius:6px}.sx-xf{display:flex;gap:6px;justify-content:flex-end}.sx-xf .btn{min-width:70px;justify-content:center}",
      "table.sx th.grp input.sx-rnm{width:100%;box-sizing:border-box;font:inherit;font-weight:700;text-align:center;padding:1px 3px;border:1px solid var(--brand);border-radius:3px;background:var(--surface);color:var(--fg);outline:none}table.sx th.c input.sx-rnm{width:100%;box-sizing:border-box;font:inherit;font-weight:700;padding:1px 3px;border:1px solid var(--brand);border-radius:3px;background:var(--surface);color:var(--fg);outline:none;box-shadow:0 0 0 2px var(--brand-soft)}table.sx th.c.sx-renaming .ic{display:none !important}",
      ".sx-fsort{display:flex;flex-direction:column;gap:3px;margin:6px 0 8px;padding-bottom:8px;border-bottom:1px solid var(--line)}.sx-fsort .btn{justify-content:flex-start;width:100%}.sx-fsort .btn.on{border-color:var(--brand);color:var(--brand);background:var(--brand-soft);font-weight:700}",
      "table.sx th.c.over.over-g,table.sx th.grp.over-g{box-shadow:inset 0 0 0 3px #16a34a;background:#dcfce7}",
      "table.sx th.grp[draggable=true]{cursor:grab}table.sx th.grp.drag{opacity:.45}",
      "table.sx th.c .ic button.rm{font-size:14px;line-height:1;font-weight:700}table.sx th.c .ic button.rm:hover{color:#dc2626;border-color:#dc2626}",
      ".sx-rz{position:absolute;top:0;right:0;width:7px;height:100%;cursor:col-resize;z-index:6}",
      ".sx-rz:hover,.sx-rz.on{background:var(--brand-2)}",
      "table.sx td.frz,table.sx th.frz{position:sticky;z-index:1;background:var(--surface)}",
      "table.sx thead th.frz{z-index:4;background:var(--surface-3)}",
      "table.sx tr.tot td.frz{background:var(--surface-2)}table.sx th.frz.last,table.sx td.frz.last{border-right:2px solid var(--line)}",
      "table.sx td{overflow:hidden;text-overflow:ellipsis}",
      // a column made narrow WRAPS its heading onto more lines; the rows stay on ONE line (2026-11-04, user: wrap at
      // column level only) - long text is cut with … and shows in full on hover (td.dim / .sx-name carry a title)
      "table.sx th.c{white-space:normal}table.sx th.c .nm{white-space:normal;overflow-wrap:anywhere;text-overflow:clip;overflow:visible}",
      "table.sx td.sx-clink{color:var(--brand,#1d4ed8);text-decoration:underline;cursor:pointer}table.sx td.sx-clink:hover{background:var(--brand-soft,#e8eefc)}" +
      "table.sx tr.sx-tot td{font-weight:700;background:#FFF2CC;border-bottom:1px solid #000}table.sx tr.sx-tot td.dim{color:#1F3864}" +
      "table.sx tr.sx-tot.sx-totfz td{position:sticky;z-index:4}table.sx tr.sx-tot.sx-totfz td.frz{z-index:6}" +
      "table.sx.sx-hastot thead th{z-index:7}table.sx.sx-hastot thead th.frz,table.sx.sx-hastot thead tr:first-child th:first-child,table.sx.sx-hastot th.grp.frz{z-index:8}" +
      "table.sx.sx-hastot thead th:hover,table.sx.sx-hastot thead th:focus-within{z-index:9}table.sx.sx-hastot th.c.sx-fxon{z-index:20}" +
      "html[data-theme=dark] table.sx tr.sx-tot td,html.dark table.sx tr.sx-tot td{background:#3a3320}" +
      // 3-Dec-2026 (V64150): dark mode from Windows / Chrome (prefers-color-scheme) left TOTAL / SUB TOTAL rows light yellow with light text
      "@media (prefers-color-scheme: dark){:root:not([data-theme=light]) table.sx tr.sx-tot td{background:#3a3320;border-bottom-color:#7f6a2a}:root:not([data-theme=light]) table.sx tr.sx-tot td.dim{color:#ffd666}:root:not([data-theme=light]) table.sx tr.sx-afr td{background:#1e2530}}" +
      "html[data-theme=dark] table.sx tr.sx-tot td.dim,html.dark table.sx tr.sx-tot td.dim{color:#ffd666}html[data-theme=dark] table.sx tr.sx-afr td,html.dark table.sx tr.sx-afr td{background:#1e2530}" +
      // P.filterRow (27-Nov-2026, T&A GRC): Excel AutoFilter row under SUB TOTAL - one drop-down button per column
      "table.sx tr.sx-afr td{background:#fff;border-bottom:1px solid #7f7f7f;padding:1px 2px!important;text-align:right;height:18px}table.sx tr.sx-afr.sx-totfz td{position:sticky;z-index:4}table.sx tr.sx-afr.sx-totfz td.frz{z-index:6}" +
      "table.sx tr.sx-afr button{width:16px;height:15px;padding:0;border:1px solid #7f7f7f;border-radius:2px;background:#f3f3f3;color:#333;font:9px/13px Arial,sans-serif;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle}" +
      "table.sx tr.sx-afr button:hover{background:#e5f1fb;border-color:#0078d4}table.sx tr.sx-afr button.on{background:#ddebf7;border-color:#0078d4;color:#0078d4}table.sx tr.sx-afr button svg{width:10px;height:10px}" +
      "html[data-theme=dark] table.sx tr.sx-afr td,html.dark table.sx tr.sx-afr td{background:var(--surface)}" +
      // P.crosshair (27-Nov-2026): the picked cell's row and column tinted (a see-through layer, so the cell's own colour
      // stays), the cell ringed
      "table.sx tr.sx-xr td,table.sx td.sx-xc,table.sx th.c.sx-xc{box-shadow:inset 0 0 0 9999px rgba(0,120,212,.13)}table.sx tr.sx-xr td.sx-xc{box-shadow:inset 0 0 0 9999px rgba(0,120,212,.13)}" +
      "table.sx td.sx-xx{outline:2px solid #0078d4;outline-offset:-2px;box-shadow:none!important}table.sx th.c.sx-xc .nm{color:#0b4f9c}" +
      // P.dateTree (27-Nov-2026): Year > Month > Day rows in the filter's value list
      ".sx-vl label.sx-dtr{display:flex;align-items:center;gap:4px}.sx-vl label.sx-dtr .v{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".sx-vl .sx-dtt{flex:none;width:13px;height:13px;padding:0;border:1px solid #9a9a9a;border-radius:2px;background:var(--surface);color:var(--fg);font:700 10px/11px Arial,sans-serif;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}.sx-vl .sx-dtt.sx-dtl{border-color:transparent;background:none;cursor:default}",
      ".sx-nfold{font:8pt Calibri,Carlito,'Segoe UI',sans-serif;color:var(--fg-2);margin:0 0 4px;padding:2px 6px}.sx-nfold summary{cursor:pointer;color:var(--brand);width:max-content}.sx-nfold div{margin:3px 0 3px 14px;line-height:1.35}",
      "table.sx th .nm{white-space:pre-line!important}textarea.sx-rnm{display:block;width:100%;min-width:60px;resize:none;font:inherit;text-align:center;line-height:1.2;padding:2px;box-sizing:border-box}",   // 16-Nov: line breaks typed in a heading
      "table.sx thead th[data-k=\"_tree\"]{white-space:normal}",
      "table.sx td.dim{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".sx-name{flex-wrap:nowrap;min-width:0}.sx-name .t,.sx-name .s{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}",
      // full grid: a 1.5px black line round every cell, headings / frozen / tree column included (2026-11-04, user);
      // light lines on the dark theme so the grid stays visible there
      ".sx-wrap{--sx-bd:#000}",
      "@media (prefers-color-scheme: dark){:root:not([data-theme=light]) .sx-wrap{--sx-bd:#c9d1db}}:root[data-theme=dark] .sx-wrap{--sx-bd:#c9d1db}",
      "table.sx th,table.sx td{border-right:1.5px solid var(--sx-bd)!important;border-bottom:1.5px solid var(--sx-bd)!important;border-left:0!important;border-top:0!important}",
      "table.sx thead tr:first-child th{border-top:1.5px solid var(--sx-bd)!important}",
      "table.sx thead tr:first-child th:first-child,table.sx tbody td:first-child{border-left:1.5px solid var(--sx-bd)!important}",
      "table.sx.det tbody td:first-child:not(.frz){position:static}table.sx.det thead tr:first-child th:first-child:not(.frz){left:auto}",
      ".card.sx-full{position:fixed;inset:0;z-index:55;margin:0;border-radius:0;overflow:auto;display:flex;flex-direction:column}",
      ".card.sx-full .sx-wrap{max-height:none;flex:1 1 auto;min-height:0}",
      "table.sx th.d{vertical-align:bottom;text-align:left}table.sx th.d .nm{cursor:pointer}",
      "table.sx td.dim{text-align:left}",
      // icons switched Off by the viewer: hidden, hover included (switch On to freeze / move / filter)
      ".sx-noic table.sx th.c .ic{display:none}",
      ".sx-shrink table.sx thead th.c .nm{white-space:pre-wrap!important;overflow-wrap:normal!important;word-break:normal!important}",   // Shrink mode (02-Dec-2026)
      ".sx-noic table.sx th.c.has-on .nm::after{content:' •';color:var(--brand)}",
      // 12-Nov-2026: Icons On = the column icons show only while the pointer is on the heading, in a small bar OUTSIDE it (just under the
      // heading, placed by headCell on mouseenter; position:fixed escapes the cell's overflow);
      // so headings stay one text line high and no column widens for its icons); a frozen / filtered column keeps its dot
      "table.sx th.c .ic{position:fixed;display:none;flex-wrap:nowrap;justify-content:center;margin:0 !important;padding:3px;gap:3px;background:var(--surface);border:1px solid var(--line);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.18);z-index:60}",
      ".sx-wrap:not(.sx-noic) table.sx th.c:hover .ic,.sx-wrap:not(.sx-noic) table.sx th.c:focus-within .ic,.sx-wrap:not(.sx-noic) table.sx th.c.drag .ic{display:flex}",
      "table.sx th.c.has-on .nm::after{content:' •';color:var(--brand)}",
      "table.sx th.grp{text-align:center;cursor:default;font-weight:700;color:var(--fg);background:var(--surface-3);border-bottom:2px solid var(--brand-2);border-left:1px solid var(--line);border-right:1px solid var(--line);white-space:normal;overflow-wrap:anywhere;padding:5px 8px}",
      "table.sx th.grp.frz{z-index:4}",
      ".sx-hd{display:grid;gap:10px}.sx-hd .h{border:1px solid var(--line);border-radius:8px;padding:10px}.sx-hd .h .top{display:flex;gap:8px;align-items:center;margin-bottom:8px}",
      ".sx-hd .h .top input{flex:1;font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg)}",
      ".sx-hd .cbs{display:flex;flex-wrap:wrap;gap:4px 12px;max-height:160px;overflow:auto}.sx-hd label{display:inline-flex;gap:6px;align-items:center;font-size:12.5px;min-width:160px}",
      ".sx-hd label.taken{color:var(--muted)}",
      ".sx-hd .h.sub{margin-left:26px;border-left:3px solid var(--brand-2)}.sx-hd .sx-hd-up{font-weight:700;white-space:nowrap;color:var(--muted)}",
      ".sx-hd .h.shut{padding:6px 10px}.sx-hd .h.shut .top{margin-bottom:4px}.sx-hd .h.shut .sx-chips{margin-bottom:0!important}",
      ".sx-acc{display:inline-flex;gap:8px;align-items:baseline;background:none;border:0;padding:2px 4px;cursor:pointer;color:var(--fg);font:inherit}",
      ".sx-acc::before{content:'▸';display:inline-block;width:10px;color:var(--muted);transition:transform .12s}.sx-acc.on::before{transform:rotate(90deg)}",
      ".sx-acc.h-acc{padding:4px}.sx-hd .sx-cfg .grp{margin:6px 0 2px}",
      ".sx-cf.wide{min-width:300px;max-width:380px}.sx-vwrap{display:grid;gap:6px}.sx-vwrap.off,.sx-cond.off{opacity:.55}",
      ".sx-vl{max-height:260px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:4px 6px;display:grid;gap:1px}",
      ".sx-vl label{display:flex;gap:6px;align-items:center;font-size:12.5px;padding:2px 0;cursor:pointer}.sx-vl label.all{font-weight:600;border-bottom:1px solid var(--line-2);padding-bottom:4px;margin-bottom:2px}",
      ".sx-vl .v{flex:1;overflow-wrap:anywhere}.sx-vl .n{color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}",
      ".sx-cond{display:grid;gap:8px}.sx-condh{justify-self:start}",
      ".sx-hier{background:var(--surface-2)}.sx-hier .f{min-width:0}.sx-hier .dd-btn .t{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".sx-hp{display:grid;gap:8px;width:400px;max-width:92vw}.sx-hl{height:280px;max-height:none}",
      ".sx-htabs{display:flex;flex-wrap:wrap;gap:4px;align-items:center}.sx-htabs .sep{color:var(--muted)}",
      ".sx-htabs .tab{border:1px solid var(--line);background:var(--surface);color:var(--fg-2);border-radius:999px;padding:3px 10px;font-size:12px;cursor:pointer;display:inline-flex;gap:5px;align-items:center}",
      ".sx-htabs .tab.on{border-color:var(--brand);color:var(--brand);background:var(--brand-soft);font-weight:600}",
      ".sx-htabs .cnt{background:var(--brand);color:#fff;border-radius:999px;padding:0 6px;font-size:10.5px}",
      ".sx-hl .all{display:flex;gap:6px;align-items:center;border-bottom:1px solid var(--line-2);padding-bottom:4px;margin-bottom:2px}",
      ".sx-pg{display:inline-flex;gap:6px;align-items:center;margin-left:auto}",
      ".sx-cf{display:grid;gap:8px;min-width:240px}.sx-cf select,.sx-cf input{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg)}",
      ".sx-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.sx-chips .chip{font-size:12px;border:1px solid var(--brand);color:var(--brand);border-radius:999px;padding:2px 4px 2px 10px;display:inline-flex;gap:4px;align-items:center}",
      ".sx-chips .chip button{border:0;background:none;color:inherit;cursor:pointer}",
      // ── COMPACT PLANNER LAYOUT (6-Nov-2026, user: "use the screen, no blank space, filters collapsible, many columns") ──
      // the masthead on explorer pages: no description line (it is the title's tooltip), small tiles
      "body.sx-page .mast-in{padding:5px 16px 7px;gap:5px}body.sx-page .title-row h1{font-size:11pt}body.sx-page .title-row .sub{display:none}",
      "body.sx-page .mast .btn{padding:2px 9px;font-size:8pt}body.sx-page .mast .btn svg{width:12px;height:12px}body.sx-page .crumbs{font-size:8pt}",
      "body.sx-page .tiles{grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px}body.sx-page .tile{padding:4px 10px;border-radius:8px;gap:0}",
      "body.sx-page .tile .k{font-size:7.5pt}body.sx-page .tile .v{font-size:10pt;line-height:1.3}body.sx-page .tile .s{font-size:7.5pt}",
      "body.sx-page .content{padding:8px 12px 10px;gap:8px}",
      // ONE toolbar row
      ".sx-tb{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;padding:5px 8px;border-bottom:1px solid var(--line-2)}",
      ".sx-tb .seg button{padding:3px 9px;font-size:12px}.sx-tb .btn.sm,.sx-tb .btn{padding:3px 8px;font-size:12px;min-height:0}",
      ".sx-tb input[type=search]{width:210px;min-width:0!important;padding:4px 8px;font-size:12.5px}",
      ".sx-tb .sp{flex:1 1 0}.sx-tb .lbl{font-size:11px;color:var(--muted);margin-right:-3px}",
      ".sx-fbtn[aria-expanded=true]{border-color:var(--brand);color:var(--brand);background:var(--brand-soft)}.sx-fbtn .cnt{background:var(--brand);color:#fff;border-radius:999px;padding:0 6px;font-size:10.5px}",
      // the summary chips of what is filtered (click = open the panel, x = remove)
      // ONE line: chips never wrap; what does not fit folds into "+N" (opens the panel)
      ".sx-fsum{display:flex;gap:4px;flex-wrap:nowrap;align-items:center;min-width:180px;flex:1 1 200px;overflow:hidden;white-space:nowrap}",
      ".sx-fsum .fc{flex:none;height:24px;box-sizing:border-box;font-size:12px;border:1px solid transparent;border-radius:6px;padding:0 2px 0 8px;background:var(--brand-soft);display:inline-flex;gap:4px;align-items:center;cursor:pointer;max-width:210px;color:var(--fg)}",
      ".sx-fsum .fc:hover{border-color:var(--brand-2)}.sx-fsum .fc b{font-weight:500;color:var(--muted)}.sx-fsum .fc .v{font-weight:600;overflow:hidden;text-overflow:ellipsis}",
      ".sx-fsum .more{flex:none;height:24px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg-2);font:inherit;font-size:12px;padding:0 7px;cursor:pointer}",
      ".sx-fsum .clr{flex:none;border:0;background:none;color:var(--brand);font:inherit;font-size:12px;cursor:pointer;padding:0 4px}.sx-fsum .clr:hover{text-decoration:underline}",
      ".sx-fsum .fc button{border:0;background:none;color:var(--muted);cursor:pointer;padding:0 3px;font-size:13px;line-height:1}.sx-fsum .fc button:hover{color:var(--bad)}",
      // the filter panel (collapsible)
      ".sx-fpanel{border-bottom:1px solid var(--line-2);background:var(--surface-2)}.sx-fpanel[hidden]{display:none}",
      ".sx-fpanel .sx-bar{padding:6px 10px;gap:6px 10px;border-bottom:0;background:none}.sx-fpanel .sx-bar+.sx-bar{padding-top:0}",
      ".sx-fpanel .f{font-size:10.5px;letter-spacing:.03em}.sx-fpanel .dd-btn,.sx-fpanel select{padding:3px 8px;min-height:0;font-size:12.5px}",
      ".sx-pathrow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:4px 8px;border-bottom:1px solid var(--line-2)}.sx-pathrow .sx-path{min-height:0}",
      ".sx-pathrow .sx-chip{padding:1px 4px 1px 8px;font-size:12px}.sx-crumb{padding:4px 10px;font-size:12px}",
      // Excel-like grid density
      "table.sx{font-size:12px}table.sx td{padding:3px 6px;line-height:18px}",
      "table.sx th.c{padding:3px 5px 2px}table.sx th.c .ic{margin-top:2px;gap:2px}table.sx th.c .ic button{width:18px;height:18px}",
      "table.sx th.grp{padding:2px 6px}table.sx th{padding:3px 6px}",
      ".sx-foot{padding:3px 10px;font-size:11.5px;gap:8px}.sx-foot .btn.sm{padding:2px 8px;font-size:11.5px}.sx-foot input{padding:2px 4px}",
      ".sx-wrap{min-height:240px}",
      // THE MR-ST-ART TEMPLATE'S HEADINGS (HJPR-MR-ST-ART-REPORT): pale aqua (Office accent 5 +80%), black, centred, wrapped
      "table.sx thead th.c,table.sx thead th.grp,table.sx thead th[data-k=\"_tree\"],table.sx thead th.frz{background:#DBEEF4;color:#000}",
      "table.sx th.c,table.sx th.d,table.sx th.grp{text-align:center;vertical-align:middle;font-weight:600}table.sx th.c .nm{text-align:center;white-space:normal}",
      "table.sx th.c .ic{justify-content:center}table.sx thead th[data-k=\"_tree\"]{position:sticky;left:0;z-index:5}",
      // a block's first column gets the template's yellow separator (its thin yellow spacer columns)
      "table.sx th.sx-blk,table.sx td.sx-blk{border-left:4px solid #FFFF00!important}",
      // the OUTLINE bar above the headings (Excel's grouping margin): a line over each group, [-]/[+] after it, [1][2] levels
      "table.sx thead tr.sx-olr th{background:var(--surface)!important;height:18px;padding:0!important;border-top:0!important;border-right:0!important;border-bottom:1px solid var(--line)!important;cursor:default;z-index:3}",
      "table.sx thead tr.sx-olr + tr th{border-top:1.5px solid var(--sx-bd)!important}",
      "table.sx thead tr.sx-olr th.ol-in{background:linear-gradient(var(--fg-2),var(--fg-2)) left 55%/100% 2px no-repeat var(--surface)!important}",
      "table.sx thead tr.sx-olr th.ol-end{background:linear-gradient(var(--fg-2),var(--fg-2)) left 55%/50% 2px no-repeat var(--surface)!important}",
      ".sx-olr button{width:15px;height:15px;line-height:11px;font-size:12px;font-weight:700;border:1px solid var(--fg-2);background:var(--surface);color:var(--fg);border-radius:2px;padding:0;cursor:pointer;vertical-align:middle}",
      ".sx-olr button:hover{background:var(--brand-soft);border-color:var(--brand)}.sx-olr .lv{display:flex;gap:2px;justify-content:flex-start;padding-left:4px}.sx-olr .lv button{width:16px;font-size:10px}",
      // FILTER PILLS (the users' reference UI): one slim row - funnel, "Store hierarchy: All ↓" pills, slicers, column filters
      ".sx-frow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:5px 8px;border-bottom:1px solid var(--line-2);background:var(--surface-2)}",
      ".sx-unitw{display:inline-flex;align-items:center;gap:4px;margin-left:auto}.sx-unitw .lbl{font-size:8pt;color:var(--muted)}",
      ".sx-frow>svg{color:var(--muted);flex:none}.sx-frow .sx-sl{display:contents}",
      ".sx-pill{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg-2);font:inherit;font-size:12.5px;cursor:pointer;max-width:340px;white-space:nowrap}",
      ".sx-pill:hover{border-color:var(--brand-2)}.sx-pill b{color:var(--fg);font-weight:600;overflow:hidden;text-overflow:ellipsis}.sx-pill.on{border-color:var(--brand);background:var(--brand-soft)}.sx-pill.on b{color:var(--brand)}",
      ".sx-pill .ar{font-size:12px;color:var(--muted)}",
      ".sx-frow .clrall{border:0;background:none;color:var(--brand);font:inherit;font-size:12.5px;cursor:pointer;padding:0 4px}.sx-frow .clrall:hover{text-decoration:underline}",
      ".sx-tbshow{display:flex;justify-content:flex-end;padding:0 8px;border-bottom:1px solid var(--line-2);background:var(--surface-2)}.sx-tbshow button{border:0;background:none;color:var(--brand);font:inherit;font-size:8pt;line-height:16px;cursor:pointer;padding:0 4px}.sx-tbshow button:hover{text-decoration:underline}",
      ".sx-tbhide{padding:3px 8px!important}",
      ".sx-tb .btn.sx-prtb{font-weight:700;color:var(--brand);border-color:var(--brand);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sx-tbshow{justify-content:space-between!important}.sx-tbshow button.sx-prstrip{font-weight:700;margin-right:auto}",
      ".sx-fbtn{display:inline-flex;align-items:center;gap:5px}.sx-fbtn.on{background:var(--brand-soft);color:var(--brand);border-color:var(--brand)}.sx-fbtn .cnt{background:var(--brand);color:#fff;border-radius:999px;padding:0 6px;font-size:10.5px}.sx-fbtn .ar{font-size:10px;color:var(--muted)}",
      ".sx-frow .sx-chips .chip{height:26px;box-sizing:border-box}",
      // the two-pane panel
      ".sx-pp{display:grid;grid-template-columns:200px minmax(260px,1fr);min-height:300px;width:620px;max-width:94vw}",
      ".sx-pp .nav{border-right:1px solid var(--line-2);padding:8px 6px;overflow:auto;max-height:440px}.sx-pp .nav .h{font-size:10.5px;letter-spacing:.06em;color:var(--muted);font-weight:600;padding:8px 8px 4px;text-transform:uppercase}",
      ".sx-pp .nav button{display:flex;align-items:center;gap:6px;width:100%;text-align:left;border:0;background:none;border-radius:6px;padding:6px 8px;font:inherit;font-size:13px;color:var(--fg);cursor:pointer}",
      ".sx-pp .nav .nf{position:sticky;top:-8px;z-index:1;width:100%;box-sizing:border-box;margin:0 0 4px;box-shadow:0 -8px 0 var(--surface,#fff)}",
      ".sx-pp .nav button:hover{background:var(--surface-2)}.sx-pp .nav button.on{background:var(--brand-soft);color:var(--brand);font-weight:600}",
      ".sx-pp .nav .cnt{margin-left:auto;background:var(--brand);color:#fff;border-radius:999px;padding:0 6px;font-size:10.5px}",
      ".sx-pp .main{display:flex;flex-direction:column;gap:6px;padding:8px 10px;min-width:0}.sx-pp .main input[type=search]{width:100%;box-sizing:border-box}",
      ".sx-pp .vl{flex:1;overflow:auto;max-height:330px;display:grid;align-content:start;gap:1px}.sx-pp .vl label{display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 2px;cursor:pointer}",
      ".sx-pp .vl label .v{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sx-pp .vl .allrow{font-weight:600;border-bottom:1px solid var(--line-2);padding-bottom:4px;margin-bottom:2px}",
      ".sx-pp .ft{display:flex;align-items:center;gap:10px;border-top:1px solid var(--line-2);padding-top:6px}.sx-pp .ft .lk{border:0;background:none;color:var(--muted);font:inherit;font-size:12.5px;cursor:pointer;padding:0}.sx-pp .ft .lk:hover{color:var(--brand)}",
      ".sx-hidl{border:0;background:none;color:var(--brand);font:inherit;font-size:12.5px;cursor:pointer;padding:0 4px}.sx-hidl:hover{text-decoration:underline}",
      ".sx-gm{display:inline-flex;align-items:center;gap:12px;margin-left:6px;padding:3px 4px 3px 12px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface);font-size:13px}",
      ".sx-gm label{display:flex;gap:5px;align-items:center;cursor:pointer;white-space:nowrap}.sx-gm label.on{font-weight:700;color:var(--brand)}",
      ".sx-gm .btn.due{box-shadow:0 0 0 3px var(--brand-soft)}",
      ".sx-mv{min-width:340px;max-width:440px;display:grid;gap:2px}.sx-mv .h{display:flex;justify-content:space-between;align-items:baseline;padding:2px 4px 4px;border-bottom:1px solid var(--line-2);margin-bottom:2px}",
      ".sx-mv .r{display:flex;align-items:center;gap:6px;padding:2px 4px;border-radius:6px}.sx-mv .r:hover{background:var(--surface-2)}.sx-mv .r.def{background:var(--brand-soft)}",
      ".sx-mv .nm{background:none;border:0;padding:4px 2px;text-align:left;cursor:pointer;color:var(--fg);font:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sx-mv .nm:hover{color:var(--brand);text-decoration:underline}",
      ".sx-mv .nm.cur{font-weight:700}.sx-mv .nm.std{padding:4px 8px}.sx-mv .tag{font-size:10px;color:var(--brand);border:1px solid var(--brand);border-radius:999px;padding:0 6px}",
      ".sx-mv .ic{width:22px;height:22px;border:1px solid transparent;border-radius:5px;background:none;color:var(--muted);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}.sx-mv .ic:hover{border-color:var(--line);color:var(--fg)}",
      ".sx-mv .r input[type=text]{flex:1;font:inherit;padding:3px 6px;border:1px solid var(--line);border-radius:5px}",
      ".sx-mv .sv{display:flex;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--line-2)}.sx-mv .sv input{flex:1;font:inherit;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg)}",
      ".sx-mv .sv2{display:grid;gap:2px;padding:4px 2px}.sx-mv .sv2 label{display:flex;gap:5px;align-items:center;cursor:pointer}",
      "table.sx tr.sx-tb1 td{border-top:2px solid var(--line)}table.sx td.sx-tm{font-weight:700;color:var(--brand);text-align:left}.sx-tdn{margin-left:2px}",
      ".sx-mslot{display:inline-flex;flex-direction:row;gap:4px;align-items:center;border:1px solid var(--line);border-radius:8px;padding:0 2px 0 10px;background:var(--surface);height:30px;white-space:nowrap}.sx-mslot span{color:var(--fg-2)}",
      ".sx-msel{font:inherit;border:0;background:none;color:var(--fg);font-weight:700;cursor:pointer;padding:2px 4px;height:auto;width:auto;min-width:0}",
      "table.sx th.c .sx-mhd{margin-top:3px}table.sx th.c .sx-mhd .sx-msel{width:100%;border:1px solid var(--brand-2);border-radius:5px;background:var(--surface);color:var(--brand);font-size:11px;padding:1px 2px}",
      ".sx-mv .own{font-size:10px;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:0 6px;white-space:nowrap}",
      // row height: the viewer's px (td height; the standard padding goes so the number is the row's height)
      ".sx-wrap.sx-rh table.sx tbody td{height:var(--sx-rh);padding-top:0!important;padding-bottom:0!important;line-height:1.2!important}",
      ".sx-wrap.sx-rhw table.sx tbody td.dim{white-space:normal!important;word-break:break-word;overflow:hidden}",
      ".sx-rhp{display:grid;gap:2px;min-width:230px}.sx-rhp .it{display:flex;justify-content:space-between;gap:12px;background:none;border:0;padding:6px 8px;border-radius:6px;cursor:pointer;color:var(--fg);font:inherit;text-align:left}",
      ".sx-rhp .it:hover{background:var(--surface-2)}.sx-rhp .it.on{background:var(--brand-soft);font-weight:700}.sx-rhp .cu{display:flex;gap:6px;align-items:center;border-top:1px solid var(--line-2);padding:8px 4px 2px;margin-top:4px}.sx-rhp .cu input{width:70px;font:inherit;padding:3px 6px;border:1px solid var(--line);border-radius:5px}",
      ".sx-cal{display:grid;gap:14px}.sx-cal .ct{border:1px solid var(--line);border-radius:8px;padding:10px}.sx-cal .hd{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px}",
      ".sx-cal table{width:100%;border-collapse:collapse;margin-bottom:8px}.sx-cal th{text-align:left;font-size:12px;color:var(--muted);padding:2px 4px}.sx-cal td{padding:2px 4px}",
      ".sx-cal input{font:inherit;padding:3px 6px;border:1px solid var(--line);border-radius:5px;background:var(--surface);color:var(--fg)}.sx-cal input[type=text]{width:100%}",
      ".sx-pmpop{position:fixed;z-index:80;background:var(--surface);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow);font-size:8pt;display:flex;flex-direction:column;overflow:hidden}.sx-pmpop .hd{padding:7px 10px 5px;font-weight:600;color:var(--muted);font-size:8pt;flex:none}.sx-pmpop .gr{display:grid;grid-template-columns:1fr 1fr;gap:1px 4px;padding:0 6px 4px;overflow:auto;min-height:0;flex:1 1 auto}.sx-pmpop .it{display:flex;gap:6px;align-items:center;padding:3px 5px;border-radius:5px;cursor:pointer;white-space:nowrap;line-height:18px}.sx-pmpop .it input{width:13px;height:13px;margin:0}.sx-pmpop .it:hover{background:var(--surface-2)}.sx-pmpop .it.fixed{color:var(--muted);cursor:default}.sx-pmpop .ft{display:flex;justify-content:space-between;gap:6px;border-top:1px solid var(--line-2);padding:6px;flex:none;background:var(--surface)}.sx-pmpop .ft .btn{height:24px;font-size:8pt;padding:0 10px}html.mis-phone .sx-pmpop .it{padding:6px 5px}.sx-pmon .sx-pmb{height:22px;font-size:8pt;padding:0 8px;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis}body.sx-page .sx-path>.sx-pmon,body.sx-page .sx-path>.sx-per{flex:none!important}body.sx-page .sx-pmon .sx-pmb{flex:none}html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-path>.sx-pmon{margin-left:auto}.sx-fam select{min-width:190px}.sx-per{margin-left:8px;display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center;border:1px solid var(--brand-2);border-radius:8px;padding:3px 6px;background:var(--surface)}",
      ".sx-per .lb{color:var(--muted);font-size:12px;margin-left:4px}.sx-per .pk{display:inline-flex;gap:6px;align-items:center}.sx-per input,.sx-per select{font:inherit;padding:2px 4px;border:1px solid var(--line);border-radius:5px;background:var(--surface);color:var(--fg)}",
      ".sx-prb.on{color:var(--brand);font-weight:700}.sx-svb{display:inline-flex;gap:4px;align-items:center}.sx-mv .sx-svlink{display:inline-flex;gap:4px;align-items:center}",
      ".sx-pm{width:16px;height:16px;flex:none;border:1px solid var(--line);border-radius:3px;background:var(--surface);color:var(--fg);font:700 11px/1 Calibri,Arial,sans-serif;cursor:pointer;padding:0;display:inline-flex;align-items:center;justify-content:center}",
      ".sx-pm:hover{border-color:var(--brand-2);color:var(--brand)}.sx-pm.leaf{visibility:hidden}",
      "table.sx.drl td.lvc{text-align:left;border-right:1px solid var(--line-2)}table.sx.drl tr.lv1 td{font-weight:700;background:color-mix(in srgb,var(--brand-soft) 55%,var(--surface))}",
      "table.sx.drl tr.lv2 td{font-weight:600}table.sx.drl th.lvh .lvb{display:inline-flex;gap:2px;margin-left:6px}",
      ".sx-lvb{width:16px;height:16px;border:1px solid var(--line);border-radius:3px;background:var(--surface);color:var(--fg);font:700 11px/1 Calibri,Arial,sans-serif;cursor:pointer;padding:0}.sx-lvb:hover{border-color:var(--brand-2);color:var(--brand)}",
      ".sx-pp .md{display:flex;gap:14px;align-items:center;flex-wrap:wrap;border-top:1px solid var(--line-2);padding-top:6px;font-size:13px}.sx-pp .md label{display:flex;gap:6px;align-items:center;cursor:pointer}.sx-pp .md input:checked+span{font-weight:700;color:var(--brand)}",
      ".sx-pp .nav .nr{display:flex;align-items:center;gap:2px}.sx-pp .nav .nr button{flex:1;min-width:0}.sx-pp .nav input.rw{margin:0 0 0 6px;flex:none;cursor:pointer}.sx-pp .nav button.rw-on span:not(.cnt){font-weight:700}",
      ".sx-pp .nav .rwn{display:flex;align-items:center;gap:6px;padding:4px 8px 6px;font-size:13px;border-bottom:1px solid var(--line-2);margin-bottom:2px;cursor:pointer}.sx-pp .nav .rwn.on{font-weight:700;color:var(--brand)}.sx-pp .nav .rwn .tiny{margin-left:auto}",
      ".sx-pp.one{grid-template-columns:minmax(280px,1fr);width:360px}.sx-pp.one .nav{display:none}",
      ".sx-gby{display:grid;gap:1px;padding:8px 10px;min-width:260px;max-height:70vh;overflow:auto}.sx-gby .h{font-size:10.5px;letter-spacing:.06em;color:var(--muted);font-weight:600;padding:8px 2px 3px;text-transform:uppercase}",
      ".sx-gby label{display:flex;gap:8px;align-items:center;padding:4px 6px;border-radius:6px;font-size:13px;cursor:pointer}.sx-gby label:hover{background:var(--surface-2)}.sx-gby label.on{background:var(--brand-soft);color:var(--brand);font-weight:600}",
      ".sx-gby.m{display:flex;flex-direction:column;gap:6px;width:340px;max-width:92vw;max-height:72vh;overflow:hidden}.sx-gby .bar{display:flex;gap:8px;align-items:center}.sx-gby .bar input{flex:1;min-width:0}",
      ".sx-gby .lk{border:0;background:none;color:var(--brand);font:inherit;font-size:12.5px;cursor:pointer;padding:0}.sx-gby .pk{font-size:12px;font-weight:600;color:var(--brand);white-space:nowrap}",
      ".sx-gby .seq{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:6px;border:1px dashed var(--line-2);border-radius:6px;min-height:24px}",
      ".sx-gby .chip{display:inline-flex;align-items:center;gap:4px;background:var(--brand-soft);color:var(--brand);border-radius:999px;padding:1px 4px 1px 2px;font-size:12px;font-weight:600}",
      ".sx-gby .chip b{background:var(--brand);color:#fff;border-radius:999px;min-width:16px;text-align:center;font-size:10.5px}.sx-gby .chip button{border:0;background:none;color:inherit;cursor:pointer;padding:0 2px;font:inherit}.sx-gby .chip button[disabled]{opacity:.3;cursor:default}",
      ".sx-gby .ls{overflow:auto;flex:1;display:grid;gap:1px;align-content:start}.sx-gby label .no{margin-left:auto;background:var(--brand);color:#fff;border-radius:999px;min-width:18px;text-align:center;font-size:10.5px}",
      ".sx-gby label.off{opacity:.45;cursor:default}.sx-gby .cm{display:flex;flex-wrap:wrap;gap:4px;padding:2px 0 4px}.sx-gby .cm button{border:1px solid var(--line-2);background:var(--surface);border-radius:999px;padding:2px 9px;font:inherit;font-size:12px;cursor:pointer}",
      ".sx-gby .cm button:hover{border-color:var(--brand)}.sx-gby .cm button.on{background:var(--brand-soft);color:var(--brand);border-color:var(--brand);font-weight:600}",
      ".sx-gby .ft{display:flex;align-items:center;gap:10px;border-top:1px solid var(--line-2);padding-top:6px}",
      // CALIBRI 8 PT (6-Nov-2026): the whole explorer - grid, headings, toolbar, filter row, Format bar, dropdowns
      "body.sx-page .card,body.sx-page .card button,body.sx-page .card input,body.sx-page .card select,body.sx-page .pop,body.sx-page .pop button,body.sx-page .pop input,body.sx-page .modal{font-family:Calibri,Carlito,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif}",
      "body.sx-page table.sx,body.sx-page table.sx th,body.sx-page table.sx td,body.sx-page table.sx th.g{font-size:8pt}body.sx-page table.sx td{line-height:15px}",
      "body.sx-page .sx-tb,body.sx-page .sx-tb .btn,body.sx-page .sx-tb .seg button,body.sx-page .sx-tb input,body.sx-page .sx-frow .sx-pill,body.sx-page .sx-frow .clrall,body.sx-page .sx-gm,body.sx-page .sx-foot{font-size:8pt}",
      "body.sx-page .sxf-bar,body.sx-page .sxf-bar .sxf-b,body.sx-page .sxf-bar select{font-size:8pt}body.sx-page .sx-pp,body.sx-page .sx-pp .nav button,body.sx-page .sx-pp .vl label{font-size:8pt}",
      // UNIFORM BARS (12-Nov-2026, user: 'looks so messy'): toolbar, filter row, preset group, drill path - 8 pt, 24 px controls, no box in a box, path on one line
      "body.sx-page .sx-tb,body.sx-page .sx-frow,body.sx-page .sx-pathrow,body.sx-page .sx-crumb{gap:5px;padding:4px 8px;align-items:center}",
      "body.sx-page .sx-tb .btn,body.sx-page .sx-frow .btn,body.sx-page .sx-pathrow .btn,body.sx-page .sx-tb .seg button,body.sx-page .sx-frow .seg button,body.sx-page .sx-frow .sx-pill,body.sx-page .sx-tb input[type=search],body.sx-page .sx-gm .btn,body.sx-page .sx-gm .sx-prb{font-size:8pt!important;height:24px;min-height:24px!important;padding-top:0!important;padding-bottom:0!important;line-height:22px;box-sizing:border-box}",
      "body.sx-page .sx-tb .btn,body.sx-page .sx-frow .btn,body.sx-page .sx-pathrow .btn,body.sx-page .sx-gm .btn,body.sx-page .sx-frow .sx-pill{padding-left:8px!important;padding-right:8px!important;border-radius:5px}",
      "body.sx-page .sx-tb .seg,body.sx-page .sx-frow .seg{height:24px;border-radius:5px;align-items:stretch}body.sx-page .sx-tb .seg button,body.sx-page .sx-frow .seg button{padding-left:8px!important;padding-right:8px!important}",
      "body.sx-page .sx-tb .btn svg,body.sx-page .sx-frow .btn svg,body.sx-page .sx-pathrow .btn svg,body.sx-page .sx-gm .btn svg,body.sx-page .sx-frow .sx-pill svg{width:12px;height:12px}",
      "body.sx-page .sx-gm{border:0;background:none;padding:0 0 0 6px;margin-left:4px;gap:8px;font-size:8pt;border-radius:0;height:24px}",
      "body.sx-page .sx-tb input[type=search]{width:170px}",
      "body.sx-page .sx-tb{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}body.sx-page .sx-tb::-webkit-scrollbar{display:none}body.sx-page .sx-tb>*{flex:none}body.sx-page .sx-tb .sp{flex:1 1 0;min-width:4px}",
      "body.sx-page .sx-gm label{font-size:8pt}body.sx-page .sx-gm input[type=radio]{width:12px;height:12px;margin:0}body.sx-page .sx-frow .clrall{font-size:8pt}",
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-tb,html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-pathrow,html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-path,html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-per{flex-wrap:wrap!important;overflow-x:visible!important;row-gap:4px}" +
      // 19-Nov-2026 (user: "Full screen hidden - users scroll with the right arrow key, no scrollbar visible"): on a desktop the
      // toolbar, drill path and Period box wrap onto a second line instead of running off the right edge (phone / tablet keep
      // their swipe row)
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-pathrow>*{flex:0 1 auto;max-width:100%}html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-tb .sp{flex:1 1 0;min-width:0}" +
      "body.sx-page .sx-pathrow{flex-wrap:nowrap}body.sx-page .sx-pathrow>.muted.tiny{flex:none;font-size:8pt}",
      "body.sx-page .sx-pathrow .sx-path{flex:1 1 auto;min-width:0;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;gap:4px;padding-right:24px;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 22px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 22px),transparent)}",
      "body.sx-page .sx-pathrow .sx-path::-webkit-scrollbar{display:none}body.sx-page .sx-pathrow .sx-path>*{flex:none}body.sx-page .sx-path .muted.tiny{display:none}",
      "body.sx-page .sx-pathrow .sx-chip{font-size:8pt;height:22px;padding:0 4px 0 7px;box-sizing:border-box}body.sx-page .sx-pathrow .sx-chip .n{font-size:7.5pt}",
      "body.sx-page .sx-crumb{font-size:8pt}body.sx-page .sx-crumb .btn{height:22px;font-size:8pt}",
      // ── CONTROL AREA, PROFESSIONAL LAYOUT (20-Nov-2026, user: "this section needs a professional UI - desktop, tablet, phone") ──
      // One control height (26px), one font (8pt), quiet grouped borders. Desktop: the drill path is ONE line - "Drill path",
      // its chips, then Period and Column family as compact field groups on the right; the toolbar goes icon-only below
      // 1500px (names on hover) so it never wraps. Tablet: one swipe line per row, icon-only toolbar. Phone: icon-only
      // toolbar; drill path, Period and Column family each on a full-width line with 28px touch targets.
      "body.sx-page .sx-per{min-height:26px;padding:1px 4px 1px 2px;border:1px solid var(--line)!important;border-radius:6px;background:var(--surface-2);gap:4px!important;flex-wrap:nowrap!important;box-sizing:border-box;font-size:8pt;margin-left:0}",
      "body.sx-page .sx-per .lb{font-size:8pt;color:var(--muted);margin:0 2px 0 6px;white-space:nowrap}",
      "body.sx-page .sx-per .seg{height:22px;border-radius:5px;align-items:stretch;background:var(--surface)}body.sx-page .sx-per .seg button{font-size:8pt!important;padding:0 9px!important;line-height:20px}",
      "body.sx-page .sx-per input,body.sx-page .sx-per select{height:22px;font-size:8pt!important;padding:0 5px;box-sizing:border-box;border-radius:5px;line-height:20px}",
      "body.sx-page .sx-per input[type=month]{width:122px}body.sx-page .sx-per input[type=date]{width:116px}body.sx-page .sx-per select{max-width:200px}",
      "body.sx-page .sx-per .pk{gap:4px!important;flex-wrap:nowrap}body.sx-page .sx-fam select{min-width:150px}",
      // desktop: one drill-path line; the label inline; Period + Column family pushed right as one group (wrap together if narrow)
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-pathrow{flex-wrap:nowrap!important;align-items:center;gap:8px}",
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-pathrow>.muted.tiny{flex:none;max-width:none;white-space:nowrap}",
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-pathrow>.sx-path{flex:1 1 0;min-width:0;max-width:none;flex-wrap:wrap!important;overflow:visible!important;padding-right:0;-webkit-mask-image:none;mask-image:none;row-gap:4px}",
      "html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-path>.sx-per:not(.sx-fam){margin-left:auto}html:not(.mis-phone):not(.mis-tablet) body.sx-page .sx-path>.sx-fam{margin-left:0}",
      // toolbar: icon-only buttons where width is short (the name stays as the button's tooltip)
      "@media (max-width:1499px){body.sx-page .sx-tb .btn:not(.sx-fbtn):not(.sx-prb)>svg+span{display:none}body.sx-page .sx-tb .btn:not(.sx-fbtn):not(.sx-prb):has(>svg){padding-left:7px!important;padding-right:7px!important}}",
      "html.mis-tablet body.sx-page .sx-tb .btn:not(.sx-fbtn):not(.sx-prb)>svg+span,html.mis-phone body.sx-page .sx-tb .btn:not(.sx-fbtn):not(.sx-prb)>svg+span{display:none}",
      // tablet: compact groups inside the swipe line
      "html.mis-tablet body.sx-page .sx-per{flex:none}",
      // phone: drill path, Period and Column family each a full-width line; 28px touch targets
      "html.mis-phone body.sx-page .sx-pathrow{flex-wrap:wrap!important;overflow:visible!important;-webkit-mask-image:none;mask-image:none;padding-right:6px}",
      "html.mis-phone body.sx-page .sx-pathrow>.muted.tiny{display:none}html.mis-phone body.sx-page .sx-pathrow>.sx-path{flex:1 1 100%;flex-wrap:wrap!important;overflow:visible!important;-webkit-mask-image:none;mask-image:none;padding-right:0;row-gap:6px}",
      "html.mis-phone body.sx-page .sx-path>.sx-per{flex:1 1 100%;margin-left:0;flex-wrap:wrap!important;row-gap:4px;padding:4px}",
      "html.mis-phone body.sx-page .sx-per .pk{flex:1 1 100%;flex-wrap:wrap}html.mis-phone body.sx-page .sx-per input,html.mis-phone body.sx-page .sx-per select{height:28px;flex:1 1 0;min-width:0;width:auto}",
      "html.mis-phone body.sx-page .sx-per .seg{height:28px}html.mis-phone body.sx-page .sx-fam select{min-width:0;flex:1 1 auto;max-width:none}",
      // LINKED COLUMNS (23-Nov-2026): the Source switch of the column pickers, the source badge, the heading marker
      ".sx-srcsw{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}.sx-srcsw button{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--fg);padding:3px 11px;font:inherit;font-size:12px;cursor:pointer;line-height:18px}",
      ".sx-srcsw button:hover{border-color:var(--brand-2)}.sx-srcsw button[aria-pressed=true]{background:var(--brand-soft);color:var(--brand);border-color:var(--brand);font-weight:600}",
      ".sx-srcsw .n{background:var(--brand);color:#fff;border-radius:999px;padding:0 6px;font-size:10.5px;font-weight:600}.sx-srcsw.sm{margin:0;gap:4px}.sx-srcsw.sm button{font-size:8pt;padding:1px 8px}",
      ".sx-srcb{margin-left:8px;font-size:10.5px;font-weight:500;color:var(--brand);border:1px solid var(--brand-2);border-radius:999px;padding:0 6px;white-space:nowrap}.sx-cb .nav .h.sx-srch{color:var(--brand);text-transform:none;letter-spacing:0;margin-top:6px;padding-top:8px;border-top:1px solid var(--line-2)}",
      "table.sx th.c.sx-lkc .nm::before{content:'\\2197\\00a0';color:var(--brand);font-weight:400;opacity:.85}",
      // coarser links (23-Nov-2026): parent (ST×MJ figure) / alloc (split by sale) - marker from data-mk, a level badge
      "table.sx th.c.sx-lkp .nm[data-mk]::before,table.sx th.c.sx-lka .nm[data-mk]::before{content:attr(data-mk) '\\00a0';font-weight:400;opacity:.85}",
      "table.sx th.c.sx-lkp .nm::before{color:var(--brand)}table.sx th.c.sx-lka .nm::before{color:var(--ok)}",
      ".sx-lvb{display:inline-block;margin-left:6px;font-size:10px;font-weight:500;line-height:14px;padding:0 5px;border-radius:999px;border:1px solid var(--line);color:var(--muted);background:var(--surface-2);white-space:nowrap;text-transform:none;letter-spacing:0;vertical-align:middle}",
      ".sx-lvb.parent{color:var(--brand);border-color:var(--brand-2)}.sx-lvb.alloc{color:var(--ok);border-color:var(--ok)}",
      "html.mis-phone .sx-srcsw button{min-height:28px}"
    ].join("\n") }));
  }

  // the Excel-style column formatting (pages/sx-format.js), loaded once for all three explorers
  var FX_VER = "20261203ps1";
  function loadFX() {
    if (window.SXF) return Promise.resolve();
    return new Promise(function (res, rej) {
      var sc = el("script", { src: "/v2pulse-mis/static/pages/sx-format.js?v=" + FX_VER });
      sc.onload = function () { res(); }; sc.onerror = function () { rej(new Error("the formatting module (sx-format.js) did not load")); };
      document.head.appendChild(sc);
    });
  }

  // every explorer on this page module, so a presets list can offer the others' presets too (12-Nov-2026)
  var EXPL = [];
  // VIEW ONLY (18-Nov-2026, user: "in CENTRAL-REPORTS the user just views - no edit, no adding or removing columns, nothing"):
  // a report opened from CENTRAL-REPORTS (the Preset Library's in-place view, ?ro=1) keeps its own saved state (".ro"), so
  // the viewer's normal screen of that explorer is untouched, and start() locks every control that changes the report
  function roOf(P0) {
    var R = Object.create(P0);
    Object.defineProperty(R, "stateKey", { get: function () { return P0.stateKey + ".ro"; } });
    Object.defineProperty(R, "readOnly", { value: true });
    return R;
  }
  // 24-Nov-2026: a gap report opened inside the DC count popup (?hvt=<token>) keeps its OWN screen state, so the viewer's
  // normal Sales Gap screen (and its view-only copy) is never touched; the token names the stores / maj-cat to show
  function hvOf(P1) {
    var R = Object.create(P1), base = P1.stateKey;
    Object.defineProperty(R, "stateKey", { get: function () { return base + ".hv"; } });
    return R;
  }
  function register(id, P0) {
    EXPL.push({ id: id, api: P0.api, title: P0.title || P0.short || id, stateKey: P0.stateKey });
    M.page(id, {
      render: function (ctx) {
        var P = M.qs("ro") === "1" ? roOf(P0) : P0;
        var HVT = M.qs("hvt");
        if (HVT) P = hvOf(P);
        // 18-Nov-2026: any explorer opened in a frame (?embed=1 - a CENTRAL-REPORTS preset on its V2 workspace page): no MIS menu
        if (/[?&]embed=1(&|$)/.test(location.search) && !document.getElementById("sx-embed-css")) {
          document.documentElement.classList.add("mis-embed");
          document.head.appendChild(el("style", { id: "sx-embed-css", text: "html.mis-embed .side,html.mis-embed .mast-top,html.mis-embed #pa-root,html.mis-embed .title-row .sub{display:none!important}" +
            "html.mis-embed .app{grid-template-columns:minmax(0,1fr)!important}html.mis-embed .mast-in{padding-top:8px!important;padding-bottom:8px!important}html.mis-embed .content{padding:8px 10px 16px!important}" }));
        }
        css();
        var me = ctx.me || { can: {} };
        M.setHeader({ title: P.title, crumbs: [{ label: P.title }], sub: P.sub,
          tiles: P.tileKeys.map(function (k) { return { k: k, skel: true }; }) });
        // 24-Nov-2026 (user: "click on a report - blank screen"): the page stayed empty until /meta answered (4-7 s on the gap /
        // DC reports, longer with a busy warehouse) - a loading card holds the place until the report draws
        var waitCard = el("div", { "class": "card sx-wait" }, el("div", { "class": "card-b muted", html: '<span class="spin"></span> Loading ' + M.esc(P.title || "report") + '…' }));
        if (ctx.main) ctx.main.appendChild(waitCard);
        var slowT = setTimeout(function () { if (waitCard.isConnected) waitCard.firstChild.appendChild(el("div", { "class": "tiny", style: "margin-top:4px", text: "Still loading - the data server is busy; this can take a little longer." })); }, 6000);
        // MY PRESETS: an older server without /my-views simply has none
        var mv = M.get(P.api + "/my-views").catch(function () { return null; });
        return Promise.all([M.get(P.api + "/meta"), loadFX(), mv]).then(function (r) {
          clearTimeout(slowT); if (waitCard.parentNode) waitCard.remove();
          if (!ctx.alive()) return;
          var V = r[2] || { views: [], default: null, login: null };
          // PER USER (12-Nov-2026): the page's saved state lives in this browser - when someone else signs in here
          // they start from the standard report (or their own default preset), not the last user's preset / layout
          var who = String((me && me.emp_code) || ""), was = M.store.get(P.stateKey + ".who", null);
          if (who && was !== who) {
            if (was) { var keep = M.store.get(P.stateKey, {}) || {}; M.store.set(P.stateKey, { tbHide: false, fopen: false, icons: keep.icons }); M.store.set(P.stateKey + ".login", null); }
            M.store.set(P.stateKey + ".who", who);
          }
          // a new sign-in (the server's login tag changed): open the viewer's default preset, if they set one
          if (V.login && M.store.get(P.stateKey + ".login", null) !== V.login) {
            M.store.set(P.stateKey + ".login", V.login);
            var dv = (V.views || []).filter(function (v) { return v.name === V.default; })[0]
              || (V.shared || []).filter(function (v) { return "@" + v.owner + ":" + v.name === V.default; })[0];
            if (dv) M.store.set(P.stateKey, presetSaved(P, dv));
          }
          // 18-Nov-2026: opened from the Preset Library (?preset=@<owner>:<name>) - that preset, in this viewer's own
          // screen (the owner's preset is never changed); the address is cleaned so a refresh keeps the viewer's work
          var want = M.qs("preset");
          if (want) {
            var pv = (V.views || []).filter(function (v) { return "@" + who + ":" + v.name === want || v.name === want; })[0]
              || (V.shared || []).filter(function (v) { return "@" + v.owner + ":" + v.name === want; })[0];
            if (pv) M.store.set(P.stateKey, presetSaved(P, pv));
            else M.toast("That preset is no longer saved - its owner may have renamed or deleted it.", "bad");
            if (M.qsDrop) M.qsDrop("preset");
            else try { var u = new URL(location.href); u.searchParams.delete("preset"); history.replaceState(history.state, "", u.pathname + u.search + u.hash); } catch (e) { /* old browser */ }
          }
          if (HVT) {   // the DC count popup's stores / maj-cat, on top of the preset's own filters
            var hf = null; try { hf = JSON.parse(localStorage.getItem("sx.hv." + HVT) || "null"); } catch (e) { hf = null; }
            if (hf && hf.filters) {
              var s0 = M.store.get(P.stateKey, {}) || {};
              s0.filters = Object.assign({}, s0.filters || {}, hf.filters); s0.page = 1; s0.dirty = false;
              M.store.set(P.stateKey, s0);
            }
          }
          return start(ctx, me, r[0], P, V);
        }, function (e) {
          if (!ctx.alive()) return;
          M.setHeader({ tiles: [] });
          ctx.main.appendChild(el("div", { "class": "notice bad" }, [M.icon("info", 16), el("span", { text: "The " + P.title + " could not be opened: " + e.message })]));
        });
      }
    });
  }

  // a preset as the page's saved state: its grid state, its own layout, and its name (shown on the Presets button)
  // view, drill path, slicers, picks, column filters, Group by, sort, units, column order / widths / frozen / folded
  // groups, the Detail drill (rows level + trail), the Tree's drill-in and open rows, and the preset's own formatting
  var PRESET_KEYS = ["pmx", "pick", "levels", "unit", "heat", "filters", "sort", "desc", "order", "widths", "frozen", "cf", "view", "icons", "tsel", "psel", "ocl", "gbs", "gbp", "gbt", "gmode",
    "dgk", "dstack", "focus", "topen", "fmt", "outline", "tdown", "mA", "mB", "rowh", "period", "pcols", "groups", "hid", "calcs", "tfmt"];
  function presetSaved(P, v) {
    var cur = M.store.get(P.stateKey, {}) || {}, out = { fopen: cur.fopen, tbHide: cur.tbHide, frozenInit: true };
    PRESET_KEYS.forEach(function (k) { if (v.state && v.state[k] !== undefined) out[k] = v.state[k]; });
    out.pLay = !!(v.state && v.state.order); out.myLayout = out.pLay; out.preset = v.name;
    return out;
  }

  function start(ctx, me, meta, P, MV) {
    MV = MV || {}; if (!Array.isArray(MV.views)) MV.views = []; if (!Array.isArray(MV.shared)) MV.shared = []; MV.default = MV.default || null;
    var API = P.api;
    var PLIB = "/api/v1/mis/preset-lib";   // 24-Nov-2026: CENTRAL-REPORTS (preset library) - delete / rename prompts
    var LV = {}; meta.levels.forEach(function (l) { LV[l.key] = Object.assign({}, l); });
    var saved = M.store.get(P.stateKey, {}) || {};
    var ready = meta.ready, latest = meta.latest;
    var st = {
      levels: (saved.levels || meta.presets.store).filter(function (k) { return LV[k]; }),
      unit: saved.unit || "L", heat: saved.heat !== false, filters: saved.filters || {},
      sort: saved.sort || null, desc: saved.desc !== false, focus: [], sel: null,
      // the viewer's own grid layout: column order, widths, frozen columns, column conditions
      order: [], widths: {}, frozen: {}, cf: saved.cf || {}, mw: saved.mw || {}, fm: saved.fm || "",   // fm: P.fitAlways mode ("s" = Shrink: width by data, headings wrap; 02-Dec-2026)   // mw: columns this viewer sized by hand (P.fitAlways)
      view: saved.view === "tree" ? "tree" : "detail", page: 1, icons: saved.icons !== false,
      tsel: saved.tsel || [], psel: saved.psel || [],
      // P.monthPick / P.leadToggle (T&A 23-Nov-2026): the delivery months on screen ("YYYYMM"; [] = every month) and
      // whether the one-value lead columns (DEPT, SUB DEPT) show
      tmon: Array.isArray(saved.tmon) ? saved.tmon : [], ldOn: !!saved.ldOn,
      pick: saved.pick || null, fopen: !!saved.fopen, tbHide: !!saved.tbHide, ocl: saved.ocl || {}, qunit: saved.qunit || "1", tunit: saved.tunit || "", tfmt: saved.tfmt || { u: saved.tunit || "", d: "", all: false },
      // ROWS LEVEL (Detail view): the radio picked in the Store / Product hierarchy pill ("" = COM / all products)
      gbs: saved.gbs || "", gbp: saved.gbp || "", gbt: saved.gbt || "",
      gmode: saved.gmode === "drill" && P.drill ? "drill" : saved.gmode === "group" || saved.gmode === "drill" ? "group" : "filter", dirty: false, dstack: Array.isArray(saved.dstack) ? saved.dstack : [],
      preset: saved.preset || "", pLay: !!saved.pLay,
      // 12-Nov-2026: the viewer's own headings (a column dragged into / out of a heading; null = the admin's) and the
      // columns the viewer removed from the grid (x on the heading, Icons On)
      calcs: Array.isArray(saved.calcs) ? saved.calcs : null,   // own calculated / blank columns (12-Nov-2026)
      groups: Array.isArray(saved.groups) ? saved.groups : null, hid: saved.hid && typeof saved.hid === "object" ? saved.hid : {},
      // DETAIL DRILL PATH: the rows level set by the Drill path (exact level keys, no levels added above them)
      dgk: Array.isArray(saved.dgk) && saved.dgk.length ? saved.dgk : null,
      // a preset's own formatting (null = the admin's, report-wide)
      // 19-Nov-2026: an EMPTY own formatting ({}) means "none of its own" - the report's formatting for everyone shows
      fmt: saved.fmt && typeof saved.fmt === "object" && Object.keys(saved.fmt).length ? saved.fmt : null,
      // TIME DOWN (Detail): the time windows as rows under each row (TD, MTD, L7D…), the measures as columns
      tdown: !!saved.tdown,
      // MONTH SLOTS: the two months the month-wise columns (Plan Store Live, Disp vs Sale) show - "r:<n>" = n months
      // from the as-of month (r:0 CM, r:1 NM, r:-1 LM), so they roll over by themselves; "" = slot off
      mA: saved.mA ? saved.mA : "r:0", mB: saved.mB ? saved.mB : "r:1",
      // PLAN MONTHS (20-Nov-2026): extra fixed plan months beyond CM / CM+1 (P.fixedSlots), as month offsets 2..11
      pmx: Array.isArray(saved.pmx) ? saved.pmx.map(Number).filter(function (n) { return n >= 2 && n <= 11; }) : [],
      // ROW HEIGHT (the viewer's, like Excel's Row Height): px, 0 = the standard height
      rowh: Number(saved.rowh) > 0 ? Math.max(14, Math.min(80, Number(saved.rowh))) : 0,
      // PERIOD (Day Wise Trend): the period type, the date range and the rows of the "time hierarchy" report
      period: saved.period && typeof saved.period === "object" ? saved.period : null,
      // PRESET COLUMNS (12-Nov-2026): a preset's own value columns (the DFS saved reports' picks); null = the admin's
      pcols: Array.isArray(saved.pcols) && saved.pcols.length ? saved.pcols : null
    };
    if (Array.isArray(saved.focus)) st.focus = saved.focus.filter(function (p) { return p && LV[p.level]; });
    if (P.init && !saved.levels) P.init(st, LV, meta);   // a page's own first layout (T&A Routing: one per Excel sheet)
    // P.baseCf (opt-in, 01-Dec-2026, T&A gap reports on the GRC PEND grid): the view's own LOCKED column conditions (e.g.
    // CRNT.DEL-AGING > 1) - put back every time the grid opens, kept by "Clear all filters", not counted as the user's filters
    if (P.baseCf) { var bcf0 = P.baseCf() || {}; Object.keys(bcf0).forEach(function (k) { st.cf[k] = JSON.parse(JSON.stringify(bcf0[k])); }); }
    // P.forceHid (opt-in, 01-Dec-2026): columns a view always hides (1) or always shows (0), set every time the grid opens
    if (P.forceHid) { var fh0 = P.forceHid() || {}; Object.keys(fh0).forEach(function (k) { if (fh0[k]) st.hid[k] = 1; else delete st.hid[k]; }); }
    if (P.dropFilters) (P.dropFilters() || []).forEach(function (k) { delete st.filters[k]; });   // 01-Dec-2026
    // P.ensureFilters (opt-in, 01-Dec-2026): slicer picks a view always opens with (e.g. STD DEGREE = > 1, shown active)
    if (P.ensureFilters) { var ef0 = P.ensureFilters() || {}; Object.keys(ef0).forEach(function (k) { if (LV[k]) st.filters[k] = ef0[k].slice(); }); }
    // GROUP BY BY DEFAULT (26-Nov-2026, user: "by default set group by, do not see duplicate records again"): a page with
    // P.groupDefault (Planning) opens its Detail view grouped by the whole drill path - one row per path value, never the
    // raw grain rows (store x maj-cat x MONTH, which repeat a store); Filter rows still works when picked, until reload
    if (P.groupDefault && st.view === "detail" && st.gmode === "filter" && !st.gbs && !st.gbp && !st.gbt) { st.gmode = "group"; st.dgk = st.levels.slice(); st.dstack = []; }
    var INIT_OPEN = Array.isArray(saved.topen) ? saved.topen : null;
    st.pmode = st.gmode;
    // THE PICK (ALL-GRID): one value always in force, kept apart from the slicers and added to every request's filters
    var PICK = meta.pick || null, PICKOPT = {};
    if (PICK) {
      PICK.options.forEach(function (o) { PICKOPT[o.value] = o.label; });
      if (!PICKOPT[st.pick]) st.pick = PICK.default;
      if (LV.GV) LV.GV.label = PICKOPT[st.pick];
      // MULTI PICK (17-Nov-2026, user: several ARS sessions at once in the allocation reports): the server marks the pick
      // "multi"; st.picks = the ticked values (options' order), st.pick = the first of them (row keys, titles)
      var saved0 = M.store.get(P.stateKey, {}) || {};
      st.picks = PICK.multi ? (Array.isArray(saved0.picks) ? saved0.picks : [st.pick]).filter(function (v) { return PICKOPT[v]; }) : null;
      if (PICK.multi && !st.picks.length) st.picks = [st.pick];
      if (PICK.multi) st.pick = st.picks[0];
    }
    function pickVals() { return PICK && PICK.multi && st.picks && st.picks.length ? st.picks.slice() : [st.pick]; }
    function pickLabel() { var v = pickVals(); return v.length === 1 ? PICKOPT[v[0]] : v.length + " sessions (" + v.map(function (x) { return String(PICKOPT[x]).split(" ")[0]; }).join(", ") + ")"; }
    function F(f) { var o = Object.assign({}, f || st.filters); if (PICK) o[PICK.key] = pickVals(); return o; }
    if (!st.levels.length) st.levels = meta.presets.store.filter(function (k) { return LV[k]; });
    Object.keys(st.filters).forEach(function (k) { if (!LV[k]) delete st.filters[k]; });
    function persist() { M.store.set(P.stateKey, { pick: st.pick, levels: st.levels, unit: st.unit, qunit: st.qunit, tunit: st.tunit, tfmt: st.tfmt, heat: st.heat, filters: st.filters, sort: st.sort, desc: st.desc,
      order: st.order, widths: st.widths, frozen: st.frozen, cf: st.cf, mw: st.mw, fm: st.fm, view: st.view, frozenInit: true, icons: st.icons, myLayout: st.myLayout, tsel: st.tsel, psel: st.psel, fopen: st.fopen, tbHide: st.tbHide, ocl: st.ocl, gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, preset: st.preset, pLay: st.pLay, dstack: st.dstack,
      dgk: st.dgk, focus: st.focus, topen: openList(), fmt: st.fmt, outline: st.pLay && OUT ? OUT : undefined, tdown: st.tdown, mA: st.mA, mB: st.mB, pmx: st.pmx, rowh: st.rowh, period: st.period, pcols: st.pcols, groups: st.groups, hid: st.hid, calcs: st.calcs, picks: st.picks, tmon: st.tmon, ldOn: st.ldOn });
      drawSummary(); }

    // the columns everyone sees: the admin's list and names, in the catalogue's order, each with its group label
    var CFG = {}; (meta.config && meta.config.cols || []).forEach(function (c) { CFG[c] = 1; });
    // PRESET COLUMNS (12-Nov-2026, user: "copy the columns each report selects"): a preset with its own value columns
    // shows those (the store / product columns stay the admin's) and every request carries them, so the server works
    // them out. CFG stays the admin's set - the "for everyone" dialogs never save a preset's columns for everyone.
    // 12-Nov-2026: also a viewer's own columns without a preset ("+ Add a column" on a heading, non-admin)
    var PCOLS_ON = !!(st.pcols && st.pcols.length), CFGV = CFG;
    if (PCOLS_ON) { CFGV = {}; Object.keys(CFG).forEach(function (k) { if (k.indexOf("_d_") === 0) CFGV[k] = 1; }); st.pcols.forEach(function (k) { CFGV[k] = 1; }); }
    function PCN() { return PCOLS_ON ? st.pcols : undefined; }
    function PC(b) { if (PCOLS_ON) b.cols = st.pcols; var q = typeof CQ === "function" ? CQ() : null; if (q) b.calcs = q; return b; }
    var NAMES = (meta.config && meta.config.labels) || {};
    // SHORT NAMES on screen (planner style - TD S-V, L7D GM%, 0001 STK-Q, GA-DESC…); the full name is the heading's
    // tooltip and stays in the Columns picker. A name an admin gave a column always wins.
    var WIN_S = { TD: "TD", MTD: "MTD", QTR: "QTR", LAST_7DAYS: "L7D", LAST_4WEEK: "L4W", YTD: "YTD", LAST_6MONTH: "L6M", LYSP_MONTH: "LYSP-M", LYSP_SSN: "LYSP-S", RANGE: "RNG", L7D: "L7D", L30D: "L30D" };
    var MEAS_S = { SALE_V: "S-V", SALE_Q: "S-Q", GM_V: "GM-V", DISCOUNT_V: "DISC-V", GM_PCT: "GM%", DISC_PCT: "DISC%", ST_PCT: "ST%", ACH_PCT: "ACH%",
      SALE_PLAN_V: "PLN-V", SALE_PLAN_Q: "PLN-Q", AVG_SALE_V: "AVG-S-V", AVG_SALE_Q: "AVG-S-Q", AVG_GM_V: "AVG-GM", AVG_STK_V: "AVG-STK-V", AVG_STK_Q: "AVG-STK-Q",
      AVG_AREA: "AVG-AREA", SALE_PSF: "S-PSF", GP_PSF: "GP-PSF", STK_PSF: "STK-PSF", STR: "STR", ACT_SALE_V: "ACT-S-V", ACT_SALE_Q: "ACT-S-Q", ACT_GM_VAL: "ACT-GM",
      ACT_AVG_STK_V: "ACT-STK-V", ACT_AVG_STK_Q: "ACT-STK-Q", LYSP_SALE_V: "LYSP-S-V", LYSP_SALE_Q: "LYSP-S-Q", LYSP_GM_VAL: "LYSP-GM", LYSP_AVG_STK_V: "LYSP-STK-V",
      LYSP_AVG_STK_Q: "LYSP-STK-Q", LYSM_SALE_V: "LYSM-S-V", LYSM_SALE_Q: "LYSM-S-Q", LYSM_GM_VAL: "LYSM-GM", LYSM_AVG_STK_V: "LYSM-STK-V", LYSM_AVG_STK_Q: "LYSM-STK-Q",
      GR_LYSP: "GR%-LYSP", GR_LYSM: "GR%-LYSM", GMROI: "GMROI", SALE_BGT_V: "BGT-V", SALE_BGT_Q: "BGT-Q", GANDOLA: "GND", DISPLAY: "DISP", DISPLAY_V: "DISP-V", TRANSFER_QTY: "TRF-Q",
      PURCHASE_QTY: "PUR-Q", MODEL_FIX: "MDL-FIX", AUTO_FIX: "AUTO-FIX", CURR_FIX: "CUR-FIX", CURR_DISP_Q: "CUR-DISP-Q", AUTO_DISP_Q: "AUTO-DISP-Q", BGT_DISP_Q: "BGT-DISP-Q",
      DISP_GAP_Q: "DISP-GAP-Q", DISP_GAP_PCT: "DISP-GAP%", BGT_SALE_Q: "BGT-S-Q", BGT_SALE_V: "BGT-S-V", AUTO_SALE_Q: "AUTO-S-Q", AUTO_SALE_V: "AUTO-S-V" };
    var X_S = { X__COVER: "COVER-D", X__PO_PEND_Q: "PO-PEND-Q", X__PO_PEND_V: "PO-PEND-V", X__ST_FIRST_GRC_DAYS: "AGE-ST", X__ST_LAST_GRC_DAYS: "DSL-GRC-ST",
      X__F_GRC_DAYS: "AGE-ART", X__L_GRC_DAYS: "DSL-GRC" };
    var MON3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    function dash(x) { return String(x).replace(/_/g, "-"); }
    function shortOf(id, label) {
      var m;
      if (X_S[id]) return X_S[id];
      // 23-Nov-2026: a linked column (K__<SRC>__<its id>) is named as its own explorer names it - checked before K_… below,
      // which would otherwise read "K__START__…__STOCK_V" as a stock column called "-START-…"
      if ((m = id.match(/^K__[A-Za-z0-9_]+?__(.+)$/))) return shortOf(m[1], label);
      if ((m = id.match(/^J_(.+)$/))) return shortOf(m[1], label) + "-MJ";   // a store x maj-cat value on an article row
      if ((m = id.match(/^K_(.+)__STOCK_([VQ])$/))) return (m[1] === "TOTAL_STORE_STOCK" ? "ST-TOT" : dash(m[1])) + " STK-" + m[2];
      if ((m = id.match(/^V_PV__(.+)$/))) return dash(m[1].replace("STORE_HUB_SIT", "SIT").replace("_DEL_PEND_PO", "_PO").replace(/_QTY$/, "_Q").replace(/_VAL$/, "_V"));
      if ((m = id.match(/^[LD]_(\d{4})(\d{2})__(.+)$/))) return MON3[Number(m[2]) - 1] + " " + (MEAS_S[m[3]] || dash(m[3]));
      if ((m = id.match(/^[SRXWP]_(.+?)__(.+)$/))) return (WIN_S[m[1]] || dash(m[1])) + " " + (MEAS_S[m[2]] || dash(m[2]));
      return label;
    }
    var DIM_S = { ST_CD: "ST-CD", ST_NM: "ST-NM", STORE_CODE: "ST-CD", STORE_NAME: "ST-NM", MAJ_CAT: "MJ", MJ: "MJ", GEN_ART_NUMBER: "GEN-ART", GEN_ART_DESC: "GA-DESC",
      ARTICLE_NUMBER: "ART", ARTICLE_DESC: "ART-DESC", NEW_COLOR_DESC: "NEW-CLR", NEW_SIZE_DESC: "NEW-SZ", COLOR: "CLR", SIZE_1: "SZ", SAP_COLOR: "CLR", SAP_SIZE: "SZ", COLOR_CODE: "CLR-CD", NEW_COLOR_CODE: "NEW-CLR-CD", MERGE_VENDOR_NAME: "VENDOR",
      MERGE_VENDOR_CODE: "VND-CD", ART_STATUS: "ART-ST", RDC_CD: "RDC", RDC_NM: "RDC-NM", ZONE_RETAIL: "ZONE-R", MC_CODE: "MC", MC_DESC: "MC-DESC",
      M_FAB_MAIN_MVGR_1: "FAB-1", M_FAB_MAIN_MVGR_2: "FAB-2", SLOC_DESC: "SLOC-NM", GRID_VAL: "GRID", LEG: "SRC-NM" };
    function dimShort(k) { return DIM_S[k] || dash(String(k).replace(/^M_/, "")); }
    // LINKED COLUMNS (23-Nov-2026): columns of OTHER explorers offered here. /meta appends their groups after the report's
    // own, each with src {key, name} and the group name "↗ <Source name> · <family>"; their ids start K__<SRCKEY>__.
    // meta.links: [{src, name, as_of, status}] - how fresh each source is. The ids behave like any other column id; only
    // the pickers (a Source switch), the heading (a ↗ marker + "From … · as of …") and the Column family list group them.
    // (lk, not src, on a column: c.src is already the dimension key of a store / product column.)
    var LINKS = {}, SRCS = [], SRCBY = {};
    (meta.links || []).forEach(function (l) { if (l && l.src) LINKS[l.src] = l; });
    function addSrc(key, name) { if (!key || SRCBY[key]) return; SRCBY[key] = { key: key, name: name || (LINKS[key] && LINKS[key].name) || key, mk: "" }; SRCS.push(SRCBY[key]); }
    // COARSER LINKS (23-Nov-2026, Display / Sales Gap into ST-ARTICLE): a group may carry src.level - "parent" (the store x
    // maj-cat figure on every finer row, group "⤓ Display / Sales Gap · <family>") or "alloc" (that figure split by sale
    // share, "⤓ Display / Sales Gap · Split by sale share"); no level = an ordinary linked group ("↗ …"). The marker is
    // never hard-coded: it is whatever comes before "<source name> · " in the group name (MKS, longest first), and the
    // level comes from src.level of the group (LKLV, by group name) - see lvOf for family / heading strings
    var MKS = ["↗"], LKLV = {}, LKMK = {};
    meta.columns.forEach(function (g) {
      if (!g.src || !g.src.key) return;
      addSrc(g.src.key, g.src.name);
      var s = SRCBY[g.src.key], gl = String(g.group || ""), j = gl.indexOf(s.name + " · "), mk = j > 0 ? gl.slice(0, j).trim() : "↗", lv = g.src.level || "";
      if (mk && MKS.indexOf(mk) < 0) MKS.push(mk);
      LKLV[gl] = lv;
      var km = g.src.key + "|" + mk; LKMK[km] = LKMK[km] === undefined || LKMK[km] === lv ? lv : null;   // null: two levels share the marker
      if (!s.mk || (lv && !s.lvd)) { s.mk = mk; if (lv) s.lvd = 1; }   // the source's marker (chips): its levelled groups' first
    });
    MKS.sort(function (a, b) { return b.length - a.length; });
    var SRCL = SRCS.slice().sort(function (a, b) { return b.name.length - a.name.length; });   // "Display / Sales Gap" before "Display"
    function srcName(key) { return SRCBY[key] ? SRCBY[key].name : (LINKS[key] && LINKS[key].name) || String(key || ""); }
    function srcMk(key) { return (SRCBY[key] && SRCBY[key].mk) || "↗"; }
    function srcDay(iso) { var m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? m[3] + "-" + MON3[Number(m[2]) - 1].charAt(0) + MON3[Number(m[2]) - 1].slice(1).toLowerCase() + "-" + m[1] : ""; }
    function srcState(key) {
      var s = String((LINKS[key] || {}).status || "OK").toUpperCase();
      return s === "OK" ? "" : s === "BUILDING" ? " · being rebuilt - values may be missing" : s === "MISSING" ? " · not built yet - no values" : " · last build failed - values may be stale";
    }
    function srcTitle(key) { var d = srcDay((LINKS[key] || {}).as_of); return "From " + srcName(key) + (d ? " · as of " + d : "") + srcState(key); }
    // a level's small badge ("ST×MJ figure" / "split by sale"), its heading class and its tooltip line
    var LV_BADGE = { parent: "ST×MJ figure", alloc: "split by sale" }, LV_CLS = { parent: "sx-lkp", alloc: "sx-lka" };
    function lvBadge(lv) { return LV_BADGE[lv] ? el("span", { "class": "sx-lvb " + lv, text: LV_BADGE[lv] }) : null; }
    function lvTitle(key, lv) {
      var d = srcDay((LINKS[key] || {}).as_of), nm = srcName(key);
      if (lv === "parent") return "Store × maj-cat figure from " + nm + (d ? " · as of " + d : "") + " - the same on every article of that store × maj-cat; counted once per store × maj-cat in totals" + srcState(key);
      if (lv === "alloc") return nm + " figure split over the store × maj-cat's articles by sale share (L-7D sale; else L-4WK sale, stock, equal)" + (d ? " · as of " + d : "") +
        ". Short / excess: this group's own net gap inside one store × maj-cat; above that, the store × maj-cat gaps added up." + (srcState(key) ? "\n" + srcState(key).slice(3) : "");
      return srcTitle(key);
    }
    // the level of a linked group / family / "family · sub-heading" string: the exact group name first, then the families
    // made from the groups (famOf renames, e.g. "Sale plan" -> "Sale Plan"), then the marker if only one level uses it
    var FAMLV = null;
    function lvOf(gl, key, mk) {
      if (LKLV[gl] !== undefined) return LKLV[gl];
      if (!FAMLV && typeof FAM_MAP !== "undefined" && FAM_MAP) {
        FAMLV = {};
        meta.columns.forEach(function (g) { if (!g.src || !g.src.key) return; var x = famOf(g.group); FAMLV[x.fam] = LKLV[g.group]; FAMLV[x.fam + (x.head ? " · " + x.head : "")] = LKLV[g.group]; });
      }
      if (FAMLV && FAMLV[gl] !== undefined) return FAMLV[gl];
      return LKMK[key + "|" + mk] || "";
    }
    // "↗ ST-ARTICLE Explorer · Sale · MTD" -> {key, name, rest: "Sale · MTD", mk: "↗", lv: ""};
    // "⤓ Display / Sales Gap · Split by sale share" -> {…, mk: "⤓", lv: "alloc"}; null for the report's own groups
    function linkSplit(gl) {
      gl = String(gl || ""); var mk = null, i;
      for (i = 0; i < MKS.length; i++) if (gl.indexOf(MKS[i] + " ") === 0) { mk = MKS[i]; break; }
      if (!mk) return null;
      var body = gl.slice(mk.length + 1), r = null;
      for (i = 0; i < SRCL.length && !r; i++) { var p = SRCL[i].name + " · "; if (body.indexOf(p) === 0 || body === SRCL[i].name) r = { key: SRCL[i].key, name: SRCL[i].name, rest: body.slice(p.length) }; }
      if (!r) { var j = body.indexOf(" · "); r = j < 0 ? { key: "", name: body, rest: "" } : { key: "", name: body.slice(0, j), rest: body.slice(j + 3) }; }
      r.mk = mk; r.lv = lvOf(gl, r.key, mk);
      return r;
    }
    function lkOfGroup(g) { var x = g.src && g.src.key ? linkSplit(g.group) : null; return { lk: g.src && g.src.key ? g.src.key : null, lv: g.src && g.src.key ? g.src.level || "" : "", mk: g.src && g.src.key ? (x && x.mk) || srcMk(g.src.key) : "" }; }
    var COLS = [];
    meta.columns.forEach(function (g) { g.cols.forEach(function (c) { if (CFGV[c.id]) COLS.push({ k: c.id, l: NAMES[c.id] || shortOf(c.id, c.label), base: c.label, f: (P.fmtOver && P.fmtOver[c.id]) || c.fmt, gl: g.group, qu: P.qtyIds && P.qtyIds.indexOf(c.id) >= 0 ? 1 : 0, lk: lkOfGroup(g).lk, lv: lkOfGroup(g).lv, lmk: lkOfGroup(g).mk }); }); });   // 23-Nov-2026: lmk, not mk - m.mk is time-down's key (TDN.MK)
    // MONTH COLUMNS (10-Nov-2026): the month-wise families (Plan Store Live, Disp vs Sale) show as TWO columns per
    // measure - M1 and M2 - each with a month picker in its heading (CM, NM, LM... from the as-of month, rolling over by
    // themselves). They are columns like any other: under a custom heading (which then names the month), sorted,
    // filtered, formatted, moved, exported. Their values are the picked month's column, which the server sends for
    // every month of a ticked measure. The month-by-month columns themselves are not shown.
    var SLOTS = [["M1", "mA"], ["M2", "mB"]], SLOTMK = {}, SLOTCOLS = [];
    // FIXED MONTHS (20-Nov-2026, user on the PR-PO report: "require CM, CM+1 - like this, not a dropdown"): P.fixedSlots -
    // M1 is always CM and M2 always CM+1 (rolling over by themselves), named in the heading the way the pending-by-month
    // columns are ("CM NOV-26 INT-PR-Q (MJ)", "CM+1 DEC-26 …"), with no month picker
    var FIXTAG = {};
    if (P.fixedSlots) {
      st.mA = "r:0"; st.mB = "r:1";
      var fy = Number(String((meta.ready && meta.ready.as_of) || "").slice(0, 4)), fm = Number(String((meta.ready && meta.ready.as_of) || "").slice(5, 7));
      var PMX = (st.pmx || []).map(Number).filter(function (n) { return n >= 2 && n <= 11; }).sort(function (x, y) { return x - y; });
      PMX.forEach(function (n) { SLOTS.push(["X" + n, "x" + n]); st["x" + n] = "r:" + n; });
      if (fy && fm) [0, 1].concat(PMX).forEach(function (n) { var mm = (fm - 1 + n) % 12, yy = fy + Math.floor((fm - 1 + n) / 12);
        FIXTAG[n === 0 ? "mA" : n === 1 ? "mB" : "x" + n] = (n ? "CM+" + n + " " : "CM ") + ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][mm] + "-" + String(yy).slice(2); });
    }
    COLS.forEach(function (c) { var m = c.k.match(/^((?:J_)?[LDU])_\d{6}__(.+)$/); if (m && !SLOTMK[m[1] + "__" + m[2]]) SLOTMK[m[1] + "__" + m[2]] = c; });
    SLOTS.forEach(function (sl, si) {
      Object.keys(SLOTMK).forEach(function (mk) {
        var c = SLOTMK[mk], k = sl[0] + "__" + mk, sh = String(c.l).replace(/^[A-Z]{3} /, "");
        var sc = { k: k, l: NAMES[k] || (FIXTAG[sl[1]] || sl[0]) + " " + sh, base: c.base, f: c.f, gl: String(c.gl).replace(/ · [A-Z][a-z]{2} \d{4}$/, "") + " · Month " + (si + 1), slot: sl[1], smk: mk };
        COLS.push(sc); SLOTCOLS.push(sc);
      });
    });
    if (P.fixedSlots && (st.pmx || []).length && Array.isArray(st.order)) Object.keys(SLOTMK).forEach(function (mk) {
      var i = st.order.indexOf("M2__" + mk); if (i < 0) return;
      var add = (st.pmx || []).slice().sort(function (x, y) { return x - y; }).map(function (n) { return "X" + n + "__" + mk; }).filter(function (k) { return st.order.indexOf(k) < 0; });
      st.order.splice.apply(st.order, [i + 1, 0].concat(add));
    });
    // CALCULATED + BLANK COLUMNS (12-Nov-2026, user: "add blank column or BODMAS calculation"): the admin's (config.calcs,
    // for everyone) and the viewer's own (st.calcs, kept with a preset; an own one with an admin id overrides it).
    // A calculated column is worked out by the server (engine _calc_terms) from the formula - {column id}, numbers,
    // + - * / and brackets - so sort, filters, totals and Excel all use it. A blank column has a heading and no values.
    var CALC_ADMIN = (meta.config && Array.isArray(meta.config.calcs)) ? meta.config.calcs : [];
    function calcDefs() {
      var own = st.calcs || [], ids = {}; own.forEach(function (d) { ids[d.id] = 1; });
      return CALC_ADMIN.filter(function (d) { return !ids[d.id]; }).concat(own);
    }
    calcDefs().forEach(function (d) {
      if (/^C_/.test(d.id)) COLS.push({ k: d.id, l: d.name || "Calc", base: "Calculated", f: d.f || "x", gl: "Custom · Calculated", calc: d });
      else if (/^B_/.test(d.id)) COLS.push({ k: d.id, l: d.name || "", base: "Blank column", f: "x", gl: "Custom · Blank", blank: d });
    });
    var COLBY = {}; COLS.forEach(function (c) { COLBY[c.k] = c; });
    // a formula as words: {S_TD__SALE_V} -> TD S-V, * -> ×, / -> ÷
    function calcText(expr) {
      return String(expr || "").replace(/\{([A-Za-z0-9_]+)\}/g, function (_x, k) { return COLBY[k] ? COLBY[k].l : "?" + k + "?"; }).replace(/\*/g, "×").replace(/\//g, "÷");
    }
    COLS.forEach(function (c) { if (c.calc) c.base = "= " + calcText(c.calc.expr); });
    // what every request carries: the formulas with month (M1 / M2) columns turned into the real month column
    function CQ() {
      var out = [];
      COLS.forEach(function (c) { if (c.calc) out.push({ id: c.k, tot: calcTot(c.calc), expr: String(c.calc.expr || "").replace(/\{([A-Za-z0-9_]+)\}/g, function (_x, k) { return "{" + realKey(k) + "}"; }) }); });
      return out.length ? out : undefined;
    }
    // TOTAL ROWS OF A FORMULA COLUMN (20-Nov-2026, user: "set formula in column but in sub total / total showing zero"):
    // "sum" - the TOTAL / SUB TOTAL / subtotal is the sum of the rows below, as Excel's SUBTOTAL (MAX( x, 0 ), IF( … ));
    // "calc" - worked out again on the total's own figures (a ratio: GM / SALE). Not set: a ratio (a ÷, % or a % / days
    // column in it) works out again, anything else sums. The column's editor can change it.
    function calcAuto(expr) {
      var e = String(expr || ""), r = /[\/%]/.test(e.replace(/\{[A-Za-z0-9_]+\}/g, ""));
      e.replace(/\{([A-Za-z0-9_]+)\}/g, function (_x, k) { var c = COLBY[k]; if (c && (c.f === "p" || c.f === "d" || c.f === "x")) r = true; return ""; });
      return r ? "calc" : "sum";
    }
    function calcTot(d) { return d && (d.tot === "sum" || d.tot === "calc") ? d.tot : calcAuto(d && d.expr); }
    // the same check the server makes (engine _calc_sql): Excel's order - brackets, % ^, * /, + -, comparisons - and its
    // functions; "" when fine, else what is wrong
    var CALC_FN = { IF: [2, 3], IFERROR: [2, 2], AND: [1, 30], OR: [1, 30], NOT: [1, 1], ROUND: [1, 2], ROUNDUP: [1, 2], ROUNDDOWN: [1, 2],
      INT: [1, 1], ABS: [1, 1], SQRT: [1, 1], POWER: [2, 2], MOD: [2, 2], MIN: [1, 30], MAX: [1, 30], SUM: [1, 30], AVERAGE: [1, 30] };
    function calcCheck(expr) {
      // 23-Nov-2026: a column id may be up to 120 characters (linked ids carry a K__<SRC>__ prefix)
      var toks = [], re = /\s*(?:(\d+(?:\.\d+)?)|\{([A-Za-z0-9_]{1,120})\}|([A-Za-z][A-Za-z0-9_.]{0,20})|(<=|>=|<>|[-+*/^%(),=<>]))/y, pos = 0, src = String(expr || "");
      if (!src.trim()) return "Write a formula.";
      while (pos < src.length) {
        if (!src.slice(pos).trim()) break;
        re.lastIndex = pos; var mt = re.exec(src);
        if (!mt) return "Not understood near “" + src.slice(pos, pos + 12) + "”.";
        pos = re.lastIndex;
        if (mt[2] !== undefined) { var cc = COLBY[mt[2]]; if (!cc || cc.f === "t" || cc.calc || cc.blank) return "Unknown column {" + mt[2] + "}."; toks.push(["c"]); }
        else if (mt[3] !== undefined) { var fn = mt[3].toUpperCase(); if (!CALC_FN[fn]) return "Unknown function " + mt[3] + " - use " + Object.keys(CALC_FN).join(", ") + "."; toks.push(["f", fn]); }
        else if (mt[1] !== undefined) toks.push(["n", mt[1]]);
        else toks.push(["o", mt[4]]);
      }
      var i = 0, CMP = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1 };
      function pk() { return toks[i] || []; }
      function isO(v) { var t = pk(); return t[0] === "o" && t[1] === v; }
      function cmp() { add(); if (pk()[0] === "o" && CMP[pk()[1]]) { i++; add(); } }
      function add() { mul(); while (isO("+") || isO("-")) { i++; mul(); } }
      function mul() { pw(); while (isO("*") || isO("/")) { i++; pw(); } }
      function pw() { un(); while (isO("^")) { i++; un(); } }
      function un() { if (isO("-") || isO("+")) { i++; return un(); } prim(); while (isO("%")) i++; }
      function prim() {
        var t = toks[i++];
        if (!t) throw "The formula ends too early.";
        if (t[0] === "n" || t[0] === "c") return;
        if (t[0] === "f") {
          if (!isO("(")) throw t[1] + " needs brackets: " + t[1] + "( … ).";
          i++; var n = 0, first = i;
          if (!isO(")")) { cmp(); n++; while (isO(",")) { i++; cmp(); n++; } }
          if (!isO(")")) throw "A bracket of " + t[1] + " is not closed.";
          i++;
          var lim = CALC_FN[t[1]];
          if (n < lim[0] || n > lim[1]) throw t[1] + " takes " + (lim[0] === lim[1] ? lim[0] : lim[0] + " to " + lim[1]) + " values, separated by commas.";
          if (/^ROUND/.test(t[1]) && n === 2) { var d = toks.slice(first, i - 1), c = 0; while (d[c] && d[c][1] !== ",") c++; var dg = d.slice(c + 1); if (!(dg.length === 1 && dg[0][0] === "n") && !(dg.length === 2 && dg[0][1] === "-" && dg[1][0] === "n")) throw t[1] + "'s digits must be a plain number, e.g. " + t[1] + "(x, 1)."; }
          return;
        }
        if (t[0] === "o" && t[1] === "(") { cmp(); if (!isO(")")) throw "A bracket is not closed."; i++; return; }
        throw "Something is missing before “" + t[1] + "”.";
      }
      try { cmp(); } catch (er) { return String(er); }
      return i === toks.length ? "" : "Something is extra near “" + (toks[i][1] || "") + "”.";
    }
    // the real column behind a slot column (the server knows that one)
    function realKey(k) {
      var c = COLBY[k]; if (!c || !c.slot) return k;
      var ym = slotYM(st[c.slot]), i = c.smk.indexOf("__");
      return ym ? c.smk.slice(0, i) + "_" + ym + c.smk.slice(i) : k;
    }
    function slotVals(v) { if (v && SLOTCOLS.length) SLOTCOLS.forEach(function (c) { v[c.k] = v[realKey(c.k)]; }); return v; }
    function slotLabel(slot) { var ym = slotYM(st[slot]); return ym ? relTag(ymDiff(ASOF_YM, ym)) + " · " + ymLabel(ym) : "—"; }
    function monthsList() { return uniq(COLS.map(monOf).filter(Boolean)).sort(); }
    if (st.sort && st.sort !== "label" && !COLBY[st.sort] && st.sort.indexOf("_d_") !== 0 && !(P.drill && st.sort.indexOf("_lv_") === 0)) st.sort = null;   // a store / product column sort is kept (P.drill: a level sort too)
    // "_d_<column>" keys are the Detail view's store / product columns - kept, the view checks them itself
    Object.keys(st.cf).forEach(function (k) { if (!COLBY[k] && k.indexOf("_d_") !== 0) delete st.cf[k]; });
    Object.keys(st.frozen).forEach(function (k) { if (!COLBY[k] && k.indexOf("_d_") !== 0) delete st.frozen[k]; });
    // COLUMN ORDER, WIDTHS, FROZEN: the admin's layout (config.layout, saved for everyone) unless this viewer - not an
    // admin - moved things for themselves (myLayout), which stays theirs until "Reset to the standard layout".
    var LAY = (meta.config && meta.config.layout) || {};
    function useLayout(l) { st.order = (l.order || []).slice(); st.widths = Object.assign({}, l.widths || {}); st.frozen = Object.assign({}, l.frozen || {}); }
    st.myLayout = !meta.can.columns && !!saved.myLayout;
    // an admin who arranged the grid before the layout was shared: that arrangement (kept in this browser) becomes the
    // layout for everyone, once
    var adopt = meta.can.columns && !(LAY.order || []).length && (saved.order || []).length;
    useLayout(st.myLayout || st.pLay || adopt ? saved : LAY);
    if (!st.myLayout && !Object.keys(LAY.frozen || {}).length && !(LAY.order || []).length) st.frozen[P.frozen0] = 1;   // nothing set yet: the store column starts frozen
    // HEADINGS: the admin's own column groups, [{name, cols: [column ids]}], part of the layout everyone sees. A column
    // under a heading is shown beside the heading's other columns; a column under none shows as a plain column.
    var GRPS = JSON.parse(JSON.stringify(st.groups || LAY.groups || []));
    // OUTLINE (Excel's column grouping): {column id: 1} set by the admin (Format › Group), shown to everyone; which
    // groups a viewer has folded is theirs (st.ocl, kept in this browser)
    var OUT = Object.assign({}, (st.pLay && saved.outline) || LAY.outline || {});
    // P.oclDefault (opt-in, T&A GRC 19-Nov-2026): a viewer who never opened / folded a column group starts with all folded
    if (P.oclDefault && !saved.ocl) { var prevO = false; Object.keys(st.frozen || {}).concat(LAY.order || []).forEach(function (k) { var o = !!OUT[k]; if (o && !prevO) st.ocl[k] = 1; prevO = o; }); }
    // P.dividerBefore (opt-in, T&A GRC 19-Nov-2026, point 1a): a yellow divider before these columns
    var YDIV = {}; (P.dividerBefore || []).forEach(function (k) { YDIV[k] = 1; });
    var laySave = null;
    function layoutChanged() {
      if (st.preset || st.fmt) { st.pLay = true; persist(); presetNote(); return; }   // a preset's own layout
      if (meta.can.columns) {
        // an admin arranges the grid for everyone: saved a moment after the last change
        clearTimeout(laySave);
        laySave = setTimeout(function () {
          M.api("PUT", API + "/config", { layout: { order: st.order, frozen: st.frozen, widths: st.widths, groups: GRPS, outline: OUT } }).then(function (c) {
            LAY = c.layout || LAY; M.toast("Layout saved - everyone now sees the columns this way.", "ok");
          }, function (e) { M.toast("The layout could not be saved: " + e.message, "bad"); });
        }, 900);
      } else st.myLayout = true;
      persist();
    }
    if (adopt) layoutChanged();
    var TREE_W = 300, COL_W = 84;
    // shown order: frozen columns first, then the viewer's order, then anything new in the admin's catalogue order
    // TIME and PARAMETER of a value column, read off its group name: "Sale · TD" -> (Sale, TD), "Plan Store Live ·
    // Oct 2026" -> (Plan Store Live, Oct 2026), "Day-trend avg · L7D" -> (Day-trend avg, L7D), "Stock" -> (Stock, As of day)
    function colParam(c) { return famOf(c.gl).fam; }
    function colTime(c) { return famOf(c.gl).sub || "As of day"; }
    // the viewer's Time / Parameter picks narrow the admin's columns; store / product columns always show
    // a month-wise column's month (yyyymm), from its id: L_ / D_ (ST-MJ), J_L_ / J_D_ (ST-ARTICLE)
    function monOf(c) { var m = String(c.k || c).match(/^(?:J_)?[LDU]_(\d{6})__/); return m ? m[1] : null; }
    var ASOF_YM = String((meta.ready && meta.ready.as_of) || "").slice(0, 7).replace("-", "");
    function ymAdd(ym, n) { var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(4, 6)) - 1 + n; y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12; return String(y) + (mo < 9 ? "0" : "") + (mo + 1); }
    function ymDiff(a, b) { return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(4, 6)) - Number(a.slice(4, 6)); }
    function slotYM(v) { if (!v || !ASOF_YM) return null; var m = String(v).match(/^r:(-?\d+)$/); return m ? ymAdd(ASOF_YM, Number(m[1])) : null; }
    function relTag(n) { return n === 0 ? "CM" : n === 1 ? "NM" : n === -1 ? "LM" : "CM" + (n > 0 ? "+" : "") + n; }
    var MON3L = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    function ymLabel(ym) { return MON3L[Number(ym.slice(4, 6)) - 1] + " " + ym.slice(0, 4); }
    function isTxt(k) { if (k.indexOf("_d_") === 0) return true; for (var i = 0; i < COLS.length; i++) if (COLS[i].k === k) return COLS[i].f === "t"; return false; }
    function passTP(c) {
      // Parameter = the columns the viewer ticked (by family or custom heading); none ticked = all. Store / product
      // columns show unless the viewer ticked some of them under a custom heading - then only those
      var tp = st.psel.filter(isTxt);
      // P.gbFree (opt-in, 01-Dec-2026, ROLLING GAP ST-MJ - user: "no column locked in the drill, so I can hide / unhide"):
      // a drill-path column can be hidden too (the rows stay the same; only the column is not shown)
      // P.pickHid (opt-in, 03-Dec-2026, GRID PLAN MONTH VS AVG · DETAIL - user: "hide st_cd st_nm state rdc_cd on mrdc"): columns a
      // view hides while one pick value is in force (MRDC = company rows, the store columns are always CO there)
      if (P.pickHid && (P.pickHid(st.pick) || {})[c.k]) return false;
      if (c.gb) return !(P.gbFree && P.gbFree() && st.hid[c.k]);
      if (st.hid[c.k]) return false;
      if (c.calc || c.blank) return true;
      // month-wise: the M1 / M2 columns show (their months are picked in their headings), the month-by-month ones never
      if (c.slot) { var vp0 = st.psel.filter(function (k) { return !isTxt(k); }); return !vp0.length || vp0.indexOf(c.k) >= 0; }
      if (c.f !== "t" && monOf(c)) return false;
      if (c.f === "t") return !tp.length || tp.indexOf(c.k) >= 0;
      // P.monthPick (T&A 23-Nov-2026, Vaibhav point 6): only the delivery months the viewer picked; TOTAL always shows
      if (P.monthPick && st.tmon.length) { var tmm = String(c.k).match(/^M_(\d{6})__/); if (tmm && st.tmon.indexOf(tmm[1]) < 0) return false; }
      var vp = st.psel.filter(function (k) { return !isTxt(k); });
      return (!st.tsel.length || st.tsel.indexOf(colTime(c)) >= 0) && (!vp.length || vp.indexOf(c.k) >= 0);
    }
    function shownCols() {
      var pos = {}; st.order.forEach(function (k, i) { pos[k] = i; });
      var base = COLS.filter(passTP).map(function (c, i) { return { c: c, i: i }; }).sort(function (a, b) {
        var x = pos[a.c.k] !== undefined ? pos[a.c.k] : 1e6 + a.i, y = pos[b.c.k] !== undefined ? pos[b.c.k] : 1e6 + b.i; return x - y; }).map(function (x) { return x.c; });
      return applyGroups(base.filter(function (c) { return st.frozen[c.k]; })).concat(applyGroups(base.filter(function (c) { return !st.frozen[c.k]; })));
    }
    function headSlot(g) {
      if (g < 0 || !GRPS[g]) return "";
      var sl = uniq((GRPS[g].cols || []).map(function (k) { return COLBY[k] ? COLBY[k].slot || "" : ""; }));
      return sl.length === 1 && sl[0] ? " · " + slotLabel(sl[0]) : "";
    }
    // 18-Nov-2026 (user: "column headings are there but the report does not show them"): a heading may hold a month
    // column by its month (D_202611__MODEL_FIX, L_202611__SALE_BGT_V) or by a slot (M1__L__X) - the grid shows month
    // columns as the M1 / M2 slots, so a month column also matches its measure's M1 / M2 columns (an exact id wins)
    function mkOf(k) { var m = String(k).match(/^M[12]__((?:J_)?[LDU])__(.+)$/) || String(k).match(/^((?:J_)?[LDU])_\d{6}__(.+)$/); return m ? m[1] + "__" + m[2] : null; }
    function groupOf(k) {
      for (var i = 0; i < GRPS.length; i++) if ((GRPS[i].cols || []).indexOf(k) >= 0) return i;
      var mk = mkOf(k);
      if (mk) for (var j = 0; j < GRPS.length; j++) if ((GRPS[j].cols || []).some(function (c) { return mkOf(c) === mk; })) return j;
      return -1;
    }
    // a heading's columns side by side: each heading's columns move up to where its first column stands
    // SUB-HEADINGS (13-Nov-2026): every heading entry under the same top name ("SALE V", "SALE V / TD", "SALE V / MTD")
    // moves up together - each sub-heading's columns side by side, the sub-headings in the order their first column stands
    function topOf(g) { return String(GRPS[g].name).split(" / ")[0].trim().toLowerCase(); }
    function applyGroups(list) {
      if (!GRPS.length) return list;
      var out = [], done = {}, gOf = list.map(function (c) { return groupOf(c.k); });
      list.forEach(function (c, i) {
        var g = gOf[i];
        if (g < 0) { out.push(c); return; }
        var tp = topOf(g);
        if (done[tp]) return;
        done[tp] = 1;
        // (13-Nov-2026, user: "move a sub-heading to the start or between the columns"): the heading's own columns keep
        // their places; a sub-heading's columns stand together where its first column is - so a sub-heading can sit
        // first, last or between the heading's own columns
        var subDone = {};
        list.forEach(function (x, j) {
          var h = gOf[j];
          if (h < 0 || topOf(h) !== tp) return;
          if (String(GRPS[h].name).indexOf(" / ") < 0) { out.push(x); return; }
          if (subDone[h]) return;
          subDone[h] = 1;
          list.forEach(function (y, q) { if (gOf[q] === h) out.push(y); });
        });
      });
      return out;
    }
    // HEADING TIERS: a heading named "BLOCK / SUB-BLOCK" stands over its columns in two rows (the MR-ST-ART template's
    // block › sub-block › column); a plain name is one row
    function tiersOf(k) { var g = groupOf(k); return g < 0 ? [] : String(GRPS[g].name).split(" / ").map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 2); }
    // a block = the columns under the same top heading; each block after the first starts with the yellow separator
    function blockStarts(cs) {
      var out = {}, prev = null;
      if (P.dividerBefore) return out;   // T&A GRC (19-Nov-2026): only the MIS Excel's own yellow columns, P.dividerBefore
      cs.forEach(function (m, i) { var g = groupOf(m.k), top = g < 0 ? "c:" + m.k : "g:" + (tiersOf(m.k)[0] || g);
        if (i && top !== prev && (g >= 0 || groupOf(cs[i - 1].k) >= 0)) out[m.k] = 1; prev = top; });
      return out;
    }
    // OUTLINE: runs of grouped columns in the order shown; a folded run's columns are left out; its [+] / [-] sits over
    // the first column after it (Excel's "summary columns to the right")
    function outlineOf(cs) {
      var runs = [], cur = null;
      cs.forEach(function (m) { if (OUT[m.k]) { if (!cur) { cur = { keys: [] }; runs.push(cur); } cur.keys.push(m.k); } else cur = null; });
      var hide = {};
      runs.forEach(function (r) { r.id = r.keys[0]; r.closed = !!st.ocl[r.id]; if (r.closed) r.keys.forEach(function (k) { hide[k] = 1; }); });
      var vis = cs.filter(function (m) { return !hide[m.k]; }), at = {};
      runs.forEach(function (r) {
        var i = cs.map(function (m) { return m.k; }).indexOf(r.keys[r.keys.length - 1]), nxt = null, j;
        // P.olLeft (T&A GRC 26-Nov-2026, testing: "the line is incomplete when a group is expanded"): the [+] / [-] sits on
        // the column just BEFORE the group (Excel's summary-to-the-left) and its line runs from the button across the group
        if (P.olLeft) for (j = cs.map(function (m) { return m.k; }).indexOf(r.keys[0]) - 1; j >= 0 && !nxt; j--) if (!hide[cs[j].k]) nxt = cs[j].k;
        for (j = i + 1; j < cs.length && !nxt; j++) if (!hide[cs[j].k]) nxt = cs[j].k;
        if (!nxt) for (j = cs.map(function (m) { return m.k; }).indexOf(r.keys[0]) - 1; j >= 0 && !nxt; j--) if (!hide[cs[j].k]) nxt = cs[j].k;
        r.sum = nxt; if (nxt) (at[nxt] = at[nxt] || []).push(r);
      });
      return { vis: vis, runs: runs, at: at, hide: hide };
    }
    function setRuns(runs, closed) { runs.forEach(function (r) { if (closed) st.ocl[r.id] = 1; else delete st.ocl[r.id]; }); persist(); redraw(); }
    // the header: the outline bar (when there are groups), the heading tiers, then the columns - each column's own cell
    // spans down to the last heading row. Sticky offsets are set once the table is on screen (fixHeadTops).
    function buildHead(cs, lefts, lastFrz, firstTh, extraCls, OL) {
      var thead = el("thead"), T = cs.map(function (m) { return tiersOf(m.k); });
      var D = T.reduce(function (a, t) { return Math.max(a, t.length); }, 0), rows = [], firsts = [].concat(firstTh || []), blk = blockStarts(cs);
      if (OL && OL.runs.length) {
        var olr = el("tr", { "class": "sx-olr" }), lv = el("div", { "class": "lv" }), olThs = [];
        [["1", "Fold every group (Excel level 1)", true], ["2", "Open every group (level 2)", false]].forEach(function (b) {
          var x = el("button", { type: "button", title: b[1], "aria-label": b[1], text: b[0] }); x.addEventListener("click", function () { setRuns(OL.runs, b[2]); }); lv.appendChild(x); });
        olr.appendChild(el("th", { colspan: String(Math.max(1, firsts.length)), style: { position: "sticky", left: "0px", zIndex: "6" } }, [lv]));
        if (!firsts.length) olr.firstChild.colSpan = 1;
        cs.forEach(function (m, i) {
          var inRun = OUT[m.k] && !OL.hide[m.k], next = cs[i + 1], ends = inRun && (!next || !OUT[next.k]);
          var opensHere = P.olLeft && (OL.at[m.k] || []).some(function (r) { return !r.closed; });
          var th = el("th", { "class": (inRun ? "ol-in" : "") + (opensHere ? " ol-start" : ""), style: st.frozen[m.k] ? { position: "sticky", left: lefts[m.k] + "px", zIndex: "5" } : null });
          (OL.at[m.k] || []).forEach(function (r) {
            var b = el("button", { type: "button", text: r.closed ? "+" : "−", title: (r.closed ? "Show " : "Hide ") + r.keys.length + " grouped column" + (r.keys.length === 1 ? "" : "s"), "aria-label": r.closed ? "Expand group" : "Collapse group" });
            b.addEventListener("click", function (e) { e.stopPropagation(); setRuns([r], !r.closed); });
            th.appendChild(b);
          });
          olr.appendChild(th); olThs.push(th);
        });
        // P.olLeft (26-Nov-2026, Pinku's picture "fix expand line full when user expand column"): after an OPEN group the line
        // keeps going over the next ungrouped columns until it meets the next [+] / [-] - one joined line, no gap. With no
        // button further right, it stops where the group ends.
        if (P.olLeft) {
          var carry = false;
          olThs.forEach(function (th, i) {
            var hasBtn = !!th.querySelector("button"), isOpen = th.classList.contains("ol-in") || th.classList.contains("ol-start");
            if (carry && !isOpen) {
              var later = false; for (var j = i; j < olThs.length && !later; j++) if (olThs[j].querySelector("button")) later = true;
              if (later) th.classList.add("ol-in"); else carry = false;
            }
            if (carry && th.classList.contains("ol-start")) th.classList.add("ol-in");   // runs into the next open group's [-]
            if (hasBtn && !th.classList.contains("ol-start")) carry = false;
            else if (isOpen) carry = true;
          });
        }
        if (!firsts.length) olr.removeChild(olr.firstChild), olr.firstChild && olr.firstChild.insertBefore(lv, olr.firstChild.firstChild);
        thead.appendChild(olr);
      }
      for (var r = 0; r <= D; r++) rows.push(el("tr"));
      firsts.forEach(function (f) { f.rowSpan = D + 1; rows[0].appendChild(f); });
      var cells = cs.map(function (m, i) {
        var frz = st.frozen[m.k], fc = (frz ? "frz" + (m.k === lastFrz ? " last" : "") : "") + (extraCls ? extraCls(m) : "") + (blk[m.k] ? " sx-blk" : "") + (YDIV[m.k] ? " sx-ydiv" : "");
        var cell = headCell(m, i, fc, frz ? lefts[m.k] : null); cell.rowSpan = D + 1 - T[i].length; return cell;
      });
      for (r = 0; r <= D; r++) {
        var run = null;
        cs.forEach(function (m, i) {
          var t = T[i], frz = !!st.frozen[m.k];
          if (r < t.length) {
            var key = t.slice(0, r + 1).join(" / ");   // same text = one merged heading, even across two heading entries
            if (run && run.key === key && run.frz === frz) run.th.colSpan += 1;
            else {
              run = { key: key, frz: frz, th: el("th", { "class": "grp" + (frz ? " frz" : "") + (blk[m.k] ? " sx-blk" : ""), colspan: "1", text: t[r] + (r === t.length - 1 ? headSlot(groupOf(m.k)) : ""), title: t.slice(0, r + 1).join(" › "), style: frz ? { left: lefts[m.k] + "px" } : null }) };
              rows[r].appendChild(run.th); headDrop(run.th, groupOf(m.k), t.slice(0, r + 1)); headEdit(run.th, t.slice(0, r + 1)); headDrag(run.th, t.slice(0, r + 1));
            }
          } else { run = null; if (r === t.length) rows[r].appendChild(cells[i]); }
        });
      }
      rows.forEach(function (tr) { if (tr.cells.length) thead.appendChild(tr); });
      return thead;
    }
    // sticky tops: each heading row sits under the rows above it
    // FREEZE ROWS (17-Nov-2026): the TOTAL / SUB TOTAL rows stay under the headings while the rows scroll (on by default)
    var TOTFRZ = { on: (function () { try { return localStorage.getItem("sx.totfrz") !== "0"; } catch (e) { return true; } })() };
    function totTops(table) {
      var h = table.tHead ? table.tHead.getBoundingClientRect().height : 0, top = h;
      [].forEach.call(table.querySelectorAll("tr.sx-tot,tr.sx-afr"), function (tr) {
        [].forEach.call(tr.children, function (td) { td.style.top = TOTFRZ.on ? top + "px" : ""; });
        top += tr.getBoundingClientRect().height;
      });
    }
    function fixHeadTops(table) {
      var top = 0;
      [].forEach.call(table.tHead ? table.tHead.rows : [], function (tr) {
        [].forEach.call(tr.cells, function (c) { c.style.top = top + "px"; }); top += tr.offsetHeight; });
    }
    function widthOf(k) { return st.widths[k] || (k === "_tree" ? TREE_W : k.indexOf("_lv_") === 0 ? 130 : COL_W); }
    function svg(d, size) {
      var s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2");
      s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); s.setAttribute("width", size || 13); s.setAttribute("height", size || 13); s.setAttribute("aria-hidden", "true");
      var p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", d); s.appendChild(p); return s;
    }
    var PIN = "M9 3h6 M10 3v6l-3 4h10l-3-4V3 M12 13v8", GRIP = "M9 6h.01 M15 6h.01 M9 12h.01 M15 12h.01 M9 18h.01 M15 18h.01";
    function isFlat() { return st.view === "detail" && st.gmode !== "drill"; }
    function cfServer() {
      // a filter on a store / product column applies only in the Detail view, and only while that column is shown
      // ticked values ("in") are row values of the Detail view: in the Tree, whose rows are totals, they do not apply
      return Object.keys(st.cf).filter(function (k) { return (k.indexOf("_d_") !== 0 || (isFlat() && colByKey(k))) && (isFlat() || (st.cf[k].op !== "in" && st.cf[k].op !== "nin")); }).map(function (k) {
        var f = st.cf[k];
        if (f.op === "in" || f.op === "nin") return { col: k.indexOf("_d_") === 0 ? k.slice(3) : realKey(k), op: f.op, vals: f.vals || [] };
        return k.indexOf("_d_") === 0 ? { col: k.slice(3), op: f.op, v1: f.v1 } : { col: realKey(k), op: f.op, v1: f.r1, v2: f.r2 };
      });
    }
    function sortKey() { return st.sort && st.sort.indexOf("_d_") === 0 ? st.sort.slice(3) : st.sort ? realKey(st.sort) : st.sort; }

    // ── masthead ──
    var refBtn = el("button", { type: "button", "class": "btn", title: "Read the latest summary again" }, [M.icon("refresh", 15), "Refresh"]);
    var rebuildBtn = meta.can.rebuild && !P.readOnly ? el("button", { type: "button", "class": "btn", title: P.rebuildTitle }, [M.icon("gear", 15), "Rebuild"]) : null;
    var exportBtn = meta.can.export ? el("button", { type: "button", "class": "btn" }, [M.icon("down", 15), "Excel"]) : null;
    M.setHeader({ actions: [refBtn, rebuildBtn, exportBtn] });
    refBtn.addEventListener("click", function () {
      M.action(refBtn, "Reading…", function () { return M.get(API + "/meta?refresh=1").then(function () { M.go(location.pathname + location.search, true); }); }).catch(function () { /* toasted */ });
    });
    if (latest && (latest.status === "BUILDING" || latest.status === "REQUESTED")) {
      var poll = setInterval(function () {
        M.get(API + "/meta?refresh=1").then(function (m2) {
          if (!ctx.alive()) return;
          if (!m2.latest || (m2.latest.status !== "BUILDING" && m2.latest.status !== "REQUESTED")) {
            clearInterval(poll);
            M.toast(m2.latest && m2.latest.status === "OK" ? "The " + P.short + " table for " + m2.latest.as_of + " is ready." : "The rebuild finished: " + (m2.latest ? m2.latest.status : "?"), m2.latest && m2.latest.status === "OK" ? "ok" : "bad");
            M.go(location.pathname + location.search, true);
          }
        }, function () { /* keep polling */ });
      }, 60000);
      ctx.onLeave(function () { clearInterval(poll); });
    }
    if (rebuildBtn) rebuildBtn.addEventListener("click", function () {
      M.confirm(P.rebuildAsk[0], P.rebuildAsk[1], "Rebuild", false).then(function (ok) {
        if (!ok) return;
        M.action(rebuildBtn, "Asking…", function () { return M.post(API + "/rebuild", {}); }, function (r) { return r.queued ? "Rebuild requested - the worker starts it within a minute." : "A rebuild is already " + String(r.status).toLowerCase() + "."; }).catch(function () { /* toasted */ });
      });
    });

    var statusBox = el("div", { "class": "stack" });
    ctx.main.appendChild(statusBox);
    if (latest && (latest.status === "BUILDING" || latest.status === "REQUESTED"))
      statusBox.appendChild(el("div", { "class": "notice" }, [el("span", { "class": "spin" }), el("span", { text: (latest.status === "BUILDING" ? "Building the table for " + latest.as_of + " (started " + String(latest.started_at || "").replace("T", " ").slice(0, 16) + " IST)" : "A rebuild was requested by " + (latest.requested_by || "an admin")) + ". The tree keeps showing " + (ready ? ready.as_of : "nothing") + " until it is done." })]));
    if (latest && latest.status === "FAILED")
      statusBox.appendChild(el("div", { "class": "notice warn" }, [M.icon("info", 16), el("span", { text: "The last rebuild (" + (latest.as_of || "") + ") failed: " + String(latest.error || "").slice(0, 300) + (ready ? " - still showing " + ready.as_of + "." : "") })]));
    // the day-trend window averages come from their own DFS snapshot, with their own date
    if (ready && ready.w_as_of && ready.w_as_of !== ready.as_of)
      statusBox.appendChild(el("div", { "class": "notice warn" }, [M.icon("info", 16), el("span", { text: "The Day-trend avg columns are as of " + ready.w_as_of + ", the rest of the report as of " + ready.as_of + " - DFS had not refreshed them when this table was built. The next rebuild picks them up." })]));
    // P.noticeTip (opt-in, T&A 13-Nov-2026, Shubham: "remove this div, we will get vertical space"): the page's notes go
    // into the title's hover text instead of a box above the grid
    if (!P.noticeTip && !P.noticeFold) (meta.notices || []).forEach(function (t) { statusBox.appendChild(el("div", { "class": "notice" }, [M.icon("info", 16), el("span", { text: t })])); });
    // 17-Nov-2026 (user: "by default hide these, font Calibri 8"): the report's notes folded into one line, opened on click
    if (P.noticeFold && (meta.notices || []).length) statusBox.appendChild(el("details", { "class": "sx-nfold" },
      [el("summary", { text: "ⓘ About this report" })].concat(meta.notices.map(function (t) { return el("div", { text: t }); }))));
    if (!ready) {
      M.setHeader({ tiles: [{ k: "As of", v: "–", s: "not built yet" }] });
      ctx.main.appendChild(el("div", { "class": "card" }, el("div", { "class": "card-b stack", style: { alignItems: "center", textAlign: "center", padding: "40px" } }, [
        M.icon("tree", 30), el("h2", { style: { margin: 0, fontSize: "16px" }, text: "The table has not been built yet" }),
        el("p", { "class": "muted", style: { margin: 0 }, text: P.notBuilt + (meta.can.rebuild ? " Use Rebuild above to build it now." : " Ask a MIS admin to build it now.") })])));
      return;
    }

    // ── toolbar: drill path, units, columns ──
    var pathBox = el("div", { "class": "sx-path", role: "list", "aria-label": "Drill path" });
    var dragFrom = null;
    function drawPath() {
      M.clear(pathBox);
      // VIEW ONLY (19-Nov-2026): the preset's path, read-only - no remove / reorder / + Level / Presets; ▶ Rows by and the
      // Period box still work (this viewer's own copy, never the preset)
      if (P.readOnly) {
        st.levels.forEach(function (k, i) {
          pathBox.appendChild(el("span", { "class": "sx-chip", role: "listitem" }, [el("span", { "class": "n", text: i + 1 }), el("b", { text: LV[k].label })]));
          if (i < st.levels.length - 1) pathBox.appendChild(el("span", { "class": "sx-arrow", "aria-hidden": "true", text: "›" }));
        });
        if (P.period) pathBox.appendChild(periodPanel());
        if (P.familyPick) pathBox.appendChild(familyPanel());
        if (P.fixedSlots) pathBox.appendChild(planMonthsPanel());
        if (st.view === "detail" && !P.period && !(P.drill && st.gmode === "drill") && st.levels.length) {
          var rgo = el("button", { type: "button", "class": "btn sm primary", "data-ro-ok": "1", title: "Rows by the first level of the path - then double-click a row to go down the path" },
            ["▶ Rows by " + (LV[st.levels[0]] ? gbyName(st.levels[0]) : "level 1")]);
          rgo.addEventListener("click", function () { st.dgk = [st.levels[0]]; st.dstack = []; st.gmode = st.pmode = "group"; st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); });
          pathBox.appendChild(rgo);
          pathBox.appendChild(el("span", { "class": "muted tiny", text: st.dgk ? "double-click a row to go to the next level" : "" }));
        }
        return;
      }
      st.levels.forEach(function (k, i) {
        var x = el("button", { type: "button", title: "Remove " + LV[k].label, "aria-label": "Remove " + LV[k].label, text: "×" });
        var c = el("span", { "class": "sx-chip", draggable: "true", role: "listitem", title: "Drag to reorder" }, [el("span", { "class": "n", text: i + 1 }), el("b", { text: LV[k].label }), x]);
        x.addEventListener("click", function (e) { e.stopPropagation(); if (st.levels.length < 2) { M.toast("Keep at least one level.", "bad"); return; } st.levels.splice(i, 1); changedLevels(); });
        c.addEventListener("dragstart", function (e) { dragFrom = i; c.classList.add("drag"); try { e.dataTransfer.setData("text/plain", k); e.dataTransfer.effectAllowed = "move"; } catch (er) { /* old browsers */ } });
        c.addEventListener("dragend", function () { c.classList.remove("drag"); dragFrom = null; });
        c.addEventListener("dragover", function (e) { e.preventDefault(); c.classList.add("over"); });
        c.addEventListener("dragleave", function () { c.classList.remove("over"); });
        c.addEventListener("drop", function (e) { e.preventDefault(); c.classList.remove("over"); if (dragFrom === null || dragFrom === i) return; var mv = st.levels.splice(dragFrom, 1)[0]; st.levels.splice(i, 0, mv); changedLevels(); });
        pathBox.appendChild(c);
        if (i < st.levels.length - 1) pathBox.appendChild(el("span", { "class": "sx-arrow", "aria-hidden": "true", text: "›" }));
      });
      var add = el("button", { type: "button", "class": "btn sm ghost" }, [M.icon("plus", 13), "Level"]);
      add.addEventListener("click", function () {
        var left = meta.levels.filter(function (l) { return st.levels.indexOf(l.key) < 0; });
        if (!left.length) { M.toast("Every level is already in the path."); return; }
        M.menu(add, left.map(function (l) { return { label: l.label, fn: function () { st.levels.push(l.key); changedLevels(); } }; }));
      });
      var pre = el("button", { type: "button", "class": "btn sm ghost" }, [M.icon("cols", 13), "Presets"]);
      pre.addEventListener("click", function () {
        M.menu(pre, [{ label: P.presetLabels.store, fn: function () { st.levels = meta.presets.store.filter(function (k) { return LV[k]; }); changedLevels(); } },
          { label: P.presetLabels.product, fn: function () { st.levels = meta.presets.product.filter(function (k) { return LV[k]; }); changedLevels(); } }]);
      });
      pathBox.appendChild(add); pathBox.appendChild(pre);
      // Day Wise Trend: the Period box sits here, always on screen (not inside the folding filter row)
      if (P.period) pathBox.appendChild(periodPanel());
      if (P.familyPick) pathBox.appendChild(familyPanel());
      if (P.fixedSlots) pathBox.appendChild(planMonthsPanel());
      if (st.view === "detail" && !P.period && !(P.drill && st.gmode === "drill")) {
        var go = el("button", { type: "button", "class": "btn sm primary", title: "Rows by the first level of the path - then double-click a row to go down the path" },
          ["▶ Rows by " + (LV[st.levels[0]] ? gbyName(st.levels[0]) : "level 1")]);
        go.addEventListener("click", function () {
          st.dgk = [st.levels[0]]; st.dstack = []; st.gmode = st.pmode = "group"; st.dirty = false; st.page = 1;
          persist(); drawSlicers(); drawChips(); refresh();
        });
        pathBox.appendChild(go);
        pathBox.appendChild(el("span", { "class": "muted tiny", text: st.dgk ? "double-click a row to go to the next level" + (st.dstack.length ? " · double-click a column you drilled on (e.g. its Division cell) to go back up" : "") : "" }));
      }
    }
    function pickSlot(slot, v) {
      st[slot] = v; persist();
      D.rows.forEach(function (x) { slotVals(x.v); });
      (function walk(n) { if (!n) return; slotVals(n.v); (n.kids || []).forEach(walk); })(root);
      var sk = st.sort && COLBY[st.sort] && COLBY[st.sort].slot === slot, fk = Object.keys(st.cf).some(function (k) { return COLBY[k] && COLBY[k].slot === slot; });
      if (sk || fk) refresh(); else redraw();   // sorted / filtered on that month: the server works it out again
    }
    function changedLevels() {
      st.focus = st.focus.filter(function (p, i) { return st.levels[i] === p.level; });
      // P.drill (opt-in, T&A 12-Nov-2026): the classic drill-down's levels ARE the path - a level removed goes, a level
      // added is one more column, nothing else changes
      if (P.drill && st.view === "detail" && st.gmode === "drill") { st.dgk = st.levels.filter(okLv); st.dstack = []; }
      else if (st.view === "detail" && st.dgk) { st.dgk = null; st.dstack = []; }   // a new path: the Detail drill starts over
      persist(); drawPath(); if (st.view === "detail" && !st.dgk) { drawSlicers(); } refresh();
    }

    var unitSeg = el("div", { "class": "seg", role: "group", "aria-label": "Value units" });
    [["1", "₹"], ["L", "Lakh"], ["C", "Cr"]].forEach(function (u) {
      var b = el("button", { type: "button", "aria-pressed": String(st.unit === u[0]), text: u[1] });
      b.addEventListener("click", function () { st.unit = u[0]; [].forEach.call(unitSeg.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); }); persist();
        // P.sumUnit (opt-in, T&A 18-Nov-2026, Vaibhav: "lakh / crore must also change the summary"): summary + tiles follow
        if (P.sumUnit) { P._unit = st.unit; refresh(); } else redraw(); });
      unitSeg.appendChild(b);
    });
    // TOTALS IN (24-Nov-2026, user: "total and subtotal - the user wants them in thousand, lakh or crore, their choice"): the
    // TOTAL / SUB TOTAL rows' quantity and value columns (fmt q / v) in the viewer's pick; % and ratio columns (STR, PSF,
    // ACH %, density, GND) stay as they are - dividing those would be wrong. Kept per viewer like Values.
    // 24-Nov-2026 (2nd ask: "total and subtotal in lakhs, thousand, crore, decimal points or any formatting - dynamic user
    // choice"): one small menu - Unit (as rows / 000 / Lakh / Cr), Decimals (auto / 0-3, % too) and which columns scale
    // (quantities & values only, or every number except %). Per viewer; cell styles stay with the format bar.
    var TUNIT = { "": [1, ""], K: [1e3, "000"], L: [1e5, "Lakh"], C: [1e7, "Cr"] };
    if (!st.tfmt || typeof st.tfmt !== "object") st.tfmt = { u: st.tunit || "", d: "", all: false };
    var totSeg = el("button", { type: "button", "class": "btn sm sx-totb", "aria-haspopup": "dialog", title: "How the TOTAL and SUB TOTAL rows show numbers - unit, decimals, which columns" });
    function totLabel() { var t = st.tfmt, bits = []; if (t.u && TUNIT[t.u]) bits.push(TUNIT[t.u][1]); if (t.d !== "" && t.d !== undefined) bits.push(t.d + " dp"); if (t.cols && Object.keys(t.cols).length) bits.push(Object.keys(t.cols).length + " col"); totSeg.textContent = (bits.length ? bits.join(" · ") : "As rows") + " ▾"; }
    totLabel();
    totSeg.addEventListener("click", function () { openTotMenu(totSeg); });
    function openTotMenu(anchor) {
      function seg(label, opts, cur, set) {
        var g = el("div", { "class": "seg", role: "group", "aria-label": label });
        opts.forEach(function (o) { var b = el("button", { type: "button", "aria-pressed": String(cur === o[0]), text: o[1] });
          b.addEventListener("click", function () { set(o[0]); [].forEach.call(g.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); }); st.tunit = st.tfmt.u; persist(); totLabel(); redraw(); }); g.appendChild(b); });
        return el("div", { style: "display:flex;flex-direction:column;gap:4px;margin-bottom:10px" }, [el("b", { "class": "small", text: label }), g]);
      }
      var box = el("div", { style: "padding:10px 12px;min-width:250px;max-width:330px" }, [
        el("div", { "class": "muted tiny", style: "margin-bottom:8px", text: "TOTAL and SUB TOTAL rows only - your choice, kept for you. Bold / colour / font: the format bar." }),
        seg("Unit", [["", "As rows"], ["K", "000"], ["L", "Lakh"], ["C", "Cr"]], st.tfmt.u || "", function (v) { st.tfmt.u = v; }),
        seg("Decimals", [["", "Auto"], ["0", "0"], ["1", "1"], ["2", "2"], ["3", "3"]], st.tfmt.d === undefined ? "" : String(st.tfmt.d), function (v) { st.tfmt.d = v; }),
        seg("Scale which columns", [[false, "Qty & values"], [true, "All numbers except %"]], !!st.tfmt.all, function (v) { st.tfmt.all = v; }),
        el("div", { "class": "muted tiny", text: "Qty & values = quantities and ₹ columns. 'All numbers' also scales GND, STR, PSF and other ratios. % columns are never divided." })]);
      box.appendChild(totColBox());
      M.popover(anchor, [box]);
    }
    // P.totIds (T&A GRC 26-Nov-2026, Pinku: "PEND PO QTY and VAL in Cr, no decimals"): the Totals unit scales ONLY these
    // columns, with P.totDec decimals and the unit in the cell ("5 Cr pcs", "1,187 Cr"); every other column's total is
    // left exactly as the column formats it
    // PER COLUMN (03-Dec-2026, user: "in total and sub total ... few columns divide by thousand, few by lakh and few show as
    // rows"): st.tfmt.cols {colKey: {u, d}} - a column's own unit ("" = as rows, K / L / C) and / or decimals for its TOTAL /
    // SUB TOTAL cells; a column without one follows the menu's unit above. Chosen on the selected TOTAL cells (format bar) or
    // in the Totals menu's column list. Per viewer, and saved with a preset (Save preset › Update).
    function tcfg(m) {
      var t = st.tfmt || {}, c = t.cols && m && t.cols[m.k];
      return { u: c && c.u !== undefined ? c.u : t.u, d: c && c.d !== undefined ? c.d : t.d, own: !!(c && c.u !== undefined), ownD: !!(c && c.d !== undefined), all: t.all };
    }
    function totColN() { return st.tfmt && st.tfmt.cols ? Object.keys(st.tfmt.cols).length : 0; }
    function totColSet(keys, p) {
      st.tfmt.cols = st.tfmt.cols || {};
      keys.forEach(function (k) {
        var c = st.tfmt.cols[k] = st.tfmt.cols[k] || {};
        Object.keys(p).forEach(function (x) { if (p[x] === null || p[x] === undefined) delete c[x]; else c[x] = p[x]; });
        if (!Object.keys(c).length) delete st.tfmt.cols[k];
      });
      if (!Object.keys(st.tfmt.cols).length) delete st.tfmt.cols;
    }
    // the Totals menu's list: every number column on screen with its own unit / decimals (blank = as set above)
    function totColBox() {
      var wrapC = el("div", { style: "border-top:1px solid var(--line,#ddd);padding-top:8px;margin-top:2px" });
      function draw() {
        wrapC.innerHTML = "";
        var cols = (curList() || []).filter(function (m) { return m && m.f !== "t" && m.f !== "p" && !(P.noTotRe && P.noTotRe.test(m.k)); });
        var q = el("input", { type: "search", placeholder: "Find a column…", style: "width:100%;margin:4px 0 6px;font-size:8pt;padding:2px 4px" });
        var list = el("div", { style: "max-height:240px;overflow:auto;display:grid;grid-template-columns:1fr auto auto;gap:3px 6px;align-items:center;font-size:8pt" });
        function opt(v, t, cur) { return el("option", { value: v, text: t, selected: cur === v ? "selected" : null }); }
        cols.forEach(function (m) {
          var c = (st.tfmt.cols || {})[m.k] || {};
          var us = el("select", { "aria-label": m.l + " unit", style: "font-size:8pt" }, [opt("*", "Same", c.u === undefined ? "*" : null), opt("", "As rows", c.u), opt("K", "000", c.u), opt("L", "Lakh", c.u), opt("C", "Cr", c.u)]);
          var ds = el("select", { "aria-label": m.l + " decimals", style: "font-size:8pt" }, [opt("*", "dp", c.d === undefined ? "*" : null)].concat(["0", "1", "2", "3"].map(function (d) { return opt(d, d + " dp", c.d); })));
          us.addEventListener("change", function () { totColSet([m.k], { u: us.value === "*" ? null : us.value }); persist(); totLabel(); redraw(); });
          ds.addEventListener("change", function () { totColSet([m.k], { d: ds.value === "*" ? null : ds.value }); persist(); totLabel(); redraw(); });
          var nm = el("span", { text: m.l, title: m.l, style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px" + (c.u !== undefined || c.d !== undefined ? ";font-weight:700" : "") });
          nm.setAttribute("data-q", String(m.l).toLowerCase());
          [nm, us, ds].forEach(function (x) { x.setAttribute("data-k", m.k); list.appendChild(x); });
        });
        q.addEventListener("input", function () { var v = q.value.trim().toLowerCase(), show = {};
          [].forEach.call(list.querySelectorAll("span[data-q]"), function (s) { show[s.getAttribute("data-k")] = !v || s.getAttribute("data-q").indexOf(v) >= 0; });
          [].forEach.call(list.children, function (x) { x.style.display = show[x.getAttribute("data-k")] ? "" : "none"; }); });
        var clr = el("button", { type: "button", "class": "btn sm", text: "Clear column choices", disabled: totColN() ? null : "disabled" });
        clr.addEventListener("click", function () { delete st.tfmt.cols; persist(); totLabel(); redraw(); draw(); });
        wrapC.appendChild(el("div", { style: "display:flex;align-items:center;gap:6px" }, [el("b", { "class": "small", text: "Per column" }), el("span", { "class": "sp", style: "flex:1" }), clr]));
        wrapC.appendChild(el("div", { "class": "muted tiny", text: "A column's own unit / decimals in TOTAL and SUB TOTAL. Same = follows Unit above; As rows = as the rows show it. Or select TOTAL cells in Format mode and pick the unit there." }));
        wrapC.appendChild(q); wrapC.appendChild(list);
      }
      draw();
      return wrapC;
    }
    function totScaled(m) { var t = tcfg(m); return !!(t.u && TUNIT[t.u] && m.f !== "p" && m.f !== "t" && (t.own || m.f === "q" || m.f === "v" || t.all) && !(P.totIds && P.totIds.indexOf(m.k) < 0)); }
    function totText(m, v) {   // null = keep the cell as FX formatted it
      if (m.f === "t" || v === null || v === undefined || v === "" || !isFinite(Number(v))) return null;
      var t = tcfg(m), d = t.d === "" || t.d === undefined || t.d === null ? null : Number(t.d), n = Number(v), sc = totScaled(m);
      if (P.totIds && P.totIds.indexOf(m.k) < 0) return null;   // only the listed columns; not scaled = the column's own unit
      if (P.totIds && P.totDec != null) d = P.totDec;
      if (!sc && d === null) return null;
      if (sc) n = n / TUNIT[t.u][0]; else if (m.f !== "p") n = n / (FX.div ? FX.div(m) : 1);   // not scaled: the column's own unit (Values switch)
      var dd = d === null ? 2 : d, txt = n.toLocaleString("en-IN", { minimumFractionDigits: dd, maximumFractionDigits: dd });
      return m.f === "p" ? txt + "%" : txt + (P.totIds && sc ? " " + TUNIT[t.u][1] + (m.f === "q" ? " pcs" : "") : "");
    }
    // P.qtyUnit (opt-in, T&A GRC 19-Nov-2026, Vaibhav point 15): quantity columns (P.qtyIds) in pieces, thousands or lakhs
    var qtySeg = null;
    if (P.qtyUnit) {
      qtySeg = el("div", { "class": "seg", role: "group", "aria-label": "Quantity units" });
      [["1", "Pcs"], ["K", "000"], ["L", "Lakh"]].forEach(function (u) {
        var b = el("button", { type: "button", "aria-pressed": String((st.qunit || "1") === u[0]), text: u[1] });
        b.addEventListener("click", function () { st.qunit = u[0]; [].forEach.call(qtySeg.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); }); persist(); redraw(); });
        qtySeg.appendChild(b);
      });
    }
    // the viewer's own choice: the freeze / move / filter icons under each heading on or off
    var iconSeg = el("div", { "class": "seg", role: "radiogroup", "aria-label": "Column icons" });
    [[true, "On"], [false, "Off"]].forEach(function (o) {
      var b = el("button", { type: "button", role: "radio", "aria-checked": String(st.icons === o[0]), "aria-pressed": String(st.icons === o[0]), text: o[1] });
      b.addEventListener("click", function () {
        st.icons = o[0];
        [].forEach.call(iconSeg.children, function (x) { var on = x === b; x.setAttribute("aria-pressed", String(on)); x.setAttribute("aria-checked", String(on)); });
        wrap.classList.toggle("sx-noic", !st.icons); persist();
      });
      iconSeg.appendChild(b);
    });
    // EXCEL-STYLE FORMATTING (pages/sx-format.js): the admin's column formats, shown to everyone, saved in config.formats
    // A PRESET'S OWN FORMATTING: with a preset in use, Format works for every viewer on that preset - kept with it
    // (Save preset › Update), never pushed to everyone; on the standard report only an admin formats, for everyone
    var FXO = { totNum: { get: function (k) { return k ? tcfg(colByKey(k) || { k: k }) : st.tfmt; }, menu: function (b) { openTotMenu(b); },   // 24-Nov-2026: totals' number format from the bar
                 // 03-Dec-2026: keys = the selected TOTAL cells' columns -> those columns' own unit / decimals; no keys = every column
                 set: function (p, keys) { if (keys && keys.length) totColSet(keys, p); else Object.assign(st.tfmt, p); st.tunit = st.tfmt.u; persist(); totLabel(); redraw(); },
                 own: function (k) { var c = st.tfmt && st.tfmt.cols && st.tfmt.cols[k]; return c ? JSON.parse(JSON.stringify(c)) : null; } },
      // 03-Dec-2026 Paste Special › Column widths
      widths: { get: function (k) { return st.widths[k] || null; },
                set: function (keys, w) { keys.forEach(function (k) { if (w) st.widths[k] = w; else delete st.widths[k]; }); layoutChanged(); redraw(); } },
      admin: !!meta.can.columns || !!st.preset, formats: st.fmt || (meta.config && meta.config.formats) || {}, card: null,
      list: function () { return curList(); }, byKey: function (k) { return colByKey(k); }, viewerUnit: function () { return st.unit; }, qtyUnit: function () { return P.qtyUnit ? (st.qunit || "1") : null; },
      redraw: function () { redraw(); },
      save: function (f) {
        if (st.preset || st.fmt) { st.fmt = f; persist(); return Promise.resolve(); }
        return M.api("PUT", API + "/config", { formats: f }); },
      saveMsg: function () { return st.preset || st.fmt ? "Formatting kept with this preset - Save preset › Update to store it." : "Formatting saved - everyone sees it, at every login."; },
      headEl: function (k) { return wrap.querySelector('th[data-k="' + k + '"]'); },
      // OUTLINE for the Format bar: group / ungroup the selected columns (admin, saved for everyone with the layout)
      outline: { has: function (k) { return !!OUT[k]; }, set: function (keys, on) {
        keys.forEach(function (k) { if (on) OUT[k] = 1; else { delete OUT[k]; delete st.ocl[k]; } });
        layoutChanged(); redraw(); } } };
    var FX = window.SXF.create(FXO);
    ctx.onLeave(function () { FX.destroy(); });
    var colsBtn = el("button", { type: "button", "class": "btn sm" }, [M.icon("cols", 14), "Columns"]);
    colsBtn.addEventListener("click", function () {
      M.menu(colsBtn, [{ label: "Show / hide columns…", fn: showHideCols },
        { label: (st.heat ? "✓ " : "   ") + "Heat colours", fn: function () { st.heat = !st.heat; persist(); redraw(); } },
        meta.can.columns ? { label: "Column headings…", fn: editHeadings } : null,
        meta.can.columns
          ? { label: "Reset the layout for everyone (order, widths, frozen)", fn: function () { M.confirm("Reset the layout for everyone?", "Every user goes back to the default column order and widths, with only the store column frozen.", "Reset", true).then(function (ok) { if (!ok) return; useLayout({}); st.frozen[P.frozen0] = 1; layoutChanged(); redraw(); }); } }
          : { label: "Reset to the standard layout" + (st.myLayout ? "" : " (in use)"), fn: function () { var hadCols = PCOLS_ON && !st.preset; st.myLayout = false; st.pLay = false; useLayout(LAY); st.groups = null; GRPS = JSON.parse(JSON.stringify(LAY.groups || [])); st.hid = {}; if (hadCols) st.pcols = null; persist(); if (hadCols) { M.go(location.pathname + location.search, true); return; } redraw(); } },
        { label: "Clear my column filters", fn: function () { st.cf = {}; persist(); drawChips(); refresh(); } },
        Object.keys(st.hid).length ? { label: "Bring back removed columns (" + Object.keys(st.hid).length + ") - the × on a heading removes them…", fn: function () { restoreCols(colsBtn); } } : null].filter(Boolean)
        .concat(st.preset ? ["-", { label: "Columns of this preset" + (PCOLS_ON ? " (its own)" : "") + "…", fn: function () { editColumns(true); } }] : [])
        // 17-Nov-2026 (user: "selected a few columns for everyone, the preset still shows lots"): drop the preset's own list
        // so it shows the columns everyone sees (Save preset › Update keeps that in the preset)
        .concat(st.preset && PCOLS_ON && st.pcols && st.pcols.length ? [{ label: "Use the columns everyone sees in this preset (drop its own " + st.pcols.length + ")", fn: function () {
          st.pcols = null; persist();
          M.toast("“" + st.preset + "” now shows the columns everyone sees - Save preset › Update to keep it that way.", "ok"); M.go(location.pathname + location.search, true); } }] : [])
        .concat(meta.can.columns ? ["-", { label: "Set columns for everyone…", fn: function () { editColumns(false); } }] : [])
        .concat(P.calendar ? ["-", { label: meta.can.columns ? "Festival & season calendar…" : "Festival & season calendar (view)…", fn: editCalendar }] : []));
    });
    // FESTIVAL & SEASON CALENDAR (Day Wise Trend): no source has them, so an MIS admin keeps them here - a name and a
    // from / to date, every year its own row (Diwali 2025, Diwali 2026...). The report reads them at once (no rebuild).
    function editCalendar() {
      var admin = !!meta.can.columns, data = { festivals: [], seasons: [] }, box = el("div", { "class": "sx-cal" });
      function table(kind, title, eg) {
        var rows = data[kind], wrapT = el("div", { "class": "ct" });
        function draw() {
          M.clear(wrapT);
          wrapT.appendChild(el("div", { "class": "hd" }, [el("b", { text: title }), el("span", { "class": "muted tiny", text: rows.length + " · e.g. " + eg })]));
          var t = el("table", {}, [el("thead", {}, [el("tr", {}, [el("th", { text: "Name" }), el("th", { text: "From" }), el("th", { text: "To" }), el("th", { text: "Days" }), el("th")])])]), tb = el("tbody");
          rows.forEach(function (r, i) {
            var n = el("input", { type: "text", value: r.name || "", maxlength: "60", placeholder: "Name", disabled: admin ? null : "disabled" });
            var a = el("input", { type: "date", value: r.from_dt || "", disabled: admin ? null : "disabled" }), b = el("input", { type: "date", value: r.to_dt || "", disabled: admin ? null : "disabled" });
            var days = el("td", { "class": "muted tiny" });
            function dd() { var x = Date.parse(a.value), y = Date.parse(b.value); days.textContent = x && y && y >= x ? String(Math.round((y - x) / 864e5) + 1) : ""; }
            n.addEventListener("input", function () { r.name = n.value; }); a.addEventListener("change", function () { r.from_dt = a.value; dd(); }); b.addEventListener("change", function () { r.to_dt = b.value; dd(); });
            dd();
            var del = admin ? el("button", { type: "button", "class": "btn sm ghost", title: "Remove", text: "×" }) : null;
            if (del) del.addEventListener("click", function () { rows.splice(i, 1); draw(); });
            tb.appendChild(el("tr", {}, [el("td", {}, [n]), el("td", {}, [a]), el("td", {}, [b]), days, el("td", {}, del ? [del] : [])]));
          });
          if (!rows.length) tb.appendChild(el("tr", {}, [el("td", { colspan: "5", "class": "muted small", text: "None yet." })]));
          t.appendChild(tb); wrapT.appendChild(t);
          if (admin) {
            var add = el("button", { type: "button", "class": "btn sm" }, [M.icon("plus", 13), "Add " + (kind === "festivals" ? "festival" : "season")]);
            add.addEventListener("click", function () { rows.push({ name: "", from_dt: "", to_dt: "" }); draw(); var ins = wrapT.querySelectorAll("input[type=text]"); if (ins.length) ins[ins.length - 1].focus(); });
            wrapT.appendChild(add);
          }
        }
        draw();
        return wrapT;
      }
      var save = admin ? el("button", { type: "button", "class": "btn primary", text: "Save for everyone" }) : null, cancel = el("button", { type: "button", "class": "btn", text: admin ? "Cancel" : "Close" });
      box.appendChild(el("div", { "class": "muted small", html: '<span class="spin"></span> Loading the calendar…' }));
      var dlg = M.modal("Festival & season calendar", [box], save ? [cancel, save] : [cancel], { wide: true });
      cancel.addEventListener("click", function () { dlg.close(); });
      M.get(API + "/calendar").then(function (r) {
        data.festivals = (r.festivals || []).slice(); data.seasons = (r.seasons || []).slice();
        M.clear(box);
        box.appendChild(el("p", { "class": "muted small", style: { margin: "0 0 8px" }, text: "A festival or season is a name and a from / to date; every year is its own row (Diwali 2025, Diwali 2026…). The report's Festival / Season levels add up the days inside each window - “Festival × year” puts this year's beside last year's. A day in none reads “No festival” / “No season”. Changes show at once, no rebuild." }));
        box.appendChild(table("festivals", "Festivals", "Diwali 25-Oct-2026 → 08-Nov-2026"));
        box.appendChild(table("seasons", "Seasons", "Summer 01-Feb → 31-Jul, Winter 01-Aug → 31-Jan"));
      }, function (e) { M.clear(box).appendChild(el("div", { "class": "notice bad", text: e.message })); });
      if (save) save.addEventListener("click", function () {
        function ok(list, what) {
          return list.filter(function (r) { return (r.name || "").trim() || r.from_dt || r.to_dt; }).map(function (r) {
            if (!(r.name || "").trim() || !r.from_dt || !r.to_dt) throw new Error(what + ": every row needs a name, a from and a to date.");
            return { name: r.name.trim(), from_dt: r.from_dt, to_dt: r.to_dt };
          });
        }
        var body;
        try { body = { festivals: ok(data.festivals, "Festivals"), seasons: ok(data.seasons, "Seasons") }; } catch (e) { M.toast(e.message, "bad"); return; }
        M.action(save, "Saving…", function () { return M.api("PUT", API + "/calendar", body); }, function () { return "Calendar saved - the Festival / Season levels use it now."; })
          .then(function () { dlg.close(); M.go(location.pathname + location.search, true); }, function () { /* toasted */ });
      });
    }

    // ── admin: headings over columns ("Column headings…") - a name and the columns under it, as many as wanted ──
    function editHeadings() {
      // EVERY column of the report can go under a heading - not only those on screen. Ticking one that is not shown
      // yet adds it to the columns everyone sees, under that heading.
      var cat = [{ group: "Store / product", cols: (meta.dims || []).map(function (d) { return { id: "_d_" + d.k, label: d.l }; }) }]
        .concat(meta.columns.filter(function (g) { return !g.cols.every(function (c) { return monOf(c.id); }); }).map(function (g) { return { group: g.group, cols: g.cols.map(function (c) { return { id: c.id, label: c.label }; }) }; }))
        .concat(SLOTCOLS.length ? [{ group: "Month columns (M1 / M2 - the month is picked in the column)", cols: SLOTCOLS.map(function (c) { return { id: c.k, label: c.l }; }) }] : []);
      var nameOf = {}; cat.forEach(function (g) { g.cols.forEach(function (c) { nameOf[c.id] = (NAMES[c.id] || c.label) + "  ·  " + g.group; }); });
      // SUB-HEADINGS (13-Nov-2026, user: "add a sub-heading inside a heading, and columns inside the sub-heading"): the
      // dialog edits a tree - heading › its own columns + its sub-headings › their columns - and saves the flat list the
      // grid and the Excel already draw in two merged rows ({name: "HEADING / SUB", cols}). A column the heading holds
      // itself spans both rows; a heading's sub-headings always stand side by side (applyGroups)
      var tops = [], byTop = {};
      GRPS.forEach(function (g) {
        var t = String(g.name || "").split(" / ").map(function (x) { return x.trim(); }).filter(Boolean), tn = t[0] || "", sn = t.slice(1).join(" - ");
        var top = tn ? byTop[tn.toLowerCase()] : null;
        if (!top) { top = { name: tn, cols: [], subs: [] }; tops.push(top); if (tn) byTop[tn.toLowerCase()] = top; }
        if (sn) top.subs.push({ name: sn, cols: (g.cols || []).slice(), up: top }); else top.cols = top.cols.concat(g.cols || []);
      });
      function nodes() { var a = []; tops.forEach(function (t) { a.push(t); t.subs.forEach(function (x) { a.push(x); }); }); return a; }
      function pathOf(n) { return n.up ? (n.up.name || "heading") + " › " + (n.name || "sub-heading") : (n.name || "another heading"); }
      var box = el("div", { "class": "sx-hd" }), openN = tops.length ? tops[0] : null, focusN = null;
      function owner(k, except) { var a = nodes(); for (var i = 0; i < a.length; i++) if (a[i] !== except && (a[i].cols || []).indexOf(k) >= 0) return a[i]; return null; }
      function nCols(n) { return (n.cols || []).length; }
      function heading(g) {
        var isSub = !!g.up;
        var name = el("input", { type: "text", value: g.name || "", placeholder: isSub ? "Sub-heading name (e.g. TD, MTD)" : "Heading name", maxlength: "60", "aria-label": isSub ? "Sub-heading name" : "Heading name" });
        name.addEventListener("input", function () { g.name = name.value.replace(/\//g, "-"); if (!isSub) g.subs.forEach(function (x) { if (x._up) x._up.textContent = (g.name || "heading") + " ›"; }); });
        if (g === focusN) setTimeout(function () { name.focus(); }, 0);
        var del = el("button", { type: "button", "class": "btn sm ghost", title: isSub ? "Delete this sub-heading - its columns go back to no heading" : "Delete this heading and its sub-headings" }, [M.icon("trash", 13), "Delete"]);
        del.addEventListener("click", function () { if (isSub) g.up.subs.splice(g.up.subs.indexOf(g), 1); else tops.splice(tops.indexOf(g), 1); if (openN === g) openN = null; draw(); });
        var addSub = isSub ? null : el("button", { type: "button", "class": "btn sm ghost", title: "Add a sub-heading under this heading, then pick its columns" }, [M.icon("plus", 13), "Sub-heading"]);
        if (addSub) addSub.addEventListener("click", function () { var x = { name: "", cols: [], up: g }; g.subs.push(x); openN = x; focusN = x; draw(); });
        var count = el("span", { "class": "muted tiny" });
        var chosen = el("div", { "class": "sx-chips", style: { marginBottom: "6px" } });
        function drawChosen() {
          M.clear(chosen);
          var t = nCols(g) + " column" + (nCols(g) === 1 ? "" : "s") + (!isSub && g.subs.length ? " straight under it" : " under it");
          if (!isSub && g.subs.length) { var sc = g.subs.reduce(function (a, x) { return a + nCols(x); }, 0); t += " · " + g.subs.length + " sub-heading" + (g.subs.length === 1 ? "" : "s") + " (" + sc + " column" + (sc === 1 ? "" : "s") + ")"; }
          count.textContent = t;
          (g.cols || []).forEach(function (k) {
            var x = el("button", { type: "button", "aria-label": "Take out", text: "×" });
            x.addEventListener("click", function () { g.cols = g.cols.filter(function (c) { return c !== k; }); drawChosen(); drawList(); });
            chosen.appendChild(el("span", { "class": "chip" }, [nameOf[k] || k, x]));
          });
        }
        var find = el("input", { type: "search", placeholder: "Search any column (e.g. GM %, OCT, L7D, 0001)…", "aria-label": "Search columns", style: { flex: "1" } });
        var list = el("div", { "class": "sx-cfg", style: { maxHeight: "300px" } }), gOpen = {};
        function drawList() {
          var keepY = list.scrollTop;   // a tick redraws the list - stay where the viewer was
          M.clear(list);
          var q = find.value.trim().toLowerCase();
          cat.forEach(function (grp) {
            var items = grp.cols.filter(function (c) { return !q || (nameOf[c.id] || "").toLowerCase().indexOf(q) >= 0 || c.id.toLowerCase().indexOf(q) >= 0; });
            if (!items.length) return;
            var boxes = items.map(function (c) {
              var on = (g.cols || []).indexOf(c.id) >= 0, other = owner(c.id, g);
              var cb = el("input", { type: "checkbox", checked: on ? "checked" : null });
              cb.addEventListener("change", function () { toggle(c.id, cb.checked); });
              return el("label", { "class": other ? "taken" : null, title: other ? "Now under “" + pathOf(other) + "” - ticking moves it here" : null },
                [cb, (NAMES[c.id] || c.label) + (NAMES[c.id] && NAMES[c.id] !== c.label ? " (" + c.label + ")" : "")]);
            });
            var all = el("button", { type: "button", "class": "btn sm ghost", text: "All" }), none = el("button", { type: "button", "class": "btn sm ghost", text: "None" });
            all.addEventListener("click", function () { items.forEach(function (c) { toggle(c.id, true, true); }); drawChosen(); drawList(); });
            none.addEventListener("click", function () { items.forEach(function (c) { toggle(c.id, false, true); }); drawChosen(); drawList(); });
            var nOn = items.filter(function (c) { return (g.cols || []).indexOf(c.id) >= 0; }).length;
            var isOpen = gOpen[grp.group] !== undefined ? gOpen[grp.group] : !!(q || nOn);
            var tg = el("button", { type: "button", "class": "sx-acc" + (isOpen ? " on" : ""), "aria-expanded": isOpen ? "true" : "false" },
              [el("b", { text: grp.group }), el("span", { "class": "muted tiny", text: (nOn ? nOn + " of " : "") + items.length })]);
            tg.addEventListener("click", function () { gOpen[grp.group] = !isOpen; drawList(); });
            list.appendChild(el("div", { "class": "grp" }, isOpen ? [tg, all, none] : [tg]));
            if (isOpen) list.appendChild(el("div", { "class": "cbs" }, boxes));
          });
          if (!list.children.length) list.appendChild(el("div", { "class": "muted small", text: "No column matches “" + find.value + "”." }));
          list.scrollTop = keepY;
        }
        function toggle(id, on, quiet) {
          g.cols = (g.cols || []).filter(function (k) { return k !== id; });
          if (on) { g.cols.push(id); var o = owner(id, g); if (o) o.cols = o.cols.filter(function (k) { return k !== id; }); }
          if (!quiet) { drawChosen(); drawList(); }
          nodes().forEach(function (n) { if (n !== g && n._rc) n._rc(); });   // the heading's counts and the heading a column left
        }
        find.addEventListener("input", M.debounce(function () { gOpen = {}; list.scrollTop = 0; drawList(); }, 200));
        g._rc = drawChosen;
        var isOpen = g === openN, cls = "h" + (isSub ? " sub" : "");
        var tgl = el("button", { type: "button", "class": "sx-acc h-acc" + (isOpen ? " on" : ""), title: isOpen ? "Close" : "Open to edit its columns", "aria-expanded": isOpen ? "true" : "false" });
        tgl.addEventListener("click", function () { openN = isOpen ? null : g; draw(); });
        drawChosen();
        if (isSub) g._up = el("span", { "class": "sx-hd-up", text: (g.up.name || "heading") + " ›", title: "A sub-heading of “" + (g.up.name || "this heading") + "”" });
        var top = [tgl].concat(isSub ? [g._up] : []).concat([name, count]).concat(addSub ? [addSub] : []).concat([del]);
        if (!isOpen) {
          name.addEventListener("focus", function () { if (openN !== g) { openN = g; focusN = g; draw(); } });
          return el("div", { "class": cls + " shut" }, [el("div", { "class": "top" }, top), chosen]);
        }
        drawList();
        return el("div", { "class": cls }, [el("div", { "class": "top" }, top), chosen].concat(!isSub && g.subs.length ? [el("div", { "class": "muted tiny", style: { margin: "0 0 4px" }, text: "Tick here only the columns that stand straight under “" + (g.name || "the heading") + "” (spanning both heading rows). A sub-heading's columns are picked in that sub-heading below." })] : []).concat([
          el("div", { "class": "top" }, [find]), list]));
      }
      function draw() {
        M.clear(box);
        box.appendChild(el("p", { "class": "muted small", style: { margin: 0 }, text: "Name a heading, then pick ANY columns of the report for it - search, or tick them under their groups. “+ Sub-heading” adds a second row under a heading: name it and pick its columns (e.g. SALE V › TD, MTD, L7D). Everyone sees the heading above its sub-headings and columns, side by side; a column picked here that is not on screen yet is added. A column can be under one heading or sub-heading only." }));
        var nAll = nodes().length;
        if (nAll > 1) box.appendChild(el("div", { "class": "muted tiny", text: tops.length + " heading" + (tops.length === 1 ? "" : "s") + (nAll > tops.length ? ", " + (nAll - tops.length) + " sub-heading" + (nAll - tops.length === 1 ? "" : "s") : "") + " - click ▸ (or a name) to open one and edit its columns." }));
        tops.forEach(function (t) { box.appendChild(heading(t)); t.subs.forEach(function (x) { box.appendChild(heading(x)); }); });
        focusN = null;
        var add = el("button", { type: "button", "class": "btn sm" }, [M.icon("plus", 13), "Add heading"]);
        add.addEventListener("click", function () { var t = { name: "", cols: [], subs: [] }; tops.push(t); openN = t; focusN = t; draw(); });
        box.appendChild(el("div", {}, [add]));
      }
      // the tree back to the flat list ({name: "HEADING" | "HEADING / SUB", cols}); null = something is not named
      function flatten() {
        var out = [], seen = {};
        for (var i = 0; i < tops.length; i++) {
          var t = tops[i], tn = String(t.name || "").replace(/\//g, "-").trim(), subs = t.subs.filter(nCols);
          if (!nCols(t) && !subs.length) continue;
          if (!tn) { M.toast("Give every heading that has columns a name.", "bad"); openN = t; draw(); return null; }
          if (seen[tn.toLowerCase()]) { M.toast("Two headings are called “" + tn + "” - give each its own name, or put the columns under one of them.", "bad"); return null; }
          seen[tn.toLowerCase()] = 1;
          if (nCols(t)) out.push({ name: tn, cols: t.cols.slice() });
          var ss = {};
          for (var j = 0; j < subs.length; j++) {
            var sn = String(subs[j].name || "").replace(/\//g, "-").trim();
            if (!sn) { M.toast("Give every sub-heading under “" + tn + "” that has columns a name.", "bad"); openN = subs[j]; draw(); return null; }
            if (ss[sn.toLowerCase()]) { M.toast("“" + tn + "” has two sub-headings called “" + sn + "”.", "bad"); return null; }
            ss[sn.toLowerCase()] = 1; out.push({ name: tn + " / " + sn, cols: subs[j].cols.slice() });
          }
        }
        return out;
      }
      draw();
      var save = el("button", { type: "button", "class": "btn primary", text: "Save for everyone" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var dlg = M.modal("Column headings", [box], [cancel, save], { wide: true });
      cancel.addEventListener("click", function () { dlg.close(); });
      save.addEventListener("click", function () {
        var clean = flatten();
        if (!clean) return;
        // the columns everyone sees: what is set now plus every column picked under a heading
        var cols = Object.keys(CFG), had = {}; cols.forEach(function (k) { had[k] = 1; });
        var pickedDim = clean.some(function (g) { return g.cols.some(function (k) { return k.indexOf("_d_") === 0; }); });
        // store / product columns: "none picked" means all of them show - keep all of them showing when one is picked
        if (pickedDim && !DIM_PICKED) (meta.dims || []).forEach(function (d) { if (!had["_d_" + d.k]) { cols.push("_d_" + d.k); had["_d_" + d.k] = 1; } });
        clean.forEach(function (g) { g.cols.forEach(function (k) { if (!had[k] && !(COLBY[k] && COLBY[k].slot)) { cols.push(k); had[k] = 1; } }); });
        var added = cols.length - Object.keys(CFG).length;
        M.action(save, "Saving…", function () { return M.api("PUT", API + "/config", { cols: cols, layout: { order: st.order, frozen: st.frozen, widths: st.widths, groups: clean, outline: OUT } }); },
          function () { return (clean.length ? "Headings saved - everyone sees them." : "Headings removed for everyone.") + (added > 0 ? " " + added + " column" + (added === 1 ? "" : "s") + " added to the grid." : ""); })
          .then(function () { dlg.close(); M.go(location.pathname + location.search, true); }, function () { /* toasted */ });
      });
    }

    // ── admin: the column set everyone sees, picked from every column of the report ──
    // COLUMN FAMILIES as the DFS report builder names them (6-Nov-2026): catalogue group "LY comparison · TD" is family
    // "Day Ref (LY)", sub-heading "TD"; "Stock · LQ bins" is family Stock, sub-heading "LQ bins" (time: as of day)
    var FAM_MAP = { "Sale": "Sale", "Sale plan": "Sale Plan", "Stock": "Stock", "LY comparison": "Day Ref (LY)", "Day-trend avg": "Day Trend",
      "Receipts & orders": "PO / GRC", "Plan Store Live": "Plan Store Live", "Disp vs Sale": "Disp vs Sale", "Store / product": "Rows" };
    var FAM_ORDER = ["Rows", "Sale", "Sale Plan", "Stock", "Day Ref (LY)", "Day Trend", "PO / GRC", "Plan Store Live", "Disp vs Sale"];
    // 23-Nov-2026: a linked group "↗ ST-ARTICLE Explorer · Sale · MTD" is family "↗ ST-ARTICLE Explorer · Sale" (own: "Sale",
    // lk: its source) - so a source's families never merge with the report's own ones, and rank after all of them
    function famOf(gl) {
      var lks = linkSplit(gl);
      if (lks) { var x = famOf(lks.rest); return { fam: lks.mk + " " + lks.name + " · " + x.fam, sub: x.sub, head: x.head, own: x.fam, lk: lks.key || lks.name, lkName: lks.name, mk: lks.mk, lv: lks.lv }; }
      var p = String(gl || "").split(" · "), h = p[0], sub = p.slice(1).join(" · "), mj = / \(MJ\)$/.test(h), base = h.replace(/ \(MJ\)$/, "");
      var fam = (FAM_MAP[base] || base) + (mj ? " (MJ)" : "");
      return { fam: fam, sub: base === "Stock" || base === "Receipts & orders" ? "" : sub, head: sub, own: fam, lk: null };
    }
    function famRank(f) {
      var lks = linkSplit(f);
      // 23-Nov-2026 (coarser links): within a source - its ordinary families, then ST×MJ figure (parent), then split (alloc)
      if (lks) { var si = -1; SRCS.forEach(function (s, i) { if (s.key === lks.key) si = i; }); return 1000 * (2 + si) + 250 * (lks.lv === "parent" ? 1 : lks.lv === "alloc" ? 2 : 0) + famRank(lks.rest); }
      var b = f.replace(/ \(MJ\)$/, ""), i = FAM_ORDER.indexOf(b); return (i < 0 ? 99 : i) * 2 + (b !== f ? 1 : 0);
    }
    function famTitle(gl) { var x = famOf(gl); return x.fam + (x.head ? " · " + x.head : ""); }
    function editColumns(forPreset) {
      var pick = Object.assign({}, forPreset ? CFGV : CFG), box = el("div", { "class": "sx-cb" });
      var dimGroup = { group: "Store / product", cols: (meta.dims || []).map(function (d) { return { id: "_d_" + d.k, label: d.l }; }) };
      if (!DIM_PICKED) dimGroup.cols.forEach(function (c) { pick[c.id] = 1; });
      var groups = (dimGroup.cols.length && !forPreset ? [dimGroup] : []).concat(meta.columns);
      // MONTH-WISE FAMILIES (Plan Store Live, Disp vs Sale): no month list - each measure once ("every month"); the
      // grid's Month 1 / Month 2 pick which months show. A tick stands for the measure in every month of the table.
      var MONV = {}, mgrp = {}, g2 = [];
      groups.forEach(function (g) {
        if (!g.cols.length || !g.cols.every(function (c) { return monOf(c.id); })) { g2.push(g); return; }
        var fam = famOf(g.group).fam, tg = mgrp[fam];
        if (!tg) { tg = mgrp[fam] = { group: g.group.replace(/ · [A-Z][a-z]{2} \d{4}$/, "") + " · every month", cols: [] }; g2.push(tg); }
        g.cols.forEach(function (c) {
          var m = c.id.match(/^((?:J_)?[LDU])_\d{6}__(.+)$/), vid = "M:" + m[1] + "__" + m[2];
          if (!MONV[vid]) { MONV[vid] = []; tg.cols.push({ id: vid, label: c.label }); }
          MONV[vid].push(c.id);
        });
      });
      groups = g2;
      Object.keys(MONV).forEach(function (v) { if (MONV[v].some(function (id) { return pick[id]; })) pick[v] = 1; });
      // CUSTOM family (12-Nov-2026, user): the formula and blank columns - ticked = on this viewer's grid (unticked = removed,
      // as the × on a heading does); they are not report columns, so they never go into the column set itself
      var CUST = {};
      [["Custom · Formula columns", function (c) { return c.calc; }], ["Custom · Blank columns", function (c) { return c.blank; }]].forEach(function (gd) {
        var cs = COLS.filter(gd[1]).map(function (c) { CUST[c.k] = 1; if (!st.hid[c.k]) pick[c.k] = 1; return { id: c.k, label: (c.l || "blank column") + (c.calc ? "  = " + fxText(c.calc.expr) : "") }; });
        if (cs.length) groups.push({ group: gd[0], cols: cs });
      });
      // families (left) -> sub-headings -> columns, in the DFS builder's order
      var fams = [], byFam = {};
      groups.forEach(function (g) {
        var f = famOf(g.group);
        // 23-Nov-2026: families of different link levels never merge (the level is part of the key, not only the marker)
        var fk = f.fam + (f.lk ? "\u0001" + (f.lv || "") : "");
        if (!byFam[fk]) { byFam[fk] = { name: f.fam, own: f.own, lk: f.lk, lkName: f.lkName, mk: f.mk, lv: f.lv, subs: [], cols: [] }; fams.push(byFam[fk]); }
        byFam[fk].subs.push({ name: f.head || (f.lk ? f.own : f.fam), cols: g.cols, lk: f.lk, lkName: f.lkName, mk: f.mk, lv: f.lv }); byFam[fk].cols = byFam[fk].cols.concat(g.cols);
      });
      fams.sort(function (x, y) { return famRank(x.name) - famRank(y.name); });
      // SOURCE SWITCH (23-Nov-2026, linked columns): This report | From <explorer>… | All. "This report" (the default) is the
      // dialog as it always was - the other explorers' families stay out of the list until their chip is picked. A search
      // always looks through every source. No linked columns -> no switch.
      var lkSrcs = []; fams.forEach(function (f) { if (f.lk && lkSrcs.indexOf(f.lk) < 0) lkSrcs.push(f.lk); });
      var srcSel = "own", srcBar = null;
      function inSrc(f) { return srcSel === "all" || (srcSel === "own" ? !f.lk : f.lk === srcSel); }
      function srcCols(k) { var o = []; fams.forEach(function (f) { if (k === "own" ? !f.lk : f.lk === k) o = o.concat(f.cols); }); return o; }
      function drawSrc() {
        if (!srcBar) return;
        M.clear(srcBar);
        [["own", "This report"]].concat(lkSrcs.map(function (k) { return [k, "From " + srcName(k)]; })).concat([["all", "All"]]).forEach(function (s) {
          var k = s[0] === "all" ? 0 : n(srcCols(s[0]));
          var b = el("button", { type: "button", "aria-pressed": String(srcSel === s[0]), title: s[0] === "own" ? "The columns of the " + P.title : s[0] === "all" ? "This report and every linked explorer" : srcTitle(s[0]) },
            [s[0] !== "own" && s[0] !== "all" ? srcMk(s[0]) + " " : "", s[1], k ? el("span", { "class": "n", text: String(k) }) : null]);
          b.addEventListener("click", function () {
            srcSel = s[0];
            if (!inSrc(act)) act = fams.filter(inSrc)[0] || act;
            vl.scrollTop = 0; drawNav(); drawList();
          });
          srcBar.appendChild(b);
        });
      }
      if (lkSrcs.length) srcBar = el("div", { "class": "sx-srcsw", role: "group", "aria-label": "Columns from" });
      var act = fams[0], nav = el("div", { "class": "nav" }), find = el("input", { type: "search", placeholder: "Search all columns…", "aria-label": "Search columns" });
      var vl = el("div", { "class": "vl" }), cnt = el("span", { "class": "pk" }), tot = el("p", { "class": "muted tiny", style: { margin: "6px 0 0" } }), shown = [];
      var allB = el("button", { type: "button", "class": "lk", text: "All" }), clrB = el("button", { type: "button", "class": "lk", text: "Clear" });
      function n(list) { return list.filter(function (c) { return pick[c.id]; }).length; }
      function visible() {
        var q = find.value.trim().toLowerCase();
        if (!q) return act.subs;
        var out = [];
        fams.forEach(function (f) { f.subs.forEach(function (sb) {
          var hit = sb.cols.filter(function (c) { return (c.label + " " + (NAMES[c.id] || "") + " " + c.id + " " + f.name + " " + sb.name).toLowerCase().indexOf(q) >= 0; });
          if (hit.length) out.push({ name: f.name + (sb.name !== f.name && sb.name !== f.own ? " · " + sb.name : ""), cols: hit, lk: f.lk, lkName: f.lkName, mk: f.mk, lv: f.lv, full: 1 }); }); });
        return out;
      }
      function drawNav() {
        M.clear(nav); nav.appendChild(el("div", { "class": "h", text: "Column families" }));
        var searching = !!find.value.trim(), lastLk = null;
        fams.forEach(function (f) {
          if (!inSrc(f)) return;
          // 23-Nov-2026: a linked source's families under its own small heading ("From ST-ARTICLE Explorer", as of …)
          if (f.lk && f.lk !== lastLk) { lastLk = f.lk; nav.appendChild(el("div", { "class": "h sx-srch", title: srcTitle(f.lk), text: srcMk(f.lk) + " From " + f.lkName })); }
          // 23-Nov-2026 (coarser links): a parent / alloc family carries a small badge ("ST×MJ figure" / "split by sale")
          var k = n(f.cols), x = el("button", { type: "button", "class": f === act && !searching ? "on" : "", title: (f.lk ? lvTitle(f.lk, f.lv) + " · " : "") + k + " of " + f.cols.length + " columns picked" },
            [el("span", {}, [f.lk ? f.mk + " " + f.own : f.name, lvBadge(f.lv)]), el("span", { "class": k ? "cnt" : "cnt z", text: k ? String(k) : String(f.cols.length) })]);
          x.addEventListener("click", function () { act = f; find.value = ""; vl.scrollTop = 0; drawNav(); drawList(); });
          nav.appendChild(x);
        });
        var all = 0; fams.forEach(function (f) { all += n(f.cols); }); tot.textContent = all + " columns picked in all";
        drawSrc();
      }
      function paintCnt() { cnt.textContent = n(shown) + " picked"; }
      function drawList() {
        var vis = visible(), keepY = vl.scrollTop; shown = [].concat.apply([], vis.map(function (v) { return v.cols; }));
        M.clear(vl);
        vis.forEach(function (sb) {
          var t = el("button", { type: "button", "class": "sh", title: "Tick / untick all of " + sb.name + (sb.lk ? " · " + lvTitle(sb.lk, sb.lv) : "") },
            [sb.name + "  ·  " + n(sb.cols) + "/" + sb.cols.length, sb.lk && !sb.full ? el("span", { "class": "sx-srcb", text: sb.mk + " " + sb.lkName }) : null, lvBadge(sb.lv)]);
          t.addEventListener("click", function () { var on = n(sb.cols) < sb.cols.length; sb.cols.forEach(function (c) { if (on) pick[c.id] = 1; else delete pick[c.id]; }); drawNav(); drawList(); });
          vl.appendChild(t);
          vl.appendChild(el("div", { "class": "cbs" }, sb.cols.map(function (c) {
            var cb = el("input", { type: "checkbox", checked: pick[c.id] ? "checked" : null }), lab;
            cb.addEventListener("change", function () { if (cb.checked) pick[c.id] = 1; else delete pick[c.id]; lab.classList.toggle("on", cb.checked); drawNav(); paintCnt(); });
            lab = el("label", { "class": pick[c.id] ? "on" : "", title: c.id + (NAMES[c.id] ? " · shown as “" + NAMES[c.id] + "”" : "") }, [cb, el("span", { text: c.label + (NAMES[c.id] ? " → " + NAMES[c.id] : "") })]);
            return lab;
          })));
        });
        if (!vis.length) vl.appendChild(el("div", { "class": "muted small", text: "No column matches." }));
        vl.scrollTop = keepY;
        paintCnt();
      }
      function setAll(on) { shown.forEach(function (c) { if (on) pick[c.id] = 1; else delete pick[c.id]; }); drawNav(); drawList(); }
      allB.addEventListener("click", function () { setAll(true); }); clrB.addEventListener("click", function () { setAll(false); });
      find.addEventListener("input", M.debounce(function () { vl.scrollTop = 0; drawNav(); drawList(); }, 200));
      box.appendChild(nav);
      box.appendChild(el("div", { "class": "main" }, [el("div", { "class": "bar" }, [find, allB, el("span", { "class": "muted", text: "|" }), clrB, cnt]), vl]));
      drawNav(); drawList();
      var body = [el("p", { "class": "muted small", style: { margin: "0 0 6px" }, text: (forPreset ? "The value columns of the preset “" + st.preset + "” (the store / product columns stay as they are) - on screen now; Save preset › Update keeps them. " : "Everyone who opens the " + P.title + " sees only the columns ticked here. ") + "Pick a family on the left; click a sub-heading to tick all of it. % columns and cover days are worked out on each row's own totals." + (Object.keys(MONV).length ? " Month-wise families (Plan Store Live, Disp vs Sale) list each measure once - the grid's Month 1 / Month 2 pick the months." : "") +
        (srcBar ? " Columns from other explorers: pick a source above the list (↗ marks them; a search looks through every source)." : "") }), srcBar, box, tot];
      if (meta.config && meta.config.updated_by) body.push(el("p", { "class": "muted tiny", style: { marginTop: "10px" }, text: "Last set by " + meta.config.updated_by + " on " + String(meta.config.updated_at || "").replace("T", " ").slice(0, 16) + " IST." }));
      var save = el("button", { type: "button", "class": "btn primary", text: "Save for everyone" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      if (forPreset) save.textContent = "Use in this preset";
      // 17-Nov-2026 (user: "selected a few columns, still showing lots"): the view in use is a preset with its own columns -
      // say so on top of "Columns everyone sees", before anything is ticked, with a way to edit the preset's columns instead
      var presetBtn = null;
      if (!forPreset && PCOLS_ON && st.preset && st.pcols && st.pcols.length) {
        presetBtn = el("button", { type: "button", "class": "btn sm primary", text: "Edit the columns of “" + st.preset + "” instead" });
        body.unshift(el("div", { "class": "notice warn", style: { margin: "0 0 10px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" } },
          [M.icon("info", 16), el("span", { style: { flex: "1 1 320px" }, text: "You are looking at the preset “" + st.preset + "”, which has its own " + st.pcols.length +
            " columns - this screen sets the default columns for everyone, and the preset will keep showing its own. To change what this view shows, edit the preset's columns (then Save preset › Update)." }), presetBtn]));
      }
      var dlg = M.modal(forPreset ? "Columns of “" + st.preset + "”" : "Columns everyone sees", body, [cancel, save], { wide: true });
      if (presetBtn) presetBtn.addEventListener("click", function () { dlg.close(); editColumns(true); });
      cancel.addEventListener("click", function () { dlg.close(); });
      save.addEventListener("click", function () {
        var ids = [];
        groups.forEach(function (g) { g.cols.forEach(function (c) { if (!pick[c.id] || CUST[c.id]) return; if (MONV[c.id]) ids.push.apply(ids, MONV[c.id]); else ids.push(c.id); }); });
        if (!ids.length) { M.toast("Tick at least one column.", "bad"); return; }
        Object.keys(CUST).forEach(function (k) { if (pick[k]) delete st.hid[k]; else st.hid[k] = 1; });   // the custom family: shown / removed
        persist();
        if (forPreset) {
          st.pcols = ids.filter(function (k) { return k.indexOf("_d_") !== 0; }); persist(); dlg.close();
          M.toast("Columns set for “" + st.preset + "” on screen - Save preset › Update to keep them.", "ok"); M.go(location.pathname + location.search, true); return;
        }
        // 17-Nov-2026 (user: "unselect columns and save for everyone - still the old columns"): a preset with its own columns
        // keeps showing them; say so instead of "everyone now sees", and how to change what this view shows
        var ownP = PCOLS_ON && st.preset && st.pcols && st.pcols.length;
        M.action(save, "Saving…", function () { return M.api("PUT", API + "/config", { cols: ids, labels: NAMES }); }, function () {
          return ownP ? "Saved for everyone (" + ids.length + " columns). This view still shows the preset “" + st.preset + "”, which has its own columns - change them with Columns › Columns of this preset, then Save preset › Update; or Clear all to see everyone's columns."
            : "Saved - everyone now sees these " + ids.length + " columns."; })
          .then(function () { dlg.close(); M.go(location.pathname + location.search, true); }, function () { /* toasted */ });
      });
    }

    // ── slicers + jump-to search ──
    var slBox = el("span", { "class": "sx-sl" });
    // ── the filter bar: STORE and PRODUCT hierarchy filter the rows (each list narrowed by the picks above it),
    // TIME and PARAMETER pick which of the admin's columns this viewer sees ──
    var STORE_H = P.storeH.filter(function (k) { return LV[k]; });
    var PROD_H = P.prodH.filter(function (k) { return LV[k]; });
    // ARTICLE ATTRIBUTES (ST-ARTICLE): vendor, MRP, fabric, colour, size... - one dropdown, but not a chain: each pick
    // narrows the others' lists and none clears another
    var ATTR_H = (P.attrH || []).filter(function (k) { return LV[k]; });
    // 11-Nov-2026: every other attribute level the table has (ST-ARTICLE: the product master's M_ attributes) after them
    if (P.attrMore) meta.levels.forEach(function (l) { if (P.attrMore.test(l.key) && ATTR_H.indexOf(l.key) < 0) ATTR_H.push(l.key); });
    var SATTR_H = (P.storeAttrH || []).filter(function (k) { return LV[k]; });
    // TIME (Day Wise Trend Explorer): Year › Quarter › Month › Week › Day as a hierarchy, festival / season beside it
    var TIME_H = (P.timeH || []).filter(function (k) { return LV[k]; });
    var TATTR_H = (P.timeAttrH || []).filter(function (k) { return LV[k]; });
    var HIER_KEYS = {}; STORE_H.concat(PROD_H, ATTR_H, SATTR_H, TIME_H, TATTR_H).forEach(function (k) { HIER_KEYS[k] = 1; });
    var tpBox = el("span", { "class": "sx-sl" });
    var hierBar = el("div", { "class": "sx-bar sx-hier" }, [tpBox]);
    // FILTER PILL (users' reference UI): "Store hierarchy: All ↓". Its panel: LEVELS - the chain, indented (a level lists
    // only values that fit the picks above it; changing a level clears the levels below) - and OTHER FILTERS (each
    // narrows the others, none clears another) on the left; search + tick list + Clear <level> · Clear all · Done on the
    // right. Nothing changes until Done. items: [{key, label, values(q, scope) -> Promise [{value,label}], cur(), set(v),
    // chain: true|false}]; for row filters `key` is the level, scoped by the other picks.
    function pillBtn(title, items, dflt, gb) {
      dflt = dflt || "All";
      function gbName(k) { return gbList(k).filter(function (x) { return items.some(function (i2) { return i2.key === x; }); }).map(gbyName).join(" › "); }
      var b = el("button", { type: "button", "class": "sx-pill" });
      function summary() {
        if (items.summary) return items.summary() || dflt;
        var parts = items.filter(function (it) { return it.cur().length; }).map(function (it) { var v = it.cur(); return v.length === 1 ? it.show(v[0]) : (P.noPillCnt ? "" : v.length + " ") + it.label.toLowerCase(); });   /* P.noPillCnt (02-Dec-2026, Pinku): no count number */
        var g = gb && gbName(gb.get());
        return (parts.length ? parts.join(" › ") : (g ? "" : dflt)) + (g ? (parts.length ? " · " : "") + "rows by " + g : "");
      }
      function paint() {
        M.clear(b); var sm = summary();
        b.classList.toggle("on", sm !== dflt);
        b.appendChild(el("span", { text: title + ":" })); b.appendChild(el("b", { text: sm })); b.appendChild(el("span", { "class": "ar", text: "↓" }));
        b.title = items.map(function (it) { return it.label + ": " + (it.cur().map(it.show).join(", ") || dflt); }).join("\n");
      }
      paint();
      b.addEventListener("click", function () { open(); });
      function open() {
        var pend = {}, chain = items.filter(function (it) { return it.chain; }), others = items.filter(function (it) { return !it.chain; });
        // 27-Nov-2026 (user: "levels and other filter require checkbox"): in Detail every level / other filter has a tick
        // box - ticked = a row level (Group by on exactly the ticked ones); nothing ticked anywhere = Filter rows
        var mine = function (k) { return items.some(function (i2) { return i2.key === k; }); };
        var ticks = gb ? gbyKeys().filter(mine) : [];
        items.forEach(function (it) { pend[it.key] = it.cur().slice(); });
        var act = items.filter(function (it) { return pend[it.key].length; }).pop() || (ticks.length && items.filter(function (it) { return it.key === ticks[0]; })[0]) || items[0];
        var nav = el("div", { "class": "nav" }), find = el("input", { type: "search", "aria-label": "Search values" });
        // 03-Dec-2026 (user: "required search option, I can't find - it's a long list"): a search on top of the left list
        // (levels + other filters) - narrows the list by name; Enter opens the first match. Kept across redraws (focus stays).
        var navFind = items.length > 8 ? el("input", { type: "search", "class": "nf", placeholder: "Find a level or filter…", "aria-label": "Find a level or filter" }) : null;
        var vl = el("div", { "class": "vl" }), note = el("div", { "class": "muted tiny" }), cache = {}, seq = 0;
        var clrLv = el("button", { type: "button", "class": "lk" }), clrAll = el("button", { type: "button", "class": "lk", text: "Clear all" });
        // 27-Nov-2026 (user: "ok button is also not required"): every tick applies by itself - 0.7 s after the last
        // click (several quick ticks = one query); the filter row redraws when the box closes
        var due = 0, applied = false;
        function soon() { clearTimeout(due); due = setTimeout(apply, 700); }
        function scope(it) {
          // everything filtered outside this pill + this pill's pending picks that bear on `it`
          var f = F({}); Object.keys(st.filters).forEach(function (x) { if (!items.some(function (i2) { return i2.key === x; })) f[x] = st.filters[x]; });
          var ci = chain.indexOf(it);
          items.forEach(function (o) { if (o === it || !pend[o.key].length || !o.lv) return;
            if (it.chain ? (o.chain ? chain.indexOf(o) < ci : true) : true) f[o.key] = pend[o.key]; });
          return f;
        }
        function setPick(it, vals) {
          pend[it.key] = vals; soon();
          if (it.chain) chain.slice(chain.indexOf(it) + 1).forEach(function (x) { pend[x.key] = []; });   // the levels below start over
          drawNav();
        }
        function navQ() { return navFind ? navFind.value.trim().toLowerCase() : ""; }
        function navHit(it) { var q = navQ(); return !q || String(it.label).toLowerCase().indexOf(q) >= 0 || String(it.key).toLowerCase().indexOf(q) >= 0; }
        function drawNav() {
          if (navFind) { if (navFind.parentNode !== nav) { M.clear(nav); nav.appendChild(navFind); } while (nav.lastChild && nav.lastChild !== navFind) nav.removeChild(nav.lastChild); }
          else M.clear(nav);
          var nHit = 0;
          function btn(it, depth) {
            if (!navHit(it)) return; nHit++;
            var n = pend[it.key].length, rw = null, on = ticks.indexOf(it.key) >= 0;
            if (gb && it.lv) {
              rw = el("input", { type: "checkbox", "class": "rw", checked: on ? "checked" : null, title: "Show " + it.label + " as rows", "aria-label": "Show " + it.label + " as rows" });
              rw.addEventListener("change", function () { ticks = rw.checked ? ticks.concat([it.key]) : ticks.filter(function (k) { return k !== it.key; }); drawNav(); soon(); });
            }
            var x = el("button", { type: "button", "class": (it === act ? "on" : "") + (on ? " rw-on" : ""), style: { paddingLeft: (8 + depth * 12) + "px" } }, [el("span", { text: it.label }), n ? el("span", { "class": "cnt", text: n }) : null]);
            x.addEventListener("click", function () { act = it; find.value = ""; drawNav(); load(); });
            nav.appendChild(rw ? el("div", { "class": "nr" }, [rw, x]) : x);
          }
          if (chain.filter(navHit).length) { nav.appendChild(el("div", { "class": "h", text: "Levels" })); chain.forEach(function (it, i) { btn(it, navQ() ? 0 : i); }); }
          uniq(others.map(function (it) { return it.sec || ""; })).forEach(function (sc) {
            var its = others.filter(function (it) { return (it.sec || "") === sc && navHit(it); });
            if (!its.length) return;
            nav.appendChild(el("div", { "class": "h", text: sc || (chain.length ? "Other filters" : "Filters") }));
            its.forEach(function (it) { btn(it, 0); });
          });
          if (!nHit) nav.appendChild(el("div", { "class": "muted small", style: { padding: "8px" }, text: "No level or filter matches." }));
          find.placeholder = "Find " + act.label.toLowerCase();
          clrLv.textContent = "Clear " + act.label.toLowerCase();
        }
        function load() {
          var it = act, q = find.value.trim(), my = ++seq, ck = it.key + "|" + q + "|" + JSON.stringify(it.lv ? scope(it) : {});
          M.clear(vl).appendChild(el("div", { "class": "muted small", html: '<span class="spin"></span> Loading…' }));
          (cache[ck] ? Promise.resolve(cache[ck]) : it.values(q, it.lv ? scope(it) : null).then(function (v) { cache[ck] = v; return v; })).then(function (vals) {
            if (my !== seq) return; drawList(vals);
          }, function (e) { M.clear(vl).appendChild(el("div", { "class": "muted small", text: e.message })); });
        }
        function drawList(vals) {
          var it = act, on = {}; pend[it.key].forEach(function (v) { on[v] = 1; });
          M.clear(vl);
          var every = vals.length && vals.every(function (x) { return on[x.value]; });
          var allCb = el("input", { type: "checkbox", checked: every ? "checked" : null });
          allCb.addEventListener("change", function () {
            setPick(it, allCb.checked ? uniq(pend[it.key].concat(vals.map(function (x) { return x.value; }))) : pend[it.key].filter(function (v) { return !vals.some(function (x) { return x.value === v; }); }));
            drawList(vals); });
          if (vals.length > 1) vl.appendChild(el("label", { "class": "allrow" }, [allCb, el("span", { text: find.value.trim() ? "(Select all search results)" : "(Select all)" })]));
          vals.forEach(function (x) {
            var cb = el("input", { type: "checkbox", checked: on[x.value] ? "checked" : null });
            cb.addEventListener("change", function () { setPick(it, cb.checked ? uniq(pend[it.key].concat([x.value])) : pend[it.key].filter(function (v) { return v !== x.value; })); });
            vl.appendChild(el("label", { title: x.label || x.value }, [cb, el("span", { "class": "v", text: x.label || x.value })]));
          });
          if (!vals.length) vl.appendChild(el("div", { "class": "muted small", text: "Nothing here for the picks made." }));
          var narrowed = it.lv ? items.filter(function (o) { return o !== it && o.lv && pend[o.key].length && (!it.chain || !o.chain || chain.indexOf(o) < chain.indexOf(it)); }).map(function (o) { return o.label; }) : [];
          note.textContent = (narrowed.length ? "Only values that go with the " + narrowed.join(" / ") + " picked. " : "") + (vals.length >= 500 ? "First 500 by sale - search for others." : "");
        }
        find.addEventListener("input", M.debounce(load, 250));
        if (navFind) {
          navFind.addEventListener("input", function () { drawNav(); });
          navFind.addEventListener("keydown", function (e) {
            if (e.key !== "Enter") return; e.preventDefault();
            var first = chain.concat(others).filter(navHit)[0];
            if (first) { act = first; find.value = ""; drawNav(); load(); setTimeout(function () { find.focus(); }, 0); }
          });
        }
        clrLv.addEventListener("click", function () { setPick(act, []); load(); });
        clrAll.addEventListener("click", function () { items.forEach(function (it) { pend[it.key] = []; }); drawNav(); load(); soon(); });
        function apply() {
          clearTimeout(due); due = 0; applied = true;
          items.forEach(function (it) { it.set(pend[it.key].slice()); });
          if (gb) {
            // this pill's ticks (levels top-down, then the other filters in tick order) in place of its old row levels;
            // the other pills' row levels stay. Exact keys (st.dgk) - an untick never comes back as an ancestor
            var keys = chain.filter(function (it) { return ticks.indexOf(it.key) >= 0; }).map(function (it) { return it.key; })
              .concat(ticks.filter(function (k) { return !chain.some(function (it) { return it.key === k; }); }));
            var tg = function (k) { return TIME_H.indexOf(k) >= 0 || TATTR_H.indexOf(k) >= 0 ? 0 : STORE_H.indexOf(k) >= 0 || SATTR_H.indexOf(k) >= 0 ? 1 : 2; };
            var rest = gbyKeys().filter(function (k) { return !mine(k); }), all = rest.concat(keys);
            all = [0, 1, 2].reduce(function (o, g) { return o.concat(all.filter(function (k) { return tg(k) === g; })); }, []);
            gb.set(keys.join(","));
            st.dgk = all.length ? all : null; st.gmode = st.pmode = all.length ? "group" : "filter";
            st.dirty = false; st.dstack = []; st.page = 1; persist(); paint(); refresh(); return;
          }
          st.page = 1; persist(); paint(); if (items.some(function (it) { return it.lv; })) refresh(); else redraw();
        }
        var ppRoot = el("div", { "class": "sx-pp" + (items.length === 1 ? " one" : "") }, [nav, el("div", { "class": "main" }, [find, vl, note,
          el("div", { "class": "ft" }, [P.noClrLv ? el("span") : clrLv, el("span", { style: { flex: "1" } }), clrAll])   /* P.noClrLv (02-Dec-2026, Pinku): only "Clear all" in the pill box */])]);
        M.popover(b, [ppRoot]);
        // box closed (click outside / Esc / another box): run a pending tick, then redraw the filter row once
        var watch = setInterval(function () {
          if (ppRoot.isConnected) return; clearInterval(watch);
          if (due) apply();
          if (applied) { drawSlicers(); drawChips(); }
        }, 300);
        drawNav(); load(); setTimeout(function () { find.focus(); }, 0);
      }
      return b;
    }
    // GROUP BY (Detail view, the user's radio choice): Rows (every row) / the planner's usual groupings / any one level
    function gbList(s) { return String(s || "").split(",").filter(Boolean); }
    function gbyName(k) { return (P.gbyNames || {})[k] || (LV[k] ? LV[k].label : k); }
    function gbyLabel(keys) { return keys.length ? keys.map(gbyName).join(" › ") : "Rows"; }
    // the ROWS radio of a hierarchy pill (Detail view only): which level the rows are shown at, bottom up
    function rowsPick(key, none, noneTip) {
      if (st.view !== "detail") return null;
      return { none: none, noneTip: noneTip, get: function () { return st.gmode !== "filter" ? st[key] : ""; }, set: function (k) { st[key] = k || ""; } };
    }
    // a row filter (a level of the table) as a pill item
    function lvItem(k, chain) {
      return { key: k, label: LV[k].label, chain: chain, lv: true, show: function (v) { return v; },
        values: function (q, scope) { return M.post(API + "/values", { level: k, filters: scope, q: q || null }).then(function (r) {
          return (r.values || []).map(function (x) { return { value: x.value, label: x.value + (x.label ? " · " + x.label : "") }; }); }); },
        cur: function () { return st.filters[k] || []; }, set: function (v) { if (v.length) st.filters[k] = v; else delete st.filters[k]; } };
    }
    // a fixed list (Time, Parameter) as a pill item
    function listItem(key, label, list, get, put, show) {
      return { key: key, label: label, chain: false, lv: false, show: show || function (v) { return v; },
        values: function (q) { var Q = (q || "").toLowerCase(); return Promise.resolve(list().filter(function (x) { return !Q || x.label.toLowerCase().indexOf(Q) >= 0; })); },
        cur: get, set: put };
    }
    function uniq(list) { return list.filter(function (x, i) { return list.indexOf(x) === i; }); }
    function drawHier() {
      M.clear(tpBox);
      if (PICK && PICK.multi) {
        var mb = el("button", { type: "button", "class": "btn sm", title: "Pick one or more " + PICK.label + "s", style: { minWidth: "260px", justifyContent: "space-between" } }, [el("span", { text: pickLabel() }), el("span", { text: "▾" })]);
        mb.addEventListener("click", function () {
          var tick = {}; pickVals().forEach(function (v) { tick[v] = 1; });
          var list = el("div", { style: { maxHeight: "300px", overflow: "auto", minWidth: "300px" } });
          PICK.options.forEach(function (o, i) {
            var cb = el("input", { type: "checkbox" }); cb.checked = !!tick[o.value];
            cb.addEventListener("change", function () { if (cb.checked) tick[o.value] = 1; else delete tick[o.value]; });
            list.appendChild(el("label", { style: { display: "flex", gap: "8px", alignItems: "center", padding: "3px 2px", cursor: "pointer" } }, [cb, el("span", { text: o.label + (i === 0 && !/latest/i.test(o.label) ? "  (latest)" : "") })]));
          });
          var latest = el("button", { type: "button", "class": "btn sm ghost", text: "Latest only" }), all = el("button", { type: "button", "class": "btn sm ghost", text: "All" }), ok = el("button", { type: "button", "class": "btn sm primary", text: "Apply" });
          latest.addEventListener("click", function () { [].forEach.call(list.querySelectorAll("input"), function (x, i) { x.checked = i === 0; }); tick = {}; tick[PICK.options[0].value] = 1; });
          all.addEventListener("click", function () { [].forEach.call(list.querySelectorAll("input"), function (x) { x.checked = true; }); PICK.options.forEach(function (o) { tick[o.value] = 1; }); });
          ok.addEventListener("click", function () {
            var v = PICK.options.filter(function (o) { return tick[o.value]; }).map(function (o) { return o.value; });
            if (!v.length) { M.toast("Tick at least one " + PICK.label + ".", "bad"); return; }
            st.picks = v; st.pick = v[0]; st.focus = []; st.page = 1; M.closePop();
            persist(); drawHier(); drawPath(); drawSlicers(); drawChips(); refresh();
          });
          M.popover(mb, [el("div", { "class": "pop-b" }, [el("b", { text: PICK.label + "s" }), el("div", { "class": "muted small", style: { margin: "2px 0 6px" }, text: "Tick one or more - the rows of every ticked session show together (REPORT DATE tells them apart)." }), list,
            el("div", { style: { display: "flex", gap: "6px", justifyContent: "flex-end", marginTop: "8px" } }, [latest, all, ok])])]);
        });
        tpBox.appendChild(el("label", { "class": "f" }, [PICK.label, mb]));
      } else if (PICK) {
        var sel = el("select", { "aria-label": PICK.label }, PICK.options.map(function (o) { return el("option", { value: o.value, text: o.label, selected: o.value === st.pick ? "selected" : null }); }));
        sel.addEventListener("change", function () {
          // another attribute: its values are other rows - the drill-in, a value slicer and value filters start over
          st.pick = sel.value; if (LV.GV) LV.GV.label = PICKOPT[st.pick];
          st.focus = []; delete st.filters.GV; delete st.cf._d_GRID_VAL; st.page = 1;
          persist(); drawPath(); drawSlicers(); drawChips(); refresh();
        });
        tpBox.appendChild(el("label", { "class": "f" }, [PICK.label, sel]));
      }
      // Store hierarchy (+ store attributes), Product hierarchy (+ article attributes), Time, Parameter - one pill each
      // Company is the whole chain (one value, COM): the pill reads COM when nothing is picked, no Company level to tick
      // (12-Nov-2026, user: "remove other filters") a Period page: festival / season come from the Period box, not the pill
      if (TIME_H.length || TATTR_H.length) tpBox.appendChild(pillBtn(P.timePill || "Time hierarchy", TIME_H.map(function (k) { return lvItem(k, true); }).concat(P.period ? [] : TATTR_H.map(function (k) { return lvItem(k, false); })), "All",
        rowsPick("gbt", "All", "every day (no time rows)")));
      var stH = STORE_H.filter(function (k) { return k !== "COMPANY"; });
      if (stH.length || SATTR_H.length) tpBox.appendChild(pillBtn(P.storePill || "Store hierarchy", stH.map(function (k) { return lvItem(k, true); }).concat(SATTR_H.map(function (k) { return lvItem(k, false); })), "COM",
        rowsPick("gbs", "COM", "every store (no store rows)")));
      if (PROD_H.length || ATTR_H.length) tpBox.appendChild(pillBtn(P.prodPill || "Product hierarchy", PROD_H.map(function (k) { return lvItem(k, true); }).concat(ATTR_H.map(function (k) { return lvItem(k, false); })), "All",
        rowsPick("gbp", "All", "every product (no product rows)")));
      // QUICK FILTERS (a page's P.quickF, 11-Nov-2026): one button per level beside the hierarchy pills - the same
      // filter as the level inside them, just one click away
      (P.quickF || []).forEach(function (k) { if (LV[k]) tpBox.appendChild(pillBtn(LV[k].label, [lvItem(k, false)], "All")); });
      var times = uniq(COLS.filter(function (c) { return !monOf(c) && !c.slot; }).map(colTime)), params = uniq(COLS.map(colParam)).sort(function (x, y) { return famRank(x) - famRank(y); });
      var pN = {}; COLS.forEach(function (c) { var f = colParam(c); pN[f] = (pN[f] || 0) + 1; });
      // the admin's custom headings are parameters too
      var heads = uniq(GRPS.map(function (g) { return "H:" + g.name; }));
      st.tsel = st.tsel.filter(function (x) { return times.indexOf(x) >= 0; });
      var DCOLS = dimCols(), colKeys = {}; COLS.concat(DCOLS).forEach(function (c) { colKeys[c.k] = c; });
      st.psel = st.psel.filter(function (x) { return colKeys[x]; });
      if (times.length > 1) tpBox.appendChild(pillBtn("Time", [listItem("_time", "Time", function () { return times.map(function (x) { return { value: x, label: x }; }); },
        function () { return st.tsel; }, function (v) { st.tsel = v; })]));
      // P.monthPick (T&A 23-Nov-2026, Vaibhav point 6): a Month filter - tick the delivery months to see; none = every month
      if (P.monthPick) {
        var tmons = uniq(COLS.map(function (c) { var mm = String(c.k).match(/^M_(\d{6})__/); return mm ? mm[1] : null; }).filter(Boolean)).sort();
        st.tmon = st.tmon.filter(function (x) { return tmons.indexOf(x) >= 0; });
        // first in the row: the filter people reach for most, and its list then opens inside the window
        if (tmons.length) tpBox.insertBefore(pillBtn("Month", [listItem("_tmon", "Delivery month", function () {
          return tmons.map(function (x) { return { value: x, label: MON3L[Number(x.slice(4, 6)) - 1] + "-" + x.slice(2, 4) + (x === ASOF_YM ? " (current)" : x < ASOF_YM ? " (overdue)" : "") }; }); },
          function () { return st.tmon; }, function (v) { st.tmon = v; }, function (x) { return MON3L[Number(String(x).slice(4, 6)) - 1] + "-" + String(x).slice(2, 4); })], "All"), tpBox.firstChild);
      }
      if (st.view === "detail" && times.length > 1) {
        var tseg = el("div", { "class": "seg sx-tdn", role: "group", "aria-label": "Time layout" });
        [[false, "Time ⇄", "Time windows across, as columns (TD S-V, L7D S-V…)"], [true, "Time ⇅", "Time windows down, as rows under each row (TD / MTD / L7D…), the measures as columns"]].forEach(function (o) {
          var b = el("button", { type: "button", "aria-pressed": String(st.tdown === o[0]), text: o[1], title: o[2] });
          b.addEventListener("click", function () { if (st.tdown === o[0]) return; st.tdown = o[0]; persist(); drawSlicers(); redraw(); });
          tseg.appendChild(b);
        });
        tpBox.appendChild(tseg);
      }

      // PARAMETER (like the DFS builder): left = column families, then the admin's custom headings; right = their columns
      function colItem(key, label, cols, sec) {
        var ks = cols.map(function (c) { return c.k; });
        var it = listItem(key, label, function () { return cols.map(function (c) { var t = colTime(c); return { value: c.k, label: c.l + (t !== "As of day" && c.l.indexOf(t) < 0 ? "  · " + t : "") }; }); },
          function () { return st.psel.filter(function (k) { return ks.indexOf(k) >= 0; }); },
          function (v) { st.psel = st.psel.filter(function (k) { return ks.indexOf(k) < 0; }).concat(v); },
          function (k) { return colKeys[k] ? colKeys[k].l : k; });
        it.sec = sec; return it;
      }
      var vcols = COLS.filter(function (c) { return c.f !== "t" && !monOf(c); });
      var pItems = params.filter(function (f) { return f !== "Rows"; }).map(function (f) {
        return colItem("_pf:" + f, f, vcols.filter(function (c) { return colParam(c) === f; }), "Column families"); });
      GRPS.forEach(function (g, i) {
        var gc = DCOLS.concat(COLS).filter(function (c) { return groupOf(c.k) === i; });
        if (gc.length) pItems.push(colItem("_ph:" + i, String(g.name).split(" / ").join(" › "), gc, "Custom headings"));
      });
      pItems.summary = function () { var n = st.psel.length; return n ? (n === 1 ? colKeys[st.psel[0]].l : n + " columns") : ""; };
      if (pItems.length) tpBox.appendChild(pillBtn("Parameter", pItems));
    }
    function drawSlicers() {
      drawSummary();
      M.clear(slBox);
      drawHier();
      Object.keys(st.filters).forEach(function (k) {
        if (!LV[k] || !(st.filters[k] || []).length) { delete st.filters[k]; return; }
        if (HIER_KEYS[k]) return;
        if (P.noSlicerBox && P.noSlicerBox.indexOf(k) >= 0) return;   // 01-Dec-2026: shown as a Filters pill already - no 2nd box
        var ms = M.multiSelect(LV[k].label, function () { return valuesOf(k); }, st.filters[k], function (v) { if (v.length) st.filters[k] = v; else delete st.filters[k]; persist(); drawSlicers(); refresh(); });
        slBox.appendChild(ms.el);
      });
      var add = el("button", { type: "button", "class": "sx-pill", title: "Filter on any other level" }, [el("span", { text: "+ Slicer" })]);
      add.addEventListener("click", function () {
        M.menu(add, meta.levels.filter(function (l) { return !st.filters[l.key] && !HIER_KEYS[l.key]; }).map(function (l) { return { label: l.label, fn: function () {
          var tmp = M.multiSelect(l.label, function () { return valuesOf(l.key); }, [], function (v) { if (v.length) { st.filters[l.key] = v; persist(); drawSlicers(); refresh(); } });
          slBox.insertBefore(tmp.el, add); tmp.el.querySelector("button").click(); } }; }));
      });
      slBox.appendChild(add);
      if (st.view === "detail") {
        var nm = "gm" + Math.random().toString(36).slice(2), gk = gbyKeys("group");
        function mr(v, text, tip) {
          var r = el("input", { type: "radio", name: nm, checked: st.pmode === v ? "checked" : null });
          r.addEventListener("change", function () {
            // 27-Nov-2026 (user: "remove submit button"): the choice runs at once
            if (v !== "filter" && !gbyKeys(v).length) {
              if (P.groupDefault) st.dgk = st.levels.slice();
              else { M.toast("Tick a level in the Store / Product dropdown to group by.", "bad"); drawSlicers(); return; }
            }
            st.gmode = st.pmode = v; st.dirty = false; st.dstack = []; st.page = 1;
            if (P.period && v === "group") { applyPeriod(gbyKeys("group")); return; }
            persist(); drawSlicers(); drawChips(); refresh(); });
          return el("label", { title: tip, "class": st.pmode === v ? "on" : "" }, [r, el("span", { text: text })]);
        }
        // PRESETS (Detail view): the planner's usual groupings in one click - they set the rows level and run
        var preB = presetBtn();
        var stdGroupings = function () {
          var ok = function (k) { return LV[k] && LV[k].col && LV[k].col.charAt(0) !== "'"; }, stK = STORE_H.concat(SATTR_H), tK = TIME_H.concat(TATTR_H);
          return [{ label: (P.rowLabel || "Rows") + " - every row" + (P.period ? " (in the period's dates)" : ""), fn: function () { if (P.period) { applyPeriod(null); return; } st.preset = ""; st.dstack = []; st.dgk = null; st.filters = {}; st.tsel = []; st.psel = []; st.cf = {}; st.gbs = st.gbp = st.gbt = ""; st.gmode = st.pmode = "filter"; st.dirty = false; st.page = 1; st.pcols = null; persist(); if (PCOLS_ON) { M.go(location.pathname + location.search, true); return; } drawSlicers(); drawChips(); refresh(); } }, "-"]
            .concat((P.gbyCommon || []).filter(function (g) { return g.every(ok); }).map(function (g) {
              return { label: gbyLabel(g) + (P.period ? " × " + periodName() : ""), fn: function () {
                if (P.period) { applyPeriod(g); return; }
                st.preset = ""; st.dstack = []; st.dgk = null; st.filters = {}; st.tsel = []; st.psel = []; st.cf = {};
                st.gbs = g.filter(function (k) { return stK.indexOf(k) >= 0; }).join(",");
                st.gbt = g.filter(function (k) { return tK.indexOf(k) >= 0; }).join(",");
                st.gbp = g.filter(function (k) { return stK.indexOf(k) < 0 && tK.indexOf(k) < 0; }).join(",");
                st.gmode = st.pmode = st.gmode === "drill" ? "drill" : "group"; st.dirty = false; st.page = 1; st.pcols = null; persist(); if (PCOLS_ON) { M.go(location.pathname + location.search, true); return; } drawSlicers(); drawChips(); refresh(); } };
            }));
        };
        preB._std = stdGroupings; preStd = stdGroupings;
        slBox.appendChild(el("div", { "class": "sx-gm" }, [saveBtn(),
          mr("filter", "Filter rows", "Every row matching the dropdown picks"),
          mr("group", "Group by", gk.length ? "Group by " + gk.map(gbyName).join(" › ") : "One row per value of the levels ticked in the dropdowns")]));
      }
      if (st.view !== "detail") { presetBtn(); slBox.appendChild(saveBtn()); }
      var any = Object.keys(st.filters).length || st.tsel.length || st.psel.length || st.tmon.length || Object.keys(st.cf).length || (st.view === "detail" && st.gmode !== "filter");
      if (any) {
        var clr = el("button", { type: "button", "class": "clrall", text: "Clear all", title: "Remove every filter" });
        clr.addEventListener("click", function () { st.filters = {}; st.tsel = []; st.psel = []; st.tmon = []; st.cf = {}; st.gbs = ""; st.gbp = ""; st.gbt = ""; st.gmode = st.pmode = P.drill && st.gmode === "drill" ? "drill" : "filter"; st.dirty = false; st.dstack = []; st.dgk = null; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); });
        slBox.appendChild(clr);
      }
    }
    // ── MY PRESETS (10-Nov-2026): a viewer saves the report as it stands - view, slicers, Time / Parameter picks, column
    // filters, Group by / Drill-down, sort, Lakh / Cr, column order, widths, frozen columns, folded groups - under a
    // name, on the server (every PC, every login). One radio per preset marks the DEFAULT: it opens at each new login.
    // Cell formatting stays the admin's, report-wide (Format), so it shows in every preset.
    function snapshot() {
      st.topen = openList(); st.outline = OUT; if (st.groups) st.groups = JSON.parse(JSON.stringify(GRPS));
      var o = {}; PRESET_KEYS.forEach(function (k) { o[k] = JSON.parse(JSON.stringify(st[k] === undefined ? null : st[k])); });
      // 19-Nov-2026 (user: "V00743 formatted the report but RTNR63 does not see it"): a preset keeps only ITS OWN formatting
      // (made while it was open); otherwise null, so the report's formatting for everyone - and every later change to it -
      // keeps showing in the preset instead of a frozen copy of what was on screen when it was saved
      o.fmt = st.fmt && typeof st.fmt === "object" && Object.keys(st.fmt).length ? JSON.parse(JSON.stringify(st.fmt)) : null;
      return o;
    }
    function saveViews(views, dflt, msg) {
      return M.api("PUT", API + "/my-views", { views: views, default: dflt }).then(function (r) {
        MV.views = r.views || []; MV.default = r.default || null; if (Array.isArray(r.shared)) MV.shared = r.shared; if (msg) M.toast(msg, "ok"); return r; },
        function (e) { M.toast("Presets could not be saved: " + e.message, "bad"); throw e; });
    }
    function applyView(v) {
      M.closePop();
      if (v) M.store.set(P.stateKey, presetSaved(P, v));
      else { var cur = M.store.get(P.stateKey, {}) || {}; M.store.set(P.stateKey, { fopen: cur.fopen, tbHide: cur.tbHide }); }   // the standard report
      M.go(location.pathname + location.search, true);
    }
    var noteT = 0;
    function presetNote() {
      if (P.readOnly || !st.preset || Date.now() - noteT < 60000) return; noteT = Date.now();
      M.toast("Changed “" + st.preset + "” on screen - Save preset › Update to keep it.");
    }
    // PRESETS ALWAYS IN SIGHT (12-Nov-2026, user: "another user logs in - presets not showing"): the button lived in the
    // Filters row, which is folded for a new user (and hidden with the toolbar) - so they never saw it. Now it is the
    // toolbar's first button, and a "Presets" link in the folded strip; presetBtn() only keeps its label current.
    var prTb = el("button", { type: "button", "class": "btn sm sx-prb sx-prtb", title: "Presets - the DFS reports, everyone's shared presets, your own; save this report, pick the one that opens at login" });
    prTb.addEventListener("click", function () { openPresets(prTb); });
    var prStrip = el("button", { type: "button", "class": "sx-prstrip", title: "Presets", text: "★ Presets" });
    prStrip.addEventListener("click", function () { openPresets(prStrip); });
    function presetBtn() {
      if (!prTb) return null;   // not built yet (an early draw) - the toolbar build calls it again
      prTb.textContent = (st.preset ? "★ " + st.preset : "★ Presets") + " ▾";
      prTb.classList.toggle("on", !!st.preset);
      prStrip.textContent = st.preset ? "★ " + st.preset : "★ Presets";
      return prTb;
    }
    function openPresets(anchor) {
      var box = el("div", { "class": "sx-mv" }), nm = "dv" + Math.random().toString(36).slice(2);
      if (secOpen === null) secOpen = MV.views.concat(MV.shared).some(function (v) { return /\(DFS\)/.test(String(v.saved_at || "")); }) ? "dfs" : (MV.views.length || !MV.shared.length ? "mine" : "shared");
      // SEARCH (12-Nov-2026): narrows my presets and the shared ones by name (or by who saved it) as you type
      var q = "", find = el("input", { type: "search", "class": "sx-mvq", placeholder: "Search presets…", "aria-label": "Search presets" });
      find.addEventListener("input", function () { q = find.value.trim().toLowerCase(); draw(); });
      find.addEventListener("keydown", function (e) { if (e.key === "Escape" && find.value) { e.stopPropagation(); find.value = ""; q = ""; draw(); } });
      function hit(v) { return !q || String(v.name).toLowerCase().indexOf(q) >= 0 || String(v.owner_name || v.owner || "").toLowerCase().indexOf(q) >= 0; }
      // OTHER EXPLORERS' PRESETS (12-Nov-2026, user: "other DFS reports not showing"): the DFS Inventory / Day-trend reports
      // live with the explorer whose data they read; each shows here as its own section and opens there in a new tab
      var others = EXPL.filter(function (e) { return e.api !== P.api && e.stateKey; });
      others.forEach(function (e) {
        if (XV[e.id] && Date.now() - XV[e.id].at < 120000) return;
        M.get(e.api + "/my-views").then(function (r) {
          XV[e.id] = { at: Date.now(), list: (r && r.views || []).concat(r && r.shared || []) }; if (box.isConnected) draw();
        }, function () { XV[e.id] = { at: Date.now(), list: [] }; });
      });
      // VIEW IN PLACE (12-Nov-2026, user): the other explorer's report opens inside this page - same address, no new tab
      function openOther(e, v) {
        M.store.set(e.stateKey, presetSaved(e, v));
        M.closePop();
        var host = M.route ? M.route(location.pathname) : null;
        if (host && host.id === e.id) { if (M.unembed) M.unembed(); else M.go(location.pathname + location.search, true); return; }   // the page's own explorer
        if (M.embed) M.embed(e.id, e.title); else M.go("/mis/" + e.id);
      }
      function uniqName(n0) { var n = n0, i = 2; while (MV.views.some(function (x) { return x.name === n; })) n = n0 + " " + (i++); return n; }
      function copyOf(v) {
        var n = uniqName(v.name + " copy");
        var item = { name: n, state: JSON.parse(JSON.stringify(v.state || {})), saved_at: new Date().toISOString().slice(0, 16).replace("T", " ") };
        saveViews(MV.views.concat([item]), MV.default, "Copied as “" + n + "” - yours to rename and change.").then(function () { renameNext = n; draw(); }, draw);
      }
      var renameNext = null;
      function row(v) {
        var shared = !!(v && v.owner), key = v ? (shared ? "@" + v.owner + ":" + v.name : v.name) : null;
        var name = v ? v.name : "", isDef = v ? MV.default === key : !MV.default;
        var r = el("input", { type: "radio", name: nm, checked: isDef ? "checked" : null, title: "Open this at every login", "aria-label": "Default: " + (v ? v.name : "standard report") });
        r.addEventListener("change", function () { saveViews(MV.views, key, v ? "“" + v.name + "” opens at every login." : "The standard report opens at login.").then(draw, draw); });
        var go = el("button", { type: "button", "class": "nm" + (v && st.preset === v.name ? " cur" : ""), title: v ? "Open “" + v.name + "”" + (v.saved_at ? " (saved " + v.saved_at + ")" : "") : "The report as the admin set it - no slicers or picks",
          text: v ? v.name : "Standard report" });
        go.addEventListener("click", function () { applyView(v); });
        var kids = [r, go];
        if (shared) kids.push(el("span", { "class": "own", text: v.owner_name || v.owner, title: "Saved by " + (v.owner_name || v.owner) + " (" + v.owner + ")" }));
        if (v && st.preset === v.name) kids.push(el("span", { "class": "tag", text: "in use" }));
        var cp = v ? el("button", { type: "button", "class": "ic", title: "Copy - save it as your own preset under a new name", "aria-label": "Copy " + v.name }, [M.icon("copy", 13)]) : null;
        if (cp) cp.addEventListener("click", function () { copyOf(v); });
        if (shared) kids.push(el("span", { style: { flex: "1" } }), cp);
        if (v && !shared) {
          var ren = el("button", { type: "button", "class": "ic", title: "Rename", "aria-label": "Rename " + v.name }, [M.icon("edit", 13)]);
          var del = el("button", { type: "button", "class": "ic", title: "Delete", "aria-label": "Delete " + v.name }, [M.icon("trash", 13)]);
          ren.addEventListener("click", function () {
            var inp = el("input", { type: "text", value: v.name, maxlength: "60", "aria-label": "New name" }), okb = el("button", { type: "button", "class": "btn sm primary", text: "OK" });
            function done() {
              var n = inp.value.replace(/\s+/g, " ").trim(); if (!n || n === v.name) { draw(); return; }
              if (MV.views.some(function (x) { return x.name === n; })) { M.toast("There is already a preset called “" + n + "”.", "bad"); return; }
              var old = v.name, views = MV.views.map(function (x) { return x.name === old ? Object.assign({}, x, { name: n }) : x; });
              saveViews(views, MV.default === old ? n : MV.default, "Renamed to “" + n + "”.").then(function () {
                if (st.preset === old) { st.preset = n; persist(); drawSlicers(); } draw();
                // 24-Nov-2026: CENTRAL-REPORTS links follow the new name (a filed preset is a link by name)
                M.api("POST", PLIB + "/relink", { api: API, name: old, new_name: n }).then(function (x) {
                  if (x && x.relinked) M.toast("Renamed to “" + n + "” - its " + x.relinked + " CENTRAL-REPORTS link" + (x.relinked === 1 ? "" : "s") + " follow" + (x.relinked === 1 ? "s" : "") + " the new name.", "ok");
                }, function () { M.toast("Renamed, but its CENTRAL-REPORTS links could not be updated - file it again there.", "bad"); });
              }, draw);
            }
            okb.addEventListener("click", done); inp.addEventListener("keydown", function (e) { if (e.key === "Enter") done(); if (e.key === "Escape") draw(); });
            M.clear(line).appendChild(r); line.appendChild(inp); line.appendChild(okb); inp.focus(); inp.select();
          });
          // DELETE ASKS FIRST (24-Nov-2026, user: "presets added in CENTRAL-REPORTS - confirmation pop-up when deleting from
          // the explorer, think accordingly"): one click used to delete at once, and a preset filed in CENTRAL-REPORTS then
          // vanished for everyone opening those folders. The prompt says where it is filed (and whose folders), what else
          // changes (login preset, the report on screen), and that it cannot be undone; your own folders drop the link.
          del.addEventListener("click", function () {
            M.closePop();
            M.get(PLIB + "/usage?api=" + encodeURIComponent(API) + "&name=" + encodeURIComponent(v.name)).then(function (u) { return { f: (u && u.filed) || [] }; },
              function () { return { f: [], unknown: true }; }).then(function (u) {
              var f = u.f, others = f.filter(function (x) { return !x.mine; });
              var lines = [];
              if (f.length) lines.push("It is filed in CENTRAL-REPORTS: " + f.map(function (x) { return x.path + (x.mine ? "" : " (" + x.owner_name + "'s folder)"); }).join("; ") +
                ". Everyone who opens " + (f.length === 1 ? "that folder" : "those folders") + " loses it" +
                (others.length ? " - your folders drop the link; the other folders show it as missing to their owner" : "") + ".");
              else if (u.unknown) lines.push("CENTRAL-REPORTS could not be checked - if it is filed there, it disappears from those folders.");
              if (MV.default === v.name) lines.push("It opens at your login - the standard report opens instead.");
              if (st.preset === v.name) lines.push("It is the report on your screen now.");
              lines.push("This cannot be undone. To change it instead, open it and use Save preset › Update.");
              return M.confirm(f.length ? "Delete “" + v.name + "” - it is in CENTRAL-REPORTS?" : "Delete the preset “" + v.name + "”?", lines.join(" "), "Delete", true).then(function (ok) {
                if (!ok) return;
                var views = MV.views.filter(function (x) { return x.name !== v.name; });
                saveViews(views, MV.default === v.name ? null : MV.default, f.length ? null : "Deleted “" + v.name + "”.").then(function () {
                  if (st.preset === v.name) { st.preset = ""; persist(); drawSlicers(); }
                  if (!f.length) return;
                  M.api("POST", PLIB + "/unlink", { api: API, name: v.name }).then(function (x) {
                    var km = (x && x.kept_missing) || [];
                    M.toast("Deleted “" + v.name + "”" + (x && x.removed ? " and took it out of " + x.removed + " of your CENTRAL-REPORTS folder" + (x.removed === 1 ? "" : "s") : "") +
                      (km.length ? "; " + km.map(function (k) { return k.owner_name; }).join(", ") + " will see it as missing in their folder" + (km.length === 1 ? "" : "s") : "") + ".", "ok");
                  }, function () { M.toast("Deleted “" + v.name + "”, but its CENTRAL-REPORTS links could not be removed - remove them in CENTRAL-REPORTS.", "bad"); });
                });
              });
            });
          });
          kids.push(el("span", { style: { flex: "1" } }), cp, ren, del);
          if (renameNext === v.name) { renameNext = null; setTimeout(function () { ren.click(); }, 0); }
        }
        var line = el("div", { "class": "r" + (isDef ? " def" : "") }, kids);
        return line;
      }
      // ACCORDION (12-Nov-2026): My presets / Shared by others / Standard groupings / Day wise trend fold to one line
      // each, one open at a time (My presets first); a search opens every section that has a match
      function sec(id, title, count, note, fill) {
        var on = q ? count > 0 : secOpen === id;
        var hd = el("button", { type: "button", "class": "sx-acc sx-mvs" + (on ? " on" : ""), "data-id": id, "aria-expanded": on ? "true" : "false" },
          [el("b", { text: title }), el("span", { "class": "cnt", text: String(count) }), note ? el("span", { "class": "muted tiny", text: note }) : null]);
        hd.addEventListener("click", function () {
          if (q) return;
          // keep the list where it was (a redraw would jump to the top) and bring the opened section into view
          var sc = box.closest(".pop"), y = sc ? sc.scrollTop : 0;
          secOpen = secOpen === id ? null : id; draw();
          if (sc) { sc.scrollTop = y; var h2 = box.querySelector('.sx-mvs[data-id="' + id + '"]'); if (h2 && secOpen === id) h2.scrollIntoView({ block: "nearest" }); var nx = h2 && h2.nextSibling; if (nx && secOpen === id) nx.scrollIntoView({ block: "nearest" }); }
        });
        box.appendChild(hd);
        if (on) { var body = el("div", { "class": "sx-mvb" }); box.appendChild(body); fill(body); }
      }
      function draw() {
        M.clear(box);
        var sb = el("button", { type: "button", "class": "btn sm sx-svlink" }, [M.icon("plus", 13), st.preset ? "Save / update this report…" : "Save this report as a preset…"]);
        sb.addEventListener("click", function () { openSave(anchor); });
        box.appendChild(el("div", { "class": "svtop" }, [sb, el("span", { "class": "muted tiny", text: "◉ = opens at login" })]));
        // DFS REPORTS (12-Nov-2026, user: "another user does not see the presets"): the reports brought over from DFS
        // (saved_at marked "(DFS)") get their own section, first and open for EVERY user - not folded away under
        // Shared by others; My presets / Shared by others keep what people saved themselves
        function isDfs(v) { return /\(DFS\)/.test(String(v.saved_at || "")); }
        var dfs = MV.views.filter(isDfs).concat(MV.shared.filter(isDfs)).filter(hit);
        var mine = MV.views.filter(function (v) { return !isDfs(v); }).filter(hit), theirs = MV.shared.filter(function (v) { return !isDfs(v); }).filter(hit), stdRow = !q || "standard report".indexOf(q) >= 0;
        if (dfs.length) sec("dfs", "DFS reports", dfs.length, "for everyone · open · ◉ default · copy to change", function (b) { dfs.forEach(function (v) { b.appendChild(row(v)); }); });
        sec("mine", "My presets", mine.length + (stdRow ? 1 : 0), st.preset && !q ? "in use: " + st.preset : "", function (b) {
          if (stdRow) b.appendChild(row(null));
          mine.forEach(function (v) { b.appendChild(row(v)); });
          if (!mine.length && !q) b.appendChild(el("div", { "class": "muted tiny", style: { padding: "2px 4px 6px 26px" }, text: "None yet - set the report up, then save it (or copy one shared by others)." }));
        });
        if (theirs.length || (!q && MV.shared.some(function (v) { return !isDfs(v); }))) sec("shared", "Shared by others", theirs.length, "open · ◉ default · copy to change", function (b) { theirs.forEach(function (v) { b.appendChild(row(v)); }); });
        var anyOther = false;
        others.forEach(function (e) {
          var xv = XV[e.id], list = xv ? xv.list.filter(hit) : null;
          if ((q || xv) && (!list || !list.length)) return;   // nothing there (or nothing matching): no section
          if (list && list.length) anyOther = true;
          sec("x:" + e.id, e.title, list ? list.length : 0, list ? "opens here, in this page" : "loading…", function (b) {
            (list || []).forEach(function (v) {
              var go = el("button", { type: "button", "class": "nm", title: "Show “" + v.name + "” (" + e.title + ") here, in this page" + (v.saved_at ? " · saved " + v.saved_at : ""), text: v.name });
              go.addEventListener("click", function () { openOther(e, v); });
              b.appendChild(el("div", { "class": "r" }, [el("span", { style: { width: "16px", display: "inline-block" } }), go,
                v.owner ? el("span", { "class": "own", text: v.owner_name || v.owner }) : null]));
            });
            if (!list) b.appendChild(el("div", { "class": "muted tiny", style: { padding: "4px 8px" }, text: "Loading…" }));
          });
        });
        if (q && !mine.length && !theirs.length && !stdRow && !anyOther) box.appendChild(el("div", { "class": "muted tiny", style: { padding: "6px 4px 8px 8px" }, text: "No preset matches “" + find.value.trim() + "”." }));
        if (q) return;
        var std = anchor._std ? anchor._std() : (st.view === "detail" && preStd ? preStd() : null);
        if (std && std.length) sec("std", "Standard groupings", std.length, "", function (b) {
          std.forEach(function (it) { var x = el("button", { type: "button", "class": "nm std", text: it.label }); x.addEventListener("click", function () { M.closePop(); it.fn(); }); b.appendChild(x); });
        });
        if (P.trendTo) sec("trend", "Day wise trend", P.trendTo.types.length, "these rows by day / week / month…", function (b) {
          P.trendTo.types.forEach(function (t) {
            var x = el("button", { type: "button", "class": "nm std", title: "Opens the Day Wise Trend Explorer in a new tab", text: t[0] + " wise trend ↗" });
            x.addEventListener("click", function () {
              M.closePop();
              var rows = st.view === "detail" ? gbyKeys("group") : st.levels.slice(0, 2);
              M.store.set(P.trendTo.key, { p: t[1], rows: rows.filter(function (k) { return k !== "COMPANY"; }), filters: JSON.parse(JSON.stringify(st.filters || {})), from: P.title + (st.preset ? " · " + st.preset : "") });
              // a NEW browser tab (12-Nov-2026, user): this report stays as it is in its own tab
              var w = window.open(P.trendTo.page, "_blank");
              if (!w) M.go(P.trendTo.page);   // pop-ups blocked: open here as before
            });
            b.appendChild(x);
          });
        });
      }
      draw();
      M.popover(anchor, [el("div", { "class": "pop-b sx-mvp" }, [find, box])]);
      if (!(M.isPhone && M.isPhone())) setTimeout(function () { find.focus(); }, 0);
    }
    var preStd = null, secOpen = null, XV = {};   // null = not picked yet: My presets, or Shared by others when the viewer has none
    function saveBtn() {
      var b = el("button", { type: "button", "class": "btn sm sx-svb", title: "Save the report as it stands as one of your presets" }, [M.icon("plus", 13), "Save preset"]);
      b.addEventListener("click", function () { openSave(b); });
      return b;
    }
    // SAVE: a name (the preset in use is filled in - Update keeps its name), "open at login", Save / Update
    function openSave(anchor) {
      var box = el("div", { "class": "sx-mv" });
      var inp = el("input", { type: "text", maxlength: "60", placeholder: "Name this report…", value: st.preset || "", "aria-label": "Preset name" });
      var sv = el("button", { type: "button", "class": "btn sm primary" });
      var cb = el("input", { type: "checkbox", checked: st.preset && MV.default === st.preset ? "checked" : null });
      function nm() { return inp.value.replace(/\s+/g, " ").trim(); }
      function label() { sv.textContent = MV.views.some(function (x) { return x.name === nm(); }) ? "Update" : "Save"; }
      inp.addEventListener("input", label); label();
      function save() {
        var n = nm();
        if (!n) { M.toast("Give the preset a name.", "bad"); inp.focus(); return; }
        var item = { name: n, state: snapshot(), saved_at: new Date().toISOString().slice(0, 16).replace("T", " ") }, had = MV.views.some(function (x) { return x.name === n; });
        var views = had ? MV.views.map(function (x) { return x.name === n ? item : x; }) : MV.views.concat([item]);
        var dflt = cb.checked ? n : (MV.default === n ? null : MV.default);
        saveViews(views, dflt, (had ? "Updated “" : "Saved “") + n + "”" + (dflt === n ? " - it opens at every login." : ".")).then(function () { M.closePop(); st.preset = n; st.pLay = true; st.fmt = item.state.fmt; persist(); drawSlicers(); }, function () {});
      }
      sv.addEventListener("click", save); inp.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); });
      box.appendChild(el("div", { "class": "h" }, [el("b", { text: "Save preset" }), el("span", { "class": "muted tiny", text: MV.views.length + " saved · a new name saves a new preset" })]));
      box.appendChild(el("div", { "class": "sv", style: { borderTop: "0", marginTop: "2px", paddingTop: "2px" } }, [inp, sv]));
      box.appendChild(el("div", { "class": "sv2" }, [el("label", { "class": "muted tiny" }, [cb, " open at login (default)"]),
        el("span", { "class": "muted tiny", text: "Saves: view, slicers, Time / Parameter, column filters, Group by, sort, Lakh / Cr, column order, widths, frozen columns." })]));
      M.popover(anchor, [el("div", { "class": "pop-b" }, [box])]);
      setTimeout(function () { inp.focus(); inp.select(); }, 0);
    }
    // PERIOD (Day Wise Trend, 11-Nov-2026): "Day / Week / Month / Qtr / Year / Festival / Season, from - to, against
    // store x maj-cat, in a time hierarchy column". The days of the range become the Day slicer; the rows are the picked
    // rows level x the period, exactly (no levels above), sorted store › maj-cat › time - one block per store x maj-cat.
    function isoDay(dd) { return dd.toISOString().slice(0, 10); }
    // the periods of one kind between the first day and the as-of day, as the server labels them:
    // [{key, label, a: first day, b: last day}] - Week = V2's fiscal week (FY Apr-Mar, week 1 = 1-Apr to the first Sunday,
    // then Monday-Sunday), Qtr = FY quarter, Year = FY
    var MON3U = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], MON3T = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    function periodList(kind, min, max) {
      var out = [], idx = {}, d = new Date(min + "T00:00:00Z"), end = new Date(max + "T00:00:00Z");
      while (d <= end) {
        var y = d.getUTCFullYear(), m = d.getUTCMonth(), fy = m >= 3 ? y : y - 1, fyl = String(fy).slice(2) + "-" + String(fy + 1).slice(2), key, label;
        if (kind === "MON") { key = y + "-" + (m < 9 ? "0" : "") + (m + 1); label = MON3U[m] + "-" + String(y).slice(2); }
        else if (kind === "QTR") { var q = Math.floor(((m + 9) % 12) / 3) + 1; key = fy + "Q" + q; label = "Q" + q + " FY" + fyl; }
        else if (kind === "FY") { key = String(fy); label = "FY " + fy + "-" + String(fy + 1).slice(2); }
        else {   // WK
          var fs = Date.UTC(fy, 3, 1), dowFs = (new Date(fs).getUTCDay() + 6) % 7, wk = 1 + Math.floor(((d - fs) / 864e5 + dowFs) / 7);
          key = fy + "W" + wk; label = "W" + (wk < 10 ? "0" : "") + wk + " FY" + fyl;
        }
        var ds = isoDay(d);
        if (!idx[key]) { idx[key] = { key: key, label: label, a: ds, b: ds }; out.push(idx[key]); } else idx[key].b = ds;
        d.setUTCDate(d.getUTCDate() + 1);
      }
      if (kind === "WK") out.forEach(function (p) { var A = p.a.split("-"), B = p.b.split("-"); p.label += " · " + A[2] + " " + MON3T[Number(A[1]) - 1] + " – " + B[2] + " " + MON3T[Number(B[1]) - 1]; });
      return out;
    }
    // PERIOD AS THE TIME GRAIN (11-Nov-2026): whatever grouping opens - a preset, the Group by picks, the Period box's
    // own Rows - its rows are those levels x the picked period, inside the period's from - to (the days as the Day slicer)
    function curPeriod() {
      if (st.period && st.period.p && LV[st.period.p]) return st.period;
      var asOf = String((meta.ready && meta.ready.as_of) || "").slice(0, 10), d0 = new Date(asOf + "T00:00:00Z");
      // 20-Nov-2026: an explorer may open on its own default period (ST-MJ Gap: the newest stock day, a snapshot)
      if (P.periodDefault) return P.periodDefault(asOf);
      d0.setUTCMonth(d0.getUTCMonth() - 2); d0.setUTCDate(1);
      return { p: "MON", from: isoDay(d0), to: asOf, rows: 0 };
    }
    function periodName() { var c = curPeriod(), t = (P.period.types.filter(function (x) { return x[1] === c.p; })[0] || [c.p])[0]; return t; }
    function applyPeriod(keys, extra, keep) {   // keys: the rows levels (time levels dropped), or null = every row in the range
      var wasTree = periodState(keys, extra, keep);
      persist(); if (keep) presetNote();
      if (wasTree) { M.go(location.pathname + location.search, true); return; }
      drawPath(); drawSlicers(); drawChips(); refresh();
    }
    // extra: other filters to keep (store / product picks handed over from ST-ARTICLE) - only levels this table has
    // keep (19-Nov-2026, user: "when I change the period, do not change the preset - just show / hide the column"): the
    // Period box's own picks keep the open preset - its name, its slicers (store / product), column filters, sort and
    // layout; only the period, its days and the time column change (the old period's column goes, the new one shows)
    function periodState(keys, extra, keep) {
      var c = curPeriod(), days = [], dd = new Date(c.from + "T00:00:00Z"), end = new Date(c.to + "T00:00:00Z");
      while (dd <= end && days.length <= 1900) { days.push(isoDay(dd)); dd.setUTCDate(dd.getUTCDate() + 1); }
      if (P.periodSnap) days = P.periodSnap(days, meta);   // 20-Nov-2026: a snapshot explorer keeps one day per period
      var tk = (P.timeH || []).concat(P.timeAttrH || []), view0 = st.view, f0 = st.filters || {}, sort0 = st.sort, desc0 = st.desc;
      var tcol = {}; tk.forEach(function (k) { if (LV[k]) { tcol["_d_" + LV[k].col] = 1; if (LV[k].lc) tcol["_d_" + LV[k].lc] = 1; } });
      st.period = c; st.dstack = []; st.tsel = []; st.gbs = st.gbp = st.gbt = "";
      if (!keep) { st.preset = ""; st.psel = []; st.cf = {}; }
      st.filters = { DAY: days }; st.view = "detail"; st.dirty = false; st.page = 1;
      if (keep) Object.keys(f0).forEach(function (k) { if (LV[k] && tk.indexOf(k) < 0 && k !== "DAY" && Array.isArray(f0[k]) && f0[k].length) st.filters[k] = f0[k].slice(); });
      if (keep) Object.keys(st.cf || {}).forEach(function (k) { if (tcol[k]) delete st.cf[k]; });
      Object.keys(extra || {}).forEach(function (k) { if (LV[k] && tk.indexOf(k) < 0 && k !== "DAY" && Array.isArray(extra[k]) && extra[k].length) st.filters[k] = extra[k].slice(); });
      if (keys === null) { st.dgk = null; st.gmode = st.pmode = "filter"; }
      else {
        var rows = keys.filter(function (k) { return LV[k] && tk.indexOf(k) < 0; });
        st.dgk = rows.concat([c.p]); st.gmode = st.pmode = "group";
        st.sort = "_d_" + LV[rows.length ? rows[0] : c.p].col; st.desc = false;
        if (keep && sort0 && !tcol[sort0]) { st.sort = sort0; st.desc = desc0; }   // the preset's own sort stays
      }
      return view0 !== "detail";
    }
    // HAND-OVER (12-Nov-2026, user: "Day Wise Trend Explorer we want in ST-ARTICLE Explorer, in Presets"): ST-ARTICLE's
    // Presets › Day wise trend leaves {p, rows, filters} here; the period's range defaults by type
    if (P.period) (function () {
      var h = M.store.get(P.handKey || "dtx.handoff", null);
      if (!h || !h.p || !LV[h.p]) return;
      M.store.set(P.handKey || "dtx.handoff", null);
      var asOf = String((meta.ready && meta.ready.as_of) || "").slice(0, 10); if (!asOf) return;
      var d0 = new Date(asOf + "T00:00:00Z");
      if (h.p === "DAY") d0.setUTCDate(d0.getUTCDate() - 29);
      else if (h.p === "WK") d0.setUTCDate(d0.getUTCDate() - 83);
      else if (h.p === "MON") { d0.setUTCMonth(d0.getUTCMonth() - 2); d0.setUTCDate(1); }
      else d0 = new Date(P.period.min + "T00:00:00Z");
      var from = isoDay(d0) < P.period.min ? P.period.min : isoDay(d0);
      st.period = { p: h.p, from: from, to: asOf, rows: 0 };
      periodState(Array.isArray(h.rows) && h.rows.length ? h.rows : ["ST", "MAJ_CAT"], h.filters || {});
      persist();
      M.toast("Day wise trend by " + (P.period.types.filter(function (x) { return x[1] === h.p; })[0] || [h.p])[0].toLowerCase() + " - rows and filters from " + (h.from || "the other explorer") + ".", "ok");
    })();
    // 20-Nov-2026: an explorer with a default period (ST-MJ Gap: the newest stock day) opens on it when nothing is picked
    // 20-Nov-2026 (user: "DFS shows correct data, V2Pulse not"): P.periodAlways - a snapshot explorer (ST-MJ Gap) opens on the
    // newest day every time, not on a range remembered from an earlier visit (two days would add their counts up); a rolling
    // period ({last: N}) or a preset link keeps its own
    if (P.period && P.periodDefault && meta.ready && (!(st.period && st.period.p) || (P.periodAlways && !Number(st.period.last) && !M.qs("preset"))))
      { st.period = P.periodDefault(String(meta.ready.as_of || "").slice(0, 10));
        // a remembered grouping by another time level (Day…) follows the default period's level
        var tk0 = (P.timeH || []).concat(P.timeAttrH || []);
        if (Array.isArray(st.dgk)) { var g0 = st.dgk.filter(function (k) { return tk0.indexOf(k) < 0; }); if (st.dgk.some(function (k) { return tk0.indexOf(k) >= 0; })) st.dgk = g0.concat([st.period.p]); } }
    // ROLLING PERIOD (12-Nov-2026, DFS day-trend reports as presets): a preset whose period says {last: N} keeps the last
    // N days up to the as-of date - worked out afresh at every open, so the preset never goes stale
    if (P.period && st.period && Number(st.period.last) > 0) (function () {
      var asOf = String((meta.ready && meta.ready.as_of) || "").slice(0, 10); if (!asOf) return;
      var n = Math.min(400, Number(st.period.last)), d0 = new Date(asOf + "T00:00:00Z"); d0.setUTCDate(d0.getUTCDate() - (n - 1));
      var from = isoDay(d0) < P.period.min ? P.period.min : isoDay(d0), days = [], dd = new Date(from + "T00:00:00Z"), end = new Date(asOf + "T00:00:00Z");
      while (dd <= end && days.length <= 1900) { days.push(isoDay(dd)); dd.setUTCDate(dd.getUTCDate() + 1); }
      st.period = { p: st.period.p || "DAY", from: from, to: asOf, rows: st.period.rows || 0, last: n };
      if (P.periodSnap) days = P.periodSnap(days, meta);
      st.filters = Object.assign({}, st.filters || {}, { DAY: days });
    })();
    // COLUMN FAMILY (20-Nov-2026, user: "column family shown as a dropdown after the Period tab"): one pick shows one family
    // (STR ( L-7D), SALES-PSF-ACH% ( L-30D)…) - the same column ticks as Parameter (st.psel), so the two always agree and a
    // preset keeps it; "All families" clears the ticks. Opt-in per explorer (P.familyPick). View only: picking is viewing.
    // PLAN MONTHS (20-Nov-2026, user: "showing only Nov and Dec - from where will I select other months?"): with fixed
    // CM / CM+1 plan columns (P.fixedSlots), the viewer ticks further months here (CM+2 … CM+11); each adds its plan
    // columns, named in the heading ("CM+2 JAN-27 INT-PR-Q (MJ)"), right after the CM+1 ones. Kept in the view and in
    // presets (st.pmx). View only: choosing months is viewing.
    function planMonthsPanel() {
      var as = String((meta.ready && meta.ready.as_of) || ""), fy = Number(as.slice(0, 4)), fm = Number(as.slice(5, 7));
      var MN = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
      function tag(n) { if (!fy) return n ? "CM+" + n : "CM"; var mm = (fm - 1 + n) % 12, yy = fy + Math.floor((fm - 1 + n) / 12); return (n ? "CM+" + n : "CM") + " " + MN[mm] + "-" + String(yy).slice(2); }
      var picked = (st.pmx || []).slice().sort(function (a, b) { return a - b; });
      var btn = el("button", { type: "button", "class": "btn sm sx-pmb", "data-ro-ok": "1", title: "Pick the plan months to show as columns" },
        [el("span", { text: "CM, CM+1" + (picked.length ? ", " + picked.map(function (n) { return "CM+" + n; }).join(", ") : "") }), el("span", { text: " ▾" })]);
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var old = document.querySelector(".sx-pmpop"); if (old) { old.remove(); return; }
        var r = btn.getBoundingClientRect(), pop = el("div", { "class": "sx-pmpop", "data-ro-ok": "1" }), grid = el("div", { "class": "gr" });
        pop.appendChild(el("div", { "class": "hd", text: "Plan months to show" }));
        pop.appendChild(grid);
        var boxes = [];
        for (var n = 0; n < 12; n++) {
          var cb = el("input", { type: "checkbox", value: String(n) });
          if (n < 2) { cb.checked = true; cb.disabled = true; } else cb.checked = picked.indexOf(n) >= 0;
          boxes.push(cb);
          grid.appendChild(el("label", { "class": "it" + (n < 2 ? " fixed" : "") }, [cb, el("span", { text: tag(n) })]));
        }
        var ok = el("button", { type: "button", "class": "btn sm primary", text: "Show" }), clr = el("button", { type: "button", "class": "btn sm", text: "Only CM, CM+1" });
        pop.appendChild(el("div", { "class": "ft" }, [clr, ok]));
        function apply(list) { pop.remove(); st.pmx = list; persist(); M.go(location.pathname + location.search, true); }
        ok.addEventListener("click", function () { apply(boxes.filter(function (b) { return b.checked && !b.disabled; }).map(function (b) { return Number(b.value); })); });
        clr.addEventListener("click", function () { apply([]); });
        pop.addEventListener("click", function (ev) { ev.stopPropagation(); });
        document.body.appendChild(pop);
        // 20-Nov-2026 (user: "the plan month dropdown is cut off"): always on screen - below the button when it fits,
        // otherwise above it; never wider / taller than the window (the months scroll, the buttons stay)
        (function place() {
          var vw = window.innerWidth, vh = window.innerHeight, pw = Math.min(300, vw - 16);
          pop.style.width = pw + "px";
          pop.style.left = Math.round(Math.max(8, Math.min(r.right - pw, vw - pw - 8))) + "px";
          var below = vh - r.bottom - 12, above = r.top - 12, h = pop.offsetHeight;
          if (h <= below || below >= above) { pop.style.top = Math.round(r.bottom + 4) + "px"; pop.style.maxHeight = Math.max(160, below) + "px"; }
          else { pop.style.maxHeight = Math.max(160, above) + "px"; pop.style.top = Math.round(Math.max(8, r.top - 4 - Math.min(h, above))) + "px"; }
        })();
        setTimeout(function () { document.addEventListener("click", function off() { pop.remove(); document.removeEventListener("click", off); }); }, 0);
      });
      return el("div", { "class": "sx-per sx-pmon", "data-ro-ok": "1" }, [el("span", { "class": "lb", text: "Plan months" }), btn]);
    }
    function familyPanel() {
      var vc = COLS.filter(function (c) { return c.f !== "t" && !monOf(c) && !c.calc && !c.blank; }), fams = [], byF = {};
      vc.forEach(function (c) { var f = colParam(c); if (!f || f === "Rows") return; if (!byF[f]) { byF[f] = []; fams.push(f); } byF[f].push(c.k); });
      var picked = st.psel.filter(function (k) { return !isTxt(k); }), cur = "";
      fams.forEach(function (f) { if (picked.length && picked.length === byF[f].length && byF[f].every(function (k) { return picked.indexOf(k) >= 0; })) cur = f; });
      // 23-Nov-2026: linked families (columns from other explorers) come after the report's own, one <optgroup> per source
      // ("From ST-ARTICLE Explorer"), each option named as in its own explorer ("Sale"); the value stays the full family
      var ownF = [], lkF = {}, lkOrd = [];
      fams.forEach(function (f) { var x = linkSplit(f); if (!x) { ownF.push(f); return; } var k = x.key || x.name; if (!lkF[k]) { lkF[k] = { name: x.name, fs: [] }; lkOrd.push(k); } lkF[k].fs.push(f); });
      lkOrd.sort(function (a, b) { return famRank(lkF[a].fs[0]) - famRank(lkF[b].fs[0]); });
      function famOpt(f, txt) { return el("option", { value: f, text: txt, selected: f === cur ? "selected" : null }); }
      var sel = el("select", { "aria-label": "Column family" }, [el("option", { value: "", text: "All families" })].concat(
        picked.length && !cur ? [el("option", { value: "_custom", text: "Custom (" + picked.length + " columns)", selected: "selected" })] : []).concat(
        ownF.map(function (f) { return famOpt(f, f); })).concat(
        lkOrd.map(function (k) { var g = lkF[k]; return el("optgroup", { label: "From " + g.name, title: srcTitle(k) },
          g.fs.sort(function (a, b) { return famRank(a) - famRank(b); }).map(function (f) { var x = linkSplit(f); return famOpt(f, x.mk + " " + x.rest + (LV_BADGE[x.lv] ? " (" + LV_BADGE[x.lv] + ")" : "")); })); })));
      sel.addEventListener("change", function () {
        if (sel.value === "_custom") return;
        var keepTxt = st.psel.filter(isTxt);
        st.psel = keepTxt.concat(sel.value ? byF[sel.value].slice() : []);
        persist(); drawSlicers(); redraw();
      });
      return el("div", { "class": "sx-per sx-fam", "data-ro-ok": "1" }, [el("span", { "class": "lb", text: "Column family" }), sel]);
    }
    function periodPanel() {
      var PD = P.period, asOf = String((meta.ready && meta.ready.as_of) || "").slice(0, 10), cur = st.period || {};
      var d0 = new Date(asOf + "T00:00:00Z"); d0.setUTCMonth(d0.getUTCMonth() - 2); d0.setUTCDate(1);
      var pk = cur.p && LV[cur.p] ? cur.p : "MON", from = cur.from || isoDay(d0), to = cur.to || asOf, ri = Number(cur.rows) || 0;
      var box = el("div", { "class": "sx-per", "data-ro-ok": "1" }), pick = el("span", { "class": "pk" }), getRange = null;   // view only: picking a period is viewing
      var seg = el("div", { "class": "seg", role: "group", "aria-label": "Period" });
      // the From / To pickers follow the period: dates for Day / Festival / Season, a month picker for Month,
      // lists of weeks / quarters / years for the rest - whatever is picked becomes its first and last day
      function drawPick() {
        M.clear(pick);
        if (pk === "MON") {
          var fm = el("input", { type: "month", value: from.slice(0, 7), min: PD.min.slice(0, 7), max: asOf.slice(0, 7), "aria-label": "From month" });
          var tm = el("input", { type: "month", value: to.slice(0, 7), min: PD.min.slice(0, 7), max: asOf.slice(0, 7), "aria-label": "To month" });
          pick.appendChild(el("span", { "class": "lb", text: "From" })); pick.appendChild(fm); pick.appendChild(el("span", { "class": "lb", text: "To" })); pick.appendChild(tm);
          getRange = function () {
            if (!fm.value || !tm.value) return null;
            var e = new Date(Date.UTC(Number(tm.value.slice(0, 4)), Number(tm.value.slice(5, 7)), 0));
            return [fm.value + "-01", isoDay(e) > asOf ? asOf : isoDay(e)];
          };
        } else if (pk === "WK" || pk === "QTR" || pk === "FY") {
          var list = periodList(pk, PD.min, asOf);
          function sel(lab, val, last) {
            var at = list.filter(function (p) { return val >= p.a && val <= p.b; })[0] || (last ? list[list.length - 1] : list[0]);
            return el("select", { "aria-label": lab }, list.map(function (p) { return el("option", { value: p.key, text: p.label, selected: p === at ? "selected" : null }); }));
          }
          var fs = sel("From", from, false), ts = sel("To", to, true);
          pick.appendChild(el("span", { "class": "lb", text: "From" })); pick.appendChild(fs); pick.appendChild(el("span", { "class": "lb", text: "To" })); pick.appendChild(ts);
          getRange = function () {
            var a = list.filter(function (p) { return p.key === fs.value; })[0], b = list.filter(function (p) { return p.key === ts.value; })[0];
            return a && b ? [a.a, b.b] : null;
          };
        } else {
          var fi = el("input", { type: "date", value: from, min: PD.min, max: asOf, "aria-label": "From date" }), ti = el("input", { type: "date", value: to, min: PD.min, max: asOf, "aria-label": "To date" });
          pick.appendChild(el("span", { "class": "lb", text: "From" })); pick.appendChild(fi); pick.appendChild(el("span", { "class": "lb", text: "To" })); pick.appendChild(ti);
          getRange = function () { return fi.value && ti.value ? [fi.value, ti.value] : null; };
        }
      }
      PD.types.forEach(function (t) {
        if (!LV[t[1]]) return;
        var b = el("button", { type: "button", "aria-pressed": String(pk === t[1]), text: t[0] });
        b.addEventListener("click", function () {
          var r = getRange && getRange(); if (r) { from = r[0]; to = r[1]; }   // keep the range as the picker changes
          pk = t[1]; [].forEach.call(seg.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); }); drawPick();
        });
        seg.appendChild(b);
      });
      drawPick();
      // EVERY PICK APPLIES AT ONCE (11-Nov-2026, "when I select the period, the data changes"): the period, its from / to
      // and the rows - the rows on screen stay (the levels of the current grouping), the Rows list changes them
      function rowsNow(fromList) {
        var tk = (P.timeH || []).concat(P.timeAttrH || []);
        if (!fromList && st.dgk && st.gmode === "group") return st.dgk.filter(function (k) { return tk.indexOf(k) < 0; });
        return PD.rows[Number(rs.value) || 0][1];
      }
      function sync(fromList) {
        var r = getRange && getRange();
        if (!(r && r[0] && r[1] && r[1] >= r[0])) return;
        st.period = { p: pk, from: r[0], to: r[1], rows: Number(rs.value) || 0 };
        applyPeriod(rowsNow(fromList), null, true);
      }
      pick.addEventListener("change", function () { sync(false); }); seg.addEventListener("click", function (e) { if (e.target.tagName === "BUTTON") setTimeout(function () { sync(false); }, 0); });
      var rs = el("select", { "aria-label": "Rows" }, PD.rows.map(function (r, i) { return el("option", { value: String(i), text: r[0], selected: i === ri ? "selected" : null }); }));
      rs.addEventListener("change", function () { sync(true); });
      var go = null;
      box.appendChild(el("span", { "class": "lb", text: "Period" })); box.appendChild(seg); box.appendChild(pick);
      box.appendChild(el("span", { "class": "lb", text: "Rows" })); box.appendChild(rs);
      return box;
    }
    function valuesOf(k) {
      return M.post(API + "/values", { level: k, filters: F() }).then(function (r) {
        return (r.values || []).map(function (x) { return { value: x.value, label: x.label ? x.value + " · " + x.label : x.value }; });
      });
    }
    var search = el("input", { type: "search", placeholder: P.searchPh, style: { minWidth: "300px" }, "aria-label": "Jump to" });
    var doSearch = M.debounce(function () {
      var q = search.value.trim();
      if (q.length < 2) { M.closePop(); return; }
      M.post(API + "/search", { q: q, filters: F({}) }).then(function (r) {
        if (search.value.trim() !== q) return;
        var box = el("div", { "class": "sx-res" });
        if (!(r.results || []).length) box.appendChild(el("div", { "class": "muted small", style: { padding: "8px" }, text: "Nothing matches “" + q + "”." }));
        (r.results || []).forEach(function (x) {
          var b = el("button", { type: "button" }, [el("span", { "class": "lv", text: x.levelLabel }), el("span", { text: x.value + (x.label ? " · " + x.label : "") })]);
          b.addEventListener("click", function () {
            M.closePop(); search.value = "";
            st.filters[x.level] = [x.value]; persist(); drawSlicers(); refresh();
            M.toast(x.levelLabel + " " + x.value + " added as a slicer.");
          });
          box.appendChild(b);
        });
        M.popover(search, [el("div", { "class": "pop-b" }, [box])]);
      }, function (e) { M.toast(e.message, "bad"); });
    }, 300);
    search.addEventListener("input", doSearch);

    // Tree (drill-down) or Detail (every store x maj-cat row, flat)
    var viewSeg = el("div", { "class": "seg", role: "group", "aria-label": "View" });
    [["tree", "Tree"], ["detail", "Detail"]].forEach(function (v) {
      var b = el("button", { type: "button", "aria-pressed": String(st.view === v[0]), text: v[1], title: v[0] === "tree" ? "Drill-down tree" : "Every " + P.grain + " row, with all its store and product fields" });
      b.addEventListener("click", function () {
        if (st.view === v[0]) return;
        st.view = v[0]; st.page = 1; [].forEach.call(viewSeg.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); });
        showView(); drawChips(); persist(); drawSlicers(); refresh();
      });
      viewSeg.appendChild(b);
    });
    var frzBtn = el("button", { type: "button", "class": "btn sm", title: "Keep the TOTAL / SUB TOTAL rows under the headings while the rows scroll" }, [el("span", { text: "" })]);
    function frzLbl() { frzBtn.lastChild.textContent = TOTFRZ.on ? "Unfreeze rows" : "Freeze rows"; frzBtn.setAttribute("aria-pressed", String(TOTFRZ.on)); }
    frzLbl();
    frzBtn.addEventListener("click", function () { TOTFRZ.on = !TOTFRZ.on; try { localStorage.setItem("sx.totfrz", TOTFRZ.on ? "1" : "0"); } catch (e) { /* private window */ }
      frzLbl(); var tt = wrap.querySelector("table.sx"); if (tt) { [].forEach.call(tt.querySelectorAll("tr.sx-tot,tr.sx-afr"), function (tr) { tr.classList.toggle("sx-totfz", TOTFRZ.on); }); totTops(tt); } });
    var fullBtn = el("button", { type: "button", "class": "btn sm", title: "Full screen (Esc to leave)" }, [svg("M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5"), el("span", { text: "Full screen" })]);
    function setFull(on) {
      card.classList.toggle("sx-full", on);
      setTimeout(fitHeight, 0);
      fullBtn.lastChild.textContent = on ? "Exit full screen" : "Full screen";
      document.body.style.overflow = on ? "hidden" : "";
      // 17-Nov-2026 (user: full screen inside the V2Pulse report page kept the page header): embedded in a V2Pulse page,
      // ask the page to stretch this frame over the whole window (pulse-misxl.js), and shrink it back on exit
      if (window.parent !== window) { try { window.parent.postMessage({ type: "sx-full", on: !!on }, location.origin); } catch (er) { /* not framed by us */ } }
    }
    fullBtn.addEventListener("click", function () { setFull(!card.classList.contains("sx-full")); });
    // P.extFilters (opt-in, LIVE GRC TRACKER 01-Dec-2026, Pinku: "sync the report's filter with this grid"): inside a V2Pulse
    // report frame, the report's own Product hierarchy slicers (sent by the report add-on as {type:"sx-extf", filters:
    // [{dim, op:"in", values}]}) become this grid's slicers for the mapped levels; the grid asks for them when it opens
    if (P.extFilters && window.parent !== window) {
      var onExtF = function (ev) {
        if (ev.origin !== location.origin || !ev.data || ev.data.type !== "sx-extf") return;
        var want = {}, chg = false;
        (ev.data.filters || []).forEach(function (f) { var lv = P.extFilters[f.dim]; if (lv && LV[lv] && f.op === "in" && (f.values || []).length) want[lv] = f.values.map(String); });
        P._ext = want;   // the grid's "Clear all filters" keeps these (they belong to the report's Product hierarchy)
        Object.keys(P.extFilters).forEach(function (d) { var lv = P.extFilters[d]; if (!LV[lv]) return;
          var a = (want[lv] || []).slice().sort().join(""), b = (st.filters[lv] || []).slice().sort().join("");
          if (a === b) return; chg = true; if (want[lv]) st.filters[lv] = want[lv]; else delete st.filters[lv]; });
        if (!chg) return;
        st.page = 1; persist(); drawSlicers(); drawChips(); refresh();
      };
      // 01-Dec-2026 (Pinku: "Clear filters on the report should clear only the report, not Product hierarchy"): the report's
      // slicers count as this view's opening filters - Clear all filters takes off only the grid's own filters
      if (!P.baseFilters) P.baseFilters = function () { return P._ext || {}; };
      window.addEventListener("message", onExtF);
      ctx.onLeave(function () { window.removeEventListener("message", onExtF); });
      try { window.parent.postMessage({ type: "sx-extf-ready", api: API }, location.origin); } catch (eR) { /* not our frame */ }
    }
    function onEsc(e) { if (e.key === "Escape" && card.classList.contains("sx-full") && !document.querySelector(".modal-bg, .pop")) setFull(false); }
    document.addEventListener("keydown", onEsc);
    ctx.onLeave(function () { document.removeEventListener("keydown", onEsc); document.body.style.overflow = ""; });

    var card = el("div", { "class": "card" });
    // COMPACT LAYOUT: one toolbar row - view, jump-to, Filters (with what is filtered as chips), units, icons, Fit,
    // Format, Columns, full screen. The filter panel opens / closes (remembered per viewer); the grid takes the rest.
    var pathF = el("div", { "class": "sx-pathrow", title: "Drill path - drag the levels to reorder · double-click a row to go to the next level · double-click a column you drilled on to go back up" }, [el("span", { "class": "muted tiny", text: "Drill path" }), pathBox]);
    var fitBtn = el("button", { type: "button", "class": "btn sm", title: "Fit every column to its content (an admin's fit is saved for everyone)" }, [svg("M4 12h16 M8 8l-4 4 4 4 M16 8l4 4-4 4", 13), el("span", { text: "Fit" })]);
    if (P.autoFit) { fitBtn.lastChild.textContent = "Auto-fit"; fitBtn.title = "Auto-fit every column to its content - one click"; }
    fitBtn.addEventListener("click", function () { fitAll(); });
    // P.resetWidthBtn (T&A GRC 26-Nov-2026, Pinku: "reset width button"): forget this viewer's column widths - every column
    // is fitted again to its heading and data (P.autoFit does it on the redraw); nothing is saved for anyone else
    var rwBtn = null;
    if (P.resetWidthBtn) {
      rwBtn = el("button", { type: "button", "class": "btn sm", title: "Reset width - every column back to the width of its heading and data (only for you)" }, [svg("M3 12h18 M7 8l-4 4 4 4 M17 8l4 4-4 4 M12 4v16", 13), el("span", { text: "Reset width" })]);
      rwBtn.addEventListener("click", function () {
        st.widths = {}; st.mw = {}; if (P.fitAlways) { st.fm = ""; wrap.classList.remove("sx-shrink"); } redraw();
        // fit each shown column to its heading + data (same measure as Auto-fit), kept only for this viewer
        setTimeout(function () {
          var t = wrap.querySelector("table.sx");
          if (t) [].forEach.call(t.querySelectorAll("colgroup col"), function (c) { var k = c.getAttribute("data-k"); if (k && k !== "_gut") autofit(k, true); });
          persist(); redraw(); M.toast("Column widths reset - fitted to their content.", "ok");
        }, 30);
      });
    }
    // P.navBtns (T&A GRC 26-Nov-2026, first-cut testing): two plain buttons always on the toolbar -
    //   "Clear all filters": every slicer, column filter and month pick off (the view's own opening filter, P.baseFilters, stays)
    //   "Back to report": after Rows by / drilling down (or in Tree), straight back to the report's own flat line rows,
    //   with the filters that were on before the first drill; shown only when there is somewhere to go back from
    var clrAllBtn = null, backBtn = null;
    function navUpd() {
      if (!P.navBtns || !backBtn) return;
      var drilled = st.view !== "detail" || st.gmode !== "filter" || (st.dstack && st.dstack.length) || !!st.dgk;
      backBtn.style.display = drilled ? "" : "none";
      var base = P.baseFilters ? P.baseFilters() : {};
      var any = Object.keys(st.filters).some(function (k) { return st.filters[k] && st.filters[k].length && JSON.stringify(base[k] || null) !== JSON.stringify(st.filters[k]); })
        || (st.tsel || []).length || (st.psel || []).length || (st.tmon || []).length || Object.keys(st.cf || {}).filter(function (k) { return !(P.baseCf && (P.baseCf() || {})[k]); }).length;
      clrAllBtn.disabled = !any; clrAllBtn.style.opacity = any ? "" : ".5";
    }
    if (P.navBtns) {
      clrAllBtn = el("button", { type: "button", "class": "btn sm", "data-ro-ok": "1", title: "Clear all filters - every slicer, column filter and pick" }, [el("span", { text: "✕ Clear all filters" })]);
      clrAllBtn.addEventListener("click", function () {
        st.filters = {}; st.tsel = []; st.psel = []; st.tmon = []; st.cf = {}; st.page = 1;
        if (P.baseCf) { var bcf1 = P.baseCf() || {}; Object.keys(bcf1).forEach(function (k) { st.cf[k] = JSON.parse(JSON.stringify(bcf1[k])); }); }
        if (P.baseFilters) { var bf = P.baseFilters(); Object.keys(bf).forEach(function (k) { if (LV[k]) st.filters[k] = bf[k].slice(); }); }
        persist(); drawSlicers(); drawChips(); refresh();
      });
      backBtn = el("button", { type: "button", "class": "btn sm primary", "data-ro-ok": "1", title: "Back to the report's own rows (every PO line), as before the drill-down" }, [el("span", { text: "◀ Back to report" })]);
      backBtn.addEventListener("click", function () {
        var f0 = st.dstack && st.dstack.length ? st.dstack[0].filters : st.filters;
        st.filters = JSON.parse(JSON.stringify(f0 || {})); st.gbs = ""; st.gbp = ""; st.gbt = ""; st.gmode = st.pmode = "filter";
        st.dgk = null; st.dstack = []; st.dirty = false; st.page = 1;
        if (st.view !== "detail" && viewSeg && viewSeg.children[1]) { viewSeg.children[1].click(); return; }
        persist(); drawSlicers(); drawChips(); refresh();
      });
    }
    // P.leadToggle (T&A 23-Nov-2026, Vaibhav points 1-2): DEPT / SUB DEPT are hidden until the viewer shows them here
    var ldBtn = null;
    if (P.leadToggle) {
      ldBtn = el("button", { type: "button", "class": "btn sm", "aria-pressed": String(!!st.ldOn) }, [el("span", { text: "" })]);
      var ldPaint = function () { var nm = (P.leadDims || []).map(function (c) { return NAMES["_d_" + c] || dimShort(c); }).join(" / ");
        ldBtn.lastChild.textContent = (st.ldOn ? "Hide " : "Show ") + nm; ldBtn.title = (st.ldOn ? "Hide the " : "Show the ") + nm + " columns (for you)"; ldBtn.setAttribute("aria-pressed", String(!!st.ldOn)); };
      ldPaint();
      ldBtn.addEventListener("click", function () { st.ldOn = !st.ldOn; ldPaint(); persist(); redraw(); });
    }
    // COLUMN WIDTH (12-Nov-2026, user: "rows height is there, where is column width?"): Narrow / Standard / Wide / Extra
    // wide or any px, for the number columns, the store / product columns or all - saved like a dragged column edge
    // (an admin with no preset in use: for everyone; anyone else: theirs, kept in presets)
    var CWS = [[50, "Narrow"], [0, "Standard (default)"], [120, "Wide"], [160, "Extra wide"]];
    var cwBtn = el("button", { type: "button", "class": "btn sm", title: "Column width for many columns at once - number columns, store / product columns or all" }, [svg("M3 12h18 M7 8l-4 4 4 4 M17 8l4 4-4 4", 13), el("span", { text: "Width" })]);
    cwBtn.addEventListener("click", function () {
      var box = el("div", { "class": "sx-rhp" }), scope = "num";
      var sc = el("div", { "class": "seg", role: "radiogroup", "aria-label": "Apply to", style: { marginBottom: "6px" } });
      [["num", "Number columns"], ["dim", "Store / product"], ["all", "All columns"]].forEach(function (o) {
        var b = el("button", { type: "button", role: "radio", "aria-pressed": String(o[0] === scope), text: o[1] });
        b.addEventListener("click", function () { scope = o[0]; [].forEach.call(sc.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); }); });
        sc.appendChild(b);
      });
      box.appendChild(el("div", { "class": "muted tiny", text: "Apply to" })); box.appendChild(sc);
      function apply(w) {
        var ks = curList().filter(function (m) { return scope === "all" || (scope === "dim" ? m.f === "t" : m.f !== "t"); }).map(function (m) { return m.k; });
        ks.forEach(function (k) { if (w) st.widths[k] = w; else delete st.widths[k]; });
        layoutChanged(); redraw(); M.closePop();
        M.toast(ks.length + " column" + (ks.length === 1 ? "" : "s") + (w ? " set to " + w + " px" : " back to the standard width") + (meta.can.columns && !st.preset && !st.fmt ? " - for everyone." : "."), "ok");
      }
      CWS.forEach(function (o) {
        var b = el("button", { type: "button", "class": "it" }, [el("span", { text: o[1] }), el("span", { "class": "muted tiny", text: o[0] ? o[0] + " px" : COL_W + " px" })]);
        b.addEventListener("click", function () { apply(o[0]); });
        box.appendChild(b);
      });
      var num = el("input", { type: "number", min: "20", max: "600", step: "1", placeholder: "px", "aria-label": "Column width in px" });
      var ok = el("button", { type: "button", "class": "btn sm primary", text: "Set" });
      function set() { var v = Math.round(Number(num.value)); if (!(v >= 20 && v <= 600)) { M.toast("Column width: 20 to 600 px.", "bad"); return; } apply(v); }
      ok.addEventListener("click", set); num.addEventListener("keydown", function (e) { if (e.key === "Enter") set(); });
      box.appendChild(el("div", { "class": "cu" }, [el("span", { "class": "muted small", text: "Custom" }), num, el("span", { "class": "muted small", text: "px" }), ok]));
      box.appendChild(el("div", { "class": "muted tiny", style: { marginTop: "4px" }, text: "One column: drag its heading's right edge · double-click the edge to fit it" }));
      M.popover(cwBtn, [el("div", { "class": "pop-b" }, [box])]);
    });
    // ROW HEIGHT: Compact / Standard / Comfortable / Tall (long text wraps) or any px - this viewer's, kept in presets
    var RH = [[20, "Compact"], [0, "Standard"], [28, "Comfortable"], [40, "Tall - long text wraps"]];
    var rhBtn = el("button", { type: "button", "class": "btn sm", title: "Row height (like Excel's Row Height) - yours, kept in presets" }, [svg("M12 3v18 M8 7l4-4 4 4 M8 17l4 4 4-4", 13), el("span", { text: "Rows" })]);
    function applyRowH() {
      if (!wrap) return;
      wrap.classList.toggle("sx-rh", !!st.rowh); wrap.classList.toggle("sx-rhw", st.rowh >= 36);
      if (st.rowh) wrap.style.setProperty("--sx-rh", st.rowh + "px"); else wrap.style.removeProperty("--sx-rh");
      rhBtn.lastChild.textContent = st.rowh ? "Rows " + st.rowh + "px" : "Rows";
      fitHeight();
    }
    rhBtn.addEventListener("click", function () {
      var box = el("div", { "class": "sx-rhp" });
      RH.forEach(function (o) {
        var b = el("button", { type: "button", "class": "it" + (st.rowh === o[0] ? " on" : "") }, [el("span", { text: o[1] }), el("span", { "class": "muted tiny", text: o[0] ? o[0] + " px" : "" })]);
        b.addEventListener("click", function () { st.rowh = o[0]; persist(); applyRowH(); M.closePop(); });
        box.appendChild(b);
      });
      var num = el("input", { type: "number", min: "14", max: "80", step: "1", value: st.rowh || "", placeholder: "px", "aria-label": "Row height in px" });
      var ok = el("button", { type: "button", "class": "btn sm primary", text: "Set" });
      function set() { var v = Math.round(Number(num.value)); if (!(v >= 14 && v <= 80)) { M.toast("Row height: 14 to 80 px.", "bad"); return; } st.rowh = v; persist(); applyRowH(); M.closePop(); }
      ok.addEventListener("click", set); num.addEventListener("keydown", function (e) { if (e.key === "Enter") set(); });
      box.appendChild(el("div", { "class": "cu" }, [el("span", { "class": "muted small", text: "Custom" }), num, el("span", { "class": "muted small", text: "px" }), ok]));
      M.popover(rhBtn, [el("div", { "class": "pop-b" }, [box])]);
      setTimeout(function () { num.focus(); }, 0);
    });
    // SHRINK (10-Nov-2026): fit every column to its data only - the headings wrap instead of widening a column
    var shrinkBtn = el("button", { type: "button", "class": "btn sm", title: "Shrink every column to its data, ignoring the heading width (headings wrap; an admin's shrink is saved for everyone)" }, [svg("M4 12h6 M14 12h6 M7 8l4 4-4 4 M17 8l-4 4 4 4", 13), el("span", { text: "Shrink" })]);
    shrinkBtn.addEventListener("click", function () { fitAll(true); });
    search.setAttribute("placeholder", "Jump to…"); search.style.minWidth = "";
    iconSeg.setAttribute("title", "Column icons (freeze / move / filter) on the headings");
    unitSeg.setAttribute("title", "Values in ₹, Lakh or Crore");
    // FILTERS button (toolbar): shows / hides the filter row; the count says how many filters are in force while it is shut
    var fBtn = el("button", { type: "button", "class": "btn sm sx-fbtn", "aria-expanded": String(!!st.fopen), title: "Show / hide the filters" });
    function paintFbtn() {
      if (!fBtn) return;
      var n = Object.keys(st.filters).filter(function (k) { return (st.filters[k] || []).length; }).length + (st.tsel.length ? 1 : 0) + (st.psel.length ? 1 : 0) + (st.tmon.length ? 1 : 0)
        + Object.keys(st.cf).length + (st.view === "detail" && st.gmode !== "filter" ? 1 : 0);
      M.clear(fBtn); fBtn.appendChild(M.icon("filter", 14)); fBtn.appendChild(el("span", { text: "Filters" }));
      if (n) fBtn.appendChild(el("span", { "class": "cnt", text: String(n) }));
      fBtn.appendChild(el("span", { "class": "ar", text: st.fopen ? "▴" : "▾" }));
      fBtn.classList.toggle("on", !!st.fopen); fBtn.setAttribute("aria-expanded", String(!!st.fopen));
      if (frow) frow.style.display = st.fopen && !st.tbHide ? "" : "none";
      if (tbEl) { tbEl.style.display = st.tbHide ? "none" : ""; tbShow.style.display = st.tbHide ? "" : "none";
        tbShowB.textContent = "▾ Show toolbar" + (n ? " · " + n + (n === 1 ? " filter" : " filters") + " on" : "");
        // 12-Nov-2026 (user): hiding the toolbar also hides the drill path and the Format bar - the grid gets the room
        var cd = tbEl.parentNode, was = cd && cd.classList.contains("sx-tbhid");
        if (cd) cd.classList.toggle("sx-tbhid", !!st.tbHide);
        if (cd && was !== !!st.tbHide) setTimeout(function () { window.dispatchEvent(new Event("resize")); }, 0); }
    }
    // TOOLBAR hide / show (per viewer): ▴ at the toolbar's end folds it (and the filter row) into a slim strip
    var tbEl = null, tbShowB = el("button", { type: "button", title: "Show the toolbar and filters" }), tbShow = el("div", { "class": "sx-tbshow" }, [tbShowB]);
    var tbHideB = el("button", { type: "button", "class": "btn sm sx-tbhide", title: "Hide the toolbar (more room for the grid)", "aria-label": "Hide toolbar", text: "▴" });
    // EXCEL ICON in the toolbar and in the folded strip (12-Nov-2026): the same download as the header's Excel button
    // (12-Nov-2026, user: a plain down arrow, as on the header's Excel button)
    function xlBtn(cls) {
      var b = el("button", { type: "button", "class": cls, title: "Download to Excel - the rows, columns, filters and formatting on screen", "aria-label": "Download to Excel" }, [M.icon("down", 14)]);
      b.addEventListener("click", function (e) { e.stopPropagation(); if (exportBtn) exportBtn.click(); });
      return b;
    }
    // ƒx in the toolbar (12-Nov-2026): every calculated column to edit in the formula bar, and a new one
    var fxTb = el("button", { type: "button", "class": "btn sm sx-fxtb", title: "Calculated columns - edit a formula (formula bar) or add a new one", "aria-label": "Formulas", html: "<i>ƒx</i>" });
    fxTb.addEventListener("click", function () {
      var cs = COLS.filter(function (c) { return c.calc; }), shown = curList(), lastK = shown.length ? shown[shown.length - 1].k : null, its = [];
      cs.forEach(function (c) {
        if (st.hid[c.k]) its.push({ label: "Show “" + c.l + "” again (removed)", icon: "plus", fn: function () { delete st.hid[c.k]; persist(); redraw(); M.toast("“" + c.l + "” is back on the grid.", "ok"); } });
        its.push({ label: "Edit “" + c.l + "”" + (st.hid[c.k] ? " (removed)" : "") + "  =  " + fxText(c.calc.expr).slice(0, 40), icon: "edit", fn: function () { fxInline(c); } });
        // DELETE (12-Nov-2026, user): gone for good - the formula too (× on a heading only hides a column)
        its.push({ label: "Delete “" + c.l + "”…", icon: "trash", fn: function () {
          M.confirm("Delete the calculated column “" + c.l + "”?", "Its formula (" + fxText(c.calc.expr) + ") is deleted " + (forAll() ? "for everyone" : "from your columns" + (st.preset ? " and from the preset once you Save preset › Update" : "")) + ". This cannot be undone - to only hide it, use the × on its heading.", "Delete", true)
            .then(function (ok) { if (ok) saveCalc(c.calc, null, true); });
        } });
      });
      var nh = Object.keys(st.hid).length;
      if (nh) its.push("-", { label: "Bring back removed columns (" + nh + ")…", fn: function () { restoreCols(fxTb); } });
      if (cs.length) its.push("-");
      its.push({ label: "New calculated column…", icon: "plus", fn: function () { calcEditor(null, lastK); } });
      if (cs.length) its.push({ label: "Formula builder for “" + cs[0].l + "”…", fn: function () { calcEditor(cs[0].calc, null); } });
      M.menu(fxTb, its);
    });
    var xlTb = exportBtn ? xlBtn("btn sm sx-xlb") : null, xlStrip = exportBtn ? xlBtn("sx-xlb") : null;
    if (xlStrip) tbShow.insertBefore(xlStrip, tbShowB);
    tbShow.insertBefore(prStrip, tbShow.firstChild);
    tbHideB.addEventListener("click", function () { st.tbHide = true; persist(); paintFbtn(); });
    tbShowB.addEventListener("click", function () { st.tbHide = false; persist(); paintFbtn(); });
    var frow = null;
    fBtn.addEventListener("click", function () { st.fopen = !st.fopen; persist(); paintFbtn(); });
    presetBtn();
    var xrBtn = null;
    if (P.xref) { xrBtn = el("button", { type: "button", "class": "btn sm", title: "Find a store / MAJ-CAT / gen-art / colour in every allocation report (or right-click a value in the grid)", text: "\ud83d\udd0e All reports" });
      xrBtn.addEventListener("click", function () { P.xref.open(null, "", pickVals()); }); }
    // P.tabs (opt-in, 08-Dec-2026, STK PLAN explorer: "at top there should be tabs ... data according to the selected tab"):
    // one row of tabs above the toolbar - each tab is its own report (?tab=<key>, its own saved state via P.stateKey)
    if (P.tabs) {
      var tabNow = P.tabKey ? P.tabKey() : "";
      card.appendChild(el("div", { "class": "sx-htabs sx-ptabs", role: "tablist", style: { margin: "0 0 6px" } }, P.tabs().map(function (t) {
        var on = t.k === tabNow, b = el("button", { type: "button", "class": "tab" + (on ? " on" : ""), text: t.t, title: t.tip || t.t });
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(on));
        b.addEventListener("click", function () { if (!on) M.go(location.pathname + "?tab=" + encodeURIComponent(t.k) + (/[?&]embed=1(&|$)/.test(location.search) ? "&embed=1" : "")); });
        return b;
      })));
    }
    card.appendChild(el("div", { "class": "sx-tb" }, [prTb, viewSeg, search, xrBtn, fBtn, backBtn, clrAllBtn, el("span", { "class": "sp" }),
      el("span", { "class": "lbl", text: "Icons" }), iconSeg, fitBtn, rwBtn, ldBtn, shrinkBtn, rhBtn, cwBtn, FX.button, colsBtn, P.totalRows ? frzBtn : null, fullBtn, fxTb, xlTb, tbHideB].filter(Boolean)));
    tbEl = card.lastChild; card.insertBefore(tbShow, tbEl);
    navUpd();   // P.navBtns: the first refresh ran before the toolbar existed
    FXO.card = card;
    var chipBox = el("div", { "class": "sx-chips" });
    function drawChips() {
      if (rangePaint) rangePaint();   // P.rangeBar buttons follow the filters (01-Dec-2026)
      drawSummary();
      M.clear(chipBox);
      var ks = Object.keys(st.cf).filter(function (k) { return colByKey(k) && (isFlat() || (k.indexOf("_d_") !== 0 && st.cf[k].op !== "in" && st.cf[k].op !== "nin")); });
      chipBox.parentNode && (chipBox.parentNode.style.display = ks.length ? "" : "none");
      ks.forEach(function (k) {
        var x = el("button", { type: "button", "aria-label": "Remove filter", text: "×" });
        x.addEventListener("click", function () { delete st.cf[k]; persist(); drawChips(); refresh(); });
        var lockedCf = P.baseCf && (P.baseCf() || {})[k];   // 01-Dec-2026: the view's own locked condition - no x
        chipBox.appendChild(el("span", { "class": "chip", title: lockedCf ? "Part of this report - always on" : null }, lockedCf ? [cfText(colByKey(k), st.cf[k])] : [cfText(colByKey(k), st.cf[k]), x]));
      });
      if (ks.length > 1) { var all = el("button", { type: "button", "class": "btn sm ghost", text: "Clear column filters" }); all.addEventListener("click", function () { st.cf = {}; persist(); drawChips(); refresh(); }); chipBox.appendChild(all); }
    }
    // THE FILTER ROW: funnel, the pills, slicers, column-filter chips, Clear all - one slim row under the toolbar
    var chipWrap = el("span", { "class": "sx-chips" }, [chipBox]);
    // ₹ / Lakh / Cr (12-Nov-2026, user: "rupee lakh cr under Filters"): moved from the toolbar into the Filters row
    frow = el("div", { "class": "sx-frow", role: "group", "aria-label": "Filters" }, [tpBox, slBox, chipWrap, el("span", { "class": "sx-unitw" }, [el("span", { "class": "lbl", text: "Values" }), unitSeg].concat(qtySeg ? [el("span", { "class": "lbl", text: "Qty" }), qtySeg] : [])
      .concat(P.totalRows ? [el("span", { "class": "lbl", text: "Totals" }), totSeg] : []))]);
    card.appendChild(frow); paintFbtn();
    // SUMMARY PANEL (a page's P.summary(box, filters, api), 11-Nov-2026): under the filters, drawn again whenever the
    // slicers change (not on a sort or a page turn)
    var sumBox = P.summary ? el("div", { "class": "sx-sumbox" }) : null, sumKey = null;
    if (sumBox) card.appendChild(sumBox);
    if (P.sumUnit) P._unit = st.unit;
    function drawSum() { if (!sumBox) return; var f = F(), tm = sumMonths(), k = JSON.stringify([f, tm, P.sumUnit ? st.unit : null]); if (k === sumKey) return; sumKey = k; P.summary(sumBox, f, API, tm); }
    // P.sumByTime (opt-in, T&A 12-Nov-2026): the summary covers the delivery months whose columns are on screen (the
    // months picked under Parameter / Columns); null = every month (all of them shown, or a year-total column shown)
    function sumMonths() {
      if (!P.sumByTime) return null;
      var out = [], every = [], all = false;
      COLS.forEach(function (c) {
        if (c.f === "t") return;
        var m = String(c.k).match(/^M_(\d{4})(\d{2})__/), ym = m ? m[1] + "-" + m[2] : null;
        if (ym && every.indexOf(ym) < 0) every.push(ym);
        if (!passTP(c)) return;
        if (!ym) { all = true; return; }
        if (out.indexOf(ym) < 0) out.push(ym);
      });
      return all || !out.length || out.length === every.length ? null : out.sort();
    }
    drawSum();
    function drawSummary() { if (!tpBox) return;   /* an early save (an admin adopting a layout at start) - the toolbar is not built yet */ if (tpBox.isConnected || tpBox.childNodes.length) drawHier(); paintFbtn(); }
    function foldChips() {}
    drawChips();
    card.appendChild(pathF);
    var crumb = el("div", { "class": "sx-crumb" });
    card.appendChild(FX.bar);
    card.appendChild(crumb);
    var dcrumb = el("div", { "class": "sx-crumb sx-dcrumb" });
    card.appendChild(dcrumb);
    var wrap = el("div", { "class": "sx-wrap" + (st.icons ? "" : " sx-noic") + (P.fitAlways && st.fm === "s" ? " sx-shrink" : "") }), foot = el("div", { "class": "sx-foot" });
    // P.unitNote (opt-in, T&A 18-Nov-2026, Vaibhav point 7): the units, always in sight above the grid
    var unitNote = P.unitNote ? el("div", { "class": "muted tiny", style: { padding: "2px 4px" } }) : null;
    // P.stickyHScroll (opt-in, T&A 18-Nov-2026, Vaibhav point 1): a second horizontal scroll bar pinned to the bottom of
    // the window, moving with the grid - no scrolling to the end of a long grid to scroll sideways
    var hbar = P.stickyHScroll ? el("div", { "class": "sx-hbar", style: { position: "sticky", bottom: "0", overflowX: "auto", overflowY: "hidden", height: "16px", zIndex: "30", background: "var(--surface)" } }, [el("div", { style: { height: "1px" } })]) : null;
    if (hbar) {
      // ONE horizontal scroll bar (T&A 23-Nov-2026, Vaibhav: "two horizontal scroll bars - show only one, always at the
      // bottom of the screen"): the grid's own bar is hidden; the pinned one stays. The grid's vertical bar is kept.
      wrap.classList.add("sx-nohx");
      if (!document.getElementById("sx-nohx-css")) document.head.appendChild(el("style", { id: "sx-nohx-css", text:
        ".sx-wrap.sx-nohx::-webkit-scrollbar{height:0;width:10px}.sx-wrap.sx-nohx::-webkit-scrollbar-track{background:transparent}" +
        ".sx-wrap.sx-nohx::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--muted) 45%,transparent);border-radius:5px}" +
        ".sx-wrap.sx-nohx::-webkit-scrollbar-corner{background:transparent}" }));
      hbar.addEventListener("scroll", function () { if (Math.abs(wrap.scrollLeft - hbar.scrollLeft) > 1) wrap.scrollLeft = hbar.scrollLeft; });
      wrap.addEventListener("scroll", function () { if (Math.abs(wrap.scrollLeft - hbar.scrollLeft) > 1) hbar.scrollLeft = wrap.scrollLeft; });
    }
    if (unitNote) card.appendChild(unitNote);
    // P.rangeBar (opt-in, 01-Dec-2026, T&A gap reports: "STD DEGREE > 1 as default, not a filter, DEGREE RANGE 1-5, 5-10 ..."):
    // a bar above the grid - a fixed label (e.g. STD DEGREE: > 1) and one-click buttons for one level's values
    // (All | 1-5 | 5-10 ...); a button filters the grid to that value, All clears it; follows Clear all filters too
    var rangePaint = null;
    (function () {
      var rb = P.rangeBar ? P.rangeBar() : null; if (!rb || !LV[rb.level]) return;
      var bar = el("div", { "class": "sx-rbar", style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", margin: "2px 0 6px", fontSize: "12px" } });
      if (rb.fixed) bar.appendChild(el("span", { style: { fontWeight: "700", marginRight: "14px" } }, [el("span", { text: rb.fixed[0] + ": ", style: { color: "var(--muted)" } }), el("span", { text: rb.fixed[1] })]));
      bar.appendChild(el("span", { text: rb.label + ":", style: { fontWeight: "700", color: "var(--muted)", marginRight: "2px" } }));
      var btns = [];
      [""].concat(rb.vals).forEach(function (v) {
        var b = el("button", { type: "button", "class": "btn sm", text: v || "All", "data-v": v, title: v ? "Only " + rb.label + " " + v : "Every " + rb.label });
        b.addEventListener("click", function () {
          if (v) st.filters[rb.level] = [v]; else delete st.filters[rb.level];
          st.page = 1; persist(); drawSlicers(); drawChips(); refresh();
        });
        btns.push(b); bar.appendChild(b);
      });
      rangePaint = function () {
        var cur = st.filters[rb.level] || [];
        btns.forEach(function (b) {
          var v = b.getAttribute("data-v"), on = v ? cur.length === 1 && cur[0] === v : !cur.length;
          b.setAttribute("aria-pressed", String(on));
          b.style.background = on ? "#1E3A8A" : ""; b.style.color = on ? "#fff" : ""; b.style.borderColor = on ? "#1E3A8A" : "";
        });
      };
      rangePaint();
      card.appendChild(bar);
    })();
    card.appendChild(wrap); if (hbar) card.appendChild(hbar); card.appendChild(foot);
    // the grid's height: down to the bottom of the window (the footer stays visible); full screen sizes it by CSS
    function fitHeight() {
      if (!wrap.isConnected || card.classList.contains("sx-full")) { wrap.style.maxHeight = ""; return; }
      // P.fullGrid (opt-in, T&A 12-Nov-2026): the grid may be as tall as the window - scroll the page down and it fills it
      if (unitNote) unitNote.textContent = P.unitText ? P.unitText(st) : "Units: Qty in 000 (thousands of pieces) · Value in " + (st.unit === "L" ? "Lakh (1,00,000)" : st.unit === "C" ? "Crore (1,00,00,000)" : "Rs") + " · POs = number of POs · change the value unit under Filters > Values";
      if (hbar) { var hsw = wrap.scrollWidth, hcw = wrap.clientWidth; hbar.firstChild.style.width = hsw + "px"; hbar.style.width = hcw ? hcw + "px" : ""; hbar.style.display = hsw > hcw + 2 ? "" : "none"; hbar.scrollLeft = wrap.scrollLeft; }
      // 01-Dec-2026 (Pinku: "fix table height, no page scroller"): inside a report frame (?embed=1) the grid ends at the
      // frame's bottom - toolbar above, scroll bar + footer + page padding below - so only the grid scrolls, never the frame
      var EMB = /[?&]embed=1/.test(location.search);
      if (P.fullGrid && !EMB) { wrap.style.maxHeight = Math.max(300, Math.round(window.innerHeight - (foot.offsetHeight || 30) - 12)) + "px"; return; }
      var docTop = wrap.getBoundingClientRect().top + window.scrollY;
      if (EMB) {
        var mn = wrap.closest("main"), pb = mn ? parseFloat(getComputedStyle(mn).paddingBottom) || 0 : 0;
        var hb = hbar && hbar.style.display !== "none" ? hbar.offsetHeight || 16 : 0;
        wrap.style.maxHeight = Math.max(160, Math.floor(window.innerHeight - docTop - hb - (foot.offsetHeight || 30) - pb - 4)) + "px";
        wrap.style.height = wrap.style.maxHeight;
        return;
      }
      wrap.style.maxHeight = Math.max(300, Math.round(window.innerHeight - docTop - (foot.offsetHeight || 30) - 10)) + "px";
    }
    function onResize() { fitHeight(); foldChips(); }
    window.addEventListener("resize", onResize);
    ctx.onLeave(function () { window.removeEventListener("resize", onResize); });
    document.body.classList.add("sx-page");
    ctx.onLeave(function () { document.body.classList.remove("sx-page"); });
    (function () { var h1 = document.querySelector(".title-row h1"); if (h1) h1.title = P.sub + (P.noticeTip && (meta.notices || []).length ? "\n\n" + meta.notices.join("\n\n") : ""); })();
    FXO.wrap = wrap; applyRowH();
    ctx.main.appendChild(card);
    if (P.readOnly) (function () {
      // only these still work: scrolling, the pages, Full screen, Freeze rows, hide toolbar, Excel (+ Refresh / Excel above)
      // 18-Nov-2026 (user: "the filter option should show - disabled is not good"): filters are viewing - the Filters button, its
      // row (slicers, picks, clear), Show / Hide toolbar and each column's filter work; they change only this viewer's own copy
      // 18-Nov-2026 (user: "the Icons On / Off toggle should be visible, the rest not disabled - hidden"): Icons works too; every
      // locked control is hidden (CSS .sx-ro below), not greyed
      [fullBtn, frzBtn, tbHideB, tbShowB, fBtn, xlTb, xlStrip, iconSeg].forEach(function (b) { if (b) b.setAttribute("data-ro-ok", "1"); });
      card.classList.add("sx-ro");
      // 18-Nov-2026 (user: "hide this also"): framed in the V2 workspace (?embed=1) the page above the grid - masthead (title,
      // tiles, Refresh / Excel), the notes and the view-only bar - is hidden; V2Pulse's own page shows the name and "View only"
      // (Excel stays in the toolbar)
      if (/[?&]embed=1(&|$)/.test(location.search)) { document.documentElement.classList.add("sx-ro-embed"); statusBox.style.display = "none"; }
      card.insertBefore(el("div", { "class": "sx-robar" }, [M.icon("info", 14), el("span", { text: "View only - opened from CENTRAL-REPORTS as its owner saved it. Filter it as you need (only for you); columns, headings and layout cannot be changed here." })]), card.firstChild);
      var lastT = 0;
      function ok(t) { if (t && t.closest && t.closest(".sx-svb")) return false; return !!(t && t.closest && (t.closest("[data-ro-ok]") || t.closest(".sx-pg") || t.closest(".sx-robar") || t.closest(".sx-frow"))); }
      ["click", "dblclick", "mousedown", "pointerdown", "contextmenu", "dragstart", "drop", "keydown", "input", "change", "submit", "wheel"].forEach(function (ev) {
        card.addEventListener(ev, function (e) {
          if (ev === "wheel") { if (e.ctrlKey) e.preventDefault(); return; }   // scrolling stays; no zoom-resize of columns
          if (ok(e.target)) return;
          if (ev === "dblclick" && e.target.closest && e.target.closest("tbody td")) return;   // drill down a row (this viewer only)
          if (ev === "keydown" && /^(Arrow|Page|Home|End|Tab)/.test(e.key)) return;
          if (ev === "mousedown" || ev === "pointerdown") { if (e.target === wrap || (e.target.closest && e.target.closest("td"))) return; }   // text selection / scrollbars
          e.preventDefault(); e.stopPropagation();
          if ((ev === "click" || ev === "dblclick") && Date.now() - lastT > 4000) { lastT = Date.now(); M.toast("View only - this report was opened from CENTRAL-REPORTS and cannot be changed here."); }
        }, true);
      });
    })();
    if (!COLS.length) wrap.appendChild(el("div", { "class": "notice warn", style: { margin: "16px" } }, [M.icon("info", 16), el("span", { text: "No columns are set for this page." + (meta.can.columns ? " Use Columns › Set columns for everyone." : " Ask a MIS admin to set them.") })]));

    // ROW KEYS for the admin's cell / row formats: the row's data, not its place on screen.
    // Detail: "D:" [+ pick "|"] + the grain values ("D:HJ10|M_JEANS"); Tree: "T:" + the drill path ("T:ZONE=EAST/ST=HJ10")
    var GRAIN = meta.grain && meta.grain.length ? meta.grain : null;
    function detailRk(r) {
      var gk = gbyKeys();
      if (gk.length) return "D:" + gk.join("+") + "|" + gk.map(function (k) { var v = (r.d || {})[LV[k].col]; return v === null || v === undefined ? "" : String(v); }).join("|");
      var ks = GRAIN || Object.keys(r.d || {});
      return "D:" + (PICK ? st.pick + "|" : "") + ks.map(function (g) { var v = (r.d || {})[g]; return v === null || v === undefined ? "" : String(v); }).join("|");
    }
    function treeRk(n) { return "T:" + n.path.map(function (p) { return p.level + "=" + p.value; }).join("/"); }

    // ── the tree ──
    var root = null, rows = [], seq = 0, cache = {};
    function openList() {
      if (!root) return INIT_OPEN || (saved.topen || []);
      var o = []; (function walk(n) { if (n && n.open && n.kids) { if (n !== root) o.push(nodeKey(n.path)); n.kids.forEach(walk); } })(root);
      return o.slice(0, 300);
    }
    function nodeKey(path) { return path.map(function (p) { return p.level + "=" + p.value; }).join("|"); }
    function fetchKids(node, offset) {
      var body = { path: node.path, level: st.levels[node.depth], filters: F(), sort: sortKey(), desc: st.desc, limit: 200, offset: offset || 0, col_filters: cfServer() };
      var key = JSON.stringify(body);
      if (cache[key]) return Promise.resolve(cache[key]);
      return M.post(API + "/nodes", PC(body)).then(function (r) { cache[key] = r; return r; });
    }
    function mkNode(parent, r) {
      var level = st.levels[parent.depth];
      return { path: parent.path.concat([{ level: level, value: r.value }]), depth: parent.depth + 1, level: level, value: r.value, label: r.label,
               v: slotVals(r.values), open: false, kids: null, more: false, loading: false, parent: parent };
    }
    function expand(node, offset) {
      if (node.depth >= st.levels.length) return Promise.resolve();
      node.loading = true; redraw();
      var my = seq;
      return fetchKids(node, offset).then(function (r) {
        if (my !== seq || !ctx.alive()) return;
        if (!offset) { node.kids = []; if (r.total && node === root) node.v = slotVals(r.total); }
        r.rows.forEach(function (x) { node.kids.push(mkNode(node, x)); });
        node.more = r.more; node.open = true; node.loading = false; node.ms = r.ms;
        redraw();
      }, function (e) { node.loading = false; redraw(); M.toast(e.message, "bad"); });
    }
    function reloadTree() {
      seq++; cache = {};
      var openKeys = {};
      (function walk(n) { if (n && n.open && n.kids) { openKeys[nodeKey(n.path)] = 1; n.kids.forEach(walk); } })(root);
      if (!root && INIT_OPEN) INIT_OPEN.forEach(function (k) { openKeys[k] = 1; });
      INIT_OPEN = null;
      root = { path: st.focus.slice(), depth: st.focus.length, level: null, label: "Total", v: null, open: false, kids: null, parent: null };
      drawCrumb();
      var my = seq;
      return expand(root).then(function () {
        var queue = (root.kids || []).slice(), n = 0;
        function next() {
          if (my !== seq || !queue.length || n >= 40) return;
          var k = queue.shift();
          if (openKeys[nodeKey(k.path)]) { n++; return expand(k).then(function () { queue = (k.kids || []).concat(queue); return next(); }); }
          return next();
        }
        return next();
      });
    }
    function drawCrumb() {
      M.clear(crumb);
      var all = el("a", { text: "All" });
      all.addEventListener("click", function () { st.focus = []; refresh(); });
      crumb.appendChild(M.icon("home", 14)); crumb.appendChild(all);
      st.focus.forEach(function (p, i) {
        crumb.appendChild(el("span", { "class": "sep", text: "›" }));
        var a = el("a", { text: LV[p.level].label + ": " + p.value });
        a.addEventListener("click", function () { st.focus = st.focus.slice(0, i + 1); refresh(); });
        crumb.appendChild(i === st.focus.length - 1 ? el("b", { text: LV[p.level].label + ": " + p.value }) : a);
      });
      if (st.focus.length) {
        var up = el("button", { type: "button", "class": "btn sm ghost", style: { marginLeft: "auto" } }, [M.icon("chev", 13), "Drill up"]);
        up.addEventListener("click", function () { st.focus.pop(); refresh(); });
        crumb.appendChild(up);
      } else crumb.appendChild(el("span", { "class": "muted tiny", style: { marginLeft: "auto" }, text: "Double-click a row to drill into it · click a column to sort" }));
    }
    function drillInto(n) { if (n.depth >= st.levels.length) return; st.focus = n.path.slice(); refresh(); }

    function visible() {
      var out = [];
      if (!root) return out;
      out.push({ node: root, total: true });
      (function walk(n) {
        (n.kids || []).forEach(function (k) { out.push({ node: k }); if (k.open) walk(k); });
        if (n.open && n.more) out.push({ more: n });
      })(root);
      return out;
    }
    // a value as shown: the admin's number format for the column (decimals, grouping, unit, negatives, blanks)
    function fmtv(m, v) { return FX.text(m, v); }
    function isRatio(m) { return m.f === "p" || m.f === "d" || m.f === "x"; }
    // ── column header tools: freeze, move, filter, rename (admin), resize ──
    // 26-Nov-2026 (T&A GRC testing): a quantity column shown in 000 / lakh (P.qtyUnit) - a typed number is in that unit too
    function unitDiv(m) { return m.f === "v" || m.qu ? FX.div(m) : 1; }
    // a ticked-values filter: "in" (keep these) or "nin" (every value except these - Excel's untick-a-few, 26-Nov-2026)
    function isList(f) { return !!f && (f.op === "in" || f.op === "nin"); }
    var CF_OPS = [["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"], ["eq", "="], ["ne", "≠"], ["between", "between"], ["blank", "blank / 0"], ["notblank", "not blank"]];
    // store / product (text) columns of the Detail view
    var TX_OPS = [["contains", "contains"], ["ncontains", "does not contain"], ["is", "is"], ["isnot", "is not"], ["starts", "starts with"], ["tblank", "is blank"], ["tnotblank", "is not blank"]];
    var NOVAL = { blank: 1, notblank: 1, tblank: 1, tnotblank: 1 };
    function cfText(m, f) {
      if (isList(f)) {
        var vs = (f.vals || []).map(function (v) { return v === null || v === "" ? "(blank)" : m.f === "t" ? String(v) : fmtv(m, v); });
        return m.l + ": " + (f.op === "nin" ? "all except " : "") + (vs.length <= 3 ? vs.join(", ") : vs.slice(0, 2).join(", ") + " +" + (vs.length - 2) + " more");
      }
      // 26-Nov-2026: the chips are drawn while the page starts, before CF_OPS / TX_OPS / NOVAL below are set - a saved
      // condition filter ("greater than", "contains") crashed the page on reload ("reading 'concat'"); own copies here
      var OPS2 = [["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"], ["eq", "="], ["ne", "≠"], ["between", "between"], ["blank", "blank / 0"], ["notblank", "not blank"],
        ["contains", "contains"], ["ncontains", "does not contain"], ["is", "is"], ["isnot", "is not"], ["starts", "starts with"], ["tblank", "is blank"], ["tnotblank", "is not blank"]];
      var NV2 = { blank: 1, notblank: 1, tblank: 1, tnotblank: 1 };
      var o = (OPS2.filter(function (x) { return x[0] === f.op; })[0] || [0, f.op])[1];
      if (m.f === "t") return m.l + " " + o + (NV2[f.op] ? "" : " “" + f.v1 + "”");
      return m.l + " " + o + (NV2[f.op] ? "" : " " + f.v1 + (f.op === "between" ? " – " + f.v2 : "")) + (m.f === "v" && f.u && f.u !== "1" ? (f.u === "C" ? " Cr" : " L") : m.qu && f.u === "K" ? " (000)" : m.qu && f.u === "L" ? " L" : m.f === "p" ? "%" : "");
    }
    function openFilter(btn, m) {
      var txt = m.f === "t", ops = txt ? TX_OPS : CF_OPS, cur = st.cf[m.k];
      var f = cur && !isList(cur) ? cur : { op: txt ? "contains" : "gt", v1: "", v2: "" };
      // which part Apply uses: the ticked values, or the condition - whichever was touched last (Excel's way)
      var mode = cur && !isList(cur) ? "cond" : "values";
      var op = el("select", {}, ops.map(function (o) { return el("option", { value: o[0], text: o[1], selected: o[0] === f.op ? "selected" : null }); }));
      var a = el("input", txt ? { type: "text", value: f.v1, placeholder: "text" } : { type: "number", step: "any", value: f.v1, placeholder: "value" }), b = el("input", { type: "number", step: "any", value: f.v2, placeholder: "and" });
      a.addEventListener("keydown", function (e) { if (e.key === "Enter") ok.click(); });
      function shape() { var o = op.value; a.style.display = NOVAL[o] ? "none" : ""; b.style.display = o === "between" ? "" : "none"; }
      op.addEventListener("change", function () { shape(); setMode("cond"); }); shape();
      a.addEventListener("input", function () { setMode("cond"); }); b.addEventListener("input", function () { setMode("cond"); });
      var unit = m.f === "v" ? (FX.unit(m) === "C" ? "in Cr" : FX.unit(m) === "L" ? "in Lakh" : "in ₹") : m.f === "p" ? "in %" : "";
      var ok = el("button", { type: "button", "class": "btn primary sm", text: "Apply" }), clr = el("button", { type: "button", "class": "btn sm", text: "Clear" });

      // ── the value list (Detail view: one value per store x maj-cat row) ──
      var useList = isFlat();
      var vals = null, picked = {}, allOn = true, more = false;
      var key = function (v) { return v === null || v === undefined || v === "" ? "\u0000blank" : String(v); };
      if (cur && cur.op === "in") { allOn = false; (cur.vals || []).forEach(function (v) { picked[key(v)] = 1; }); }
      var nin = {}; if (cur && cur.op === "nin") (cur.vals || []).forEach(function (v) { nin[key(v)] = 1; });   // ticked = all but these (set once the list loads)
      var vfind = el("input", { type: "search", placeholder: "Search values", "aria-label": "Search values" });
      var vbox = el("div", { "class": "sx-vl" }, [el("div", { "class": "muted small", html: '<span class="spin"></span> Loading values…' })]);
      var vnote = el("div", { "class": "muted tiny" });
      function shown() { var q = vfind.value.trim().toLowerCase(); return (vals || []).filter(function (x) { return !q || label(x.v).toLowerCase().indexOf(q) >= 0; }); }
      // 26-Nov-2026 (T&A GRC testing): the list shows each value exactly - a quantity / value column shown in 000 / lakh
      // listed every small value as "0.00"; now in pieces / rupees. Dates as the grid shows them (P.dimFmt, DD-MM-YYYY)
      var rawList = !txt && (m.qu || m.f === "v") && FX.div(m) !== 1;
      function label(v) {
        if (v === null || v === undefined || v === "") return "(blank)";
        if (txt) return P.dimFmt && P.dimFmt[m.src] ? P.dimFmt[m.src](String(v)) : String(v);
        return rawList ? Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 }) : fmtv(m, v);
      }
      function isOn(v) { return allOn || !!picked[key(v)]; }
      // P.dateTree (27-Nov-2026, Pinku: "C STAT DATE - date grouping as months and date wise"): a date column's value list
      // as Excel's date filter - Year > Month > Day, each with a tick box (ticks every day under it; partly ticked = dash)
      // and +/- to open it. Only when every value is YYYY-MM-DD (or blank); the filter is still the list of days.
      var opn = {}, MN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      function isDateList(list) { return list.length && list.every(function (x) { return x.v === null || x.v === undefined || x.v === "" || /^\d{4}-\d{2}-\d{2}$/.test(String(x.v)); }); }
      function drawTree(list) {
        var yrs = {}, blanks = [];
        list.forEach(function (x) {
          var s = x.v === null || x.v === undefined ? "" : String(x.v);
          if (!s) { blanks.push(x); return; }
          var y = s.slice(0, 4), mo = s.slice(0, 7);
          (yrs[y] = yrs[y] || {})[mo] = (yrs[y][mo] || []).concat([x]);
        });
        function setAll(items, on) {
          setMode("values");
          if (allOn) { allOn = false; (vals || []).forEach(function (y) { picked[key(y.v)] = 1; }); }
          items.forEach(function (x) { if (on) picked[key(x.v)] = 1; else delete picked[key(x.v)]; });
          drawVals();
        }
        function node(lvl, id, text, items, kids) {
          var n = items.filter(function (x) { return isOn(x.v); }).length, cnt = items.reduce(function (s, x) { return s + (Number(x.n) || 0); }, 0);
          var cb = el("input", { type: "checkbox", checked: n === items.length ? "checked" : null });
          cb.indeterminate = n > 0 && n < items.length;
          cb.addEventListener("change", function () { setAll(items, cb.checked); });
          var tg = kids ? el("button", { type: "button", "class": "sx-dtt", text: opn[id] ? "−" : "+", "aria-label": (opn[id] ? "Close " : "Open ") + text }) : el("span", { "class": "sx-dtt sx-dtl" });
          if (kids) tg.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); opn[id] = !opn[id]; drawVals(); });
          var row = el("label", { "class": "sx-dtr", title: text, style: { paddingLeft: (lvl * 14) + "px" } }, [tg, cb, el("span", { "class": "v", text: text }), el("span", { "class": "n", text: M.fmt(cnt, "int") })]);
          vbox.appendChild(row);
          if (kids && opn[id]) kids();
        }
        var q = vfind.value.trim();
        Object.keys(yrs).sort().forEach(function (y) {
          var months = yrs[y], all = [].concat.apply([], Object.keys(months).map(function (k) { return months[k]; }));
          if (q) opn["y" + y] = true;
          node(0, "y" + y, y, all, function () {
            Object.keys(months).sort().forEach(function (mo) {
              if (q) opn["m" + mo] = true;
              node(1, "m" + mo, MN[Number(mo.slice(5, 7)) - 1], months[mo], function () {
                months[mo].slice().sort(function (a, b) { return String(a.v) < String(b.v) ? -1 : 1; }).forEach(function (x) { node(2, "d" + x.v, label(x.v), [x], null); });
              });
            });
          });
        });
        if (blanks.length) node(0, "blank", "(blank)", blanks, null);
      }
      function drawVals() {
        M.clear(vbox);
        var list = shown();
        if (P.dateTree && txt && vals && isDateList(vals)) {
          var every0 = list.length && list.every(function (x) { return isOn(x.v); });
          var all0 = el("input", { type: "checkbox", checked: every0 ? "checked" : null });
          all0.indeterminate = !every0 && list.some(function (x) { return isOn(x.v); });
          all0.addEventListener("change", function () {
            setMode("values");
            if (!vfind.value.trim()) { allOn = all0.checked; picked = {}; }
            else { if (allOn) { allOn = false; (vals || []).forEach(function (x) { picked[key(x.v)] = 1; }); } list.forEach(function (x) { if (all0.checked) picked[key(x.v)] = 1; else delete picked[key(x.v)]; }); }
            drawVals();
          });
          vbox.appendChild(el("label", { "class": "all" }, [all0, vfind.value.trim() ? "(Select all search results)" : "(Select all)"]));
          drawTree(list);
          if (!list.length) vbox.appendChild(el("div", { "class": "muted small", text: "No value matches." }));
          vnote.textContent = more ? "Showing the first 5,000 values - type to search all of them." : M.fmt(vals.length, "int") + " dates · rows each";
          return;
        }
        var every = list.length && list.every(function (x) { return isOn(x.v); });
        var all = el("input", { type: "checkbox", checked: every ? "checked" : null });
        all.addEventListener("change", function () {
          setMode("values");
          if (!vfind.value.trim()) { allOn = all.checked; picked = {}; }
          else { if (allOn) { allOn = false; (vals || []).forEach(function (x) { picked[key(x.v)] = 1; }); } list.forEach(function (x) { if (all.checked) picked[key(x.v)] = 1; else delete picked[key(x.v)]; }); }
          drawVals();
        });
        vbox.appendChild(el("label", { "class": "all" }, [all, vfind.value.trim() ? "(Select all search results)" : "(Select all)"]));
        list.forEach(function (x) {
          var cb = el("input", { type: "checkbox", checked: isOn(x.v) ? "checked" : null });
          cb.addEventListener("change", function () {
            setMode("values");
            if (allOn) { allOn = false; (vals || []).forEach(function (y) { picked[key(y.v)] = 1; }); }
            if (cb.checked) picked[key(x.v)] = 1; else delete picked[key(x.v)];
            drawVals();
          });
          vbox.appendChild(el("label", { title: label(x.v) }, [cb, el("span", { "class": "v", text: label(x.v) }), el("span", { "class": "n", text: M.fmt(x.n, "int") })]));
        });
        if (!list.length) vbox.appendChild(el("div", { "class": "muted small", text: vals ? "No value matches." : "" }));
        vnote.textContent = (more ? "Showing the first 5,000 values - type to search all of them." : (vals ? M.fmt(vals.length, "int") + " values · rows each" : ""))
          + (rawList && vals ? (m.qu ? " · in pieces" : " · in Rs") : "");
      }
      function loadVals() {
        if (!useList) return;
        var others = cfServer().filter(function (x) { return x.col !== (m.f === "t" ? m.src : realKey(m.k)); });
        // 16-Nov-2026 (user: "filter shows only one page's values"): a list longer than the cap is searched on the server
        var q = (more || srvQ) ? vfind.value.trim() : "";
        srvQ = q;
        M.post(API + "/col-values", { cols: PCN(), calcs: CQ(), col: m.f === "t" ? m.src : realKey(m.k), filters: F(), col_filters: others, group_by: gbyKeys(), q: q || undefined }).then(function (r) {
          vals = r.values || []; more = !!r.more;
          // an "all except" filter being edited: everything loaded is ticked but its excluded values
          if (Object.keys(nin).length) { allOn = false; picked = {}; vals.forEach(function (x) { if (!nin[key(x.v)]) picked[key(x.v)] = 1; }); nin = {}; }
          drawVals();
        }, function (e) { M.clear(vbox).appendChild(el("div", { "class": "muted small", text: "Values could not be read: " + e.message })); });
      }
      var srvQ = "";
      vfind.addEventListener("input", M.debounce(function () { if (more || srvQ) loadVals(); else drawVals(); }, 300));

      var condBox = el("div", { "class": "sx-cond" }, [el("span", { "class": "muted tiny", text: txt ? "Show rows where it" : "Show rows where the value " + (unit ? "(" + unit + ")" : "") + " is" }), op, a, b]);
      var condHead = el("button", { type: "button", "class": "btn sm ghost sx-condh" }, [txt ? "Text condition…" : "Number condition…"]);
      condHead.addEventListener("click", function () { condBox.style.display = condBox.style.display === "none" ? "" : "none"; if (condBox.style.display === "") { setMode("cond"); a.focus(); } });
      var valWrap = el("div", { "class": "sx-vwrap" }, [vfind, vbox, vnote]);
      function setMode(x) {
        mode = x;
        valWrap.classList.toggle("off", useList && x !== "values");
        condBox.classList.toggle("off", useList && x !== "cond");
      }
      if (useList && mode === "values") condBox.style.display = "none";
      setMode(mode);

      ok.addEventListener("click", function () {
        if (useList && mode === "values") {
          // 01-Dec-2026 (found testing LIVE GRC TRACKER): as in Excel, a search typed + OK keeps only the values found -
          // before, every value was still "on" (nothing unticked), so OK applied no filter at all
          if (allOn && vals && vfind.value.trim()) { allOn = false; picked = {}; shown().forEach(function (x) { picked[key(x.v)] = 1; }); }
          if (allOn || !vals) { delete st.cf[m.k]; }
          else {
            var sel = vals.filter(function (x) { return picked[key(x.v)]; }).map(function (x) { return x.v; });
            if (!sel.length) { M.toast("Tick at least one value.", "bad"); return; }
            // 26-Nov-2026: fewer unticked than ticked (e.g. Select all, untick a few - also on a list cut at 5,000) -> "every value except the unticked"
            // (only when the server knows "nin"; an older server keeps the plain list)
            var off = vals.filter(function (x) { return !picked[key(x.v)]; }).map(function (x) { return x.v; });
            if (meta.nin && off.length < sel.length) st.cf[m.k] = { op: "nin", vals: off };   // the shorter list wins
            else st.cf[m.k] = { op: "in", vals: sel };
          }
        } else {
          var o = op.value, needs = !NOVAL[o];
          if (needs && (a.value.trim() === "" || (o === "between" && b.value === ""))) { M.toast("Type a value.", "bad"); return; }
          var d = unitDiv(m);
          st.cf[m.k] = txt ? { op: o, v1: a.value.trim() } : { op: o, v1: a.value, v2: b.value, u: FX.unit(m) || st.unit, r1: needs ? Number(a.value) * d : null, r2: o === "between" ? Number(b.value) * d : null };
        }
        st.page = 1;
        M.closePop(); persist(); drawChips(); refresh();
      });
      clr.addEventListener("click", function () { delete st.cf[m.k]; M.closePop(); persist(); drawChips(); refresh(); });
      // EXCEL'S FILTER BOX (12-Nov-2026): opens under the column heading, at the column's left edge - Sort A to Z /
      // Z to A (smallest / largest for numbers), Clear Filter From "<column>", Text / Number Filters, search, the
      // value list, OK / Cancel
      var menu = el("div", { "class": "sx-xm" });
      function mi(icon, text, fn, on, off) {
        var x = el("button", { type: "button", "class": (on ? "on" : "") || null, disabled: off ? "disabled" : null }, [el("span", { "class": "i", text: icon }), el("span", { text: text })]);
        x.addEventListener("click", fn); menu.appendChild(x); return x;
      }
      [[false, txt ? "Sort A to Z" : "Sort Smallest to Largest", "A↓Z"], [true, txt ? "Sort Z to A" : "Sort Largest to Smallest", "Z↓A"]].forEach(function (o) {
        mi(o[2], o[1], function () { st.sort = m.k; st.desc = o[0]; st.page = 1; M.closePop(); persist(); refresh(); }, curSort() === m.k && !!st.desc === o[0]);
      });
      menu.appendChild(el("hr"));
      mi("✕", "Clear Filter From “" + m.l + "”", function () { delete st.cf[m.k]; M.closePop(); persist(); drawChips(); refresh(); }, false, !cur);
      var fx = mi("ƒ", (txt ? "Text Filters" : "Number Filters") + (unit ? " (" + unit + ")" : ""), function () {
        var shut = condBox.style.display === "none"; condBox.style.display = shut ? "" : "none"; fx.classList.toggle("open", shut); if (shut) { setMode("cond"); a.focus(); } });
      fx.appendChild(el("span", { "class": "ar", text: "›" }));
      if (!useList || mode === "cond") fx.classList.add("open");
      ok.textContent = "OK";
      var cancel = el("button", { type: "button", "class": "btn sm", text: "Cancel" });
      cancel.addEventListener("click", function () { M.closePop(); });
      var body = [menu, condBox];
      if (useList) body.push(valWrap);
      body.push(el("div", { "class": "sx-xf" }, [ok, cancel]));
      var anchor = (btn.closest && btn.closest("th")) || btn;
      M.popover(anchor, [el("div", { "class": "pop-b sx-cf sx-xl" }, body)]);
      if (useList) { loadVals(); setTimeout(function () { vfind.focus(); }, 0); } else setTimeout(function () { a.focus(); }, 0);
    }
    function renameCol(m, cell) {
      // INLINE RENAME (12-Nov-2026): the heading's name becomes a text box in place - Enter / click away saves for
      // everyone, Esc cancels; empty = back to the report's own name
      var nm = cell && cell.querySelector(".nm"); if (!nm || cell.querySelector("input.sx-rnm")) return;
      // 16-Nov-2026: a text area - Alt+Enter (as in Excel) or Shift+Enter starts a new line in the heading
      var inp = el("textarea", { "class": "sx-rnm", rows: String(Math.max(2, String(m.l || "").split("\n").length)), placeholder: m.base, maxlength: "60", title: "Enter = save for everyone · Alt+Enter (either Alt) / Shift+Enter / Ctrl+Enter = new line · Esc = cancel · empty = the report's own name (" + m.base + ")", "aria-label": "New name for " + m.l });
      inp.value = m.l || "";
      ["click", "mousedown", "dblclick", "dragstart", "contextmenu"].forEach(function (ev) { inp.addEventListener(ev, function (e) { e.stopPropagation(); }); });
      nm.style.display = "none"; nm.parentNode.insertBefore(inp, nm); cell.classList.add("sx-renaming");
      inp.focus(); setTimeout(function () { inp.focus(); inp.select(); }, 0);
      var done = false;
      function close() { done = true; if (inp.parentNode) inp.parentNode.removeChild(inp); nm.style.display = ""; cell.classList.remove("sx-renaming"); }
      function save() {
        if (done) return; done = true;
        if (m.calc || m.blank) {
          var nv = inp.value.trim(), d0 = Object.assign({}, m.calc || m.blank);
          if (nv === (d0.name || "")) { close(); return; }
          d0.name = nv; inp.disabled = true; saveCalc(d0, null, false); return;
        }
        var names = Object.assign({}, NAMES), v = inp.value.trim();
        if ((v || m.base) === m.l && (v ? true : !NAMES[m.k])) { close(); return; }   // unchanged
        if (v && v !== m.base) names[m.k] = v; else delete names[m.k];
        inp.disabled = true;
        M.api("PUT", API + "/config", { cols: Object.keys(CFG), labels: names }).then(function () {
          // 16-Nov-2026 (user: "why page refresh?"): a new name changes the headings in place - no page reload; only a
          // reset to the report's own name (its short name is worked out at load) still reloads
          if (!v || v === m.base) { M.toast("Renamed for everyone.", "ok"); M.go(location.pathname + location.search, true); return; }
          NAMES[m.k] = v; m.l = v; if (COLBY[m.k]) COLBY[m.k].l = v;
          close(); redraw(); M.toast("Renamed for everyone.", "ok");
        }, function (e) { M.toast("The name could not be saved: " + e.message, "bad"); close(); });
      }
      inp.addEventListener("keydown", function (e) {
        e.stopPropagation();
        // 17-Nov-2026: the RIGHT Alt is AltGr on Indian / European layouts (sent as AltGraph or Ctrl+Alt) - it counts too, as does Ctrl
        if (e.key === "Enter" && (e.altKey || e.shiftKey || e.ctrlKey || (e.getModifierState && e.getModifierState("AltGraph")))) {
          e.preventDefault(); var a = inp.selectionStart, b = inp.selectionEnd;
          inp.value = inp.value.slice(0, a) + "\n" + inp.value.slice(b); inp.selectionStart = inp.selectionEnd = a + 1;
          inp.rows = Math.max(2, inp.value.split("\n").length);
        }
        else if (e.key === "Enter") { e.preventDefault(); save(); }
        else if (e.key === "Escape") { e.preventDefault(); close(); }
      });
      inp.addEventListener("blur", function () { save(); });
    }
    // DOUBLE-TAP (12-Nov-2026): phones do not reliably send dblclick (iPhone Safari never does) - two taps within
    // 350 ms at the same spot count as a double; a dblclick that follows a handled double-tap is ignored
    var TAP = { t: 0, x: 0, y: 0, done: 0 };
    function onDouble(elm, fn) {
      elm.addEventListener("dblclick", function (e) { if (Date.now() - TAP.done < 700) return; fn(e); });
      elm.addEventListener("pointerup", function (e) {
        if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
        var now = Date.now();
        if (now - TAP.t < 350 && Math.abs(e.clientX - TAP.x) < 30 && Math.abs(e.clientY - TAP.y) < 30) { TAP.t = 0; TAP.done = now; fn(e); }
        else { TAP.t = now; TAP.x = e.clientX; TAP.y = e.clientY; }
      });
    }
    var dragCol = null;
    function grpName(g) { return g >= 0 && GRPS[g] ? GRPS[g].name : ""; }
    function grpLabel(g) { return grpName(g).split(" / ").join(" › "); }
    function colName(k) { var c = COLBY[k] || dimCols().filter(function (d) { return d.k === k; })[0]; return c ? c.l : k; }
    // headings changed by a drag: an admin (no preset in use) changes them for everyone, anyone else keeps their own
    function headingsChanged() { if (!meta.can.columns || st.preset || st.fmt) st.groups = JSON.parse(JSON.stringify(GRPS)); }
    // move column k before column "before" (before null: after the last column of heading tg), under heading tg (-1 = none)
    function moveCol(k, before, tg) {
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (x) { return shown.indexOf(x) < 0; }));
      var from = cur.indexOf(k); if (from < 0 || (before !== null && cur.indexOf(before) < 0)) return;
      var fg = groupOf(k), fname = grpName(fg), tgRef = tg >= 0 ? GRPS[tg] : null;
      cur.splice(from, 1);
      var at;
      if (before !== null) at = cur.indexOf(before);
      else { at = -1; cur.forEach(function (x, i) { if (groupOf(x) === tg) at = i; }); at = at < 0 ? cur.length : at + 1; }
      var nb = before !== null ? before : cur[at - 1];
      cur.splice(at, 0, k);
      if (nb && st.frozen[nb]) st.frozen[k] = 1; else delete st.frozen[k];
      if (fg !== tg) {
        GRPS.forEach(function (g) { g.cols = (g.cols || []).filter(function (x) { return x !== k; }); });
        if (tgRef) tgRef.cols.push(k);
        GRPS = GRPS.filter(function (g) { return (g.cols || []).length; });   // a heading left with no column goes
        headingsChanged();
        M.toast(tgRef ? "“" + colName(k) + "” moved under “" + tgRef.name.split(" / ").join(" › ") + "”." : "“" + colName(k) + "” taken out of “" + fname.split(" / ").join(" › ") + "” - now a column of its own.", "ok");
      }
      st.order = cur; layoutChanged(); redraw();
    }
    // a heading cell takes a dragged column: it joins that heading, after the heading's last column
    function headDrop(th, g, path) {
      if (g < 0) return;
      // DRAG OUT (13-Nov-2026, user: "drag in is okay, but drag back out from sub-heading to heading"): a sub-heading
      // dropped on its own heading (the top row) becomes a heading of its own again, right after it
      function promo() { return dragHead && dragHead.length === 2 && path && path.length === 1 && topKey(path[0]) === topKey(dragHead[0]); }
      // SUB-HEADING ORDER (13-Nov-2026, user: "like columns change position inside a heading, do it with sub-headings"):
      // a sub-heading dropped on a sibling sub-heading takes its place (the way a column dropped on a column does)
      function sibling() { return dragHead && dragHead.length === 2 && path && path.length === 2 && topKey(path[0]) === topKey(dragHead[0]) && topKey(path[1]) !== topKey(dragHead[1]); }
      function headOk() { return promo() || sibling() || (dragHead && GRPS[g] && nestOk(dragHead, String(GRPS[g].name).split(" / ")[0].trim())); }
      th.addEventListener("dragover", function (e) { if ((dragCol && groupOf(dragCol) !== g) || headOk()) { e.preventDefault(); th.classList.add("over-g"); } });
      th.addEventListener("dragleave", function () { th.classList.remove("over-g"); });
      th.addEventListener("drop", function (e) {
        e.preventDefault(); th.classList.remove("over-g");
        if (promo()) { var sp = dragHead; dragHead = null; promoteHeading(sp, null); return; }
        if (sibling()) { var ss = dragHead; dragHead = null; reorderSub(ss, path); return; }
        if (headOk()) { var src = dragHead; dragHead = null; nestHeading(src, String(GRPS[g].name).split(" / ")[0].trim()); return; }
        if (dragCol && groupOf(dragCol) !== g) moveCol(dragCol, null, g);
      });
    }
    // DRAG A HEADING ONTO ANOTHER (13-Nov-2026, user: "drag a heading into another heading = it becomes a sub-heading"):
    // a heading dropped on heading X becomes X's sub-heading (its own sub-headings come along as "HEADING · SUB" - two
    // heading rows at most); a sub-heading dropped on X moves under X. Its columns move next to X's columns.
    var dragHead = null;
    function topKey(x) { return String(x || "").trim().toLowerCase(); }
    function nestOk(src, dst) { return !!dst && topKey(src[0]) !== topKey(dst); }
    function headDrag(th, path) {
      th.setAttribute("draggable", "true");
      th.addEventListener("dragstart", function (e) {
        if (th.querySelector("input")) { e.preventDefault(); return; }
        dragHead = path.slice(); dragCol = null; th.classList.add("drag");
        try { e.dataTransfer.setData("text/plain", path.join(" / ")); e.dataTransfer.effectAllowed = "move"; } catch (er) { /* old browsers */ }
      });
      th.addEventListener("dragend", function () { dragHead = null; th.classList.remove("drag"); });
      th.title = (th.title ? th.title + " · " : "") + (path.length > 1 ? "drag onto a column or sibling sub-heading of the same heading to change its place, onto another heading to move it there, or onto its own heading / a plain column to make it a heading again" : "drag onto another heading to make it a sub-heading there");
    }
    function hParts(n) { return String(n || "").split(" / ").map(function (x) { return x.trim(); }).filter(Boolean); }
    function isSub(k, path) { var g = groupOf(k), t = g < 0 ? [] : hParts(GRPS[g].name); return t.length > 1 && topKey(t[0]) === topKey(path[0]) && topKey(t[1]) === topKey(path[1]); }
    // a heading / sub-heading's columns move to column k: after it when dragged to the right, before it from the left
    function moveHeadTo(src, k) {
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (x) { return shown.indexOf(x) < 0; }));
      var moved = cur.filter(function (x) { if (src.length === 2) return isSub(x, src); var g = groupOf(x); return g >= 0 && topKey(hParts(GRPS[g].name)[0]) === topKey(src[0]); });
      if (!moved.length || moved.indexOf(k) >= 0 || cur.indexOf(k) < 0) return;
      var right = cur.indexOf(moved[0]) < cur.indexOf(k);
      cur = cur.filter(function (x) { return moved.indexOf(x) < 0; });
      var at = cur.indexOf(k) + (right ? 1 : 0), frz = !!st.frozen[k];
      Array.prototype.splice.apply(cur, [at, 0].concat(moved));
      moved.forEach(function (x) { if (frz) st.frozen[x] = 1; else delete st.frozen[x]; });
      st.order = cur; layoutChanged(); redraw();
      M.toast("“" + src.join(" › ") + "” moved " + (right ? "after" : "before") + " “" + colName(k) + "”" + (forAll() ? " for everyone." : " (for you)."), "ok");
    }
    // sub-heading src moves to where sibling dst stands: before it when coming from the right, after it from the left
    function reorderSub(src, dst) {
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (x) { return shown.indexOf(x) < 0; }));
      var moved = cur.filter(function (k) { return isSub(k, src); }), tg = cur.filter(function (k) { return isSub(k, dst); });
      if (!moved.length || !tg.length) return;
      var right = cur.indexOf(moved[0]) < cur.indexOf(tg[0]);
      cur = cur.filter(function (k) { return moved.indexOf(k) < 0; });
      var at = right ? cur.indexOf(tg[tg.length - 1]) + 1 : cur.indexOf(tg[0]), frz = !!st.frozen[tg[0]];
      Array.prototype.splice.apply(cur, [at, 0].concat(moved));
      moved.forEach(function (k) { if (frz) st.frozen[k] = 1; else delete st.frozen[k]; });
      st.order = cur; layoutChanged(); redraw();
      M.toast("“" + src[1] + "” moved " + (right ? "after" : "before") + " “" + dst[1] + "” under “" + src[0] + "”" + (forAll() ? " for everyone." : " (for you)."), "ok");
    }
    // a sub-heading [TOP, SUB] back to a heading of its own; its columns stand before column beforeK, or (null) right
    // after the heading it came out of. Its name stays, unless a heading is already called that: "SUB (TOP)"
    function promoteHeading(src, beforeK) {
      var top = src[0], sub = src[1], moved = [];
      var name = GRPS.some(function (g) { return topKey(hParts(g.name)[0]) === topKey(sub); }) ? sub + " (" + top + ")" : sub;
      GRPS.forEach(function (g) {
        var t = hParts(g.name);
        if (t.length > 1 && topKey(t[0]) === topKey(top) && topKey(t[1]) === topKey(sub)) { g.name = name; (g.cols || []).forEach(function (k) { moved.push(k); }); }
      });
      if (!moved.length) return;
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (x) { return shown.indexOf(x) < 0; }));
      cur = cur.filter(function (k) { return moved.indexOf(k) < 0; });
      var at;
      if (beforeK && cur.indexOf(beforeK) >= 0) at = cur.indexOf(beforeK);
      else { var last = -1; cur.forEach(function (k, i) { var g = groupOf(k); if (g >= 0 && topKey(hParts(GRPS[g].name)[0]) === topKey(top)) last = i; }); at = last < 0 ? cur.length : last + 1; }
      var nb = cur[at] !== undefined ? cur[at] : cur[at - 1], frz = nb && st.frozen[nb] && (at === 0 || st.frozen[cur[at - 1]]);
      Array.prototype.splice.apply(cur, [at, 0].concat(moved));
      moved.forEach(function (k) { if (frz) st.frozen[k] = 1; else delete st.frozen[k]; });
      st.order = cur;
      headingsChanged(); layoutChanged(); redraw();
      M.toast("“" + sub + "” taken out of “" + top + "” - now a heading of its own" + (name !== sub ? " (“" + name + "”, as a “" + sub + "” heading already exists)" : "") + (forAll() ? " for everyone." : " (for you)."), "ok");
    }
    function nestHeading(src, dst) {
      var srcKey = src.join(" / "), moved = [], dstEntry = {};
      GRPS.forEach(function (g) { var t = String(g.name).split(" / ").map(function (x) { return x.trim(); }).filter(Boolean); if (topKey(t[0]) === topKey(dst)) { dst = t[0]; if (t[1]) dstEntry[topKey(t[1])] = g; } });
      var out = [];
      GRPS.forEach(function (g) {
        var t = String(g.name).split(" / ").map(function (x) { return x.trim(); }).filter(Boolean);
        var hit = src.length === 1 ? topKey(t[0]) === topKey(src[0]) : t.length > 1 && topKey(t.slice(0, 2).join(" / ")) === topKey(srcKey);
        if (!hit) { out.push(g); return; }
        // the new sub-heading's name: the dragged heading's name (with its own sub-heading's name after a ·)
        var sub = src.length === 1 ? (t[1] ? t[0] + " · " + t[1] : t[0]) : t[1];
        (g.cols || []).forEach(function (k) { moved.push(k); });
        var same = dstEntry[topKey(sub)];
        if (same && same !== g) { same.cols = (same.cols || []).concat((g.cols || []).filter(function (k) { return same.cols.indexOf(k) < 0; })); return; }
        g.name = dst + " / " + sub; dstEntry[topKey(sub)] = g; out.push(g);
      });
      if (!moved.length) return;
      GRPS = out;
      // its columns follow the target heading's last column
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (x) { return shown.indexOf(x) < 0; }));
      cur = cur.filter(function (k) { return moved.indexOf(k) < 0; });
      var last = -1;
      cur.forEach(function (k, i) { var g = groupOf(k); if (g >= 0 && topKey(String(GRPS[g].name).split(" / ")[0]) === topKey(dst) && moved.indexOf(k) < 0) last = i; });
      var at = last < 0 ? cur.length : last + 1, frz = last >= 0 && st.frozen[cur[last]];
      Array.prototype.splice.apply(cur, [at, 0].concat(moved));
      moved.forEach(function (k) { if (frz) st.frozen[k] = 1; else delete st.frozen[k]; });
      st.order = cur;
      headingsChanged(); layoutChanged(); redraw();
      M.toast("“" + src.join(" › ") + "” is now a sub-heading of “" + dst + "”" + (forAll() ? " for everyone." : " (for you)."), "ok");
    }
    // RENAME A CUSTOM HEADING (12-Nov-2026): double-click it - its name becomes a text box in place; Enter / click away
    // saves, Esc cancels. "BLOCK / SUB-BLOCK" headings: the tier double-clicked is renamed in every heading under it.
    // An admin (no preset in use) renames it for everyone, anyone else for themselves / their preset.
    function headEdit(th, path) {
      onDouble(th, function (e) {
        if (e.cancelable) e.preventDefault(); e.stopPropagation();
        if (th.querySelector("input")) return;
        try { window.getSelection().removeAllRanges(); } catch (er) { /* old browsers */ }
        var old = path[path.length - 1], keep = th.textContent;
        var inp = el("input", { type: "text", "class": "sx-rnm", value: old, maxlength: "60", title: "Enter = save · Esc = cancel", "aria-label": "Heading name" });
        th.setAttribute("draggable", "false");
        ["click", "mousedown", "dblclick", "dragstart", "contextmenu"].forEach(function (ev) { inp.addEventListener(ev, function (x) { x.stopPropagation(); }); });
        th.textContent = ""; th.appendChild(inp); inp.focus(); setTimeout(function () { inp.focus(); inp.select(); }, 0);
        var done = false;
        function close() { done = true; th.textContent = keep; th.setAttribute("draggable", "true"); }
        function save() {
          if (done) return; done = true;
          var v = inp.value.replace(/\//g, "-").trim();
          if (!v || v === old) { th.textContent = keep; th.setAttribute("draggable", "true"); return; }
          var key = path.join(" / "), n = 0;
          GRPS.forEach(function (g) {
            var t = String(g.name).split(" / ").map(function (x) { return x.trim(); }).filter(Boolean);
            if (t.length >= path.length && t.slice(0, path.length).join(" / ") === key) { t[path.length - 1] = v; g.name = t.join(" / "); n++; }
          });
          if (!n) { th.textContent = keep; return; }
          headingsChanged(); layoutChanged(); redraw();
          M.toast("Heading renamed: “" + old + "” → “" + v + "”" + (meta.can.columns && !st.preset && !st.fmt ? " for everyone." : " (for you)."), "ok");
        }
        inp.addEventListener("keydown", function (x) {
          x.stopPropagation();
          if (x.key === "Enter") { x.preventDefault(); save(); } else if (x.key === "Escape") { x.preventDefault(); close(); }
        });
        inp.addEventListener("blur", save);
      });
      th.title = (th.title ? th.title + " · " : "") + "double-click to rename";
    }
    // ── "+" ON A HEADING (12-Nov-2026, Icons On): add a column after this one, a new heading over it, move it under a
    // heading or out of one (the tap way to do what dragging does - phones cannot drag). An admin with no preset in
    // use changes it for everyone; anyone else for themselves (own columns / own headings, kept with a preset) ──
    function forAll() { return meta.can.columns && !st.preset && !st.fmt; }
    function colMenu(m, cell, btn) {
      var g = groupOf(m.k), items = [{ label: "Add a column after this…", icon: "plus", fn: function () { addColPicker(m, cell); } },
        { label: "Add a calculated column (formula)…", fn: function () { calcEditor(null, m.k); } },
        { label: "Add a blank column", fn: function () { saveCalc({ id: "B_" + Date.now().toString(36).toUpperCase(), name: "" }, m.k, false); } }];
      if (m.calc) items.push("-", { label: "Edit the formula (formula bar)", icon: "edit", fn: function () { fxInline(m); } },
        { label: "Formula builder…", fn: function () { calcEditor(m.calc, null); } });
      if (m.calc || m.blank) items.push({ label: "Delete “" + (m.l || "blank column") + "”", icon: "trash", fn: function () { saveCalc(m.calc || m.blank, null, true); } });
      if (g < 0) items.push({ label: "New heading over this column…", fn: function () { newHeading(m); } });
      var tp = g >= 0 ? hParts(GRPS[g].name) : [];
      if (tp.length > 1) items.push({ label: "Make “" + tp[1] + "” a heading of its own (out of “" + tp[0] + "”)", fn: function () { promoteHeading(tp.slice(0, 2), null); } });
      if (g < 0) { /* above */ }
      else items.push({ label: "New sub-heading over this column (under “" + String(GRPS[g].name).split(" / ")[0].trim() + "”)…", fn: function () { newHeading(m, String(GRPS[g].name).split(" / ")[0].trim()); } });
      var others = GRPS.map(function (x, i) { return i; }).filter(function (i) { return i !== g; }).slice(0, 16);
      if (others.length || g >= 0) items.push("-");
      others.forEach(function (i) { items.push({ label: "Move under “" + grpLabel(i) + "”", fn: function () { moveCol(m.k, null, i); } }); });
      if (g >= 0) items.push({ label: "Take out of “" + grpLabel(g) + "” (a column of its own)", fn: function () {
        var shown = curList().map(function (c) { return c.k; }), last = null;
        shown.forEach(function (k) { if (groupOf(k) === g) last = k; });
        var i = shown.indexOf(last), after = shown[i + 1];
        if (after) moveCol(m.k, after, -1); else moveCol(m.k, null, -1);
      } });
      M.menu(cell, items);
    }
    // ── INLINE FORMULA (12-Nov-2026, user: "edit formula inline"): Excel-table style - columns by their on-screen
    // names in [ ], e.g. [TD] / [L7D S-V] * 100 (× ÷ also fine); "[" lists matching names; Enter saves, Esc cancels ──
    function fxText(expr) {
      return String(expr || "").replace(/\{([A-Za-z0-9_]+)\}/g, function (_x, k) { return "[" + (COLBY[k] ? COLBY[k].l : k) + "]"; }).replace(/\*/g, "×").replace(/\//g, "÷");
    }
    function fxCols() { return COLS.filter(function (c) { return c.f !== "t" && !c.calc && !c.blank; }); }
    // [name] / {id} / × ÷ back to the stored form ({id} * /); returns { expr, err }
    function fxParse(txt) {
      var err = "", byL = {};
      fxCols().forEach(function (c) { var k = String(c.l).trim().toLowerCase(); byL[k] = byL[k] ? "#dup" : c.k; byL[c.k.toLowerCase()] = c.k; });
      var expr = String(txt || "").replace(/^\s*(fx)?\s*=\s*/i, "").replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-")
        .replace(/\[([^\]]*)\]/g, function (_x, n) {
          var k = byL[String(n).trim().toLowerCase()];
          if (!k) { err = err || "No column called [" + n + "] on this report."; return "{?}"; }
          if (k === "#dup") { err = err || "Two columns are called [" + n + "] - rename one, or use the Formula builder."; return "{?}"; }
          return "{" + k + "}";
        });
      if (!err) err = calcCheck(expr);
      return { expr: expr.trim(), err: err };
    }
    // FORMULA BAR (12-Nov-2026, user: "edit formula column"): Excel's bar above the grid - room for a long formula,
    // the "[" name list shown in full, works in Format mode too. Opens from the heading's fx line or the + menu.
    var fxBar = null;
    function fxInline(m) {
      if (st.hid[m.k]) { delete st.hid[m.k]; persist(); redraw(); M.toast("“" + m.l + "” is back on the grid - edit its formula above.", "ok"); }
      if (!fxBar) fxBar = el("div", { "class": "sx-fxbar" });
      if (!fxBar.parentNode && wrap && wrap.parentNode) wrap.parentNode.insertBefore(fxBar, wrap);
      M.clear(fxBar); fxBar.style.display = "";
      var inp = el("input", { type: "text", "class": "sx-fxi", value: fxText(m.calc.expr).replace(/×/g, "*").replace(/÷/g, "/"), spellcheck: "false",
        "aria-label": "Formula of " + m.l, placeholder: "e.g. IF( [L7D S-V] = 0, 0, ROUND( [TD] / [L7D S-V] * 100, 1 ) )" });
      var sug = el("div", { "class": "sx-fxs" }), msg = el("span", { "class": "sx-fxm" });
      var ok = el("button", { type: "button", "class": "btn sm primary", text: "Save" }), no = el("button", { type: "button", "class": "btn sm", text: "Cancel" });
      var bld = el("button", { type: "button", "class": "btn sm ghost", text: "Builder…", title: "The formula builder: columns list and a button for every function" });
      var help = el("span", { "class": "muted tiny sx-fxh", text: "Ctrl+Space = list of columns and functions · columns in [ ] · + − * / ^ % ( ) = <> < > · IF ROUND MIN MAX SUM AVERAGE IFERROR AND OR NOT ABS INT SQRT POWER MOD ROUNDUP ROUNDDOWN" });
      fxBar.appendChild(el("div", { "class": "r1" }, [el("b", { "class": "fx", text: "fx" }), el("span", { "class": "nm", text: (m.l || "Calc") + " =" }),
        el("div", { "class": "box" }, [inp, sug]), ok, no, bld]));
      fxBar.appendChild(el("div", { "class": "r2" }, [msg, help]));
      var done = false;
      function close() { done = true; fxBar.style.display = "none"; M.clear(fxBar); }
      function check() { var r = fxParse(inp.value); inp.classList.toggle("bad", !!r.err); msg.textContent = r.err || "✓ fine - Enter to save, Esc to cancel"; msg.className = "sx-fxm " + (r.err ? "bad" : "ok"); return r; }
      // "[" opens the list of column names matching what is typed after it; ↑ ↓ Enter / Tab pick one
      var hits = [], hi = 0, at = { open: -1, a: 0 };
      var forced = false;
      var FN_HELP = { IF: "IF(test, then, else)", IFERROR: "IFERROR(x, fallback)", AND: "AND(test, test…)", OR: "OR(test, test…)", NOT: "NOT(test)",
        ROUND: "ROUND(x, digits)", ROUNDUP: "ROUNDUP(x, digits)", ROUNDDOWN: "ROUNDDOWN(x, digits)", INT: "INT(x)", ABS: "ABS(x)", SQRT: "SQRT(x)",
        POWER: "POWER(x, y)", MOD: "MOD(x, y)", MIN: "MIN(a, b…)", MAX: "MAX(a, b…)", SUM: "SUM(a, b…)", AVERAGE: "AVERAGE(a, b…)" };
      function pick(c) {
        var a = at.a, open = at.open, rest = inp.value.slice(a), ins, tail;
        if (at.plain) { tail = rest; ins = c.fn ? c.fn + "(" : "[" + c.l + "]"; }   // Ctrl+Space: the word before the cursor is replaced
        else { var endB = rest.indexOf("]"); tail = endB >= 0 && rest.slice(0, endB).indexOf("[") < 0 ? rest.slice(endB + 1) : rest; ins = c.fn ? c.fn + "(" : "[" + c.l + "]"; }
        inp.value = inp.value.slice(0, open) + ins + tail; var pos = open + ins.length; inp.focus(); inp.setSelectionRange(pos, pos); sug.style.display = "none"; hits = []; forced = false; check();
      }
      // force (Ctrl+Space, 12-Nov-2026): the list without a "[" - columns and functions matching the word before the cursor
      function suggest(force) {
        M.clear(sug); hits = [];
        var a = inp.selectionStart || 0, before = inp.value.slice(0, a), open = before.lastIndexOf("["), close_ = before.lastIndexOf("]"), q, inB = open >= 0 && close_ < open;
        if (inB) { at = { open: open, a: a, plain: false }; q = before.slice(open + 1).toLowerCase(); }
        else if (force) { var w = (before.match(/[A-Za-z0-9_]*$/) || [""])[0]; at = { open: a - w.length, a: a, plain: true }; q = w.toLowerCase(); }
        else { sug.style.display = "none"; return; }
        var cols = fxCols().filter(function (c) { return !q || (c.l + " " + c.base + " " + famTitle(c.gl)).toLowerCase().indexOf(q) >= 0; });
        var fns = inB ? [] : Object.keys(FN_HELP).filter(function (f) { return !q || f.toLowerCase().indexOf(q) === 0; }).map(function (f) { return { fn: f, l: f, base: FN_HELP[f], gl: "" }; });
        hits = (q && fns.length ? fns.concat(cols) : cols.concat(fns)).slice(0, inB ? 12 : 40); hi = 0;
        if (!hits.length) { sug.style.display = "none"; return; }
        hits.forEach(function (c, j) {
          var b = el("button", { type: "button", "class": (j === hi ? "on" : "") + (c.fn ? " fn" : "") || null }, [el("b", { text: c.fn ? c.fn + "( )" : c.l }), el("span", { text: c.fn ? "  function · " + c.base : "  " + famTitle(c.gl) + (c.base !== c.l ? " · " + c.base : "") })]);
          b.addEventListener("mousedown", function (e) { e.preventDefault(); });
          b.addEventListener("click", function () { pick(c); });
          sug.appendChild(b);
        });
        sug.style.display = "block";
      }
      function save() {
        if (done) return;
        var r = check();
        if (r.err) { inp.focus(); return; }
        done = true;
        if (r.expr === m.calc.expr) { close(); return; }
        ok.disabled = true; inp.disabled = true; saveCalc(Object.assign({}, m.calc, { expr: r.expr }), null, false);
      }
      inp.addEventListener("input", function () {
        check();
        // a list opened by Ctrl+Space keeps narrowing while a word is typed; anything else closes it
        var b4 = inp.value.slice(0, inp.selectionStart || 0);
        suggest(forced && /[A-Za-z0-9_]$/.test(b4));
      });
      inp.addEventListener("click", suggest);
      inp.addEventListener("keydown", function (e) {
        e.stopPropagation();
        if (e.ctrlKey && (e.key === " " || e.code === "Space")) { e.preventDefault(); forced = true; suggest(true); return; }
        if (hits.length && sug.style.display !== "none") {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); hi = (hi + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; [].forEach.call(sug.children, function (x, j) { x.classList.toggle("on", j === hi); }); return; }
          if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(hits[hi]); return; }
          if (e.key === "Escape") { e.preventDefault(); sug.style.display = "none"; hits = []; forced = false; return; }
        }
        if (e.key === "Enter") { e.preventDefault(); save(); } else if (e.key === "Escape") { e.preventDefault(); close(); }
      });
      inp.addEventListener("blur", function () { setTimeout(function () { sug.style.display = "none"; }, 150); });
      ok.addEventListener("click", save);
      no.addEventListener("click", close);
      bld.addEventListener("click", function () { var v = fxParse(inp.value); close(); calcEditor(Object.assign({}, m.calc, v.err ? {} : { expr: v.expr }), null); });
      inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); check();
      fxBar.scrollIntoView({ block: "nearest" });
    }
    // ── CALCULATED COLUMN EDITOR: name, formula (columns picked from a list, + − × ÷ ( ) buttons), format, live check ──
    function calcEditor(def, afterK) {
      var name = el("input", { type: "text", maxlength: "60", placeholder: "Column name, e.g. GM % MTD", value: def ? def.name || "" : "" });
      var fx = el("textarea", { rows: "3", spellcheck: "false", placeholder: "e.g. IF( {S_TD__SALE_Q} = 0, 0, ROUND( {S_TD__SALE_V} / {S_TD__SALE_Q}, 1 ) ) - pick columns from the list, functions from the buttons", style: { fontFamily: "Consolas, monospace", fontSize: "8pt", width: "100%" } });
      fx.value = def ? def.expr || "" : "";
      var fsel = el("select", {}, [["x", "Number (2 decimals)"], ["q", "Whole number"], ["p", "Percent (%)"], ["v", "Value (₹ - follows Lakh / Cr)"]].map(function (o) { return el("option", { value: o[0], text: o[1], selected: (def ? def.f : "x") === o[0] ? "selected" : null }); }));
      var words = el("div", { "class": "sx-cw" }), msg = el("div", { "class": "sx-cm" });
      var tsel = el("select", {}, [["", "Automatic"], ["sum", "Sum of the rows (like Excel SUBTOTAL)"], ["calc", "Formula on the total's own figures (ratios)"]].map(function (o) { return el("option", { value: o[0], text: o[1], selected: ((def && def.tot) || "") === o[0] ? "selected" : null }); }));
      var tnote = el("span", { "class": "muted tiny", style: { marginLeft: "6px" } });
      function tShow() { tnote.textContent = tsel.value ? "" : "now: " + (calcAuto(fx.value) === "sum" ? "sum of the rows" : "formula on the total's figures"); }
      tsel.addEventListener("change", tShow); fx.addEventListener("input", tShow); tShow();
      function check() { var e = calcCheck(fx.value); words.textContent = fx.value.trim() ? "= " + calcText(fx.value) : ""; msg.textContent = e || "✓ The formula is fine - Excel's order: brackets, % ^, × ÷, + −, then comparisons. A division by 0 shows blank; IFERROR(x, 0) shows 0 instead."; msg.className = "sx-cm " + (e ? "bad" : "ok"); return !e; }
      function ins(t) { var a = fx.selectionStart || fx.value.length, b = fx.selectionEnd || a; fx.value = fx.value.slice(0, a) + t + fx.value.slice(b); fx.focus(); fx.selectionStart = fx.selectionEnd = a + t.length; check(); }
      fx.addEventListener("input", check);
      var ops = el("div", { "class": "sx-cops" }, [["+", "+"], ["−", "-"], ["×", "*"], ["÷", "/"], ["(", "("], [")", ")"], [",", ","], ["× 100", "*100"], ["^", "^"], ["%", "%"],
        ["=", "="], ["<>", "<>"], [">", ">"], ["<", "<"], [">=", ">="], ["<=", "<="],
        ["IF", "IF( , , )"], ["IFERROR", "IFERROR( , 0)"], ["ROUND", "ROUND( , 2)"], ["ROUNDUP", "ROUNDUP( , 0)"], ["ROUNDDOWN", "ROUNDDOWN( , 0)"], ["MIN", "MIN( , )"], ["MAX", "MAX( , )"],
        ["SUM", "SUM( , )"], ["AVERAGE", "AVERAGE( , )"], ["AND", "AND( , )"], ["OR", "OR( , )"], ["NOT", "NOT( )"], ["ABS", "ABS( )"], ["INT", "INT( )"], ["SQRT", "SQRT( )"], ["POWER", "POWER( , 2)"], ["MOD", "MOD( , )"]].map(function (o) {
        var b = el("button", { type: "button", "class": "btn sm", text: o[0] }); b.addEventListener("click", function () { ins(" " + o[1] + " "); }); return b; }));
      var find = el("input", { type: "search", placeholder: "Find a column to put in the formula…" }), list = el("div", { "class": "sx-acl", style: { maxHeight: "200px" } });
      var vcols = COLS.filter(function (c) { return c.f !== "t" && !c.calc && !c.blank; });
      function drawList() {
        M.clear(list); var q = find.value.trim().toLowerCase(), fam = null, n = 0;
        vcols.forEach(function (c) {
          if (q && (c.l + " " + c.base + " " + c.k + " " + famTitle(c.gl)).toLowerCase().indexOf(q) < 0) return;
          if (++n > 200) return;
          var f = famTitle(c.gl); if (f !== fam) { fam = f; list.appendChild(el("div", { "class": "fam", text: f })); }
          var b = el("button", { type: "button", title: c.base }, [el("b", { text: c.l }), el("span", { "class": "muted", text: c.base !== c.l ? c.base : "" })]);
          b.addEventListener("click", function () { ins("{" + c.k + "}"); }); list.appendChild(b);
        });
        if (!n) list.appendChild(el("div", { "class": "muted tiny", style: { padding: "6px" }, text: "No column matches - columns on this report only (add one first with + › Add a column)." }));
      }
      find.addEventListener("input", M.debounce(drawList, 120)); drawList(); check();
      var save = el("button", { type: "button", "class": "btn primary", text: def ? "Save" : "Add column" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var body = el("div", { "class": "sx-calc" }, [
        el("label", {}, [el("b", { text: "Name" }), name]),
        el("label", {}, [el("b", { text: "Formula" }), fx]), ops, words, msg,
        el("div", {}, [el("b", { text: "Columns" }), find, list]),
        el("label", {}, [el("b", { text: "Show as" }), fsel]),
        el("label", {}, [el("b", { text: "Total rows" }), tsel, tnote]),
        el("p", { "class": "muted tiny", text: forAll() ? "Saved for everyone (admin)." : "Saved for you" + (st.preset ? " - Save preset › Update keeps it in “" + st.preset + "”." : ".") })]);
      var dlg = M.modal(def ? "Edit calculated column" : "Add a calculated column", [body], [cancel, save]);
      cancel.addEventListener("click", function () { dlg.close(); });
      save.addEventListener("click", function () {
        if (!check()) { fx.focus(); return; }
        var d = { id: def ? def.id : "C_" + Date.now().toString(36).toUpperCase(), name: name.value.trim() || "Calc", expr: fx.value.trim(), f: fsel.value };
        if (tsel.value) d.tot = tsel.value;
        dlg.close(); saveCalc(d, afterK, false);
      });
      setTimeout(function () { (def ? fx : name).focus(); }, 0);
    }
    // add / change / delete one calculated or blank column - for everyone (admin, no preset) or for this viewer
    function saveCalc(d, afterK, del) {
      if (afterK && !del) {   // a new one goes right after the column the "+" was on, under its heading if it has one
        var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (k) { return shown.indexOf(k) < 0; }));
        cur = cur.filter(function (k) { return k !== d.id; }); var at = cur.indexOf(afterK); cur.splice(at < 0 ? cur.length : at + 1, 0, d.id);
        st.order = cur; if (st.frozen[afterK]) st.frozen[d.id] = 1;
        var ga = groupOf(afterK); if (ga >= 0) { GRPS[ga].cols.push(d.id); headingsChanged(); }
      }
      function put(list, d1) { var i = -1; list.forEach(function (x, j) { if (x.id === d1.id) i = j; }); if (del) { if (i >= 0) list.splice(i, 1); } else if (i >= 0) list[i] = d1; else list.push(d1); return list; }
      var label = del ? "Deleted" : afterK ? "Added" : "Saved";
      if (forAll()) {
        var list = put(CALC_ADMIN.slice(), d);
        M.api("PUT", API + "/config", { calcs: list, layout: { order: st.order, frozen: st.frozen, widths: st.widths, groups: GRPS, outline: OUT } }).then(function () {
          M.toast(label + " for everyone.", "ok"); M.go(location.pathname + location.search, true);
        }, function (e) { M.toast("Could not save: " + e.message, "bad"); });
        return;
      }
      var mine = (st.calcs || []).slice(), isAdmins = CALC_ADMIN.some(function (x) { return x.id === d.id; });
      if (del && isAdmins && !mine.some(function (x) { return x.id === d.id; })) st.hid[d.id] = 1;   // the admin's: only hidden for this viewer
      else st.calcs = put(mine, d);
      if (del && isAdmins) st.hid[d.id] = 1;
      st.myLayout = !meta.can.columns || st.myLayout; if (st.preset || st.fmt) st.pLay = true;
      persist();
      M.toast(label + (st.preset ? " - Save preset › Update keeps it in “" + st.preset + "”." : " for you."), "ok");
      M.go(location.pathname + location.search, true);
    }
    // top given: a new SUB-heading under that heading (13-Nov-2026)
    function newHeading(m, top) {
      var base = top ? "New sub-heading" : "New heading", n = base, i = 2;
      function full(x) { return top ? top + " / " + x : x; }
      while (GRPS.some(function (x) { return x.name === full(n); })) n = base + " " + (i++);
      GRPS.forEach(function (x) { x.cols = (x.cols || []).filter(function (k) { return k !== m.k; }); });
      GRPS = GRPS.filter(function (x) { return (x.cols || []).length; });
      GRPS.push({ name: full(n), cols: [m.k] });
      headingsChanged(); layoutChanged(); redraw();
      // straight into typing its name (the same box as a double-click on a heading)
      setTimeout(function () {
        var th = [].filter.call(wrap.querySelectorAll("th.grp"), function (x) { return x.textContent.trim() === n; })[0];
        if (th) th.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      }, 60);
    }
    function addColPicker(m, cell) {
      var shownK = {}; curList().forEach(function (c) { shownK[c.k] = 1; });
      var cand = [];
      meta.columns.forEach(function (gr) {
        if (gr.cols.length && gr.cols.every(function (c) { return monOf(c.id); })) return;   // month-wise: Columns dialog (M1 / M2)
        gr.cols.forEach(function (c) { if (!shownK[c.id] && !monOf(c.id)) cand.push({ id: c.id, l: (NAMES[c.id] || shortOf(c.id, c.label)) + (st.hid[c.id] ? "  (removed)" : ""), base: c.label, fam: famTitle(gr.group), lk: lkOfGroup(gr).lk, lv: lkOfGroup(gr).lv }); });
      });
      // 23-Nov-2026 (linked columns): the same Source switch as the Columns dialog - "This report" first; a search looks
      // through every source; only when some other explorer's columns are offered
      var lkS = []; cand.forEach(function (c) { if (c.lk && lkS.indexOf(c.lk) < 0) lkS.push(c.lk); });
      var srcSel = "own", srcBar = lkS.length ? el("div", { "class": "sx-srcsw sm", role: "group", "aria-label": "Columns from" }) : null;
      function drawSrc() {
        if (!srcBar) return;
        M.clear(srcBar);
        [["own", "This report"]].concat(lkS.map(function (k) { return [k, srcMk(k) + " " + srcName(k)]; })).concat([["all", "All"]]).forEach(function (s) {
          var b = el("button", { type: "button", "aria-pressed": String(srcSel === s[0]), title: s[0] === "own" || s[0] === "all" ? null : srcTitle(s[0]), text: s[1] });
          b.addEventListener("click", function (e) { e.stopPropagation(); srcSel = s[0]; list.scrollTop = 0; drawSrc(); draw(); });
          srcBar.appendChild(b);
        });
      }
      // removed calculated / blank columns come back from here too (12-Nov-2026)
      COLS.forEach(function (c) { if ((c.calc || c.blank) && st.hid[c.k]) cand.unshift({ id: c.k, l: (c.l || "blank column") + "  (removed)", base: c.calc ? "= " + fxText(c.calc.expr) : "Blank column", fam: "Custom · removed" }); });
      var find = el("input", { type: "search", placeholder: "Search columns (e.g. GM %, L7D, 0001, PO)…", "aria-label": "Search columns" });
      var list = el("div", { "class": "sx-acl" }), note = el("div", { "class": "muted tiny" });
      function draw() {
        M.clear(list);
        var q = find.value.trim().toLowerCase(), hits = cand.filter(function (c) { return q ? (c.l + " " + c.base + " " + c.fam + " " + c.id).toLowerCase().indexOf(q) >= 0 : srcSel === "all" || (srcSel === "own" ? !c.lk : c.lk === srcSel); });
        var fam = null;
        hits.slice(0, 300).forEach(function (c) {
          if (c.fam !== fam) { fam = c.fam; list.appendChild(el("div", { "class": "fam", title: c.lk ? lvTitle(c.lk, c.lv) : null }, [fam, lvBadge(c.lv)])); }
          var b = el("button", { type: "button", title: c.base + (c.lk && c.lv ? " · " + lvTitle(c.lk, c.lv) : "") + (st.hid[c.id] ? " (removed earlier - brings it back)" : "") }, [el("b", { text: c.l }), el("span", { "class": "muted", text: c.base !== c.l ? c.base : "" })]);
          b.addEventListener("click", function () { M.closePop(); addCol(c.id, m.k); });
          list.appendChild(b);
        });
        note.textContent = hits.length ? (hits.length > 300 ? "First 300 of " + M.fmt(hits.length, "int") + " - search to narrow." : M.fmt(hits.length, "int") + " columns not on screen") : "No column matches.";
      }
      find.addEventListener("input", M.debounce(draw, 120)); drawSrc(); draw();
      M.popover(cell, [el("div", { "class": "pop-b sx-acp" }, [el("b", { text: "Add a column after “" + m.l + "”" }), srcBar, find, list, note])]);
      if (!(M.isPhone && M.isPhone())) setTimeout(function () { find.focus(); }, 0);
    }
    function addCol(id, afterK) {
      delete st.hid[id];
      // place it right after the column the "+" was on
      var shown = curList().map(function (c) { return c.k; }), cur = shown.concat(st.order.filter(function (k) { return shown.indexOf(k) < 0; }));
      cur = cur.filter(function (k) { return k !== id; }); var at = cur.indexOf(afterK); cur.splice(at < 0 ? cur.length : at + 1, 0, id);
      st.order = cur; if (st.frozen[afterK]) st.frozen[id] = 1;
      var ga = groupOf(afterK); if (ga >= 0) { GRPS.forEach(function (x) { x.cols = (x.cols || []).filter(function (k) { return k !== id; }); }); GRPS[ga].cols.push(id); headingsChanged(); }
      if (COLBY[id]) { layoutChanged(); persist(); redraw(); return; }   // it was there, only removed / hidden
      if (forAll()) {
        var cols = Object.keys(CFG).concat([id]);
        M.api("PUT", API + "/config", { cols: cols, labels: NAMES, layout: { order: st.order, frozen: st.frozen, widths: st.widths, groups: GRPS, outline: OUT } }).then(function () {
          M.toast("Column added for everyone.", "ok"); M.go(location.pathname + location.search, true);
        }, function (e) { M.toast("The column could not be added: " + e.message, "bad"); });
        return;
      }
      // for this viewer: their own value columns (the admin's as the start), sent with every request
      var base = PCOLS_ON ? st.pcols.slice() : Object.keys(CFG).filter(function (k) { return k.indexOf("_d_") !== 0; });
      if (base.indexOf(id) < 0) base.push(id);
      st.pcols = base; st.myLayout = !meta.can.columns || st.myLayout; if (st.preset || st.fmt) st.pLay = true;
      persist();
      M.toast("Column added" + (st.preset ? " to “" + st.preset + "” - Save preset › Update keeps it." : " for you."), "ok");
      M.go(location.pathname + location.search, true);
    }
    // REMOVE A COLUMN (12-Nov-2026, Icons On): the viewer's own - kept with their layout / preset; Columns menu brings it back
    function removeCol(m) {
      st.hid[m.k] = 1; if (st.sort === m.k) st.sort = null; delete st.cf[m.k];
      persist(); redraw();
      M.toast("“" + m.l + "” removed - Columns › Bring back removed columns shows it again.", "ok");
    }
    // SHOW / HIDE COLUMNS (17-Nov-2026, user: "in the excel layout give an option to show or hide the columns"): a ticked list
    // of every column on this report, by heading, for every viewer. Unticked = hidden for this viewer only (same as the x on a
    // heading - kept with their layout / preset); "Set columns for everyone" stays the admin's.
    function showHideCols() {
      // 17-Nov-2026 (user: "not coming correct"): the list follows the GRID - its headings (custom headings / column groups),
      // its order and every column on it; drill-path columns are listed but locked (remove them from the Drill path instead)
      var pos = {}; st.order.forEach(function (k, i) { pos[k] = i; });
      var all = dimCols().concat(COLS.filter(function (c) { return c.l || !c.blank; })).map(function (c, i) { return { c: c, i: i }; }).sort(function (x, y) {
        var a = pos[x.c.k] !== undefined ? pos[x.c.k] : (x.c.f === "t" ? -1e6 : 1e6) + x.i, b = pos[y.c.k] !== undefined ? pos[y.c.k] : (y.c.f === "t" ? -1e6 : 1e6) + y.i;
        return a - b; }).map(function (x) { return x.c; });
      var frz = all.filter(function (c) { return st.frozen[c.k]; }); all = frz.concat(all.filter(function (c) { return !st.frozen[c.k]; }));
      all.forEach(function (c) { var g = groupOf(c.k); c._sh = g >= 0 ? String(GRPS[g].name) : (c.gb ? "Drill path (rows)" : "Other columns"); });
      var GBF = !!(P.gbFree && P.gbFree()), lock = function (c) { return !!c.gb && !GBF; };   // 01-Dec-2026: P.gbFree = drill columns can be hidden
      var vis = {}; all.forEach(function (c) { if (lock(c) || !st.hid[c.k]) vis[c.k] = 1; });
      var find = el("input", { type: "search", placeholder: "Search columns\u2026", "aria-label": "Search columns", style: { flex: "1" } });
      var cnt = el("span", { "class": "muted small" });
      var list = el("div", { style: { maxHeight: "56vh", overflow: "auto", border: "1px solid var(--line-2)", borderRadius: "8px", padding: "4px 10px 10px" } });
      function draw() {
        list.innerHTML = ""; var q = find.value.trim().toLowerCase(), groups = {}, order = [];
        all.forEach(function (c) {
          if (q && ((c.l || "") + " " + (c.base || "") + " " + (c._sh || "")).toLowerCase().indexOf(q) < 0) return;
          var g = c._sh; if (!groups[g]) { groups[g] = []; order.push(g); } groups[g].push(c);
        });
        order.forEach(function (g) {
          var cs = groups[g], on = cs.filter(function (c) { return vis[c.k]; }).length, free = cs.filter(function (c) { return !lock(c); });
          var gcb = el("input", { type: "checkbox" }); gcb.checked = on === cs.length; gcb.indeterminate = on > 0 && on < cs.length; gcb.disabled = !free.length;
          gcb.addEventListener("change", function () { free.forEach(function (c) { if (gcb.checked) vis[c.k] = 1; else delete vis[c.k]; }); draw(); });
          list.appendChild(el("label", { style: { display: "flex", gap: "6px", alignItems: "center", fontWeight: "700", margin: "10px 0 3px" } },
            [gcb, el("span", { text: g + "  (" + on + "/" + cs.length + ")" })]));
          var wrap = el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))", gap: "2px 12px", paddingLeft: "22px" } });
          cs.forEach(function (c) {
            var cb = el("input", { type: "checkbox" }); cb.checked = !!vis[c.k]; cb.disabled = lock(c);
            cb.addEventListener("change", function () { if (cb.checked) vis[c.k] = 1; else delete vis[c.k]; draw(); });
            wrap.appendChild(el("label", { title: lock(c) ? "A drill-path column - remove it from the Drill path above the grid to hide it" : (c.base || c.l || ""), style: { display: "flex", gap: "6px", alignItems: "center", cursor: lock(c) ? "default" : "pointer", opacity: lock(c) ? ".65" : "1" } },
              [cb, el("span", { text: (c.l || "blank column") + (c.gb ? "  (drill path)" : "") })]));
          });
          list.appendChild(wrap);
        });
        cnt.textContent = Object.keys(vis).length + " of " + all.length + " columns shown";
      }
      find.addEventListener("input", M.debounce(draw, 150));
      var showAll = el("button", { type: "button", "class": "btn sm", text: "Show all" }), hideAll = el("button", { type: "button", "class": "btn sm", text: "Hide all" });
      showAll.addEventListener("click", function () { all.forEach(function (c) { vis[c.k] = 1; }); draw(); });
      hideAll.addEventListener("click", function () { vis = {}; all.forEach(function (c) { if (lock(c)) vis[c.k] = 1; }); draw(); });
      var body = [el("p", { "class": "muted small", style: { margin: "0 0 6px" }, text: "Tick the columns to show, untick to hide. Only your own view changes - your choice is kept for next time (Columns \u203a Reset to the standard layout brings every column back)." }),
        el("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "6px" } }, [find, showAll, hideAll, cnt]), list];
      var ok = el("button", { type: "button", "class": "btn primary", text: "Apply" }), cancel = el("button", { type: "button", "class": "btn", text: "Cancel" });
      var dlg = M.modal("Show / hide columns", body, [cancel, ok], { wide: true });
      cancel.addEventListener("click", function () { dlg.close(); });
      ok.addEventListener("click", function () {
        if (!COLS.some(function (c) { return vis[c.k]; })) { M.toast("Keep at least one value column ticked.", "bad"); return; }
        var n = 0;
        all.forEach(function (c) { if (lock(c)) return; if (vis[c.k]) delete st.hid[c.k]; else { st.hid[c.k] = 1; n++; if (st.sort === c.k) st.sort = null; delete st.cf[c.k]; } });
        persist(); redraw(); dlg.close();
        M.toast(n ? n + " column" + (n === 1 ? "" : "s") + " hidden - Columns \u203a Show / hide columns brings them back." : "All columns shown.", "ok");
      });
      draw();
    }
    function restoreCols(anchor) {
      var box = el("div", { "class": "pop-b", style: { maxHeight: "320px", overflow: "auto", minWidth: "240px" } }, [el("b", { text: "Removed columns" })]);
      Object.keys(st.hid).forEach(function (k) {
        var b = el("button", { type: "button", "class": "btn sm ghost", style: { display: "block", width: "100%", textAlign: "left" }, text: "+ " + colName(k) });
        b.addEventListener("click", function () { delete st.hid[k]; persist(); redraw(); M.closePop(); });
        box.appendChild(b);
      });
      var all = el("button", { type: "button", "class": "btn sm primary", text: "Bring back all" });
      all.addEventListener("click", function () { st.hid = {}; persist(); redraw(); M.closePop(); });
      box.appendChild(el("div", { style: { marginTop: "6px", textAlign: "right" } }, [all]));
      M.popover(anchor, [box]);
    }
    // P.head2 (27-Nov-2026, Pinku: "column word only 2 words in 1 line, like ORG.DEL / AGING - every column"): a heading
    // breaks after every 2 words; words are split at space . - _ and the separator at a break is dropped
    function head2(s) {
      return String(s).split("\n").map(function (line) {
        var p = line.split(/([ .\-_]+)/), out = "", n = 0;
        for (var i = 0; i < p.length; i += 2) {
          var w = p[i], sep = p[i + 1] || "";
          if (!w) { out += sep; continue; }
          out += w; n++;
          var more = false; for (var j = i + 2; j < p.length; j += 2) if (p[j]) { more = true; break; }
          out += more && n % 2 === 0 ? "\n" : sep;
        }
        return out.replace(/ +\n/g, "\n");
      }).join("\n");
    }
    function headCell(m, idx, cls, left) {
      var nmSlot = null;
      var unit = m.f === "v" && FX.unit(m) !== st.unit ? FX.unitTag(m) : "";
      // P.unitHead (opt-in, PO deletion 01-Dec-2026): the heading names the unit it is in - (000) / (Lakh) / (pcs) for qty
      // columns, (Rs L) / (Rs Cr) / (Rs) for values - and a "(Rs)" in the column's own name is dropped
      var hl = m.l;
      if (P.unitHead) { var u2 = m.f === "v" ? ({ L: "Rs L", C: "Rs Cr" })[FX.unit(m)] || "Rs" : m.qu ? ({ K: "000", L: "Lakh" })[st.qunit] || "pcs" : "";
        if (u2) { unit = " (" + u2 + ")"; hl = String(m.l).replace(/\s*\(Rs\)\s*$/, ""); } }
      // 23-Nov-2026: a linked column (from another explorer) - "↗" before its name (CSS, th.sx-lkc) and where it comes from
      // 23-Nov-2026 (coarser links): a parent column "⤓" (th.sx-lkp), an allocated one (th.sx-lka) - the marker comes from
      // the group name (data-mk, shown by CSS), the tooltip line says what the figure is
      var nm = el("span", { "class": "nm", "data-mk": m.lk && m.lv ? m.lmk || srcMk(m.lk) : null, title: (m.lk ? lvTitle(m.lk, m.lv) + "\n" : "") + famTitle(m.gl) + " · " + m.l + (m.l !== m.base ? " (" + m.base + ")" : "") + " · click to sort" + (meta.can.columns ? " · double-click to rename" : ""), text: (P.head2 ? head2(hl) : hl) + unit + (curSort() === m.k ? (st.desc ? " ▼" : " ▲") : "") });
      // click = sort (after a moment, so a double-click does not sort twice); double-click = rename in place (admin)
      var sortT = null, lastC = 0;
      nm.addEventListener("click", function (e) {
        if (FX.pick(m.k, e)) return;
        if (m.blank) return;
        if (P.readOnly || (!meta.can.columns && !m.calc)) { setSort(m.k); return; }   // view only: a click sorts (no rename)
        var now = Date.now(); clearTimeout(sortT);
        if (now - lastC < 350) { lastC = 0; return; }   // the 2nd click / tap of a double: rename, not sort
        lastC = now; sortT = setTimeout(function () { setSort(m.k); }, 300);
      });
      if (P.readOnly) nm.setAttribute("data-ro-ok", "1");   // view only: the heading's click sorts; no rename
      else if (meta.can.columns || m.calc || m.blank) onDouble(nm, function (e) {
        if (e.cancelable) e.preventDefault(); e.stopPropagation(); clearTimeout(sortT);
        try { window.getSelection().removeAllRanges(); } catch (er) { /* old browsers */ }
        renameCol(m, cell);
      });
      var pin = el("button", { type: "button", "class": st.frozen[m.k] ? "on" : null, title: st.frozen[m.k] ? "Unfreeze" : "Freeze (keep on screen while scrolling)", "aria-label": "Freeze " + m.l }, [svg(PIN)]);
      pin.addEventListener("click", function (e) { e.stopPropagation(); if (st.frozen[m.k]) delete st.frozen[m.k]; else st.frozen[m.k] = 1; layoutChanged(); redraw(); });
      var grip = el("button", { type: "button", "class": "grip", draggable: "true", title: "Drag onto another column to move it", "aria-label": "Move " + m.l }, [svg(GRIP)]);
      var fb = el("button", { type: "button", "class": st.cf[m.k] ? "on" : null, title: st.cf[m.k] ? "Filter: " + cfText(m, st.cf[m.k]) : "Filter rows on this column", "aria-label": "Filter " + m.l }, [M.icon("filter", 12)]);
      fb.addEventListener("click", function (e) { e.stopPropagation(); openFilter(fb, m); });
      if (P.readOnly) fb.setAttribute("data-ro-ok", "1");   // view only: the column filter still works (only for this viewer)
      // P.filterRow (27-Nov-2026): the filter lives in the row under SUB TOTAL, not in the heading's hover icons
      var icons = m.blank || P.filterRow ? [pin, grip] : [pin, grip, fb];
      var addb = el("button", { type: "button", "class": "add", title: "Add a column after this, a heading over it, or move it under a heading - " + (meta.can.columns && !st.preset && !st.fmt ? "for everyone" : "for you" + (st.preset ? " (Save preset › Update keeps it)" : "")), "aria-label": "Add column or heading", text: "+" });
      addb.addEventListener("click", function (e) { e.stopPropagation(); colMenu(m, cell, addb); });
      icons.push(addb);
      if (!m.gb) {
        var rmb = el("button", { type: "button", "class": "rm", title: "Remove this column from the grid (Columns › Bring back removed columns)", "aria-label": "Remove " + m.l, text: "×" });
        rmb.addEventListener("click", function (e) { e.stopPropagation(); removeCol(m); });
        icons.push(rmb);
      }
      if (m.slot && !P.fixedSlots) {
        var ms = el("select", { "class": "sx-msel", "aria-label": "Month of " + m.l, title: (m.slot === "mA" ? "M1" : "M2") + ": the month this column shows (CM = the as-of month; rolls over by itself) - sets every " + (m.slot === "mA" ? "M1" : "M2") + " column" },
          monthsList().map(function (ym) { var n = ymDiff(ASOF_YM, ym), v = "r:" + n; return el("option", { value: v, text: relTag(n) + " · " + ymLabel(ym), selected: st[m.slot] === v ? "selected" : null }); }));
        ["click", "mousedown", "dragstart"].forEach(function (ev) { ms.addEventListener(ev, function (e) { e.stopPropagation(); }); });
        ms.addEventListener("change", function () { pickSlot(m.slot, ms.value); });
        nmSlot = el("div", { "class": "sx-mhd" }, [ms]);
      }
      if (meta.can.columns) {
        var rn = el("button", { type: "button", title: "Rename for everyone (admin)", "aria-label": "Rename " + m.l }, [M.icon("edit", 12)]);
        rn.addEventListener("click", function (e) { e.stopPropagation(); renameCol(m, cell); });
        icons.push(rn);
      }
      var rz = el("span", { "class": "sx-rz", title: "Drag to resize · double-click to fit" });
      var fxLine = null;
      if (m.calc) {
        fxLine = el("div", { "class": "sx-fxl", title: "Formula - click to edit it in the formula bar above the grid (column names in [ ])", text: "fx = " + fxText(m.calc.expr) });
        ["mousedown", "pointerdown", "dblclick"].forEach(function (ev) { fxLine.addEventListener(ev, function (e) { e.stopPropagation(); }); });
        fxLine.addEventListener("click", function (e) { e.stopPropagation(); e.preventDefault(); fxInline(m); });
      }
      var cell = el("th", { "class": "c" + (cls ? " " + cls : "") + (st.cf[m.k] || st.frozen[m.k] ? " has-on" : "") + (m.lk ? " " + (LV_CLS[m.lv] || "sx-lkc") : ""), "data-k": m.k, style: left !== null ? { left: left + "px" } : null }, [nm, fxLine, nmSlot, el("div", { "class": "ic" }, icons), rz]);
      grip.addEventListener("dragstart", function (e) { dragCol = m.k; cell.classList.add("drag"); try { e.dataTransfer.setData("text/plain", m.k); e.dataTransfer.effectAllowed = "move"; } catch (er) { /* old browsers */ } });
      grip.addEventListener("dragend", function () { dragCol = null; cell.classList.remove("drag"); });
      cell.addEventListener("dragover", function (e) { if (dragCol && dragCol !== m.k) { e.preventDefault(); cell.classList.add("over"); } });
      cell.addEventListener("dragleave", function () { cell.classList.remove("over"); });
      cell.addEventListener("dragover", function () { if (dragCol && dragCol !== m.k) cell.classList.toggle("over-g", groupOf(dragCol) !== groupOf(m.k)); });
      cell.addEventListener("dragleave", function () { cell.classList.remove("over-g"); });
      function hdTo() {
        if (!dragHead) return "";
        var g = groupOf(m.k);
        if (g < 0) return dragHead.length === 2 ? "out" : "pos";
        var tp = hParts(GRPS[g].name)[0];
        if (topKey(tp) === topKey(dragHead[0])) return dragHead.length === 2 && !isSub(m.k, dragHead) ? "pos" : "";
        return nestOk(dragHead, tp) ? "in" : "";
      }
      cell.addEventListener("dragover", function (e) { if (hdTo()) { e.preventDefault(); cell.classList.add("over-g"); } });
      cell.addEventListener("drop", function (e) {
        var how = hdTo();
        if (how) { e.preventDefault(); cell.classList.remove("over-g"); var src = dragHead; dragHead = null; if (how === "out") promoteHeading(src, m.k); else if (how === "pos") moveHeadTo(src, m.k); else nestHeading(src, hParts(GRPS[groupOf(m.k)].name)[0]); }
      });
      cell.addEventListener("drop", function (e) {
        e.preventDefault(); cell.classList.remove("over"); cell.classList.remove("over-g"); if (!dragCol || dragCol === m.k) return;
        // DRAG INTO / OUT OF A HEADING (12-Nov-2026): the dropped column takes the heading of the column it lands on -
        // dropped on a column under "SALE V" it goes under SALE V; dropped on a plain column it becomes a plain column
        moveCol(dragCol, m.k, groupOf(m.k));
      });
      resizer(rz, m.k);
      cell.addEventListener("contextmenu", function (e) {
        if (!m.calc && !m.blank) { FX.headMenu(m, e); return; }
        // a calculated / blank column (12-Nov-2026): its own actions first, also in Format mode; formatting one click away
        e.preventDefault(); e.stopPropagation();
        var its = [];
        if (m.calc) its.push({ label: "Edit formula (formula bar)", icon: "edit", fn: function () { fxInline(m); } }, { label: "Formula builder…", fn: function () { calcEditor(m.calc, null); } });
        its.push({ label: "Rename “" + (m.l || "blank column") + "”", fn: function () { renameCol(m, cell); } }, { label: "Delete “" + (m.l || "blank column") + "”", icon: "trash", fn: function () { saveCalc(m.calc || m.blank, null, true); } });
        if (meta.can.columns) its.push("-", { label: "Formatting options…", fn: function () { FX.headMenu(m, { preventDefault: function () {} }); } });
        M.menu(cell, its);
      });
      FX.head(cell, m);
      // the icon bar floats just under the heading (outside the column); still the heading's child, so it stays open while the pointer is on it
      cell.addEventListener("mouseenter", function () {
        if (!st.icons) return;
        var ic = cell.querySelector(".ic"); if (!ic) return;
        var r = cell.getBoundingClientRect(), bw = (ic.children.length || 1) * 25 + 8;
        ic.style.top = (r.bottom - 2) + "px";
        ic.style.left = Math.max(4, Math.min(window.innerWidth - bw - 4, r.left + (r.width - bw) / 2)) + "px";
      });
      return cell;
    }
    function resizer(rz, key) {
      rz.addEventListener("click", function (e) { e.stopPropagation(); });
      rz.addEventListener("mousedown", function (e) {
        e.preventDefault(); e.stopPropagation();
        var x0 = e.clientX, w0 = widthOf(key), col = wrap.querySelector('col[data-k="' + key + '"]');
        rz.classList.add("on");
        var tbl = wrap.querySelector("table.sx"), tw0 = tbl ? tbl.offsetWidth : 0;
        function mv(ev) {
          var w = Math.max(key === "_tree" ? 80 : 20, Math.min(3000, w0 + ev.clientX - x0)); st.widths[key] = w; if (P.fitAlways) (st.mw = st.mw || {})[key] = 1;
          if (col) col.style.width = w + "px";
          if (tbl) tbl.style.width = (tw0 + w - w0) + "px";
        }
        function up() { document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); rz.classList.remove("on"); layoutChanged(); redraw(); }
        document.addEventListener("mousemove", mv); document.addEventListener("mouseup", up);
      });
      rz.addEventListener("dblclick", function (e) { e.stopPropagation(); autofit(key); });
    }
    // double-click a column edge: fit the column to its widest value (rows on screen) and its heading
    var measureCtx = null;
    function textW(s, font) {
      if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
      measureCtx.font = font; return measureCtx.measureText(String(s || "")).width;
    }
    function fitAll(noHead) {
      var t = wrap.querySelector("table.sx"); if (!t) return;
      // 02-Dec-2026 (Pinku: "Shrink / Auto-fit / Reset width - message shows but nothing changes"): on a P.fitAlways grid every
      // draw re-fits the columns, so a fitted / shrunk width was undone at once. The buttons now set the MODE the always-fit
      // follows, for this viewer: Shrink = width by the data (headings wrap), Auto-fit = heading + data (the default)
      if (P.fitAlways) {
        st.fm = noHead ? "s" : ""; st.mw = {}; st.widths = {}; wrap.classList.toggle("sx-shrink", st.fm === "s"); persist(); redraw();
        M.toast(noHead ? "Columns shrunk to their data - headings wrap (for you; Auto-fit or Reset width undoes it)." : "Columns fitted to heading and data (for you).", "ok");
        return;
      }
      [].forEach.call(t.querySelectorAll("colgroup col"), function (c) { var k = c.getAttribute("data-k"); if (k && k !== "_gut") autofit(k, true, noHead); });
      layoutChanged(); redraw();
      var what = noHead ? "Columns shrunk to their data" : "Columns fitted";
      M.toast(meta.can.columns ? what + " - saved for everyone." : what + " (for you).", "ok");
    }
    // AUTO-FIT FONT (T&A 23-Nov-2026, Vaibhav: "after auto-fit the POs column still shows 2,8…"): Chrome gives an EMPTY
    // computed "font" for these cells (tabular numbers cannot be written as the font shorthand), so the text was measured
    // in the canvas default 10px font and the columns came out too narrow. P.autoFit pages build the font from its parts.
    function fontOf(x) {
      var cs = getComputedStyle(x);
      if (!P.autoFit || cs.font) return cs.font;
      return [cs.fontStyle, cs.fontWeight, cs.fontSize, cs.fontFamily].join(" ");
    }
    function autofit(key, quiet, noHead) {
      var t = wrap.querySelector("table.sx"); if (!t) return;
      var cols = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); }), i = cols.indexOf(key);
      if (i < 0) return;
      var w = 0, sample = t.querySelector("tbody td"), font = sample ? fontOf(sample) : "12.5px sans-serif";
      [].forEach.call(t.tBodies[0] ? t.tBodies[0].rows : [], function (tr) {
        if (tr.cells.length !== cols.length) return;
        var td = tr.cells[i], nm = td.querySelector(".sx-name");
        if (nm) {
          var cw = (parseFloat(nm.style.paddingLeft) || 0) + 20 + 10;
          [].forEach.call(nm.children, function (ch) { if (ch.textContent) cw += textW(ch.textContent, fontOf(ch)) + (ch.classList.contains("sx-lv") ? 10 : 0) + 6; });
          w = Math.max(w, cw);
        } else w = Math.max(w, textW(td.textContent, fontOf(td)));
      });
      var th = noHead ? null : t.querySelector('th[data-k="' + key + '"]');   // Shrink: the data alone sets the width
      if (th) {
        var nmEl = th.querySelector(".nm") || th.firstChild, hw = Math.max.apply(null, (nmEl ? nmEl.textContent : "").split("\n").map(function (ln) { return textW(ln, fontOf(nmEl || th)); }));
        var icons = 0;   // icons show on hover only - they never widen a column
        w = Math.max(w, Math.min(hw, 140), icons ? icons * 21 : 0);   // a long heading wraps rather than widening the column past 140
      }
      // P.autoFit: the cell's own side padding (+ border), not a guessed 16 px
      var padX = 16; if (P.autoFit && sample) { var scs = getComputedStyle(sample); padX = Math.max(16, (parseFloat(scs.paddingLeft) || 0) + (parseFloat(scs.paddingRight) || 0) + 6); }
      st.widths[key] = Math.round(Math.max(key === "_tree" ? 80 : 30, Math.min(3000, w + padX)));
      if (quiet) return;
      layoutChanged(); redraw();
    }

    function refresh() { navUpd(); drawSum(); if (st.view === "detail") return st.gmode === "drill" ? reloadDrill() : loadDetail(st.page); return reloadTree(); }
    function redraw() { if (st.view === "detail") { if (st.gmode === "drill") drawDrill(); else drawDetail(); } else drawTable(); }
    function showView() {
      var d = st.view === "detail";
      crumb.style.display = d ? "none" : ""; drawDCrumb(); drawPath();
    }

    // ── Detail view: flat store x maj-cat rows, a page at a time ──
    var D = { dims: [], rows: [], total: 0, page: 1, limit: 200, loading: false, ms: null }, dseq = 0;
    function loadDetail(page) {
      st.page = page || 1; D.loading = true; drawDetail();
      var my = ++dseq;
      // 07-Dec-2026 (user: report in the GEN-ART-DESC popup stayed on "Loading rows..." until a filter was touched - the server
      // had answered in 6 s): if the answer is lost (no reply in 60 s) or drawing it throws, ask again once by itself
      var dog = setTimeout(function () { if (my === dseq && D.loading && ctx.alive() && !D.retried) { D.retried = true; console.warn("[sx] rows: no answer in 60 s - asking again"); loadDetail(st.page); } }, 60000);
      return M.post(API + "/rows", { cols: PCN(), calcs: CQ(), filters: F(), col_filters: cfServer(), sort: sortKey(), desc: st.desc, page: st.page, limit: D.limit, group_by: gbyKeys() }).then(function (r) {
        clearTimeout(dog);
        if (my !== dseq || !ctx.alive()) return;
        try {
        (r.rows || []).forEach(function (x) { slotVals(x.v); });
        // 18-Nov-2026: a level's extra columns (store area) read 0 as "not recorded" - blank, not 0 (hubs / DCs have no floor;
        // 138 stores have no area in the store master yet)
        var lxc = []; Object.keys(P.levelExtras || {}).forEach(function (k) { (P.levelExtras[k] || []).forEach(function (x) { lxc.push(x[0]); }); });
        if (lxc.length) (r.rows || []).forEach(function (x) { lxc.forEach(function (c) { if (x.d && Number(x.d[c]) === 0) x.d[c] = null; }); });
        D.dims = r.dims; D.rows = r.rows; D.total = r.total; D.page = r.page; D.ms = r.ms; D.loading = false; drawDetail();
        // TOTAL / SUB TOTAL rows (17-Nov-2026, P.totalRows): every row of the report / the rows the filters leave
        if (P.totalRows) M.post(API + "/totals", { cols: PCN(), calcs: CQ(), filters: F(), col_filters: cfServer(), group_by: gbyKeys() }).then(function (tt) {
          if (my !== dseq || !ctx.alive()) return;
          D.tot = { grand: slotVals(tt.grand || {}), sub: slotVals(tt.sub || {}), filtered: !!tt.filtered }; drawDetail();
          // P.postTotals (T&A GRC 26-Nov-2026): shown inside the V2Pulse report, the report's own summary tiles follow the
          // grid's filters - the page above gets the SUB TOTAL figures (T_* tile keys) of the rows the filters leave
          if (P.postTotals && window.parent !== window) {
            try { window.parent.postMessage({ type: "sx-totals", grand: tt.grand || {}, sub: tt.sub || {}, filtered: !!tt.filtered,
              chips: Object.keys(st.cf).length + Object.keys(st.filters).filter(function (k) { return st.filters[k] && st.filters[k].length; }).length }, location.origin); } catch (eP) { /* not our page */ }
          }
        }, function () { D.tot = null; });
        var any = Object.keys(st.filters).length || cfServer().length;
        tilesFrom(Object.assign({}, r.tiles || {}, { N_ROWS: r.total }), any ? "rows matching the slicers / filters" : P.allName);
        D.retried = false;
        } catch (eD) {   // 07-Dec-2026: see the watchdog above - one quiet retry, then a message instead of an endless spinner
          console.error("[sx] rows: drawing the answer failed", eD);
          if (!D.retried) { D.retried = true; setTimeout(function () { if (my === dseq && ctx.alive()) loadDetail(st.page); }, 400); }
          else { D.loading = false; try { drawDetail(); } catch (e2) { /* keep the message below */ } M.toast("The rows could not be drawn - press Refresh.", "bad"); }
        }
      }, function (e) { clearTimeout(dog); D.loading = false; drawDetail(); M.toast(e.message, "bad"); });
    }
    // the Detail view's store / product columns, as grid columns: same header tools as the value columns
    // an admin may pick which of them show (ids "_d_<column>"); none picked = all of them
    var DIM_PICKED = Object.keys(CFG).some(function (k) { return k.indexOf("_d_") === 0; });
    function gbyKeys(mode) {
      var gm = mode || st.gmode;
      if (st.view !== "detail" || (gm !== "group" && gm !== "drill")) return [];
      if (st.dgk && st.dgk.length && gm === st.gmode) return st.dgk.filter(function (k) { return LV[k] && LV[k].col && LV[k].col.charAt(0) !== "'"; }).slice(0, meta.gby_max || 3);
      if (P.drill && gm === "drill") return st.levels.filter(function (k) { return LV[k] && LV[k].col && LV[k].col.charAt(0) !== "'"; }).slice(0, meta.gby_max || 3);
      var ok = function (k) { return LV[k] && LV[k].col && LV[k].col.charAt(0) !== "'"; };
      function up(k, chain) { if (!k || !ok(k)) return []; var i = chain.indexOf(k); return (i < 0 ? [k] : chain.slice(0, i + 1)).filter(ok); }
      function many(s, chain) { var out = []; gbList(s).forEach(function (k) { up(k, chain).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); }); });
        // hierarchy levels first (top down), then the attributes in the order they were ticked
        return out.filter(function (x) { return chain.indexOf(x) >= 0; }).concat(out.filter(function (x) { return chain.indexOf(x) < 0; })); }
      var a = many(st.gbs, STORE_H), b = many(st.gbp, PROD_H), c = many(st.gbt, TIME_H), max = meta.gby_max || 3;
      // an older server takes fewer levels: the top ancestors go first, the picked levels stay
      while (a.length + b.length + c.length > max) { if (c.length > 1 && c.length >= a.length && c.length >= b.length) c.shift(); else if (a.length > 1 && a.length >= b.length) a.shift(); else if (b.length > 1) b.shift(); else break; }
      return c.concat(a, b);
    }
    function dimCols() {
      var gk = gbyKeys();
      if (gk.length) {
        // P.leadDims (opt-in, T&A 12-Nov-2026): columns with one value per group (DEPT, SUB DEPT) shown before the levels
        var out = (P.leadToggle && !st.ldOn ? [] : P.leadDims || []).filter(function (c) { return (meta.dims || []).some(function (d) { return d.k === c; }); }).map(function (c) {
          var dk = "_d_" + c; return { k: dk, src: c, l: NAMES[dk] || (P.dimNames || {})[c] || dimShort(c), base: c, f: "t", gl: "Store / product", gb: true }; });
        gk.forEach(function (k) { [[LV[k].col, LV[k].label], [LV[k].lc, LV[k].label + " name"]].forEach(function (x) {
          if (!x[0] || (x[0] === LV[k].lc && (P.noLabelCols || []).indexOf(k) >= 0)) return;
          var dk = "_d_" + x[0]; out.push({ k: dk, src: x[0], l: NAMES[dk] || (P.dimNames || {})[x[0]] || dimShort(x[0]), base: x[1], f: "t", gl: "Store / product", gb: true }); });
          // P.levelExtras (opt-in): a level's own extra columns (one value per member), after its code / name; hide-able
          ((P.levelExtras || {})[k] || []).forEach(function (x) {
            if (!(meta.dims || []).some(function (d) { return d.k === x[0]; })) return;
            var dk = "_d_" + x[0]; out.push({ k: dk, src: x[0], l: NAMES[dk] || x[1], base: x[1], f: "t", gl: "Store / product" }); }); });
        return out;
      }
      return dimCols0();
    }
    function dimCols0() {
      // 12-Nov-2026: the grain columns (store, variant article) always show on plain rows - without them two rows can look identical
      var grain = meta.grain || [];
      return (meta.dims || []).filter(function (d) { return !DIM_PICKED || CFG["_d_" + d.k] || grain.indexOf(d.k) >= 0; })
        .map(function (d) { var k = "_d_" + d.k; return { k: k, src: d.k, l: NAMES[k] || (P.dimNames || {})[d.k] || dimShort(d.k), base: d.l, f: "t", gl: "Store / product", gb: grain.indexOf(d.k) >= 0 || undefined }; });
    }
    function colByKey(k) { return COLBY[k] || dimCols().filter(function (c) { return c.k === k; })[0] || null; }
    // Detail order: frozen columns first, then the viewer's order; store / product columns lead by default
    function detailCols() {
      var all = dimCols().concat(COLS).filter(passTP), pos = {};
      st.order.forEach(function (k, i) { pos[k] = i; });
      var base = all.map(function (c, i) { return { c: c, i: i }; }).sort(function (x, y) {
        var a = pos[x.c.k] !== undefined ? pos[x.c.k] : (x.c.f === "t" ? -1e6 : 1e6) + x.i, b = pos[y.c.k] !== undefined ? pos[y.c.k] : (y.c.f === "t" ? -1e6 : 1e6) + y.i;
        return a - b; }).map(function (x) { return x.c; });
      return applyGroups(base.filter(function (c) { return st.frozen[c.k]; })).concat(applyGroups(base.filter(function (c) { return !st.frozen[c.k]; })));
    }
    function curList() { return outlineOf(st.view === "detail" ? detailCols() : shownCols()).vis; }
    // ── DOUBLE-CLICK DRILL (Detail view, 10-Nov-2026): double-click a cell of a grouped row and the report goes one level
    // down inside it - the row's values become slicers, the hierarchy of the cell's column moves to its next level
    // (Zone NORTH -> its regions -> their stores…; Maj-cat -> MC -> generic article -> variant article). A value cell
    // drills the row's last level. At the bottom of a hierarchy the row opens as its own rows (store x article, Filter
    // rows). On the plain rows, double-clicking a store / product cell slices to that value. Every step can be undone
    // with the trail above the grid (Drill up / any step).
    function pillOf(k) { return STORE_H.indexOf(k) >= 0 || SATTR_H.indexOf(k) >= 0 ? "gbs" : TIME_H.indexOf(k) >= 0 || TATTR_H.indexOf(k) >= 0 ? "gbt" : "gbp"; }
    function okLv(k) { return LV[k] && LV[k].col && LV[k].col.charAt(0) !== "'"; }
    function cellVal(v) { return v === null || v === undefined || v === "" ? "(blank)" : String(v); }
    function drillCell(r, m) {
      if (FX.mode() || D.loading) return;
      // DRILL UP BY DOUBLE-CLICK (12-Nov-2026): a store / product column whose value a step of the trail fixed (DIV after
      // "Division MENS") goes back to that step - the same as clicking it in the trail; other cells drill down as before
      if (st.dstack.length && m.f === "t") {
        var ku = null; meta.levels.forEach(function (l) { if (!ku && LV[l.key] && (LV[l.key].col === m.src || LV[l.key].lc === m.src)) ku = l.key; });
        if (ku) for (var si = 0; si < st.dstack.length; si++) {
          var bf = st.dstack[si].filters || {}, af = si + 1 < st.dstack.length ? st.dstack[si + 1].filters || {} : st.filters;
          if (!(bf[ku] && bf[ku].length) && af[ku] && af[ku].length) { M.toast("Drilled up: back before “" + st.dstack[si].label + "”."); drillTo(si); return; }
        }
      }
      var gk = gbyKeys(), k = null;
      if (m.f === "t") (gk.length ? gk : meta.levels.map(function (l) { return l.key; })).forEach(function (x) { if (!k && LV[x] && (LV[x].col === m.src || LV[x].lc === m.src) && okLv(x)) k = x; });
      var path = st.levels.filter(okLv);
      if (st.dgk && gk.length) {
        // DRILL PATH: the row's values become slicers, the rows go to the path's next level (the levels so far stay as
        // columns); after the last level, the row's own store x article rows
        var di = -1; gk.forEach(function (x) { di = Math.max(di, path.indexOf(x)); });
        // ROLL UP (12-Nov-2026, user: "drill up not happening"): a double-click on a drill path column ABOVE the rows'
        // deepest level groups the rows up to that level (the levels under it summed) - one step in the trail
        if (k && path.indexOf(k) >= 0 && path.indexOf(k) < di && gk.indexOf(k) >= 0) {
          var upTo = path.slice(0, path.indexOf(k) + 1);
          st.dstack.push({ filters: JSON.parse(JSON.stringify(st.filters)), gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, dgk: st.dgk, label: "Up to " + gbyName(k) });
          st.dgk = upTo; st.gmode = st.pmode = "group";
          M.toast("Rolled up to " + gbyName(k) + " - double-click a row to drill down again, Drill up to undo.");
          st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); return;
        }
        var nxt = path[di + 1], kk = k || gk[gk.length - 1], lb = gbyName(kk) + " " + cellVal(r.d[LV[kk].col]);
        // 12-Nov-2026 (user: "drill down / up should stay Group by the drill path"): the last level stays grouped
        if (!nxt) { M.toast("“" + lb + "” is on the last level of the drill path - rows stay grouped. To go deeper: + Level on the drill path (or Filter rows for its " + P.grain + " rows)."); return; }
        st.dstack.push({ filters: JSON.parse(JSON.stringify(st.filters)), gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, dgk: st.dgk, label: lb });
        gk.forEach(function (x) { if (okLv(x)) st.filters[x] = [cellVal(r.d[LV[x].col])]; });
        st.dgk = gk.concat([nxt]); st.gmode = st.pmode = "group";
        st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); return;
      }
      if (!gk.length && k && path.indexOf(k) >= 0 && path.indexOf(k) < path.length - 1) {
        // a plain row's cell that is a path level: that value, rows by the path down to the next level
        var pi = path.indexOf(k), v1 = cellVal(r.d[LV[k].col]);
        st.dstack.push({ filters: JSON.parse(JSON.stringify(st.filters)), gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, dgk: st.dgk, label: gbyName(k) + " " + v1 });
        st.filters[k] = [v1]; st.dgk = path.slice(0, pi + 2); st.gmode = st.pmode = "group";
        st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); return;
      }
      if (!gk.length) {
        // plain rows: a store / product cell slices to its value
        if (!k) { M.toast("Double-click a store or product cell to keep only its rows - or group by a level (Store / Product hierarchy › Group by) to drill down."); return; }
        var v0 = cellVal(r.d[LV[k].col]);
        st.dstack.push({ filters: JSON.parse(JSON.stringify(st.filters)), gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, dgk: st.dgk, label: gbyName(k) + " " + v0 });
        st.filters[k] = [v0]; st.page = 1; persist(); drawSlicers(); drawChips(); refresh(); return;
      }
      if (!k) k = gk[gk.length - 1];
      var pk = pillOf(k), chain = pk === "gbs" ? STORE_H : pk === "gbt" ? TIME_H : PROD_H;
      var inChain = gk.filter(function (x) { return chain.indexOf(x) >= 0; }), deep = inChain[inChain.length - 1];
      var next = null;
      if (deep) for (var i = chain.indexOf(deep) + 1; i < chain.length; i++) if (okLv(chain[i])) { next = chain[i]; break; }
      var lbl = gbyName(k) + " " + cellVal(r.d[LV[k].col]);
      if (!next) { M.toast("“" + lbl + "” is the bottom of its hierarchy - rows stay grouped. Use Filter rows for its " + P.grain + " rows."); return; }
      st.dstack.push({ filters: JSON.parse(JSON.stringify(st.filters)), gbs: st.gbs, gbp: st.gbp, gbt: st.gbt, gmode: st.gmode, dgk: st.dgk, label: lbl });
      // the row's own values become slicers
      gk.forEach(function (x) { if (okLv(x)) st.filters[x] = [cellVal(r.d[LV[x].col])]; });
      if (next) {
        var mine = gbList(st[pk]), at = mine.indexOf(deep);
        if (at >= 0) mine[at] = next; else mine.unshift(next);
        st[pk] = mine.join(","); st.gmode = st.pmode = "group";
      }
      st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh();
    }
    function drillTo(i) {
      // back to the state before step i (i = 0: before the first drill)
      var s0 = st.dstack[i]; if (!s0) return;
      st.filters = s0.filters || {}; st.gbs = s0.gbs || ""; st.gbp = s0.gbp || ""; st.gbt = s0.gbt || ""; st.gmode = st.pmode = s0.gmode || "filter"; st.dgk = s0.dgk || null;
      // 12-Nov-2026 (user: "drill up should also stay in Group by"): a step saved in Filter rows comes back grouped -
      // on the drill path's level just under the deepest one sliced (its first level when none is)
      if (st.gmode !== "group" && !(st.gbs || st.gbp || st.gbt)) {
        var pth = st.levels.filter(okLv), di = -1;
        pth.forEach(function (x, j) { if (st.filters[x] && st.filters[x].length) di = j; });
        if (pth.length) { st.dgk = pth.slice(0, Math.min(pth.length, di + 2)); st.gmode = st.pmode = "group"; }
      } else if (st.gmode !== "group") st.gmode = st.pmode = "group";
      st.dstack = st.dstack.slice(0, i); st.dirty = false; st.page = 1; persist(); drawSlicers(); drawChips(); refresh();
    }
    function drawDCrumb() {
      M.clear(dcrumb);
      var on = st.view === "detail" && st.dstack.length;
      dcrumb.style.display = on ? "" : "none";
      if (!on) return;
      var all = el("a", { text: "Start", title: "Back to where the drilling started" });
      all.addEventListener("click", function () { drillTo(0); });
      dcrumb.appendChild(M.icon("home", 14)); dcrumb.appendChild(all);
      st.dstack.forEach(function (x, i) {
        dcrumb.appendChild(el("span", { "class": "sep", text: "›" }));
        if (i === st.dstack.length - 1) { dcrumb.appendChild(el("b", { text: x.label })); return; }
        var a = el("a", { text: x.label }); a.addEventListener("click", function () { drillTo(i + 1); }); dcrumb.appendChild(a);
      });
      var up = el("button", { type: "button", "class": "btn sm ghost", style: { marginLeft: "auto" } }, [M.icon("chev", 13), "Drill up"]);
      up.addEventListener("click", function () { drillTo(st.dstack.length - 1); });
      dcrumb.appendChild(up);
    }
    // TIME DOWN: one column per MEASURE (a family's Sale V, GM %, GP PSF… - each window's column folded into it) and a
    // Time column; each row of the report becomes one row per time window (the windows the Time pill keeps, in its
    // order). The store / product columns and the as-of-day columns (stock…) show on a row's first window only. A
    // measure column is its first window's column for the header tools (sort, filter, freeze, move, width, format);
    // each cell is formatted as its own window's column.
    function timeDown(cs) {
      var timed = cs.filter(function (m) { return m.f !== "t" && colTime(m) !== "As of day"; });
      if (!timed.length) return null;
      var order = uniq(COLS.map(colTime)).filter(function (t) { return t !== "As of day" && timed.some(function (m) { return colTime(m) === t; }); });
      var MK = {}, out = [], tcol = { k: "_time", l: "Time", base: "Time window", f: "t", src: "_time", gl: "Store / product", tcol: true }, placed = false;
      delete st.frozen._time;
      cs.forEach(function (m) {
        if (m.f === "t" || colTime(m) === "As of day") { out.push(m); return; }
        if (!placed) { placed = true; var at = 0; out.forEach(function (x, i) { if (x.f === "t") at = i + 1; }); out.splice(at, 0, tcol); }
        var t = colTime(m), mk = famOf(m.gl).fam + "|" + (m.base || m.l);
        if (!MK[mk]) {
          MK[mk] = {};
          var lab = m.l; if (lab.indexOf(t + " ") === 0) lab = lab.slice(t.length + 1);
          out.push(Object.assign({}, m, { l: lab, mk: mk, gl: famOf(m.gl).fam }));
        }
        MK[mk][t] = m;
      });
      // frozen columns stay in front (sticky offsets need them leading)
      var fr = out.filter(function (m) { return st.frozen[m.k]; }), rest = out.filter(function (m) { return !st.frozen[m.k]; });
      return { cs: fr.concat(rest), times: order, MK: MK };
    }
    var FITX = { on: false };   // P.fitAlways: re-entry guard
    var XS = { k: null, rk: null };   // P.crosshair: the picked cell (column key, row key)
    function xsApply(t) {
      if (!t) return;
      [].forEach.call(t.querySelectorAll(".sx-xr,.sx-xc,.sx-xx"), function (x) { x.classList.remove("sx-xr", "sx-xc", "sx-xx"); });
      if (!XS.k) return;
      var cols = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); }), i = cols.indexOf(XS.k);
      if (i < 0) { XS.k = XS.rk = null; return; }
      var th = t.querySelector('thead th.c[data-k="' + XS.k + '"]'); if (th) th.classList.add("sx-xc");
      [].forEach.call(t.tBodies[0] ? t.tBodies[0].rows : [], function (tr) {
        if (tr.cells.length !== cols.length) return;
        var c = tr.cells[i]; if (c) c.classList.add("sx-xc");
        if (String(tr.sectionRowIndex) + "|" + (D.page || 1) === XS.rk) { tr.classList.add("sx-xr"); if (c) c.classList.add("sx-xx"); }
      });
    }
    function drawDetail() {
      if (st.view !== "detail" || st.gmode === "drill") return;
      drawDCrumb();
      var OL = outlineOf(detailCols()), cs = OL.vis, real = cs, TDN = st.tdown ? timeDown(cs) : null;
      if (TDN) cs = TDN.cs; else delete st.frozen._time;
      var BLK = blockStarts(cs);
      var dwid = function (m) { return m.tcol ? (st.widths._time || 62) : st.widths[m.k] || (m.f === "t" ? (P.wideDims.indexOf(m.src) >= 0 ? 160 : 90) : COL_W); };
      // format mode: a # column of row numbers in front (click / drag = select rows, the corner = everything)
      var GUT = FX.gutter();
      var lefts = {}, acc = GUT, lastFrz = null;
      cs.forEach(function (m) { if (st.frozen[m.k]) { lefts[m.k] = acc; acc += dwid(m); lastFrz = m.k; } });
      var t = el("table", { "class": "sx det" }), th = el("thead"), tb = el("tbody");
      t.appendChild(el("colgroup", {}, (GUT ? [el("col", { "data-k": "_gut", style: { width: GUT + "px" } })] : []).concat(cs.map(function (m) { return el("col", { "data-k": m.k, style: { width: dwid(m) + "px" } }); }))));
      t.style.width = cs.reduce(function (s, m) { return s + dwid(m); }, GUT) + "px";
      th = buildHead(cs, lefts, lastFrz, GUT ? el("th", { "class": "sxf-gut", title: "Select everything", text: "#" }) : null, function (m) { return m.f === "t" ? " d" : ""; }, OL); t.appendChild(th);
      if (TDN) { var tth = th.querySelector('th[data-k="_time"]'); if (tth) { M.clear(tth); tth.appendChild(el("span", { "class": "nm", text: "Time", title: "The time window of the row (the Time pill picks which, ⇄ puts them back across)" })); } }
      var maxBy = {};
      if (st.heat) D.rows.forEach(function (r) { real.forEach(function (m) { if (m.f === "t" || isRatio(m)) return; var v = Math.abs(Number(r.v[m.k]) || 0); if (v > (maxBy[m.k] || 0)) maxBy[m.k] = v; }); });
      // the formatting's statistics (top / bottom, average, scales, bars, icons) are over this page's rows
      var S = FX.stats(real, D.rows.map(function (r) { return r.v; }));
      // TOTAL / SUB TOTAL on top (P.totalRows): each column's own figure for every row of the report / the filtered rows;
      // Freeze rows keeps them under the headings while the rows scroll
      if (P.totalRows && D.tot && !TDN && D.rows.length) t.classList.add("sx-hastot");
      if (P.totalRows && D.tot && !TDN && D.rows.length) [["TOTAL", D.tot.grand, "every row of the report"],
          ["SUB TOTAL", D.tot.sub, D.tot.filtered ? "the rows the slicers / filters leave" : "no filter - same as TOTAL"]].forEach(function (x, xi) {
        // 24-Nov-2026: a row key, so the format bar can select TOTAL / SUB TOTAL cells (their number format is the viewer's own)
        var tr = el("tr", { "class": "sx-tot" + (TOTFRZ.on ? " sx-totfz" : ""), "data-ti": String(xi), "data-rk": "_tot" + xi, title: x[0] + ": " + x[2] });
        if (GUT) tr.appendChild(el("td", { "class": "sxf-gut", text: "" }));
        var named = false;
        cs.forEach(function (m) {
          var td;
          // P.noTotRe (27-Nov-2026, T&A GRC OTB columns): no TOTAL / SUB TOTAL figure in these columns - an empty cell
          if (m.f !== "t" && P.noTotRe && P.noTotRe.test(m.k)) td = el("td", { title: "No total for this column" });
          else if (m.f === "t") { td = el("td", { "class": "dim", text: named ? "" : x[0] + (st.tfmt.u && TUNIT[st.tfmt.u] && !P.totIds ? " · " + TUNIT[st.tfmt.u][1] : ""), title: st.tfmt.u && TUNIT[st.tfmt.u] ? (st.tfmt.all ? "Numbers" : "Quantities and values") + " in this row are in " + TUNIT[st.tfmt.u][1] + " (Filters › Totals); % columns as they are" : null }); named = true; }
          else {
            td = el("td"); FX.cell(td, m, x[1][m.k], x[1], S, true, "_tot" + xi);
            var tv = x[1][m.k], tt = totText(m, tv);
            if (tt !== null) {   // 24-Nov-2026: the viewer's Totals format (unit / decimals / which columns)
              td.textContent = tt; td.classList.toggle("neg", Number(tv) < 0);
              if (m.f !== "p") { var tc = tcfg(m); td.title = M.fmt(tv, "int") + " in full" + (totScaled(m) ? " · shown in " + TUNIT[tc.u][1] + (tc.own ? " (this column's choice)" : "") : tc.own ? " · as rows (this column's choice)" : ""); }
            }
            // P.avgIds (27-Nov-2026, T&A GRC ageing): the server sends the AVERAGE - one decimal, said on hover
            // the server marks AVERAGE totals with T_AVG = 1; before that (old server: MAX) the cell stays empty
            if (P.avgIds && P.avgIds.indexOf(m.k) >= 0) {
              if (Number(x[1].T_AVG) === 1 && tv !== null && tv !== undefined && tv !== "" && isFinite(Number(tv))) {
                td.textContent = Number(tv).toLocaleString("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
                td.title = "Average of the " + (xi ? "filtered " : "") + "lines (days)";
              } else { td.textContent = ""; td.title = ""; }
            }
          }
          if (st.frozen[m.k]) { td.classList.add("frz"); if (m.k === lastFrz) td.classList.add("last"); td.style.left = lefts[m.k] + "px"; }
          if (BLK[m.k]) td.classList.add("sx-blk"); if (YDIV[m.k]) td.classList.add("sx-ydiv");
          tr.appendChild(td);
        });
        tb.appendChild(tr);
      });
      // P.filterRow (27-Nov-2026, Pinku: "add filter below subtotal new row same like Excel, remove hover filter"): the
      // Excel AutoFilter row - a drop-down button per column under SUB TOTAL (shown even when a filter leaves no rows,
      // so it can be cleared); blue when that column is filtered. Same filter box as before (openFilter).
      if (P.filterRow && !TDN) {
        t.classList.add("sx-hastot");
        var afr = el("tr", { "class": "sx-afr" + (TOTFRZ.on ? " sx-totfz" : ""), "data-rk": "_afr" });
        if (GUT) afr.appendChild(el("td", { "class": "sxf-gut", text: "" }));
        cs.forEach(function (m) {
          var td = el("td");
          if (!m.blank && !m.tcol) {
            var on = !!st.cf[m.k], fb2 = el("button", { type: "button", "class": on ? "on" : null, "data-ro-ok": "1", "aria-label": "Filter " + m.l,
              title: on ? "Filter: " + cfText(m, st.cf[m.k]) : "Filter " + m.l + " (sort, values, text / number filters)" }, on ? [M.icon("filter", 10)] : [document.createTextNode("▼")]);
            fb2.addEventListener("click", function (e) { e.stopPropagation(); openFilter(fb2, m); });
            td.appendChild(fb2);
          }
          if (st.frozen[m.k]) { td.classList.add("frz"); if (m.k === lastFrz) td.classList.add("last"); td.style.left = lefts[m.k] + "px"; }
          if (BLK[m.k]) td.classList.add("sx-blk"); if (YDIV[m.k]) td.classList.add("sx-ydiv");
          afr.appendChild(td);
        });
        tb.appendChild(afr);
      }
      D.rows.forEach(function (r, ri) {
       (TDN ? TDN.times : [null]).forEach(function (tt, ti) {
        var rk = detailRk(r) + (tt ? "~" + tt : ""), tr = el("tr", { "data-rk": rk, "class": TDN ? (ti === 0 ? "sx-tb1" : "sx-tbn") : null });
        if (GUT) tr.appendChild(el("td", { "class": "sxf-gut", text: TDN ? (ti === 0 ? String((D.page - 1) * D.limit + ri + 1) : "") : String((D.page - 1) * D.limit + ri + 1) }));
        cs.forEach(function (m) {
          var td;
          if (m.tcol) td = el("td", { "class": "dim sx-tm", text: tt === "Month 1" ? "M1 · " + slotLabel("mA") : tt === "Month 2" ? "M2 · " + slotLabel("mB") : tt });
          else if (TDN && ti && !m.mk) td = el("td", { "class": m.f === "t" ? "dim" : "" });   // shown on the first window only
          else if (m.f === "t") { var dv = r.d[m.src], dvs = dv != null && (P.dimFmt || {})[m.src] ? P.dimFmt[m.src](String(dv)) : dv;
            td = el("td", { "class": "dim", title: dv == null ? "" : String(dv) }); FX.textCell(td, m, dvs, r.v, rk);
            // P.linkCols (opt-in, T&A GRC 19-Nov-2026): picture links as "View"
            // P.linkUrl (T&A GRC 26-Nov-2026): turns a stored value into its web link first (ART PIC's \\server\...\<art>.jpg -> photo site)
            if (P.linkCols && P.linkCols[m.src] && dv) { var us = String(P.linkUrl ? P.linkUrl(m.src, dv) : dv).split(/[\s,;]+/).filter(function (x) { return /^https?:\/\//i.test(x); });
              if (us.length) { M.clear(td); us.forEach(function (u, ui) { td.appendChild(el("a", { href: u, target: "_blank", rel: "noopener", title: u, text: P.linkCols[m.src] === "url" ? (ui ? " " : "") + u : typeof P.linkCols[m.src] === "string" ? (ui ? " " : "") + P.linkCols[m.src] : ui ? " " + (ui + 1) : "View" }));
                if (typeof P.linkCols[m.src] === "string" && P.linkCols[m.src] !== "url") td.style.textAlign = "center"; });
                // 04-Dec-2026 (P.picOpen, DC Generic PIC-URL): the photo opens in a slideshow popup (this colour, then the generic's others)
                if (P.picOpen) (function (row, u0) { td.querySelectorAll("a").forEach(function (a) { a.addEventListener("click", function (e) { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); e.stopPropagation(); P.picOpen(row.d, u0); }); }); })(r, us[0]); } } }
          else {
            var rm = m.mk ? TDN.MK[m.mk][tt] : m, v = rm ? r.v[rm.k] : null; td = el("td");
            var fx = FX.cell(td, rm || m, v, r.v, S, false, rk);
            // 24-Nov-2026 (P.cellLink, DC reports: "hyperlink on the count - show those stores"): a count opens the list behind it
            if (P.cellLink && P.cellLink.band[m.k] && v !== null && v !== undefined && Number(v) > 0) (function (mm, row, td0) {
              td0.classList.add("sx-clink"); td0.title = "Click: the " + P.cellLink.what + " behind this count";
              td0.addEventListener("click", function () { if (td0.closest(".sxf-mode")) return; P.cellLink.open(mm, row); });
            })(m, r, td);
            if (st.heat && rm && !fx.bg && !isRatio(m) && v && maxBy[rm.k]) td.style.backgroundColor = "color-mix(in srgb, var(--brand-2) " + Math.round(4 + 26 * Math.abs(Number(v)) / maxBy[rm.k]) + "%, transparent)";
          }
          if (st.frozen[m.k]) { td.classList.add("frz"); if (m.k === lastFrz) td.classList.add("last"); td.style.left = lefts[m.k] + "px"; }
          if (BLK[m.k]) td.classList.add("sx-blk"); if (YDIV[m.k]) td.classList.add("sx-ydiv");
          // 25-Nov-2026 (P.jump, allocation reports): a click on a store / MAJ-CAT cell opens the next report on that value
          if (P.jump && m.f === "t" && !m.tcol && !(TDN && ti)) (function (td0, j) {
            if (!j) return; td0.classList.add("sx-clink"); td0.title = "Click: open " + P.jump.label(j);
            td0.addEventListener("click", function (e) { if (td0.closest(".sxf-mode") || (FX.mode && FX.mode())) return; e.stopPropagation(); P.jump.go(j, pickVals()); });
          })(td, P.jump.of(m.src, r.d));
          onDouble(td, function () { drillCell(r, m); });
          // 18-Nov-2026 (user: find a value's allocation data in every allocation report): right-click a text cell
          if (P.xref && m.f === "t" && !m.tcol) td.addEventListener("contextmenu", function (e) {
            if (FX.mode && FX.mode()) return; var xv = r.d[m.src]; if (xv == null || xv === "") return;
            if (!P.xref.field(m.src)) return;
            e.preventDefault(); e.stopPropagation();
            M.menu(td, [{ label: "Find \u201c" + xv + "\u201d in all allocation reports", icon: "search", fn: function () { P.xref.open(m.src, String(xv), pickVals()); } }]);
          });
          tr.appendChild(td);
        });
        tb.appendChild(tr);
       });
      });
      var order = cs;
      if (!D.rows.length) tb.appendChild(el("tr", {}, [el("td", { colspan: String((order.length || 1) + (GUT ? 1 : 0)), style: { textAlign: "left", padding: "16px" }, text: D.loading ? "Loading…" : "No rows match." })]));
      t.appendChild(tb);
      var keepX = wrap.scrollLeft, keepY = wrap.scrollTop;   // a re-draw (rename, width, format, a save) stays where the viewer was
      M.clear(wrap).appendChild(t); wrap.scrollTop = keepY; wrap.scrollLeft = keepX; fixHeadTops(t); totTops(t); FX.afterDraw(); fitHeight();
      // P.crosshair (27-Nov-2026, Pinku: "selection - row and x and y axis"): a click on a cell tints its whole row (Y) and
      // its whole column (X), heading included, and rings the cell; click it again (or Esc) to clear. Kept across re-draws.
      if (P.crosshair) {
        if (!wrap.__xs) {
          wrap.__xs = true;
          wrap.addEventListener("click", function (e) {
            var td = e.target.closest && e.target.closest("table.sx tbody td"); if (!td || td.closest("tr.sx-afr") || td.closest(".sxf-mode")) return;
            if (e.target.closest("a,button,input,select,textarea")) return;
            var tr = td.parentNode, tb = wrap.querySelector("table.sx"), i = [].indexOf.call(tr.cells, td);
            // the row by its place in the body (row keys are not unique when the grain column is not shown, e.g. "D:")
            var col = tb && tb.querySelectorAll("colgroup col")[i], k = col && col.getAttribute("data-k"), rk = String(tr.sectionRowIndex) + "|" + (D.page || 1);
            if (!k || k === "_gut") return;
            if (XS.k === k && XS.rk === rk) { XS.k = XS.rk = null; } else { XS.k = k; XS.rk = rk; }
            xsApply(tb);
          });
          document.addEventListener("keydown", function (e) { if (e.key === "Escape" && XS.k) { XS.k = XS.rk = null; xsApply(wrap.querySelector("table.sx")); } });
        }
        xsApply(t);
      }
      // P.fitAlways (T&A GRC 26-Nov-2026, Pinku: "default fit width - columns and rows by their content"): every time the
      // rows are drawn (load, page, filter, sort, columns shown) each column fits its heading and the rows on screen - not
      // saved; a column the viewer dragged keeps that width (st.mw) until "Reset width"
      if (P.fitAlways && !FITX.on && !D.loading && t.tBodies[0] && t.tBodies[0].rows.length > 2) {
        var fks = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); }), wb = JSON.stringify(st.widths);
        FITX.on = true;
        try {
          // P.fitData (26-Nov-2026, Pinku): these columns take the width of their VALUES only - the heading wraps
          fks.forEach(function (k) { var byVal = (P.fitData || []).indexOf(k) >= 0; if (k && k !== "_gut" && (byVal || !(st.mw || {})[k])) autofit(k, true, byVal || st.fm === "s"); });   // P.fitData wins over a dragged width
          // P.head2 (27-Nov-2026, Pinku: "2 words a line, every column"): no column is narrower than its longest heading
          // line, so a heading never wraps past its 2-word lines (also over P.fitData and dragged widths)
          if (P.head2) fks.forEach(function (k) {   // Shrink mode (st.fm "s"): headings wrap between WORDS - never narrower than the longest word
            var th = k && t.querySelector('th.c[data-k="' + k + '"] .nm'); if (!th) return;
            var hw = Math.max.apply(null, th.textContent.split(st.fm === "s" ? /\s+/ : "\n").map(function (ln) { return textW(ln, fontOf(th)); }));
            var need = Math.ceil(hw + 14);
            if ((st.widths[k] || 0) < need) st.widths[k] = need;
          });
          if (JSON.stringify(st.widths) !== wb) drawDetail();
        } finally { FITX.on = false; }
      }
      if (D.loading) wrap.appendChild(el("div", { "class": "muted small", style: { padding: "6px 16px" } }, [el("span", { "class": "spin" }), " Loading rows…"]));
      var pages = Math.max(1, Math.ceil(D.total / D.limit)), a = D.total ? (D.page - 1) * D.limit + 1 : 0, b = Math.min(D.total, D.page * D.limit);
      M.clear(foot).appendChild(el("span", { text: M.fmt(a, "int") + "–" + M.fmt(b, "int") + " of " + M.fmt(D.total, "int") + " " + (gbyKeys().length ? gbyKeys().map(function (k) { return LV[k].label.toLowerCase(); }).join(" › ") : P.grain) + " rows · " + cs.length + " columns" }));
      if (D.ms !== null) foot.appendChild(el("span", { text: "· last query " + D.ms + " ms" }));
      if (TDN) foot.appendChild(el("span", { text: "· time down: " + TDN.times.join(" / ") + " (Excel keeps time across)" }));
      foot.appendChild(el("span", { "class": "muted", text: gbyKeys().length ? "· double-click a cell to drill down" : "· double-click a store / product cell to keep only its rows" }));
      var pg = el("span", { "class": "sx-pg" });
      function pbtn(label, p, dis) { var x = el("button", { type: "button", "class": "btn sm", text: label, disabled: dis ? "disabled" : null }); x.addEventListener("click", function () { loadDetail(p); wrap.scrollTop = 0; }); return x; }
      pg.appendChild(pbtn("« First", 1, D.page <= 1)); pg.appendChild(pbtn("‹ Prev", D.page - 1, D.page <= 1));
      var go = el("input", { type: "number", min: "1", max: String(pages), value: String(D.page), style: { width: "64px" }, "aria-label": "Page" });
      go.addEventListener("change", function () { var p = Math.max(1, Math.min(pages, Number(go.value) || 1)); loadDetail(p); });
      pg.appendChild(el("span", {}, ["Page ", go, " of " + M.fmt(pages, "int")]));
      pg.appendChild(pbtn("Next ›", D.page + 1, D.page >= pages)); pg.appendChild(pbtn("Last »", pages, D.page >= pages));
      foot.appendChild(pg);
    }

    // ── CLASSIC DRILL-DOWN (Detail view, radio "Drill-down"): Excel's classic PivotTable layout - one column per level
    // picked in the dropdowns (with the levels above them), each row opened with + to the next level beneath it, the
    // parent row is its own subtotal, Grand total on top. Data: the same /nodes calls as the Tree (one per opened row).
    var DR = { root: null, seq: 0, cache: {}, ms: null, closed: {}, opened: {} };   // closed: rows the viewer closed (P.drillOpenAll)
    function drLevels() { return gbyKeys("drill"); }
    function drFetch(node, offset) {
      var L = drLevels(), body = { path: node.path, level: L[node.depth], filters: F(), sort: st.sort && st.sort.indexOf("_lv_") === 0 ? "label" : sortKey(), desc: st.desc,
        limit: 200, offset: offset || 0, col_filters: cfServer() };
      var key = JSON.stringify(body);
      if (DR.cache[key]) return Promise.resolve(DR.cache[key]);
      return M.post(API + "/nodes", PC(body)).then(function (r) { DR.cache[key] = r; return r; });
    }
    function drExpand(node, offset, quiet) {
      var L = drLevels();
      if (node.depth >= L.length) return Promise.resolve();
      node.loading = true; if (!quiet) drawDrill();
      var my = DR.seq;
      return drFetch(node, offset).then(function (r) {
        if (my !== DR.seq || !ctx.alive()) return;
        if (!offset) { node.kids = []; if (r.total && node === DR.root) node.v = r.total; }
        r.rows.forEach(function (x) { node.kids.push({ path: node.path.concat([{ level: L[node.depth], value: x.value }]), depth: node.depth + 1, level: L[node.depth],
          value: x.value, label: x.label, v: x.values, lead: x.lead || null, open: false, kids: null, more: false, parent: node }); });
        node.more = r.more; node.open = true; node.loading = false; DR.ms = r.ms;
        if (!quiet) drawDrill();
      }, function (e) { node.loading = false; drawDrill(); M.toast(e.message, "bad"); });
    }
    function reloadDrill() {
      DR.seq++; DR.cache = {};
      var openKeys = {};
      (function walk(n) { if (n && n.open && n.kids) { openKeys[nodeKey(n.path)] = 1; n.kids.forEach(walk); } })(DR.root);
      DR.root = { path: [], depth: 0, level: null, v: null, open: false, kids: null, loading: true };
      var my = DR.seq;
      if (!drLevels().length) { drawDrill(); return Promise.resolve(); }
      if (P.drillRollup) return drRollup(my);
      return drExpand(DR.root).then(function () {
        if (DR.root.v) tilesFrom(DR.root.v, P.allName);
        if (P.drillOpenAll) return drOpenAll(my);
        var queue = (DR.root.kids || []).slice(), n = 0;
        function next() {
          if (my !== DR.seq || !queue.length || n >= 40) return drawDrill();
          var k = queue.shift();
          if (openKeys[nodeKey(k.path)]) { n++; return drExpand(k, 0, true).then(function () { queue = (k.kids || []).concat(queue); return next(); }); }
          return next();
        }
        return next();
      });
    }
    // Excel's "Expand entire field": every row of the level above opens (up to 60 calls), or the level closes again
    function drOpenLevel(d) {
      DR.closed = {};
      // every row down to depth d opens - collapsed parents too (fetching what is not loaded yet, up to 60 calls)
      var my = DR.seq, calls = 0, capped = false, queue = (DR.root.kids || []).slice();
      function next() {
        if (my !== DR.seq) return Promise.resolve();
        if (!queue.length) return Promise.resolve();
        var k = queue.shift();
        if (k.depth > d) return next();
        if (k.kids) { k.open = true; queue = k.kids.concat(queue); return next(); }
        if (calls >= 60) { capped = true; return next(); }
        calls++;
        return drExpand(k, 0, true).then(function () { queue = (k.kids || []).concat(queue); return next(); });
      }
      return next().then(function () { if (capped) M.toast("Opened the first 60 rows - open the rest one by one, or narrow with a filter."); drawDrill(); });
    }
    // P.drillRollup (opt-in, T&A 13-Nov-2026): the whole drill-down - Grand total, every level's rows - from ONE call
    // (/rollup: one query per level, side by side on the server) instead of one /nodes call per row; ~3x faster to open.
    // Every row opens except those the viewer closed. Too many rows (server "more") = the row-by-row way.
    // CELL DETAIL (T&A 18-Nov-2026): the report's PO x article lines behind one number, in a pop-up; Download = CSV
    function cellDetail(path, m, where) {
      var head = el("div", { "class": "muted small", text: "Loading the PO lines…" }), box = el("div", { style: { overflow: "auto", maxHeight: "62vh" } });
      var dl = el("button", { type: "button", "class": "btn sm", text: "Download (Excel / CSV)", disabled: true });
      var title = (m.gl ? m.gl.replace(/ · /g, " ") + " · " : "") + m.l + " · " + where;
      M.modal(title, [head, box], [dl], { wide: true });
      M.post(API + "/cell-lines", { filters: F(), path: path, col: realKey ? realKey(m.k) : m.k }).then(function (r) {
        head.textContent = M.fmt(r.pos, "int") + " POs · " + M.fmt(r.lines, "int") + " lines" + (r.more ? " (the first 5,000)" : "") + " · from the T&A GRC-PEND report";
        var t = el("table", { "class": "sx det", style: { width: "auto" } }), hr = el("tr");
        r.cols.forEach(function (c) { hr.appendChild(el("th", { text: c.l, style: { position: "sticky", top: "0", zIndex: "2", background: "var(--surface)", padding: "3px 6px", whiteSpace: "nowrap" } })); });
        t.appendChild(el("thead", {}, [hr]));
        var tb = el("tbody");
        r.rows.forEach(function (row) {
          var tr = el("tr");
          r.cols.forEach(function (c, i) {
            var v = row[i], td = el("td", { style: { padding: "2px 6px", whiteSpace: "nowrap", textAlign: c.f === "n" || c.f === "v" ? "right" : "left" } });
            if (v == null || v === "") td.textContent = "";
            else if (c.f === "u") { var a = el("a", { href: String(v).split(/[\s,;]+/)[0], target: "_blank", rel: "noopener", text: "View" }); td.appendChild(a); }
            else if (c.f === "n" || c.f === "v") td.textContent = M.fmt(v, "int");
            else td.textContent = String(v);
            tr.appendChild(td);
          });
          tb.appendChild(tr);
        });
        t.appendChild(tb); M.clear(box).appendChild(t);
        dl.disabled = false;
        dl.addEventListener("click", function () {
          var q = function (x) { x = x == null ? "" : String(x); return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
          var csv = [r.cols.map(function (c) { return q(c.l); }).join(",")].concat(r.rows.map(function (row) { return row.map(q).join(","); })).join("\r\n");
          var a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" }));
          a.download = "TNA_PO_LINES_" + String(m.k) + ".csv"; document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
        });
      }, function (e) { head.textContent = e.message; });
    }
    function drRollup(my) {
      var L = drLevels();
      drawDrill();
      return M.post(API + "/rollup", PC({ levels: L, filters: F(), col_filters: cfServer() })).then(function (r) {
        if (my !== DR.seq || !ctx.alive()) return;
        if (r.more) return drExpand(DR.root).then(function () { return drOpenAll(my); });
        var root = DR.root, byKey = {};
        root.v = r.total; root.kids = []; root.open = true; root.loading = false; DR.ms = r.ms; byKey[""] = root;
        (r.rows || []).forEach(function (x) {
          var par = byKey[x.keys.slice(0, x.depth - 1).join("\u0001")]; if (!par || !par.kids) return;
          var path = x.keys.map(function (v, i) { return { level: L[i], value: v }; });
          var n = { path: path, depth: x.depth, level: L[x.depth - 1], value: x.keys[x.depth - 1], label: x.label, v: x.values, lead: x.lead || null,
            // P.drillOpenTo (opt-in, T&A GRC 19-Nov-2026): only rows above that depth start open (MAJ-RTNG: ~4,700 rows),
            // the rest open on a click (DR.opened) - like the old report's folded tree
            open: x.depth < L.length && !DR.closed[nodeKey(path)] && (!P.drillOpenTo || x.depth < P.drillOpenTo || !!DR.opened[nodeKey(path)]), kids: x.depth < L.length ? [] : null, more: false, parent: par };
          par.kids.push(n); byKey[x.keys.join("\u0001")] = n;
        });
        // each row's children in the order /nodes gives: by the level's value, or by the sort column (blanks last)
        var sk = st.sort && st.sort.indexOf("_lv_") === 0 ? "label" : sortKey(), ds = !!st.desc;
        if (!sk) { sk = Object.keys(root.v || {}).filter(function (k) { return P.sortRe && P.sortRe.test(k); })[0] || "label"; }
        function cmpV(a, b) { var x = String(a.value), y = String(b.value); return x < y ? -1 : x > y ? 1 : 0; }
        (function srt(n) {
          if (!n.kids) return;
          n.kids.sort(function (a, b) {
            if (sk === "label") return ds ? cmpV(b, a) : cmpV(a, b);
            var x = a.v ? a.v[sk] : null, y = b.v ? b.v[sk] : null;
            if (x == null && y == null) return cmpV(a, b); if (x == null) return 1; if (y == null) return -1;
            return (ds ? y - x : x - y) || cmpV(a, b);
          });
          n.kids.forEach(srt);
        })(root);
        if (root.v) tilesFrom(root.v, P.allName);
        drawDrill();
      }, function (e) { DR.root.loading = false; drawDrill(); M.toast(e.message, "bad"); });
    }
    // P.drillOpenAll (opt-in, T&A 12-Nov-2026): every row of every level opens, a level's rows fetched together
    function drOpenAll(my) {
      var L = drLevels();
      function lvl(nodes) {
        var todo = nodes.filter(function (n) { return n.depth < L.length; });
        if (my !== DR.seq || !todo.length) return Promise.resolve();
        if (todo.length > 60) { M.toast("Opened the top levels - open the rest with + on a row, or narrow with a filter."); return Promise.resolve(); }
        return Promise.all(todo.map(function (n) { if (n.kids) { n.open = true; return null; } return drExpand(n, 0, true); }))
          .then(function () { return lvl([].concat.apply([], todo.map(function (n) { return n.kids || []; }))); });
      }
      return lvl(DR.root.kids || []).then(function () {
        if (my !== DR.seq) return;
        (function walk(n) { (n.kids || []).forEach(function (k) { if (DR.closed[nodeKey(k.path)]) k.open = false; walk(k); }); })(DR.root);   // the rows the viewer closed stay closed
        drawDrill();
      });
    }
    function drCloseLevel(d) { (function walk(n) { (n.kids || []).forEach(function (k) { if (k.depth >= d) { k.open = false; DR.closed[nodeKey(k.path)] = 1; } else walk(k); }); })(DR.root); drawDrill(); }
    function drVisible() {
      var out = [];
      if (!DR.root || !DR.root.v) return out;
      out.push({ node: DR.root, total: true });
      (function walk(n) { (n.kids || []).forEach(function (k) { out.push({ node: k }); if (k.open) walk(k); }); if (n.open && n.more) out.push({ more: n }); })(DR.root);
      return out;
    }
    function drRk(n) { return "C:" + n.path.map(function (p) { return p.level + "=" + p.value; }).join("/"); }
    function drawDrill() {
      if (st.view !== "detail" || st.gmode !== "drill") return;
      var L = drLevels(), cs0 = detailCols().filter(function (m) { return m.f !== "t"; });
      // P.hideZeroMonths (opt-in, T&A 12-Nov-2026): a month whose every value is 0 under the filters (Grand total) is not shown
      if (P.hideZeroMonths && DR.root && DR.root.v) cs0 = cs0.filter(function (m) {
        var mm = String(m.k).match(/^M_(\d{6})__/); if (!mm) return true;
        return Object.keys(DR.root.v).some(function (k) { return k.indexOf("M_" + mm[1] + "__") === 0 && Number(DR.root.v[k]); });
      });
      var OL = outlineOf(cs0), cs = OL.vis, BLK = blockStarts(cs), vis = drVisible();
      // P.leadDims in the drill-down: one-value-per-row columns (DEPT, SUB DEPT) before the levels, values from /nodes
      var LD = P.drill && (!P.leadToggle || st.ldOn) ? (P.leadDims || []).filter(function (c) { return (meta.dims || []).some(function (d) { return d.k === c; }); }) : [];
      var ldw = function (c) { return st.widths["_d_" + c] || 60; };
      if (!L.length) {
        M.clear(wrap).appendChild(el("div", { "class": "muted", style: { padding: "16px" }, text: "Drill-down: pick a level in Store hierarchy and / or Product hierarchy, keep Drill-down ticked and press Submit." }));
        M.clear(foot); return;
      }
      var lw = function (k) { return st.widths["_lv_" + k] || (k === "ST" || k === "ART" || k === "GEN_ART" ? 170 : 130); };
      var lefts = {}, acc = 0, lastFrz = null, llefts = [], ldl = [];
      LD.forEach(function (c) { ldl.push(acc); acc += ldw(c); });
      L.forEach(function (k) { llefts.push(acc); acc += lw(k); });
      cs.forEach(function (m) { if (st.frozen[m.k]) { lefts[m.k] = acc; acc += widthOf(m.k); lastFrz = m.k; } });
      var byDepth = {}, Sd = {}, maxBy = {};
      vis.forEach(function (x) { if (x.node && !x.total) (byDepth[x.node.depth] = byDepth[x.node.depth] || []).push(x.node.v || {}); });
      Object.keys(byDepth).forEach(function (dp) { Sd[dp] = FX.stats(cs, byDepth[dp]); });
      if (st.heat) vis.forEach(function (x) { if (!x.node || x.total) return; cs.forEach(function (m) {
        if (isRatio(m)) return; var v = Math.abs(Number(x.node.v && x.node.v[m.k]) || 0), k = m.k + "@" + x.node.depth; if (v > (maxBy[k] || 0)) maxBy[k] = v; }); });
      var t = el("table", { "class": "sx det drl" + (P.tintRe ? " tnax-tint" : "") }), tb = el("tbody");
      t.appendChild(el("colgroup", {}, LD.map(function (c) { return el("col", { "data-k": "_d_" + c, style: { width: ldw(c) + "px" } }); })
        .concat(L.map(function (k) { return el("col", { "data-k": "_lv_" + k, style: { width: lw(k) + "px" } }); }))
        .concat(cs.map(function (m) { return el("col", { "data-k": m.k, style: { width: widthOf(m.k) + "px" } }); }))));
      t.style.width = cs.reduce(function (s, m) { return s + widthOf(m.k); }, L.reduce(function (s, k) { return s + lw(k); }, LD.reduce(function (s, c) { return s + ldw(c); }, 0))) + "px";
      var heads = L.map(function (k, i) {
        var srt = st.sort === "_lv_" + k, nm = el("span", { "class": "nm", style: { cursor: "pointer" }, text: gbyName(k) + (srt ? (st.desc ? " ▼" : " ▲") : ""), title: "Sort by " + gbyName(k) });
        nm.addEventListener("click", function () { if (st.sort === "_lv_" + k) st.desc = !st.desc; else { st.sort = "_lv_" + k; st.desc = false; } persist(); refresh(); });
        var kids = [nm];
        if (i) {
          var op = el("button", { type: "button", "class": "sx-lvb", text: "+", title: "Expand every " + gbyName(L[i - 1]) + " to show " + gbyName(k) });
          var cl = el("button", { type: "button", "class": "sx-lvb", text: "−", title: "Collapse back to " + gbyName(L[i - 1]) });
          op.addEventListener("click", function (e) { e.stopPropagation(); drOpenLevel(i); });
          cl.addEventListener("click", function (e) { e.stopPropagation(); drCloseLevel(i); });
          kids.push(el("span", { "class": "lvb" }, [op, cl]));
        }
        var rz = el("span", { "class": "sx-rz", title: "Drag to resize" }); kids.push(rz); resizer(rz, "_lv_" + k);
        return el("th", { "class": "frz lvh" + (i === L.length - 1 && !lastFrz ? " last" : ""), "data-k": "_lv_" + k, style: { left: llefts[i] + "px", verticalAlign: "bottom", textAlign: "left" } }, kids);
      });
      heads = LD.map(function (c, i) {
        var rz = el("span", { "class": "sx-rz", title: "Drag to resize" }); resizer(rz, "_d_" + c);
        return el("th", { "class": "frz lvh", "data-k": "_d_" + c, style: { left: ldl[i] + "px", verticalAlign: "bottom", textAlign: "left" } },
          [el("span", { "class": "nm", text: NAMES["_d_" + c] || (P.dimNames || {})[c] || dimShort(c) }), rz]);
      }).concat(heads);
      t.appendChild(buildHead(cs, lefts, lastFrz, heads, null, OL));
      vis.forEach(function (x) {
        if (x.more) {
          var tr0 = el("tr", { "class": "sx-more" }, [el("td", { colspan: String(cs.length + L.length) }, [el("span", { style: { paddingLeft: "8px" }, text: "Show more " + gbyName(L[x.more.depth]).toLowerCase() + (x.more.value ? " of " + x.more.value : "") + "…" })])]);
          tr0.addEventListener("click", function () { drExpand(x.more, x.more.kids.length); });
          tb.appendChild(tr0); return;
        }
        var n = x.node, rk = drRk(n), tr = el("tr", { "class": (x.total ? "tot" : "") + (n.depth && n.depth < L.length ? " lv" + n.depth : "") + (st.sel === n ? " sel" : ""), "data-rk": rk });
        LD.forEach(function (c, i) {
          var lv = !x.total && n.lead ? n.lead[c] : null;
          tr.appendChild(el("td", { "class": "frz dim lvc", style: { left: ldl[i] + "px" }, text: lv == null ? "" : String(lv) }));
        });
        L.forEach(function (k, i) {
          var td = el("td", { "class": "frz dim lvc" + (i === L.length - 1 && !lastFrz ? " last" : ""), style: { left: llefts[i] + "px" } });
          if (x.total && i === 0) td.appendChild(el("div", { "class": "sx-name" }, [el("span", { "class": "t", text: "Grand total" })]));
          else if (P.drillRepeat && !x.total && i < n.depth - 1 && n.path[i]) {
            // P.drillRepeat (opt-in, T&A): the levels above repeat on every row, like Excel's "Repeat item labels"
            td.appendChild(el("div", { "class": "sx-name" }, [el("span", { "class": "t", style: { color: "var(--muted)" }, text: n.path[i].value })]));
          }
          else if (!x.total && i === n.depth - 1) {
            var leaf = n.depth >= L.length;
            var car = el("button", { type: "button", "class": "sx-pm" + (leaf ? " leaf" : ""), text: n.loading ? "…" : n.open ? "−" : "+", "aria-label": (n.open ? "Collapse " : "Expand ") + n.value, "aria-expanded": String(!!n.open) });
            car.addEventListener("click", function (e) { e.stopPropagation(); if (leaf) return; if (n.open) { DR.closed[nodeKey(n.path)] = 1; delete DR.opened[nodeKey(n.path)]; } else { delete DR.closed[nodeKey(n.path)]; DR.opened[nodeKey(n.path)] = 1; }
              if (n.open) { n.open = false; drawDrill(); } else if (n.kids) { n.open = true; drawDrill(); } else drExpand(n); });
            td.title = n.value + (n.label ? " · " + n.label : "");
            td.appendChild(el("div", { "class": "sx-name" }, [car, el("span", { "class": "t", text: n.value }), n.label ? el("span", { "class": "s", text: n.label }) : null]));
          }
          if (i === 0) FX.rowHead(td, rk);
          tr.appendChild(td);
        });
        cs.forEach(function (m) {
          var v = n.v ? n.v[m.k] : null, td = el("td");
          var fx = FX.cell(td, m, v, n.v, Sd[n.depth], !!x.total, rk);
          if (BLK[m.k]) td.classList.add("sx-blk"); if (YDIV[m.k]) td.classList.add("sx-ydiv");
          if (P.tintRe && P.tintRe.test(m.k)) td.classList.add("sx-tint");   // P.tintRe (T&A 18-Nov-2026): Overageing in orange
          if (st.frozen[m.k]) { td.classList.add("frz"); if (m.k === lastFrz) td.classList.add("last"); td.style.left = lefts[m.k] + "px"; }
          if (st.heat && !fx.bg && !x.total && !isRatio(m) && v) { var mx = maxBy[m.k + "@" + n.depth];
            if (mx) td.style.backgroundColor = "color-mix(in srgb, var(--brand-2) " + Math.round(4 + 26 * Math.abs(Number(v)) / mx) + "%, transparent)"; }
          // P.cellDetail (T&A 18-Nov-2026, Vaibhav point 6): double-click a number = the PO lines behind it
          if (P.cellDetail && v != null && Number(v)) { td.title = "Double-click: the PO lines behind this number"; onDouble(td, function (e) { if (e && e.stopPropagation) e.stopPropagation(); cellDetail(x.total ? [] : n.path, m, x.total ? "Grand total" : n.path.map(function (p) { return p.value; }).join(" › ")); }); }
          tr.appendChild(td);
        });
        tr.addEventListener("click", function () { if (FX.mode()) return; st.sel = n; tilesFrom(n.v || {}, x.total ? P.allName : gbyName(n.level) + " " + n.value); drawDrill(); });
        if (!x.total) {
          // P.dblFilter (opt-in, T&A 12-Nov-2026): double-click a row = filter on it (again = take the filter off); + / - opens
          if (P.dblFilter) onDouble(tr, function () {
            var on = (st.filters[n.level] || []).length === 1 && st.filters[n.level][0] === n.value;
            if (on) delete st.filters[n.level]; else st.filters[n.level] = [n.value];
            M.toast(on ? "Filter off: " + gbyName(n.level) + " " + n.value : "Filter: " + gbyName(n.level) + " = " + n.value + " (double-click it again to take it off)");
            st.page = 1; persist(); drawSlicers(); drawChips(); refresh();
          });
          else tr.addEventListener("dblclick", function () { if (n.depth >= L.length) return; if (n.open) { n.open = false; drawDrill(); } else if (n.kids) { n.open = true; drawDrill(); } else drExpand(n); });
          tr.addEventListener("contextmenu", function (e) {
            e.preventDefault();
            M.menu(tr.firstChild, [{ label: "Slice everything by " + gbyName(n.level) + " = " + n.value, icon: "filter", fn: function () { st.filters[n.level] = [n.value]; persist(); drawSlicers(); refresh(); } }]);
          });
        }
        tb.appendChild(tr);
      });
      if (!vis.length) tb.appendChild(el("tr", {}, [el("td", { colspan: String(cs.length + L.length), style: { textAlign: "left", padding: "16px" }, text: DR.root && DR.root.loading ? "Loading…" : "No rows match." })]));
      t.appendChild(tb);
      var keepScroll = wrap.scrollTop, keepX = wrap.scrollLeft;
      M.clear(wrap).appendChild(t); wrap.scrollTop = keepScroll; wrap.scrollLeft = keepX; fixHeadTops(t); FX.afterDraw(); fitHeight();
      // P.autoFit (T&A 18-Nov-2026, Vaibhav point 3): a column nobody has sized is fitted to its data (not saved for everyone)
      if (P.autoFit && !DR.fitting && vis.length > 1) {
        var colKs = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); });
        var unfit = colKs.filter(function (k) { return k && k !== "_gut" && st.widths[k] == null; });
        // 23-Nov-2026 (Vaibhav: "POs still shows 2,8…"): a column too narrow for its numbers (a saved layout's 40 px) is
        // widened to fit too - never narrowed, only for this viewer (first 300 rows looked at)
        var clip = {};
        [].slice.call(t.tBodies[0] ? t.tBodies[0].rows : [], 0, 300).forEach(function (tr) {
          if (tr.cells.length !== colKs.length) return;
          [].forEach.call(tr.cells, function (td, ci) { var k = colKs[ci]; if (k && k.indexOf("_lv_") !== 0 && k.indexOf("_d_") !== 0 && !clip[k] && td.scrollWidth > td.clientWidth) clip[k] = 1; });
        });
        Object.keys(clip).forEach(function (k) { if (unfit.indexOf(k) < 0) unfit.push(k); });
        if (unfit.length) { var w0 = {}; unfit.forEach(function (k) { w0[k] = st.widths[k]; }); DR.fitting = true; unfit.forEach(function (k) { autofit(k, true); if (clip[k] && w0[k] != null && st.widths[k] < w0[k]) st.widths[k] = w0[k]; }); try { drawDrill(); } finally { DR.fitting = false; } return; }
      }
      var shown = vis.filter(function (x) { return x.node && !x.total; }).length;
      M.clear(foot).appendChild(el("span", { text: "Drill-down " + L.map(gbyName).join(" › ") + " · " + M.fmt(shown, "int") + " rows open · " + cs.length + " columns" }));
      if (DR.ms !== null) foot.appendChild(el("span", { text: "· last query " + DR.ms + " ms" }));
      foot.appendChild(el("span", { "class": "muted", text: "· + / − on a row opens it · + / − in a level heading opens or closes that whole level · right-click to slice" }));
    }

    function drawTable() {
      var OL = outlineOf(shownCols()), cs = OL.vis, vis = visible(), BLK = blockStarts(cs);
      rows = vis;
      var maxBy = {};
      if (st.heat) vis.forEach(function (x) { if (!x.node || x.total) return; cs.forEach(function (m) {
        if (isRatio(m)) return; var v = Math.abs(Number(x.node.v && x.node.v[m.k]) || 0), k = m.k + "@" + x.node.depth; if (v > (maxBy[k] || 0)) maxBy[k] = v; }); });
      // the formatting's statistics: per tree level, over the rows on screen (never the total)
      var byDepth = {}, Sd = {};
      vis.forEach(function (x) { if (x.node && !x.total) (byDepth[x.node.depth] = byDepth[x.node.depth] || []).push(x.node.v || {}); });
      Object.keys(byDepth).forEach(function (dpt) { Sd[dpt] = FX.stats(cs, byDepth[dpt]); });
      // frozen columns sit right of the tree column: their sticky left offsets
      var lefts = {}, acc = widthOf("_tree"), lastFrz = null;
      cs.forEach(function (m) { if (st.frozen[m.k]) { lefts[m.k] = acc; acc += widthOf(m.k); lastFrz = m.k; } });
      var t = el("table", { "class": "sx" }), th = el("thead"), tb = el("tbody");
      var cg = el("colgroup", {}, [el("col", { "data-k": "_tree", style: { width: widthOf("_tree") + "px" } })].concat(cs.map(function (m) { return el("col", { "data-k": m.k, style: { width: widthOf(m.k) + "px" } }); })));
      t.appendChild(cg);
      t.style.width = cs.reduce(function (s, m) { return s + widthOf(m.k); }, widthOf("_tree")) + "px";
      var treeRz = el("span", { "class": "sx-rz", title: "Drag to resize · double-click to fit" });
      var treeH = el("th", { "data-k": "_tree", style: { verticalAlign: "bottom" }, title: "Sort by name" }, [el("span", { style: { cursor: "pointer" }, text: st.levels.map(function (k) { return LV[k].label; }).join(" › ") + (st.sort === "label" ? (st.desc ? " ▼" : " ▲") : "") }), treeRz]);
      treeH.firstChild.addEventListener("click", function () { setSort("label"); });
      resizer(treeRz, "_tree");
      th = buildHead(cs, lefts, lastFrz, treeH, null, OL); t.appendChild(th);
      vis.forEach(function (x) {
        if (x.more) {
          var tr0 = el("tr", { "class": "sx-more" }, [el("td", { colspan: String(cs.length + 1) }, [el("span", { style: { paddingLeft: (x.more.depth - st.focus.length) * 18 + 26 + "px" }, text: "Show more " + LV[st.levels[x.more.depth]].label.toLowerCase() + "…" })])]);
          tr0.addEventListener("click", function () { expand(x.more, x.more.kids.length); });
          tb.appendChild(tr0); return;
        }
        var n = x.node, leaf = n.depth >= st.levels.length, ind = (n.depth - st.focus.length) * 18;
        var car = el("button", { type: "button", "class": "sx-car" + (n.open ? " open" : "") + (leaf ? " leaf" : ""), "aria-label": (n.open ? "Collapse " : "Expand ") + (n.value || "total"), "aria-expanded": String(!!n.open) },
          [n.loading ? el("span", { "class": "spin", style: { width: "12px", height: "12px" } }) : M.icon("chev", 13)]);
        car.addEventListener("click", function (e) { e.stopPropagation(); if (leaf) return; if (n.open) { n.open = false; redraw(); } else if (n.kids) { n.open = true; redraw(); } else expand(n); });
        var name = x.total ? el("div", { "class": "sx-name", style: { paddingLeft: ind + "px" } }, [car, el("span", { "class": "t", text: st.focus.length ? "Total · " + st.focus.map(function (p) { return p.value; }).join(" › ") : "Grand total" })])
          : el("div", { "class": "sx-name", style: { paddingLeft: ind + "px" }, title: (n.value || "") + (n.label ? " · " + n.label : "") }, [car, el("span", { "class": "sx-lv", text: LV[n.level].label }),
            el("span", { "class": "t", text: n.value }), n.label ? el("span", { "class": "s", text: n.label }) : null]);
        var rk = treeRk(n), nameTd = el("td", {}, [name]);
        FX.rowHead(nameTd, rk);
        var tr = el("tr", { "class": (x.total ? "tot" : "") + (st.sel === n ? " sel" : ""), "data-rk": rk }, [nameTd]);
        cs.forEach(function (m) {
          var v = n.v ? n.v[m.k] : null, td = el("td");
          var fx = FX.cell(td, m, v, n.v, Sd[n.depth], !!x.total, rk);
          if (BLK[m.k]) td.classList.add("sx-blk"); if (YDIV[m.k]) td.classList.add("sx-ydiv");
          if (st.frozen[m.k]) { td.classList.add("frz"); if (m.k === lastFrz) td.classList.add("last"); td.style.left = lefts[m.k] + "px"; }
          if (st.heat && !fx.bg && !x.total && !isRatio(m) && v) {
            var mx = maxBy[m.k + "@" + n.depth];
            if (mx) td.style.backgroundColor = "color-mix(in srgb, var(--brand-2) " + Math.round(4 + 26 * Math.abs(Number(v)) / mx) + "%, transparent)";
          }
          tr.appendChild(td);
        });
        // format mode: clicks select cells / rows (pages/sx-format.js), not the summary row
        tr.addEventListener("click", function () { if (FX.mode()) return; st.sel = n; tilesFor(n); redraw(); });
        if (!x.total) onDouble(tr, function () { drillInto(n); });
        tr.addEventListener("contextmenu", function (e) {
          if (x.total) return; e.preventDefault();
          M.menu(tr.firstChild, [{ label: "Drill into " + n.value, icon: "chev", fn: function () { drillInto(n); } },
            { label: "Slice everything by " + LV[n.level].label + " = " + n.value, icon: "filter", fn: function () { st.filters[n.level] = [n.value]; persist(); drawSlicers(); refresh(); } },
            { label: "Expand all under it (one level)", icon: "plus", fn: function () { expandLevel(n); } }].concat(P.xref && P.xref.field(n.level) ? [{ label: "Find \u201c" + n.value + "\u201d in all allocation reports", icon: "search", fn: function () { P.xref.open(n.level, String(n.value), pickVals()); } }] : []));
        });
        tb.appendChild(tr);
      });
      t.appendChild(tb);
      var keepScroll = wrap.scrollTop, keepX = wrap.scrollLeft;
      M.clear(wrap).appendChild(t); wrap.scrollTop = keepScroll; wrap.scrollLeft = keepX; fixHeadTops(t); FX.afterDraw(); fitHeight();
      var shown = vis.filter(function (x) { return x.node && !x.total; }).length;
      M.clear(foot).appendChild(el("span", { text: M.fmt(shown, "int") + " rows shown · " + cs.length + " columns" }));
      foot.appendChild(el("span", { text: "· " + P.short + " report (" + meta.source + ") as of " + ready.as_of + ", built " + String(ready.finished_at || "").replace("T", " ").slice(0, 16) + " IST" }));
      if (root && root.ms !== undefined) foot.appendChild(el("span", { text: "· last query " + root.ms + " ms" }));
      if (!st.sel && root && root.v) tilesFor(root);
    }
    // the server orders by the first sale-value column when nothing is picked; show the arrow there
    function curSort() { return st.sort || (COLS.filter(function (c) { return P.sortRe.test(c.k); })[0] || COLS[0] || {}).k; }
    function expandLevel(n) {
      var p = n.open ? Promise.resolve() : expand(n);
      p.then(function () { var targets = (n.kids || []).filter(function (k) { return !k.open && k.depth < st.levels.length; }).slice(0, 60);
        return targets.reduce(function (acc, k) { return acc.then(function () { return expand(k); }); }, Promise.resolve()); });
    }
    function setSort(k) {
      var isDim = String(k).indexOf("_d_") === 0;
      if (curSort() === k) st.desc = !st.desc; else { st.sort = k; st.desc = k !== "label" && !isDim; }
      st.page = 1; persist(); refresh();
    }
    function tilesFor(n) {
      tilesFrom(n.v || {}, n === root ? (st.focus.length ? st.focus.map(function (p) { return p.value; }).join(" › ") : P.allName) : LV[n.level].label + " " + n.value);
    }
    function tilesFrom(v, name) { M.setHeader({ tiles: P.tiles(v, ready, name) }); }

    // 23-Nov-2026: a linked column keeps its source visible in the sheet's heading ("↗ SALE-V")
    // 23-Nov-2026 (coarser links): "⤓ DISP-GAP" for a parent / allocated column - the marker of its own group
    function xlL(m) { return (m.lk ? (m.lmk || srcMk(m.lk)) + " " : "") + m.l; }
    if (exportBtn) exportBtn.addEventListener("click", function () {
      var cs = shownCols(), TOL = outlineOf(cs);
      if (st.view === "detail" && st.gmode === "drill") {
        var DL = drLevels(), dcs = outlineOf(detailCols().filter(function (m) { return m.f !== "t"; })), dout = drVisible().filter(function (x) { return x.node; }).map(function (x) {
          var n = x.node, vals = {};
          dcs.vis.forEach(function (m) { var v = n.v ? n.v[m.k] : null; vals[m.k] = v === null || v === undefined || v === "" ? null : Number(v); });
          return { depth: x.total ? 0 : n.depth, label: x.total ? "Grand total" : gbyName(n.level) + ": " + n.value + (n.label ? " · " + n.label : ""), values: vals, rk: drRk(n) };
        });
        var dcolumns = [{ key: "name", label: DL.map(gbyName).join(" > ") }].concat(dcs.vis.map(function (m) { var g = groupOf(m.k);
          return { key: m.k, label: (g >= 0 ? GRPS[g].name + " · " : "") + xlL(m), fmt: m.f === "p" ? "pct" : m.f === "x" || m.f === "v" ? "dec" : "int", f: m.f, level: OUT[m.k] ? 1 : 0, hidden: false, w: st.widths[m.k] || null }; }));
        var dsub = P.short + " as of " + ready.as_of + " · drill-down " + DL.map(gbyName).join(" › ") +
          (Object.keys(st.filters).length ? " · slicers: " + Object.keys(st.filters).map(function (k) { return LV[k].label + " = " + st.filters[k].join(", "); }).join("; ") : "");
        M.action(exportBtn, "Building…", function () { return M.download("POST", API + "/export", { title: P.title, subtitle: dsub, columns: dcolumns, rows: dout, unit: st.unit, formats: st.fmt }, P.stem + "_DRILL.xlsx"); },
          function (f) { return "Downloaded " + f + " (the rows open on screen)"; }).catch(function () { /* toasted */ });
        return;
      }
      if (st.view === "detail") {
        var dcols = detailCols().filter(function (m) { return m.f !== "t" && !m.blank; }).map(function (m) { return { key: realKey(m.k), label: m.slot && !P.fixedSlots ? m.l + " (" + slotLabel(m.slot) + ")" : xlL(m), fmt: m.f === "p" ? "pct" : m.f === "x" || m.f === "v" ? "dec" : "int" }; });
        // the whole column list as on screen - order, names, headings - for the sheet's two header rows
        var XOL = outlineOf(detailCols());
        var seq = detailCols().map(function (m) { var g = groupOf(m.k), o = { level: OUT[m.k] ? 1 : 0, hidden: !!XOL.hide[m.k], w: st.widths[m.k] || null };
          if (m.blank) return Object.assign({ key: m.k, kind: "b", label: m.l, group: g >= 0 ? GRPS[g].name : "" }, o);
          return Object.assign(m.f === "t" ? { key: m.src, kind: "d", label: m.l, group: g >= 0 ? GRPS[g].name : "" } : { key: realKey(m.k), kind: "m", label: m.slot && !P.fixedSlots ? m.l + " (" + slotLabel(m.slot) + ")" : xlL(m), group: g >= 0 ? GRPS[g].name + headSlot(g) : "", fmt: m.f === "p" ? "pct" : m.f === "x" || m.f === "v" ? "dec" : "int", f: m.f }, o); });
        // P.xlSame (27-Nov-2026, T&A GRC, Pinku: "download Excel opens the same as V2Pulse, with colour"): headings 2 words a
        // line, TOTAL / SUB TOTAL rows (peach; SUB TOTAL follows Excel's filter), the filter row, frozen columns as on
        // screen, dates DD-MM-YYYY, qty in 000
        var xlo = null;
        if (P.xlSame) {
          if (P.head2) seq.forEach(function (c) { if (c.kind !== "b") c.label = head2(c.label); });
          var fzN = 0; detailCols().some(function (m) { if (st.frozen[m.k]) { fzN++; return false; } return true; });
          // 27-Nov-2026 (Pinku: "the same format as the MIS Excel GRC-PEND-REPORT-MACRO -PO WISE"): excel = Calibri 8, rows
          // in pieces / rupees (General), the title row, TOTAL / SUB TOTAL qty /1000 and value /1,00,000 (0.00)
          var TD = {}; ["x_pend_po_qty", "x_po_qty"].forEach(function (k) { TD[k] = 1000; }); ["x_pend_po_val", "x_po_val"].forEach(function (k) { TD[k] = 100000; });
          xlo = { excel: true, title: (P.xlTitle || "T&A-GRC-PENDING-REPORT-") + String((ready && ready.as_of) || "").slice(0, 10), totDiv: TD,
            totals: !!P.totalRows, filterRow: !!P.filterRow, freeze: fzN, blockFill: "#DDEBF7", totFill: "#FCE4D6", dates: true, rowH: !!P.head2,
            noTot: detailCols().filter(function (m) { var re = P.xlNoTotRe || P.noTotRe; return m.f !== "t" && re && re.test(m.k); }).map(function (m) { return realKey(m.k); }),
            dec1: (P.totIds || []).concat(P.avgIds || []) };
        }
        M.action(exportBtn, "Building…", function () { return M.download("POST", API + "/rows-export", { cols: PCN(), calcs: CQ(), filters: F(), col_filters: cfServer(), sort: sortKey(), desc: st.desc, columns: dcols, seq: seq, unit: st.unit, group_by: gbyKeys(), formats: st.fmt, xl: xlo,
          dims: detailCols().filter(function (m) { return m.f === "t"; }).map(function (m) { return { key: m.src, label: m.l }; }) }, P.stem + "_DETAIL.xlsx"); },
          function (f) { return "Downloaded " + f + " (" + M.fmt(D.total, "int") + " rows)"; }).catch(function () { /* toasted */ });
        return;
      }
      var out = rows.filter(function (x) { return x.node; }).map(function (x) {
        var n = x.node, vals = {};
        cs.forEach(function (m) { var v = n.v ? n.v[m.k] : null; vals[m.k] = v === null || v === undefined || v === "" ? null : Number(v); });
        return { depth: x.total ? 0 : n.depth - st.focus.length, label: x.total ? "Total" : LV[n.level].label + ": " + n.value + (n.label ? " · " + n.label : ""), values: vals, rk: treeRk(n) };
      });
      var columns = [{ key: "name", label: st.levels.map(function (k) { return LV[k].label; }).join(" > ") }].concat(cs.map(function (m) {
        var g = groupOf(m.k);
        return { key: m.k, label: (g >= 0 ? GRPS[g].name + " · " : "") + xlL(m), fmt: m.f === "p" ? "pct" : m.f === "x" || m.f === "v" ? "dec" : "int", f: m.f,
          level: OUT[m.k] ? 1 : 0, hidden: !!TOL.hide[m.k], w: st.widths[m.k] || null }; }));
      var sub = P.short + " as of " + ready.as_of + (PICK ? " · " + PICK.label + ": " + pickLabel() : "") + (st.focus.length ? " · " + st.focus.map(function (p) { return LV[p.level].label + " " + p.value; }).join(" › ") : "") +
        (Object.keys(st.filters).length ? " · slicers: " + Object.keys(st.filters).map(function (k) { return LV[k].label + " = " + st.filters[k].join(", "); }).join("; ") : "");
      M.action(exportBtn, "Building…", function () { return M.download("POST", API + "/export", { title: P.title, subtitle: sub, columns: columns, rows: out, unit: st.unit, formats: st.fmt }, P.stem + "_EXPLORER.xlsx"); },
        function (f) { return "Downloaded " + f; }).catch(function () { /* toasted */ });
    });

    drawPath(); drawSlicers(); showView();
    return COLS.length ? refresh() : null;
  }

  // ── PAGES: what differs per explorer (the server side is one engine: pulse/modules/mis_explorer_engine.py) ──
  function asOfTile(ready, s) { return { k: "As of", v: M.fmtDate(ready.as_of), s: s }; }
  var BUILT_DAILY = "It is built automatically every morning once the day-wise sale and stock load has finished.";
  var INV_LOAD = "It is copied automatically from DFS's report every morning (07:30-13:30 IST) once DFS has built the day's vertical inventory.";
  var INV_REBUILD = ["Reload the vertical inventory copies?", "It re-copies DFS's two vertical inventory reports (the Vertical and the ALL-GRID view, both explorers) - about 3 minutes of Snowflake warehouse time. The current copies stay in use until the new ones are ready."];
  // store hierarchy (a chain) + store attributes (independent picks); an explorer shows only the levels its table has
  var SHARED = { storeH: ["COMPANY", "ZONE", "REG", "AREA", "STATE", "RDC", "ST"], storeAttrH: ["ZONE_RETAIL", "ST_TYP", "ST_STAT", "OLD_NEW", "ST_PART"], prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"], wideDims: ["ST_NM", "RDC_NM", "STORE_NAME", "SLOC_DESC"],
    presetLabels: { store: "Store-first: Zone › Region › Store › Division › Sub-division › Maj-cat", product: "Product-first: Division › Sub-division › Maj-cat › Zone › Store" },
    searchPh: "Jump to store, maj-cat, sub-division, region…",
    // 18-Nov-2026 (user: "total and subtotal freeze row - require in MIS workspace layout as well"): every explorer's Detail
    // grid shows TOTAL / SUB TOTAL on top with Freeze rows / Unfreeze rows (engine route /totals)
    totalRows: true };

  register("stmj-explorer", Object.assign({}, SHARED, {
    api: "/api/v1/mis/stmj-explorer", title: "ST-MJ Explorer", short: "ST-MJ", stem: "ST_MJ", stateKey: "sx.state", frozen0: "_d_ST_CD",
    sub: "The ST-MJ report (store x maj-cat) as a drill-down tree. Drag the levels into the order you think in, expand any row, double-click to drill into it. Numbers are DFS's ST-MJ report for the summary's day, rebuilt every morning after the day-wise load.",
    grain: "store x maj-cat", allName: "all stores, all maj-cats", rowLabel: "Store × maj-cat",
    gbyCommon: [["ZONE"], ["REG"], ["ST"], ["MAJ_CAT"], ["DIV"], ["SUB_DIV"], ["ZONE", "MAJ_CAT"], ["REG", "MAJ_CAT"]], sortRe: /^S_\w+__SALE_V$/, notBuilt: BUILT_DAILY,
    rebuildTitle: "Rebuild the table from the ST-MJ report now (MIS admin)",
    rebuildAsk: ["Rebuild the ST-MJ Explorer table?", "It re-runs DFS's ST-MJ report for the newest fully loaded day, all stores - a few minutes of Snowflake warehouse time. The current table stays in use until the new one is ready."],
    tileKeys: ["As of", "Sale MTD", "GM % MTD", "Store stock Q", "Rows"],
    tiles: function (v, ready, name) {
      var gm = Number(v.T_SALE_V) ? Number(v.T_GM_V) / Number(v.T_SALE_V) : null, l4 = Number(v.T_L4W_Q) || 0;
      return [asOfTile(ready, "ST-MJ report, re-dated to the day"),
        { k: "Sale MTD", v: M.compact(v.T_SALE_V), s: M.fmt(v.T_SALE_Q, "int") + " pcs · " + name },
        { k: "GM % MTD", v: gm === null ? "–" : (gm * 100).toFixed(1) + "%", s: "GM " + M.compact(v.T_GM_V) },
        { k: "Store stock Q", v: M.fmt(v.T_STK_Q, "int"), s: "TOTAL_STORE_STOCK" + (l4 > 0 ? " · " + M.fmt(Number(v.T_STK_Q) / (l4 / 28), "int") + " days cover" : "") },
        { k: "Store x maj-cat rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
    }
  }));

  // ── STK PLAN EXPLORER (08-Dec-2026, V65022, user: "the MRST report - a new report on Pulse under Planning > STK PLAN, same
  // format, tabs at the top ST DIV, ST FL DIV, ST FL SUBDIV, ST-SSN, ST_MAJCAT, data according to the selected tab"): the ST-MJ
  // Explorer's table and admin columns (server pulse/modules/mis_stk_plan_explorer.py); each tab is the Detail view grouped by
  // its levels - one row per store x division / floor x division / floor x sub-division / season / maj-cat, ratios recomputed
  // on each row's totals. ?tab=<key>; each tab keeps its own saved state. Filed in V2Pulse Reports > Planning > STK PLAN.
  (function () {
    var TABS = [{ k: "st-div", t: "ST DIV", lv: ["ST", "DIV"], tip: "Store x division" },
      { k: "st-fl-div", t: "ST FL DIV", lv: ["ST", "FL", "DIV"], tip: "Store x floor x division" },
      { k: "st-fl-subdiv", t: "ST FL SUBDIV", lv: ["ST", "FL", "SUB_DIV"], tip: "Store x floor x sub-division" },
      { k: "st-ssn", t: "ST-SSN", lv: ["ST", "SSN"], tip: "Store x season" },
      { k: "st-majcat", t: "ST_MAJCAT", lv: ["ST", "MAJ_CAT"], tip: "Store x maj-cat" }];
    function tk() { var k = String(M.qs("tab") || "").toLowerCase(); return TABS.some(function (t) { return t.k === k; }) ? k : TABS[0].k; }
    function tab() { var k = tk(); return TABS.filter(function (t) { return t.k === k; })[0]; }
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/stk-plan-explorer", short: "CURRENT MRST DISPLAY GAP", frozen0: "_d_ST_CD",
      prodH: ["SEG", "FL", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
      sub: "The MRST (ST-MJ) report rolled up to the tab's grain: ST DIV, ST FL DIV, ST FL SUBDIV, ST-SSN, ST_MAJCAT. Same numbers and columns as the ST-MJ Explorer, rebuilt every morning; floor from DFS's space plan floor set, season from DFS's product master.",
      grain: "store x maj-cat", allName: "all stores, all maj-cats", rowLabel: "Rows",
      groupDefault: true, tabs: function () { return TABS; }, tabKey: tk,
      gbyCommon: TABS.map(function (t) { return t.lv; }), sortRe: /^S_\w+__SALE_V$/, notBuilt: BUILT_DAILY,
      presetLabels: { store: "Store-first: Zone › Region › Store › Floor › Division › Sub-division › Maj-cat", product: "Product-first: Division › Sub-division › Maj-cat › Zone › Store" },
      searchPh: "Jump to store, floor, division, sub-division, season, maj-cat…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "Sale MTD", "GM % MTD", "Store stock Q", "Rows"],
      tiles: function (v, ready, name) {
        var gm = Number(v.T_SALE_V) ? Number(v.T_GM_V) / Number(v.T_SALE_V) : null, l4 = Number(v.T_L4W_Q) || 0;
        return [asOfTile(ready, "ST-MJ report, re-dated to the day"),
          { k: "Sale MTD", v: M.compact(v.T_SALE_V), s: M.fmt(v.T_SALE_Q, "int") + " pcs · " + name },
          { k: "GM % MTD", v: gm === null ? "–" : (gm * 100).toFixed(1) + "%", s: "GM " + M.compact(v.T_GM_V) },
          { k: "Store stock Q", v: M.fmt(v.T_STK_Q, "int"), s: "TOTAL_STORE_STOCK" + (l4 > 0 ? " · " + M.fmt(Number(v.T_STK_Q) / (l4 / 28), "int") + " days cover" : "") },
          { k: "Store x maj-cat rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
      },
      init: function (st, LV) {
        var lv = tab().lv.filter(function (k) { return LV[k]; });
        if (!lv.length) return;
        st.levels = lv.slice(); st.view = "detail"; st.gmode = "group"; st.dgk = lv.slice(); st.dstack = [];
      }
    });
    Object.defineProperty(P, "stateKey", { get: function () { return "stkpl.state." + tk(); } });
    Object.defineProperty(P, "title", { get: function () { return "CURRENT MRST DISPLAY GAP"; } });
    Object.defineProperty(P, "stem", { get: function () { return "CURRENT_MRST_DISPLAY_GAP_" + tab().t.replace(/[^A-Z0-9]+/gi, "_").toUpperCase(); } });
    register("stk-plan-explorer", P);
  })();

  // ST-MJ GAP DASHBOARD (19-Nov-2026, user: "I want it like this" - the standard explorer, not a page of its own): DFS's
  // ST-MJ Gap (sf-stmj-gap) - of each row's budgeted store x maj-cats, how many sit in each problem bucket - on the shared
  // engine over PULSE.STMJ_GAP_ROWS (store x maj-cat x stock day). Columns = the MRST-LINE-ITEM-WISE-DASHBOARD template's
  // blocks (family / block headings, TTL-MJ, bucket counts, bucket %), seeded as the admin layout.
  // Server: pulse/modules/mis_stmj_gap.py (/api/v1/mis/stmj-gap).
  register("stmj-gap", Object.assign({}, SHARED, {
    api: "/api/v1/mis/stmj-gap", title: "ST-MJ Gap Dashboard", short: "ST-MJ Gap", stem: "ST_MJ_GAP", stateKey: "sgx.state", frozen0: "_d_ST_NM",
    noticeFold: true, timePill: "Time hierarchy",
    // a gap count is a snapshot of one stock day: it opens on the newest day (several days would add their counts up)
    // 20-Nov-2026 (user: "only month required - MTD"): the period is a MONTH, and a month is its MTD snapshot - the
    // month's latest built stock day (the current month: the newest day; a past month: its month-end, kept for good).
    // Days are never added up. Opens on the current month every time (a preset link keeps its own).
    periodDefault: function (asOf) { return { p: "MON", from: asOf.slice(0, 8) + "01", to: asOf, rows: 0, last: 1 }; },
    periodAlways: true,
    familyPick: true,   // the Column family dropdown after the Period box
    periodSnap: function (days, meta) {
      var built = {}; ((meta && meta.history) || []).forEach(function (h) { if (h.status === "OK" && h.as_of) built[String(h.as_of).slice(0, 10)] = 1; });
      if (meta && meta.ready && meta.ready.as_of) built[String(meta.ready.as_of).slice(0, 10)] = 1;
      var last = {}; days.forEach(function (d) { if (built[d]) last[d.slice(0, 7)] = d > (last[d.slice(0, 7)] || "") ? d : last[d.slice(0, 7)]; });
      var out = Object.keys(last).sort().map(function (m) { return last[m]; });
      return out.length ? out : days.slice(-1);
    },
    period: { min: "2026-11-01",
      types: [["Month", "MON"]],
      rows: [["Store", ["ST"]], ["Zone", ["ZONE"]], ["Region", ["REG"]], ["Zone × Store", ["ZONE", "ST"]], ["Segment", ["SEG"]], ["Division", ["DIV"]],
             ["Maj-cat", ["MAJ_CAT"]], ["Store × Maj-cat", ["ST", "MAJ_CAT"]], ["Company", []]] },
    noLabelCols: ["DAY", "MON"],
    dimNames: { DAY_LBL: "DATE", WK_LBL: "WEEK", MON_LBL: "MTH", QTR_LBL: "QTR", FY_LBL: "YEAR", ST_NM: "ST NM", ST_CD: "ST CD", ZONE: "ZONE", REG: "REG",
                SEG: "SEG", DIV: "DIV", SUB_DIV: "SUB-DIV", MAJ_CAT: "MAJ-CAT" },
    dimFmt: { DAY_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[3] + "/" + m[2] + "/" + m[1] : v; } },
    timeH: ["FY", "QTR", "MON", "WK", "DAY"], timeAttrH: [],
    storeH: ["COMPANY", "ZONE", "REG", "ST"], storeAttrH: ["ST_STATS", "CLUSTER"], prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"], attrH: [],
    storePill: "Store", prodPill: "Product", wideDims: ["ST_NM"],
    levelExtras: { ST: [["ZONE", "ZONE"], ["REG", "REG"]] },
    grain: "store x maj-cat x day", allName: "all stores, all maj-cats", rowLabel: "Store × maj-cat",
    gbyNames: { FY: "Year", QTR: "Quarter", MON: "Month", WK: "Week", DAY: "Day" },
    gbyCommon: [["ST"], ["ZONE"], ["REG"], ["ZONE", "ST"], ["SEG"], ["DIV"], ["MAJ_CAT"], ["ST", "MAJ_CAT"]],
    sortRe: /^G_STR7__T$/, notBuilt: "The gap data is built once per stock day from DFS's ST-MJ engine (about 2 minutes) - it starts by itself when a new day is loaded.",
    presetLabels: { store: "Store-first: Zone › Region › Store", product: "Product-first: Segment › Division › Sub-division › Maj-cat" },
    searchPh: "Jump to a store, region, zone, maj-cat, division, day…",
    sub: "DFS's ST-MJ Gap: of each row's budgeted store × maj-cats (CM_BGT_DISP_Q of the month > 0), how many sit in each problem bucket - STR, GP-PSF ACH, Sale ACH, H/V - in the MRST-LINE-ITEM-WISE-DASHBOARD layout.",
    rebuildTitle: "Build the newest stock day's gap data again (about 2 minutes)",
    rebuildAsk: ["Rebuild the ST-MJ gap data?", "It re-runs DFS's ST-MJ gap query for the newest stock day - about 2 minutes of Snowflake time. The current data stays in use until it is ready."],
    tileKeys: ["As of", "TTL-MJ", "STR L-7D > 90-D", "GP-PSF ACH L-7D < 70%", "Sale ACH Qty < 70%"],
    tiles: function (v, ready, name) {
      // every gap row is one budgeted store x maj-cat (x day), so TTL-MJ = the rows matching the slicers / filters
      var t = Number(v.N_ROWS) || 0, p = function (x) { return t ? (Number(x) / t * 100).toFixed(0) + "%" : "–"; };
      return [asOfTile(ready, "DFS ST-MJ gap, built for this stock day"),
        { k: "TTL-MJ", v: M.fmt(t, "int"), s: "budgeted store × maj-cats · " + name },
        { k: "STR L-7D > 90-D", v: M.fmt(v.T_STR7_HI, "int"), s: p(v.T_STR7_HI) + " of TTL-MJ" },
        { k: "GP-PSF ACH L-7D < 70%", v: M.fmt(v.T_PSF7_LO, "int"), s: p(v.T_PSF7_LO) + " of TTL-MJ" },
        { k: "Sale ACH Qty < 70%", v: M.fmt(v.T_ACHQ_LO, "int"), s: p(v.T_ACHQ_LO) + " of TTL-MJ" }];
    }
  }));

  // DISPLAY GAP / SALES GAP (23-Nov-2026, user: "like the ST-MJ Gap Dashboard, develop these two reports with proper
  // formatting" - DISPLAY GAP / SALES GAP RAM SIR FORMAT.xlsb, sheet 06-ST-MJ; "refer ST-MJ Explorer"): one row per store x
  // maj-cat of the as-at day, the template's blocks as the admin layout (heading tiers). Server: pulse/modules/mis_mrst_gap.py.
  function gapReport(id, api, title, short, stem, key, sub, tilesFn, sortRe) {
    register(id, Object.assign({}, SHARED, {
      api: api, title: title, short: short, stem: stem, stateKey: key, frozen0: "_d_ST_NM",
      noticeFold: true, timePill: "Time hierarchy",
      periodDefault: function (asOf) { return { p: "MON", from: asOf.slice(0, 8) + "01", to: asOf, rows: 0, last: 1 }; },
      periodAlways: true,
      familyPick: true,
      periodSnap: function (days, meta) {
        var built = {}; ((meta && meta.history) || []).forEach(function (h) { if (h.status === "OK" && h.as_of) built[String(h.as_of).slice(0, 10)] = 1; });
        if (meta && meta.ready && meta.ready.as_of) built[String(meta.ready.as_of).slice(0, 10)] = 1;
        var last = {}; days.forEach(function (d) { if (built[d]) last[d.slice(0, 7)] = d > (last[d.slice(0, 7)] || "") ? d : last[d.slice(0, 7)]; });
        var out = Object.keys(last).sort().map(function (m) { return last[m]; });
        return out.length ? out : days.slice(-1);
      },
      period: { min: "2026-11-01",
        types: [["Month", "MON"]],
        rows: [["Store", ["ST"]], ["Zone", ["ZONE"]], ["Region", ["REG"]], ["Zone × Store", ["ZONE", "ST"]], ["Segment", ["SEG"]], ["Division", ["DIV"]],
               ["Maj-cat", ["MAJ_CAT"]], ["Store × Maj-cat", ["ST", "MAJ_CAT"]], ["Company", []]] },
      noLabelCols: ["DAY", "MON"],
      dimNames: { DAY_LBL: "DATE", ST_NM: "ST NM", ST_CD: "ST CD", RDC_NM: "RDC", STATE: "STATE NM", ST_STATUS: "ST STATUS", SEG: "SEG", DIV: "DIV",
                  REG: "REGIONAL", FLR: "FLR", SUB_DIV: "S-DIV", MAJ_CAT: "MJ", SSN: "SSN", BK_FLD: "BOOK FLD ST_STATUS",
                  HV_L7D_L30D: "GP-H/V STATUS (L-7D-30D)", GP_GAP: "GP-ACH% GAP", SALE_GAP: "SALES GAP", ZONE: "ZONE", RNG_SEG: "RNG SEG", GRID_VAL: "GRID VALUE", GRID_VAL_NM: "GRID VALUE NAME" },
      dimFmt: { DAY_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[3] + "/" + m[2] + "/" + m[1] : v; } },
      timeH: ["FY", "QTR", "MON", "WK", "DAY"], timeAttrH: [],
      storeH: ["COMPANY", "ZONE", "REG", "ST"], storeAttrH: ["STATE", "RDC", "ST_STATUS", "BK_FLD", "FLR"],
      // 02-Dec-2026 (user: "grid not showing under product hierarchy" -> option 2): Sales Gap has a Range segment level after
      // Maj-cat (server: one row per store x maj-cat x range segment); Display Gap has none - the LV filter drops it there
      // + GV (same day, user: fabric MVGR1/2, merge vendor, MRP, fit, pattern, size, new colour code): the Grid dropdown (server
      // pick, one grid at a time, as ALL-GRID) picks the attribute; GV = its values, renamed to it by the generic PICK code
      prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "RNG_SEG", "GV"], attrH: ["SSN", "HV", "GP_GAP", "SALE_GAP"],
      storePill: "Store", prodPill: "Product", wideDims: ["ST_NM"],
      levelExtras: { ST: [["ZONE", "ZONE"], ["REG", "REG"]] },
      grain: id === "sales-gap" ? "store x maj-cat x range segment x grid value x day" : "store x maj-cat x day", allName: "all stores, all maj-cats", rowLabel: "Store × maj-cat",
      gbyNames: { FY: "Year", QTR: "Quarter", MON: "Month", WK: "Week", DAY: "Day" },
      gbyCommon: [["ST"], ["ZONE"], ["REG"], ["ZONE", "ST"], ["SEG"], ["DIV"], ["MAJ_CAT"], ["ST", "MAJ_CAT"]],
      sortRe: sortRe,
      notBuilt: "The rows are built from the ST-MJ Explorer's newest build (a few seconds) - it starts by itself.",
      presetLabels: { store: "Store-first: Zone › Region › Store", product: "Product-first: Segment › Division › Sub-division › Maj-cat" },
      searchPh: "Jump to a store, region, zone, maj-cat, division, day…",
      sub: sub,
      rebuildTitle: "Build the rows again from the ST-MJ Explorer's newest build (a few seconds)",
      rebuildAsk: ["Rebuild the " + title + " rows?", "It re-reads the ST-MJ Explorer's newest build, DFS's gondola plan and DFS's ST-MJ windows - a few seconds."],
      tileKeys: ["As of", "ST-MJ rows"],
      tiles: tilesFn
    }));
  }
  gapReport("display-gap", "/api/v1/mis/display-gap", "Display Gap", "Display Gap", "DISPLAY_GAP", "dgx.state",
    "DISPLAY GAP (RAM SIR FORMAT, 06-ST-MJ): per store × maj-cat - GND (model / current / auto / LYSP) and their gaps, display MBQ vs stock, ST-MJ GP-PSF and its ACH % vs the floor, H/V status, budget and auto sale.",
    function (v, ready, name) { return [asOfTile(ready, "ST-MJ Explorer build of this day"), { k: "ST-MJ rows", v: M.fmt(v.N_ROWS, "int"), s: name }]; }, /^V__CUR_GND$/);
  gapReport("sales-gap", "/api/v1/mis/sales-gap", "Sales Gap", "Sales Gap", "SALES_GAP", "slx.state",
    "SALES GAP (RAM SIR FORMAT, 06-ST-MJ): per store × maj-cat - GP-PSF and ACH %, GP-GAP, month target, MTD vs budget till date (SALE-GAP), LYSP growth, GND gaps, display MBQ, fill rate, short / excess.",
    function (v, ready, name) { return [asOfTile(ready, "ST-MJ Explorer build of this day"), { k: "ST-MJ rows", v: M.fmt(v.N_ROWS, "int"), s: name }]; }, /^V__SALE_MTD$/);

  // DC MAJ-CAT / DC GENERIC (23-Nov-2026, DC-MAJ-CAT / DC-GEN-ART FORMAT AS PER RAM SIR, row-7 headers): the company-wide DC planning
  // view - network GND / display MBQ / budget (Display Gap, summed or split by sale share) vs sale, STR, GP-PSF (ST-ARTICLE) and the DCs'
  // warehouse stock (DH24 / DW01 / DK04 snapshot). No store dimension. Server: pulse/modules/mis_dc_rpt.py. Mirrors gapReport.
  // COUNT -> STORES (24-Nov-2026): the list behind an HH / H / V / VV count of DC Maj-cat (stores) / DC Generic (store x
  // articles), worked out by the server with the build's own rule (pulse/modules/mis_dc_rpt.py /hv-stores); CSV download
  // 24-Nov-2026: count -> stores drill-down (DC Maj-cat / DC Generic). Enterprise panel: context, KPI cards, search + zone
  // filter, sortable compact table with a sticky heading, CSV of the full list. Self-contained styles (hvx-*).
  var HVX_CSS = [
    ".modal.hvx{width:min(1240px,100%);max-height:90vh}.modal.hvx .modal-h{padding:14px 20px;border-bottom:1px solid var(--line)}",
    ".modal.hvx .modal-h h2{font-size:15px;font-weight:650;letter-spacing:.1px}",
    ".modal.hvx .modal-b{padding:14px 20px 10px;gap:12px;max-height:none;overflow:hidden;display:flex;flex-direction:column;min-height:0;flex:1}",
    ".modal.hvx .modal-f{display:flex;align-items:center;gap:8px;padding:10px 20px;border-top:1px solid var(--line)}",
    ".hvx-ctx{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:var(--muted,#5b6675)}",
    ".hvx-crumb{display:inline-flex;align-items:center;gap:4px}.hvx-crumb b{color:var(--text,#1b2430);font-weight:600}.hvx-sep{opacity:.45}",
    ".hvx-band{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:10px;font-size:11px;font-weight:700;letter-spacing:.3px;color:#fff}",
    ".hvx-b-HH{background:#0f6b3a}.hvx-b-H{background:#2f9e5b}.hvx-b-V{background:#c27c0e}.hvx-b-VV{background:#c0392b}",
    ".hvx-b-UNQ{background:#1d4ed8}.hvx-b-L{background:#0f6b3a}.hvx-b-NL{background:#0e7490}.hvx-b-RL{background:#c27c0e}.hvx-b-WRL{background:#7c3aed}.hvx-b-MIX{background:#475569}",
    ".hvx-rule{margin-left:auto;font-size:11.5px}",
    ".hvx-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}",
    ".hvx-kpi{border:1px solid var(--line);border-radius:10px;padding:8px 12px;background:var(--surface-2,#f7f9fb);min-width:0}",
    ".hvx-kpi .k{font-size:10.5px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted,#5b6675);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".hvx-kpi .v{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums;margin-top:2px;white-space:nowrap}",
    ".hvx-kpi .s{font-size:11px;color:var(--muted,#5b6675);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".hvx-ok{color:#0f6b3a}.hvx-bad{color:#c0392b}",
    ".hvx-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
    ".hvx-q{position:relative;flex:0 1 300px}.hvx-q svg{position:absolute;left:9px;top:50%;transform:translateY(-50%);width:14px;height:14px;color:var(--muted,#5b6675)}",
    ".hvx-q input{width:100%;height:30px;padding:0 10px 0 30px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:inherit;font:inherit;font-size:12.5px}",
    ".hvx-seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}",
    ".hvx-seg button{border:0;background:var(--surface);color:inherit;font:inherit;font-size:12px;padding:0 10px;height:28px;cursor:pointer;border-right:1px solid var(--line);white-space:nowrap}",
    ".hvx-seg button:last-child{border-right:0}.hvx-seg button.on{background:var(--brand,#1d4ed8);color:#fff}",
    ".hvx-seg button .n{opacity:.7;margin-left:4px;font-variant-numeric:tabular-nums}",
    ".hvx-shown{margin-left:auto;font-size:12px;color:var(--muted,#5b6675)}",
    ".hvx-wrap{flex:1;min-height:160px;max-height:calc(90vh - 300px);overflow:auto;border:1px solid var(--line);border-radius:10px}",
    "table.hvx-t{border-collapse:separate;border-spacing:0;width:100%;font-size:12px;font-variant-numeric:tabular-nums}",
    "table.hvx-t th{position:sticky;top:0;z-index:2;background:var(--surface-3,#eef2f6);color:var(--text,#1b2430);font-weight:650;font-size:11px;",
    "text-transform:uppercase;letter-spacing:.3px;text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);white-space:nowrap;cursor:pointer;user-select:none}",
    "table.hvx-t th:hover{background:var(--line-2,#e9edf2)}table.hvx-t th .ar{display:inline-block;width:10px;margin-left:3px;opacity:.75}",
    "table.hvx-t td{padding:5px 10px;border-bottom:1px solid var(--line-2,#e9edf2);white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis}",
    "table.hvx-t tbody tr:nth-child(even) td{background:var(--surface-2,#f9fbfc)}table.hvx-t tbody tr:hover td{background:var(--brand-soft,#e8eefc)}",
    "table.hvx-t .r{text-align:right}table.hvx-t td.i{color:var(--muted,#5b6675);width:1%}table.hvx-t td.st{font-weight:600}",
    ".hvx-ach{display:inline-flex;align-items:center;gap:6px;justify-content:flex-end;width:100%}",
    ".hvx-ach i{display:inline-block;height:6px;border-radius:3px;min-width:2px}",
    ".hvx-note{font-size:11.5px;color:var(--muted,#5b6675)}.hvx-empty{padding:28px;text-align:center;color:var(--muted,#5b6675)}",
    ".modal.hvx .modal-f .sp{flex:1}",
    ".modal.hvx.hvx-full{width:min(1680px,97vw);height:94vh;max-height:94vh}.modal.hvx.hvx-full .modal-b{gap:10px}",
    // 07-Dec-2026 (user: "in modal or popup full screen window level not popup level"): the GEN-ART-DESC report popup fills the window
    ".modal-bg.hvx-win-bg{padding:0;align-items:stretch}.modal.hvx.hvx-full.hvx-win{width:100vw;max-width:100vw;height:100vh;max-height:100vh;border-radius:0;border:0}",
    ".hvx-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.hvx-top .hvx-ctx{flex:1;min-width:0}",
    ".hvx-tabs{align-self:flex-start}.hvx-tabs button{height:30px;padding:0 14px;font-weight:600}",
    ".hvx-pane{display:flex;flex-direction:column;gap:10px;flex:1;min-height:0}",
    ".hvx-pane .hvx-wrap{max-height:none}",
    ".hvx-frame{flex:1;width:100%;min-height:300px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}",
    "a.btn.hvx-open{text-decoration:none;display:inline-flex;align-items:center;gap:4px}",
    "@media (max-width:900px){.hvx-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.hvx-rule{margin-left:0}.hvx-q{flex:1 1 100%}.hvx-wrap{max-height:none}}"
  ].join("");
  // 04-Dec-2026 (user: "PIC URL open in modal or popup - the colour combination first, then the rest of the generic's photos
  // as a slideshow; the colour's photo not found -> a blank slide saying not found"): photos are <generic>-<colour>.jpg on
  // articlemaster (old colour code, else new) and <generic>.jpg; a photo exists when the browser can load it
  var PCX_CSS = [
    ".modal.pcx{width:min(1100px,96vw);height:92vh;max-height:92vh}.modal.pcx .modal-b{display:flex;flex-direction:column;gap:10px;flex:1;min-height:0;overflow:hidden;max-height:none}",
    ".modal.pcx .modal-f{display:flex;align-items:center;gap:8px}",
    ".pcx-stage{position:relative;flex:1;min-height:200px;display:flex;align-items:center;justify-content:center;background:var(--surface-2,#f4f6f9);border:1px solid var(--line);border-radius:10px;overflow:hidden}",
    ".pcx-stage img{max-width:100%;max-height:100%;object-fit:contain}",
    ".pcx-nf{display:flex;flex-direction:column;align-items:center;gap:6px;color:var(--muted,#5b6675);font-size:14px;text-align:center;padding:20px}.pcx-nf b{font-size:18px;color:#c0392b}",
    ".pcx-nav{position:absolute;top:50%;transform:translateY(-50%);width:40px;height:56px;border:0;border-radius:8px;background:rgba(0,0,0,.35);color:#fff;font-size:26px;cursor:pointer}",
    ".pcx-nav:hover{background:rgba(0,0,0,.55)}.pcx-nav.l{left:8px}.pcx-nav.r{right:8px}.pcx-nav[disabled]{opacity:.25;cursor:default}",
    ".pcx-cap{display:flex;align-items:center;gap:10px;font-size:13px;flex-wrap:wrap}.pcx-cap .t{font-weight:650}.pcx-cap .n{margin-left:auto;color:var(--muted,#5b6675);font-variant-numeric:tabular-nums}",
    ".pcx-tag{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:10px;font-size:11px;font-weight:700;color:#fff;background:var(--brand,#1d4ed8)}",
    ".pcx-thumbs{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px;flex:0 0 auto}",
    ".pcx-th{flex:0 0 auto;width:84px;height:84px;border:2px solid var(--line);border-radius:8px;background:var(--surface);cursor:pointer;padding:2px;display:flex;align-items:center;justify-content:center;overflow:hidden;font-size:10px;color:var(--muted,#5b6675);text-align:center}",
    ".pcx-th img{max-width:100%;max-height:100%;object-fit:contain}.pcx-th.on{border-color:var(--brand,#1d4ed8)}.pcx-th.nf{border-style:dashed}"
  ].join("");
  function picShow(api, d, url0) {
    if (!document.getElementById("pcx-css")) document.head.appendChild(el("style", { id: "pcx-css", text: PCX_CSS }));
    var BASE = "https://articlemaster.v2retail.net/";
    var mm = String(url0 || "").match(/\/(\d+)-([^\/]+)\.jpg$/i);
    var gen = String((d && d.GEN_ART) || (mm && mm[1]) || "").replace(/\D/g, "");
    var myOld = mm ? decodeURIComponent(mm[2]) : null, myNew = d && d.NEW_COLOR_CODE ? String(d.NEW_COLOR_CODE).trim() : null;
    var used = {};
    function cands(o, n) { var c = []; [o, n].forEach(function (x) { if (x) { var u = BASE + gen + "-" + encodeURIComponent(x) + ".jpg"; if (c.indexOf(u) < 0) c.push(u); } }); return c; }
    // a slide: { title, sub, mine, cands, st: "wait" | "ok" | "none", src } - this row's colour always shows (blank when not found),
    // the generic's other colours only when their photo exists
    var mc = cands(myOld, myNew); if (url0 && mc.indexOf(url0) < 0) mc.unshift(url0);
    var mine = { title: (myOld || myNew || "-") + (myNew && myNew !== myOld ? " / " + myNew : ""), sub: "this row's colour", mine: true, cands: mc, st: "wait" };
    mc.forEach(function (u) { used[u] = 1; });
    var slides = [mine], idx = 0;
    var stage = el("div", { "class": "pcx-stage" }), thumbs = el("div", { "class": "pcx-thumbs" });
    var cap = el("div", { "class": "pcx-cap" });
    var navL = el("button", { type: "button", "class": "pcx-nav l", "aria-label": "Previous photo", text: "‹" });
    var navR = el("button", { type: "button", "class": "pcx-nav r", "aria-label": "Next photo", text: "›" });
    var opn = el("a", { "class": "btn sm", target: "_blank", rel: "noopener", style: "display:none" }, [M.icon("view", 14), el("span", { text: " Open photo" })]);
    var cl = el("button", { type: "button", "class": "btn sm", text: "Close" });
    var note = el("span", { "class": "hvx-note", text: "Finding the generic's other photos…" });
    var dlg = M.modal("Photos · " + gen + (d && d.GEN_ART_DESC ? " · " + d.GEN_ART_DESC : ""), [stage, cap, thumbs], [note, el("span", { style: "flex:1" }), opn, cl], { wide: true });
    dlg.el.classList.add("pcx");
    cl.addEventListener("click", function () { dlg.close(); });
    function shown() { return slides.filter(function (s) { return s.mine || s.st !== "none"; }); }
    function draw() {
      if (!dlg.el.isConnected) return;
      var L = shown(); if (idx >= L.length) idx = L.length - 1; if (idx < 0) idx = 0;
      var s = L[idx];
      M.clear(stage);
      if (s.st === "ok") stage.appendChild(el("img", { src: s.src, alt: s.title }));
      else if (s.st === "none") stage.appendChild(el("div", { "class": "pcx-nf" }, [el("b", { text: "Photo not found" }), el("span", { text: "Generic " + gen + " · colour " + s.title }), el("span", { "class": "tiny", text: "The article master has no photo for this colour combination" })]));
      else stage.appendChild(el("div", { "class": "pcx-nf", html: '<span class="spin"></span> Loading…' }));
      stage.appendChild(navL); stage.appendChild(navR);
      navL.disabled = idx <= 0; navR.disabled = idx >= L.length - 1;
      M.clear(cap);
      if (s.mine) cap.appendChild(el("span", { "class": "pcx-tag", text: "This colour" }));
      cap.appendChild(el("span", { "class": "t", text: s.title })); cap.appendChild(el("span", { "class": "muted", text: s.sub || "" }));
      cap.appendChild(el("span", { "class": "n", text: (idx + 1) + " / " + L.length }));
      if (s.st === "ok") { opn.href = s.src; opn.style.display = ""; } else opn.style.display = "none";
      M.clear(thumbs);
      L.forEach(function (x, i) {
        var t = el("button", { type: "button", "class": "pcx-th" + (i === idx ? " on" : "") + (x.st === "none" ? " nf" : ""), title: x.title + (x.sub ? " · " + x.sub : "") },
          x.st === "ok" ? [el("img", { src: x.src, alt: x.title })] : [document.createTextNode(x.st === "none" ? "Not found · " + x.title : "…")]);
        t.addEventListener("click", function () { idx = i; draw(); });
        thumbs.appendChild(t);
      });
    }
    navL.addEventListener("click", function () { idx--; draw(); });
    navR.addEventListener("click", function () { idx++; draw(); });
    function key(e) {
      if (!dlg.el.isConnected) { document.removeEventListener("keydown", key); return; }
      if (e.key === "ArrowLeft") { idx--; draw(); } else if (e.key === "ArrowRight") { idx++; draw(); }
    }
    document.addEventListener("keydown", key);
    function probe(s) {   // the first candidate address the browser can load
      var i = 0;
      (function next() {
        if (i >= s.cands.length) { s.st = "none"; draw(); return; }
        var u = s.cands[i++], im = new Image();
        im.onload = function () { s.st = "ok"; s.src = u; draw(); };
        im.onerror = next;
        im.src = u;
      })();
    }
    draw(); probe(mine);
    function more(list) {
      (list || []).forEach(function (c) {
        var cs = cands(c.old, c.new).filter(function (u) { return !used[u]; });
        if (!cs.length) return;
        cs.forEach(function (u) { used[u] = 1; });
        var s = { title: (c.old || c.new) + (c.new && c.new !== c.old ? " / " + c.new : ""), sub: c.name || "", cands: cs, st: "wait" };
        slides.push(s); probe(s);
      });
      var gu = BASE + gen + ".jpg";
      if (!used[gu]) { used[gu] = 1; var gs = { title: "Generic photo", sub: gen, cands: [gu], st: "wait" }; slides.push(gs); probe(gs); }
      note.textContent = "This colour first, then the generic's other colours · ← → to move · Esc to close";
      draw();
    }
    M.get(api + "/pic-colours?gen=" + encodeURIComponent(gen)).then(function (r) { if (dlg.el.isConnected) more(r && r.colours); },
      function () { if (dlg.el.isConnected) more([]); });
  }
  function hvStores(id, api, title, m, r) {
    if (!document.getElementById("hvx-css")) document.head.appendChild(el("style", { id: "hvx-css", text: HVX_CSS }));
    var band = { X__ART_HH: "HH", X__ART_H: "H", X__ART_V: "V", X__ART_VV: "VV", X__AT_UNQ: "UNQ", X__AT_L: "L", X__AT_NL: "NL", X__AT_RL: "RL", X__AT_WRL: "WRL", X__AT_MIX: "MIX" }[m.k];
    var isMj = id === "dc-mj";
    var isAt = /^X__AT_/.test(m.k);   // 03-Dec-2026: DC Generic ART TYPE counts (ARS article type of the store x generic x colour)
    var KS = isMj ? ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"] : ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "GEN_ART", "NEW_COLOR_CODE", "MRP", "REG_SEG", "MERGE_VENDOR_NAME"];
    var KL = { SEG: "Seg", DIV: "Div", SUB_DIV: "Sub-div", MAJ_CAT: "Maj-cat", GEN_ART: "Generic", NEW_COLOR_CODE: "Colour", MRP: "MRP", REG_SEG: "Range", MERGE_VENDOR_NAME: "Vendor" };
    var keys = {}, d = (r && r.d) || {};
    KS.forEach(function (k) { if (d[k] !== null && d[k] !== undefined && d[k] !== "") keys[k] = d[k]; });
    var what = Object.keys(keys).map(function (k) { return keys[k]; }).join(" · ") || "all";
    var unit = "stores";   // 24-Nov-2026: both reports count STORES (DC Generic: per generic x colour row)
    var head = keys.GEN_ART || keys.MAJ_CAT || keys.SUB_DIV || keys.DIV || "All";
    var shown = r && r.v ? Number(r.v[m.k]) : NaN;
    var n2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    var n0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
    var RULE = { HH: "≥ 150%", H: "100% – 150%", V: "70% – 100%", VV: "< 70%" }[band];
    var BC = { HH: "#0f6b3a", H: "#2f9e5b", V: "#c27c0e", VV: "#c0392b", UNQ: "#1d4ed8", L: "#0f6b3a", NL: "#0e7490", RL: "#c27c0e", WRL: "#7c3aed", MIX: "#475569" }[band];

    var ctx = el("div", { "class": "hvx-ctx" }, [el("span", { "class": "hvx-band hvx-b-" + band, text: band })]);
    Object.keys(keys).forEach(function (k, i) {
      if (i) ctx.appendChild(el("span", { "class": "hvx-sep", text: "›" }));
      ctx.appendChild(el("span", { "class": "hvx-crumb" }, [el("span", { text: KL[k] || k }), el("b", { text: String(keys[k]) })]));
    });
    var ruleEl = el("span", { "class": "hvx-rule", text: isAt ? "ARS ART_TYPE_FINAL = " + band : "Sales Gap GP-H/V L-30D status = " + band });
    ctx.appendChild(ruleEl);
    var kpis = el("div", { "class": "hvx-kpis" });
    var bar = el("div", { "class": "hvx-bar" });
    var wrap = el("div", { "class": "hvx-wrap" }, [el("div", { "class": "hvx-empty", html: '<span class="spin"></span> Reading the ' + unit + "…" })]);
    var note = el("div", { "class": "hvx-note" });
    var GP = id === "dc-mj" && !isAt
      ? { page: "sales-gap", label: "Sales & Stock Gap", preset: "@RTNR63:MRST MJ SALE & STOCK GAP RAM SIR" }
      // 03-Dec-2026: the Sales Gap preset "MRST MJ GEN CLR SALE & STOCK GAP NIKHIL" no longer exists (deleted by its owner) -
      // DC Generic counts open the store x generic x colour report: ST-ARTICLE preset ST-MJ-GEN-CLR-GAP (with the ALC columns)
      : { page: "st-art-explorer", label: "ST-MJ-GEN-CLR-GAP", preset: "@RTNR63:ST-MJ-GEN-CLR-GAP" };
    var paneG = el("div", { "class": "hvx-pane" }, [el("div", { "class": "hvx-empty", html: '<span class="spin"></span> Finding the stores…' })]);
    var paneL = el("div", { "class": "hvx-pane", style: "display:none" }, [kpis, bar, wrap, note]);
    var tabs = el("div", { "class": "hvx-seg hvx-tabs", role: "tablist" });
    var tabG = el("button", { type: "button", "class": "on", role: "tab", text: GP.label });
    var tabL = el("button", { type: "button", role: "tab", text: "Store list" });
    tabs.appendChild(tabG); tabs.appendChild(tabL);
    function showTab(g) {
      paneG.style.display = g ? "" : "none"; paneL.style.display = g ? "none" : "";
      tabG.className = g ? "on" : ""; tabL.className = g ? "" : "on";
      foot.textContent = g ? "The " + GP.label + " report (preset " + GP.preset.replace(/^@[^:]*:/, "") + ") for these stores - view only" : "Click a column heading to sort · Esc to close";
    }
    tabG.addEventListener("click", function () { showTab(true); });
    tabL.addEventListener("click", function () { showTab(false); });
    var body = [el("div", { "class": "hvx-top" }, [ctx]), tabs, paneG, paneL];
    var dl = el("button", { type: "button", "class": "btn primary sm", disabled: "disabled" }, [M.icon("down", 14), el("span", { text: " Download CSV" })]);
    var cl = el("button", { type: "button", "class": "btn sm", text: "Close" });
    var foot = el("span", { "class": "hvx-note", text: "" });
    var opn = el("a", { "class": "btn sm hvx-open", target: "_blank", rel: "noopener", style: "display:none" }, [M.icon("view", 14), el("span", { text: " Open in new tab" })]);
    var dlg = M.modal(band + " " + unit + " · " + head, body, [foot, el("span", { "class": "sp" }), opn, cl, dl], { wide: true });
    dlg.el.classList.add("hvx"); dlg.el.classList.add("hvx-full");
    showTab(true);
    cl.addEventListener("click", function () { dlg.close(); });

    function kpi(k, v, s, cls) {
      return el("div", { "class": "hvx-kpi" }, [el("div", { "class": "k", text: k }), el("div", { "class": "v" + (cls ? " " + cls : ""), text: v }), el("div", { "class": "s", text: s || "" })]);
    }
    M.api("POST", api + "/hv-stores", { band: band, keys: keys }).then(function (res) {
      var cols = (res.columns || []).filter(function (c) { return !(c.k === "DPSF" || (isMj && c.k === "MAJ_CAT") || (!isMj && (c.k === "GEN_ART" || c.k === "MRP"))
        || (isAt && keys.GEN_ART && (c.k === "GEN" || c.k === "GDESC")) || (isAt && keys.NEW_COLOR_CODE && c.k === "CLR") || (isAt && keys.MAJ_CAT && c.k === "MAJ_CAT")); });
      // store code + name read as one "Store" column
      cols = cols.filter(function (c) { return c.k !== "ST_NM"; }).map(function (c) { return c.k === "ST_CD" ? { k: "ST_CD", l: "Store" } : c; });
      if (res.rule) ruleEl.textContent = res.rule;
      var NUM = { PSF: 2, FPSF: 2, R: 0, R30: 0, GR: 0, GR30: 0, S7: 0, K: 0, N: 0, MBQ: 0, BST: 0, Q: 0, AST: 0, HQ: 0, FR: 2 };
      var LBL = { REG: "Region", ZONE: "Zone", ARTICLE: "Article", CLR: "Colour", SZ: "Size", PSF: isMj ? "L-7D GP-PSF" : "Gen-Clr L-7D GP-PSF", FPSF: "ST-FLR GP-PSF", R: isMj ? "L-7D ACH %" : "Gen-Clr Ach % vs Div",
        GR: "Maj L-7D ACH %", GR30: "Maj L-4WK ACH %",
        R30: "L-4WK ACH %", S7: "L-7D Sale-V", K: "0001 Stk-Q", N: "Sizes" };
      cols.forEach(function (c) { if (LBL[c.k]) c.l = LBL[c.k]; });
      var all = res.rows || [];
      var dpsf = all.length ? all[0].DPSF : null;
      var stores = {}, s7 = 0, stk = 0, zones = {};
      all.forEach(function (x) { stores[x.ST_CD] = 1; s7 += Number(x.S7) || 0; stk += Number(x.K) || 0; var z = x.ZONE || "—"; zones[z] = (zones[z] || 0) + 1; });
      var ok = !isFinite(shown) || shown === res.n;
      var maxR = all.reduce(function (a, x) { return Math.max(a, Number(x.R) || 0); }, 0) || 1;

      M.clear(kpis);
      kpis.appendChild(kpi("Stores", n0.format(res.n) + (res.capped ? "+" : ""), ok ? "✓ matches the count in the report" : "Report shows " + n0.format(shown) + " – report is older than the list", ok ? "hvx-ok" : "hvx-bad"));
      var avg = function (k) { var t = 0, c = 0; all.forEach(function (x) { if (x[k] !== null && x[k] !== undefined) { t += Number(x[k]); c++; } }); return c ? t / c : null; };
      var tot = function (k) { return all.reduce(function (a, x) { return a + (Number(x[k]) || 0); }, 0); };
      if (isAt) {   // ART TYPE: the ARS run's own quantities for these store x generic x colour lines
        kpis.appendChild(kpi("OPT_MBQ", n0.format(tot("MBQ")), "ARS option MBQ"));
        kpis.appendChild(kpi("ALLOC_Q_MACHINE", n0.format(tot("Q")), "allocated in the ARS run"));
        kpis.appendChild(kpi("BEFORE_ST_TTL", n0.format(tot("BST")), "store stock before the run"));
        kpis.appendChild(kpi("AFTER_STK_TTL_Q", n0.format(tot("AST")), "as of " + M.fmtDate(res.as_of, false)));
      } else if (isMj) {
        kpis.appendChild(kpi("Avg L-7D ACH %", avg("R") === null ? "—" : n0.format(avg("R")) + "%", "store GP-PSF vs its floor"));
        kpis.appendChild(kpi("Avg L-4WK ACH %", avg("R30") === null ? "—" : n0.format(avg("R30")) + "%", "status " + band + " (DFS)"));
      } else {
        kpis.appendChild(kpi("Size variants", n0.format(all.reduce(function (a, x) { return a + (Number(x.N) || 0); }, 0)), "store × article lines"));
        kpis.appendChild(kpi("Division GP-PSF", dpsf === null ? "—" : n2.format(dpsf), "company L-7D, " + (keys.DIV || "division")));
      }
      if (!isAt) {
        kpis.appendChild(kpi("L-7D Sale-V", M.compact(s7), "₹ " + n0.format(s7)));
        kpis.appendChild(kpi("0001 Stock-Q", n0.format(stk), "as of " + M.fmtDate(res.as_of, false)));
      }

      var st = isAt ? { q: "", z: "", k: "Q", asc: false } : { q: "", z: "", k: "R", asc: band === "V" || band === "VV" };
      var qin = el("input", { type: "search", placeholder: "Search store, name, zone, region…", "aria-label": "Search" });
      var qbox = el("div", { "class": "hvx-q" }, [M.icon("search"), qin]);
      var seg = el("div", { "class": "hvx-seg", role: "group", "aria-label": "Zone" });
      var cnt = el("span", { "class": "hvx-shown" });
      function segBtns() {
        M.clear(seg);
        [""].concat(Object.keys(zones).sort()).forEach(function (z) {
          var b = el("button", { type: "button", "class": st.z === z ? "on" : "" }, [el("span", { text: z || "All zones" }), el("span", { "class": "n", text: n0.format(z ? zones[z] : all.length) })]);
          b.addEventListener("click", function () { st.z = z; segBtns(); draw(); });
          seg.appendChild(b);
        });
      }
      M.clear(bar); bar.appendChild(qbox); if (Object.keys(zones).length > 1) bar.appendChild(seg); bar.appendChild(cnt);
      var tmr; qin.addEventListener("input", function () { clearTimeout(tmr); tmr = setTimeout(function () { st.q = qin.value.trim().toLowerCase(); draw(); }, 150); });

      function cell(c, x) {
        var v = x[c.k];
        if (c.k === "ST_CD") return el("td", { "class": "st", title: (x.ST_CD || "") + " " + (x.ST_NM || "") }, [el("span", { text: x.ST_CD || "" }), el("span", { style: "font-weight:400;color:var(--muted,#5b6675)", text: "  " + (x.ST_NM || "") })]);
        if (c.k === "R") {
          var w = Math.max(2, Math.round(46 * Math.min(1, (Number(v) || 0) / maxR)));
          return el("td", { "class": "r" }, [el("span", { "class": "hvx-ach" }, [el("i", { style: "width:" + w + "px;background:" + BC }), el("b", { style: "color:" + BC, text: v === null || v === undefined ? "" : n0.format(v) + "%" })])]);
        }
        if (c.k === "R30" || c.k === "GR" || c.k === "GR30") return el("td", { "class": "r", text: v === null || v === undefined ? "—" : n0.format(v) + "%" });
        if (NUM[c.k] !== undefined) return el("td", { "class": "r", text: v === null || v === undefined ? "—" : (NUM[c.k] ? n2 : n0).format(v), style: v === null || v === undefined ? "color:var(--muted,#5b6675)" : null });
        return el("td", { text: v === null || v === undefined ? "" : String(v), title: v === null || v === undefined ? "" : String(v) });
      }
      var LIM = 2000;
      function rowsNow() {
        var q = st.q, out = all.filter(function (x) {
          if (st.z && (x.ZONE || "—") !== st.z) return false;
          if (!q) return true;
          return [x.ST_CD, x.ST_NM, x.ZONE, x.REG, x.CLR, x.GEN, x.GDESC, x.MAJ_CAT].some(function (t) { return t !== null && t !== undefined && String(t).toLowerCase().indexOf(q) >= 0; });
        });
        var k = st.k, dir = st.asc ? 1 : -1, num = NUM[k] !== undefined;
        out.sort(function (a, b) {
          var x = a[k], y = b[k];
          if (x === null || x === undefined) return 1; if (y === null || y === undefined) return -1;
          return (num ? (Number(x) - Number(y)) : String(x).localeCompare(String(y), "en", { numeric: true })) * dir;
        });
        return out;
      }
      function draw() {
        var rows = rowsNow();
        var trh = el("tr", {}, [el("th", { "class": "r", text: "#", style: "cursor:default" })].concat(cols.map(function (c) {
          var th = el("th", { "class": NUM[c.k] !== undefined ? "r" : "" }, [el("span", { text: c.l }), el("span", { "class": "ar", text: st.k === c.k ? (st.asc ? "▲" : "▼") : "" })]);
          th.addEventListener("click", function () { if (st.k === c.k) st.asc = !st.asc; else { st.k = c.k; st.asc = NUM[c.k] === undefined; } draw(); });
          return th;
        })));
        var tb = el("tbody");
        rows.slice(0, LIM).forEach(function (x, i) { tb.appendChild(el("tr", {}, [el("td", { "class": "r i", text: String(i + 1) })].concat(cols.map(function (c) { return cell(c, x); })))); });
        M.clear(wrap);
        if (!rows.length) wrap.appendChild(el("div", { "class": "hvx-empty", text: all.length ? "No " + unit + " match this search." : "No " + unit + " in this band." }));
        else wrap.appendChild(el("table", { "class": "hvx-t" }, [el("thead", {}, trh), tb]));
        cnt.textContent = (rows.length === all.length ? n0.format(all.length) : n0.format(rows.length) + " of " + n0.format(all.length)) + " " + unit;
        note.textContent = rows.length > LIM ? "Showing the first " + n0.format(LIM) + " rows here — Download CSV has all " + n0.format(rows.length) + "." : "";
      }
      segBtns(); draw();
      // the gap report for exactly these stores (and this maj-cat), in the preset's layout - handed over by a token
      var codes = []; all.forEach(function (x) { if (x.ST_CD && codes.indexOf(x.ST_CD) < 0) codes.push(x.ST_CD); });
      if (!codes.length) M.clear(paneG).appendChild(el("div", { "class": "hvx-empty", text: "No stores in this band." }));
      else {
        var tok = Date.now().toString(36) + Math.random().toString(36).slice(2, 8), hf = { ST: codes };
        if (keys.MAJ_CAT) hf.MAJ_CAT = [String(keys.MAJ_CAT).trim()];
        if (isAt) hf.ALC_ART_TYPE = [band];   // 03-Dec-2026: only the lines of this ARS article type (ST-ARTICLE level "ALC art type")
        if (GP.page === "st-art-explorer") {   // ST-ARTICLE levels: the generic and its colour code
          if (keys.GEN_ART) hf.GEN_ART = [String(keys.GEN_ART)];
          if (keys.NEW_COLOR_CODE) hf.CLR_CODE = [String(keys.NEW_COLOR_CODE)];
          if (keys.REG_SEG && !isAt) hf.REG_SEG = [String(keys.REG_SEG)];   // an ART TYPE count covers every range segment of the generic x colour
        }
        try {
          for (var i = localStorage.length - 1; i >= 0; i--) {   // tokens older than a day go
            var lk = localStorage.key(i);
            if (lk && lk.indexOf("sx.hv.") === 0) { var o = null; try { o = JSON.parse(localStorage.getItem(lk)); } catch (e2) { o = null; } if (!o || !o.t || Date.now() - o.t > 864e5) localStorage.removeItem(lk); }
          }
          localStorage.setItem("sx.hv." + tok, JSON.stringify({ t: Date.now(), filters: hf }));
        } catch (e3) { /* private window: the report opens with the preset alone */ }
        var q2 = "ro=1&hvt=" + tok + "&preset=" + encodeURIComponent(GP.preset);
        M.clear(paneG).appendChild(el("iframe", { "class": "hvx-frame", src: "/mis/" + GP.page + "?embed=1&" + q2, title: GP.label }));
        opn.href = "/mis/" + GP.page + "?" + q2; opn.style.display = "";
      }
      if (all.length) {
        dl.removeAttribute("disabled");
        dl.addEventListener("click", function () {
          var rows = rowsNow(), ccols = [{ k: "ST_CD", l: "ST CD" }, { k: "ST_NM", l: "ST NM" }].concat((res.columns || []).filter(function (c) { return c.k !== "ST_CD" && c.k !== "ST_NM"; }));
          var q = function (v) { v = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
          var csv = [ccols.map(function (c) { return q(c.l); }).join(",")].concat(rows.map(function (x) { return ccols.map(function (c) { return q(x[c.k]); }).join(","); })).join("\r\n");
          var a = el("a", { href: URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" })), download: (isMj ? "DC_MJ_" : isAt ? "DC_GEN_ARTTYPE_" : "DC_GEN_") + band + "_" + what.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 60) + "_" + res.as_of + ".csv" });
          document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
        });
      }
      qin.focus({ preventScroll: true });
    }, function (e) { M.clear(wrap).appendChild(el("div", { "class": "notice bad", text: e.message })); M.clear(paneG).appendChild(el("div", { "class": "notice bad", text: e.message })); });
  }
  function dcReport(id, api, title, stem, key, sub, prodH, attrH, rows, gby, frozen0, wide, sortRe) {
    register(id, Object.assign({}, SHARED, {
      api: api, title: title, short: title, stem: stem, stateKey: key, frozen0: frozen0,
      noticeFold: true, timePill: "Time hierarchy",
      periodDefault: function (asOf) { return { p: "MON", from: asOf.slice(0, 8) + "01", to: asOf, rows: 0, last: 1 }; },
      periodAlways: true,
      familyPick: true,
      periodSnap: function (days, meta) {
        var built = {}; ((meta && meta.history) || []).forEach(function (h) { if (h.status === "OK" && h.as_of) built[String(h.as_of).slice(0, 10)] = 1; });
        if (meta && meta.ready && meta.ready.as_of) built[String(meta.ready.as_of).slice(0, 10)] = 1;
        var last = {}; days.forEach(function (d) { if (built[d]) last[d.slice(0, 7)] = d > (last[d.slice(0, 7)] || "") ? d : last[d.slice(0, 7)]; });
        var out = Object.keys(last).sort().map(function (m) { return last[m]; });
        return out.length ? out : days.slice(-1);
      },
      period: { min: "2026-11-01", types: [["Month", "MON"]], rows: rows },
      noLabelCols: ["DAY", "MON"],
      dimNames: { DAY_LBL: "DATE", SEG: "SEG", DIV: "DIV", SUB_DIV: "SUB-DIV", MAJ_CAT: "MAJ", SSN: "SSN", HV_STATUS: "H-V-STATUS",
                  GEN_ART: "GEN-ART", GEN_ART_DESC: "GEN-ART-DESC", NEW_COLOR_CODE: "NEW-COLOR-CODE", MRP: "MRP", REG_SEG: "RNG-SEG",
                  MERGE_VENDOR_NAME: "MERGE-VEND-NAME", ALC_ART_TYPE: "ART_TYPE_FINAL" },   // 03-Dec-2026: ARS article types of the generic x colour
      dimFmt: { DAY_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[3] + "/" + m[2] + "/" + m[1] : v; } },
      timeH: ["FY", "QTR", "MON", "WK", "DAY"], timeAttrH: [],
      storeH: ["COMPANY"], storeAttrH: [], prodH: prodH, attrH: attrH,
      storePill: "Company", prodPill: "Product", wideDims: wide,
      grain: id === "dc-mj" ? "maj-cat x day (all stores)" : "generic x colour x MRP x range segment x vendor x day (all stores)",
      allName: "the company", rowLabel: id === "dc-mj" ? "Maj-cat" : "Generic × colour",
      gbyNames: { FY: "Year", QTR: "Quarter", MON: "Month", WK: "Week", DAY: "Day" },
      gbyCommon: gby,
      sortRe: sortRe,
      notBuilt: "The rows are built (a few minutes) once the Display Gap and ST-ARTICLE builds show the same new day - it starts by itself.",
      presetLabels: { store: "Division › Maj-cat" + (id === "dc-gen" ? " › Generic" : ""), product: "Segment › Division › Sub-division › Maj-cat" + (id === "dc-gen" ? " › Generic" : "") },
      searchPh: id === "dc-mj" ? "Jump to a maj-cat, division, segment, day…" : "Jump to a generic article, maj-cat, vendor, colour, MRP…",
      sub: sub,
      rebuildTitle: "Build the rows again from the newest Display Gap, ST-ARTICLE and DC stock (a few minutes)",
      rebuildAsk: ["Rebuild the " + title + " rows?", "It re-reads the Display Gap rows, the ST-ARTICLE table (+ Day Trend) and the DCs' stock snapshot of the as-at day - a few minutes of warehouse time; both DC reports are rebuilt."],
      linkCols: id === "dc-gen" ? { PIC_URL: "P" } : null,
      picOpen: id === "dc-gen" ? function (d, u) { picShow(api, d, u); } : null,   // 04-Dec-2026: PIC-URL slideshow popup   // 24-Nov-2026: the article photo (articlemaster) - link text "P" (user), full address on hover
      // 04-Dec-2026 (user: "hyperlink on generic art desc, in background pick gen-article number and open report [ST-ARTICLE
      // ST-MJ-GEN-CLR-GAP-FINAL] and show only those generic article"): GEN-ART-DESC opens ST-ARTICLE on that GEN_ART, new tab,
      // in its own screen state (?hvt= token, as the count popups) so the viewer's normal ST-ARTICLE screen is untouched
      jump: id !== "dc-gen" ? null : {
        of: function (src, d) { return src === "GEN_ART_DESC" && d && d.GEN_ART != null && d.GEN_ART !== "" && d.GEN_ART !== "(no article)" ? { gen: String(d.GEN_ART), desc: d.GEN_ART_DESC } : null; },
        label: function (j) { return "ST-ARTICLE (ST-MJ-GEN-CLR-GAP-FINAL) for generic article " + j.gen; },
        go: function (j) {
          var tok = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          try { localStorage.setItem("sx.hv." + tok, JSON.stringify({ t: Date.now(), filters: { GEN_ART: [j.gen] } })); } catch (e) { /* private window */ }
          // 04-Dec-2026 (user: "open as modal or popup"): in the count popups' full-size modal, the report in a frame
          if (!document.getElementById("hvx-css")) document.head.appendChild(el("style", { id: "hvx-css", text: HVX_CSS }));
          var q = "hvt=" + tok + "&preset=" + encodeURIComponent("@RTNR63:ST-MJ-GEN-CLR-GAP-FINAL");
          var cl = el("button", { type: "button", "class": "btn sm", text: "Close" });
          var opn = el("a", { "class": "btn sm hvx-open", href: "/mis/st-art-explorer?" + q, target: "_blank", rel: "noopener" }, [M.icon("view", 14), el("span", { text: " Open in new tab" })]);
          var body = [el("div", { "class": "hvx-pane" }, [el("iframe", { "class": "hvx-frame", src: "/mis/st-art-explorer?embed=1&" + q, title: "ST-ARTICLE" })])];
          var dlg = M.modal("ST-ARTICLE · ST-MJ-GEN-CLR-GAP-FINAL · " + j.gen + (j.desc ? " · " + j.desc : ""), body,
            [el("span", { "class": "hvx-note", text: "Only generic article " + j.gen + " · Esc to close" }), el("span", { "class": "sp" }), opn, cl], { wide: true });
          dlg.el.classList.add("hvx"); dlg.el.classList.add("hvx-full"); dlg.el.classList.add("hvx-win");
          if (dlg.el.parentNode) dlg.el.parentNode.classList.add("hvx-win-bg");   // 07-Dec-2026: full window, no margin
          cl.addEventListener("click", function () { dlg.close(); });
        } },
      cellLink: { band: { X__ART_HH: "HH", X__ART_H: "H", X__ART_V: "V", X__ART_VV: "VV", X__AT_UNQ: "UNQ", X__AT_L: "L", X__AT_NL: "NL", X__AT_RL: "RL", X__AT_WRL: "WRL", X__AT_MIX: "MIX" }, what: "stores",
        open: function (m, r) { hvStores(id, api, title, m, r); } },
      tileKeys: ["As of", "Current GND", "DC stock Q", "Sale MTD"],
      tiles: function (v, ready, name) {
        return [asOfTile(ready, "Display Gap + ST-ARTICLE of this day" + (ready && ready.dc_snapshot ? " · DC stock " + String(ready.dc_snapshot).slice(-8) : "")),
          { k: "Current GND", v: M.fmt(v.T_CUR, "int"), s: "DISP MBQ " + M.compact(v.T_DISP) + " · " + name },
          { k: "DC stock Q", v: M.compact(v.T_DC_Q), s: "DH24 + DW01 + DK04" },
          { k: "Sale MTD", v: M.compact(v.T_MTD), s: name }];
      }
    }));
  }
  dcReport("dc-mj", "/api/v1/mis/dc-mj", "DC Maj-cat", "DC_MAJ_CAT", "dcmj.state",
    "DC MAJ-CAT (RAM SIR FORMAT, DC-MJ): per maj-cat, all stores - GND and its gaps, STR, model / display MBQ vs 0001 stock, the DCs' stock (DH24 / DW01 / DK04, MSA V02, company stock), GP-PSF vs its division, stores by H/V status, target, auto sale and sale.",
    ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"], ["SSN"],
    [["Maj-cat", ["MAJ_CAT"]], ["Division", ["DIV"]], ["Segment", ["SEG"]], ["Division × Maj-cat", ["DIV", "MAJ_CAT"]], ["Company", []]],
    [["MAJ_CAT"], ["DIV"], ["SEG"], ["SUB_DIV"], ["DIV", "MAJ_CAT"]], "_d_MAJ_CAT", [], /^V__CUR_GND$/);
  dcReport("dc-gen", "/api/v1/mis/dc-gen", "DC Generic", "DC_GENERIC", "dcgx.state",
    "DC GENERIC (RAM SIR FORMAT, DC-GEN-ART): per generic article × colour × MRP × range segment × vendor, all stores - the maj-cat's GND / MBQ / budget split by sale share, STR, 0001 and DC stock, GP-PSF vs its division and its H/V band, sale. \"(no article)\" = store × maj-cats with GND but no article rows.",
    ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "GEN_ART"], ["COLOR", "MRP", "REG_SEG", "VENDOR", "HV", "SSN"],
    [["Generic", ["GEN_ART"]], ["Maj-cat", ["MAJ_CAT"]], ["Maj-cat × Generic", ["MAJ_CAT", "GEN_ART"]], ["Division", ["DIV"]], ["Vendor", ["VENDOR"]], ["Company", []]],
    [["GEN_ART"], ["MAJ_CAT"], ["MAJ_CAT", "GEN_ART"], ["DIV"], ["VENDOR"], ["MAJ_CAT", "VENDOR"], ["HV"], ["MRP"]], "_d_GEN_ART",
    ["GEN_ART_DESC", "MERGE_VENDOR_NAME"], /^V__SALE_MTD$/);

  // ST-ARTICLE: DFS's ST-ARTICLE report (store x article) - the ST-MJ page one level down, article attributes as levels
  // (pulse/modules/mis_st_art_explorer.py). Plan / Disp vs Sale columns stay in the ST-MJ Explorer.
  register("st-art-explorer", Object.assign({}, SHARED, {
    api: "/api/v1/mis/st-art-explorer", title: "ST-ARTICLE Explorer", short: "ST-ARTICLE", stem: "ST_ARTICLE", stateKey: "sax.state", frozen0: "_d_ST_CD",
    sub: "DFS's Store-wise Variant Article report (store x article, size / colour level) as a drill-down tree: sale windows, this year vs last year, stock in every location, receipts and pending POs, ageing - drag the levels (store, maj-cat, generic article, vendor, MRP, fabric, colour, size…) into the order you think in. Rebuilt every morning after the day-wise load.",
    grain: "store x article", allName: "all stores, all articles", rowLabel: "Store × variant article",
    gbyNames: { ART: "Variant article" },
    gbyCommon: [["ST"], ["MAJ_CAT"], ["ST", "MAJ_CAT"], ["GEN_ART"], ["ST", "GEN_ART"], ["ART"], ["ZONE", "ART"], ["GEN_ART", "ART"], ["VENDOR"], ["ST", "VENDOR"], ["MAJ_CAT", "VENDOR"], ["MRP"], ["SIZE"]], sortRe: /^S_\w+__SALE_V$/, notBuilt: BUILT_DAILY,
    prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "MC", "GEN_ART", "ART"], wideDims: ["ST_NM", "RDC_NM", "GEN_ART_DESC", "MERGE_VENDOR_NAME", "MC_DESC"],
    attrH: ["VENDOR", "VND", "VND_DESIGN", "MRP", "ART_DESC", "ART_STATUS", "ART_TYPE", "ALC_ART_TYPE", "NATURE", "SUB_CAT", "MACRO_MVGR", "MAIN_MVGR", "FAB1", "FAB2", "M_FAB", "M_FAB2",   // ALC_ART_TYPE: 03-Dec-2026 (user) ART_TYPE (ALC) in the Product hierarchy pill
            "SAP_CLR", "COLOR", "CLR_CODE_SAP", "CLR_CODE", "SAP_SIZE", "SIZE", "SIZE_DIM", "FIT", "PATTERN", "WEAVE1", "WEAVE2", "WEAVE3", "M_WEAVE_01", "M_WEAVE_02", "M_BODY_STYLE", "AGE_GRP", "BUY_TYPE", "REG_SEG", "SSN"],
    attrMore: /^(M_|PAK_SZ$|REF_ART$|CLR_MAP_DT$|SZ_MAP_DT$|PM_GA_DESC$|ART_CR_DT$|ART_COST$|F_GRC_DT$|L_GRC_DT$|VND_CITY$|MVND_CITY$|SUB_CAT_CODE$)/,
    trendTo: { page: "/mis/day-trend-explorer", key: "dtx.handoff",
      types: [["Day", "DAY"], ["Week", "WK"], ["Month", "MON"], ["Qtr", "QTR"], ["Year", "FY"], ["Festival", "FEST_YR"], ["Season", "SSN_YR"]] },
    presetLabels: { store: "Store-first: Zone › Store › Maj-cat › Generic article › Article", product: "Product-first: Division › Maj-cat › Generic article › Article › Zone › Store" },
    searchPh: "Jump to store, article, generic article, vendor, maj-cat…",
    rebuildTitle: "Rebuild the table from the ST-ARTICLE report now (MIS admin)",
    rebuildAsk: ["Rebuild the ST-ARTICLE Explorer table?", "It re-runs DFS's ST-ARTICLE report for the newest fully loaded day, all stores and articles - several minutes of Snowflake warehouse time. The current table stays in use until the new one is ready."],
    tileKeys: ["As of", "Sale MTD", "GM % MTD", "Store stock Q", "Rows"],
    tiles: function (v, ready, name) {
      var gm = Number(v.T_SALE_V) ? Number(v.T_GM_V) / Number(v.T_SALE_V) : null, l4 = Number(v.T_L4W_Q) || 0;
      return [asOfTile(ready, "ST-ARTICLE report, re-dated to the day"),
        { k: "Sale MTD", v: M.compact(v.T_SALE_V), s: M.fmt(v.T_SALE_Q, "int") + " pcs · " + name },
        { k: "GM % MTD", v: gm === null ? "–" : (gm * 100).toFixed(1) + "%", s: "GM " + M.compact(v.T_GM_V) },
        { k: "Store stock Q", v: M.fmt(v.T_STK_Q, "int"), s: "TOTAL_STORE_STOCK" + (l4 > 0 ? " · " + M.fmt(Number(v.T_STK_Q) / (l4 / 28), "int") + " days cover" : "") },
        { k: "Store x article rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
    }
  }));

  // DAY WISE TREND (10-Nov-2026): DFS's Day Wise Sale & Stock Trend, vertical - the periods are rows
  // (pulse/modules/mis_day_trend_explorer.py): store x variant article x day, Time hierarchy Year › Qtr › Month › Week › Day,
  // festival / season from the admin's calendar; stock = the as-of day's position
  register("day-trend-explorer", Object.assign({}, SHARED, {
    // 18-Nov-2026 (user: "store area from the MIS store master"): rows grouped by Store also show its area (read live
    // from the store master by the server; one value per store, never added up)
    levelExtras: { ST: [["ST_AREA", "Store area (sq ft)"], ["ACT_ST_AREA", "Actual store area (sq ft)"]] },
    api: "/api/v1/mis/day-trend-explorer", title: "Day Wise Trend Explorer", short: "Day Wise Trend", stem: "DAY_TREND", stateKey: "dtx.state", frozen0: "_d_ST_CD",
    sub: "DFS's day-wise sale (and the as-of day's stock) by store x variant article x day, with TIME as rows: Year › Quarter › Month › Week › Day, and Festival / Season from the admin's calendar. Drag the levels into any order - Month › Maj-cat, Festival × year › Store… Rebuilt every morning after the day-wise load.",
    grain: "store x article x day", allName: "all stores, all articles, every day", rowLabel: "Store × article × day",
    calendar: true, timePill: "Time hierarchy",
    period: { min: "2025-04-01",
      types: [["Day", "DAY"], ["Week", "WK"], ["Month", "MON"], ["Qtr", "QTR"], ["Year", "FY"], ["Festival", "FEST_YR"], ["Season", "SSN_YR"]],
      rows: [["Store × Maj-cat", ["ST", "MAJ_CAT"]], ["Store", ["ST"]], ["Maj-cat", ["MAJ_CAT"]], ["Zone × Maj-cat", ["ZONE", "MAJ_CAT"]],
             ["Store × Generic article", ["ST", "GEN_ART"]], ["Store × Variant article", ["ST", "ART"]], ["Company", []]] },
    noLabelCols: ["DAY", "MON"],
    dimNames: { DAY_LBL: "TIME HIERARCHY (DAY)", WK_LBL: "TIME HIERARCHY (WEEK)", MON_LBL: "TIME HIERARCHY (MONTH)", QTR_LBL: "TIME HIERARCHY (QTR)",
                FY_LBL: "TIME HIERARCHY (YEAR)", FEST_YR: "TIME HIERARCHY (FESTIVAL)", SEASON_YR: "TIME HIERARCHY (SEASON)", WK_NM: "WEEK DATES" },
    dimFmt: {
      DAY_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[3] + "/" + m[2] + "/" + m[1] : v; },
      MON_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})$/), N = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]; return m ? N[Number(m[2]) - 1] + "-" + m[1].slice(2) : v; } },
    timeH: ["FY", "QTR", "MON", "WK", "DAY"], timeAttrH: ["FEST", "FEST_YR", "SSN_W", "SSN_YR"],
    prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "MC", "GEN_ART", "ART"], wideDims: ["ST_NM", "RDC_NM", "GEN_ART_DESC", "MERGE_VENDOR_NAME", "MC_DESC"],
    attrH: ["VENDOR", "MRP", "ART_STATUS", "ART_TYPE", "NATURE", "SUB_CAT", "MACRO_MVGR", "MAIN_MVGR", "FAB1", "FAB2", "COLOR", "SIZE", "FIT", "PATTERN",
            "WEAVE1", "WEAVE2", "WEAVE3", "AGE_GRP", "BUY_TYPE", "REG_SEG", "SSN"],
    gbyNames: { ART: "Variant article", FY: "Year", QTR: "Quarter", MON: "Month", WK: "Week", DAY: "Day", FEST: "Festival", FEST_YR: "Festival × year", SSN_W: "Season", SSN_YR: "Season × year" },
    // the time comes from the Period box: a preset is the ROWS (x the picked period)
    gbyCommon: [["ST", "MAJ_CAT"], ["ST"], ["MAJ_CAT"], ["ZONE"], ["ZONE", "MAJ_CAT"], ["DIV"], ["SUB_DIV"], ["ST", "SUB_DIV"], ["GEN_ART"], ["ST", "GEN_ART"],
                ["MAJ_CAT", "GEN_ART"], ["ART"], ["ST", "ART"], ["VENDOR"], ["MAJ_CAT", "VENDOR"], ["COLOR"], ["SIZE"], ["MRP"]],
    sortRe: /^SALE_V$/, notBuilt: BUILT_DAILY,
    rebuildTitle: "Rebuild the day-wise trend table now (MIS admin)",
    rebuildAsk: ["Rebuild the Day Wise Trend table?", "It re-reads DFS's day-wise sale since 1-Apr-2025 and the newest day's stock, all stores and articles - several minutes of Snowflake warehouse time. The current table stays in use until the new one is ready."],
    presetLabels: { store: "Time-first: Year › Month › Week › Day", product: "Month › Maj-cat › Generic article › Article" },
    searchPh: "Jump to a month, week, day, festival, store, article…",
    tileKeys: ["As of", "Sale", "GM %", "Store stock Q", "Rows"],
    tiles: function (v, ready, name) {
      var gm = Number(v.T_SALE_V) ? Number(v.T_GM_V) / Number(v.T_SALE_V) : null;
      return [asOfTile(ready, "day-wise sale from 01 Apr 2025"),
        { k: "Sale", v: M.compact(v.T_SALE_V), s: M.fmt(v.T_SALE_Q, "int") + " pcs · " + name },
        { k: "GM %", v: gm === null ? "–" : (gm * 100).toFixed(1) + "%", s: "GM " + M.compact(v.T_GM_V) },
        { k: "Store stock Q", v: M.fmt(v.T_STK_Q, "int"), s: "on the as-of day" },
        { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
    }
  }));

  register("inv-vert-explorer", Object.assign({}, SHARED, {
    api: "/api/v1/mis/inv-vert-explorer", title: "ST-MJ Vertical Explorer", short: "MR-ST-MJ vertical", stem: "ST_MJ_VERTICAL", stateKey: "ivx.state", frozen0: "_d_STORE_CODE",
    sub: "DFS's MR-ST-MJ vertical inventory report (store x maj-cat x stock source x SLOC) as a drill-down tree. Stock is shown per source - SAP, WM bins, hub, BCG, PTL - and never added across them. Copied from DFS every morning.",
    grain: "store x maj-cat x source x SLOC", allName: "all stores, all maj-cats", sortRe: /^SAP_CL_V$/, notBuilt: INV_LOAD,
    rebuildTitle: "Copy DFS's vertical inventory reports again now (MIS admin)", rebuildAsk: INV_REBUILD,
    tileKeys: ["As of", "SAP closing V", "WM bins (DC) Q", "Plan display Q", "Rows"],
    tiles: function (v, ready, name) {
      var fr = Number(v.T_PL_DISP_Q) ? Number(v.T_PL_CL_Q) / Number(v.T_PL_DISP_Q) * 100 : null;
      return [asOfTile(ready, "MR-ST-MJ vertical, DFS's day"),
        { k: "SAP closing V", v: M.compact(v.T_SAP_CL_V), s: M.fmt(v.T_SAP_CL_Q, "int") + " pcs · " + name },
        { k: "WM bins (DC) Q", v: M.fmt(v.T_WM_CL_Q, "int"), s: "LQUA - the DC's SAP stock again, never add" },
        { k: "Plan display Q", v: M.fmt(v.T_PL_DISP_Q, "int"), s: "fill rate " + (fr === null ? "–" : fr.toFixed(1) + "%") + " · closing " + M.fmt(v.T_PL_CL_Q, "int") },
        { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
    }
  }));

  // PO VARIANT (12-Nov-2026, user: "PO variant / PO pending reports as presets"): DFS's PO Variant Article + Variant
  // Article PO Pending pages (pulse/modules/mis_po_var_explorer.py): open PO lines + GRC lines, windows TD / LW / MTD / YTD,
  // pending by delivery month CM ... CM+11
  register("po-var-explorer", Object.assign({}, SHARED, {
    fixedSlots: true,   // 20-Nov-2026: plan month columns are fixed CM / CM+1, named in the heading (no month picker)
    api: "/api/v1/mis/po-var-explorer", title: "PO Variant Explorer", short: "PO variant", stem: "PO_VARIANT", stateKey: "pox.state", frozen0: "_d_ST_CD",
    sub: "DFS's PO Variant Article and Variant Article PO Pending pages as one drill-down explorer: open PO lines (pending > 0, last night's snapshot) and GRC receipts by variant article, store, vendor and PO - PO raised and GRC in the TD / LW / MTD / YTD windows, the open book, overdue and pending by delivery month (CM ... CM+11). Rebuilt every morning after DFS's PO (02:15) and GRC (04:00) snapshots.",
    grain: "PO / GRC line", allName: "all stores, all articles", rowLabel: "PO / GRC line",
    storeH: ["COMPANY", "ZONE", "REG", "STATE", "ST"], storeAttrH: ["ST_TYP", "ST_STAT"],
    prodH: ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "MC", "GEN_ART", "ART"], wideDims: ["ST_NM", "GEN_ART_DESC", "ARTICLE_DESC", "VENDOR_NAME", "MERGE_VENDOR_NAME", "MC_DESC"],
    attrH: ["VENDOR", "VND", "VND_DESIGN", "COLOR", "SIZE", "MRP", "REG_SEG", "FIT", "FAB1", "FAB2", "M_WEAVE_01", "M_WEAVE_02", "M_BODY_STYLE", "NATURE", "ART_STATUS", "SSN",
            "KIND", "PO", "PO_LINE", "PO_DT", "DEL_DT", "PO_STATUS", "PO_TYPE", "PGR", "GRC_NO", "GRC_DT", "MOVEMENT"],
    gbyNames: { ART: "Variant article", KIND: "PO / GRC" },
    gbyCommon: [["MAJ_CAT"], ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"], ["ST"], ["VENDOR"], ["MAJ_CAT", "VENDOR"], ["GEN_ART"], ["ART"], ["PO"], ["ST", "PO"], ["DEL_DT"]],
    sortRe: /^OB__PEND_V$/, notBuilt: "It is built automatically every morning (05:00 / 07:00 / 09:00 IST) after DFS's PO and GRC snapshots.",
    presetLabels: { store: "Store-first: Zone › Store › Maj-cat › Generic article › Variant article", product: "Product-first: Segment › Division › Sub-division › Maj-cat › Generic article › Variant article" },
    searchPh: "Jump to store, article, generic article, vendor, PO number, maj-cat…",
    rebuildTitle: "Rebuild the PO table from DFS's snapshots now (MIS admin)",
    rebuildAsk: ["Rebuild the PO Variant Explorer table?", "It re-reads DFS's PO pending and GRC snapshots (about 16 lakh lines) - about a minute of Snowflake warehouse time. The current table stays in use until the new one is ready."],
    tileKeys: ["As of", "Pending", "Overdue Q", "GRC MTD", "Open PO lines"],
    tiles: function (v, ready, name) {
      return [asOfTile(ready, "PO pending snapshot, GRC to the same day"),
        { k: "Pending", v: M.compact(v.T_PEND_V), s: M.fmt(v.T_PEND_Q, "int") + " pcs · " + name },
        { k: "Overdue Q", v: M.fmt(v.T_OVD_Q, "int"), s: "pending past its delivery date" },
        { k: "GRC MTD", v: M.compact(v.T_GRC_MTD_V), s: M.fmt(v.T_GRC_MTD_Q, "int") + " pcs received this month" },
        { k: "Open PO lines", v: M.fmt(v.T_LINES, "int"), s: name }];
    }
  }));

  register("inv-grid-explorer", Object.assign({}, SHARED, {
    api: "/api/v1/mis/inv-grid-explorer", title: "ST-MJ ALL-GRID Explorer", short: "MR-ST-MJ ALL-GRID", stem: "ST_MJ_ALL_GRID", stateKey: "igx.state", frozen0: "_d_ST_CD",
    sub: "DFS's MR-ST-MJ vertical ALL-GRID report (store x maj-cat x one grid attribute - vendor, MRP, colour, size, fit, fabric, weave) as a drill-down tree. Pick the grid attribute; its values are a drill level. Stock per source, never added across them. Copied from DFS every morning.",
    grain: "store x maj-cat x source x SLOC x grid value", allName: "all stores, all maj-cats", sortRe: /^SAP_CL_V$/, notBuilt: INV_LOAD,
    rebuildTitle: "Copy DFS's vertical inventory reports again now (MIS admin)", rebuildAsk: INV_REBUILD,
    presetLabels: { store: "Store-first: Zone › Region › Store › Maj-cat › Grid value", product: "Product-first: Division › Sub-division › Maj-cat › Grid value › Store" },
    searchPh: "Jump to store, maj-cat, grid value, sub-division…",
    tileKeys: ["As of", "SAP closing V", "WM bins (DC) Q", "Plan display Q", "Rows"],
    tiles: function (v, ready, name) {
      return [asOfTile(ready, "MR-ST-MJ ALL-GRID, DFS's day"),
        { k: "SAP closing V", v: M.compact(v.T_SAP_CL_V), s: M.fmt(v.T_SAP_CL_Q, "int") + " pcs · " + name },
        { k: "WM bins (DC) Q", v: M.fmt(v.T_WM_CL_Q, "int"), s: "LQUA - the DC's SAP stock again, never add" },
        { k: "Plan display Q", v: M.fmt(v.T_PL_DISP_Q, "int"), s: "short " + M.fmt(v.T_PL_SHORT_Q, "int") + " · excess " + M.fmt(v.T_PL_EXCESS_Q, "int") + " (Fabric MVGR 1)" },
        { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
    }
  }));

  // T&A ROUTING (10-Nov-2026): B&M's "T&A All Routing Dashboard" Excel (pulse/modules/mis_tna_rtng_explorer.py).
  // ?rpt=macro|micro|subdiv|div|vendor opens that Excel sheet's layout (rows grouped like the sheet); each sheet keeps
  // its own saved state. Columns: YEAR TTL + every overdue delivery month + this month, each Total / Normal / Overageing.
  (function () {
    var RPT = {
      macro: { t: "MACRO ROUTING-WISE", lv: ["MACRO"] },
      micro: { t: "MICRO ROUTING-WISE", lv: ["MACRO", "MICRO"] },
      subdiv: { t: "SUB-DIV ROUTING-WISE", lv: ["DIV", "SUB_DIV", "MACRO", "MICRO"] },
      div: { t: "DIV ROUTING-WISE", lv: ["DIV", "MACRO", "MICRO"] },
      vendor: { t: "VENDOR ROUTING-WISE", lv: ["VENDOR", "MACRO", "MICRO"] } };
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : "micro"; }
    function pct(a, b) { a = Number(a); b = Number(b); return b ? (a / b * 100).toFixed(1) + "%" : "–"; }
    // SUMMARY (11-Nov-2026): KPI cards and the stage-wise delivery overdue, for the rows matching the slicers
    // (/summary - distinct POs). Overdue = past the PO's current delivery date (GOLD DEL_OVR_AGING); a stage's PO sits
    // in the band of its most overdue line. Colours: one blue ramp, light -> dark = less -> more overdue (validated).
    function tnaCss() {
      if (document.getElementById("tnax-css")) return;
      document.head.appendChild(el("style", { id: "tnax-css", text: [
        ".tnax{border:1px solid var(--line);border-radius:8px;background:var(--surface);margin:6px 0;padding:6px 10px;--tb1:#86b6ef;--tb2:#3987e5;--tb3:#1c5cab;--tb4:#0d366b}",
        "@media (prefers-color-scheme: dark){:root:not([data-theme=light]) .tnax{--tb1:#1c5cab;--tb2:#2a78d6;--tb3:#5598e7;--tb4:#9ec5f4}}",
        ":root[data-theme=dark] .tnax{--tb1:#1c5cab;--tb2:#2a78d6;--tb3:#5598e7;--tb4:#9ec5f4}",
        ".tnax-hd{display:flex;align-items:center;gap:8px;width:100%;border:0;background:none;padding:2px 0;color:var(--fg);font:inherit;font-weight:600;cursor:pointer;text-align:left}",
        ".tnax-hd .muted{font-weight:400}.tnax.busy .tnax-bd{opacity:.55}",
        ".tnax-bd{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:14px;margin:6px 0 4px}",
        "@media (max-width:1100px){.tnax-bd{grid-template-columns:minmax(0,1fr)}}",
        ".tnax-kp{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;align-content:start}",
        ".tnax-k{border:1px solid var(--line);border-radius:8px;padding:6px 10px;background:var(--surface-2);min-width:0}",
        ".tnax-k .l{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".tnax-k .v{font-size:19px;font-weight:700;color:var(--fg);font-variant-numeric:tabular-nums;line-height:1.3}",
        ".tnax-k .s{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".tnax-ch .t{font-size:12px;font-weight:600;color:var(--fg)}.tnax-ch .t span{font-weight:400;color:var(--muted)}",
        ".tnax-lg{display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:var(--muted);margin:4px 0 6px}",
        ".tnax-lg i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}",
        ".tnax-r{display:grid;grid-template-columns:96px minmax(0,1fr) 128px;align-items:center;gap:8px;min-height:20px;font-size:12px;border-radius:4px;padding:0 2px}",
        ".tnax-r:hover{background:var(--surface-2)}.tnax-r .n{color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".tnax-r .x{color:var(--muted);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.tnax-r .x b{color:var(--fg);font-weight:600}",
        ".tnax-tr{display:flex;gap:2px;height:12px}.tnax-tr i{display:block;height:100%;min-width:2px}",
        ".tnax-tr i:last-child{border-radius:0 4px 4px 0}",
        ".tnax-tip{position:fixed;z-index:9999;pointer-events:none;background:var(--surface);color:var(--fg);border:1px solid var(--line);border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.18);padding:6px 9px;font-size:12px;line-height:1.5;max-width:260px}",
        ".tnax-tip b{font-weight:700}.tnax-tip .m{color:var(--muted)}.tnax-tip i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px}",
        "table.tnax-tint th[data-k*='__O_']{background:color-mix(in srgb,#f97316 26%,var(--surface))!important}table.tnax-tint td.sx-tint{background-color:color-mix(in srgb,#f97316 10%,transparent)}"
      ].join("\n") }));
    }
    var TNAX_OPEN = "tnax.summary.open";
    // the summary's money in the page's unit (P._unit: "1" Rs, "L" Lakh, "C" Crore; unset = compact, as before)
    function tnaMoney(v) {
      v = Number(v || 0);
      var two = function (x) { return x.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
      return P._unit === "L" ? "Rs " + two(v / 1e5) + " L" : P._unit === "C" ? "Rs " + two(v / 1e7) + " Cr" : P._unit === "1" ? "Rs " + M.fmt(v, "int") : "₹ " + M.compact(v);
    }
    function tnaSummary(box, filters, api, months) {
      tnaCss();
      var open = true;
      try { open = localStorage.getItem(TNAX_OPEN) !== "0"; } catch (e) { /* storage off */ }
      if (!box.firstChild) {
        var hd = el("button", { type: "button", "class": "tnax-hd", "aria-expanded": "true" });
        box.appendChild(el("div", { "class": "tnax" }, [hd, el("div", { "class": "tnax-bd" })]));
        hd.addEventListener("click", function () {
          var bd = box.querySelector(".tnax-bd"), now = bd.style.display === "none";
          bd.style.display = now ? "" : "none"; hd.setAttribute("aria-expanded", String(now)); paintHd(now);
          try { localStorage.setItem(TNAX_OPEN, now ? "1" : "0"); } catch (e) { /* storage off */ }
        });
      }
      var wrapEl = box.firstChild, head = wrapEl.firstChild, body = wrapEl.lastChild;
      function paintHd(isOpen) {
        M.clear(head);
        head.appendChild(el("span", { text: isOpen ? "▾" : "▸" }));
        head.appendChild(el("span", { text: "Summary" }));
        head.appendChild(el("span", { "class": "muted tiny", text: (Object.keys(filters).some(function (k) { return (filters[k] || []).length; }) ? "· rows matching the filters" : "· all GRC-pending POs")
          + (months && months.length ? " · delivery " + months.map(function (m) { return "JanFebMarAprMayJunJulAugSepOctNovDec".substr((Number(m.slice(5, 7)) - 1) * 3, 3) + "-" + m.slice(2, 4); }).join(", ") : "") }));
      }
      paintHd(open); body.style.display = open ? "" : "none";
      wrapEl.classList.add("busy");
      M.post(api + "/summary", { filters: filters, months: months || [] }).then(function (r) {
        wrapEl.classList.remove("busy"); M.clear(body);
        var t = r.total || {}, po = Number(t.PO || 0);
        function pc(a) { return po ? (Number(a || 0) / po * 100).toFixed(1) + "%" : "–"; }
        function qty(q) { return M.fmt(Number(q || 0) * 1000, "int"); }
        function card(l, v, s, tip) { return el("div", { "class": "tnax-k", title: tip || "" }, [el("div", { "class": "l", text: l }), el("div", { "class": "v", text: v }), el("div", { "class": "s", text: s })]); }
        function ovd(l, d, tip) { return card(l, M.fmt(t["D" + d + "_PO"], "int"), pc(t["D" + d + "_PO"]) + " of POs · " + tnaMoney(t["D" + d + "_V"]),
          (tip ? tip + " · " : "") + "Qty " + qty(t["D" + d + "_Q"]) + " pcs · value " + tnaMoney(t["D" + d + "_V"])); }
        var kp = el("div", { "class": "tnax-kp" }, [
          card("Pending PO count", M.fmt(po, "int"), "GRC-pending POs"),
          card("Pending PO qty", qty(t.Q), "pcs · " + M.fmt(t.Q, "dec") + " K"),
          card("Pending PO value", tnaMoney(t.V), "at pending PO value"),
          ovd("Total delivery overdue", 0, "POs with a line past its current delivery date"),
          ovd("Delivery overdue > 3 days", 3), ovd("Delivery overdue > 7 days", 7), ovd("Delivery overdue > 15 days", 15),
          card("Photo count", M.fmt(t.PIC_PO, "int"), "POs with a routing photo"),
          card("Photo compliance %", pc(t.PIC_PO), M.fmt(t.PIC_PO, "int") + " of " + M.fmt(po, "int") + " POs")]);
        // stage-wise delivery overdue: one bar per macro routing, its overdue POs split by days band
        var bands = r.bands || [], stages = r.stages || [], max = Math.max.apply(null, stages.map(function (x) { return x.OVD; }).concat([1]));
        var ch = el("div", { "class": "tnax-ch" }, [el("div", { "class": "t" }, [document.createTextNode("Stage-wise delivery overageing "), el("span", { text: "· overdue POs by days past delivery date" })]),
          el("div", { "class": "tnax-lg" }, bands.map(function (b, i) { return el("span", {}, [el("i", { style: { background: "var(--tb" + (i + 1) + ")" } }), document.createTextNode(b.label)]); }))]);
        var tip = document.querySelector(".tnax-tip") || document.body.appendChild(el("div", { "class": "tnax-tip", role: "tooltip" }));
        tip.style.display = "none";
        stages.forEach(function (x) {
          var tr = el("div", { "class": "tnax-tr", style: { width: (x.OVD / max * 100) + "%" } });
          bands.forEach(function (b, i) { if (x[b.key]) tr.appendChild(el("i", { style: { flexGrow: String(x[b.key]), background: "var(--tb" + (i + 1) + ")" } })); });
          var row = el("div", { "class": "tnax-r", tabindex: "0", "aria-label": x.macro + ": " + x.OVD + " of " + x.PO + " POs overdue" }, [
            el("span", { "class": "n", text: (x.sn < 10 ? "0" : "") + x.sn + " " + x.macro }), el("div", {}, [tr]),
            el("span", { "class": "x" }, [el("b", { text: M.fmt(x.OVD, "int") }), document.createTextNode(" / " + M.fmt(x.PO, "int") + (x.PO ? " · " + (x.OVD / x.PO * 100).toFixed(0) + "%" : ""))])]);
          function show(e) {
            M.clear(tip);
            tip.appendChild(el("div", {}, [el("b", { text: x.macro })]));
            tip.appendChild(el("div", { "class": "m", text: M.fmt(x.PO, "int") + " pending POs · " + M.fmt(x.STG_O, "int") + " past initial delivery date (overageing)" }));
            tip.appendChild(el("div", { text: "Delivery overdue: " + M.fmt(x.OVD, "int") + " POs" }));
            bands.forEach(function (b, i) { tip.appendChild(el("div", {}, [el("i", { style: { background: "var(--tb" + (i + 1) + ")" } }), document.createTextNode(b.label + ": " + M.fmt(x[b.key], "int"))])); });
            var rc = row.getBoundingClientRect(), px = e && e.clientX ? e.clientX + 14 : rc.left + 110, py = e && e.clientY ? e.clientY + 12 : rc.bottom + 4;
            tip.style.display = ""; tip.style.left = Math.min(px, window.innerWidth - tip.offsetWidth - 8) + "px"; tip.style.top = Math.min(py, window.innerHeight - tip.offsetHeight - 8) + "px";
          }
          function hide() { tip.style.display = "none"; }
          row.addEventListener("mousemove", show); row.addEventListener("mouseleave", hide); row.addEventListener("focus", show); row.addEventListener("blur", hide);
          ch.appendChild(row);
        });
        body.appendChild(kp); body.appendChild(ch);
      }, function () { wrapEl.classList.remove("busy"); M.clear(body); body.appendChild(el("div", { "class": "muted small", text: "The summary could not be loaded - refresh the page to try again." })); });
    }
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/tna-rtng-explorer", short: "T&A routing", frozen0: "_d_MACRO_K", leadDims: ["DEPT", "SUB_DEPT"],
      // 12-Nov-2026 (Vaibhav / Deepesh): Excel-style drill-down with subtotals + Grand total, every level open, the levels
      // repeated, double-click = filter, all-zero months hidden, the grid as tall as the window, the summary by Time
      drill: true, drillOpenAll: true, drillRollup: true, noticeTip: true,
      // 18-Nov-2026 (Vaibhav, Teams): pinned scroll bar, auto-fit, orange Overageing, double-click = PO lines, units, summary units
      stickyHScroll: true, autoFit: true, tintRe: /__O_/, cellDetail: true, unitNote: true, sumUnit: true, drillRepeat: true, dblFilter: true, hideZeroMonths: true, fullGrid: true, sumByTime: true,
      // 23-Nov-2026 (Vaibhav's mail, after Ram sir): DEPT / SUB DEPT hidden until shown, a Month filter (only the months
      // picked), Normal columns off until the viewer ticks them under Time
      monthPick: true, leadToggle: true,
      storeH: ["COMPANY", "MACRO", "MICRO"], storeAttrH: [], prodH: ["DIV", "SUB_DIV", "MAJ_CAT"], attrH: ["VENDOR", "SITE", "PO_TYPE", "TA", "ZH"],
      storePill: "Routing", prodPill: "Div / vendor", wideDims: ["VND_NM"],
      sub: "B&M T&A All Routing Dashboard: every GRC-pending PO line by its current routing stage (macro › micro), for YEAR TTL and each overdue / current delivery month - Total, Normal and Overageing (POs, qty in 000, value, month count, photo count and %, avg days past INT DEL DT). Overageing = past the initial delivery date (INT DEL DT). From Snowflake, refreshed every morning with the T&A report.",
      grain: "macro x micro routing", allName: "all GRC-pending PO lines", rowLabel: "Macro × micro routing",
      gbyNames: { MACRO: "MACRO RTNG", MICRO: "MICRO RTNG" },
      quickF: ["DIV", "SUB_DIV", "MACRO", "MICRO", "MAJ_CAT", "SEASON", "VENDOR"],
      summary: tnaSummary,
      gbyCommon: [["MACRO"], ["MACRO", "MICRO"], ["DIV", "MACRO", "MICRO"], ["DIV", "SUB_DIV", "MACRO", "MICRO"], ["VENDOR", "MACRO", "MICRO"], ["TA", "MACRO", "MICRO"]],
      sortRe: /^Y__TTL_PO$/, notBuilt: "The T&A report for today has not loaded yet - it is built every morning.",
      presetLabels: { store: "Routing: Macro › Micro", product: "Division: Div › Sub-div › Macro › Micro" },
      searchPh: "Jump to routing stage, vendor, sub-div, maj-cat…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "Pending POs", "Pending qty", "Overageing POs", "Overageing value"],
      tiles: function (v, ready, name) {
        return [asOfTile(ready, "T&A GRC pending report"),
          { k: "Pending POs", v: M.fmt(v.T_PO, "int"), s: "value " + tnaMoney(v.T_V) + " · " + name },
          { k: "Pending qty", v: M.fmt(Number(v.T_Q || 0) * 1000, "int"), s: M.fmt(v.T_LINES, "int") + " PO lines" },
          { k: "Overageing POs", v: M.fmt(v.T_O_PO, "int"), s: pct(v.T_O_PO, v.T_PO) + " of POs past INT DEL DT" },
          { k: "Overageing value", v: tnaMoney(v.T_O_V), s: "qty " + pct(v.T_O_Q, v.T_Q) + " of pending" }];
      },
      init: function (st, LV, meta) {
        var lv = RPT[rk()].lv.filter(function (k) { return LV[k]; });
        if (!lv.length) return;
        st.levels = lv.slice(); st.view = "detail"; st.gmode = "drill"; st.dgk = lv.slice();
        st.sort = "_lv_" + lv[0]; st.desc = false;
        // 23-Nov-2026 (Vaibhav points 4, 6): Total + Overageing only (Normal under Time), the current delivery month only
        // (more under Month); the TOTAL block always shows
        st.tsel = ["Total", "Overageing"];
        var cur = String((meta && meta.ready && meta.ready.as_of) || "").slice(0, 7).replace("-", "");
        st.tmon = cur ? [cur] : [];
      }
    });
    // tnax2 (12-Nov-2026): the drill-down layout replaced the grouped rows - everyone starts again from it once
    // tnax3 (23-Nov-2026): the new defaults (DEPT / SUB DEPT and Normal hidden, current month) reach everyone once
    Object.defineProperty(P, "stateKey", { get: function () { return "tnax3.state." + rk(); } });
    Object.defineProperty(P, "title", { get: function () { return "T&A " + RPT[rk()].t + " DASHBOARD"; } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_" + rk().toUpperCase() + "_ROUTING"; } });
    register("tna-rtng-explorer", P);
  })();

  // ── T&A GRC PEND PO WISE (19-Nov-2026, Vaibhav's mail "UI changes required in T&A GRC Pending report"): the V2Pulse report
  // b7398d21 ("GRC-PEND PO-wise (T&A)") on this page - its GRC PEND CLR sheet, one row per PO line, the MIS Excel's opening
  // columns, the other columns in folded column groups, sub-totals, resize / auto-fit, decimals, a Qty unit, month filters.
  // Server pulse/modules/mis_tna_grc_explorer.py. Views (?rpt=): clr = every line, reval = Delivery Count >= 4.
  (function () {
    var RPT = { clr: { t: "GRC PEND CLR", f: {} }, reval: { t: "REVALIDATION", f: { REVALIDATION: ["Yes"] } },
      // 01-Dec-2026 (Pinku, T&A gap report #3 from 'TNA - GAP REPORT PARAMETER FOR ALL COMPANY', routing rule CRNT.DEL-AGING > 1)
      // 02-Dec-2026 (Pinku: "overdue data exactly correct", Excel TTL 86 POs = CRNT.DEL-AGING >= 1): rule gt 1 -> gte 1
      overdue: { t: "DELIVERY DATE OVERDUE", f: { OD_STD: ["> 1"] }, cf: { x_crnt_del_aging: { op: "gte", v1: "1", v2: "", u: "1", r1: 1, r2: null } } },
      // gap report #4 PO DELIVERY DT REVISED - COUNT (routing rule Delivery Count > 1); 04-Dec-2026: DEGREE RANGE = number of
      // revisions 2 / 3-6 / 7-10 / > 10 (was days revalidated)
      revised: { t: "PO DELIVERY DT REVISED", f: { RV_STD: ["> 1"] }, cf: { x_delivery_count: { op: "gt", v1: "1", v2: "", u: "1", r1: 1, r2: null } } },
      // gap report #19 ASN NOT REQUESTED (01-Dec-2026): QC done, no ASN applied, > 2 days since QC done - the rule IS the
      // STD DEGREE "> 2" pick (server AN_STD_DEGREE is blank on other lines), always on (P.ensureFilters, kept by Clear)
      asnnr: { t: "ASN NOT REQUESTED", f: { AN_STD: ["> 2"] } },
      // gap report #20 ASN RECEIVED BUT NOT APPROVED (01-Dec-2026): ASN applied, not approved, > 2 days - the rule IS the
      // STD DEGREE "> 1" pick (server AR_STD_DEGREE blank on other lines), always on
      asnra: { t: "ASN RECEIVED BUT NOT APPROVED", f: { AR_STD: ["> 1"] } },
      // gap report #21 ASN REJECTED (01-Dec-2026): current STATUS = ASN Rejected (an existing level - works without a server
      // restart); STD DEGREE "COUNT" (server AJ_STD_DEGREE) shown active once the server has it; no day ranges (COUNT)
      asnrj: { t: "ASN REJECTED", f: { STATUS: ["ASN Rejected"], AJ_STD: ["COUNT"] } },
      // gap report #1 PO ACCEPTENCE DELAY (02-Dec-2026): PO DT -> vendor acceptance (or report date if not accepted) > 3 days -
      // the rule IS the STD DEGREE "> 3" pick (server PA_STD_DEGREE blank on other lines), always on; DEGREE RANGE 3-5..> 15
      // 04-Dec-2026 (review with Yogi ji): only POs still pending vendor acknowledgement (CRNT STAT "PO Created", RTNG AGING > 3)
      poacc: { t: "PO ACCEPTENCE DELAY", f: { PA_STD: ["> 3"] } },
      // gap reports #28 / #29 INITIAL DELIVERY VS ACTUAL DELIVERY (04-Dec-2026, Pinku): days INT DEL DT - EX FACTORY DEL DT
      // < 5 (#28) or > 10 (#29) - the rule IS the STD DEGREE pick (server ID_STD_DEGREE blank on 5-10 lines), always on;
      // both values by default, &std=lt5 / &std=gt10 (PARAMETER WISE HL of row 28 / 29) opens one side
      intdel: { t: "INITIAL DELIVERY VS ACTUAL DELIVERY", f: { ID_STD: ["< 5", "> 10"] } } };
    // 03-Dec-2026 (Pinku: a report per process-delay parameter, "same like PO DELIVERY DT REVISED - COUNT"): T&A gap S.NO 5-15
    // = lines whose CRNT STAT is that stage and RTNG AGING > STD (server mis_tna_grc_explorer.py STAGE_GAPS, same rule as the
    // PARAMETER WISE report); the rule IS the STD DEGREE pick (always on), DEGREE RANGE is the filter pill / &rng= target
    var STG = { fabbook: ["FB", "FABRIC BOOKING", 3], fabin: ["FI", "FABRIC IN-HOUSE", 30], ppappr: ["PP", "PP SAMPLE APPROVAL", 3],
      cutting: ["CU", "CUTTING START", 3], stitch: ["SN", "STITCHING START", 3], vadd: ["VA", "WASHING / VALUE ADDITION", 3],
      finish: ["FN", "FINISHING", 2], qcinsp: ["QI", "QC INSPECTION", 2], packing: ["PK", "PACKING / LABEL & BARCODE APPROVAL", 3],
      dispatch: ["DP", "DISPATCH", 3], dcdel: ["DD", "DC DELIVERY", 3] };
    Object.keys(STG).forEach(function (k) { var g = STG[k], f = {}; f[g[0] + "_STD"] = ["> " + g[2]]; RPT[k] = { t: g[1] + " - PLAN VS ACTUAL DELAY", f: f }; });
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : "clr"; }
    function rs(v) { return "Rs " + M.compact(Number(v || 0)); }
    if (!document.getElementById("tnagrc-css")) document.head.appendChild(el("style", { id: "tnagrc-css",
      text: "table.sx th.sx-ydiv,table.sx td.sx-ydiv{border-left:4px solid #FFFF00!important}" +
        // 26-Nov-2026 (Pinku): TOTAL / SUB TOTAL rows in the Excel's peach (#FCE4D6) - only this grid (the only one with sx-ydiv)
        "table.sx:has(.sx-ydiv) tr.sx-tot td{background:#FCE4D6!important;color:#000}" +
        // 26-Nov-2026 (testing: "group / ungroup line is not starting from the + and - buttons"): each [+] / [-] sits at the
        // LEFT edge of its column, right where the group's line ends (Excel's summary-to-the-right look), no gap
        "table.sx:has(.sx-ydiv) thead tr.sx-olr th{text-align:right!important}table.sx:has(.sx-ydiv) thead tr.sx-olr th > button{margin:0 -1px 0 0;display:inline-block;position:relative;z-index:1}" +
        "table.sx thead tr.sx-olr th.ol-start{background:linear-gradient(var(--fg-2),var(--fg-2)) right 55%/8px 2px no-repeat var(--surface)!important}" +
        // a one-word heading (ROUTING_IMAGES) in a column narrower than it breaks inside the word instead of spilling over
        "table.sx:has(.sx-ydiv) thead th{overflow-wrap:anywhere}" +
        // P.head2 (27-Nov-2026): the heading's own line breaks (2 words a line) are kept
        "table.sx:has(.sx-ydiv) thead th.c .nm{white-space:pre!important;overflow-wrap:normal!important}" +
        "table.sx thead tr.sx-olr th.ol-start.ol-in{background:linear-gradient(var(--fg-2),var(--fg-2)) left 55%/100% 2px no-repeat var(--surface)!important}" }));
    // 26-Nov-2026 (Pinku): dates as in the Excel, DD-MM-YYYY (any text column whose value is a YYYY-MM-DD date; display only -
    // sort and filters keep the real date)
    function xlDate(v) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); return m ? m[3] + "-" + m[2] + "-" + m[1] : v; }
    var XL_DATES = typeof Proxy === "function" ? new Proxy({}, { get: function () { return xlDate; } }) : {};
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/tna-grc-explorer", short: "T&A GRC pending", frozen0: "_d_PO_NO", dimFmt: XL_DATES,
      // unitNote off (26-Nov-2026, Pinku: "remove this line" - the Units line above the grid)
      stickyHScroll: true, autoFit: true, fullGrid: true, noticeTip: true, totalRows: true, unitNote: false, oclDefault: true,
      dividerBefore: ["x_pend_po_qty", "x_grid_neg_m0"],          // the MIS Excel's yellow columns (point 1a)
      linkCols: { ROUTING_IMAGES: 1, ART_PIC: "HL" },             // routing photos: "View" links; PIC HL = "HL" (as the Excel)
      // 26-Nov-2026: ART PIC is stored as \192.168.151.21-picture-master\<gen-art>.jpg - the same photo is on the article
      // master site, so "HL" opens https://articlemaster.v2retail.net/<gen-art>.jpg
      linkUrl: function (src, v) { var m = src === "ART_PIC" && /([^\\/]+\.(?:jpe?g|png))\s*$/i.exec(String(v)); return m ? "https://articlemaster.v2retail.net/" + m[1] : v; },
      navBtns: true, baseFilters: function () { return RPT[rk()].f; },   // "Clear all filters" + "Back to report" (testing 26-Nov)
      qtyUnit: true, qtyIds: ["x_po_qty", "x_pend_po_qty", "x_min_grc"],
      unitText: function (st) {
        return "Units: Qty in " + (st.qunit === "K" ? "000 (thousands)" : st.qunit === "L" ? "lakh (1,00,000)" : "pieces") + " · Value in "
          + (st.unit === "L" ? "Lakh (1,00,000)" : st.unit === "C" ? "Crore (1,00,00,000)" : "Rs") + " (OTB grids in 000 pcs) · change them under Filters > Values / Qty";
      },
      storeH: ["COMPANY", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"], storeAttrH: [], prodH: ["SEG_DIV", "MC_DESC"],
      attrH: ["VENDOR", "SITE", "PO_TYPE", "STATUS", "SEASON", "TA_OWNER", "ZONE_HEAD", "DOC_DT", "EX_FACTORY_DT", "GRC_DEL_DT"],
      storePill: "Division", prodPill: "Category", wideDims: ["VENDOR_NAME"],
      sub: "T&A GRC pending, PO wise: every GRC-pending PO x article line of the T&A report, the GRC PEND CLR sheet's columns. From Snowflake, refreshed every morning with the T&A report.",
      grain: "PO line", allName: "all GRC-pending PO lines", rowLabel: "PO lines",
      quickF: ["DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY", "SEASON", "VENDOR", "STATUS", "DOC_DT", "EX_FACTORY_DT", "GRC_DEL_DT"],
      sortRe: /^x_s_no$/, notBuilt: "The T&A report for today has not loaded yet - it is built every morning.",
      presetLabels: { store: "Division: Div › Sub-div › Maj-cat", product: "Vendor" },
      searchPh: "Jump to vendor, maj-cat, sub-div, status…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "PO lines", "Pending qty", "Pending value"],
      tiles: function (v, ready, name) {
        return [asOfTile(ready, "T&A GRC pending report"),
          { k: "PO lines", v: M.fmt(v.T_LINES || v.N_ROWS, "int"), s: name },
          { k: "Pending qty", v: M.fmt(v.T_Q, "int"), s: "pieces" },
          { k: "Pending value", v: rs(v.T_V), s: "pending PO value" }];
      },
      init: function (st, LV) {
        st.view = "detail"; st.gmode = "filter"; st.levels = ["DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"].filter(function (k) { return LV[k]; });
        st.sort = "_d_PO_NO"; st.desc = false;
        // 26-Nov-2026 (first-cut testing): qty in 000s, value in lakh (1,00,000s) - rows and totals; TOTAL / SUB TOTAL one decimal
        st.qunit = "K"; st.unit = "L"; st.tfmt = { u: "", d: "", all: false };
        var f = RPT[rk()].f; Object.keys(f).forEach(function (k) { if (LV[k]) st.filters[k] = f[k].slice(); });
      }
    });
    P.olLeft = true;   // [+] / [-] at the start of each column group, line from it (26-Nov-2026)
    P.fitAlways = true;   // columns always fit their content (26-Nov-2026)
    P.fitData = ["_d_EX_FACTORY_DEL_DT", "_d_INT_DEL_DT", "_d_VND_DZN_NO", "_d_ROUTING_IMAGES"];   // width by value, heading wraps (26-Nov-2026)
    // 27-Nov-2026 (Pinku's picture): no TOTAL / SUB TOTAL in the OTB blocks - MAJ-CAT, FABRIC MVGR-01, RNG-SEG, FIT, SZ OTB (every month)
    // + Delivery Count and GRID-OTB-NEG-COUNT (27-Nov-2026, Pinku)
    P.noTotRe = /^x_((mj|mvgr1|rng|fit|sz)_otb_m\d|grid_neg_m\d|delivery_count)$/;
    P.avgIds = ["x_po_raised_del_ageing", "x_org_del_aging", "x_crnt_del_aging", "x_crnt_stat_over_aging"];   // TOTAL / SUB TOTAL = average (27-Nov-2026)
    P.head2 = true;       // headings: 2 words a line (27-Nov-2026)
    P.crosshair = true;   // click a cell: its row + column highlighted (27-Nov-2026)
    P.xlSame = true;      // Download Excel = the grid as on screen (colours, totals, filter row, frozen, dates) (27-Nov-2026)
    P.dateTree = true;    // date columns' filter list = Year > Month > Day (27-Nov-2026)
    P.filterRow = true;   // Excel AutoFilter row under SUB TOTAL; no filter icon in the heading hover (27-Nov-2026)
    P.postTotals = true;  // the report's summary tiles follow the grid's filters (26-Nov-2026, pulse-grcclr.js)
    P.totIds = ["x_pend_po_qty", "x_pend_po_val", "x_po_qty", "x_po_val"]; P.totDec = 1; P.resetWidthBtn = true;   // totals: 1 decimal, in the column's unit
    // tnagrc3 (26-Nov-2026): everyone starts once from the new defaults above (000 / lakh, columns shown, fitted widths)
    // tnagrc4 (27-Nov-2026): the Excel column order restored in the admin layout (V2S401 moved PO-VENDOR at 10:02) reaches everyone
    P.baseCf = function () { return RPT[rk()].cf || null; };   // ?rpt=overdue: CRNT.DEL-AGING > 1 always on
    P.ensureFilters = function () { return rk() === "overdue" ? { OD_STD: ["> 1"] } : rk() === "revised" ? (tnaPv() ? { RV2_STD: ["> 1"] } : { RV_STD: ["> 1"] }) : rk() === "asnnr" ? { AN_STD: ["> 2"] } : rk() === "asnra" ? { AR_STD: ["> 1"] } : rk() === "asnrj" ? { STATUS: ["ASN Rejected"], AJ_STD: ["COUNT"] } : rk() === "poacc" ? { PA_STD: ["> 3"] } : {}; };
    P.rangeBarOff = function () {   // (range button bar - switched off 01-Dec-2026, Pinku wants the Filters dropdowns)
      if (rk() === "overdue") return { fixed: ["STD DEGREE", "> 1"], label: "DEGREE RANGE", level: "OD_RANGE", vals: ["1-5", "5-10", "10-15", "15-20", "> 20"] };
      if (rk() === "revised") return { fixed: ["STD DEGREE", "> 1"], label: "DEGREE RANGE", level: "RV_RANGE", vals: ["2", "3-6", "7-10", "> 10"] };
      return null;
    };
    // gap STD DEGREE / DEGREE RANGE columns (server mis_tna_grc_explorer.py GAP_DIMS): overdue pair only on ?rpt=overdue,
    // revised pair only on ?rpt=revised, none on the other views
    // 01-Dec-2026 later (Pinku: "now remove STD column and DEGREE RANGE"): the 4 columns are hidden on every view; the
    // DEGREE RANGE / STD DEGREE filter pills (levels below) stay on the overdue / revised views
    P.forceHid = function () { return { _d_OD_STD_DEGREE: 1, _d_OD_DEGREE_RANGE: 1, _d_RV_STD_DEGREE: 1, _d_RV_DEGREE_RANGE: 1, _d_RV2_STD_DEGREE: 1, _d_RV2_DEGREE_RANGE: 1, _d_AN_STD_DEGREE: 1, _d_AN_DEGREE_RANGE: 1, _d_AR_STD_DEGREE: 1, _d_AR_DEGREE_RANGE: 1, _d_AJ_STD_DEGREE: 1, _d_PA_STD_DEGREE: 1, _d_PA_DEGREE_RANGE: 1 }; };
    // ... and as filter pills / Rows by levels (server LEVELS OD_RANGE, OD_STD, RV_RANGE, RV_STD) on those two views only
    (function () {
      // 01-Dec-2026 later (Pinku: "STD DEGREE > 1 as default, not a filter; DEGREE RANGE 1-5, 5-10, 10-15, 15-20"): no
      // STD DEGREE / DEGREE RANGE pills - the range bar above the grid (P.rangeBar) does it; Rows by DEGREE RANGE stays
      // 01-Dec-2026 last (Pinku: "DEGREE RANGE in the Filters, not buttons; STD DEGREE active > 1 by default in the Filters,
      // like before"): both as Filters-bar dropdowns; STD DEGREE opens on "> 1" (P.ensureFilters + RPT .f keep it on Clear)
      var gl = rk() === "overdue" ? ["OD_RANGE", "OD_STD"] : rk() === "revised" ? (tnaPv() ? ["RV2_RANGE", "RV2_STD"] : ["RV_RANGE", "RV_STD"]) : rk() === "asnnr" ? ["AN_RANGE", "AN_STD"] : rk() === "asnra" ? ["AR_RANGE", "AR_STD"] : rk() === "asnrj" ? ["AJ_STD"] : rk() === "poacc" ? ["PA_RANGE", "PA_STD"] : [];
      // 02-Dec-2026 (Pinku: "remove STD DEGREE from filters"): no STD DEGREE pill - its rule (> 1 / > 2 / COUNT) stays applied
      // by P.ensureFilters + RPT .f; only DEGREE RANGE is a pill
      if (gl.length) { P.quickF = gl.filter(function (k) { return !/_STD$/.test(k); }).concat(P.quickF || []); P.noSlicerBox = gl; }   // pills only, no extra boxes (Pinku: "remove this")
      if (gl.length) { P.noClrLv = true; P.noPillCnt = true; }   // + 02-Dec-2026 (Pinku): pills "SUB DIV: sub div" (no count number)   // 02-Dec-2026 (Pinku): gap reports - pill box keeps only "Clear all", no "Clear degree range"
    })();
    // 02-Dec-2026 (Pinku: summary PARAMETER WISE rows link to these reports, a range row "1-5" opens the same report on that
    // range): &rng=<range> in the frame address opens the gap report with DEGREE RANGE = that range (applied every open), and
    // keeps its saved view apart from the plain report's (state key + ".r<range>")
    var RNG_LV = { overdue: "OD_RANGE", revised: "RV_RANGE", asnnr: "AN_RANGE", asnra: "AR_RANGE", poacc: "PA_RANGE" };
    // 04-Dec-2026: #4 REVISED preview buckets (server RV2_*: 2 / 3-6 / 7-10 / > 10) for T&A preview viewers (tnaPv)
    if (tnaPv()) RNG_LV.revised = "RV2_RANGE";
    (function () {   // gap S.NO 5-15 views (STG above, 03-Dec-2026)
      Object.keys(STG).forEach(function (k) { RNG_LV[k] = STG[k][0] + "_RANGE"; });
      var ef0 = P.ensureFilters, fh0 = P.forceHid, g = STG[rk()];
      P.ensureFilters = function () { var x = STG[rk()]; if (!x) return ef0 ? ef0() : {}; var o = {}; o[x[0] + "_STD"] = ["> " + x[2]]; return o; };
      P.forceHid = function () { var o = Object.assign({}, fh0 ? fh0() || {} : {});
        Object.keys(STG).forEach(function (k) { o["_d_" + STG[k][0] + "_STD_DEGREE"] = 1; o["_d_" + STG[k][0] + "_DEGREE_RANGE"] = 1; }); return o; };
      if (g) { P.quickF = [g[0] + "_RANGE"].concat(P.quickF || []); P.noSlicerBox = [g[0] + "_RANGE", g[0] + "_STD"]; P.noClrLv = true; P.noPillCnt = true; }
    })();
    // #28 / #29 INITIAL DELIVERY VS ACTUAL DELIVERY (04-Dec-2026): STD DEGREE stays a pill here (Pinku: "filter < 5 and > 10"),
    // with DEGREE RANGE; &std=lt5 / gt10 picks one side (applied every open, own saved view)
    var ID_STD = { lt5: "< 5", gt10: "> 10" };
    function idStd() { return rk() === "intdel" ? ID_STD[String(M.qs("std") || "").toLowerCase()] || "" : ""; }
    RNG_LV.intdel = "ID_RANGE";
    (function () {
      var ef0 = P.ensureFilters, fh0 = P.forceHid;
      P.ensureFilters = function () { if (rk() !== "intdel") return ef0 ? ef0() : {}; var v = idStd(); return { ID_STD: v ? [v] : ["< 5", "> 10"] }; };
      P.forceHid = function () { return Object.assign({}, fh0 ? fh0() || {} : {}, { _d_ID_STD_DEGREE: 1, _d_ID_DEGREE_RANGE: 1 }); };
      if (rk() === "intdel") { P.quickF = ["ID_STD", "ID_RANGE"].concat(P.quickF || []); P.noSlicerBox = ["ID_RANGE", "ID_STD"]; P.noClrLv = true; P.noPillCnt = true; }
    })();
    function rng() { var v = String(M.qs("rng") || "").trim(); return v && RNG_LV[rk()] && v.length < 20 ? v : ""; }
    (function () {
      var ef = P.ensureFilters;
      P.ensureFilters = function () { var o = Object.assign({}, ef ? ef() || {} : {}), v = rng(); if (v) o[RNG_LV[rk()]] = [v]; return o; };
    })();
    Object.defineProperty(P, "stateKey", { get: function () { var v = rng(), sd = idStd(); return "tnagrc4.state." + rk() + (sd ? ".s" + (sd === "< 5" ? "lt5" : "gt10") : "") + (v ? ".r" + v.replace(/[^0-9A-Za-z]+/g, "_") : ""); } });
    Object.defineProperty(P, "title", { get: function () { var v = rng(), sd = idStd(); return "T&A GRC PEND PO WISE - " + RPT[rk()].t + (sd ? " (" + sd + " DAYS)" : "") + (v ? " - DEGREE RANGE " + v : ""); } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_GRC_PEND_" + rk().toUpperCase(); } });
    register("tna-grc-explorer", P);
  })();

  // ── SRM LIVE GRC TRACKER - T&A ONE LINER (27-Nov-2026, Pinku: "report in Excel format like GRC pending, attractive UI with
  // filters"): SRM portal Operations > T&A > Live GRC Tracker, one row per major category, pieces (30-Nov; was 000 pcs). % cells use class srm-pc (30-Nov: was "sx-pg" = the pager class -> % cells became 40 px inline boxes). Server
  // pulse/modules/mis_srm_grc_tracker.py over PULSE.V_BI_SRM_GRC_TRACKER_1L. Same Excel grid options as T&A GRC PEND.
  (function () {
    if (!document.getElementById("srmgrc-css")) document.head.appendChild(el("style", { id: "srmgrc-css",
      text:
        // SRM's navy headings, white text; TOTAL / SUB TOTAL in SRM's pale yellow; zebra rows; % cells tinted by value
        "html[data-srmgrc] table.sx thead th{background:#1E3A8A!important;color:#fff!important;border-color:#3B5BC4!important}" +
        "html[data-srmgrc] table.sx thead th .nm{color:#fff!important}" +
        // 30-Nov-2026: heading hover buttons navy on white (were white-on-white = empty boxes)
        "html[data-srmgrc] table.sx thead th .ic button{color:#1F3A93!important;background:#fff!important;border:1px solid #9FB0D6!important}html[data-srmgrc] table.sx thead th .ic button:hover{color:#fff!important;background:#1F3A93!important}" +
        "html[data-srmgrc] table.sx thead th.grp{background:#14286B!important;letter-spacing:.3px}" +
        "html[data-srmgrc] table.sx thead tr.sx-olr th{background:var(--surface)!important}" +
        "html[data-srmgrc] table.sx:has(.sx-ydiv) tr.sx-tot td{background:#FFF4C2!important;color:#1E1E1E}" +
        "html[data-srmgrc] table.sx tbody tr:not(.sx-tot):not(.sx-afr):nth-child(even) td{background:#F7F9FD}" +
        "html[data-srmgrc] table.sx tbody td.srm-pc{font-weight:700}" +
        "html[data-srmgrc] table.sx tbody td.srm-pc.lo{color:#B42318;background:#FDECEA!important}html[data-srmgrc] table.sx tbody td.srm-pc.mid{color:#9A6700;background:#FFF6DB!important}html[data-srmgrc] table.sx tbody td.srm-pc.hi{color:#067647;background:#E7F6EC!important}" }));
    if (/^\/mis\/srm-grc-tracker/.test(location.pathname)) document.documentElement.setAttribute("data-srmgrc", "1");
    var PCT = { x_grc_pct: 1, x_ttl_grc_pct: 1, x_ttl_wo_pct: 1, x_ttl_w_pct: 1 };
    // % cells green (>= 90) / amber (70-90) / red (< 70) - after every draw
    function tintPct() {
      var t = document.querySelector("table.sx"); if (!t) return;
      var ks = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); });
      [].forEach.call(t.tBodies[0] ? t.tBodies[0].rows : [], function (tr) {
        if (tr.classList.contains("sx-afr") || tr.cells.length !== ks.length) return;
        ks.forEach(function (k, i) { if (!PCT[k]) return; var td = tr.cells[i], v = parseFloat(String(td.textContent).replace(/[^0-9.\-]/g, ""));
          if (td.classList.contains("srm-pc") && td.getAttribute("data-pv") === String(v)) return;
          td.classList.add("srm-pc"); td.setAttribute("data-pv", String(v)); td.classList.remove("lo", "mid", "hi"); if (isFinite(v)) td.classList.add(v < 70 ? "lo" : v < 90 ? "mid" : "hi"); });
      });
    }
    if (window.MutationObserver && /^\/mis\/srm-grc-tracker/.test(location.pathname)) {
      var tq = null; new MutationObserver(function () { clearTimeout(tq); tq = setTimeout(tintPct, 80); }).observe(document.body, { childList: true, subtree: true });
    }
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/srm-grc-tracker", short: "Live GRC Tracker", frozen0: "_d_SEG",
      stickyHScroll: true, autoFit: true, fullGrid: true, noticeTip: true, totalRows: true, unitNote: true,
      // 01-Dec-2026 (review points 4+5: "REV PR in nos - should be in 1000s with proper labelling"; "all qty columns in 1000s,
      // label at the top visible all the time"): every quantity column follows the Qty unit (default 000, viewer can pick
      // Pcs / 000 / Lakh under Filters); headings say (000); the units line above the grid never scrolls away
      qtyUnit: true, unitHead: true,
      extFilters: { seg: "SEGMENT", division: "DIVISION", sub_div: "SUB_DIVISION", maj_cat: "MAJOR_CATEGORY", ssn: "SEASON" },   // report slicers -> grid (01-Dec)
      qtyIds: ["x_rv_pr", "x_mtd_del_pend", "x_mtd_grc", "x_mini_grc", "x_dc_fp", "x_in_transit", "x_asn", "x_qc", "x_rfqc",
        "x_finishing", "x_pos_otb", "x_ttl_grc", "x_ttl_wo_fin", "x_ttl_w_fin"],
      unitText: function (st) {
        return "All quantities in " + (st.qunit === "L" ? "LAKH pieces (1 = 1,00,000 pcs)" : st.qunit === "1" ? "PIECES" : "000 pieces (thousands: 1 = 1,000 pcs)")
          + " · % = share of REV PR · change the unit under Filters > Qty";
      },
      dividerBefore: ["x_rv_pr"],
      storeH: ["COMPANY", "SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"], storeAttrH: [], prodH: ["SEASON"], attrH: [],
      storePill: "Division", prodPill: "Season", wideDims: ["MAJ_CAT"],
      sub: "SRM portal Live GRC Tracker (Operations > T&A): plan, GRC, pipeline to GRC, OTB and the TTL GRC blocks by major category, current month, quantities in 000 pcs. From SRM's push to Snowflake, refreshed 11:30 and 18:30 IST.",
      grain: "major category", allName: "all major categories", rowLabel: "major categories",
      quickF: ["SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY", "SEASON"],
      sortRe: /^x_rv_pr$/, notBuilt: "The SRM GRC tracker for today has not loaded yet - SRM sends it at 11:20 and 18:20.",
      presetLabels: { store: "SEG › DIV › SUB-DIV › MAJ-CAT", product: "Season" },
      searchPh: "Jump to maj-cat, sub-div, division…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "RV PR", "MINI GRC", "TTL with finishing", "POS OTB"],
      tiles: function (v, ready) {
        var pc = function (a) { return v.T_RV ? Math.round(Number(a || 0) * 100 / Number(v.T_RV)) + "% of RV PR" : ""; };
        return [asOfTile(ready, "SRM push " + ((ready && ready.finished_at) || "")),
          { k: "RV PR", v: M.fmt(Number(v.T_RV || 0) / 1000, "dec"), s: "000 pcs · plan" },
          { k: "MINI GRC", v: M.fmt(Number(v.T_MINI || 0) / 1000, "dec"), s: pc(v.T_MINI) },
          { k: "TTL with finishing", v: M.fmt(Number(v.T_TTLW || 0) / 1000, "dec"), s: pc(v.T_TTLW) },
          { k: "POS OTB", v: M.fmt(Number(v.T_OTB || 0) / 1000, "dec"), s: "000 pcs" }];
      },
      init: function (st, LV) {
        st.view = "detail"; st.gmode = "filter"; st.levels = ["SEGMENT", "DIVISION", "SUB_DIVISION"].filter(function (k) { return LV[k]; });
        st.sort = "x_rv_pr"; st.desc = true; st.qunit = "K"; st.tfmt = { u: "", d: "", all: false };
      }
    });
    P.olLeft = true; P.fitAlways = true; P.head2 = true; P.crosshair = true; P.filterRow = true; P.dateTree = true; P.xlSame = true;
    P.navBtns = true; P.resetWidthBtn = true; P.xlTitle = "T&A-ONE-LINER-LIVE-GRC-TRACKER-";
    Object.defineProperty(P, "stateKey", { get: function () { return "srmgrc2.state"; } });
    Object.defineProperty(P, "title", { get: function () { return "T&A ONE LINER - LIVE GRC TRACKER (SRM)"; } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_ONE_LINER_LIVE_GRC_TRACKER"; } });
    register("srm-grc-tracker", P);
  })();

  // ── T&A PO DELETION - Excel grid (30-Nov-2026, Pinku: "same Excel grid as LIVE GRC TRACKER" for report 2f09b76a):
  // one row per deleted PO line (SAP). Server pulse/modules/mis_tna_po_del_explorer.py over PULSE.V_BI_PO_DELETION.
  // Same look as the SRM GRC tracker (navy headings, yellow TOTAL / SUB TOTAL) - the page sets data-srmgrc for that CSS.
  (function () {
    if (/^\/mis\/tna-po-deletion/.test(location.pathname)) document.documentElement.setAttribute("data-srmgrc", "1");
    var cr = function (v) { var n = Number(v || 0); return n >= 1e7 ? "Rs " + (n / 1e7).toFixed(1) + " Cr" : n >= 1e5 ? "Rs " + (n / 1e5).toFixed(1) + " L" : "Rs " + Math.round(n).toLocaleString("en-IN"); };
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/tna-po-deletion", short: "PO Deletion", frozen0: "_d_PO_NO",
      stickyHScroll: true, autoFit: true, fullGrid: true, noticeTip: true, totalRows: true, unitNote: true,
      // 01-Dec-2026 (Pinku: "same functionality as LIVE GRC TRACKER"): the report's slicers -> this grid's slicers
      extFilters: { seg: "SEGMENT", division: "DIVISION", sub_div: "SUB_DIVISION", maj_cat: "MAJOR_CATEGORY", vendor: "VENDOR",
        po_type: "PO_TYPE", age_band: "AGE_BAND", reraise_status: "RERAISE", deleted_month: "DELETED_MONTH", po_month: "PO_MONTH", deleted_by: "DELETED_BY" },
      dividerBefore: ["x_lines"],
      storeH: ["COMPANY", "SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"], storeAttrH: [],
      prodH: ["VENDOR", "PO", "AGE_BAND", "RERAISE", "DELETED_MONTH", "PO_MONTH", "PO_TYPE", "DELETED_BY"], attrH: [],
      storePill: "Division", prodPill: "Vendor / PO", wideDims: ["VENDOR_NAME", "ARTICLE_DESC"],
      sub: "Deleted PO lines from SAP, one row per PO line: deleted qty / value, re-raised on a new PO or not, how (whole PO / blocked) and ageing (PO date to delete date). Refreshed daily.",
      grain: "PO line", allName: "all deleted PO lines", rowLabel: "deleted PO lines",
      quickF: ["SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY", "VENDOR", "AGE_BAND", "RERAISE"],
      // 01-Dec-2026 (Pinku: "qty in thousand and Rs in lakhs"): Rs columns follow the Values unit (default Lakh),
      // qty columns follow the Qty unit (default 000)
      fmtOver: { x_val: "v", x_rr_val: "v", x_nr_val: "v" },
      unitHead: true,
      qtyUnit: true, qtyIds: ["x_qty", "x_rr_qty", "x_nr_qty"],
      unitText: function (st) {
        return "Units: Qty in " + (st.qunit === "K" ? "000 (thousands)" : st.qunit === "L" ? "lakh (1,00,000)" : "pieces") + " · Value in "
          + (st.unit === "L" ? "Lakh (1,00,000)" : st.unit === "C" ? "Crore (1,00,00,000)" : "Rs") + " · change them under Filters > Values / Qty";
      },
      sortRe: /^x_val$/, notBuilt: "The deleted PO lines have not loaded yet - they refresh every morning.",
      presetLabels: { store: "SEG › DIV › SUB-DIV › MAJ-CAT", product: "Vendor / PO / ageing" },
      searchPh: "Jump to PO, vendor, maj-cat, article…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "Deleted lines", "Deleted value", "Re-raised", "Not re-raised value"],
      tiles: function (v, ready) {
        var pc = v.T_LINES ? Math.round(Number(v.T_RR || 0) * 100 / Number(v.T_LINES)) + "% of lines" : "";
        return [asOfTile(ready, "Last delete " + ((ready && ready.as_of) || "")),
          { k: "Deleted lines", v: M.fmt(v.T_LINES, "int"), s: "PO lines" },
          { k: "Deleted value", v: cr(v.T_VAL), s: "at PO rate" },
          { k: "Re-raised", v: M.fmt(v.T_RR, "int"), s: pc },
          { k: "Not re-raised value", v: cr(v.T_NRV), s: "lost from the plan" }];
      },
      init: function (st, LV) {
        st.view = "detail"; st.gmode = "filter"; st.levels = ["SEGMENT", "DIVISION", "SUB_DIVISION"].filter(function (k) { return LV[k]; });
        st.sort = "x_val"; st.desc = true; st.qunit = "K"; st.unit = "L"; st.tfmt = { u: "", d: "", all: false };
      }
    });
    P.olLeft = true; P.fitAlways = true; P.head2 = true; P.crosshair = true; P.filterRow = true; P.dateTree = true; P.xlSame = true;
    P.navBtns = true; P.resetWidthBtn = true; P.xlTitle = "T&A-PO-DELETION-";
    Object.defineProperty(P, "stateKey", { get: function () { return "tnapodel2.state"; } });
    Object.defineProperty(P, "title", { get: function () { return "T&A PO DELETION - DETAILED"; } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_PO_DELETION"; } });
    register("tna-po-deletion", P);
  })();

  // ── AUDIT SCRAP SALE - SALES CONSILDATE Excel grid (02-Dec-2026, Pinku: "AUDIT SCRAP SALE REPORT in Excel format", chose
  // "Excel grid like T&A GRC"): the Audit SCRAP SALE REPORT sheet SALES CONSILDATE, one row per date x store x bill x article,
  // Excel column names (DATE .. VALUE), qty in pieces and value in Rs as in the Excel. Server pulse/modules/mis_audit_scrap_explorer.py
  // over PULSE.V_AUDIT_SCRAP_SALE_CONSOLIDATE. Shown in report a60d93aa tab "Bill detail (Excel)" by assets/pulse-scrapgrid.js.
  // Same look as the PO deletion grid (navy headings, yellow TOTAL / SUB TOTAL) - the page sets data-srmgrc for that CSS.
  (function () {
    if (/^\/mis\/audit-scrap-sale/.test(location.pathname)) document.documentElement.setAttribute("data-srmgrc", "1");
    function xlDate(v) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); return m ? m[3] + "-" + m[2] + "-" + m[1] : v; }
    var rs = function (v) { return "Rs " + Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 }); };
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/audit-scrap-sale", short: "Scrap sale", frozen0: "_d_BILL_DATE",
      dimFmt: { BILL_DATE: xlDate },
      dimNames: { BILL_DATE: "DATE", ST_CD: "ST_CD", ST_NM: "ST_NM", BILL_NO: "BILL_NO", ART_DES: "ART_DES", BILL_TYPE: "BILL_TYPE" },
      stickyHScroll: true, autoFit: true, fullGrid: true, noticeTip: true, totalRows: true, unitNote: false,
      storeH: ["COMPANY", "ZONE", "REG", "ST"], storeAttrH: [],
      prodH: ["DATE", "ART", "BILL_TYPE", "BILL"], attrH: [],
      storePill: "Store", prodPill: "Date / article", wideDims: ["ST_NM", "ART_DES"],
      sub: "Audit SCRAP SALE REPORT - sheet SALES CONSILDATE: scrap article POS bill lines of the current month (1st to yesterday). Returns are negative.",
      grain: "bill x article", allName: "all scrap bill lines", rowLabel: "bill lines",
      quickF: ["ZONE", "REG", "ST", "DATE", "ART", "BILL_TYPE"],
      fmtOver: { x_val: "v" },
      qtyUnit: true, qtyIds: ["x_qty"],
      sortRe: /^x_val$/, notBuilt: "No scrap bill lines yet this month - the data starts from the 1st (yesterday's bills load every morning).",
      presetLabels: { store: "ZONE › REG › STORE", product: "Date / article / bill" },
      searchPh: "Jump to store, article, bill no…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "Scrap sale value", "Scrap sale qty", "Bills", "Stores"],
      tiles: function (v, ready) {
        return [asOfTile(ready, "Bills up to " + ((ready && ready.as_of) || "")),
          { k: "Scrap sale value", v: rs(v.T_VAL), s: "returns negative" },
          { k: "Scrap sale qty", v: M.fmt(v.T_QTY, "num"), s: M.fmt(v.T_LINES, "int") + " POS lines" },
          { k: "Bills", v: M.fmt(v.T_BILLS, "int"), s: "with a scrap article" },
          { k: "Stores", v: M.fmt(v.T_ST, "int"), s: "with scrap sale" }];
      },
      init: function (st, LV) {
        st.view = "detail"; st.gmode = "filter"; st.levels = ["ZONE", "REG", "ST"].filter(function (k) { return LV[k]; });
        st.sort = "x_val"; st.desc = true; st.qunit = "1"; st.unit = "1"; st.tfmt = { u: "", d: "", all: false }; st.heat = false;   // plain cells as in the Excel
      }
    });
    P.olLeft = true; P.fitAlways = true; P.head2 = true; P.crosshair = true; P.filterRow = true; P.dateTree = true; P.xlSame = true;
    P.navBtns = true; P.resetWidthBtn = true; P.xlTitle = "AUDIT-SCRAP-SALE-REPORT-SALES-CONSILDATE-";
    Object.defineProperty(P, "stateKey", { get: function () { return "auditscrap2.state"; } });
    Object.defineProperty(P, "title", { get: function () { return "AUDIT SCRAP SALE REPORT - SALES CONSILDATE"; } });
    Object.defineProperty(P, "stem", { get: function () { return "AUDIT_SCRAP_SALE"; } });
    register("audit-scrap-sale", P);
  })();

  // ── T&A GAP REPORT - FUNCTION WISE (28-Nov-2026, Pinku: "same like the T&A - GRC PEND PO WISE grid"): the Excel
  // 'TNA - GAP REPORT PARAMETER FOR ALL COMPANY' (S.NO .. RCA(HL), 29 parameters, TTL + degree ranges, COUNT = POs, QTY) from
  // the GRC pending master. Server pulse/modules/mis_tna_gap_explorer.py over PULSE.V_BI_TNA_GAP_PARAM. Same Excel grid
  // options as T&A GRC PEND; Excel colours (light-blue headings, peach TOTAL rows); rows in the Excel's order (ROW ORD, hidden).
  (function () {
    if (!document.getElementById("tnagapx-css")) document.head.appendChild(el("style", { id: "tnagapx-css",
      text:
        "html[data-tnagapx] table.sx thead th{background:#DDEBF7!important;color:#000!important;border-color:#A6A6A6!important;font-weight:700}" +
        "html[data-tnagapx] table.sx thead th .nm,html[data-tnagapx] table.sx thead th .ic button{color:#000!important}" +
        "html[data-tnagapx] table.sx thead th.grp{background:#BDD7EE!important;color:#000!important;letter-spacing:.3px}" +
        "html[data-tnagapx] table.sx thead tr.sx-olr th{background:var(--surface)!important}" +
        "html[data-tnagapx] table.sx tr.sx-tot td{background:#FCE4D6!important;color:#000;font-weight:700}" +
        "html[data-tnagapx] table.sx tbody td{border-color:#BFBFBF!important;font-weight:700}" +
        "html[data-tnagapx] table.sx tbody tr.tgx-ttl td{border-top:1.5px solid #595959!important}" }));
    if (/^\/mis\/tna-gap-explorer/.test(location.pathname)) document.documentElement.setAttribute("data-tnagapx", "1");
    // a parameter's TTL row (S.NO filled) gets a dark top rule, as the Excel's blocks
    function markTtl() {
      var t = document.querySelector("table.sx"); if (!t || !t.tBodies[0]) return;
      var ks = [].map.call(t.querySelectorAll("colgroup col"), function (c) { return c.getAttribute("data-k"); });
      var i = ks.indexOf("_d_X_SNO"); if (i < 0) return;
      [].forEach.call(t.tBodies[0].rows, function (tr) {
        if (tr.classList.contains("sx-afr") || tr.classList.contains("sx-tot") || tr.cells.length !== ks.length) return;
        tr.classList.toggle("tgx-ttl", String(tr.cells[i].textContent).trim() !== "");
      });
      rowFold(t, i, ks.length);
      gapLinks(t, ks, i);
    }
    // 02-Dec-2026 (Pinku: "click the summary report -> open that parameter's report in another tab; a range row like 1-5 opens
    // the same report on that range"): the HL column of parameters that have their own report holds the link (new tab):
    // every row shows "HL" (Pinku picture), the tooltip names the range (Pinku later: "keep the link in the HL column, not in range"). Range rows add &rng=<range> -> the report's grid opens with DEGREE RANGE = that range.
    // Preview: same gate as the row fold (RF_ALL / RF_PREVIEW).
    var GAP_RPT = { "1": "5f1258bd-4413-46aa-a6d9-92d3a264c292", "3": "30170ba2-08dd-4748-9816-e6b6871f13d9",
      "4": "9a9a29c4-3d12-4e1b-84cd-bf4aa538bf98", "19": "5bf7edc1-5341-4d44-bb7e-d795f8f2ab00",
      "20": "608f607e-ecb2-43bf-b2f6-9b94d01fe86b", "21": "6b156773-2cab-4bcd-8dac-e642d7aa65f7" };
    // 03-Dec-2026: #5-15 process-delay reports (drafts, tna-grc ?rpt= fabbook .. dcdel)
    GAP_RPT["5"] = "ac20a5fb-64c3-4566-a8a4-502ada7cddb9";
    GAP_RPT["6"] = "bc4bd1f4-1f12-468c-a179-9fbab8daf379";
    GAP_RPT["7"] = "8f9ddd41-17bf-49c2-98b1-6e97d0e49a16";
    GAP_RPT["8"] = "89caf6a5-3287-43d2-bce7-a6b976e1bc6b";
    GAP_RPT["9"] = "f32e847f-73b1-4991-b9e3-ef6030bce5d2";
    GAP_RPT["10"] = "8eb6bb59-05b4-493c-b92d-4fa5fa6c6817";
    GAP_RPT["11"] = "d369ceba-b99d-42ac-93c8-eb4d2ecbba11";
    GAP_RPT["12"] = "355ffa06-e86d-4ca0-97c0-0e72f55a89e7";
    GAP_RPT["13"] = "e46f1719-d6c1-415d-9519-d5a605797f52";
    GAP_RPT["14"] = "076850bf-f2c5-4c14-ba8d-30ab62bb8d8e";
    GAP_RPT["15"] = "3c16fbf4-6455-4a56-8f3f-647553605838";
    // 04-Dec-2026: #28 / #29 INITIAL DELIVERY VS ACTUAL DELIVERY - one report (tna-grc ?rpt=intdel), the row picks the side
    GAP_RPT["28"] = "47296f9c-2eaa-450e-a87e-cbee62c9824f";
    GAP_RPT["29"] = "47296f9c-2eaa-450e-a87e-cbee62c9824f";
    var GAP_Q = { "28": "std=lt5", "29": "std=gt10" };
    function gapLinks(t, ks, i) {
      if (!rfOn()) return;
      var ih = ks.indexOf("_d_HL"), ir = ks.indexOf("_d_XL_RANGE"), n = ks.length, cur = null;
      if (ih < 0 || ir < 0) return;
      [].forEach.call(t.tBodies[0].rows, function (tr) {
        if (tr.classList.contains("sx-afr") || tr.classList.contains("sx-tot") || tr.cells.length !== n) return;
        if (tr.classList.contains("tgx-ttl")) cur = String(tr.cells[i].textContent).trim();
        var rid = cur !== null && GAP_RPT[cur]; if (!rid) return;
        var ttl = tr.classList.contains("tgx-ttl"), rv = String(tr.cells[ir].textContent).trim(), rg = !ttl && rv && rv !== "TTL";
        var qs = [GAP_Q[cur], rg ? "rng=" + encodeURIComponent(rv) : ""].filter(Boolean).join("&");
        var url = location.origin + "/reports/dynamic/" + rid + (qs ? "?" + qs : "");
        var txt = "HL", td = tr.cells[ih], a = td.querySelector("a.tgx-lnk");
        if (a) { if (a.href !== url) a.href = url; if (a.textContent !== txt) a.textContent = txt; return; }
        a = document.createElement("a"); a.className = "tgx-lnk"; a.href = url; a.target = "_blank"; a.rel = "noopener"; a.setAttribute("data-ro-ok", "1");
        a.title = "Open " + (rg ? "the report on DEGREE RANGE " + rv : "the report") + " in a new tab"; a.textContent = txt;
        td.textContent = ""; td.appendChild(a);
      });
    }
    // 02-Dec-2026 (Pinku picture: degree range rows "collapse, open when the user clicks anywhere in the row"): a parameter's
    // range rows are folded under its TTL row; one click anywhere on the TTL row opens / closes them (cell click still selects,
    // double-click still drills). Open parameters are remembered per viewer. Only while rows are in Excel order (TTL S.NO
    // ascending, i.e. sorted by ROW ORD) - any other sort shows every row. RF_ALL = false: preview, only viewers matching
    // RF_PREVIEW see it; true = everyone.
    var RF_ALL = true, RF_PREVIEW = /pinku/i,   /* 04-Dec-2026 Pinku: "visible every user" */ rfMe = null, rfOpen = {}, RF_KEY = "tnagapx1.rowopen";
    try { rfOpen = JSON.parse(localStorage.getItem(RF_KEY) || "{}") || {}; } catch (e) { rfOpen = {}; }
    function rfOn() {
      if (RF_ALL) return true;
      if (rfMe === null) {
        rfMe = "?";
        fetch("/api/v1/me", { credentials: "include" }).then(function (r) { return r.json(); })
          .then(function (j) { rfMe = String((j && j.user && j.user.display_name) || ""); markTtl(); }, function () { rfMe = ""; });
      }
      return rfMe !== "?" && RF_PREVIEW.test(rfMe);
    }
    function rowFold(t, i, n) {
      var on = rfOn(), rows = [].filter.call(t.tBodies[0].rows, function (tr) {
        return !tr.classList.contains("sx-afr") && !tr.classList.contains("sx-tot") && tr.cells.length === n; });
      if (on) {   // Excel order only: TTL S.NO numbers never go down
        var last = -1; rows.forEach(function (tr) { if (!tr.classList.contains("tgx-ttl")) return;
          var v = parseFloat(tr.cells[i].textContent); if (isNaN(v) || v < last) on = false; else last = v; });
      }
      var cur = null, par = null;
      rows.forEach(function (tr) {
        if (tr.classList.contains("tgx-ttl")) {
          cur = String(tr.cells[i].textContent).trim(); par = tr;
          tr.classList.remove("tgx-fold"); tr.cells[i].classList.remove("tgx-tog"); tr.removeAttribute("data-tgk");
          if (tr.style.display === "none") tr.style.display = "";
          return;
        }
        var hide = on && cur !== null && !rfOpen[cur];
        if (tr.style.display !== (hide ? "none" : "")) tr.style.display = hide ? "none" : "";
        if (on && par && cur !== null) {
          par.classList.add("tgx-fold"); par.classList.toggle("tgx-open", !!rfOpen[cur]);
          par.cells[i].classList.add("tgx-tog"); par.setAttribute("data-tgk", cur);
        }
      });
    }
    if (/^\/mis\/tna-gap-explorer/.test(location.pathname)) {
      document.head.appendChild(el("style", { text:
        "html[data-tnagapx] table.sx tbody tr.tgx-fold{cursor:pointer}" +
        "html[data-tnagapx] table.sx tbody tr.tgx-fold:hover td{background:#F2F7FC!important}" +
        "html[data-tnagapx] table.sx tbody td.tgx-tog::before{content:'+';display:inline-block;width:13px;height:13px;line-height:11px;" +
        "margin-right:5px;border:1px solid #595959;border-radius:2px;font-size:11px;font-weight:700;text-align:center;vertical-align:1px;background:#fff;color:#000}" +
        "html[data-tnagapx] table.sx tbody tr.tgx-open td.tgx-tog::before{content:'\\2212'}" +
        "html[data-tnagapx] table.sx tbody a.tgx-lnk{color:#0563C1;text-decoration:underline;cursor:pointer}" +
        "html[data-tnagapx] table.sx tbody a.tgx-lnk{white-space:nowrap;font-size:11px}" +
        "html[data-tnagapx] table.sx tbody a.tgx-lnk:hover{color:#033E8C}" }));
      document.addEventListener("click", function (e) {
        var tr = e.target && e.target.closest && e.target.closest("table.sx tbody tr.tgx-fold");
        if (!tr || e.target.closest("input,button,select,a,textarea")) return;
        if (window.getSelection && String(window.getSelection()).length > 1) return;   // text being selected, not a click
        var k = tr.getAttribute("data-tgk"); if (!k) return;
        if (rfOpen[k]) delete rfOpen[k]; else rfOpen[k] = 1;
        try { localStorage.setItem(RF_KEY, JSON.stringify(rfOpen)); } catch (x) { /* private window */ }
        markTtl();
      });
    }
    if (window.MutationObserver && /^\/mis\/tna-gap-explorer/.test(location.pathname)) {
      var tq = null; new MutationObserver(function () { clearTimeout(tq); tq = setTimeout(markTtl, 80); }).observe(document.body, { childList: true, subtree: true });
    }
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/tna-gap-explorer", short: "T&A Gap Report", frozen0: "_d_X_SNO",
      stickyHScroll: true, autoFit: true, fullGrid: true, noticeTip: true, totalRows: true, unitNote: false,
      dividerBefore: ["x_cnt"],
      storeH: ["COMPANY", "PARAMETER", "DEGREE_RANGE", "VENDOR", "PO"], storeAttrH: ["SUBJECT", "TA_NAME", "ZONE_HEAD", "PO_TYPE", "CRNT_STAT"],
      prodH: ["SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"], attrH: [],
      storePill: "Parameter", prodPill: "Division", wideDims: ["X_PARAM", "X_SUBJ"],
      sub: "T&A gap report function wise (same as the Excel 'TNA - GAP REPORT PARAMETER FOR ALL COMPANY'): per gap parameter the TTL and its degree ranges, COUNT = POs, QTY = pending qty, from the GRC pending master (latest snapshot).",
      grain: "row", allName: "all parameters", rowLabel: "rows",
      quickF: ["PARAMETER", "DEGREE_RANGE", "VENDOR", "SEGMENT", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY", "TA_NAME", "ZONE_HEAD"],
      sortRe: /^x_cnt$/, notBuilt: "The T&A gap table has not been built yet.",
      presetLabels: { store: "Parameter › Degree range › Vendor › PO", product: "SEG › DIV › SUB-DIV › MAJ-CAT" },
      searchPh: "Jump to vendor, PO, parameter…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "POs with a gap", "Gap qty", "Gap value", "Vendors"],
      tiles: function (v, ready) {
        return [asOfTile(ready, "GRC pending master " + ((ready && ready.finished_at) || "")),
          { k: "POs with a gap", v: M.fmt(v.T_PO, "int"), s: "distinct POs" },
          { k: "Gap qty", v: M.fmt(v.T_QTY, "int"), s: "pcs, each PO line once" },
          { k: "Gap value", v: "Rs " + M.compact(v.T_VAL), s: "each PO line once" },
          { k: "Vendors", v: M.fmt(v.T_VND, "int"), s: "with a gap" }];
      },
      init: function (st, LV) {
        st.view = "detail"; st.gmode = "filter"; st.levels = ["PARAMETER", "DEGREE_RANGE", "VENDOR"].filter(function (k) { return LV[k]; });
        st.sort = "_d_ROW_ORD"; st.desc = false; st.hid = { "_d_ROW_ORD": 1 }; st.tfmt = { u: "", d: "", all: false };
      }
    });
    P.olLeft = true; P.fitAlways = true; P.head2 = true; P.crosshair = true; P.filterRow = true; P.xlSame = true;
    P.navBtns = true; P.resetWidthBtn = true; P.xlTitle = "TNA-GAP-REPORT-FUNCTION-WISE-RPT-HL-";
    // 04-Dec-2026 (review with Yogi ji: "subtotal and total rows update"): the server QTY now counts each PO line once in any
    // group, so TOTAL / SUB TOTAL show QTY on screen (was blank). The Excel download writes its TOTAL rows as SUM formulas over
    // the rows (TTL + range rows -> double count), so there COUNT / QTY totals stay blank (P.xlNoTotRe: download only).
    // 04-Dec-2026: PREVIEW only (tnaPv) - with it the page reads the preview API (server EXP_PV: QTY (000), each PO line
    // once, totals); everyone else reads the live API (COUNT + QTY in pieces, as before 03-Dec).
    Object.defineProperty(P, "xlNoTotRe", { get: function () { return tnaPv() ? /^x_(cnt|qty)$/ : undefined; } });
    // live viewers: QTY of all rows adds the same PO line under several parameters - TOTAL / SUB TOTAL left blank (as before)
    Object.defineProperty(P, "noTotRe", { get: function () { return tnaPv() ? undefined : /^x_qty$/; } });
    Object.defineProperty(P, "api", { get: function () { return "/api/v1/mis/tna-gap-explorer" + (tnaPv() ? "-pv" : ""); } });
    // 02-Dec-2026 (Pinku picture "remove this" = ROW ORD column showing): ROW ORD is only the Excel row order (grid still sorts
    // by it) - hidden on every open, also for viewers whose saved view showed it (init's st.hid ran only on a fresh state)
    P.forceHid = function () { return { _d_ROW_ORD: 1 }; };
    // ... ROW_ORD is the grid's row key (grain = a drill column, c.gb), and drill columns always show unless P.gbFree - so
    // gbFree on for this grid: only ROW_ORD is in st.hid (forceHid); other drill columns stay unless a viewer hides them
    P.gbFree = function () { return true; };
    // 01-Dec-2026 (KEY PARAMETERS report b165771b embeds this grid locked to 5 parameters): ?sk=<key> in the frame address
    // keeps that embed's saved view apart from the main gap report's; report slicers arrive by P.extFilters (S.NO -> PARAMETER)
    P.extFilters = { s_no: "PARAMETER", seg: "SEGMENT", division: "DIVISION", sub_div: "SUB_DIVISION", maj_cat: "MAJOR_CATEGORY", vendor: "VENDOR",
      ta_name: "TA_NAME", zone_head: "ZONE_HEAD", po_type: "PO_TYPE", crnt_stat: "CRNT_STAT", xl_subject: "SUBJECT" };
    Object.defineProperty(P, "stateKey", { get: function () { var k = (/[?&]sk=([a-z0-9]{1,20})/i.exec(location.search) || [])[1]; return "tnagapx1.state" + (k ? "." + k : ""); } });
    Object.defineProperty(P, "title", { get: function () { return "GAP REPORTS - FUNCTION WISE - RPT HL"; } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_GAP_REPORT_FUNCTION_WISE"; } });
    register("tna-gap-explorer", P);
  })();

  // ── T&A GRC PEND DASHBOARDS (19-Nov-2026, phase 2): the grouped tabs of the V2Pulse report b7398d21 as Excel-style
  // drill-downs (Grand total, a sub-total per group). Server pulse/modules/mis_tna_grc_dsbd.py. Views (?rpt=): each tab
  // opens with its own rows (levels) and its own columns (a preset's own columns, from the report's settings).
  (function () {
    var RPT = {
      rows: { t: "ROWS BY", lv: ["DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"] },
      div: { t: "DIV_DSBD", lv: ["SEG_DIV"] },
      subdiv: { t: "SB-DIV DSBD", lv: ["SUB_DIVISION"] },
      majcat: { t: "MAJ-CAT", lv: ["MAJOR_CATEGORY"] },
      vd: { t: "VD DSBD", lv: ["VENDOR_CODE"] },
      rtng: { t: "RTNG DSBD", lv: ["RTNG_STEP"] },
      majrtng: { t: "MAJ-RTNG", lv: ["MAJOR_CATEGORY", "EXF_MTH", "STATUS"] } };
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : "div"; }
    var P = Object.assign({}, SHARED, {
      api: "/api/v1/mis/tna-grc-dsbd", short: "T&A GRC dashboards",
      drill: true, drillOpenAll: true, drillRollup: true, noticeTip: true, stickyHScroll: true, autoFit: true, fullGrid: true, unitNote: true,
      unitText: function () { return "Units: Qty in 000 (thousands of pieces) · Value in Lakh (1,00,000) · NO. OF PO = PO lines · as in the T&A GRC-PEND report"; },
      storeH: ["COMPANY", "DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY"], storeAttrH: [], prodH: ["SEG_DIV", "MC_DESC"],
      attrH: ["VENDOR_CODE", "RTNG_STEP", "EXF_MTH", "STATUS", "SITE", "PO_TYPE", "SEASON", "TA_OWNER", "ZONE_HEAD", "DOC_DT", "EX_FACTORY_DT", "GRC_DEL_DT"],
      storePill: "Division", prodPill: "Category", wideDims: ["VENDOR_NAME"],
      sub: "T&A GRC pending dashboards: every GRC-pending PO line of the T&A report added up by the tab's rows - pending, overageing >3 / >7 / >15 days, PO raised and GRC done; qty in 000, value in lakh. From Snowflake, refreshed every morning with the T&A report.",
      grain: "group", allName: "all GRC-pending PO lines", rowLabel: "Rows",
      gbyNames: { SEG_DIV: "SEG / DIV", VENDOR_CODE: "Vendor", RTNG_STEP: "Routing step", EXF_MTH: "Ex-factory month", STATUS: "Crnt stat" },
      quickF: ["DIVISION", "SUB_DIVISION", "MAJOR_CATEGORY", "SEASON", "VENDOR_CODE", "STATUS", "DOC_DT", "EX_FACTORY_DT", "GRC_DEL_DT"],
      sortRe: /^line_f$/, notBuilt: "The T&A report for today has not loaded yet - it is built every morning.",
      presetLabels: { store: "Division: Div › Sub-div › Maj-cat", product: "Vendor" },
      searchPh: "Jump to vendor, maj-cat, sub-div, routing step…",
      rebuildTitle: "", rebuildAsk: ["", ""],
      tileKeys: ["As of", "Lines (NO. OF PO)", "Pending qty (000)", "Pending value (Rs lakh)", "Overageing >3D lines"],
      tiles: function (v, ready, name) {
        return [asOfTile(ready, "T&A GRC pending report"),
          { k: "Lines (NO. OF PO)", v: M.fmt(v.T_LINES, "int"), s: name },
          { k: "Pending qty (000)", v: M.fmt(v.T_Q, "int"), s: "thousand pieces" },
          { k: "Pending value (Rs lakh)", v: M.fmt(v.T_V, "int"), s: "Rs lakh" },
          { k: "Overageing >3D lines", v: M.fmt(v.T_O3, "int"), s: "PO lines over 3 days" }];
      },
      init: function (st, LV, meta) {
        var lv = RPT[rk()].lv.filter(function (k) { return LV[k]; });
        if (!lv.length) return;
        st.levels = lv.slice(); st.view = "detail"; st.gmode = "drill"; st.dgk = lv.slice();
        st.sort = "_lv_" + lv[0]; st.desc = false;
        var cols = ((meta && meta.config && meta.config.tabs) || {})[rk()];
        if (cols && cols.length) st.pcols = cols.slice();          // the tab's own columns (from the report's settings)
      }
    });
    Object.defineProperty(P, "leadDims", { get: function () { return rk() === "rtng" ? ["DEPT", "SUB_DEPT"] : []; } });
    Object.defineProperty(P, "drillOpenTo", { get: function () { return rk() === "majrtng" ? 1 : 0; } });   // ~4,700 rows: maj-cats folded
    Object.defineProperty(P, "stateKey", { get: function () { return "tnagrcd1.state." + rk(); } });
    Object.defineProperty(P, "title", { get: function () { return "T&A GRC PEND - " + RPT[rk()].t; } });
    Object.defineProperty(P, "stem", { get: function () { return "TNA_GRC_" + rk().toUpperCase(); } });
    register("tna-grc-dsbd", P);
  })();

  // ── ALLOCATION EXPLORERS (13-Nov-2026, user: "these tools also i need in the excel layout in allocation reports"): the 30
  // V2Pulse allocation reports, each as an explorer on this page (?rpt=<report code>); server pulse/modules/mis_alc_explorers.py,
  // API /api/v1/mis/alc-x/<code>. The rows are the reports' own; the ARS session dropdown is the engine's PICK.
  (function () {
    // EMBED (13-Nov-2026): opened inside the V2Pulse report page (?embed=1) - no MIS menu, masthead crumbs or assistant
    if (/\bembed=1\b/.test(location.search) && /^\/mis\/alc-explorer/.test(location.pathname)) {
      document.documentElement.classList.add("mis-embed");
      document.head.appendChild(el("style", { text: "html.mis-embed .side,html.mis-embed .mast-top,html.mis-embed #pa-root,html.mis-embed .title-row .sub{display:none!important}" +
        "html.mis-embed .app{grid-template-columns:minmax(0,1fr)!important}html.mis-embed .mast-in{padding-top:8px!important;padding-bottom:8px!important}html.mis-embed .content{padding:8px 10px 16px!important}" }));
    }
    var RPT = {"alc-gap-cm10-latest":{"t":"BGT-DISP VS ALC-DISP","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C10","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MAJ-CAT","C05":"SSN","C10":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm11-latest":{"t":"PACK-SIZE GAP","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C06","C07","C11","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB-DIV","C04":"MAJ_CAT","C05":"SSN","C06":"MJ-STS","C07":"SZ-APP","C11":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-sm03-latest":{"t":"EXCESS ALC @ ST-MJ LEVEL","st":["C01"],"pr":["C04","C05","C06","C07"],"at":["C02","C03","C08","C18","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-NM","C04":"SEG","C05":"DIV","C06":"SUB DIV","C07":"MJ","C08":"SSN","C18":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-sm05-latest":{"t":"ST-MAJ_CAT FR% (H OR L)","st":["C01"],"pr":["C04","C05","C06","C07"],"at":["C02","C03","C08","C12","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-NM","C04":"SEG","C05":"DIV","C06":"SUB DIV","C07":"MJ","C08":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-st03-latest":{"t":"ZERO ALC IN SCHEDULE ST","st":["C05","C01"],"pr":[],"at":["C02","C03","C04","C12","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-OP-DT","C04":"ST-NM","C05":"RDC","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-allvar-gm":{"t":"MR-ST-MJ-ALL-VAR-ALC-GAP-REPORT (ALL SEG)","st":["C_D","C_A"],"pr":["C_F","C_G","C_H","C_I","C_P"],"at":["REPORT_DATE","C_B","C_C","C_E","C_J","C_L","C_N","C_O","C_R","C_S","C_T","C_U","C_V","C_W","C_X","C_AH","C_AU","C_AV","C_AW","C_AX","C_AZ","C_BA","C_BB"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"ST-CD","C_B":"ST STAT","C_C":"ST-NM","C_D":"RDC CD","C_E":"RDC NM","C_F":"SEG","C_G":"DIV","C_H":"SUB DIV","C_I":"MJ","C_J":"SSN","C_L":"GEN-DESC","C_N":"VAR ART-DESC","C_O":"SZ","C_P":"CLR","C_R":"RNG SEG","C_S":"RNG SEG (MERGE)","C_T":"FAB MAIN MVGR-1","C_U":"FAB MAIN MVGR-2","C_V":"ART TYP (LISTING)","C_W":"ART TYP (FINAL)","C_X":"HOW0.35","C_AH":"OVER AGING STK-Q","C_AU":"BGT-SZ COUNT","C_AV":"SZ COUNT (WITH-MSA)","C_AW":"AW","C_AX":"ALLOC WAVE","C_AZ":"ALLOC STATUS","C_BA":"ALLOC REMARKS","C_BB":"SKIP REASON"},"f0":"_d_C_A"},"alc-gap-st01-latest":{"t":"ST-ONE-LINER FR% (H OR L)","st":["C01"],"pr":[],"at":["C02","C03","C04","C10","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-OP-DT","C04":"ST-NM","C10":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-sm04-latest":{"t":"MSA STK AVAILABLE VS STORE SHORT (ST-MJ)","st":["C01"],"pr":["C04","C05","C06","C07"],"at":["C02","C03","C08","C13","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-NM","C04":"SEG","C05":"DIV","C06":"SUB DIV","C07":"MJ","C08":"SSN","C13":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm01-latest":{"t":"ZERO ALLOCATION GAP REPORT (MAJ-CAT)","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-genclr-gm":{"t":"MR-ST-MJ-GEN-CLR-ALC-GAP-REPORT (ALL SEG)","st":["C_D","C_A"],"pr":["C_F","C_G","C_H","C_I","C_N"],"at":["REPORT_DATE","C_B","C_C","C_E","C_K","C_M","C_P","C_Q","C_R","C_S","C_T","C_U","C_V","C_Y","C_Z","C_AK","C_BF","C_BI","C_EG","C_EH","C_EI","C_W","C_EJ","C_EL","C_EN","C_EO","C_EP"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"ST-CD","C_B":"ST STAT","C_C":"ST-NM","C_D":"RDC CD","C_E":"RDC NM","C_F":"SEG","C_G":"DIV","C_H":"SUB DIV","C_I":"MJ","C_K":"SSN","C_M":"GEN-DESC","C_N":"CLR","C_P":"RNG SEG","C_Q":"RNG SEG (MERGE)","C_R":"FAB MAIN MVGR-1","C_S":"FAB MAIN MVGR-2","C_T":"FIT","C_U":"ALC GRID","C_V":"ART TYP (LISTING)","C_Y":"LAST AGING","C_Z":"HOW0.35","C_AK":"OVER AGING STK-Q","C_BF":"COL-GEN SZ","C_BI":"BI","C_EG":"LISTED REASON","C_EH":"ALLOC REASON","C_EI":"ALLOC REMARKS","C_W":"ART TYP (FINAL)","C_EJ":"GAP (HOLD-Q)","C_EL":"LISTING GAP","C_EN":"ALC-Q GAP","C_EO":"PARTIAL ALC DONE","C_EP":"I-ROD GAP"},"f0":"_d_C_A"},"alc-gap-cm09-latest":{"t":"MSA AVAILABLE BUT DISP NOT GIVEN","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C08","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C08":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm02-latest":{"t":"ZERO OR LOW MSA","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-gc02-latest":{"t":"LOW MSA-Q, ALC NOT DONE (MJ-RDC WISE)","st":["C15"],"pr":["C01","C02","C03","C04","C06"],"at":["C05","C07","C14","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"GEN","C06":"CLR","C07":"SSN","C14":"GAP","C15":"RDC","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-sm01-latest":{"t":"DISPLAY NOT MADE BUT ALC DONE (ST-MJ)","st":["C01"],"pr":["C04","C05","C06","C07"],"at":["C02","C03","C08","C11","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-NM","C04":"SEG","C05":"DIV","C06":"SUB DIV","C07":"MJ","C08":"SSN","C11":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-gc01-latest":{"t":"HIGH MSA","st":["C10"],"pr":["C01","C02","C03","C04","C07"],"at":["C05","C06","C09","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C06":"GEN","C07":"CLR","C09":"GAP","C10":"RDC","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-sm02-latest":{"t":"DISP VS ACC-DENSITY","st":["C01"],"pr":["C04","C05","C06","C07"],"at":["C02","C03","C08","C12","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-NM","C04":"SEG","C05":"DIV","C06":"SUB DIV","C07":"MJ","C08":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-st04-latest":{"t":"DISP GIVEN BUT ALC NOT DONE","st":["C01"],"pr":[],"at":["C02","C03","C04","C07","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-OP-DT","C04":"ST-NM","C07":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm08-latest":{"t":"HOLD MSA GAP","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C11","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C11":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-st02-latest":{"t":"INSTALLED VS ALLOCATION GND","st":["C01"],"pr":[],"at":["C02","C03","C04","C08","RUN_DATE"],"dn":{"C01":"ST-CD","C02":"ST-STAT","C03":"ST-OP-DT","C04":"ST-NM","C08":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm07-latest":{"t":"HOLD GAP","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm06-latest":{"t":"UN-PROC-GRT VS CO-SHORT","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-gap-cm05-latest":{"t":"PROC-GRT VS CO-SHORT","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-st-mj-latest":{"t":"MR-ST-MJ-ALC 02-ST-MJ (ARS runs, by report date)","st":["RDC_NM","ST_CD"],"pr":["SEG","DIV","SUB_DIV","MJ"],"at":["REPORT_DATE","ST_STAT","ST_NM","HUB","MJ_STAT","SSN","ST_PIC","SCHLD_ST","PUJA_ST","PUJA_MJ","ALC_FREQ","ST_CD_MJ","PUJA_ST_PUJA_MJ","GAP_ST_MJ_ALC_CHECK","GAP_EXC_ALC_ST_MJ","GAP_MSA_VS_ST_SHORT","GAP_DISP0_ALC_DONE","GAP_DISP_GIVEN_NO_ALC","GAP_RL_SHORT_NL_ALC","GAP_HOLD_ALC_CHECK","GAP_MBQ","GAP_DISP","REM","MTF_SSN","SZ_APPLICABLE"],"dn":{"REPORT_DATE":"REPORT DATE","ST_CD":"ST-CD","ST_STAT":"ST STAT","ST_NM":"ST-NM","RDC_NM":"RDC NM","HUB":"HUB","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MJ":"MJ","MJ_STAT":"MJ STAT (ACT/INACT)","SSN":"SSN","ST_PIC":"ST PIC","SCHLD_ST":"SCHLD ST","PUJA_ST":"PUJA ST","PUJA_MJ":"PUJA MJ","ALC_FREQ":"ALC FREQ","ST_CD_MJ":"ST-CDMJ","PUJA_ST_PUJA_MJ":"PUJA ST PUJA MJ","GAP_ST_MJ_ALC_CHECK":"ST-MJ ALC-CHECK","GAP_EXC_ALC_ST_MJ":"EXC-ALC ST-MJ","GAP_MSA_VS_ST_SHORT":"MSA STK AVAILABLE VS ST-SHORT (ST_MAJ)","GAP_DISP0_ALC_DONE":"DISP=0 & ALC DONE","GAP_DISP_GIVEN_NO_ALC":"DISP GIVEN & ALC NOT DONE","GAP_RL_SHORT_NL_ALC":"RL SHORT BUT NL ALC DONE","GAP_HOLD_ALC_CHECK":"HOLD ALC CHECK","GAP_MBQ":"MBQ GAP","GAP_DISP":"DISP GAP","REM":"REM","MTF_SSN":"SSN (MTF)","SZ_APPLICABLE":"SZ APPLICABLE"},"f0":"_d_ST_CD"},"alc-gap-cm03-latest":{"t":"MSA STK AVAILABLE VS NO ALC (CO_MAJ)","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C12","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C12":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-mrst-div-summary-latest":{"t":"MR-ST-MJ-ALC-GAP-REPORT DIV-SUMMARY (ARS runs, by report date)","st":[],"pr":["C_A","C_B"],"at":["REPORT_DATE","C_C","C_D","C_L","C_M","C_U","C_V","C_AD","C_AE","C_AM","C_AN","C_AV","C_AW","C_BE","C_BF"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"SEG","C_B":"DIV","C_C":"BGT DISP","C_D":"BGT MBQ","C_L":"BGT DISP","C_M":"BGT MBQ","C_U":"BGT DISP","C_V":"BGT MBQ","C_AD":"BGT DISP","C_AE":"BGT MBQ","C_AM":"BGT DISP","C_AN":"BGT MBQ","C_AV":"BGT DISP","C_AW":"BGT MBQ","C_BE":"BGT DISP","C_BF":"BGT MBQ"},"f0":"_d_C_A"},"alc-gap-cm04-latest":{"t":"GRT STOCK AVAILABLE BUT ST-SHORT (CO-MJ)","st":[],"pr":["C01","C02","C03","C04"],"at":["C05","C14","RUN_DATE"],"dn":{"C01":"SEG","C02":"DIV","C03":"SUB DIV","C04":"MJ","C05":"SSN","C14":"GAP","RUN_DATE":"RUN DATE"},"f0":"_d_C01"},"alc-mrst-st-cmd-latest":{"t":"MR-ST-MJ-ALC-GAP-REPORT 01-ST-ONE-LINER CMD (ARS runs, by report date)","st":["C_A"],"pr":[],"at":["REPORT_DATE","C_B","C_C","C_D","C_N","C_O","C_P","C_R","C_S","C_T","C_U","C_V","C_W","C_AE","C_AF","C_AJ","C_AK","C_BB","C_BE","C_BG","C_BK","C_CO","C_CQ","C_CR","C_CS","C_CU","C_DE","C_DF","C_DG","C_DK","C_DL","C_DM","C_DN","C_DO","C_DQ","C_DR","C_DS","C_DT","C_DU","C_DV","C_DX","C_DY","C_DZ","C_EB","C_EC","C_ED","C_EF","C_EG","C_EH","C_EI","C_EJ"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"ST-CD","C_B":"ST STAT","C_C":"ST OP DT","C_D":"ST-NM","C_N":"PUJA ST","C_O":"SCHLD ST","C_P":"ALC FREQ","C_R":"BGT GND","C_S":"ALC GND","C_T":"DIFF-Q","C_U":"DIFF-%","C_V":"INSTALL GND","C_W":"INT VS ALC  GND","C_AE":"0006 ACT STK","C_AF":"0017 ACT STK","C_AJ":"FRK (DH24)","C_AK":"KOL (DH24)","C_BB":"DC PEND-Q","C_BE":"BGT 'DISP-Q","C_BG":"ALC COVER DAYS","C_BK":"BGT (MBQ) ST-TTL","C_CO":"ST FR% W/O INTRA","C_CQ":"ST-STK W/O EXCESS STK","C_CR":"FR% W/O EXCESS STK","C_CS":"OVER AGING STK-Q","C_CU":"SHORT-Q AFTER ALC-BGT DISP","C_DE":"RL ALC-Q","C_DF":"RL ALC-Q (OPTION)","C_DG":"NL ALC-Q","C_DK":"RL- ART CNT","C_DL":"WRL- ART CNT","C_DM":"NL- ART CNT","C_DN":"MIX OPT CNT","C_DO":"TTL-ACT OPT CNT","C_DQ":"RL ALC CNT","C_DR":"RL ALC QTY","C_DS":"RL-VAR SHORT BTM-UP-Q","C_DT":"NL ALC CNT","C_DU":"NL ALC QTY","C_DV":"UN-LISTED OPT CNT","C_DX":"V02 (W/O HOLD)","C_DY":"OPT COUNT","C_DZ":"HOLD MSA-Q","C_EB":"REM MSA-Q","C_EC":"OPT","C_ED":"HOLD MSA-Q","C_EF":"0-90","C_EG":"91-180","C_EH":"181-360","C_EI":"360 ABOVE","C_EJ":"INT VS ALC GND"},"f0":"_d_C_A"},"alc-st-one-linear-gap":{"t":"ST-ONE LINEAR GAP","st":["C_A"],"pr":[],"at":["REPORT_DATE","C_B","C_D","GAP"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"ST-CD","C_B":"ST STAT","C_D":"ST-NM","GAP":"GAP"},"f0":"_d_C_A"},"alc-co-mj-option-gap":{"t":"CO-MJ OPTION GAP","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["SSN","MJ_STS","GAP","REPORT_DATE"],"dn":{"SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","SSN":"SSN","MAJ_CAT":"MAJ-CAT","MJ_STS":"MJ STS","GAP":"GAP","REPORT_DATE":"REPORT DATE"},"f0":"_d_SEG"},"alc-st-mj-option-gap":{"t":"ST MJ OPTION GAP","st":["ST_CD"],"pr":["SEG","DIV","SUB_DIV","MJ"],"at":["ST_NM","SSN","GAP","REPORT_DATE"],"dn":{"ST_CD":"ST-CD","ST_NM":"ST-NM","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MJ":"MJ","SSN":"SSN","GAP":"GAP","REPORT_DATE":"REPORT DATE"},"f0":"_d_ST_CD"},"alc-st-stk-vs-mis-st-stk":{"t":"ALC ST STK VS MIS ST STK","st":["ST_CD"],"pr":["SEG","DIV","SUB_DIV","MJ"],"at":["ST_NM","SSN","STOCK_DATE"],"dn":{"ST_CD":"ST-CD","ST_NM":"ST-NM","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MJ":"MJ","SSN":"SSN","STOCK_DATE":"STOCK DATE"},"f0":"_d_ST_CD"},"wm-zstodo5-do":{"t":"ZSTODO5 - STO / DO / TO list","st":["DC","HUB","STORE"],"pr":[],"at":["POST_DATE","POST_DAY","POST_MONTH","DAY_FLAG","POST_TIME","SOURCE","PORTAL_DO","DO_GROUP","STATUS","CREATED","STO","SAP_DO","SAP_TO","DO_DAY","DO_TIME","PGI_STATUS","PGI_DAY","PGI_AGEING","ISSUE_TYPE","ISSUE_BIN","ISSUE_ARTICLE","ISSUE_PLANT","SPLIT_DOS","SPLIT_BY","SAP_MESSAGE","POSTED_BY","PICKLIST_FILE","RUN_ID","BATCH","PICK_STATUS","PICKER","PICK_START","PICK_END","ONE_LINER","LAST_REFRESHED"],"dn":{"POST_DATE":"Post date","POST_DAY":"Post day","POST_MONTH":"Post month","DAY_FLAG":"Day flag","POST_TIME":"Post time","SOURCE":"Source","DC":"DC","HUB":"Hub","STORE":"Store","PORTAL_DO":"Portal do","DO_GROUP":"Do group","STATUS":"Status","CREATED":"Created","STO":"Sto","SAP_DO":"SAP do","SAP_TO":"SAP to","DO_DAY":"Do day","DO_TIME":"Do time","PGI_STATUS":"Pgi status","PGI_DAY":"Pgi day","PGI_AGEING":"Pgi ageing","ISSUE_TYPE":"Issue type","ISSUE_BIN":"Issue bin","ISSUE_ARTICLE":"Issue article","ISSUE_PLANT":"Issue plant","SPLIT_DOS":"Split dos","SPLIT_BY":"Split by","SAP_MESSAGE":"SAP message","POSTED_BY":"Posted by","PICKLIST_FILE":"Picklist file","RUN_ID":"Run ID","BATCH":"Batch","PICK_STATUS":"Pick status","PICKER":"Picker","PICK_START":"Pick start","PICK_END":"Pick end","ONE_LINER":"One liner","LAST_REFRESHED":"Last refreshed"},"f0":"_d_STORE"},"wm-zstodo5-do-art":{"t":"ZSTODO5 - DO list article wise","st":["DC","HUB","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["POST_DATE","POST_DAY","POST_MONTH","DAY_FLAG","BATCH","PORTAL_DO","DO_GROUP","STATUS","STO","SAP_DO","SAP_TO","DO_DAY","DO_TIME","PGI_STATUS","PGI_DAY","ARTICLE","ARTICLE_DESC","GEN_ART","COLOR","SIZE","PICK_BINS","REDUCTION_REASON","ART_STATUS","POSTED_BY","PICKLIST_FILE","RUN_ID","LAST_REFRESHED"],"dn":{"POST_DATE":"Post date","POST_DAY":"Post day","POST_MONTH":"Post month","DAY_FLAG":"Day flag","BATCH":"Batch","DC":"DC","HUB":"Hub","STORE":"Store","PORTAL_DO":"Portal do","DO_GROUP":"Do group","STATUS":"Status","STO":"Sto","SAP_DO":"SAP do","SAP_TO":"SAP to","DO_DAY":"Do day","DO_TIME":"Do time","PGI_STATUS":"Pgi status","PGI_DAY":"Pgi day","ARTICLE":"Article","ARTICLE_DESC":"Article desc","GEN_ART":"Gen art","COLOR":"Color","SIZE":"Size","SEG":"Seg","DIV":"Div","SUB_DIV":"Sub div","MAJ_CAT":"Maj cat","PICK_BINS":"Pick bins","REDUCTION_REASON":"Reduction reason","ART_STATUS":"Art status","POSTED_BY":"Posted by","PICKLIST_FILE":"Picklist file","RUN_ID":"Run ID","LAST_REFRESHED":"Last refreshed"},"f0":"_d_STORE"},"wm-zstodo5-gap":{"t":"ZSTODO5 - allocation gap lines","st":["DC","HUB","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RUN_DATE","RUN_DAY","RUN_MONTH","ALLOC_NO","ARTICLE","GAP_REASON","GAP_FLAG","PORTAL_DOS","PICKLIST_FILE","RUN_ID","BATCH","LAST_REFRESHED","SAP_FAIL_CATEGORY","SAP_FAIL_REMARK","SAP_FAIL_FLAG"],"dn":{"RUN_DATE":"Run date","RUN_DAY":"Run day","RUN_MONTH":"Run month","DC":"DC","HUB":"Hub","STORE":"Store","ALLOC_NO":"Alloc no","ARTICLE":"Article","SEG":"Seg","DIV":"Div","SUB_DIV":"Sub div","MAJ_CAT":"Maj cat","GAP_REASON":"Gap reason","GAP_FLAG":"Gap flag","PORTAL_DOS":"Portal dos","PICKLIST_FILE":"Picklist file","RUN_ID":"Run ID","BATCH":"Batch","LAST_REFRESHED":"Last refreshed","SAP_FAIL_CATEGORY":"SAP fail category","SAP_FAIL_REMARK":"SAP fail remark","SAP_FAIL_FLAG":"SAP fail flag"},"f0":"_d_STORE"},"wm-zstodo5-to-pick":{"t":"ZSTODO5 - TO line vs picked","st":["DC","HUB","STORE"],"pr":["SEG","DIV","MAJ_CAT"],"at":["POST_DATE","POST_DAY","POST_MONTH","SOURCE","PORTAL_DO","BATCH","STO","SAP_DO","SAP_TO","TO_ITEMS","STORAGE_TYPE","BIN","ARTICLE","PICK_STATUS","PICKER","HU","FIRST_SCAN","LAST_SCAN","PGI_STATUS","LAST_REFRESHED"],"dn":{"POST_DATE":"Post date","POST_DAY":"Post day","POST_MONTH":"Post month","SOURCE":"Source","DC":"DC","HUB":"Hub","STORE":"Store","PORTAL_DO":"Portal do","BATCH":"Batch","STO":"Sto","SAP_DO":"SAP do","SAP_TO":"SAP to","TO_ITEMS":"To items","STORAGE_TYPE":"Storage type","BIN":"Bin","ARTICLE":"Article","SEG":"Seg","DIV":"Div","MAJ_CAT":"Maj cat","PICK_STATUS":"Pick status","PICKER":"Picker","HU":"Hu","FIRST_SCAN":"First scan","LAST_SCAN":"Last scan","PGI_STATUS":"Pgi status","LAST_REFRESHED":"Last refreshed"},"f0":"_d_STORE"},"wm-zstodo5-batch-bin":{"t":"ZSTODO5 - batch bin impact, bin list","st":["DC","HUB","STORE"],"pr":[],"at":["POST_DATE","POST_DAY","BATCH","SAP_DO","STORAGE_TYPE","BIN","ARTICLE_LIST","BIN_RESULT","TO_SIZE","LAST_REFRESHED"],"dn":{"POST_DATE":"Post date","POST_DAY":"Post day","BATCH":"Batch","DC":"DC","HUB":"Hub","STORE":"Store","SAP_DO":"SAP do","STORAGE_TYPE":"Storage type","BIN":"Bin","ARTICLE_LIST":"Article list","BIN_RESULT":"Bin result","TO_SIZE":"To size","LAST_REFRESHED":"Last refreshed"},"f0":"_d_STORE"},"alc-mrst-st-one-latest":{"t":"MR-ST-MJ-ALC-GAP-REPORT 01-ST-ONE-LINER (ARS runs, by report date)","st":["C_A"],"pr":[],"at":["REPORT_DATE","C_B","C_C","C_D","C_N","C_O","C_P","C_R","C_S","C_T","C_U","C_AC","C_AD","C_AH","C_AI","C_AZ","C_BC","C_BE","C_BI","C_CM","C_CO","C_CP","C_CQ","C_CS","C_CZ","C_DA","C_DB","C_DC","C_DD","C_DF","C_DG","C_DH","C_DI","C_DJ","C_DK","C_DM","C_DN","C_DO","C_DQ","C_DR","C_DS","C_DU","C_DV","C_DW","C_DX","C_DY"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"ST-CD","C_B":"ST STAT","C_C":"ST OP DT","C_D":"ST-NM","C_N":"PUJA ST","C_O":"SCHLD ST","C_P":"ALC FREQ","C_R":"BGT GND","C_S":"ALC GND","C_T":"INSTALL GND","C_U":"INT VS ALC  GND","C_AC":"0006 ACT STK","C_AD":"0017 ACT STK","C_AH":"FRK (DH24)","C_AI":"KOL (DH24)","C_AZ":"DC PEND-Q","C_BC":"BGT 'DISP-Q","C_BE":"ALC COVER DAYS","C_BI":"BGT (MBQ) ST-TTL","C_CM":"ST FR% W/O INTRA","C_CO":"ST-STK W/O EXCESS STK","C_CP":"FR% W/O EXCESS STK","C_CQ":"OVER AGING STK-Q","C_CS":"SHORT-Q AFTER ALC-BGT DISP","C_CZ":"RL- ART CNT","C_DA":"WRL- ART CNT","C_DB":"NL- ART CNT","C_DC":"MIX OPT CNT","C_DD":"TTL-ACT OPT CNT","C_DF":"RL ALC CNT","C_DG":"RL ALC QTY","C_DH":"RL-VAR SHORT BTM-UP-Q","C_DI":"NL ALC CNT","C_DJ":"NL ALC QTY","C_DK":"UN-LISTED OPT CNT","C_DM":"V02 (W/O HOLD)","C_DN":"OPT COUNT","C_DO":"HOLD MSA-Q","C_DQ":"REM MSA-Q","C_DR":"OPT","C_DS":"HOLD MSA-Q","C_DU":"0-90","C_DV":"91-180","C_DW":"181-360","C_DX":"360 ABOVE","C_DY":"INT VS ALC GND"},"f0":"_d_C_A"},"alc-mrst-co-mj-latest":{"t":"MR-ST-MJ-ALC-GAP-REPORT 03-CO-MJ (ARS runs, by report date)","st":[],"pr":["C_A","C_B","C_C","C_E"],"at":["REPORT_DATE","C_D","C_F","C_G","C_H","C_K","C_W","C_X","C_AX","C_BC","C_CA","C_CB","C_CC","C_CD","C_CE","C_CG","C_CH","C_CY","C_CZ","C_DN","C_DO","C_DP","C_DQ","C_DR","C_DS","C_DT","C_DU","C_DW","C_DX","C_DY","C_EB"],"dn":{"REPORT_DATE":"REPORT DATE","C_A":"SEG","C_B":"DIV","C_C":"SUB DIV","C_D":"SSN","C_E":"MAJ-CAT","C_F":"MJ STS","C_G":"PUJA MJ","C_H":"MJ-SZ APPLI CABLE","C_K":"ALC GND","C_W":"FRK (DH24)","C_X":"KOL (DH24)","C_AX":"DC PEND-Q","C_BC":"BGT (MBQ) ST-TTL","C_CA":"RL- ART CNT","C_CB":"WRL- ART CNT","C_CC":"NL- ART CNT","C_CD":"MIX OPT CNT","C_CE":"TTL-ACT OPT CNT","C_CG":"RL ALC CNT","C_CH":"NL ALC CNT","C_CY":"DH24 ASR SZ MSA-Q","C_CZ":"DW01 ASR SZ MSA-Q","C_DN":"ZERO ALC","C_DO":"CO SHORT VS LOW OR ZERO MSA","C_DP":"CO SHORT VS OPT- SHORT","C_DQ":"MSA VS CO-SHORT","C_DR":"MSA VS ZERO ALC CO-SHORT","C_DS":"PROC-GRT STK VS CO-SHORT","C_DT":"UN-PROC GRT STK VS CO-SHORT","C_DU":"HOLD MSA GAP","C_DW":"HOLD GAP","C_DX":"DISP ZERO","C_DY":"LOW MSA","C_EB":"PRO GRT MSA-Q"},"f0":"_d_C_A"},"alc-mrst-co-art-latest":{"t":"MR-ST-MJ-ALC-GAP-REPORT 04-CO-ART (ARS runs, by report date)","st":[],"pr":["C_E","C_F","C_G","C_H","C_I","C_L"],"at":["REPORT_DATE","C_B","C_D","C_J","C_K","C_M","C_N","C_O","C_Q","C_R","C_S","C_T","C_U","C_V","C_W","C_X","C_Y","C_Z","C_AC","C_AT","C_AU","C_AV","C_AW","C_AX","C_CG","C_CH","C_CI","C_CS","C_CT","C_CU","C_CV","C_CW"],"dn":{"REPORT_DATE":"REPORT DATE","C_B":"MERG V-NM","C_D":"VEND-NM","C_E":"SEG","C_F":"DIV","C_G":"SUB DIV","C_H":"MAJ CAT","C_I":"GEN-ART","C_J":"ART DESC","C_K":"REF ART","C_L":"CLR","C_M":"MAJ CATGEN-ARTCLR","C_N":"FAB ART","C_O":"FAB-VND-NM","C_Q":"VND DZN NO","C_R":"ART TYPE","C_S":"SZ APP","C_T":"RNG SEG","C_U":"FAB-MAIN-MVGR-1 (WEAVE-01)","C_V":"FAB-MAIN-MVGR-2 (WEAVE-02)","C_W":"M_FIT","C_X":"MAJ STAT","C_Y":"ART STAT","C_Z":"SSN","C_AC":"LAST DO CREATE DT","C_AT":"INTRA (in-transit to store, latest session)","C_AU":"INTRA HUB (in-transit via hub, latest session)","C_AV":"PRD","C_AW":"PRD HUB","C_AX":"TTL STO","C_CG":"I-ROD COUNT","C_CH":"DH24 ASSORTED SZ MSA-Q","C_CI":"DW01 ASSORTED SZ MSA-Q","C_CS":"DO GAPS","C_CT":"AGING GAP","C_CU":"MANUAL ALC","C_CV":"MSA HIGH AGING STK NOT DISPATCHED (CO-ART LEVEL)","C_CW":"MSA LOW AGING STK NOT DISPATCHED (CO-ART LEVEL)"},"f0":"_d_C_B"},"alc-comj-zero-alc":{"t":"CO-MJ GAP · ZERO ALC","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["SSN","GAP","REPORT_DATE"],"dn":{"SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","SSN":"SSN","GAP":"GAP","REPORT_DATE":"REPORT DATE"},"f0":"_d_SEG"},"alc-comj-low-msa":{"t":"CO-MJ GAP · LOW MSA","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["SSN","GAP","REPORT_DATE"],"dn":{"SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","SSN":"SSN","GAP":"GAP","REPORT_DATE":"REPORT DATE"},"f0":"_d_SEG"},"alc-comj-msa-vs-co-short":{"t":"CO-MJ GAP · MSA AVAILABLE VS CO-SHORT","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["SSN","GAP","REPORT_DATE"],"dn":{"SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","SSN":"SSN","GAP":"GAP","REPORT_DATE":"REPORT DATE"},"f0":"_d_SEG"},"alc-sv-mj":{"t":"MSA VS ALLOC - STORE VIEW · MJ","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-merge-rng-seg":{"t":"MSA VS ALLOC - STORE VIEW · MERGE_RNG_SEG","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"MERGE_RNG_SEG","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-rng-seg":{"t":"MSA VS ALLOC - STORE VIEW · RNG_SEG","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"RNG_SEG","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-fit":{"t":"MSA VS ALLOC - STORE VIEW · FIT","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"FIT","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-m-yarn-02":{"t":"MSA VS ALLOC - STORE VIEW · M_YARN_02","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"M_YARN_02","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-weave-2":{"t":"MSA VS ALLOC - STORE VIEW · WEAVE_2","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"WEAVE_2","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-fab":{"t":"MSA VS ALLOC - STORE VIEW · FAB","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"FAB","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-clr":{"t":"MSA VS ALLOC - STORE VIEW · CLR","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"CLR","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-sv-m-vnd-cd":{"t":"MSA VS ALLOC - STORE VIEW · M_VND_CD","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"M_VND_CD","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-mv-mj":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · MJ","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-merge-rng-seg":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · MERGE_RNG_SEG","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"MERGE_RNG_SEG","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-rng-seg":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · RNG_SEG","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"RNG_SEG","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-fit":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · FIT","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"FIT","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-m-yarn-02":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · M_YARN_02","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"M_YARN_02","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-weave-2":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · WEAVE_2","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"WEAVE_2","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-fab":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · FAB","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"FAB","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-clr":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · CLR","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"CLR","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-mv-m-vnd-cd":{"t":"MSA VS ALLOC - MAJ_CAT VIEW · M_VND_CD","st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VAL"],"at":["RUN_DATE","PARAMETER","MAJCAT_STATUS"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GRID_VAL":"M_VND_CD","PARAMETER":"PARAMETER","MAJCAT_STATUS":"ALC STATUS"},"f0":"_d_SEG"},"alc-msa-rdc":{"t":"MSA VS ALLOC - MSA BY RDC","st":["RDC"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RUN_DATE"],"dn":{"RUN_DATE":"RUN DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","RDC":"RDC"},"f0":"_d_SEG"},"alc-store-options":{"t":"MSA VS ALLOC - STORE OPTIONS","st":["STORE_RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GEN_ART_NUMBER","CLR"],"at":["RUN_DATE","GEN_ART_DESC","OPT_TYPE","AT_STAGE","AT_THIS_STORE","RULE_TEXT","RULE_CODE","MSA_BY_RDC"],"dn":{"RUN_DATE":"RUN DATE","STORE_RDC":"RDC","STORE":"ST-CD","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","GEN_ART_NUMBER":"GEN-ART","CLR":"CLR","GEN_ART_DESC":"DESC","OPT_TYPE":"TYPE","AT_STAGE":"STAGE","AT_THIS_STORE":"AT THIS STORE","RULE_TEXT":"RULE","RULE_CODE":"RULE CODE","MSA_BY_RDC":"MSA BY RDC"},"f0":"_d_STORE"},"alc-sv-grt":{"t":"MSA VS ALLOC - GRT LIST (EXCESS TO SEND BACK)","st":["RDC","STORE"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RUN_DATE","STORE_NAME","STORE_STATUS","STATUS"],"dn":{"RUN_DATE":"RUN DATE","RDC":"RDC","STORE":"ST-CD","STORE_NAME":"ST-NM","STORE_STATUS":"ST STAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","STATUS":"STATUS"},"f0":"_d_STORE"},"alc-st-gen-clr-alc":{"t":"ST-GEN-CLR ALC","st":["ST_CD"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","GEN_ART","CLR"],"at":["RUN_DATE","SM_ST_NM","SSN","GEN_ART_DESC","RNG_SEG","M_RNG_SEG","FAB_MAIN_MVGR_1","FAB_MAIN_MVGR_2","FIT","SIZE_APPLICABLE","ALC_GRID","ART_TYPE"],"dn":{"RUN_DATE":"RUN DATE","ST_CD":"ST_CD","SM_ST_NM":"ST_NM","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB_DIV","MAJ_CAT":"MAJ_CAT","SSN":"SSN","GEN_ART":"GEN_ART","GEN_ART_DESC":"GEN_ART_DESC","CLR":"CLR","RNG_SEG":"RNG_SEG","M_RNG_SEG":"M_RNG_SEG","FAB_MAIN_MVGR_1":"FAB_MAIN_MVGR_1","FAB_MAIN_MVGR_2":"FAB_MAIN_MVGR_2","FIT":"FIT","SIZE_APPLICABLE":"SIZE_APPLICABLE","ALC_GRID":"ALC_GRID","ART_TYPE":"ART_TYPE"},"f0":"_d_ST_CD"}};
    var CODES = Object.keys(RPT);
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : CODES[0]; }
    function R() { return RPT[rk()]; }
    var P = Object.assign({}, SHARED, {
      short: "Allocation", wideDims: [], storeAttrH: [], storePill: "Store", prodPill: "Product",
      grain: "report", allName: "all rows of the ARS session", rowLabel: "Report rows",
      gbyNames: {}, sortRe: /^$/, rebuildTitle: "", rebuildAsk: ["", ""],
      notBuilt: "This allocation report has no ARS run loaded yet - the allocation job loads every ARS run within the hour.",
      sub: "The V2Pulse allocation report as a MIS explorer: the report's own rows and columns for the ARS session picked in the dropdown (the last ARS session of each day; the newest opens first). Detail = the report; Tree = drill down by store or product with subtotals.",
      searchPh: "Jump to store, maj-cat, division, article…",
      tileKeys: ["As of", "ARS session", "Rows"],
      tiles: function (v, ready, name) {
        return [asOfTile(ready, "report date of the ARS run"),
          { k: "ARS session", v: (ready && ready.run_id) || "–", s: "newest ARS run (pick another in the dropdown)" },
          { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: name }];
      },
      init: function (st, LV) {
        var r = R(), lv = r.pr.concat(r.st).filter(function (k) { return LV[k]; });
        st.view = "detail"; st.fopen = true;   // the filter row (with the ARS session dropdown) open from the start
        if (lv.length) st.levels = lv.slice();
      }
    });
    Object.defineProperty(P, "api", { get: function () { return "/api/v1/mis/alc-x/" + rk(); } });
    Object.defineProperty(P, "title", { get: function () { return R().t; } });
    Object.defineProperty(P, "stem", { get: function () { return rk().toUpperCase().replace(/-/g, "_"); } });
    Object.defineProperty(P, "stateKey", { get: function () { return "alcx.state." + rk(); } });
    Object.defineProperty(P, "frozen0", { get: function () { return R().f0; } });
    Object.defineProperty(P, "storeH", { get: function () { return ["COMPANY"].concat(R().st); } });
    Object.defineProperty(P, "prodH", { get: function () { return R().pr; } });
    Object.defineProperty(P, "attrH", { get: function () { return R().at; } });
    Object.defineProperty(P, "dimNames", { get: function () { return R().dn; } });
    Object.defineProperty(P, "gbyCommon", { get: function () { var r = R(); return [r.pr.slice(0, 1), r.pr, r.st.slice(-1)].filter(function (g) { return g.length; }); } });
    Object.defineProperty(P, "presetLabels", { get: function () { var r = R(), n = function (ks) { return ks.map(function (k) { return r.dn[k] || k; }).join(" › "); };
      return { store: "Store-first: " + n(r.st.concat(r.pr)), product: "Product-first: " + n(r.pr.concat(r.st)) }; } });
    // FIND IN ALL ALLOCATION REPORTS (18-Nov-2026, user: "find the related data of any value in all the allocation
    // reports, MRST first"): V2Pulse only - no Snowflake change. A field is matched across reports by the column HEADING
    // (ST-CD, MJ / MAJ-CAT, SEG, DIV, SUB DIV, SSN, GEN / GEN-ART, CLR, RDC CD / RDC); each report's own API
    // (/api/v1/mis/alc-x/<code>/rows, limit 1) gives the row count for that value in the picked ARS session(s).
    // Open = this page on that report with the value as a slicer (?xf=<column>&xv=<value>&xs=<sessions>).
    var XF = [["STORE", "Store (ST-CD)", ["ST-CD"]], ["MJ", "MAJ-CAT", ["MJ", "MAJ-CAT", "MAJ_CAT", "MAJ CAT"]], ["SEG", "SEG", ["SEG"]],
      ["DIV", "DIV", ["DIV"]], ["SUBDIV", "SUB DIV", ["SUB DIV", "SUB-DIV"]], ["SSN", "SSN", ["SSN"]], ["GEN", "Gen-art", ["GEN", "GEN-ART"]],
      ["CLR", "Colour (CLR)", ["CLR"]], ["RDC", "RDC", ["RDC CD", "RDC"]]];
    function xfOf(code, col) { var h = String((RPT[code].dn || {})[col] || "").trim().toUpperCase(); for (var i = 0; i < XF.length; i++) if (XF[i][2].indexOf(h) >= 0) return XF[i][0]; return null; }
    function colFor(code, f) { var d = RPT[code].dn || {}; for (var c in d) if (xfOf(code, c) === f) return c; return null; }
    function grp(code) { return /^alc-mrst-|^alc-st-mj/.test(code) ? 0 : /^alc-(allvar|genclr)/.test(code) ? 1 : /^alc-comj/.test(code) ? 2 : 3; }
    var GRPN = ["MR-ST-MJ-ALC (MRST)", "ALL-VAR / GEN-CLR", "CO-MJ gap reports", "Allocation gap reports"];
    var ORDER = CODES.slice().sort(function (a, b) { return grp(a) - grp(b) || RPT[a].t.localeCompare(RPT[b].t); });
    // opened from the panel: the value as this report's slicer, the same ARS session(s) (address cleaned afterwards)
    (function () {
      // xj (25-Nov-2026, click-through below): several slicers at once, {"<column>": "<value>", ...}
      var xf = M.qs("xf"), xv = M.qs("xv"), xj = null;
      try { xj = M.qs("xj") ? JSON.parse(M.qs("xj")) : null; } catch (e) { xj = null; }
      if (!xj && (!xf || xv == null)) return;
      var key = "alcx.state." + rk(), sv = M.store.get(key, {}) || {}, xs = String(M.qs("xs") || "").split(",").filter(Boolean);
      sv.filters = {}; if (xj) Object.keys(xj).forEach(function (c) { sv.filters[c] = [String(xj[c])]; }); else sv.filters[xf] = [xv];
      sv.view = "detail"; sv.fopen = true; if (sv.gmode === "drill") sv.gmode = "filter"; sv.dgk = null; sv.dstack = [];
      if (xj) { sv.gmode = sv.pmode = "filter"; sv.gbs = sv.gbp = sv.gbt = ""; sv.page = 1; }   // the report's own rows, so the next click works
      if (xs.length) { sv.picks = xs; sv.pick = xs[0]; }
      M.store.set(key, sv);
      try { var u = new URL(location.href); ["xf", "xv", "xs", "xj"].forEach(function (k) { u.searchParams.delete(k); }); history.replaceState(history.state, "", u.pathname + u.search + u.hash); } catch (e) { /* old browser */ }
    })();
    // V2PULSE ONLY (08-Dec-2026, user: "not going to MIS workspace, only in V2Pulse the Excel format will open"): an allocation
    // explorer opened on its own (search, favourite, old bookmark, the report card's Open button) goes to its V2Pulse report
    // page, which shows this same Excel layout inside V2Pulse. Runs after the slicer hand-over above, so a jump keeps its filter.
    // Inside the V2Pulse frame (embed=1 / framed) nothing changes. ?mis=1 keeps the MIS workspace page.
    // 08-Dec-2026 (user): CM10 (alc-gap-cm10-latest) taken out of X2V - it stays on the MIS workspace page.
    var X2V = {"alc-st-mj-latest":"alc-st-mj-latest-rpt","alc-allvar-gm":"alc-allvar-gm-rpt","alc-mrst-div-summary-latest":"alc-mrst-div-summary-latest-rpt","alc-genclr-gm":"alc-genclr-gm-rpt","alc-gap-st03-latest":"alc-st03","wm-zstodo5-to-pick":"WM_ZSTODO5_TO_PICK_LINES","alc-comj-zero-alc":"alc-comj-zero-alc-rpt","alc-gap-sm03-latest":"alc-sm03","alc-mrst-st-cmd-latest":"alc-mrst-st-cmd-latest-rpt","wm-zstodo5-do":"WM_ZSTODO5_DO_LIST","alc-gap-sm04-latest":"alc-sm04","wm-zstodo5-gap":"WM_ZSTODO5_GAP_LINES","alc-comj-low-msa":"alc-comj-low-msa-rpt","alc-gap-sm05-latest":"alc-sm05","alc-mrst-st-one-latest":"alc-mrst-st-one-latest-rpt","wm-zstodo5-batch-bin":"WM_ZSTODO5_BATCH_BIN","wm-zstodo5-do-art":"WM_ZSTODO5_DO_ART_LIST","alc-comj-msa-vs-co-short":"alc-comj-msa-vs-co-short-rpt","alc-gap-cm11-latest":"alc-cm11","alc-mrst-co-mj-latest":"alc-mrst-co-mj-latest-rpt","alc-gap-st01-latest":"alc-st01","alc-mrst-co-art-latest":"alc-mrst-co-art-latest-rpt","alc-gap-st02-latest":"alc-st02","alc-st-one-linear-gap":"alc-st-one-linear-gap-rpt","alc-gap-st04-latest":"alc-st04","alc-co-mj-option-gap":"alc-co-mj-option-gap-rpt","alc-gap-sm01-latest":"alc-sm01","alc-st-mj-option-gap":"alc-st-mj-option-gap-rpt","alc-gap-sm02-latest":"alc-sm02","alc-st-stk-vs-mis-st-stk":"alc-st-stk-vs-mis-st-stk-rpt","alc-gap-cm01-latest":"alc-cm01","alc-gap-cm02-latest":"alc-cm02","alc-gap-cm03-latest":"alc-cm03","alc-gap-cm04-latest":"alc-cm04","alc-gap-cm05-latest":"alc-cm05","alc-gap-cm06-latest":"alc-cm06","alc-gap-cm07-latest":"alc-cm07","alc-gap-cm08-latest":"alc-cm08","alc-gap-cm09-latest":"alc-cm09","alc-gap-gc01-latest":"alc-gc01","alc-gap-gc02-latest":"alc-gc02"};
    if (window.top === window && !/\bembed=1\b/.test(location.search) && !/[?&]mis=1\b/.test(location.search) && X2V[rk()]) {
      location.replace("/reports/view/" + encodeURIComponent(X2V[rk()]));
      return;
    }
    // CLICK-THROUGH (25-Nov-2026, user: "click a store in the 01-ST-ONE-LINER gap -> that store's 02-ST-MJ rows; click a
    // MAJ-CAT there -> that store x maj-cat in the GEN-CLR report"): a click on the cell opens the next report with the
    // row's values as slicers and the same ARS session(s). The browser's Back returns to the report before.
    var JUMP = {
      "alc-mrst-st-one-latest": { C_A: { to: "alc-st-mj-latest", f: { ST_CD: "C_A" } } },
      "alc-mrst-st-cmd-latest": { C_A: { to: "alc-st-mj-latest", f: { ST_CD: "C_A" } } },
      "alc-st-one-linear-gap": { C_A: { to: "alc-st-mj-latest", f: { ST_CD: "C_A" } } },   // 08-Dec-2026
      "alc-st-mj-option-gap": { ST_CD: { to: "alc-st-mj-latest", f: { ST_CD: "ST_CD", MJ: "MJ" } } },   // 08-Dec-2026: store -> its 02-ST-MJ row
      "alc-st-mj-latest": { MJ: { to: "alc-genclr-gm", f: { C_A: "ST_CD", C_I: "MJ" } } }
    };
    P.jump = {
      of: function (col, d) {
        var j = (JUMP[rk()] || {})[col]; if (!j || !RPT[j.to]) return null;
        var flt = {}, ok = true;
        Object.keys(j.f).forEach(function (c) { var v = d[j.f[c]]; if (v == null || v === "") ok = false; else flt[c] = String(v); });
        return ok ? { to: j.to, f: flt } : null;
      },
      label: function (j) { var r = RPT[j.to]; return r.t + " - " + Object.keys(j.f).map(function (c) { return (r.dn[c] || c) + " " + j.f[c]; }).join(", "); },
      go: function (j, picks) {
        var sess = (picks || []).filter(Boolean), u = new URL(location.href);
        u.searchParams.set("rpt", j.to); u.searchParams.set("xj", JSON.stringify(j.f));
        ["xf", "xv"].forEach(function (k) { u.searchParams.delete(k); });
        if (sess.length) u.searchParams.set("xs", sess.join(",")); else u.searchParams.delete("xs");
        M.go(u.pathname + u.search);
      }
    };
    var XP = null;
    function xrefOpen(col, val, picks) {
      var me = rk(), f0 = col ? xfOf(me, col) : null;
      if (XP) XP.remove();
      XP = el("div", { "class": "alcx-xref", style: { position: "fixed", top: "0", right: "0", bottom: "0", width: "min(560px, 100vw)", background: "var(--surface, #fff)", color: "var(--text, #111)",
        boxShadow: "-6px 0 24px rgba(0,0,0,.25)", zIndex: "9999", display: "flex", flexDirection: "column", fontSize: "13px" } });
      var sel = el("select", { "aria-label": "Field", style: { padding: "4px" } }, XF.map(function (x) { return el("option", { value: x[0], text: x[1] }); }));
      if (f0) sel.value = f0;
      var inp = el("input", { type: "text", value: val || "", placeholder: "value, e.g. HB05 / M_JEANS", style: { flex: "1", padding: "4px 6px" } });
      var go = el("button", { type: "button", "class": "btn sm", text: "Find" }), x = el("button", { type: "button", "class": "btn sm", text: "✕", title: "Close" });
      var body = el("div", { style: { overflow: "auto", flex: "1", padding: "8px 12px" } });
      var sess = (picks || []).filter(Boolean);
      XP.appendChild(el("div", { style: { padding: "10px 12px", borderBottom: "1px solid var(--line, #ddd)" } }, [
        el("div", { style: { display: "flex", alignItems: "center", gap: "6px", marginBottom: "6px" } }, [el("b", { text: "Find in all allocation reports", style: { flex: "1" } }), x]),
        el("div", { style: { display: "flex", gap: "6px" } }, [sel, inp, go]),
        el("div", { "class": "muted small", style: { marginTop: "4px" }, text: "ARS session: " + (sess.length ? sess.join(", ") : "each report's newest") + " · reports matched by column heading, exact value" })]));
      XP.appendChild(body); document.body.appendChild(XP);
      x.addEventListener("click", function () { XP.remove(); XP = null; });
      function run() {
        var f = sel.value, v = String(inp.value || "").trim(); M.clear(body);
        if (!v) { body.appendChild(el("div", { "class": "muted", text: "Type a value and press Find." })); return; }
        var lastG = -1;
        ORDER.forEach(function (code) {
          var c = colFor(code, f), g = grp(code);
          if (g !== lastG) { body.appendChild(el("div", { style: { fontWeight: "600", margin: "10px 0 4px" }, text: GRPN[g] })); lastG = g; }
          var cnt = el("span", { style: { minWidth: "80px", textAlign: "right" }, text: c ? "…" : "not in report" }), op = el("span", { style: { minWidth: "56px" } });
          var line = el("div", { style: { display: "flex", gap: "8px", alignItems: "center", padding: "3px 0", borderBottom: "1px dotted var(--line, #e5e5e5)", opacity: c ? "1" : ".45" } },
            [el("span", { style: { flex: "1" }, text: RPT[code].t + (code === me ? "  (this report)" : ""), title: code + (c ? " · column " + (RPT[code].dn[c] || c) : "") }), cnt, op]);
          body.appendChild(line);
          if (!c) return;
          var flt = {}; flt[c] = [v]; if (sess.length) flt.ARS_SESSION = sess;
          M.post("/api/v1/mis/alc-x/" + code + "/rows", { filters: flt, limit: 1, page: 1 }).then(function (r) {
            var n = Number(r.total) || 0; cnt.textContent = M.fmt(n, "int") + " rows";
            if (n) { var a = el("a", { href: "#", text: "Open →" }); a.addEventListener("click", function (e) { e.preventDefault();
              var u = new URL(location.href); u.searchParams.set("rpt", code); u.searchParams.set("xf", c); u.searchParams.set("xv", v); if (sess.length) u.searchParams.set("xs", sess.join(","));
              M.go(u.pathname + u.search); }); op.appendChild(a); line.style.fontWeight = "600"; }
            else line.style.opacity = ".6";
          }, function (e) { cnt.textContent = "error"; cnt.title = e.message; });
        });
      }
      go.addEventListener("click", run); inp.addEventListener("keydown", function (e) { if (e.key === "Enter") run(); });
      if (val) run(); else inp.focus();
    }
    P.xref = { field: function (col) { return xfOf(rk(), col); }, open: xrefOpen };
    register("alc-explorer", P);
  })();

  // ── PLANNING EXPLORERS (17-Nov-2026, user: "Planning folder - folder-wise reports from DFS (Akash sir module), layout as in
  // the MIS workspace, for higher authority"): each Planning library report as an explorer on this page (?rpt=<report code>);
  // server pulse/modules/mis_pln_explorers.py, API /api/v1/mis/pln-x/<code>. The rows are DFS's live / approved plans
  // (V2RETAIL.PULSE.V_PLN_* views); month-wise plans use the M1 / M2 month columns. One-liners open as a rolled-up Tree.
  (function () {
    if (/\bembed=1\b/.test(location.search) && /^\/mis\/pln-explorer/.test(location.pathname)) {
      document.documentElement.classList.add("mis-embed");
      document.head.appendChild(el("style", { text: "html.mis-embed .side,html.mis-embed .mast-top,html.mis-embed #pa-root,html.mis-embed .title-row .sub{display:none!important}" +
        "html.mis-embed .app{grid-template-columns:minmax(0,1fr)!important}html.mis-embed .mast-in{padding-top:8px!important;padding-bottom:8px!important}html.mis-embed .content{padding:8px 10px 16px!important}" }));
    }
    var RPT = {"pln-sale-plan-1l":{"t":"SALE PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FY":"Financial year"},"tl":"Sale plan (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-sale-plan":{"t":"MR-ST-MJ SALE PLAN (APPROVED)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FY":"Financial year"},"tl":"Sale plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-sale-ach-1l":{"t":"SALE vs PLAN \u00b7 ONE LINER (TD / MTD)","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"MTD gap to plan","mx":"gap_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-sale-ach":{"t":"SALE vs PLAN GAP \u00b7 ST-MJ (TD / MTD)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"MTD gap to plan","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-trf-in-1l":{"t":"TRANSFER IN PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-trf-in":{"t":"MR-ST-MJ TRANSFER IN PLAN (APPROVED)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-trf-gap-1l":{"t":"STORE EXCESS STOCK vs MBQ \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"gap_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-trf-gap":{"t":"STORE EXCESS STOCK vs MBQ \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-stk-plan-1l":{"t":"STOCK PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-stk-plan":{"t":"MR-ST-MJ STOCK PLAN (OPENING \u2192 CLOSING)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-cf-plan-1l":{"t":"CARRY FORWARD PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-cf-plan":{"t":"MR-ST-MJ CARRY FORWARD PLAN","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Transfer-in plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-pur-plan-1l":{"t":"PURCHASE PLAN \u00b7 ONE LINER","m":"tree","p":["SEG","DIV","SUB_DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"report_one","cm":false,"f0":"_d_SEG","tf":"q"},"pln-pur-plan":{"t":"RDC-MJ PURCHASE PLAN (APPROVED)","m":"detail","p":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"report_detail","cm":false,"f0":"_d_SEG","tf":"q"},"pln-pur-gap":{"t":"DC / CO EXCESS STOCK vs MBQ \u00b7 RDC-MJ","m":"detail","p":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"gap_detail","cm":false,"f0":"_d_SEG","tf":"q"},"pln-trf-out-1l":{"t":"TRANSFER OUT PLAN \u00b7 ONE LINER","m":"tree","p":["SEG","DIV","SUB_DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"report_one","cm":false,"f0":"_d_SEG","tf":"q"},"pln-trf-out":{"t":"RDC-MJ TRANSFER OUT PLAN (DC \u2192 STORES)","m":"detail","p":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"report_detail","cm":false,"f0":"_d_SEG","tf":"q"},"pln-pur-cf":{"t":"RDC-MJ CARRY FORWARD (DC)","m":"detail","p":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":[],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Purchase plan (all months)","mx":"report_detail","cm":false,"f0":"_d_SEG","tf":"q"},"pln-sale-stk-1l":{"t":"SALES & STOCK PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Sale budget (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-sale-stk":{"t":"MR-ST-MJ SALES & STOCK PLAN (PLAN STORE LIVE)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Sale budget (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-layout-1l":{"t":"LAYOUT / SPACE PLAN \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"Floor"},"tl":"Planned fixtures","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"d"},"pln-layout":{"t":"MR-ST-FLR-MJ LAYOUT (SPACE PLAN LIVE)","m":"detail","p":["ST","FL","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"Floor"},"tl":"Planned fixtures","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"d"},"pln-layout-gap":{"t":"FIXTURE CHANGE (INSTALLED vs PLANNED) \u00b7 ST-FLR-MJ","m":"detail","p":["ST","FL","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"Floor"},"tl":"Planned fixtures","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"d"},"pln-rxl-tgt":{"t":"STORE RXL TARGET (MONTH-WISE)","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store"},"tl":"RXL target (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"d"},"pln-rxl":{"t":"MR-ST-MJ RXL PLAN vs TARGET (RXL SUMMARY)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"Floor"},"tl":"Plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-rxl-gap":{"t":"RXL PLAN GAPS (MODEL / BGT / LYSP) \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"Floor"},"tl":"Plan (all months)","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-ssn-1l":{"t":"SSN PLAN \u00b7 ONE LINER (PERIOD \u203a SEASON)","m":"tree","p":["PERIOD","SSN","STATE"],"st":["STATE"],"pr":["SSN"],"at":["PERIOD","FIX_SOURCE"],"dn":{"PERIOD":"Plan period","STATE":"State","SSN":"Season","FIX_SOURCE":"Auto / manual"},"tl":"State-season fixtures","mx":"report_one","cm":false,"f0":"_d_PERIOD","tf":"d"},"pln-ssn":{"t":"STATE-SEASON FIXTURE PLAN (NAT MODEL)","m":"detail","p":["PERIOD","STATE","SSN"],"st":["STATE"],"pr":["SSN"],"at":["PERIOD","FIX_SOURCE"],"dn":{"PERIOD":"Plan period","STATE":"State","SSN":"Season","FIX_SOURCE":"Auto / manual"},"tl":"State-season fixtures","mx":"report_detail","cm":false,"f0":"_d_PERIOD","tf":"d"},"pln-fest":{"t":"FESTIVAL PLAN \u00b7 STORE x FESTIVAL","m":"detail","p":["ST","FESTIVAL"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FESTIVAL","APPLICABLE","PUJA_STAT","WINTER_GROUP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FESTIVAL":"Festival","APPLICABLE":"Applicable (Y / N)","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group"},"tl":"Store-festivals (Y)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-fest-1l":{"t":"FESTIVAL PLAN \u00b7 ONE LINER (FESTIVAL \u203a ZONE)","m":"tree","p":["FESTIVAL","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FESTIVAL","APPLICABLE","PUJA_STAT","WINTER_GROUP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FESTIVAL":"Festival","APPLICABLE":"Applicable (Y / N)","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group"},"tl":"Store-festivals (Y)","mx":"report_one","cm":false,"f0":"_d_FESTIVAL","tf":"q"},"pln-cal":{"t":"PLANNING CALENDAR (STORE x DAY, LY MAPPING)","m":"detail","p":["ST","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","FY_WK","CAL_MONTH","CAL_DATE","LYS_DATE","LYSM_DATE","LY_FY_WK"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","FY_WK":"FY week","CAL_MONTH":"Month","CAL_DATE":"Date","LYS_DATE":"LYS date","LYSM_DATE":"LYSM date","LY_FY_WK":"LY FY week"},"tl":"Store-days","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-cal-1l":{"t":"PLANNING CALENDAR \u00b7 ONE LINER (FY \u203a WEEK)","m":"tree","p":["FY","FY_WK","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","FY_WK","CAL_MONTH","CAL_DATE","LYS_DATE","LYSM_DATE","LY_FY_WK"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","FY_WK":"FY week","CAL_MONTH":"Month","CAL_DATE":"Date","LYS_DATE":"LYS date","LYSM_DATE":"LYSM date","LY_FY_WK":"LY FY week"},"tl":"Store-days","mx":"report_one","cm":false,"f0":"_d_FY","tf":"q"},"pln-st-master":{"t":"PLANNING STORE MASTER","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","AREA_NM","HUB","PLN_STATUS","BK_FLD","PUJA_STAT","WINTER_GROUP","REF_ST","PLANT_TYPE","ST_OP_DT"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","AREA_NM":"Area","HUB":"Hub","PLN_STATUS":"Planning status","BK_FLD":"Book-fold status","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group","REF_ST":"Reference store","PLANT_TYPE":"Plant type","ST_OP_DT":"Opening date"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-st-master-1l":{"t":"STORE MASTER \u00b7 ONE LINER (ZONE \u203a REGION)","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","AREA_NM","HUB","PLN_STATUS","BK_FLD","PUJA_STAT","WINTER_GROUP","REF_ST","PLANT_TYPE","ST_OP_DT"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","AREA_NM":"Area","HUB":"Hub","PLN_STATUS":"Planning status","BK_FLD":"Book-fold status","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group","REF_ST":"Reference store","PLANT_TYPE":"Plant type","ST_OP_DT":"Opening date"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-st-cl-type":{"t":"STORE CLASS / TYPE (TYPE \u203a STATUS \u203a OLD-NEW)","m":"tree","p":["ST_TYP","ST_STAT","OLD_NEW","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","AREA_NM","HUB","PLN_STATUS","BK_FLD","PUJA_STAT","WINTER_GROUP","REF_ST","PLANT_TYPE","ST_OP_DT"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","AREA_NM":"Area","HUB":"Hub","PLN_STATUS":"Planning status","BK_FLD":"Book-fold status","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group","REF_ST":"Reference store","PLANT_TYPE":"Plant type","ST_OP_DT":"Opening date"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_ST_TYP","tf":"q"},"pln-st-cluster":{"t":"STORE CLUSTERING (CLUSTER \u203a STORE)","m":"tree","p":["CLUSTER","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","AREA_NM","HUB","PLN_STATUS","BK_FLD","PUJA_STAT","WINTER_GROUP","REF_ST","PLANT_TYPE","ST_OP_DT"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","AREA_NM":"Area","HUB":"Hub","PLN_STATUS":"Planning status","BK_FLD":"Book-fold status","PUJA_STAT":"Puja status","WINTER_GROUP":"Winter group","REF_ST":"Reference store","PLANT_TYPE":"Plant type","ST_OP_DT":"Opening date"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_CLUSTER","tf":"q"},"pln-auto-1l":{"t":"AUTO SALE PLAN \u00b7 ONE LINER","m":"detail","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Final auto plan (all months)","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-auto":{"t":"MR-ST-MJ AUTO SALE PLAN (APPROVED)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Final auto plan (all months)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-auto-ajay":{"t":"AUTO SALE LIVE (AJAY)","m":"detail","p":["MONTH","ST","SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","RUN_ID","STAT","ALGO_SSN","REF_USED","NEW_REF","REV_STS","OP_DATE","APPROVED_BY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","RUN_ID":"RUN_ID","STAT":"STAT","ALGO_SSN":"ALGO_SSN","REF_USED":"REF_USED","NEW_REF":"NEW_REF","REV_STS":"REV_STS","OP_DATE":"OP_DATE","APPROVED_BY":"APPROVED_BY"},"tl":"FINAL_V (all months)","mx":"report_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-auto-ajay-grid":{"t":"AUTO SALE LIVE (AJAY) \u00b7 GRID","m":"detail","p":["GRID_LEVEL","MONTH","SEG","DIV","SUB_DIV","MAJ_CAT","GRID_VALUE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["GRID_LEVEL","GRID_VALUE","ST_TYP","ST_STAT","OLD_NEW","MONTH","RUN_ID","STAT","ALGO_SSN","REF_USED","NEW_REF","REV_STS","OP_DATE","APPROVED_BY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","RUN_ID":"RUN_ID","STAT":"STAT","ALGO_SSN":"ALGO_SSN","REF_USED":"REF_USED","NEW_REF":"NEW_REF","REV_STS":"REV_STS","OP_DATE":"OP_DATE","APPROVED_BY":"APPROVED_BY","GRID_LEVEL":"GRID_LEVEL","GRID_VALUE":"GRID_VALUE"},"tl":"FINAL_V (all months)","mx":"report_detail","cm":false,"f0":"_d_GRID_LEVEL","tf":"v"},"pln-auto-genclr":{"t":"AUTO SALE GEN-ART COLOUR LIVE","m":"detail","p":["MONTH","ST","SEG","DIV","SUB_DIV","MAJ_CAT","GEN_ART","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","GEN_ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","MC","GEN_ART","CLR","MRP","RNG_SEG","MVGR","VND","RUN_ID","RUN_DATE","STAT","REV_STS","GROWTH_SRC","OP_DATE","APPROVED_BY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","MC":"MC_CODE","GEN_ART":"GEN_ART_NUMBER","CLR":"CLR","MRP":"MRP","RNG_SEG":"RNG_SEG","MVGR":"MVGR","VND":"M_VND_CD","RUN_ID":"RUN_ID","RUN_DATE":"RUN_DATE","STAT":"STAT","REV_STS":"REV_STS","GROWTH_SRC":"GROWTH_SRC","OP_DATE":"OP_DATE","APPROVED_BY":"APPROVED_BY"},"tl":"AUTO_SALE_QTY (all months)","mx":"report_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"q"},"pln-auto-gap-1l":{"t":"AUTO SALE vs BGT GAP \u00b7 ONE LINER (MTD / PROJECTED)","m":"detail","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Final auto plan (all months)","mx":"gap_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-auto-gap":{"t":"AUTO SALE vs BGT GAP \u00b7 ST-MJ (MTD / PROJECTED)","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season"},"tl":"Final auto plan (all months)","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-day-1l":{"t":"DAY-WISE SALE PLAN vs ACTUAL \u00b7 ONE LINER (DATE \u203a ZONE)","m":"detail","p":["CAL_DATE","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS","FESTIVAL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future","FESTIVAL":"Festival"},"tl":"Actual sale (filtered days)","mx":"report_one","cm":true,"f0":"_d_CAL_DATE","tf":"v"},"pln-day-st":{"t":"ST x DAY SALE PLAN vs ACTUAL (DAY-WISE PLAN LIVE)","m":"detail","p":["ST","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS","FESTIVAL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future","FESTIVAL":"Festival"},"tl":"Actual sale (filtered days)","mx":"report_detail","cm":true,"f0":"_d_ST_CD","tf":"v"},"pln-wk-1l":{"t":"WEEK-WISE SALE PLAN vs ACTUAL \u00b7 ONE LINER (FY WEEK \u203a ZONE)","m":"detail","p":["FY_WEEK","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS","FESTIVAL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future","FESTIVAL":"Festival"},"tl":"Actual sale (filtered days)","mx":"report_one","cm":true,"f0":"_d_FY_WEEK","tf":"v"},"pln-day-gap-1l":{"t":"DAY-WISE SALE GAP \u00b7 ONE LINER (DATE \u203a ZONE \u203a REGION)","m":"detail","p":["CAL_DATE","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS","FESTIVAL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future","FESTIVAL":"Festival"},"tl":"Actual sale (filtered days)","mx":"gap_one","cm":true,"f0":"_d_CAL_DATE","tf":"v"},"pln-day-gap":{"t":"DAY-WISE SALE GAP \u00b7 STORE x DAY","m":"detail","p":["ST","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS","FESTIVAL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future","FESTIVAL":"Festival"},"tl":"Actual sale (filtered days)","mx":"gap_detail","cm":true,"f0":"_d_ST_CD","tf":"v"},"pln-day-mj":{"t":"MR-ST-MJ DAY-WISE SALE PLAN vs ACTUAL","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future"},"tl":"Actual sale (filtered days)","mx":"report_detail","cm":true,"f0":"_d_ST_CD","tf":"v"},"pln-day-mj-gap":{"t":"DAY-WISE SALE GAP \u00b7 ST-MJ x DAY","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT","CAL_DATE"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","FY_WEEK","CAL_DATE","DAY_NAME","DAY_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","FY_WEEK":"FY week","CAL_DATE":"Date","DAY_NAME":"Day","DAY_STATUS":"Actual / future"},"tl":"Actual sale (filtered days)","mx":"gap_detail","cm":true,"f0":"_d_ST_CD","tf":"v"},"pln-art-1l":{"t":"STORE-ARTICLE PLAN vs ACTUAL \u00b7 ONE LINER (MAJ-CAT \u203a ZONE \u203a REGION)","m":"detail","p":["MAJ_CAT","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"report_one","cm":true,"f0":"_d_MAJ_CAT","tf":"q"},"pln-art-st":{"t":"ST x GEN-ART x COLOUR SALE PLAN vs ACTUAL & STOCK","m":"detail","p":["ST","MAJ_CAT","ART","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"report_detail","cm":true,"f0":"_d_ST_CD","tf":"q"},"pln-art-nat":{"t":"GEN-ART x COLOUR PLAN vs ACTUAL \u00b7 ALL STORES (ARTICLE VIEW)","m":"detail","p":["MAJ_CAT","ART","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"report_one","cm":true,"f0":"_d_MAJ_CAT","tf":"q"},"pln-art-vnd":{"t":"VENDOR x GEN-ART PLAN vs ACTUAL & STOCK","m":"detail","p":["VND","ART"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"report_one","cm":true,"f0":"_d_M_VND_CD","tf":"q"},"pln-art-gap-1l":{"t":"STORE-ARTICLE GAP \u00b7 ONE LINER (STATUS \u203a ZONE \u203a REGION)","m":"detail","p":["PLAN_STATUS","ZONE","REG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"gap_one","cm":true,"f0":"_d_PLAN_STATUS","tf":"q"},"pln-art-gap":{"t":"STORE-ARTICLE GAP \u00b7 NO STOCK / BROKEN / EXCESS (ST x GEN-ART x COLOUR)","m":"detail","p":["PLAN_STATUS","ST","ART","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"gap_detail","cm":true,"f0":"_d_PLAN_STATUS","tf":"q"},"pln-art-plan":{"t":"GEN-ART x COLOUR AUTO PLAN \u00b7 MONTH-WISE (ALL APPROVED MONTHS)","m":"detail","p":["CAL_MONTH","MAJ_CAT","ART","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN","MC","ART","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","CAL_MONTH","MONTH_STATUS","PLAN_STATUS","MRP","RNG_SEG","MVGR","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CAL_MONTH":"Month","MONTH_STATUS":"Month status","MC":"MC","ART":"Gen-article","CLR":"Colour","PLAN_STATUS":"Plan / stock status","MRP":"MRP","RNG_SEG":"Range segment","MVGR":"MVGR","VND":"Vendor"},"tl":"Actual MTD sale-Q","mx":"report_detail","cm":false,"f0":"_d_CAL_MONTH","tf":"q"},"pln-fa-1l":{"t":"FA (FIXED ASSET) \u00b7 ONE LINER - MBQ vs STOCK","m":"detail","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"FA stock value","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-fa":{"t":"ST-ART FA (FIXED ASSET) MBQ vs STOCK","m":"detail","p":["ST","SUB_DIV","MC","ART"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"FA stock value","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-fa-gap-1l":{"t":"FA SHORT / EXCESS \u00b7 ONE LINER (FAMILY)","m":"detail","p":["FACO_DIV","SUB_DIV","MC"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"FA stock value","mx":"gap_one","cm":false,"f0":"_d_FACO_DIV","tf":"v"},"pln-fa-gap":{"t":"FA SHORT / EXCESS vs MBQ \u00b7 ST-ART","m":"detail","p":["ST","SUB_DIV","MC","ART"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"FA stock value","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-co-1l":{"t":"CO (CONSUMABLES) \u00b7 ONE LINER - MBQ vs STOCK","m":"detail","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"CO stock value","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"v"},"pln-co":{"t":"ST-ART CO (CONSUMABLES) MBQ vs STOCK","m":"detail","p":["ST","SUB_DIV","MC","ART"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"CO stock value","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-co-gap-1l":{"t":"CO SHORT / EXCESS \u00b7 ONE LINER (FAMILY)","m":"detail","p":["FACO_DIV","SUB_DIV","MC"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"CO stock value","mx":"gap_one","cm":false,"f0":"_d_FACO_DIV","tf":"v"},"pln-co-gap":{"t":"CO SHORT / EXCESS vs MBQ \u00b7 ST-ART","m":"detail","p":["ST","SUB_DIV","MC","ART"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SUB_DIV","FACO_DIV","MC","ART"],"at":["ST_TYP","ST_STAT","OLD_NEW","PUR_TYPE","MBQ_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FACO_DIV":"FA / CO division","SUB_DIV":"Family (sub-division)","MC":"MC","ART":"Article","PUR_TYPE":"Purchase type","MBQ_STATUS":"MBQ given"},"tl":"CO stock value","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"v"},"pln-algo-1l":{"t":"ALGO MASTER \u00b7 ONE LINER (PLAN AREA \u203a PLAN \u203a SECTION)","m":"detail","p":["PLAN_AREA","PLAN","SECTION"],"st":[],"pr":["PLAN_AREA","PLAN","SECTION","ITEM"],"at":[],"dn":{"PLAN_AREA":"Plan area","PLAN":"Plan","SECTION":"Section","ITEM":"Step / column / parameter"},"tl":"Algorithm items","mx":"report_one","cm":false,"f0":"_d_PLAN_AREA","tf":"q"},"pln-algo":{"t":"ALGO MASTER \u00b7 DFS PLAN ALGORITHMS, FORMULAS & PARAMETERS","m":"detail","p":["PLAN_AREA","PLAN","SECTION","ITEM"],"st":[],"pr":["PLAN_AREA","PLAN","SECTION","ITEM"],"at":[],"dn":{"PLAN_AREA":"Plan area","PLAN":"Plan","SECTION":"Section","ITEM":"Step / column / parameter"},"tl":"Algorithm items","mx":"report_detail","cm":false,"f0":"_d_PLAN_AREA","tf":"q"},"pln-prod-master":{"t":"PLANNING PRODUCT MASTER (MAJ-CAT)","m":"detail","p":["SEG","DIV","SUB_DIV","MAJ_CAT"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["MAJ_CAT_ST","BOOK_FOLD"],"dn":{"SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MAJ_CAT_ST":"Maj-cat status","BOOK_FOLD":"Book-fold category"},"tl":"Maj-cats","mx":"report_detail","cm":false,"f0":"_d_SEG","tf":"q"},"pln-m-st-floor":{"t":"STORE FLOOR MASTER (SPACE PLAN)","m":"detail","p":["ST_CD","FL","UPDATE_DT"],"st":["ZONE","REG"],"pr":[],"at":["ST_CD","FL","UPDATE_DT"],"dn":{"ST_CD":"ST CD","FL":"FL","UPDATE_DT":"UPDATE DT","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-sp-floor-div":{"t":"STORE FLOOR x DIVISION MASTER","m":"detail","p":["ST_CD","FL","DIV"],"st":["ZONE","REG"],"pr":["DIV"],"at":["ST_CD","FL","UPDATE_DT"],"dn":{"ST_CD":"ST CD","FL":"FL","DIV":"DIV","UPDATE_DT":"UPDATE DT","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-sp-min-max":{"t":"MAJ-CAT FIXTURE MIN-MAX MASTER","m":"detail","p":["DIV","SUB_DIV","MAJ_CAT"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["REMARKS","UPDATE_DT","GM_LISTING","NAT_MODEL","DIMAPUR_MODEL","NAT_NEW_MODEL","PERIOD","MAJ_STAT"],"dn":{"DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ CAT","SSN":"SSN","REMARKS":"REMARKS","UPDATE_DT":"UPDATE DT","GM_LISTING":"GM LISTING","NAT_MODEL":"NAT MODEL","DIMAPUR_MODEL":"DIMAPUR MODEL","NAT_NEW_MODEL":"NAT NEW MODEL","PERIOD":"PERIOD","MAJ_STAT":"MAJ STAT","SEG":"SEG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_DIV","tf":"q"},"pln-m-sp-gm-min-max":{"t":"GM FIXTURE MIN-MAX MASTER","m":"detail","p":["MAJ_CAT","MONTH_DT","SEG"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["MONTH_DT"],"dn":{"MAJ_CAT":"MAJ CAT","MONTH_DT":"MONTH DT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","SSN":"SSN"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MAJ_CAT","tf":"q"},"pln-m-sp-model-cons":{"t":"SPACE PLAN MODEL CONS MASTER","m":"detail","p":["ST_CD","SSN","UPDATE_DT"],"st":["ZONE","REG"],"pr":["SSN"],"at":["ST_CD","UPDATE_DT"],"dn":{"ST_CD":"ST CD","SSN":"SSN","UPDATE_DT":"UPDATE DT","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-sp-nat-model":{"t":"NATIONAL MODEL MASTER (SPACE PLAN)","m":"detail","p":["COMB","PERIOD","DIM_TYPE"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["COMB","PERIOD","DIM_TYPE","DIM_KEY"],"dn":{"COMB":"COMB","PERIOD":"PERIOD","DIM_TYPE":"DIM TYPE","DIM_KEY":"DIM KEY","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ CAT","SSN":"SSN","SEG":"SEG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_COMB","tf":"q"},"pln-m-sp-dimapur":{"t":"DIMAPUR MODEL MASTER","m":"detail","p":["MAJ_CAT","SSN","FY"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["FY","FY_MONTH","LOAD_ID","SRC_FILE"],"dn":{"MAJ_CAT":"MAJ CAT","SSN":"SSN","FY":"FY","FY_MONTH":"FY MONTH","LOAD_ID":"LOAD ID","SRC_FILE":"SRC FILE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MAJ_CAT","tf":"q"},"pln-m-sp-st-model":{"t":"STORE MODEL STATUS (STORE CAT) MASTER","m":"detail","p":["ST_CD","MODEL_STATUS","PERIOD"],"st":["ZONE","REG"],"pr":[],"at":["ST_CD","MODEL_STATUS","PERIOD"],"dn":{"ST_CD":"ST CD","MODEL_STATUS":"MODEL STATUS","PERIOD":"PERIOD","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-st-month-disp":{"t":"STORE MONTH DISPLAY MASTER (BGT DISPLAY)","m":"detail","p":["ST_CD","MAJCAT","MONTH_YEAR"],"st":["ZONE","REG"],"pr":[],"at":["ST_CD","MAJCAT","MONTH_YEAR","MONTH_DATE"],"dn":{"ST_CD":"ST CD","MAJCAT":"MAJCAT","MONTH_YEAR":"MONTH YEAR","MONTH_DATE":"MONTH DATE","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-mtf-calendar":{"t":"TRF / PP MONTH CALENDAR","m":"detail","p":["MONTH_NM","MN_ST_DT","MN_END_DT"],"st":[],"pr":[],"at":["MONTH_NM","MN_ST_DT","MN_END_DT"],"dn":{"MONTH_NM":"MONTH NM","MN_ST_DT":"MN ST DT","MN_END_DT":"MN END DT"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MONTH_NM","tf":"q"},"pln-m-mtf-grt-cont":{"t":"GRT CONTRIBUTION MASTER","m":"detail","p":["SSN","MONTH_YEAR","MONTH_DATE"],"st":[],"pr":["SSN"],"at":["MONTH_YEAR","MONTH_DATE"],"dn":{"SSN":"SSN","MONTH_YEAR":"MONTH YEAR","MONTH_DATE":"MONTH DATE"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_SSN","tf":"q"},"pln-m-mtf-cover-days":{"t":"STORE COVER DAYS MASTER","m":"detail","p":["ST_CD","ST_NM","MONTH_YEAR"],"st":["ZONE","REG"],"pr":[],"at":["ST_CD","ST_NM","MONTH_YEAR","MONTH_DATE"],"dn":{"ST_CD":"ST CD","ST_NM":"ST NM","MONTH_YEAR":"MONTH YEAR","MONTH_DATE":"MONTH DATE","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-mtf-density":{"t":"MAJ-CAT DENSITY MASTER","m":"detail","p":["MAJ_CAT","SEG","DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":[],"dn":{"MAJ_CAT":"MAJ CAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MAJ_CAT","tf":"q"},"pln-m-mtf-bin-cap":{"t":"DC BIN CAPACITY MASTER","m":"detail","p":["MAJ_CAT","SEG","DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":[],"dn":{"MAJ_CAT":"MAJ CAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MAJ_CAT","tf":"q"},"pln-m-mtf-del-pend":{"t":"DELIVERY PENDING INPUT (TRF / PP)","m":"detail","p":["RDC_CD","MAJ_CAT","MONTH_YEAR"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RDC_CD","MONTH_YEAR","MONTH_DATE","SNAP_DATE"],"dn":{"RDC_CD":"RDC CD","MAJ_CAT":"MAJ CAT","MONTH_YEAR":"MONTH YEAR","MONTH_DATE":"MONTH DATE","SNAP_DATE":"SNAP DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_RDC_CD","tf":"q"},"pln-m-mtf-dc-stock":{"t":"DC STOCK INPUT (TRF / PP)","m":"detail","p":["RDC_CD","MAJ_CAT","SNAP_DATE"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["RDC_CD","SNAP_DATE"],"dn":{"RDC_CD":"RDC CD","MAJ_CAT":"MAJ CAT","SNAP_DATE":"SNAP DATE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_RDC_CD","tf":"q"},"pln-m-festival-impact":{"t":"FESTIVAL IMPACT MASTER","m":"detail","p":["ST_CD","ST_NM","STATE"],"st":["ZONE","REG","STATE"],"pr":[],"at":["ST_CD","ST_NM","FESTIVAL","FY","CY_FEST_DT","CY_ST_DT","CY_END_DT","LY_FEST_DT","LY_ST_DT","LY_END_DT","SRC_MTH","SRC_YEAR","LABEL_OK","LOAD_ID","SRC_FILE"],"dn":{"ST_CD":"ST CD","ST_NM":"ST NM","STATE":"STATE","FESTIVAL":"FESTIVAL","FY":"FY","CY_FEST_DT":"CY FEST DT","CY_ST_DT":"CY ST DT","CY_END_DT":"CY END DT","LY_FEST_DT":"LY FEST DT","LY_ST_DT":"LY ST DT","LY_END_DT":"LY END DT","SRC_MTH":"SRC MTH","SRC_YEAR":"SRC YEAR","LABEL_OK":"LABEL OK","LOAD_ID":"LOAD ID","SRC_FILE":"SRC FILE","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-season-group":{"t":"SEASON GROUP MASTER","m":"detail","p":["SSN","SSN_DESC","IS_SEASONAL"],"st":[],"pr":["SSN"],"at":["SSN_DESC","IS_SEASONAL","IS_DISP_CAPPED"],"dn":{"SSN":"SSN","SSN_DESC":"SSN DESC","IS_SEASONAL":"IS SEASONAL","IS_DISP_CAPPED":"IS DISP CAPPED"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_SSN","tf":"q"},"pln-m-ssn-period":{"t":"STATE-SEASON PERIOD MASTER","m":"detail","p":["PERIOD","FY_YEAR","PERIOD_LABEL"],"st":[],"pr":[],"at":["PERIOD","FY_YEAR","PERIOD_LABEL","FY_MONTHS","IS_ACTIVE"],"dn":{"PERIOD":"PERIOD","FY_YEAR":"FY YEAR","PERIOD_LABEL":"PERIOD LABEL","FY_MONTHS":"FY MONTHS","IS_ACTIVE":"IS ACTIVE"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_PERIOD","tf":"q"},"pln-m-temperature":{"t":"TEMPERATURE MASTER","m":"detail","p":["STCD","MONTH","TEMP_MIN"],"st":[],"pr":[],"at":["STCD","MONTH","TEMP_MIN","GRP_NM"],"dn":{"STCD":"STCD","MONTH":"MONTH","TEMP_MIN":"TEMP MIN","GRP_NM":"GRP NM"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_STCD","tf":"q"},"pln-m-month-ref-config":{"t":"MONTH PLAN REFERENCE CONFIG","m":"detail","p":["FY","BASE1","BASE2"],"st":[],"pr":[],"at":["FY","BASE1","BASE2","BASE3","BASE4","MIN_RXL_GR","MIN_LYSP","LW","B1_GR","B2_GR","B3_GR","B4_GR"],"dn":{"FY":"FY","BASE1":"BASE1","BASE2":"BASE2","BASE3":"BASE3","BASE4":"BASE4","MIN_RXL_GR":"MIN RXL GR","MIN_LYSP":"MIN LYSP","LW":"LW","B1_GR":"B1 GR","B2_GR":"B2 GR","B3_GR":"B3 GR","B4_GR":"B4 GR"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"q"},"pln-m-week-ref-config":{"t":"WEEK PLAN REFERENCE CONFIG","m":"detail","p":["FY","BASE1","BASE2"],"st":[],"pr":[],"at":["FY","BASE1","BASE2","BASE3","BASE4","RXL_GR","LYSP","LW"],"dn":{"FY":"FY","BASE1":"BASE1","BASE2":"BASE2","BASE3":"BASE3","BASE4":"BASE4","RXL_GR":"RXL GR","LYSP":"LYSP","LW":"LW"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"q"},"pln-m-sale-algo-params":{"t":"SALE PLAN ALGO PARAMETERS","m":"detail","p":["PARAMS_JSON"],"st":[],"pr":[],"at":["PARAMS_JSON"],"dn":{"PARAMS_JSON":"PARAMS JSON"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_PARAMS_JSON","tf":"q"},"pln-m-opt-grt-cons":{"t":"OPT PR GRT CONSIDERATION MASTER","m":"detail","p":["RDC_CD","SEG","DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["RDC_CD","COMB","MONTH_YEAR","MONTH_DATE","RNG_SEG"],"dn":{"RDC_CD":"RDC CD","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ CAT","SSN":"SSN","COMB":"COMB","MONTH_YEAR":"MONTH YEAR","MONTH_DATE":"MONTH DATE","RNG_SEG":"RNG SEG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_RDC_CD","tf":"q"},"pln-m-high-roi":{"t":"HIGH-ROI CATEGORY MASTER","m":"detail","p":["MAJ_CAT","HIGH_ROI_CAT","SEG"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["HIGH_ROI_CAT"],"dn":{"MAJ_CAT":"MAJ CAT","HIGH_ROI_CAT":"HIGH ROI CAT","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_MAJ_CAT","tf":"q"},"pln-m-cont-store-grp":{"t":"CONTRIBUTION STORE GROUP MASTER","m":"detail","p":["ST_CD","ST_GRP","REMARKS"],"st":["ZONE","REG"],"pr":[],"at":["ST_CD","ST_GRP","REMARKS","SRC_FILE"],"dn":{"ST_CD":"ST CD","ST_GRP":"ST GRP","REMARKS":"REMARKS","SRC_FILE":"SRC FILE","ZONE":"ZONE","REG":"REG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-m-cont-min":{"t":"CONTRIBUTION MIN MASTER","m":"detail","p":["DIM_COL","DIV","SUB_DIV"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["DIM_COL","SUB_VALUE","SIZE_GRP","ACT_INACT","SRC_FILE"],"dn":{"DIM_COL":"DIM COL","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ CAT","SUB_VALUE":"SUB VALUE","SIZE_GRP":"SIZE GRP","ACT_INACT":"ACT INACT","SRC_FILE":"SRC FILE","SEG":"SEG"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_DIM_COL","tf":"q"},"pln-m-state-alias":{"t":"STATE ALIAS MASTER","m":"detail","p":["STATE_RAW","STATE_CANON","SOURCE"],"st":[],"pr":[],"at":["STATE_RAW","STATE_CANON","SOURCE","NOTE","IS_ACTIVE"],"dn":{"STATE_RAW":"STATE RAW","STATE_CANON":"STATE CANON","SOURCE":"SOURCE","NOTE":"NOTE","IS_ACTIVE":"IS ACTIVE"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_STATE_RAW","tf":"q"},"pln-m-majcat-alias":{"t":"MAJ-CAT ALIAS MASTER","m":"detail","p":["SRC_MAJ_CAT","MAJ_CAT","NOTE"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["SRC_MAJ_CAT","NOTE"],"dn":{"SRC_MAJ_CAT":"SRC MAJ CAT","MAJ_CAT":"MAJ CAT","NOTE":"NOTE","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV"},"tl":"Rows","mx":"report_detail","cm":false,"f0":"_d_SRC_MAJ_CAT","tf":"q"},"pln-dgap-1l":{"t":"DISPLAY GAP \u00b7 ONE LINER (ZONE \u203a REGION \u203a STORE)","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-dgap-fix":{"t":"DISPLAY-FIXTURE GAP \u00b7 ALL \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-dgap-fix-prv":{"t":"DISPLAY-FIXTURE GAP \u00b7 CURRENT vs LAST MONTH \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-dgap-fix-lysp":{"t":"DISPLAY-FIXTURE GAP \u00b7 CURRENT vs LYSP \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-dgap-fix-auto":{"t":"DISPLAY-FIXTURE GAP \u00b7 CURRENT vs LYSP AUTO \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-dgap-qty":{"t":"DISPLAY-QUANTITY GAP \u00b7 CURRENT vs LYSP \u00b7 ST-MJ","m":"detail","p":["ST","SEG","DIV","SUB_DIV","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","HUB","PLN_ST_STATUS"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","HUB":"Hub","PLN_ST_STATUS":"ST status (plan)"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-instd-1l":{"t":"LAYOUT VS INSTD \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","CM","FILLED","GAP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor","CM":"CM","FILLED":"Filled","GAP":"Remarks (GAP)"},"tl":"ST-FLR lines","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-lo-instd":{"t":"LAYOUT VS INSTD \u00b7 ST-FLR-FIX DETAIL","m":"detail","p":["ST","FL"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","CM","FILLED","GAP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor","CM":"CM","FILLED":"Filled","GAP":"Remarks (GAP)"},"tl":"ST-FLR lines","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-blank-1l":{"t":"LAYOUT-BLANK \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CM"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CM":"CM"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-lo-blank":{"t":"LAYOUT-BLANK \u00b7 BLANK LAYOUT ATTACHMENT DETAIL","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CM"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CM":"CM"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-num-1l":{"t":"LAYOUT-NUMBERING \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CM"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CM":"CM"},"tl":"Current vetted fixtures","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"d"},"pln-lo-num":{"t":"LAYOUT-NUMBERING \u00b7 NUMBERING LAYOUT FROM STORES DETAIL","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","CM"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","CM":"CM"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-flrfix-1l":{"t":"PAN-INDIA FLR FIX \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","CM","FILLED"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor","CM":"CM","FILLED":"Filled"},"tl":"ST-FLR lines","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-lo-flrfix":{"t":"PAN-INDIA FLR FIX \u00b7 ST-FLR-FIX DETAIL","m":"detail","p":["ST","FL"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","CM","FILLED"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor","CM":"CM","FILLED":"Filled"},"tl":"ST-FLR lines","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-bgt-1l":{"t":"PAN-INDIA INST VS BGT FIX \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","MONTH":"Month"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-lo-bgt":{"t":"PAN-INDIA INST VS BGT FIX \u00b7 STORE DETAIL","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","MONTH":"Month"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-alloc-1l":{"t":"INSTALLED VS ALLOCATION \u00b7 ONE LINER","m":"tree","p":["ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store"},"tl":"Stores","mx":"report_one","cm":false,"f0":"_d_ZONE","tf":"q"},"pln-lo-alloc":{"t":"INSTALLED VS ALLOCATION \u00b7 STORE DETAIL","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-opt-pr-seg":{"t":"OPT PR LIVE (SEG) \u00b7 RDC-MJ-MONTH-OPTION","m":"detail","p":["RDC","SEG","DIV","SUB_DIV","MAJ_CAT","MONTH","RNG_SEG","OPT"],"st":["RDC"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT"],"at":["MONTH","RNG_SEG","OPT"],"dn":{"RDC":"RDC","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ-CAT","MONTH":"MONTH","RNG_SEG":"RNG SEG","OPT":"OPT NO"},"tl":"PUR OP-QTY (approved months)","mx":"report_detail","cm":false,"f0":"_d_RDC_CD","tf":"q"},"pln-mrst-c-art-09":{"ocl":1,"tbg":"#FDE9D9","sv":"xl1","t":"MRST C-ARTICLE \u00b7 09-ST-MJ-SLAB (EXCEL VIEW)","m":"detail","p":["ST","FL","SEG","DIV","SUB_DIV","MAJ_CAT","SSN","SLAB"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","SLAB"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FL":"ST FLR","SLAB":"SLAB WISE DISC"},"tl":"MTD sale (Rs lakh)","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"d"},"pln-lo-stfixgap":{"t":"ST FIX GAP \u00b7 INST VS BGT VS ALLOC \u00b7 STORE DETAIL","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","BGT_GAP","ALC_GAP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","BGT_GAP":"INST VS BGT GAP","ALC_GAP":"INST VS ALC GAP"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-stflfixgap":{"t":"ST FL FIX GAP \u00b7 INST VS BGT VS ALLOC \u00b7 ST-FLR DETAIL","m":"detail","p":["ST","FL"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL","BGT_GAP","ALC_GAP"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor","BGT_GAP":"INST VS BGT GAP","ALC_GAP":"INST VS ALC GAP"},"tl":"ST-FLR lines","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-kids-sum":{"t":"PAN-INDIA ST_FLR_FIX (KIDS) \u00b7 ST WISE SUMMARY","m":"detail","p":["ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FILLED"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FILLED":"Filled"},"tl":"Stores","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-lo-kids-flr":{"t":"PAN-INDIA ST_FLR_FIX (KIDS) \u00b7 ST-FLR DETAIL","m":"detail","p":["ST","FL"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":[],"at":["ST_TYP","ST_STAT","OLD_NEW","FL"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FL":"Floor"},"tl":"ST-FLR lines","mx":"report_detail","cm":false,"f0":"_d_ST_CD","tf":"q"},"pln-gap-lysp-1l":{"t":"BGT SALE vs LYSP GAP \u00b7 ONE LINER","m":"tree","p":["MONTH","ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","FY":"Financial year"},"tl":"BGT vs LYSP gap (all months)","mx":"gap_one","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-gap-lysp":{"t":"BGT SALE vs LYSP GAP \u00b7 ST-MJ","m":"detail","p":["MONTH","ST","SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","FY":"Financial year"},"tl":"BGT vs LYSP gap (all months)","mx":"gap_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-gap-auto-1l":{"t":"BGT SALE vs AUTO SALE GAP \u00b7 ONE LINER","m":"tree","p":["MONTH","ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","FY":"Financial year"},"tl":"Auto vs BGT gap (all months)","mx":"gap_one","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-gap-auto":{"t":"BGT SALE vs AUTO SALE GAP \u00b7 ST-MJ","m":"detail","p":["MONTH","ST","SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MONTH":"Month","FY":"Financial year"},"tl":"Auto vs BGT gap (all months)","mx":"gap_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-gap-ssn":{"t":"SALE BGT SSN vs LYSP SSN GAP (FY \u203a SEASON \u203a ZONE)","m":"tree","p":["FY","SSN","MONTH","ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"FY","SSN":"Season","MONTH":"Month"},"tl":"Season BGT vs LYSP gap","mx":"gap_one","cm":false,"f0":"_d_FY","tf":"v"},"pln-gap-ssn-gr":{"t":"BGT SALE SSN MONTH GR / DGR \u00b7 ST-SSN","m":"detail","p":["MONTH","ST","SSN"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","MONTH":"Month","FY":"Financial year","SSN":"Season"},"tl":"BGT sale (all months)","mx":"gap_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-fest-split":{"t":"DAY WISE FESTIVAL SPLIT \u00b7 ST-MJ","m":"detail","p":["MONTH","ST","SEG","DIV","SUB_DIV","MAJ_CAT","STATUS","FESTIVAL","SSN","SSN_PERIOD"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","MONTH","FY","STATUS","FESTIVAL","SSN_PERIOD"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","MONTH":"Month","FY":"Financial year","STATUS":"Status","FESTIVAL":"Festival","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","SSN_PERIOD":"SSN period"},"tl":"BGT STR SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"v"},"pln-grid-rng-seg":{"t":"GRID BGT SALE + DISP PLAN \u00b7 RNG SEG","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","RNG_SEG"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","RNG_SEG"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","RNG_SEG":"Range segment"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-mvgr1":{"t":"GRID BGT SALE + DISP PLAN \u00b7 FAB MVGR-1","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","MVGR1"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","MVGR1"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MVGR1":"Fab MVGR-1"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-mvgr2":{"t":"GRID BGT SALE + DISP PLAN \u00b7 FAB MVGR-2","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","MVGR2"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","MVGR2"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","MVGR2":"Fab MVGR-2"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-sz":{"t":"GRID BGT SALE + DISP PLAN \u00b7 SIZE","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","SZ"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","SZ"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","SZ":"Size"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-fit":{"t":"GRID BGT SALE + DISP PLAN \u00b7 FIT","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","FIT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","FIT"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","FIT":"Fit"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-clr":{"t":"GRID BGT SALE + DISP PLAN \u00b7 COLOUR","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","CLR"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN","CLR"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","CLR":"Colour"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-vnd":{"t":"GRID BGT SALE + DISP PLAN \u00b7 VENDOR","m":"tree","p":["FY","MONTH","STATE","RDC","ST","DIV","SUB_DIV","MAJ_CAT","SSN","VND"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_TYP","ST_STAT","OLD_NEW","FY","MONTH","VND"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","FY":"Financial year","MONTH":"Month","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Season","VND":"Vendor"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-maj-stk-vw":{"t":"VW_GRID_SALE_DISP_STK_PLAN","m":"detail","p":["FY","MONTH_YEAR","MONTH_DATE","ST_CD","ST_NM","STATE","RDC_CD","DIV","SUB_DIV","MAJ_CAT"],"st":["STATE"],"pr":["DIV","SUB_DIV","MAJ_CAT"],"at":["FY","MONTH_YEAR","MONTH_DATE","ST_CD","ST_NM","RDC_CD"],"dn":{"FY":"FY","MONTH_YEAR":"MONTH_YEAR","MONTH_DATE":"MONTH_DATE","ST_CD":"ST_CD","ST_NM":"ST_NM","STATE":"STATE","RDC_CD":"RDC_CD","DIV":"DIV","SUB_DIV":"SUB_DIV","MAJ_CAT":"MAJ_CAT"},"tl":"BGT_SALE_V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-grid-avg-gap-dtl":{"t":"GRID PLAN MONTH VS AVG \u00b7 DETAIL","m":"detail","p":["LEVEL","FY","MONTH_YEAR","ST_CD","ST_NM","STATE","RDC_CD","DIV","SUB_DIV","MAJ_CAT"],"st":["STATE"],"pr":["DIV","SUB_DIV","MAJ_CAT"],"at":["LEVEL","FY","MONTH_YEAR","ST_CD","ST_NM","RDC_CD"],"dn":{"LEVEL":"LEVEL","FY":"FY","MONTH_YEAR":"MONTH_YEAR","ST_CD":"ST_CD","ST_NM":"ST_NM","STATE":"STATE","RDC_CD":"RDC_CD","DIV":"DIV","SUB_DIV":"SUB_DIV","MAJ_CAT":"MAJ_CAT"},"tl":"SALE_V (all months)","mx":"report_detail","cm":false,"f0":"_d_LEVEL","tf":"v"},"pln-mrdc-mj-grid":{"t":"MRDC MJ GRID-WISE REPORT","m":"detail","p":["FY","MONTH_YEAR","SEG","DIV","SUB_DIV","MAJ_CAT","SSN","FATHER_GRID","CHILD_GRID","ALL_GRID"],"st":[],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["FY","MONTH_YEAR","FATHER_GRID","CHILD_GRID","ALL_GRID"],"dn":{"FY":"FY","MONTH_YEAR":"MONTH YEAR","SEG":"SEG","DIV":"DIV","SUB_DIV":"SUB DIV","MAJ_CAT":"MAJ CAT","SSN":"SSN","FATHER_GRID":"FATHER GRID","CHILD_GRID":"CHILD GRID","ALL_GRID":"ALL GRID"},"tl":"BGT SALE V (all months)","mx":"report_detail","cm":false,"f0":"_d_FY","tf":"v"},"pln-roll-lysp-1l":{"t":"ROLLING GAP \u00b7 ONE LINER","m":"tree","p":["MONTH","ZONE","REG","ST"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_CODE","ST_TYP","ST_STAT","OLD_NEW","MONTH","SSN_PLAN","MJ_ST"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_CODE":"Store code","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Product SSN","MONTH":"Month","SSN_PLAN":"Season (1-4)","MJ_ST":"Category status"},"tl":"Rolling FIX (all months)","mx":"gap_one","cm":false,"f0":"_d_MONTH_DATE","tf":"d"},"pln-roll-lysp":{"t":"PLANNING ROLLING GAP ST-MJ","m":"detail","p":["MONTH","ST","MAJ_CAT"],"st":["ZONE","REG","STATE","CLUSTER","RDC","ST"],"pr":["SEG","DIV","SUB_DIV","MAJ_CAT","SSN"],"at":["ST_CODE","ST_TYP","ST_STAT","OLD_NEW","MONTH","SSN_PLAN","MJ_ST"],"dn":{"ZONE":"Zone","REG":"Region","STATE":"State","CLUSTER":"Cluster","RDC":"RDC","ST":"Store","ST_CODE":"Store code","ST_TYP":"Store type","ST_STAT":"Store status","OLD_NEW":"Old / new store","SEG":"Segment","DIV":"Division","SUB_DIV":"Sub-division","MAJ_CAT":"Maj-cat","SSN":"Product SSN","MONTH":"Month","SSN_PLAN":"Season (1-4)","MJ_ST":"Category status"},"tl":"Rolling FIX (all months)","mx":"gap_detail","cm":false,"f0":"_d_MONTH_DATE","tf":"d"},"pln-dgap-div-contb":{"t":"DIV-MODEL CONTB% VS BGT CONTB% \u00b7 ST-DIV","m":"detail","p":["MONTH","ST","DIV"],"st":["ZONE","REG","STATE","RDC","ST"],"pr":["DIV"],"at":["MONTH","HUB","ST_STAT","GAP_TYPE"],"dn":{"MONTH":"Month","ZONE":"Zone","REG":"Region","STATE":"State","RDC":"RDC","ST":"Store","HUB":"Hub","ST_STAT":"Store status","DIV":"Division","GAP_TYPE":"Gap type"},"tl":"Stores","mx":"gap_detail","cm":false,"f0":"_d_MONTH_DT","tf":"q"}};
    var CODES = Object.keys(RPT);
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : CODES[0]; }
    function R() { return RPT[rk()]; }
    // 17-Nov-2026: ?div=<division> (the PRODUCT HIERARCHY > MENS / KIDS / ... folders) - the report opens filtered to that
    // division, with its own saved layout and the division in the title
    function dv() { var d = String(M.qs("div") || "").toUpperCase(); return /^[A-Z0-9_&-]{1,20}$/.test(d) ? d : ""; }
    var P = Object.assign({}, SHARED, {
      short: "Planning", wideDims: ["ST_NM", "RDC_NM", "HUB_NM", "REF_ST_NM"], storeAttrH: [], storePill: "Store", prodPill: "Product", noticeFold: true, totalRows: true, groupDefault: true,
      grain: "report", allName: "all rows", rowLabel: "Rows",
      gbyNames: {}, sortRe: /^$/, rebuildTitle: "", rebuildAsk: ["", ""],
      notBuilt: "This planning report has no rows in DFS yet - it shows DFS's plan as soon as one is approved / saved there.",
      sub: "DFS planning (Akash sir module) as a MIS explorer - the live, approved plan straight from DFS. Detail = every row; Tree = drill down by store or product with subtotals. Month-wise plans: pick the month in the M1 / M2 headings.",
      searchPh: "Jump to zone, region, store, segment, maj-cat…",
      tileKeys: ["Plan as of", "Total", "Rows"],
      tiles: function (v, ready, name) {
        var r = R(), t = Number(v.T_MAIN);
        return [{ k: "Plan as of", v: (ready && ready.run_id) || "–", s: "last approval / save in DFS" },
          { k: r.tl, v: r.tf === "v" ? M.compact(t) : r.tf === "p" ? (isFinite(t) ? t.toFixed(1) + "%" : "–") : M.fmt(t, r.tf === "d" ? "dec" : "int"), s: name },
          { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: "DFS rows in this view" }];
      },
      init: function (st, LV) {
        var r = R(), lv = r.p.filter(function (k) { return LV[k]; });
        st.view = "detail";
        if (lv.length) st.levels = lv.slice();
        if (dv() && LV.DIV) st.filters = { DIV: [dv()] };
        // 18-Nov-2026: the day-wise sale plan reports open on the current month (Month stays a filter to change)
        if (r.cm && LV.CAL_MONTH) { var _d = new Date(); st.filters = Object.assign({}, st.filters, { CAL_MONTH: [_d.getFullYear() + "-" + ("0" + (_d.getMonth() + 1)).slice(-2)] }); }
      }
    });
    Object.defineProperty(P, "api", { get: function () { return "/api/v1/mis/pln-x/" + rk(); } });
    Object.defineProperty(P, "title", { get: function () { return R().t + (dv() ? " · " + dv() : ""); } });
    Object.defineProperty(P, "stem", { get: function () { return rk().toUpperCase().replace(/-/g, "_") + (dv() ? "_" + dv() : ""); } });
    Object.defineProperty(P, "stateKey", { get: function () { return "plnx3.state." + rk() + (dv() ? "." + dv() : "") + (R().sv ? "." + R().sv : ""); } });
    // 25-Nov-2026 (MRST 09-ST-MJ-SLAB "exactly same UI with color"): per-report Excel options in RPT - ocl = column groups
    // start folded (the Excel's hidden columns), tbg = total-row fill as the Excel, sv = a new saved-state key so viewers get it
    Object.defineProperty(P, "oclDefault", { get: function () { return !!R().ocl; } });
    (function () { var css = ""; CODES.forEach(function (k) { if (RPT[k].tbg && /^#[0-9A-Fa-f]{6}$/.test(RPT[k].tbg))
      css += "html[data-plnx=\"" + k + "\"] table.sx tr.sx-tot td{background:" + RPT[k].tbg + "}"; });
      // 25-Nov-2026 (user: "filter same like excel"): LAYOUT reports (pln-lo-*) - the column filter button always sits in the
      // heading (Excel AutoFilter arrow); the other heading tools still show on hover
      css += "html[data-plnx^=\"pln-lo-\"] .sx-wrap:not(.sx-noic) table.sx th.c .ic{position:static!important;display:flex!important;justify-content:flex-end;background:none;border:0;box-shadow:none;padding:0;margin-top:2px!important}" + "html[data-plnx^=\"pln-lo-\"] table.sx th.c:not(:hover) .ic>:not([aria-label^=\"Filter \"]){display:none!important}" + "html[data-plnx^=\"pln-lo-\"] table.sx th.c .ic>button[aria-label^=\"Filter \"]{border-color:#7f7f7f;color:#333}";
      if (css) document.head.appendChild(el("style", { id: "plnx-xl-css", text: css }));
      if (/^\/mis\/pln-explorer/.test(location.pathname)) document.documentElement.setAttribute("data-plnx", rk()); })();

    Object.defineProperty(P, "frozen0", { get: function () { return R().f0; } });
    Object.defineProperty(P, "storeH", { get: function () { return ["COMPANY"].concat(R().st); } });
    Object.defineProperty(P, "prodH", { get: function () { return R().pr; } });
    Object.defineProperty(P, "attrH", { get: function () { return R().at; } });
    Object.defineProperty(P, "dimNames", { get: function () { return R().dn; } });
    Object.defineProperty(P, "gbyCommon", { get: function () { var r = R(); return [r.p.slice(0, 1), r.p, r.st.slice(-1)].filter(function (g) { return g.length; }); } });
    Object.defineProperty(P, "presetLabels", { get: function () { var r = R(), n = function (ks) { return ks.map(function (k) { return r.dn[k] || k; }).join(" › "); };
      return { store: "Store-first: " + n(r.st.concat(r.pr)), product: "Product-first: " + n(r.pr.concat(r.st)) }; } });
    P.gbFree = function () { return rk() === "pln-roll-lysp"; };
    P.pickHid = function (pk) { return rk() === "pln-grid-avg-gap-dtl" && pk === "MRDC" ? { _d_ST_CD: 1, _d_ST_NM: 1, _d_STATE: 1, _d_RDC_CD: 1 } : null; };   // 03-Dec-2026 (user): MRDC hides the store columns   // 01-Dec-2026 (user): ROLLING GAP · ST-MJ - drill-path columns can be hidden too
    register("pln-explorer", P);
  })();

  // DFS SAVED MIS REPORTS (18-Nov-2026, user: "new view added in DFS - VW_MIS_DAY_WISE_RXL_SUMMARY - in V2Pulse"): a DFS
  // saved report, re-dated to the newest loaded day and stored by Snowflake (PULSE.SP_REFRESH_DFS_RPT), as an explorer.
  // ?rpt=<slug>; server pulse/modules/mis_dfs_rpt_explorers.py (/api/v1/mis/dfs-x/<slug>).
  (function () {
    var RPT = { "day-wise-rxl-summary": { t: "Day Wise RXL Summary", st: "DWRXL" } };
    var CODES = Object.keys(RPT);
    function rk() { var k = String(M.qs("rpt") || "").toLowerCase(); return RPT[k] ? k : CODES[0]; }
    var P = Object.assign({}, SHARED, {
      short: "DFS report", frozen0: "_d_ST_NM", noticeFold: true,
      // 18-Nov-2026 (user: "like we did in Day Wise Trend Explorer"): the same TIME hierarchy and Period box - Year (FY) ›
      // Quarter › Month › Week › Day, Festival / Season (the admin's calendar, shared with Day Wise Trend)
      timePill: "Time hierarchy",
      period: { min: "2026-11-01",
        types: [["Day", "DAY"], ["Week", "WK"], ["Month", "MON"], ["Qtr", "QTR"], ["Year", "FY"], ["Festival", "FEST_YR"], ["Season", "SSN_YR"]],
        rows: [["Store", ["ST"]], ["Zone (retail)", ["ZONE_R"]], ["Store status (old / new / INC)", ["ST_STATS"]], ["Region", ["REG"]], ["Cluster", ["CLUSTER"]],
               ["State", ["STATE"]], ["Zone × Store", ["ZONE_R", "ST"]], ["Company", []]] },
      noLabelCols: ["DAY", "MON"],
      // 18-Nov-2026: the headings of the user's Excel format DAY-WISE-RXL-TD-MTD-SALES-SUMMARY
      dimNames: { DAY_LBL: "DATE", WK_LBL: "TIME HIERARCHY (WEEK)", MON_LBL: "MTH", QTR_LBL: "TIME HIERARCHY (QTR)",
                  FY_LBL: "TIME HIERARCHY (YEAR)", FEST_YR: "TIME HIERARCHY (FESTIVAL)", SEASON_YR: "TIME HIERARCHY (SEASON)", WK_NM: "WEEK DATES",
                  ST_NM: "ST-NM", ST_CD: "ST-CD", ST_OP_DT: "ACT OP-DT", STATE: "STATE-NM", D_PUJA: "DURGA PUJA", ACT_ST_AREA: "AREA NEW (SQ FT)",
                  ZONE_RETAIL: "ZONE", REG: "REG", CLUSTER: "CLUSTER", OLD_NEW: "ST-STATS TD", ST_STATS: "ST-STATS", WK_SHORT: "DAY WEEK" },
      dimFmt: {
        DAY_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[3] + "/" + m[2] + "/" + m[1] : v; },
        MON_LBL: function (v) { var m = v.match(/^(\d{4})-(\d{2})$/), N = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]; return m ? N[Number(m[2]) - 1] + "-" + m[1].slice(2) : v; } },
      timeH: ["FY", "QTR", "MON", "WK", "DAY"], timeAttrH: ["FEST", "FEST_YR", "SSN_W", "SSN_YR"],
      storeH: ["COMPANY", "ZONE_R", "ZONE", "REG", "ST"], storeAttrH: ["ST_STATS", "CLUSTER", "AREA", "STATE", "DPUJA", "ST_STAT", "ST_TYP"], prodH: [], attrH: [],
      storePill: "Store", prodPill: "Product", wideDims: ["ST_NM"],
      // 19-Nov-2026: rows grouped by store (Period box: store x month…) keep the store's own columns (zone, region, opening date…)
      levelExtras: { ST: [["ST_OP_DT", "ACT OP-DT"], ["STATE", "STATE-NM"], ["D_PUJA", "DURGA PUJA"], ["ACT_ST_AREA", "AREA NEW"], ["ZONE_RETAIL", "ZONE"], ["REG", "REG"], ["CLUSTER", "CLUSTER"], ["OLD_NEW", "ST-STATS TD"], ["ST_STATS", "ST-STATS"]] },
      grain: "store", allName: "all stores", rowLabel: "Stores",
      gbyNames: { AREA: "Area", ZONE_R: "Zone", ST_STATS: "ST-STATS", DPUJA: "Durga Puja", FY: "Year", QTR: "Quarter", MON: "Month", WK: "Week", DAY: "Day", FEST: "Festival", FEST_YR: "Festival × year", SSN_W: "Season", SSN_YR: "Season × year" },
      // the time comes from the Period box: a preset is the ROWS (x the picked period)
      gbyCommon: [["ST"], ["ST_STATS"], ["ZONE_R"], ["ZONE_R", "ST"], ["REG"], ["CLUSTER"], ["STATE"], ["DPUJA"]],
      sortRe: /^S_TD__SALE_V$/, notBuilt: "This DFS report is built automatically each morning once the day's sale and stock are loaded.",
      presetLabels: { store: "Day › Zone (retail) › Region › Store", product: "Day › Zone (retail) › Region › Store" },
      searchPh: "Jump to a month, week, day, festival, store, region, zone…",
      sub: "DFS's saved MIS report, one row per store, re-dated to the newest loaded day (DFS's own view reads last month's last day).",
      rebuildTitle: "Re-date and store the DFS report again now",
      rebuildAsk: ["Rebuild this DFS report?", "It re-reads DFS's report SQL for the newest loaded day - about a minute of Snowflake time. The current table stays in use until the new one is ready."],
      tileKeys: ["As of", "Sale", "RXL", "LYSP", "Rows"],
      tiles: function (v, ready, name) {
        var s = Number(v.T_SALE), r = Number(v.T_RXL), l = Number(v.T_LYSP);
        return [asOfTile(ready, "DFS report re-dated to this day"),
          { k: "Sale", v: M.compact(s), s: "the days in view · " + name },
          { k: "RXL", v: M.compact(r), s: isFinite(s / r) && r ? "achieved " + (s / r * 100).toFixed(1) + "%" : "RXL sale of the day" },
          { k: "LYSP", v: M.compact(l), s: isFinite(s / l) && l ? "growth " + ((s / l - 1) * 100).toFixed(1) + "%" : "last year same day" },
          { k: "Rows", v: M.fmt(v.N_ROWS, "int"), s: "store x day rows matching the slicers / filters" }];
      }
    });
    Object.defineProperty(P, "api", { get: function () { return "/api/v1/mis/dfs-x/" + rk(); } });
    Object.defineProperty(P, "title", { get: function () { return RPT[rk()].t; } });
    Object.defineProperty(P, "stem", { get: function () { return RPT[rk()].st; } });
    Object.defineProperty(P, "stateKey", { get: function () { return "dfsx.state." + rk(); } });
    register("dfs-explorer", P);
  })();
})();
