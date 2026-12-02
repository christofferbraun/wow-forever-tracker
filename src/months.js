'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Shared time-range and UTC-month helpers for the visitor and sign-in logs. */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const RANGES = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY, '1y': 365 * DAY };
const MONTH_RE = /^\d{4}-\d{2}$/;

function monthOf(t) {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthStart(ym) {
  return Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, 1);
}

function monthEnd(ym) {
  return Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 1);
}

function monthsOverlapping(from, to) {
  const out = [];
  if (!(to > from)) return out;
  let t = monthStart(monthOf(from));
  const last = monthStart(monthOf(to - 1));
  while (t <= last) {
    out.push(monthOf(t));
    t = monthEnd(monthOf(t));
  }
  return out;
}

/** from is inclusive, to is exclusive. Unknown ranges fall back to 7 days. */
function parseRange(range, now, since) {
  const key = String(range || '7d');
  if (MONTH_RE.test(key)) {
    const from = monthStart(key);
    if (from > now) return parseRange('7d', now, since);
    return { range: key, from, to: Math.min(monthEnd(key), now + 1) };
  }
  if (key === 'all') {
    const from = Number(since);
    return { range: 'all', from: Number.isFinite(from) ? Math.min(from, now) : now, to: now + 1 };
  }
  const span = RANGES[key];
  const resolved = span ? key : '7d';
  return { range: resolved, from: now - (span || RANGES['7d']), to: now + 1 };
}

/**
 * Chart buckets: hours (≤24h), local days (≤120 days), local weeks (≤~2 years),
 * otherwise UTC months. `index(t)` is the series offset, or a number outside it.
 */
function makeSeries(from, now, tzOffset) {
  const span = now - from;
  const offset = -Number(tzOffset || 0) * MIN;
  if (span <= DAY) {
    const of = (t) => Math.floor(t / HOUR);
    const first = of(from + HOUR);
    const last = of(now);
    const series = [];
    for (let b = first; b <= last; b++) series.push({ t: b * HOUR, views: 0, ips: new Set() });
    return { bucket: 'hour', hourly: true, series, index: (t) => of(t) - first };
  }
  if (span <= 120 * DAY) {
    const of = (t) => Math.floor((t + offset) / DAY);
    const first = of(from);
    const last = of(now);
    const series = [];
    for (let b = first; b <= last; b++) series.push({ t: b * DAY - offset, views: 0, ips: new Set() });
    return { bucket: 'day', hourly: false, series, index: (t) => of(t) - first };
  }
  if (span <= 800 * DAY) {
    const of = (t) => Math.floor((t + offset) / WEEK);
    const first = of(from);
    const last = of(now);
    const series = [];
    for (let b = first; b <= last; b++) series.push({ t: b * WEEK - offset, views: 0, ips: new Set() });
    return { bucket: 'week', hourly: false, series, index: (t) => of(t) - first };
  }
  const months = monthsOverlapping(from, now + 1);
  const series = months.map((ym) => ({ t: monthStart(ym), views: 0, ips: new Set() }));
  const map = new Map(months.map((ym, i) => [ym, i]));
  return { bucket: 'month', hourly: false, series, index: (t) => map.has(monthOf(t)) ? map.get(monthOf(t)) : -1 };
}

function writeAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

module.exports = {
  MIN, HOUR, DAY, WEEK, RANGES, MONTH_RE,
  monthOf, monthStart, monthEnd, monthsOverlapping, parseRange, makeSeries, writeAtomic,
};
