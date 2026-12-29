'use strict';

/**
 * Load the showcase demo data into the separate demo database.
 *
 *   npm run seed
 *
 * The script needs DEMO_DB_NAME in .env. It never writes to the main database.
 * The app also does this on every start; the script is for local checks.
 */

require('dotenv').config({ quiet: true });

const { initDemoDatabase, closeDatabase, demoDbName } = require('../src/db');
const { DEMO_OWNER, DEMO_MANAGER } = require('../src/services/demo-seed');

async function main() {
  if (!demoDbName) {
    console.error('DEMO_DB_NAME is not set (or it matches the main database name). Set a separate demo database name in .env first.');
    process.exitCode = 1;
    return;
  }
  const ready = await initDemoDatabase();
  if (!ready) {
    process.exitCode = 1;
    return;
  }
  console.log(`\nDemo data loaded into "${demoDbName}".`);
  console.log(`  Admin demo sign-in:   ${DEMO_OWNER.email} / ${DEMO_OWNER.password}`);
  console.log(`  Manager demo sign-in: ${DEMO_MANAGER.email} / ${DEMO_MANAGER.password}\n`);
}

main()
  .catch((error) => {
    console.error('Demo seed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
