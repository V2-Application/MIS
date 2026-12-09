-- ============================================================================================
--  V2Pulse module (V2 workspace) - Snowflake objects.                     v2pulse_migrate.sql
--
--  IDEMPOTENT: every statement is CREATE ... IF NOT EXISTS or an INSERT guarded by NOT EXISTS,
--  so running it twice changes nothing. It creates NEW objects only - no existing table or view
--  is altered or dropped. Undo: v2pulse_rollback.sql.
--
--  Where: V2RETAIL.APP_PREFS (the app's own settings schema). If you change the schema here, set
--  V2PULSE_SF_SCHEMA in ml-engine\.env to the same value.
--
--  Run (SnowSQL):   snowsql -c <conn> -f deploy\snowflake\v2pulse_migrate.sql
--  or paste into a Snowsight worksheet and Run All.
--
--  The catalogue tables start EMPTY. Fill them with the import script:
--    cd ml-engine
--    venv\Scripts\python -m scripts.v2pulse_import <catalog.json> <report_details.json>          (dry run)
--    venv\Scripts\python -m scripts.v2pulse_import <catalog.json> <report_details.json> --apply
--
--  JSON is kept as text (VARCHAR, up to 16 MB) and parsed by the app; a CSV bulk load cannot fill
--  VARIANT columns with objects.
--
--  What each table holds (ported from V2Pulse's Postgres: bi.dataset, bi.report, mst.master,
--  rpt.report, nav.tree_name, nav.folder, nav.item; core.favorite / recent; masters views):
-- ============================================================================================

-- Governed datasets of the dynamic reports: one curated V2RETAIL.PULSE view each, its fields
-- (dimensions) and measures. SQL is only ever built from these definitions (identifiers checked,
-- values bound) - see ml-engine/app/v2pulse/bi_query.py.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_DATASET (
    CODE           VARCHAR(60)   NOT NULL PRIMARY KEY,
    NAME           VARCHAR(200)  NOT NULL,
    DESCRIPTION    VARCHAR(4000) DEFAULT '',
    SOURCE_OBJECT  VARCHAR(300)  NOT NULL,          -- V2RETAIL.PULSE.<VIEW>
    DIMENSIONS     VARCHAR,                         -- [{key,label,col,type,group,grain}]
    MEASURES       VARCHAR,                         -- [{key,label,agg,col | num+den,format,time_agg}]
    SNAPSHOT_DIM   VARCHAR(60),
    REFRESH_NOTE   VARCHAR(2000) DEFAULT '',
    STATUS         VARCHAR(20)   DEFAULT 'live',    -- live | draft | deprecated
    CACHE_SECONDS  NUMBER(10,0)  DEFAULT 900,
    SOURCE_UPDATED_AT TIMESTAMP_TZ,                 -- updated_at in V2Pulse when imported
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY     VARCHAR(200)
);

-- Dynamic (Power BI-style) report definitions: pages (tabs), slicers, visuals over one dataset.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_DASHBOARD (
    ID             VARCHAR(36)   NOT NULL PRIMARY KEY,   -- V2Pulse bi.report id (links keep working)
    NAME           VARCHAR(200)  NOT NULL,
    DESCRIPTION    VARCHAR(4000) DEFAULT '',
    CATEGORY       VARCHAR(120)  DEFAULT 'General',
    STATUS         VARCHAR(20)   DEFAULT 'published',    -- published | draft
    DATASET_CODE   VARCHAR(60)   NOT NULL,
    DEFINITION     VARCHAR       NOT NULL,               -- {pages:[{id,name,slicers,visuals,filters}],filters,colors,...}
    SOURCE_UPDATED_AT TIMESTAMP_TZ,
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY     VARCHAR(200)
);

-- Masters: one curated V2RETAIL.PULSE view each, browsed as an Excel-style grid.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_MASTER (
    CODE           VARCHAR(80)   NOT NULL PRIMARY KEY,
    NAME           VARCHAR(300)  NOT NULL,
    DESCRIPTION    VARCHAR(4000) DEFAULT '',
    LAYER          VARCHAR(20)   DEFAULT 'department',
    OWNER_DEPT     VARCHAR(60),
    STEWARD_NAME   VARCHAR(200),
    SOURCE_OBJECT  VARCHAR(300)  NOT NULL,
    COLUMNS        VARCHAR,                         -- [{name,label,type,key,searchable,filterable,hidden}]
    DEFAULT_SORT   VARCHAR(200),
    REFRESH_NOTE   VARCHAR(2000) DEFAULT '',
    STATUS         VARCHAR(20)   DEFAULT 'live',
    TAGS           VARCHAR,
    CACHE_SECONDS  NUMBER(10,0)  DEFAULT 900,
    ROW_COUNT      NUMBER(18,0),
    PROFILED_AT    TIMESTAMP_TZ,
    SOURCE_UPDATED_AT TIMESTAMP_TZ,
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY     VARCHAR(200)
);

-- The report library's catalogue entries (V2Pulse rpt.report). TARGET_TYPE says how the module
-- opens one: 'dashboard' / 'master' = inside this app, 'external' = in V2Pulse (new tab).
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_REPORT (
    CODE           VARCHAR(120)  NOT NULL PRIMARY KEY,
    NAME           VARCHAR(300)  NOT NULL,
    DESCRIPTION    VARCHAR(4000) DEFAULT '',
    LAYER          VARCHAR(20),
    OWNER_DEPT     VARCHAR(60),
    KIND           VARCHAR(30),                     -- V2Pulse kind: link | table | file | portal | control_tower
    URL            VARCHAR(2000),
    STATUS         VARCHAR(20)   DEFAULT 'live',
    MATRIX         VARCHAR(60),
    TARGET_TYPE    VARCHAR(20)   NOT NULL,          -- dashboard | master | external
    TARGET_REF     VARCHAR(2000),                   -- dashboard id | master code | absolute URL
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP()
);

-- Folder trees: section 'reports' or 'masters'; tree 'central', 'dept:<X>' or 'custom:<slug>'.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_TREE (
    SECTION        VARCHAR(20)   NOT NULL,
    TREE           VARCHAR(80)   NOT NULL,
    NAME           VARCHAR(200)  NOT NULL,
    SORT_ORDER     NUMBER(10,0)  DEFAULT 100,
    PRIMARY KEY (SECTION, TREE)
);

CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_FOLDER (
    ID             VARCHAR(36)   NOT NULL PRIMARY KEY,
    SECTION        VARCHAR(20)   NOT NULL,
    TREE           VARCHAR(80)   NOT NULL,
    PARENT_ID      VARCHAR(36),
    NAME           VARCHAR(300)  NOT NULL,
    DESCRIPTION    VARCHAR(2000) DEFAULT '',
    SORT_ORDER     NUMBER(10,0)  DEFAULT 100,
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY     VARCHAR(200)
);

-- A folder entry: a report (REF_CODE = V2PULSE_REPORT.CODE), a master (REF_CODE = V2PULSE_MASTER.CODE)
-- or a plain link (URL).
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_ITEM (
    ID             VARCHAR(36)   NOT NULL PRIMARY KEY,
    FOLDER_ID      VARCHAR(36)   NOT NULL,
    KIND           VARCHAR(20)   NOT NULL,          -- report | master | link
    REF_CODE       VARCHAR(120),
    URL            VARCHAR(2000),
    TITLE          VARCHAR(300),
    SORT_ORDER     NUMBER(10,0)  DEFAULT 100,
    UPDATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY     VARCHAR(200)
);

-- Per-user: favourites, recently opened, saved master views (filters / columns / sort).
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_FAVORITE (
    USER_ID        NUMBER(38,0)  NOT NULL,
    KIND           VARCHAR(20)   NOT NULL,          -- dashboard | master | report
    REF            VARCHAR(120)  NOT NULL,
    TITLE          VARCHAR(300),
    CREATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (USER_ID, KIND, REF)
);

CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_RECENT (
    USER_ID        NUMBER(38,0)  NOT NULL,
    KIND           VARCHAR(20)   NOT NULL,
    REF            VARCHAR(120)  NOT NULL,
    TITLE          VARCHAR(300),
    OPENED_AT      TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (USER_ID, KIND, REF)
);

CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_MASTER_VIEW (
    ID             VARCHAR(36)   NOT NULL PRIMARY KEY,
    USER_ID        NUMBER(38,0)  NOT NULL,
    MASTER_CODE    VARCHAR(80)   NOT NULL,
    NAME           VARCHAR(120)  NOT NULL,
    STATE          VARCHAR(16000) NOT NULL,         -- JSON {q, filters, sort, dir, hidden, size}
    CREATED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP()
);

-- One row per import run, so "which V2Pulse export is loaded" is answerable later.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_IMPORT_LOG (
    ID             NUMBER(38,0)  AUTOINCREMENT PRIMARY KEY,
    EXPORTED_AT    VARCHAR(40),
    COUNTS         VARCHAR(4000),
    APPLIED_AT     TIMESTAMP_TZ  DEFAULT CURRENT_TIMESTAMP(),
    APPLIED_BY     VARCHAR(200)
);

-- Phase 2 (V2Pulse MIS explorers, app/v2pulse/mis): each viewer's own saved presets, one row per explorer x login
-- (V2Pulse kept them in V2RETAIL.PULSE.<config table>_VIEWS; this app only READS those). EXPLORER = the explorer's
-- config table name, EMP_CODE = 'MIS:<login>', VIEWS = JSON text {views, default, owner_name}.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_PREFS.V2PULSE_EXPLORER_VIEWS (
    EXPLORER       VARCHAR(200)  NOT NULL,
    EMP_CODE       VARCHAR(200)  NOT NULL,
    VIEWS          VARCHAR       NOT NULL,
    UPDATED_AT     TIMESTAMP_NTZ,
    PRIMARY KEY (EXPLORER, EMP_CODE)
);

-- --------------------------------------------------------------------------------------------
--  Permissions: v2pulse:view (menu, pages, APIs) and v2pulse:admin (catalogue admin).
--  Added to the permission catalogue only - NO existing role is changed. Grant them to roles in
--  Admin -> Role Management (the V2Pulse rows appear there once the module is switched on).
-- --------------------------------------------------------------------------------------------
INSERT INTO V2RETAIL.APP_AUTH.AUTH_PERMISSIONS (id, module, action, description)
SELECT V2RETAIL.APP_AUTH.SEQ_AUTH_PERMISSIONS.NEXTVAL, 'v2pulse', 'view',
       'Open V2Pulse (report library, dynamic reports, masters) and export from it.'
 WHERE NOT EXISTS (SELECT 1 FROM V2RETAIL.APP_AUTH.AUTH_PERMISSIONS WHERE module = 'v2pulse' AND action = 'view');

INSERT INTO V2RETAIL.APP_AUTH.AUTH_PERMISSIONS (id, module, action, description)
SELECT V2RETAIL.APP_AUTH.SEQ_AUTH_PERMISSIONS.NEXTVAL, 'v2pulse', 'admin',
       'V2Pulse catalogue admin: folders, filing, hide / show reports and masters.'
 WHERE NOT EXISTS (SELECT 1 FROM V2RETAIL.APP_AUTH.AUTH_PERMISSIONS WHERE module = 'v2pulse' AND action = 'admin');
