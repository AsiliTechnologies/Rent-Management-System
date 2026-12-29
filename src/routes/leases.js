'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const { applyDebtPosition } = require('../services/ledger');
const { recordRentRate, loadRentHistory } = require('../services/rent-history');
const {
  clean, nullable, parseId, parseAmountInput, amountInput, httpError,
  isValidDate, cents, monthOf,
} = require('../utils');

const router = express.Router();

function formValues(body = {}) {
  return {
    tenant_id: String(body.tenant_id || ''),
    unit_id: String(body.unit_id || ''),
    start_date: clean(body.start_date, 10),
    end_date: clean(body.end_date, 10),
    rent_amount: clean(body.rent_amount, 20),
    billing_day: clean(body.billing_day, 2) || '1',
    deposit_amount: clean(body.deposit_amount, 20),
    notes: clean(body.notes, 500),
  };
}

function formFromRow(row) {
  return {
    tenant_id: String(row.tenant_id),
    unit_id: String(row.unit_id),
    start_date: row.start_date || '',
    end_date: row.end_date || '',
    rent_amount: amountInput(row.rent_amount),
    billing_day: String(row.billing_day || 1),
    deposit_amount: amountInput(row.deposit_amount),
    notes: row.notes || '',
  };
}

function validate(values) {
  const errors = [];
  const rentCents = parseAmountInput(values.rent_amount);
  const depositCents = parseAmountInput(values.deposit_amount === '' ? '0' : values.deposit_amount);
  const billingDay = Number(values.billing_day);
  if (!parseId(values.tenant_id)) errors.push({ field: 'tenant_id', message: 'Choose a tenant.' });
  if (!parseId(values.unit_id)) errors.push({ field: 'unit_id', message: 'Choose a unit.' });
  if (!isValidDate(values.start_date)) errors.push({ field: 'start_date', message: 'Enter a valid lease start date.' });
  if (values.end_date && !isValidDate(values.end_date)) errors.push({ field: 'end_date', message: 'Enter a valid lease end date, or leave it empty.' });
  if (isValidDate(values.start_date) && isValidDate(values.end_date) && values.end_date <= values.start_date) {
    errors.push({ field: 'end_date', message: 'The lease end date must be after the start date.' });
  }
  if (rentCents === null || rentCents <= 0) errors.push({ field: 'rent_amount', message: 'Enter a monthly rent greater than zero.' });
  if (!Number.isInteger(billingDay) || billingDay < 1 || billingDay > 28) errors.push({ field: 'billing_day', message: 'Choose a billing day from 1 to 28.' });
  if (depositCents === null) errors.push({ field: 'deposit_amount', message: 'Enter a valid deposit amount, or 0.' });
  return { errors, rentCents, depositCents, billingDay };
}

async function loadOptions(conn = pool) {
  const [tenants, units] = await Promise.all([
    conn.query('SELECT id, full_name, phone FROM tenants ORDER BY full_name').then(([rows]) => rows),
    conn.query(
      `SELECT u.id, u.property_id, u.label, u.unit_type, u.rent_amount, u.status,
              pr.name AS property_name, pr.city AS property_city
         FROM units u JOIN properties pr ON pr.id = u.property_id
        WHERE u.status = 'vacant'
          AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.unit_id = u.id AND l.status = 'active')
        ORDER BY pr.name, u.label`
    ).then(([rows]) => rows),
  ]);
  return { tenants, units };
}

function renderForm(res, { mode, values, errors, tenants, units, leaseId = null, invoicesCount = 0 }) {
  return res.status(errors && errors.length ? 422 : 200).render('pages/leases/form', {
    pageTitle: mode === 'create' ? 'Start a lease' : 'Edit lease',
    activeNav: 'tenants', mode, lease: values, errors: errors || [], tenants, units, leaseId, invoicesCount,
  });
}

// Leases live on each tenant page. Keep this path as a short redirect for old links.
router.get('/leases', requireAuth, (req, res) => res.redirect('/tenants'));

router.get('/leases/new', requireAuth, async (req, res) => {
  const { tenants, units } = await loadOptions();
  const tenantId = parseId(req.query.tenant_id);
  const unitId = parseId(req.query.unit_id);
  const selectedUnit = units.find((unit) => unit.id === unitId);
  const values = {
    tenant_id: tenantId && tenants.some((t) => t.id === tenantId) ? String(tenantId) : '',
    unit_id: selectedUnit ? String(selectedUnit.id) : '',
    start_date: res.locals.today,
    end_date: '',
    rent_amount: selectedUnit ? amountInput(selectedUnit.rent_amount) : '',
    billing_day: '1',
    deposit_amount: '',
    notes: '',
  };
  return renderForm(res, { mode: 'create', values, errors: [], tenants, units });
});

router.post('/leases', requireAuth, async (req, res) => {
  const values = formValues(req.body);
  const checked = validate(values);
  const { tenants } = await loadOptions();

  if (!checked.errors.length) {
    const connection = await pool.getConnection();
    let leaseId;
    try {
      await connection.beginTransaction();
      const tenantId = Number(values.tenant_id);
      const unitId = Number(values.unit_id);
      const [[tenantRow]] = await connection.query('SELECT id FROM tenants WHERE id = ?', [tenantId]);
      if (!tenantRow) throw httpError(422, 'The selected tenant no longer exists.');
      const [[unitRow]] = await connection.query('SELECT * FROM units WHERE id = ? FOR UPDATE', [unitId]);
      if (!unitRow) throw httpError(422, 'The selected unit no longer exists.');
      const [[activeRow]] = await connection.query("SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active'", [unitId]);
      if (unitRow.status !== 'vacant' || Number(activeRow.n) > 0) {
        throw httpError(422, 'That unit is no longer available. Choose another vacant unit.');
      }
      const startMonth = values.start_date.slice(0, 7);
      const [result] = await connection.query(
        `INSERT INTO leases (tenant_id, unit_id, start_date, end_date, rent_amount, billing_day, deposit_amount, status, notes, ledger_balance, paid_up_to, balance_as_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?)`,
        [tenantId, unitId, values.start_date, values.end_date || null, (checked.rentCents / 100).toFixed(2),
          checked.billingDay, (checked.depositCents / 100).toFixed(2), nullable(values.notes, 500), startMonth, startMonth]
      );
      leaseId = result.insertId;
      await recordRentRate(connection, { leaseId, effectiveMonth: startMonth, rentAmount: checked.rentCents / 100 });
      await connection.query("UPDATE units SET status = 'occupied' WHERE id = ?", [unitId]);
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      if (error.status === 422) {
        const options = await loadOptions();
        return renderForm(res, { mode: 'create', values, errors: [error.message], ...options });
      }
      throw error;
    } finally {
      connection.release();
    }

    await logAudit(req, 'lease.started', 'lease', leaseId,
      `Started lease for tenant #${values.tenant_id} in unit #${values.unit_id} at ${values.rent_amount}.`);
    flash(req, 'success', 'Lease started. The room now shows in the rent ledger.');
    return res.redirect(`/tenants/${values.tenant_id}`);
  }

  return renderForm(res, { mode: 'create', values, errors: checked.errors, tenants, units: (await loadOptions()).units });
});

router.get('/leases/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const [[leaseRow]] = await pool.query('SELECT id, tenant_id, status FROM leases WHERE id = ?', [id]);
  if (!leaseRow) throw httpError(404, 'Lease not found.');
  const leaseQuery = leaseRow.status === 'active' ? '' : `?lease=${leaseRow.id}`;
  return res.redirect(`/tenants/${leaseRow.tenant_id}${leaseQuery}`);
});

router.get('/leases/:id/edit', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const [rows] = await pool.query('SELECT * FROM leases WHERE id = ?', [id]);
  const lease = rows[0];
  if (!lease) throw httpError(404, 'Lease not found.');
  const [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM rent_payments WHERE lease_id = ?', [id]);
  const invoicesCount = Number(countRow.n) || 0;
  const options = await loadOptions();
  const tenants = invoicesCount > 0
    ? await pool.query('SELECT id, full_name, phone FROM tenants WHERE id = ?', [lease.tenant_id]).then(([r]) => r)
    : options.tenants;
  const units = options.units.filter((unit) => unit.id !== lease.unit_id);
  if (invoicesCount === 0) {
    const [currentRows] = await pool.query(
      `SELECT u.id, u.property_id, u.label, u.unit_type, u.rent_amount, u.status,
              pr.name AS property_name, pr.city AS property_city
         FROM units u JOIN properties pr ON pr.id = u.property_id WHERE u.id = ?`,
      [lease.unit_id]
    );
    if (currentRows[0]) units.unshift(currentRows[0]);
  } else {
    const [currentRows] = await pool.query(
      `SELECT u.id, u.property_id, u.label, u.unit_type, u.rent_amount, u.status,
              pr.name AS property_name, pr.city AS property_city
         FROM units u JOIN properties pr ON pr.id = u.property_id WHERE u.id = ?`,
      [lease.unit_id]
    );
    units.unshift(...currentRows);
  }
  return renderForm(res, {
    mode: 'edit', values: formFromRow(lease), errors: [], tenants, units, leaseId: id, invoicesCount,
  });
});

router.post('/leases/:id', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const values = formValues(req.body);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[existing]] = await connection.query('SELECT * FROM leases WHERE id = ? FOR UPDATE', [id]);
    if (!existing) throw httpError(404, 'Lease not found.');
    const [[countRow]] = await connection.query('SELECT COUNT(*) AS n FROM rent_payments WHERE lease_id = ?', [id]);
    const invoicesCount = Number(countRow.n) || 0;

    // Once a rent payment exists, the tenant and unit are locked to protect the ledger.
    if (invoicesCount > 0) {
      values.tenant_id = String(existing.tenant_id);
      values.unit_id = String(existing.unit_id);
    }
    const checked = validate(values);
    if (checked.errors.length) throw httpError(422, checked.errors[0]);

    const tenantId = Number(values.tenant_id);
    const unitId = Number(values.unit_id);
    const [[tenantRow]] = await connection.query('SELECT id FROM tenants WHERE id = ?', [tenantId]);
    if (!tenantRow) throw httpError(422, 'The selected tenant no longer exists.');

    if (unitId !== existing.unit_id) {
      const [[targetUnit]] = await connection.query('SELECT * FROM units WHERE id = ? FOR UPDATE', [unitId]);
      if (!targetUnit) throw httpError(422, 'The selected unit no longer exists.');
      const [[activeRow]] = await connection.query("SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active'", [unitId]);
      if (targetUnit.status !== 'vacant' || Number(activeRow.n) > 0) {
        throw httpError(422, 'That unit is not available. Choose a vacant unit.');
      }
      if (existing.status === 'active') {
        await connection.query("UPDATE units SET status = 'occupied' WHERE id = ?", [unitId]);
        const [[otherActive]] = await connection.query(
          "SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active' AND id <> ?", [existing.unit_id, id]
        );
        if (Number(otherActive.n) === 0) {
          await connection.query("UPDATE units SET status = 'vacant' WHERE id = ?", [existing.unit_id]);
        }
      }
    }

    const nextEndDate = values.end_date || null;
    const endedEarly = existing.status === 'active' && nextEndDate && nextEndDate <= res.locals.today;
    const nextRent = (checked.rentCents / 100).toFixed(2);
    const todayMonth = monthOf(res.locals.today);
    const rentChanged = cents(existing.rent_amount) !== checked.rentCents;
    await connection.query(
      `UPDATE leases SET tenant_id = ?, unit_id = ?, start_date = ?, end_date = ?, rent_amount = ?, billing_day = ?,
              deposit_amount = ?, notes = ?${endedEarly ? ", status = 'ended'" : ''} WHERE id = ?`,
      [tenantId, unitId, values.start_date, nextEndDate, nextRent, checked.billingDay,
        (checked.depositCents / 100).toFixed(2), nullable(values.notes, 500), id]
    );
    if (rentChanged) {
      // The new rent starts this month. Earlier months keep the rent they had.
      const startMonth = monthOf(values.start_date);
      const effectiveMonth = todayMonth > startMonth ? todayMonth : startMonth;
      await recordRentRate(connection, { leaseId: id, effectiveMonth, rentAmount: checked.rentCents / 100 });
    }
    if (existing.status === 'active') {
      // Keep the stored amount owed in step with the new rent and rent history,
      // and store the final figure when this edit ends the lease.
      const history = await loadRentHistory([id], connection);
      const positioned = applyDebtPosition({
        status: 'active',
        rent_amount: Number(nextRent),
        paid_up_to: existing.paid_up_to,
        extra_debt: Number(existing.extra_debt) || 0,
        ledger_balance: Number(existing.ledger_balance) || 0,
        rent_history: history.get(Number(id)) || [],
      }, todayMonth);
      await connection.query(
        'UPDATE leases SET ledger_balance = ?, balance_as_of = ? WHERE id = ?',
        [positioned.ledger_balance, todayMonth, id]
      );
    }
    if (endedEarly) {
      const [[otherActive]] = await connection.query(
        "SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active' AND id <> ?", [unitId, id]
      );
      if (Number(otherActive.n) === 0) await connection.query("UPDATE units SET status = 'vacant' WHERE id = ?", [unitId]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.status === 422 || error.status === 404) {
      const options = await loadOptions();
      const [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM rent_payments WHERE lease_id = ?', [id]).catch(() => [[{ n: 0 }]]);
      const invoicesCount = Number(countRow.n) || 0;
      let { tenants, units } = options;
      const [[currentLease]] = await pool.query('SELECT tenant_id, unit_id FROM leases WHERE id = ?', [id]);
      if (invoicesCount > 0 && currentLease) {
        const [tenantRows] = await pool.query('SELECT id, full_name, phone FROM tenants WHERE id = ?', [currentLease.tenant_id]);
        tenants = tenantRows;
        units = await pool.query(
          `SELECT u.id, u.property_id, u.label, u.unit_type, u.rent_amount, u.status,
                  pr.name AS property_name, pr.city AS property_city
             FROM units u JOIN properties pr ON pr.id = u.property_id WHERE u.id = ?`,
          [currentLease.unit_id]
        ).then(([r]) => r);
        values.tenant_id = String(currentLease.tenant_id);
        values.unit_id = String(currentLease.unit_id);
      } else if (currentLease) {
        const [currentRows] = await pool.query(
          `SELECT u.id, u.property_id, u.label, u.unit_type, u.rent_amount, u.status,
                  pr.name AS property_name, pr.city AS property_city
             FROM units u JOIN properties pr ON pr.id = u.property_id WHERE u.id = ?`,
          [currentLease.unit_id]
        );
        if (currentRows[0] && !units.some((unit) => unit.id === currentRows[0].id)) units.unshift(currentRows[0]);
      }
      return renderForm(res, {
        mode: 'edit', values, errors: [error.message], tenants, units, leaseId: id, invoicesCount,
      });
    }
    throw error;
  } finally {
    connection.release();
  }

  await logAudit(req, 'lease.updated', 'lease', id, 'Updated lease terms, dates or unit.');
  flash(req, 'success', 'Lease details were saved.');
  return res.redirect(`/tenants/${tenantId}`);
});

router.post('/leases/:id/end', requireAuth, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const endDate = clean(req.body.end_date, 10) || res.locals.today;
  const reason = clean(req.body.ended_reason, 255);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[lease]] = await connection.query('SELECT * FROM leases WHERE id = ? FOR UPDATE', [id]);
    if (!lease) throw httpError(404, 'Lease not found.');
    if (lease.status !== 'active') throw httpError(422, 'This lease has already ended.');
    if (!isValidDate(endDate)) throw httpError(422, 'Enter a valid end date.');
    if (endDate < lease.start_date) throw httpError(422, 'The end date cannot be before the lease start date.');
    if (endDate > res.locals.today) throw httpError(422, 'The end date cannot be in the future. To plan a future end, edit the lease end date instead.');

    const todayMonth = monthOf(res.locals.today);
    const history = await loadRentHistory([lease.id], connection);
    const finalPosition = applyDebtPosition({
      status: 'active',
      rent_amount: Number(lease.rent_amount) || 0,
      paid_up_to: lease.paid_up_to,
      extra_debt: Number(lease.extra_debt) || 0,
      ledger_balance: Number(lease.ledger_balance) || 0,
      rent_history: history.get(Number(lease.id)) || [],
    }, todayMonth);
    await connection.query(
      "UPDATE leases SET status = 'ended', end_date = ?, ended_reason = ?, ledger_balance = ?, balance_as_of = ? WHERE id = ?",
      [endDate, nullable(reason, 255), finalPosition.ledger_balance, todayMonth, id]
    );
    const [[otherActive]] = await connection.query(
      "SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active' AND id <> ?", [lease.unit_id, id]
    );
    if (Number(otherActive.n) === 0) {
      await connection.query("UPDATE units SET status = 'vacant', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [lease.unit_id]);
    }
    await connection.commit();
    await logAudit(req, 'lease.ended', 'lease', id, `Ended lease on ${endDate}${reason ? `: ${reason}` : '.'}`);
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.status === 422 || error.status === 404) {
      const [[row]] = await pool.query('SELECT tenant_id FROM leases WHERE id = ?', [id]);
      flash(req, 'error', error.message);
      return res.redirect(row ? `/tenants/${row.tenant_id}` : '/tenants');
    }
    throw error;
  } finally {
    connection.release();
  }

  flash(req, 'success', 'Lease ended. The unit is available again. Any unpaid invoices stay on record.');
  return res.redirect(`/tenants/${lease.tenant_id}`);
});

router.post('/leases/:id/delete', requirePermission('records.delete'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Lease not found.');
  const connection = await pool.getConnection();
  let unitId = null;
  try {
    await connection.beginTransaction();
    const [[lease]] = await connection.query('SELECT * FROM leases WHERE id = ? FOR UPDATE', [id]);
    if (!lease) throw httpError(404, 'Lease not found.');
    const [[paymentRow]] = await connection.query('SELECT COUNT(*) AS n FROM rent_payments WHERE lease_id = ?', [id]);
    if (Number(paymentRow.n) > 0) throw httpError(422, 'This lease has rent payments. It cannot be deleted.');
    await connection.query('DELETE FROM leases WHERE id = ?', [id]);
    if (lease.status === 'active') {
      const [[otherActive]] = await connection.query(
        "SELECT COUNT(*) AS n FROM leases WHERE unit_id = ? AND status = 'active' AND id <> ?", [lease.unit_id, id]
      );
      if (Number(otherActive.n) === 0) {
        await connection.query("UPDATE units SET status = 'vacant' WHERE id = ?", [lease.unit_id]);
      }
    }
    unitId = lease.unit_id;
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.status === 422 || error.status === 404) {
      const [[row]] = await pool.query('SELECT tenant_id FROM leases WHERE id = ?', [id]);
      flash(req, 'error', error.message);
      return res.redirect(row ? `/tenants/${row.tenant_id}` : '/tenants');
    }
    throw error;
  } finally {
    connection.release();
  }
  await logAudit(req, 'lease.deleted', 'lease', id, `Deleted lease #${id} (unit #${unitId}) with no rent payments.`);
  flash(req, 'success', 'Lease was deleted.');
  return res.redirect('/tenants');
});

module.exports = router;
