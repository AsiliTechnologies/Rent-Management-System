'use strict';

/**
 * Reset an account password from the server terminal.
 *
 *   node scripts/reset-password.js owner@example.com "NewStrongPassword123"
 *
 * You can also pass the password in NEW_PASSWORD to keep it out of shell history:
 *
 *   NEW_PASSWORD="NewStrongPassword123" node scripts/reset-password.js owner@example.com
 *
 * The script updates the password hash, signs the account out on all devices
 * and writes an activity log entry. It uses the same DB_* or DATABASE_URL
 * settings as the app, so it also works on Hostinger through SSH.
 */

require('dotenv').config({ quiet: true });

const bcrypt = require('bcryptjs');
const { pool, closeDatabase } = require('../src/db');
const { normEmail, isEmail } = require('../src/utils');

async function main() {
  const email = normEmail(process.argv[2] || '');
  const password = String(process.argv[3] || process.env.NEW_PASSWORD || '');

  if (!email || !isEmail(email)) {
    console.error('Usage: node scripts/reset-password.js <email> "<new password of 8+ characters>"');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('Use a new password with at least 8 characters.');
    process.exit(1);
  }

  const [rows] = await pool.query('SELECT id, name, email, role FROM users WHERE email = ? LIMIT 1', [email]);
  const user = rows[0];
  if (!user) {
    console.error(`No account uses the email ${email}.`);
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 11);
  await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, user.id]);

  // Sign this account out everywhere so the old password cannot keep a session alive.
  await pool.query(
    'DELETE FROM app_sessions WHERE data LIKE ? OR data LIKE ?',
    [`%"userId":${user.id},%`, `%"userId":${user.id}}%`]
  ).catch(() => {});
  await pool.query(
    'INSERT INTO audit_logs (user_id, actor_name, action, entity_type, entity_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [user.id, 'Server terminal', 'account.password_reset_cli', 'user', user.id, 'Password was reset from the server terminal.', '127.0.0.1']
  ).catch(() => {});

  console.log(`Password updated for ${user.name} <${user.email}> (${user.role}).`);
  console.log('Share the new password with the account owner directly, then ask them to sign in and change it.');
}

main()
  .catch((error) => {
    console.error('Password reset failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
