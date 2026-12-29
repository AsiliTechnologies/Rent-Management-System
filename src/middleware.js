'use strict';

const crypto = require('node:crypto');
const { userCan, permissionByKey } = require('./permissions');

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function flash(req, type, message) {
  if (!req.session) return;
  if (!Array.isArray(req.session.flash)) req.session.flash = [];
  req.session.flash.push({ type, message });
}

/** Safe post-login redirect: local paths only, never another site. */
function safeNext(value, fallback = '/dashboard') {
  if (typeof value !== 'string') return fallback;
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return fallback;
  }
  // Reject control characters, backslashes, and paths that could point to another host.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return fallback;
  if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.includes('://')) return fallback;
  return value;
}

function csrfProtection(req, res, next) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  res.locals.csrfToken = req.session.csrfToken;

  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const token = req.body && req.body._csrf;
  if (!safeEqual(token, req.session.csrfToken)) {
    const error = new Error('Your security token expired. Go back, refresh the page, and try again.');
    error.status = 403;
    return next(error);
  }
  return next();
}

function requireAuth(req, res, next) {
  if (req.currentUser) return next();
  if (req.method === 'GET') {
    req.session.returnTo = safeNext(req.originalUrl, '/dashboard');
  }
  flash(req, 'info', 'Please sign in to continue.');
  return res.redirect('/login');
}

function permissionDenied(res, key) {
  const item = permissionByKey(key);
  const label = item ? item.label : key;
  return res.status(403).render('pages/error', {
    layout: 'layouts/app',
    pageTitle: 'Permission denied',
    activeNav: '',
    statusCode: 403,
    errorTitle: 'Permission needed',
    errorMessage: `Your role does not include “${label}”. Ask an admin to give you this access on the Team page.`,
    showBack: true,
  });
}

// Allow owners and any manager who has this capability.
function requirePermission(key) {
  return function permissionGuard(req, res, next) {
    if (!req.currentUser) return res.redirect('/login');
    if (userCan(req.currentUser, key)) return next();
    return permissionDenied(res, key);
  };
}

module.exports = {
  csrfProtection, requireAuth, requirePermission, permissionDenied, flash, safeNext, safeEqual,
};
