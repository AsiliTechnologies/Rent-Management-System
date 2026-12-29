'use strict';

const { cents, todayInTz } = require('../utils');

/**
 * Keep the expense ledger in sync with a resolved maintenance record.
 * Must be called inside the same transaction as the maintenance insert/update.
 * A resolved record with a cost above zero owns exactly one expense row
 * (expenses.maintenance_id is unique); otherwise that generated row is removed.
 */
async function syncMaintenanceExpense(conn, maintenanceId, actorId, timezone) {
  const [rows] = await conn.query('SELECT * FROM maintenance WHERE id = ?', [maintenanceId]);
  const record = rows[0];
  if (!record) return { hasExpense: false };

  const costCents = cents(record.cost);
  if (record.status === 'resolved' && costCents > 0) {
    let expenseDate = record.resolved_on;
    if (!expenseDate) {
      expenseDate = todayInTz(timezone || 'UTC');
      await conn.query('UPDATE maintenance SET resolved_on = ? WHERE id = ?', [expenseDate, maintenanceId]);
    }
    const payee = record.vendor || 'Maintenance vendor';
    const description = `Maintenance #${record.id}: ${record.title}`.slice(0, 500);
    const reference = `MNT-${record.id}`;
    const amount = (costCents / 100).toFixed(2);
    await conn.query(
      `INSERT INTO expenses
         (property_id, maintenance_id, category, expense_date, amount, payee, description, reference, recorded_by)
       VALUES (?, ?, 'Repairs & maintenance', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         property_id = ?, category = 'Repairs & maintenance', expense_date = ?, amount = ?,
         payee = ?, description = ?, reference = ?`,
      [record.property_id, maintenanceId, expenseDate, amount, payee, description, reference, actorId,
        record.property_id, expenseDate, amount, payee, description, reference]
    );
    return { hasExpense: true };
  }

  await conn.query('DELETE FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
  return { hasExpense: false };
}

module.exports = { syncMaintenanceExpense };
