'use strict';

/**
 * Self-checks for GET /api/health.
 *
 * Nothing here makes extra Blizzard calls beyond one cached static-data lookup and one Wowhead
 * tooltip request a day. Every Blizzard response the poller, the background refresher and the
 * character panel already fetch is passed to observe(); each poll cycle then runs evaluate()
 * over data already in memory and caches the answer, so the endpoint is a plain memory read.
 *
 * Checks: failing Blizzard calls and rotated credentials, quota use, profile and equipment field
 * sets against the last known ones, response shapes the site depends on, the static data build,
 * talent tree changes, the Wowhead item level source, poll and guild sync age, roster and
 * profile coverage, leaderboard and attunement sanity, and sudden drops in the guild totals.
 * The Blizzard blue post / hotfix watch is not here; it needs judgment and stays with Grok Bot.
 *
 * The report holds counts, endpoint paths and field names only: no names, hostnames or secrets.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MIN = 60e3;
const HOUR = 3600e3;
const HOLD_MS = 48 * HOUR;       // field, build and talent changes stay listed this long, then become the baseline
const WARN_STREAK = 3;           // consecutive bad results before a check turns warn
const FAIL_STREAK = 10;          // ... and fail
const MISS_STREAK = 25;          // consecutive profile responses without a field before it counts as removed
const STALE_MS = 15 * MIN;
const EVAL_MAX_AGE_MS = 10 * MIN;
const SAVE_EVERY_MS = HOUR;       // otherwise only changes are written, so the totals baseline can be an hour old after a restart
const PROFILE_FRESH_MS = 5 * 24 * HOUR;
const QUOTA_WARN = 0.5;
const PROBE_ITEM = 19019;
const SPARSE_BOARDS = new Set(['need', 'greed', 'careful', 'fish', 'ganked']);
const STAT_IDS = [60, 107, 321, 346, 349, 353, 932, 64222, 1045, 1065];
const BOARD_COUNT = 21;

// Last known field sets (Nov 30, 2026). The saved state replaces them after the first run.
const SEED = {
  profile: ['_links', 'achievement_points', 'achievements', 'achievements_statistics', 'appearance', 'character_class',
    'collections', 'encounters', 'equipment', 'experience', 'faction', 'gender', 'guild', 'hunter_pets', 'id', 'is_remix',
    'last_login_timestamp', 'level', 'media', 'mythic_keystone_profile', 'name', 'name_search', 'professions',
    'pvp_summary', 'quests', 'race', 'reputations', 'ruleset', 'specializations', 'statistics', 'surname', 'titles'],
  equip: ['armor', 'binding', 'context', 'durability', 'inventory_type', 'item', 'item_class', 'item_subclass', 'media',
    'name', 'quality', 'quantity', 'requirements', 'sell_price', 'set', 'slot', 'stats'],
  build: 'static-1.60.1_70399-forever-us',
  padding: ['Improved Starfire'],
};

const arr = (x) => (Array.isArray(x) ? x : []);
const get = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
const present = (v) => v !== undefined && v !== null && v !== '';

/** '/profile/wow/character/anna-smith/equipment' -> '/profile/wow/character/:slug/equipment' (no names in the report). */
function category(pathname) {
  return String(pathname)
    .replace(/^\/profile\/wow\/character\/[^/]+/, '/profile/wow/character/:slug')
    .replace(/^\/data\/wow\/guild\/[^/]+/, '/data/wow/guild/:guild')
    .replace(/\/\d+/g, '/:id');
}

const CHAR_RE = /^\/profile\/wow\/character\/([^/]+)(\/.*)?$/;

class Health {
  /**
   * levelOf(slug) -> character level or null; snapshot() -> what evaluate() needs from the site
   * (see healthSnapshot in server.js); clientInfo() -> { configured, quota }.
   */
  constructor({ dataDir, levelOf, snapshot, clientInfo, probe = null }) {
    this.file = path.join(dataDir, 'health.json');
    this.levelOf = levelOf;
    this.snapshot = snapshot;
    this.clientInfo = clientInfo;
    this.probe = probe;
    this.startedAt = Date.now();
    this.calls = {};     // category -> { streak, last }
    this.shapes = {};    // check name -> { streak, source, value }
    this.miss = {};      // profile field -> consecutive responses without it
    this.wh = { failStreak: 0, probeFails: 0, probeAt: 0, last: null };
    this.prev = null;    // { totals, have } from the last evaluation
    this.result = null;
    this.resultAt = 0;
    this.savedAt = 0;
    this.urgent = false;
    this.cycled = false;
    this.state = { baseline: { profile: SEED.profile, equip: SEED.equip, build: SEED.build, padding: SEED.padding, trees: {} }, events: [], day: null, sparse: [], totals: null };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw?.baseline) this.state = { ...this.state, ...raw, baseline: { ...this.state.baseline, ...raw.baseline } };
      if (raw?.totals) this.prev = raw.totals;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[health] Could not read ${this.file}: ${err.message}`);
    }
  }

  save() {
    const now = Date.now();
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...this.state, totals: this.prev }));
      fs.renameSync(tmp, this.file);
      this.savedAt = now;
      this.urgent = false;
    } catch (err) {
      console.error(`[health] Could not write ${this.file}: ${err.message}`);
    }
  }

  // --- recording (called as responses arrive) -------------------------------------

  event(name, source, value) {
    const now = Date.now();
    this.state.events = this.state.events.filter((e) => now - e.at < HOLD_MS && !(e.name === name && e.value === String(value)));
    this.state.events.push({ name, source, value: String(value).slice(0, 120), at: now });
    this.state.events = this.state.events.slice(-20);
    this.urgent = true;
  }

  /** Every Blizzard API response. `data` is the parsed body for a 200, else null. */
  observe(pathname, status, data) {
    try {
      const cat = category(pathname);
      const c = this.calls[cat] || (this.calls[cat] = { streak: 0, last: null });
      c.last = status;
      c.streak = this.isBad(pathname, status) ? c.streak + 1 : 0;
      if (c.streak === 0 && this.calls['/oauth/token']) this.calls['/oauth/token'].streak = 0; // a working call means the token works
      if (status === 200 && data) this.shape(cat, pathname, data);
    } catch (err) {
      console.error(`[health] observe: ${err.message}`);
    }
  }

  /** A request that threw: network error, timeout, rate limit, rejected token or failed OAuth. */
  observeError(pathname, err) {
      const msg = err?.message || '';
    const oauth = /OAuth/.test(msg);
    const code = /HTTP (\d+)/.exec(msg)?.[1];
    const status = code ? Number(code) : /rate limit/i.test(msg) ? 429 : 0;
    const cat = oauth ? '/oauth/token' : category(pathname);
    const c = this.calls[cat] || (this.calls[cat] = { streak: 0, last: null });
    c.last = status;
    c.streak += 1;
    }

  isBad(pathname, status) {
    if (status === 200 || status === 304) return false;
    if (status !== 404) return true;
    const m = CHAR_RE.exec(pathname);
    if (!m) return true;                       // guild, roster and static data should always exist
    if (!m[2]) return false;                   // a missing profile is normal (under level 10, or not logged out yet)
    return (this.levelOf(m[1]) ?? 0) >= 60;    // a level 60 has every section
  }

  setShape(name, source, problem) {
    const s = this.shapes[name] || (this.shapes[name] = { streak: 0, source, value: null });
    s.source = source;
    if (problem) { s.streak += 1; s.value = problem; } else { s.streak = 0; }
  }

  /** Response shape checks and field set tracking for the endpoints the site depends on. */
  shape(cat, pathname, data) {
    const m = CHAR_RE.exec(pathname);
    const level = m ? this.levelOf(m[1]) ?? 0 : 0;
    const sub = m?.[2] || '';

    if (m && !sub) {
      const missing = ['level', 'character_class.name', 'last_login_timestamp', 'faction.type', 'guild.name'].filter((k) => !present(get(data, k)));
      this.setShape('profile-fields', cat, missing.length ? `missing ${missing.join(', ')}` : null);
      // Profiles only change on logout: ones from before the Nov 24 client update still carry the old
      // item level fields, so only recently saved profiles count for the field set.
      if (Date.now() - (Number(data.last_login_timestamp) || 0) < PROFILE_FRESH_MS) this.trackKeys('profile', Object.keys(data), cat, true);
    } else if (sub === '/equipment') {
      const items = arr(data.equipped_items);
      // Keys every worn item has (weapon, spells, enchantments... only exist on some items); new ones only.
      if (items.length >= 8) this.trackKeys('equip', Object.keys(items[0]).filter((k) => items.every((i) => k in i)), cat, false);
      if (level >= 60) {
        const bad = items.filter((i) => !present(get(i, 'item.id')) || !present(get(i, 'slot.type')) || !present(get(i, 'quality.type')) || !present(i.name)).length;
        this.setShape('equipment-shape', cat, items.length < 15 ? `${items.length} items` : bad ? `${bad} items missing id/slot/quality/name` : null);
      }
    } else if (sub === '/specializations' && level >= 30) {
      const groups = arr(data.specialization_groups);
      const active = groups.filter((g) => g.is_active === true).length;
      const talents = groups.flatMap((g) => arr(g.specializations).flatMap((s) => arr(s.talents)));
      const bad = talents.filter((t) => !present(get(t, 'talent.id')) || !present(get(t, 'talent.name')) || !present(t.talent_rank)).length;
      this.setShape('specializations-shape', cat, active !== 1 ? `${active} active groups` : bad ? `${bad} talents missing id/name/rank` : null);
    } else if (sub === '/achievements/statistics' && level >= 60) {
      const ids = new Set();
      const walk = (c) => { for (const s of arr(c.statistics)) ids.add(Number(s.id)); arr(c.sub_categories).forEach(walk); };
      arr(data.categories).forEach(walk);
      const missing = STAT_IDS.filter((id) => !ids.has(id));
      this.setShape('statistics-ids', cat, missing.length ? `missing ids ${missing.join(', ')}` : null);
    } else if (sub === '/quests/completed' && level >= 60) {
      const n = arr(data.quests).length;
      this.setShape('quests-shape', cat, n < 100 ? `${n} quests` : null);
    } else if (sub === '/professions' && level >= 60) {
      this.setShape('professions-shape', cat, arr(data.primaries).length ? null : 'no primaries');
    } else if (sub === '/reputations' && level >= 60) {
      this.setShape('reputations-shape', cat, arr(data.reputations).length ? null : 'no reputations');
    } else if (cat === '/data/wow/talent-tree/index') {
      this.checkBuild(data);
    } else if (/^\/data\/wow\/talent-tree\/:id\/playable-specialization\/:id$/.test(cat)) {
      this.checkTree(cat, pathname, data);
    }
  }

  trackKeys(group, keys, source, removals) {
    const base = new Set(this.state.baseline[group]);
    const seen = new Set(keys);
    const miss = this.miss[group] || (this.miss[group] = {});
    let changed = false;
    for (const k of seen) {
      miss[k] = 0;
      if (!base.has(k)) { base.add(k); changed = true; this.event(`${group}-field-added`, source, k); }
    }
    if (removals) {
      for (const k of [...base]) {
        if (seen.has(k)) continue;
        miss[k] = (miss[k] || 0) + 1;
        if (miss[k] >= MISS_STREAK) { base.delete(k); changed = true; this.event(`${group}-field-removed`, source, k); }
      }
    }
    if (changed) { this.state.baseline[group] = [...base].sort(); this.urgent = true; }
  }

  checkBuild(data) {
    const href = [...arr(data.spec_talent_trees), ...arr(data.class_talent_trees)].map((t) => t?.key?.href).find((h) => typeof h === 'string');
    const build = /namespace=(static-[\w.\-]+)/.exec(href || '')?.[1];
    if (!build || build === this.state.baseline.build) return;
    this.event('static-build-changed', '/data/wow/talent-tree/index', `${this.state.baseline.build} -> ${build}`);
    this.state.baseline.build = build;
    this.urgent = true;
  }

  /** Talent hotfixes: a changed tree (node ids, names, rank counts) and ranks left behind as copies of the one before. */
  checkTree(cat, pathname, data) {
    const nodes = arr(data.spec_talent_nodes);
    const sig = nodes.map((n) => `${n.id}:${get(n, 'ranks.0.tooltip.talent.name') || ''}:${arr(n.ranks).length}`).sort().join('|');
    const hash = crypto.createHash('sha1').update(sig).digest('hex').slice(0, 12);
    const spec = /playable-specialization\/(\d+)/.exec(pathname)?.[1];
    const trees = this.state.baseline.trees;
    if (spec && trees[spec] && trees[spec] !== hash) this.event('talent-tree-changed', cat, `spec ${spec} (${data.name?.en_US || data.name || '?'})`);
    if (spec && trees[spec] !== hash) { trees[spec] = hash; this.urgent = true; }
    const pad = new Set(this.state.baseline.padding);
    for (const n of nodes) {
      const texts = arr(n.ranks).map((r) => get(r, 'tooltip.spell_tooltip.description'));
      const last = texts.length - 1;
      const name = get(n, 'ranks.0.tooltip.talent.name');
      if (name && last > 0 && texts[last] && texts[last] === texts[last - 1] && !pad.has(name)) {
        pad.add(name);
        this.state.baseline.padding = [...pad].sort();
        this.urgent = true;
        this.event('talent-rank-padding', cat, name);
      }
    }
  }

  /** Result of one Wowhead tooltip lookup: 'ok' | 'nomatch' (200 without an item level) | 'http' | 'error'. */
  wowhead(kind) {
    this.wh.last = kind;
    if (kind === 'http' || kind === 'error') this.wh.failStreak += 1;
    else this.wh.failStreak = 0;
  }

  // --- evaluation ------------------------------------------------------------------

  /** Called after every poll cycle. */
  afterPoll() {
    try {
      this.cycled = true;
      this.evaluate();
      const now = Date.now();
      // Once a day (every poll while it fails) one known item checks the Wowhead source.
      if (this.probe && !this.probing && (now - this.wh.probeAt > 24 * HOUR || this.wh.probeFails > 0)) {
        this.probing = true;
        Promise.resolve(this.probe(PROBE_ITEM)).then((lvl) => {
          this.wh.probeAt = Date.now();
          this.wh.probeFails = typeof lvl === 'number' ? 0 : this.wh.probeFails + 1;
        }).catch(() => { this.wh.probeFails += 1; }).finally(() => { this.probing = false; this.evaluate(); });
      }
    } catch (err) {
      console.error(`[health] ${err.message}`);
    }
  }

  /** The cached report; recomputed here only if the poll loop has stopped refreshing it. */
  report() {
    if (!this.result || Date.now() - this.resultAt > EVAL_MAX_AGE_MS) this.evaluate();
    return this.json;
  }

  evaluate() {
    const now = Date.now();
    const out = [];
    const add = (name, level, source, value) => out.push({ name, level, source, value: String(value).slice(0, 120) });
    const snap = this.snapshot();
    const info = this.clientInfo();

    // Blizzard calls
    if (!info.configured) add('blizzard-credentials', 'fail', '/oauth/token', 'client id or secret not set');
    for (const [cat, c] of Object.entries(this.calls)) {
      const auth = cat === '/oauth/token' && (c.last === 400 || c.last === 401);
      if (c.streak >= WARN_STREAK || (auth && c.streak >= 1)) {
        add(auth ? 'blizzard-auth' : 'blizzard-call-failing', auth || c.streak >= FAIL_STREAK ? 'fail' : 'warn', cat, `${c.last ? `HTTP ${c.last}` : 'no response'} x${c.streak}`);
      }
    }
    const q = info.quota && Date.now() - info.quota.at < 2 * HOUR ? info.quota : null;
    if (q?.allotted && q.current / q.allotted > QUOTA_WARN) add('blizzard-quota', 'fail', 'x-plan-quota-current', `${q.current}/${q.allotted}`);
    for (const [name, s] of Object.entries(this.shapes)) {
      if (s.streak >= WARN_STREAK) add(name, s.streak >= FAIL_STREAK ? 'fail' : 'warn', s.source, s.value);
    }

    // Wowhead item level source
    if (this.wh.probeFails >= WARN_STREAK) add('wowhead-ilvl', 'fail', 'nether.wowhead.com/forever/tooltip/item', `probe item ${PROBE_ITEM}: ${this.wh.last || 'no result'} x${this.wh.probeFails}`);
    else if (this.wh.failStreak >= FAIL_STREAK) add('wowhead-ilvl', 'fail', 'nether.wowhead.com/forever/tooltip/item', `${this.wh.last} x${this.wh.failStreak}`);

    // Poll loop and roster
    const lp = snap.lastPoll;
    const up = now - this.startedAt;
    if (!this.cycled && up < 5 * MIN) { /* just started: the first poll cycle is about to refresh these */ }
    else if (!lp) { if (up > STALE_MS) add('poll-stale', 'fail', '/api/players lastPoll', 'no poll yet'); }
    else {
      if (now - lp.finishedAt > STALE_MS) add('poll-stale', 'fail', '/api/players lastPoll.finishedAt', `${Math.round((now - lp.finishedAt) / MIN)} min ago`);
      if (lp.error) add('poll-error', 'fail', '/api/players lastPoll.error', lp.error.replace(/\)\s.*$/, ')').slice(0, 80));
      else if (lp.errors > 0) add('poll-errors', 'warn', '/api/players lastPoll.errors', lp.errors);
    }
    const g = snap.guild;
    if (g) {
      if (g.status && g.status !== 'ok') add('guild-sync', 'fail', '/api/players guild', `status ${g.status}`);
      else if (g.lastSyncAt && now - g.lastSyncAt > STALE_MS) add('guild-sync', 'fail', '/api/players guild.lastSyncAt', `${Math.round((now - g.lastSyncAt) / MIN)} min ago`);
      const members = g.memberCount;
      if (members != null) {
        const day = this.state.day;
        if (!day) { this.state.day = { at: now, members }; }
        else if (Math.abs(members - day.members) > 5) { this.event('member-count-jump', '/api/players guild.memberCount', `${day.members} -> ${members}`); this.state.day = { at: now, members }; }
        else if (now - day.at > 24 * HOUR) this.state.day = { at: now, members };
        if (snap.guildPlayers != null && snap.guildPlayers !== members) add('player-count', 'warn', '/api/players players[]', `${snap.guildPlayers} players, ${members} members`);
      }
    }

    // Profiles
    const p10 = snap.players.filter((p) => (p.data?.level ?? 0) >= 10);
    const notOk = p10.filter((p) => p.status !== 'ok').length;
    if (notOk) add('profile-status', 'warn', '/api/players players[].status', `${notOk} of ${p10.length} not ok`);
    const withProfile = snap.players.filter((p) => p.hasProfile);
    const noFields = withProfile.filter((p) => !present(p.data?.level) || !present(p.data?.className) || !present(p.data?.lastLogin)).length;
    if (noFields) add('profile-fields-missing', 'warn', '/api/players players[].data', `${noFields} of ${withProfile.length} lack level, class or last login`);
    const p10p = p10.filter((p) => p.hasProfile);
    const withIlvl = p10p.filter((p) => typeof p.data?.itemLevel === 'number').length;
    if (p10p.length && withIlvl / p10p.length < 0.9) add('item-level-coverage', 'fail', '/api/players players[].data.itemLevel', `${withIlvl} of ${p10p.length}`);
    const p30 = snap.players.filter((p) => (p.data?.level ?? 0) >= 30 && p.specPoints >= 5);
    const noRole = p30.filter((p) => !p.role?.label).length;
    if (p30.length && noRole / p30.length > 0.25) add('role-missing', 'warn', '/api/players players[].role', `${noRole} of ${p30.length} without a role`);
    const badAtt = snap.players.filter((p) => p.attunements && !p.attunements.every((a) => a && 'key' in a && 'done' in a && 'of' in a && 'attuned' in a)).length;
    if (badAtt) add('attunement-shape', 'warn', '/api/players players[].attunements', `${badAtt} players`);
    if (snap.hasHistory && snap.activityItems === 0) add('activity-empty', 'warn', '/api/activity items', 'no items although level history exists');

    // Stats
    const s = snap.stats;
    if (s) {
      const cov = s.leaderboards.coverage;
      if (cov.have !== cov.of) add('leaderboard-coverage', 'warn', '/api/stats leaderboards.coverage', `${cov.have} of ${cov.of}`);
      const boards = s.leaderboards.boards;
      if (boards.length !== BOARD_COUNT) add('leaderboard-count', 'warn', '/api/stats leaderboards.boards', `${boards.length} boards, expected ${BOARD_COUNT}`);
      const thin = boards.filter((b) => !SPARSE_BOARDS.has(b.key) && b.count < 10).map((b) => b.key);
      if (thin.length) add('leaderboard-thin', 'warn', '/api/stats leaderboards.boards[].count', `${thin.join(', ')} under 10`);
      const keys = boards.map((b) => b.key);
      const sparseNow = keys.filter((k) => SPARSE_BOARDS.has(k)).sort();
      for (const k of this.state.sparse || []) if (!sparseNow.includes(k)) this.event('leaderboard-emptied', '/api/stats leaderboards.boards', `${k} fell to 0`);
      if (JSON.stringify(sparseNow) !== JSON.stringify(this.state.sparse)) { this.state.sparse = sparseNow; this.urgent = true; }
      const totals = Object.fromEntries(s.leaderboards.totals.map((t) => [t.label, t.value]));
      if (this.prev?.totals && cov.have >= (this.prev.have || 0)) {
        for (const [label, v] of Object.entries(this.prev.totals)) {
          if (totals[label] != null && totals[label] < v * 0.97) this.event('totals-dropped', '/api/stats leaderboards.totals', `${label}: ${v} -> ${totals[label]}`);
        }
      }
      this.prev = { totals, have: cov.have };
      const a0 = s.attunements[0];
      if (a0) {
        if (a0.coverage.have !== a0.coverage.of) add('attunement-coverage', 'warn', '/api/stats attunements[0].coverage', `${a0.coverage.have} of ${a0.coverage.of}`);
        if (a0.steps !== 15) add('attunement-steps', 'warn', '/api/stats attunements[0].steps', a0.steps);
        if (a0.sixties !== snap.hordeSixties) add('attunement-sixties', 'warn', '/api/stats attunements[0].sixties', `${a0.sixties}, roster has ${snap.hordeSixties}`);
      }
      const empty = [];
      if (!arr(s.pace).length) empty.push('pace');
      if (!arr(s.distribution).some((d) => d.count > 0)) empty.push('distribution');
      if (!(s.heatmap?.total > 0)) empty.push('heatmap');
      if (empty.length) add('stats-empty', 'warn', '/api/stats', `${empty.join(', ')} empty`);
    }

    // Held changes (field sets, build, talents, drops)
    this.state.events = this.state.events.filter((e) => now - e.at < HOLD_MS);
    for (const e of this.state.events) add(e.name, 'warn', e.source, e.value);

    const status = out.some((c) => c.level === 'fail') ? 'fail' : out.length ? 'warn' : 'ok';
    this.result = { status, lastCheckedAt: new Date(now).toISOString(), failing: out };
    this.resultAt = now;
    this.json = JSON.stringify(this.result);
    if (this.urgent || now - this.savedAt > SAVE_EVERY_MS) this.save();
    return this.result;
  }
}

module.exports = { Health, category };
