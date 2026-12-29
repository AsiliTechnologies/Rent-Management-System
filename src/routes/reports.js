'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, flash } = require('../middleware');
const { getReportData } = require('../services/reporting');
const { listRentReports } = require('../services/ledger');
const { buildLineChart } = require('../charts');
const { csvCell, toCsv } = require('../csv');
const {
  clean, isValidDate, httpError, METHOD_LABELS, monthBounds, monthLabel,
} = require('../utils');

const router = express.Router();
const EXPORT_TYPES = ['rent-roll', 'payments', 'ledger', 'expenses'];
const MAX_RANGE_DAYS = 1826;

// Default range is the last five calendar years, so the cash trend shows
// every year of activity. Pick "This year" to see months instead.
function defaultRange(today) {
  return { from: `${Number(today.slice(0, 4)) - 4}-01-01`, to: today };
}

function resolveRange(query, today) {
  const defaults = defaultRange(today);
  let from = isValidDate(query.from) ? query.from : defaults.from;
  let to = isValidDate(query.to) ? query.to : defaults.to;
  let error = null;
  if (from > to) {
    error = 'The start date must be on or before the end date. The default range for the last five years is shown instead.';
    from = defaults.from;
    to = defaults.to;
  } else {
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
    if (days > MAX_RANGE_DAYS) {
      error = 'Choose a date range of five years or less. The default range for the last five years is shown instead.';
      from = defaults.from;
      to = defaults.to;
    }
  }
  return { from, to, error };
}

// Period menu for the performance card: all years, this year, months so far
// in this year, then the past four years.
function buildPeriodOptions(today) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const options = [
    { value: 'all', label: 'All years' },
    { value: `${year}-all`, label: `${year} · full year` },
  ];
  for (let m = 1; m <= month; m += 1) {
    const id = `${year}-${String(m).padStart(2, '0')}`;
    options.push({ value: id, label: monthLabel(id) });
  }
  for (let past = year - 1; past >= year - 4; past -= 1) {
    options.push({ value: `${past}-all`, label: `${past} · full year` });
  }
  return options;
}

function rangeFromPeriod(period, today) {
  const year = Number(today.slice(0, 4));
  if (period === 'all') return defaultRange(today);
  let match = /^(\d{4})-all$/.exec(period || '');
  if (match) {
    const y = Number(match[1]);
    if (y > year || y < year - 4) return null;
    return { from: `${y}-01-01`, to: y === year ? today : `${y}-12-31` };
  }
  match = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (match) {
    const y = Number(match[1]);
    const m = Number(match[2]);
    if (y !== year || m < 1 || m > 12) return null;
    const bounds = monthBounds(`${match[1]}-${match[2]}`);
    return { from: bounds.start, to: bounds.end > today ? today : bounds.end };
  }
  return null;
}

function detectPeriod(from, to, today) {
  const defaults = defaultRange(today);
  if (from === defaults.from && to === defaults.to) return 'all';
  const year = from.slice(0, 4);
  if (to.slice(0, 4) !== year) return '';
  const thisYear = today.slice(0, 4);
  if (from === `${year}-01-01`) {
    if (year === thisYear && to === today) return `${year}-all`;
    if (year !== thisYear && to === `${year}-12-31`) return `${year}-all`;
  }
  const month = from.slice(0, 7);
  if (from === `${month}-01`) {
    const end = monthBounds(month).end;
    if (to === (end > today ? today : end)) return month;
  }
  return '';
}

router.get('/reports', requireAuth, async (req, res) => {
  const today = res.locals.today;
  let rangeQuery = req.query;
  if (typeof req.query.period === 'string' && req.query.period) {
    const picked = rangeFromPeriod(req.query.period, today);
    if (picked) rangeQuery = { from: picked.from, to: picked.to };
  }
  const { from, to, error } = resolveRange(rangeQuery, today);
  if (error) {
    flash(req, 'info', error);
    return res.redirect('/reports');
  }
  const [report, rentReports, [[unlinked]]] = await Promise.all([
    getReportData({ from, to, today }),
    listRentReports(),
    pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM rent_payments WHERE report_id IS NULL AND voided_at IS NULL'),
  ]);
  // One calendar year shows months. Longer ranges show years.
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const chartMode = sameYear ? 'month' : 'year';
  const chart = buildLineChart(sameYear ? report.monthly : report.yearly, req.settings.currency);
  return res.render('pages/reports/index', {
    pageTitle: 'Reports', activeNav: 'reports', report, chart, from, to,
    fromMonth: from.slice(0, 7), toMonth: to.slice(0, 7),
    chartMode,
    chartPeriodWord: sameYear ? 'Month' : 'Year',
    chartAriaLabel: sameYear ? 'Rent collected and expenses by month' : 'Rent collected and expenses by year',
    period: detectPeriod(from, to, today),
    periodOptions: buildPeriodOptions(today),
    rentReports,
    unlinked: { count: Number(unlinked.n) || 0, total: Number(unlinked.total) || 0 },
  });
});

// The date form at the top of the reports page uses POST so the create-report
// button can post the same dates to /ledger/reports with a CSRF token.
router.post('/reports', requireAuth, (req, res) => {
  const today = res.locals.today;
  const { from, to, error } = resolveRange(
    { from: clean(req.body.from, 10), to: clean(req.body.to, 10) }, today
  );
  if (error) flash(req, 'info', error);
  return res.redirect(`/reports?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
});

router.get('/reports/export/:type', requireAuth, async (req, res) => {
  const type = req.params.type;
  if (!EXPORT_TYPES.includes(type)) throw httpError(404, 'Export type not found.');
  const today = res.locals.today;
  const { from, to, error } = resolveRange(req.query, today);
  if (error) return res.status(400).send(error);

  let headers = [];
  let rows = [];
  if (type === 'rent-roll' || type === 'ledger') {
    const report = await getReportData({ from, to, today });
    headers = ['Property', 'Unit', 'Tenant', 'Phone', 'Monthly rent', 'Paid up to', 'Months behind', 'Dept / credit', 'Billing day', 'Lease start', 'Lease end', 'Deposit'];
    rows = report.rentRoll.map((row) => [
      row.property_name, row.unit_label, row.tenant_name, row.tenant_phone || '', Number(row.rent_amount).toFixed(2),
      row.paid_up_to || '', Number(row.months_behind) || 0, Number(row.balance).toFixed(2),
      row.billing_day, row.start_date, row.end_date || '', Number(row.deposit_amount).toFixed(2),
    ]);
  } else if (type === 'payments') {
    const [data] = await pool.query(
      `SELECT rp.paid_on, rp.receipt_no, rp.report_id, rr.title AS report_title, rr.period_label AS report_period,
              t.full_name AS tenant_name, pr.name AS property_name, u.label AS unit_label,
              rp.amount, rp.method, rp.reference, rp.notes, ru.name AS recorded_by_name,
              CASE WHEN rp.voided_at IS NULL THEN 'Valid' ELSE 'Voided' END AS status,
              DATE_FORMAT(rp.voided_at, '%Y-%m-%d') AS voided_date, vu.name AS voided_by_name, rp.void_reason
         FROM rent_payments rp
         JOIN tenants t ON t.id = rp.tenant_id
         JOIN units u ON u.id = rp.unit_id
         JOIN properties pr ON pr.id = rp.property_id
         LEFT JOIN rent_reports rr ON rr.id = rp.report_id
         LEFT JOIN users ru ON ru.id = rp.recorded_by
         LEFT JOIN users vu ON vu.id = rp.voided_by
        WHERE rp.paid_on BETWEEN ? AND ? ORDER BY rp.paid_on, rp.id`,
      [from, to]
    );
    headers = ['Payment date', 'Receipt no', 'Report', 'Tenant', 'Property', 'Unit', 'Amount', 'Method', 'Reference', 'Notes', 'Recorded by', 'Status', 'Voided on', 'Voided by', 'Void reason'];
    rows = data.map((row) => [
      row.paid_on, row.receipt_no || `RR-${row.report_id || ''}`, row.report_title || row.report_period || '',
      row.tenant_name, row.property_name, row.unit_label,
      Number(row.amount).toFixed(2), METHOD_LABELS[row.method] || row.method, row.reference || '', row.notes || '',
      row.recorded_by_name || '', row.status, row.voided_date || '', row.voided_by_name || '', row.void_reason || '',
    ]);
  } else if (type === 'expenses') {
    const [data] = await pool.query(
      `SELECT e.*, pr.name AS property_name, u.name AS recorded_by_name, e.maintenance_id
         FROM expenses e JOIN properties pr ON pr.id = e.property_id JOIN users u ON u.id = e.recorded_by
        WHERE e.expense_date BETWEEN ? AND ? ORDER BY e.expense_date, e.id`,
      [from, to]
    );
    headers = ['Expense date', 'Property', 'Category', 'Amount', 'Payee', 'Description', 'Reference', 'Recorded by', 'Source'];
    rows = data.map((row) => [
      row.expense_date, row.property_name, row.category, Number(row.amount).toFixed(2), row.payee || '',
      row.description || '', row.reference || '', row.recorded_by_name,
      row.maintenance_id ? `Maintenance #${row.maintenance_id}` : 'Manual entry',
    ]);
  }

  const csv = toCsv(headers, rows);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="rent-system-${type}-${from}-to-${to}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(csv);
});

module.exports = router;
// Exported for tests.
module.exports.csvCell = csvCell;
