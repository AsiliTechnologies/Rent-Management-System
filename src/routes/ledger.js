'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const {
  listLedger, getLeaseLedger, recordPayment, getRentReport, createRentReport,
  applyDebtPosition, positionFromDept, voidRentPayment, getRentPaymentReceipt, updateRentReport,
  linkRentPayment, unlinkRentPayment,
} = require('../services/ledger');
const { loadRentHistory } = require('../services/rent-history');
const { toCsv } = require('../csv');
const {
  clean, parseId, parseAmountInput, isValidDate, isValidMonth, monthOf, monthBounds, monthLabel, httpError,
  PAYMENT_METHODS, METHOD_LABELS, formatMoney, formatDate, amountInWords, amountInput, nowInTz, dueDateFor,
} = require('../utils');

const router = express.Router();

function paymentValues(body = {}, today) {
  return {
    lease_id: String(body.lease_id || ''),
    amount: clean(body.amount, 20),
    paid_at: clean(body.paid_at, 10) || today,
    method: PAYMENT_METHODS.includes(body.method) ? body.method : 'cash',
    reference: clean(body.reference, 120),
    notes: clean(body.notes, 500),
  };
}

async function loadLeaseOptions(todayMonth) {
  const [rows] = await pool.query(
    `SELECT l.id, l.status, l.rent_amount, l.ledger_balance, l.extra_debt, l.paid_up_to, l.start_date,
            t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN properties pr ON pr.id = u.property_id
      ORDER BY (l.status = 'active') DESC, pr.name, u.label`
  );
  const history = await loadRentHistory(rows.map((row) => row.id));
  return rows.map((row) => applyDebtPosition({
    ...row,
    ledger_balance: Number(row.ledger_balance) || 0,
    rent_history: history.get(Number(row.id)) || [],
  }, todayMonth));
}

function requireAdmin(req, res, next) {
  if (req.currentUser && req.currentUser.role === 'owner') return next();
  return res.status(403).render('pages/error', {
    layout: 'layouts/app',
    pageTitle: 'Permission denied',
    activeNav: '',
    statusCode: 403,
    errorTitle: 'Admin only',
    errorMessage: 'Only an admin can edit rent reports and change linked payments.',
    showBack: true,
  });
}

function waNumber(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('0') && digits.length >= 10) digits = `255${digits.slice(1)}`;
  return digits;
}

// The rent ledger is now part of the Tenants page. Keep this path as a short
// redirect for old links and bookmarks, and keep the query (filters) on it.
router.get('/ledger', requireAuth, (req, res) => {
  const queryIndex = req.originalUrl.indexOf('?');
  const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
  return res.redirect(`/tenants${query}`);
});

router.get('/ledger/payments', requireAuth, async (req, res) => {
  const month = isValidMonth(req.query.month) ? req.query.month : '';
  const where = ['rp.voided_at IS NULL'];
  const params = [];
  if (month) {
    const bounds = monthBounds(month);
    where.push('rp.paid_on BETWEEN ? AND ?');
    params.push(bounds.start, bounds.end);
  }
  const [payments] = await pool.query(
    `SELECT rp.id, rp.receipt_no, rp.amount, rp.paid_on, rp.method, rp.lease_id, rp.tenant_id,
            t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
      WHERE ${where.join(' AND ')}
      ORDER BY rp.paid_on DESC, rp.id DESC`,
    params
  );
  const rows = payments.map((payment) => ({ ...payment, amount: Number(payment.amount) || 0 }));
  res.render('pages/ledger/payments', {
    pageTitle: month ? `Rent payments · ${monthLabel(month)}` : 'Rent payments',
    activeNav: 'payments',
    payments: rows,
    total: rows.reduce((sum, payment) => sum + payment.amount, 0),
    month,
    monthParam: month || monthOf(res.locals.today),
  });
});

router.get('/ledger/export', requireAuth, async (req, res) => {
  const todayMonth = monthOf(res.locals.today);
  const propertyId = parseId(req.query.property_id);
  const groups = await listLedger(todayMonth, propertyId, 'active');
  const headers = ['Property', 'Unit', 'Tenant', 'Phone', 'Monthly rent', 'Paid up to', 'Months behind', 'Dept / credit', 'Status'];
  const rows = [];
  for (const group of groups) {
    for (const lease of group.leases) {
      rows.push([
        group.name, lease.unit_label, lease.tenant_name, lease.tenant_phone || '',
        Number(lease.rent_amount || 0).toFixed(2), lease.paid_up_to || '', Number(lease.months_behind) || 0,
        Number(lease.ledger_balance || 0).toFixed(2), lease.status,
      ]);
    }
  }
  const csv = toCsv(headers, rows);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="rent-ledger-${res.locals.today}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(csv);
});

router.get('/ledger/invoices', requireAuth, async (req, res) => {
  const todayMonth = monthOf(res.locals.today);
  const month = isValidMonth(req.query.month) ? req.query.month : '';
  const groups = await listLedger(todayMonth, null, 'active');
  const toPay = groups
    .flatMap((group) => group.leases)
    .filter((lease) => lease.ledger_balance > 0)
    .sort((a, b) => b.ledger_balance - a.ledger_balance);
  const receiptParams = [];
  const receiptWhere = ['rp.voided_at IS NULL'];
  if (month) {
    const bounds = monthBounds(month);
    receiptWhere.push('rp.paid_on BETWEEN ? AND ?');
    receiptParams.push(bounds.start, bounds.end);
  }
  const [receiptRows] = await pool.query(
    `SELECT rp.id, rp.receipt_no, rp.amount, rp.paid_on, rp.method, rp.lease_id,
            t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
      WHERE ${receiptWhere.join(' AND ')}
      ORDER BY rp.paid_on DESC, rp.id DESC`,
    receiptParams
  );
  const receipts = receiptRows.map((row) => ({ ...row, amount: Number(row.amount) || 0 }));
  res.render('pages/ledger/invoices', {
    pageTitle: 'Invoices & receipts',
    activeNav: 'invoices-receipts',
    month,
    todayMonth,
    toPay,
    toPayTotal: toPay.reduce((sum, lease) => sum + lease.ledger_balance, 0),
    receipts,
    receiptsTotal: receipts.reduce((sum, payment) => sum + payment.amount, 0),
  });
});

router.get('/ledger/reminders', requireAuth, async (req, res) => {
  const todayMonth = monthOf(res.locals.today);
  const propertyId = parseId(req.query.property_id);
  const [groups, [properties]] = await Promise.all([
    listLedger(todayMonth, propertyId, 'active'),
    pool.query('SELECT id, name FROM properties ORDER BY name'),
  ]);
  const money = (value) => formatMoney(value, req.settings.currency);
  const reminders = [];
  for (const group of groups) {
    for (const lease of group.leases) {
      if (Number(lease.ledger_balance) <= 0) continue;
      const balance = Number(lease.ledger_balance) || 0;
      const paid = lease.paid_up_to ? monthLabel(lease.paid_up_to) : 'not recorded';
      const message = `Hello ${lease.tenant_name}, this is a rent reminder from ${req.settings.org_name}. Room ${lease.unit_label} at ${lease.property_name} has an overdue rent balance of ${money(balance)}. Paid up to ${paid}. Please pay when you can, and contact us if you have a question.`;
      const digits = waNumber(lease.tenant_phone);
      reminders.push({
        ...lease,
        message,
        whatsapp: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : null,
        sms: digits ? `sms:${digits}?body=${encodeURIComponent(message)}` : null,
        mailto: lease.tenant_email
          ? `mailto:${encodeURIComponent(lease.tenant_email)}?subject=${encodeURIComponent(`Rent reminder · Room ${lease.unit_label}`)}&body=${encodeURIComponent(message)}`
          : null,
      });
    }
  }
  res.render('pages/ledger/reminders', {
    pageTitle: 'Rent reminders',
    activeNav: 'ledger',
    reminders,
    properties,
    filterProperty: propertyId,
    totalDept: reminders.reduce((sum, item) => sum + (Number(item.ledger_balance) || 0), 0),
  });
});

// Lease pages now live on the tenant page. Keep this path as a short redirect.
router.get('/ledger/leases/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const [[leaseRow]] = await pool.query('SELECT id, tenant_id, status FROM leases WHERE id = ?', [id]);
  if (!leaseRow) throw httpError(404, 'Lease not found.');
  const all = req.query.all === '1' ? '&all=1' : '';
  const leaseQuery = leaseRow.status === 'active' ? '' : `?lease=${leaseRow.id}${all}`;
  return res.redirect(`/tenants/${leaseRow.tenant_id}${leaseQuery}`);
});

router.get('/ledger/leases/:id/invoice', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const todayMonth = monthOf(res.locals.today);
  const detail = await getLeaseLedger(id, todayMonth);
  if (!detail) throw httpError(404, 'Lease not found.');
  res.render('print/rent-invoice', {
    layout: false,
    ...detail,
    month: todayMonth,
    dueDate: dueDateFor(todayMonth, detail.lease.billing_day),
    generatedOn: res.locals.today,
    invoiceNo: `${String(req.settings.invoice_prefix || 'INV').toUpperCase()}-${todayMonth.replace('-', '')}-${detail.lease.id}`,
    formatDate,
    formatMoney,
    monthLabel,
  });
});

router.post('/ledger/leases/:id/position', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const todayMonth = monthOf(res.locals.today);
  const paidUpTo = clean(req.body.paid_up_to, 7);
  const deptRaw = clean(req.body.dept, 20);
  const conn = await pool.getConnection();
  let position;
  let tenantId = null;
  try {
    await conn.beginTransaction();
    const [[lease]] = await conn.query(
      'SELECT id, tenant_id, status, rent_amount, extra_debt, paid_up_to FROM leases WHERE id = ? FOR UPDATE',
      [id]
    );
    if (lease) tenantId = lease.tenant_id;
    const fail = async (message) => {
      await conn.rollback();
      flash(req, 'error', message);
      return res.redirect(lease ? `/tenants/${lease.tenant_id}` : '/tenants');
    };
    if (!lease) {
      await conn.rollback();
      throw httpError(404, 'Lease not found.');
    }
    if (lease.status !== 'active') return fail('You can edit unpaid rent only on an active lease.');
    if (!isValidMonth(paidUpTo)) return fail('Choose a valid "Paid up to" month.');
    const history = await loadRentHistory([id], conn);
    lease.rent_history = history.get(Number(id)) || [];

    if (deptRaw === '') {
      position = applyDebtPosition({ ...lease, paid_up_to: paidUpTo }, todayMonth);
    } else {
      const deptCents = parseAmountInput(deptRaw);
      if (deptCents === null) return fail('Enter unpaid rent as an amount, for example 500000 or 0.');
      position = positionFromDept(lease, paidUpTo, deptCents / 100, todayMonth);
    }

    await conn.query(
      'UPDATE leases SET paid_up_to = ?, extra_debt = ?, ledger_balance = ?, balance_as_of = ? WHERE id = ?',
      [position.paid_up_to, position.extra_debt, position.ledger_balance, todayMonth, id]
    );
    // A manual edit is a new starting point. Older payment snapshots no longer
    // describe this position, so a later void must reverse from the edited state.
    await conn.query(
      'UPDATE rent_payments SET paid_up_to_before = NULL, extra_debt_before = NULL, ledger_balance_before = NULL WHERE lease_id = ? AND voided_at IS NULL',
      [id]
    );
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    conn.release();
  }

  await logAudit(req, 'lease.position_updated', 'lease', id,
    `Set paid up to ${position.paid_up_to} and unpaid rent ${Number(position.ledger_balance).toFixed(2)}.`);
  const balance = Number(position.ledger_balance) || 0;
  const deptText = balance < 0
    ? `Extra paid ${res.locals.money(Math.abs(balance))}`
    : `Owed ${res.locals.money(balance)}`;
  flash(req, 'success', `Amount owed updated. Paid up to ${monthLabel(position.paid_up_to)} · ${deptText}.`);
  return res.redirect(tenantId ? `/tenants/${tenantId}` : '/tenants');
});

router.get('/ledger/payments/new', requireAuth, async (req, res) => {
  const leaseId = parseId(req.query.lease_id);
  const leases = await loadLeaseOptions(monthOf(res.locals.today));
  const selected = leaseId ? leases.find((lease) => lease.id === leaseId) : null;
  const values = {
    lease_id: selected ? String(selected.id) : '',
    amount: '',
    paid_at: res.locals.today,
    method: 'cash',
    reference: '',
    notes: '',
  };
  res.render('pages/ledger/payment-form', {
    pageTitle: 'Record rent payment',
    activeNav: 'ledger',
    leases,
    selectedLease: selected,
    values,
    errors: [],
  });
});

router.post('/ledger/payments', requireAuth, async (req, res) => {
  const values = paymentValues(req.body, res.locals.today);
  const leaseId = parseId(values.lease_id);
  const amountCents = parseAmountInput(values.amount);
  const errors = [];
  if (!leaseId) errors.push({ field: 'lease_id', message: 'Choose the room or lease that paid.' });
  if (amountCents === null || amountCents <= 0) errors.push({ field: 'amount', message: 'Enter a payment amount greater than zero.' });
  if (!isValidDate(values.paid_at)) errors.push({ field: 'paid_at', message: 'Enter a valid payment date.' });
  else if (values.paid_at > res.locals.today) errors.push({ field: 'paid_at', message: 'The payment date cannot be in the future.' });
  if (!PAYMENT_METHODS.includes(values.method)) errors.push({ field: 'method', message: 'Choose a valid payment method.' });

  if (errors.length) {
    const leases = await loadLeaseOptions(monthOf(res.locals.today));
    return res.status(422).render('pages/ledger/payment-form', {
      pageTitle: 'Record rent payment',
      activeNav: 'ledger',
      leases,
      selectedLease: leaseId ? leases.find((lease) => lease.id === leaseId) : null,
      values,
      errors,
    });
  }

  try {
    const result = await recordPayment({
      leaseId,
      amount: amountCents / 100,
      paidOn: values.paid_at,
      method: values.method,
      reference: values.reference,
      notes: values.notes,
      recordedBy: req.currentUser.id,
      todayMonth: monthOf(res.locals.today),
    });
    await logAudit(req, 'rent_payment.recorded', 'lease', leaseId,
      `Recorded rent payment ${result.receiptNo} of ${(amountCents / 100).toFixed(2)} on ${values.paid_at}.`);
    const balance = Number(result.balance) || 0;
    const message = balance > 0
      ? `Payment saved. Unpaid rent is now ${res.locals.money(balance)}.`
      : balance < 0
        ? `Payment saved. Credit is ${res.locals.money(Math.abs(balance))}.`
        : 'Payment saved. This room is paid up to date.';
    flash(req, 'success', message);
    return res.redirect(`/ledger/payments/${result.paymentId}/receipt?created=1`);
  } catch (error) {
    if (error.status === 404 || error.status === 422) {
      const leases = await loadLeaseOptions(monthOf(res.locals.today));
      return res.status(error.status === 404 ? 404 : 422).render('pages/ledger/payment-form', {
        pageTitle: 'Record rent payment',
        activeNav: 'ledger',
        leases,
        selectedLease: leases.find((lease) => lease.id === leaseId) || null,
        values,
        errors: [error.message],
      });
    }
    throw error;
  }
});

router.get('/ledger/payments/:id/receipt', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Payment not found.');
  const detail = await getRentPaymentReceipt(id, monthOf(res.locals.today));
  if (!detail) throw httpError(404, 'Payment not found.');
  res.render('print/rent-receipt', {
    layout: false,
    ...detail,
    receipt: {
      amountWords: amountInWords(detail.payment.amount, req.settings.currency),
      isVoid: Boolean(detail.payment.voided_at),
      created: req.query.created === '1',
    },
    formatDate,
    formatMoney,
    monthLabel,
  });
});

router.post('/ledger/payments/:id/void', requireAuth, requirePermission('payments.void'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Payment not found.');
  const reason = clean(req.body.void_reason, 255);
  if (reason.length < 3) {
    flash(req, 'error', 'Enter a short reason for cancelling this payment.');
    const [[existing]] = await pool.query(
      'SELECT l.tenant_id FROM rent_payments rp JOIN leases l ON l.id = rp.lease_id WHERE rp.id = ?', [id]
    );
    return res.redirect(existing ? `/tenants/${existing.tenant_id}` : '/tenants');
  }
  try {
    const result = await voidRentPayment({
      paymentId: id,
      reason,
      voidedBy: req.currentUser.id,
      voidedAt: nowInTz(req.settings.timezone),
      todayMonth: monthOf(res.locals.today),
    });
    await logAudit(req, 'rent_payment.voided', 'rent_payment', id,
      `Voided rent payment ${result.payment.receipt_no || '#' + id} (${Number(result.payment.amount).toFixed(2)}). Reason: ${reason}`);
    flash(req, 'success', `Payment ${result.payment.receipt_no || '#' + id} was cancelled. Paid up to and amount owed were reversed.`);
    const [[row]] = await pool.query('SELECT tenant_id FROM leases WHERE id = ?', [result.leaseId]);
    return res.redirect(row ? `/tenants/${row.tenant_id}` : '/tenants');
  } catch (error) {
    if (error.status === 404 || error.status === 422) {
      flash(req, 'error', error.message);
      return res.redirect('/tenants');
    }
    throw error;
  }
});

// The reports page now holds the list and the create form. Keep this path
// as a short redirect for old links and bookmarks.
router.get('/ledger/reports', requireAuth, (req, res) => res.redirect('/reports'));

router.post('/ledger/reports', requireAuth, async (req, res) => {
  const title = clean(req.body.title, 160);
  const periodStart = clean(req.body.period_start || req.body.from, 10);
  const periodEnd = clean(req.body.period_end || req.body.to, 10);
  const adjustment = req.body.adjustment === '' ? 0 : Number(req.body.adjustment);
  const adjustmentNote = clean(req.body.adjustment_note, 500);
  try {
    if (!isValidDate(periodStart)) throw Object.assign(httpError(422, 'Enter a valid start date.'), { field: 'period_start' });
    if (!isValidDate(periodEnd)) throw Object.assign(httpError(422, 'Enter a valid end date.'), { field: 'period_end' });
    if (isValidDate(periodStart) && isValidDate(periodEnd) && periodEnd < periodStart) {
      throw Object.assign(httpError(422, 'The end date must be on or after the start date.'), { field: 'period_end' });
    }
    if (!Number.isFinite(adjustment)) throw Object.assign(httpError(422, 'Enter a valid adjustment amount.'), { field: 'adjustment' });
    const reportId = await createRentReport({ title, periodStart, periodEnd, adjustment, adjustmentNote });
    await logAudit(req, 'rent_report.created', 'rent_report', reportId,
      `Created rent report for ${periodStart} to ${periodEnd}.`);
    flash(req, 'success', 'Rent report created.');
    return res.redirect(`/ledger/reports/${reportId}`);
  } catch (error) {
    if (error.status === 422) {
      flash(req, 'error', error.message);
      const datesOk = isValidDate(periodStart) && isValidDate(periodEnd) && periodEnd >= periodStart;
      return res.redirect(datesOk
        ? `/reports?from=${encodeURIComponent(periodStart)}&to=${encodeURIComponent(periodEnd)}`
        : '/reports');
    }
    throw error;
  }
});

async function loadReportEditData(id) {
  const [[report]] = await pool.query('SELECT * FROM rent_reports WHERE id = ?', [id]);
  if (!report) return null;
  const [linkedPayments] = await pool.query(
    `SELECT rp.id, rp.paid_on, rp.amount, rp.method, rp.reference, rp.notes, rp.receipt_no, rp.voided_at,
            t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
      WHERE rp.report_id = ? ORDER BY rp.paid_on, rp.id`,
    [id]
  );
  const [unlinkedPayments] = await pool.query(
    `SELECT rp.id, rp.paid_on, rp.amount, rp.method, rp.reference, rp.receipt_no,
            t.full_name AS tenant_name, u.label AS unit_label, pr.name AS property_name
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
      WHERE rp.report_id IS NULL AND rp.voided_at IS NULL
      ORDER BY rp.paid_on DESC, rp.id DESC LIMIT 300`
  );
  return { report, linkedPayments, unlinkedPayments };
}

function reportFormFromBody(body = {}) {
  return {
    title: clean(body.title, 160),
    period_start: clean(body.period_start, 10),
    period_end: clean(body.period_end, 10),
    adjustment: clean(body.adjustment, 20),
    adjustment_note: clean(body.adjustment_note, 500),
    source_file: clean(body.source_file, 255),
    notes: clean(body.notes, 2000),
  };
}

function reportFormFromRow(report) {
  return {
    title: report.title || '',
    period_start: report.period_start || '',
    period_end: report.period_end || '',
    adjustment: report.adjustment !== null && report.adjustment !== undefined && Number(report.adjustment) !== 0
      ? amountInput(report.adjustment)
      : '',
    adjustment_note: report.adjustment_note || '',
    source_file: report.source_file || '',
    notes: report.notes || '',
  };
}

async function renderReportEdit(res, id, { errors = [], form = null, status = 200 } = {}) {
  const data = await loadReportEditData(id);
  if (!data) throw httpError(404, 'Report not found.');
  return res.status(status).render('pages/ledger/report-form', {
    pageTitle: `Edit report · ${data.report.title}`,
    activeNav: 'rent-reports',
    report: data.report,
    linkedPayments: data.linkedPayments,
    unlinkedPayments: data.unlinkedPayments,
    form: form || reportFormFromRow(data.report),
    errors,
    monthLabel,
  });
}

router.get('/ledger/reports/:id/export', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Report not found.');
  const [[report]] = await pool.query('SELECT * FROM rent_reports WHERE id = ?', [id]);
  if (!report) throw httpError(404, 'Report not found.');
  const [payments] = await pool.query(
    `SELECT rp.paid_on, rp.receipt_no, t.full_name AS tenant_name, pr.name AS property_name, u.label AS unit_label,
            rp.amount, rp.method, rp.reference, rp.notes, ru.name AS recorded_by_name,
            CASE WHEN rp.voided_at IS NULL THEN 'Valid' ELSE 'Voided' END AS status
       FROM rent_payments rp
       JOIN tenants t ON t.id = rp.tenant_id
       JOIN units u ON u.id = rp.unit_id
       JOIN properties pr ON pr.id = rp.property_id
       LEFT JOIN users ru ON ru.id = rp.recorded_by
      WHERE rp.report_id = ? ORDER BY pr.name, CAST(u.label AS UNSIGNED), u.label, rp.paid_on, rp.id`,
    [id]
  );
  const headers = ['Report', 'Period', 'Property', 'Unit', 'Tenant', 'Paid on', 'Receipt no', 'Amount', 'Method', 'Reference', 'Notes', 'Recorded by', 'Status'];
  const rows = payments.map((row) => [
    report.title, report.period_label, row.property_name, row.unit_label, row.tenant_name, row.paid_on,
    row.receipt_no || '', Number(row.amount).toFixed(2), METHOD_LABELS[row.method] || row.method,
    row.reference || '', row.notes || '', row.recorded_by_name || '', row.status,
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="rent-report-${id}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(toCsv(headers, rows));
});

router.get('/ledger/reports/:id/edit', requireAuth, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Report not found.');
  return renderReportEdit(res, id);
});

router.post('/ledger/reports/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Report not found.');
  const form = reportFormFromBody(req.body);
  const errors = [];
  const adjustment = form.adjustment === '' ? 0 : Number(form.adjustment);
  if (!isValidDate(form.period_start)) errors.push({ field: 'period_start', message: 'Enter a valid start date.' });
  if (!isValidDate(form.period_end)) errors.push({ field: 'period_end', message: 'Enter a valid end date.' });
  if (isValidDate(form.period_start) && isValidDate(form.period_end) && form.period_end < form.period_start) {
    errors.push({ field: 'period_end', message: 'The end date must be on or after the start date.' });
  }
  if (!Number.isFinite(adjustment)) errors.push({ field: 'adjustment', message: 'Enter a valid adjustment amount.' });
  if (errors.length) return renderReportEdit(res, id, { errors, form, status: 422 });
  try {
    await updateRentReport({
      id,
      title: form.title,
      periodStart: form.period_start,
      periodEnd: form.period_end,
      adjustment,
      adjustmentNote: form.adjustment_note,
      sourceFile: form.source_file || null,
      notes: form.notes || null,
    });
  } catch (error) {
    if (error.status === 404) throw error;
    if (error.status === 422) return renderReportEdit(res, id, { errors: [error.message], form, status: 422 });
    throw error;
  }
  await logAudit(req, 'rent_report.updated', 'rent_report', id, `Edited rent report "${form.title}".`);
  flash(req, 'success', 'Rent report was updated.');
  return res.redirect(`/ledger/reports/${id}`);
});

router.post('/ledger/reports/:id/payments/link', requireAuth, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Report not found.');
  const paymentId = parseId(req.body.payment_id);
  if (!paymentId) {
    flash(req, 'error', 'Choose a payment to link.');
    return res.redirect(`/ledger/reports/${id}/edit`);
  }
  try {
    await linkRentPayment(id, paymentId);
    await logAudit(req, 'rent_report.payment_linked', 'rent_report', id, `Linked payment #${paymentId} to the report.`);
    flash(req, 'success', 'Payment linked and report totals updated.');
  } catch (error) {
    if (error.status === 404 || error.status === 422) flash(req, 'error', error.message);
    else throw error;
  }
  return res.redirect(`/ledger/reports/${id}/edit`);
});

router.post('/ledger/reports/:id/payments/:paymentId/unlink', requireAuth, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  const paymentId = parseId(req.params.paymentId);
  if (!id || !paymentId) throw httpError(404, 'Report or payment not found.');
  try {
    await unlinkRentPayment(id, paymentId);
    await logAudit(req, 'rent_report.payment_unlinked', 'rent_report', id, `Unlinked payment #${paymentId} from the report.`);
    flash(req, 'success', 'Payment unlinked and report totals updated.');
  } catch (error) {
    if (error.status === 404 || error.status === 422) flash(req, 'error', error.message);
    else throw error;
  }
  return res.redirect(`/ledger/reports/${id}/edit`);
});

router.get('/ledger/reports/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Report not found.');
  const result = await getRentReport(id, monthOf(res.locals.today));
  if (!result) throw httpError(404, 'Report not found.');
  res.render('print/rent-report', {
    layout: false,
    ...result,
    generatedOn: res.locals.today,
    formatMoney,
    formatDate,
    monthLabel,
  });
});

module.exports = router;
