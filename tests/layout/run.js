#!/usr/bin/env node
'use strict';

/**
 * Layout tests: starts the real server on a free port with synthetic stress data, opens every
 * tab in a headless browser at a range of window sizes and fails on layout mistakes (overlaps,
 * sideways page scroll, misaligned roster columns, clipped text, scrolling side panels,
 * console errors, gold/silver/bronze portrait medals on the top item levels, and required
 * elements that must be present and visible — including the raid countdown). Then signs in
 * through a mocked Battle.net (tests/mock-bnet.js) and checks the header button, your highlighted
 * roster rows and the Profile view. At 390x844 and 1915x937 each tab is also compared to a
 * committed screenshot in tests/layout/baseline/ (frozen clock, fixture data). See "Layout tests"
 * in the README.
 *
 *   npm run test:layout
 *   npm run test:layout -- --widths 390,1500 --tabs roster,gear
 *   npm run test:layout -- --url http://127.0.0.1:3000     (an already running server; skips /admin)
 *   npm run test:layout -- --keep                          (keep the temp data dir)
 *   npm run test:layout:update-baselines                   (rewrite baselines in the pinned image)
 *
 * Environment: LAYOUT_BROWSER=/path/to/chrome, LAYOUT_FONTS=0 (don't load web fonts),
 * LAYOUT_PINNED=1 (set by tests/layout/pinned.sh; required to rewrite baselines).
 */

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const checks = require('./page-checks');
const { writeFixtures } = require('./fixtures');
const { startMockBnet, bnetCharacter } = require('../mock-bnet');
const { compare: comparePixels } = require('./pixel-diff');

const ROOT = path.resolve(__dirname, '..', '..');
const FAIL_DIR = path.join(__dirname, 'failures');
const BASELINE_DIR = path.join(__dirname, 'baseline');
const BIS_CATALOG = path.join(__dirname, 'catalog', 'bis-lists.json');
const PLANNER_CATALOG = path.join(__dirname, 'catalog', 'planner-data.json');
const FONTS_DIR = path.join(__dirname, 'fonts');
const SCREENSHOT_CSS = path.join(__dirname, 'screenshot.css');
const FONT_CSS = fs.readFileSync(path.join(FONTS_DIR, 'faces.css'), 'utf8');
const ADMIN_PASSWORD = 'layout-test-password-123';
// Frozen clock for the raid countdown and "Updated … ago", so visual baselines stay still.
// The openings are still ahead of this instant, so the screenshots show "Raids open in".
// The weekly reset those screenshots don't show is checked separately (see checkWeeklyReset);
// at this clock the next US reset is the Tuesday after, 15:00 UTC.
const LAYOUT_NOW = '2026-12-02T17:00:00.000Z';
const LAYOUT_NEXT_RESET = '2026-12-08T15:00:00.000Z';
const VISUAL_VPS = new Set(['390x844', '1915x937']);
// Channel delta ignored as antialiasing, then the share of pixels that may exceed it.
// Measured text-edge noise in the pinned image stays under this. A moved row or a
// replaced label is well above it, and a size change always fails.
const VISUAL_TOLERANCE = 96;
const VISUAL_MAX_PERCENT = 0.45;
const CHROME_ARGS = [
  '--font-render-hinting=none',
  '--disable-font-subpixel-positioning',
  '--disable-lcd-text',
  '--force-color-profile=srgb',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
];

const VIEWPORTS = [
  [390, 844], [768, 1024], [900, 900], [1024, 768], [1100, 800], [1200, 800], [1300, 800], [1500, 900], [1915, 937], [1920, 1080],
];
const TABS = ['roster', 'activity', 'stats', 'gear', 'planning', 'preview', 'shame', 'milestones'];
// Windows where the wide layout's side panels must fit without scrolling.
const NO_SCROLL = new Set(['1920x1080', '1915x937']);
const ROW_TOLERANCE = 2;

const PUBLIC_GROUPS = [
  ['page title', '#site-title'], ['guild banner', '#guild-banner'], ['poll status', '#poll-status'],
  ['tab bar', 'nav.tabs'], ['tab', 'nav.tabs a'], ['GitHub card', '#gh-card'], ['raid card', '#raid-card'], ['sign-in button', '#acct'],
  ['hall of shame card', '.top-left > .card'], ['milestones card', '.top-right > .card'],
  ['summary tiles', '#view-roster #stats'], ['class chips', '#class-mix'], ['role chips', '#role-mix'],
  ['filter bar', '#view-roster .toolbar'], ['roster table', '#view-roster .roster'],
  ['left panel', '.side-left'], ['left panel card', '.side-left > .card'], ['right panel', '.side-right'],
  ['right panel card', '.side-right > .card'], ['roster column', '.main-col'],
  ['card', '.view:not([hidden]) > .card'], ['card', '.view:not([hidden]) > .card-grid > .card'],
];
const ADMIN_GROUPS = [['panel', '#admin-panel > .panel'], ['login panel', '#login-panel'], ['admin header', '#admin-panel > header']];

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function parseArgs(argv) {
  const opts = { widths: null, tabs: null, url: null, keep: false, admin: true, updateBaseline: false };
  for (let i = 0; i < argv.length; i++) {
    const [k, inline] = argv[i].split('=');
    const val = () => inline ?? argv[++i];
    if (k === '--widths') opts.widths = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--tabs') opts.tabs = val().split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (k === '--url') opts.url = val().replace(/\/$/, '');
    else if (k === '--keep') opts.keep = true;
    else if (k === '--no-admin') opts.admin = false;
    else if (k === '--update-baseline') opts.updateBaseline = true;
    else if (k === '--help' || k === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '')); process.exit(0); }
    else { console.error(`Unknown option ${argv[i]}`); process.exit(2); }
  }
  return opts;
}

const isWide = (w, h) => w >= 1500 && w / h >= 4 / 3;
const contextOpts = (w, h) => ({
  viewport: { width: w, height: h }, deviceScaleFactor: 1,
  locale: 'en-US', timezoneId: 'America/New_York', reducedMotion: 'reduce',
});


function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function startServer() {
  process.env.BIS_LISTS_FILE = BIS_CATALOG;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-layout-'));
  const info = writeFixtures(dataDir, { now: Date.parse(LAYOUT_NOW) });
  // Signed-in pages: a Battle.net account owning three guild members (one with the longest names).
  const { players } = JSON.parse(fs.readFileSync(path.join(dataDir, 'players.json'), 'utf8'));
  const guild = players.filter((p) => p.roster && p.data && !p.hidden);
  const owned = [guild.find((p) => p.firstName.length >= 12) || guild[0], guild[3], guild[guild.length - 1]];
  const mock = await startMockBnet({ clientId: 'layout-test', clientSecret: 'layout-test' });
  mock.state.account = { id: 4242, battletag: 'Layouttester#1234', characters: owned.map((p) => bnetCharacter(mock.base, { id: p.data.id, name: p.firstName, surname: p.surname })) };
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
    HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir, ADMIN_PASSWORD, SESSION_SECRET: 'layout-test-session-secret',
    // Nothing may reach Blizzard: polling is switched off (no-poll.js), and the API and OAuth URLs
    // point at the local Battle.net mock (sign-in) instead.
    ...mock.env,
    POLL_INTERVAL_SECONDS: '3600',
    LAYOUT_NOW,
    BIS_LISTS_FILE: BIS_CATALOG,
    // Pin the strings a local .env could otherwise change. Empty values are not
    // usable here: config treats "" as "use the default", but loadEnvFile will
    // not override a value that is already set, including these.
    SITE_TITLE: 'WoW Forever Roster',
    SITE_SUBTITLE: 'Our adventurers in World of Warcraft: Forever',
    DEFAULT_REGION: 'us',
    LOCALE: 'en_US',
  };
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'no-poll.js'), 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (exited) throw new Error(`Server exited during start-up:\n${log}`);
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) { child.kill(); throw new Error(`Server did not start within 20s:\n${log}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dataDir, members: info.players, dualSlug: info.dualSlug, singleSlug: info.singleSlug, log: () => log,
    mockBase: mock.base, owned: owned.map((p) => p.slug),
    stop: async (keep) => {
      await mock.stop();
      child.kill('SIGTERM');
      await new Promise((r) => { if (exited) r(); else { child.on('exit', r); setTimeout(r, 4000); } });
      if (!keep) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function launchBrowser() {
  const { chromium } = require('playwright-core');
  const pinned = process.env.LAYOUT_PINNED === '1';
  if (pinned) {
    const executablePath = process.env.LAYOUT_BROWSER;
    if (!executablePath) throw new Error('LAYOUT_PINNED=1 but LAYOUT_BROWSER is not set. Run npm run test:layout:pinned.');
    return chromium.launch({ headless: true, executablePath, args: CHROME_ARGS });
  }
  const attempts = [];
  if (process.env.LAYOUT_BROWSER) attempts.push({ executablePath: process.env.LAYOUT_BROWSER });
  attempts.push({ channel: 'chrome' }, {});
  const errors = [];
  for (const a of attempts) {
    try { return await chromium.launch({ headless: true, args: CHROME_ARGS, ...a }); } catch (err) { errors.push(err.message.split('\n')[0]); }
  }
  throw new Error(`No browser found. Install Chrome, set LAYOUT_BROWSER=/path/to/chrome, or run "npx playwright-core install chromium".\n  ${errors.join('\n  ')}`);
}

function pinClock(context) {
  return context.addInitScript((iso) => {
    const frozen = Date.parse(iso);
    const RealDate = Date;
    function PatchedDate(...args) {
      if (!new.target) return new RealDate(frozen).toString();
      if (args.length === 0) return new RealDate(frozen);
      return new RealDate(...args);
    }
    PatchedDate.prototype = RealDate.prototype;
    PatchedDate.now = () => frozen;
    PatchedDate.parse = RealDate.parse;
    PatchedDate.UTC = RealDate.UTC;
    window.Date = PatchedDate;
  }, LAYOUT_NOW);
}

function installRoutes(page, { origin, mockOrigin, base, useFonts }) {
  const external = (u) => { try { const o = new URL(u).origin; return o !== origin && o !== mockOrigin; } catch { return false; } };
  return page.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (!external(url)) {
      let pathname = '';
      try { pathname = new URL(url).pathname; } catch { /* ignore */ }
      if (pathname === '/planner-data.json') {
        return route.fulfill({ path: PLANNER_CATALOG, contentType: 'application/json; charset=utf-8' });
      }
      if (pathname === '/layout-screenshot.css') {
        return route.fulfill({ path: SCREENSHOT_CSS, contentType: 'text/css; charset=utf-8' });
      }
      if (pathname.startsWith('/layout-fonts/')) {
        const name = path.basename(pathname);
        const file = path.join(FONTS_DIR, name);
        if (!name || name !== pathname.slice('/layout-fonts/'.length) || !fs.existsSync(file)) return route.abort();
        return route.fulfill({ path: file, contentType: 'font/woff2' });
      }
      return route.continue();
    }
    if (req.resourceType() === 'image') return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    if (useFonts && /^https:\/\/fonts\.googleapis\.com\//.test(url)) {
      return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: FONT_CSS.replaceAll('__ORIGIN__', base) });
    }
    return route.abort();
  });
}

const tag = (w, h) => `${w}x${h}`;
const slugify = (s) => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

async function settle(page, view) {
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForFunction(() => {
    const el = document.getElementById('poll-text') || document.getElementById('poll-status');
    return !el || !el.textContent.includes('Loading…');
  }, null, { timeout: 15_000 }).catch(() => {});
  if (view === 'roster') await page.waitForSelector('#rows .row', { timeout: 10_000 }).catch(() => {});
  if (view === 'planning') await page.waitForSelector('#pl-body:not([hidden])', { timeout: 10_000 }).catch(() => {});
  if (view === 'preview') await page.waitForSelector('#pv-body:not([hidden])', { timeout: 10_000 }).catch(() => {});
  await page.waitForSelector('#raid-card:not([hidden])', { timeout: 5_000 }).catch(() => {});
  await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(250);
}

async function compareVisual(page, pageName, vp, { update, fontsLoaded }) {
  if (!VISUAL_VPS.has(vp)) return [];
  const file = `${slugify(pageName)}-${vp}.png`;
  const baseline = path.join(BASELINE_DIR, file);
  const actual = path.join(FAIL_DIR, `visual-${file}`);
  fs.mkdirSync(FAIL_DIR, { recursive: true });
  await page.evaluate(async () => {
    if (document.fonts) {
      await document.fonts.ready;
      await Promise.all([
        document.fonts.load('700 19px Cinzel'),
        document.fonts.load('600 26px Cinzel'),
        document.fonts.load('400 16px Inter'),
        document.fonts.load('500 16px Inter'),
        document.fonts.load('600 16px Inter'),
      ]).catch(() => {});
      await document.fonts.ready;
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }).catch(() => {});
  await page.screenshot({ path: actual, animations: 'disabled', caret: 'hide' });
  if (update) {
    if (fontsLoaded === false) {
      return [{ check: 'visual', msg: `not writing ${file}: web fonts did not load (widths would not match committed baselines)` }];
    }
    fs.mkdirSync(BASELINE_DIR, { recursive: true });
    fs.copyFileSync(actual, baseline);
    fs.unlinkSync(actual);
    return [];
  }
  if (!fs.existsSync(baseline)) {
    return [{ check: 'visual', msg: `no baseline for ${pageName} @ ${vp} (tests/layout/baseline/${file}). Re-run with --update-baseline after a deliberate UI change.` }];
  }
  if (fontsLoaded === false) {
    if (process.env.LAYOUT_PINNED === '1') {
      return [{ check: 'visual', msg: `${pageName} @ ${vp}: bundled web fonts did not load, so the screenshot is not comparable` }];
    }
    console.log(`  skip visual ${pageName} @ ${vp}: web fonts did not load`);
    fs.unlinkSync(actual);
    return [];
  }
  const diffOut = path.join(FAIL_DIR, `visual-diff-${file}`);
  const r = comparePixels(baseline, actual, { out: diffOut, tolerance: VISUAL_TOLERANCE, maxPercent: VISUAL_MAX_PERCENT });
  if (r.ok) {
    fs.unlinkSync(actual);
    if (fs.existsSync(diffOut)) fs.unlinkSync(diffOut);
    return [];
  }
  return [{ check: 'visual', msg: `${pageName} @ ${vp} changed: ${r.summary}. See ${path.relative(ROOT, diffOut)} (and visual-${file}).` }];
}

/**
 * The frozen clock is still before the raids open, so the screenshots show that countdown.
 * This switches the same page to "raids have opened" and checks the weekly reset: the label,
 * a ticking count, rollover to the next week, no overlap, single-line tabs, and that the long
 * "raids are open" subtitle which used to crush the tab bar can no longer overlap it.
 */
async function checkWeeklyReset(page) {
  const issues = [];
  const before = await page.evaluate(async (expectReset) => {
    const card = document.getElementById('raid-card');
    const site = await (await fetch('/api/site')).json();
    return {
      kind: card?.dataset.kind || '',
      label: (document.getElementById('raid-label')?.textContent || '').trim(),
      hidden: !card || card.hidden,
      nextReset: site.nextReset,
      raidRegion: site.raidRegion,
      expectReset,
    };
  }, Date.parse(LAYOUT_NEXT_RESET));
  if (before.hidden || before.kind !== 'opening' || !/^raids open in$/i.test(before.label)) {
    issues.push({ check: 'raid-countdown', msg: `before the openings the card should count down (kind=${before.kind || 'none'}, label=${JSON.stringify(before.label)}, hidden=${before.hidden})` });
  }
  if (before.raidRegion !== 'us') issues.push({ check: 'raid-countdown', msg: `raid region is ${before.raidRegion}, expected us` });
  if (before.nextReset !== before.expectReset) {
    issues.push({ check: 'raid-countdown', msg: `next US reset is ${before.nextReset ? new Date(before.nextReset).toISOString() : before.nextReset}, expected ${LAYOUT_NEXT_RESET} while the openings are still ahead` });
  }

  const shown = await page.evaluate(() => {
    const WEEK = 7 * 24 * 3600e3;
    const now = Date.now();
    const opened = now - 86_400_000;
    const nextReset = now + 4 * 86_400_000 + 3 * 3_600_000 + 5 * 60_000 + 6_000;
    const past = [
      { name: 'The Barrow Deeps', size: 10, at: opened },
      { name: 'Hyjal Summit', size: 20, at: opened },
      { name: "Onyxia's Lair", size: 40, at: opened },
    ];
    window.WFRaids.set(past, now, { nextReset, raidRegion: 'us' });
    const card = document.getElementById('raid-card');
    const sub = document.getElementById('raid-sub');
    const read = () => ({
      label: document.getElementById('raid-label').textContent.trim(),
      count: document.getElementById('raid-count').textContent.trim(),
      kind: card.dataset.kind || '',
      hidden: card.hidden,
      at: Number(card.dataset.at),
      sub: sub.textContent,
      subCut: sub.scrollWidth > sub.clientWidth + 1,
      countCut: document.getElementById('raid-count').scrollWidth > document.getElementById('raid-count').clientWidth + 1,
    });
    const live = read();
    window.WFRaids.set(past, now, { nextReset: now - 1000, raidRegion: 'us' });
    const rolled = Number(card.dataset.at);
    const rolledCount = document.getElementById('raid-count').textContent.trim();
    window.WFRaids.set(past, now, { nextReset, raidRegion: 'us' });
    sub.textContent = "10, 20 & 40-man · The Barrow Deeps, Hyjal Summit, Onyxia's Lair";
    return { live, rolled, rolledCount, expectAt: nextReset, expectRoll: now - 1000 + WEEK };
  });
  const live = shown.live;
  if (live.hidden || live.kind !== 'reset' || !/^raid reset in$/i.test(live.label)) {
    issues.push({ check: 'raid-countdown', msg: `after the openings the card should count down to the weekly reset (kind=${live.kind || 'none'}, label=${JSON.stringify(live.label)}, hidden=${live.hidden})` });
  }
  if (live.count !== '4d 03h 05m 06s') issues.push({ check: 'raid-countdown', msg: `reset countdown is ${JSON.stringify(live.count)}, expected "4d 03h 05m 06s"` });
  if (live.at !== shown.expectAt) issues.push({ check: 'raid-countdown', msg: `reset instant ${live.at} is not the one the server sent (${shown.expectAt})` });
  if (live.subCut || live.countCut) issues.push({ check: 'raid-countdown', msg: `reset card text is cut off (${JSON.stringify(live.sub)} / ${JSON.stringify(live.count)})` });
  if (!live.sub) issues.push({ check: 'raid-countdown', msg: 'reset card has no subtitle for when the reset is' });
  if (shown.rolled !== shown.expectRoll || shown.rolledCount !== '6d 23h 59m 59s') {
    issues.push({ check: 'raid-countdown', msg: `a reset that has passed should roll forward one week (at ${shown.rolled}, expected ${shown.expectRoll}, count ${JSON.stringify(shown.rolledCount)})` });
  }
  issues.push(...await page.evaluate(checks.overlaps, { groups: PUBLIC_GROUPS }));
  issues.push(...await page.evaluate(checks.tabLabels));
  issues.push(...await page.evaluate(checks.horizontalOverflow));
  issues.push(...await page.evaluate(checks.textOverflow));
  return issues;
}

async function screenshot(page, name) {
  try {
    fs.mkdirSync(FAIL_DIR, { recursive: true });
    // The site's CSP forbids injected <style>, so outline through the CSSOM.
    await page.evaluate(() => document.querySelectorAll('[data-layout-fail]').forEach((e) => { e.style.outline = '2px solid #ff2d55'; e.style.outlineOffset = '-2px'; }));
    const file = path.join(FAIL_DIR, `${name}.png`);
    // Whole page when it is of a sane size; otherwise the window around the first offending element.
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    if (height <= 6000) {
      await page.screenshot({ path: file, fullPage: true });
    } else {
      await page.evaluate(() => document.querySelector('[data-layout-fail]')?.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: file });
    }
    return path.relative(ROOT, file);
  } catch (err) {
    return `(screenshot failed: ${err.message})`;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.updateBaseline && process.env.LAYOUT_PINNED !== '1') {
    console.error('Refusing to rewrite visual baselines outside the pinned browser.');
    console.error('Run: npm run test:layout:update-baselines');
    process.exit(2);
  }
  for (const file of [BIS_CATALOG, PLANNER_CATALOG, path.join(FONTS_DIR, 'faces.css')]) {
    if (!fs.existsSync(file)) { console.error(`Missing layout fixture ${path.relative(ROOT, file)}`); process.exit(2); }
  }
  const started = Date.now();
  const viewports = VIEWPORTS.filter(([w, h]) => !opts.widths || opts.widths.includes(String(w)) || opts.widths.includes(tag(w, h)));
  const tabs = TABS.filter((t) => !opts.tabs || opts.tabs.includes(t));
  if (!viewports.length || !tabs.length) { console.error('No viewport or tab selected.'); process.exit(2); }

  fs.rmSync(FAIL_DIR, { recursive: true, force: true });
  const server = opts.url ? { base: opts.url, members: '?', stop: async () => {}, log: () => '' } : await startServer();
  if (!opts.url && !server.log().includes(`[bis] ${BIS_CATALOG}`)) {
    console.error(server.log());
    await server.stop(false);
    console.error('Layout server did not load the frozen BiS catalog');
    process.exit(2);
  }
  const base = server.base;
  const browser = await launchBrowser().catch(async (err) => { await server.stop(false); console.error(err.message); process.exit(2); });
  const useFonts = process.env.LAYOUT_FONTS !== '0';
  console.log(`Layout tests against ${base}${opts.url ? '' : ` (${server.members} fixture characters)`} in ${browser.version()}${process.env.LAYOUT_PINNED === '1' ? ' (pinned browser)' : ''}`);
  console.log(`${viewports.length} window sizes x ${tabs.length} tabs${opts.url || !opts.admin ? '' : ' + /admin'}\n`);

  const results = []; // { page, vp, issues }
  let fontsLoaded = null;

  async function runPage(context, pageName, vp, fn) {
    const issues = [];
    const t0 = Date.now();
    let skipped = false;
    const page = context.__page;
    const [w, h] = vp;
    try {
      await fn(page, issues, () => { skipped = true; });
    } catch (err) {
      issues.push({ check: 'harness', msg: `could not test this page: ${err.message.split('\n')[0]}` });
    }
    const tFn = Date.now() - t0;
    if (!skipped) {
      issues.push(...await page.evaluate(checks.requiredElements, { page: pageName, wide: isWide(w, h) }));
      if (!opts.url) {
        issues.push(...await compareVisual(page, pageName, tag(w, h), { update: opts.updateBaseline, fontsLoaded }));
      }
    }
    let shot = null;
    if (issues.length && !skipped) shot = await screenshot(page, `${slugify(pageName)}-${tag(w, h)}`);
    await page.evaluate(() => document.querySelectorAll('[data-layout-fail]').forEach((e) => e.removeAttribute('data-layout-fail'))).catch(() => {});
    if (process.env.LAYOUT_DEBUG) console.log(`  [${pageName} @ ${tag(w, h)}] checks ${tFn}ms, total ${Date.now() - t0}ms`);
    results.push({ page: pageName, vp: tag(w, h), issues, shot, skipped });
  }

  for (const vp of viewports) {
    const [w, h] = vp;
    const context = await browser.newContext(contextOpts(w, h));
    await pinClock(context);
    const page = await context.newPage();
    context.__page = page;
    let errors = [];
    const origin = new URL(base).origin;
    const mockOrigin = server.mockBase ? new URL(server.mockBase).origin : null;
    const external = (u) => { try { const o = new URL(u).origin; return o !== origin && o !== mockOrigin; } catch { return false; } };
    page.on('pageerror', (err) => errors.push({ check: 'console-error', msg: `uncaught exception: ${err.message.split('\n')[0]}` }));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (external(m.location().url || '')) return; // web fonts / third-party: not ours
      errors.push({ check: 'console-error', msg: `console.error: ${m.text().slice(0, 200)}${m.location().url ? ` (${m.location().url.replace(origin, '')})` : ''}` });
    });
    page.on('response', (r) => {
      if (!external(r.url()) && r.status() >= 400) errors.push({ check: 'console-error', msg: `HTTP ${r.status()} for ${r.url().replace(origin, '')}` });
    });
    await installRoutes(page, { origin, mockOrigin, base, useFonts });

    // Public pages: one load per window size, then switch tabs by hash like a visitor would.
    let first = true;
    for (const tab of tabs) {
      await runPage(context, `${tab}`, vp, async (pg, issues, skip) => {
        errors = first ? errors : [];
        if (first) {
          await pg.goto(`${base}/#${tab}`, { waitUntil: 'domcontentloaded' });
          first = false;
        } else {
          await pg.evaluate((t) => { location.hash = `#${t}`; }, tab);
        }
        await settle(pg, tab);
        if (fontsLoaded === null) {
          fontsLoaded = await pg.evaluate(() => document.fonts.check('16px Inter') && document.fonts.check('600 16px Cinzel')).catch(() => false);
          if (!opts.url) {
            const frozenPlanner = await pg.evaluate(async () => {
              try {
                const data = await (await fetch('/planner-data.json')).json();
                return Boolean(data.meta && data.meta.layoutFixture === true);
              } catch { return false; }
            });
            if (!frozenPlanner) issues.push({ check: 'harness', msg: 'Planning catalog is the live planner-data.json, not tests/layout/catalog/planner-data.json' });
          }
        }
        const reachable = await pg.evaluate((t) => { const a = document.querySelector(`nav.tabs a[data-view="${t}"]`); return Boolean(a) && a.getBoundingClientRect().width > 0; }, tab);
        if (!reachable) { skip(); return; }
        const shown = await pg.evaluate((t) => { const el = document.getElementById(`view-${t}`); return Boolean(el) && !el.hidden; }, tab);
        if (!shown) { issues.push({ check: 'tab', msg: `#${tab} did not open its view` }); return; }
        issues.push(...await pg.evaluate(checks.overlaps, { groups: PUBLIC_GROUPS }));
        issues.push(...await pg.evaluate(checks.tabLabels));
        issues.push(...await pg.evaluate(checks.horizontalOverflow));
        if (tab === 'roster') issues.push(...await pg.evaluate(checks.rosterAlignment, { tol: ROW_TOLERANCE }));
        if (tab === 'roster') issues.push(...await pg.evaluate(checks.rosterMedals, { requireFixtures: !opts.url }));
        if (tab === 'roster' && !opts.url) issues.push(...await pg.evaluate(checks.signInState, { signedIn: false }));
        if (tab === 'roster') issues.push(...await pg.evaluate(checks.pollStatusStability));
        issues.push(...await pg.evaluate(checks.textOverflow));
        if (tab === 'roster' && NO_SCROLL.has(tag(w, h))) issues.push(...await pg.evaluate(checks.sidePanelScroll));
        issues.push(...errors);
        errors = [];
      });
    }

    // Weekly reset countdown. The screenshots above stay on the pre-opening clock.
    if (!opts.url) {
      const issues = await checkWeeklyReset(page).catch((err) => [{ check: 'harness', msg: `could not test the raid reset: ${err.message.split('\n')[0]}` }]);
      let shot = null;
      if (issues.length) shot = await screenshot(page, `raid-reset-${tag(w, h)}`);
      await page.evaluate(() => document.querySelectorAll('[data-layout-fail]').forEach((e) => e.removeAttribute('data-layout-fail'))).catch(() => {});
      results.push({ page: 'raid-reset', vp: tag(w, h), issues, shot, skipped: false });
    }

    // Character panel, Talents tab: a two-spec and a one-spec character (from the fixture caches).
    if (!opts.url && !opts.tabs) {
      for (const [name, slug, expect] of [['talents-dual', server.dualSlug, ['Active spec', 'Inactive spec']], ['talents-single', server.singleSlug, ['Active spec']]]) {
        await runPage(context, name, vp, async (pg, issues) => {
          errors = [];
          await pg.evaluate(() => { try { sessionStorage.setItem('cp-tab', 'talents'); } catch { /* ignore */ } });
          await pg.goto(`${base}/#c/${slug}`, { waitUntil: 'domcontentloaded' });
          await pg.reload({ waitUntil: 'domcontentloaded' }); // goto on a hash change alone would not reload the page
          await pg.waitForSelector('.cp-body .tt-tree', { timeout: 10_000 });
          await pg.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
          await pg.waitForTimeout(250);
          issues.push(...await pg.evaluate(checks.talentsPanel, { sets: expect, mustFit: NO_SCROLL.has(tag(w, h)) && expect.length > 1 }));
          issues.push(...await pg.evaluate(checks.horizontalOverflow));
          issues.push(...await pg.evaluate(checks.textOverflow));
          issues.push(...errors);
          errors = [];
        });
      }
    }

    // Signed in (mocked Battle.net): header button, your roster rows, the Profile view.
    if (!opts.url && !opts.tabs) {
      const signed = await browser.newContext(contextOpts(w, h));
      await pinClock(signed);
      const sp = await signed.newPage();
      signed.__page = sp;
      sp.on('pageerror', (err) => errors.push({ check: 'console-error', msg: `uncaught exception: ${err.message.split('\n')[0]}` }));
      sp.on('console', (m) => { if (m.type() === 'error' && !external(m.location().url || '')) errors.push({ check: 'console-error', msg: `console.error: ${m.text().slice(0, 200)}` }); });
      sp.on('response', (r) => { if (!external(r.url()) && r.status() >= 400) errors.push({ check: 'console-error', msg: `HTTP ${r.status()} for ${r.url().replace(origin, '')}` }); });
      await installRoutes(sp, { origin, mockOrigin, base, useFonts });
      for (const [name, view] of [['signed-in-roster', 'roster'], ['signed-in-profile', 'profile']]) {
        await runPage(signed, name, vp, async (pg, issues) => {
          errors = [];
          if (view === 'roster') {
            await pg.goto(`${base}/api/auth/bnet/login?return=roster`, { waitUntil: 'domcontentloaded' });
            await pg.waitForURL(/#roster/, { timeout: 10_000 });
          } else {
            await pg.evaluate(() => { location.hash = '#profile'; });
            await pg.waitForSelector('#profile-card .pf-row', { timeout: 10_000 });
          }
          await settle(pg, view);
          await pg.waitForSelector('#acct .acct-btn.signed-in', { timeout: 10_000 }).catch(() => {});
          issues.push(...await pg.evaluate(checks.signInState, { signedIn: true, owned: server.owned, view }));
          issues.push(...await pg.evaluate(checks.overlaps, { groups: [...PUBLIC_GROUPS, ['profile row', '.pf-row'], ['profile control', '.pf-controls > *']] }));
          issues.push(...await pg.evaluate(checks.tabLabels));
          issues.push(...await pg.evaluate(checks.horizontalOverflow));
          issues.push(...await pg.evaluate(checks.textOverflow));
          if (view === 'roster') issues.push(...await pg.evaluate(checks.rosterAlignment, { tol: ROW_TOLERANCE }));
          if (view === 'roster') issues.push(...await pg.evaluate(checks.pollStatusStability));
          if (view === 'roster' && NO_SCROLL.has(tag(w, h))) issues.push(...await pg.evaluate(checks.sidePanelScroll));
          issues.push(...errors);
          errors = [];
        });
      }
      await signed.close();
    }

    if (!opts.url && opts.admin) {
      await runPage(context, 'admin', vp, async (pg, issues) => {
        errors = [];
        const login = await context.request.post(`${base}/api/admin/login`, { data: { password: ADMIN_PASSWORD } });
        if (!login.ok()) { issues.push({ check: 'harness', msg: `admin login failed (HTTP ${login.status()})` }); return; }
        await pg.goto(`${base}/admin`, { waitUntil: 'domcontentloaded' });
        await pg.waitForSelector('#admin-panel:not([hidden]) #admin-list > *', { timeout: 10_000 });
        await settle(pg, 'admin');
        issues.push(...await pg.evaluate(checks.overlaps, { groups: ADMIN_GROUPS }));
        issues.push(...await pg.evaluate(checks.horizontalOverflow));
        issues.push(...await pg.evaluate(checks.textOverflow));
        issues.push(...errors);
        errors = [];
      });
    }
    await context.close();
  }
  await browser.close();
  await server.stop(opts.keep);

  report(results, viewports, [...tabs, ...(!opts.url ? ['raid-reset'] : []), ...(!opts.url && !opts.tabs ? ['talents-dual', 'talents-single', 'signed-in-roster', 'signed-in-profile'] : []), ...(!opts.url && opts.admin ? ['admin'] : [])], fontsLoaded, Date.now() - started, opts, server);
}

function report(results, viewports, pages, fontsLoaded, ms, opts, server) {
  const failed = results.filter((r) => r.issues.length && !r.skipped);
  const ran = results.filter((r) => !r.skipped);
  for (const r of failed) {
    console.log(`FAIL ${r.page} @ ${r.vp}  (${r.issues.length} problem${r.issues.length > 1 ? 's' : ''})`);
    const perCheck = {};
    for (const i of r.issues) {
      perCheck[i.check] = (perCheck[i.check] || 0) + 1;
      if (perCheck[i.check] <= 6) console.log(`  x [${i.check}] ${i.msg}`);
      else if (perCheck[i.check] === 7) console.log(`  x [${i.check}] ...and more of the same`);
    }
    if (r.shot) console.log(`  screenshot: ${r.shot}`);
    console.log('');
  }
  // Matrix: pages down, window sizes across.
  const cols = viewports.map(([w, h]) => tag(w, h));
  const pad = (s, n) => String(s).padEnd(n);
  const nameW = Math.max(15, ...pages.map((p) => p.length + 2));
  console.log(`${pad('', nameW)}${cols.map((c) => pad(c, 10)).join('')}`);
  for (const p of pages) {
    const cells = cols.map((c) => {
      const r = results.find((x) => x.page === p && x.vp === c);
      return pad(!r || r.skipped ? '-' : r.issues.length ? `FAIL (${r.issues.length})` : 'ok', 10);
    });
    console.log(`${pad(p, nameW)}${cells.join('')}`);
  }
  const byCheck = {};
  for (const r of failed) for (const i of r.issues) byCheck[i.check] = (byCheck[i.check] || 0) + 1;
  console.log('');
  console.log(`${ran.length - failed.length}/${ran.length} page checks passed in ${(ms / 1000).toFixed(1)}s${fontsLoaded === false ? ' (web fonts did not load; used fallback fonts, widths may differ)' : ''}`);
  if (failed.length) {
    console.log(`Problems by kind: ${Object.entries(byCheck).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    console.log(`Screenshots with the offending elements outlined in red: ${path.relative(ROOT, FAIL_DIR)}/`);
  }
  if (opts.keep && server.dataDir) console.log(`Data dir kept at ${server.dataDir}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => { console.error(err.stack || err.message); process.exit(2); });
