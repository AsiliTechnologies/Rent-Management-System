'use strict';

const { pool } = require('../db');
const { addMonths, monthOf, monthBounds, isValidDate, todayInTz, docNumber } = require('../utils');
const { rateForMonth, loadRentHistory } = require('./rent-history');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function validMonth(value) {
  return MONTH_RE.test(String(value || ''));
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// Signed number of months from one month to another.
function monthGap(fromMonth, toMonth) {
  if (!validMonth(fromMonth) || !validMonth(toMonth)) return 0;
  const [fromYear, fromNumber] = fromMonth.split('-').map(Number);
  const [toYear, toNumber] = toMonth.split('-').map(Number);
  return (toYear - fromYear) * 12 + (toNumber - fromNumber);
}

// Months behind come from the last month the tenant paid up to.
// Paid up to November means one month behind in December.
function monthsBehindFrom(paidUpTo, todayMonth) {
  return Math.max(0, monthGap(paidUpTo, todayMonth));
}

// Rent owed for the unpaid months after paid up to, up to today.
// Each month uses the rent that applied in that month (from rent history).
// Without rent history it falls back to the lease rent, which is the flat rent rule.
function pendingRentFor(lease, todayMonth) {
  const paidUpTo = validMonth(lease.paid_up_to) ? lease.paid_up_to : todayMonth;
  const months = monthsBehindFrom(paidUpTo, todayMonth);
  let total = 0;
  for (let i = 1; i <= months && i <= 1200; i += 1) {
    total = round2(total + rateForMonth(lease.rent_history, lease.rent_amount, addMonths(paidUpTo, i)));
  }
  return total;
}

// Paid up to is the anchor. Debt is the unpaid months at their own rent, plus extra_debt.
// extra_debt holds old dept from earlier years (positive) or credit (negative).
function applyDebtPosition(lease, todayMonth) {
  if (lease.status && lease.status !== 'active') return { ...lease, months_behind: 0 };
  const paidUpTo = validMonth(lease.paid_up_to) ? lease.paid_up_to : todayMonth;
  const monthsBehind = monthsBehindFrom(paidUpTo, todayMonth);
  const extraDebt = round2(lease.extra_debt || 0);
  const balance = round2(pendingRentFor({ ...lease, paid_up_to: paidUpTo }, todayMonth) + extraDebt);
  return { ...lease, paid_up_to: paidUpTo, months_behind: monthsBehind, extra_debt: extraDebt, ledger_balance: balance };
}

// Apply a payment: each full month of rent moves paid up to forward by one month.
// Each month is paid at the rent that applies to that month.
// Money left over lowers old dept; if no old dept is left, it becomes credit.
function applyPayment(lease, amount, todayMonth) {
  const paidBase = validMonth(lease.paid_up_to) ? lease.paid_up_to : todayMonth;
  const extraDebt = round2(lease.extra_debt || 0);
  const credit = extraDebt < 0 ? round2(-extraDebt) : 0;
  let funds = round2(credit + (Number(amount) || 0));
  let paidUpTo = paidBase;
  let guard = 0;
  while (guard < 1200) {
    const nextMonth = addMonths(paidUpTo, 1);
    const rate = rateForMonth(lease.rent_history, lease.rent_amount, nextMonth);
    if (rate <= 0 || funds + 0.001 < rate) break;
    funds = round2(funds - rate);
    paidUpTo = nextMonth;
    guard += 1;
  }
  const extraBase = extraDebt > 0 ? extraDebt : 0;
  const extraAfter = round2(extraBase - funds);
  const positioned = applyDebtPosition({ ...lease, paid_up_to: paidUpTo, extra_debt: extraAfter }, todayMonth);
  return {
    paid_up_to: positioned.paid_up_to,
    extra_debt: positioned.extra_debt,
    months_behind: positioned.months_behind,
    ledger_balance: positioned.ledger_balance,
    balance: positioned.ledger_balance,
  };
}

// Manual edit: keep the chosen paid up to month and set extra_debt so the
// total dept equals the entered amount. Managers use this to correct records.
function positionFromDept(lease, paidUpTo, dept, todayMonth) {
  const monthsBehind = monthsBehindFrom(paidUpTo, todayMonth);
  const rentDue = pendingRentFor({ ...lease, paid_up_to: paidUpTo }, todayMonth);
  const extraDebt = round2((Number(dept) || 0) - rentDue);
  const positioned = applyDebtPosition({ ...lease, paid_up_to: paidUpTo, extra_debt: extraDebt }, todayMonth);
  return {
    paid_up_to: positioned.paid_up_to,
    extra_debt: positioned.extra_debt,
    months_behind: positioned.months_behind,
    ledger_balance: positioned.ledger_balance,
    balance: positioned.ledger_balance,
  };
}

// Reverse a payment on a lease position: move Paid up to back, add dept or reduce credit.
function reversePayment(lease, amount, todayMonth) {
  const paidAmount = round2(amount);
  if (lease.status && lease.status !== 'active') {
    const balance = round2((Number(lease.ledger_balance) || 0) + paidAmount);
    return {
      paid_up_to: validMonth(lease.paid_up_to) ? lease.paid_up_to : todayMonth,
      extra_debt: round2(lease.extra_debt || 0),
      ledger_balance: balance,
      balance,
    };
  }
  let extra = round2(lease.extra_debt || 0);
  let paidUpTo = validMonth(lease.paid_up_to) ? lease.paid_up_to : todayMonth;
  let remaining = paidAmount;
  if (extra < 0) {
    const credit = round2(-extra);
    const used = Math.min(credit, remaining);
    extra = round2(extra + used);
    remaining = round2(remaining - used);
  }
  if (remaining > 0) {
    let guard = 0;
    while (guard < 1200) {
      const rate = rateForMonth(lease.rent_history, lease.rent_amount, paidUpTo);
      if (rate <= 0 || remaining + 0.001 < rate) break;
      remaining = round2(remaining - rate);
      paidUpTo = addMonths(paidUpTo, -1);
      guard += 1;
    }
    extra = round2(extra + remaining);
  }
  const positioned = applyDebtPosition({ ...lease, paid_up_to: paidUpTo, extra_debt: extra }, todayMonth);
  return {
    paid_up_to: positioned.paid_up_to,
    extra_debt: positioned.extra_debt,
    ledger_balance: positioned.ledger_balance,
    balance: positioned.ledger_balance,
  };
}

async function listLedger(todayMonth, propertyId = null, status = 'active') {
  const params = [];
  const clauses = [];
  if (status !== 'all') { clauses.push('l.status = ?'); params.push(status); }
  if (propertyId) { clauses.push('pr.id = ?'); params.push(propertyId); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [leases] = await pool.query(
    `SELECT l.*, t.full_name AS tenant_name, t.phone AS tenant_phone, t.email AS tenant_email,
            u.label AS unit_label, u.unit_type, pr.id AS property_id, pr.name AS property_name,
            (SELECT MAX(rp.paid_on) FROM rent_payments rp WHERE rp.lease_id = l.id AND rp.voided_at IS NULL) AS last_paid_on,
            (SELECT COUNT(*) FROM rent_payments rp WHERE rp.lease_id = l.id AND rp.voided_at IS NULL) AS payment_count
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN properties pr ON pr.id = u.property_id
       ${where}
      ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label, l.status, l.start_date`,
    params
  );
  const history = await loadRentHistory(leases.map((lease) => lease.id));
  for (const lease of leases) lease.rent_history = history.get(Number(lease.id)) || [];

  const groups = [];
  for (const lease of leases) {
    let group = groups.find((item) => item.id === lease.property_id);
    if (!group) {
      group = { id: lease.property_id, name: lease.property_name, leases: [], total_balance: 0, total_rent: 0, in_arrears: 0 };
      groups.push(group);
    }
    const row = applyDebtPosition({
      ...lease,
      ledger_balance: round2(lease.ledger_balance || 0),
      rent_amount: round2(lease.rent_amount || 0),
      payment_count: Number(lease.payment_count) || 0,
    }, todayMonth);
    group.leases.push(row);
    if (lease.status === 'active') {
      group.total_rent = round2(group.total_rent + row.rent_amount);
      group.total_balance = round2(group.total_balance + row.ledger_balance);
      if (row.ledger_balance > 0) group.in_arrears += 1;
    }
  }
  return groups;
}

async function getLeaseLedger(leaseId, todayMonth) {
  const [[lease]] = await pool.query(
    `SELECT l.*, t.full_name AS tenant_name, t.phone AS tenant_phone, t.email AS tenant_email,
            u.label AS unit_label, u.unit_type, pr.id AS property_id, pr.name AS property_name, pr.city AS property_city
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN properties pr ON pr.id = u.property_id
      WHERE l.id = ?`,
    [leaseId]
  );
  if (!lease) return null;
  const history = await loadRentHistory([lease.id]);
  lease.rent_history = history.get(Number(lease.id)) || [];
  const [payments] = await pool.query(
    `SELECT rp.*, rr.title AS report_title, rr.period_label AS report_period,
            u.name AS recorded_by_name, vu.name AS voided_by_name
       FROM rent_payments rp
       LEFT JOIN rent_reports rr ON rr.id = rp.report_id
       LEFT JOIN users u ON u.id = rp.recorded_by
       LEFT JOIN users vu ON vu.id = rp.voided_by
      WHERE rp.lease_id = ?
      ORDER BY rp.paid_on DESC, rp.id DESC`,
    [leaseId]
  );
  const validPayments = payments.filter((item) => !item.voided_at);
  const totalPaid = round2(validPayments.reduce((sum, item) => sum + Number(item.amount || 0), 0));
  return {
    lease: applyDebtPosition({
      ...lease,
      ledger_balance: round2(lease.ledger_balance || 0),
      rent_amount: round2(lease.rent_amount || 0),
    }, todayMonth),
    payments,
    totals: { paid: totalPaid, count: validPayments.length, voided_count: payments.length - validPayments.length },
  };
}

async function recordPayment({ leaseId, amount, paidOn, method, reference, notes, recordedBy, todayMonth }) {
  const conn = await pool.getConnection();
  let paymentId;
  let receiptNo;
  let ledger;
  try {
    await conn.beginTransaction();
    const [[current]] = await conn.query(
      'SELECT l.*, u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ? FOR UPDATE',
      [leaseId]
    );
    if (!current) {
      const error = new Error('Lease not found.');
      error.status = 404;
      throw error;
    }
    const history = await loadRentHistory([current.id], conn);
    current.rent_history = history.get(Number(current.id)) || [];

    const paidAmount = round2(amount);
    const beforePaidUpTo = validMonth(current.paid_up_to) ? current.paid_up_to : todayMonth;
    const beforeExtraDebt = round2(current.extra_debt || 0);
    const beforeLedgerBalance = round2(current.ledger_balance || 0);
    let position;
    if (current.status && current.status !== 'active') {
      const balance = round2((Number(current.ledger_balance) || 0) - paidAmount);
      const paidUpTo = validMonth(current.paid_up_to) ? current.paid_up_to : todayMonth;
      position = {
        paid_up_to: paidUpTo,
        extra_debt: round2(current.extra_debt || 0),
        ledger_balance: balance,
        balance,
      };
    } else {
      position = applyPayment(current, paidAmount, todayMonth);
    }

    await conn.query(
      'UPDATE leases SET ledger_balance = ?, extra_debt = ?, paid_up_to = ?, balance_as_of = ? WHERE id = ?',
      [position.ledger_balance, position.extra_debt, position.paid_up_to, todayMonth, leaseId]
    );
    const [result] = await conn.query(
      `INSERT INTO rent_payments
         (lease_id, property_id, unit_id, tenant_id, report_id, amount, paid_on, method, reference, notes, recorded_by,
          paid_up_to_before, extra_debt_before, ledger_balance_before)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [leaseId, current.property_id, current.unit_id, current.tenant_id, paidAmount, paidOn, method,
        reference || null, notes || null, recordedBy || null, beforePaidUpTo, beforeExtraDebt, beforeLedgerBalance]
    );
    paymentId = result.insertId;
    const [[prefixRow]] = await conn.query('SELECT receipt_prefix FROM settings WHERE id = 1');
    const prefix = String(prefixRow?.receipt_prefix || 'RCP').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'RCP';
    receiptNo = docNumber(prefix, paidOn, paymentId);
    await conn.query('UPDATE rent_payments SET receipt_no = ? WHERE id = ?', [receiptNo, paymentId]);
    await conn.commit();
    ledger = { balance: position.balance, paid_up_to: position.paid_up_to };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
  return { paymentId, receiptNo, ...ledger };
}

async function getDashboardLedger(today) {
  const todayMonth = monthOf(today);

  const [
    [activeLeases], [[unitRow]], [[propertyRow]],
  ] = await Promise.all([
    pool.query(
      `SELECT l.id, l.ledger_balance, l.extra_debt, l.paid_up_to, l.rent_amount, l.start_date,
              t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name, pr.id AS property_id
         FROM leases l
         JOIN tenants t ON t.id = l.tenant_id
         JOIN units u ON u.id = l.unit_id
         JOIN properties pr ON pr.id = u.property_id
        WHERE l.status = 'active'
        ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label`
    ),
    pool.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status = 'occupied' THEN 1 ELSE 0 END), 0) AS occupied,
              COALESCE(SUM(CASE WHEN status = 'vacant' THEN 1 ELSE 0 END), 0) AS vacant,
              COALESCE(SUM(CASE WHEN status = 'not_billed' THEN 1 ELSE 0 END), 0) AS not_billed
         FROM units`
    ),
    pool.query('SELECT COUNT(*) AS total FROM properties'),
  ]);

  const dashboardHistory = await loadRentHistory(activeLeases.map((lease) => lease.id));
  const positionedLeases = activeLeases.map((lease) => applyDebtPosition({
    ...lease,
    ledger_balance: round2(lease.ledger_balance || 0),
    rent_history: dashboardHistory.get(Number(lease.id)) || [],
  }, todayMonth));
  const outstanding = round2(positionedLeases.reduce((sum, lease) => sum + Math.max(0, Number(lease.ledger_balance) || 0), 0));
  const credit = round2(positionedLeases.reduce((sum, lease) => sum + Math.min(0, Number(lease.ledger_balance) || 0), 0));
  const inArrears = positionedLeases
    .filter((lease) => Number(lease.ledger_balance) > 0)
    .sort((a, b) => Number(b.ledger_balance) - Number(a.ledger_balance))
    .map((lease) => ({
      ...lease,
      ledger_balance: round2(lease.ledger_balance),
      paid_up_to: lease.paid_up_to || monthOf(lease.start_date),
    }));

  const deptByPropertyMap = new Map();
  positionedLeases.forEach((lease) => {
    const owed = Math.max(0, Number(lease.ledger_balance) || 0);
    if (owed <= 0) return;
    const key = lease.property_id;
    const entry = deptByPropertyMap.get(key) || { property_id: key, property_name: lease.property_name, outstanding: 0, tenants: 0 };
    entry.outstanding = round2(entry.outstanding + owed);
    entry.tenants += 1;
    deptByPropertyMap.set(key, entry);
  });
  const deptByProperty = Array.from(deptByPropertyMap.values()).sort((a, b) => b.outstanding - a.outstanding);

  const month = monthBounds(todayMonth);
  const prevMonth = addMonths(todayMonth, -1);
  const prevBounds = monthBounds(prevMonth);
  const year = Number(String(todayMonth).slice(0, 4));
  const months = [];
  for (let m = 1; m <= 12; m += 1) months.push(`${year}-${String(m).padStart(2, '0')}`);
  const [
    [[collectedRow]], [[prevRow]], [collectedRows], [recentPayments], [properties],
  ] = await Promise.all([
    pool.query(
      'SELECT COALESCE(SUM(amount), 0) AS total FROM rent_payments WHERE voided_at IS NULL AND paid_on BETWEEN ? AND ?',
      [month.start, month.end]
    ),
    pool.query(
      'SELECT COALESCE(SUM(amount), 0) AS total FROM rent_payments WHERE voided_at IS NULL AND paid_on BETWEEN ? AND ?',
      [prevBounds.start, prevBounds.end]
    ),
    pool.query(
      `SELECT DATE_FORMAT(paid_on, '%Y-%m') AS month, COALESCE(SUM(amount), 0) AS total
         FROM rent_payments WHERE voided_at IS NULL AND paid_on >= ? GROUP BY DATE_FORMAT(paid_on, '%Y-%m')`,
      [monthBounds(months[0]).start]
    ),
    pool.query(
      `SELECT rp.id, rp.amount, rp.paid_on, rp.method, rp.lease_id, t.id AS tenant_id, t.full_name AS tenant_name,
              u.label AS unit_label, pr.name AS property_name
         FROM rent_payments rp
         JOIN tenants t ON t.id = rp.tenant_id
         JOIN units u ON u.id = rp.unit_id
         JOIN properties pr ON pr.id = rp.property_id
        WHERE rp.voided_at IS NULL
        ORDER BY rp.paid_on DESC, rp.id DESC LIMIT 8`
    ),
    pool.query(
      `SELECT pr.id, pr.name,
              COUNT(u.id) AS total_units,
              COALESCE(SUM(CASE WHEN u.status = 'occupied' THEN 1 ELSE 0 END), 0) AS occupied_units,
              COALESCE(SUM(CASE WHEN u.status = 'not_billed' THEN 1 ELSE 0 END), 0) AS not_billed_units
         FROM properties pr LEFT JOIN units u ON u.property_id = pr.id
        GROUP BY pr.id, pr.name ORDER BY pr.name`
    ),
  ]);
  const collectedByMonth = new Map(collectedRows.map((row) => [row.month, Number(row.total) || 0]));
  const series = months.map((item) => ({ month: item, collected: collectedByMonth.get(item) || 0, expenses: 0 }));

  const totalUnits = Number(unitRow.total) || 0;
  const notBilledUnits = Number(unitRow.not_billed) || 0;
  const billableUnits = Math.max(0, totalUnits - notBilledUnits);
  const occupiedUnits = Number(unitRow.occupied) || 0;
  const collected = round2(collectedRow.total);
  const prevCollected = round2(prevRow.total);
  const trendPct = prevCollected > 0 ? Math.round(((collected - prevCollected) / prevCollected) * 100) : (collected > 0 ? 100 : 0);

  return {
    hasData: activeLeases.length > 0 || Number(propertyRow.total) > 0,
    collectedThisMonth: collected,
    prevMonthCollected: prevCollected,
    trendPct,
    outstanding,
    credit: Math.abs(credit),
    inArrearsCount: inArrears.length,
    activeLeases: activeLeases.length,
    totalUnits,
    occupiedUnits,
    vacantUnits: Number(unitRow.vacant) || 0,
    notBilledUnits,
    billableUnits,
    occupancyPct: billableUnits > 0 ? Math.round((occupiedUnits / billableUnits) * 100) : 0,
    propertyCount: Number(propertyRow.total) || 0,
    properties,
    inArrears,
    deptByProperty,
    series,
    recentPayments,
    paidAheadCount: positionedLeases.filter((lease) => lease.paid_up_to && lease.paid_up_to > todayMonth).length,
  };
}

async function listRentReports() {
  const [reports] = await pool.query(
    `SELECT r.*,
            (SELECT COUNT(*) FROM rent_payments rp WHERE rp.report_id = r.id AND rp.voided_at IS NULL) AS payment_count,
            (SELECT COALESCE(SUM(rp.amount), 0) FROM rent_payments rp WHERE rp.report_id = r.id AND rp.voided_at IS NULL) AS linked_total
       FROM rent_reports r
      ORDER BY r.period_start DESC, r.id DESC`
  );
  return reports.map((report) => ({
    ...report,
    rent_total: Number(report.rent_total) || 0,
    adjustment: Number(report.adjustment) || 0,
    commission: Number(report.commission) || 0,
    linked_total: Number(report.linked_total) || 0,
    payment_count: Number(report.payment_count) || 0,
  }));
}

async function getRentReport(id, todayMonth = monthOf(todayInTz())) {
  const [[report]] = await pool.query('SELECT * FROM rent_reports WHERE id = ?', [id]);
  if (!report) return null;
  const [payments] = await pool.query(
    `SELECT rp.*, t.full_name AS tenant_name, t.id AS tenant_id, t.phone AS tenant_phone,
            u.label AS unit_label, pr.name AS property_name, pr.id AS property_id,
            l.status AS lease_status, l.rent_amount, l.paid_up_to, l.ledger_balance, l.extra_debt
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
       LEFT JOIN leases l ON l.id = rp.lease_id
      WHERE rp.report_id = ? AND rp.voided_at IS NULL
      ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label, t.full_name, rp.paid_on, rp.id`,
    [id]
  );
  const [activeLeases] = await pool.query(
    `SELECT l.id, l.tenant_id, l.rent_amount, l.paid_up_to, l.ledger_balance, l.extra_debt,
            t.full_name AS tenant_name, t.phone AS tenant_phone,
            u.label AS unit_label, pr.id AS property_id, pr.name AS property_name
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN properties pr ON pr.id = u.property_id
      WHERE l.status = 'active'
      ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label, t.full_name`
  );
  const reportHistory = await loadRentHistory([
    ...payments.map((payment) => payment.lease_id),
    ...activeLeases.map((row) => row.id),
  ]);
  // Group by property, then by lease, so the report reads like the rent ledger.
  const groups = [];
  const groupFor = (propertyId, propertyName) => {
    let group = groups.find((item) => item.id === propertyId);
    if (!group) {
      group = { id: propertyId, name: propertyName, leases: [], total: 0 };
      groups.push(group);
    }
    return group;
  };
  for (const payment of payments) {
    const group = groupFor(payment.property_id, payment.property_name);
    const leaseKey = payment.lease_id || `tenant-${payment.tenant_id}-${payment.unit_label}`;
    let lease = group.leases.find((item) => item.key === leaseKey);
    if (!lease) {
      const positioned = payment.lease_status
        ? applyDebtPosition({
          status: payment.lease_status,
          rent_amount: Number(payment.rent_amount) || 0,
          paid_up_to: payment.paid_up_to,
          ledger_balance: round2(payment.ledger_balance || 0),
          extra_debt: round2(payment.extra_debt || 0),
          rent_history: reportHistory.get(Number(payment.lease_id)) || [],
        }, todayMonth)
        : null;
      lease = {
        key: leaseKey,
        lease_id: payment.lease_id || null,
        tenant_id: payment.tenant_id,
        name: payment.tenant_name,
        phone: payment.tenant_phone || '',
        unit_label: payment.unit_label,
        active: payment.lease_status === 'active',
        has_lease: Boolean(payment.lease_status),
        paid_up_to: positioned ? positioned.paid_up_to : null,
        balance: positioned ? round2(positioned.ledger_balance) : null,
        payments: [],
        total: 0,
      };
      group.leases.push(lease);
    }
    const row = { ...payment, amount: Number(payment.amount) || 0 };
    lease.payments.push(row);
    lease.total = round2(lease.total + row.amount);
    group.total = round2(group.total + row.amount);
  }
  // Add active leases that paid nothing in this report, so every active tenant is shown.
  for (const row of activeLeases) {
    const group = groupFor(row.property_id, row.property_name);
    if (group.leases.some((item) => item.key === row.id)) continue;
    const positioned = applyDebtPosition({
      status: 'active',
      rent_amount: Number(row.rent_amount) || 0,
      paid_up_to: row.paid_up_to,
      ledger_balance: round2(row.ledger_balance || 0),
      extra_debt: round2(row.extra_debt || 0),
      rent_history: reportHistory.get(Number(row.id)) || [],
    }, todayMonth);
    group.leases.push({
      key: row.id,
      lease_id: row.id,
      tenant_id: row.tenant_id,
      name: row.tenant_name,
      phone: row.tenant_phone || '',
      unit_label: row.unit_label,
      active: true,
      has_lease: true,
      paid_up_to: positioned.paid_up_to,
      balance: round2(positioned.ledger_balance),
      payments: [],
      total: 0,
    });
  }
  const unitNumber = (label) => {
    const value = parseInt(label, 10);
    return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
  };
  groups.sort((a, b) => a.name.localeCompare(b.name));
  for (const group of groups) {
    group.leases.sort((a, b) => unitNumber(a.unit_label) - unitNumber(b.unit_label)
      || String(a.unit_label).localeCompare(String(b.unit_label), undefined, { numeric: true })
      || a.name.localeCompare(b.name));
  }
  return {
    report: {
      ...report,
      rent_total: Number(report.rent_total) || 0,
      rate_percent: Number(report.rate_percent) || 5,
      adjustment: Number(report.adjustment) || 0,
      commission: Number(report.commission) || 0,
    },
    groups,
    linkedTotal: round2(payments.reduce((sum, item) => sum + Number(item.amount || 0), 0)),
    paymentCount: payments.length,
  };
}

async function createRentReport({ title, periodStart, periodEnd, adjustment = 0, adjustmentNote = '', sourceFile = null, notes = null }) {
  if (!isValidDate(periodStart) || !isValidDate(periodEnd) || periodEnd < periodStart) {
    const error = new Error('Enter a valid start date and end date.');
    error.status = 422;
    throw error;
  }
  const conn = await pool.getConnection();
  let reportId;
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT id, amount FROM rent_payments WHERE report_id IS NULL AND voided_at IS NULL AND paid_on BETWEEN ? AND ? FOR UPDATE',
      [periodStart, periodEnd]
    );
    if (!rows.length) {
      const error = new Error('No unlinked payments are in that date range.');
      error.status = 422;
      throw error;
    }
    const rentTotal = round2(rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0));
    const rate = 5;
    const commission = round2(rentTotal * (rate / 100) + (Number(adjustment) || 0));
    const start = new Date(`${periodStart}T00:00:00Z`);
    const end = new Date(`${periodEnd}T00:00:00Z`);
    const monthYear = (date) => date.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const periodLabel = monthYear(start) === monthYear(end) ? monthYear(start) : `${monthYear(start)} – ${monthYear(end)}`;
    const reportTitle = title || `Paid Rent Report ${periodLabel}`;
    const [result] = await conn.query(
      `INSERT INTO rent_reports
         (title, period_label, period_start, period_end, rent_total, rate_percent, adjustment, adjustment_note, commission, source_file, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [reportTitle, periodLabel, periodStart, periodEnd, rentTotal, rate, Number(adjustment) || 0,
        adjustmentNote || null, commission, sourceFile, notes]
    );
    reportId = result.insertId;
    await conn.query('UPDATE rent_payments SET report_id = ? WHERE report_id IS NULL AND voided_at IS NULL AND paid_on BETWEEN ? AND ?', [reportId, periodStart, periodEnd]);
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
  return reportId;
}

async function voidRentPayment({ paymentId, reason, voidedBy, voidedAt, todayMonth }) {
  const conn = await pool.getConnection();
  let payment;
  let position;
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query('SELECT * FROM rent_payments WHERE id = ? FOR UPDATE', [paymentId]);
    if (!row) {
      const error = new Error('Payment not found.');
      error.status = 404;
      throw error;
    }
    payment = row;
    if (row.voided_at) {
      const error = new Error('This payment was already voided.');
      error.status = 422;
      throw error;
    }
    const [[lease]] = await conn.query(
      'SELECT l.*, u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ? FOR UPDATE',
      [row.lease_id]
    );
    if (!lease) {
      const error = new Error('Lease not found.');
      error.status = 404;
      throw error;
    }
    const history = await loadRentHistory([lease.id], conn);
    lease.rent_history = history.get(Number(lease.id)) || [];
    const hasSnapshot = row.paid_up_to_before !== null && row.paid_up_to_before !== undefined;
    if (hasSnapshot) {
      const rent = round2(lease.rent_amount || 0);
      let state = {
        paid_up_to: row.paid_up_to_before,
        extra_debt: round2(row.extra_debt_before || 0),
        ledger_balance: round2(row.ledger_balance_before || 0),
      };
      const [laterPayments] = await conn.query(
        'SELECT id, amount FROM rent_payments WHERE lease_id = ? AND id > ? AND voided_at IS NULL ORDER BY id',
        [lease.id, row.id]
      );
      for (const later of laterPayments) {
        await conn.query(
          'UPDATE rent_payments SET paid_up_to_before = ?, extra_debt_before = ?, ledger_balance_before = ? WHERE id = ?',
          [state.paid_up_to, state.extra_debt, state.ledger_balance, later.id]
        );
        const laterAmount = round2(later.amount);
        if (lease.status === 'active') {
          const applied = applyPayment({
            status: 'active',
            rent_amount: rent,
            paid_up_to: state.paid_up_to,
            extra_debt: state.extra_debt,
            rent_history: lease.rent_history,
          }, laterAmount, todayMonth);
          state = { paid_up_to: applied.paid_up_to, extra_debt: applied.extra_debt, ledger_balance: applied.ledger_balance };
        } else {
          state = { ...state, ledger_balance: round2(state.ledger_balance - laterAmount) };
        }
      }
      if (lease.status === 'active') {
        const positioned = applyDebtPosition({
          status: 'active',
          rent_amount: rent,
          paid_up_to: state.paid_up_to,
          extra_debt: state.extra_debt,
          rent_history: lease.rent_history,
        }, todayMonth);
        position = {
          paid_up_to: positioned.paid_up_to,
          extra_debt: positioned.extra_debt,
          ledger_balance: positioned.ledger_balance,
          balance: positioned.ledger_balance,
        };
      } else {
        position = {
          paid_up_to: state.paid_up_to,
          extra_debt: state.extra_debt,
          ledger_balance: state.ledger_balance,
          balance: state.ledger_balance,
        };
      }
    } else {
      position = reversePayment(lease, row.amount, todayMonth);
    }
    await conn.query(
      'UPDATE leases SET ledger_balance = ?, extra_debt = ?, paid_up_to = ?, balance_as_of = ? WHERE id = ?',
      [position.ledger_balance, position.extra_debt, position.paid_up_to, todayMonth, lease.id]
    );
    await conn.query(
      'UPDATE rent_payments SET voided_at = ?, void_reason = ?, voided_by = ? WHERE id = ?',
      [voidedAt, reason, voidedBy, paymentId]
    );
    if (payment.report_id) await syncRentReportTotals(conn, payment.report_id);
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
  return { payment, leaseId: payment.lease_id, balance: position.balance, paid_up_to: position.paid_up_to };
}

async function getRentPaymentReceipt(paymentId, todayMonth) {
  const [[payment]] = await pool.query(
    `SELECT rp.*, DATE_FORMAT(rp.voided_at, '%Y-%m-%d') AS voided_date,
            t.full_name AS tenant_name, t.phone AS tenant_phone, t.email AS tenant_email,
            u.label AS unit_label, pr.name AS property_name, pr.address AS property_address, pr.city AS property_city,
            ru.name AS recorded_by_name, vu.name AS voided_by_name,
            l.status AS lease_status, l.rent_amount, l.paid_up_to, l.ledger_balance, l.extra_debt,
            l.start_date AS lease_start, l.end_date AS lease_end,
            rr.title AS report_title, rr.period_label AS report_period
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
       JOIN leases l ON l.id = rp.lease_id
       LEFT JOIN users ru ON ru.id = rp.recorded_by
       LEFT JOIN users vu ON vu.id = rp.voided_by
       LEFT JOIN rent_reports rr ON rr.id = rp.report_id
      WHERE rp.id = ?`,
    [paymentId]
  );
  if (!payment) return null;
  const history = await loadRentHistory([payment.lease_id]);
  const lease = applyDebtPosition({
    ...payment,
    status: payment.lease_status,
    rent_amount: round2(payment.rent_amount || 0),
    ledger_balance: round2(payment.ledger_balance || 0),
    extra_debt: round2(payment.extra_debt || 0),
    rent_history: history.get(Number(payment.lease_id)) || [],
  }, todayMonth);
  return { payment, lease, todayMonth };
}

async function syncRentReportTotals(conn, reportId) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM rent_payments WHERE report_id = ? AND voided_at IS NULL`,
    [reportId]
  );
  const [[report]] = await conn.query('SELECT rate_percent, adjustment FROM rent_reports WHERE id = ?', [reportId]);
  if (!report) {
    const error = new Error('Report not found.');
    error.status = 404;
    throw error;
  }
  const rentTotal = round2(row.total);
  const rate = Number(report.rate_percent) || 5;
  const adjustment = Number(report.adjustment) || 0;
  const commission = round2(rentTotal * (rate / 100) + adjustment);
  await conn.query('UPDATE rent_reports SET rent_total = ?, commission = ? WHERE id = ?', [rentTotal, commission, reportId]);
  return { rentTotal, commission };
}

async function updateRentReport({ id, title, periodStart, periodEnd, adjustment = 0, adjustmentNote = '', sourceFile = null, notes = null }) {
  if (!isValidDate(periodStart) || !isValidDate(periodEnd) || periodEnd < periodStart) {
    const error = new Error('Enter a valid start date and end date.');
    error.status = 422;
    throw error;
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[report]] = await conn.query('SELECT * FROM rent_reports WHERE id = ? FOR UPDATE', [id]);
    if (!report) {
      const error = new Error('Report not found.');
      error.status = 404;
      throw error;
    }
    const start = new Date(`${periodStart}T00:00:00Z`);
    const end = new Date(`${periodEnd}T00:00:00Z`);
    const monthYear = (date) => date.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const periodLabel = monthYear(start) === monthYear(end) ? monthYear(start) : `${monthYear(start)} – ${monthYear(end)}`;
    const reportTitle = title || report.title;
    await conn.query(
      `UPDATE rent_reports
          SET title = ?, period_label = ?, period_start = ?, period_end = ?, adjustment = ?, adjustment_note = ?,
              source_file = ?, notes = ?
        WHERE id = ?`,
      [reportTitle, periodLabel, periodStart, periodEnd, Number(adjustment) || 0, adjustmentNote || null,
        sourceFile || null, notes || null, id]
    );
    await syncRentReportTotals(conn, id);
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
  return id;
}

async function linkRentPayment(reportId, paymentId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[report]] = await conn.query('SELECT id FROM rent_reports WHERE id = ? FOR UPDATE', [reportId]);
    if (!report) {
      const error = new Error('Report not found.');
      error.status = 404;
      throw error;
    }
    const [[payment]] = await conn.query('SELECT id, voided_at FROM rent_payments WHERE id = ? FOR UPDATE', [paymentId]);
    if (!payment) {
      const error = new Error('Payment not found.');
      error.status = 404;
      throw error;
    }
    if (payment.voided_at) {
      const error = new Error('A voided payment cannot be linked to a report.');
      error.status = 422;
      throw error;
    }
    await conn.query('UPDATE rent_payments SET report_id = ? WHERE id = ?', [reportId, paymentId]);
    await syncRentReportTotals(conn, reportId);
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

async function unlinkRentPayment(reportId, paymentId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[report]] = await conn.query('SELECT id FROM rent_reports WHERE id = ? FOR UPDATE', [reportId]);
    if (!report) {
      const error = new Error('Report not found.');
      error.status = 404;
      throw error;
    }
    const [[payment]] = await conn.query('SELECT id, report_id FROM rent_payments WHERE id = ? FOR UPDATE', [paymentId]);
    if (!payment) {
      const error = new Error('Payment not found.');
      error.status = 404;
      throw error;
    }
    if (Number(payment.report_id) !== Number(reportId)) {
      const error = new Error('That payment is not linked to this report.');
      error.status = 422;
      throw error;
    }
    await conn.query('UPDATE rent_payments SET report_id = NULL WHERE id = ?', [paymentId]);
    await syncRentReportTotals(conn, reportId);
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = {
  round2, validMonth, monthGap, monthsBehindFrom, applyDebtPosition, applyPayment, positionFromDept, reversePayment,
  listLedger, getLeaseLedger, recordPayment, getDashboardLedger, listRentReports, getRentReport, createRentReport,
  voidRentPayment, getRentPaymentReceipt, updateRentReport, linkRentPayment, unlinkRentPayment, syncRentReportTotals,
};
