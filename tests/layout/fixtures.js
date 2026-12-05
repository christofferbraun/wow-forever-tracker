'use strict';

/**
 * Synthetic stress data for the layout tests. Nothing here comes from the real guild.
 *
 * writeFixtures(dir) fills a data directory (players.json, item-levels.json) that the real
 * server loads on start-up. It covers the cases that have broken the layout before: names at
 * the maximum lengths the site accepts, very long race names, 50+ members, every class, both
 * factions, level 60s with and without Onyxia attunement, and a spread of Pre-BiS values.
 *
 * The generator is deterministic (seeded), so a failure reproduces on every run.
 *
 * After the roster is built, a few in-guild item levels are stamped so the
 * gold / silver / bronze portrait medals have a known case, including a tie
 * for bronze, and a non-guild character with a higher item level (no medal).
 *
 * Worn BiS pieces come from BIS_LISTS_FILE when the layout runner sets it
 * (tests/layout/catalog/bis-lists.json). That catalog is frozen, so a daily
 * refresh of src/bis-lists.json does not change these characters.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ATTUNEMENTS } = require('../../src/attunement');

function bisLists() {
  if (!bisLists.cache) {
    const file = process.env.BIS_LISTS_FILE
      ? path.resolve(process.env.BIS_LISTS_FILE)
      : path.join(__dirname, '..', '..', 'src', 'bis-lists.json');
    bisLists.cache = require(file);
  }
  return bisLists.cache;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLASSES = [
  { id: 1, name: 'Warrior', trees: ['Arms', 'Fury', 'Protection'] },
  { id: 2, name: 'Paladin', trees: ['Holy', 'Protection', 'Retribution'] },
  { id: 3, name: 'Hunter', trees: ['Beast Mastery', 'Marksmanship', 'Survival'] },
  { id: 4, name: 'Rogue', trees: ['Assassination', 'Combat', 'Subtlety'] },
  { id: 5, name: 'Priest', trees: ['Discipline', 'Holy', 'Shadow Magic'] },
  { id: 7, name: 'Shaman', trees: ['Elemental Combat', 'Enhancement', 'Restoration'] },
  { id: 8, name: 'Mage', trees: ['Arcane', 'Fire', 'Frost'] },
  { id: 9, name: 'Warlock', trees: ['Affliction', 'Demonology', 'Destruction'] },
  { id: 11, name: 'Druid', trees: ['Balance', 'Feral Combat', 'Restoration'] },
];

const HORDE_RACES = [
  [2, 'Orc'], [5, 'Undead'], [6, 'Tauren'], [8, 'Troll'], [10, 'Blood Elf'],
  [70, 'Windshaper Skyborne'], [71, 'Highmountain Tauren'], [72, 'Nightborne Shadowcouncil'], [73, 'Void-Touched Eastern Reaches Wanderer'],
];
const ALLIANCE_RACES = [
  [1, 'Human'], [3, 'Dwarf'], [4, 'Night Elf'], [7, 'Gnome'], [11, 'Draenei'],
  [80, 'Lightforged Draenei Vanguard'], [81, 'Dark Iron Dwarf of the Deep'],
];

// Widest letters at the 12-character limit, plus ordinary short names.
const FIRST = ['Wwwwwwwwwwww', 'Mmmmmmmmmmmm', 'Bartholomew', 'Xi', 'Ally', 'Zandalarian', 'Kaelthasxxxx', 'Io', 'Thrallmaster', 'Jaina', 'Anduin', 'Garrosh', 'Sylvanas', 'Illidanxyzabc', 'Varianwrynn1', 'Tyrandeee'];
const LAST = ['Mmmmmmmmmmmm', 'Wwwwwwwwwwww', 'Stormwindcitya', 'Bo', 'Shadowmoonvall', 'Ng', 'Windrunnerxyz', 'Sunstrider', 'Bloodhoof', 'Proudmoore', 'Wrynn', 'Hellscream'];
const NICKS = ['', '', 'Dragonslayer of the Eastern Kingdoms', 'Tank', 'Bartholomew The Magnificent III', '', 'MMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMM', '', 'Big Bob', ''];
const RANK_NAMES = {
  0: 'Guild Master', 1: 'Grand Chancellor of the Eastern Realm', 2: 'Officer', 3: 'Raider', 4: 'Trial Initiate of the Lower Ranks', 5: 'Social',
};
const GUILD_NAME = 'The Extraordinarily Long Named Guild of Wanderers';
const OTHER_GUILD = 'Another Rather Long Guild Name For Strangers';

const SLOT_MAP = {
  head: 'HEAD', neck: 'NECK', shoulders: 'SHOULDER', back: 'BACK', chest: 'CHEST', wrists: 'WRIST', hands: 'HANDS',
  waist: 'WAIST', legs: 'LEGS', feet: 'FEET', ring1: 'FINGER_1', ring2: 'FINGER_2', trinket1: 'TRINKET_1',
  trinket2: 'TRINKET_2', mainHand: 'MAIN_HAND', offHand: 'OFF_HAND', ranged: 'RANGED',
};

const specKeysFor = (cls) => Object.keys(bisLists().specs).filter((k) => k.startsWith(`${cls.name.toLowerCase()}:`));

/** Worn gear: `fill` is the share of list slots that wear a BiS-list item (rank picked by the seed). */
function buildGear(rand, cls, fill, ilvlBase, ilvlCache, level) {
  const keys = specKeysFor(cls);
  const spec = bisLists().specs[keys[Math.floor(rand() * keys.length)]];
  const out = [];
  let filler = 900_000 + Math.floor(rand() * 90_000);
  for (const [slot, bliz] of Object.entries(SLOT_MAP)) {
    const list = spec.slots[slot] || [];
    let id;
    let name;
    let q = rand() < 0.15 ? 'epic' : rand() < 0.7 ? 'rare' : 'uncommon';
    if (list.length && rand() < fill) {
      const pick = list[Math.min(list.length - 1, Math.floor(rand() * rand() * list.length))];
      id = pick[0];
      const info = bisLists().items[id];
      name = info?.[0] || `Item ${id}`;
      q = info?.[1] || q;
    } else {
      id = filler++;
      name = `Worn Item ${id}`;
    }
    ilvlCache[id] = Math.max(1, Math.round(ilvlBase + (rand() - 0.5) * 8));
    out.push({ s: bliz, id, h: 0, q, n: name });
  }
  out.push({ s: 'SHIRT', id: 6125, h: 0, q: 'common', n: "Brawler's Harness" });
  ilvlCache[6125] = 1;
  return level >= 10 ? out : [];
}

function buildTalents(rand, cls, level) {
  if (level < 10) return null;
  const spent = Math.max(0, level - 9);
  const pick = () => {
    const main = Math.floor(rand() * 3);
    const a = Math.round(spent * (0.55 + rand() * 0.3));
    const rest = spent - a;
    const b = Math.round(rest * rand());
    const trees = cls.trees.map((name, i) => ({ name, points: i === main ? a : i === (main + 1) % 3 ? b : rest - b }));
    return trees;
  };
  const first = pick();
  const sets = [{ active: true, trees: first }];
  if (level >= 40 && rand() < 0.6) sets.push({ active: false, trees: pick() });
  return { checkedAt: Date.now(), lastLogin: 0, trees: first, sets };
}

function buildPlayer(i, spec, now, rand, ilvlCache) {
  const cls = spec.cls;
  const races = spec.faction === 'ALLIANCE' ? ALLIANCE_RACES : HORDE_RACES;
  const race = spec.race || races[Math.floor(rand() * races.length)];
  const first = (spec.first || FIRST[i % FIRST.length]).slice(0, 12);
  const last = (spec.last || LAST[(i * 5 + 3) % LAST.length]).slice(0, 12);
  const slug = `${first}-${last}`.toLowerCase();
  const level = spec.level;
  const lastLogin = now - spec.loginAgo;
  const history = [{ level: Math.max(1, level - Math.min(level - 1, 6)), at: now - 9 * DAY, initial: true }];
  let lv = history[0].level;
  const dings = Math.min(level - lv, 1 + Math.floor(rand() * 5));
  for (let d = 1; d <= dings; d++) {
    lv = Math.min(level, lv + 1);
    history.push({ level: lv, at: now - (spec.todayDing && d === dings ? 2 * HOUR : (9 - d * 1.5) * DAY + d * 3 * HOUR) });
  }
  if (history[history.length - 1].level !== level) history.push({ level, at: now - 3 * HOUR });
  const data = {
    id: 1_000_000 + i, name: first, surname: last, level, experience: 0, classId: cls.id, className: cls.name,
    raceId: race[0], raceName: race[1], faction: spec.faction === 'ALLIANCE' ? 'Alliance' : 'Horde', factionType: spec.faction,
    gender: i % 2 ? 'Male' : 'Female', guild: spec.guildTag || null, ruleset: 'Normal', lastLogin,
    itemLevel: null, equippedItemLevel: null, achievementPoints: 0,
  };
  const ilvlBase = 20 + Math.min(level, 60) * 0.7 + (spec.ilvlBump || 0);
  const player = {
    id: `fx${String(i).padStart(14, '0')}`, addedAt: now - 10 * DAY, status: spec.status || 'ok', statusMessage: null,
    lastCheckedAt: now - 5 * 60_000, lastUpdatedAt: now - 5 * 60_000, lastModified: null,
    data: spec.noProfile ? null : data, media: null, mediaCheckedAt: null,
    levelHistory: history, source: spec.guild ? 'guild' : 'manual', hidden: false,
    roster: spec.guild ? {
      level, classId: cls.id, className: cls.name, raceId: race[0], raceName: race[1], faction: data.faction,
      factionType: spec.faction, rank: spec.rank, guildSlug: 'the-extraordinarily-long-named-guild-of-wanderers', seenAt: now,
    } : null,
    firstName: first, surname: last, slug, region: 'us', note: spec.note || '', nickname: spec.nick || '',
    loginHistory: [], missingSince: null,
  };
  for (let d = 0; d < 14; d++) if (rand() < 0.7) player.loginHistory.push(lastLogin - d * DAY - Math.floor(rand() * 8) * HOUR);
  if (!spec.noProfile && level >= 10) {
    const talents = buildTalents(rand, cls, level);
    talents.lastLogin = lastLogin;
    player.talentInfo = talents;
    const gear = buildGear(rand, cls, spec.fill ?? rand(), ilvlBase, ilvlCache, level);
    player.gearInfo = { checkedAt: now, lastLogin, g: gear };
    player.gearSeen = gear.map((g) => g.id);
    const stat = (n) => Math.round(n * (0.4 + rand() * 1.6));
    player.funStats = {
      checkedAt: now, lastLogin,
      s: { 60: stat(40), 94: stat(150), 98: stat(600), 107: stat(13_000), 108: stat(100), 114: stat(4), 321: stat(8), 345: stat(50), 346: stat(60), 347: stat(200), 349: stat(170), 353: stat(60), 918: stat(8), 922: stat(5), 932: stat(25), 1065: stat(3), 1501: stat(2), 1518: stat(1300), 64222: stat(120) },
    };
    const steps = ATTUNEMENTS[0].steps.map(([id]) => id);
    const att = spec.attune;
    if (att === 'full') player.libraryInfo = { checkedAt: now, lastLogin, q: [], a: steps };
    else if (att === 'none') player.libraryInfo = { checkedAt: now, lastLogin, q: [], a: [] };
    else if (att === 'partial') player.libraryInfo = { checkedAt: now, lastLogin, q: [], a: steps.slice(0, 4 + (i % 8)) };
  }
  return player;
}

function buildSpecs() {
  const specs = [];
  const add = (s) => specs.push(s);
  const rand = rng(7);
  const attunes = ['full', 'none', 'partial', 'full', 'none', undefined];
  // Level 60s: every class at least once, mixed attunement, a spread of Pre-BiS fills, equal item levels for the sub-sort.
  CLASSES.forEach((cls, k) => {
    add({ cls, level: 60, guild: true, rank: k % 4, faction: 'HORDE', attune: attunes[k % attunes.length], fill: 0.1 + (k / 9) * 0.9, loginAgo: (k + 1) * 2 * HOUR, nick: NICKS[k % NICKS.length], ilvlBump: 8 + (k % 3), todayDing: k === 0 });
  });
  for (let k = 0; k < 6; k++) {
    add({ cls: CLASSES[(k * 4) % 9], level: 60, guild: true, rank: (k % 5) + 1, faction: 'HORDE', attune: attunes[(k + 2) % attunes.length], fill: 0.95 - k * 0.15, loginAgo: (k + 2) * DAY, ilvlBump: 8 });
  }
  // 50s and late 50s
  for (let k = 0; k < 14; k++) {
    add({ cls: CLASSES[(k * 2) % 9], level: 50 + (k % 10), guild: true, rank: 3 + (k % 3), faction: 'HORDE', attune: attunes[k % attunes.length], fill: rand(), loginAgo: Math.floor(rand() * 5 * DAY), nick: NICKS[(k + 3) % NICKS.length], todayDing: k % 4 === 0 });
  }
  // Mid and low levels
  for (let k = 0; k < 14; k++) {
    add({ cls: CLASSES[(k * 5) % 9], level: 10 + Math.floor(rand() * 40), guild: true, rank: 4 + (k % 2), faction: 'HORDE', fill: rand(), loginAgo: Math.floor(rand() * 20 * DAY), note: k % 5 === 0 ? 'A note that is quite long, as admins may type up to eighty characters in it' : '' });
  }
  // Under level 10 and roster-only (no profile yet)
  add({ cls: CLASSES[0], level: 7, guild: true, rank: 5, faction: 'HORDE', noProfile: true, loginAgo: DAY });
  add({ cls: CLASSES[6], level: 34, guild: true, rank: 5, faction: 'HORDE', noProfile: true, status: 'not_found', loginAgo: 3 * DAY });
  // Offline long enough for the Hall of shame and "abandoned" lists
  add({ cls: CLASSES[3], level: 41, guild: true, rank: 4, faction: 'HORDE', fill: 0.3, loginAgo: 5 * DAY });
  add({ cls: CLASSES[5], level: 38, guild: true, rank: 4, faction: 'HORDE', fill: 0.3, loginAgo: 18 * DAY });
  // Manual players outside the guild: both factions, long guild tags and notes
  add({ cls: CLASSES[1], level: 60, faction: 'ALLIANCE', guildTag: OTHER_GUILD, attune: 'full', fill: 0.6, loginAgo: 4 * HOUR, race: ALLIANCE_RACES[5], nick: NICKS[2] });
  add({ cls: CLASSES[4], level: 58, faction: 'ALLIANCE', guildTag: OTHER_GUILD, fill: 0.5, loginAgo: 9 * HOUR, race: ALLIANCE_RACES[6] });
  add({ cls: CLASSES[8], level: 45, faction: 'ALLIANCE', fill: 0.4, loginAgo: 30 * HOUR, race: ALLIANCE_RACES[1] });
  add({ cls: CLASSES[2], level: 60, faction: 'HORDE', guildTag: 'Short', attune: 'none', fill: 0.8, loginAgo: 6 * HOUR, race: HORDE_RACES[8], note: 'Someone who plays on a very long race name and a long note' });
  return specs;
}

/**
 * Character panel data, so the Talents tab can be opened without Blizzard: a Druid with two talent
 * specs and a Druid with one, plus a made-up three-tree layout for the class (7 rows x 4 columns each).
 * Written as the caches the server reads (characters.json, talent-trees.json).
 */
function writeTalentFixtures(dir, players, now) {
  const treeId = 900;
  const specs = [[901, 'Balance'], [902, 'Feral Combat'], [903, 'Restoration']];
  const trees = {};
  const icons = {};
  const learnable = [];
  specs.forEach(([specId, name], t) => {
    const nodes = [];
    for (let row = 1; row <= 7; row++) {
      for (let col = 1; col <= 4; col++) {
        if ((row + col + t) % 3 === 0) continue; // leave gaps, like the real trees
        const id = specId * 100 + row * 10 + col;
        const max = ((row + col) % 3) + 1;
        const long = row === 4 && col === 2;
        nodes.push({
          id, row, col, x: (col - 1) * 600, y: (row - 1) * 600, max, talentId: id + 50_000,
          name: long ? 'A Talent With An Unusually Long Name To Stress The Tooltip' : `${name} Talent ${row}-${col}`,
          spellId: id + 90_000, ranks: Array.from({ length: max }, (_, r) => `Rank ${r + 1} of the ${name} talent ${row}-${col}.`),
          cast: 'Passive', cost: null, range: null, cooldown: null, lockedBy: [], unlocks: [],
        });
        icons[id + 90_000] = { miss: now }; // no icon lookups: the panel draws the first letter instead
      }
    }
    for (let i = 1; i < nodes.length; i++) if (nodes[i].row > nodes[i - 1].row && nodes[i].col === nodes[i - 1].col) { nodes[i - 1].unlocks.push(nodes[i].id); nodes[i].lockedBy.push(nodes[i - 1].id); }
    trees[`us:${specId}`] = { v: 2, fetchedAt: now, specId, name, nodes };
    learnable.push(nodes);
  });
  const index = { us: { v: 2, fetchedAt: now, specs: specs.map(([specId, name]) => ({ treeId, specId, name })), classes: [{ treeId, name: 'Druid' }] } };
  fs.writeFileSync(path.join(dir, 'talent-trees.json'), JSON.stringify({ index, trees, icons }));

  // A character's talents as the server maps them from Blizzard: every tree with points, with per-talent ranks.
  const group = (active, points) => ({
    active,
    trees: specs.map(([specId, name], t) => {
      let left = points[t];
      const talents = [];
      for (const n of learnable[t]) {
        if (left <= 0) break;
        const rank = Math.min(n.max, left);
        left -= rank;
        talents.push({ id: n.talentId, name: n.name, rank, desc: n.ranks[rank - 1] });
      }
      return { specId, name, points: points[t] - left, talents };
    }).filter((x) => x.points > 0),
  });
  const druids = players.filter((p) => p.data?.classId === 11 && p.data.level >= 40);
  const [dual, single] = druids;
  const entry = (p, sets) => ({
    slug: p.slug, region: p.region, lastLogin: p.data.lastLogin, fetchedAt: now,
    data: {
      gear: [], gearSignals: null, sheet: null, talents: { groups: sets.length, trees: sets.find((g) => g.active).trees, sets },
      professions: null, reputations: null, achievements: null, fun: null, missing: [],
    },
  });
  const cache = {
    [dual.id]: entry(dual, [group(false, [0, 11, 33]), group(true, [32, 0, 21])]),
    [single.id]: entry(single, [group(true, [0, 31, 20])]),
  };
  fs.writeFileSync(path.join(dir, 'characters.json'), JSON.stringify(cache));
  return { dualSlug: dual.slug, singleSlug: single.slug };
}

/** Known item levels for roster medal tests: one gold, one silver, two bronze (a tie), and a non-guild character above them all. */
function applyMedalIlvlFixtures(players) {
  const guild = players.filter((p) => p.roster && p.data && p.data.level >= 60).sort((a, b) => a.slug.localeCompare(b.slug));
  const outsiders = players.filter((p) => !p.roster && p.data).sort((a, b) => a.slug.localeCompare(b.slug));
  const stamps = [120, 110, 100, 100];
  stamps.forEach((ilvl, i) => {
    if (!guild[i]) throw new Error(`Need ${stamps.length} in-guild players with profiles for medal fixtures`);
    guild[i].data.itemLevel = ilvl;
    guild[i].data.equippedItemLevel = ilvl;
  });
  if (outsiders[0]) {
    outsiders[0].data.itemLevel = 200;
    outsiders[0].data.equippedItemLevel = 200;
  }
}

function writeFixtures(dir, { now = Date.now() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rand = rng(42);
  const ilvlCache = {};
  const used = new Set();
  const specs = buildSpecs();
  const players = specs.map((s, i) => {
    // Make slugs unique: the name tables repeat.
    const spec = { ...s };
    let tries = 0;
    for (;;) {
      const p = buildPlayer(i + tries * 1000, spec, now, rand, ilvlCache);
      if (!used.has(p.slug)) { used.add(p.slug); p.id = `fx${String(i).padStart(14, '0')}`; return p; }
      spec.first = `${FIRST[(i + tries) % FIRST.length]}`.slice(0, 11) + String.fromCharCode(97 + (i % 26));
      spec.last = LAST[(i + 7 + tries) % LAST.length].slice(0, 11) + String.fromCharCode(97 + ((i * 3) % 26));
      tries++;
    }
  });
  applyMedalIlvlFixtures(players);
  const events = [
    { type: 'join', at: now - 6 * HOUR, region: 'us', slug: players[3].slug, name: players[3].firstName, surname: players[3].surname, level: 57 },
    { type: 'leave', at: now - 30 * HOUR, region: 'us', slug: 'gone-player', name: 'Departed', surname: 'Wandererofthewastes', level: 42, classId: 4, className: 'Rogue' },
  ];
  const state = {
    version: 1,
    players,
    events,
    meta: {
      lastPoll: { reason: 'scheduled', startedAt: now - 60_000, finishedAt: now - 59_000, ok: players.length, notFound: 0, errors: 0, checked: players.length, guildMembers: players.filter((p) => p.roster).length, guildError: null, error: null },
      guild: {
        name: GUILD_NAME, slug: 'the-extraordinarily-long-named-guild-of-wanderers', region: 'us', rankNames: RANK_NAMES, ranksSeen: [0, 1, 2, 3, 4, 5],
        info: { name: GUILD_NAME, faction: 'Horde', factionType: 'HORDE', ruleset: 'Normal', memberCount: players.filter((p) => p.roster).length, achievementPoints: 1234, created: now - 60 * DAY },
        infoCheckedAt: now, status: 'ok', statusMessage: null, setAt: now - 10 * DAY, lastSyncAt: now, rosterSyncedAt: now,
        memberCount: players.filter((p) => p.roster).length,
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'players.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, 'item-levels.json'), JSON.stringify(ilvlCache));
  const talentSlugs = writeTalentFixtures(dir, players, now);
  return { players: players.length, dir, ...talentSlugs };
}

module.exports = { writeFixtures, CLASSES, GUILD_NAME };
