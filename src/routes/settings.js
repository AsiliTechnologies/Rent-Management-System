'use strict';

const express = require('express');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const {
  clean, nullable, isEmail, isValidCurrency, isValidTimezone, parseId, parsePage, paginate,
  CURRENCIES, TIMEZONES,
} = require('../utils');

const router = express.Router();

function settingsForm(body = {}, current = {}) {
  return {
    org_name: clean(body.org_name, 160),
    phone: clean(body.phone, 40),
    email: clean(body.email, 160),
    address: clean(body.address, 255),
    city: clean(body.city, 100),
    country: clean(body.country, 100),
    currency: clean(body.currency, 3).toUpperCase(),
    timezone: clean(body.timezone, 64),
    invoice_prefix: clean(body.invoice_prefix, 12).toUpperCase(),
    receipt_prefix: clean(body.receipt_prefix, 12).toUpperCase(),
    payment_instructions: clean(body.payment_instructions, 2000),
    receipt_note: clean(body.receipt_note, 255),
    _fallback: current,
  };
}

function validate(values) {
  const errors = [];
  if (values.org_name.length < 2) errors.push({ field: 'org_name', message: 'Enter the portfolio or business name.' });
  if (values.email && !isEmail(values.email)) errors.push({ field: 'email', message: 'Enter a valid email address, or leave it empty.' });
  if (!isValidCurrency(values.currency)) errors.push({ field: 'currency', message: 'Choose a supported currency.' });
  if (!isValidTimezone(values.timezone)) errors.push({ field: 'timezone', message: 'Choose a supported time zone.' });
  if (!/^[A-Z0-9]{2,12}$/.test(values.invoice_prefix)) errors.push({ field: 'invoice_prefix', message: 'Invoice prefix must be 2 to 12 letters or numbers.' });
  if (!/^[A-Z0-9]{2,12}$/.test(values.receipt_prefix)) errors.push({ field: 'receipt_prefix', message: 'Receipt prefix must be 2 to 12 letters or numbers.' });
  return errors;
}

router.get('/settings', requireAuth, requirePermission('settings.manage'), (req, res) => {
  res.render('pages/settings/index', {
    pageTitle: 'Settings', activeNav: 'settings', settingsForm: settingsForm(req.settings),
    errors: [], currencies: CURRENCIES, timezones: TIMEZONES,
  });
});

router.post('/settings', requireAuth, requirePermission('settings.manage'), async (req, res) => {
  const values = settingsForm(req.body, req.settings);
  const errors = validate(values);
  if (errors.length) {
    return res.status(422).render('pages/settings/index', {
      pageTitle: 'Settings', activeNav: 'settings', settingsForm: values, errors,
      currencies: CURRENCIES, timezones: TIMEZONES,
    });
  }

  await pool.query(
    `UPDATE settings SET org_name = ?, phone = ?, email = ?, address = ?, city = ?, country = ?, currency = ?,
            timezone = ?, invoice_prefix = ?, receipt_prefix = ?, payment_instructions = ?, receipt_note = ?
      WHERE id = 1`,
    [values.org_name, nullable(values.phone, 40), nullable(values.email) ? values.email.toLowerCase() : null,
      nullable(values.address, 255), nullable(values.city, 100), nullable(values.country, 100), values.currency,
      values.timezone, values.invoice_prefix, values.receipt_prefix, nullable(values.payment_instructions, 2000),
      nullable(values.receipt_note, 255)]
  );
  await logAudit(req, 'settings.updated', 'settings', 1, `Updated portfolio settings for "${values.org_name}" (${values.currency}).`);
  flash(req, 'success', 'Settings were saved.');
  return res.redirect('/settings');
});

router.get('/activity', requireAuth, requirePermission('settings.manage'), async (req, res) => {
  const page = parsePage(req.query.page);
  const perPage = 25;
  const [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM audit_logs');
  const pager = paginate(Number(countRow.n), page, perPage);
  const [logs] = await pool.query(
    `SELECT a.*, u.name AS current_name, u.role AS user_role
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
      ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    [perPage, pager.offset]
  );
  res.render('pages/activity', { pageTitle: 'Activity log', activeNav: 'activity', logs, pager });
});

router.post('/activity/clear', requireAuth, requirePermission('settings.manage'), async (req, res) => {
  const [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM audit_logs');
  const removed = Number(countRow.n);
  await pool.query('DELETE FROM audit_logs');
  await logAudit(req, 'activity_log.cleared', 'settings', null, `Cleared the activity log (${removed} entries removed).`);
  flash(req, 'success', `The activity log was cleared (${removed} entries removed).`);
  return res.redirect('/activity');
});

module.exports = router;
