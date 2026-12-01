'use strict';

/**
 * Persistent server-side store for the Planning tab (data/planning.json).
 *
 * Keeps two sources of truth per character (keyed by slug):
 *  1. Automatic: every item ID ever seen equipped on the character (`seenIds`) and every
 *     BiS slot the server has ever seen them wear (`autoSlots`), updated automatically
 *     whenever Refresher records equipment or /api/planning is queried.
 *  2. Manual: explicit slot check-offs/unchecks saved by any authenticated guild member
 *     (or admin) via the Save Changes button (`manual`).
 */

const fs = require('node:fs');
const path = require('node:path');
const gear = require('./gear');

const VALID_SLOTS = new Set([
  'head', 'neck', 'shoulders', 'back', 'chest', 'wrists', 'hands', 'waist',
  'legs', 'feet', 'ring1', 'ring2', 'trinket1', 'trinket2', 'mainHand', 'offHand', 'ranged',
]);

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
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[planning] Could not save ${this.file}: ${err.message}`);
    }
  }

  ensureEntry(slug) {
    const key = String(slug || '').toLowerCase();
    if (!key) return null;
    if (!this.state.characters[key]) {
      this.state.characters[key] = { seenIds: [], autoSlots: {}, manual: {}, updatedAt: null, updatedBy: null };
    }
    return this.state.characters[key];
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

    // Run BiS analysis with the full permanent seenIds history so equipped or ever-seen BiS
    // slots are saved as collected on the server.
    const analysis = gear.analyze({ ...p, data, gearSeen: entry.seenIds });
    if (analysis && Array.isArray(analysis.slots)) {
      for (const s of analysis.slots) {
        if ((s.rank === 1 || s.has) && VALID_SLOTS.has(s.s) && !entry.autoSlots[s.s]) {
          entry.autoSlots[s.s] = true;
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

      // Merged collected state: manual overrides autoSlots when explicitly set.
      const collected = { ...autoSlots };
      for (const [slotId, val] of Object.entries(manual)) {
        if (val) collected[slotId] = true;
        else delete collected[slotId];
      }

      if (worn.length || seen.length || Object.keys(collected).length || Object.keys(manual).length) {
        out[p.slug] = {
          worn,
          seen,
          autoSlots,
          manual,
          collected,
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
