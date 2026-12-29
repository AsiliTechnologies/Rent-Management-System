'use strict';

/**
 * Checks the page guide data. No database is needed.
 * Every guide step must point at a real data-tour marker in the views.
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const TOURS = require('../public/js/tour');

const EXPECTED_KEYS = [
  'dashboard', 'properties', 'property-new', 'property',
  'lease-new', 'ledger', 'room', 'payment', 'reports',
];

function viewText() {
  const dir = path.join(__dirname, '..', 'views');
  let text = '';
  for (const entry of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, entry);
    if (file.endsWith('.ejs')) text += fs.readFileSync(file, 'utf8');
  }
  return text;
}

test('page guides: every main feature has a guide', () => {
  for (const key of EXPECTED_KEYS) {
    assert.ok(TOURS[key], `Missing guide: ${key}`);
    assert.ok(Array.isArray(TOURS[key].steps) && TOURS[key].steps.length > 0, `${key} needs steps.`);
  }
});

test('page guides: each step has a title, text and a real target', () => {
  const views = viewText();
  for (const [key, tour] of Object.entries(TOURS)) {
    for (const step of tour.steps) {
      assert.ok(step.title && step.title.length > 2, `${key} step needs a title.`);
      assert.ok(step.text && step.text.length > 10, `${key} step needs help text.`);
      const match = /^\[data-tour="([a-z0-9-]+)"\]$/.exec(step.target || '');
      assert.ok(match, `${key} has an invalid target: ${step.target}`);
      assert.ok(views.includes(`data-tour="${match[1]}"`), `${key} target "${match[1]}" is not in any view.`);
    }
  }
});
