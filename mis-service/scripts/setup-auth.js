/**
 * One-time setup: creates the initial SUPER_ADMIN user.
 * Run AFTER scripts/migrate-auth-to-snowflake.js has created V2RETAIL.APP_AUTH
 * (auth lives in Snowflake — see src/db/authStore.js).
 * Usage: node scripts/setup-auth.js <username> <password> <email> "<Full Name>"
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const bcrypt = require('bcrypt');
const db = require('../src/db/authStore');
const { T, SEQ } = db;

async function main() {
  const username  = (process.argv[2] || 'admin').toLowerCase();
  const password  = process.argv[3] || 'Admin@12345';
  const email     = (process.argv[4] || 'admin@company.local').toLowerCase();
  const fullName  = process.argv[5] || 'System Administrator';

  // Check if user already exists
  const exists = await db.one(`SELECT id FROM ${T.USERS} WHERE LOWER(username) = @username`, { username });
  if (exists) {
    console.log(`User '${username}' already exists. Aborting.`);
    process.exit(0);
  }

  const role = await db.one(`SELECT id FROM ${T.ROLES} WHERE name = 'SUPER_ADMIN'`);
  if (!role) throw new Error('SUPER_ADMIN role not found — run the migration first');

  const hash = await bcrypt.hash(password, 12);
  const userId = await db.nextId(SEQ.USERS);

  await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO ${T.USERS} (id, username, email, full_name, password_hash, must_change_password)
       SELECT @id, @username, @email, @full_name, @hash, TRUE`,
      { id: userId, username, email, full_name: fullName, hash });
    await tx.exec(`INSERT INTO ${T.USER_ROLES} (user_id, role_id) SELECT @uid, @rid`, { uid: userId, rid: role.id });
  });

  console.log('');
  console.log('✓ SUPER_ADMIN user created successfully');
  console.log(`  Username : ${username}`);
  console.log(`  Password : ${password}`);
  console.log(`  Email    : ${email}`);
  console.log('');
  console.log('⚠  Change the password immediately after first login!');
  process.exit(0);
}

main().catch(err => { console.error(err.message); process.exit(1); });
