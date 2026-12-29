'use strict';

const { pool } = require('../db');
const {
  cents, monthBounds, addMonths, addDays, monthLabel, monthsBetween, monthOf,
} = require('../utils');
const { applyDebtPosition, round2, monthGap } = require('./ledger');
const { loadRentHistory } = require('./rent-history');

async function scalar(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  const row = rows[0] || {};
  const value = Object.values(row)[0];
  return Number(value) || 0;
}

function daysBetween(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

function monthsInRange(lease, fromMonth, toMonth) {
  const leaseStart = monthOf(lease.start_date);
  const leaseEnd = lease.end_date ? monthOf(lease.end_date) : toMonth;
  const startMonth = leaseStart > fromMonth ? leaseStart : fromMonth;
  const endMonth = leaseEnd < toMonth ? leaseEnd : toMonth;
  if (startMonth > endMonth) return 0;
  return monthGap(startMonth, endMonth) + 1;
}

async function seriesForMonths(months) {
  if (!months.length) return [];
  const start = `${months[0]}-01`;
  const end = monthBounds(months[months.length - 1]).end;

  const [incomeRows] = await pool.query(
    `SELECT DATE_FORMAT(paid_on, '%Y-%m') AS m, COALESCE(SUM(amount), 0) AS total
       FROM rent_payments WHERE voided_at IS NULL AND paid_on BETWEEN ? AND ? GROUP BY m`,
    [start, end]
  );
  const [expenseRows] = await pool.query(
    `SELECT DATE_FORMAT(expense_date, '%Y-%m') AS m, COALESCE(SUM(amount), 0) AS total
       FROM expenses WHERE expense_date BETWEEN ? AND ? GROUP BY m`,
    [start, end]
  );
  const [leaseRows] = await pool.query(
    `SELECT l.start_date, l.end_date, l.rent_amount
       FROM leases l
      WHERE l.start_date <= ? AND (l.end_date IS NULL OR l.end_date >= ?)`,
    [end, start]
  );

  const income = new Map(incomeRows.map((row) => [row.m, Number(row.total)]));
  const expenses = new Map(expenseRows.map((row) => [row.m, Number(row.total)]));

  return months.map((month) => {
    const bounds = monthBounds(month);
    const billed = leaseRows
      .filter((lease) => lease.start_date <= bounds.end && (!lease.end_date || lease.end_date >= bounds.start))
      .reduce((sum, lease) => sum + (Number(lease.rent_amount) || 0), 0);
    const collected = income.get(month) || 0;
    const spent = expenses.get(month) || 0;
    return {
      month,
      label: monthLabel(month, 'short'),
      collected,
      expenses: spent,
      billed: round2(billed),
      net: collected - spent,
    };
  });
}

async function monthlySeries(endMonth, count = 6) {
  const months = [];
  for (let i = count - 1; i >= 0; i -= 1) months.push(addMonths(endMonth, -i));
  return seriesForMonths(months);
}

async function getReportData({ from, to, today }) {
  const fromMonth = from.slice(0, 7);
  const toMonth = to.slice(0, 7);
  const todayMonth = monthOf(today);

  const [
    collected, expenses, outstandingNow,
    propertyRows, categoryRows, methodRows, rentRollRows, leasesForBilled,
  ] = await Promise.all([
    scalar('SELECT COALESCE(SUM(amount), 0) FROM rent_payments WHERE voided_at IS NULL AND paid_on BETWEEN ? AND ?', [from, to]),
    scalar('SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE expense_date BETWEEN ? AND ?', [from, to]),
    pool.query(
      `SELECT l.status, l.rent_amount, l.paid_up_to, l.extra_debt, l.ledger_balance, l.start_date, l.end_date,
              l.billing_day, l.deposit_amount, l.id, l.tenant_id, l.unit_id, u.property_id AS property_id,
              t.full_name AS tenant_name, t.phone AS tenant_phone,
              u.label AS unit_label, pr.name AS property_name, pr.city AS property_city
         FROM leases l
         JOIN tenants t ON t.id = l.tenant_id
         JOIN units u ON u.id = l.unit_id
         JOIN properties pr ON pr.id = u.property_id
        WHERE l.status = 'active'
        ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label`
    ).then(([rows]) => rows),
    pool.query(
      `SELECT pr.id, pr.name, pr.city, pr.region,
              (SELECT COALESCE(SUM(rp.amount), 0) FROM rent_payments rp
                WHERE rp.property_id = pr.id AND rp.voided_at IS NULL AND rp.paid_on BETWEEN ? AND ?) AS collected,
              (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
                WHERE e.property_id = pr.id AND e.expense_date BETWEEN ? AND ?) AS expenses,
              (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id) AS total_units,
              (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id AND u.status = 'occupied') AS occupied_units,
              (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id AND u.status = 'not_billed') AS not_billed_units
         FROM properties pr ORDER BY pr.name`,
      [from, to, from, to]
    ).then(([rows]) => rows),
    pool.query(
      `SELECT category, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS entries
         FROM expenses WHERE expense_date BETWEEN ? AND ? GROUP BY category ORDER BY total DESC`,
      [from, to]
    ).then(([rows]) => rows),
    pool.query(
      `SELECT method, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS entries
         FROM rent_payments WHERE voided_at IS NULL AND paid_on BETWEEN ? AND ? GROUP BY method ORDER BY total DESC`,
      [from, to]
    ).then(([rows]) => rows),
    pool.query(
      `SELECT l.id, l.rent_amount, l.paid_up_to, l.extra_debt, l.ledger_balance, l.start_date, l.end_date,
              l.billing_day, l.deposit_amount, l.status,
              t.id AS tenant_id, t.full_name AS tenant_name, t.phone AS tenant_phone,
              u.label AS unit_label, u.property_id AS property_id, pr.name AS property_name, pr.city AS property_city
         FROM leases l
         JOIN tenants t ON t.id = l.tenant_id
         JOIN units u ON u.id = l.unit_id
         JOIN properties pr ON pr.id = u.property_id
        WHERE l.status = 'active'
        ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label`
    ).then(([rows]) => rows),
    pool.query(
      `SELECT u.property_id, l.start_date, l.end_date, l.rent_amount
         FROM leases l JOIN units u ON u.id = l.unit_id
        WHERE l.start_date <= ? AND (l.end_date IS NULL OR l.end_date >= ?)`,
      [monthBounds(toMonth).end, monthBounds(fromMonth).start]
    ).then(([rows]) => rows),
  ]);

  const rentHistory = await loadRentHistory(rentRollRows.map((row) => row.id));
  const activeLeases = rentRollRows.map((row) => ({
    ...applyDebtPosition({
      ...row,
      rent_amount: round2(row.rent_amount || 0),
      ledger_balance: round2(row.ledger_balance || 0),
      extra_debt: round2(row.extra_debt || 0),
      rent_history: rentHistory.get(Number(row.id)) || [],
    }, todayMonth),
    rent_amount: Number(row.rent_amount) || 0,
    deposit_amount: Number(row.deposit_amount) || 0,
  }));
  const outstandingTotal = round2(activeLeases.reduce((sum, row) => sum + Math.max(0, Number(row.ledger_balance) || 0), 0));
  const outstandingByProperty = new Map();
  const behindByProperty = new Map();
  for (const lease of activeLeases) {
    const owed = Math.max(0, Number(lease.ledger_balance) || 0);
    if (owed <= 0) continue;
    const key = lease.property_id;
    outstandingByProperty.set(key, round2((outstandingByProperty.get(key) || 0) + owed));
    behindByProperty.set(key, (behindByProperty.get(key) || 0) + 1);
  }

  const billedByProperty = new Map();
  let billed = 0;
  for (const lease of leasesForBilled) {
    const months = monthsInRange(lease, fromMonth, toMonth);
    if (months <= 0) continue;
    const amount = round2(months * (Number(lease.rent_amount) || 0));
    billed = round2(billed + amount);
    const key = lease.property_id;
    billedByProperty.set(key, round2((billedByProperty.get(key) || 0) + amount));
  }

  const properties = propertyRows.map((row) => {
    const total = Number(row.total_units) || 0;
    const occupied = Number(row.occupied_units) || 0;
    const notBilled = Number(row.not_billed_units) || 0;
    const billable = Math.max(0, total - notBilled);
    const propertyCollected = Number(row.collected) || 0;
    const propertyExpenses = Number(row.expenses) || 0;
    return {
      ...row,
      collected: propertyCollected,
      expenses: propertyExpenses,
      billed: billedByProperty.get(row.id) || 0,
      outstanding: outstandingByProperty.get(row.id) || 0,
      behind: behindByProperty.get(row.id) || 0,
      total_units: total,
      occupied_units: occupied,
      not_billed_units: notBilled,
      billable_units: billable,
      occupancy_pct: billable > 0 ? Math.round((occupied / billable) * 100) : 0,
      net: propertyCollected - propertyExpenses,
    };
  });

  const rentRoll = activeLeases.map((row) => ({
    ...row,
    paid_up_to: row.paid_up_to || monthOf(row.start_date),
    balance: Number(row.ledger_balance) || 0,
  }));

  const monthly = await seriesForMonths(monthsBetween(fromMonth, toMonth, 60));
  const yearMap = new Map();
  for (const row of monthly) {
    const year = row.month.slice(0, 4);
    const entry = yearMap.get(year) || {
      year, label: year, collected: 0, expenses: 0, billed: 0, net: 0,
    };
    entry.collected = round2(entry.collected + row.collected);
    entry.expenses = round2(entry.expenses + row.expenses);
    entry.billed = round2(entry.billed + row.billed);
    entry.net = round2(entry.collected - entry.expenses);
    yearMap.set(year, entry);
  }
  const yearly = [...yearMap.values()];

  return {
    from, to, today, collected, expenses, net: (cents(collected) - cents(expenses)) / 100,
    billed, outstandingNow: outstandingTotal, properties,
    categories: categoryRows.map((row) => ({ ...row, total: Number(row.total) || 0, entries: Number(row.entries) || 0 })),
    methods: methodRows.map((row) => ({ ...row, total: Number(row.total) || 0, entries: Number(row.entries) || 0 })),
    rentRoll,
    // A report can cover up to five years, so the chart shows up to 60 months.
    monthly,
    // The cash trend chart groups the same figures by year.
    yearly,
    rentRollBalance: rentRoll.reduce((sum, row) => sum + cents(row.balance), 0) / 100,
    rentRollRent: rentRoll.reduce((sum, row) => sum + cents(row.rent_amount), 0) / 100,
  };
}

module.exports = { monthlySeries, seriesForMonths, getReportData, daysBetween, addDays };
