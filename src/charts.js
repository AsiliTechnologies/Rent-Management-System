'use strict';

const { compactMoney } = require('./utils');

function niceCeiling(value) {
  if (value <= 0) return 4;
  const exponent = Math.floor(Math.log10(value));
  const magnitude = 10 ** exponent;
  const fraction = value / magnitude;
  let nice;
  if (fraction <= 1) nice = 1;
  else if (fraction <= 2) nice = 2;
  else if (fraction <= 2.5) nice = 2.5;
  else if (fraction <= 5) nice = 5;
  else nice = 10;
  return nice * magnitude;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

// Smooth curve through the points (Catmull-Rom), kept inside the plot area.
function smoothLine(points, top, bottom) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${round1(points[0].x)} ${round1(points[0].y)}`;
  const clamp = (y) => Math.max(top, Math.min(bottom, y));
  let d = `M ${round1(points[0].x)} ${round1(points[0].y)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] || points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] || p2;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = clamp(p1.y + (p2.y - p0.y) / 6);
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = clamp(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${round1(c1x)} ${round1(c1y)}, ${round1(c2x)} ${round1(c2y)}, ${round1(p2.x)} ${round1(p2.y)}`;
  }
  return d;
}

/**
 * Build a smooth line chart model with an area fill under each line.
 * `series` items: { label, collected, expenses } where amounts are in currency units.
 */
function buildLineChart(series, currency, options) {
  const opts = options || {};
  const collectedLabel = opts.collectedLabel || 'Collected';
  const secondLabel = opts.secondLabel || 'Expenses';
  const width = 960;
  const height = 300;
  const margin = { top: 24, right: 24, bottom: 40, left: 84 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const baseline = margin.top + plotH;

  const data = (series || []).map((item) => ({
    label: item.label,
    collected: Number(item.collected) || 0,
    expenses: Number(item.expenses) || 0,
  }));
  const peak = data.reduce((max, item) => Math.max(max, item.collected, item.expenses), 0);
  const hasData = peak > 0;
  const max = niceCeiling(peak * 1.08);

  const grid = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const value = max * ratio;
    return {
      value,
      y: margin.top + plotH - plotH * ratio,
      label: compactMoney(value, currency),
    };
  });

  const step = data.length > 1 ? plotW / (data.length - 1) : 0;
  const clamp = (y) => Math.max(margin.top, Math.min(baseline, y));
  const points = data.map((item, index) => {
    const x = data.length > 1 ? margin.left + step * index : margin.left + plotW / 2;
    return {
      label: item.label,
      x,
      collected: item.collected,
      expenses: item.expenses,
      collectedY: clamp(baseline - (item.collected / max) * plotH),
      expensesY: clamp(baseline - (item.expenses / max) * plotH),
    };
  });

  const collectedCurve = points.map((p) => ({ x: p.x, y: p.collectedY }));
  const expensesCurve = points.map((p) => ({ x: p.x, y: p.expensesY }));
  const linePath = smoothLine(collectedCurve, margin.top, baseline);
  const expensesPath = smoothLine(expensesCurve, margin.top, baseline);
  const areaFor = (curvePath) => {
    if (!points.length) return '';
    const first = points[0];
    const last = points[points.length - 1];
    return `${curvePath} L ${round1(last.x)} ${baseline} L ${round1(first.x)} ${baseline} Z`;
  };
  const hasExpenses = points.some((p) => p.expenses > 0);

  return {
    width, height, margin, plotW, plotH, baseline, grid, points,
    hasData, max, collectedLabel, secondLabel,
    linePath, areaPath: areaFor(linePath),
    expensesPath, expensesAreaPath: areaFor(expensesPath), hasExpenses,
    collectedColor: opts.collectedColor || '#1f8f85',
    secondColor: opts.secondColor || '#c97b4a',
  };
}

module.exports = { buildLineChart };
