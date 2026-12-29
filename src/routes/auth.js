'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { pool, mainPool, demoPool, isDemoEnabled, runWithDemo } = require('../db');
const { requireAuth, flash, safeNext } = require('../middleware');
const { logAudit } = require('../services/audit');
const {
  clean, nullable, normEmail, isEmail, passwordProblem, isValidCurrency, isValidTimezone,
  CURRENCIES, TIMEZONES,
} = require('../utils');

const router = express.Router();

// A real-looking bcrypt hash used when the email is unknown, so a failed
// sign-in takes the same time whether the account exists or not.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-for-timing-only', 11);

const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res) => {
    flash(req, 'error', 'Too many password attempts. Wait 15 minutes and try again.');
    res.redirect('/account');
  },
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    flash(req, 'error', 'Too many sign-in attempts. Wait 15 minutes and try again.');
    res.redirect('/login');
  },
});

const setupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).send('Too many setup attempts. Wait 15 minutes and try again.');
  },
});

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => (error ? reject(error) : resolve()));
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((error) => (error ? reject(error) : resolve()));
  });
}

/* ------------------------------- setup ------------------------------- */

router.get('/setup', (req, res) => {
  if (req.app.locals.hasUsers) return res.redirect('/login');
  return res.render('auth/setup', {
    layout: 'layouts/auth',
    pageTitle: 'Set up your portfolio',
    form: { org_name: 'My Property Portfolio', currency: 'TZS', timezone: 'Africa/Dar_es_Salaam' },
    errors: [],
    currencies: CURRENCIES,
    timezones: TIMEZONES,
  });
});

router.post('/setup', setupLimiter, async (req, res) => {
  if (req.app.locals.hasUsers) return res.redirect('/login');

  const form = {
    full_name: clean(req.body.full_name, 120),
    email: normEmail(req.body.email),
    org_name: clean(req.body.org_name, 160),
    currency: clean(req.body.currency, 3).toUpperCase(),
    timezone: clean(req.body.timezone, 64),
  };
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirm_password || '');
  const errors = [];

  if (form.full_name.length < 2) errors.push({ field: 'full_name', message: 'Enter your full name.' });
  if (!isEmail(form.email)) errors.push({ field: 'email', message: 'Enter a valid email address.' });
  if (form.org_name.length < 2) errors.push({ field: 'org_name', message: 'Enter a name for your property portfolio.' });
  if (!isValidCurrency(form.currency)) errors.push({ field: 'currency', message: 'Choose a supported currency.' });
  if (!isValidTimezone(form.timezone)) errors.push({ field: 'timezone', message: 'Choose a supported time zone.' });
  const passwordIssue = passwordProblem(password);
  if (passwordIssue) errors.push({ field: 'password', message: passwordIssue });
  if (password !== confirmPassword) errors.push({ field: 'confirm_password', message: 'The two passwords do not match.' });

  if (errors.length) {
    return res.status(422).render('auth/setup', {
      layout: 'layouts/auth',
      pageTitle: 'Set up your portfolio',
      form,
      errors,
      currencies: CURRENCIES,
      timezones: TIMEZONES,
    });
  }

  const passwordHash = await bcrypt.hash(password, 11);
  const connection = await pool.getConnection();
  let ownerId;
  let alreadyHasOwner = false;
  try {
    await connection.beginTransaction();
    const [[lockRow]] = await connection.query("SELECT GET_LOCK('rent_system_setup', 10) AS got");
    if (Number(lockRow.got) !== 1) throw new Error('Setup is busy. Please try again.');
    const [[countRow]] = await connection.query('SELECT COUNT(*) AS n FROM users');
    if (Number(countRow.n) > 0) {
      alreadyHasOwner = true;
      await connection.rollback();
    } else {
      const [result] = await connection.query(
        "INSERT INTO users (name, email, password_hash, role, is_active) VALUES (?, ?, ?, 'owner', 1)",
        [form.full_name, form.email, passwordHash]
      );
      ownerId = result.insertId;
      await connection.query(
        `UPDATE settings
            SET org_name = ?, currency = ?, timezone = ?, email = ?,
                city = COALESCE(city, 'Arusha'), country = COALESCE(country, 'Tanzania'),
                updated_at = CURRENT_TIMESTAMP
          WHERE id = 1`,
        [form.org_name, form.currency, form.timezone, form.email]
      );
      await connection.commit();
    }
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    await connection.query("SELECT RELEASE_LOCK('rent_system_setup')").catch(() => {});
    connection.release();
  }

  if (alreadyHasOwner) return res.redirect('/login');

  req.app.locals.hasUsers = true;
  await regenerateSession(req);
  req.session.userId = ownerId;
  req.currentUser = { id: ownerId, name: form.full_name, role: 'owner' };
  flash(req, 'success', `Welcome to Rent System, ${form.full_name.split(' ')[0]}. Start by adding your first property.`);
  await saveSession(req);
  await logAudit(req, 'setup.completed', 'user', ownerId, `Admin account and "${form.org_name}" created.`);

  return res.redirect('/dashboard');
});

/* ------------------------------- login ------------------------------- */

router.get('/login', (req, res) => {
  if (!req.app.locals.hasUsers) return res.redirect('/setup');
  if (req.currentUser) return res.redirect('/dashboard');
  return res.render('auth/login', {
    layout: 'layouts/auth',
    pageTitle: 'Sign in',
    form: { email: '' },
    errors: [],
    next: safeNext(req.query.next, ''),
    signedOut: req.query.signed_out === '1',
  });
});

router.post('/login', loginLimiter, async (req, res) => {
  if (!req.app.locals.hasUsers) return res.redirect('/setup');
  const email = normEmail(req.body.email);
  const password = String(req.body.password || '');
  const nextUrl = safeNext(req.body.next, '');
  const renderError = (status, message, field) => res.status(status).render('auth/login', {
    layout: 'layouts/auth',
    pageTitle: 'Sign in',
    form: { email },
    errors: [{ field: field || '', message }],
    next: nextUrl,
    signedOut: false,
  });

  if (!email || !password) return renderError(422, 'Enter your email address and password.', !email ? 'email' : 'password');

  // Real accounts live in the main database. Demo accounts live in the separate demo database.
  const [rows] = await mainPool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
  let user = rows[0];
  let isDemo = false;
  if (!user && isDemoEnabled()) {
    const [demoRows] = await demoPool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
    if (demoRows[0]) {
      user = demoRows[0];
      isDemo = true;
    }
  }
  const passwordOk = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !passwordOk) {
    await logAudit(req, 'auth.login_failed', 'user', null, `Failed sign-in for ${email}.`);
    return renderError(401, 'Email or password is not correct.', 'password');
  }
  if (!Number(user.is_active)) {
    return renderError(403, 'This account is inactive. Ask the portfolio admin to activate it.');
  }

  const destination = safeNext(nextUrl || req.session.returnTo, '/dashboard');
  await regenerateSession(req);
  req.session.userId = user.id;
  req.session.isDemo = isDemo;
  req.session.returnTo = null;
  req.currentUser = { id: user.id, name: user.name, email: user.email, role: user.role };
  flash(req, 'success', isDemo
    ? `Welcome to the demo, ${user.name.split(' ')[0]}. You are viewing sample data only.`
    : `Welcome back, ${user.name.split(' ')[0]}.`);
  await saveSession(req);

  await runWithDemo(isDemo, async () => {
    await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
    await logAudit(req, 'auth.login', 'user', user.id, isDemo ? 'Signed in to the demo workspace.' : 'Signed in.');
  });

  return res.redirect(destination);
});

router.post('/logout', async (req, res) => {
  if (req.session) {
    if (req.currentUser) {
      await logAudit(req, 'auth.logout', 'user', req.currentUser.id, 'Signed out.');
    }
    await new Promise((resolve) => req.session.destroy(() => resolve()));
  }
  res.clearCookie('rentsystem.sid', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
  return res.redirect('/login?signed_out=1');
});

/* ------------------------------ account ------------------------------ */

router.get('/account', requireAuth, (req, res) => {
  res.render('pages/account', {
    pageTitle: 'My account',
    activeNav: 'account',
    errors: [],
    profile: { name: req.currentUser.name, email: req.currentUser.email },
    passwordErrors: [],
  });
});

router.post('/account/profile', requireAuth, async (req, res) => {
  const profile = { name: clean(req.body.name, 120), email: normEmail(req.body.email) };
  const errors = [];
  if (profile.name.length < 2) errors.push({ field: 'name', message: 'Enter your full name.' });
  if (!isEmail(profile.email)) errors.push({ field: 'email', message: 'Enter a valid email address.' });

  if (!errors.length) {
    const [existing] = await pool.query('SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1', [profile.email, req.currentUser.id]);
    if (existing.length) errors.push({ field: 'email', message: 'That email address is already used by another account.' });
  }

  if (errors.length) {
    return res.status(422).render('pages/account', {
      pageTitle: 'My account', activeNav: 'account', errors, profile, passwordErrors: [],
    });
  }

  await pool.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [profile.name, profile.email, req.currentUser.id]);
  await logAudit(req, 'account.profile_updated', 'user', req.currentUser.id, 'Updated own name or email.');
  flash(req, 'success', 'Your profile was updated.');
  return res.redirect('/account');
});

router.post('/account/password', requireAuth, passwordLimiter, async (req, res) => {
  const currentPassword = String(req.body.current_password || '');
  const newPassword = String(req.body.new_password || '');
  const confirmPassword = String(req.body.confirm_password || '');
  const passwordErrors = [];

  const passwordIssue = passwordProblem(newPassword);
  if (passwordIssue) passwordErrors.push({ field: 'new_password', message: passwordIssue.replace('Use a password', 'Use a new password') });
  if (newPassword !== confirmPassword) passwordErrors.push({ field: 'confirm_password', message: 'The two new passwords do not match.' });

  const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [req.currentUser.id]);
  const currentOk = rows[0] ? await bcrypt.compare(currentPassword, rows[0].password_hash) : false;
  if (!currentOk) passwordErrors.unshift({ field: 'current_password', message: 'Your current password is not correct.' });

  if (passwordErrors.length) {
    return res.status(422).render('pages/account', {
      pageTitle: 'My account', activeNav: 'account', errors: [],
      profile: { name: req.currentUser.name, email: req.currentUser.email }, passwordErrors,
    });
  }

  const hash = await bcrypt.hash(newPassword, 11);
  await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.currentUser.id]);
  await logAudit(req, 'account.password_changed', 'user', req.currentUser.id, 'Changed own password.');

  const { id, name, email, role } = req.currentUser;
  await regenerateSession(req);
  req.session.userId = id;
  req.currentUser = { id, name, email, role };
  // Sign out other devices that still use the old password.
  if (req.app.locals.sessionStore && req.app.locals.sessionStore.destroyUserSessions) {
    await req.app.locals.sessionStore.destroyUserSessions(id, req.sessionID).catch(() => {});
  }
  flash(req, 'success', 'Your password was changed.');
  await saveSession(req);
  return res.redirect('/account');
});

module.exports = router;
