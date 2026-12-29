'use strict';

/**
 * Focused unit test for months behind, derived paid up to, payments and dept edits.
 * Paid up to is the anchor: months behind and debt come from it.
 * extra_debt keeps old dept from earlier years (like Pocha) or credit.
 * It checks the pure rules in src/services/ledger.js. No database is needed.
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  monthGap, monthsBehindFrom, applyDebtPosition, applyPayment, positionFromDept,
} = require('../src/services/ledger');

const RENT = 150000;

test('monthsBehindFrom: one month behind', () => {
  assert.equal(monthsBehindFrom('2026-11', '2026-12'), 1, 'Paid up to November means one month behind in December.');
});

test('monthsBehindFrom: several months behind', () => {
  assert.equal(monthsBehindFrom('2026-09', '2026-12'), 3);
  assert.equal(monthsBehindFrom('2024-10', '2026-12'), 26);
  assert.equal(monthsBehindFrom('2025-11', '2026-12'), 13, 'Works across a year change.');
});

test('monthsBehindFrom: paid ahead, same month and bad input', () => {
  assert.equal(monthsBehindFrom('2026-12', '2026-12'), 0, 'Paid to this month means not behind.');
  assert.equal(monthsBehindFrom('2027-01', '2026-12'), 0, 'Paid ahead means not behind.');
  assert.equal(monthsBehindFrom(null, '2026-12'), 0);
  assert.equal(monthGap('2026-01', '2026-12'), 11);
  assert.equal(monthGap('2026-13', '2026-12'), 0, 'A month above 12 is not valid.');
  assert.equal(monthGap('2026-00', '2026-12'), 0, 'A month below 01 is not valid.');
});

test('applyDebtPosition: one month behind in December is paid up to November', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-11' };
  const result = applyDebtPosition(lease, '2026-12');
  assert.equal(result.paid_up_to, '2026-11', 'Paid up to is kept as recorded.');
  assert.equal(result.months_behind, 1);
  assert.equal(result.ledger_balance, RENT, 'One month behind means one rent of debt.');
});

test('applyDebtPosition: several months behind', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-09' };
  const result = applyDebtPosition(lease, '2026-12');
  assert.equal(result.months_behind, 3);
  assert.equal(result.ledger_balance, RENT * 3);
});

test('applyDebtPosition: the old debt figure does not override paid up to', () => {
  const lease = { status: 'active', rent_amount: RENT, ledger_balance: 1220000, extra_debt: 0, paid_up_to: '2024-10' };
  const result = applyDebtPosition(lease, '2026-12');
  assert.equal(result.months_behind, 26);
  assert.equal(result.ledger_balance, RENT * 26, 'Debt is calculated from paid up to and rent.');
});

test('applyDebtPosition: old dept from earlier years stays (Pocha exception)', () => {
  const pocha = { status: 'active', rent_amount: 200000, extra_debt: 1300000, paid_up_to: '2026-09' };
  const result = applyDebtPosition(pocha, '2026-12');
  assert.equal(result.months_behind, 3);
  assert.equal(result.ledger_balance, 600000 + 1300000, 'Three months of rent plus the old dept of TZS 1,300,000.');

  const january = applyDebtPosition(pocha, '2027-01');
  assert.equal(january.months_behind, 4);
  assert.equal(january.ledger_balance, 800000 + 1300000, 'The debt grows each month and the old dept stays.');
});

test('applyDebtPosition: paid ahead and zero balance', () => {
  const ahead = applyDebtPosition({ status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2027-01' }, '2026-12');
  assert.equal(ahead.months_behind, 0);
  assert.equal(ahead.paid_up_to, '2027-01', 'Paid ahead keeps the future month.');
  assert.equal(ahead.ledger_balance, 0);

  const current = applyDebtPosition({ status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-12' }, '2026-12');
  assert.equal(current.months_behind, 0);
  assert.equal(current.ledger_balance, 0);
});

test('applyDebtPosition: an ended lease keeps its stored values', () => {
  const lease = { status: 'ended', rent_amount: RENT, ledger_balance: RENT * 2, paid_up_to: '2026-05' };
  const result = applyDebtPosition(lease, '2026-12');
  assert.equal(result.months_behind, 0, 'An ended lease is not counted as behind.');
  assert.equal(result.paid_up_to, '2026-05');
  assert.equal(result.ledger_balance, RENT * 2);
});

test('applyPayment: paying one month moves paid up to the current month', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-11' };
  const result = applyPayment(lease, RENT, '2026-12');
  assert.equal(result.paid_up_to, '2026-12');
  assert.equal(result.months_behind, 0);
  assert.equal(result.balance, 0, 'No debt is left.');
});

test('applyPayment: six months behind, paying three months leaves three months', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-06' };
  const before = applyDebtPosition(lease, '2026-12');
  assert.equal(before.months_behind, 6);
  assert.equal(before.ledger_balance, RENT * 6);

  const after = applyPayment(lease, RENT * 3, '2026-12');
  assert.equal(after.paid_up_to, '2026-09', 'The payment cancels three months.');
  assert.equal(after.months_behind, 3, 'Three months are still past due.');
  assert.equal(after.balance, RENT * 3, 'The remaining debt is three months of rent.');
});

test('applyPayment: paying ahead moves paid up to into the future', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-12' };
  const result = applyPayment(lease, RENT * 2, '2026-12');
  assert.equal(result.paid_up_to, '2027-02');
  assert.equal(result.months_behind, 0);
  assert.equal(result.balance, 0);
});

test('applyPayment: part of one month becomes credit and lowers the next debt', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-06' };
  const after = applyPayment(lease, RENT * 3 + 50000, '2026-12');
  assert.equal(after.paid_up_to, '2026-09', 'Only full months move paid up to.');
  assert.equal(after.months_behind, 3);
  assert.equal(after.extra_debt, -50000, 'The extra money is stored as credit.');
  assert.equal(after.balance, RENT * 3 - 50000, 'Credit lowers the remaining debt.');

  const next = applyPayment(
    { status: 'active', rent_amount: RENT, extra_debt: after.extra_debt, paid_up_to: after.paid_up_to },
    RENT - 50000,
    '2026-12'
  );
  assert.equal(next.paid_up_to, '2026-10', 'Stored credit helps pay the next full month.');
  assert.equal(next.months_behind, 2);
  assert.equal(next.extra_debt, 0);
});

test('applyPayment: paying in full clears all debt', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-09' };
  const after = applyPayment(lease, RENT * 3, '2026-12');
  assert.equal(after.paid_up_to, '2026-12');
  assert.equal(after.months_behind, 0);
  assert.equal(after.balance, 0);
});

test('applyPayment: Pocha pays months first, then the old dept goes down', () => {
  const pocha = { status: 'active', rent_amount: 200000, extra_debt: 1300000, paid_up_to: '2026-09' };
  const afterMonths = applyPayment(pocha, 600000, '2026-12');
  assert.equal(afterMonths.paid_up_to, '2026-12', 'Three months of rent clear October to December.');
  assert.equal(afterMonths.months_behind, 0);
  assert.equal(afterMonths.extra_debt, 1300000, 'The old dept stays.');
  assert.equal(afterMonths.balance, 1300000);

  const afterOld = applyPayment(
    { status: 'active', rent_amount: 200000, extra_debt: afterMonths.extra_debt, paid_up_to: afterMonths.paid_up_to },
    500000,
    '2026-12'
  );
  assert.equal(afterOld.paid_up_to, '2027-02', 'Two full months move paid up to ahead.');
  assert.equal(afterOld.extra_debt, 1200000, 'The leftover TZS 100,000 lowers the old dept.');
});

test('positionFromDept: sets the total dept exactly and keeps the chosen paid up to', () => {
  const lease = { status: 'active', rent_amount: RENT, extra_debt: 0, paid_up_to: '2026-12' };
  const result = positionFromDept(lease, '2026-10', 450000, '2026-12');
  assert.equal(result.paid_up_to, '2026-10');
  assert.equal(result.months_behind, 2);
  assert.equal(result.balance, 450000, 'The dept is exactly what the manager typed.');
  assert.equal(result.extra_debt, 150000, 'The rest is kept as old dept.');
});

test('positionFromDept: clearing the dept sets it to zero', () => {
  const pocha = { status: 'active', rent_amount: 200000, extra_debt: 1300000, paid_up_to: '2026-09' };
  const result = positionFromDept(pocha, '2026-09', 0, '2026-12');
  assert.equal(result.balance, 0, 'Dept 0 clears the dept.');
  assert.equal(result.paid_up_to, '2026-09');
  assert.equal(result.months_behind, 3, 'The months behind still count from paid up to.');
});

test('positionFromDept: Pocha old dept can be removed by typing the new total', () => {
  const pocha = { status: 'active', rent_amount: 200000, extra_debt: 1300000, paid_up_to: '2026-09' };
  const kept = positionFromDept(pocha, '2026-09', 1900000, '2026-12');
  assert.equal(kept.extra_debt, 1300000, 'Typing back the same total keeps the old dept.');
  assert.equal(kept.balance, 1900000);

  const cleared = positionFromDept(pocha, '2026-09', 600000, '2026-12');
  assert.equal(cleared.extra_debt, 0, 'Typing only three months of rent removes the old dept.');
  assert.equal(cleared.balance, 600000);
});

test('applyDebtPosition: uses the rent in force for each unpaid month', () => {
  const lease = {
    status: 'active', rent_amount: 40000, extra_debt: 0, paid_up_to: '2026-09',
    rent_history: [
      { effective_month: '2026-01', rent_amount: 50000 },
      { effective_month: '2026-12', rent_amount: 40000 },
    ],
  };
  const result = applyDebtPosition(lease, '2026-12');
  assert.equal(result.months_behind, 3);
  assert.equal(result.ledger_balance, 50000 + 50000 + 40000, 'October and November stay at 50,000; December uses 40,000.');
});

test('applyPayment: paying months uses the rent of each month', () => {
  const lease = {
    status: 'active', rent_amount: 40000, extra_debt: 0, paid_up_to: '2026-09',
    rent_history: [
      { effective_month: '2026-01', rent_amount: 50000 },
      { effective_month: '2026-12', rent_amount: 40000 },
    ],
  };
  const after = applyPayment(lease, 140000, '2026-12');
  assert.equal(after.paid_up_to, '2026-12');
  assert.equal(after.months_behind, 0);
  assert.equal(after.balance, 0, 'Three months cost 50,000 + 50,000 + 40,000.');
});

test('applyDebtPosition: does not change the input lease', () => {
  const lease = { status: 'active', rent_amount: RENT, ledger_balance: 0, paid_up_to: '2024-10' };
  applyDebtPosition(lease, '2026-12');
  assert.equal(lease.paid_up_to, '2024-10');
  assert.equal(lease.ledger_balance, 0);
  assert.equal(lease.months_behind, undefined);
});
