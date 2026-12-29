'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { requireAuth, requirePermission, flash } = require('../middleware');
const { logAudit } = require('../services/audit');
const {
  PERMISSION_KEYS, PERMISSIONS, DEFAULT_MANAGER_PERMISSIONS,
  resolvePermissions, cleanPermissionInput,
} = require('../permissions');
const { clean, normEmail, isEmail, passwordProblem, parseId, httpError } = require('../utils');

const router = express.Router();
const ROLES = ['owner', 'manager'];

function checkboxOn(value) {
  if (Array.isArray(value)) return value.some((item) => checkboxOn(item));
  return ['1', 'on', 'true', 'yes'].includes(String(value === undefined ? '' : value).toLowerCase());
}

function roleLabel(role) {
  return role === 'owner' ? 'Admin' : 'Manager';
}

// Only an admin may grant the Admin role or change an admin account.
// A manager with the Team permission can work with manager accounts only.
function actorIsOwner(req) {
  return Boolean(req.currentUser && req.currentUser.role === 'owner');
}

function sameSet(a, b) {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function formValues(body = {}, mode, existing = {}) {
  const role = ROLES.includes(body.role) ? body.role : (existing.role || 'manager');
  let isActive = true;
  if (mode === 'edit') {
    // The form posts status_submitted. Without it, keep the current status.
    isActive = body.status_submitted ? checkboxOn(body.is_active) : Boolean(Number(existing.is_active));
  }
  return {
    name: clean(body.name, 120),
    email: normEmail(body.email),
    role,
    is_active: isActive,
  };
}

// Read the ticked capabilities. An admin always has every capability, so the
// saved list only matters for managers. A missing list keeps the current access.
function permissionInput(body, role, fallback) {
  if (role === 'owner') return null;
  if (!body.permissions_submitted) {
    return JSON.stringify(fallback || DEFAULT_MANAGER_PERMISSIONS);
  }
  return JSON.stringify(cleanPermissionInput(body.permissions));
}

async function otherActiveOwners(id) {
  const [[row]] = await pool.query(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND is_active = 1 AND id <> ?",
    [id]
  );
  return Number(row.n) || 0;
}

function ownId(req) {
  return req.currentUser ? Number(req.currentUser.id) : null;
}

async function renderForm(res, { mode, member, errors = [], memberId = null, status = 200, canGrantOwner = false }) {
  let selected = resolvePermissions(member);
  const currentUser = res.locals.currentUser;
  const actorPerms = resolvePermissions(currentUser);
  // A manager cannot change their own role, tasks or account status.
  const lockSelf = !canGrantOwner && mode === 'edit' && memberId && currentUser && Number(currentUser.id) === Number(memberId);
  // A manager can only hand out tasks they have. Hide the rest.
  if (!canGrantOwner && mode === 'create') {
    selected = selected.filter((key) => actorPerms.includes(key));
  }
  return res.status(status).render('pages/team/form', {
    pageTitle: mode === 'edit' ? `Edit ${member.name}` : 'Add team member',
    activeNav: 'team',
    mode,
    member,
    memberId,
    errors,
    selectedPermissions: selected,
    permissionList: PERMISSIONS,
    canGrantOwner,
    grantablePermissions: canGrantOwner ? null : actorPerms,
    lockSelf,
  });
}

router.get('/team', requireAuth, requirePermission('team.manage'), async (req, res) => {
  const [users] = await pool.query(
    `SELECT id, name, email, role, permissions, is_active, last_login_at, created_at FROM users
      ORDER BY (role = 'owner') DESC, name ASC`
  );
  const members = users.map((user) => ({
    ...user,
    role_label: roleLabel(user.role),
    capabilities: resolvePermissions(user),
  }));
  res.render('pages/team/index', {
    pageTitle: 'Team',
    activeNav: 'team',
    users: members,
    permissionLabels: PERMISSIONS.map((item) => ({ key: item.key, label: item.label })),
    permissionTotal: PERMISSION_KEYS.length,
  });
});

router.get('/team/new', requireAuth, requirePermission('team.manage'), (req, res) => renderForm(res, {
  mode: 'create',
  member: { name: '', email: '', role: 'manager', is_active: true, permissions: null },
  canGrantOwner: actorIsOwner(req),
}));

router.post('/team', requireAuth, requirePermission('team.manage'), async (req, res) => {
  if (req.body.role === 'owner' && !actorIsOwner(req)) {
    throw httpError(403, 'Only an admin can make someone an admin.');
  }
  const values = formValues(req.body, 'create');
  const password = String(req.body.password || '');
  const errors = [];
  if (values.name.length < 2) errors.push({ field: 'name', message: 'Enter the team member’s full name.' });
  if (!isEmail(values.email)) errors.push({ field: 'email', message: 'Enter a valid email address.' });
  const passwordIssue = passwordProblem(password);
  if (passwordIssue) errors.push({ field: 'password', message: passwordIssue });
  if (!errors.length) {
    const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [values.email]);
    if (existing.length) errors.push({ field: 'email', message: 'An account already uses that email address.' });
  }

  let permissionsJson;
  if (actorIsOwner(req)) {
    permissionsJson = permissionInput(req.body, values.role, DEFAULT_MANAGER_PERMISSIONS);
  } else {
    // A manager can only give tasks they already have.
    const actorPerms = resolvePermissions(req.currentUser);
    const requested = req.body.permissions_submitted
      ? cleanPermissionInput(req.body.permissions)
      : DEFAULT_MANAGER_PERMISSIONS.filter((key) => actorPerms.includes(key));
    if (requested.some((key) => !actorPerms.includes(key))) {
      errors.push('You can only give tasks you have. Ask an admin for the other tasks.');
    }
    permissionsJson = JSON.stringify(PERMISSION_KEYS.filter((key) => requested.includes(key) && actorPerms.includes(key)));
  }

  const member = { ...values, permissions: permissionsJson };
  if (errors.length) {
    return renderForm(res, { mode: 'create', member, errors, status: 422, canGrantOwner: actorIsOwner(req) });
  }

  const hash = await bcrypt.hash(password, 11);
  const [result] = await pool.query(
    'INSERT INTO users (name, email, password_hash, role, permissions, is_active) VALUES (?, ?, ?, ?, ?, 1)',
    [values.name, values.email, hash, values.role, permissionsJson]
  );
  await logAudit(req, 'team.member_added', 'user', result.insertId,
    `Added ${roleLabel(values.role).toLowerCase()} "${values.name}" (${values.email}).`);
  flash(req, 'success', values.role === 'owner'
    ? `${values.name} can now sign in as an admin. Share the email and password with them directly.`
    : `${values.name} can now sign in as a manager. Share the email and password with them directly.`);
  return res.redirect('/team');
});

router.get('/team/:id/edit', requireAuth, requirePermission('team.manage'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Team member not found.');
  const [rows] = await pool.query('SELECT id, name, email, role, permissions, is_active FROM users WHERE id = ?', [id]);
  const user = rows[0];
  if (!user) throw httpError(404, 'Team member not found.');
  if (user.role === 'owner' && !actorIsOwner(req)) {
    throw httpError(403, 'Only an admin can change an admin account.');
  }
  return renderForm(res, {
    mode: 'edit',
    member: {
      name: user.name,
      email: user.email,
      role: user.role,
      is_active: Boolean(Number(user.is_active)),
      permissions: user.permissions,
    },
    memberId: id,
    canGrantOwner: actorIsOwner(req),
  });
});

router.post('/team/:id', requireAuth, requirePermission('team.manage'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw httpError(404, 'Team member not found.');
  const [rows] = await pool.query('SELECT id, name, email, role, permissions, is_active FROM users WHERE id = ?', [id]);
  const user = rows[0];
  if (!user) throw httpError(404, 'Team member not found.');
  if (user.role === 'owner' && !actorIsOwner(req)) {
    throw httpError(403, 'Only an admin can change an admin account.');
  }
  if (req.body.role === 'owner' && !actorIsOwner(req)) {
    throw httpError(403, 'Only an admin can make someone an admin.');
  }

  const values = formValues(req.body, 'edit', user);
  // Only an admin can reset a password. A manager may change only their own.
  const mayResetPassword = actorIsOwner(req) || ownId(req) === id;
  const newPassword = mayResetPassword ? String(req.body.password || '') : '';
  const previousPermissions = resolvePermissions(user);
  const errors = [];
  let permissionsJson;

  if (actorIsOwner(req)) {
    permissionsJson = permissionInput(req.body, values.role, previousPermissions);
  } else if (ownId(req) === id) {
    // A manager cannot change their own role or tasks.
    if (req.body.role && req.body.role !== user.role) {
      errors.push('You cannot change your own role. Ask an admin to change it.');
    }
    if (req.body.permissions_submitted && !sameSet(cleanPermissionInput(req.body.permissions), previousPermissions)) {
      errors.push('You cannot change your own tasks. Ask an admin to change them.');
    }
    if (req.body.status_submitted && !checkboxOn(req.body.is_active)) {
      errors.push('You cannot deactivate your own account. Ask an admin to deactivate it.');
    }
    values.role = user.role;
    values.is_active = Boolean(Number(user.is_active));
    permissionsJson = JSON.stringify(previousPermissions);
  } else {
    // A manager can only give tasks they already have. Tasks given by an admin stay as they are.
    const actorPerms = resolvePermissions(req.currentUser);
    if (req.body.permissions_submitted) {
      const posted = cleanPermissionInput(req.body.permissions);
      if (posted.some((key) => !actorPerms.includes(key) && !previousPermissions.includes(key))) {
        errors.push('You can only give tasks you have. Ask an admin for the other tasks.');
      }
      const kept = posted.filter((key) => actorPerms.includes(key));
      const foreign = previousPermissions.filter((key) => !actorPerms.includes(key));
      permissionsJson = JSON.stringify(PERMISSION_KEYS.filter((key) => kept.includes(key) || foreign.includes(key)));
    } else {
      permissionsJson = JSON.stringify(previousPermissions);
    }
  }

  if (!mayResetPassword && String(req.body.password || '')) {
    errors.push('Only an admin can reset another member’s password.');
  }
  if (values.name.length < 2) errors.push({ field: 'name', message: 'Enter the team member’s full name.' });
  if (!isEmail(values.email)) errors.push({ field: 'email', message: 'Enter a valid email address.' });
  const newPasswordIssue = newPassword ? passwordProblem(newPassword) : null;
  if (newPasswordIssue) errors.push({ field: 'password', message: `${newPasswordIssue.replace(/\.$/, '')}, or leave it empty.` });
  if (!errors.length) {
    const [existing] = await pool.query('SELECT id FROM users WHERE email = ? AND id <> ?', [values.email, id]);
    if (existing.length) errors.push({ field: 'email', message: 'An account already uses that email address.' });
  }

  // Never lock everyone out: keep at least one active admin.
  const wasActiveOwner = user.role === 'owner' && Number(user.is_active);
  const staysActiveOwner = values.role === 'owner' && values.is_active;
  if (wasActiveOwner && !staysActiveOwner && await otherActiveOwners(id) === 0) {
    errors.push('Keep at least one active admin. Make another member an admin first, or keep this account as an active admin.');
  }

  const member = { ...values, permissions: permissionsJson };
  if (errors.length) {
    return renderForm(res, { mode: 'edit', member, errors, memberId: id, status: 422, canGrantOwner: actorIsOwner(req) });
  }

  await pool.query(
    'UPDATE users SET name = ?, email = ?, role = ?, permissions = ?, is_active = ? WHERE id = ?',
    [values.name, values.email, values.role, permissionsJson, values.is_active ? 1 : 0, id]
  );
  if (newPassword) {
    const hash = await bcrypt.hash(newPassword, 11);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, id]);
  }
  // A reset password or a deactivated account signs the person out everywhere.
  if ((newPassword || !values.is_active) && req.app.locals.sessionStore && req.app.locals.sessionStore.destroyUserSessions) {
    await req.app.locals.sessionStore.destroyUserSessions(id, req.sessionID).catch(() => {});
  }
  const changes = [];
  if (newPassword) changes.push('reset password');
  if (user.role !== values.role) changes.push(`role ${roleLabel(user.role)} to ${roleLabel(values.role)}`);
  if (!values.is_active) changes.push('deactivated');
  await logAudit(req, 'team.member_updated', 'user', id,
    `Updated ${roleLabel(values.role).toLowerCase()} "${values.name}"${changes.length ? ', ' + changes.join(', ') : ''}.`);
  flash(req, 'success', newPassword
    ? 'Team member was saved and the password was reset. Share the new password with them directly.'
    : `Team member was saved as ${roleLabel(values.role).toLowerCase()}.`);
  return res.redirect('/team');
});

module.exports = router;
