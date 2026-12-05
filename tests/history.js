#!/usr/bin/env node
'use strict';

/**
 * Visitor and sign-in history: monthly archives, migration from the old single-file
 * log, and that nothing is dropped after 90 days (npm run test:history).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Visits = require('../src/visits');
const { Accounts } = require('../src/accounts');
const { monthOf, monthStart, monthEnd, monthsOverlapping, parseRange, makeSeries } = require('../src/months');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
const results = [];
async function check(name, fn) {
  try { await fn(); passed++; results.push(`  ok   ${name}`); } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 6).join('\n       ')}`);
  }
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'));
}

function writeVisits(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'visits.json'), JSON.stringify({ version: 1, uas: ['Mozilla/5.0 Chrome/120'], ...state }));
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function hit(t, ip, extra = {}) {
  return { t, ip, u: 0, dur: extra.dur ?? 0, last: t, ...extra };
}

// Mid-month instants so timezone fuzz doesn't change the UTC month.
const OCT = Date.UTC(2026, 9, 15, 12);   // 2026-10
const NOV = Date.UTC(2026, 10, 15, 12);  // 2026-11
const DEC = Date.UTC(2026, 11, 15, 12);  // 2026-12
const JUL = Date.UTC(2026, 6, 15, 12);   // 2026-07, well past 90 days from mid-December
const NOW = Date.UTC(2026, 11, 20, 18);  // 20 Dec 2026

function open(dir, now = NOW) {
  return new Visits(dir, { now: () => now });
}

async function unitMonths() {
  await check('months: overlapping list and range parsing', () => {
    assert.deepEqual(monthsOverlapping(OCT, DEC), ['2026-10', '2026-11', '2026-12']);
    assert.deepEqual(monthsOverlapping(OCT, monthEnd('2026-12')), ['2026-10', '2026-11', '2026-12']);
    assert.equal(monthOf(OCT), '2026-10');
    assert.equal(monthStart('2026-10'), Date.UTC(2026, 9, 1));
    assert.equal(monthEnd('2026-10'), Date.UTC(2026, 10, 1));
    const week = parseRange('7d', NOW);
    assert.equal(week.range, '7d');
    assert.equal(week.to - week.from, 7 * DAY + 1);
    const all = parseRange('all', NOW, JUL);
    assert.equal(all.range, 'all');
    assert.equal(all.from, JUL);
    const month = parseRange('2026-10', NOW);
    assert.equal(month.from, monthStart('2026-10'));
    assert.equal(month.to, monthEnd('2026-10'));
    assert.equal(parseRange('nope', NOW).range, '7d');
    const series = makeSeries(NOW - 7 * DAY, NOW, 0);
    assert.equal(series.bucket, 'day');
    assert.equal(makeSeries(NOW - HOUR * 12, NOW, 0).bucket, 'hour');
    assert.equal(makeSeries(NOW - 200 * DAY, NOW, 0).bucket, 'week');
    assert.equal(makeSeries(NOW - 900 * DAY, NOW, 0).bucket, 'month');
  });
}

async function unitVisits() {
  const dir = tmp();
  const labels = { '10.0.0.1': 'Alice' };
  writeVisits(dir, {
    labels,
    mine: ['10.0.0.9|0'],
    hits: [
      hit(JUL, '10.0.0.2', { tabs: ['stats'] }),
      hit(OCT, '10.0.0.1', { tabs: ['activity'], dur: 30_000 }),
      hit(OCT, '10.0.0.9'), // admin, via mine key
      hit(NOV, '10.0.0.1', { dur: 10_000 }),
      hit(NOV, '10.0.0.3', { b: 'Discord link preview' }),
      hit(DEC, '10.0.0.1'),
      hit(DEC, '10.0.0.4', { w: 'Tag#1234' }),
    ],
  });

  const v = open(dir);
  await check('migration: past months become write-once archive files, live keeps the current month', () => {
    const live = readJson(path.join(dir, 'visits.json'));
    assert.equal(live.hits.length, 2, 'December stays in the live file');
    assert.ok(live.hits.every((h) => monthOf(h.t) === '2026-12'));
    assert.deepEqual(live.labels, labels, 'IP names are kept');
    assert.equal(live.trackingSince, JUL);
    for (const ym of ['2026-07', '2026-10', '2026-11']) {
      const file = path.join(dir, 'visits', `${ym}.json`);
      assert.ok(fs.existsSync(file), file);
      const arch = readJson(file);
      assert.equal(arch.month, ym);
      assert.ok(arch.hits.every((h) => monthOf(h.t) === ym));
      assert.ok(arch.summary && arch.summary.firstByIp);
      assert.ok(Array.isArray(arch.uas));
    }
    assert.equal(readJson(path.join(dir, 'visits', '2026-10.json')).hits.length, 2);
    assert.equal(readJson(path.join(dir, 'visits', '2026-11.json')).hits.length, 2);
  });

  await check('migration: no hit is dropped, including ones older than 90 days', () => {
    const all = v.summary({ range: 'all', now: NOW, hideMine: false });
    assert.equal(all.totals.views, 6, 'six human page views (one of the seven hits is a bot)');
    assert.equal(all.totals.bots, 1);
    assert.equal(all.trackingSince, JUL);
    assert.deepEqual(all.months, ['2026-07', '2026-10', '2026-11', '2026-12']);
    const days = (NOW - JUL) / DAY;
    assert.ok(days > 90, `July is ${days.toFixed(0)} days before now`);
  });

  await check('migration: mine keys are stamped onto archived hits', () => {
    const oct = readJson(path.join(dir, 'visits', '2026-10.json'));
    const admin = oct.hits.find((h) => h.ip === '10.0.0.9');
    assert.equal(admin.a, 1);
  });

  const octHash = fs.readFileSync(path.join(dir, 'visits', '2026-10.json'));
  const octMtime = fs.statSync(path.join(dir, 'visits', '2026-10.json')).mtimeMs;

  await check('rollover: an existing archive is never rewritten', () => {
    v.close();
    // A leftover October hit in the live file (as if we crashed after writing the archive).
    const live = readJson(path.join(dir, 'visits.json'));
    live.hits.push(hit(OCT + HOUR, '10.0.0.8'));
    fs.writeFileSync(path.join(dir, 'visits.json'), JSON.stringify(live));
    const v2 = open(dir);
    const after = fs.readFileSync(path.join(dir, 'visits', '2026-10.json'));
    assert.equal(after.equals(octHash), true, 'October file bytes are unchanged');
    assert.equal(fs.statSync(path.join(dir, 'visits', '2026-10.json')).mtimeMs, octMtime);
    const liveAfter = readJson(path.join(dir, 'visits.json'));
    assert.ok(!liveAfter.hits.some((h) => monthOf(h.t) === '2026-10'), 'stale live copies of October are dropped');
    assert.ok(!liveAfter.hits.some((h) => h.ip === '10.0.0.8'), 'the leftover hit is not merged (archive was already written)');
    v2.close();
  });

  await check('summary: 7d, 90d, a named month, 1y and all time', () => {
    const v3 = open(dir);
    const week = v3.summary({ range: '7d', now: NOW, hideMine: false });
    assert.equal(week.totals.views, 2, 'only mid-December is inside 7 days of the 20th');
    assert.equal(week.bucket, 'day');
    const ninety = v3.summary({ range: '90d', now: NOW, hideMine: false });
    // 20 Dec - 90d is 21 Sep, so Oct, Nov, Dec (not July)
    assert.equal(ninety.totals.views, 5);
    assert.ok(ninety.totals.views < v3.summary({ range: 'all', now: NOW, hideMine: false }).totals.views);
    const oct = v3.summary({ range: '2026-10', now: NOW, hideMine: false });
    assert.equal(oct.range, '2026-10');
    assert.equal(oct.totals.views, 2);
    assert.ok(oct.visitors.every((x) => x.ip === '10.0.0.1' || x.ip === '10.0.0.9'));
    const year = v3.summary({ range: '1y', now: NOW, hideMine: false });
    assert.equal(year.totals.views, 6);
    assert.equal(year.bucket, 'week');
    v3.close();
  });

  await check('summary: hideMine, returning visitors, labels and signed-in accounts', () => {
    const v3 = open(dir);
    const hidden = v3.summary({ range: 'all', now: NOW, hideMine: true });
    assert.equal(hidden.totals.views, 5, 'admin visit hidden');
    assert.ok(!hidden.visitors.some((x) => x.ip === '10.0.0.9'));
    const shown = v3.summary({ range: 'all', now: NOW, hideMine: false });
    assert.ok(shown.visitors.some((x) => x.ip === '10.0.0.9' && x.mine));
    const alice = shown.visitors.find((x) => x.ip === '10.0.0.1');
    assert.equal(alice.label, 'Alice');
    assert.equal(alice.returning, true, 'Alice visited on more than one day');
    const dec = v3.summary({ range: '2026-12', now: NOW, hideMine: false });
    const aliceDec = dec.visitors.find((x) => x.ip === '10.0.0.1');
    assert.equal(aliceDec.returning, true, 'Alice was also seen before December');
    const newbie = dec.visitors.find((x) => x.ip === '10.0.0.4');
    assert.equal(newbie.returning, false);
    assert.equal(newbie.account, 'Tag#1234');
    assert.equal(dec.totals.signedIn, 1);
    v3.close();
  });

  await check('clear: archive files go, IP names stay', () => {
    const v3 = open(dir);
    v3.clear();
    assert.equal(fs.existsSync(path.join(dir, 'visits', '2026-10.json')), false);
    const live = readJson(path.join(dir, 'visits.json'));
    assert.equal(live.hits.length, 0);
    assert.equal(live.labels['10.0.0.1'], 'Alice');
    assert.equal(live.trackingSince, null);
    const empty = v3.summary({ range: 'all', now: NOW });
    assert.equal(empty.totals.views, 0);
    v3.close();
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

async function unitAccounts() {
  const dir = tmp();
  const a = new Accounts(dir, { now: () => NOW });
  a.signIn({ uid: 1, battletag: 'Old#1', slugs: ['a-b'], now: JUL });
  a.signIn({ uid: 1, battletag: 'Old#1', slugs: ['a-b'], now: OCT });
  a.failed('denied', { now: NOV });
  a.signIn({ uid: 2, battletag: 'New#2', slugs: ['c-d'], now: DEC });

  await check('accounts: past months of the sign-in log are archived, current month stays live', () => {
    const live = readJson(path.join(dir, 'accounts.json'));
    assert.equal(live.log.length, 1);
    assert.equal(live.log[0].uid, '2');
    assert.equal(Object.keys(live.accounts).length, 2, 'account records themselves stay in accounts.json');
    for (const ym of ['2026-07', '2026-10', '2026-11']) {
      const file = path.join(dir, 'accounts', `${ym}.json`);
      assert.ok(fs.existsSync(file), file);
      assert.equal(readJson(file).month, ym);
    }
  });

  const octPath = path.join(dir, 'accounts', '2026-10.json');
  const octHash = fs.readFileSync(octPath);

  await check('accounts: archives are not rewritten, and history older than 90 days is still counted', () => {
    a.failed('error', { now: OCT + HOUR, uid: 9 }); // leftover; must not rewrite October
    const after = fs.readFileSync(octPath);
    assert.equal(after.equals(octHash), true);
    const all = a.summary({ range: 'all', now: NOW, rosterSlugs: ['a-b', 'c-d'] });
    assert.equal(all.totals.signIns, 3);
    assert.equal(all.totals.failed, 1, 'the leftover October failure was not merged into a written archive');
    assert.equal(all.totals.allAccounts, 2);
    assert.equal(all.totals.claimed, 2);
    const ninety = a.summary({ range: '90d', now: NOW });
    assert.ok(ninety.totals.signIns < all.totals.signIns, 'July is outside 90 days');
    const oct = a.summary({ range: '2026-10', now: NOW });
    assert.equal(oct.totals.signIns, 1);
  });

  await check('accounts: more than 5000 log entries are kept', () => {
    const dir2 = tmp();
    const start = Date.UTC(2025, 0, 15, 12);
    const log = [];
    for (let i = 0; i < 5100; i++) log.push({ t: start + i * 1000, uid: String(i), r: 'denied', c: 0 });
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, 'accounts.json'), JSON.stringify({ version: 1, accounts: {}, log }));
    const acc = new Accounts(dir2, { now: () => Date.UTC(2025, 0, 20) });
    const live = readJson(path.join(dir2, 'accounts.json'));
    assert.equal(live.log.length, 5100, 'all entries are in the current month and none were capped');
    const s = acc.summary({ range: 'all', now: Date.UTC(2025, 0, 20) });
    assert.equal(s.totals.failed, 5100);
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

async function gitignore() {
  await check('gitignore: data/ covers the live files and the monthly archives', () => {
    const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    assert.match(gi, /^data\/\*\*$/m);
    assert.match(gi, /^!data\/bis-source-state\.json$/m);
    const out = execFileSync('git', [
      'check-ignore',
      'data/visits.json', 'data/visits/2020-01.json',
      'data/accounts.json', 'data/accounts/2020-01.json',
    ], { cwd: ROOT, encoding: 'utf8' });
    const ignored = out.split('\n').filter(Boolean);
    assert.deepEqual(ignored, [
      'data/visits.json', 'data/visits/2020-01.json',
      'data/accounts.json', 'data/accounts/2020-01.json',
    ]);
    // The BiS refresh state is the one file under data/ that is committed.
    assert.throws(() => execFileSync('git', ['check-ignore', 'data/bis-source-state.json'], { cwd: ROOT, stdio: 'pipe' }));
  });
}

(async () => {
  await unitMonths();
  await unitVisits();
  await unitAccounts();
  await gitignore();
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.includes('FAIL')).length;
  console.log(`\n${passed}/${passed + failed} history checks passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err.stack || err.message); process.exit(2); });
