#!/usr/bin/env node
'use strict';

// Unit checks for src/health.js (npm run test:health): no network, no browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Health, category } = require('../src/health');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-test-'));
const NOW = Date.now();

const player = (extra = {}) => ({
  status: 'ok', hasProfile: true, role: { label: 'DPS' }, attunements: null, specPoints: 51,
  data: { level: 60, className: 'Mage', lastLogin: NOW, itemLevel: 60, factionType: 'HORDE' }, ...extra,
});
const boards = Array.from({ length: 21 }, (_, i) => ({ key: ['need', 'greed', 'careful', 'fish', 'ganked'][i] || `b${i}`, count: 20 }));
function snapshot(over = {}) {
  return {
    lastPoll: { finishedAt: Date.now() - 60e3, errors: 0, error: null },
    guild: { status: 'ok', lastSyncAt: Date.now() - 60e3, memberCount: 2 },
    guildPlayers: 2,
    players: [player(), player()],
    hordeSixties: 2,
    stats: {
      pace: [{}], distribution: [{ count: 2 }], heatmap: { total: 5 },
      leaderboards: { coverage: { have: 2, of: 2 }, boards, totals: [{ label: 'Deaths', value: 1000 }] },
      attunements: [{ coverage: { have: 2, of: 2 }, steps: 15, sixties: 2 }],
    },
    activityItems: 3, hasHistory: true,
    ...over,
  };
}
function make(over = {}, state = {}) {
  const d = fs.mkdtempSync(path.join(dir, 'd-'));
  const ctx = { snap: snapshot(over), quota: null, configured: true };
  const h = new Health({
    dataDir: d, levelOf: () => 60, snapshot: () => ctx.snap,
    clientInfo: () => ({ configured: ctx.configured, quota: ctx.quota }),
  });
  h.cycled = true;
  Object.assign(h.state, state);
  return { h, ctx };
}
const names = (h) => h.evaluate().failing.map((f) => f.name);
const PROFILE = '/profile/wow/character/anna-smith';
const profileBody = (extra = {}, drop = []) => {
  const o = { level: 60, character_class: { name: 'Mage' }, last_login_timestamp: Date.now(), faction: { type: 'HORDE' }, guild: { name: 'G' }, ...extra };
  for (const k of drop) delete o[k];
  return o;
};
const REQUIRED = ['level', 'character_class', 'last_login_timestamp', 'faction', 'guild'];
const baseKeys = (h) => Object.fromEntries(h.state.baseline.profile.filter((k) => !REQUIRED.includes(k)).map((k) => [k, 1]));

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

test('paths carry no names or ids', () => {
  assert.equal(category('/profile/wow/character/anna-smith/equipment'), '/profile/wow/character/:slug/equipment');
  assert.equal(category('/data/wow/guild/some-guild/roster'), '/data/wow/guild/:guild/roster');
  assert.equal(category('/data/wow/talent-tree/123/playable-specialization/45'), '/data/wow/talent-tree/:id/playable-specialization/:id');
});

test('a normal state is ok', () => {
  const { h } = make();
  const r = h.evaluate();
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.failing, []);
  assert.match(r.lastCheckedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(h.report(), h.json);
});

test('failing Blizzard calls: warn after 3, fail after 10, cleared by a success', () => {
  const { h } = make();
  h.observe('/data/wow/guild/g/roster', 503, null);
  h.observe('/data/wow/guild/g/roster', 503, null);
  assert.equal(h.evaluate().status, 'ok');
  h.observe('/data/wow/guild/g/roster', 503, null);
  let r = h.evaluate();
  assert.equal(r.status, 'warn');
  assert.deepEqual(r.failing[0], { name: 'blizzard-call-failing', level: 'warn', source: '/data/wow/guild/:guild/roster', value: 'HTTP 503 x3' });
  for (let i = 0; i < 7; i++) h.observe('/data/wow/guild/g/roster', 503, null);
  assert.equal(h.evaluate().status, 'fail');
  h.observe('/data/wow/guild/g/roster', 200, { members: [] });
  assert.equal(h.evaluate().status, 'ok');
});

test('a missing character is normal; a missing section of a level 60 is not', () => {
  const { h } = make();
  for (let i = 0; i < 5; i++) h.observe(`${PROFILE}`, 404, null);
  assert.equal(h.evaluate().status, 'ok');
  for (let i = 0; i < 3; i++) h.observe(`${PROFILE}/equipment`, 404, null);
  assert.deepEqual(names(h), ['blizzard-call-failing']);
});

test('rotated credentials fail at once and clear when a call works', () => {
  const { h } = make();
  h.observeError('/profile/wow/character/x-y', new Error('OAuth token request failed (HTTP 401) invalid_client'));
  const r = h.evaluate();
  assert.equal(r.status, 'fail');
  assert.equal(r.failing[0].name, 'blizzard-auth');
  assert.equal(r.failing[0].source, '/oauth/token');
  h.observe(PROFILE, 200, profileBody(baseKeys(h)));
  assert.equal(h.evaluate().status, 'ok');
});

test('unset credentials and quota above 50%', () => {
  const { h, ctx } = make();
  ctx.configured = false;
  assert.equal(h.evaluate().failing[0].name, 'blizzard-credentials');
  ctx.configured = true;
  ctx.quota = { current: 20000, allotted: 36000, at: Date.now() };
  assert.deepEqual(h.evaluate().failing.map((f) => [f.name, f.value]), [['blizzard-quota', '20000/36000']]);
  ctx.quota = { current: 100, allotted: 36000, at: Date.now() };
  assert.equal(h.evaluate().status, 'ok');
});

test('profile fields: added and removed are reported once, old profiles are ignored', () => {
  const { h } = make();
  const keys = baseKeys(h);
  h.observe(PROFILE, 200, profileBody({ ...keys, average_item_level: 55 }));
  let r = h.evaluate();
  assert.deepEqual(r.failing.map((f) => [f.name, f.value]), [['profile-field-added', 'average_item_level']]);
  assert.ok(h.state.baseline.profile.includes('average_item_level'));
  // a profile saved before the Nov 24 update still carries other old fields: ignored
  h.observe(PROFILE, 200, profileBody({ ...keys, old_field: 1, last_login_timestamp: Date.now() - 20 * 86400e3 }));
  assert.ok(!h.state.baseline.profile.includes('old_field'));
  // a field gone from 25 profiles in a row
  const without = { ...keys }; delete without.titles;
  for (let i = 0; i < 24; i++) h.observe(PROFILE, 200, profileBody(without));
  assert.ok(h.state.baseline.profile.includes('titles'));
  h.observe(PROFILE, 200, profileBody(without));
  assert.ok(names(h).includes('profile-field-removed'));
  assert.ok(!h.state.baseline.profile.includes('titles'));
});

test('a change is held for 48 hours, then dropped', () => {
  const { h } = make();
  h.event('static-build-changed', '/x', 'a -> b');
  assert.equal(h.evaluate().status, 'warn');
  h.state.events[0].at -= 49 * 3600e3;
  assert.equal(h.evaluate().status, 'ok');
});

test('required profile fields and level 60 equipment shape', () => {
  const { h } = make();
  const keys = baseKeys(h);
  for (let i = 0; i < 3; i++) h.observe(PROFILE, 200, profileBody(keys, ['guild']));
  let r = h.evaluate();
  assert.deepEqual([r.failing[0].name, r.failing[0].value], ['profile-fields', 'missing guild.name']);
  for (let i = 0; i < 3; i++) h.observe(PROFILE, 200, profileBody(keys));
  assert.equal(h.evaluate().status, 'ok');
  for (let i = 0; i < 3; i++) h.observe(`${PROFILE}/equipment`, 200, { equipped_items: [{ item: { id: 1 } }] });
  assert.deepEqual(names(h), ['equipment-shape']);
});

test('statistics ids and the static build', () => {
  const { h } = make();
  const stat = (id) => ({ id, name: 'x', quantity: 1 });
  const body = { categories: [{ statistics: [stat(60)], sub_categories: [{ statistics: [107, 321, 346, 349, 353, 932, 64222, 1045].map(stat) }] }] };
  for (let i = 0; i < 3; i++) h.observe(`${PROFILE}/achievements/statistics`, 200, body);
  assert.equal(h.evaluate().failing[0].value, 'missing ids 1065');
  h.observe('/data/wow/talent-tree/index', 200, { spec_talent_trees: [{ key: { href: 'https://us.api.blizzard.com/x?namespace=static-1.60.2_71000-forever-us&locale=en_US' } }] });
  const f = h.evaluate().failing.find((x) => x.name === 'static-build-changed');
  assert.equal(f.value, 'static-1.60.1_70399-forever-us -> static-1.60.2_71000-forever-us');
});

test('talent tree changes and rank padding', () => {
  const { h } = make();
  const node = (id, name, ranks) => ({ id, ranks: ranks.map((d) => ({ tooltip: { talent: { name }, spell_tooltip: { description: d } } })) });
  const tree = (nodes) => ({ name: 'Balance', spec_talent_nodes: nodes });
  const P = '/data/wow/talent-tree/1/playable-specialization/2';
  h.observe(P, 200, tree([node(1, 'A', ['a1', 'a2'])]));
  assert.equal(h.evaluate().status, 'ok');
  h.observe(P, 200, tree([node(1, 'A', ['a1', 'a2']), node(2, 'B', ['b1', 'b1'])]));
  assert.deepEqual(names(h).sort(), ['talent-rank-padding', 'talent-tree-changed']);
});

test('Wowhead probe failures', () => {
  const { h } = make();
  h.wh.probeFails = 3; h.wh.last = 'http';
  const f = h.evaluate().failing[0];
  assert.equal(f.name, 'wowhead-ilvl');
  assert.equal(f.value, 'probe item 19019: http x3');
  h.wh.probeFails = 0;
  for (let i = 0; i < 10; i++) h.wowhead('error');
  assert.equal(h.evaluate().status, 'fail');
  h.wowhead('ok');
  assert.equal(h.evaluate().status, 'ok');
});

test('poll, guild and roster checks', () => {
  const { h, ctx } = make({ lastPoll: { finishedAt: Date.now() - 20 * 60e3, errors: 2, error: null } });
  assert.deepEqual(names(h).sort(), ['poll-errors', 'poll-stale']);
  ctx.snap = snapshot({ guild: { status: 'ok', lastSyncAt: Date.now() - 20 * 60e3, memberCount: 3 }, guildPlayers: 2 });
  assert.deepEqual(names(h).sort(), ['guild-sync', 'player-count']);
  ctx.snap = snapshot({ players: [player({ status: 'error' }), player({ data: { level: 60, className: null, lastLogin: 1, itemLevel: null } })] });
  assert.deepEqual(names(h).sort(), ['item-level-coverage', 'profile-fields-missing', 'profile-status']);
  ctx.snap = snapshot({ players: [player({ role: null }), player({ role: null })] });
  assert.deepEqual(names(h), ['role-missing']);
  ctx.snap = snapshot();
  const { h: h2 } = make();
  h2.state.day = { at: Date.now(), members: 20 };
  assert.deepEqual(h2.evaluate().failing.map((f) => [f.name, f.value]), [['member-count-jump', '20 -> 2']]);
});

test('stats checks and a sudden drop in the totals', () => {
  const { h, ctx } = make();
  assert.equal(h.evaluate().status, 'ok');
  const s = snapshot();
  s.stats.leaderboards.totals = [{ label: 'Deaths', value: 400 }];
  ctx.snap = s;
  assert.deepEqual(names(h), ['totals-dropped']);
  const s2 = snapshot();
  s2.stats.leaderboards.coverage = { have: 1, of: 2 };
  s2.stats.leaderboards.boards = boards.filter((b) => b.key !== 'fish').map((b) => (b.key === 'b5' ? { ...b, count: 3 } : b));
  s2.stats.attunements[0].steps = 14;
  s2.stats.heatmap = { total: 0 };
  ctx.snap = s2;
  assert.deepEqual(names(h).sort(), ['attunement-steps', 'leaderboard-count', 'leaderboard-coverage', 'leaderboard-emptied', 'leaderboard-thin', 'stats-empty', 'totals-dropped'].sort());
});

test('the report holds no player names, hostnames or secrets', () => {
  const { h } = make();
  h.observeError('/profile/wow/character/anna-smith/equipment', new Error('OAuth token request failed (HTTP 401) {"client_secret":"s3cret"}'));
  h.observe('/profile/wow/character/anna-smith/equipment', 503, null);
  const out = h.evaluate();
  const text = JSON.stringify(out);
  for (const bad of ['anna', 'smith', 's3cret', 'blizzard.com', '@']) assert.ok(!text.includes(bad), bad);
  assert.deepEqual(Object.keys(out), ['status', 'lastCheckedAt', 'failing']);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`${n} groups passed`);
