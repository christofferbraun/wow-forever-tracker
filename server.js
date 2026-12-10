'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const config = require('./src/config');
const Store = require('./src/store');
const { BlizzardClient, mapGuild, guildSlugFromName } = require('./src/blizzard');
const Poller = require('./src/poller');
const createAuth = require('./src/auth');
const stats = require('./src/stats');
const Visits = require('./src/visits');
const { probeCharacter } = require('./src/probe');
const { CharacterDetails, NotVisibleError } = require('./src/character');
const TalentTrees = require('./src/talents');
const { raidsFor, nextWeeklyReset } = require('./src/raids');
const { guessRole, ROLE_OVERRIDE_OPTIONS, parseOverride } = require('./src/roles');
const { Refresher } = require('./src/refresh');
const leaderboards = require('./src/leaderboards');
const { bookCount } = require('./src/library');
const attunement = require('./src/attunement');
const { ItemLevels, gearQuality } = require('./src/itemlevel');
const gear = require('./src/gear');
const createBnetAuth = require('./src/bnet-auth');
const { PlanningStore } = require('./src/planning');
const { Accounts } = require('./src/accounts');
const { gzipResponses, staticGzip } = require('./src/compress');
const { Health } = require('./src/health');

const store = new Store(config.dataDir);
const client = new BlizzardClient(config);
const poller = new Poller({ store, client, config });
const auth = createAuth(config);
const visits = new Visits(config.dataDir);
const itemLevels = new ItemLevels({ dataDir: config.dataDir });
const characters = new CharacterDetails({ client, dataDir: config.dataDir });
const talentTrees = new TalentTrees({ client, dataDir: config.dataDir });
const planning = new PlanningStore(config.dataDir);
const accounts = new Accounts(config.dataDir);
const refresher = new Refresher({
  store,
  client,
  itemLevels,
  onGear: (p) => planning.syncFromPlayer(p, mergedData(p, store.meta.guild)),
});
const bnetAuth = createBnetAuth({ config, store, accounts, isAdmin: auth.isAdmin, inGuildFn: inConfiguredGuild });
/** BattleTag of the signed-in visitor (for the admin page's visitor log), or null. */
const visitorAccount = (req) => { try { return bnetAuth.getSession(req)?.battletag || null; } catch { return null; } };
// Visitor tracking must never break a page or API response.
const track = (fn) => { try { fn(); } catch (err) { console.error(`[visits] ${err.message}`); } };
const { mergedLevel } = Poller;

const app = express();
// cloudflared connects from localhost (bare metal) or a private Docker network address;
// trust its X-Forwarded-* headers so we see the real client IP and https.
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "img-src 'self' data: https://*.worldofwarcraft.com https://*.blizzard.com",
      "style-src 'self' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "script-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
  });
  next();
});

app.use(gzipResponses());
app.use(express.json({ limit: '64kb' }));

// --- helpers ------------------------------------------------------------------

const NAME_RE = /^\p{L}{2,12}$/u;
const GUILD_SLUG_RE = /^[\p{L}\p{N}-]{1,64}$/u;

function tidyName(s) {
  const t = String(s ?? '').trim();
  return t ? t.charAt(0).toLocaleUpperCase() + t.slice(1).toLocaleLowerCase() : '';
}

/** Accepts {firstName, surname} or a single "First Surname" string in firstName. */
function parseName(firstName, surname) {
  let first = String(firstName ?? '').trim();
  let last = String(surname ?? '').trim();
  if (!last && /\s/.test(first)) [first, last] = first.split(/\s+/, 2);
  if (!NAME_RE.test(first) || !NAME_RE.test(last)) {
    return { error: 'Names must be a first name and a surname, each 2-12 letters (e.g. "Anduin Wrynn").' };
  }
  first = tidyName(first);
  last = tidyName(last);
  return { first, last, slug: `${first}-${last}`.toLowerCase() };
}

function parseRegion(r) {
  const region = String(r || config.defaultRegion).toLowerCase();
  return config.regions.includes(region) ? region : null;
}

function rankName(g, rank) {
  if (rank == null) return null;
  const custom = g?.rankNames?.[rank];
  if (custom) return custom;
  return rank === 0 ? 'Guild Master' : `Rank ${rank}`;
}

function inConfiguredGuild(p, g) {
  return Boolean(g && p.roster && p.roster.guildSlug === g.slug && p.region === g.region);
}

/** Profile data with roster data filled in where the profile is missing or older. */
function mergedData(p, g) {
  const r = p.roster;
  if (!r) return p.data;
  const out = p.data ? { ...p.data } : {
    name: p.firstName, surname: p.surname, level: null, classId: null, className: null, raceId: null,
    raceName: null, faction: null, factionType: null, guild: null, ruleset: null, lastLogin: null, itemLevel: null,
  };
  out.level = mergedLevel(p.data, r);
  for (const k of ['classId', 'className', 'raceId', 'raceName', 'faction', 'factionType']) {
    if (out[k] == null && r[k] != null) out[k] = r[k];
  }
  if (inConfiguredGuild(p, g)) {
    if (!out.guild) out.guild = g.info?.name || g.name;
    if (!out.ruleset && g.info?.ruleset) out.ruleset = g.info.ruleset;
  }
  return out;
}

/**
 * Blizzard's item level when it still sends one, else computed from live gear (itemlevel.js).
 * itemLevelExact is the unrounded value, for sorting.
 */
function withItemLevel(p, data) {
  if (!data) return data;
  const computed = itemLevels.equipped(p.gearInfo?.g);
  const blizzard = data.itemLevel ?? data.equippedItemLevel ?? null;
  return {
    ...data,
    // { epic, rare } items worn: tiebreak for equal item levels; null until known.
    gearQuality: gearQuality(p.gearInfo?.g),
    itemLevel: blizzard ?? (computed == null ? null : Math.floor(computed)),
    itemLevelExact: blizzard != null && (computed == null || Math.floor(computed) !== blizzard) ? blizzard : computed,
  };
}

function levelsGained24h(p, level, now) {
  const hist = p.levelHistory || [];
  if (level == null || !hist.length) return 0;
  const cutoff = now - 24 * 60 * 60 * 1000;
  let base = null;
  for (const h of hist) { if (h.at <= cutoff) base = h.level; }
  if (base == null) base = hist[0].initial ? hist[0].level : level;
  return Math.max(0, level - base);
}

function hintFor(p, data) {
  if (p.status === 'stale') return 'Last known data';
  if (p.data) return null;
  if (p.roster) {
    if ((data?.level ?? 0) < 10) return 'Under level 10 · full details appear at 10';
    return p.status === 'not_found' ? 'Full profile appears after their next logout' : 'Loading full profile…';
  }
  if (p.status === 'not_found') return 'Not visible yet. Characters appear at level 10 after logging out.';
  if (p.status === 'error') return 'Could not load from Blizzard yet';
  return 'Waiting for first update…';
}

function attunementsFor(p, data) {
  const list = attunement.progress(p.libraryInfo?.a);
  if (!list || (data?.factionType && data.factionType !== 'HORDE')) return null;
  const minLevel = Math.min(...attunement.ATTUNEMENTS.map((a) => a.minLevel));
  return (data?.level ?? 0) >= minLevel || list.some((a) => a.done) ? list : null;
}

function publicPlayer(p, g, now = Date.now()) {
  const data = withItemLevel(p, mergedData(p, g));
  const dings = (p.levelHistory || []).filter((h) => !h.initial);
  const inGuild = inConfiguredGuild(p, g);
  return {
    id: p.id,
    firstName: p.firstName,
    surname: p.surname,
    slug: p.slug,
    region: p.region,
    note: p.note || '',
    nickname: p.nickname || '',
    status: p.status,
    hint: hintFor(p, data),
    hasProfile: Boolean(p.data),
    lastCheckedAt: p.lastCheckedAt,
    lastUpdatedAt: p.lastUpdatedAt,
    data,
    avatar: p.media?.avatar || null,
    // Tank/Healer/DPS guessed from both talent specs, worn gear and BiS-list match (level 30+); null until known.
    role: withSetter(guessRole(p, data), p.setBy?.roleOverride),
    // Raid attunement steps from completed quests ([{ key, raid, done, of, attuned, next }]);
    // null until checked, and below the level the chains start unless a step is done.
    attunements: attunementsFor(p, data),
    lastDingAt: dings.length ? dings[dings.length - 1].at : null,
    levelsToday: levelsGained24h(p, data?.level ?? null, now),
    // Pre-BiS % from the Gear tab's list match (spec, role, and player target overrides apply); null under 50 or with no list.
    prebis: gear.coverage({ ...p, data }, undefined, planning.targetWowIds(p.slug)),
    inGuild,
    // Linked to a Battle.net account by its owner's sign-in; alt = the owner marked another character as main.
    ...claimInfo(p),
    rank: inGuild ? p.roster.rank : null,
    rankName: inGuild ? rankName(g, p.roster.rank) : null,
    source: p.source || 'manual',
    addedAt: p.addedAt,
  };
}

/** Marks a role the character's owner set themselves (the badge says "set by its player" instead of "by an admin"). */
function withSetter(role, by) {
  return role && role.from === 'admin' && by === 'self' ? { ...role, by: 'self' } : role;
}

function claimInfo(p) {
  const flags = accounts.claimFlags(p.slug);
  return { claimed: Boolean(flags), alt: flags?.main === false };
}

function adminPlayer(p, g) {
  return {
    ...publicPlayer(p, g),
    rawStatusMessage: p.statusMessage,
    slug: p.slug,
    hidden: Boolean(p.hidden),
    mediaCheckedAt: p.mediaCheckedAt,
    // Gear tab: BiS list to score against ('' = from talents) and the lists for this class.
    specOverride: p.specOverride || '',
    specOptions: gear.specOptions(mergedData(p, g)?.className),
    roleOverride: p.roleOverride || '',
    roleOptions: ROLE_OVERRIDE_OPTIONS,
    // Who set nickname / roleOverride / specOverride: 'admin' or 'self' (the character's owner).
    setBy: p.setBy || {},
    claimedBy: accounts.get(accounts.ownerOf(p.slug))?.bt || null,
  };
}

function publicGuild(g) {
  if (!g) return null;
  return {
    name: g.info?.name || g.name,
    region: g.region,
    faction: g.info?.faction || null,
    factionType: g.info?.factionType || null,
    ruleset: g.info?.ruleset || null,
    memberCount: g.memberCount ?? g.info?.memberCount ?? null,
    achievementPoints: g.info?.achievementPoints ?? null,
    created: g.info?.created ?? null,
    lastSyncAt: g.lastSyncAt || null,
    ranks: (g.ranksSeen || []).map((r) => ({ rank: r, name: rankName(g, r) })),
  };
}

function adminGuild(g = store.meta.guild) {
  if (!g) return null;
  return {
    ...publicGuild(g),
    enteredName: g.name,
    slug: g.slug,
    status: g.status || 'pending',
    statusMessage: g.statusMessage || null,
    rankNames: g.rankNames || {},
    ranksSeen: g.ranksSeen || [],
  };
}

function pollInfo() {
  return {
    lastPoll: store.meta.lastPoll || null,
    nextPollAt: poller.nextPollAt,
    polling: poller.running,
    pollIntervalSeconds: config.pollIntervalMs / 1000,
    guildProfileIntervalSeconds: config.guildProfileIntervalMs / 1000,
  };
}

/** Removes the auto-added members of guild g; manually added players stay but lose their roster info. */
function removeGuildMembers(g) {
  let removed = 0;
  for (const p of store.list().slice()) {
    if (p.region !== g.region) continue;
    if (p.source === 'guild') { store.remove(p.id, { persist: false }); removed++; }
    else if (p.roster?.guildSlug === g.slug) store.update(p.id, { roster: null }, { persist: false });
  }
  store.save();
  return removed;
}

// --- health ---------------------------------------------------------------------
// Self-checks (src/health.js): fed by the responses the poller, refresher and character panel
// already fetch and evaluated after each poll cycle; GET /api/health only reads the cached report.

function healthSnapshot() {
  const now = Date.now();
  const g = store.meta.guild;
  const entries = statEntries(g);
  const players = store.list().filter((p) => !p.hidden).map((p) => {
    const pub = publicPlayer(p, g, now);
    return {
      status: pub.status, hasProfile: pub.hasProfile, data: pub.data, role: pub.role, attunements: pub.attunements,
      specPoints: (p.talentInfo?.trees || []).reduce((n, t) => n + (t.points || 0), 0),
    };
  });
  return {
    lastPoll: store.meta.lastPoll || null,
    guild: g ? { status: g.status, lastSyncAt: g.lastSyncAt || null, memberCount: g.memberCount ?? null } : null,
    guildPlayers: g ? store.list().filter((p) => p.source === 'guild' && !p.missingSince).length : null,
    players,
    hordeSixties: players.filter((p) => (p.data?.level ?? 0) >= 60 && (p.data?.factionType == null || p.data.factionType === 'HORDE')).length,
    stats: statsBody(now),
    activityItems: stats.activity(entries, store.events, { limit: 5 }).length,
    hasHistory: store.events.length > 0 || entries.some((e) => (e.levelHistory || []).length > 1),
  };
}

const health = new Health({
  dataDir: config.dataDir,
  levelOf: (slug) => {
    let s = slug;
    try { s = decodeURIComponent(slug); } catch { /* keep as is */ }
    const p = store.list().find((x) => x.slug === s);
    return p ? mergedLevel(p.data, p.roster) : null;
  },
  snapshot: healthSnapshot,
  clientInfo: () => ({ configured: client.configured, quota: client.lastQuota }),
  probe: (id) => itemLevels.lookup(id),
});
client.health = health;
itemLevels.onLookup = (kind) => health.wowhead(kind);
poller.onCycle = () => {
  health.afterPoll();
  talentTrees.index(store.meta.guild?.region || config.defaultRegion).catch(() => {}); // cached for a day; shows a new static data build
};

// --- public API ---------------------------------------------------------------

app.get('/healthz', (req, res) => res.json({ ok: true }));

// { status: 'ok' | 'warn' | 'fail', lastCheckedAt, failing: [{ name, level, source, value }] }; counts and paths only.
app.get('/api/health', (req, res) => {
  res.set({ 'Cache-Control': 'public, max-age=60', 'Content-Type': 'application/json; charset=utf-8' });
  res.send(health.report());
});

app.get('/api/site', (req, res) => {
  const region = store.meta.guild?.region || config.defaultRegion;
  const now = Date.now();
  res.set('Cache-Control', 'no-store');
  res.json({
    title: config.siteTitle, subtitle: config.siteSubtitle, regions: config.regions, defaultRegion: config.defaultRegion,
    raids: raidsFor(region), raidRegion: region, nextReset: nextWeeklyReset(region, now), now,
  });
});

app.get('/api/players', (req, res) => {
  track(() => visits.ping(req, auth.isAdmin(req), null, visitorAccount(req)));
  const now = Date.now();
  const g = store.meta.guild;
  const entries = statEntries(g);
  const paceRows = stats.pace(entries, now);
  res.set('Cache-Control', 'no-store');
  res.json({
    players: store.list().filter((p) => !p.hidden).map((p) => publicPlayer(p, g, now)),
    guild: publicGuild(g),
    // Raw events; the page folds same-day level-ups together, so send enough to fill ~8 lines.
    recentActivity: stats.activity(entries, store.events, { limit: 60 }),
    topLevelers: paceRows.filter((r) => r.gained > 0).slice(0, 5),
    guildWeek: {
      levels: paceRows.reduce((sum, r) => sum + r.gained, 0),
      levelers: paceRows.filter((r) => r.gained > 0).length,
      days: paceRows.reduce((max, r) => Math.max(max, r.windowDays), 0),
    },
    ...pollInfo(),
    serverTime: now,
  });
});

/** Visible players in the shape src/stats.js works on. */
function statEntries(g = store.meta.guild) {
  return store.list().filter((p) => !p.hidden).map((p) => ({
    id: p.id, firstName: p.firstName, surname: p.surname, nickname: p.nickname || '', slug: p.slug, region: p.region,
    data: mergedData(p, g), levelHistory: p.levelHistory || [], loginHistory: p.loginHistory || [],
  }));
}

// Character panel: gear, character sheet, talents, professions, reputation and fun stats.
// :slug is "first-surname"; add ?region= when the same name exists in two regions.
app.get('/api/characters/:slug', async (req, res) => {
  track(() => visits.ping(req, auth.isAdmin(req), 'character', visitorAccount(req)));
  const slug = String(req.params.slug).toLowerCase();
  const region = parseRegion(req.query.region);
  const matches = store.list().filter((p) => !p.hidden && p.slug === slug && (!req.query.region || p.region === region));
  const p = matches.find((m) => m.region === config.defaultRegion) || matches[0];
  if (!p) return res.status(404).json({ error: 'That character is not on the roster' });
  const g = store.meta.guild;
  const player = publicPlayer(p, g);
  res.set('Cache-Control', 'no-store');
  if (!p.data) return res.status(404).json({ error: player.hint || 'No details from Blizzard yet', player });
  try {
    const keep = new Set(store.list().map((x) => x.id));
    const details = await characters.get(p, keep);
    refresher.recordDetails(p, details);
    // Blizzard no longer sends per-item levels; fill them from the item level cache.
    if (details.gear) await itemLevels.fill(details.gear);
    // The class's talent tree layouts (static data, cached); the panel falls back to a list without them.
    let talentLayout = null;
    try {
      const specIds = (details.talents?.trees || []).map((t) => t.specId).filter(Boolean);
      talentLayout = await talentTrees.forClass(p.region, { specIds, className: p.data?.className });
    } catch (err) {
      console.error(`[talents] ${p.slug}: ${err.message}`);
    }
    // Re-read the player: the fetch above may have brought newer gear (item level).
    res.json({ player: publicPlayer(p, g), render: p.media?.main || null, ...details, talentLayout });
  } catch (err) {
    const status = err instanceof NotVisibleError ? 404 : 502;
    if (status === 502) console.error(`[characters] ${p.slug}: ${err.message}`);
    res.status(status).json({ error: status === 404 ? err.message : 'Could not load this character from Blizzard right now. Try again in a minute.', player });
  }
});

// Activity feed, newest first. Page back with ?before=<timestamp of the last item>.
app.get('/api/activity', (req, res) => {
  if (!req.query.before) track(() => visits.ping(req, auth.isAdmin(req), 'activity', visitorAccount(req)));
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const before = Number(req.query.before) || Infinity;
  res.set('Cache-Control', 'no-store');
  res.json({ items: stats.activity(statEntries(), store.events, { limit, before }), serverTime: Date.now() });
});

/** Everything the Stats tab shows (also read by the health checks). */
function statsBody(now = Date.now()) {
  const entries = statEntries();
  const extras = store.list().filter((p) => !p.hidden).map((p) => {
    const data = mergedData(p, store.meta.guild);
    return { p, data, who: stats.who({ ...p, data }), level: data?.level ?? null };
  });
  return {
    pace: stats.pace(entries, now),
    trend: stats.trend(entries, now),
    distribution: stats.distribution(entries),
    heatmap: stats.heatmap(entries, now),
    trackingSince: stats.trackingSince(entries),
    leaderboards: leaderboards.build(extras.map(({ who, level, p }) => ({ who, level, s: p.funStats?.s || null, books: bookCount(p.libraryInfo?.q) }))),
    attunements: attunement.build(extras.map(({ who, level, p, data }) => ({ who, level, faction: data?.factionType ?? null, ids: p.libraryInfo?.a ?? null }))),
    serverTime: now,
  };
}

app.get('/api/stats', (req, res) => {
  track(() => visits.ping(req, auth.isAdmin(req), 'stats', visitorAccount(req)));
  res.set('Cache-Control', 'no-store');
  res.json(statsBody());
});

// Gear tab: worn gear vs the pre-raid BiS list of each level 50+ character's spec (src/gear.js).
// Built from data already kept (worn gear, talents, item levels); no Blizzard calls here.
app.get('/api/gear', (req, res) => {
  track(() => visits.ping(req, auth.isAdmin(req), 'gear', visitorAccount(req)));
  const g = store.meta.guild;
  const rows = [];
  for (const p of store.list()) {
    if (p.hidden) continue;
    const data = mergedData(p, g);
    const result = gear.analyze({ ...p, data }, (id) => itemLevels.get(id), planning.targetWowIds(p.slug));
    if (!result) continue;
    rows.push({
      slug: p.slug, name: `${data.name || p.firstName} ${data.surname || p.surname}`, nickname: p.nickname || '',
      classId: data.classId, className: data.className, level: data.level, ...result,
      // The spec / role behind specFrom 'admin' / 'role' was set by the character's owner.
      setBySelf: (result.specFrom === 'admin' && p.setBy?.specOverride === 'self') || (result.specFrom === 'role' && p.setBy?.roleOverride === 'self') || undefined,
    });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ ...gear.META, minLevel: gear.MIN_LEVEL, characters: rows, items: gear.itemsFor(rows), serverTime: Date.now() });
});

// --- Battle.net sign-in, claimed characters & Planning saved check-offs --------

app.get('/api/auth/bnet/login', bnetAuth.login);
app.get('/api/auth/bnet/callback', bnetAuth.callback);
app.post('/api/auth/bnet/logout', bnetAuth.logout);
// Who is signed in, plus the main (or first) claimed character for the header button.
app.get(['/api/auth/bnet/me', '/api/me'], (req, res) => {
  const body = bnetAuth.meBody(req);
  const slug = body.main || body.characters[0];
  const p = slug ? store.list().find((x) => x.slug === slug && !x.hidden) : null;
  if (p) {
    const data = mergedData(p, store.meta.guild);
    body.character = {
      slug: p.slug, firstName: p.firstName, surname: p.surname, nickname: p.nickname || '', avatar: p.media?.avatar || null,
      data: { name: data?.name || null, surname: data?.surname || null, classId: data?.classId ?? null, className: data?.className || null, level: data?.level ?? null },
    };
  }
  res.set('Cache-Control', 'no-store');
  res.json(body);
});

/** One claimed character as the profile page shows it, with what its owner may change. */
function profileCharacter(p, g, main) {
  const pub = publicPlayer(p, g);
  const setBy = p.setBy || {};
  const locked = (field) => setBy[field] !== 'self' && Boolean(p[field]);
  return {
    slug: p.slug, firstName: p.firstName, surname: p.surname, region: p.region, data: pub.data, avatar: pub.avatar,
    role: pub.role, prebis: pub.prebis, rankName: pub.rankName, main: p.slug === main,
    nickname: p.nickname || '', roleOverride: p.roleOverride || '', specOverride: p.specOverride || '',
    roleOptions: ROLE_OVERRIDE_OPTIONS, specOptions: gear.specOptions(pub.data?.className),
    locked: { nickname: locked('nickname'), roleOverride: locked('roleOverride'), specOverride: locked('specOverride') },
  };
}

// The signed-in account's profile: its claimed characters (main first) and their editable settings.
app.get('/api/me/profile', bnetAuth.requireMember, (req, res) => {
  const g = store.meta.guild;
  const m = req.member;
  const chars = m.characters.map((slug) => store.list().find((p) => p.slug === slug && !p.hidden)).filter(Boolean);
  res.set('Cache-Control', 'no-store');
  res.json({
    battletag: m.battletag, main: m.main, accountCharacters: m.total,
    characters: chars.map((p) => profileCharacter(p, g, m.main)),
  });
});

// Self-service nickname / role / BiS list for one of your own characters. Admin-set values win (see README).
app.patch('/api/me/characters/:slug', bnetAuth.requireMember, (req, res) => {
  const slug = String(req.params.slug).toLowerCase();
  if (!req.member.characters.includes(slug)) return res.status(403).json({ error: 'That character is not linked to your account' });
  const p = store.list().find((x) => x.slug === slug && !x.hidden);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const r = applyOverrides(p, req.body || {}, 'self');
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  store.update(p.id, r.patch);
  res.json({ character: profileCharacter(p, store.meta.guild, req.member.main) });
});

// Main / alt: which of your characters is your main ('' clears it).
app.put('/api/me/main', bnetAuth.requireMember, (req, res) => {
  const slug = String(req.body?.slug ?? '').toLowerCase();
  if (slug && !req.member.characters.includes(slug)) return res.status(403).json({ error: 'That character is not linked to your account' });
  const r = accounts.setMain(req.member.uid, slug);
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.json({ ok: true, main: slug || null });
});

// Planning state: full worn gear, permanent seen item IDs, auto-collected BiS slots,
// and guild-saved manual check-offs. Zero extra Blizzard API calls.
app.get('/api/planning', (req, res) => {
  track(() => visits.ping(req, auth.isAdmin(req), 'planning', visitorAccount(req)));
  const g = store.meta.guild;
  const visible = store.list().filter((p) => !p.hidden).map((p) => ({ p, data: mergedData(p, g) }));
  res.set('Cache-Control', 'no-store');
  res.json({ characters: planning.snapshot(visible), serverTime: Date.now() });
});

// Save manual gear check-offs (requires Battle.net guild login or Admin session).
app.post('/api/planning/collected', bnetAuth.requireEditor, (req, res) => {
  const g = store.meta.guild;
  const visible = store.list().filter((p) => !p.hidden).map((p) => ({ p, data: mergedData(p, g) }));
  const validSlugs = new Set(visible.map(({ p }) => p.slug));
  const result = planning.applyChanges(req.body?.changes, validSlugs, req.plannerAuth.actor);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, saved: result.count, characters: planning.snapshot(visible), serverTime: Date.now() });
});

// Save custom target item/enchant swaps for one of the signed-in user's own claimed characters.
// Strictly owner-only: a player can never persist gear swaps for another player's character.
app.post('/api/planning/overrides', bnetAuth.requireMember, (req, res) => {
  const slug = String(req.body?.slug || '').trim().toLowerCase();
  if (!slug) return res.status(400).json({ error: 'Missing character slug.' });
  if (!req.member.characters.includes(slug)) {
    return res.status(403).json({ error: 'You can only save gear swaps for your own characters.' });
  }
  const g = store.meta.guild;
  const visible = store.list().filter((p) => !p.hidden).map((p) => ({ p, data: mergedData(p, g) }));
  if (!visible.some(({ p }) => p.slug === slug)) {
    return res.status(404).json({ error: 'Character not found on the roster.' });
  }
  const result = planning.applyOverrides(
    slug,
    { overrides: req.body?.overrides, enchantOverrides: req.body?.enchantOverrides },
    req.member.battletag,
  );
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, saved: result.count, characters: planning.snapshot(visible), serverTime: Date.now() });
});

// --- admin API ----------------------------------------------------------------

app.post('/api/admin/login', auth.login);
app.post('/api/admin/logout', auth.logout);
app.get('/api/admin/me', (req, res) => res.json({ authenticated: auth.isAdmin(req) }));

const admin = express.Router();
admin.use(auth.requireAdmin);

admin.get('/status', (req, res) => {
  res.json({
    credentialsConfigured: client.configured,
    quota: client.lastQuota,
    playerCount: store.list().length,
    ...pollInfo(),
  });
});

admin.get('/players', (req, res) => {
  const g = store.meta.guild;
  res.set('Cache-Control', 'no-store');
  res.json({ players: store.list().map((p) => adminPlayer(p, g)) });
});

function addOne(body) {
  const name = parseName(body.firstName, body.surname);
  if (name.error) return { error: name.error, status: 400 };
  const region = parseRegion(body.region);
  if (!region) return { error: 'Unknown region', status: 400 };
  const existing = store.findBySlug(region, name.slug);
  if (existing) {
    // A guild member added by hand becomes "manual": profile polled every cycle, kept if they leave.
    if (existing.source === 'guild') {
      const note = String(body.note ?? '').trim().slice(0, 80);
      store.update(existing.id, { source: 'manual', hidden: false, ...(note ? { note } : {}) });
      return { player: existing };
    }
    return { error: `${name.first} ${name.last} (${region.toUpperCase()}) is already on the list`, status: 409 };
  }
  const note = String(body.note ?? '').trim().slice(0, 80);
  return { player: store.add({ firstName: name.first, surname: name.last, slug: name.slug, region, note }) };
}

admin.post('/players', async (req, res) => {
  const r = addOne(req.body || {});
  if (r.error) return res.status(r.status).json({ error: r.error });
  try { await poller.refreshPlayer(r.player.id, { force: true }); } catch { /* rate limited; next cycle picks it up */ }
  res.status(201).json({ player: adminPlayer(store.get(r.player.id), store.meta.guild) });
});

// Bulk add: { lines: "First Surname [region] [note...]\n..." }
admin.post('/players/bulk', (req, res) => {
  const lines = String(req.body?.lines ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 200);
  const added = [], failed = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const hasRegion = parts[2] && config.regions.includes(parts[2].toLowerCase());
    const region = hasRegion ? parts[2].toLowerCase() : config.defaultRegion;
    const r = addOne({ firstName: parts[0], surname: parts[1], region, note: parts.slice(hasRegion ? 3 : 2).join(' ') });
    if (r.error) failed.push({ line, error: r.error }); else added.push(r.player.id);
  }
  if (added.length) poller.requestRun('bulk-add');
  res.json({ added: added.length, failed });
});

const tidyNickname = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 32);

/**
 * Nickname / roleOverride / specOverride from a request body, for an admin (`by` = 'admin') or the
 * character's signed-in owner ('self'). Both write the same player fields, so the roster, Gear tab
 * and everything else use them unchanged. p.setBy remembers who set each one:
 *   - an admin can always change or clear any of them;
 *   - an owner can change their own unless an admin set it (an admin-set value, or one from before
 *     sign-in existed, is locked until an admin clears it); clearing a value unlocks it.
 * Returns { patch } or { error, status }.
 */
function applyOverrides(p, body, by) {
  const patch = {};
  const setBy = { ...(p.setBy || {}) };
  const set = (field, value) => {
    // Values from before sign-in existed (no setBy entry) were set by an admin too.
    if (by === 'self' && setBy[field] !== 'self' && p[field] && value !== p[field]) {
      return { error: 'An admin set this one; ask an admin to change it', status: 409 };
    }
    patch[field] = value;
    if (value) setBy[field] = by; else delete setBy[field];
    return null;
  };
  let err = null;
  if (body.nickname !== undefined) err = set('nickname', tidyNickname(body.nickname));
  if (!err && body.specOverride !== undefined) {
    const key = String(body.specOverride || '');
    if (key && !gear.specOptions(mergedData(p, store.meta.guild)?.className).some((o) => o.key === key)) {
      return { error: 'Not a BiS list for this class', status: 400 };
    }
    err = set('specOverride', key || null);
  }
  if (!err && body.roleOverride !== undefined) {
    const key = String(body.roleOverride || '').toLowerCase();
    if (key && !parseOverride(key)) return { error: 'Not a role the roster uses', status: 400 };
    err = set('roleOverride', key || null);
  }
  if (err) return err;
  if (Object.keys(patch).length) patch.setBy = setBy;
  return { patch };
}

// Bulk nicknames: { lines: "Character name = Nickname\n..." }
// The name can be shortened (e.g. "Goramu" or "Stinklemor") as long as it matches
// exactly one tracked character. An empty nickname clears it.
admin.post('/nicknames', (req, res) => {
  const lines = String(req.body?.lines ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 1000);
  const fullName = (p) => `${p.data?.name || p.firstName} ${p.data?.surname || p.surname}`.trim().toLowerCase();
  let updated = 0;
  const failed = [];
  for (const line of lines) {
    const m = line.match(/^(.+?)\s*[=:\t]\s*(.*)$/);
    if (!m) { failed.push({ line, error: 'Use "Character name = Nickname"' }); continue; }
    const key = m[1].trim().replace(/\s+/g, ' ').toLowerCase();
    let hits = store.list().filter((p) => fullName(p).startsWith(key));
    if (hits.length > 1) {
      const exact = hits.filter((p) => fullName(p) === key || String(p.firstName).toLowerCase() === key);
      if (exact.length === 1) hits = exact;
    }
    if (!hits.length) { failed.push({ line, error: 'No tracked character matches' }); continue; }
    if (hits.length > 1) {
      failed.push({ line, error: `Matches ${hits.length} characters (${hits.slice(0, 3).map(fullName).join(', ')}); type more of the name` });
      continue;
    }
    const r = applyOverrides(hits[0], { nickname: m[2] }, 'admin');
    store.update(hits[0].id, r.patch, { persist: false });
    updated++;
  }
  if (updated) store.save();
  res.json({ updated, failed });
});

admin.patch('/players/:id', (req, res) => {
  const p = store.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const r = applyOverrides(p, req.body || {}, 'admin');
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  const { patch } = r;
  if (req.body?.note !== undefined) patch.note = String(req.body.note).trim().slice(0, 80);
  if (req.body?.hidden !== undefined) patch.hidden = Boolean(req.body.hidden);
  if (req.body?.region !== undefined) {
    if (p.source === 'guild') return res.status(400).json({ error: "Guild members use the guild's region" });
    const region = parseRegion(req.body.region);
    if (!region) return res.status(400).json({ error: 'Unknown region' });
    if (region !== p.region) Object.assign(patch, { region, status: 'pending', data: null, media: null, lastModified: null, levelHistory: [], roster: null });
  }
  res.json({ player: adminPlayer(store.update(p.id, patch), store.meta.guild) });
});

admin.delete('/players/:id', (req, res) => {
  if (!store.remove(req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

admin.post('/players/:id/refresh', async (req, res) => {
  if (!store.get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try {
    await poller.refreshPlayer(req.params.id, { force: true });
  } catch (err) {
    return res.status(429).json({ error: err.message });
  }
  res.json({ player: adminPlayer(store.get(req.params.id), store.meta.guild) });
});

admin.post('/refresh-all', async (req, res) => {
  const r = await poller.triggerManual();
  res.status(r.started ? 202 : 429).json(r);
});

// --- guild admin ---

admin.get('/guild', (req, res) => res.json({ guild: adminGuild() }));

admin.put('/guild', async (req, res) => {
  const name = String(req.body?.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 40) return res.status(400).json({ error: 'Enter the guild name (up to 40 characters).' });
  const region = parseRegion(req.body?.region);
  if (!region) return res.status(400).json({ error: 'Unknown region' });
  const slug = String(req.body?.slug ?? '').trim().toLowerCase() || guildSlugFromName(name);
  if (!GUILD_SLUG_RE.test(slug)) return res.status(400).json({ error: 'The slug may only contain letters, numbers and hyphens.' });
  if (!client.configured) return res.status(400).json({ error: 'Set BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET first.' });

  let found;
  try {
    found = await client.getGuild(region, slug);
  } catch (err) {
    return res.status(502).json({ error: `Couldn't reach Blizzard: ${err.message}` });
  }
  if (found.status === 404) {
    return res.status(404).json({ error: `No guild found at "${slug}" in ${region.toUpperCase()}. Check the spelling or region, or set the slug yourself.` });
  }
  if (found.status !== 200) return res.status(502).json({ error: `Blizzard API returned HTTP ${found.status}` });

  const old = store.meta.guild;
  const same = old && old.slug === slug && old.region === region;
  if (old && !same) removeGuildMembers(old);
  store.setMeta({
    guild: {
      name, slug, region,
      rankNames: same ? old.rankNames || {} : {},
      ranksSeen: same ? old.ranksSeen || [] : [],
      info: mapGuild(found.data),
      infoCheckedAt: Date.now(),
      status: 'pending',
      statusMessage: null,
      setAt: Date.now(),
    },
  });
  poller.requestRun('guild-set');
  res.json({ guild: adminGuild() });
});

admin.delete('/guild', (req, res) => {
  const g = store.meta.guild;
  if (!g) return res.status(404).json({ error: 'No guild is set' });
  const removed = removeGuildMembers(g);
  store.setMeta({ guild: null });
  res.json({ ok: true, removed });
});

admin.patch('/guild/ranks', (req, res) => {
  const g = store.meta.guild;
  if (!g) return res.status(404).json({ error: 'No guild is set' });
  const rankNames = {};
  for (const [k, v] of Object.entries(req.body?.rankNames || {})) {
    const n = Number(k);
    const label = String(v ?? '').trim().slice(0, 30);
    if (Number.isInteger(n) && n >= 0 && n <= 20 && label) rankNames[n] = label;
  }
  g.rankNames = rankNames;
  store.save();
  res.json({ guild: adminGuild() });
});

// --- visitors ---

admin.get('/visits', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const range = String(req.query.range || '7d');
  const tzOffset = Math.max(-900, Math.min(900, Number(req.query.tz) || 0));
  const g = store.meta.guild;
  const roster = store.list().filter((p) => !p.hidden && (!g || inConfiguredGuild(p, g)));
  const names = new Map(store.list().map((p) => [p.slug, `${p.firstName} ${p.surname}`]));
  const vis = visits.summary({ range, hideMine: req.query.mine !== '1', tzOffset });
  res.json({
    ...vis,
    // Battle.net sign-ins over the same window, and how much of the guild roster is claimed.
    signins: accounts.summary({
      range: vis.range, from: vis.from, to: vis.to, now: vis.now, tzOffset,
      rosterSlugs: roster.map((p) => p.slug), nameOf: (s) => names.get(s) || s,
    }),
  });
});

admin.put('/visits/labels', (req, res) => {
  const ip = String(req.body?.ip ?? '').trim();
  if (!ip || ip.length > 45) return res.status(400).json({ error: 'Missing IP' });
  visits.setLabel(ip, req.body?.label);
  res.json({ ok: true });
});

admin.delete('/visits', (req, res) => {
  visits.clear();
  res.json({ ok: true });
});

// --- API probe: raw Blizzard responses for one character ---

let probeRunning = false;
admin.post('/probe', async (req, res) => {
  const region = parseRegion(req.body?.region);
  if (!region) return res.status(400).json({ error: 'Unknown region' });
  // Accept "first-surname" or "First Surname".
  const slug = String(req.body?.slug ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[\p{L}\p{M}'’]+-[\p{L}\p{M}'’]+$/u.test(slug)) return res.status(400).json({ error: 'Enter a character as "First Surname"' });
  if (!client.configured) return res.status(503).json({ error: 'Blizzard API credentials are not configured' });
  if (probeRunning) return res.status(429).json({ error: 'A probe is already running' });
  probeRunning = true;
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await probeCharacter(client, region, slug, req.body?.mode === 'talents' ? 'talents' : 'all'));
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    probeRunning = false;
  }
});

app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// --- pages --------------------------------------------------------------------

const pub = path.join(__dirname, 'public');

// Cache busting: pages are served with "?v=<content hash>" on every script and
// stylesheet link, so a deploy can never mix a new page with old cached JS/CSS
// (browser or Cloudflare). Versioned assets are cached for a year; pages are
// always revalidated.
const assetVersions = new Map();
for (const file of fs.readdirSync(pub)) {
  if (/\.(js|css|svg)$/.test(file)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(pub, file))).digest('hex').slice(0, 10);
    assetVersions.set(file, hash);
  }
}
function renderPage(file) {
  let html = fs.readFileSync(path.join(pub, file), 'utf8').replace(
    /(href|src)="\/([\w.-]+\.(?:js|css|svg))"/g,
    (m, attr, name) => (assetVersions.has(name) ? `${attr}="/${name}?v=${assetVersions.get(name)}"` : m),
  );
  // Layout tests freeze the clock with LAYOUT_NOW and load a stylesheet that stops
  // animations. Production does not set it, so the public pages are unchanged.
  if (process.env.LAYOUT_NOW) html = html.replace('</head>', '<link rel="stylesheet" href="/layout-screenshot.css">\n</head>');
  return html;
}
const pages = { index: renderPage('index.html'), admin: renderPage('admin.html') };
const sendPage = (name, status = 200) => (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.status(status).type('html').send(pages[name]);
};

app.get(['/', '/index.html'], (req, res, next) => {
  track(() => visits.pageView(req, auth.isAdmin(req), visitorAccount(req)));
  next();
}, sendPage('index'));
app.get(['/admin', '/admin.html'], sendPage('admin'));
const staticCacheControl = (req) => (req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
app.use(staticGzip(pub, staticCacheControl));
app.use(express.static(pub, {
  index: false,
  setHeaders(res) {
    res.set('Cache-Control', staticCacheControl(res.req));
  },
}));
app.use(sendPage('index', 404));

const server = app.listen(config.port, config.host, () => {
  console.log(`WoW Forever tracker listening on http://${config.host}:${config.port} (polling every ${config.pollIntervalMs / 1000}s)`);
  poller.start();
  refresher.start();
});

function shutdown() {
  poller.stop();
  refresher.stop();
  visits.save();
  characters.save();
  talentTrees.save();
  health.save();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
