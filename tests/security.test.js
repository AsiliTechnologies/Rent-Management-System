'use strict';

/**
 * Unit tests for the pure security helpers. No database is needed.
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { safeNext } = require('../src/middleware');
const { passwordProblem } = require('../src/utils');
const { validateSessionSecret } = require('../src/app');
const { csvCell } = require('../src/routes/reports');

test('safeNext: keeps local paths and blocks other sites', () => {
  assert.equal(safeNext('/invoices', '/dashboard'), '/invoices');
  assert.equal(safeNext('/dashboard?x=1', '/dashboard'), '/dashboard?x=1');
  assert.equal(safeNext('//evil.com', '/dashboard'), '/dashboard');
  assert.equal(safeNext('https://evil.com', '/dashboard'), '/dashboard');
  assert.equal(safeNext('/\\evil.com', '/dashboard'), '/dashboard');
  assert.equal(safeNext('/%2F%2Fevil.com', '/dashboard'), '/dashboard', 'Encoded double slash must not point to another host.');
  assert.equal(safeNext('/%5Cevil.com', '/dashboard'), '/dashboard', 'Encoded backslash must be blocked.');
  assert.equal(safeNext('/path\nSet-Cookie: x=1', '/dashboard'), '/dashboard', 'Control characters must be blocked.');
  assert.equal(safeNext('/%E0%A4%A', '/dashboard'), '/dashboard', 'Bad encoding must be blocked.');
  assert.equal(safeNext(null, '/dashboard'), '/dashboard');
  assert.equal(safeNext(undefined, '/dashboard'), '/dashboard');
});

test('passwordProblem: enforces 8 to 72 characters', () => {
  assert.equal(passwordProblem('12345678'), null);
  assert.match(passwordProblem('1234567'), /at least 8/);
  assert.equal(passwordProblem('a'.repeat(72)), null);
  assert.match(passwordProblem('a'.repeat(73)), /72 characters or fewer/);
  assert.match(passwordProblem('é'.repeat(37)), /72 characters or fewer/, 'The limit is measured in bytes.');
  assert.match(passwordProblem(''), /at least 8/);
});

test('validateSessionSecret: production needs a long secret', () => {
  assert.throws(() => validateSessionSecret('', true), /SESSION_SECRET must be set/);
  assert.throws(() => validateSessionSecret('short', true), /SESSION_SECRET must be set/);
  assert.doesNotThrow(() => validateSessionSecret('a'.repeat(32), true));
  assert.doesNotThrow(() => validateSessionSecret('', false), 'Development can run without a secret.');
});

test('csvCell: stops spreadsheet formulas', () => {
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(csvCell('-2+3'), "'-2+3");
  assert.equal(csvCell('@cmd'), "'@cmd");
  assert.equal(csvCell('normal text'), 'normal text');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell(null), '');
});
