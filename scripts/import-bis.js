'use strict';

/**
 * Converts a BiS snapshot from the gear collection tracker
 * (https://github.com/goramu-deadhand/gear-collection-tracker, data/bis_data.json, scraped from
 * wowtbc.gg) into the slim src/bis-lists.json the Gear tab uses.
 *
 *   node scripts/import-bis.js path/to/bis_data.json
 */

const fs = require('node:fs');
const path = require('node:path');

const SPEC_NAMES = {
  feral_dps: 'Feral (Cat)', feral_tank: 'Feral (Bear)', beast_mastery: 'Beast Mastery', survival_melee: 'Survival (Melee)',
};
const titleCase = (s) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const src = JSON.parse(fs.readFileSync(process.argv[2] || 'bis_data.json', 'utf8'));
const items = {};
const specs = {};
for (const [key, spec] of Object.entries(src.specs)) {
  const slots = {};
  for (const [slot, def] of Object.entries(spec.slots || {})) {
    const options = [def.bis, ...(def.alternatives || [])].filter((o) => o && o.wowId);
    if (!options.length) continue;
    // [item id, % vs BiS] in rank order; the first is BiS.
    slots[slot] = options.map((o) => [o.wowId, Number(o.delta) || 0]);
    for (const o of options) {
      const it = src.items[o.itemId];
      if (it && !items[o.wowId]) items[o.wowId] = [it.name, it.quality || 'common', it.location || '', it.droppedBy || ''];
    }
  }
  specs[key] = { name: SPEC_NAMES[spec.specId] || titleCase(spec.specId), url: spec.url, slots };
}

const out = { source: src.source, scrapedAt: src.scrapedAt, phase: src.phase, specs, items };
const file = path.join(__dirname, '..', 'src', 'bis-lists.json');
// One spec slot or item per line, so a re-import diffs readably.
const J = JSON.stringify;
const lines = Object.entries(specs).map(([key, s]) => `    ${J(key)}: { "name": ${J(s.name)}, "url": ${J(s.url)}, "slots": {\n${
  Object.entries(s.slots).map(([slot, opts]) => `      ${J(slot)}: ${J(opts)}`).join(',\n')}\n    } }`);
const itemLines = Object.entries(items).map(([id, it]) => `    ${J(id)}: ${J(it)}`);
fs.writeFileSync(file, `{\n  "source": ${J(out.source)},\n  "scrapedAt": ${J(out.scrapedAt)},\n  "phase": ${J(out.phase)},\n  "specs": {\n${
  lines.join(',\n')}\n  },\n  "items": {\n${itemLines.join(',\n')}\n  }\n}\n`);
console.log(`Wrote ${file}: ${Object.keys(specs).length} specs, ${Object.keys(items).length} items (${src.phase}, ${src.scrapedAt})`);
