'use strict';

/**
 * Showcase demo data for Rent System.
 *
 * It loads into the separate demo database only (DEMO_DB_NAME). Real records
 * live in the main database and are never touched by this module.
 */

const bcrypt = require('bcryptjs');
const { syncMaintenanceExpense } = require('./maintenance');
const {
  todayInTz, addMonths, addDays, monthBounds, monthLabel,
} = require('../utils');

const DEMO_OWNER = { name: 'Salma Abdallah', email: 'demo@rentsystem.test', password: 'Demo@12345' };
const DEMO_MANAGER = { name: 'Bakari Juma', email: 'demo-manager@rentsystem.test', password: 'Manager@12345' };
// Details shown on the sign-in page.
const DEMO_LOGIN = { email: DEMO_OWNER.email, password: DEMO_OWNER.password };

const CURRENCY = 'TZS';
const TIMEZONE = 'Africa/Dar_es_Salaam';
// Sessions stay in the main database, so app_sessions is not in this list.
const TABLES = [
  'audit_logs', 'rent_payments', 'rent_reports', 'expenses', 'maintenance',
  'lease_rent_history', 'leases', 'tenants', 'units', 'properties', 'users', 'settings',
];

/** Replace everything in the demo database with the showcase portfolio. */
async function seedDemoData(db) {
  const today = todayInTz(TIMEZONE);
  const currentMonth = today.slice(0, 7);
  const prevMonth = addMonths(currentMonth, -1);
  const firstOfMonth = (monthsBack) => `${addMonths(currentMonth, -monthsBack)}-01`;
  const dateInMonth = (month, day) => {
    const { days } = monthBounds(month);
    const date = `${month}-${String(Math.min(day, days)).padStart(2, '0')}`;
    return date > today ? today : date;
  };

  const connection = await db.getConnection();
  try {
    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of TABLES) await connection.query(`TRUNCATE TABLE ${table}`);
    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    connection.release();
  }

  await db.query(
    `INSERT INTO settings (id, org_name, phone, email, address, city, country, currency, timezone, invoice_prefix, receipt_prefix, payment_instructions, receipt_note)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'INV', 'RCP', ?, ?)`,
    ['Demo Rentals', '+255 712 000 111', 'accounts@rentsystem.test', '14 Malik Road', 'Arusha', 'Tanzania', CURRENCY, TIMEZONE,
      'Lipa Namba 123456 — Demo Rentals. Please use the invoice number as the payment reference.',
      'Thank you for paying your rent on time.']
  );

  const ownerHash = await bcrypt.hash(DEMO_OWNER.password, 11);
  const managerHash = await bcrypt.hash(DEMO_MANAGER.password, 11);
  const [ownerResult] = await db.query(
    "INSERT INTO users (name, email, password_hash, role, is_active) VALUES (?, ?, ?, 'owner', 1)",
    [DEMO_OWNER.name, DEMO_OWNER.email, ownerHash]
  );
  const ownerId = ownerResult.insertId;
  await db.query(
    "INSERT INTO users (name, email, password_hash, role, is_active) VALUES (?, ?, ?, 'manager', 1)",
    [DEMO_MANAGER.name, DEMO_MANAGER.email, managerHash]
  );

  /* ---------------------------- properties ---------------------------- */

  async function addProperty(name, address, city, region, country, notes) {
    const [result] = await db.query(
      'INSERT INTO properties (name, address, city, region, country, notes) VALUES (?, ?, ?, ?, ?, ?)',
      [name, address, city, region, country, notes]
    );
    return result.insertId;
  }

  const upanga = await addProperty('Upanga Garden Flats', '14 Malik Road', 'Dar es Salaam', 'Ilala', 'Tanzania',
    'Three-storey block with a shared water tank and borehole. Caretaker: Musa, on site from 07:00 to 18:00.');
  const kigamboni = await addProperty('Kigamboni Beach House', 'Plot 22, Kibada Road', 'Dar es Salaam', 'Kigamboni', 'Tanzania',
    'Main house and annex cottage share one gate. Pool service comes on the first Monday of each month.');
  const arusha = await addProperty('Arusha City Centre', 'Sokoine Road', 'Arusha', 'Arusha CBD', 'Tanzania',
    'Mixed-use building: one ground-floor shop and one first-floor office suite.');

  /* ------------------------------- units ------------------------------- */

  async function addUnit(propertyId, label, type, bedrooms, bathrooms, rent, status, notes) {
    const [result] = await db.query(
      `INSERT INTO units (property_id, label, unit_type, bedrooms, bathrooms, rent_amount, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [propertyId, label, type, bedrooms, bathrooms, Number(rent).toFixed(2), status, notes || null]
    );
    return result.insertId;
  }

  const flat1a = await addUnit(upanga, 'Flat 1A', 'Apartment', 2, 1, 850000, 'vacant', 'Corner unit facing the garden. Prepaid meter.');
  const flat2b = await addUnit(upanga, 'Flat 2B', 'Apartment', 2, 1, 900000, 'vacant', 'Balcony faces Malik Road.');
  const flat3c = await addUnit(upanga, 'Flat 3C', 'Apartment', 3, 2, 1200000, 'vacant', 'Top floor with a small store.');
  const studio4 = await addUnit(upanga, 'Studio 4', 'Studio', 1, 1, 450000, 'vacant', 'Furnished studio on the ground floor.');
  await addUnit(upanga, 'Flat 5D', 'Apartment', 2, 1, 800000, 'vacant', 'Newly tiled, ready for a tenant.');
  const mainHouse = await addUnit(kigamboni, 'Main House', 'House', 4, 3, 2500000, 'vacant', 'Includes a detached staff room.');
  const annex = await addUnit(kigamboni, 'Annex Cottage', 'House', 2, 1, 1100000, 'vacant', 'Separate entrance from the beach road.');
  const shop3 = await addUnit(arusha, 'Shop No. 3', 'Shop', null, null, 700000, 'vacant', 'Ground-floor shop with a roller shutter.');
  await addUnit(arusha, 'Office Suite 1', 'Office', null, 2, 1000000, 'maintenance', 'First-floor office. Ceiling repairs before the next tenant.');

  /* ------------------------------ tenants ------------------------------ */

  async function addTenant(fullName, phone, email, nationalId, emergencyName, emergencyPhone, notes) {
    const [result] = await db.query(
      `INSERT INTO tenants (full_name, phone, email, national_id, emergency_name, emergency_phone, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [fullName, phone, email, nationalId, emergencyName, emergencyPhone, notes || null]
    );
    return result.insertId;
  }

  const amina = await addTenant('Amina Mwangi', '+255 712 100 201', 'amina.mwangi@example.com', '19880412-00123-00001-12', 'Peter Mwangi', '+255 712 100 299', 'Pays by M-Pesa on the 3rd or 4th of each month.');
  const joseph = await addTenant('Joseph Mrema', '+255 754 200 302', 'joseph.mrema@example.com', '19910220-00245-00002-34', 'Lucy Mrema', '+255 754 200 399', 'Works night shifts; call before 10:00.');
  const neema = await addTenant('Neema Joseph', '+255 715 300 403', 'neema.joseph@example.com', '19950705-00312-00003-56', 'Joseph Mwita', '+255 715 300 499', 'Prefers bank transfer. Two invoices are currently unpaid.');
  const hassan = await addTenant('Hassan Ali', '+255 767 400 504', 'hassan.ali@example.com', '19871111-00401-00004-78', 'Fatma Ali', '+255 767 400 599', 'One month behind on rent after a change of job.');
  const grace = await addTenant('Grace Mollel', '+255 784 500 605', 'grace.mollel@example.com', '19830130-00517-00005-90', 'Daniel Mollel', '+255 784 500 699', 'Main house tenant since last year. Keeps the garden well.');
  const zainab = await addTenant('Zainab Said', '+255 713 600 706', 'zainab.said@example.com', '19900909-00631-00006-11', 'Salim Said', '+255 713 600 799', 'Runs a tailoring and fabric shop. Always pays by bank transfer.');
  const peter = await addTenant('Peter Kimaro', '+255 756 700 807', 'peter.kimaro@example.com', '19921212-00744-00007-23', 'Anna Kimaro', '+255 756 700 899', 'Moved into the Annex Cottage part-way through the month. First invoice is prorated.');
  await addTenant('Daniel Otieno', '+255 762 800 908', 'daniel.otieno@example.com', '19860618-00856-00008-35', 'Mary Otieno', '+255 762 800 999', 'Prospective tenant for Flat 5D. Viewing arranged; no lease yet.');

  /* ------------------------------- leases ------------------------------ */

  const peterStart = today >= `${currentMonth}-10` ? `${currentMonth}-10` : `${addMonths(currentMonth, -1)}-20`;

  async function addLease({ tenantId, unitId, startDate, endDate, rent, billingDay, deposit, notes }) {
    const [result] = await db.query(
      `INSERT INTO leases (tenant_id, unit_id, start_date, end_date, rent_amount, billing_day, deposit_amount, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [tenantId, unitId, startDate, endDate || null, Number(rent).toFixed(2), billingDay, Number(deposit || 0).toFixed(2), notes || null]
    );
    await db.query("UPDATE units SET status = 'occupied' WHERE id = ?", [unitId]);
    return {
      id: result.insertId, name: '', tenantId, unitId, start_date: startDate, end_date: endDate || null,
      rent_amount: Number(rent).toFixed(2), billing_day: billingDay,
    };
  }

  const leases = [
    await addLease({ tenantId: amina, unitId: flat1a, startDate: firstOfMonth(8), rent: 850000, billingDay: 5, deposit: 850000, notes: 'One-year renewable lease. Water included up to TZS 30,000 per month.' }),
    await addLease({ tenantId: joseph, unitId: flat2b, startDate: firstOfMonth(5), rent: 900000, billingDay: 1, deposit: 900000, notes: 'Six-month lease, then month to month.' }),
    await addLease({ tenantId: neema, unitId: flat3c, startDate: firstOfMonth(3), rent: 1200000, billingDay: 28, deposit: 1200000, notes: 'Rent due on the 28th by standing order.' }),
    await addLease({ tenantId: hassan, unitId: studio4, startDate: firstOfMonth(2), rent: 450000, billingDay: 1, deposit: 450000, notes: 'Furnished studio. Deposit paid in full.' }),
    await addLease({ tenantId: grace, unitId: mainHouse, startDate: firstOfMonth(10), rent: 2500000, billingDay: 3, deposit: 2500000, notes: 'Two-year lease with a rent review at the first anniversary.' }),
    await addLease({ tenantId: peter, unitId: annex, startDate: peterStart, rent: 1100000, billingDay: 25, deposit: 1100000, notes: 'First month is prorated from the move-in date.' }),
    await addLease({ tenantId: zainab, unitId: shop3, startDate: firstOfMonth(6), rent: 700000, billingDay: 5, deposit: 700000, notes: 'Shop lease. Tenant handles internal fit-out and signage.' }),
  ];
  const leaseByName = {};
  ['Amina', 'Joseph', 'Neema', 'Hassan', 'Grace', 'Peter', 'Zainab'].forEach((name, index) => { leases[index].name = name; leaseByName[name] = leases[index]; });

  /* --------------------------- rent positions -------------------------- */

  // Most leases are paid up to the current month. Two are behind so the demo shows arrears.
  const behindByTenant = new Map([
    [neema, prevMonth],
    [hassan, addMonths(currentMonth, -2)],
  ]);
  for (const lease of leases) {
    await db.query(
      'UPDATE leases SET paid_up_to = ?, balance_as_of = ? WHERE id = ?',
      [behindByTenant.get(lease.tenantId) || currentMonth, currentMonth, lease.id]
    );
  }

  // Real payments for some tenants, so the demo has receipts and money collected this month.
  const { recordPayment } = require('./ledger');
  const demoPayments = [
    { name: 'Amina', amount: 850000, day: 4, method: 'mobile_money', reference: 'MP-77120' },
    { name: 'Joseph', amount: 900000, day: 2, method: 'bank_transfer', reference: 'KCB-4471' },
    { name: 'Grace', amount: 2500000, day: 3, method: 'bank_transfer', reference: 'NMB-2290' },
    { name: 'Zainab', amount: 700000, day: 5, method: 'mobile_money', reference: 'MP-77311' },
  ];
  for (const item of demoPayments) {
    await recordPayment({
      leaseId: leaseByName[item.name].id,
      amount: item.amount,
      paidOn: dateInMonth(currentMonth, item.day),
      method: item.method,
      reference: item.reference,
      notes: `Rent for ${monthLabel(currentMonth)}`,
      recordedBy: ownerId,
      todayMonth: currentMonth,
    });
  }

  /* ------------------------------ expenses ----------------------------- */

  async function addExpense(propertyId, category, date, amount, payee, description, reference) {
    await db.query(
      `INSERT INTO expenses (property_id, category, expense_date, amount, payee, description, reference, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [propertyId, category, date, amount.toFixed(2), payee, description, reference, ownerId]
    );
  }

  const recentMonths = [addMonths(currentMonth, -2), prevMonth, currentMonth];
  for (const m of recentMonths) {
    await addExpense(upanga, 'Security', dateInMonth(m, 4), 120000, 'Upanga Guards Ltd', `Night security service — ${monthLabel(m)}`, `UG-${m.replace('-', '')}`);
    await addExpense(kigamboni, 'Cleaning', dateInMonth(m, 7), 80000, 'Bahari Cleaners', `Garden and pool cleaning — ${monthLabel(m)}`, `BC-${m.replace('-', '')}`);
    await addExpense(arusha, 'Utilities', dateInMonth(m, 9), 45000, 'TANESCO', `Common-area electricity — ${monthLabel(m)}`, `TAN-${m.replace('-', '')}`);
  }
  await addExpense(upanga, 'Insurance', dateInMonth(currentMonth, 2), 350000, 'Zanzibar Insurance Corp', 'Annual block insurance premium', 'ZIC-2026-118');
  await addExpense(kigamboni, 'Utilities', dateInMonth(currentMonth, 6), 95000, 'DAWASA', 'Water bill for the compound', 'DW-55210');
  await addExpense(upanga, 'Property management', dateInMonth(prevMonth, 20), 180000, 'Demo Property Care', 'Monthly letting and rent collection fee', 'APC-INV-0912');

  /* ----------------------------- maintenance --------------------------- */

  async function addMaintenance({ propertyId, unitId, title, description, priority, status, reportedOn, resolvedOn, vendor, cost }) {
    const [result] = await db.query(
      `INSERT INTO maintenance (property_id, unit_id, title, description, priority, status, reported_on, resolved_on, vendor, cost, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [propertyId, unitId || null, title, description, priority, status, reportedOn, resolvedOn || null, vendor || null, cost.toFixed(2), ownerId]
    );
    await syncMaintenanceExpense(db, result.insertId, ownerId, TIMEZONE);
    return result.insertId;
  }

  await addMaintenance({
    propertyId: upanga, unitId: flat1a, title: 'Leaking kitchen tap', priority: 'medium', status: 'resolved',
    description: 'Tenant reported a steady drip under the kitchen sink. Washer and mixer cartridge replaced; cupboard dried out.',
    reportedOn: addDays(today, -18), resolvedOn: addDays(today, -15), vendor: 'Juma Plumbing', cost: 85000,
  });
  await addMaintenance({
    propertyId: kigamboni, unitId: annex, title: 'Water pump not switching on', priority: 'urgent', status: 'open',
    description: 'Annex has no running water since yesterday evening. The pressure switch may have failed. Electrician and plumber asked to attend together.',
    reportedOn: addDays(today, -2), resolvedOn: null, vendor: 'Coastline Electrical', cost: 150000,
  });
  await addMaintenance({
    propertyId: upanga, unitId: null, title: 'Repaint stairwell and ground-floor corridor', priority: 'medium', status: 'in_progress',
    description: 'Painter has scraped and primed the walls. Two coats of washable emulsion still to be applied.',
    reportedOn: addDays(today, -7), resolvedOn: null, vendor: 'Kibo Painters', cost: 300000,
  });
  await addMaintenance({
    propertyId: arusha, unitId: shop3, title: 'Replace shop shutter lock', priority: 'high', status: 'resolved',
    description: 'Shutter padlock was stiff and the hasp was bent. Replaced under the security company warranty at no charge.',
    reportedOn: addDays(today, -25), resolvedOn: addDays(today, -24), vendor: 'Arusha Secure', cost: 0,
  });

  /* ------------------------------ audit log ---------------------------- */

  const auditRows = [
    ['setup.completed', 'user', ownerId, 'Demo portfolio created with owner and manager accounts.'],
    ['property.created', 'property', upanga, 'Added property "Upanga Garden Flats".'],
    ['property.created', 'property', kigamboni, 'Added property "Kigamboni Beach House".'],
    ['property.created', 'property', arusha, 'Added property "Arusha City Centre".'],
    ['lease.started', 'lease', leaseByName.Grace.id, 'Started lease for Grace Mollel at Kigamboni Beach House · Main House.'],
    ['maintenance.updated', 'maintenance', null, 'Resolved "Leaking kitchen tap"; cost 85000 logged as an expense.'],
  ];
  for (const [action, entityType, entityId, details] of auditRows) {
    await db.query(
      'INSERT INTO audit_logs (user_id, actor_name, action, entity_type, entity_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ownerId, DEMO_OWNER.name, action, entityType, entityId, details, '127.0.0.1']
    );
  }

  const [[counts]] = await db.query(
    `SELECT (SELECT COUNT(*) FROM properties) AS properties, (SELECT COUNT(*) FROM units) AS units,
            (SELECT COUNT(*) FROM tenants) AS tenants, (SELECT COUNT(*) FROM leases WHERE status = 'active') AS leases,
            (SELECT COUNT(*) FROM rent_payments) AS payments,
            (SELECT COUNT(*) FROM expenses) AS expenses, (SELECT COUNT(*) FROM maintenance) AS maintenance`
  );
  return counts;
}

module.exports = { seedDemoData, DEMO_LOGIN, DEMO_OWNER, DEMO_MANAGER };
