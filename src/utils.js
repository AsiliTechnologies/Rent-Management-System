'use strict';

/**
 * Shared formatting, validation and date helpers.
 * Money is calculated in integer cents to avoid floating point errors.
 */

const ZERO_DECIMAL = new Set(['TZS', 'UGX', 'JPY', 'KRW', 'VND', 'RWF', 'BIF', 'XOF', 'XAF']);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ------------------------------- money ------------------------------- */

function cents(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100);
}

/** Parse a form amount. Returns integer cents, or null when invalid. */
function parseAmountInput(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim().replace(/,/g, '');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  const result = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(result) ? result : null;
}

function amountInput(value) {
  return (cents(value) / 100).toFixed(2);
}

function formatMoney(value, currency = 'TZS') {
  const amount = cents(value) / 100;
  const code = String(currency || 'TZS').toUpperCase();
  const hasFraction = Math.abs(amount - Math.round(amount)) > 0.004;
  const digits = ZERO_DECIMAL.has(code) && !hasFraction ? 0 : 2;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(Math.abs(amount));
  return `${amount < 0 ? '-' : ''}${code} ${formatted}`;
}

function compactMoney(value, currency = 'TZS') {
  const amount = Number(value) || 0;
  const formatted = new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(Math.abs(amount));
  return `${amount < 0 ? '-' : ''}${currency} ${formatted}`;
}

function isValidCurrency(code) {
  const value = String(code || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(value)) return false;
  try {
    new Intl.NumberFormat('en-US', { style: 'currency', currency: value });
    return true;
  } catch {
    return false;
  }
}

function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const CURRENCY_WORDS = {
  TZS: ['Tanzanian shilling', 'Tanzanian shillings', 'cents'],
  KES: ['Kenyan shilling', 'Kenyan shillings', 'cents'],
  UGX: ['Ugandan shilling', 'Ugandan shillings', 'cents'],
  USD: ['United States dollar', 'United States dollars', 'cents'],
  EUR: ['euro', 'euros', 'cents'],
  GBP: ['pound sterling', 'pounds sterling', 'pence'],
  ZAR: ['South African rand', 'South African rand', 'cents'],
  NGN: ['Nigerian naira', 'Nigerian naira', 'kobo'],
};

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function threeDigitWords(n) {
  const parts = [];
  if (n >= 100) {
    parts.push(`${ONES[Math.floor(n / 100)]} hundred`);
    n %= 100;
  }
  if (n >= 20) {
    let tens = TENS[Math.floor(n / 10)];
    if (n % 10) tens += `-${ONES[n % 10]}`;
    parts.push(tens);
  } else if (n > 0) {
    parts.push(ONES[n]);
  }
  return parts.join(' ');
}

function integerToWords(n) {
  if (n === 0) return 'zero';
  const scales = ['', 'thousand', 'million', 'billion', 'trillion'];
  const groups = [];
  let index = 0;
  while (n > 0 && index < scales.length) {
    const group = n % 1000;
    if (group > 0) {
      const words = threeDigitWords(group);
      groups.unshift(scales[index] ? `${words} ${scales[index]}` : words);
    }
    n = Math.floor(n / 1000);
    index += 1;
  }
  return groups.join(' ');
}

function amountInWords(value, currency = 'TZS') {
  const total = cents(value);
  const major = Math.floor(total / 100);
  const minor = total % 100;
  const code = String(currency || 'TZS').toUpperCase();
  const names = CURRENCY_WORDS[code] || [code, code, 'minor units'];
  const majorName = major === 1 ? names[0] : names[1];
  let text = `${integerToWords(major)} ${majorName}`;
  if (minor > 0) {
    text += ` and ${integerToWords(minor)} ${names[2]}`;
  }
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} only`;
}

/* ------------------------------- dates ------------------------------- */

function pad(n) {
  return String(n).padStart(2, '0');
}

function todayInTz(tz = 'Africa/Dar_es_Salaam') {
  const safeTz = isValidTimezone(tz) ? tz : 'UTC';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

// Current local date and time in the portfolio time zone, as 'YYYY-MM-DD HH:MM:SS'.
// Stored times use the same clock as the dates the app shows.
function nowInTz(tz = 'Africa/Dar_es_Salaam') {
  const safeTz = isValidTimezone(tz) ? tz : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type) => (parts.find((part) => part.type === type) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 2000 || y > 2100) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function isValidMonth(value) {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function monthOf(dateStr) {
  return String(dateStr || '').slice(0, 7);
}

function monthBounds(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${pad(last)}`, days: last };
}

function addMonths(month, delta) {
  const [year, monthNumber] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, monthNumber - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function dueDateFor(month, billingDay) {
  const { days } = monthBounds(month);
  const day = Math.min(Math.max(Number(billingDay) || 1, 1), days);
  return `${month}-${pad(day)}`;
}

function formatDate(value, style = 'medium') {
  if (!value) return '—';
  const raw = String(value).slice(0, 10);
  const [y, m, d] = raw.split('-').map(Number);
  if (!y || !m || !d) return String(value);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (style === 'long') {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
  }
  if (style === 'short') {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date);
  }
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
}

function formatDateTime(value) {
  if (!value) return '—';
  const text = String(value);
  return `${formatDate(text.slice(0, 10))}, ${text.slice(11, 16)}`;
}

function todayLabel(today) {
  const [y, m, d] = today.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

function monthLabel(month, style = 'long') {
  if (!isValidMonth(month)) return month;
  const [y, m] = month.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, 1));
  if (style === 'short') return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
  return new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

function monthsBetween(from, to, max = 12) {
  if (!isValidMonth(from) || !isValidMonth(to) || from > to) return [];
  const months = [];
  let cursor = from;
  while (cursor <= to && months.length < max) {
    months.push(cursor);
    cursor = addMonths(cursor, 1);
  }
  return months;
}

/* ----------------------------- documents ----------------------------- */

function docNumber(prefix, dateOrMonth, id) {
  const digits = String(dateOrMonth || '').replace(/-/g, '').slice(0, 6);
  const cleanPrefix = String(prefix || 'DOC').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'DOC';
  return `${cleanPrefix}-${digits}-${String(id).padStart(5, '0')}`;
}

/* ------------------------------ strings ------------------------------ */

function clean(value, max = 255) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function nullable(value, max = 255) {
  const text = clean(value, max);
  return text === '' ? null : text;
}

function normEmail(value) {
  return clean(value, 160).toLowerCase();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || ''));
}

// Passwords must be 8 characters or more. bcrypt ignores bytes after 72,
// so longer passwords are refused instead of silently cut short.
function passwordProblem(value) {
  const text = String(value || '');
  if (text.length < 8) return 'Use a password with at least 8 characters.';
  if (Buffer.byteLength(text, 'utf8') > 72) return 'Use a password with 72 characters or fewer.';
  return null;
}

function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join('') || '?';
}

function truncate(value, max = 80) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const METHOD_LABELS = {
  cash: 'Cash',
  mobile_money: 'Mobile money',
  bank_transfer: 'Bank transfer',
  card: 'Card',
  cheque: 'Cheque',
  other: 'Other',
};
const PAYMENT_METHODS = Object.keys(METHOD_LABELS);

const PRIORITY_LABELS = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
const MAINTENANCE_STATUS = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved' };
const UNIT_TYPES = ['Apartment', 'House', 'Studio', 'Room', 'Shop', 'Office', 'Warehouse', 'Other'];
const EXPENSE_CATEGORIES = [
  'Utilities', 'Repairs & maintenance', 'Property management', 'Insurance',
  'Taxes & levies', 'Cleaning', 'Security', 'Other',
];

const STATUS_LABELS = {
  paid: 'Paid', partial: 'Part paid', unpaid: 'Unpaid', overdue: 'Overdue',
  active: 'Active', ended: 'Ended', vacant: 'Vacant', occupied: 'Occupied', maintenance: 'Maintenance', not_billed: 'Not billed',
  open: 'Open', in_progress: 'In progress', resolved: 'Resolved',
  void: 'Voided', valid: 'Valid',
};

const UNIT_STATUSES = ['vacant', 'occupied', 'maintenance', 'not_billed'];
const UNIT_EDITABLE_STATUSES = ['vacant', 'maintenance', 'not_billed'];

function unitAvailabilityText(status) {
  if (status === 'maintenance') return 'Under maintenance';
  if (status === 'not_billed') return "House owner's room";
  return 'Ready for a tenant';
}

const CURRENCIES = ['TZS', 'KES', 'UGX', 'USD', 'EUR', 'GBP', 'ZAR', 'NGN', 'RWF', 'ZMW', 'XOF', 'INR', 'AED', 'CAD', 'AUD'];
const TIMEZONES = [
  'Africa/Dar_es_Salaam', 'Africa/Nairobi', 'Africa/Kampala', 'Africa/Kigali', 'Africa/Lusaka',
  'Africa/Lagos', 'Africa/Accra', 'Africa/Johannesburg', 'Africa/Cairo', 'UTC',
];

function badgeTone(status) {
  const map = {
    paid: 'success', partial: 'warning', unpaid: 'neutral', overdue: 'danger',
    active: 'success', ended: 'neutral', vacant: 'success', occupied: 'info', maintenance: 'warning', not_billed: 'neutral',
    open: 'danger', in_progress: 'warning', resolved: 'success', void: 'danger', valid: 'success',
    low: 'neutral', medium: 'warning', high: 'danger', urgent: 'danger',
  };
  return map[status] || 'neutral';
}

/* ---------------------------- pagination ---------------------------- */

function paginate(total, page, perPage = 12) {
  const safeTotal = Math.max(0, Number(total) || 0);
  const pages = Math.max(1, Math.ceil(safeTotal / perPage));
  const safePage = Math.min(Math.max(1, Number(page) || 1), pages);
  const offset = (safePage - 1) * perPage;
  const from = safeTotal === 0 ? 0 : offset + 1;
  const to = Math.min(offset + perPage, safeTotal);

  const pageList = [];
  if (pages === 1) {
    pageList.push(1);
  } else {
    const wanted = new Set([1, pages]);
    for (let i = Math.max(2, safePage - 2); i <= Math.min(pages - 1, safePage + 2); i += 1) wanted.add(i);
    const numbers = [...wanted].sort((a, b) => a - b);
    numbers.forEach((number, index) => {
      if (index > 0 && number - numbers[index - 1] > 1) pageList.push('…');
      pageList.push(number);
    });
  }

  return {
    total: safeTotal, page: safePage, pages, perPage, offset, from, to,
    hasPrev: safePage > 1, hasNext: safePage < pages, pageList,
  };
}

function parsePage(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function parseId(value) {
  const text = String(value ?? '');
  if (!/^\d{1,10}$/.test(text)) return null;
  const n = Number(text);
  return n > 0 ? n : null;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  error.expose = true;
  return error;
}

module.exports = {
  ZERO_DECIMAL, MONTHS, METHOD_LABELS, PAYMENT_METHODS, PRIORITY_LABELS, MAINTENANCE_STATUS,
  UNIT_TYPES, EXPENSE_CATEGORIES, STATUS_LABELS, UNIT_STATUSES, UNIT_EDITABLE_STATUSES, unitAvailabilityText, CURRENCIES, TIMEZONES,
  cents, parseAmountInput, amountInput, formatMoney, compactMoney, isValidCurrency, isValidTimezone,
  amountInWords, todayInTz, nowInTz, isValidDate, isValidMonth, monthOf, monthBounds, addMonths, addDays,
  dueDateFor, formatDate, formatDateTime, todayLabel, monthLabel,
  monthsBetween, docNumber, clean, nullable, normEmail, isEmail, initials,
  truncate, passwordProblem, badgeTone, paginate, parsePage, parseId, httpError,
};
