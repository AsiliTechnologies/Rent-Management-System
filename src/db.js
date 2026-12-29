'use strict';

const mysql = require('mysql2/promise');
const { AsyncLocalStorage } = require('node:async_hooks');
const { SCHEMA_STATEMENTS } = require('./schema');
const { backfillLeaseRentHistory } = require('./services/rent-history');

/**
 * Hostinger can provide a single DATABASE_URL (mysql://...) or separate DB_*
 * variables. Both are supported. 127.0.0.1 is required on Hostinger because
 * "localhost" can resolve to IPv6 and be rejected by their MySQL server.
 */
function dbConfig() {
  const url = process.env.DATABASE_URL;
  if (url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('DATABASE_URL is not a valid mysql:// connection string.');
    }
    if (parsed.protocol !== 'mysql:' && parsed.protocol !== 'mysql2:') {
      throw new Error('DATABASE_URL must start with mysql:// (Hostinger supports MySQL only).');
    }
    return {
      host: parsed.hostname,
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    };
  }

  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'rent_system',
  };
}

const BASE_CONFIG = dbConfig();

function makePool(database, connectionLimit) {
  return mysql.createPool({
    ...BASE_CONFIG,
    database,
    waitForConnections: true,
    connectionLimit,
    queueLimit: 0,
    charset: 'utf8mb4',
    dateStrings: true,
    decimalNumbers: false,
    timezone: 'Z',
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
  });
}

const mainPool = makePool(BASE_CONFIG.database, Number(process.env.DB_CONNECTION_LIMIT) || 10);

/**
 * Showcase demo workspace: a separate MySQL database that holds sample data
 * only. When DEMO_DB_NAME is empty or the same as the main database, demo mode
 * is off and every request uses the main database.
 */
function configuredDemoDatabase() {
  if (process.env.NODE_ENV === 'test') return '';
  const name = String(process.env.DEMO_DB_NAME || '').trim();
  if (!name) return '';
  if (name === BASE_CONFIG.database) {
    console.error('[demo] DEMO_DB_NAME is the same as the main database. Demo mode is off to protect real data.');
    return '';
  }
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    console.error('[demo] DEMO_DB_NAME may only use letters, numbers and underscores. Demo mode is off.');
    return '';
  }
  return name;
}

const DEMO_DB_NAME = configuredDemoDatabase();
const demoPool = DEMO_DB_NAME ? makePool(DEMO_DB_NAME, 5) : null;
let demoReady = false;

const demoContext = new AsyncLocalStorage();

/** Run the rest of a request against the demo database when its session is a demo session. */
function runWithDemo(isDemo, fn) {
  return demoContext.run(Boolean(isDemo && demoReady), fn);
}

function isDemoEnabled() {
  return demoReady;
}

function activePool() {
  return demoContext.getStore() ? demoPool : mainPool;
}

// One shared object for all queries. Routes and services call pool.query() and
// pool.getConnection() as before; the wrapper picks the main or demo database
// from the current request.
const pool = {
  query: (...args) => activePool().query(...args),
  execute: (...args) => activePool().execute(...args),
  getConnection: (...args) => activePool().getConnection(...args),
};

async function applySchema(connection) {
  for (const statement of SCHEMA_STATEMENTS) {
    await connection.query(statement);
  }
  await backfillLeaseRentHistory(connection);
}

async function initDatabase() {
  const connection = await mainPool.getConnection();
  try {
    await applySchema(connection);
    // Remove the old invoice tables. The rent ledger uses rent_payments now.
    await connection.query('DROP TABLE IF EXISTS payments');
    await connection.query('DROP TABLE IF EXISTS invoices');
    await connection.query(
      "INSERT IGNORE INTO settings (id, org_name, city, country) VALUES (1, 'My Property Portfolio', 'Arusha', 'Tanzania')"
    );
    // Add ledger fields to databases created before the rent-ledger update.
    const [[ledgerColumns]] = await connection.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leases'
          AND COLUMN_NAME IN ('ledger_balance', 'paid_up_to', 'balance_as_of', 'extra_debt')`
    );
    if (Number(ledgerColumns.n) < 4) {
      const [existing] = await connection.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leases'`
      );
      const names = new Set(existing.map((row) => row.COLUMN_NAME));
      if (!names.has('ledger_balance')) await connection.query('ALTER TABLE leases ADD COLUMN ledger_balance DECIMAL(14,2) NOT NULL DEFAULT 0');
      if (!names.has('paid_up_to')) await connection.query('ALTER TABLE leases ADD COLUMN paid_up_to CHAR(7) NULL');
      if (!names.has('balance_as_of')) await connection.query('ALTER TABLE leases ADD COLUMN balance_as_of CHAR(7) NULL');
      if (!names.has('extra_debt')) await connection.query('ALTER TABLE leases ADD COLUMN extra_debt DECIMAL(14,2) NOT NULL DEFAULT 0');
    }
    // Add the per-member permissions column to databases created before roles and access.
    const [[permissionColumn]] = await connection.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'permissions'`
    );
    if (Number(permissionColumn.n) === 0) {
      await connection.query('ALTER TABLE users ADD COLUMN permissions TEXT NULL AFTER role');
    }
    // Add receipt and void fields to rent ledger payments on older databases.
    const [rentPaymentCols] = await connection.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rent_payments'`
    );
    const rentPaymentNames = new Set(rentPaymentCols.map((row) => row.COLUMN_NAME));
    if (rentPaymentNames.size > 0) {
      if (!rentPaymentNames.has('receipt_no')) await connection.query('ALTER TABLE rent_payments ADD COLUMN receipt_no VARCHAR(40) NULL AFTER recorded_by');
      if (!rentPaymentNames.has('paid_up_to_before')) await connection.query('ALTER TABLE rent_payments ADD COLUMN paid_up_to_before CHAR(7) NULL AFTER receipt_no');
      if (!rentPaymentNames.has('extra_debt_before')) await connection.query('ALTER TABLE rent_payments ADD COLUMN extra_debt_before DECIMAL(14,2) NULL AFTER paid_up_to_before');
      if (!rentPaymentNames.has('ledger_balance_before')) await connection.query('ALTER TABLE rent_payments ADD COLUMN ledger_balance_before DECIMAL(14,2) NULL AFTER extra_debt_before');
      if (!rentPaymentNames.has('voided_at')) await connection.query('ALTER TABLE rent_payments ADD COLUMN voided_at DATETIME NULL AFTER ledger_balance_before');
      if (!rentPaymentNames.has('void_reason')) await connection.query('ALTER TABLE rent_payments ADD COLUMN void_reason VARCHAR(255) NULL AFTER voided_at');
      if (!rentPaymentNames.has('voided_by')) await connection.query('ALTER TABLE rent_payments ADD COLUMN voided_by INT UNSIGNED NULL AFTER void_reason');
      const [[prefixRow]] = await connection.query('SELECT receipt_prefix FROM settings WHERE id = 1');
      const prefix = String(prefixRow?.receipt_prefix || 'RCP').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'RCP';
      await connection.query(
        "UPDATE rent_payments SET receipt_no = CONCAT(?, '-', DATE_FORMAT(paid_on, '%Y%m'), '-', LPAD(id, 5, '0')) WHERE receipt_no IS NULL",
        [prefix]
      );
    }
    // Keep the unit status list in sync with the schema on older databases.
    const [[statusColumn]] = await connection.query(
      `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'status'`
    );
    const statusType = String(statusColumn?.type || '');
    if (statusType.includes("'inactive'")) {
      await connection.query("UPDATE units SET status = 'not_billed' WHERE status = 'inactive'");
    }
    if (statusColumn && (!statusType.includes("'not_billed'") || statusType.includes("'inactive'"))) {
      await connection.query("ALTER TABLE units MODIFY COLUMN status ENUM('vacant','occupied','maintenance','not_billed') NOT NULL DEFAULT 'vacant'");
    }
  } finally {
    connection.release();
  }
}

/**
 * Prepare the showcase demo database: create its tables and load fresh sample
 * data. When this fails (for example, the database does not exist and the
 * database user may not create it), demo mode stays off and the app still runs.
 */
async function initDemoDatabase() {
  if (!demoPool) return false;
  try {
    try {
      await demoPool.query('SELECT 1');
    } catch (error) {
      if (error.code !== 'ER_BAD_DB_ERROR') throw error;
      // The database does not exist yet. Create it if the user has rights.
      const admin = await mysql.createConnection({
        host: BASE_CONFIG.host, port: BASE_CONFIG.port, user: BASE_CONFIG.user, password: BASE_CONFIG.password,
      });
      try {
        await admin.query(`CREATE DATABASE IF NOT EXISTS \`${DEMO_DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      } finally {
        await admin.end();
      }
      await demoPool.query('SELECT 1');
    }
    const connection = await demoPool.getConnection();
    try {
      await applySchema(connection);
    } finally {
      connection.release();
    }
    // Fresh sample data on every start, so every visitor sees the same demo.
    // runWithDemo makes helper calls inside the seed (for example recordPayment)
    // use the demo database, never the real one.
    const { seedDemoData } = require('./services/demo-seed');
    demoReady = true;
    const counts = await runWithDemo(true, () => seedDemoData(demoPool));
    console.log(`[demo] Demo workspace ready in "${DEMO_DB_NAME}" (${counts.properties} properties, ${counts.leases} active leases).`);
    return true;
  } catch (error) {
    demoReady = false;
    console.error(`[demo] Demo mode is off. Could not prepare the demo database "${DEMO_DB_NAME}": ${error.message}`);
    console.error('[demo] Create that database in the hosting panel, give the app database user full rights on it, then set DEMO_DB_NAME and restart.');
    return false;
  }
}

async function closeDatabase() {
  try {
    await mainPool.end();
    if (demoPool) await demoPool.end();
  } catch (error) {
    console.error('Error while closing the database pool:', error.message);
  }
}

module.exports = {
  pool, mainPool, demoPool, dbConfig, initDatabase, initDemoDatabase, closeDatabase,
  runWithDemo, isDemoEnabled, demoDbName: DEMO_DB_NAME,
};
