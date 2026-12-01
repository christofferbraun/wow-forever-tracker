'use strict';

/**
 * Generates public/planner-data.json from the gear-guide's canonical data/bis_data.json
 * (scraped from wowtbc.gg). Mirrors scripts/import-bis.js, keeping the full item stats,
 * source types, tier tags, alternative notes, and enchants needed by the Planning tab.
 *
 *   node scripts/import-planner-data.js path/to/bis_data.json
 */

const fs = require('node:fs');
const path = require('node:path');

const inputPath = process.argv[2] || path.join(__dirname, '..', '..', 'gear-guide', 'data', 'bis_data.json');
const src = JSON.parse(fs.readFileSync(inputPath, 'utf8'));

const items = {};
for (const [id, it] of Object.entries(src.items || {})) {
  const clean = {
    id: it.id || id,
    wowId: it.wowId || null,
    name: it.name || id,
    quality: it.quality || 'rare',
    slot: it.slot || '',
    armorType: it.armorType || '',
    ilvl: it.ilvl || null,
    bind: it.bind || '',
    stats: it.stats || '',
    sourceType: it.sourceType || 'dungeon',
    location: it.location || '',
    droppedBy: it.droppedBy || '',
  };
  if (it.note) clean.note = it.note;
  items[id] = clean;
}

const enchants = {};
for (const [id, enc] of Object.entries(src.enchants || {})) {
  enchants[id] = {
    id: enc.id || id,
    wowId: enc.wowId || null,
    name: enc.name || id,
    slot: enc.slot || '',
    slots: Array.isArray(enc.slots) ? enc.slots : [],
    stats: enc.stats || '',
    source: enc.source || '',
    foreverNew: Boolean(enc.foreverNew),
  };
}

const bisLists = {};
for (const [specKey, spec] of Object.entries(src.specs || {})) {
  const slots = {};
  for (const [slotId, def] of Object.entries(spec.slots || {})) {
    const rawOpts = [def.bis, ...(def.alternatives || [])].filter((o) => o && o.itemId);
    if (!rawOpts.length) continue;
    slots[slotId] = {
      options: rawOpts.map((o) => {
        const opt = { itemId: o.itemId, tier: o.tier || (o.isBis ? 'bis' : 'pre-bis') };
        if (o.note) opt.note = o.note;
        return opt;
      }),
      enchantId: def.enchantId || null,
      altEnchantIds: Array.isArray(def.altEnchantIds) ? def.altEnchantIds : [],
    };
  }
  bisLists[specKey] = slots;
}

const out = {
  meta: {
    source: src.source || 'https://wowtbc.gg/warcraftforever/bis-list/',
    scrapedAt: src.scrapedAt || null,
    phase: src.phase || 'pre-raid',
    availablePhases: Array.isArray(src.availablePhases) ? src.availablePhases : ['pre-raid'],
    specCount: Object.keys(bisLists).length,
    itemCount: Object.keys(items).length,
    enchantCount: Object.keys(enchants).length,
  },
  items,
  enchants,
  bisLists,
};

const outPath = path.join(__dirname, '..', 'public', 'planner-data.json');
fs.writeFileSync(outPath, JSON.stringify(out));
const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
console.log(`Wrote ${outPath} (${kb} KB): ${out.meta.specCount} specs, ${out.meta.itemCount} items, ${out.meta.enchantCount} enchants`);
