const sql = require('mssql');

const config = {
  server: process.env.DB_SERVER,
  database: process.env.DB_DATABASE,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  options: {
    trustServerCertificate: process.env.DB_TRUST_CERT === 'true',
    enableArithAbort: true,
    useUTC: false,
  },
  pool: {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000,
  },
  requestTimeout: 1800000,  // 30 minutes for large uploads and DataV2 queries
  connectionTimeout: 30000,
};

let pool;
let _poolPromise = null;  // guards against concurrent getPool() calls on cold start

// Columns that must exist in MONTH_PLAN_RESULT — added here so older DB schemas
// are automatically upgraded on first service start without manual ALTER TABLE.
const REQUIRED_MPR_COLS = [
  { name: 'B1_ACT_GM',       def: 'DECIMAL(18,4)' },
  { name: 'REV_B1_ACT_QTY',  def: 'DECIMAL(18,4)' },
  { name: 'B2_ACT_GM',       def: 'DECIMAL(18,4)' },
  { name: 'REV_B2_ACT_QTY',  def: 'DECIMAL(18,4)' },
  { name: 'B3_ACT_GM',       def: 'DECIMAL(18,4)' },
  { name: 'REV_B3_ACT_QTY',  def: 'DECIMAL(18,4)' },
  { name: 'B4_ACT_GM',       def: 'DECIMAL(18,4)' },
  { name: 'REV_B4_ACT_QTY',  def: 'DECIMAL(18,4)' },
  { name: 'LYSP_SALE_V',     def: 'DECIMAL(18,4)' },
  { name: 'LYSP_SALE_Q',     def: 'DECIMAL(18,4)' },
  { name: 'LYSP_GM_VAL',     def: 'DECIMAL(18,4)' },
  { name: 'STORE_STATUS',    def: 'NVARCHAR(10)'   },
  { name: 'SALE_WITH_STR_V', def: 'DECIMAL(18,4)' },
  { name: 'SESSION_ID',      def: 'NVARCHAR(50)'  },
  { name: 'AVG_MIX_VAL',    def: 'DECIMAL(18,4)' },
  { name: 'AVG_MIX_CNT_PCT', def: 'DECIMAL(18,6)' },
];

// Columns to ensure on ST_MASTER (additive; older DBs upgraded on start)
const REQUIRED_STM_COLS = [
  { name: 'CLUSTER',          def: 'NVARCHAR(50)' },
  { name: 'WINTER_GROUP',     def: 'NVARCHAR(50)' },
  { name: 'BK_FLD_STATUS',    def: 'NVARCHAR(50)' },   // NRML / BOOK-FOLD (also synced from Snowflake D-Weekly)
  { name: 'IS_DIMAPUR_MODEL', def: 'NVARCHAR(10)' },   // Y/N (also synced from Snowflake D-Weekly)
  { name: 'PUJA_STAT',        def: 'NVARCHAR(50)' },   // PUJA / NON PUJA (ST-MASTER "PUJA STAT" col; also from the DataV2 store-master sync)
  { name: 'UPDATED_AT',       def: 'DATETIME2' },      // set by the store-master upload MERGE (UPDATE branch)
];

// The Dump Scheduler tables (DUMP_SCHEDULE / _RUN / DUMP_MAIL_LOG) moved to Snowflake APP_OPS
// (db/dumpStore.js, 10-Nov-2026): their columns are no longer ensured here.

// Columns to ensure on PRODUCT_MASTER (additive; also written by the Snowflake D-Weekly sync).
// DENSITY_7FT already exists; these two mirror the Snowflake book-fold density fields.
const REQUIRED_PM_COLS = [
  { name: 'BOOK_FOLD_DENSITY', def: 'DECIMAL(18,4)' },
  { name: 'BOOK_FOLD_CAT',     def: 'NVARCHAR(50)' },
];

// Columns to ensure on STORE_MONTH_DISP (only runs if table exists)
const REQUIRED_SMD_COLS = [
  { name: 'BGT_DISP_FIX',  def: 'DECIMAL(18,4)' },
  { name: 'BGT_DISP_QTY',  def: 'DECIMAL(18,4)' },
  { name: 'BGT_DISP_AREA', def: 'DECIMAL(18,4)' },
];

// Columns to ensure on MONTH_PLAN_SAVE_LOG
const REQUIRED_MPSL_COLS = [
  { name: 'SESSION_ID',      def: 'NVARCHAR(50)'   },
  { name: 'B1_MONTHS',       def: 'NVARCHAR(200)'  },
  { name: 'B2_MONTHS',       def: 'NVARCHAR(200)'  },
  { name: 'B3_MONTHS',       def: 'NVARCHAR(200)'  },
  { name: 'B4_MONTHS',       def: 'NVARCHAR(200)'  },
  { name: 'ALGO_PARAMS_JSON', def: 'NVARCHAR(MAX)'  },
];

// ── Transfer In Plan & Purchase Plan table migrations ─────────────
const WK_COLS_DDL = Array.from({length: 48}, (_, i) => `WK_${i+1} DECIMAL(18,4) NULL`).join(', ');

async function runTrfMigrations(p) {
  const tables = [
    // 1. Week Calendar
    [`TRF_WEEK_CALENDAR`,
     `WEEK_ID INT NOT NULL, WEEK_SEQ INT, FY_WEEK INT, FY_YEAR INT, CAL_YEAR INT,
      YEAR_WEEK NVARCHAR(10), WK_ST_DT DATE, WK_END_DT DATE,
      CONSTRAINT PK_TWC PRIMARY KEY (WEEK_ID)`],
    // 2. Store Master — now a VIEW over dbo.ST_MASTER (see view creation below)
    // 3. Bin Capacity
    [`TRF_BIN_CAPACITY`,
     `MAJ_CAT NVARCHAR(50) NOT NULL, BIN_CAP_DC_TEAM DECIMAL(18,4), BIN_CAP DECIMAL(18,4),
      CONSTRAINT PK_TBC PRIMARY KEY (MAJ_CAT)`],
    // 4. Sale Qty (48 week columns)
    [`TRF_SALE_QTY`,
     `ST_CD NVARCHAR(20) NOT NULL, MAJ_CAT NVARCHAR(50) NOT NULL, ${WK_COLS_DDL},
      CONSTRAINT PK_TSQ PRIMARY KEY (ST_CD, MAJ_CAT)`],
    // 5. Display Qty (48 week columns)
    [`TRF_DISP_QTY`,
     `ST_CD NVARCHAR(20) NOT NULL, MAJ_CAT NVARCHAR(50) NOT NULL, ${WK_COLS_DDL},
      CONSTRAINT PK_TDQ PRIMARY KEY (ST_CD, MAJ_CAT)`],
    // 6. Store Stock
    [`TRF_STORE_STOCK`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(20) NOT NULL,
      MAJ_CAT NVARCHAR(50) NOT NULL, STK_QTY DECIMAL(18,4), SNAP_DATE DATE`],
    // 7. DC Stock (MSA/GRT)
    [`TRF_DC_STOCK`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(20) NOT NULL,
      MAJ_CAT NVARCHAR(50) NOT NULL, DC_STK_Q DECIMAL(18,4),
      GRT_STK_Q DECIMAL(18,4), W_GRT_STK_Q DECIMAL(18,4), SNAP_DATE DATE`],
    // 8. Delivery Pending
    [`TRF_DEL_PENDING`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(20) NOT NULL,
      MAJ_CAT NVARCHAR(50) NOT NULL, DEL_PEND_Q DECIMAL(18,4), SNAP_DATE DATE`],
    // 9. GRT Contribution (SSN × 48 weeks)
    [`TRF_GRT_CONTRIBUTION`,
     `SSN NVARCHAR(10) NOT NULL, ${WK_COLS_DDL},
      CONSTRAINT PK_TGC PRIMARY KEY (SSN)`],
    // 10. Product Hierarchy — now a VIEW over dbo.PRODUCT_MASTER (see view creation below)
    // 11-14. Contribution tables
    [`TRF_CONT_MVGR`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      MVGR_CD NVARCHAR(200), CONT_PCT DECIMAL(18,4)`],
    [`TRF_CONT_SZ`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SZ NVARCHAR(200), CONT_PCT DECIMAL(18,4)`],
    [`TRF_CONT_SEG`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SEG NVARCHAR(200), CONT_PCT DECIMAL(18,4)`],
    [`TRF_CONT_VND`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      VND_CD NVARCHAR(200), CONT_PCT DECIMAL(18,4)`],
    // 15-18. Sub-level Store Stock
    [`TRF_SUB_ST_STK_MVGR`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), STK_QTY DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_ST_STK_SZ`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), STK_QTY DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_ST_STK_SEG`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), STK_QTY DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_ST_STK_VND`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, ST_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), STK_QTY DECIMAL(18,4), SNAP_DATE DATE`],
    // 19-22. Sub-level DC Stock
    [`TRF_SUB_DC_STK_MVGR`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4),
      W_GRT_STK_Q DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_DC_STK_SZ`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4),
      W_GRT_STK_Q DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_DC_STK_SEG`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4),
      W_GRT_STK_Q DECIMAL(18,4), SNAP_DATE DATE`],
    [`TRF_SUB_DC_STK_VND`,
     `ID INT IDENTITY(1,1) PRIMARY KEY, RDC_CD NVARCHAR(50), MAJ_CAT NVARCHAR(100),
      SUB_VALUE NVARCHAR(200), DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4),
      W_GRT_STK_Q DECIMAL(18,4), SNAP_DATE DATE`],
    // Output: TRF_IN_PLAN
    [`TRF_IN_PLAN`,
     `PLAN_ID INT IDENTITY(1,1) PRIMARY KEY,
      ST_CD NVARCHAR(20), ST_NM NVARCHAR(100), RDC_CD NVARCHAR(20), RDC_NM NVARCHAR(100),
      HUB_CD NVARCHAR(20), HUB_NM NVARCHAR(100), AREA NVARCHAR(50),
      MAJ_CAT NVARCHAR(50), SSN NVARCHAR(10),
      WEEK_ID INT, WK_ST_DT DATE, WK_END_DT DATE, FY_YEAR INT, FY_WEEK INT,
      SEG NVARCHAR(100), DIV NVARCHAR(100), SUB_DIV NVARCHAR(100), MAJ_CAT_NM NVARCHAR(200),
      OP_STK DECIMAL(18,4), SHRINKAGE DECIMAL(18,4), NET_CF DECIMAL(18,4),
      SALE_Q DECIMAL(18,4), DISP_Q_NEXT DECIMAL(18,4), MBQ DECIMAL(18,4),
      TRF_IN_Q DECIMAL(18,4), CL_STK DECIMAL(18,4),
      BGT_DISP_CL_Q DECIMAL(18,4), NET_ST_CL_STK_Q DECIMAL(18,4),
      ST_CL_EXCESS_Q DECIMAL(18,4), ST_CL_SHORT_Q DECIMAL(18,4),
      CREATED_AT DATETIME DEFAULT GETDATE(), CREATED_BY NVARCHAR(50), FY NVARCHAR(20)`],
    // Output: PURCHASE_PLAN
    [`PURCHASE_PLAN`,
     `PLAN_ID INT IDENTITY(1,1) PRIMARY KEY,
      RDC_CD NVARCHAR(20), RDC_NM NVARCHAR(100), MAJ_CAT NVARCHAR(50), SSN NVARCHAR(10),
      WEEK_ID INT, FY_WEEK INT, FY_YEAR INT, WK_ST_DT DATE, WK_END_DT DATE,
      DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4), W_GRT_STK_Q DECIMAL(18,4),
      BIN_CAP_DC_TEAM DECIMAL(18,4), BIN_CAP DECIMAL(18,4),
      CW_TRF_OUT_Q DECIMAL(18,4), CW1_TRF_OUT_Q DECIMAL(18,4), CW2_TRF_OUT_Q DECIMAL(18,4),
      CW3_TRF_OUT_Q DECIMAL(18,4), CW4_TRF_OUT_Q DECIMAL(18,4), TTL_TRF_OUT_Q DECIMAL(18,4),
      BGT_DC_MBQ_SALE DECIMAL(18,4), GRT_CONS_PCT DECIMAL(18,6), GRT_CONS_Q DECIMAL(18,4),
      DEL_PEND_Q DECIMAL(18,4), PP_NET_BGT_CF_STK_Q DECIMAL(18,4), BGT_DC_CL_MBQ DECIMAL(18,4),
      POS_PO_RAISED DECIMAL(18,4), NEG_PO_RAISED DECIMAL(18,4), BGT_PUR_Q_INIT DECIMAL(18,4),
      BGT_DC_CL_STK_Q DECIMAL(18,4), BGT_CO_CL_STK_Q DECIMAL(18,4),
      DC_STK_EXCESS_Q DECIMAL(18,4), DC_STK_SHORT_Q DECIMAL(18,4),
      CO_STK_EXCESS_Q DECIMAL(18,4), CO_STK_SHORT_Q DECIMAL(18,4),
      CREATED_AT DATETIME DEFAULT GETDATE(), CREATED_BY NVARCHAR(50), FY NVARCHAR(20)`],
  ];

  for (const [tblName, colsDdl] of tables) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.${tblName}', 'U') IS NULL
        CREATE TABLE dbo.${tblName} (${colsDdl});
      `);
    } catch (e) { console.warn(`[migration] ${tblName}:`, e.message); }
  }

  // Store master & product hierarchy are now sourced from the Master tab
  // (ST_MASTER / PRODUCT_MASTER). Expose them under their legacy transfer-in
  // names as VIEWs so all algorithm SQL keeps working unchanged. Drop any
  // pre-existing duplicate tables first so the view can take their place.
  const masterViews = [
    [`TRF_STORE_MASTER`,
     `SELECT ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM, STATUS, OP_DATE,
             AREA, STATE, REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD
      FROM dbo.ST_MASTER`],
    [`TRF_PRODUCT_HIERARCHY`,
     `SELECT SEG, DIV, SUB_DIV, MAJ_CAT AS MAJ_CAT_NM, SSN
      FROM dbo.PRODUCT_MASTER`],
  ];
  for (const [viewName, selectSql] of masterViews) {
    try {
      await p.request().query(`IF OBJECT_ID('dbo.${viewName}', 'U') IS NOT NULL DROP TABLE dbo.${viewName};`);
      await p.request().query(`CREATE OR ALTER VIEW dbo.${viewName} AS ${selectSql};`);
    } catch (e) { console.warn(`[migration] VIEW ${viewName}:`, e.message); }
  }

  // Indexes for TRF_IN_PLAN
  const trfIndexes = [
    [`IX_TIP_ST_CAT_WK`, `TRF_IN_PLAN`, `ST_CD, MAJ_CAT, WEEK_ID`],
    [`IX_TIP_RDC_CAT`,   `TRF_IN_PLAN`, `RDC_CD, MAJ_CAT`],
    [`IX_TIP_FY_WK`,     `TRF_IN_PLAN`, `FY_YEAR, FY_WEEK`],
    [`IX_PP_RDC_CAT_WK`, `PURCHASE_PLAN`, `RDC_CD, MAJ_CAT, WEEK_ID`],
    [`IX_PP_FY_WK`,      `PURCHASE_PLAN`, `FY_YEAR, FY_WEEK`],
  ];
  for (const [ixName, tbl, cols] of trfIndexes) {
    try {
      await p.request().query(`
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${ixName}')
        CREATE NONCLUSTERED INDEX ${ixName} ON dbo.${tbl} (${cols});
      `);
    } catch (e) { console.warn(`[migration] ${ixName}:`, e.message); }
  }

  // Add new columns to existing TRF_IN_PLAN and PURCHASE_PLAN tables (idempotent)
  const addCols = [
    [`TRF_IN_PLAN`,   `YEAR_WEEK`,      `NVARCHAR(10)`],
    [`TRF_IN_PLAN`,   `COVER_DAYS_CM1`, `INT`],
    [`TRF_IN_PLAN`,   `COVER_DAYS_CM2`, `INT`],
    [`PURCHASE_PLAN`, `YEAR_WEEK`,      `NVARCHAR(10)`],
  ];
  for (const [tbl, col, def] of addCols) {
    try {
      await p.request().query(`
        IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${col}')
        ALTER TABLE dbo.${tbl} ADD ${col} ${def};
      `);
    } catch (e) { console.warn(`[migration] ALTER ${tbl}.${col}:`, e.message); }
  }

  console.log('[migration] TRF_IN_PLAN + PURCHASE_PLAN + 22 reference tables check complete');
}

async function runMigrations(p) {
  for (const col of REQUIRED_MPR_COLS) {
    try {
      await p.request().query(`
        IF NOT EXISTS (
          SELECT 1 FROM sys.columns
          WHERE object_id = OBJECT_ID('dbo.MONTH_PLAN_RESULT') AND name = '${col.name}'
        )
        ALTER TABLE dbo.MONTH_PLAN_RESULT ADD ${col.name} ${col.def};
      `);
    } catch (e) {
      console.warn(`[migration] Could not ensure column ${col.name}:`, e.message);
    }
  }
  console.log('[migration] MONTH_PLAN_RESULT schema check complete');

  // ── ST_MASTER additive columns (self-heal so a restart applies them) ──
  for (const col of REQUIRED_STM_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.ST_MASTER') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM sys.columns
          WHERE object_id = OBJECT_ID('dbo.ST_MASTER') AND name = '${col.name}'
        )
        ALTER TABLE dbo.ST_MASTER ADD ${col.name} ${col.def};
      `);
    } catch (e) {
      console.warn(`[migration] Could not ensure ST_MASTER.${col.name}:`, e.message);
    }
  }
  console.log('[migration] ST_MASTER schema check complete');

  // ── PRODUCT_MASTER additive columns (self-heal) ──
  for (const col of REQUIRED_PM_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.PRODUCT_MASTER') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM sys.columns
          WHERE object_id = OBJECT_ID('dbo.PRODUCT_MASTER') AND name = '${col.name}'
        )
        ALTER TABLE dbo.PRODUCT_MASTER ADD ${col.name} ${col.def};
      `);
    } catch (e) {
      console.warn(`[migration] Could not ensure PRODUCT_MASTER.${col.name}:`, e.message);
    }
  }
  console.log('[migration] PRODUCT_MASTER schema check complete');


  for (const col of REQUIRED_SMD_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.STORE_MONTH_DISP') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM sys.columns
          WHERE object_id = OBJECT_ID('dbo.STORE_MONTH_DISP') AND name = '${col.name}'
        )
        ALTER TABLE dbo.STORE_MONTH_DISP ADD ${col.name} ${col.def};
      `);
    } catch (e) {
      console.warn(`[migration] Could not ensure STORE_MONTH_DISP.${col.name}:`, e.message);
    }
  }
  console.log('[migration] STORE_MONTH_DISP schema check complete');

  for (const col of REQUIRED_MPSL_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.MONTH_PLAN_SAVE_LOG') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM sys.columns
          WHERE object_id = OBJECT_ID('dbo.MONTH_PLAN_SAVE_LOG') AND name = '${col.name}'
        )
        ALTER TABLE dbo.MONTH_PLAN_SAVE_LOG ADD ${col.name} ${col.def};
      `);
    } catch (e) {
      console.warn(`[migration] Could not ensure MONTH_PLAN_SAVE_LOG.${col.name}:`, e.message);
    }
  }
  console.log('[migration] MONTH_PLAN_SAVE_LOG schema check complete');

  // ── MONTH_PLAN_RESULT_STAGE: staging table for sub-second save ───────────────
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.MONTH_PLAN_RESULT_STAGE', 'U') IS NULL
      CREATE TABLE dbo.MONTH_PLAN_RESULT_STAGE (
        STAGE_ID         NVARCHAR(50)    NOT NULL,
        FY               NVARCHAR(20)    NOT NULL,
        FY_MONTH         INT             NOT NULL,
        ST_CD            NVARCHAR(10)    NOT NULL,
        MAJ_CAT          NVARCHAR(100)   NOT NULL,
        ST_NM            NVARCHAR(100), ST_OP_DATE DATE,
        SEG NVARCHAR(50), DIV_CAT NVARCHAR(50), SUB_DIV NVARCHAR(50), SSN NVARCHAR(10),
        ASP DECIMAL(18,4), MONTH_NAME NVARCHAR(20), MONTH_YEAR NVARCHAR(20),
        STORE_STATUS NVARCHAR(10), STATE NVARCHAR(100), REF_GRP_NEW NVARCHAR(50), REF_GRP_OLD NVARCHAR(50),
        B1_LYSP_QTY DECIMAL(18,4), B1_LYSP_VAL DECIMAL(18,4), B1_ACT_QTY DECIMAL(18,4),
        B1_ACT_VAL DECIMAL(18,4), B1_ACT_GM DECIMAL(18,4), REV_B1_ACT_QTY DECIMAL(18,4),
        B1_GR_PCT DECIMAL(18,6), B1_VAL_GR_PCT DECIMAL(18,6),
        B2_LYSP_QTY DECIMAL(18,4), B2_LYSP_VAL DECIMAL(18,4), B2_ACT_QTY DECIMAL(18,4),
        B2_ACT_VAL DECIMAL(18,4), B2_ACT_GM DECIMAL(18,4), REV_B2_ACT_QTY DECIMAL(18,4),
        B2_GR_PCT DECIMAL(18,6), B2_VAL_GR_PCT DECIMAL(18,6),
        B3_LYSP_QTY DECIMAL(18,4), B3_LYSP_VAL DECIMAL(18,4), B3_ACT_QTY DECIMAL(18,4),
        B3_ACT_VAL DECIMAL(18,4), B3_ACT_GM DECIMAL(18,4), REV_B3_ACT_QTY DECIMAL(18,4),
        B3_GR_PCT DECIMAL(18,6), B3_VAL_GR_PCT DECIMAL(18,6),
        B4_LYSP_QTY DECIMAL(18,4), B4_LYSP_VAL DECIMAL(18,4), B4_ACT_QTY DECIMAL(18,4),
        B4_ACT_VAL DECIMAL(18,4), B4_ACT_GM DECIMAL(18,4), REV_B4_ACT_QTY DECIMAL(18,4),
        B4_GR_PCT DECIMAL(18,6), B4_VAL_GR_PCT DECIMAL(18,6),
        REV_LYSP_QTY2 DECIMAL(18,4), REV_LYSP_QTY1 DECIMAL(18,4),
        LYSP_SALE_Q DECIMAL(18,4), LYSP_SALE_V DECIMAL(18,4), LYSP_GM_VAL DECIMAL(18,4),
        STAT NVARCHAR(20), BGT_RXL DECIMAL(18,4), LYSP_RXL DECIMAL(18,4),
        MIN_RXL_GR_QTY DECIMAL(18,4), MIN_LYSP_QTY DECIMAL(18,4), MIN_LYSP_VAL DECIMAL(18,4),
        B1_SALE_Q DECIMAL(18,4), B2_SALE_Q DECIMAL(18,4), B3_SALE_Q DECIMAL(18,4), B4_SALE_Q DECIMAL(18,4),
        PLAN_QTY DECIMAL(18,4), PLAN_VAL DECIMAL(18,4),
        AVG_MIX_VAL DECIMAL(18,4), AVG_MIX_CNT_PCT DECIMAL(18,6), DISP_VALUE DECIMAL(18,4),
        BGT_SALE_AVG_QTY DECIMAL(18,4), BGT_SALE_AVG_VAL DECIMAL(18,4),
        SALE_WITH_STR_Q DECIMAL(18,4), SALE_WITH_STR_V DECIMAL(18,4),
        INTIAL_SALE_Q DECIMAL(18,4), INTIAL_SALE_V DECIMAL(18,4),
        RETAIL_FINAL_V DECIMAL(18,4), RETAIL_FINAL_Q DECIMAL(18,4),
        WO_STR_FINAL_V DECIMAL(18,4), WO_STR_FINAL_Q DECIMAL(18,4),
        WITH_STR_FINAL_Q DECIMAL(18,4), WITH_STR_FINAL_V DECIMAL(18,4),
        STAGED_AT DATETIME DEFAULT GETDATE(),
        CONSTRAINT PK_MPRS PRIMARY KEY (STAGE_ID, FY_MONTH, ST_CD, MAJ_CAT)
      );
    `);
  } catch (e) { console.warn('[migration] MONTH_PLAN_RESULT_STAGE create:', e.message); }

  // ── Index: SESSION_ID on MONTH_PLAN_RESULT (speeds up session-based DELETE & agg) ──
  try {
    await p.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.MONTH_PLAN_RESULT') AND name='IX_MPR_SESSION')
      CREATE NONCLUSTERED INDEX IX_MPR_SESSION ON dbo.MONTH_PLAN_RESULT (SESSION_ID, FY, FY_MONTH);
    `);
  } catch (e) { console.warn('[migration] IX_MPR_SESSION:', e.message); }

  // ── Filtered UNIQUE index: prevents duplicate session rows (root-cause fix) ──
  try {
    await p.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.MONTH_PLAN_RESULT') AND name='UQ_MPR_SESSION_KEY')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_MPR_SESSION_KEY
        ON dbo.MONTH_PLAN_RESULT (SESSION_ID, FY_MONTH, ST_CD, MAJ_CAT)
        WHERE SESSION_ID IS NOT NULL;
    `);
  } catch (e) { console.warn('[migration] UQ_MPR_SESSION_KEY:', e.message); }

  // ── Index: SESSION_ID on MONTH_PLAN_SAVE_LOG (speeds up upsert check) ──
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.MONTH_PLAN_SAVE_LOG') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.MONTH_PLAN_SAVE_LOG') AND name='IX_MPSL_SESSION')
      CREATE NONCLUSTERED INDEX IX_MPSL_SESSION ON dbo.MONTH_PLAN_SAVE_LOG (SESSION_ID)
        WHERE SESSION_ID IS NOT NULL;
    `);
  } catch (e) { console.warn('[migration] IX_MPSL_SESSION:', e.message); }

  // ── Cleanup stale staging rows older than 2 hours (transient data, safe to delete on restart) ──
  try {
    const stgDel = await p.request().query(`
      IF OBJECT_ID('dbo.MONTH_PLAN_RESULT_STAGE') IS NOT NULL
      DELETE FROM dbo.MONTH_PLAN_RESULT_STAGE WHERE STAGED_AT < DATEADD(HOUR, -2, GETDATE());
    `);
    const n = stgDel.rowsAffected?.[0] || 0;
    if (n > 0) console.log(`[migration] cleaned ${n} stale staging rows from MONTH_PLAN_RESULT_STAGE`);
  } catch (e) { console.warn('[migration] staging cleanup:', e.message); }

  console.log('[migration] Stage table + indexes check complete');

  await runWeekPlanMigrations(p);
  await runSpacePlanVersioningMigration(p);
  await runTrfMigrations(p);
  await reapStuckSyncLogs(p);
  await runBudgetMigrations(p);
  await runSpacePlanMonthConfigMigrations(p);
}

// ── Fixture Core saved month configurations ───────────────────────────────────
//   Mirrors db-scripts/100_space_plan_month_config.sql so a restart self-heals the schema.
//   One row per plan month holding the whole run setup: LYS months, National Model period, store
//   scope, the reference ids ticked as comparisons and the STR CAP MIN CAP/3M/4M selections.
async function runSpacePlanMonthConfigMigrations(p) {
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.SPACE_PLAN_MONTH_CONFIG','U') IS NULL
      CREATE TABLE dbo.SPACE_PLAN_MONTH_CONFIG (
        PLAN_MONTH        NVARCHAR(30)  NOT NULL,
        PLAN_DT           DATE          NULL,
        PERIOD            NVARCHAR(30)  NULL,
        FY                NVARCHAR(10)  NULL,
        MONTHS_JSON       NVARCHAR(MAX) NULL,
        CMP_REF_IDS_JSON  NVARCHAR(MAX) NULL,
        CALC_REF_ID       INT           NULL,
        STRCAP_3M_ID      INT           NULL,
        STRCAP_4M_ID      INT           NULL,
        ST_CDS_JSON       NVARCHAR(MAX) NULL,
        STATES_JSON       NVARCHAR(MAX) NULL,
        DIVS_JSON         NVARCHAR(MAX) NULL,
        UPDATED_BY        NVARCHAR(100) NULL,
        UPDATED_AT        DATETIME      NOT NULL DEFAULT GETDATE(),
        CONSTRAINT PK_SPACE_PLAN_MONTH_CONFIG PRIMARY KEY (PLAN_MONTH)
      );
    `);
  } catch (e) { console.warn('[migration] SPACE_PLAN_MONTH_CONFIG:', e.message); }

  // Columns added after the table first shipped go here, one request + try/catch each, so a
  // single failure never blocks the rest.
  const SPMC_COLS = [
    // Which references drive ALGO FIX and at what percent of each: [{id, pct}, …] as JSON.
    // ALGO FIX takes the MAX over them of AutoFix x pct. NULL/empty => the engine falls back
    // to the first BGT-source reference at 100%, which is what every config saved before the
    // picker existed means.
    { name: 'ALGO_FIX_REFS_JSON', def: 'NVARCHAR(MAX) NULL' },
    // The MIN CAP (SOURCE 'MC') reference gating NEXT_4_TTL_BGT_SALE_BGT_Q: unless every month
    // it ticks for a season has budget on the row, the column is forced to 0. NULL => the engine
    // uses the latest MC reference, and applies no gate at all if none exists.
    { name: 'STRCAP_MC_ID',       def: 'INT NULL' },
  ];
  for (const col of SPMC_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.SPACE_PLAN_MONTH_CONFIG') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.SPACE_PLAN_MONTH_CONFIG') AND name='${col.name}')
        ALTER TABLE dbo.SPACE_PLAN_MONTH_CONFIG ADD ${col.name} ${col.def};
      `);
    } catch (e) { console.warn(`[migration] SPACE_PLAN_MONTH_CONFIG.${col.name}:`, e.message); }
  }

  console.log('[migration] Fixture Core month-config check complete');
}

// Dump Scheduler tables: Snowflake APP_OPS now (scripts/migrate-dump-scheduler-to-snowflake.js).

// ── Week-wise Sale / Display BUDGET tables (uploaded via Gandola Bulk Upload) ──
//   Mirrors db-scripts/63. One row per store × major-category × FY, carrying two
//   measures per week (1..53). Column suffixes differ by budget:
//     Sale    → WK_<n>_QTY / WK_<n>_VALUE
//     Display → WK_<n>_BGT_FIX / WK_<n>_BGT_DISP_Q
async function runBudgetMigrations(p) {
  const wkDdl = suffixes => Array.from({ length: 53 }, (_, i) =>
    suffixes.map(s => `WK_${i + 1}_${s} DECIMAL(18,4) NULL`).join(', ')).join(', ');
  const budgets = [
    ['ST_MAJ_CAT_WK_WISE_SALE_BUDGET', ['QTY', 'VALUE'],        'IX_SALE_BGT_KEY'],
    ['ST_MAJ_CAT_WK_WISE_DISP_BUDGET', ['BGT_FIX', 'BGT_DISP_Q'], 'IX_DISP_BGT_KEY'],
  ];
  for (const [tbl, suffixes, ix] of budgets) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.${tbl}', 'U') IS NULL
        CREATE TABLE dbo.${tbl} (
          ST_CD NVARCHAR(20) NOT NULL, MAJ_CAT NVARCHAR(100) NOT NULL, FY NVARCHAR(20) NOT NULL,
          ${wkDdl(suffixes)},
          CREATED_AT DATETIME NOT NULL DEFAULT GETDATE()
        );`);
      await p.request().query(`
        IF OBJECT_ID('dbo.${tbl}','U') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${ix}')
        CREATE NONCLUSTERED INDEX ${ix} ON dbo.${tbl} (ST_CD, MAJ_CAT, FY);`);
    } catch (e) { console.warn(`[migration] budget ${tbl}:`, e.message); }
  }
  console.log('[migration] Week-wise budget tables check complete');
}

// ── Boot reaper: clear *_SYNC_LOG rows stranded in RUNNING ────────────────────
//   Each Data Ops sync runs in-process (setImmediate) and guards its start endpoint
//   on "SELECT ... WHERE STATUS='RUNNING'", so a row left RUNNING by a mid-sync
//   restart blocks that sync forever (this is what once stranded day-ref). These
//   logs share a uniform shape (STATUS / COMPLETED_AT / ERROR_MSG). Single-instance
//   design, so reaping all RUNNING at startup is safe. Per-table try/catch — a
//   missing table or transient error never aborts the rest.
//   (Previously lived in the retired Sync Scheduler engine.)
const SYNC_LOG_TABLES = [
  'STORE_MASTER_SYNC_LOG',
  'REF_SYNC_LOG',
  'MONTH_WISE_REF_SYNC_LOG',
  'DAY_WISE_REF_SYNC_LOG',
  'CALENDAR_SYNC_LOG',
  'STORE_WEEK_DISP_SYNC_LOG',
];

async function reapStuckSyncLogs(p) {
  for (const tbl of SYNC_LOG_TABLES) {
    try {
      const r = await p.request().query(`
        IF OBJECT_ID('dbo.${tbl}', 'U') IS NOT NULL
        UPDATE dbo.${tbl}
          SET STATUS='FAILED', COMPLETED_AT=GETDATE(),
              ERROR_MSG='Interrupted by service restart'
        WHERE STATUS='RUNNING';`);
      const n = r.rowsAffected?.[0] || 0;
      if (n > 0) console.log(`[migration] reaped ${n} stuck row(s) in ${tbl}`);
    } catch (e) { console.warn(`[migration] reap ${tbl}:`, e.message); }
  }
  console.log('[migration] Sync log reap complete');
}

// ── Weekly Sale Plan self-heal: align WEEK_PLAN_* tables with the monthly
//   14-step output so a restart applies db-scripts 49/50 automatically.
//   Mirrors the MONTH_PLAN_RESULT self-heal above (additive + idempotent).
async function runWeekPlanMigrations(p) {
  // Columns the 14-step compute now emits; FLOAT matches the weekly table convention.
  const WPR_COLS = [
    { name: 'WEEK_LABEL',      def: 'NVARCHAR(10)' },
    { name: 'B1_VAL_GR_PCT',   def: 'FLOAT' }, { name: 'B2_VAL_GR_PCT', def: 'FLOAT' },
    { name: 'B3_VAL_GR_PCT',   def: 'FLOAT' }, { name: 'B4_VAL_GR_PCT', def: 'FLOAT' },
    { name: 'B1_INTERNAL_GR',  def: 'FLOAT' }, { name: 'B2_INTERNAL_GR', def: 'FLOAT' },
    { name: 'B3_INTERNAL_GR',  def: 'FLOAT' }, { name: 'B4_INTERNAL_GR', def: 'FLOAT' },
    { name: 'REV_LYSP_QTY2',   def: 'FLOAT' }, { name: 'REV_LYSP_QTY1', def: 'FLOAT' },
    { name: 'STAT',            def: 'NVARCHAR(20)' },
    { name: 'BGT_RXL',         def: 'FLOAT' }, { name: 'LYSP_RXL', def: 'FLOAT' },
    { name: 'MIN_RXL_GR_QTY',  def: 'FLOAT' },
    { name: 'AVG_MIX_VAL',     def: 'FLOAT' }, { name: 'AVG_MIX_CNT_PCT', def: 'FLOAT' },
    { name: 'AREA',            def: 'DECIMAL(18,6)' }, { name: 'PSF', def: 'DECIMAL(18,6)' },
    { name: 'SALE_WITH_STR_V', def: 'FLOAT' }, { name: 'SESSION_ID', def: 'NVARCHAR(50)' },
  ];
  for (const tbl of ['WEEK_PLAN_RESULT', 'WEEK_PLAN_RESULT_STAGE']) {
    for (const col of WPR_COLS) {
      // SESSION_ID lives only on the result table, not the stage table.
      if (tbl === 'WEEK_PLAN_RESULT_STAGE' && col.name === 'SESSION_ID') continue;
      try {
        await p.request().query(`
          IF OBJECT_ID('dbo.${tbl}') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${col.name}')
          ALTER TABLE dbo.${tbl} ADD ${col.name} ${col.def};
        `);
      } catch (e) { console.warn(`[migration] WEEK ${tbl}.${col.name}:`, e.message); }
    }
  }

  // WEEK_PLAN_SAVE_LOG audit columns (GEN_START/END + base-week breakdown).
  const WPSL_COLS = [
    { name: 'GEN_START',       def: 'DATETIME2' }, { name: 'GEN_END', def: 'DATETIME2' },
    { name: 'SESSION_ID',      def: 'NVARCHAR(50)' },
    { name: 'B1_WEEKS',        def: 'NVARCHAR(500)' }, { name: 'B2_WEEKS', def: 'NVARCHAR(500)' },
    { name: 'B3_WEEKS',        def: 'NVARCHAR(500)' }, { name: 'B4_WEEKS', def: 'NVARCHAR(500)' },
    { name: 'ALGO_PARAMS_JSON', def: 'NVARCHAR(MAX)' },
  ];
  for (const col of WPSL_COLS) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.WEEK_PLAN_SAVE_LOG') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.WEEK_PLAN_SAVE_LOG') AND name='${col.name}')
        ALTER TABLE dbo.WEEK_PLAN_SAVE_LOG ADD ${col.name} ${col.def};
      `);
    } catch (e) { console.warn(`[migration] WEEK_PLAN_SAVE_LOG.${col.name}:`, e.message); }
  }

  // Saved named reference periods (mirrors MONTH_PLAN_REF_PERIOD + SOURCE).
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.WEEK_PLAN_REF_PERIOD', 'U') IS NULL
      CREATE TABLE dbo.WEEK_PLAN_REF_PERIOD (
        ID INT IDENTITY(1,1) PRIMARY KEY,
        NAME NVARCHAR(100) NOT NULL,
        ENTRIES_JSON NVARCHAR(MAX) NOT NULL,
        SOURCE NVARCHAR(10) NULL,
        CREATED_BY NVARCHAR(100) NULL,
        CREATED_AT DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_WEEK_PLAN_REF_PERIOD_NAME UNIQUE (NAME)
      );
    `);
  } catch (e) { console.warn('[migration] WEEK_PLAN_REF_PERIOD create:', e.message); }

  // Filtered UNIQUE index: prevents duplicate session rows (mirror UQ_MPR_SESSION_KEY).
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.WEEK_PLAN_RESULT') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.WEEK_PLAN_RESULT') AND name='UQ_WPR_SESSION_KEY')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_WPR_SESSION_KEY
        ON dbo.WEEK_PLAN_RESULT (SESSION_ID, FY_WEEK, ST_CD, MAJ_CAT)
        WHERE SESSION_ID IS NOT NULL;
    `);
  } catch (e) { console.warn('[migration] UQ_WPR_SESSION_KEY:', e.message); }

  console.log('[migration] WEEK_PLAN_* schema check complete');
}

// ── Space-plan save versioning: SAVE_ID on result tables + SAVE_NAME/period on the log ──
//   Mirrors db-scripts/37 & 38 so a restart applies them automatically.
async function runSpacePlanVersioningMigration(p) {
  const addCols = [
    ['SPACE_PLAN_SAVE_LOG',     'SAVE_NAME',        'NVARCHAR(200)'],
    ['SPACE_PLAN_SAVE_LOG',     'NAT_MODEL_PERIOD', 'NVARCHAR(50)'],
    ['SPACE_PLAN_SAVE_LOG',     'TABLE_NAME',       'NVARCHAR(128)'],   // per-save physical table
    ['SPACE_PLAN_RESULT',       'SAVE_ID',          'BIGINT'],
    ['SPACE_PLAN_MONTH_RESULT', 'SAVE_ID',          'BIGINT'],
    ['SPACE_PLAN_RESULT',       'NEXT_4_TTL_BGT_SALE_BGT_Q', 'DECIMAL(18,4)'],
  ];
  for (const [tbl, col, def] of addCols) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.${tbl}') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${col}')
        ALTER TABLE dbo.${tbl} ADD ${col} ${def};
      `);
    } catch (e) { console.warn(`[migration] ALTER ${tbl}.${col}:`, e.message); }
  }

  // Reference child table (db-script 37) — create if missing.
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.SPACE_PLAN_RESULT_REF', 'U') IS NULL
      CREATE TABLE dbo.SPACE_PLAN_RESULT_REF (
        ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        PLAN_DT DATE NULL, ST_CD VARCHAR(50) NULL, FL VARCHAR(50) NULL,
        DIV VARCHAR(100) NULL, SUB_DIV VARCHAR(100) NULL, MAJ_CAT VARCHAR(100) NULL, SSN VARCHAR(20) NULL,
        REF_NAME VARCHAR(200) NULL, REF_SOURCE VARCHAR(10) NULL,
        SALE_Q DECIMAL(18,4) NULL, SALE_V DECIMAL(18,4) NULL, STK_Q DECIMAL(18,4) NULL, STK_V DECIMAL(18,4) NULL,
        GM_V DECIMAL(18,4) NULL, GM_V_PCT DECIMAL(18,6) NULL, REF_GM_V_PCT DECIMAL(18,6) NULL,
        FIX DECIMAL(18,4) NULL, REV_AREA DECIMAL(18,4) NULL, FIX_CONT_PCT DECIMAL(18,6) NULL,
        SALE_CONT_PCT DECIMAL(18,6) NULL, GP_PSF DECIMAL(18,4) NULL, ST_FLR_GP_PSF DECIMAL(18,4) NULL,
        FLR_GP_PSF_CONT_PCT DECIMAL(18,6) NULL, AUTOFIX DECIMAL(18,4) NULL, AUTOFIX_CONT_PCT DECIMAL(18,6) NULL,
        SAVE_ID BIGINT NULL, SAVED_BY VARCHAR(100) NULL, SAVED_AT DATETIME NULL
      );
    `);
  } catch (e) { console.warn('[migration] SPACE_PLAN_RESULT_REF create:', e.message); }
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.SPACE_PLAN_RESULT_REF', 'U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.SPACE_PLAN_RESULT_REF') AND name='SAVE_ID')
      ALTER TABLE dbo.SPACE_PLAN_RESULT_REF ADD SAVE_ID BIGINT NULL;
    `);
  } catch (e) { console.warn('[migration] SPACE_PLAN_RESULT_REF.SAVE_ID:', e.message); }

  const ix = [
    ['IX_SPResult_SaveId', 'SPACE_PLAN_RESULT',       'SAVE_ID'],
    ['IX_SPRRef_SaveId',   'SPACE_PLAN_RESULT_REF',   'SAVE_ID'],
    ['IX_SPMonth_SaveId',  'SPACE_PLAN_MONTH_RESULT', 'SAVE_ID'],
  ];
  for (const [ixName, tbl, cols] of ix) {
    try {
      await p.request().query(`
        IF OBJECT_ID('dbo.${tbl}') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.${tbl}') AND name='${ixName}')
        CREATE NONCLUSTERED INDEX ${ixName} ON dbo.${tbl} (${cols});
      `);
    } catch (e) { console.warn(`[migration] ${ixName}:`, e.message); }
  }
  // Background save-job tracking table.
  try {
    await p.request().query(`
      IF OBJECT_ID('dbo.SPACE_PLAN_SAVE_JOB', 'U') IS NULL
      CREATE TABLE dbo.SPACE_PLAN_SAVE_JOB (
        ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        STATUS NVARCHAR(20) NULL,          -- running | done | error
        PHASE  NVARCHAR(30) NULL,          -- computing | saving | references | month | done | error
        TOTAL_ROWS INT NULL,
        SAVED_ROWS INT NULL,
        TABLE_NAME NVARCHAR(128) NULL,
        SAVE_ID BIGINT NULL,
        NAT_MODEL_PERIOD NVARCHAR(50) NULL,
        MESSAGE NVARCHAR(1000) NULL,
        SAVED_BY NVARCHAR(100) NULL,
        CREATED_AT DATETIME NULL,
        UPDATED_AT DATETIME NULL
      );
    `);
  } catch (e) { console.warn('[migration] SPACE_PLAN_SAVE_JOB create:', e.message); }

  /* PLAN_MONTH — which saved month setup this job is running.
     Added because a job could not be tied back to its row once the page reloaded.
     NAT_MODEL_PERIOD was the only month-ish column and it does not identify one:
     SEP-26 and OCT-26 both run the JUL-SEP model, so two rows in Fixture Core
     claimed the same job. Without this the batch state lived only in the browser's
     sessionStorage — per tab and per origin — so a refresh, a second tab or another
     machine showed "—" for a month that was mid-compute on the server.
     Additive and nullable: rows written before this column keep working, they just
     cannot be matched to a month. */
  try {
    await p.request().query(`
      IF COL_LENGTH('dbo.SPACE_PLAN_SAVE_JOB', 'PLAN_MONTH') IS NULL
        ALTER TABLE dbo.SPACE_PLAN_SAVE_JOB ADD PLAN_MONTH NVARCHAR(30) NULL;
    `);
  } catch (e) { console.warn('[migration] SPACE_PLAN_SAVE_JOB.PLAN_MONTH:', e.message); }

  console.log('[migration] Space-plan save-versioning check complete');
}

async function getPool() {
  if (pool) return pool;
  if (!_poolPromise) {
    _poolPromise = sql.connect(config)
      .then(async p => {
        console.log('Connected to SQL Server:', process.env.DB_DATABASE);
        await runMigrations(p);
        pool = p;
        return pool;
      })
      .catch(err => {
        _poolPromise = null;  // allow retry on next call
        throw err;
      });
  }
  return _poolPromise;
}

async function query(queryStr, params = {}) {
  const p = await getPool();
  const request = p.request();
  for (const [key, value] of Object.entries(params)) {
    request.input(key, value);
  }
  return request.query(queryStr);
}

module.exports = { getPool, query, sql };
