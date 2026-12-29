'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const { applyDebtPosition, listLedger, getLeaseLedger } = require('../services/ledger');
const { rateForMonth, loadRentHistory } = require('../services/rent-history');
const {
  clean, nullable, parseId, parsePage, paginate, httpError, isEmail, normEmail, cents,
  formatDate, monthLabel, METHOD_LABELS, monthOf, UNIT_TYPES, addMonths,
} = require('../utils');

const ROOM_TYPE_OPTIONS = [
  'Single self-contained', 'Double self-contained', 'Family room', 'Room', 'Apartment', 'House', 'Studio',
  ...UNIT_TYPES.filter((type) => !['Apartment', 'House', 'Studio', 'Room'].includes(type)),
];

// Final dept of a past tenant = what is left on their ended leases (archive record).
async function endedBalancesFor(tenantIds) {
  const totals = new Map(tenantIds.map((id) => [Number(id), 0]));
  if (!tenantIds.length) return totals;
  const [rows] = await pool.query(
    `SELECT tenant_id, ledger_balance FROM leases WHERE tenant_id IN (?) AND status <> 'active'`,
    [tenantIds]
  );
  for (const lease of rows) {
    const id = Number(lease.tenant_id);
    totals.set(id, (totals.get(id) || 0) + (Number(lease.ledger_balance) || 0));
  }
  for (const [id, value] of totals) totals.set(id, Math.round((value + Number.EPSILON) * 100) / 100);
  return totals;
}

const router = express.Router();

function formValues(body = {}) {
  return {
    full_name: clean(body.full_name, 160),
    phone: clean(body.phone, 40),
    email: clean(body.email, 160),
    national_id: clean(body.national_id, 60),
    emergency_name: clean(body.emergency_name, 160),
    emergency_phone: clean(body.emergency_phone, 40),
    notes: clean(body.notes, 2000),
    room_type: clean(body.room_type, 60),
  };
}

function validate(values) {
  const errors = [];
  if (values.full_name.length < 2) errors.push({ field: 'full_name', message: 'Enter the tenant’s full name.' });
  if (values.email && !isEmail(values.email)) errors.push({ field: 'email', message: 'Enter a valid email address, or leave it empty.' });
  return errors;
}

// The Tenants page now holds the rent ledger. It shows each property with
// its tenants, rent, paid up to and amount owed, plus tenants with no lease yet.
router.get('/tenants', requireAuth, async (req, res) => {
  if (req.query.status === 'left') return res.redirect('/tenants/past');
  const q = clean(req.query.q, 80);
  const status = ['active', 'none'].includes(req.query.status) ? req.query.status : '';
  const propertyId = parseId(req.query.property_id);
  const filter = ['behind', 'ahead'].includes(req.query.filter) ? req.query.filter : '';
  const todayMonth = monthOf(res.locals.today);
  const needle = q.toLowerCase();

  const hasActiveLease = "EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id AND l.status = 'active')";
  const hasAnyLease = 'EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id)';
  const hasLeft = `NOT ${hasActiveLease} AND ${hasAnyLease}`;
  const searchParams = needle ? [`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`] : [];

  const [groupsAll, [properties], [noLeaseRows], [[summaryRow]], [[collectedRow]]] = await Promise.all([
    listLedger(todayMonth, null, 'active'),
    pool.query('SELECT id, name FROM properties ORDER BY name'),
    pool.query(
      `SELECT t.* FROM tenants t
        WHERE NOT ${hasAnyLease}
          ${needle ? 'AND (t.full_name LIKE ? OR t.phone LIKE ? OR t.email LIKE ? OR t.national_id LIKE ?)' : ''}
        ORDER BY t.full_name ASC`,
      searchParams
    ),
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN ${hasActiveLease} THEN 1 ELSE 0 END), 0) AS active,
              COALESCE(SUM(CASE WHEN ${hasLeft} THEN 1 ELSE 0 END), 0) AS left_tenants,
              COALESCE(SUM(CASE WHEN NOT ${hasAnyLease} THEN 1 ELSE 0 END), 0) AS no_lease
         FROM tenants t`
    ),
    pool.query(
      `SELECT COALESCE(SUM(rp.amount), 0) AS total FROM rent_payments rp
        WHERE rp.voided_at IS NULL AND rp.tenant_id IN (SELECT tenant_id FROM leases WHERE status = 'active')`
    ),
  ]);

  const toNum = (value) => Number(value) || 0;
  const tenantBalances = new Map();
  const tenantProps = new Map();
  for (const group of groupsAll) {
    for (const lease of group.leases) {
      const tid = Number(lease.tenant_id);
      tenantBalances.set(tid, (tenantBalances.get(tid) || 0) + (Number(lease.ledger_balance) || 0));
      if (!tenantProps.has(tid)) tenantProps.set(tid, new Set());
      tenantProps.get(tid).add(group.name);
    }
  }
  let behindTenants = 0;
  let behindAmount = 0;
  const propertyCounts = new Map();
  for (const [tid, balance] of tenantBalances) {
    if (balance > 0) {
      behindTenants += 1;
      behindAmount += balance;
      for (const name of tenantProps.get(tid) || []) {
        propertyCounts.set(name, (propertyCounts.get(name) || 0) + 1);
      }
    }
  }
  const behindByProperty = Array.from(propertyCounts, ([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const totals = groupsAll.reduce((acc, group) => ({
    rent: acc.rent + group.total_rent,
    balance: acc.balance + group.total_balance,
    leases: acc.leases + group.leases.length,
    arrears: acc.arrears + group.in_arrears,
  }), { rent: 0, balance: 0, leases: 0, arrears: 0 });
  totals.cleared = totals.leases - totals.arrears;

  const matchesSearch = (lease) => !needle || [lease.tenant_name, lease.tenant_phone, lease.tenant_email]
    .some((value) => String(value || '').toLowerCase().includes(needle));

  // Split each property into two clear groups: behind on rent and paid up.
  const splitGroups = groupsAll
    .filter((group) => !propertyId || Number(group.id) === Number(propertyId))
    .map((group) => {
      const leases = group.leases.filter(matchesSearch);
      if (leases.length === 0) return null;
      const behind = leases
        .filter((lease) => lease.ledger_balance > 0)
        .sort((a, b) => b.ledger_balance - a.ledger_balance);
      const cleared = leases.filter((lease) => lease.ledger_balance <= 0);
      const visibleBehind = filter === 'ahead' ? [] : behind;
      const visibleCleared = filter === 'behind'
        ? []
        : (filter === 'ahead' ? cleared.filter((lease) => lease.paid_up_to > todayMonth) : cleared);
      return {
        ...group,
        leases,
        behind: visibleBehind,
        cleared: visibleCleared,
        behind_total: behind.reduce((sum, lease) => sum + lease.ledger_balance, 0),
        behind_pct: leases.length ? Math.round((behind.length / leases.length) * 100) : 0,
      };
    })
    .filter((group) => group && (!filter || group.behind.length > 0 || group.cleared.length > 0));

  res.render('pages/tenants/index', {
    pageTitle: 'Tenants', activeNav: 'tenants',
    groups: status === 'none' ? [] : splitGroups,
    noLeaseTenants: status === 'active' ? [] : noLeaseRows,
    totals,
    counts: {
      total: toNum(summaryRow.active) + toNum(summaryRow.no_lease),
      active: toNum(summaryRow.active),
      left: toNum(summaryRow.left_tenants),
      none: toNum(summaryRow.no_lease),
      activeCollected: toNum(collectedRow.total), behindTenants, behindAmount, behindByProperty,
    },
    properties, q, filterStatus: status, filterProperty: propertyId, filter, todayMonth,
  });
});

router.get('/tenants/past', requireAuth, async (req, res) => {
  const q = clean(req.query.q, 80);
  const page = parsePage(req.query.page);
  const perPage = 12;
  const hasActiveLease = "EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id AND l.status = 'active')";
  const hasAnyLease = 'EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id)';
  const clauses = [`NOT ${hasActiveLease}`, hasAnyLease];
  const params = [];
  if (q) {
    clauses.push('(t.full_name LIKE ? OR t.phone LIKE ? OR t.email LIKE ? OR t.national_id LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = `WHERE ${clauses.join(' AND ')}`;
  const [[countRow]] = await pool.query(`SELECT COUNT(*) AS n FROM tenants t ${where}`, params);
  const pager = paginate(Number(countRow.n), page, perPage);
  const [summaryRows, [tenants]] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN NOT ${hasActiveLease} AND ${hasAnyLease} THEN 1 ELSE 0 END), 0) AS left_tenants
         FROM tenants t`
    ).then(([rows]) => rows[0]),
    pool.query(
      `SELECT t.*,
              (SELECT CONCAT(u.label, ' · ', pr.name)
                 FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties pr ON pr.id = u.property_id
                WHERE l.tenant_id = t.id AND l.status <> 'active'
                ORDER BY COALESCE(l.end_date, l.start_date) DESC, l.id DESC LIMIT 1) AS last_unit,
              (SELECT COALESCE(l.end_date, l.start_date)
                 FROM leases l WHERE l.tenant_id = t.id AND l.status <> 'active'
                ORDER BY COALESCE(l.end_date, l.start_date) DESC, l.id DESC LIMIT 1) AS last_end_date,
              (SELECT COALESCE(SUM(rp.amount), 0) FROM rent_payments rp WHERE rp.tenant_id = t.id AND rp.voided_at IS NULL) AS total_paid,
              (SELECT COUNT(*) FROM rent_payments rp WHERE rp.tenant_id = t.id AND rp.voided_at IS NULL) AS payment_count
         FROM tenants t ${where}
        ORDER BY last_end_date DESC, t.full_name ASC LIMIT ? OFFSET ?`,
      [...params, perPage, pager.offset]
    ),
  ]);
  // Rent collected from past tenants only (voided payments do not count).
  const [collectedRows] = await pool.query(
    `SELECT COALESCE(SUM(rp.amount), 0) AS total FROM rent_payments rp
      WHERE rp.voided_at IS NULL
        AND rp.tenant_id IN (SELECT t.id FROM tenants t WHERE NOT ${hasActiveLease} AND ${hasAnyLease})`
  );
  const balances = await endedBalancesFor(tenants.map((t) => t.id));
  const toNum = (value) => Number(value) || 0;
  res.render('pages/tenants/past', {
    pageTitle: 'Past tenants', activeNav: 'tenants-past',
    tenants: tenants.map((t) => ({
      ...t,
      total_paid: toNum(t.total_paid),
      payment_count: toNum(t.payment_count),
      balance: balances.get(Number(t.id)) || 0,
    })),
    totals: {
      past: toNum(summaryRows.left_tenants),
      collected: toNum(collectedRows[0].total),
    },
    q, pager,
  });
});

router.get('/tenants/new', requireAuth, (req, res) => {
  res.render('pages/tenants/form', {
    pageTitle: 'Add tenant', activeNav: 'tenants', mode: 'create',
    tenant: formValues(), errors: [], tenantId: null, room: null, roomTypes: roomTypeOptions(null),
  });
});

router.post('/tenants', requireAuth, async (req, res) => {
  const values = formValues(req.body);
  const errors = validate(values);
  if (errors.length) {
    return res.status(422).render('pages/tenants/form', {
      pageTitle: 'Add tenant', activeNav: 'tenants', mode: 'create', tenant: values, errors, tenantId: null,
      room: null, roomTypes: roomTypeOptions(null),
    });
  }
  const [result] = await pool.query(
    `INSERT INTO tenants (full_name, phone, email, national_id, emergency_name, emergency_phone, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [values.full_name, nullable(values.phone, 40), nullable(values.email) ? normEmail(values.email) : null,
      nullable(values.national_id, 60), nullable(values.emergency_name, 160), nullable(values.emergency_phone, 40),
      nullable(values.notes, 2000)]
  );
  await logAudit(req, 'tenant.created', 'tenant', result.insertId, `Added tenant "${values.full_name}".`);
  flash(req, 'success', `${values.full_name} was added. Start a lease to place them in a unit.`);
  return res.redirect(`/tenants/${result.insertId}`);
});

router.get('/tenants/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Tenant not found.');
  const [rows] = await pool.query('SELECT * FROM tenants WHERE id = ?', [id]);
  const tenant = rows[0];
  if (!tenant) throw httpError(404, 'Tenant not found.');

  const todayMonth = monthOf(res.locals.today);
  const [leases] = await pool.query(
    `SELECT l.*, u.label AS unit_label, u.unit_type, pr.name AS property_name, pr.id AS property_id
       FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties pr ON pr.id = u.property_id
      WHERE l.tenant_id = ? ORDER BY (l.status = 'active') DESC, l.start_date DESC, l.id DESC`,
    [id]
  );

  const leaseHistory = await loadRentHistory(leases.map((lease) => lease.id));
  for (const lease of leases) {
    lease.rent_history = leaseHistory.get(Number(lease.id)) || [];
    lease.balance = lease.status === 'active'
      ? Number(applyDebtPosition({ ...lease, ledger_balance: Number(lease.ledger_balance) || 0 }, todayMonth).ledger_balance) || 0
      : Number(lease.ledger_balance) || 0;
  }

  const activeLease = leases.find((lease) => lease.status === 'active');
  // One lease page per tenant: the active lease by default, or the one in ?lease=id.
  const requestedLeaseId = parseId(req.query.lease);
  const selectedLease = (requestedLeaseId && leases.find((lease) => Number(lease.id) === requestedLeaseId))
    || activeLease || leases[0] || null;
  const detail = selectedLease ? await getLeaseLedger(selectedLease.id, todayMonth) : null;

  res.render('pages/tenants/show', {
    pageTitle: tenant.full_name, activeNav: 'tenants', tenant, leases, detail,
    hasActiveLease: Boolean(activeLease), hasLeaseHistory: leases.length > 0,
    activeLeaseId: activeLease ? activeLease.id : null,
    showAllPayments: req.query.all === '1', todayMonth,
  });
});

router.get('/tenants/:id/statement', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Tenant not found.');
  const [rows] = await pool.query('SELECT * FROM tenants WHERE id = ?', [id]);
  const tenant = rows[0];
  if (!tenant) throw httpError(404, 'Tenant not found.');

  const todayMonth = monthOf(res.locals.today);
  const [leases, payments] = await Promise.all([
    pool.query(
      `SELECT l.id, l.status, l.rent_amount, l.start_date, l.end_date, l.paid_up_to, l.extra_debt, l.ledger_balance,
              u.label AS unit_label, pr.name AS property_name
         FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties pr ON pr.id = u.property_id
        WHERE l.tenant_id = ? ORDER BY l.start_date, l.id`,
      [id]
    ).then(([r]) => r),
    pool.query(
      `SELECT rp.*, u.label AS unit_label, pr.name AS property_name
         FROM rent_payments rp
         JOIN units u ON u.id = rp.unit_id
         JOIN properties pr ON pr.id = rp.property_id
        WHERE rp.tenant_id = ? AND rp.voided_at IS NULL
        ORDER BY rp.paid_on, rp.id`,
      [id]
    ).then(([r]) => r),
  ]);

  const leaseIds = leases.map((lease) => lease.id);
  const [historyRows] = leaseIds.length
    ? await pool.query(
      'SELECT lease_id, effective_month, rent_amount FROM lease_rent_history WHERE lease_id IN (?) ORDER BY lease_id, effective_month',
      [leaseIds]
    )
    : [[]];
  const historyByLease = new Map();
  for (const row of historyRows) {
    const leaseId = Number(row.lease_id);
    if (!historyByLease.has(leaseId)) historyByLease.set(leaseId, []);
    historyByLease.get(leaseId).push({
      effective_month: row.effective_month,
      rent_amount: Number(row.rent_amount) || 0,
    });
  }

  const leaseBalanceCents = (lease) => {
    const balance = lease.status === 'active'
      ? Number(applyDebtPosition({
        ...lease,
        ledger_balance: Number(lease.ledger_balance) || 0,
        rent_history: historyByLease.get(Number(lease.id)) || [],
      }, todayMonth).ledger_balance) || 0
      : Number(lease.ledger_balance) || 0;
    return cents(balance);
  };
  const ledgerBalanceCents = leases.reduce((sum, lease) => sum + leaseBalanceCents(lease), 0);

  const entries = [];
  for (const lease of leases) {
    const startMonth = monthOf(lease.start_date);
    const endLimit = lease.status === 'active' ? todayMonth : (lease.end_date ? monthOf(lease.end_date) : todayMonth);
    if (!startMonth) continue;
    // The ledger treats the lease start month as paid up to at the start,
    // so rent is charged from the month after the start month.
    const firstChargeMonth = addMonths(startMonth, 1);
    if (firstChargeMonth > endLimit) continue;
    let month = firstChargeMonth;
    let guard = 0;
    while (month <= endLimit && guard < 600) {
      // Each month is charged at the rent that applied in that month.
      const rentForMonth = rateForMonth(historyByLease.get(lease.id), lease.rent_amount, month);
      entries.push({
        date: `${month}-01`,
        order: 0,
        description: `Rent due · Room ${lease.unit_label} · ${monthLabel(month)}`,
        reference: `Room ${lease.unit_label}`,
        debit: rentForMonth,
        credit: null,
      });
      month = addMonths(month, 1);
      guard += 1;
    }
  }
  for (const payment of payments) {
    entries.push({
      date: payment.paid_on,
      order: 1,
      description: `Rent payment ${payment.receipt_no || '#' + payment.id} · ${METHOD_LABELS[payment.method] || payment.method} · Room ${payment.unit_label}`,
      reference: payment.reference || payment.receipt_no || String(payment.id),
      debit: null,
      credit: Number(payment.amount) || 0,
    });
  }
  const paidCents = payments.reduce((sum, payment) => sum + cents(payment.amount), 0);
  const chargedCents = entries.reduce((sum, entry) => sum + cents(entry.debit), 0);
  const adjustmentCents = ledgerBalanceCents - (chargedCents - paidCents);
  if (adjustmentCents !== 0) {
    const firstDate = entries.length
      ? entries.reduce((min, entry) => (entry.date < min ? entry.date : min), entries[0].date)
      : res.locals.today;
    entries.push({
      date: firstDate,
      order: -1,
      description: adjustmentCents > 0
        ? 'Balance brought forward (old unpaid rent from earlier records or rent changes)'
        : 'Credit brought forward (extra paid from earlier records or rent changes)',
      reference: '—',
      debit: adjustmentCents > 0 ? adjustmentCents / 100 : null,
      credit: adjustmentCents < 0 ? Math.abs(adjustmentCents) / 100 : null,
    });
  }
  entries.sort((a, b) => (a.date === b.date ? a.order - b.order : a.date < b.date ? -1 : 1));

  let running = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  const statement = entries.map((entry) => {
    running += cents(entry.debit) - cents(entry.credit);
    totalDebit += cents(entry.debit);
    totalCredit += cents(entry.credit);
    return { ...entry, balance: running / 100 };
  });

  res.render('print/statement', {
    layout: false,
    tenant, statement,
    totals: {
      debit: totalDebit / 100,
      credit: totalCredit / 100,
      balance: running / 100,
      charges: chargedCents / 100,
      paid: paidCents / 100,
      broughtForward: adjustmentCents / 100,
    },
    generatedOn: res.locals.today,
    monthLabel,
    formatDate,
  });
});

async function activeRoomFor(tenantId) {
  const [[room]] = await pool.query(
    `SELECT u.id, u.label, u.unit_type, pr.name AS property_name
       FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties pr ON pr.id = u.property_id
      WHERE l.tenant_id = ? AND l.status = 'active'
      ORDER BY l.start_date DESC, l.id DESC LIMIT 1`,
    [tenantId]
  );
  return room || null;
}

function roomTypeOptions(current) {
  const list = ROOM_TYPE_OPTIONS.slice();
  if (current && !list.includes(current)) list.unshift(current);
  return list;
}

router.get('/tenants/:id/edit', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Tenant not found.');
  const [rows] = await pool.query('SELECT * FROM tenants WHERE id = ?', [id]);
  if (!rows[0]) throw httpError(404, 'Tenant not found.');
  const room = await activeRoomFor(id);
  res.render('pages/tenants/form', {
    pageTitle: 'Edit tenant', activeNav: 'tenants', mode: 'edit',
    tenant: { ...formValues(rows[0]), room_type: room ? (room.unit_type || '') : '' }, errors: [], tenantId: id,
    room, roomTypes: roomTypeOptions(room ? room.unit_type : null),
  });
});

router.post('/tenants/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Tenant not found.');
  const [rows] = await pool.query('SELECT id FROM tenants WHERE id = ?', [id]);
  if (!rows[0]) throw httpError(404, 'Tenant not found.');
  const values = formValues(req.body);
  const room = await activeRoomFor(id);
  values.room_type = clean(req.body.room_type, 60);
  const errors = validate(values);
  if (errors.length) {
    return res.status(422).render('pages/tenants/form', {
      pageTitle: 'Edit tenant', activeNav: 'tenants', mode: 'edit', tenant: values, errors, tenantId: id,
      room, roomTypes: roomTypeOptions(room ? room.unit_type : null),
    });
  }
  await pool.query(
    `UPDATE tenants SET full_name = ?, phone = ?, email = ?, national_id = ?, emergency_name = ?, emergency_phone = ?, notes = ?
      WHERE id = ?`,
    [values.full_name, nullable(values.phone, 40), nullable(values.email) ? normEmail(values.email) : null,
      nullable(values.national_id, 60), nullable(values.emergency_name, 160), nullable(values.emergency_phone, 40),
      nullable(values.notes, 2000), id]
  );
  let roomTypeChanged = false;
  if (room && values.room_type && values.room_type !== (room.unit_type || '')) {
    await pool.query('UPDATE units SET unit_type = ? WHERE id = ?', [nullable(values.room_type, 60), room.id]);
    await logAudit(req, 'unit.updated', 'unit', room.id,
      `Set room type of ${room.label} (${room.property_name}) to "${values.room_type}" from the tenant form.`);
    roomTypeChanged = true;
  }
  await logAudit(req, 'tenant.updated', 'tenant', id, `Updated tenant "${values.full_name}".`);
  if (roomTypeChanged) flash(req, 'success', `Tenant details were saved. Room ${room.label} type is now ${values.room_type}.`);
  else flash(req, 'success', 'Tenant details were saved.');
  return res.redirect(`/tenants/${id}`);
});
router.post('/tenants/:id/delete', requirePermission('records.delete'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Tenant not found.');
  const [rows] = await pool.query('SELECT * FROM tenants WHERE id = ?', [id]);
  const tenant = rows[0];
  if (!tenant) throw httpError(404, 'Tenant not found.');
  const [[leaseRow]] = await pool.query('SELECT COUNT(*) AS n FROM leases WHERE tenant_id = ?', [id]);
  if (Number(leaseRow.n) > 0) {
    flash(req, 'error', 'This tenant has lease history. Keep the record for accurate statements and receipts.');
    return res.redirect(`/tenants/${id}`);
  }
  await pool.query('DELETE FROM tenants WHERE id = ?', [id]);
  await logAudit(req, 'tenant.deleted', 'tenant', id, `Deleted tenant "${tenant.full_name}" (no lease history).`);
  flash(req, 'success', `${tenant.full_name} was deleted.`);
  return res.redirect('/tenants');
});

module.exports = router;
