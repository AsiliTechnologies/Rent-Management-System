'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const layouts = require('express-ejs-layouts');
const { pool, mainPool, runWithDemo, isDemoEnabled } = require('./db');
const { DEMO_LOGIN } = require('./services/demo-seed');
const { csrfProtection, flash } = require('./middleware');
const permissions = require('./permissions');
const { icon } = require('./icons');
const { MySQLSessionStore } = require('./session-store');
const utils = require('./utils');

// Use the app version plus the newest file time in public/, so a new deploy
// gives browsers fresh CSS and JS without a manual version bump.
function computeAssetVersion() {
  const version = require('../package.json').version;
  const publicDir = path.join(__dirname, '..', 'public');
  let newest = 0;
  try {
    for (const entry of fs.readdirSync(publicDir, { recursive: true })) {
      const full = path.join(publicDir, entry);
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.mtimeMs > newest) newest = stat.mtimeMs;
    }
  } catch (error) {
    // Keep the plain version if public files cannot be read.
  }
  return newest > 0 ? `${version}-${Math.round(newest).toString(36)}` : version;
}

const ASSET_VERSION = computeAssetVersion();

const DEFAULT_SETTINGS = {
  org_name: 'My Property Portfolio',
  phone: null, email: null, address: null, city: 'Arusha', country: 'Tanzania',
  currency: 'TZS', timezone: 'Africa/Dar_es_Salaam',
  invoice_prefix: 'INV', receipt_prefix: 'RCP',
  payment_instructions: null, receipt_note: null,
};

// Pick the page guide for the current URL. Empty means no guide on this page.
function tourKeyFor(pathname) {
  if (pathname === '/dashboard') return 'dashboard';
  if (pathname === '/properties') return 'properties';
  if (pathname === '/properties/new') return 'property-new';
  if (/^\/properties\/\d+$/.test(pathname)) return 'property';
  if (pathname === '/leases/new' || /^\/leases\/\d+\/edit$/.test(pathname)) return 'lease-new';
  if (pathname === '/tenants') return 'ledger';
  if (/^\/tenants\/\d+$/.test(pathname)) return 'room';
  if (pathname === '/ledger/payments/new') return 'payment';
  if (pathname === '/reports') return 'reports';
  return '';
}

async function loadContext(req, res, next) {
  try {
    const [settingRows] = await pool.query('SELECT * FROM settings WHERE id = 1');
    const settings = { ...DEFAULT_SETTINGS, ...(settingRows[0] || {}) };
    if (!settings.city) settings.city = DEFAULT_SETTINGS.city;
    if (!settings.country) settings.country = DEFAULT_SETTINGS.country;
    req.settings = settings;

    if (req.session.userId) {
      const [userRows] = await pool.query(
        'SELECT id, name, email, role, permissions, is_active, last_login_at, created_at FROM users WHERE id = ?',
        [req.session.userId]
      );
      const user = userRows[0];
      if (user && Number(user.is_active)) {
        req.currentUser = user;
      } else {
        delete req.session.userId;
        delete req.session.isDemo;
        if (user) flash(req, 'error', 'Your account is inactive. Ask the portfolio admin to activate it.');
      }
    }

    const today = utils.todayInTz(settings.timezone);
    res.locals.settings = settings;
    res.locals.isDemo = Boolean(req.session && req.session.isDemo);
    res.locals.demoLogin = isDemoEnabled() ? DEMO_LOGIN : null;
    res.locals.currentUser = req.currentUser || null;
    res.locals.isOwner = Boolean(req.currentUser && req.currentUser.role === 'owner');
    res.locals.currentRoleLabel = req.currentUser ? (req.currentUser.role === 'owner' ? 'Admin' : 'Manager') : '';
    res.locals.can = (key) => permissions.userCan(req.currentUser, key);
    res.locals.PERMISSION_LIST = permissions.PERMISSIONS;
    res.locals.currentPath = req.path;
    res.locals.tourKey = req.currentUser ? tourKeyFor(req.path) : '';
    res.locals.activeNav = '';
    res.locals.pageTitle = '';
    res.locals.today = today;
    res.locals.todayLabel = utils.todayLabel(today);
    res.locals.assetVersion = ASSET_VERSION;

    res.locals.icon = icon;
    res.locals.money = (value) => utils.formatMoney(value, settings.currency);
    res.locals.fmtDate = utils.formatDate;
    res.locals.fmtDateTime = utils.formatDateTime;
    res.locals.monthLabel = utils.monthLabel;
    res.locals.amountInput = utils.amountInput;
    res.locals.badgeTone = utils.badgeTone;
    res.locals.initials = utils.initials;
    res.locals.truncate = utils.truncate;
    res.locals.STATUS_LABELS = utils.STATUS_LABELS;
    res.locals.UNIT_STATUSES = utils.UNIT_STATUSES;
    res.locals.unitAvailabilityText = utils.unitAvailabilityText;
    res.locals.METHOD_LABELS = utils.METHOD_LABELS;
    res.locals.PRIORITY_LABELS = utils.PRIORITY_LABELS;
    res.locals.MAINTENANCE_STATUS = utils.MAINTENANCE_STATUS;
    res.locals.PAYMENT_METHODS = utils.PAYMENT_METHODS;
    res.locals.UNIT_TYPES = utils.UNIT_TYPES;
    res.locals.EXPENSE_CATEGORIES = utils.EXPENSE_CATEGORIES;

    res.locals.flash = Array.isArray(req.session.flash) ? req.session.flash : [];
    if (req.session.flash) delete req.session.flash;

    res.locals.fieldError = (errors, field) => {
      if (!Array.isArray(errors)) return null;
      const hit = errors.find((item) => item && typeof item === 'object' && item.field === field);
      return hit ? hit.message : null;
    };

    res.locals.urlWith = (overrides = {}) => {
      const merged = { ...req.query, ...overrides };
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(merged)) {
        if (value === undefined || value === null || value === '') continue;
        params.set(key, String(value));
      }
      const query = params.toString();
      return `${req.path}${query ? `?${query}` : ''}`;
    };

    return next();
  } catch (error) {
    return next(error);
  }
}

// Production must use a strong, fixed session secret.
function validateSessionSecret(configuredSecret, isProduction) {
  if (isProduction && String(configuredSecret || '').length < 32) {
    throw new Error('SESSION_SECRET must be set to a long random value (at least 32 characters) in production. Add it in the hosting environment variables, then restart the app.');
  }
}

async function createApp() {
  const isProduction = process.env.NODE_ENV === 'production';
  const app = express();

  if (isProduction) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(layouts);
  app.set('layout', 'layouts/app');
  app.set('layout extractScripts', false);
  app.set('layout extractStyles', false);

  const [[userCountRow]] = await pool.query('SELECT COUNT(*) AS n FROM users');
  app.locals.hasUsers = Number(userCountRow.n) > 0;

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        fontSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        upgradeInsecureRequests: isProduction ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    ...(isProduction ? {} : { strictTransportSecurity: false }),
  }));

  app.use(express.static(path.join(__dirname, '..', 'public'), {
    maxAge: isProduction ? '1h' : 0,
  }));

  app.get('/healthz', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, app: 'rent-system', time: new Date().toISOString() });
    } catch (error) {
      res.status(503).json({ ok: false, app: 'rent-system' });
    }
  });

  app.use(express.urlencoded({ extended: false, limit: '200kb', parameterLimit: 100 }));

  const configuredSecret = process.env.SESSION_SECRET || '';
  validateSessionSecret(configuredSecret, isProduction);
  if (configuredSecret && configuredSecret.length < 32) {
    console.warn('[session] SESSION_SECRET is short. Use at least 32 random characters in production.');
  }
  const secret = configuredSecret || crypto.randomBytes(48).toString('hex');
  if (!configuredSecret) {
    console.warn('[session] SESSION_SECRET is not set. Using a random secret; sessions end when the app restarts.');
  }

  // Sessions always live in the main database, also for demo visitors.
  const sessionStore = new MySQLSessionStore(mainPool, { ttlMs: 7 * 24 * 60 * 60 * 1000 });
  await sessionStore.ensureTable();

  app.use(session({
    name: 'rentsystem.sid',
    secret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    proxy: isProduction,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction ? 'auto' : false,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  }));

  // A demo session reads and writes only the separate demo database.
  app.use((req, res, next) => {
    if (req.session && req.session.isDemo && !isDemoEnabled()) {
      delete req.session.userId;
      delete req.session.isDemo;
      flash(req, 'error', 'The demo is not available right now. Sign in with your own account.');
    }
    return runWithDemo(Boolean(req.session && req.session.isDemo), () => next());
  });

  app.use(loadContext);
  // Private pages must not be kept by browsers or shared caches after sign-out.
  app.use((req, res, next) => {
    if (req.currentUser) res.setHeader('Cache-Control', 'no-store');
    return next();
  });
  app.use(csrfProtection);

  // Demo visitors can explore records but cannot change sign-in or team details.
  app.use((req, res, next) => {
    if (!req.session || !req.session.isDemo) return next();
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (['/account', '/team', '/setup'].some((start) => req.path === start || req.path.startsWith(`${start}/`))) {
      flash(req, 'info', 'The demo locks sign-in and team changes so every visitor can explore it.');
      return res.redirect(req.path.startsWith('/team') ? '/team' : '/account');
    }
    return next();
  });

  // Capability check: owners pass always; managers need the matching permission.
  app.use((req, res, next) => {
    if (!req.currentUser) return next();
    const required = permissions.requiredPermission(req.method, req.path);
    if (!required) return next();
    const keys = Array.isArray(required) ? required : [required];
    if (keys.some((key) => permissions.userCan(req.currentUser, key))) return next();
    const label = keys.map((key) => {
      const item = permissions.permissionByKey(key);
      return item ? item.label : key;
    }).join(' or ');
    return res.status(403).render('pages/error', {
      layout: 'layouts/app',
      pageTitle: 'Permission denied',
      activeNav: '',
      statusCode: 403,
      errorTitle: 'Permission needed',
      errorMessage: `Your role does not include “${label}”. Ask an admin to give you this access on the Team page.`,
      showBack: true,
    });
  });

  // First run: no account exists yet, so every route leads to setup.
  app.use((req, res, next) => {
    if (!req.app.locals.hasUsers && req.path !== '/setup') return res.redirect('/setup');
    return next();
  });

  app.get('/', (req, res) => {
    if (!req.app.locals.hasUsers) return res.redirect('/setup');
    return res.redirect(req.currentUser ? '/dashboard' : '/login');
  });

  app.use(require('./routes/auth'));
  app.use(require('./routes/dashboard'));
  app.use(require('./routes/properties'));
  app.use(require('./routes/tenants'));
  app.use(require('./routes/leases'));
  app.use(require('./routes/ledger'));
  app.use(require('./routes/maintenance'));
  app.use(require('./routes/reports'));
  app.use(require('./routes/team'));
  app.use(require('./routes/settings'));

  // 404
  app.use((req, res) => {
    const loggedIn = Boolean(req.currentUser);
    res.status(404).render('pages/error', {
      layout: loggedIn ? 'layouts/app' : 'layouts/auth',
      pageTitle: 'Page not found',
      activeNav: '',
      statusCode: 404,
      errorTitle: 'Page not found',
      errorMessage: 'The page you asked for does not exist or was moved. Check the address, or go back to the dashboard.',
      showBack: loggedIn,
    });
  });

  // Error handler
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const rawStatus = Number(error.status || error.statusCode);
    const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    if (status >= 500) console.error('[error]', error);

    let title = 'Something went wrong';
    if (status === 403) title = 'Request blocked';
    else if (status === 404) title = 'Page not found';
    else if (status === 422) title = 'Check your input';
    else if (status === 429) title = 'Too many requests';

    let message;
    if (status < 500) {
      message = error.message || 'The request could not be completed. Go back and try again.';
    } else if (isProduction) {
      message = 'Something went wrong on our side. Wait a moment and try again. If it continues, check the Hostinger runtime log.';
    } else {
      message = error.message || 'Unexpected server error.';
    }

    const loggedIn = Boolean(req.currentUser);
    return res.status(status).render('pages/error', {
      layout: loggedIn ? 'layouts/app' : 'layouts/auth',
      pageTitle: title,
      activeNav: '',
      statusCode: status,
      errorTitle: title,
      errorMessage: message,
      showBack: loggedIn,
    });
  });

  app.locals.sessionStore = sessionStore;
  return app;
}

module.exports = { createApp, validateSessionSecret };
