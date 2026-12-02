'use strict';

/**
 * Equipped item level, computed from live gear.
 *
 * Since client build 1.60.1 (Nov 24, 2026) Blizzard's Forever API no longer returns
 * average_item_level / equipped_item_level or per-item levels. /equipment still lists
 * every equipped item id (live, updated on logout), so the level of each item id is
 * looked up once and cached for good in item-levels.json; an item id's level never changes.
 *
 * Source: Wowhead's Forever tooltip JSON (the endpoint behind their hover tooltips).
 * It's free and keyless but unofficial and undocumented, so it may change without notice;
 * unknown items just leave the item level blank. Blizzard's static-forever item data only
 * knows about a quarter of the items players wear, and Classic data has different values,
 * so neither is used.
 *
 * Formula, checked against Blizzard's own equipped_item_level on every character that
 * still had it: sum the item levels of all equipped slots except shirt, tabard and the
 * ranged/relic slot, counting a two-hander twice when there's no off hand, divided by 16.
 */

const fs = require('node:fs');
const path = require('node:path');

const SKIP_SLOTS = new Set(['SHIRT', 'TABARD', 'RANGED']);
const MISS_RETRY = 6 * 3600e3;   // retry an item whose lookup failed after this long
const PARALLEL = 2;
const GAP_MS = 250;              // pause between lookups per worker
const MAX_PER_RUN = 200;
const USER_AGENT = 'wow-forever-tracker (guild roster site; +https://github.com/christofferbraun/wow-forever-tracker)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/** Compact stat totals from a raw /equipment list, used by the role guess. */
const SIGNAL_STATS = {
  SPELL_HEALING_DONE: 'heal', MANA_REGENERATION: 'mp5', SPIRIT: 'spi', INTELLECT: 'int',
  SPELL_POWER: 'sp', SPELL_DAMAGE_DONE: 'sd', BONUS_STAT_SHADOW_DAMAGE_DONE: 'sd',
  BONUS_STAT_FIRE_DAMAGE_DONE: 'sd', BONUS_STAT_FROST_DAMAGE_DONE: 'sd',
  BONUS_STAT_ARCANE_DAMAGE_DONE: 'sd', BONUS_STAT_NATURE_DAMAGE_DONE: 'sd',
  DEFENSE_SKILL_RATING: 'def', DODGE_RATING: 'def', PARRY_RATING: 'def',
  BLOCK_RATING: 'def', BLOCK_VALUE: 'def', STAMINA: 'sta', EXTRA_ARMOR: 'arm',
  ATTACK_POWER: 'melee', RANGED_ATTACK_POWER: 'melee', STRENGTH: 'melee', AGILITY: 'melee',
  HIT_RATING: 'melee', CRIT_RATING: 'melee', EXPERTISE_RATING: 'melee',
};
function gearSignals(items) {
  const st = { heal: 0, mp5: 0, spi: 0, int: 0, sp: 0, sd: 0, def: 0, sta: 0, arm: 0, melee: 0, shield: 0, mh: null, oh: null };
  for (const e of Array.isArray(items) ? items : []) {
    const inv = e.inventory_type?.type || e.inv || null;
    const slot = e.slot?.type || e.slot;
    if (inv === 'SHIELD') st.shield = 1;
    if (slot === 'MAIN_HAND') st.mh = inv;
    if (slot === 'OFF_HAND') st.oh = inv;
    for (const s of e.stats || []) {
      const key = SIGNAL_STATS[s.type?.type];
      const val = Number(s.value) || 0;
      if (key && val) st[key] += val;
    }
  }
  return st;
}

/** Slim gear list kept per player: [{ s: slot, id, h: 1 if two-hander, q: quality ("epic", "rare"…), n: name }]. */
function slimGear(items) {
  return (Array.isArray(items) ? items : [])
    .map((e) => ({
      s: e.slot?.type ?? e.slot ?? null,
      id: Number(e.item?.id ?? e.id) || null,
      h: (e.inventory_type?.type ?? e.inv) === 'TWOHWEAPON' ? 1 : 0,
      q: String(e.quality?.type ?? e.quality ?? '').toLowerCase() || null,
      n: typeof e.name === 'string' && e.name ? e.name : null,
    }))
    .filter((i) => i.s && i.id);
}

/**
 * Epic and rare items worn (shirt and tabard aside), the tiebreak for equal item levels.
 * Null when unknown, e.g. gear stored before quality was kept.
 */
function gearQuality(gear) {
  if (!Array.isArray(gear) || gear.some((i) => !('q' in i))) return null;
  const worn = gear.filter((i) => i.s !== 'SHIRT' && i.s !== 'TABARD');
  return { epic: worn.filter((i) => i.q === 'epic').length, rare: worn.filter((i) => i.q === 'rare').length };
}

/** Unrounded equipped item level, or null if any counted item's level is unknown. */
function equippedItemLevel(gear, levelOf) {
  if (!Array.isArray(gear)) return null;
  const counted = gear.filter((i) => !SKIP_SLOTS.has(i.s));
  let sum = 0;
  for (const i of counted) {
    const lv = levelOf(i.id);
    if (lv == null) return null;
    sum += lv;
  }
  const mh = counted.find((i) => i.s === 'MAIN_HAND');
  if (mh?.h && !counted.some((i) => i.s === 'OFF_HAND')) sum += levelOf(mh.id);
  return sum / 16;
}

class ItemLevels {
  constructor({ dataDir, url = 'https://nether.wowhead.com/forever/tooltip/item/{id}?locale=0' }) {
    this.file = path.join(dataDir, 'item-levels.json');
    this.url = url;
    this.levels = {};              // itemId -> level, or { miss: timestamp }
    this.running = null;
    this.saveTimer = null;
    this.onLookup = null;          // optional callback(kind) for health checks: 'ok' | 'nomatch' | 'http' | 'error'
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') this.levels = raw;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[itemlevel] Could not read ${this.file}: ${err.message}`);
    }
  }

  get(id) {
    const v = this.levels[id];
    return typeof v === 'number' ? v : null;
  }

  due(id, now = Date.now()) {
    const v = this.levels[id];
    return Boolean(id) && (v === undefined || (typeof v === 'object' && now - v.miss > MISS_RETRY));
  }

  /** Looks up item ids we don't know yet (throttled); one run at a time. */
  async ensure(ids) {
    while (this.running) await this.running;
    const todo = [...new Set(ids)].filter((id) => this.due(id)).slice(0, MAX_PER_RUN);
    if (!todo.length) return;
    this.running = this.lookupAll(todo).finally(() => { this.running = null; });
    await this.running;
  }

  async lookupAll(todo) {
    let next = 0;
    let failures = 0;              // in a row; stop early if the source seems down
    const worker = async () => {
      while (next < todo.length && failures < 5) {
        const id = todo[next++];
        const lv = await this.lookup(id);
        failures = lv == null ? failures + 1 : 0;
        this.levels[id] = lv ?? { miss: Date.now() };
        await sleep(GAP_MS);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
    if (failures >= 5) console.error('[itemlevel] Item level lookups keep failing; pausing until the next run');
    this.scheduleSave();
  }

  async lookup(id) {
    try {
      const res = await fetch(this.url.replace('{id}', encodeURIComponent(id)), {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) { await res.arrayBuffer().catch(() => null); this.onLookup?.('http'); return null; }
      const json = await res.json();
      const m = /<!--ilvl-->\s*(\d+)/.exec(json?.tooltip || '');
      this.onLookup?.(m ? 'ok' : 'nomatch');
      return m ? Number(m[1]) : null;
    } catch (err) {
      console.error(`[itemlevel] item ${id}: ${err.message}`);
      this.onLookup?.('error');
      return null;
    }
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 2000);
    this.saveTimer.unref?.();
  }

  save() {
    clearTimeout(this.saveTimer);
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.levels));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[itemlevel] Could not write ${this.file}: ${err.message}`);
    }
  }

  /** Equipped item level for a slim gear list from the cache (no lookups). */
  equipped(gear) {
    return equippedItemLevel(gear, (id) => this.get(id));
  }

  /** Fills missing per-item levels on character panel gear, looking up unknown ids first. */
  async fill(gear) {
    await this.ensure(gear.filter((i) => i.ilvl == null).map((i) => i.id));
    for (const item of gear) {
      if (item.ilvl != null) continue;
      item.ilvl = this.get(item.id);
      if (item.ilvl != null) item.ilvlText = `Item Level ${item.ilvl}`;
    }
  }
}

module.exports = { ItemLevels, slimGear, gearSignals, gearQuality, equippedItemLevel, SKIP_SLOTS };
