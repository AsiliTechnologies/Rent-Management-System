'use strict';

/**
 * End-to-end workflow test against a dedicated MySQL/MariaDB test database.
 * It wipes that test database, starts the Express app on a random local port
 * and drives it over HTTP with real sessions and CSRF tokens.
 *
 * Run: npm test
 */

require('dotenv').config({ quiet: true });
process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'rent_system_test';
if (!/test/i.test(process.env.DB_NAME)) {
  throw new Error('Refusing to run tests: TEST_DB_NAME/DB_NAME must contain "test".');
}

const test = require('node:test');
const assert = require('node:assert/strict');
const { pool, initDatabase, closeDatabase } = require('../src/db');
const { createApp } = require('../src/app');
const {
  todayInTz, addMonths, monthBounds, cents, paginate,
} = require('../src/utils');

const TABLES = ['rent_payments', 'rent_reports', 'app_sessions', 'audit_logs', 'expenses', 'maintenance', 'lease_rent_history', 'leases', 'tenants', 'units', 'properties', 'users', 'settings'];
const CURRENCY = 'TZS';
const TIMEZONE = 'Africa/Dar_es_Salaam';

class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  cookieHeader() {
    return [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
  }

  absorb(response) {
    for (const raw of (response.headers.getSetCookie ? response.headers.getSetCookie() : [])) {
      const pair = raw.split(';')[0];
      const index = pair.indexOf('=');
      if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }

  async get(path) {
    const response = await fetch(this.base + path, { headers: { Cookie: this.cookieHeader() }, redirect: 'manual' });
    this.absorb(response);
    return { res: response, html: await response.text() };
  }

  async token(path = '/account') {
    const { res, html } = await this.get(path);
    assert.equal(res.status, 200, `Could not load ${path} to read the security token.`);
    const match = html.match(/name="_csrf" value="([^"]+)"/);
    assert.ok(match, `No CSRF token found on ${path}.`);
    return match[1];
  }

  async post(path, data = {}, { tokenPath = '/account' } = {}) {
    const csrfToken = await this.token(tokenPath);
    const body = new URLSearchParams();
    body.set('_csrf', csrfToken);
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined && value !== null) body.set(key, String(value));
    }
    const response = await fetch(this.base + path, {
      method: 'POST',
      headers: { Cookie: this.cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'manual',
    });
    this.absorb(response);
    return { res: response, html: await response.text() };
  }
}

function expectRedirect(out, locationStart, label) {
  assert.equal(out.res.status, 302, `${label}: expected a redirect, got ${out.res.status}. ${out.html.slice(0, 200)}`);
  const location = out.res.headers.get('location') || '';
  assert.ok(location.startsWith(locationStart), `${label}: expected redirect to ${locationStart}, got ${location}`);
  return location;
}

function firstId(location, pattern) {
  const match = location.match(pattern);
  assert.ok(match, `Could not read an id from ${location}`);
  return Number(match[1]);
}

test('Rent System: setup, rent billing, payments, voiding, maintenance and permissions', async (t) => {
  assert.equal(paginate(180, 10, 12).pageList.join(','), '1,…,8,9,10,11,12,…,15');
  assert.equal(paginate(120, 2, 12).pageList.join(','), '1,2,3,4,…,10');
  assert.equal(paginate(60, 3, 12).pageList.join(','), '1,2,3,4,5');
  assert.equal(paginate(0, 1, 12).pageList.join(','), '1');

  await initDatabase();
  // createApp also creates the session table, so run it before the reset.
  const app = await createApp();
  let server = null;

  try {
    const setupConnection = await pool.getConnection();
    try {
      await setupConnection.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const table of TABLES) await setupConnection.query(`TRUNCATE TABLE ${table}`);
      await setupConnection.query("INSERT INTO settings (id, org_name, currency, timezone) VALUES (1, 'My Property Portfolio', 'TZS', 'Africa/Dar_es_Salaam')");
      await setupConnection.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally {
      setupConnection.release();
    }

    // createApp read the old user count before the wipe; reset it to first-run state.
    app.locals.hasUsers = false;

    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const owner = new Client(base);
    /* ------------------------------ setup ------------------------------ */
    let out = await owner.get('/setup');
    assert.equal(out.res.status, 200);
    out = await owner.post('/setup', {
      full_name: 'Asha Mwinyi', email: 'asha@test.local', org_name: 'Test Rentals',
      currency: CURRENCY, timezone: TIMEZONE, password: 'StrongPass!234', confirm_password: 'StrongPass!234',
    }, { tokenPath: '/setup' });
    expectRedirect(out, '/dashboard', 'setup');
    const [[ownerRow]] = await pool.query("SELECT * FROM users WHERE role = 'owner'");
    assert.equal(ownerRow.email, 'asha@test.local');
    const [[settingsRow]] = await pool.query('SELECT * FROM settings WHERE id = 1');
    assert.equal(settingsRow.org_name, 'Test Rentals');
    assert.equal(settingsRow.city, 'Arusha');

    out = await owner.get('/dashboard');
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Your rent at a glance/);
    assert.match(out.html, /Test Rentals/);
    assert.match(out.html, /Rent System/);
    assert.match(out.html, /data-tour-page="dashboard"/, 'The dashboard should offer its first-visit guide.');
    assert.match(out.html, /data-tour-replay/, 'The account menu should let users open the guide again.');
    assert.match(out.html, /\/js\/tour\.js\?v=/, 'The page guide script must load.');
    out = await owner.get('/properties/new');
    assert.equal(out.res.status, 200);
    const cityInput = (out.html.match(/<input id="city"[^>]*>/) || [''])[0];
    assert.ok(cityInput.includes('value="Arusha"'), `New property form should default to Arusha. Input: ${cityInput}`);
    const regionInput = (out.html.match(/<input id="region"[^>]*>/) || [''])[0];
    assert.ok(regionInput.includes('value="Arusha"'), `New property form should default region to Arusha. Input: ${regionInput}`);

    /* ------------------------- property, units, tenants ------------------------- */
    out = await owner.post('/properties', {
      name: 'Test Court', address: '1 Test Road', city: 'Dar es Salaam', region: 'Ilala', country: 'Tanzania', notes: 'Test property',
    });
    const propertyId = firstId(expectRedirect(out, '/properties/', 'create property'), /\/properties\/(\d+)/);

    async function createUnit(label, type, rent) {
      const result = await owner.post(`/properties/${propertyId}/units`, {
        property_id: propertyId, label, unit_type: type, bedrooms: 2, bathrooms: 1,
        rent_amount: rent, status: 'vacant', notes: `Unit ${label}`,
      });
      expectRedirect(result, `/properties/${propertyId}`, `create unit ${label}`);
      const [rows] = await pool.query('SELECT * FROM units WHERE property_id = ? AND label = ?', [propertyId, label]);
      return rows[0];
    }
    const unitA = await createUnit('Unit A', 'Apartment', 500000);
    const unitB = await createUnit('Unit B', 'Apartment', 400000);

    async function createTenant(fullName, phone) {
      const result = await owner.post('/tenants', {
        full_name: fullName, phone, email: '', national_id: '', emergency_name: '', emergency_phone: '', notes: '',
      });
      const id = firstId(expectRedirect(result, '/tenants/', `create tenant ${fullName}`), /\/tenants\/(\d+)/);
      return id;
    }
    const tenantA = await createTenant('Baraka Juma', '+255 700 000 001');
    const tenantB = await createTenant('Clara Mushi', '+255 700 000 002');

    /* ------------------------------- leases ------------------------------- */
    const today = todayInTz(TIMEZONE);
    const currentMonth = today.slice(0, 7);
    const prevMonth = addMonths(currentMonth, -1);
    const partialStart = `${currentMonth}-15`;
    const partialBounds = monthBounds(currentMonth);

    // Full-month lease: starts on the 1st of last month, so the current month is auto-invoiced.
    out = await owner.post('/leases', {
      tenant_id: tenantA, unit_id: unitA.id, start_date: `${prevMonth}-01`, end_date: '',
      rent_amount: 500000, billing_day: 5, deposit_amount: 500000, notes: 'Full-month lease',
    });
    expectRedirect(out, `/tenants/${tenantA}`, 'start full lease');
    const [[leaseARow]] = await pool.query('SELECT id FROM leases WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantA]);
    const leaseAId = leaseARow.id;
    const [[unitARow]] = await pool.query('SELECT status FROM units WHERE id = ?', [unitA.id]);
    assert.equal(unitARow.status, 'occupied');

    out = await owner.get(`/properties/${propertyId}`);
    assert.equal(out.res.status, 200);
    assert.ok(out.html.includes(`href="/tenants/${tenantA}"`), 'The property page must link an occupied unit to its tenant page.');
    assert.match(out.html, /Lease rent/);

    // Partial-month lease: starts on the 15th.
    out = await owner.post('/leases', {
      tenant_id: tenantB, unit_id: unitB.id, start_date: partialStart, end_date: '',
      rent_amount: 400000, billing_day: 10, deposit_amount: 0, notes: 'Partial first month',
    });
    expectRedirect(out, `/tenants/${tenantB}`, 'start partial lease');
    const [[leaseBRow]] = await pool.query('SELECT * FROM leases WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantB]);
    const leaseBId = leaseBRow.id;
    assert.equal(leaseBRow.status, 'active');

    /* ------------------------- legacy pages were removed ------------------------- */
    // The old invoice and payment pages are gone; the rent ledger replaces them.
    let countRow;
    for (const legacyPath of ['/invoices', '/payments']) {
      out = await owner.get(legacyPath);
      assert.equal(out.res.status, 404, `${legacyPath} should no longer exist.`);
    }

    /* ------------------------------ team and permissions ------------------------------ */
    out = await owner.post('/team', {
      name: 'Daudi Manager', email: 'manager@test.local', password: 'ManagerPass!234',
    });
    expectRedirect(out, '/team', 'add manager');

    const manager = new Client(base);
    out = await manager.get('/login');
    assert.equal(out.res.status, 200);
    out = await manager.post('/login', { email: 'manager@test.local', password: 'ManagerPass!234', next: '' }, { tokenPath: '/login' });
    expectRedirect(out, '/dashboard', 'manager login');

    out = await manager.get('/dashboard');
    assert.equal(out.res.status, 200);
    for (const restricted of ['/settings', '/team', '/activity']) {
      out = await manager.get(restricted);
      assert.equal(out.res.status, 403, `Manager must not open ${restricted}.`);
    }
    // Managers can add properties for daily operations, but cannot delete them.
    out = await manager.post('/properties', { name: 'Manager Property' });
    const managerPropertyId = firstId(expectRedirect(out, '/properties/', 'manager creates property'), /\/properties\/(\d+)/);
    out = await manager.post(`/properties/${managerPropertyId}/delete`, {});
    assert.equal(out.res.status, 403, 'Manager must not delete properties.');
    [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM properties WHERE id = ?', [managerPropertyId]);
    assert.equal(Number(countRow.n), 1);
    out = await manager.get('/ledger');
    assert.equal(out.res.status, 302, 'Old rent ledger links should redirect to the Tenants page.');
    assert.equal(out.res.headers.get('location'), '/tenants');
    out = await manager.get('/tenants');
    assert.equal(out.res.status, 200);
    const [managerRows] = await pool.query("SELECT * FROM users WHERE email = 'manager@test.local'");
    assert.equal(managerRows[0].role, 'manager');

    // Only an admin can grant the Admin role or change an admin account.
    const [[ownerUser]] = await pool.query("SELECT id, name FROM users WHERE role = 'owner' LIMIT 1");
    const [managerUserRow] = await pool.query("SELECT id FROM users WHERE email = 'manager@test.local'");
    out = await owner.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    expectRedirect(out, '/team', 'give manager the Team permission');
    out = await manager.get('/team');
    assert.equal(out.res.status, 200, 'Manager with Team permission can open the Team page.');
    assert.match(out.html, /Only an admin can give the Admin role/, 'Team page must say only an admin grants the Admin role.');
    out = await manager.post('/team', {
      name: 'Sneaky Admin', email: 'sneaky@test.local', password: 'SneakyPass!234', role: 'owner',
    });
    assert.equal(out.res.status, 403, 'Manager must not create an admin.');
    let [[sneakyRow]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE email = 'sneaky@test.local'");
    assert.equal(Number(sneakyRow.n), 0, 'The refused admin must not be created.');
    out = await manager.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'owner', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    assert.equal(out.res.status, 403, 'Manager must not promote anyone to admin.');
    [[sneakyRow]] = await pool.query("SELECT role FROM users WHERE id = ?", [managerUserRow[0].id]);
    assert.equal(sneakyRow.role, 'manager', 'Manager role must stay unchanged after a refused promotion.');
    out = await manager.get(`/team/${ownerUser.id}/edit`);
    assert.equal(out.res.status, 403, 'Manager must not open an admin edit form.');
    out = await manager.post(`/team/${ownerUser.id}`, {
      name: 'Changed Admin', email: 'owner@test.local', password: 'ChangedPass!234', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1',
    });
    assert.equal(out.res.status, 403, 'Manager must not change an admin account.');
    [[sneakyRow]] = await pool.query('SELECT name, role, is_active FROM users WHERE id = ?', [ownerUser.id]);
    assert.equal(sneakyRow.name, ownerUser.name, 'Admin name must stay unchanged.');
    assert.equal(sneakyRow.role, 'owner', 'Admin role must stay unchanged.');
    assert.equal(Number(sneakyRow.is_active), 1, 'Admin account must stay active.');
    // An admin can still promote a manager to admin.
    out = await owner.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'owner', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    expectRedirect(out, '/team', 'admin promotes manager');
    await owner.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    expectRedirect(out, '/team', 'admin demotes manager back');
    // A manager with the Team task can only give tasks they have, and cannot change their own role or tasks.
    out = await manager.post('/team', {
      name: 'Billing Manager', email: 'billing-mgr@test.local', password: 'BillingPass!234',
      role: 'manager', permissions_submitted: '1', permissions: 'billing.manage',
    });
    assert.equal(out.res.status, 422, 'Manager must not give a task they do not have.');
    [[sneakyRow]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE email = 'billing-mgr@test.local'");
    assert.equal(Number(sneakyRow.n), 0, 'The refused manager must not be created.');
    out = await manager.post('/team', {
      name: 'Helper Manager', email: 'helper-mgr@test.local', password: 'HelperPass!234',
      role: 'manager', permissions_submitted: '1', permissions: 'team.manage',
    });
    expectRedirect(out, '/team', 'manager adds a manager with a task they have');
    const [[helperRow]] = await pool.query("SELECT id, permissions FROM users WHERE email = 'helper-mgr@test.local'");
    assert.deepEqual(JSON.parse(helperRow.permissions), ['team.manage']);
    out = await manager.get(`/team/${managerUserRow[0].id}/edit`);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /You cannot change your own tasks/, 'Own edit form must say tasks are locked.');
    assert.match(out.html, /You cannot deactivate your own account/, 'Own edit form must say the account cannot be deactivated.');
    out = await manager.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'manager',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    assert.equal(out.res.status, 422, 'Manager must not deactivate their own account.');
    [[sneakyRow]] = await pool.query('SELECT is_active, permissions FROM users WHERE id = ?', [managerUserRow[0].id]);
    assert.equal(Number(sneakyRow.is_active), 1, 'Own account must stay active.');
    assert.deepEqual(JSON.parse(sneakyRow.permissions), ['team.manage'], 'Own tasks must stay unchanged.');
    out = await manager.post(`/team/${managerUserRow[0].id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'billing.manage',
    });
    assert.equal(out.res.status, 422, 'Manager must not change their own tasks.');
    [[sneakyRow]] = await pool.query('SELECT permissions FROM users WHERE id = ?', [managerUserRow[0].id]);
    assert.deepEqual(JSON.parse(sneakyRow.permissions), ['team.manage'], 'Own tasks must stay unchanged.');
    out = await manager.post(`/team/${helperRow.id}`, {
      name: 'Helper Manager', email: 'helper-mgr@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'billing.manage',
    });
    assert.equal(out.res.status, 422, 'Manager must not give another manager a task they lack.');
    out = await owner.post(`/team/${helperRow.id}`, {
      name: 'Helper Manager', email: 'helper-mgr@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'billing.manage',
    });
    expectRedirect(out, '/team', 'admin grants the helper a task');
    out = await manager.post(`/team/${helperRow.id}`, {
      name: 'Helper Manager', email: 'helper-mgr@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    expectRedirect(out, '/team', 'manager edits another manager with a task they have');
    [[sneakyRow]] = await pool.query('SELECT permissions FROM users WHERE id = ?', [helperRow.id]);
    assert.deepEqual(JSON.parse(sneakyRow.permissions), ['billing.manage', 'team.manage'], 'Admin-given task must stay when a manager edits the account.');
    // A manager with the Team task cannot reset another manager's password.
    const [[helperHashBefore]] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [helperRow.id]);
    out = await manager.post(`/team/${helperRow.id}`, {
      name: 'Helper Manager', email: 'helper-mgr@test.local', password: 'TakenOverPass!234', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'team.manage',
    });
    assert.equal(out.res.status, 422, 'Manager must not reset another manager password.');
    assert.match(out.html, /Only an admin can reset another member/);
    const [[helperHashAfter]] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [helperRow.id]);
    assert.equal(helperHashAfter.password_hash, helperHashBefore.password_hash, 'Another manager password must stay unchanged.');
    out = await manager.get(`/team/${helperRow.id}/edit`);
    assert.equal(out.res.status, 200);
    assert.doesNotMatch(out.html, /name="password"/, 'The password field must be hidden from a manager editing another manager.');

    // Restore the default manager access for the later checks.
    await pool.query('UPDATE users SET permissions = NULL WHERE id = ?', [managerUserRow[0].id]);

    // A member with only Ledger & reports can open the Tenants page and see rent figures,
    // but cannot add or edit tenants.
    out = await owner.post(`/team/${helperRow.id}`, {
      name: 'Helper Manager', email: 'helper-mgr@test.local', role: 'manager', is_active: '1',
      status_submitted: '1', permissions_submitted: '1', permissions: 'reports.view',
    });
    expectRedirect(out, '/team', 'admin grants only Ledger & reports');
    const ledgerViewer = new Client(base);
    out = await ledgerViewer.get('/login');
    assert.equal(out.res.status, 200);
    out = await ledgerViewer.post('/login', { email: 'helper-mgr@test.local', password: 'HelperPass!234', next: '' }, { tokenPath: '/login' });
    expectRedirect(out, '/dashboard', 'reports-only login');
    out = await ledgerViewer.get('/tenants');
    assert.equal(out.res.status, 200, 'Reports-only member can open the Tenants page.');
    assert.match(out.html, /To collect/, 'Tenants page shows rent figures to a reports-only member.');
    assert.match(out.html, /href="\/tenants\/\d+"/, 'Tenants page links to each tenant page.');
    assert.doesNotMatch(out.html, /\/tenants\/new/, 'Reports-only member must not see Add tenant.');
    assert.doesNotMatch(out.html, /\/edit"/, 'Reports-only member must not see tenant edit links.');
    out = await ledgerViewer.get('/tenants/past');
    assert.equal(out.res.status, 200, 'Reports-only member can open Past tenants.');
    const [[viewTenant]] = await pool.query('SELECT id, full_name FROM tenants LIMIT 1');
    out = await ledgerViewer.get(`/tenants/${viewTenant.id}`);
    assert.equal(out.res.status, 200, 'Reports-only member can open a tenant page.');
    assert.doesNotMatch(out.html, new RegExp(`/tenants/${viewTenant.id}/edit`), 'Tenant edit link must be hidden.');
    out = await ledgerViewer.get(`/tenants/${viewTenant.id}/edit`);
    assert.equal(out.res.status, 403, 'Reports-only member must not open the tenant edit form.');
    out = await ledgerViewer.get('/tenants/new');
    assert.equal(out.res.status, 403, 'Reports-only member must not add a tenant.');
    out = await ledgerViewer.post(`/tenants/${viewTenant.id}`, { full_name: 'Changed Name' });
    assert.equal(out.res.status, 403, 'Reports-only member must not save tenant changes.');
    [[sneakyRow]] = await pool.query('SELECT full_name FROM tenants WHERE id = ?', [viewTenant.id]);
    assert.equal(sneakyRow.full_name, viewTenant.full_name, 'Tenant name must stay unchanged.');

    // Managers without the Void task cannot void rent payments.
    out = await manager.post('/ledger/payments/999999/void', { void_reason: 'Manager should not void' });
    assert.equal(out.res.status, 403, 'Manager must not void payments.');

    /* ------------------------------ maintenance ------------------------------ */
    const maintBody = {
      property_id: propertyId, unit_id: unitA.id, title: 'Burst pipe under sink', description: 'Water on the kitchen floor.',
      priority: 'urgent', reported_on: today, vendor: 'Fundi Test', cost: '75000',
    };
    out = await owner.post('/maintenance', maintBody);
    const maintenanceId = firstId(expectRedirect(out, '/maintenance/', 'log maintenance'), /\/maintenance\/(\d+)/);
    [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(Number(countRow.n), 0, 'An open maintenance issue must not create an expense.');

    // Resolving with a cost creates one linked expense.
    out = await owner.post(`/maintenance/${maintenanceId}`, {
      ...maintBody, status: 'resolved', resolved_on: today, cost: '75000',
    });
    expectRedirect(out, `/maintenance/${maintenanceId}`, 'resolve maintenance');
    let [expenseRows] = await pool.query('SELECT * FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(expenseRows.length, 1);
    assert.equal(cents(expenseRows[0].amount), 7500000);
    assert.equal(expenseRows[0].property_id, propertyId);
    assert.equal(expenseRows[0].category, 'Repairs & maintenance');
    assert.equal(expenseRows[0].expense_date, today);
    const linkedExpenseId = expenseRows[0].id;

    // Updating the resolved cost updates the same expense row.
    out = await owner.post(`/maintenance/${maintenanceId}`, {
      ...maintBody, status: 'resolved', resolved_on: today, cost: '90000',
    });
    expectRedirect(out, `/maintenance/${maintenanceId}`, 'update resolved cost');
    [expenseRows] = await pool.query('SELECT * FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(expenseRows.length, 1);
    assert.equal(expenseRows[0].id, linkedExpenseId);
    assert.equal(cents(expenseRows[0].amount), 9000000);

    // Reopening removes the expense.
    out = await owner.post(`/maintenance/${maintenanceId}`, { ...maintBody, status: 'in_progress', resolved_on: '', cost: '90000' });
    expectRedirect(out, `/maintenance/${maintenanceId}`, 'reopen maintenance');
    [expenseRows] = await pool.query('SELECT * FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(expenseRows.length, 0, 'Reopening maintenance must remove its linked expense.');

    // Resolve again, then delete: the maintenance record removes its own expense.
    await owner.post(`/maintenance/${maintenanceId}`, { ...maintBody, status: 'resolved', resolved_on: today, cost: '50000' });
    [expenseRows] = await pool.query('SELECT * FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(expenseRows.length, 1);
    out = await owner.post(`/maintenance/${maintenanceId}/delete`, {});
    expectRedirect(out, '/maintenance', 'delete maintenance');
    [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM maintenance WHERE id = ?', [maintenanceId]);
    assert.equal(Number(countRow.n), 0);
    [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE maintenance_id = ?', [maintenanceId]);
    assert.equal(Number(countRow.n), 0);

    /* ------------------------------ reports and activity ------------------------------ */
    out = await owner.get(`/reports?from=${prevMonth}-01&to=${today}`);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Performance by property/);
    assert.ok(out.html.includes('Test Court'));

    out = await owner.get(`/reports/export/payments?from=${prevMonth}-01&to=${today}`);
    assert.equal(out.res.status, 200);
    assert.match(out.res.headers.get('content-type') || '', /text\/csv/);
    assert.match(out.html, /Payment date,Receipt no/);

    out = await owner.get('/activity');
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Activity log/);
    out = await owner.get(`/tenants/${tenantA}/statement`);
    assert.equal(out.res.status, 200);
    // A property with no units but linked records must not be deleted.
    out = await owner.post('/properties', { name: 'Empty With Maintenance' });
    const linkedPropertyId = firstId(expectRedirect(out, '/properties/', 'create property for delete check'), /\/properties\/(\d+)/);
    out = await owner.post('/maintenance', {
      ...maintBody, property_id: linkedPropertyId, unit_id: '', title: 'Loose gutter', cost: '10000',
    });
    expectRedirect(out, '/maintenance/', 'log maintenance on empty property');
    out = await owner.post(`/properties/${linkedPropertyId}/delete`, {});
    const deleteLocation = expectRedirect(out, `/properties/${linkedPropertyId}`, 'blocked property delete');
    assert.equal(deleteLocation, `/properties/${linkedPropertyId}`);
    out = await owner.get(`/properties/${linkedPropertyId}`);
    assert.match(out.html, /expense, maintenance or payment records/);
    [[countRow]] = await pool.query('SELECT COUNT(*) AS n FROM properties WHERE id = ?', [linkedPropertyId]);
    assert.equal(Number(countRow.n), 1);

    /* ------------------------------ rent ledger ------------------------------ */
    out = await owner.get('/ledger');
    assert.equal(out.res.status, 302, 'The old rent ledger path should redirect to the Tenants page.');
    assert.equal(out.res.headers.get('location'), '/tenants');
    out = await owner.get('/tenants');
    assert.equal(out.res.status, 200, 'The Tenants page should load with the rent ledger.');
    assert.match(out.html, /data-tour-page="ledger"/, 'The Tenants page should offer its guide.');
    assert.match(out.html, /data-tour="ledger-list"/, 'The Tenants page should list the rooms.');
    out = await owner.get('/leases');
    assert.equal(out.res.status, 302, 'The old leases path should redirect to the Tenants page.');
    assert.equal(out.res.headers.get('location'), '/tenants');
    out = await owner.get(`/ledger/leases/${leaseAId}`);
    assert.equal(out.res.status, 302, 'Old room ledger links should redirect to the tenant page.');
    assert.equal(out.res.headers.get('location'), `/tenants/${tenantA}`);
    out = await owner.get(`/tenants/${tenantA}`);
    assert.equal(out.res.status, 200, 'The tenant page should load with its lease and payments.');
    assert.match(out.html, /Payment history/);
    assert.match(out.html, /data-tour-page="room"/, 'The tenant page should offer its guide.');

    out = await owner.post('/ledger/payments', {
      lease_id: leaseAId, amount: '500000', paid_at: today, method: 'cash', reference: 'LEDGER-TEST', notes: 'Ledger test payment',
    });
    const receiptLocation = expectRedirect(out, '/ledger/payments/', 'record rent payment');
    const ledgerPaymentId = firstId(receiptLocation, /\/ledger\/payments\/(\d+)\/receipt/);
    const [[ledgerPayment]] = await pool.query('SELECT * FROM rent_payments WHERE id = ?', [ledgerPaymentId]);
    assert.equal(cents(ledgerPayment.amount), 50000000);
    assert.equal(ledgerPayment.reference, 'LEDGER-TEST');
    assert.match(ledgerPayment.receipt_no, /^RCP-\d{6}-\d{5}$/);
    out = await owner.get(`/ledger/payments/${ledgerPaymentId}/receipt?created=1`);
    assert.equal(out.res.status, 200);
    assert.ok(out.html.includes(ledgerPayment.receipt_no), 'The rent receipt must show its receipt number.');
    out = await owner.get(`/reports/export/payments?from=${prevMonth}-01&to=${today}`);
    assert.equal(out.res.status, 200);
    assert.ok(out.html.includes(ledgerPayment.receipt_no), 'Payments CSV must include rent ledger payments.');
    out = await owner.get('/ledger/export');
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Property,Unit,Tenant/);
    out = await owner.get(`/tenants/${tenantA}/statement`);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Rent charges and valid ledger payments/);
    assert.ok(out.html.includes(ledgerPayment.receipt_no), 'The tenant statement must include rent ledger payments.');
    const [[leaseLedgerRow]] = await pool.query('SELECT ledger_balance, paid_up_to FROM leases WHERE id = ?', [leaseAId]);
    assert.equal(cents(leaseLedgerRow.ledger_balance), 0);
    assert.equal(leaseLedgerRow.paid_up_to, currentMonth);

    out = await owner.get('/ledger?property_id=' + propertyId);
    assert.equal(out.res.status, 302);
    assert.equal(out.res.headers.get('location'), `/tenants?property_id=${propertyId}`);
    out = await owner.get(`/tenants?property_id=${propertyId}`);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Baraka Juma/);

    // Manager edit: set Paid up to and the dept on the room page.
    out = await manager.post(`/ledger/leases/${leaseAId}/position`, { paid_up_to: prevMonth, dept: '600000' });
    const positionLocation = expectRedirect(out, `/tenants/${tenantA}`, 'edit dept position');
    assert.equal(positionLocation, `/tenants/${tenantA}`);
    const [[positionRow]] = await pool.query('SELECT paid_up_to, extra_debt, ledger_balance FROM leases WHERE id = ?', [leaseAId]);
    assert.equal(positionRow.paid_up_to, prevMonth);
    assert.equal(cents(positionRow.extra_debt), 10000000, 'Dept above one month of rent is kept as old dept.');
    assert.equal(cents(positionRow.ledger_balance), 60000000);
    out = await owner.get(`/tenants/${tenantA}`);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /600,000/);

    // An invalid month is rejected and the position does not change.
    out = await manager.post(`/ledger/leases/${leaseAId}/position`, { paid_up_to: '2026-13', dept: '' });
    expectRedirect(out, `/tenants/${tenantA}`, 'reject invalid month');
    const [[unchangedPosition]] = await pool.query('SELECT paid_up_to, ledger_balance FROM leases WHERE id = ?', [leaseAId]);
    assert.equal(unchangedPosition.paid_up_to, prevMonth);
    assert.equal(cents(unchangedPosition.ledger_balance), 60000000);

    // Put the room back to paid up to this month with no dept.
    out = await manager.post(`/ledger/leases/${leaseAId}/position`, { paid_up_to: currentMonth, dept: '0' });
    expectRedirect(out, `/tenants/${tenantA}`, 'clear dept position');
    const [[clearedPosition]] = await pool.query('SELECT paid_up_to, extra_debt, ledger_balance FROM leases WHERE id = ?', [leaseAId]);
    assert.equal(clearedPosition.paid_up_to, currentMonth);
    assert.equal(cents(clearedPosition.extra_debt), 0);
    assert.equal(cents(clearedPosition.ledger_balance), 0);

    out = await owner.post('/ledger/reports', {
      period_start: `${currentMonth}-01`, period_end: today, title: 'Ledger test report', adjustment: '', adjustment_note: '',
    });
    const reportLocation = expectRedirect(out, '/ledger/reports/', 'create rent report');
    const ledgerReportId = firstId(reportLocation, /\/ledger\/reports\/(\d+)/);
    const [[ledgerReport]] = await pool.query('SELECT * FROM rent_reports WHERE id = ?', [ledgerReportId]);
    assert.equal(cents(ledgerReport.rent_total), 50000000);
    assert.equal(cents(ledgerReport.commission), 2500000);
    out = await owner.get(reportLocation);
    assert.equal(out.res.status, 200);
    assert.match(out.html, /Ledger test report|Paid Rent Report/);
    out = await owner.get('/ledger/reports');
    assert.equal(out.res.status, 302, 'Old rent report links should redirect to the reports page.');
    assert.equal(out.res.headers.get('location'), '/reports');
    out = await owner.get('/reports');
    assert.equal(out.res.status, 200);
    assert.match(out.html, /data-tour-page="reports"/, 'The reports page should offer its guide.');
    assert.match(out.html, /Ledger test report/, 'The reports page should list saved rent reports.');

    // Exact ledger void with credit and later payments.
    await t.test('Rent ledger: exact void with credit and later payments', async () => {
    async function leasePosition() {
      const [[row]] = await pool.query('SELECT paid_up_to, extra_debt, ledger_balance FROM leases WHERE id = ?', [leaseAId]);
      return { paidUpTo: row.paid_up_to, extraDebt: cents(row.extra_debt), balance: cents(row.ledger_balance) };
    }
    async function rentPayment(amount, reference) {
      const result = await owner.post('/ledger/payments', {
        lease_id: leaseAId, amount: String(amount), paid_at: today, method: 'cash', reference, notes: '',
      });
      const location = expectRedirect(result, '/ledger/payments/', `record ${reference}`);
      return firstId(location, /\/ledger\/payments\/(\d+)\/receipt/);
    }
    async function voidPayment(id) {
      const result = await owner.post(`/ledger/payments/${id}/void`, { void_reason: 'Automated void check' });
      expectRedirect(result, `/tenants/${tenantA}`, 'void ledger payment');
    }

    // Start from a clear position: paid up to this month, no dept or credit.
    let position = await leasePosition();
    assert.deepEqual(position, { paidUpTo: currentMonth, extraDebt: 0, balance: 0 });

    // P1 750,000: one month plus 250,000 credit. P2 300,000: one more month plus 50,000 credit.
    // P3 300,000: no full month, so all 300,000 becomes credit on top of 50,000.
    const firstPay = await rentPayment(750000, 'VOID-CREDIT-1');
    const middlePay = await rentPayment(300000, 'VOID-CREDIT-2');
    const lastPay = await rentPayment(300000, 'VOID-CREDIT-3');
    assert.deepEqual(await leasePosition(), { paidUpTo: addMonths(currentMonth, 2), extraDebt: -35000000, balance: -35000000 });

    // Void the middle payment. Exact replay keeps P1 and P3: two months ahead with 50,000 credit.
    // A plain reverse would wrongly show dept of 250,000 instead of 50,000 credit.
    await voidPayment(middlePay);
    assert.deepEqual(await leasePosition(), { paidUpTo: addMonths(currentMonth, 2), extraDebt: -5000000, balance: -5000000 });

    // Void P1 next. Only P3 remains: one payment of 300,000 becomes 300,000 credit.
    await voidPayment(firstPay);
    assert.deepEqual(await leasePosition(), { paidUpTo: currentMonth, extraDebt: -30000000, balance: -30000000 });

    // Void P3. The lease returns to the exact starting position.
    await voidPayment(lastPay);
    assert.deepEqual(await leasePosition(), { paidUpTo: currentMonth, extraDebt: 0, balance: 0 });
    });

    // Past tenants page shows only two boxes: the count and rent from past tenants only.
    out = await owner.get('/tenants/past');
    assert.equal(out.res.status, 200);
    assert.match(out.html, /class="kpi-grid kpi-grid-2"/, 'Past tenants should use the two-box row.');
    assert.equal((out.html.match(/<article class="kpi">/g) || []).length, 2, 'Past tenants should show exactly two boxes.');
    const { formatMoney } = require('../src/utils');
    const pastWhere = "EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id) AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id = t.id AND l.status = 'active')";
    const [[pastCount]] = await pool.query(`SELECT COUNT(*) AS n FROM tenants t WHERE ${pastWhere}`);
    const [[pastPaid]] = await pool.query(`SELECT COALESCE(SUM(rp.amount), 0) AS total FROM rent_payments rp WHERE rp.voided_at IS NULL AND rp.tenant_id IN (SELECT t.id FROM tenants t WHERE ${pastWhere})`);
    assert.ok(out.html.includes(`<div class="kpi-value">${Number(pastCount.n)}</div>`), 'The first box must show the past tenant count.');
    assert.ok(out.html.includes(formatMoney(pastPaid.total, CURRENCY)), 'The second box must show rent from past tenants only.');

    // Every main page should render for the owner.
    for (const path of ['/properties', '/tenants', '/reports', '/maintenance', '/team', '/settings', '/account']) {
      out = await owner.get(path);
      assert.equal(out.res.status, 200, `${path} should load for the owner.`);
    }

    /* ------------------------------ security ------------------------------ */
    const stranger = new Client(base);

    // Security headers on the sign-in page.
    const loginPage = await stranger.get('/login');
    const headers = loginPage.res.headers;
    assert.match(headers.get('content-security-policy') || '', /default-src 'self'/, 'A strict Content-Security-Policy is required.');
    assert.match(headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.match(headers.get('referrer-policy') || '', /no-referrer/);
    assert.equal(headers.get('x-powered-by'), null, 'The server must not announce Express.');
    assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');

    // Signed-out visitors are sent to the sign-in page.
    for (const path of ['/dashboard', '/ledger', '/properties', '/reports', '/reports/export/payments', '/settings', '/team', '/activity', '/ledger/reports']) {
      const result = await stranger.get(path);
      assert.equal(result.res.status, 302, `${path} must redirect when signed out.`);
      assert.match(result.res.headers.get('location') || '', /^\/login/, `${path} must redirect to /login.`);
    }

    // A form post needs the right security token.
    const noToken = await fetch(`${base}/properties`, {
      method: 'POST',
      headers: { Cookie: owner.cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'name=NoTokenProperty',
      redirect: 'manual',
    });
    assert.equal(noToken.status, 403, 'A POST without a security token must be blocked.');
    out = await owner.post('/properties', { _csrf: 'wrong-token', name: 'BadTokenProperty' });
    assert.equal(out.res.status, 403, 'A POST with a wrong security token must be blocked.');
    [[countRow]] = await pool.query("SELECT COUNT(*) AS n FROM properties WHERE name IN ('NoTokenProperty', 'BadTokenProperty')");
    assert.equal(Number(countRow.n), 0, 'Blocked posts must not change data.');

    // Sign-in only redirects to local pages.
    async function loginWithNext(next) {
      const client = new Client(base);
      return client.post('/login', { email: 'asha@test.local', password: 'StrongPass!234', next }, { tokenPath: '/login' });
    }
    for (const badNext of ['//evil.com', 'https://evil.com', '/%2F%2Fevil.com', '/\\evil.com']) {
      out = await loginWithNext(badNext);
      const location = expectRedirect(out, '/dashboard', `blocked redirect ${badNext}`);
      assert.equal(location, '/dashboard', `next=${badNext} must not leave the app.`);
    }
    out = await loginWithNext('/ledger');
    assert.equal(expectRedirect(out, '/ledger', 'local redirect after sign-in'), '/ledger');

    // A failed sign-in is written to the activity log.
    const failed = new Client(base);
    out = await failed.post('/login', { email: 'nobody@test.local', password: 'NotThePassword1', next: '' }, { tokenPath: '/login' });
    assert.equal(out.res.status, 401);
    const [[failedRow]] = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.login_failed' AND details LIKE '%nobody@test.local%'");
    assert.ok(Number(failedRow.n) >= 1, 'A failed sign-in must be logged.');

    // Private pages are not cached.
    out = await owner.get('/dashboard');
    assert.equal(out.res.headers.get('cache-control'), 'no-store', 'Signed-in pages must not be cached.');

    // Signing out clears the cookie and ends the session.
    const leaver = new Client(base);
    out = await leaver.post('/login', { email: 'asha@test.local', password: 'StrongPass!234', next: '' }, { tokenPath: '/login' });
    expectRedirect(out, '/dashboard', 'sign in before sign out');
    out = await leaver.post('/logout', {}, { tokenPath: '/account' });
    expectRedirect(out, '/login?signed_out=1', 'sign out');
    assert.match(out.res.headers.get('set-cookie') || '', /rentsystem\.sid=;/, 'Sign out must clear the session cookie.');
    out = await leaver.get('/dashboard');
    assert.equal(out.res.status, 302, 'The old session must stop working after sign out.');
    expectRedirect(out, '/login', 'old session after sign out');

    // Passwords longer than 72 bytes are refused.
    out = await owner.post('/team', { name: 'Long Pass', email: 'longpass@test.local', password: 'a'.repeat(73) });
    assert.equal(out.res.status, 422, 'A password over 72 characters must be refused.');
    assert.match(out.html, /72 characters or fewer/);
    const [[longRow]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE email = 'longpass@test.local'");
    assert.equal(Number(longRow.n), 0, 'The refused manager must not be created.');

    // A password reset signs the manager out on all other devices.
    const [[managerUser]] = await pool.query("SELECT id FROM users WHERE email = 'manager@test.local'");
    out = await owner.post(`/team/${managerUser.id}`, {
      name: 'Daudi Manager', email: 'manager@test.local', password: 'NewManagerPass!234',
    });
    expectRedirect(out, '/team', 'reset manager password');
    out = await manager.get('/dashboard');
    assert.equal(out.res.status, 302, 'The old manager session must end after a password reset.');
    expectRedirect(out, '/login', 'old manager session');
    const managerAgain = new Client(base);
    out = await managerAgain.post('/login', { email: 'manager@test.local', password: 'NewManagerPass!234', next: '' }, { tokenPath: '/login' });
    expectRedirect(out, '/dashboard', 'manager signs in with the new password');

    // Too many wrong current passwords are stopped.
    for (let i = 0; i < 9; i += 1) {
      out = await owner.post('/account/password', {
        current_password: `wrong-${i}`, new_password: 'AnotherPass!234', confirm_password: 'AnotherPass!234',
      });
    }
    out = await owner.get('/account');
    assert.match(out.html, /Too many password attempts/, 'Wrong password tries must be limited.');

    // Too many wrong sign-ins are stopped (run last: it locks this address for a while).
    const guesser = new Client(base);
    for (let i = 0; i < 13; i += 1) {
      out = await guesser.post('/login', { email: 'asha@test.local', password: `bad-${i}`, next: '' }, { tokenPath: '/login' });
    }
    out = await guesser.get('/login');
    assert.match(out.html, /Too many sign-in attempts/, 'Wrong sign-in tries must be limited.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (app.locals.sessionStore && app.locals.sessionStore.close) app.locals.sessionStore.close();
    await closeDatabase();
  }
});
