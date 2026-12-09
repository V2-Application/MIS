/* V2Pulse MIS page shim (MIS app, V2Pulse module, phase 2). Runs before V2Pulse's core.js inside the frame that
   frontend/src/modules/v2pulse/pages/MisExplorerPage.jsx opens.

   1. Address: the frame opens /v2pulse-mis/index.html?p=/mis/pln-explorer&rpt=...; V2Pulse's router reads
      location.pathname, so the address becomes /mis/pln-explorer?rpt=...&embed=1 (same page, no load).
   2. API: V2Pulse calls /api/v1/mis/... and /api/v1/me with its own cookie. Here those go through the parent
      window's bridge - the MIS app's own API client, so its sign-in, token refresh and permissions apply - to
      /api/v2pulse/mis/... . The token itself never enters this frame.
   3. Session end / address changes are handed to the parent page. */
(function () {
  "use strict";
  var P = window.parent !== window ? window.parent : null;
  function bridge() { return P && P.__v2pulseBridge; }

  // 1. the address V2Pulse's router expects
  var q = new URLSearchParams(location.search), path = q.get("p") || "/mis/pln-explorer";
  if (!/^\/mis\/[a-z0-9-]{1,60}$/.test(path)) path = "/mis/pln-explorer";
  q.delete("p"); q.set("embed", "1");
  history.replaceState(null, "", path + "?" + q.toString());

  // 2. the API calls
  var realFetch = window.fetch.bind(window);
  function mapUrl(u) {
    if (/^\/api\/v1\/me(\?|$)/.test(u)) return "/v2pulse/mis/platform-me";
    if (/^\/api\/v1\/mis\//.test(u)) return u.replace(/^\/api\/v1\/mis\//, "/v2pulse/mis/");
    return null;
  }
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var abs = url.replace(location.origin, "");
    var mapped = mapUrl(abs);
    if (!mapped) {
      // nothing else of the app's API is for this page
      if (/^\/api\//.test(abs)) return Promise.resolve(new Response('{"error":"Not available here."}', { status: 404, headers: { "Content-Type": "application/json" } }));
      return realFetch(input, init);
    }
    var b = bridge();
    if (!b) return Promise.resolve(new Response('{"error":"Open this page from the MIS app."}', { status: 401, headers: { "Content-Type": "application/json" } }));
    init = init || {};
    var headers = {};
    if (init.headers) Object.keys(init.headers).forEach(function (k) { if (/^(content-type|accept)$/i.test(k)) headers[k] = init.headers[k]; });
    return b.request({ method: (init.method || "GET").toUpperCase(), url: mapped, body: init.body, headers: headers, signal: init.signal })
      .then(function (r) { return new Response(r.status === 204 ? null : r.data, { status: r.status, headers: r.headers }); });
  };

  // 3. hand-offs to the parent page
  document.addEventListener("DOMContentLoaded", function () {
    if (!window.MIS) return;
    window.MIS.toLogin = function () { if (P) P.location.href = "/login"; };
    var push = history.pushState, rep = history.replaceState;
    function tell() { if (P && P.__v2pulseBridge && P.__v2pulseBridge.onRoute) P.__v2pulseBridge.onRoute(location.pathname, location.search); }
    history.pushState = function () { var r = push.apply(history, arguments); tell(); return r; };
    history.replaceState = function () { var r = rep.apply(history, arguments); tell(); return r; };
  });
})();
