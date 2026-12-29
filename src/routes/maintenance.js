'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const { syncMaintenanceExpense } = require('../services/maintenance');
const {
  clean, nullable, parseId, parsePage, paginate, parseAmountInput, amountInput, httpError,
  isValidDate, PRIORITY_LABELS, MAINTENANCE_STATUS,
} = require('../utils');

const router = express.Router();
const PRIORITIES = Object.keys(PRIORITY_LABELS);
const STATUSES = Object.keys(MAINTENANCE_STATUS);

function formValues(body = {}) {
  return {
    property_id: String(body.property_id || ''),
    unit_id: String(body.unit_id || ''),
    title: clean(body.title, 160),
    description: clean(body.description, 3000),
    priority: clean(body.priority, 20) || 'medium',
    status: clean(body.status, 20) || 'open',
    reported_on: clean(body.reported_on, 10),
    resolved_on: clean(body.resolved_on, 10),
    vendor: clean(body.vendor, 160),
    cost: clean(body.cost, 20) || '0',
  };
}

function formFromRow(row) {
  return {
    property_id: String(row.property_id),
    unit_id: row.unit_id ? String(row.unit_id) : '',
    title: row.title || '',
    description: row.description || '',
    priority: row.priority || 'medium',
    status: row.status || 'open',
    reported_on: row.reported_on || '',
    resolved_on: row.resolved_on || '',
    vendor: row.vendor || '',
    cost: amountInput(row.cost),
  };
}

async function loadOptions() {
  const [properties, units] = await Promise.all([
    pool.query('SELECT id, name, city FROM properties ORDER BY name').then(([r]) => r),
    pool.query(
      `SELECT u.id, u.property_id, u.label, pr.name AS property_name
         FROM units u JOIN properties pr ON pr.id = u.property_id ORDER BY pr.name, u.label`
    ).then(([r]) => r),
  ]);
  return { properties, units };
}

function validate(values, { properties, units }, today, { isEdit = false } = {}) {
  const errors = [];
  const costCents = parseAmountInput(values.cost === '' ? '0' : values.cost);
  const priority = PRIORITIES.includes(values.priority) ? values.priority : 'medium';
  const status = isEdit ? (STATUSES.includes(values.status) ? values.status : 'open') : 'open';

  if (!properties.some((p) => p.id === Number(values.property_id))) errors.push({ field: 'property_id', message: 'Choose a property.' });
  if (values.unit_id) {
    const unit = units.find((u) => u.id === Number(values.unit_id));
    if (!unit || unit.property_id !== Number(values.property_id)) errors.push({ field: 'unit_id', message: 'Choose a unit that belongs to the selected property, or leave it empty.' });
  }
  if (values.title.length < 3) errors.push({ field: 'title', message: 'Enter a short title for the maintenance issue.' });
  if (!isValidDate(values.reported_on)) errors.push({ field: 'reported_on', message: 'Enter a valid reported date.' });
  else if (values.reported_on > today) errors.push({ field: 'reported_on', message: 'The reported date cannot be in the future.' });
  if (costCents === null) errors.push({ field: 'cost', message: 'Enter the cost as zero or a positive amount.' });
  if (values.resolved_on && !isValidDate(values.resolved_on)) errors.push({ field: 'resolved_on', message: 'Enter a valid resolved date, or leave it empty.' });
  if (status === 'resolved' && values.resolved_on && isValidDate(values.reported_on) && values.resolved_on < values.reported_on) {
    errors.push({ field: 'resolved_on', message: 'The resolved date cannot be before the reported date.' });
  }
  return { errors, costCents, priority, status };
}

function renderForm(res, { mode, values, errors, options, recordId = null, status = 200 }) {
  return res.status(status).render('pages/maintenance/form', {
    pageTitle: mode === 'create' ? 'Log maintenance' : 'Update maintenance', activeNav: 'maintenance',
    mode, record: values, errors, properties: options.properties, units: options.units, recordId,
    priorities: PRIORITIES, statuses: STATUSES, today: res.locals.today,
  });
}

router.get('/maintenance', requireAuth, async (req, res) => {
  const q = clean(req.query.q, 80);
  const status = ['open', 'in_progress', 'resolved'].includes(req.query.status) ? req.query.status : '';
  const priority = PRIORITIES.includes(req.query.priority) ? req.query.priority : '';
  const propertyId = parseId(req.query.property_id);
  const page = parsePage(req.query.page);
  const perPage = 12;

  const clauses = [];
  const params = [];
  if (q) {
    clauses.push('(m.title LIKE ? OR m.description LIKE ? OR pr.name LIKE ? OR m.vendor LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (status) { clauses.push('m.status = ?'); params.push(status); }
  if (priority) { clauses.push('m.priority = ?'); params.push(priority); }
  if (propertyId) { clauses.push('m.property_id = ?'); params.push(propertyId); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const fromSql = `FROM maintenance m
    JOIN properties pr ON pr.id = m.property_id
    LEFT JOIN units u ON u.id = m.unit_id
    LEFT JOIN expenses e ON e.maintenance_id = m.id ${where}`;
  const [[countRow]] = await pool.query(`SELECT COUNT(*) AS n ${fromSql}`, params);
  const pager = paginate(Number(countRow.n), page, perPage);
  const [records] = await pool.query(
    `SELECT m.*, pr.name AS property_name, u.label AS unit_label, e.id AS expense_id
     ${fromSql}
     ORDER BY (m.status = 'resolved') ASC, FIELD(m.priority, 'urgent', 'high', 'medium', 'low'), m.reported_on DESC, m.id DESC
     LIMIT ? OFFSET ?`,
    [...params, perPage, pager.offset]
  );

  const [statusRows] = await pool.query('SELECT status, COUNT(*) AS n FROM maintenance GROUP BY status');
  const counts = { all: 0, open: 0, in_progress: 0, resolved: 0 };
  for (const row of statusRows) {
    counts[row.status] = Number(row.n) || 0;
    counts.all += Number(row.n) || 0;
  }
  const properties = await pool.query('SELECT id, name FROM properties ORDER BY name').then(([r]) => r);
  const [[expenseSummary], [expenses]] = await Promise.all([
    pool.query('SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n FROM expenses'),
    pool.query(
      `SELECT e.id, e.expense_date, e.category, e.amount, e.description, e.payee, pr.name AS property_name
         FROM expenses e JOIN properties pr ON pr.id = e.property_id
        ORDER BY e.expense_date DESC, e.id DESC LIMIT 10`
    ),
  ]);

  res.render('pages/maintenance/index', {
    pageTitle: 'Maintenance', activeNav: 'maintenance', records, pager, counts, properties, q,
    filterStatus: status, filterPriority: priority, filterPropertyId: propertyId ? String(propertyId) : '',
    priorities: PRIORITIES,
    expenses, expenseTotal: Number(expenseSummary.total) || 0, expenseCount: Number(expenseSummary.n) || 0,
  });
});

router.get('/maintenance/new', requireAuth, async (req, res) => {
  const options = await loadOptions();
  if (!options.properties.length) {
    flash(req, 'info', 'Add a property first. Maintenance records belong to a property.');
    return res.redirect('/properties/new');
  }
  const selectedProperty = parseId(req.query.property_id);
  const propertyId = selectedProperty && options.properties.some((p) => p.id === selectedProperty)
    ? String(selectedProperty) : String(options.properties[0].id);
  const selectedUnit = parseId(req.query.unit_id);
  const unit = options.units.find((u) => u.id === selectedUnit && u.property_id === Number(propertyId));
  const values = {
    property_id: propertyId, unit_id: unit ? String(unit.id) : '', title: '', description: '',
    priority: 'medium', status: 'open', reported_on: res.locals.today, resolved_on: '', vendor: '', cost: '0.00',
  };
  return renderForm(res, { mode: 'create', values, errors: [], options });
});

router.post('/maintenance', requireAuth, async (req, res) => {
  const options = await loadOptions();
  const values = formValues(req.body);
  values.status = 'open';
  values.resolved_on = '';
  const checked = validate(values, options, res.locals.today);
  if (checked.errors.length) {
    return renderForm(res, { mode: 'create', values, errors: checked.errors, options, status: 422 });
  }

  const connection = await pool.getConnection();
  let recordId;
  try {
    await connection.beginTransaction();
    const [result] = await connection.query(
      `INSERT INTO maintenance
         (property_id, unit_id, title, description, priority, status, reported_on, vendor, cost, created_by)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      [Number(values.property_id), values.unit_id ? Number(values.unit_id) : null, values.title,
        nullable(values.description, 3000), checked.priority, values.reported_on, nullable(values.vendor, 160),
        (checked.costCents / 100).toFixed(2), req.currentUser.id]
    );
    recordId = result.insertId;
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }

  await logAudit(req, 'maintenance.created', 'maintenance', recordId, `Logged maintenance "${values.title}" (${checked.priority}).`);
  flash(req, 'success', 'Maintenance issue was logged. Update it to “Resolved” with a cost to add the cost to Expenses.');
  return res.redirect(`/maintenance/${recordId}`);
});

router.get('/maintenance/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Maintenance record not found.');
  const [rows] = await pool.query(
    `SELECT m.*, pr.name AS property_name, pr.city AS property_city, pr.id AS property_ref,
            u.label AS unit_label, cu.name AS created_by_name, e.id AS expense_id
       FROM maintenance m
       JOIN properties pr ON pr.id = m.property_id
       LEFT JOIN units u ON u.id = m.unit_id
       JOIN users cu ON cu.id = m.created_by
       LEFT JOIN expenses e ON e.maintenance_id = m.id
      WHERE m.id = ?`,
    [id]
  );
  const record = rows[0];
  if (!record) throw httpError(404, 'Maintenance record not found.');
  res.render('pages/maintenance/show', {
    pageTitle: record.title, activeNav: 'maintenance', record,
    priorities: PRIORITIES, statuses: STATUSES,
  });
});

router.get('/maintenance/:id/edit', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Maintenance record not found.');
  const [rows] = await pool.query('SELECT * FROM maintenance WHERE id = ?', [id]);
  const record = rows[0];
  if (!record) throw httpError(404, 'Maintenance record not found.');
  const options = await loadOptions();
  return renderForm(res, { mode: 'edit', values: formFromRow(record), errors: [], options, recordId: id });
});

router.post('/maintenance/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Maintenance record not found.');
  const options = await loadOptions();
  const values = formValues(req.body);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[existing]] = await connection.query('SELECT * FROM maintenance WHERE id = ? FOR UPDATE', [id]);
    if (!existing) throw httpError(404, 'Maintenance record not found.');
    const checked = validate(values, options, res.locals.today, { isEdit: true });
    if (checked.errors.length) throw httpError(422, checked.errors[0]);

    let resolvedOn = values.resolved_on || null;
    if (checked.status === 'resolved' && !resolvedOn) resolvedOn = res.locals.today;
    if (checked.status !== 'resolved') resolvedOn = null;

    await connection.query(
      `UPDATE maintenance SET property_id = ?, unit_id = ?, title = ?, description = ?, priority = ?, status = ?,
              reported_on = ?, resolved_on = ?, vendor = ?, cost = ? WHERE id = ?`,
      [Number(values.property_id), values.unit_id ? Number(values.unit_id) : null, values.title,
        nullable(values.description, 3000), checked.priority, checked.status, values.reported_on, resolvedOn,
        nullable(values.vendor, 160), (checked.costCents / 100).toFixed(2), id]
    );
    const sync = await syncMaintenanceExpense(connection, id, req.currentUser.id, req.settings.timezone);
    await connection.commit();
    values.status = checked.status;
    values.resolved_on = resolvedOn || '';
    await logAudit(req, 'maintenance.updated', 'maintenance', id,
      `Updated maintenance "${values.title}" to ${checked.status}; cost ${(checked.costCents / 100).toFixed(2)}${sync.hasExpense ? ' (logged as expense)' : ''}.`);
    flash(req, 'success', checked.status === 'resolved'
      ? (sync.hasExpense ? 'Maintenance resolved. Its cost is now recorded in Expenses.' : 'Maintenance resolved with no cost to record.')
      : 'Maintenance record was saved.');
    return res.redirect(`/maintenance/${id}`);
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.status === 422 || error.status === 404) {
      return renderForm(res, { mode: 'edit', values, errors: [error.message], options, recordId: id, status: 422 });
    }
    throw error;
  } finally {
    connection.release();
  }
});

router.post('/maintenance/:id/delete', requirePermission('records.delete'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Maintenance record not found.');
  const connection = await pool.getConnection();
  let record;
  let hadExpense = false;
  try {
    await connection.beginTransaction();
    const [[row]] = await connection.query('SELECT * FROM maintenance WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw httpError(404, 'Maintenance record not found.');
    record = row;
    const [[expenseRow]] = await connection.query('SELECT id FROM expenses WHERE maintenance_id = ?', [id]);
    hadExpense = Boolean(expenseRow);
    await connection.query('DELETE FROM maintenance WHERE id = ?', [id]);
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  await logAudit(req, 'maintenance.deleted', 'maintenance', id,
    `Deleted maintenance "${record.title}"${hadExpense ? ' and its linked expense' : ''}.`);
  flash(req, 'success', `Maintenance record was deleted${hadExpense ? ', along with its linked expense' : ''}.`);
  return res.redirect('/maintenance');
});

module.exports = router;
