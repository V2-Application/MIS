"""Store one RDC Category Review snapshot in Snowflake (AKS_GOLD.RDC_REVIEW_SNAP / RDC_REVIEW_DATA, db-scripts/529).

DATA_DIR holds meta.json (the snapshot entry the page reads), the snapshot's CSV exports and purchase/ (the
purchase exports, which the page reads by bare name for every snapshot, so only the newest refresh loads them).
"""
import csv
import io
import json
import os

SNAP_T = 'V2RETAIL.AKS_GOLD.RDC_REVIEW_SNAP'
DATA_T = 'V2RETAIL.AKS_GOLD.RDC_REVIEW_DATA'
PART = 8 * 1024 * 1024

# dataset base -> export file name in DATA_DIR; a file that is absent is skipped
# (td_hier / td_art exist only in the 21 Oct snapshot, stcnt / po / ly_splan from later ones)
SNAP_FILES = {
    'hier': 'cur_hier.csv', 'art_app': 'cur_art_app.csv', 'art_rest': 'cur_art_rest.csv',
    'art_stores': 'cur_art_stores.csv', 'stcnt': 'cur_stcnt.csv', 'po': 'po.csv',
    'td_hier': 'td_hier.csv', 'td_art': 'td_genclr.csv',
    'ly_daily': 'ly_daily.csv', 'ly_plan_a': 'ly_plan_a.csv', 'ly_plan_b': 'ly_plan_b.csv',
    'ly_l12m': 'ly_l12m.csv', 'ly_splan': 'ly_splan.csv',
}
FIXED = ['pur_pvp', 'pur_grid_seg', 'pur_grid_mvgr', 'pur_grid_sz', 'pur_grid_clr', 'pur_grid_fit', 'pur_grid_vnd',
         'pur_grid_wve', 'pur_grid_yrn', 'pp_po', 'pp_chg', 'pp_mj', 'pp_vm', 'vp_month', 'vp_vnd']


def _parts(text):
    """Cut on line ends so every part is whole rows (the page joins the parts back in order)."""
    out, i = [], 0
    while i < len(text):
        j = min(i + PART, len(text))
        if j < len(text):
            j = text.rfind('\n', i, j) + 1 or j
        out.append(text[i:j])
        i = j
    return out or ['']


# One statement per dataset was 2 round trips (~1.1 s) each: the 640-odd "all articles" files alone took 12 minutes.
# Rows are now collected and written in multi-row INSERTs of up to BATCH bytes, after one DELETE per scope.
BATCH = 8 * 1024 * 1024
_COLS = '(DS_ID, SNAP_ID, PART, FILE_NAME, ROW_COUNT, BYTES, CSV, LOADED_AT, LOADED_BY)'
_ROW = '(%s, %s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, %s)'


def _rows_of(ds_id, snap_id, path, who):
    """The table rows for one CSV file: (ds, snap, part, file, row count, bytes, csv part, who) per <= PART slice."""
    text = open(path, encoding='utf-8', newline='').read()
    rows = sum(1 for _ in csv.reader(io.StringIO(text))) - 1
    size = len(text.encode('utf-8'))
    return rows, [(ds_id, snap_id, n, os.path.basename(path), rows, size, p, who) for n, p in enumerate(_parts(text))]


def _insert(cur, recs):
    """Multi-row INSERTs, each holding at most BATCH bytes of CSV (one oversize part goes alone)."""
    batch, size = [], 0
    def flush():
        if batch:
            cur.execute(f'INSERT INTO {DATA_T} {_COLS} VALUES ' + ', '.join([_ROW] * len(batch)),
                        tuple(v for r in batch for v in r))
    for r in recs:
        if batch and size + len(r[6]) > BATCH:
            flush()
            batch, size = [], 0
        batch.append(r)
        size += len(r[6])
    flush()


def load_snapshot(conn, data_dir, fixed, who, log=print):
    """One transaction: the snapshot's datasets, the purchase datasets when `fixed`, then its SNAP row."""
    meta = json.load(open(os.path.join(data_dir, 'meta.json'), encoding='utf-8'))
    snap = str(meta['id'])
    recs = []
    for base, fn in SNAP_FILES.items():
        p = os.path.join(data_dir, fn)
        if os.path.isfile(p):
            n, rs = _rows_of(f'{base}__{snap}', snap, p, who)
            recs += rs
            log(f'{base}__{snap}: {n:,} rows')
    ad = os.path.join(data_dir, 'artall')   # every gen-clr with stock and sales, one file per major category
    if os.path.isdir(ad):
        for k in sorted(meta.get('artall', {}).values()):
            recs += _rows_of(f'artall_{k}__{snap}', snap, os.path.join(ad, k + '.csv'), who)[1]
        log(f'artall: {len(meta.get("artall", {}))} major categories')
    fixed_ids = []
    if fixed:
        for base in FIXED:
            p = os.path.join(data_dir, 'purchase', base + '.csv')
            if os.path.isfile(p):
                n, rs = _rows_of(base, '-', p, who)
                recs += rs
                fixed_ids.append(base)
                log(f'{base}: {n:,} rows')
            else:
                log(f'missing {p}')
    cur = conn.cursor()
    try:
        cur.execute('BEGIN')
        # the whole snapshot is replaced (also drops artall files a same-day earlier run had and this one hasn't)
        cur.execute(f'DELETE FROM {DATA_T} WHERE SNAP_ID = %s', (snap,))
        if fixed_ids:
            cur.execute(f'DELETE FROM {DATA_T} WHERE DS_ID IN (' + ', '.join(['%s'] * len(fixed_ids)) + ')', tuple(fixed_ids))
        _insert(cur, recs)
        cur.execute(f'DELETE FROM {SNAP_T} WHERE SNAP_ID = %s', (snap,))
        cur.execute(f'INSERT INTO {SNAP_T} (SNAP_ID, META, LOADED_AT, LOADED_BY) '
                    'SELECT %s, PARSE_JSON(%s), CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, %s', (snap, json.dumps(meta), who))
        cur.execute('COMMIT')
    except Exception:
        cur.execute('ROLLBACK')
        raise
    finally:
        cur.close()
    return snap
