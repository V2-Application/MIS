-- Custom Report Builder (17-Dec-2026): the dataset catalogue, the key map, reports, versions, validations
-- and audit. Design: docs/CUSTOM_REPORT_BUILDER.md.
--
-- A custom report is a JSON model (datasets, joins on key columns, columns, filters) built in the wizard.
-- The server generates its SQL, validates it and publishes it as the view V2RETAIL.REPORTING.V_CR_<NAME>;
-- "as table" registers that view in Report Snapshots, which copies it on its schedule.
--
-- IDEMPOTENT: CREATE ... IF NOT EXISTS only. The app runs this file itself on first use
-- (app/custom_report/store.py). Lives in the existing V2RETAIL.APP_OPS schema.
-- The app splits this file on ";" at line ends: one statement per ";" and no ";" inside strings.

CREATE SEQUENCE IF NOT EXISTS V2RETAIL.APP_OPS.SEQ_CR START = 1 INCREMENT = 1;

-- The curated catalogue: the only objects the wizard offers. KEY_COLUMNS = the grain (one row per these
-- columns), declared by the admin and checked by "Verify". HEAVY = a filter is required.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_DATASET (
    DATASET_ID      NUMBER(38,0)  NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_CR.NEXTVAL,
    LABEL           VARCHAR(120)  NOT NULL,
    GROUP_NAME      VARCHAR(60),
    DESCRIPTION     VARCHAR(1000),
    OBJ_DATABASE    VARCHAR(255)  NOT NULL,
    OBJ_SCHEMA      VARCHAR(255)  NOT NULL,
    OBJ_NAME        VARCHAR(255)  NOT NULL,
    KEY_COLUMNS     VARCHAR(2000),
    HEAVY           BOOLEAN       NOT NULL DEFAULT FALSE,
    IS_ACTIVE       BOOLEAN       NOT NULL DEFAULT TRUE,
    KEY_UNIQUE      BOOLEAN,
    VERIFIED_ON     TIMESTAMP_LTZ,
    VERIFY_NOTE     VARCHAR(2000),
    CREATED_BY      VARCHAR(100),
    CREATED_ON      TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY      VARCHAR(100),
    UPDATED_ON      TIMESTAMP_LTZ,
    PRIMARY KEY (DATASET_ID)
);

-- The key map: how two datasets join. LEFT/RIGHT_COLUMNS are comma lists of the same length, paired in order.
-- CARDINALITY (from Verify): ONE_TO_ONE, MANY_TO_ONE (safe lookup), ONE_TO_MANY, MANY_TO_MANY (fan-out).
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_RELATIONSHIP (
    REL_ID           NUMBER(38,0)  NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_CR.NEXTVAL,
    LEFT_DATASET_ID  NUMBER(38,0)  NOT NULL,
    LEFT_COLUMNS     VARCHAR(2000) NOT NULL,
    RIGHT_DATASET_ID NUMBER(38,0)  NOT NULL,
    RIGHT_COLUMNS    VARCHAR(2000) NOT NULL,
    NOTE             VARCHAR(500),
    CARDINALITY      VARCHAR(20),
    MATCH_RATE       NUMBER(9,4),
    VERIFIED_ON      TIMESTAMP_LTZ,
    VERIFY_NOTE      VARCHAR(2000),
    IS_ACTIVE        BOOLEAN       NOT NULL DEFAULT TRUE,
    CREATED_BY       VARCHAR(100),
    CREATED_ON       TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (REL_ID)
);

-- One row per custom report. STATUS: DRAFT, PUBLISHED. SNAPSHOT_REPORT_ID = its Report Snapshots row
-- when published as a table.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_REPORT (
    REPORT_ID          NUMBER(38,0)  NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_CR.NEXTVAL,
    REPORT_NAME        VARCHAR(120)  NOT NULL,
    CATEGORY           VARCHAR(60),
    DESCRIPTION        VARCHAR(1000),
    OUTPUT_TYPE        VARCHAR(10)   NOT NULL DEFAULT 'VIEW',
    STATUS             VARCHAR(20)   NOT NULL DEFAULT 'DRAFT',
    DRAFT_MODEL        VARCHAR,
    DRAFT_HASH         VARCHAR(64),
    VIEW_NAME          VARCHAR(255),
    PUBLISHED_VERSION  NUMBER(38,0),
    SNAPSHOT_REPORT_ID NUMBER(38,0),
    IS_DELETED         BOOLEAN       NOT NULL DEFAULT FALSE,
    CREATED_BY         VARCHAR(100),
    CREATED_ON         TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    UPDATED_BY         VARCHAR(100),
    UPDATED_ON         TIMESTAMP_LTZ,
    PRIMARY KEY (REPORT_ID)
);

-- Every publish: the model, the SQL generated from it, its validation and the acknowledged warnings.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_REPORT_VERSION (
    REPORT_ID       NUMBER(38,0)  NOT NULL,
    VERSION_NO      NUMBER(38,0)  NOT NULL,
    MODEL_JSON      VARCHAR       NOT NULL,
    GENERATED_SQL   VARCHAR       NOT NULL,
    MODEL_HASH      VARCHAR(64)   NOT NULL,
    VALIDATION_ID   NUMBER(38,0),
    ACK_JSON        VARCHAR,
    CHANGE_NOTE     VARCHAR(500),
    PUBLISHED_BY    VARCHAR(100),
    PUBLISHED_ON    TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (REPORT_ID, VERSION_NO)
);

-- Every "Validate": the checks with severity, message and fix, for the model with this hash.
CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_VALIDATION_RUN (
    VALIDATION_ID   NUMBER(38,0)  NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_CR.NEXTVAL,
    REPORT_ID       NUMBER(38,0),
    MODEL_HASH      VARCHAR(64)   NOT NULL,
    OK              BOOLEAN       NOT NULL,
    ERRORS          NUMBER(38,0)  NOT NULL DEFAULT 0,
    WARNINGS        NUMBER(38,0)  NOT NULL DEFAULT 0,
    CHECKS_JSON     VARCHAR,
    DURATION_SEC    NUMBER(18,3),
    RUN_BY          VARCHAR(100),
    RUN_ON          TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (VALIDATION_ID)
);

CREATE TABLE IF NOT EXISTS V2RETAIL.APP_OPS.CR_AUDIT (
    AUDIT_ID    NUMBER(38,0)  NOT NULL DEFAULT V2RETAIL.APP_OPS.SEQ_CR.NEXTVAL,
    OBJECT_TYPE VARCHAR(20)   NOT NULL,
    OBJECT_ID   NUMBER(38,0),
    ACTION      VARCHAR(40)   NOT NULL,
    ACTED_BY    VARCHAR(100),
    IP          VARCHAR(64),
    DETAIL_JSON VARCHAR,
    ACTED_ON    TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
    PRIMARY KEY (AUDIT_ID)
);
