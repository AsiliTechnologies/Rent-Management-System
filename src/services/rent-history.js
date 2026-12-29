'use strict';

/**
 * Rent rate history keeps the monthly rent that applied in each month.
 * The tenant statement uses it so a later rent change does not rewrite past months.
 */

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// Rent for one month: the newest rate that starts on or before that month.
// Falls back to the lease rent when no history row covers the month.
function rateForMonth(history, fallbackRent, month) {
  let rate = Number(fallbackRent) || 0;
  for (const row of history || []) {
    if (row.effective_month <= month) rate = Number(row.rent_amount) || 0;
    else break;
  }
  return round2(rate);
}

// Save the rent that starts from a month. A second change in the same month replaces it.
async function recordRentRate(conn, { leaseId, effectiveMonth, rentAmount }) {
  const rent = round2(rentAmount).toFixed(2);
  const [rows] = await conn.query(
    'SELECT id FROM lease_rent_history WHERE lease_id = ? AND effective_month = ?',
    [leaseId, effectiveMonth]
  );
  if (rows[0]) {
    await conn.query('UPDATE lease_rent_history SET rent_amount = ? WHERE id = ?', [rent, rows[0].id]);
    return;
  }
  await conn.query(
    'INSERT INTO lease_rent_history (lease_id, effective_month, rent_amount) VALUES (?, ?, ?)',
    [leaseId, effectiveMonth, rent]
  );
}

// Give every lease without history a starting rent at its lease start month.
// Older databases did not record rent changes, so the current lease rent is the first known rate.
async function backfillLeaseRentHistory(conn) {
  await conn.query(
    `INSERT INTO lease_rent_history (lease_id, effective_month, rent_amount)
     SELECT l.id, DATE_FORMAT(l.start_date, '%Y-%m'), l.rent_amount
       FROM leases l
      WHERE NOT EXISTS (SELECT 1 FROM lease_rent_history h WHERE h.lease_id = l.id)`
  );
}

// Load history rows per lease id. Pass a transaction connection when inside one.
async function loadRentHistory(leaseIds, conn = null) {
  const map = new Map();
  const ids = [...new Set((leaseIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  if (!ids.length) return map;
  const executor = conn || require('../db').pool;
  const [rows] = await executor.query(
    'SELECT lease_id, effective_month, rent_amount FROM lease_rent_history WHERE lease_id IN (?) ORDER BY lease_id, effective_month',
    [ids]
  );
  for (const row of rows) {
    const id = Number(row.lease_id);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({ effective_month: row.effective_month, rent_amount: Number(row.rent_amount) || 0 });
  }
  return map;
}

module.exports = { rateForMonth, recordRentRate, backfillLeaseRentHistory, loadRentHistory };
