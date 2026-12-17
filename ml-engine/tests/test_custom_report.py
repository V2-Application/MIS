"""Custom Report Builder: model checks and SQL generation (no Snowflake needed)."""
import unittest

from app.custom_report import compiler as C
from app.custom_report import model as M

META = {
    1: {"fqn": "V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER", "label": "Store Master", "heavy": False, "keys": ["ST_CD"],
        "keyUnique": True, "columns": {"ST_CD": "TEXT", "ZONE": "TEXT", "AREA": "NUMBER", "OPEN_DT": "DATE"}},
    2: {"fqn": "V2RETAIL.SILVER.VW_DT_ST_MJ_TR", "label": "ST-MJ Trend", "heavy": True, "keys": ["ST_CD", "MAJ_CAT"],
        "keyUnique": None, "columns": {"ST_CD": "TEXT", "MAJ_CAT": "TEXT", "D0 SALE-Q": "NUMBER", "BILL_TS": "TIMESTAMP",
                                       "STORE_NO": "NUMBER"}},
}


def mk(**kw):
    m = {"base": {"dataset": 2, "alias": "A"},
         "joins": [{"dataset": 1, "alias": "B", "type": "LEFT", "on": [{"leftAlias": "A", "left": "ST_CD", "right": "ST_CD"}]}],
         "columns": [{"alias": "A", "column": "ST_CD", "as": "ST_CD"}, {"alias": "A", "column": "D0 SALE-Q", "as": "D0 SALE-Q"},
                     {"alias": "B", "column": "ZONE", "as": "ZONE"}],
         "filters": [{"alias": "A", "column": "MAJ_CAT", "op": "IN", "values": ["M_TEES_HS", "L_KURTI"]}]}
    m.update(kw)
    return M.normalise(m)


def codes(issues, sev=None):
    return [i["code"] for i in issues if sev is None or i["severity"] == sev]


class ModelChecks(unittest.TestCase):
    def test_good_model_has_no_errors(self):
        self.assertEqual(codes(M.validate(mk(), META), "ERROR"), [])

    def test_base_missing(self):
        self.assertEqual(codes(M.validate(mk(base={"dataset": 99}), META)), ["BASE_MISSING"])

    def test_key_type_mismatch(self):
        m = mk(joins=[{"dataset": 1, "alias": "B", "type": "LEFT", "on": [{"leftAlias": "A", "left": "STORE_NO", "right": "ST_CD"}]}])
        # number with text is joined as text since 17-Dec (ARTICLE_NUMBER), with a warning - not an error
        self.assertIn("KEY_AS_TEXT", codes(M.validate(m, META), "WARNING"))
        self.assertNotIn("KEY_TYPE", codes(M.validate(m, META), "ERROR"))

    def test_join_without_key(self):
        m = mk(joins=[{"dataset": 1, "alias": "B", "type": "LEFT", "on": []}])
        self.assertIn("JOIN_NO_KEY", codes(M.validate(m, META), "ERROR"))

    def test_duplicate_and_reserved_output_names(self):
        m = mk(columns=[{"alias": "A", "column": "ST_CD", "as": "X"}, {"alias": "B", "column": "ST_CD", "as": "x"},
                        {"alias": "B", "column": "ZONE", "as": "LOAD_TS"}])
        c = codes(M.validate(m, META), "ERROR")
        self.assertIn("COL_DUP", c)
        self.assertIn("COL_RESERVED", c)

    def test_heavy_dataset_needs_filter(self):
        self.assertIn("HEAVY_NO_FILTER", codes(M.validate(mk(filters=[]), META), "ERROR"))

    def test_filter_value_type(self):
        m = mk(filters=[{"alias": "A", "column": "MAJ_CAT", "op": "EQ", "values": ["X"]},
                        {"alias": "B", "column": "AREA", "op": "GT", "values": ["abc"]}])
        self.assertIn("FILTER_VALUE_TYPE", codes(M.validate(m, META), "ERROR"))

    def test_op_not_for_type(self):
        m = mk(filters=[{"alias": "A", "column": "MAJ_CAT", "op": "LAST_N_DAYS", "values": ["7"]}])
        self.assertIn("FILTER_OP_TYPE", codes(M.validate(m, META), "ERROR"))

    def test_hash_stable(self):
        self.assertEqual(M.model_hash(mk()), M.model_hash(mk()))


class Compiler(unittest.TestCase):
    def test_sql_shape(self):
        sql = C.compile_sql(mk(), META)
        self.assertIn('SELECT A."ST_CD" AS "ST_CD"', sql)
        self.assertIn('A."D0 SALE-Q" AS "D0 SALE-Q"', sql)
        self.assertIn('LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER B ON B."ST_CD" = A."ST_CD"', sql)
        self.assertIn("A.\"MAJ_CAT\" IN ('M_TEES_HS', 'L_KURTI')", sql)

    def test_injection_in_values_is_a_literal(self):
        m = mk(filters=[{"alias": "A", "column": "MAJ_CAT", "op": "EQ", "values": ["x'); DROP TABLE T; --\\"]}])
        sql = C.compile_sql(m, META)
        self.assertIn("'x''); DROP TABLE T; --\\\\'", sql)

    def test_quote_in_output_name_refused(self):
        m = mk(columns=[{"alias": "A", "column": "ST_CD", "as": 'a" FROM x --'}])
        self.assertIn("COL_NAME_BAD", codes(M.validate(m, META), "ERROR"))

    def test_dates_and_timestamps(self):
        m = mk(filters=[{"alias": "A", "column": "MAJ_CAT", "op": "EQ", "values": ["X"]},
                        {"alias": "A", "column": "BILL_TS", "op": "LAST_N_DAYS", "values": ["7"]},
                        {"alias": "B", "column": "OPEN_DT", "op": "BETWEEN", "values": ["2026-01-01", "2026-12-31"]}])
        self.assertEqual(codes(M.validate(m, META), "ERROR"), [])
        sql = C.compile_sql(m, META)
        self.assertIn('CAST(A."BILL_TS" AS DATE) >= DATEADD(day, -7, CURRENT_DATE())', sql)
        self.assertIn("B.\"OPEN_DT\" BETWEEN '2026-01-01'::DATE AND '2026-12-31'::DATE", sql)

    def test_not_in_keeps_nulls(self):
        m = mk(filters=[{"alias": "A", "column": "MAJ_CAT", "op": "NOT_IN", "values": ["X"]}])
        self.assertIn('OR A."MAJ_CAT" IS NULL', C.compile_sql(m, META))

    def test_alias_source(self):
        self.assertEqual(C.alias_source(mk(), META, "B"), "(SELECT * FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER B)")
        self.assertIn("WHERE A.\"MAJ_CAT\" IN", C.alias_source(mk(), META, "A"))

    def test_view_name(self):
        self.assertEqual(C.view_name_for("Store sale / zone"), "V_CR_STORE_SALE_ZONE")


if __name__ == "__main__":
    unittest.main()


class LinkMasters(unittest.TestCase):
    """link_masters: a dataset carrying a master's key (same name + type) is linked to it; never twice."""

    def setUp(self):
        from app.custom_report import store as S
        self.S = S
        self.ds = {
            1: {"DATASET_ID": 1, "LABEL": "Store Master", "GROUP_NAME": "Masters", "KEY_COLUMNS": "ST_CD", "IS_ACTIVE": True},
            2: {"DATASET_ID": 2, "LABEL": "Product Master", "GROUP_NAME": "masters", "KEY_COLUMNS": "ARTICLE_NUMBER", "IS_ACTIVE": True},
            3: {"DATASET_ID": 3, "LABEL": "Sale", "GROUP_NAME": "Sale", "KEY_COLUMNS": "ST_CD, ARTICLE_NUMBER", "IS_ACTIVE": True},
            4: {"DATASET_ID": 4, "LABEL": "MJ trend", "GROUP_NAME": "Trend", "KEY_COLUMNS": "ST_CD, MAJ_CAT", "IS_ACTIVE": True},
        }
        self.cols = {1: {"ST_CD": "TEXT"}, 2: {"ARTICLE_NUMBER": "TEXT"},
                     3: {"ST_CD": "TEXT", "ARTICLE_NUMBER": "TEXT"}, 4: {"ST_CD": "DATE", "MAJ_CAT": "TEXT"}}
        self.rels, self.saved = [], []
        self._orig = {k: getattr(S, k) for k in ("dataset", "datasets", "columns_of", "relationships", "save_relationship")}
        S.dataset = lambda i: self.ds[int(i)]
        S.datasets = lambda include_inactive=False: list(self.ds.values())
        S.columns_of = lambda d: [{"name": n, "family": f} for n, f in self.cols[d["DATASET_ID"]].items()]
        S.relationships = lambda ds_ids=None, include_inactive=False: self.rels
        S.save_relationship = lambda body, user, ip=None, rel_id=None: self.saved.append(body)

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(self.S, k, v)

    def test_fact_links_to_both_masters(self):
        out = self.S.link_masters(3, "t")
        self.assertEqual(sorted((b["LEFT_DATASET_ID"], b["RIGHT_DATASET_ID"], b["LEFT_COLUMNS"]) for b in self.saved),
                         [(3, 1, "ST_CD"), (3, 2, "ARTICLE_NUMBER")])
        self.assertEqual(len(out), 2)

    def test_type_mismatch_not_linked(self):
        self.S.link_masters(4, "t")           # ST_CD is a DATE here, TEXT in the master - cannot be compared
        self.assertEqual(self.saved, [])

    def test_existing_link_kept(self):
        self.rels = [{"LEFT_DATASET_ID": 1, "RIGHT_DATASET_ID": 3}]
        self.S.link_masters(3, "t")
        self.assertEqual([b["RIGHT_DATASET_ID"] for b in self.saved], [2])

    def test_new_master_links_existing_datasets(self):
        self.S.link_masters(2, "t")
        self.assertEqual([(b["LEFT_DATASET_ID"], b["RIGHT_DATASET_ID"]) for b in self.saved], [(3, 2)])


class KeyAsText(unittest.TestCase):
    """ARTICLE_NUMBER is TEXT in the Product Master and NUMBER in some stock tables: joined as text, with a warning."""

    def test_compat(self):
        from app.custom_report import model as M
        self.assertEqual(M.key_compat("TEXT", "TEXT"), "same")
        self.assertEqual(M.key_compat("NUMBER", "TEXT"), "text")
        self.assertIsNone(M.key_compat("DATE", "TEXT"))
        self.assertEqual(M.key_sql("A.X", "NUMBER", "TEXT"), "TO_VARCHAR(A.X)")
        self.assertEqual(M.key_sql("A.X", "NUMBER", "NUMBER"), "A.X")

    def test_compile_and_warning(self):
        from app.custom_report import model as M, compiler as C
        meta = {1: {"fqn": "DB.S.STK", "label": "Stock", "heavy": False, "columns": {"ARTICLE_NUMBER": "NUMBER", "Q": "NUMBER"}},
                2: {"fqn": "DB.S.PM", "label": "Product Master", "heavy": False, "columns": {"ARTICLE_NUMBER": "TEXT", "MRP": "TEXT"}}}
        m = M.normalise({"name": "T", "base": {"dataset": 1},
                         "joins": [{"dataset": 2, "alias": "B", "type": "LEFT", "on": [{"leftAlias": "A", "left": "ARTICLE_NUMBER", "right": "ARTICLE_NUMBER"}]}],
                         "columns": [{"alias": "A", "column": "Q"}, {"alias": "B", "column": "MRP"}]})
        codes = {i["code"]: i["severity"] for i in M.validate(m, meta)}
        self.assertEqual(codes.get("KEY_AS_TEXT"), "WARNING")
        self.assertNotIn("KEY_TYPE", codes)
        self.assertIn('B."ARTICLE_NUMBER" = TO_VARCHAR(A."ARTICLE_NUMBER")', C.compile_sql(m, meta))
