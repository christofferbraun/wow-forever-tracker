'use strict';

/**
 * Raid attunement from completed quests. Of WoW Forever's three launch raids only Onyxia's Lair
 * needs one (the Drakefire Amulet in your bags); The Barrow Deeps and Hyjal Summit have none
 * (Blizzard's raid overview of 2026-10-20 and the developers on podcast episode 3).
 * Steps are the Horde chain (the guild is Horde) in quest order, quest IDs from WoW Forever's quest data.
 * Forever added "Blood and Thunder" in front of the Classic chain; the rest is unchanged.
 * The completed IDs come from the same /quests/completed fetch as the library books
 * (refresh.js stores them as `libraryInfo.a`).
 */

const ATTUNEMENTS = [
  {
    key: 'onyxia',
    raid: "Onyxia's Lair",
    item: 'Drakefire Amulet',
    minLevel: 55, // the chain can be picked up from 55
    steps: [
      [98325, 'Blood and Thunder'], [4903, "Warlord's Command"], [4941, "Eitrigg's Wisdom"], [4974, 'For The Horde!'],
      [6566, 'What the Wind Carries'], [6567, 'The Champion of the Horde'], [6568, 'The Testament of Rexxar'],
      [6569, 'Oculus Illusions'], [6570, 'Emberstrife'], [6582, 'The Test of Skulls, Scryer'],
      [6583, 'The Test of Skulls, Somnus'], [6584, 'The Test of Skulls, Chronalis'], [6585, 'The Test of Skulls, Axtroz'],
      [6601, 'Ascension...'], [6602, 'Blood of the Black Dragon Champion'],
    ],
  },
];

const IDS = new Set(ATTUNEMENTS.flatMap((a) => a.steps.map(([id]) => id)));

/** Raw /quests/completed response -> sorted attunement quest IDs completed. */
function attunementQuests(raw) {
  const quests = Array.isArray(raw?.quests) ? raw.quests : [];
  return [...new Set(quests.map((q) => Number(q?.id)).filter((id) => IDS.has(id)))].sort((a, b) => a - b);
}

/** Stored IDs -> [{ key, raid, done, of, attuned, next }] (null if not checked yet). */
function progress(ids) {
  if (!Array.isArray(ids)) return null;
  const have = new Set(ids);
  return ATTUNEMENTS.map((a) => {
    const done = a.steps.filter(([id]) => have.has(id)).length;
    const last = a.steps[a.steps.length - 1][0];
    const next = a.steps.find(([id]) => !have.has(id));
    return { key: a.key, raid: a.raid, done, of: a.steps.length, attuned: have.has(last), next: have.has(last) ? null : next?.[1] || null };
  });
}

/**
 * Stats tab: rows [{ who, level, faction, ids }] -> per raid, everyone level 55+ (or with a step done),
 * most progress first. `checked` counts characters whose quests have been fetched.
 */
function build(rows) {
  const horde = rows.filter((r) => r.faction == null || r.faction === 'HORDE');
  return ATTUNEMENTS.map((a) => {
    const list = [];
    let checked = 0, eligible = 0;
    for (const r of horde) {
      const p = progress(r.ids)?.find((x) => x.key === a.key);
      const old = (r.level ?? 0) >= a.minLevel;
      if (old) eligible++;
      if (p && old) checked++;
      if (!p || (!old && !p.done)) continue;
      list.push({ ...r.who, level: r.level, done: p.done, attuned: p.attuned, next: p.next });
    }
    list.sort((x, y) => Number(y.attuned) - Number(x.attuned) || y.done - x.done || (y.level ?? 0) - (x.level ?? 0) || x.name.localeCompare(y.name));
    const sixties = horde.filter((r) => (r.level ?? 0) >= 60).length;
    return {
      key: a.key, raid: a.raid, item: a.item, steps: a.steps.length, minLevel: a.minLevel,
      attuned: list.filter((x) => x.attuned).length,
      attunedSixties: list.filter((x) => x.attuned && x.level >= 60).length,
      sixties, started: list.filter((x) => x.done > 0).length,
      coverage: { have: checked, of: eligible },
      rows: list,
    };
  });
}

module.exports = { ATTUNEMENTS, attunementQuests, progress, build };
