'use strict';

/**
 * Replace the portfolio data with the Arusha rent records.
 * Users and settings stay; properties, units, tenants, leases, reports and
 * payments are rebuilt from scripts/data/rent-records.json.
 *
 * Run: node scripts/import-rent-records.js --reset
 */

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { pool, initDatabase, closeDatabase } = require('../src/db');

const DATA_FILE = path.join(__dirname, 'data', 'rent-records.json');
const TRUNCATE_TABLES = [
  'rent_payments', 'rent_reports', 'expenses', 'maintenance',
  'audit_logs', 'lease_rent_history', 'leases', 'tenants', 'units', 'properties',
];

async function main() {
  if (!process.argv.includes('--reset')) {
    throw new Error('Run with --reset to replace the current portfolio data.');
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  await initDatabase();

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of TRUNCATE_TABLES) await conn.query(`TRUNCATE TABLE ${table}`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    await conn.query(
      "UPDATE settings SET org_name = 'Arusha Rentals', city = 'Arusha', country = 'Tanzania', currency = 'TZS', timezone = 'Africa/Dar_es_Salaam' WHERE id = 1"
    );

    const [[userRow]] = await conn.query("SELECT id FROM users WHERE role = 'owner' AND is_active = 1 ORDER BY id LIMIT 1");
    const ownerId = userRow ? userRow.id : null;

    const propertyIds = new Map();
    for (const property of data.properties) {
      const [result] = await conn.query(
        'INSERT INTO properties (name, city, region, country, notes) VALUES (?, ?, ?, ?, ?)',
        [property.name, property.city, property.region, property.country, property.notes || null]
      );
      propertyIds.set(property.key, result.insertId);
    }

    const activeLeaseByUnit = new Map();
    const unitRents = new Map();
    for (const lease of data.leases) {
      const unitKey = `${lease.property}|${lease.unit}`;
      if (lease.status === 'active') activeLeaseByUnit.set(unitKey, lease);
      unitRents.set(unitKey, Math.max(unitRents.get(unitKey) || 0, Number(lease.rent) || 0));
    }

    const unitIds = new Map();
    for (const unit of data.units) {
      const unitKey = `${unit.property}|${unit.label}`;
      const active = activeLeaseByUnit.get(unitKey);
      const rent = active ? Number(active.rent) : (unitRents.get(unitKey) || 0);
      const [result] = await conn.query(
        `INSERT INTO units (property_id, label, unit_type, rent_amount, status, notes)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [propertyIds.get(unit.property), unit.label, unit.unit_type || 'Room', rent.toFixed(2),
          active ? 'occupied' : (unit.status === 'not_billed' ? 'not_billed' : 'vacant'), unit.notes || null]
      );
      unitIds.set(unitKey, result.insertId);
    }

    const tenantIds = new Map();
    for (const lease of data.leases) {
      if (tenantIds.has(lease.tenant)) continue;
      const [result] = await conn.query(
        'INSERT INTO tenants (full_name, notes) VALUES (?, ?)',
        [lease.tenant, null]
      );
      tenantIds.set(lease.tenant, result.insertId);
    }

    const leaseIds = new Map();
    const leaseRows = new Map();
    for (const lease of data.leases) {
      const unitKey = `${lease.property}|${lease.unit}`;
      const unitId = unitIds.get(unitKey);
      const propertyId = propertyIds.get(lease.property);
      const tenantId = tenantIds.get(lease.tenant);
      if (!unitId || !propertyId || !tenantId) throw new Error(`Missing link for lease ${lease.key}.`);
      const endedReason = lease.status === 'ended' && lease.tenant === 'Noela'
        ? 'Left before April 2026'
        : (lease.status === 'ended' ? 'Room changed hands' : null);
      const [result] = await conn.query(
        `INSERT INTO leases
           (tenant_id, unit_id, start_date, end_date, rent_amount, billing_day, deposit_amount, status, ended_reason, notes,
            ledger_balance, paid_up_to, balance_as_of, extra_debt)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?)`,
        [tenantId, unitId, lease.start_date, lease.end_date || null, Number(lease.rent).toFixed(2),
          lease.status, endedReason, lease.notes || null, Number(lease.balance).toFixed(2),
          lease.paid_up_to, lease.balance_as_of, Number(lease.extra_debt || 0).toFixed(2)]
      );
      leaseIds.set(lease.key, result.insertId);
      leaseRows.set(lease.key, { id: result.insertId, propertyId, unitId, tenantId, lease });
    }

    let reportCount = 0;
    let paymentCount = 0;
    let paymentTotal = 0;
    let correctedTotal = 0;
    for (const report of data.reports) {
      const rate = 5;
      const [reportResult] = await conn.query(
        `INSERT INTO rent_reports
           (title, period_label, period_start, period_end, rent_total, rate_percent, adjustment, adjustment_note,
            commission, source_file, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [report.title, report.period_label, report.start, report.end, Number(report.total).toFixed(2), rate,
          Number(report.adjustment || 0).toFixed(2), report.adj_note || null,
          Number(report.commission).toFixed(2), report.file || null, report.notes || null]
      );
      const reportId = reportResult.insertId;
      reportCount += 1;
      let listedTotal = 0;
      for (const payment of report.payments || []) {
        const lease = leaseRows.get(payment.lease);
        if (!lease) throw new Error(`Payment refers to missing lease ${payment.lease}.`);
        const notes = payment.note ? `PDF: ${payment.note}` : null;
        await conn.query(
          `INSERT INTO rent_payments
             (lease_id, property_id, unit_id, tenant_id, report_id, amount, paid_on, method, reference, notes, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'other', NULL, ?, ?)`,
          [lease.id, lease.propertyId, lease.unitId, lease.tenantId, reportId, Number(payment.amount).toFixed(2),
            payment.paid_on, notes, ownerId]
        );
        paymentCount += 1;
        listedTotal += Number(payment.amount);
        paymentTotal += Number(payment.amount);
      }
      correctedTotal += Number(report.total);
      const diff = Number(report.total) - listedTotal;
      if (Math.abs(diff) > 0.004) {
        console.log(`[note] ${report.period_label}: listed payments ${listedTotal.toLocaleString()} vs report total ${Number(report.total).toLocaleString()} (difference ${diff.toLocaleString()})`);
      }
    }

    const summary = `Imported ${data.properties.length} properties, ${data.units.length} rooms, ${tenantIds.size} tenants, ${data.leases.length} leases, ${reportCount} reports and ${paymentCount} payments (TZS ${paymentTotal.toLocaleString()}).`;
    await conn.query(
      `INSERT INTO audit_logs (user_id, actor_name, action, entity_type, entity_id, details)
       VALUES (?, 'Imported records', 'portfolio.imported', 'portfolio', NULL, ?)`,
      [ownerId, summary]
    );

    await conn.commit();
    console.log('\nImport complete.');
    console.log(summary);
    console.log(`Active leases: ${data.leases.filter((lease) => lease.status === 'active').length}; ended leases: ${data.leases.filter((lease) => lease.status === 'ended').length}`);
    console.log(`Reported rent total across ${reportCount} reports: TZS ${correctedTotal.toLocaleString()}.`);
    console.log('Users and settings are kept. Login with your existing owner account.');
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

main()
  .catch((error) => {
    console.error('Import failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase().catch(() => {});
  });
