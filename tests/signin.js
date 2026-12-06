#!/usr/bin/env node
'use strict';

/**
 * Battle.net sign-in checks (npm run test:signin): the accounts store, character matching,
 * and the whole OAuth flow against the real server with a mocked Battle.net (tests/mock-bnet.js).
 * No network beyond 127.0.0.1, no browser.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Accounts } = require('../src/accounts');
const { matchCharacters } = require('../src/bnet-auth');
const { startMockBnet, bnetCharacter } = require('./mock-bnet');
const { writeFixtures } = require('./layout/fixtures');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_PASSWORD = 'signin-test-password-123';
let passed = 0;
const results = [];
async function check(name, fn) {
  try { await fn(); passed++; results.push(`  ok   ${name}`); } catch (err) { results.push(`  FAIL ${name}\n       ${err.message.split('\n').join('\n       ')}`); }
}

// --- unit: accounts store ---------------------------------------------------------

async function unitAccounts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-acc-'));
  await check('accounts: sign-in claims characters and persists', () => {
    const a = new Accounts(dir);
    a.signIn({ uid: 1, battletag: 'One#1111', slugs: ['a-b', 'c-d'], total: 3 });
    assert.equal(a.ownerOf('a-b'), '1');
    const again = new Accounts(dir);
    assert.deepEqual(again.get(1).chars, ['a-b', 'c-d']);
    assert.equal(again.get(1).total, 3);
    assert.equal(again.get(1).n, 1);
  });
  await check('accounts: a character moved to another account goes to the newest sign-in', () => {
    const a = new Accounts(dir);
    a.setMain(1, 'c-d');
    a.signIn({ uid: 2, battletag: 'Two#2222', slugs: ['c-d'] });
    assert.equal(a.ownerOf('c-d'), '2');
    assert.deepEqual(a.get(1).chars, ['a-b']);
    assert.equal(a.get(1).main, null, 'main cleared when it moved away');
  });
  await check('accounts: main / alt flags', () => {
    const a = new Accounts(dir);
    a.signIn({ uid: 1, battletag: 'One#1111', slugs: ['a-b', 'e-f'] });
    assert.equal(a.claimFlags('a-b').main, null, 'no main picked yet');
    assert.deepEqual(a.setMain(1, 'a-b'), { ok: true });
    assert.equal(a.claimFlags('a-b').main, true);
    assert.equal(a.claimFlags('e-f').main, false);
    assert.equal(a.claimFlags('zz-top'), null);
    assert.equal(a.setMain(1, 'c-d').status, 403, "can't pick another account's character");
  });
  await check('accounts: admin summary counts sign-ins, failures and claimed roster share', () => {
    const a = new Accounts(dir);
    a.failed('not_in_guild', { uid: 9 });
    a.failed('denied');
    const s = a.summary({ range: '7d', rosterSlugs: ['a-b', 'c-d', 'e-f', 'g-h'] });
    assert.equal(s.totals.signIns, 3);
    assert.equal(s.totals.accounts, 2);
    assert.equal(s.totals.failed, 2);
    assert.equal(s.totals.claimed, 3);
    assert.equal(s.totals.roster, 4);
    assert.equal(s.series.reduce((n, p) => n + p.views, 0), 3);
    assert.equal(s.recent[0].result, 'denied');
    assert.equal(s.recent[1].battletag, null, 'unknown account for a not-in-guild sign-in');
  });
}

// --- unit: matching the account's characters to the roster ----------------------

async function unitMatch() {
  const base = 'https://us.api.blizzard.com';
  const roster = [
    { slug: 'anduin-wrynn', data: { id: 11 }, roster: { id: 11 } },
    { slug: 'jaina-proudmoore', data: null, roster: { id: 22 } }, // roster only (under level 10)
    { slug: 'thrall-hellscream', data: { id: 33 }, roster: null },
    { slug: 'sylvanas-windrunner', data: { id: 44 }, roster: null },
  ];
  const prof = (chars) => ({ id: 5, wow_accounts: [{ id: 1, characters: chars }] });
  await check('match: by character id (profile or roster id)', () => {
    const r = matchCharacters(prof([
      bnetCharacter(base, { id: 11, name: 'X', surname: 'Y' }, { withHref: false, withSurname: false }),
      bnetCharacter(base, { id: 22, name: 'Q', surname: 'R' }, { withHref: false, withSurname: false }),
    ]), roster);
    assert.deepEqual(r.matched.map((p) => p.slug), ['anduin-wrynn', 'jaina-proudmoore']);
    assert.equal(r.total, 2);
  });
  await check('match: by the character link or name + surname when ids differ', () => {
    const r = matchCharacters(prof([
      bnetCharacter(base, { id: 901, name: 'Thrall', surname: 'Hellscream' }, { withSurname: false }),
      bnetCharacter(base, { id: 902, name: 'Sylvanas', surname: 'Windrunner' }, { withHref: false }),
    ]), roster);
    assert.deepEqual(r.matched.map((p) => p.slug), ['thrall-hellscream', 'sylvanas-windrunner']);
  });
  await check('match: nothing for other characters or an empty account', () => {
    assert.equal(matchCharacters(prof([bnetCharacter(base, { id: 999, name: 'Other', surname: 'Person' })]), roster).matched.length, 0);
    assert.equal(matchCharacters(null, roster).matched.length, 0);
    assert.equal(matchCharacters({ wow_accounts: [{ characters: [null, {}] }] }, roster).matched.length, 0);
  });
}

// --- integration: real server, mocked Battle.net -------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

/** fetch with a tiny cookie jar and no automatic redirects. */
function client(base) {
  const jar = new Map();
  async function go(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (opts.json !== undefined) { headers['content-type'] = 'application/json'; opts.body = JSON.stringify(opts.json); }
    if (opts.fetchHeader) headers['x-requested-with'] = 'fetch';
    if (opts.browser) headers['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    const res = await fetch(url.startsWith('http') ? url : base + url, { method: opts.method || 'GET', headers, body: opts.body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (!v || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k); else jar.set(k, v);
    }
    res.cookies = res.headers.getSetCookie();
    return res;
  }
  /** The browser's round trip: our login -> Battle.net authorize -> our callback. Returns the final Location. */
  let lastCallback = null;
  async function signIn(view = 'profile', tamper = null) {
    const a = await go(`/api/auth/bnet/login?return=${view}`);
    assert.equal(a.status, 302);
    let authorize = a.headers.get('location');
    if (tamper) authorize = tamper(authorize);
    const b = await go(authorize);
    assert.equal(b.status, 302);
    const c = await go(b.headers.get('location'));
    assert.equal(c.status, 302);
    lastCallback = c;
    return c.headers.get('location');
  }
  return { go, signIn, jar, last: () => lastCallback };
}

async function integration() {
  const mock = await startMockBnet({ clientId: 'test-client', clientSecret: 'test-secret' });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-int-'));
  writeFixtures(dataDir);
  // A roster-only member (no profile yet) whose roster entry carries its character id.
  const file = path.join(dataDir, 'players.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const guild = state.players.filter((p) => p.roster && p.data && !p.hidden);
  const outsider = state.players.find((p) => !p.roster && p.data);
  const [g1, g2, g3, g4] = guild;
  g2.data = null; g2.roster.id = 777_002;
  const hiddenOne = guild[5]; hiddenOne.hidden = true;
  g3.nickname = 'Old Nick'; // set by an admin before sign-in existed (no setBy)
  fs.writeFileSync(file, JSON.stringify(state));

  const port = await freePort();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
    ADMIN_PASSWORD, SESSION_SECRET: 'signin-test-session-secret', POLL_INTERVAL_SECONDS: '3600', ...mock.env,
  };
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'layout', 'no-poll.js'), 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not up */ }
    if (i > 200) throw new Error(`server did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const ch = (p, extra) => bnetCharacter(mock.base, { id: p.data?.id ?? p.roster.id, name: p.firstName, surname: p.surname }, extra);
  mock.state.account = {
    id: 424242, battletag: 'Tester#1234',
    characters: [ch(g1), ch(g2, { withHref: false, withSurname: false }), ch(g3, { withSurname: false }), ch(hiddenOne), ch(outsider),
      bnetCharacter(mock.base, { id: 5_555_555, name: 'Notin', surname: 'Theguild' })],
  };

  try {
    const u = client(base);
    await check('flow: signed out by default', async () => {
      const me = await (await u.go('/api/me')).json();
      assert.equal(me.configured, true);
      assert.equal(me.signedIn, false);
      assert.deepEqual(me.characters, []);
    });
    await check('flow: login sends the authorization-code request with state, scopes and the callback URI', async () => {
      const r = await u.go('/api/auth/bnet/login?return=gear');
      assert.equal(r.status, 302);
      const loc = new URL(r.headers.get('location'));
      assert.equal(loc.origin + loc.pathname, `${mock.base}/authorize`);
      assert.equal(loc.searchParams.get('response_type'), 'code');
      assert.equal(loc.searchParams.get('scope'), 'openid wow.profile');
      assert.equal(loc.searchParams.get('client_id'), 'test-client');
      assert.equal(loc.searchParams.get('redirect_uri'), `${base}/api/auth/bnet/callback`);
      assert.ok((loc.searchParams.get('state') || '').length >= 20);
      const sc = r.cookies.find((c) => c.startsWith('wft_bnet_state='));
      assert.ok(sc && /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc), 'HttpOnly, SameSite=Lax state cookie');
    });
    await check('flow: a wrong or missing state is refused', async () => {
      const loc = await u.signIn('roster', (a) => a.replace(/state=[^&]+/, 'state=forged-state-value-000000'));
      assert.equal(loc, '/#roster?auth=error');
      const fresh = client(base);
      const r = await fresh.go(`/api/auth/bnet/callback?code=abc&state=xyz`);
      assert.equal(r.headers.get('location'), '/#roster?auth=error');
      assert.equal((await (await u.go('/api/me')).json()).signedIn, false);
    });
    await check('flow: cancelling on Battle.net comes back as denied', async () => {
      mock.state.deny = true;
      try { assert.equal(await client(base).signIn('planning'), '/#planning?auth=denied'); } finally { mock.state.deny = false; }
    });
    let cookie = null;
    await check('flow: sign-in links the guild characters and sets an HttpOnly session', async () => {
      const loc = await u.signIn('profile');
      assert.equal(loc, '/#profile?auth=ok');
      cookie = [...u.jar].find(([k]) => k === 'wft_bnet');
      assert.ok(cookie, 'session cookie set');
      const me = await (await u.go('/api/me')).json();
      assert.equal(me.signedIn, true);
      assert.equal(me.battletag, 'Tester#1234');
      assert.deepEqual(new Set(me.characters), new Set([g1.slug, g2.slug, g3.slug]), 'guild members only (not hidden, not outside the guild)');
      assert.equal(me.canEdit, true);
      assert.ok(me.character && me.character.slug, 'header character');
      assert.ok(!JSON.stringify(me).includes('user-token'), 'access token never leaves the server');
    });
    await check('flow: the session cookie is HttpOnly and SameSite=Lax; a forged one is ignored', async () => {
      const sc = u.last().cookies.find((c) => c.startsWith('wft_bnet='));
      assert.ok(sc && /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc) && /Max-Age=604800/.test(sc), sc);
      assert.ok(u.last().cookies.some((c) => c.startsWith('wft_bnet_state=;')), 'state cookie cleared');
      const forged = client(base);
      forged.jar.set('wft_bnet', `${Buffer.from(JSON.stringify({ uid: '424242', exp: Date.now() + 1e7 })).toString('base64url')}.AAAA`);
      assert.equal((await (await forged.go('/api/me')).json()).signedIn, false);
      // The admin cookie's signature must not pass as a Battle.net session (separate HMAC context).
      const admin = client(base);
      await admin.go('/api/admin/login', { method: 'POST', json: { password: ADMIN_PASSWORD } });
      const adminCookie = admin.jar.get('wft_admin');
      const payload = Buffer.from(JSON.stringify({ uid: '424242', exp: Date.now() + 1e7 })).toString('base64url');
      forged.jar.set('wft_bnet', `${payload}.${adminCookie.split('.')[1]}`);
      assert.equal((await (await forged.go('/api/me')).json()).signedIn, false);
    });
    await check('roster: claimed characters are flagged, without any account details', async () => {
      const { players } = await (await u.go('/api/players')).json();
      const by = new Map(players.map((p) => [p.slug, p]));
      assert.equal(by.get(g1.slug).claimed, true);
      assert.equal(by.get(g4.slug).claimed, false);
      assert.ok(!JSON.stringify(players).includes('Tester#1234'), 'no BattleTags in public data');
    });
    await check('profile: lists your characters with what you may change', async () => {
      const prof = await (await u.go('/api/me/profile', { fetchHeader: true })).json();
      assert.equal(prof.characters.length, 3);
      assert.equal(prof.accountCharacters, 6);
      assert.ok(prof.characters.every((c) => Array.isArray(c.roleOptions) && c.locked));
    });
    await check('profile: writes need the X-Requested-With header (CSRF)', async () => {
      const r = await u.go(`/api/me/characters/${g1.slug}`, { method: 'PATCH', json: { nickname: 'Nope' } });
      assert.equal(r.status, 403);
    });
    await check('profile: nickname, role and BiS list for your own character show on the roster', async () => {
      const r = await u.go(`/api/me/characters/${g1.slug}`, { method: 'PATCH', fetchHeader: true, json: { nickname: '  Big   Heals ', roleOverride: 'tank' } });
      assert.equal(r.status, 200, await r.clone().text());
      const { players } = await (await u.go('/api/players')).json();
      const p = players.find((x) => x.slug === g1.slug);
      assert.equal(p.nickname, 'Big Heals');
      assert.equal(p.role.primary, 'tank');
      assert.equal(p.role.by, 'self');
    });
    await check("profile: someone else's character is refused", async () => {
      const r = await u.go(`/api/me/characters/${g4.slug}`, { method: 'PATCH', fetchHeader: true, json: { nickname: 'Mine now' } });
      assert.equal(r.status, 403);
      const anon = await client(base).go(`/api/me/characters/${g1.slug}`, { method: 'PATCH', fetchHeader: true, json: { nickname: 'x' } });
      assert.equal(anon.status, 401);
    });
    const admin = client(base);
    await check('precedence: an admin-set value locks it for the player until an admin clears it', async () => {
      assert.equal((await admin.go('/api/admin/login', { method: 'POST', json: { password: ADMIN_PASSWORD } })).status, 200);
      const { players } = await (await admin.go('/api/admin/players')).json();
      const id = players.find((p) => p.slug === g1.slug).id;
      assert.equal((await admin.go(`/api/admin/players/${id}`, { method: 'PATCH', fetchHeader: true, json: { roleOverride: 'healer' } })).status, 200);
      const locked = await u.go(`/api/me/characters/${g1.slug}`, { method: 'PATCH', fetchHeader: true, json: { roleOverride: 'dps' } });
      assert.equal(locked.status, 409);
      const prof = await (await u.go('/api/me/profile')).json();
      const c = prof.characters.find((x) => x.slug === g1.slug);
      assert.equal(c.locked.roleOverride, true);
      assert.equal(c.locked.nickname, false, 'the nickname the player set stays theirs');
      assert.equal((await admin.go(`/api/admin/players/${id}`, { method: 'PATCH', fetchHeader: true, json: { roleOverride: '' } })).status, 200);
      assert.equal((await u.go(`/api/me/characters/${g1.slug}`, { method: 'PATCH', fetchHeader: true, json: { roleOverride: 'dps' } })).status, 200);
      const after = (await (await admin.go('/api/admin/players')).json()).players.find((p) => p.slug === g1.slug);
      assert.equal(after.setBy.roleOverride, 'self');
      assert.equal(after.claimedBy, 'Tester#1234');
    });
    await check('precedence: overrides from before sign-in existed, and bulk nicknames, count as admin-set', async () => {
      const legacy = await u.go(`/api/me/characters/${g3.slug}`, { method: 'PATCH', fetchHeader: true, json: { nickname: 'Mine' } });
      assert.equal(legacy.status, 409);
      await admin.go('/api/admin/nicknames', { method: 'POST', fetchHeader: true, json: { lines: `${g2.firstName} ${g2.surname} = Officer Pick` } });
      const bulk = await u.go(`/api/me/characters/${g2.slug}`, { method: 'PATCH', fetchHeader: true, json: { nickname: 'Mine' } });
      assert.equal(bulk.status, 409);
    });
    await check('main / alt: picking a main marks the others as alts', async () => {
      assert.equal((await u.go('/api/me/main', { method: 'PUT', fetchHeader: true, json: { slug: g3.slug } })).status, 200);
      const me = await (await u.go('/api/me')).json();
      assert.equal(me.main, g3.slug);
      assert.equal(me.characters[0], g3.slug, 'main first');
      const { players } = await (await u.go('/api/players')).json();
      const by = new Map(players.map((p) => [p.slug, p]));
      assert.equal(by.get(g3.slug).alt, false);
      assert.equal(by.get(g1.slug).alt, true);
      assert.equal((await u.go('/api/me/main', { method: 'PUT', fetchHeader: true, json: { slug: g4.slug } })).status, 403);
    });
    await check('planning: a signed-in member can save check-offs', async () => {
      const r = await u.go('/api/planning/collected', { method: 'POST', fetchHeader: true, json: { changes: { [g1.slug]: { head: true } } } });
      assert.equal(r.status, 200, await r.clone().text());
      const anon = await client(base).go('/api/planning/collected', { method: 'POST', fetchHeader: true, json: { changes: { [g1.slug]: { head: true } } } });
      assert.equal(anon.status, 401);
    });
    await check('planning overrides: strictly owner-only (401 anon/admin, 403 CSRF & other player, 400 invalid)', async () => {
      const pd = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'planner-data.json'), 'utf8'));
      const gearBefore = await (await u.go('/api/gear')).json();
      const myGear = gearBefore.characters.find((c) => [g1.slug, g3.slug].includes(c.slug));
      assert.ok(myGear, 'expected a level 50+ owned character in /api/gear');
      const specBis = pd.bisLists[myGear.spec];
      assert.ok(specBis, `spec list exists for ${myGear.spec}`);

      // Pick a slot that has an alternative item with a different wowId and an enchant option.
      let slotId = null;
      let defaultWowId = null;
      let altItem = null;
      let altEncId = null;
      for (const s of myGear.slots) {
        const def = specBis[s.s];
        if (!def || !Array.isArray(def.options) || def.options.length < 2) continue;
        const candOpt = def.options.slice(1).find((o) => {
          const it = pd.items[o.itemId];
          return it && it.wowId && it.wowId !== s.bis;
        });
        if (!candOpt) continue;
        slotId = s.s;
        defaultWowId = s.bis;
        altItem = pd.items[candOpt.itemId];
        altEncId = (def.altEnchantIds && def.altEnchantIds[0]) || def.enchantId || null;
        if (altEncId) break;
      }
      assert.ok(slotId && altItem, 'found a slot with an alternative item to swap');

      // 1. Unauthenticated -> 401
      const anon = await client(base).go('/api/planning/overrides', {
        method: 'POST', fetchHeader: true, json: { slug: myGear.slug, overrides: { [slotId]: altItem.id } },
      });
      assert.equal(anon.status, 401);

      // 2. Admin-only (not Battle.net owner) -> 401
      const adminTry = await admin.go('/api/planning/overrides', {
        method: 'POST', fetchHeader: true, json: { slug: myGear.slug, overrides: { [slotId]: altItem.id } },
      });
      assert.equal(adminTry.status, 401);

      // 3. Missing CSRF header -> 403
      const noCsrf = await u.go('/api/planning/overrides', {
        method: 'POST', json: { slug: myGear.slug, overrides: { [slotId]: altItem.id } },
      });
      assert.equal(noCsrf.status, 403);

      // 4. Another guild member's character -> 403
      const otherPlayer = await u.go('/api/planning/overrides', {
        method: 'POST', fetchHeader: true, json: { slug: g4.slug, overrides: { [slotId]: altItem.id } },
      });
      assert.equal(otherPlayer.status, 403);

      // 5. Invalid item/slot -> 400 and atomic (does not mutate valid slot in same request)
      const bad = await u.go('/api/planning/overrides', {
        method: 'POST', fetchHeader: true, json: { slug: myGear.slug, overrides: { [slotId]: altItem.id, neck: 'nonexistent_item_xyz' } },
      });
      assert.equal(bad.status, 400);
      const afterBad = await (await u.go('/api/planning')).json();
      assert.equal(afterBad.characters[myGear.slug]?.overrides?.[slotId], undefined, 'failed request must not partially save');

      // 6. Valid swap on own character -> 200, persists to disk, visible to everyone in /api/planning, /api/gear, /api/players
      const payload = { slug: myGear.slug, overrides: { [slotId]: altItem.id } };
      if (altEncId) payload.enchantOverrides = { [slotId]: altEncId };
      const ok = await u.go('/api/planning/overrides', { method: 'POST', fetchHeader: true, json: payload });
      assert.equal(ok.status, 200, await ok.clone().text());
      const okBody = await ok.json();
      assert.equal(okBody.characters[myGear.slug].overrides[slotId], altItem.id);
      if (altEncId) assert.equal(okBody.characters[myGear.slug].enchantOverrides[slotId], altEncId);

      // Anonymous visitor sees the persisted swap in /api/planning and /api/gear
      const anonClient = client(base);
      const pubPlan = await (await anonClient.go('/api/planning')).json();
      assert.equal(pubPlan.characters[myGear.slug].overrides[slotId], altItem.id);

      const pubGear = await (await anonClient.go('/api/gear')).json();
      const updatedChar = pubGear.characters.find((c) => c.slug === myGear.slug);
      const updatedSlot = updatedChar.slots.find((s) => s.s === slotId);
      assert.equal(updatedSlot.bis, altItem.wowId, 'Gear tab reflects swapped target item');
      assert.equal(updatedSlot.custom, true, 'Gear tab marks swapped slot as custom');
      assert.equal(updatedSlot.defaultBis, defaultWowId, 'Gear tab exposes default BiS for tooltip');
      assert.ok(pubGear.items[altItem.wowId], 'Gear items map includes custom target item');
      assert.ok(pubGear.items[defaultWowId], 'Gear items map includes default BiS item');

      // Roster Pre-BiS % matches updated Gear tab counts
      const { players } = await (await anonClient.go('/api/players')).json();
      const pubPlayer = players.find((p) => p.slug === myGear.slug);
      assert.equal(pubPlayer.prebis.bis, updatedChar.slots.filter((s) => s.rank === 1).length);
      assert.equal(pubPlayer.prebis.have, updatedChar.slots.filter((s) => s.rank >= 1).length);
      assert.equal(pubPlayer.prebis.of, updatedChar.of);

      // Persisted on disk in planning.json
      const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'planning.json'), 'utf8'));
      assert.equal(disk.characters[myGear.slug].overrides[slotId], altItem.id);

      // 7. Clearing swap (null) restores default BiS
      const clearPayload = { slug: myGear.slug, overrides: { [slotId]: null } };
      if (altEncId) clearPayload.enchantOverrides = { [slotId]: null };
      const cleared = await u.go('/api/planning/overrides', { method: 'POST', fetchHeader: true, json: clearPayload });
      assert.equal(cleared.status, 200, await cleared.clone().text());
      const gearAfterClear = await (await anonClient.go('/api/gear')).json();
      const slotAfterClear = gearAfterClear.characters.find((c) => c.slug === myGear.slug).slots.find((s) => s.s === slotId);
      assert.equal(slotAfterClear.bis, defaultWowId);
      assert.equal(slotAfterClear.custom, undefined);
    });
    await check('admin: sign-ins are folded into the visitor analytics', async () => {
      await u.go('/', { browser: true }); // a page view while signed in
      const v = await (await admin.go('/api/admin/visits?range=7d&mine=1')).json();
      assert.ok(v.signins, 'signins block');
      assert.equal(v.signins.totals.signIns, 1);
      assert.equal(v.signins.totals.accounts, 1);
      assert.equal(v.signins.totals.claimed, 3);
      assert.ok(v.signins.totals.failed >= 2);
      assert.equal(v.signins.recent.find((r) => r.result === 'ok').battletag, 'Tester#1234');
      assert.ok(v.visitors.some((x) => x.account === 'Tester#1234'), 'visitor row shows the account');
    });
    await check('flow: an account with no character in the guild is told so and not signed in', async () => {
      mock.state.account = { id: 99, battletag: 'Stranger#9999', characters: [ch(outsider)] };
      const other = client(base);
      assert.equal(await other.signIn('roster'), '/#roster?auth=not_in_guild');
      assert.equal((await (await other.go('/api/me')).json()).signedIn, false);
      mock.state.account = { id: 98, battletag: 'Empty#9998', characters: [] };
      mock.state.profileStatus = 404;
      assert.equal(await client(base).signIn('roster'), '/#roster?auth=not_in_guild');
      mock.state.profileStatus = 200;
    });
    await check('flow: logout clears the session', async () => {
      assert.equal((await u.go('/api/auth/bnet/logout', { method: 'POST' })).status, 403, 'needs the fetch header');
      assert.equal((await u.go('/api/auth/bnet/logout', { method: 'POST', fetchHeader: true })).status, 200);
      assert.equal((await (await u.go('/api/me')).json()).signedIn, false);
    });
    await check('store: accounts.json holds no tokens or emails', async () => {
      const raw = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
      assert.ok(!raw.includes('user-token') && !raw.includes('@'), raw.slice(0, 200));
    });
    await check('server log: no errors', async () => {
      assert.ok(!/TypeError|ReferenceError|Unhandled/.test(log), log);
    });
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 3000); });
    await mock.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  await unitAccounts();
  await unitMatch();
  await integration();
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.includes('FAIL')).length;
  console.log(`\n${passed}/${passed + failed} sign-in checks passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err.stack || err.message); process.exit(2); });
