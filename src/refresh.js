'use strict';

/**
 * Background refresh of per-character extras the roster pages need for everyone, not just
 * characters someone opened: talent splits (roles), in-game statistics (leaderboards) and
 * completed library-book and raid attunement quests (leaderboards, attunement), and equipped
 * item ids (item level; levels of item ids not seen before are then looked up in itemlevel.js).
 * Blizzard only updates these on logout, so each is fetched again only after the poller sees
 * a newer last login (or once a week). That's 1 call per kind per play session.
 */

const { BlizzardClient, RateLimitError } = require('./blizzard');
const { mapTalents, mapFun } = require('./character');
const { pickStats } = require('./leaderboards');
const { libraryQuests } = require('./library');
const { attunementQuests } = require('./attunement');
const { slimGear, gearSignals } = require('./itemlevel');
const { mergeSeen } = require('./gear');

const slimTrees = (trees) => (trees || []).map((t) => ({ name: t.name, points: t.points || 0 }));
/** Active trees plus every talent group (active and off-spec) from mapTalents(). */
function slimTalents(talents) {
  const sets = Array.isArray(talents?.sets)
    ? talents.sets.map((g) => ({ active: Boolean(g.active), trees: slimTrees(g.trees) }))
    : null;
  return { trees: slimTrees(talents?.trees || sets?.find((g) => g.active)?.trees), ...(sets ? { sets } : {}) };
}

const KINDS = {
  // p.talentInfo = { checkedAt, lastLogin, trees: [{ name, points }], sets: [{ active, trees }] }
  // `sets` (both talent specs) was added later: records fetched before that are fetched again once.
  talents: { field: 'talentInfo', minLevel: 30, path: '/specializations', fromRaw: (raw) => slimTalents(mapTalents(raw)), outdated: (t) => !Array.isArray(t.sets) },
  // p.funStats = { checkedAt, lastLogin, s: { statId: qty } }
  fun: { field: 'funStats', minLevel: 10, path: '/achievements/statistics', fromRaw: (raw) => ({ s: pickStats(mapFun(raw)) }) },
  // p.libraryInfo = { checkedAt, lastLogin, q: [library quest ids], a: [attunement quest ids] }
  // `a` was added later: records fetched before that are fetched again once.
  // p.gearInfo = { checkedAt, lastLogin, g: [{ s: slot, id, h, q, n }] }; p.gearSeen = [item ids ever seen worn] (Gear tab)
  // Gear stored before item quality was kept (no `q`) is fetched again once.
  gear: { field: 'gearInfo', minLevel: 10, path: '/equipment', fromRaw: (raw) => ({ g: slimGear(raw?.equipped_items), st: gearSignals(raw?.equipped_items) }), outdated: (t) => Array.isArray(t.g) && (t.g.some((i) => !('q' in i)) || !t.st) },
  library: { field: 'libraryInfo', minLevel: 10, path: '/quests/completed', fromRaw: (raw) => ({ q: libraryQuests(raw), a: attunementQuests(raw) }), outdated: (t) => Array.isArray(t.q) && !Array.isArray(t.a) },
};

class Refresher {
  constructor({ store, client, itemLevels = null, onGear = null, intervalMs = 2 * 60e3, batch = 40 }) {
    this.store = store;
    this.client = client;
    this.itemLevels = itemLevels;
    this.onGear = onGear;
    this.intervalMs = intervalMs;
    this.batch = batch;
    this.timer = null;
    this.running = false;
  }

  start() {
    const loop = () => {
      this.timer = setTimeout(async () => { await this.tick(); loop(); }, this.intervalMs);
      this.timer.unref?.();
    };
    this.timer = setTimeout(async () => { await this.tick(); loop(); }, 20e3);
    this.timer.unref?.();
  }

  stop() { clearTimeout(this.timer); }

  needs(p, kind, now) {
    const k = KINDS[kind];
    if (p.hidden || !p.data || (p.data.level ?? 0) < k.minLevel || !p.slug) return false;
    const t = p[k.field];
    if (!t) return true;
    if (now - t.checkedAt < 10 * 60e3) return false; // just tried (or failed); wait a bit
    if (k.outdated?.(t)) return true;
    return t.lastLogin !== (p.data.lastLogin ?? null) || now - t.checkedAt > 7 * 24 * 3600e3;
  }

  /** Stores fresh data of one kind. Returns true if it differs from what was there. */
  record(p, kind, payload, persist = true) {
    const { field } = KINDS[kind];
    const prev = p[field];
    const info = { checkedAt: Date.now(), lastLogin: p.data?.lastLogin ?? null, ...payload };
    const strip = (o) => JSON.stringify({ ...o, checkedAt: 0 });
    const changed = !prev || strip(prev) !== strip(info);
    const patch = { [field]: info };
    if (kind === 'gear') { const seen = mergeSeen(p.gearSeen, info.g); if (seen) patch.gearSeen = seen; }
    const updated = this.store.update(p.id, patch, { persist: persist && changed });
    if (kind === 'gear' && this.onGear && updated) {
      try { this.onGear(updated); } catch (err) { console.error(`[refresh] onGear ${p.slug}: ${err.message}`); }
    }
    return changed;
  }

  /** From a character panel fetch (already mapped by character.js). */
  recordDetails(p, details) {
    if (details.stale) return;
    let changed = false;
    if (details.talents && (p.data?.level ?? 0) >= KINDS.talents.minLevel) changed = this.record(p, 'talents', slimTalents(details.talents), false) || changed;
    // Panel copies cached before item levels existed have no `inv`; the background fetch covers those.
    if (Array.isArray(details.gear) && !details.missing?.includes('equipment') && details.gear.every((i) => 'inv' in i)) {
      const payload = { g: slimGear(details.gear) };
      if (details.gearSignals) payload.st = details.gearSignals;
      else if (p.gearInfo?.st) payload.st = p.gearInfo.st;
      changed = this.record(p, 'gear', payload, false) || changed;
    }
    if (Array.isArray(details.fun)) changed = this.record(p, 'fun', { s: pickStats(details.fun) }, false) || changed;
    if (changed) this.store.save();
  }

  async tick() {
    if (this.running || !this.client.configured) return;
    this.running = true;
    const now = Date.now();
    try {
      const todo = [];
      for (const p of this.store.list()) {
        for (const kind of Object.keys(KINDS)) if (this.needs(p, kind, now)) todo.push({ p, kind });
      }
      // Never-fetched first, then whoever played most recently.
      todo.sort((a, b) => (a.p[KINDS[a.kind].field] ? 1 : 0) - (b.p[KINDS[b.kind].field] ? 1 : 0)
        || (b.p.data?.lastLogin ?? 0) - (a.p.data?.lastLogin ?? 0));
      const jobs = todo.slice(0, this.batch);
      let next = 0;
      let stop = false;
      const worker = async () => {
        while (!stop && next < jobs.length) {
          const { p, kind } = jobs[next++];
          const k = KINDS[kind];
          try {
            const r = await this.client.request(p.region, `${BlizzardClient.slugPath(p.slug)}${k.path}`);
            if (r.status === 200) this.record(p, kind, k.fromRaw(r.data), false);
            else this.store.update(p.id, { [k.field]: { ...(p[k.field] || { lastLogin: null }), checkedAt: Date.now() } }, { persist: false });
          } catch (err) {
            if (err instanceof RateLimitError) stop = true;
            else console.error(`[refresh] ${p.slug} ${kind}: ${err.message}`);
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (jobs.length) this.store.save();
      // Item ids nobody has looked up yet (no-op once everything worn is cached).
      await this.itemLevels?.ensure(this.store.list().flatMap((p) => (p.gearInfo?.g || []).map((i) => i.id)));
    } finally {
      this.running = false;
    }
  }
}

module.exports = { Refresher, slimTrees };
