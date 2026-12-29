'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const { applyDebtPosition } = require('../services/ledger');
const { recordRentRate, loadRentHistory } = require('../services/rent-history');
const {
  clean, nullable, parseId, parsePage, paginate, parseAmountInput, amountInput, httpError, monthBounds, monthOf, cents,
  UNIT_TYPES, STATUS_LABELS, UNIT_EDITABLE_STATUSES,
} = require('../utils');

const router = express.Router();

function intOrNull(value, max = 20) {
  const text = String(value ?? '').trim();
  if (text === '') return { ok: true, value: null };
  if (!/^\d{1,2}$/.test(text)) return { ok: false, value: null };
  const n = Number(text);
  return n <= max ? { ok: true, value: n } : { ok: false, value: null };
}

function unitFormValues(body = {}) {
  return {
    property_id: String(body.property_id || ''),
    label: clean(body.label, 80),
    unit_type: clean(body.unit_type, 60),
    bedrooms: clean(body.bedrooms, 2),
    bathrooms: clean(body.bathrooms, 2),
    rent_amount: clean(body.rent_amount, 20),
    status: clean(body.status, 20) || 'vacant',
    notes: clean(body.notes, 500),
  };
}

function unitFormFromRow(row) {
  return {
    property_id: String(row.property_id),
    label: row.label || '',
    unit_type: row.unit_type || '',
    bedrooms: row.bedrooms === null || row.bedrooms === undefined ? '' : String(row.bedrooms),
    bathrooms: row.bathrooms === null || row.bathrooms === undefined ? '' : String(row.bathrooms),
    rent_amount: amountInput(row.rent_amount),
    status: row.status || 'vacant',
    notes: row.notes || '',
  };
}

function validateUnit(values, { occupancyLocked = false } = {}) {
  const errors = [];
  const rentCents = parseAmountInput(values.rent_amount === '' ? '0' : values.rent_amount);
  const bedrooms = intOrNull(values.bedrooms);
  const bathrooms = intOrNull(values.bathrooms);
  if (values.label.length < 1) errors.push({ field: 'label', message: 'Enter a unit name or number.' });
  if (rentCents === null) errors.push({ field: 'rent_amount', message: 'Enter a valid expected rent, for example 450000 or 450000.00.' });
  if (!bedrooms.ok) errors.push({ field: 'bedrooms', message: 'Bedrooms must be a whole number from 0 to 20.' });
  if (!bathrooms.ok) errors.push({ field: 'bathrooms', message: 'Bathrooms must be a whole number from 0 to 20.' });
  if (!occupancyLocked && !UNIT_EDITABLE_STATUSES.includes(values.status)) {
    errors.push({ field: 'status', message: 'Choose Available, Under maintenance or Not billed for the unit status.' });
  }
  return { errors, rentCents, bedrooms: bedrooms.value, bathrooms: bathrooms.value };
}

function formValues(body = {}) {
  return {
    name: clean(body.name, 160),
    address: clean(body.address, 255),
    city: clean(body.city, 100),
    region: clean(body.region, 100),
    country: clean(body.country, 100),
    notes: clean(body.notes, 2000),
  };
}

function validate(values) {
  const errors = [];
  if (values.name.length < 2) errors.push({ field: 'name', message: 'Enter a property name.' });
  return errors;
}

router.get('/properties', requireAuth, async (req, res) => {
  const q = clean(req.query.q, 80);
  const page = parsePage(req.query.page);
  const perPage = 9;
  const where = q ? 'WHERE pr.name LIKE ? OR pr.address LIKE ? OR pr.city LIKE ? OR pr.region LIKE ?' : '';
  const params = q ? Array(4).fill(`%${q}%`) : [];

  const [[countRow]] = await pool.query(`SELECT COUNT(*) AS n FROM properties pr ${where}`, params);
  const pager = paginate(Number(countRow.n), page, perPage);
  const [rows] = await pool.query(
    `SELECT pr.*,
            (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id) AS total_units,
            (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id AND u.status = 'occupied') AS occupied_units,
            (SELECT COUNT(*) FROM units u WHERE u.property_id = pr.id AND u.status = 'not_billed') AS not_billed_units
       FROM properties pr ${where}
      ORDER BY pr.name ASC LIMIT ? OFFSET ?`,
    [...params, perPage, pager.offset]
  );
  const [leaseRows] = await pool.query(
    `SELECT l.id, l.rent_amount, l.paid_up_to, l.extra_debt, l.ledger_balance, u.property_id
       FROM leases l JOIN units u ON u.id = l.unit_id
      WHERE l.status = 'active'`
  );
  const leaseHistory = await loadRentHistory(leaseRows.map((lease) => lease.id));
  const todayMonth = monthOf(res.locals.today);
  const outstandingByProperty = new Map();
  for (const lease of leaseRows) {
    const balance = Number(applyDebtPosition({
      ...lease,
      ledger_balance: Number(lease.ledger_balance) || 0,
      rent_history: leaseHistory.get(Number(lease.id)) || [],
    }, todayMonth).ledger_balance) || 0;
    if (balance <= 0) continue;
    const key = Number(lease.property_id);
    outstandingByProperty.set(key, (outstandingByProperty.get(key) || 0) + balance);
  }

  const properties = rows.map((row) => {
    const total = Number(row.total_units) || 0;
    const occupied = Number(row.occupied_units) || 0;
    const notBilled = Number(row.not_billed_units) || 0;
    const billable = Math.max(0, total - notBilled);
    return {
      ...row,
      total_units: total,
      occupied_units: occupied,
      not_billed_units: notBilled,
      billable_units: billable,
      outstanding: outstandingByProperty.get(Number(row.id)) || 0,
      occupancy_pct: billable > 0 ? Math.round((occupied / billable) * 100) : 0,
      location: [row.city, row.region].filter(Boolean).join(', '),
    };
  });

  res.render('pages/properties/index', {
    pageTitle: 'Properties', activeNav: 'properties', properties, q, pager,
  });
});

router.get('/properties/new', requireAuth, (req, res) => {
  res.render('pages/properties/form', {
    pageTitle: 'Add property', activeNav: 'properties', mode: 'create',
    property: formValues({ city: 'Arusha', region: 'Arusha', country: 'Tanzania' }), errors: [], propertyId: null,
  });
});

router.post('/properties', requireAuth, async (req, res) => {
  const values = formValues(req.body);
  const errors = validate(values);
  if (errors.length) {
    return res.status(422).render('pages/properties/form', {
      pageTitle: 'Add property', activeNav: 'properties', mode: 'create',
      property: values, errors, propertyId: null,
    });
  }

  const [result] = await pool.query(
    'INSERT INTO properties (name, address, city, region, country, notes) VALUES (?, ?, ?, ?, ?, ?)',
    [values.name, nullable(values.address), nullable(values.city), nullable(values.region), nullable(values.country), nullable(values.notes, 2000)]
  );
  await logAudit(req, 'property.created', 'property', result.insertId, `Added property "${values.name}".`);
  flash(req, 'success', `"${values.name}" was added. Next, add its units or rooms.`);
  return res.redirect(`/properties/${result.insertId}`);
});

router.get('/properties/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT * FROM properties WHERE id = ?', [id]);
  const property = rows[0];
  if (!property) throw httpError(404, 'Property not found.');

  const { start, end } = monthBounds(res.locals.today.slice(0, 7));
  const [units, financeRows, maintenance] = await Promise.all([
    pool.query(
      `SELECT u.*, l.id AS active_lease_id, l.rent_amount AS lease_rent, l.end_date AS lease_end, l.billing_day,
              l.paid_up_to, l.extra_debt, l.ledger_balance,
              t.id AS tenant_id, t.full_name AS tenant_name
         FROM units u
         LEFT JOIN leases l ON l.unit_id = u.id AND l.status = 'active'
         LEFT JOIN tenants t ON t.id = l.tenant_id
        WHERE u.property_id = ? ORDER BY u.label`,
      [id]
    ).then(([result]) => result),
    pool.query(
      `SELECT
         (SELECT COALESCE(SUM(rp.amount), 0) FROM rent_payments rp
           WHERE rp.property_id = ? AND rp.voided_at IS NULL AND rp.paid_on BETWEEN ? AND ?) AS collected_month,
         (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
           WHERE e.property_id = ? AND e.expense_date BETWEEN ? AND ?) AS expenses_month`,
      [id, start, end, id, start, end]
    ).then(([result]) => result[0]),
    pool.query(
      `SELECT m.id, m.title, m.priority, m.status, m.reported_on, u.label AS unit_label
         FROM maintenance m LEFT JOIN units u ON u.id = m.unit_id
        WHERE m.property_id = ? AND m.status <> 'resolved'
        ORDER BY FIELD(m.priority, 'urgent', 'high', 'medium', 'low'), m.reported_on ASC LIMIT 5`,
      [id]
    ).then(([result]) => result),
  ]);

  const totalUnits = units.length;
  const occupied = units.filter((unit) => unit.status === 'occupied').length;
  const notBilled = units.filter((unit) => unit.status === 'not_billed').length;
  const billableUnits = Math.max(0, totalUnits - notBilled);
  const activeLeases = units.filter((unit) => unit.active_lease_id).map((unit) => ({
    id: unit.active_lease_id,
    rent_amount: unit.lease_rent,
    paid_up_to: unit.paid_up_to,
    extra_debt: unit.extra_debt,
    ledger_balance: unit.ledger_balance,
  }));
  const activeHistory = await loadRentHistory(activeLeases.map((lease) => lease.id));
  const todayMonth = monthOf(res.locals.today);
  const outstanding = activeLeases.reduce((sum, lease) => {
    const balance = Number(applyDebtPosition({
      ...lease,
      ledger_balance: Number(lease.ledger_balance) || 0,
      rent_history: activeHistory.get(Number(lease.id)) || [],
    }, todayMonth).ledger_balance) || 0;
    return sum + Math.max(0, balance);
  }, 0);
  const finance = {
    collected_month: Number(financeRows.collected_month) || 0,
    expenses_month: Number(financeRows.expenses_month) || 0,
    outstanding,
  };
  finance.net_month = (finance.collected_month * 100 - finance.expenses_month * 100) / 100;

  res.render('pages/properties/show', {
    pageTitle: property.name, activeNav: 'properties', property, units, finance, maintenance,
    totalUnits, billableUnits, occupied, vacant: units.filter((unit) => unit.status === 'vacant').length,
    notBilled,
    occupancyPct: billableUnits > 0 ? Math.round((occupied / billableUnits) * 100) : 0,
    location: [property.address, property.city, property.region, property.country].filter(Boolean).join(', '),
  });
});

router.get('/properties/:id/edit', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT * FROM properties WHERE id = ?', [id]);
  if (!rows[0]) throw httpError(404, 'Property not found.');
  const property = { ...formValues(rows[0]) };
  res.render('pages/properties/form', {
    pageTitle: 'Edit property', activeNav: 'properties', mode: 'edit',
    property, errors: [], propertyId: id,
  });
});

router.post('/properties/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT * FROM properties WHERE id = ?', [id]);
  if (!rows[0]) throw httpError(404, 'Property not found.');
  const values = formValues(req.body);
  const errors = validate(values);
  if (errors.length) {
    return res.status(422).render('pages/properties/form', {
      pageTitle: 'Edit property', activeNav: 'properties', mode: 'edit',
      property: values, errors, propertyId: id,
    });
  }

  await pool.query(
    'UPDATE properties SET name = ?, address = ?, city = ?, region = ?, country = ?, notes = ? WHERE id = ?',
    [values.name, nullable(values.address), nullable(values.city), nullable(values.region), nullable(values.country), nullable(values.notes, 2000), id]
  );
  await logAudit(req, 'property.updated', 'property', id, `Updated property "${values.name}".`);
  flash(req, 'success', 'Property details were saved.');
  return res.redirect(`/properties/${id}`);
});

router.post('/properties/:id/delete', requirePermission('records.delete'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT * FROM properties WHERE id = ?', [id]);
  const property = rows[0];
  if (!property) throw httpError(404, 'Property not found.');

  const [[refs]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM units WHERE property_id = ?) AS units,
            (SELECT COUNT(*) FROM expenses WHERE property_id = ?) AS expenses,
            (SELECT COUNT(*) FROM maintenance WHERE property_id = ?) AS maintenance,
            (SELECT COUNT(*) FROM rent_payments WHERE property_id = ?) AS payments`,
    [id, id, id, id]
  );
  if (Number(refs.units) > 0) {
    flash(req, 'error', 'This property still has units. Remove its units first so past records stay linked.');
    return res.redirect(`/properties/${id}`);
  }
  if (Number(refs.expenses) + Number(refs.maintenance) + Number(refs.payments) > 0) {
    flash(req, 'error', 'This property still has expense, maintenance or payment records. Keep it so past reports stay complete.');
    return res.redirect(`/properties/${id}`);
  }
  await pool.query('DELETE FROM properties WHERE id = ?', [id]);
  await logAudit(req, 'property.deleted', 'property', id, `Deleted empty property "${property.name}".`);
  flash(req, 'success', `"${property.name}" was deleted.`);
  return res.redirect('/properties');
});

/* ----------------------------- units ----------------------------- */

router.get('/properties/:id/units/new', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT id, name FROM properties WHERE id = ?', [id]);
  const property = rows[0];
  if (!property) throw httpError(404, 'Property not found.');
  const unit = {
    property_id: String(property.id), label: '', unit_type: '', bedrooms: '', bathrooms: '',
    rent_amount: '', status: 'vacant', notes: '',
  };
  return res.render('pages/properties/unit-form', {
    pageTitle: 'Add unit', activeNav: 'properties', mode: 'create', unit, properties: [property], errors: [],
    unitTypes: UNIT_TYPES, occupancyLocked: false, unitId: null, propertyLocked: true,
  });
});

router.post('/properties/:id/units', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Property not found.');
  const [rows] = await pool.query('SELECT id, name FROM properties WHERE id = ?', [id]);
  const property = rows[0];
  if (!property) throw httpError(404, 'Property not found.');
  const values = unitFormValues(req.body);
  values.property_id = String(property.id);
  const checked = validateUnit(values);
  const errors = [...checked.errors];
  if (errors.length) {
    return res.status(422).render('pages/properties/unit-form', {
      pageTitle: 'Add unit', activeNav: 'properties', mode: 'create', unit: values, properties: [property], errors,
      unitTypes: UNIT_TYPES, occupancyLocked: false, unitId: null, propertyLocked: true,
    });
  }

  const status = UNIT_EDITABLE_STATUSES.includes(values.status) ? values.status : 'vacant';
  try {
    const [result] = await pool.query(
      `INSERT INTO units (property_id, label, unit_type, bedrooms, bathrooms, rent_amount, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [property.id, values.label, nullable(values.unit_type, 60), checked.bedrooms, checked.bathrooms,
        (checked.rentCents / 100).toFixed(2), status, nullable(values.notes, 500)]
    );
    await logAudit(req, 'unit.created', 'unit', result.insertId, `Added unit "${values.label}" (${STATUS_LABELS[status]}).`);
    flash(req, 'success', `Unit "${values.label}" was added.`);
    return res.redirect(`/properties/${property.id}`);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(422).render('pages/properties/unit-form', {
        pageTitle: 'Add unit', activeNav: 'properties', mode: 'create', unit: values, properties: [property],
        errors: [{ field: 'label', message: 'This property already has a unit with that name or number.' }],
        unitTypes: UNIT_TYPES, occupancyLocked: false, unitId: null, propertyLocked: true,
      });
    }
    throw error;
  }
});

async function loadPropertyUnit(propertyId, unitId) {
  const [rows] = await pool.query(
    `SELECT u.*, pr.name AS property_name,
            (SELECT COUNT(*) FROM leases l WHERE l.unit_id = u.id AND l.status = 'active') AS active_leases
       FROM units u JOIN properties pr ON pr.id = u.property_id WHERE u.id = ? AND u.property_id = ?`,
    [unitId, propertyId]
  );
  return rows[0] || null;
}

router.get('/properties/:id/units/:unitId/edit', requireAuth, async (req, res) => {
  const propertyId = parseId(req.params.id);
  const unitId = parseId(req.params.unitId);
  if (!propertyId || !unitId) throw httpError(404, 'Unit not found.');
  const row = await loadPropertyUnit(propertyId, unitId);
  if (!row) throw httpError(404, 'Unit not found.');
  const occupancyLocked = Number(row.active_leases) > 0 || row.status === 'occupied';
  return res.render('pages/properties/unit-form', {
    pageTitle: `Edit ${row.label}`, activeNav: 'properties', mode: 'edit', unit: unitFormFromRow(row),
    properties: [{ id: row.property_id, name: row.property_name }], errors: [],
    unitTypes: UNIT_TYPES, occupancyLocked, unitId, propertyLocked: true,
  });
});

router.post('/properties/:id/units/:unitId', requireAuth, async (req, res) => {
  const propertyId = parseId(req.params.id);
  const unitId = parseId(req.params.unitId);
  if (!propertyId || !unitId) throw httpError(404, 'Unit not found.');
  const row = await loadPropertyUnit(propertyId, unitId);
  if (!row) throw httpError(404, 'Unit not found.');
  const occupancyLocked = Number(row.active_leases) > 0 || row.status === 'occupied';
  const values = unitFormValues(req.body);
  values.property_id = String(row.property_id);
  const checked = validateUnit(values, { occupancyLocked });
  if (checked.errors.length) {
    return res.status(422).render('pages/properties/unit-form', {
      pageTitle: `Edit ${row.label}`, activeNav: 'properties', mode: 'edit', unit: values,
      properties: [{ id: row.property_id, name: row.property_name }], errors: checked.errors,
      unitTypes: UNIT_TYPES, occupancyLocked, unitId, propertyLocked: true,
    });
  }

  const status = occupancyLocked ? 'occupied' : (UNIT_EDITABLE_STATUSES.includes(values.status) ? values.status : 'vacant');
  const rent = (checked.rentCents / 100).toFixed(2);
  const todayMonth = monthOf(res.locals.today);
  const connection = await pool.getConnection();
  let syncedLeases = 0;
  try {
    await connection.beginTransaction();
    await connection.query(
      `UPDATE units SET label = ?, unit_type = ?, bedrooms = ?, bathrooms = ?, rent_amount = ?, status = ?, notes = ?
        WHERE id = ?`,
      [values.label, nullable(values.unit_type, 60), checked.bedrooms, checked.bathrooms,
        rent, status, nullable(values.notes, 500), unitId]
    );
    // Keep an active lease in step with the rent the manager just set for the unit.
    const [activeLeases] = await connection.query(
      "SELECT id, status, rent_amount, paid_up_to, extra_debt, ledger_balance FROM leases WHERE unit_id = ? AND status = 'active' FOR UPDATE",
      [unitId]
    );
    for (const lease of activeLeases) {
      if (cents(lease.rent_amount) !== checked.rentCents) {
        await recordRentRate(connection, { leaseId: lease.id, effectiveMonth: todayMonth, rentAmount: Number(rent) });
      }
    }
    const history = await loadRentHistory(activeLeases.map((lease) => lease.id), connection);
    for (const lease of activeLeases) {
      const positioned = applyDebtPosition(
        {
          ...lease,
          rent_amount: Number(rent),
          ledger_balance: Number(lease.ledger_balance) || 0,
          rent_history: history.get(Number(lease.id)) || [],
        },
        todayMonth
      );
      await connection.query(
        'UPDATE leases SET rent_amount = ?, ledger_balance = ?, balance_as_of = ? WHERE id = ?',
        [rent, positioned.ledger_balance, todayMonth, lease.id]
      );
      syncedLeases += 1;
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(422).render('pages/properties/unit-form', {
        pageTitle: `Edit ${row.label}`, activeNav: 'properties', mode: 'edit', unit: values,
        properties: [{ id: row.property_id, name: row.property_name }],
        errors: [{ field: 'label', message: 'This property already has a unit with that name or number.' }],
        unitTypes: UNIT_TYPES, occupancyLocked, unitId, propertyLocked: true,
      });
    }
    throw error;
  } finally {
    connection.release();
  }

  const leaseNote = syncedLeases > 0 ? ' The active lease rent was updated too.' : '';
  await logAudit(req, 'unit.updated', 'unit', unitId,
    `Updated unit "${values.label}" (rent ${rent}).${syncedLeases > 0 ? ` Updated ${syncedLeases} active lease rent and amount owed.` : ''}`);
  flash(req, 'success', `Unit "${values.label}" was saved.${leaseNote}`);
  return res.redirect(`/properties/${row.property_id}`);
});

router.post('/properties/:id/units/:unitId/delete', requirePermission('records.delete'), async (req, res) => {
  const propertyId = parseId(req.params.id);
  const unitId = parseId(req.params.unitId);
  if (!propertyId || !unitId) throw httpError(404, 'Unit not found.');
  const row = await loadPropertyUnit(propertyId, unitId);
  if (!row) throw httpError(404, 'Unit not found.');

  const [[leaseRow]] = await pool.query('SELECT COUNT(*) AS n FROM leases WHERE unit_id = ?', [unitId]);
  if (Number(leaseRow.n) > 0) {
    flash(req, 'error', 'This unit has lease history. It cannot be deleted; edit it instead.');
    return res.redirect(`/properties/${propertyId}/units/${unitId}/edit`);
  }
  await pool.query('DELETE FROM units WHERE id = ?', [unitId]);
  await logAudit(req, 'unit.deleted', 'unit', unitId, `Deleted unit "${row.label}" from property #${propertyId}.`);
  flash(req, 'success', `Unit "${row.label}" was deleted.`);
  return res.redirect(`/properties/${propertyId}`);
});

module.exports = router;
