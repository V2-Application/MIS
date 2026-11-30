/* RDC Category Review — portal behaviour for the "Refresh dashboard" button.
 *
 * In the dashboard copy the button opened instructions to ask Claude Code. Here it
 * builds a new snapshot on the server (ml-engine app/rdc_review/job.py): ~20
 * Snowflake exports plus the purchase exports, 15-25 min, then the new snapshot
 * is stored and every portal user gets it. Only aks_rdc_review:manage may start
 * one; anyone viewing sees a run in progress. Calls go through the parent page
 * (window.rcPortal: refresh, refreshStatus, reload), which owns the login.
 */
(function () {
  const portal = window.rcPortal;
  const old = document.getElementById('refresh-btn');
  const panel = document.getElementById('refresh-panel');
  if (!portal || !old || !panel || !portal.refreshStatus) return;

  const btn = old.cloneNode(true);   // drops the dashboard copy's click handler (show instructions)
  old.replaceWith(btn);
  btn.hidden = !portal.canRefresh;
  btn.title = 'Build a new snapshot from Snowflake now (15–25 min)';
  document.documentElement.classList.add('rc-portal');

  let timer = null;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function show(s) {
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    const total = s.total || 12, done = Math.min(s.done || 0, total);
    const parts = [];
    if (s.state === 'running') {
      parts.push(el('p', null, 'Building a new snapshot from Snowflake' + (s.by ? ' (started by ' + s.by + ' at ' + (s.started_at || '').slice(11, 16) + ')' : '') +
        '. This takes 15–25 minutes; you can keep using the page or leave it.'));
      const bar = el('div', 'rc-prog'); const fill = el('span'); fill.style.width = Math.round(100 * done / total) + '%'; bar.append(fill);
      parts.push(bar, el('p', 'rc-asof', 'Step ' + Math.min(done + 1, total) + ' of ' + total + ': ' + (s.step || 'starting') + (s.anchor ? ' · sales to ' + s.anchor : '')));
    } else if (s.state === 'done') {
      parts.push(el('p', null, 'New snapshot ready' + (s.snap ? ' (' + s.snap.slice(6, 8) + '-' + s.snap.slice(4, 6) + '-' + s.snap.slice(0, 4) + ')' : '') + (s.finished_at ? ', finished ' + s.finished_at.slice(11, 16) : '') + '.'));
      const open = el('button', 'rc-btn rc-primary', 'Open the new snapshot');
      open.type = 'button';
      open.addEventListener('click', () => { if (s.snap) window.dash.setParams({ snap: s.snap }); portal.reload(); });
      parts.push(open);
    } else if (s.state === 'error') {
      parts.push(el('p', 'rc-fail', 'The refresh failed: ' + (s.error || 'unknown error')));
      parts.push(el('p', 'rc-asof', 'The snapshots already loaded are unchanged.'));
    }
    if (s.log && s.log.length) {
      const d = el('details', 'rc-log'); d.append(el('summary', null, 'Run log'), el('pre', null, s.log.slice(-40).join('\n')));
      parts.push(d);
    }
    panel.replaceChildren(...parts);
  }

  function poll() {
    clearTimeout(timer);
    portal.refreshStatus().then((s) => {
      if (s.state === 'running') { show(s); timer = setTimeout(poll, 5000); }
      else if (s.state === 'done' || s.state === 'error') {
        // a finished run is news only if this snapshot list does not have it yet
        const known = (portal.snaps || []).some((x) => x.id === s.snap);
        if (s.state === 'error' || !known) show(s);
      }
    }).catch(() => { timer = setTimeout(poll, 15000); });
  }

  btn.addEventListener('click', () => {
    if (!panel.hidden) { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); return; }
    if (!window.confirm('Build a new snapshot from Snowflake now?\n\nIt runs on the server for 15–25 minutes and replaces today’s snapshot for everyone when it finishes.')) return;
    btn.disabled = true;
    portal.refresh()
      .then((s) => { show(s); timer = setTimeout(poll, 3000); })
      .catch((e) => { panel.hidden = false; panel.replaceChildren(el('p', 'rc-fail', 'Could not start the refresh: ' + e.message)); poll(); })
      .then(() => { btn.disabled = false; });
  });

  poll();   // a run already in progress (started here or by someone else) shows straight away
})();
