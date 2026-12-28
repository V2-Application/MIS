-- Report Snapshots (09-Dec-2026): the registry, DDL history, run log, batch, lock and audit tables.
--
-- A "dynamic report" is a Snowflake VIEW (live logic). Its "static report" is a TABLE that holds a daily
-- frozen copy of the view's output. The MIS app's Report Snapshots page registers each pair here, keeps
-- every version of the view's SELECT, and the daily batch (Dump Scheduler kind `report_snapshot`)
-- recreates the view, checks its columns against the table, loads it and purges old snapshots.
--
-- IDEMPOTENT: every statement is CREATE ... IF NOT EXISTS, so it is safe to run again. The app also runs
-- this file itself on first use (app/report_snapshot/store.py), so a manual run is optional.
-- Lives in the existing V2RETAIL.APP_OPS schema (next to the Dump Scheduler tables); targets and managed
-- views go to the existing V2RETAIL.REPORTING schema. Nothing outside these tables is created here.
--
-- Manual run (SnowSQL / Snowsight), with the app's own role so the app owns the objects:
--     !source deploy/snowflake/report_snapshots.sql
-- The app splits this file on ";" at line ends: keep one statement per ";" and no ";" inside strings.

CREATE SEQUENCE IF NOT EXISTS V2RETAIL.APP_OPS.SEQ_REPORT_SNAPSHOT_CONFIG START = 1 INCREMENT = 1;

CREATE SEQUENCE IF NOT EXISTS V2RETAIL.APP_OPS.SEQ_REPORT_SNAPSHOT_BATCH START = 1 INCREMENT = 1;

-- One row per registered report.
--   VIEW_MODE  MANAGED  = this page owns the view: VIEW_DDL is recreated with CREATE OR REPLACE VIEW
--                         on every run. Only allowed in the managed schemas (REPORTING by default).
--              EXISTING = an existing view (e.g. a Reports-builder SILVER.VW_MIS_*): snapshotted as is,
--                         never redefined from here. VIEW_DDL is empty.
--   LOAD_MODE  FULL_REFRESH   delete all rows + insert (one transaction)
--              DAILY_SNAPSHOT delete the run's SNAPSHOT_DATE + insert (append one copy a day)
--              INCREMENTAL    delete the rows whose INCREMENTAL_KEYS the view returns + insert
--   SCHEDULE_GROUP  the daily batch runs every active report of its group (default DAILY).
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_SNAPSHOT_CONFIG (
    REPORT_ID             NUMBER(38,0)   NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_REPORT_SNAPSHOT_CONFIG.NEXTVAL,
    REPORT_NAME           VARCHAR(120)   NOT NULL,
    CATEGORY              VARCHAR(60),
    DESCRIPTION           VARCHAR(1000),
    VIEW_MODE             VARCHAR(10)    NOT NULL DEFAULT 'MANAGED',
    VIEW_DATABASE         VARCHAR(255)   NOT NULL,
    VIEW_SCHEMA           VARCHAR(255)   NOT NULL,
    VIEW_NAME             VARCHAR(255)   NOT NULL,
    VIEW_DDL              VARCHAR,
    DDL_VERSION           NUMBER(38,0)   NOT NULL DEFAULT 0,
    TARGET_DATABASE       VARCHAR(255)   NOT NULL,
    TARGET_SCHEMA         VARCHAR(255)   NOT NULL,
    TARGET_TABLE          VARCHAR(255)   NOT NULL,
    LOAD_MODE             VARCHAR(20)    NOT NULL DEFAULT 'DAILY_SNAPSHOT',
    SNAPSHOT_DATE_COLUMN  VARCHAR(255)   NOT NULL DEFAULT 'SNAPSHOT_DATE',
    INCREMENTAL_KEYS      VARCHAR(1000),
    SELECTED_COLUMNS      VARCHAR,
    RETENTION_DAYS        NUMBER(38,0)   NOT NULL DEFAULT 0,
    SCHEDULE_GROUP        VARCHAR(40)    NOT NULL DEFAULT 'DAILY',
    RUN_ORDER             NUMBER(38,0)   NOT NULL DEFAULT 100,
    DEPENDS_ON_REPORT_ID  NUMBER(38,0),
    IS_ACTIVE             BOOLEAN        NOT NULL DEFAULT TRUE,
    IS_DELETED            BOOLEAN        NOT NULL DEFAULT FALSE,
    CREATED_BY            VARCHAR(100),
    CREATED_ON            TIMESTAMP_LTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY            VARCHAR(100),
    UPDATED_ON            TIMESTAMP_LTZ,
    PRIMARY KEY (REPORT_ID)
);

-- 17-Dec-2026: the columns copied into the static table, a JSON array of names in the view's order.
-- NULL = every column of the view. Added to a CONFIG table created before that day.
ALTER TABLE V2RETAIL.APP_OPS.REPORT_SNAPSHOT_CONFIG ADD COLUMN IF NOT EXISTS SELECTED_COLUMNS VARCHAR;

-- Every saved version of a managed view's SELECT. VERSION_NO 1, 2, 3 ... per report; a rollback saves the
-- old text again as a NEW version, so the history only ever grows.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_VIEW_DDL_HISTORY (
    HISTORY_ID   NUMBER(38,0)   NOT NULL AUTOINCREMENT START 1 INCREMENT 1,
    REPORT_ID    NUMBER(38,0)   NOT NULL,
    VERSION_NO   NUMBER(38,0)   NOT NULL,
    VIEW_DDL     VARCHAR        NOT NULL,
    DDL_HASH     VARCHAR(64)    NOT NULL,
    CHANGE_NOTE  VARCHAR(500),
    SAVED_BY     VARCHAR(100),
    SAVED_ON     TIMESTAMP_LTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (HISTORY_ID)
);

-- One row per batch (a daily run, or a Run Now of one / some / all reports).
--   STATUS RUNNING | SUCCESS | PARTIAL (some failed) | FAILED (none loaded) | CANCELLED
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_SNAPSHOT_BATCH (
    BATCH_ID         NUMBER(38,0)   NOT NULL,
    RUN_TYPE         VARCHAR(20)    NOT NULL,
    TRIGGERED_BY     VARCHAR(100),
    SCHEDULE_GROUP   VARCHAR(40),
    HOST_NAME        VARCHAR(100),
    STATUS           VARCHAR(20)    NOT NULL,
    SNAPSHOT_DATE    DATE           NOT NULL,
    REPORTS_TOTAL    NUMBER(38,0)   DEFAULT 0,
    REPORTS_SUCCESS  NUMBER(38,0)   DEFAULT 0,
    REPORTS_FAILED   NUMBER(38,0)   DEFAULT 0,
    REPORTS_SKIPPED  NUMBER(38,0)   DEFAULT 0,
    START_TIME       TIMESTAMP_LTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    END_TIME         TIMESTAMP_LTZ,
    HEARTBEAT_AT     TIMESTAMP_LTZ,
    SUMMARY          VARCHAR(4000),
    PRIMARY KEY (BATCH_ID)
);

-- The run log: one row per report per step.
--   STEP   REPORT (the report's overall result) | VIEW_RECREATE | VALIDATE | LOAD | PURGE
--   STATUS RUNNING | SUCCESS | FAILED | SKIPPED
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_SNAPSHOT_RUN_LOG (
    LOG_ID              NUMBER(38,0)   NOT NULL AUTOINCREMENT START 1 INCREMENT 1,
    BATCH_ID            NUMBER(38,0)   NOT NULL,
    RUN_ID              VARCHAR(40)    NOT NULL,
    REPORT_ID           NUMBER(38,0)   NOT NULL,
    REPORT_NAME         VARCHAR(120),
    RUN_TYPE            VARCHAR(20)    NOT NULL,
    TRIGGERED_BY        VARCHAR(100),
    STEP                VARCHAR(20)    NOT NULL,
    STATUS              VARCHAR(20)    NOT NULL,
    SNAPSHOT_DATE       DATE,
    DDL_VERSION         NUMBER(38,0),
    START_TIME          TIMESTAMP_LTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    END_TIME            TIMESTAMP_LTZ,
    DURATION_SEC        NUMBER(12,3),
    ROWS_INSERTED       NUMBER(38,0),
    ROWS_DELETED        NUMBER(38,0),
    SNOWFLAKE_QUERY_ID  VARCHAR(100),
    ERROR_MESSAGE       VARCHAR(4000),
    PRIMARY KEY (LOG_ID)
);

-- One row per batch that may run at once ('BATCH', 'BATCH_2'; REPORT_SNAP_PARALLEL), on all servers together. HOLDER
-- ends in ' #<report id>' so two batches never load the same report. A holder whose heartbeat is older than the stale limit is taken over.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_SNAPSHOT_LOCK (
    LOCK_NAME     VARCHAR(40)    NOT NULL,
    BATCH_ID      NUMBER(38,0),
    HOLDER        VARCHAR(200),
    ACQUIRED_AT   TIMESTAMP_LTZ,
    HEARTBEAT_AT  TIMESTAMP_LTZ,
    PRIMARY KEY (LOCK_NAME)
);

-- Audit trail: every create / edit / activate / delete / rollback / run trigger, with old and new values.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.REPORT_SNAPSHOT_AUDIT (
    AUDIT_ID   NUMBER(38,0)   NOT NULL AUTOINCREMENT START 1 INCREMENT 1,
    REPORT_ID  NUMBER(38,0),
    ACTION     VARCHAR(40)    NOT NULL,
    ACTED_BY   VARCHAR(100),
    ACTED_ON   TIMESTAMP_LTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    IP         VARCHAR(64),
    OLD_JSON   VARCHAR,
    NEW_JSON   VARCHAR,
    PRIMARY KEY (AUDIT_ID)
);
