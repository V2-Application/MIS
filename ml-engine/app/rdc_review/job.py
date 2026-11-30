"""Build a new RDC Category Review snapshot from Snowflake and store it for the portal page.

Run by the page's Refresh button (POST /aks/rdc-review/refresh, routes/aks_rdc_review.py) in a background thread,
or by hand:  python -m app.rdc_review.job   (from ml-engine/, with its venv)

1. Checks. ANCHOR = the latest day of BRONZE.DAY_WISE_ST_VAR_SALE whose store count is at least 90 % of the median
   of the 14 days before it (a day still loading has far fewer stores); when that is the 1st of a month the snapshot
   closes the previous month instead (ANCHOR = the last day of it). EXCLUDE = days in the 30 to ANCHOR that are
   missing or under half the median. MONTH_END = the latest month of AKS_SILVER.SLV_FCT_MTH_REF with actual sales,
   up to ANCHOR's month when ANCHOR is a month end, else up to the month before. L12M ends on the latest month
   PUBLIC.ZZ_SALE2Y_VAR_MTH has, up to MONTH_END.
2. SQL from the generators beside this file (gen_cur, gen_po, gen_sql, gen_splan; each takes its dates on the command
   line and writes sql/*.sql), run PAR (6) at a time on their own connections, rows to CSV as the export always wrote
   them; the purchase exports (3.) run alongside.
3. Purchase exports (purchase/: plan vs PO pivot, sub-level grids, PO performance), dated from the refresh day.
4. meta.json (the snapshot entry the page reads: labels, windows, day counts, flags), then load.py stores it all.

Snapshot id = the refresh date (YYYYMMDD); refreshing twice on one day replaces that day's snapshot.
Work folder: <repo>/logs/rdc_review/<id> (RDC_REVIEW_WORK overrides <repo>/logs/rdc_review).
"""
import csv
import datetime as dt
import decimal
import hashlib
import json
import os
import statistics
import subprocess
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
ML = os.path.abspath(os.path.join(HERE, '..', '..'))
WORK = os.environ.get('RDC_REVIEW_WORK') or os.path.abspath(os.path.join(ML, '..', 'logs', 'rdc_review'))

STEPS = ['Checks', 'Category review', 'Store counts', 'Pending PO', 'All articles', 'TY vs LY daily', 'TY vs LY months',
         'Last 12 months', 'Sales plan', 'Purchase plan vs PO', 'Purchase grids', 'PO performance', 'Load']

_lock = threading.Lock()
_slock = threading.Lock()   # STATUS log / status.json, written from the export threads
STATUS = {'state': 'idle'}
# exports run this many at a time, each on its own connection (AKS_WH_L runs 8 queries at once before queueing)
PAR = int(os.environ.get('RDC_REVIEW_PAR') or 6)

MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
MFULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
         'November', 'December']


# ── formatting ──────────────────────────────────────────────────────────────

def dmy(d):
    return f'{d.day} {MN[d.month - 1]} {d.year}'


def rng(a, b, year=True):
    """'25–31 Oct 2026', '2 Nov–1 Dec', '4 Oct–3 Nov 2026', with the year once when both share it."""
    y = f' {b.year}' if year else ''
    if (a.year, a.month) == (b.year, b.month):
        return f'{a.day}–{b.day} {MN[b.month - 1]}{y}'
    if a.year == b.year:
        return f'{a.day} {MN[a.month - 1]}–{b.day} {MN[b.month - 1]}{y}'
    return f'{dmy(a)}–{dmy(b)}' if year else f'{a.day} {MN[a.month - 1]} {a.year}–{b.day} {MN[b.month - 1]} {b.year}'


def _cell(v):
    """The value as the exports always wrote it: Decimal / float without trailing zeros, dates ISO, NULL blank."""
    if v is None:
        return ''
    if isinstance(v, (dt.date, dt.datetime)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        v = format(v, 'f')
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        v = str(v)
    if isinstance(v, str):
        try:
            f = float(v)
            return ('%d' % f) if f == int(f) else ('%g' % f)
        except (ValueError, OverflowError):
            return v
    return v


# ── status ──────────────────────────────────────────────────────────────────

def _save():
    with _slock:
        _save_locked()


def _save_locked():
    try:
        os.makedirs(WORK, exist_ok=True)
        with open(os.path.join(WORK, 'status.json'), 'w', encoding='utf-8') as f:
            json.dump(STATUS, f)
    except OSError:
        pass


def status():
    if STATUS.get('state') == 'idle':
        try:
            return json.load(open(os.path.join(WORK, 'status.json'), encoding='utf-8'))
        except (OSError, ValueError):
            pass
    return dict(STATUS)


def _step(name, msg=''):
    STATUS['step'] = name
    STATUS['done'] = STEPS.index(name) if name in STEPS else STATUS.get('done', 0)
    STATUS.setdefault('log', []).append(f'{time.strftime("%H:%M:%S")} {name}{": " + msg if msg else ""}')
    _save()


def _log(msg):
    with _slock:
        STATUS.setdefault('log', []).append(f'{time.strftime("%H:%M:%S")}   {msg}')
        _save_locked()


# ── Snowflake ───────────────────────────────────────────────────────────────

def _conn():
    sys.path.insert(0, ML)
    from dotenv import load_dotenv
    load_dotenv(os.path.join(ML, '.env'))
    from app.db import get_snowflake_connection
    return get_snowflake_connection()


def _rows(cur, sql):
    cur.execute(sql)
    return [d[0] for d in cur.description], cur.fetchall()


def _export(cur, sql_path, out_path, keep=None):
    """Run one generated statement and write its rows; returns (cols, rows) as written."""
    sql = open(sql_path, encoding='utf-8').read().strip().rstrip(';')
    t = time.time()
    cols, rows = _rows(cur, sql)
    rows = [[_cell(v) for v in r] for r in rows]
    if keep:
        i = cols.index(keep[0])
        rows = [r for r in rows if keep[1](r[i])]
    if out_path:
        _write(out_path, cols, rows)
    _log(f'{os.path.basename(sql_path)}: {len(rows):,} rows, {time.time() - t:.0f}s')
    return cols, rows


def _parallel(tasks):
    """Run {name: (sql_path, out_path)} exports PAR at a time, one connection per worker thread; {name: (cols, rows)}.
    The statements are independent reads, so only their wall time changes: they used to run one after another."""
    local, conns = threading.local(), []

    def run(item):
        name, (sql_path, out_path) = item
        if not hasattr(local, 'cur'):
            c = _conn()
            conns.append(c)
            local.cur = c.cursor()
        return name, _export(local.cur, sql_path, out_path)

    try:
        with ThreadPoolExecutor(max_workers=PAR, thread_name_prefix='rdc-export') as ex:
            return dict(ex.map(run, tasks.items()))
    finally:
        for c in conns:
            try:
                c.close()
            except Exception:
                pass


def _write(path, cols, rows):
    with open(path, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        w.writerow(cols)
        w.writerows(rows)


def _concat(path, parts):
    head = parts[0][0]
    for c, _ in parts[1:]:
        if c != head:
            raise RuntimeError(f'{os.path.basename(path)}: parts have different columns')
    _write(path, head, [r for _, rs in parts for r in rs])


def _gen(script, args, cwd):
    os.makedirs(os.path.join(cwd, 'sql'), exist_ok=True)
    r = subprocess.run([sys.executable, os.path.join(HERE, script), *args], cwd=cwd, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f'{script} failed: {(r.stderr or r.stdout).strip()[-800:]}')


def _purchase(script, today, out):
    env = dict(os.environ, RDC_TODAY=today.isoformat(), RDC_OUT=out, PYTHONIOENCODING='utf-8')
    t = time.time()
    r = subprocess.run([sys.executable, os.path.join(HERE, 'purchase', script)], cwd=os.path.join(HERE, 'purchase'),
                       capture_output=True, text=True, env=env)
    if r.returncode:
        raise RuntimeError(f'{script} failed: {(r.stderr or r.stdout).strip()[-800:]}')
    _log(f'{script}: {time.time() - t:.0f}s')


# ── checks ──────────────────────────────────────────────────────────────────

def _checks(cur, today):
    _, days = _rows(cur, "SELECT DT::DATE, COUNT(DISTINCT ST_CD) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE "
                         f"WHERE DT BETWEEN DATEADD('day', -60, '{today}') AND '{today}' GROUP BY 1 ORDER BY 1")
    n = {d: c for d, c in days}
    ds = sorted(n)
    if len(ds) < 15:
        raise RuntimeError('DAY_WISE_ST_VAR_SALE has fewer than 15 days of sales in the last 60')
    anchor = None
    for d in reversed(ds):
        prev = [n[x] for x in ds if d - dt.timedelta(days=14) <= x < d]
        if prev and n[d] >= 0.9 * statistics.median(prev):
            anchor = d
            break
    if anchor is None:
        raise RuntimeError('no complete day of sales in the last 60 days')
    if anchor.day == 1:
        anchor -= dt.timedelta(days=1)   # the 1st alone is a 1-day MTD: close the month before instead
    med = statistics.median([n[x] for x in ds if anchor - dt.timedelta(days=29) <= x <= anchor])
    exclude = [anchor - dt.timedelta(days=i) for i in range(30)
               if n.get(anchor - dt.timedelta(days=i), 0) < 0.5 * med]
    month_end_day = (anchor + dt.timedelta(days=1)).day == 1
    cand = anchor.replace(day=1) if month_end_day else (anchor.replace(day=1) - dt.timedelta(days=1)).replace(day=1)
    _, me = _rows(cur, "SELECT MAX(M) FROM (SELECT MONTH_DATE M FROM V2RETAIL.AKS_SILVER.SLV_FCT_MTH_REF "
                       f"WHERE MONTH_DATE <= '{cand}' GROUP BY 1 HAVING SUM(ACT_SALE_V) > 0)")
    if not me or not me[0][0]:
        raise RuntimeError('SLV_FCT_MTH_REF has no month with actual sales')
    month_end = me[0][0] if isinstance(me[0][0], dt.date) else dt.date.fromisoformat(str(me[0][0])[:10])
    ym = month_end.year * 100 + month_end.month
    _, l12 = _rows(cur, "SELECT MAX(YM) FROM (SELECT YM FROM V2RETAIL.PUBLIC.ZZ_SALE2Y_VAR_MTH "
                        f"WHERE YM <= {ym} GROUP BY 1 HAVING SUM(SALE_V) > 0)")
    l12_end = int(l12[0][0]) if l12 and l12[0][0] else ym
    return anchor, sorted(exclude), month_end, dt.date(l12_end // 100, l12_end % 100, 1)


# ── all articles ────────────────────────────────────────────────────────────

ST_COLS = ['STORES_WITH_STOCK', 'STORES_SELLING', 'STORES_STOCK_NO_SALE', 'STORES_SOLD_OUT', 'STORE_STK_V_0930',
           'SEP_STORE_GM_V', 'STORE_GMROI', 'STORES']


def _art_all(R, out_dir, po_cols, po_rows):
    """Every gen-clr with store stock and sales, with its store counts and pending PO on the row, one CSV per major
    category (the page loads only the one it shows). Returns {major category node: dataset key}."""
    parts = [R[f'cur_artall_{k}'] for k in ('app_kids', 'app_other', 'rest')]
    sts = [R[f'cur_storesall_{k}'] for k in ('app_kids', 'app_other', 'rest')]
    head = parts[0][0]
    st = {}
    for c, rs in sts:
        ix = [c.index(k) for k in ST_COLS]
        for r in rs:
            st[r[c.index('NAME')]] = [r[i] for i in ix]
    pk = [k for k in po_cols if k not in ('RDC', 'NODE', 'LVL', 'NAME')]
    pi, pn = [po_cols.index(k) for k in pk], po_cols.index('NODE')
    po = {r[pn]: [r[i] for i in pi] for r in po_rows}
    ni, mi = head.index('NODE'), head.index('NAME')
    groups = {}
    for _, rs in parts:
        for r in rs:
            groups.setdefault(r[ni].rsplit('|', 1)[0], []).append(
                r + st.get(r[mi], [''] * len(ST_COLS)) + po.get(r[ni], [''] * len(pk)))
    os.makedirs(out_dir, exist_ok=True)
    keys = {}
    for node, rs in groups.items():
        k = hashlib.md5(node.encode('utf-8')).hexdigest()[:10]
        keys[node] = k
        _write(os.path.join(out_dir, k + '.csv'), head + ST_COLS + pk, rs)
    _log(f'all articles: {sum(len(r) for r in groups.values()):,} gen-clrs in {len(groups)} major categories')
    return keys


# ── meta ────────────────────────────────────────────────────────────────────

def _meta(today, anchor, exclude, month_end, l12_end, splan, artall=None):
    sid = today.strftime('%Y%m%d')
    ms = anchor.replace(day=1)
    back = lambda n: anchor - dt.timedelta(days=n - 1)  # noqa: E731
    ex = [d for d in exclude]

    def excl(a):
        e = [d for d in ex if a <= d <= anchor]
        return (', excl. ' + ', '.join(f'{d.day} {MN[d.month - 1]}' for d in e)) if e else ''

    # the category review's time hierarchy, as gen_cur.py cuts it: L7D / MTD to the anchor, the rest to LME
    lme = anchor if (anchor + dt.timedelta(days=1)).day == 1 else ms - dt.timedelta(days=1)
    mback = lambda d, n: dt.date((d.year * 12 + d.month - 1 - n) // 12, (d.year * 12 + d.month - 1 - n) % 12 + 1, 1)  # noqa: E731
    lfy = dt.date(lme.year if lme.month >= 4 else lme.year - 1, 4, 1)
    win = {'L7D': (back(7), anchor), 'MTD': (ms, anchor), 'LM': (mback(lme, 0), lme), 'L3M': (mback(lme, 2), lme),
           'YTLM': (lfy, lme), 'L12M': (mback(lme, 11), lme)}
    days = {k: (e - s).days + 1 for k, (s, e) in win.items()}
    mon = lambda a, b: (f'{MN[a.month - 1]}–{MN[b.month - 1]} {b.year}' if a.year == b.year  # noqa: E731
                        else f'{MN[a.month - 1]} {a.year}–{MN[b.month - 1]} {b.year}')
    po = {'asof': dmy(today)}
    for k, n in (('N7', 7), ('N15', 15), ('N30', 30)):
        po[k] = rng(today, today + dt.timedelta(days=n - 1), year=False)
    l12_from = dt.date(l12_end.year - 1, l12_end.month, 1)
    l12_from = dt.date(l12_from.year + (l12_from.month == 12), l12_from.month % 12 + 1, 1)
    me_name = MFULL[month_end.month - 1]
    note = (f'Refreshed {dmy(today)} from the portal: category review, store counts and daily windows to {dmy(anchor)}; '
            f'LY-tab months Jan–{MN[month_end.month - 1]} {month_end.year}; pending PO and purchase as of {dmy(today)}.')
    if l12_end < month_end:
        note += f' Last 12 months end {MN[l12_end.month - 1]} {l12_end.year} (its source has not added {me_name} yet).'
    if not splan:
        note += f' No approved sales plan for {me_name} yet.'
    return {
        'id': sid, 'label': dmy(today), 'mis': dmy(anchor),
        'months': f'Jan–{MN[month_end.month - 1]} {month_end.year}', 'monthEnd': month_end.strftime('%Y-%m'),
        'splan': bool(splan), 'cur': True, 'stcnt': True, 'po': po,
        'stock': dmy(anchor), 'sellMonth': rng(ms, anchor),
        'wins': {
            'L7D': f'Last 7 days ({rng(back(7), anchor, year=False)})',
            'MTD': f'{MFULL[anchor.month - 1]} MTD ({rng(ms, anchor, year=False)})',
            'LM': f'Last month ({MN[lme.month - 1]} {lme.year})',
            'L3M': f'Last 3 months ({mon(*win["L3M"])})',
            'YTLM': f'FY year to last month ({mon(*win["YTLM"])})',
            'L12M': f'Last 12 months ({mon(*win["L12M"])}, no LY)',
        },
        # buttons of the category review's period picker, in order (the page falls back to its own for older snapshots)
        'btns': [['L7D', 'Last 7 days'], ['MTD', f'MTD ({MN[anchor.month - 1]})'], ['LM', f'LM ({MN[lme.month - 1]})'],
                 ['L3M', 'L3M'], ['YTLM', 'YTLM'], ['L12M', 'L12M']],
        'days': days,
        'daily': {
            'TD': dmy(anchor), 'L7D': rng(back(7), anchor) + excl(back(7)), 'L4W': rng(back(28), anchor) + excl(back(28)),
            'L30D': rng(back(30), anchor) + excl(back(30)), 'MTD': rng(ms, anchor) + excl(ms),
        },
        'l12m': f'{MN[l12_from.month - 1]} {l12_from.year}–{MN[l12_end.month - 1]} {l12_end.year}',
        'pur': {'today': today.isoformat(), 'asof': dmy(today)},
        # major category node -> its dataset of every gen-clr with store stock and sales (artall_<key>)
        'artall': artall or {},
        'note': note,
    }


# ── the run ─────────────────────────────────────────────────────────────────

def build(today=None, by='portal'):
    today = today or dt.date.today()
    sid = today.strftime('%Y%m%d')
    w = os.path.join(WORK, sid)
    os.makedirs(os.path.join(w, 'purchase'), exist_ok=True)
    c = _conn()
    cur = c.cursor()
    try:
        _step('Checks')
        anchor, exclude, month_end, l12_end = _checks(cur, today)
        me = month_end.strftime('%Y-%m')
        _log(f'anchor {anchor}, month end {me}, L12M to {l12_end:%Y-%m}, excluded {[str(d) for d in exclude] or "none"}')
        STATUS.update(anchor=anchor.isoformat(), month_end=me)
        _gen('gen_cur.py', [anchor.isoformat()], w)
        _gen('gen_po.py', [today.isoformat()], w)
        _gen('gen_sql.py', [anchor.isoformat(), me, *[d.isoformat() for d in exclude]], w)
        _gen('gen_splan.py', [me], w)
        l12 = os.path.join(w, 'l12m')
        _gen('gen_sql.py', [anchor.isoformat(), l12_end.strftime('%Y-%m')], l12)
        S = lambda n: os.path.join(w, 'sql', n + '.sql')  # noqa: E731
        O = lambda n: os.path.join(w, n)  # noqa: E731

        P = os.path.join(w, 'purchase')
        n_plan = 0
        while os.path.isfile(S(f'plan_{n_plan}')):
            n_plan += 1
        # every export is an independent read: submit them all at once (PAR at a time) instead of one by one
        # the longest ones (ly_daily ~90 s, then the article exports) go first so none is left running alone at the end
        tasks = {'ly_daily': (S('ly_daily'), O('ly_daily.csv')), 'cur_hier': (S('cur_hier'), O('cur_hier.csv'))}
        for k in ('art_app_kids', 'art_app_other', 'art_rest', 'stores_app_kids', 'stores_app_other', 'stores_rest',
                  'stcnt', 'artall_app_kids', 'artall_app_other', 'artall_rest',
                  'storesall_app_kids', 'storesall_app_other', 'storesall_rest'):
            tasks['cur_' + k] = (S('cur_' + k), None)
        tasks['cur_art_rest'] = (S('cur_art_rest'), O('cur_art_rest.csv'))
        tasks['cur_stcnt'] = (S('cur_stcnt'), O('cur_stcnt.csv'))
        tasks['po_hier'] = (S('po_hier'), None)
        tasks['po_art'] = (S('po_art'), None)
        for i in range(n_plan):
            tasks[f'plan_{i}'] = (S(f'plan_{i}'), None)
        tasks['ly_l12m'] = (os.path.join(l12, 'sql', 'ly_l12m.sql'), O('ly_l12m.csv'))
        tasks['ly_splan'] = (S('ly_splan'), O('ly_splan.csv'))
        cur.close()
        c.close()
        c = None

        _step('Category review', f'{len(tasks)} exports, {PAR} at a time; purchase exports alongside')
        # the purchase exports are separate scripts with their own connections: run them in the meantime
        pur_err = []

        def purchase():
            try:
                for script in ('pvp_export.py', 'grid_export.py', 'pp_export.py'):
                    _purchase(script, today, P)
            except Exception as e:  # raised below, after the exports
                pur_err.append(e)
        pt = threading.Thread(target=purchase, daemon=True, name='rdc-purchase')
        pt.start()
        R = _parallel(tasks)

        _step('Category review', 'assembling')
        _concat(O('cur_art_app.csv'), [R['cur_art_app_kids'], R['cur_art_app_other']])
        _concat(O('cur_art_stores.csv'), [R[f'cur_stores_{k}'] for k in ('app_kids', 'app_other', 'rest')])

        _step('Pending PO')
        hc, hr = R['po_hier']
        ac, ar = R['po_art']
        keep = set()
        for f in ('cur_art_app.csv', 'cur_art_rest.csv'):
            keep |= {r['NODE'] for r in csv.DictReader(open(O(f), encoding='utf-8'))}
        if ac != hc:
            ar = [[dict(zip(ac, r)).get(k, '') for k in hc] for r in ar]
        ni = hc.index('NODE')
        _write(O('po.csv'), hc, hr + [r for r in ar if r[ni] in keep])

        _step('All articles')
        artall = _art_all(R, os.path.join(w, 'artall'), ac, ar)

        _step('TY vs LY months')
        a, b = [], []
        for i in range(n_plan):
            cols, rows = R[f'plan_{i}']
            pi = cols.index('PERIOD')
            for r in rows:   # the page reads Jan-Jun from ly_plan_a, the rest (and L3M, YTD) from ly_plan_b
                (a if str(r[pi])[:2] == 'M2' and int(str(r[pi])[-2:]) <= 6 else b).append(r)
        _write(O('ly_plan_a.csv'), cols, a)
        _write(O('ly_plan_b.csv'), cols, b)
        _, sp = R['ly_splan']

        _step('PO performance', 'waiting for the purchase exports')
        pt.join()
        if pur_err:
            raise pur_err[0]

        meta = _meta(today, anchor, exclude, month_end, l12_end, len(sp) > 0, artall)
        json.dump(meta, open(O('meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

        _step('Load')
        from app.rdc_review.load import load_snapshot
        c = _conn()
        load_snapshot(c, w, True, by, log=_log)
        return sid
    finally:
        if c is not None:
            try:
                c.close()
            except Exception:
                pass


def _run(by):
    try:
        sid = build(by=by)
        STATUS.update(state='done', snap=sid, step='Done', done=len(STEPS), finished_at=time.strftime('%Y-%m-%d %H:%M:%S'))
    except Exception as e:  # the page shows it; the log keeps the trace
        STATUS.update(state='error', error=str(e)[:1000], finished_at=time.strftime('%Y-%m-%d %H:%M:%S'))
        STATUS.setdefault('log', []).append(traceback.format_exc()[-2000:])
    finally:
        _save()
        _lock.release()


def start(by='portal'):
    """Start a refresh in the background; False when one is already running."""
    if not _lock.acquire(blocking=False):
        return False
    STATUS.clear()
    STATUS.update(state='running', by=by, started_at=time.strftime('%Y-%m-%d %H:%M:%S'), step='Starting', done=0,
                  total=len(STEPS), steps=STEPS, log=[])
    _save()
    threading.Thread(target=_run, args=(by,), daemon=True, name='rdc-review-refresh').start()
    return True


if __name__ == '__main__':
    sys.path.insert(0, ML)
    print('snapshot', build(by=os.environ.get('USERNAME') or 'cli'))
    print('\n'.join(STATUS.get('log', [])))
