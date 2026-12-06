'use strict';

/**
 * Persistent server-side store for the Planning tab (data/planning.json).
 *
 * Keeps three sources of truth per character (keyed by slug):
 *  1. Automatic: every item ID ever seen equipped on the character (`seenIds`) and every
 *     target BiS slot the server has ever seen them wear (`autoSlots`), updated automatically
 *     whenever Refresher records equipment or /api/planning is queried.
 *  2. Manual check-offs: explicit slot check-offs/unchecks saved by any authenticated guild
 *     member (or admin) via Save Changes (`manual`).
 *  3. Target swaps: per-character item (`overrides`) and enchant (`enchantOverrides`) swaps
 *     saved exclusively by the character's Battle.net owner so the whole guild sees what
 *     items that character is targeting across Planning, Gear, and Roster Pre-BiS.
 */

const fs = require('node:fs');
const path = require('node:path');
const gear = require('./gear');

const VALID_SLOTS = new Set([
  'head', 'neck', 'shoulders', 'back', 'chest', 'wrists', 'hands', 'waist',
  'legs', 'feet', 'ring1', 'ring2', 'trinket1', 'trinket2', 'mainHand', 'offHand', 'ranged',
]);

let catalogCache = null;
function loadPlannerCatalog() {
  if (catalogCache) return catalogCache;
  const file = process.env.PLANNER_DATA_FILE
    ? path.resolve(process.env.PLANNER_DATA_FILE)
    : path.join(__dirname, '..', 'public', 'planner-data.json');
  const items = new Map();
  const enchants = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, it] of Object.entries(raw?.items || {})) {
      if (it && typeof it === 'object') {
        const wid = Number(it.wowId);
        items.set(id, { wowId: Number.isInteger(wid) && wid > 0 ? wid : null });
      }
    }
    for (const eid of Object.keys(raw?.enchants || {})) enchants.add(eid);
  } catch (err) {
    console.error(`[planning] Could not read planner catalog ${file}: ${err.message}`);
  }
  catalogCache = { items, enchants };
  return catalogCache;
}

function cleanStringMap(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (VALID_SLOTS.has(k) && typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

class PlanningStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'planning.json');
    this.state = { version: 1, characters: {} };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const chars = raw?.characters && typeof raw.characters === 'object' ? raw.characters : {};
      const cleaned = {};
      for (const [slug, entry] of Object.entries(chars)) {
        if (!entry || typeof entry !== 'object') continue;
        cleaned[String(slug).toLowerCase()] = {
          seenIds: Array.isArray(entry.seenIds) ? [...new Set(entry.seenIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [],
          autoSlots: entry.autoSlots && typeof entry.autoSlots === 'object' ? { ...entry.autoSlots } : {},
          manual: entry.manual && typeof entry.manual === 'object' ? { ...entry.manual } : {},
          overrides: cleanStringMap(entry.overrides),
          enchantOverrides: cleanStringMap(entry.enchantOverrides),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : null,
          updatedBy: typeof entry.updatedBy === 'string' ? entry.updatedBy : null,
        };
      }
      this.state = { version: 1, characters: cleaned };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`[planning] Could not read ${this.file} (${err.message}); starting fresh`);
      }
    }
  }

  save() {
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[planning] Could not save ${this.file}: ${err.message}`);
    }
  }

  ensureEntry(slug) {
    const key = String(slug || '').toLowerCase();
    if (!key) return null;
    if (!this.state.characters[key]) {
      this.state.characters[key] = {
        seenIds: [], autoSlots: {}, manual: {}, overrides: {}, enchantOverrides: {},
        updatedAt: null, updatedBy: null,
      };
    }
    return this.state.characters[key];
  }

  /** Map `{ [slotId]: wowId | 'n:itemId' }` for a character's saved target swaps, or null if none. */
  targetWowIds(slug) {
    const key = String(slug || '').toLowerCase();
    const overrides = this.state.characters[key]?.overrides;
    if (!overrides) return null;
    const keys = Object.keys(overrides);
    if (!keys.length) return null;
    const { items } = loadPlannerCatalog();
    const out = {};
    let n = 0;
    for (const slotId of keys) {
      const itemId = overrides[slotId];
      const meta = items.get(itemId);
      if (!meta) continue;
      out[slotId] = meta.wowId ?? `n:${itemId}`;
      n++;
    }
    return n ? out : null;
  }

  /**
   * Records every equipped & previously seen item ID for `p` permanently, and marks any
   * matched BiS slots as automatically collected. Returns true if anything new was saved.
   */
  syncFromPlayer(p, data, { persist = true } = {}) {
    if (!p?.slug) return false;
    const entry = this.ensureEntry(p.slug);
    let changed = false;

    const seenSet = new Set(entry.seenIds);
    const addId = (rawId) => {
      const id = Number(rawId);
      if (Number.isInteger(id) && id > 0 && !seenSet.has(id)) {
        seenSet.add(id);
        entry.seenIds.push(id);
        changed = true;
      }
    };

    for (const item of Array.isArray(p.gearInfo?.g) ? p.gearInfo.g : []) {
      if (item && item.s !== 'SHIRT' && item.s !== 'TABARD') addId(item.id);
    }
    for (const id of Array.isArray(p.gearSeen) ? p.gearSeen : []) {
      addId(id);
    }

    // Run BiS analysis with the full permanent seenIds history and any player-saved target
    // overrides so equipped or ever-seen target pieces are accurately reflected in autoSlots.
    const analysis = gear.analyze({ ...p, data, gearSeen: entry.seenIds }, undefined, this.targetWowIds(p.slug));
    if (analysis && Array.isArray(analysis.slots)) {
      for (const s of analysis.slots) {
        if (!VALID_SLOTS.has(s.s)) continue;
        const owned = Boolean(s.rank === 1 || s.has);
        if (owned && !entry.autoSlots[s.s]) {
          entry.autoSlots[s.s] = true;
          changed = true;
        } else if (!owned && entry.autoSlots[s.s]) {
          delete entry.autoSlots[s.s];
          changed = true;
        }
      }
    }

    if (changed && persist) this.save();
    return changed;
  }

  /**
   * Applies batch manual check-offs `{ [slug]: { [slotId]: boolean } }` from Save Changes.
   * Returns `{ count }` or `{ error, status }`.
   */
  applyChanges(changes, validSlugs, actor) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      return { error: 'Expected a "changes" object keyed by character slug.', status: 400 };
    }
    const now = Date.now();
    let count = 0;

    for (const [rawSlug, slots] of Object.entries(changes)) {
      const slug = String(rawSlug || '').toLowerCase();
      if (!validSlugs.has(slug)) continue;
      if (!slots || typeof slots !== 'object' || Array.isArray(slots)) continue;

      const entry = this.ensureEntry(slug);
      let charChanged = false;

      for (const [slotId, val] of Object.entries(slots)) {
        if (!VALID_SLOTS.has(slotId)) continue;
        if (typeof val !== 'boolean') continue;
        if (count >= 500) break;

        if (val && entry.autoSlots[slotId]) {
          // Matches auto-collected truth; clear any prior manual uncheck override
          if (slotId in entry.manual) {
            delete entry.manual[slotId];
            charChanged = true;
          }
        } else if (entry.manual[slotId] !== val) {
          entry.manual[slotId] = val;
          charChanged = true;
        }
        count++;
      }

      if (charChanged) {
        entry.updatedAt = now;
        entry.updatedBy = actor || null;
      }
    }

    if (count > 0) this.save();
    return { count };
  }

  /**
   * Saves target item (`overrides`) and/or enchant (`enchantOverrides`) swaps for one character.
   * Passing `null` or `""` for a slot clears that slot's override back to default BiS.
   * Ownership must be verified by the caller before invoking this method.
   */
  applyOverrides(slug, { overrides, enchantOverrides } = {}, actor) {
    const key = String(slug || '').toLowerCase();
    if (!key) return { error: 'Missing character slug.', status: 400 };
    if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) {
      return { error: 'Expected "overrides" to be an object.', status: 400 };
    }
    if (enchantOverrides !== undefined && (!enchantOverrides || typeof enchantOverrides !== 'object' || Array.isArray(enchantOverrides))) {
      return { error: 'Expected "enchantOverrides" to be an object.', status: 400 };
    }
    if (!overrides && !enchantOverrides) {
      return { error: 'No overrides provided.', status: 400 };
    }

    const { items, enchants } = loadPlannerCatalog();
    const nextOverrides = [];
    const nextEnchants = [];

    if (overrides) {
      for (const [slotId, rawVal] of Object.entries(overrides)) {
        if (!VALID_SLOTS.has(slotId)) return { error: `Unknown slot: ${slotId}`, status: 400 };
        if (rawVal === null || rawVal === '') {
          nextOverrides.push([slotId, null]);
        } else if (typeof rawVal === 'string') {
          const itemId = rawVal.trim();
          if (!items.has(itemId)) return { error: `Unknown item: ${itemId}`, status: 400 };
          nextOverrides.push([slotId, itemId]);
        } else {
          return { error: `Invalid item override for ${slotId}`, status: 400 };
        }
      }
    }

    if (enchantOverrides) {
      for (const [slotId, rawVal] of Object.entries(enchantOverrides)) {
        if (!VALID_SLOTS.has(slotId)) return { error: `Unknown slot: ${slotId}`, status: 400 };
        if (rawVal === null || rawVal === '') {
          nextEnchants.push([slotId, null]);
        } else if (typeof rawVal === 'string') {
          const encId = rawVal.trim();
          if (!enchants.has(encId)) return { error: `Unknown enchant: ${encId}`, status: 400 };
          nextEnchants.push([slotId, encId]);
        } else {
          return { error: `Invalid enchant override for ${slotId}`, status: 400 };
        }
      }
    }

    const entry = this.ensureEntry(key);
    let count = 0;
    let changed = false;

    for (const [slotId, itemId] of nextOverrides) {
      if (itemId === null) {
        if (slotId in entry.overrides) {
          delete entry.overrides[slotId];
          changed = true;
        }
      } else if (entry.overrides[slotId] !== itemId) {
        entry.overrides[slotId] = itemId;
        changed = true;
      }
      count++;
    }

    for (const [slotId, encId] of nextEnchants) {
      if (encId === null) {
        if (slotId in entry.enchantOverrides) {
          delete entry.enchantOverrides[slotId];
          changed = true;
        }
      } else if (entry.enchantOverrides[slotId] !== encId) {
        entry.enchantOverrides[slotId] = encId;
        changed = true;
      }
      count++;
    }

    if (changed) {
      entry.updatedAt = Date.now();
      entry.updatedBy = actor || null;
      this.save();
    }
    return { count, changed };
  }

  /** Builds the public `/api/planning` payload for all visible players, auto-syncing fresh gear first. */
  snapshot(playersWithData) {
    let dirty = false;
    const out = {};

    for (const { p, data } of playersWithData) {
      if (!p?.slug) continue;
      if (this.syncFromPlayer(p, data, { persist: false })) dirty = true;

      const entry = this.state.characters[p.slug];
      const worn = Array.isArray(p.gearInfo?.g)
        ? p.gearInfo.g
          .filter((i) => i && i.s !== 'SHIRT' && i.s !== 'TABARD')
          .map((i) => ({ s: i.s, id: i.id, n: i.n || null, q: i.q || null }))
        : [];
      const seen = entry ? entry.seenIds : [];
      const autoSlots = entry ? entry.autoSlots : {};
      const manual = entry ? entry.manual : {};
      const overrides = entry ? entry.overrides : {};
      const enchantOverrides = entry ? entry.enchantOverrides : {};

      // Merged collected state: manual overrides autoSlots when explicitly set.
      const collected = { ...autoSlots };
      for (const [slotId, val] of Object.entries(manual)) {
        if (val) collected[slotId] = true;
        else delete collected[slotId];
      }

      if (worn.length || seen.length || Object.keys(collected).length || Object.keys(manual).length || Object.keys(overrides).length || Object.keys(enchantOverrides).length) {
        out[p.slug] = {
          worn,
          seen,
          autoSlots,
          manual,
          collected,
          overrides,
          enchantOverrides,
          updatedAt: entry?.updatedAt || null,
          updatedBy: entry?.updatedBy || null,
        };
      }
    }

    if (dirty) this.save();
    return out;
  }
}

module.exports = { PlanningStore, VALID_SLOTS };
