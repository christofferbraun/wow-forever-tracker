'use strict';

/**
 * Gear tab: each character's worn gear checked against the pre-raid BiS list of their spec.
 *
 * Ported from the gear collection tracker (https://github.com/goramu-deadhand/gear-collection-tracker).
 * Its BiS lists (scraped from wowtbc.gg) ship as a static snapshot in bis-lists.json
 * (regenerate with scripts/import-bis.js). Everything else comes from data the tracker already
 * keeps: worn item ids from the refresher's /equipment fetch (p.gearInfo), every item id seen
 * worn before (p.gearSeen), talent splits (p.talentInfo) and the item level cache.
 * No extra API calls.
 */

const path = require('node:path');
// Layout tests set BIS_LISTS_FILE to tests/layout/catalog/bis-lists.json so a
// refresh of src/bis-lists.json does not move screenshots. Unset in production.
const listsFile = process.env.BIS_LISTS_FILE
  ? path.resolve(process.env.BIS_LISTS_FILE)
  : path.join(__dirname, 'bis-lists.json');
const LISTS = require(listsFile);
if (process.env.BIS_LISTS_FILE) console.log(`[bis] ${listsFile}`);

const SLOTS = [
  ['head', 'Head'], ['neck', 'Neck'], ['shoulders', 'Shoulders'], ['back', 'Back'], ['chest', 'Chest'],
  ['wrists', 'Wrists'], ['hands', 'Hands'], ['waist', 'Waist'], ['legs', 'Legs'], ['feet', 'Feet'],
  ['ring1', 'Ring'], ['ring2', 'Ring'], ['trinket1', 'Trinket'], ['trinket2', 'Trinket'],
  ['mainHand', 'Main hand'], ['offHand', 'Off hand'], ['ranged', 'Ranged'],
];
// BiS list slot(s) -> Blizzard equipment slot(s). Rings, trinkets and one-handers can be worn
// in either slot of their pair, so pairs are matched together.
const GROUPS = [
  ...['head:HEAD', 'neck:NECK', 'shoulders:SHOULDER', 'back:BACK', 'chest:CHEST', 'wrists:WRIST', 'hands:HANDS',
    'waist:WAIST', 'legs:LEGS', 'feet:FEET', 'ranged:RANGED'].map((s) => { const [a, b] = s.split(':'); return [[a], [b]]; }),
  [['ring1', 'ring2'], ['FINGER_1', 'FINGER_2']],
  [['trinket1', 'trinket2'], ['TRINKET_1', 'TRINKET_2']],
  [['mainHand', 'offHand'], ['MAIN_HAND', 'OFF_HAND']],
];
// Talent tree -> spec(s). Where one tree fits two lists, the gear worn decides.
const TREES = {
  warrior: [['arms', ['arms']], ['fury', ['fury']], ['protection', ['protection']]],
  paladin: [['holy', ['holy', 'shockadin']], ['protection', ['protection']], ['retribution', ['retribution', 'shockadin']]],
  hunter: [['beast', ['beast_mastery']], ['marks', ['marksmanship']], ['surv', ['survival', 'survival_melee']]],
  rogue: [['assass', ['assassination']], ['combat', ['combat']], ['subtle', ['subtlety']]],
  priest: [['disc', ['discipline']], ['holy', ['holy']], ['shadow', ['shadow']]],
  shaman: [['elemental', ['elemental']], ['enhance', ['enhancement']], ['resto', ['restoration']]],
  mage: [['arcane', ['arcane']], ['fire', ['fire']], ['frost', ['frost']]],
  warlock: [['affli', ['affliction']], ['demon', ['demonology']], ['destru', ['destruction']]],
  druid: [['balance', ['balance']], ['feral', ['feral_dps', 'feral_tank']], ['resto', ['restoration']]],
};
const MIN_LEVEL = 50;
const SEEN_MAX = 200;

const rankIn = (list, id) => (list ? list.findIndex((o) => o[0] === id) : -1);

/** Worn items by Blizzard slot. */
const wornBySlot = (gear) => Object.fromEntries((gear || []).map((i) => [i.s, i]));

/** Normalized character faction ('HORDE' | 'ALLIANCE' | null). */
function factionTypeOf(p) {
  const raw = String(p?.data?.factionType || p?.data?.faction || '').trim().toUpperCase();
  return raw === 'HORDE' || raw === 'ALLIANCE' ? raw : null;
}

/** How well worn gear fits a spec's lists: 3 per BiS piece, 1 per ranked alternative. */
function fit(specKey, gear, factionType = null) {
  const slots = usableLists(specKey, factionType);
  const worn = wornBySlot(gear);
  let score = 0;
  for (const [lists, bliz] of GROUPS) {
    for (const b of bliz) {
      const id = worn[b]?.id;
      if (!id) continue;
      const best = Math.min(...lists.map((l) => { const r = rankIn(slots[l], id); return r < 0 ? Infinity : r; }));
      if (best !== Infinity) score += best === 0 ? 3 : 1;
    }
  }
  return score;
}

/** BiS lists a character of this class can be scored against: [{ key, name }] (admin spec picker). */
function specOptions(className) {
  const cls = String(className || '').toLowerCase();
  return Object.entries(LISTS.specs).filter(([key]) => key.startsWith(`${cls}:`)).map(([key, s]) => ({ key, name: s.name }));
}

/** A valid admin spec override for this character ("druid:restoration"), else null. */
function overrideFor(p) {
  const key = p.specOverride;
  return key && LISTS.specs[key] && key.startsWith(`${String(p.data?.className || '').toLowerCase()}:`) ? key : null;
}

/** Tank / healer / dps of a BiS list key ("druid:restoration"). Inlined so this file stays free of src/roles.js. */
function roleOfList(key) {
  const spec = key.split(':')[1] || '';
  return (spec === 'protection' || spec === 'feral_tank') ? 'tank'
    : (spec === 'holy' || spec === 'discipline' || spec === 'restoration') ? 'healer' : 'dps';
}

/** Primary of an admin role override, or null. */
function roleOverrideOf(p) {
  const primary = String(p.roleOverride || '').trim().toLowerCase().split('/')[0];
  return primary === 'tank' || primary === 'healer' || primary === 'dps' ? primary : null;
}

/** Best of `names` (spec suffixes) by worn-gear fit. */
function pickSpec(cls, names, gear, factionType = null) {
  const candidates = names.filter((s, i, a) => a.indexOf(s) === i && LISTS.specs[`${cls}:${s}`]);
  if (!candidates.length) return null;
  let best = candidates[0];
  if (candidates.length > 1) {
    for (const s of candidates) if (fit(`${cls}:${s}`, gear, factionType) > fit(`${cls}:${best}`, gear, factionType)) best = s;
  }
  return best;
}

/** { key, from: 'admin' | 'role' | 'talents' | 'gear' } or null for a class without lists.
 *  A spec override wins; a role override (with Spec: Auto) limits the pick to that role's lists. */
function specFor(p, { override = true } = {}) {
  const cls = String(p.data?.className || '').toLowerCase();
  const trees = TREES[cls];
  if (!trees) return null;
  if (override && overrideFor(p)) return { key: overrideFor(p), from: 'admin' };
  const fac = factionTypeOf(p);
  const top = (p.talentInfo?.trees || []).filter((t) => t.points > 0).sort((a, b) => b.points - a.points)[0];
  const byTree = top && trees.find(([word]) => String(top.name).toLowerCase().includes(word));
  const treeNames = byTree ? byTree[1] : trees.flatMap((t) => t[1]);
  const want = override ? roleOverrideOf(p) : null;
  if (want) {
    const inRole = Object.keys(LISTS.specs).filter((k) => k.startsWith(`${cls}:`) && roleOfList(k) === want)
      .map((k) => k.split(':')[1]);
    if (inRole.length) {
      const inTree = treeNames.filter((s) => inRole.includes(s));
      const best = pickSpec(cls, inTree.length ? inTree : inRole, p.gearInfo?.g, fac);
      if (best) return { key: `${cls}:${best}`, from: 'role' };
    }
  }
  const best = pickSpec(cls, treeNames, p.gearInfo?.g, fac);
  if (!best) return null;
  return { key: `${cls}:${best}`, from: byTree ? 'talents' : 'gear' };
}

/** One slot's result: { s, bis, eq, rank (1 = BiS, 0 = not on the list, null = empty), d, has }. */
function slotResult(slot, list, item, seen, levelOf) {
  const r = item ? rankIn(list, item.id) : -1;
  const bis = list[0][0];
  return {
    s: slot,
    bis,
    eq: item ? { id: item.id, n: item.n || null, q: item.q || null, il: levelOf(item.id) } : null,
    rank: !item ? null : r + 1,
    d: r > 0 ? list[r][1] : null,
    // BiS piece seen worn before (bags or bank): still counts as collected.
    has: r !== 0 && seen.has(bis),
  };
}

// The lists only change with a new bis-lists.json (a restart), so build each spec + faction pair once.
const usableCache = new Map();
function usableLists(specKey, factionType) {
  const otherCode = { HORDE: 'A', ALLIANCE: 'H' }[factionType];
  const otherTag = { HORDE: '(Alliance)', ALLIANCE: '(Horde)' }[factionType];
  const cacheKey = `${specKey}|${otherCode || ''}`;
  let lists = usableCache.get(cacheKey);
  if (!lists) {
    lists = {};
    for (const [s, list] of Object.entries(LISTS.specs[specKey]?.slots || {})) {
      const usable = otherCode
        ? list.filter((o) => {
            const it = LISTS.items[o[0]];
            if (!it) return true;
            if (it[4] === otherCode) return false;
            if (otherTag && it[2]?.includes(otherTag)) return false;
            return true;
          })
        : list;
      if (usable.length) lists[s] = usable;
    }
    usableCache.set(cacheKey, lists);
  }
  return lists;
}

/** Per-character BiS check for the Gear tab, or null if there's nothing to check.
 *  `targetOverrides` is an optional `{ [slot]: wowId | 'n:slug' }` map of player-chosen target
 *  items saved in Planning; each valid listed alt is promoted to that slot's effective BiS target. */
function analyze(p, levelOf = () => null, targetOverrides = null) {
  if ((p.data?.level ?? 0) < MIN_LEVEL || !Array.isArray(p.gearInfo?.g)) return null;
  const spec = specFor(p);
  if (!spec) return null;
  // Filter out opposite-faction items (tagged 'A'/'H' or '(Alliance)'/'(Horde)' in bis-lists.json).
  const baseLists = usableLists(spec.key, factionTypeOf(p));
  let lists = baseLists;
  const customMeta = {};
  if (targetOverrides && typeof targetOverrides === 'object') {
    lists = { ...baseLists };
    for (const [s, targetKey] of Object.entries(targetOverrides)) {
      if (!lists[s] || targetKey == null) continue;
      const idx = rankIn(lists[s], targetKey);
      if (idx > 0) {
        customMeta[s] = { defaultBis: lists[s][0][0] };
        const promoted = lists[s][idx];
        lists[s] = [promoted, ...lists[s].slice(0, idx), ...lists[s].slice(idx + 1)];
      }
    }
  }
  const worn = wornBySlot(p.gearInfo.g);
  const seen = new Set(p.gearSeen || []);
  const out = {};
  for (const [slots, bliz] of GROUPS) {
    const items = bliz.map((b) => worn[b] || null);
    let order = items;
    if (slots.length === 2) {
      // Pick the pairing of worn items to lists with the best ranks (off-list counts as rank 99).
      const cost = (its) => slots.reduce((sum, s, i) => {
        const r = its[i] && lists[s] ? rankIn(lists[s], its[i].id) : -1;
        return sum + (lists[s] ? (r < 0 ? 99 : r) : 0);
      }, 0);
      const swapped = [items[1], items[0]];
      if (cost(swapped) < cost(items)) order = swapped;
    }
    slots.forEach((s, i) => {
      if (!lists[s]) return;
      const res = slotResult(s, lists[s], order[i], seen, levelOf);
      if (customMeta[s]) {
        res.custom = true;
        res.defaultBis = customMeta[s].defaultBis;
      }
      out[s] = res;
    });
  }
  const slots = SLOTS.filter(([s]) => out[s]).map(([s]) => out[s]);
  return {
    spec: spec.key,
    specName: LISTS.specs[spec.key].name,
    specFrom: spec.from,
    // With an admin override: the spec talents alone would have picked, for the breakdown note.
    autoSpecName: (spec.from === 'admin' || spec.from === 'role') ? LISTS.specs[specFor(p, { override: false })?.key]?.name || null : undefined,
    listUrl: LISTS.specs[spec.key].url,
    collected: slots.filter((x) => x.rank === 1 || x.has).length,
    of: slots.length,
    slots,
  };
}

/** Adds the item ids in a slim gear list to the ids seen worn before (newest last, capped). */
function mergeSeen(seen, gear) {
  const ids = (gear || []).filter((i) => i.s !== 'SHIRT' && i.s !== 'TABARD').map((i) => i.id);
  const prev = Array.isArray(seen) ? seen : [];
  const fresh = ids.filter((id) => !prev.includes(id));
  if (!fresh.length) return null;
  return prev.concat(fresh).slice(-SEEN_MAX);
}

/** List slot ids, labels, and data about every BiS list item referenced by `rows`. */
function itemsFor(rows) {
  const ids = new Set();
  for (const r of rows) {
    for (const s of r.slots) {
      ids.add(s.bis);
      if (s.defaultBis) ids.add(s.defaultBis);
      if (s.eq) ids.add(s.eq.id);
    }
  }
  const items = {};
  for (const id of ids) {
    const it = LISTS.items[id];
    if (it) items[id] = { n: it[0], q: it[1], loc: it[2], by: it[3] };
  }
  return items;
}

const META = { source: LISTS.source, scrapedAt: LISTS.scrapedAt, phase: LISTS.phase, slotNames: Object.fromEntries(SLOTS) };

/** Roster Pre-BiS column: how many slots wear the list's BiS piece or a ranked alternative.
 *  Same list as the Gear tab (spec, role, and player target overrides included). Null under 50 or with no list. */
function coverage(p, levelOf = () => null, targetOverrides = null) {
  const result = analyze(p, levelOf, targetOverrides);
  if (!result) return null;
  const have = result.slots.filter((s) => s.rank >= 1).length;
  const bis = result.slots.filter((s) => s.rank === 1).length;
  return { have, of: result.of, bis, pct: result.of ? Math.round((have / result.of) * 100) : 0 };
}

/** Best BiS-list match of worn gear in each role, for the role guess in src/roles.js. */
function roleFit(p) {
  const cls = String(p.data?.className || '').toLowerCase();
  const gear = p.gearInfo?.g;
  const fac = factionTypeOf(p);
  const scores = { tank: 0, healer: 0, dps: 0 };
  for (const key of Object.keys(LISTS.specs)) {
    if (!key.startsWith(`${cls}:`)) continue;
    const spec = key.split(':')[1] || '';
    const role = (spec === 'protection' || spec === 'feral_tank') ? 'tank'
      : (spec === 'holy' || spec === 'discipline' || spec === 'restoration') ? 'healer' : 'dps';
    const s = fit(key, gear, fac);
    if (s > scores[role]) scores[role] = s;
  }
  return scores;
}

module.exports = { analyze, specFor, specOptions, mergeSeen, itemsFor, coverage, roleFit, META, MIN_LEVEL };
