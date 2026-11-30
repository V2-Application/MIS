// One-off DB cleanup of smoke-test artifacts left by Claude.
// Run with: node scripts/cleanup-smoke.js
// Removes: claudetest + claudetest2 users (deactivate, not hard delete)
//          smoke MONTH_PLAN_RESULT + PURCHASE_PLAN rows by CREATED_BY.
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { getPool } = require('../src/db/connection');
const authDb = require('../src/db/authStore');

const USERS = ['claudetest', 'claudetest2'];

async function main() {
  const pool = await getPool();

  // Deactivate smoke users (preserves audit log refs) and revoke their open
  // refresh tokens. The users are in Snowflake (src/db/authStore.js).
  for (const u of USERS) {
    const row = await authDb.one(
      `SELECT id FROM ${authDb.T.USERS} WHERE username = @u AND is_active = TRUE`, { u });
    if (!row) { console.log(`${u} not active or not found`); continue; }
    await authDb.exec(
      `UPDATE ${authDb.T.USERS} SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP() WHERE id = @id`, { id: row.id });
    await authDb.exec(
      `UPDATE ${authDb.T.REFRESH} SET revoked_at = CURRENT_TIMESTAMP()
       WHERE user_id = @id AND revoked_at IS NULL`, { id: row.id });
    console.log(`deactivated ${u} (id=${row.id})`);
  }

  // Delete smoke plan rows (only Claude's)
  const trf = await pool.request().query(
    `DELETE FROM TRF_IN_PLAN WHERE CREATED_BY IN ('claudetest','claudetest2')`
  );
  console.log(`TRF_IN_PLAN rows deleted: ${trf.rowsAffected[0]}`);

  const pp = await pool.request().query(
    `DELETE FROM PURCHASE_PLAN WHERE CREATED_BY IN ('claudetest','claudetest2')`
  );
  console.log(`PURCHASE_PLAN rows deleted: ${pp.rowsAffected[0]}`);

  process.exit(0);
}

main().catch(err => {
  console.error('cleanup failed:', err.message);
  process.exit(1);
});
