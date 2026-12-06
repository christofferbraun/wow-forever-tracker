'use strict';

/*
 * Planning tab: full WoW Forever BiS & Group Loot Planner ported from gear-guide,
 * wired directly into the hosted tracker's existing /api/players and /api/gear endpoints.
 * Everything is built with window.WF.h() (no innerHTML / inline style attributes) to stay
 * 100% compliant with the site's strict Content-Security-Policy.
 */
(() => {
  const { h, ago, api } = window.WF;
  const $ = (id) => document.getElementById(id);

  const STORAGE_KEY = 'wf_planning_state_v1';
  const GUILD_STORAGE_KEY = 'wf_planning_guild_v1';
  const PENDING_STORAGE_KEY = 'wf_planning_pending_v1';

  // =========================================================================
  // STATIC PLANNER METADATA (9 classes, 30 specs, slots, roles, presets)
  // =========================================================================
  const SLOTS = [
    { id: 'head', label: 'Head', enchantable: true, short: 'Head' },
    { id: 'neck', label: 'Neck', enchantable: true, short: 'Neck', foreverNew: true },
    { id: 'shoulders', label: 'Shoulders', enchantable: true, short: 'Shoulders' },
    { id: 'back', label: 'Back', enchantable: true, short: 'Back' },
    { id: 'chest', label: 'Chest', enchantable: true, short: 'Chest' },
    { id: 'wrists', label: 'Wrists', enchantable: true, short: 'Wrists' },
    { id: 'hands', label: 'Hands', enchantable: true, short: 'Hands' },
    { id: 'waist', label: 'Waist', enchantable: false, short: 'Waist' },
    { id: 'legs', label: 'Legs', enchantable: true, short: 'Legs' },
    { id: 'feet', label: 'Feet', enchantable: true, short: 'Feet' },
    { id: 'ring1', label: 'Ring 1', enchantable: false, short: 'Ring 1' },
    { id: 'ring2', label: 'Ring 2', enchantable: false, short: 'Ring 2' },
    { id: 'trinket1', label: 'Trinket 1', enchantable: false, short: 'Trinket 1' },
    { id: 'trinket2', label: 'Trinket 2', enchantable: false, short: 'Trinket 2' },
    { id: 'mainHand', label: 'Main Hand', enchantable: true, short: 'Main Hand' },
    { id: 'offHand', label: 'Off Hand', enchantable: true, short: 'Off Hand' },
    { id: 'ranged', label: 'Ranged / Relic', enchantable: true, short: 'Ranged/Relic' },
  ];

  const BLIZZ_TO_SLOT = {
    HEAD: 'head', NECK: 'neck', SHOULDER: 'shoulders', BACK: 'back', CHEST: 'chest',
    WRIST: 'wrists', HANDS: 'hands', WAIST: 'waist', LEGS: 'legs', FEET: 'feet',
    FINGER_1: 'ring1', FINGER_2: 'ring2', TRINKET_1: 'trinket1', TRINKET_2: 'trinket2',
    MAIN_HAND: 'mainHand', OFF_HAND: 'offHand', RANGED: 'ranged',
  };

  const ROLES = {
    tank: { label: 'Tank', color: '#58a6ff', icon: '🛡️' },
    healer: { label: 'Healer', color: '#6fd38a', icon: '✚' },
    melee: { label: 'Melee DPS', color: '#ff7a6b', icon: '⚔️' },
    ranged: { label: 'Ranged DPS', color: '#f0b85a', icon: '🏹' },
    caster: { label: 'Caster DPS', color: '#bc8cff', icon: '✨' },
  };

  const TIER_META = {
    bis: { label: 'BiS', short: 'BiS', desc: 'Best-in-Slot for WoW Forever Pre-Raid / Phase 1' },
    sidegrade: { label: 'Sidegrade', short: 'Sidegrade', desc: 'Comparable performance; useful for Hit/Crit/Mitigation balancing' },
    'pre-bis': { label: 'Pre-BiS', short: 'Pre-BiS', desc: 'Strong dungeon or crafted upgrade while chasing BiS or Tier 0.5' },
    easy: { label: 'Easy / Budget', short: 'Easy', desc: 'Accessible quest reward, vendor item, or quick dungeon farm' },
  };

  const SOURCE_TYPES = {
    dungeon: { label: 'Dungeon', color: '#5baef0', icon: '🏰' },
    crafting: { label: 'Crafting', color: '#e6b25c', icon: '⚒️' },
    vendor: { label: 'Vendor (Reals)', color: '#c78dff', icon: '🪙' },
    quest: { label: 'Quest / T0.5', color: '#f6dc9b', icon: '📜' },
    reputation: { label: 'Reputation', color: '#6fd38a', icon: '🚩' },
    pvp: { label: 'PvP / Honor', color: '#f0866b', icon: '⚔️' },
    world: { label: 'World / BoE', color: '#ff8a8a', icon: '🌍' },
  };

  const CLASSES = {
    warrior: {
      id: 'warrior', name: 'Warrior', color: '#C69B6D', armor: 'Plate', faction: 'both', rangedLabel: 'Ranged',
      specs: {
        arms: { id: 'arms', name: 'Arms', role: 'melee', weaponStyle: '2h', statPriority: 'Hit Cap (8%) > Strength > Crit > Expertise > Attack Power' },
        fury: { id: 'fury', name: 'Fury', role: 'melee', weaponStyle: 'dw', statPriority: 'Hit Cap (8%) > Expertise > Strength > Crit > Attack Power' },
        protection: { id: 'protection', name: 'Protection', role: 'tank', weaponStyle: 'shield', statPriority: 'Defense Cap > Stamina > Armor > Hit/Expertise > Strength' },
      },
    },
    paladin: {
      id: 'paladin', name: 'Paladin', color: '#F48CBA', armor: 'Plate', faction: 'alliance', rangedLabel: 'Libram',
      specs: {
        holy: { id: 'holy', name: 'Holy', role: 'healer', weaponStyle: 'shield', statPriority: 'Healing Power > Intellect > Spell Crit > MP5' },
        protection: { id: 'protection', name: 'Protection', role: 'tank', weaponStyle: 'shield', statPriority: 'Defense > Stamina > Spell Power (Threat) > Expertise > Armor' },
        retribution: { id: 'retribution', name: 'Retribution', role: 'melee', weaponStyle: '2h', statPriority: 'Hit Cap (8% w/ Precision) > Strength > Crit > Spell Power > Expertise' },
        shockadin: { id: 'shockadin', name: 'Shockadin', role: 'caster', weaponStyle: '2h', statPriority: 'Spell Hit > Spell Power > Spell Crit > Intellect > Strength' },
      },
    },
    hunter: {
      id: 'hunter', name: 'Hunter', color: '#AAD372', armor: 'Mail', faction: 'both', rangedLabel: 'Ranged Weapon',
      specs: {
        beast_mastery: { id: 'beast_mastery', name: 'Beast Mastery', role: 'ranged', weaponStyle: '2h', statPriority: 'Hit Cap (8%) > Agility > Attack Power > Crit > Intellect' },
        marksmanship: { id: 'marksmanship', name: 'Marksmanship', role: 'ranged', weaponStyle: '2h', statPriority: 'Hit Cap (8%) > Agility > Crit > Ranged Attack Power' },
        survival: { id: 'survival', name: 'Survival', role: 'ranged', weaponStyle: '2h', statPriority: 'Agility > Hit Cap (8%) > Crit > Attack Power' },
        survival_melee: { id: 'survival_melee', name: 'Survival (Melee)', role: 'melee', weaponStyle: 'dw', statPriority: 'Hit Cap (8%) > Agility > Crit > Attack Power > Strength' },
      },
    },
    rogue: {
      id: 'rogue', name: 'Rogue', color: '#FFF468', armor: 'Leather', faction: 'both', rangedLabel: 'Ranged',
      specs: {
        assassination: { id: 'assassination', name: 'Assassination', role: 'melee', weaponStyle: 'dw', statPriority: 'Hit Cap (8%) > Expertise > Agility > Attack Power > Crit' },
        combat: { id: 'combat', name: 'Combat', role: 'melee', weaponStyle: 'dw', statPriority: 'Hit Cap (8%) > Expertise > Agility > Attack Power > Crit' },
        subtlety: { id: 'subtlety', name: 'Subtlety', role: 'melee', weaponStyle: 'dw', statPriority: 'Agility > Hit Cap (8%) > Crit > Attack Power > Expertise' },
      },
    },
    priest: {
      id: 'priest', name: 'Priest', color: '#FFFFFF', armor: 'Cloth', faction: 'both', rangedLabel: 'Wand',
      specs: {
        discipline: { id: 'discipline', name: 'Discipline', role: 'healer', weaponStyle: 'oh', statPriority: 'Healing Power > Intellect > MP5 > Spirit' },
        holy: { id: 'holy', name: 'Holy', role: 'healer', weaponStyle: 'oh', statPriority: 'Healing Power > Spirit > Intellect > MP5' },
        shadow: { id: 'shadow', name: 'Shadow', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Shadow/Spell Power > Intellect > Spell Crit' },
      },
    },
    shaman: {
      id: 'shaman', name: 'Shaman', color: '#0070DD', armor: 'Mail', faction: 'horde', rangedLabel: 'Totem',
      specs: {
        elemental: { id: 'elemental', name: 'Elemental', role: 'caster', weaponStyle: 'shield', statPriority: 'Spell Hit > Spell Power > Spell Crit > Intellect' },
        enhancement: { id: 'enhancement', name: 'Enhancement', role: 'melee', weaponStyle: '2h', statPriority: 'Hit Cap (8%) > Strength > Crit > Attack Power > Expertise' },
        restoration: { id: 'restoration', name: 'Restoration', role: 'healer', weaponStyle: 'shield', statPriority: 'Healing Power > MP5 > Intellect > Spell Crit' },
      },
    },
    mage: {
      id: 'mage', name: 'Mage', color: '#3FC7EB', armor: 'Cloth', faction: 'both', rangedLabel: 'Wand',
      specs: {
        arcane: { id: 'arcane', name: 'Arcane', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Intellect > Spell Power > Spell Crit' },
        fire: { id: 'fire', name: 'Fire', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Spell Crit > Spell/Fire Power > Intellect' },
        frost: { id: 'frost', name: 'Frost', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Spell/Frost Power > Spell Crit > Intellect' },
      },
    },
    warlock: {
      id: 'warlock', name: 'Warlock', color: '#8788EE', armor: 'Cloth', faction: 'both', rangedLabel: 'Wand',
      specs: {
        affliction: { id: 'affliction', name: 'Affliction', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Shadow/Spell Power > Stamina/Intellect > Spell Crit' },
        demonology: { id: 'demonology', name: 'Demonology', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Spell Power > Stamina > Intellect > Spell Crit' },
        destruction: { id: 'destruction', name: 'Destruction', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Spell Crit > Shadow/Fire Power > Intellect' },
      },
    },
    druid: {
      id: 'druid', name: 'Druid', color: '#FF7C0A', armor: 'Leather', faction: 'both', rangedLabel: 'Idol',
      specs: {
        balance: { id: 'balance', name: 'Balance', role: 'caster', weaponStyle: 'oh', statPriority: 'Spell Hit > Spell Power > Spell Crit > Intellect' },
        feral_dps: { id: 'feral_dps', name: 'Feral (Cat DPS)', role: 'melee', weaponStyle: '2h', statPriority: 'Hit Cap (8%) > Strength > Agility > Crit > Expertise' },
        feral_tank: { id: 'feral_tank', name: 'Feral (Bear Tank)', role: 'tank', weaponStyle: '2h', statPriority: 'Bonus Armor > Stamina > Agility > Defense/Hit > Strength' },
        restoration: { id: 'restoration', name: 'Restoration', role: 'healer', weaponStyle: 'oh', statPriority: 'Healing Power > Spirit (Bloom Scaling) > Intellect > MP5' },
      },
    },
  };

  function getClassSpec(classId, specId) {
    const cls = CLASSES[classId] || CLASSES.warrior;
    const spec = cls.specs[specId] || Object.values(cls.specs)[0];
    return { cls, spec };
  }

  // =========================================================================
  // LOADED CATALOG DATA (lazy-fetched from /planner-data.json)
  // =========================================================================
  let ITEMS = {};
  let ITEMS_BY_WOWID = {};
  let ENCHANTS = {};
  let BIS_LISTS = {};
  let BIS_META = null;
  let catalogLoaded = false;
  let catalogPromise = null;

  const EFFECT_START_RE = /^(?:Equip:|Use:|Chance\b|On Hit:|Has a chance|When struck|Attacks have|Dealing damage|Killing a|Dying heals|Deals \d|Improves |Increases |Unable to be tracked)/i;

  function splitStatTokens(statsText) {
    const raw = String(statsText || '').trim();
    if (!raw) return [];
    const out = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (ch === ',' && depth === 0) {
        const prev = raw.slice(start, i).trim();
        const tail = raw.slice(i + 1).trim();
        if (prev && EFFECT_START_RE.test(prev) && !/^(?:[+-]?\d|Equip:|Use:|Chance\b|On Hit:|Has a chance|When struck|Unable )/i.test(tail)) {
          continue;
        }
        if (prev) out.push(prev);
        start = i + 1;
      }
    }
    const last = raw.slice(start).trim();
    if (last) out.push(last);
    return out;
  }

  function renderStatLine(statsText, extraCls = '') {
    const tokens = splitStatTokens(statsText);
    if (!tokens.length) return null;
    const inline = [];
    const effects = [];
    for (const tok of tokens) {
      if (EFFECT_START_RE.test(tok) || tok.length > 52) {
        effects.push(tok);
      } else {
        let cls = 'pl-st-stat';
        if (/Damage\s*\(/i.test(tok) || /\bDPS\)/.test(tok)) cls = 'pl-st-wpn';
        else if (/^\d+\s+(?:Armor|Block)\b/i.test(tok) || /Bonus Armor$/i.test(tok)) cls = 'pl-st-arm';
        else if (tok.startsWith('-')) cls = 'pl-st-neg';
        inline.push(h(`span.${cls}`, tok));
      }
    }
    const kids = [];
    if (inline.length) {
      kids.push(h('div.pl-st-row', inline.flatMap((el, idx) => (idx ? [h('span.pl-st-sep', ' · '), el] : [el]))));
    }
    for (const eff of effects) kids.push(h('div.pl-st-eff', eff));
    return h(`div.pl-item-stats${extraCls ? `.${extraCls}` : ''}`, kids);
  }

  function getWornStats(entry) {
    if (!entry) return null;
    const wid = Number(entry.itemId);
    if (Number.isInteger(wid) && wid > 0 && ITEMS_BY_WOWID[wid]?.stats) {
      return ITEMS_BY_WOWID[wid].stats;
    }
    return null;
  }

  function isPvpOption(item, opt) {
    return Boolean(item?.sourceType === 'pvp' || /PvP option/i.test(opt?.note || ''));
  }

  // =========================================================================
  // EQUIPMENT MATCHING ENGINE (ported from gear-guide/equipmentMatch.js)
  // =========================================================================
  function normalizeItemName(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function doesEntryMatchBisItem(entry, bisItem) {
    if (!entry || !bisItem) return false;
    const entryId = Number(entry.itemId);
    const bisWowId = Number(bisItem.wowId);
    if (Number.isInteger(entryId) && entryId > 0 && Number.isInteger(bisWowId) && bisWowId > 0) {
      return entryId === bisWowId;
    }
    const entryNorm = normalizeItemName(entry.name);
    if (!entryNorm) return false;
    const candidates = String(bisItem.name || '').split('/').map((part) => normalizeItemName(part));
    return candidates.some((c) => c && c === entryNorm);
  }

  function mergeSeenEquipment(existingSeen = [], equippedMap = {}, incomingSeen = []) {
    const byKey = new Map();
    const nowSec = Math.floor(Date.now() / 1000);

    const upsert = (raw, fallbackSlot = null) => {
      if (!raw || typeof raw !== 'object') return;
      const itemId = Number.isInteger(Number(raw.itemId)) && Number(raw.itemId) > 0 ? Number(raw.itemId) : null;
      const name = String(raw.name || '').trim();
      if (!itemId && !name) return;

      const key = itemId ? `id:${itemId}` : `name:${normalizeItemName(name)}`;
      const prev = byKey.get(key);
      const firstSeenAt = raw.firstSeenAt || (prev ? prev.firstSeenAt : nowSec);
      const lastSeenAt = Math.max(raw.lastSeenAt || nowSec, prev ? prev.lastSeenAt || 0 : 0);

      byKey.set(key, {
        itemId: itemId || (prev ? prev.itemId : null),
        name: name || (prev ? prev.name : ''),
        quality: raw.quality || (prev ? prev.quality : 'rare'),
        slot: raw.slot || fallbackSlot || (prev ? prev.slot : null),
        firstSeenAt,
        lastSeenAt,
      });
    };

    if (Array.isArray(existingSeen)) for (const it of existingSeen) upsert(it);
    if (Array.isArray(incomingSeen)) for (const it of incomingSeen) upsert(it);
    if (equippedMap && typeof equippedMap === 'object') {
      for (const [slotId, eq] of Object.entries(equippedMap)) {
        if (eq) upsert({ ...eq, lastSeenAt: nowSec }, slotId);
      }
    }

    return Array.from(byKey.values()).sort(
      (a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0) || (a.name || '').localeCompare(b.name || ''),
    );
  }

  function extractShortDelta(note) {
    if (!note) return '';
    const text = String(note);
    const ofBis = text.match(/(≈?\?\?%|≈?-?\d+(?:\.\d+)?%)\s+of\s+BiS/i);
    if (ofBis) return ofBis[1].includes('??') ? '??% of BiS' : `${ofBis[1]} of BiS`;
    const m = text.match(/([+-]?\d+(?:\.\d+)?%)\s+vs\s+BiS/i);
    return m ? m[1] : '';
  }

  function normalizeFaction(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'horde' || s === 'h') return 'horde';
    if (s === 'alliance' || s === 'a') return 'alliance';
    return null;
  }

  function getGuildFaction() {
    return normalizeFaction(gState?.guildInfo?.factionType || gState?.guildInfo?.faction);
  }

  function activeFactionFor(charOrMember) {
    const explicit = normalizeFaction(charOrMember?.faction || charOrMember?.factionType);
    if (explicit) return explicit;
    const cls = CLASSES[charOrMember?.classId];
    if (cls && cls.faction && cls.faction !== 'both') return cls.faction;
    return getGuildFaction();
  }

  function isItemAllowedForFaction(item, faction) {
    if (!item || !item.faction || !faction) return true;
    return item.faction === faction;
  }

  function filterBisForFaction(rawBis, faction) {
    if (!rawBis || !faction) return rawBis || {};
    const out = {};
    for (const [slotId, slotDef] of Object.entries(rawBis)) {
      if (!slotDef || !Array.isArray(slotDef.options)) continue;
      const filteredOpts = slotDef.options.filter((opt) => isItemAllowedForFaction(ITEMS[opt.itemId], faction));
      out[slotId] = {
        ...slotDef,
        options: filteredOpts.length ? filteredOpts : slotDef.options,
      };
    }
    return out;
  }

  function getAllowedClasses(keepClassId = null) {
    const gf = getGuildFaction();
    return Object.values(CLASSES).filter(
      (c) => !gf || c.faction === 'both' || c.faction === gf || c.id === keepClassId,
    );
  }

  function analyzeCharacterEquipment(classId, specId, equippedMap, seenEquipment, faction = null, overrides = null) {
    const effFaction = normalizeFaction(faction)
      || (CLASSES[classId]?.faction !== 'both' ? CLASSES[classId]?.faction : null)
      || getGuildFaction();
    const bis = filterBisForFaction(BIS_LISTS[`${classId}:${specId}`] || {}, effFaction);
    const equippedObj = equippedMap && typeof equippedMap === 'object' ? equippedMap : {};
    const equippedList = Object.values(equippedObj).filter(Boolean);
    const seenList = mergeSeenEquipment(seenEquipment, equippedObj);

    const autoCollected = {};
    const slotInfo = {};
    const equippedBisItemIds = new Set();
    const seenBisItemIds = new Set();

    for (const s of SLOTS) {
      const slotDef = bis[s.id];
      const currentSlotEntry = equippedObj[s.id] || null;
      if (!slotDef || !slotDef.options || slotDef.options.length === 0) {
        slotInfo[s.id] = currentSlotEntry
          ? { status: 'other_equipped', currentSlotEntry }
          : { status: 'none', currentSlotEntry: null };
        continue;
      }

      const overrideItemId = overrides && overrides[s.id];
      let effectiveOptions = slotDef.options;
      if (overrideItemId) {
        const idx = slotDef.options.findIndex((o) => o.itemId === overrideItemId);
        if (idx > 0) {
          effectiveOptions = [slotDef.options[idx], ...slotDef.options.slice(0, idx), ...slotDef.options.slice(idx + 1)];
        }
      }

      let bestAltEquipped = null;
      let bestAltSeen = null;
      let bisEquippedEntry = null;
      let bisSeenEntry = null;

      effectiveOptions.forEach((opt, idx) => {
        const bisItem = ITEMS[opt.itemId];
        if (!bisItem) return;

        const eqMatch = equippedList.find((e) => doesEntryMatchBisItem(e, bisItem)) || null;
        const seenMatch = eqMatch || seenList.find((e) => doesEntryMatchBisItem(e, bisItem)) || null;

        if (eqMatch) equippedBisItemIds.add(bisItem.id);
        if (seenMatch) seenBisItemIds.add(bisItem.id);

        if (idx === 0) {
          if (eqMatch) bisEquippedEntry = eqMatch;
          else if (seenMatch) bisSeenEntry = seenMatch;
        } else {
          if (eqMatch && !bestAltEquipped) {
            bestAltEquipped = { altRank: idx, matchedItem: bisItem, matchedOption: opt, equippedEntry: eqMatch };
          }
          if (seenMatch && !bestAltSeen) {
            bestAltSeen = { altRank: idx, matchedItem: bisItem, matchedOption: opt, seenEntry: seenMatch };
          }
        }
      });

      const bisOption = effectiveOptions[0];
      const bisItem = ITEMS[bisOption.itemId];

      if (bisEquippedEntry) {
        autoCollected[s.id] = true;
        slotInfo[s.id] = { status: 'bis_equipped', matchedItem: bisItem, matchedOption: bisOption, equippedEntry: bisEquippedEntry, currentSlotEntry: currentSlotEntry || bisEquippedEntry };
      } else if (bisSeenEntry) {
        autoCollected[s.id] = true;
        slotInfo[s.id] = { status: 'bis_seen', matchedItem: bisItem, matchedOption: bisOption, seenEntry: bisSeenEntry, currentSlotEntry };
      } else if (bestAltEquipped) {
        slotInfo[s.id] = { status: 'alt_equipped', ...bestAltEquipped, currentSlotEntry: currentSlotEntry || bestAltEquipped.equippedEntry };
      } else if (bestAltSeen) {
        slotInfo[s.id] = { status: 'alt_seen', ...bestAltSeen, currentSlotEntry };
      } else if (currentSlotEntry) {
        slotInfo[s.id] = { status: 'other_equipped', currentSlotEntry };
      } else {
        slotInfo[s.id] = { status: 'none', currentSlotEntry: null };
      }
    }

    return { autoCollected, slotInfo, equippedBisItemIds, seenBisItemIds };
  }

  // =========================================================================
  // STATE
  // =========================================================================
  let active = false;
  let initialized = false;
  let timer = null;
  let uidCounter = 1;
  let lastAppliedPlanHash = null;
  let saving = false;

  let authState = {
    configured: false,
    authenticated: false,
    canEdit: false,
    via: null,
    battletag: null,
    characters: [],
  };
  let serverPlanning = {}; // { [slug]: { worn, seen, autoSlots, manual, collected, overrides, enchantOverrides, updatedAt, updatedBy } }
  let pendingChanges = {}; // { [slug]: { [slotId]: boolean } }
  let localPreviewOverrides = {}; // { [slug]: { [slotId]: itemId | null } } — non-owned local preview swaps
  let localPreviewEnchants = {}; // { [slug]: { [slotId]: enchantId | null } }

  const state = {
    subtab: 'guild', // 'characters' | 'master' | 'enchants' | 'guild'
    selectedCharFilter: 'all',
    hideCollectedChars: false,
    masterGroupMode: 'flat', // 'flat' | 'location'
    masterSearch: '',
    masterSourceType: 'all',
    masterLocation: 'all',
    masterChar: 'all',
    masterMyGearOnly: false,
    masterContestedWithMe: false,
    masterContestedOnly: false,
    masterHideCollected: false,
    masterSort: { key: 'needCount', dir: 'desc' },
    enchantMyOnly: false,
    enchantHideCollected: false,
    drawer: null, // { charId, slotId }
    roster: [],
  };

  const gState = {
    loading: false,
    error: '',
    lastRefreshedAt: null,
    minLevel: '50',
    guildInfo: null,
    allLiveMembers: [],
    members: [], // filtered live members
    partyIds: [],
    specOverrides: {}, // { [memberId]: specId }
    collectedOverrides: {}, // { [memberId]: { [slotId]: bool } }
    seenCache: {}, // { [memberId]: seenEquipment[] }
    rosterSearch: '',
    rosterRoleFilter: 'all',
    rosterClassFilter: 'all',
    rosterInPartyOnly: false,
    farmGroupMode: 'location', // 'location' | 'flat'
    farmSearch: '',
    farmSourceType: 'all',
    farmLocation: 'all',
    farmContestedOnly: false,
    farmHideCollected: true,
  };

  function makeId() {
    return `char_${Date.now().toString(36)}_${uidCounter++}`;
  }

  function createCharacter({
    name,
    slug = null,
    nickname = '',
    faction = null,
    classId,
    specId,
    isYou = false,
    overrides = {},
    enchantOverrides = {},
    collected = {},
    equipped = {},
    seenEquipment = [],
  }) {
    const cls = CLASSES[classId] || CLASSES.warrior;
    const resolvedSpecId = cls.specs[specId] ? specId : Object.keys(cls.specs)[0];
    const mergedSeen = mergeSeenEquipment(seenEquipment, equipped);
    return {
      id: makeId(),
      name: name || (isYou ? 'You' : cls.name),
      slug: slug || null,
      nickname: nickname || '',
      faction: normalizeFaction(faction),
      classId: cls.id,
      specId: resolvedSpecId,
      isYou: Boolean(isYou),
      overrides: { ...overrides },
      enchantOverrides: { ...enchantOverrides },
      collected: { ...collected },
      equipped: equipped && typeof equipped === 'object' ? { ...equipped } : {},
      seenEquipment: mergedSeen,
    };
  }

  function normalizeYou(roster) {
    const hasYou = roster.some((m) => m.isYou);
    let seenYou = false;
    return roster.map((m, i) => {
      const isYou = hasYou ? (m.isYou && !seenYou) : i === 0;
      if (isYou) seenYou = true;
      return createCharacter({ ...m, isYou });
    });
  }

  // =========================================================================
  // TOAST
  // =========================================================================
  let toastTimer = null;
  function showToast(msg) {
    const el = $('pl-toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  // =========================================================================
  // PERSISTENCE & SHAREABLE LINKS (#planning?plan=...)
  // =========================================================================
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        roster: state.roster,
        subtab: state.subtab,
        masterGroupMode: state.masterGroupMode,
      }));
    } catch { /* storage unavailable */ }
  }

  function saveGuildState() {
    try {
      localStorage.setItem(GUILD_STORAGE_KEY, JSON.stringify({
        minLevel: gState.minLevel,
        partyIds: gState.partyIds,
        specOverrides: gState.specOverrides,
        collectedOverrides: gState.collectedOverrides,
        farmGroupMode: gState.farmGroupMode,
        farmHideCollected: gState.farmHideCollected,
      }));
    } catch { /* storage unavailable */ }
  }

  function loadGuildPrefs() {
    try {
      const raw = localStorage.getItem(GUILD_STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p.minLevel) gState.minLevel = String(p.minLevel);
      if (Array.isArray(p.partyIds)) gState.partyIds = p.partyIds;
      if (p.specOverrides && typeof p.specOverrides === 'object') gState.specOverrides = p.specOverrides;
      if (p.collectedOverrides && typeof p.collectedOverrides === 'object') gState.collectedOverrides = p.collectedOverrides;
      if (p.farmGroupMode) gState.farmGroupMode = p.farmGroupMode;
      if (typeof p.farmHideCollected === 'boolean') gState.farmHideCollected = p.farmHideCollected;
    } catch { /* ignore corrupt cache */ }
  }

  function extractPlanParamFromHash() {
    const hash = location.hash || '';
    const idx = hash.indexOf('plan=');
    if (idx < 0) return null;
    return hash.slice(idx + 5).split('&')[0] || null;
  }

  function applySharedPlanFromHash() {
    const encoded = extractPlanParamFromHash();
    if (!encoded || encoded === lastAppliedPlanHash) return false;
    try {
      const json = decodeURIComponent(escape(atob(encoded)));
      const parsed = JSON.parse(json);
      if (Array.isArray(parsed.roster) && parsed.roster.length > 0) {
        state.roster = normalizeYou(parsed.roster);
        lastAppliedPlanHash = encoded;
        showToast('Loaded shared group BiS plan!');
        return true;
      }
    } catch { /* invalid base64/JSON */ }
    return false;
  }

  function loadInitialState() {
    if (applySharedPlanFromHash()) {
      state.subtab = 'characters';
      return;
    }

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.roster)) {
          state.roster = parsed.roster.length ? normalizeYou(parsed.roster) : [];
          if (parsed.masterGroupMode) state.masterGroupMode = parsed.masterGroupMode;
          return;
        }
      }
    } catch { /* ignore */ }

    state.roster = [];
  }

  function copyShareLink() {
    if (!state.roster.length) {
      showToast('Load a party or add at least one character before sharing.');
      return;
    }
    const compactRoster = state.roster.map((c) => ({
      name: c.name,
      slug: c.slug || undefined,
      classId: c.classId,
      specId: c.specId,
      isYou: c.isYou,
      overrides: c.overrides,
      enchantOverrides: c.enchantOverrides,
      collected: c.collected,
    }));
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify({ roster: compactRoster }))));
    lastAppliedPlanHash = encoded;
    const newHash = `#planning?plan=${encoded}`;
    const url = `${location.origin}${location.pathname}${newHash}`;
    history.replaceState(null, '', newHash);

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => showToast('Shareable plan link copied to clipboard!'),
        () => showToast('URL updated — copy from your browser address bar!'),
      );
    } else {
      showToast('URL updated — copy from your browser address bar!');
    }
  }

  // =========================================================================
  // DATA RESOLUTION HELPERS
  // =========================================================================
  function getSpecBis(char) {
    return filterBisForFaction(BIS_LISTS[`${char.classId}:${char.specId}`] || {}, activeFactionFor(char));
  }

  function getSlotLabelForChar(slotId, classId) {
    if (slotId === 'ranged') {
      const cls = CLASSES[classId];
      return cls ? cls.rangedLabel : 'Ranged / Relic';
    }
    const s = SLOTS.find((x) => x.id === slotId);
    return s ? s.label : slotId;
  }

  function resolveCharSlot(char, slotId) {
    const bis = getSpecBis(char);
    const slotDef = bis[slotId];
    if (!slotDef || !slotDef.options || slotDef.options.length === 0) {
      if (slotId === 'offHand') return { twoHanded: true, slotId };
      return null;
    }

    const overrideItemId = char.overrides[slotId];
    const selectedOpt = slotDef.options.find((o) => o.itemId === overrideItemId) || slotDef.options[0];
    const item = ITEMS[selectedOpt.itemId];
    const isSwapped = selectedOpt.itemId !== slotDef.options[0].itemId;

    const overrideEnchantId = char.enchantOverrides[slotId];
    const validEnchantIds = [slotDef.enchantId, ...(slotDef.altEnchantIds || [])].filter(Boolean);
    const activeEnchantId = validEnchantIds.includes(overrideEnchantId) ? overrideEnchantId : slotDef.enchantId;
    const enchant = activeEnchantId ? ENCHANTS[activeEnchantId] : null;

    return {
      twoHanded: false,
      slotId,
      slotDef,
      selectedOpt,
      item,
      isSwapped,
      enchant,
      collected: Boolean(char.collected[slotId]),
    };
  }

  function getCharProgress(char) {
    let total = 0;
    let done = 0;
    for (const s of SLOTS) {
      const r = resolveCharSlot(char, s.id);
      if (!r || r.twoHanded) continue;
      total++;
      if (r.collected) done++;
    }
    return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function getOrderedRoster() {
    const you = [];
    const others = [];
    for (const c of state.roster) {
      if (c.isYou) you.push(c);
      else others.push(c);
    }
    return [...you, ...others];
  }

  function getYouCharacter() {
    return state.roster.find((c) => c.isYou) || state.roster[0] || null;
  }

  function setYouCharacter(charId) {
    const target = state.roster.find((c) => c.id === charId);
    if (!target || target.isYou) return;
    for (const c of state.roster) c.isYou = c.id === charId;
    showToast(`${target.name} is now set as You`);
    renderAll();
  }

  function buildMasterCollectionMap() {
    const map = new Map();
    for (const char of getOrderedRoster()) {
      for (const s of SLOTS) {
        const resolved = resolveCharSlot(char, s.id);
        if (!resolved || resolved.twoHanded || !resolved.item) continue;
        const item = resolved.item;
        if (!map.has(item.id)) map.set(item.id, { item, entries: [] });
        map.get(item.id).entries.push({
          char,
          slotId: s.id,
          slotLabel: getSlotLabelForChar(s.id, char.classId),
          tier: resolved.selectedOpt.tier,
          enchant: resolved.enchant,
          collected: resolved.collected,
        });
      }
    }
    return map;
  }

  function buildEnchantsAggregation() {
    const map = new Map();
    for (const char of getOrderedRoster()) {
      if (state.enchantMyOnly && !char.isYou) continue;
      for (const s of SLOTS) {
        const resolved = resolveCharSlot(char, s.id);
        if (!resolved || resolved.twoHanded || !resolved.enchant) continue;
        if (state.enchantHideCollected && resolved.collected) continue;
        const enc = resolved.enchant;
        if (!map.has(enc.id)) map.set(enc.id, { enchant: enc, entries: [] });
        map.get(enc.id).entries.push({
          char,
          slotId: s.id,
          slotLabel: getSlotLabelForChar(s.id, char.classId),
          item: resolved.item,
          collected: resolved.collected,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const aYou = a.entries.some((e) => e.char.isYou && !e.collected) ? 0 : 1;
      const bYou = b.entries.some((e) => e.char.isYou && !e.collected) ? 0 : 1;
      return aYou - bYou || b.entries.length - a.entries.length || a.enchant.name.localeCompare(b.enchant.name);
    });
  }

  function parseUndermineRealsCost(item) {
    if (item.sourceType !== 'vendor') return 0;
    const match = /(\d+)\s+Tarnished Undermine Real/i.exec(`${item.location || ''} ${item.droppedBy || ''}`);
    return match ? parseInt(match[1], 10) : 0;
  }

  // =========================================================================
  // LIVE TRACKER DATA INTEGRATION (existing /api/players + /api/gear)
  // =========================================================================
  function defaultSpecForRole(classId, roleObj) {
    const cls = CLASSES[classId];
    if (!cls) return null;
    const specs = Object.values(cls.specs);
    if (roleObj && roleObj.primary) {
      const p = roleObj.primary;
      if (p === 'tank') {
        const found = specs.find((s) => s.role === 'tank');
        if (found) return found.id;
      } else if (p === 'healer') {
        const found = specs.find((s) => s.role === 'healer');
        if (found) return found.id;
      } else if (p === 'dps') {
        const found = specs.find((s) => s.role !== 'tank' && s.role !== 'healer');
        if (found) return found.id;
      }
    }
    return specs[0].id;
  }

  function refreshMemberEquipmentAnalysis(member) {
    member.seenEquipment = mergeSeenEquipment(member.seenEquipment, member.equipped);
    const analysis = analyzeCharacterEquipment(
      member.classId,
      member.specId,
      member.equipped,
      member.seenEquipment,
      activeFactionFor(member),
      member.overrides,
    );
    member.autoCollected = analysis.autoCollected;
    member.slotMatchInfo = analysis.slotInfo;
    member.equippedBisItemIds = analysis.equippedBisItemIds;
    member.seenBisItemIds = analysis.seenBisItemIds;
    return member;
  }

  function isSlotCollectedForMember(member, slotId) {
    if (member.collected && typeof member.collected[slotId] === 'boolean') {
      return member.collected[slotId];
    }
    return Boolean(member.autoCollected && member.autoCollected[slotId]);
  }

  function getMemberProgress(member) {
    const bis = getSpecBis(member);
    let total = 0;
    let done = 0;
    for (const s of SLOTS) {
      const slotDef = bis[s.id];
      if (!slotDef || !slotDef.options || slotDef.options.length === 0) continue;
      total++;
      if (isSlotCollectedForMember(member, s.id)) done++;
    }
    return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function buildPartyLootMap(partyMembers) {
    const map = new Map();
    for (const member of partyMembers) {
      const bis = getSpecBis(member);
      for (const s of SLOTS) {
        const slotDef = bis[s.id];
        if (!slotDef || !slotDef.options || slotDef.options.length === 0) continue;
        const overrideItemId = member.overrides && member.overrides[s.id];
        const selectedOpt = slotDef.options.find((o) => o.itemId === overrideItemId) || slotDef.options[0];
        const item = ITEMS[selectedOpt.itemId];
        if (!item) continue;
        const isSwapped = selectedOpt.itemId !== slotDef.options[0].itemId;
        const overrideEncId = member.enchantOverrides && member.enchantOverrides[s.id];
        const validEncIds = [slotDef.enchantId, ...(slotDef.altEnchantIds || [])].filter(Boolean);
        const activeEncId = validEncIds.includes(overrideEncId) ? overrideEncId : slotDef.enchantId;
        const enchant = activeEncId ? ENCHANTS[activeEncId] : null;
        const collected = isSlotCollectedForMember(member, s.id);
        const slotLabel = s.id === 'ranged' ? CLASSES[member.classId].rangedLabel : s.label;
        const matchInfo = (member.slotMatchInfo && member.slotMatchInfo[s.id]) || null;

        if (!map.has(item.id)) map.set(item.id, { item, entries: [] });
        map.get(item.id).entries.push({
          member,
          slotId: s.id,
          slotLabel,
          enchant,
          collected,
          isSwapped,
          fromEquipment: Boolean(member.autoCollected && member.autoCollected[s.id]),
          matchInfo,
        });
      }
    }
    return map;
  }

  function loadPendingChanges() {
    try {
      const raw = sessionStorage.getItem(PENDING_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pendingChanges = parsed;
    } catch { /* ignore */ }
  }

  function persistPendingChanges() {
    try {
      if (pendingCount() > 0) sessionStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(pendingChanges));
      else sessionStorage.removeItem(PENDING_STORAGE_KEY);
    } catch { /* ignore */ }
  }

  function pendingCount() {
    let n = 0;
    for (const slots of Object.values(pendingChanges)) {
      if (slots && typeof slots === 'object') n += Object.keys(slots).length;
    }
    return n;
  }

  function isSlotDirty(slug, slotId) {
    return Boolean(slug && pendingChanges[slug] && slotId in pendingChanges[slug]);
  }

  function serverBaselineFor(slug, slotId, autoCollected) {
    const sp = slug ? serverPlanning[slug] : null;
    if (sp?.manual && typeof sp.manual[slotId] === 'boolean') return sp.manual[slotId];
    return Boolean(autoCollected && autoCollected[slotId]);
  }

  function setTrackedSlotCollected(slug, slotId, nextVal, autoCollected) {
    if (!slug) return;
    const baseline = serverBaselineFor(slug, slotId, autoCollected);
    if (nextVal === baseline) {
      if (pendingChanges[slug]) {
        delete pendingChanges[slug][slotId];
        if (!Object.keys(pendingChanges[slug]).length) delete pendingChanges[slug];
      }
    } else {
      if (!pendingChanges[slug]) pendingChanges[slug] = {};
      pendingChanges[slug][slotId] = nextVal;
    }
    persistPendingChanges();

    // Sync live UI state across both Party Builder and BiS Planner views
    for (const m of gState.allLiveMembers) {
      if (m.slug === slug) m.collected[slotId] = nextVal;
    }
    for (const c of state.roster) {
      if (c.slug === slug) c.collected[slotId] = nextVal;
    }
  }

  function canSaveOverridesFor(slug) {
    return Boolean(
      slug
      && authState.authenticated
      && authState.via === 'bnet'
      && Array.isArray(authState.characters)
      && authState.characters.includes(slug),
    );
  }

  function effectiveOverridesFor(slug, kind) {
    const base = (slug && serverPlanning[slug]?.[kind]) || {};
    const localMap = kind === 'overrides' ? localPreviewOverrides : localPreviewEnchants;
    const local = (slug && localMap[slug]) || {};
    const out = { ...base };
    for (const [k, v] of Object.entries(local)) {
      if (v) out[k] = v;
      else delete out[k];
    }
    return out;
  }

  function applyServerStateToMember(member) {
    const sp = serverPlanning[member.slug];
    member.overrides = { ...(sp?.overrides || {}) };
    member.enchantOverrides = { ...(sp?.enchantOverrides || {}) };
    refreshMemberEquipmentAnalysis(member);
    const next = {};
    if (sp?.manual) {
      for (const [k, v] of Object.entries(sp.manual)) next[k] = Boolean(v);
    }
    const pend = pendingChanges[member.slug];
    if (pend) {
      for (const [k, v] of Object.entries(pend)) next[k] = Boolean(v);
    }
    member.collected = next;
  }

  async function saveOverridesToServer(slug, payload, successMsg) {
    try {
      const res = await api('/api/planning/overrides', {
        method: 'POST',
        body: { slug, ...payload },
      });
      if (res.characters && typeof res.characters === 'object') {
        serverPlanning = res.characters;
      }
      if (payload.overrides && localPreviewOverrides[slug]) {
        for (const slotId of Object.keys(payload.overrides)) delete localPreviewOverrides[slug][slotId];
      }
      if (payload.enchantOverrides && localPreviewEnchants[slug]) {
        for (const slotId of Object.keys(payload.enchantOverrides)) delete localPreviewEnchants[slug][slotId];
      }
      for (const m of gState.allLiveMembers) {
        if (m.slug === slug) applyServerStateToMember(m);
      }
      syncLiveEquipmentIntoPlannerRoster();
      if (successMsg) showToast(successMsg);
      renderAll();
      return true;
    } catch (err) {
      if (err.status === 401) {
        authState.authenticated = false;
        authState.canEdit = false;
        authState.via = null;
        authState.characters = [];
      }
      for (const m of gState.allLiveMembers) {
        if (m.slug === slug) applyServerStateToMember(m);
      }
      syncLiveEquipmentIntoPlannerRoster();
      showToast(err.message || 'Could not save gear swap');
      renderAll();
      return false;
    }
  }

  function discardPendingChanges() {
    pendingChanges = {};
    persistPendingChanges();
    for (const m of gState.allLiveMembers) applyServerStateToMember(m);
    syncLiveEquipmentIntoPlannerRoster();
    showToast('Discarded unsaved gear check-offs');
    renderAll();
  }

  async function savePendingChangesToServer() {
    const count = pendingCount();
    if (!count || saving) return;
    if (!authState.canEdit) {
      persistPendingChanges();
      location.href = window.WF.account ? window.WF.account.loginHref('planning') : '/api/auth/bnet/login?return=planning';
      return;
    }
    saving = true;
    renderHeaderAndBadges(buildMasterCollectionMap());
    try {
      const res = await api('/api/planning/collected', {
        method: 'POST',
        body: { changes: pendingChanges },
      });
      if (res.characters && typeof res.characters === 'object') {
        serverPlanning = res.characters;
      }
      pendingChanges = {};
      persistPendingChanges();
      for (const m of gState.allLiveMembers) applyServerStateToMember(m);
      syncLiveEquipmentIntoPlannerRoster();
      showToast(`Saved ${res.saved || count} gear check-off${(res.saved || count) === 1 ? '' : 's'} for the guild!`);
    } catch (err) {
      showToast(err.message || 'Could not save gear check-offs');
      if (err.status === 401) {
        authState.authenticated = false;
        authState.canEdit = false;
      }
    } finally {
      saving = false;
      renderAll();
    }
  }

  // Sign-in lives in the page header (account.js); this tab follows it.
  function setAuthState(res) {
    authState = {
      configured: Boolean(res.configured),
      authenticated: Boolean(res.authenticated),
      canEdit: Boolean(res.canEdit),
      via: res.via || null,
      battletag: res.battletag || null,
      characters: Array.isArray(res.characters) ? res.characters : [],
    };
  }

  async function loadAuthState() {
    try {
      if (window.WF.account) { await window.WF.account.ready; setAuthState(window.WF.account.state); }
      else setAuthState(await api('/api/auth/bnet/me'));
    } catch { /* keep defaults */ }
  }
  window.WF.account?.onChange((m) => {
    setAuthState(m);
    defaultPartyToMine();
    if (initialized && active) renderAll();
  });

  // Signed in with an empty party: start Party Builder with your main (or first character on the
  // roster), once per visit; "Load Party" then pins it as ★ YOU.
  let partyDefaulted = false;
  function defaultPartyToMine() {
    if (partyDefaulted || gState.partyIds.length || !authState.characters.length || !gState.members.length) return;
    const ids = new Set(gState.members.map((m) => m.id));
    const pick = authState.characters.map((slug) => `slug:${slug}`).find((id) => ids.has(id));
    partyDefaulted = true;
    if (pick) { gState.partyIds = [pick]; saveGuildState(); }
  }

  function handleAuthReturnParam() {
    const hash = location.hash || '';
    const m = /[?&]auth=([a-z_]+)/.exec(hash);
    if (!m) return;
    const status = m[1];
    history.replaceState(null, '', '#planning');
    if (status === 'ok') {
      const n = pendingCount();
      showToast(n > 0
        ? `Signed in with Battle.net! Click Save Changes (${n}) to confirm your check-offs.`
        : 'Signed in with Battle.net — you can now save gear check-offs for the guild!');
    } else if (status === 'not_in_guild') {
      showToast('Signed in with Battle.net, but no character on your account was found in this guild.');
    } else if (status === 'denied') {
      showToast('Battle.net sign-in was cancelled.');
    } else if (status === 'unconfigured') {
      showToast('Battle.net OAuth is not configured on this server yet.');
    } else {
      showToast('Battle.net sign-in failed. Please try again.');
    }
  }

  function buildMembersFromTracker(playersRes, gearRes, planningRes) {
    const gearBySlug = new Map();
    const gearItems = (gearRes && gearRes.items) || {};
    for (const gc of (gearRes && gearRes.characters) || []) {
      gearBySlug.set(gc.slug, gc);
    }
    const planChars = (planningRes && planningRes.characters) || {};

    const out = [];
    for (const p of (playersRes && playersRes.players) || []) {
      const d = p.data || {};
      const gc = gearBySlug.get(p.slug) || null;
      const sp = planChars[p.slug] || null;
      const rawClass = String(d.className || gc?.className || '').toLowerCase();
      if (!CLASSES[rawClass]) continue;

      const memberId = `slug:${p.slug}`;
      let specId = gState.specOverrides[memberId] || null;
      if (!specId && gc && gc.spec && gc.spec.includes(':')) {
        const parsedSpec = gc.spec.split(':')[1];
        if (CLASSES[rawClass].specs[parsedSpec]) specId = parsedSpec;
      }
      if (!specId || !CLASSES[rawClass].specs[specId]) {
        specId = defaultSpecForRole(rawClass, p.role);
      }

      const equipped = {};
      const incomingSeen = [];
      if (gc && Array.isArray(gc.slots)) {
        for (const sl of gc.slots) {
          if (sl.eq && sl.eq.id) {
            const info = gearItems[sl.eq.id];
            equipped[sl.s] = {
              itemId: sl.eq.id,
              name: sl.eq.n || info?.n || `Item ${sl.eq.id}`,
              quality: sl.eq.q || info?.q || 'rare',
              ilvl: sl.eq.il || null,
              slot: sl.s,
            };
          }
          if (sl.has && sl.bis) {
            const bisInfo = gearItems[sl.bis];
            incomingSeen.push({
              itemId: sl.bis,
              name: bisInfo?.n || '',
              quality: bisInfo?.q || 'rare',
              slot: sl.s,
            });
          }
        }
      }
      // Full worn gear & permanent seen item IDs from /api/planning
      if (sp && Array.isArray(sp.worn)) {
        for (const w of sp.worn) {
          const slotId = BLIZZ_TO_SLOT[w.s];
          if (slotId && !equipped[slotId]) {
            const info = gearItems[w.id];
            equipped[slotId] = {
              itemId: w.id,
              name: w.n || info?.n || `Item ${w.id}`,
              quality: w.q || info?.q || 'rare',
              slot: slotId,
            };
          }
        }
      }
      if (sp && Array.isArray(sp.seen)) {
        for (const seenId of sp.seen) {
          if (Number.isInteger(Number(seenId))) incomingSeen.push({ itemId: Number(seenId) });
        }
      }

      const fullName = `${d.name || p.firstName || ''} ${d.surname || p.surname || ''}`.trim() || p.slug;
      const seenEquipment = mergeSeenEquipment(gState.seenCache[memberId], equipped, incomingSeen);
      gState.seenCache[memberId] = seenEquipment;

      const memberFaction = normalizeFaction(d.factionType || d.faction || playersRes?.guild?.factionType || playersRes?.guild?.faction);
      const member = {
        id: memberId,
        slug: p.slug,
        name: fullName,
        nickname: p.nickname || '',
        faction: memberFaction,
        level: d.level ?? gc?.level ?? 0,
        rank: p.rank,
        rankName: p.rankName || '',
        inGuild: Boolean(p.inGuild),
        classId: rawClass,
        specId,
        specFrom: gc?.specFrom || null,
        equipped,
        seenEquipment,
        equipmentSynced: Boolean(gc || (sp && (sp.worn?.length || sp.seen?.length))),
        overrides: {},
        enchantOverrides: {},
        collected: {},
      };
      applyServerStateToMember(member);
      out.push(member);
    }

    out.sort((a, b) => b.level - a.level || (a.rank ?? 99) - (b.rank ?? 99) || a.name.localeCompare(b.name));
    return out;
  }

  function applyLiveMinLevelFilter() {
    const minLvl = Number(gState.minLevel) || 0;
    gState.members = gState.allLiveMembers.filter((m) => m.level >= minLvl);
    // Keep party selections that are still visible (or preserve in case user raises/lowers minLevel)
    const allIds = new Set(gState.allLiveMembers.map((m) => m.id));
    gState.partyIds = gState.partyIds.filter((id) => allIds.has(id));
  }

  /** Syncs live tracker equipment and server-saved check-offs into linked planner roster characters. */
  function syncLiveEquipmentIntoPlannerRoster() {
    if (!gState.allLiveMembers.length) return;
    const bySlug = new Map(gState.allLiveMembers.map((m) => [m.slug, m]));
    const byName = new Map(gState.allLiveMembers.map((m) => [m.name.toLowerCase(), m]));
    for (const c of state.roster) {
      const live = (c.slug && bySlug.get(c.slug)) || byName.get(c.name.toLowerCase());
      if (!live) continue;
      if (!c.slug) c.slug = live.slug;
      if (!c.nickname && live.nickname) c.nickname = live.nickname;
      if (!c.faction && live.faction) c.faction = live.faction;
      if (live.equipmentSynced) {
        c.equipped = { ...live.equipped };
        c.seenEquipment = mergeSeenEquipment(c.seenEquipment, live.equipped, live.seenEquipment);
      }
      if (c.classId === live.classId && c.specId === live.specId) {
        c.overrides = effectiveOverridesFor(c.slug, 'overrides');
        c.enchantOverrides = effectiveOverridesFor(c.slug, 'enchantOverrides');
      }
      // Merge auto-detected BiS (from worn + permanent seenIds, respecting target overrides) + manual + pending
      const analysis = analyzeCharacterEquipment(c.classId, c.specId, c.equipped, c.seenEquipment, activeFactionFor(c), c.overrides);
      const sp = serverPlanning[c.slug];
      const merged = { ...analysis.autoCollected };
      if (sp?.manual) {
        for (const [slotId, val] of Object.entries(sp.manual)) {
          if (val) merged[slotId] = true;
          else delete merged[slotId];
        }
      }
      const pend = pendingChanges[c.slug];
      if (pend) {
        for (const [slotId, val] of Object.entries(pend)) {
          if (val) merged[slotId] = true;
          else delete merged[slotId];
        }
      }
      c.collected = merged;
    }
  }

  // fresh: the timed poll and the Refresh button always ask the server; opening the tab may reuse
  // data under 15 s old (shared cache in common.js).
  async function refreshTrackerData({ toast = false, fresh = toast } = {}) {
    gState.loading = true;
    gState.error = '';
    if (initialized && active && state.subtab === 'guild') renderGuildView();
    try {
      const [playersRes, gearRes, planningRes] = await Promise.all([
        api('/api/players', { fresh }),
        api('/api/gear', { fresh }),
        api('/api/planning', { fresh }).catch(() => ({ characters: {} })),
      ]);
      serverPlanning = (planningRes && planningRes.characters) || {};
      const g = playersRes.guild;
      const allMembers = buildMembersFromTracker(playersRes, gearRes, planningRes);
      const syncedCount = allMembers.filter((m) => m.equipmentSynced).length;

      gState.allLiveMembers = allMembers;
      gState.lastRefreshedAt = Date.now();
      gState.guildInfo = g ? {
        name: g.name,
        region: g.region || 'us',
        faction: g.faction || '',
        factionType: normalizeFaction(g.factionType || g.faction),
        ruleset: g.ruleset || 'WoW Forever',
        totalCount: allMembers.length,
        syncedCount,
      } : {
        name: 'Tracked Roster',
        region: 'us',
        faction: '',
        factionType: null,
        ruleset: 'WoW Forever',
        totalCount: allMembers.length,
        syncedCount,
      };
      // If default 50+ hides everyone (e.g. leveling guild), automatically show all levels
      if (allMembers.length > 0 && allMembers.every((m) => m.level < (Number(gState.minLevel) || 0))) {
        gState.minLevel = '10';
      }
      applyLiveMinLevelFilter();
      defaultPartyToMine();
      syncLiveEquipmentIntoPlannerRoster();
      if (toast) showToast(`Refreshed ${allMembers.length} tracked characters (${syncedCount} with synced gear)`);
    } catch (err) {
      gState.error = `Couldn't load tracker data (${err.message})`;
    } finally {
      gState.loading = false;
      if (initialized && active) renderAll();
    }
  }

  // =========================================================================
  // RENDERING — HEADER, SUBTABS & ROSTER PANEL
  // =========================================================================
  function formatPhaseLabel(phase) {
    const p = String(phase || 'pre-raid').toLowerCase();
    if (p === 'pre-raid') return 'Pre-Raid';
    if (p === 'pre-raid-realistic') return 'Pre-Raid Realistic';
    return p.split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : '')).join(' ');
  }

  function renderHeaderAndBadges(masterMap) {
    if (BIS_META) {
      const when = BIS_META.scrapedAt ? ` · Updated ${new Date(BIS_META.scrapedAt).toLocaleDateString()}` : '';
      const srcLabel = BIS_META.secondarySource ? 'wowtbc.gg + Wowhead' : 'wowtbc.gg';
      const fac = getGuildFaction();
      const facLabel = fac ? ` · ${fac[0].toUpperCase() + fac.slice(1)}` : '';
      $('pl-subtitle').textContent = `${formatPhaseLabel(BIS_META.phase)} (${srcLabel})${facLabel} · All ${BIS_META.specCount} Specs · Enchants & Group Loot Aggregator${when}`;
    }

    $('pl-badge-chars').textContent = String(state.roster.length);
    $('pl-badge-master').textContent = String(masterMap.size);

    let contested = 0;
    for (const group of masterMap.values()) {
      if (new Set(group.entries.map((e) => e.char.id)).size > 1) contested++;
    }
    const cBadge = $('pl-badge-contested');
    cBadge.hidden = contested === 0;
    cBadge.textContent = `${contested} contested`;

    let totalEnchants = 0;
    for (const char of state.roster) {
      for (const s of SLOTS) {
        const r = resolveCharSlot(char, s.id);
        if (r && !r.twoHanded && r.enchant) totalEnchants++;
      }
    }
    $('pl-badge-enchants').textContent = String(totalEnchants);

    const gBadge = $('pl-badge-guild');
    if (gState.members.length > 0) {
      gBadge.textContent = gState.partyIds.length > 0 ? `${gState.partyIds.length}/${gState.members.length}` : String(gState.members.length);
      gBadge.hidden = false;
    } else {
      gBadge.hidden = true;
    }

    for (const btn of document.querySelectorAll('.pl-subtab')) {
      const on = btn.dataset.plTab === state.subtab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
    }
    const isGuild = state.subtab === 'guild';
    $('pl-roster-panel').hidden = isGuild;
    $('pl-view-characters').hidden = state.subtab !== 'characters';
    $('pl-view-master').hidden = state.subtab !== 'master';
    $('pl-view-enchants').hidden = state.subtab !== 'enchants';
    $('pl-view-guild').hidden = !isGuild;

    // Auth bar & Save Changes / Discard buttons
    const authBar = $('pl-auth-bar');
    if (authBar) {
      if (authState.via === 'admin') {
        const tip = authState.characters.length
          ? `Signed in via Battle.net (${authState.characters.join(', ')})`
          : 'Signed in as Admin';
        authBar.replaceChildren(
          h('span.pl-user-pill', { title: tip }, h('span.pl-user-dot', { 'aria-hidden': 'true' }), authState.battletag || 'Guild Member'),
          authState.via === 'bnet' ? h('button.btn.small.ghost', {
            type: 'button',
            onclick: async () => {
              try {
                await api('/api/auth/bnet/logout', { method: 'POST' });
                authState = { ...authState, authenticated: false, canEdit: false, via: null, battletag: null, characters: [] };
                showToast('Signed out of Battle.net');
                renderAll();
              } catch (err) {
                showToast(err.message || 'Sign-out failed');
              }
            },
          }, 'Sign out') : null,
        );
      } else {
        authBar.replaceChildren();
      }
    }

    const pCount = pendingCount();
    const saveBtn = $('pl-save');
    const discardBtn = $('pl-discard');
    if (saveBtn && discardBtn) {
      saveBtn.hidden = pCount === 0;
      discardBtn.hidden = pCount === 0 || saving;
      saveBtn.disabled = saving;
      if (saving) saveBtn.textContent = 'Saving…';
      else if (authState.canEdit) saveBtn.textContent = `Save Changes (${pCount})`;
      else saveBtn.textContent = `Sign in to Save (${pCount})`;
    }
  }

  function renderRoster() {
    const grid = $('pl-roster-grid');
    if (!state.roster.length) {
      grid.replaceChildren(h('p.card-sub.pl-grid-span', 'No characters in your plan yet — pick your guildies in Party Builder or click + Add Member.'));
      return;
    }
    grid.replaceChildren(...state.roster.map((char) => {
      const { cls, spec } = getClassSpec(char.classId, char.specId);
      const role = ROLES[spec.role];
      const prog = getCharProgress(char);

      const classSel = h('select.pl-select', {
        'aria-label': 'Class',
        onchange: (e) => {
          char.classId = e.target.value;
          char.specId = Object.keys(CLASSES[char.classId].specs)[0];
          char.overrides = {};
          char.enchantOverrides = {};
          char.collected = {};
          renderAll();
        },
      }, getAllowedClasses(char.classId).map((c) => h('option', { value: c.id }, c.name)));
      classSel.value = char.classId;

      const specSel = h('select.pl-select', {
        'aria-label': 'Specialization',
        onchange: (e) => {
          char.specId = e.target.value;
          char.overrides = {};
          char.enchantOverrides = {};
          renderAll();
        },
      }, Object.values(cls.specs).map((sp) => h('option', { value: sp.id }, sp.name)));
      specSel.value = char.specId;

      const nameInput = h('input.pl-roster-name', {
        type: 'text',
        value: char.name,
        maxlength: '40',
        'aria-label': 'Character name',
        onchange: (e) => {
          char.name = e.target.value.trim() || (char.isYou ? 'You' : cls.name);
          renderAll();
        },
      });

      return h(`div.pl-roster-card${char.isYou ? '.is-you' : ''}`, { style: { '--class': cls.color } },
        h('div.pl-roster-top',
          h(`button.pl-you-btn${char.isYou ? '.on' : ''}`, {
            type: 'button',
            'aria-pressed': String(char.isYou),
            title: char.isYou ? 'Currently selected as You' : `Set ${char.name} as You`,
            onclick: () => setYouCharacter(char.id),
          }, char.isYou ? '★ YOU' : 'Set You'),
          nameInput,
          h('button.pl-rm-btn', {
            type: 'button',
            title: `Remove ${char.name} from group`,
            'aria-label': `Remove ${char.name}`,
            onclick: () => {
              state.roster = state.roster.filter((c) => c.id !== char.id);
              if (state.roster.length && !state.roster.some((c) => c.isYou)) state.roster[0].isYou = true;
              showToast(`Removed ${char.name} from group`);
              renderAll();
            },
          }, '×'),
        ),
        h('div.pl-roster-selects', classSel, specSel),
        h('div.pl-roster-foot',
          h('span.pl-role', { style: { color: role.color } }, `${role.icon} ${role.label}`),
          h('div.pl-mini-prog', { title: `${prog.done} of ${prog.total} slots collected` },
            h('div.pl-mini-bar', h('div.pl-mini-fill', { style: { width: `${prog.pct}%` } })),
            h('span', `${prog.done}/${prog.total}`),
          ),
        ),
      );
    }));
  }

  // =========================================================================
  // RENDERING — SUB-TAB 1: CHARACTER BIS TABLES
  // =========================================================================
  function renderCharacterTables(masterMap) {
    if (state.selectedCharFilter !== 'all' && !state.roster.some((c) => c.id === state.selectedCharFilter)) {
      state.selectedCharFilter = 'all';
    }
    const ordered = getOrderedRoster();

    $('pl-char-pills').replaceChildren(
      h(`button.pl-pill${state.selectedCharFilter === 'all' ? '.active' : ''}`, {
        type: 'button',
        onclick: () => { state.selectedCharFilter = 'all'; renderAll(); },
      }, `All Characters (${ordered.length})`),
      ...ordered.map((c) => {
        const { cls, spec } = getClassSpec(c.classId, c.specId);
        return h(`button.pl-pill${state.selectedCharFilter === c.id ? '.active' : ''}`, {
          type: 'button',
          onclick: () => { state.selectedCharFilter = c.id; renderAll(); },
        },
          h('span.pl-dot', { style: { background: cls.color } }),
          h('span', `${c.isYou ? '★ ' : ''}${c.name}${c.isYou ? ' (You)' : ''}`),
          h('span.pl-pill-sub', spec.name),
        );
      }),
    );

    $('pl-hide-collected-chars').checked = state.hideCollectedChars;

    const visible = state.selectedCharFilter === 'all'
      ? ordered
      : ordered.filter((c) => c.id === state.selectedCharFilter);

    if (!visible.length) {
      $('pl-char-tables').replaceChildren(h('section.card.pl-empty-box',
        h('h3', 'No characters in your BiS plan yet'),
        h('p.card-sub', 'Select guildies in Party Builder and click "Load Party into BiS Planner →", or add a character manually above.'),
      ));
      return;
    }

    $('pl-char-tables').replaceChildren(...visible.map((c) => renderSingleCharacterCard(c, masterMap)));
  }

  function renderSingleCharacterCard(char, masterMap) {
    const { cls, spec } = getClassSpec(char.classId, char.specId);
    const role = ROLES[spec.role];
    const prog = getCharProgress(char);
    const equipAnalysis = analyzeCharacterEquipment(char.classId, char.specId, char.equipped, char.seenEquipment, activeFactionFor(char), char.overrides);

    const rows = [];
    for (const s of SLOTS) {
      const resolved = resolveCharSlot(char, s.id);
      if (!resolved) continue;
      const slotLabel = getSlotLabelForChar(s.id, char.classId);

      if (resolved.twoHanded) {
        if (state.hideCollectedChars) continue;
        rows.push(h('tr',
          h('td.pl-col-check'),
          h('td.pl-col-slot', h('span.pl-slot-lbl', slotLabel)),
          h('td', { colspan: '4' }, h('span.pl-2h-note', 'Occupied by Two-Handed Main Hand weapon')),
        ));
        continue;
      }

      if (state.hideCollectedChars && resolved.collected) continue;

      const { item, selectedOpt, isSwapped, enchant, slotDef, collected } = resolved;
      if (!item) continue;
      const srcMeta = SOURCE_TYPES[item.sourceType] || SOURCE_TYPES.dungeon;
      const tierMeta = TIER_META[selectedOpt.tier] || TIER_META.bis;
      const slotMatch = equipAnalysis.slotInfo[s.id];

      let equipBadge = null;
      let wearingLine = null;
      if (equipAnalysis.equippedBisItemIds.has(item.id)) {
        equipBadge = h('span.pl-eq-badge.pl-eq-wear', { title: 'Currently equipped in-game' }, '⚔ Wearing');
      } else if (equipAnalysis.seenBisItemIds.has(item.id)) {
        const curNote = slotMatch?.currentSlotEntry?.name ? ` (currently wearing ${slotMatch.currentSlotEntry.name})` : '';
        equipBadge = h('span.pl-eq-badge.pl-eq-seen', { title: `Previously seen equipped in-game${curNote}` }, '✓ Seen Equipped');
      }

      if (slotMatch?.status === 'alt_equipped' && slotMatch.matchedItem && slotMatch.matchedItem.id !== item.id) {
        const delta = extractShortDelta(slotMatch.matchedOption?.note);
        wearingLine = h('div.pl-wearing.pl-wearing-alt',
          h('div',
            `⚔ Wearing Alt #${slotMatch.altRank}: `,
            h(`strong.g-name.q-${slotMatch.matchedItem.quality}`, slotMatch.matchedItem.name),
            delta ? h('span', ` (${delta})`) : null),
          slotMatch.matchedItem.stats ? h('div.pl-wearing-stats', slotMatch.matchedItem.stats) : null,
        );
      } else if (slotMatch?.status === 'alt_seen' && slotMatch.matchedItem && slotMatch.matchedItem.id !== item.id) {
        const delta = extractShortDelta(slotMatch.matchedOption?.note);
        wearingLine = h('div.pl-wearing.pl-wearing-seen',
          h('div',
            `✓ Seen Alt #${slotMatch.altRank}: `,
            h(`strong.g-name.q-${slotMatch.matchedItem.quality}`, slotMatch.matchedItem.name),
            delta ? h('span', ` (${delta})`) : null),
          slotMatch.matchedItem.stats ? h('div.pl-wearing-stats', slotMatch.matchedItem.stats) : null,
        );
      } else if (slotMatch?.currentSlotEntry?.name && !equipAnalysis.equippedBisItemIds.has(item.id)) {
        const wornStats = getWornStats(slotMatch.currentSlotEntry);
        wearingLine = h('div.pl-wearing',
          h('div',
            'Currently wearing: ',
            h(`span.g-name.q-${slotMatch.currentSlotEntry.quality || 'rare'}`, slotMatch.currentSlotEntry.name)),
          wornStats ? h('div.pl-wearing-stats', wornStats) : null,
        );
      }

      const demand = masterMap.get(item.id);
      const otherNeeders = demand
        ? Array.from(new Map(demand.entries.filter((e) => e.char.id !== char.id).map((e) => [e.char.id, e.char])).values())
        : [];
      const altCount = Math.max(0, slotDef.options.length - 1);

      const dirty = isSlotDirty(char.slug, s.id);
      const cb = h(`input.pl-check${dirty ? '.pl-dirty' : ''}`, {
        type: 'checkbox',
        checked: collected,
        'aria-label': `Mark ${item.name} collected for ${char.name}`,
        onclick: (e) => {
          e.stopPropagation();
          const nextVal = e.target.checked;
          char.collected[s.id] = nextVal;
          if (char.slug) setTrackedSlotCollected(char.slug, s.id, nextVal, equipAnalysis.autoCollected);
          renderAll();
        },
      });

      rows.push(h(`tr.pl-click-row${collected ? '.pl-collected' : ''}`, {
        onclick: (e) => {
          if (e.target.closest('input, a')) return;
          openAlternativesDrawer(char.id, s.id);
        },
      },
        h('td.pl-col-check', { onclick: (e) => e.stopPropagation() }, cb),
        h('td.pl-col-slot', h('span.pl-slot-lbl',
          slotLabel,
          s.foreverNew ? h('span.pl-forever-tag', { title: 'Necklaces can be enchanted in WoW Forever!' }, 'New Ench') : null,
        )),
        h('td.pl-item-cell',
          h('div.pl-item-top',
            h(`span.pl-item-name.g-name.q-${item.quality}`, item.name),
            h(`span.pl-tier.pl-tier-${selectedOpt.tier}`, tierMeta.short),
            isPvpOption(item, selectedOpt) ? h('span.pl-pvp-tag', { title: 'PvP / Battleground optional alternative' }, 'PvP') : null,
            isSwapped ? h('span.pl-swap-tag', 'Swapped') : null,
            equipBadge,
            otherNeeders.length > 0 ? h('span.pl-contested', { title: `Also wanted by: ${otherNeeders.map((x) => x.name).join(', ')}` }, `⚡ ${otherNeeders.length + 1}× Contested`) : null,
          ),
          renderStatLine(item.stats),
          wearingLine,
        ),
        h('td.pl-src-cell',
          h('div.pl-src-top',
            h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`),
            h('span.pl-src-loc', item.location),
          ),
          h('div.pl-src-drop', item.droppedBy),
        ),
        h('td.pl-ench-cell', enchant ? [
          h('div.pl-ench-name', h('span', enchant.name), enchant.foreverNew ? h('span.pl-forever-tag', 'Forever') : null),
          h('div.pl-ench-stats', enchant.stats),
        ] : h('span.muted', '—')),
        h('td.pl-col-opt', h('button.pl-alts-btn', {
          type: 'button',
          onclick: (e) => { e.stopPropagation(); openAlternativesDrawer(char.id, s.id); },
        }, altCount > 0 ? `${altCount} alt${altCount === 1 ? '' : 's'} ▸` : 'Details ▸')),
      ));
    }

    if (!rows.length) {
      rows.push(h('tr', h('td.pl-empty-cell', { colspan: '6' }, `All slots collected for ${char.name}!`)));
    }

    const nameEl = char.slug
      ? h('a.pl-char-name', { href: `#c/${encodeURIComponent(char.slug)}`, style: { color: cls.color } }, char.name)
      : h('h3.pl-char-name', { style: { color: cls.color } }, char.name);

    return h('article.card.pl-table-card.pl-char-card', { style: { '--class': cls.color } },
      h('div.pl-char-head',
        h('div',
          h('div.pl-char-title',
            h(`button.pl-you-btn${char.isYou ? '.on' : ''}`, {
              type: 'button',
              'aria-pressed': String(char.isYou),
              title: char.isYou ? 'Currently selected as You' : `Set ${char.name} as You`,
              onclick: () => setYouCharacter(char.id),
            }, char.isYou ? '★ YOU' : 'Set as You'),
            nameEl,
            char.nickname ? h('span.nick', char.nickname) : null,
            h('span.pl-spec-lbl', `${spec.name} ${cls.name}`),
            h('span.pl-role', { style: { color: role.color } }, `${role.icon} ${role.label}`),
          ),
          h('div.pl-stat-prio', h('strong', 'Stat Priority: '), spec.statPriority),
        ),
        h('div.pl-prog-pill',
          h('span.muted', 'Collected: '),
          h('b.pl-prog-good', `${prog.done}/${prog.total} (${prog.pct}%)`),
        ),
      ),
      h('div.pl-table-scroll',
        h('table.pl-table',
          h('thead', h('tr',
            h('th.pl-col-check', { title: 'Collected' }, '✓'),
            h('th', 'Slot'),
            h('th', 'Gear & Stats (Click row for alternatives)'),
            h('th', 'Where & Drop Source'),
            h('th', 'Best Enchant'),
            h('th', 'Options'),
          )),
          h('tbody', rows),
        ),
      ),
    );
  }

  // =========================================================================
  // RENDERING — SUB-TAB 2: MASTER COLLECTION TABLE
  // =========================================================================
  function renderMasterView(masterMap) {
    const allItems = Array.from(masterMap.values());

    let totalSlotsNeeded = 0;
    let totalSlotsCollected = 0;
    let contestedItems = 0;
    let contestedWithYou = 0;
    const uniqueDungeons = new Set();
    let totalRealsNeeded = 0;

    for (const row of allItems) {
      const distinctChars = new Set(row.entries.map((e) => e.char.id));
      if (distinctChars.size > 1) {
        contestedItems++;
        if (row.entries.some((e) => e.char.isYou)) contestedWithYou++;
      }
      if (row.item.sourceType === 'dungeon') uniqueDungeons.add(row.item.location);

      const realsCost = parseUndermineRealsCost(row.item);
      for (const e of row.entries) {
        totalSlotsNeeded++;
        if (e.collected) totalSlotsCollected++;
        else if (realsCost > 0) totalRealsNeeded += realsCost;
      }
    }
    const overallPct = totalSlotsNeeded ? Math.round((totalSlotsCollected / totalSlotsNeeded) * 100) : 0;
    const youName = getYouCharacter()?.name || 'You';

    const kpi = (label, val, sub, cls, extra = null) => h(`div.stat.pl-kpi${extra ? '.clickable' : ''}`, extra,
      h('span.stat-label', label),
      h(`span.stat-val${cls ? `.${cls}` : ''}`, val),
      h('span.stat-sub', sub),
    );

    $('pl-master-kpis').replaceChildren(
      kpi('Unique Items Needed', String(allItems.length), `${totalSlotsNeeded - totalSlotsCollected} drops remaining`, 'pl-gold'),
      kpi('Contested Drops (2+)', String(contestedItems),
        `${contestedWithYou} with ${youName} · ${state.masterContestedOnly ? 'Filter active' : 'Click to filter'}`,
        'pl-warn',
        {
          role: 'button',
          tabindex: '0',
          title: 'Toggle Contested Only filter',
          onclick: () => { state.masterContestedOnly = !state.masterContestedOnly; renderMasterView(buildMasterCollectionMap()); },
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); state.masterContestedOnly = !state.masterContestedOnly; renderMasterView(buildMasterCollectionMap()); } },
        }),
      kpi('Dungeons on Route', String(uniqueDungeons.size), 'Use "Group by Location" to plan runs', ''),
      kpi('Undermine Reals Needed', totalRealsNeeded.toLocaleString(), 'Pix Xizzix (Booty Bay) uncollected', 'pl-purple'),
      kpi('Group Gear Progress', `${overallPct}%`, `${totalSlotsCollected} of ${totalSlotsNeeded} slots collected`, 'pl-good'),
    );

    // Source pills
    const srcCounts = { all: allItems.length };
    for (const k of Object.keys(SOURCE_TYPES)) srcCounts[k] = 0;
    for (const r of allItems) srcCounts[r.item.sourceType] = (srcCounts[r.item.sourceType] || 0) + 1;

    $('pl-source-pills').replaceChildren(
      h(`button.pl-pill${state.masterSourceType === 'all' ? '.active' : ''}`, {
        type: 'button',
        onclick: () => { state.masterSourceType = 'all'; renderMasterView(buildMasterCollectionMap()); },
      }, `All Sources (${srcCounts.all})`),
      ...Object.entries(SOURCE_TYPES).map(([key, meta]) =>
        h(`button.pl-pill${state.masterSourceType === key ? '.active' : ''}`, {
          type: 'button',
          onclick: () => { state.masterSourceType = key; renderMasterView(buildMasterCollectionMap()); },
        }, `${meta.icon} ${meta.label} (${srcCounts[key] || 0})`),
      ),
    );

    // Location dropdown
    const locations = Array.from(new Set(allItems.map((r) => r.item.location))).sort();
    if (state.masterLocation !== 'all' && !locations.includes(state.masterLocation)) state.masterLocation = 'all';
    const locSel = $('pl-master-location');
    locSel.replaceChildren(
      h('option', { value: 'all' }, `All Locations / Sources (${locations.length})`),
      ...locations.map((loc) => h('option', { value: loc }, loc)),
    );
    locSel.value = state.masterLocation;

    // Character dropdown
    if (state.masterChar !== 'all' && !state.roster.some((c) => c.id === state.masterChar)) state.masterChar = 'all';
    const charSel = $('pl-master-char');
    charSel.replaceChildren(
      h('option', { value: 'all' }, 'All Characters'),
      ...getOrderedRoster().map((c) => {
        const { cls, spec } = getClassSpec(c.classId, c.specId);
        return h('option', { value: c.id }, `${c.isYou ? '★ ' : ''}${c.name}${c.isYou ? ' (You)' : ''} — ${spec.name} ${cls.name}`);
      }),
    );
    charSel.value = state.masterChar;

    $('pl-master-my-only').checked = state.masterMyGearOnly;
    $('pl-master-contested-me').checked = state.masterContestedWithMe;
    $('pl-master-contested-only').checked = state.masterContestedOnly;
    $('pl-master-hide-collected').checked = state.masterHideCollected;
    $('pl-mode-flat').classList.toggle('active', state.masterGroupMode === 'flat');
    $('pl-mode-location').classList.toggle('active', state.masterGroupMode === 'location');

    const query = state.masterSearch.trim().toLowerCase();
    const filtered = allItems.filter((row) => {
      const { item, entries } = row;
      if (state.masterSourceType !== 'all' && item.sourceType !== state.masterSourceType) return false;
      if (state.masterLocation !== 'all' && item.location !== state.masterLocation) return false;
      if (state.masterChar !== 'all' && !entries.some((e) => e.char.id === state.masterChar)) return false;

      const youEntries = entries.filter((e) => e.char.isYou);
      const hasYou = youEntries.length > 0;
      const distinct = new Set(entries.map((e) => e.char.id));

      if (state.masterMyGearOnly && !hasYou) return false;
      if (state.masterContestedWithMe && !(hasYou && distinct.size >= 2)) return false;
      if (state.masterContestedOnly && distinct.size < 2) return false;
      if (state.masterHideCollected) {
        if (state.masterMyGearOnly || state.masterContestedWithMe) {
          if (youEntries.every((e) => e.collected)) return false;
        } else if (entries.every((e) => e.collected)) {
          return false;
        }
      }
      if (query) {
        const hay = [
          item.name, item.stats, item.location, item.droppedBy, item.armorType,
          ...entries.map((e) => `${e.char.name} ${e.slotLabel} ${e.enchant ? e.enchant.name : ''}`),
        ].join(' ').toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const { key, dir } = state.masterSort;
    const mult = dir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      let cmp = 0;
      if (key === 'name') cmp = a.item.name.localeCompare(b.item.name);
      else if (key === 'location') cmp = a.item.location.localeCompare(b.item.location);
      else if (key === 'droppedBy') cmp = a.item.droppedBy.localeCompare(b.item.droppedBy);
      else if (key === 'needCount') {
        const ca = new Set(a.entries.map((e) => e.char.id)).size;
        const cb = new Set(b.entries.map((e) => e.char.id)).size;
        cmp = ca - cb || a.item.location.localeCompare(b.item.location) || a.item.name.localeCompare(b.item.name);
        return cmp * mult;
      }
      return cmp * mult || a.item.name.localeCompare(b.item.name);
    });

    const container = $('pl-master-table');
    if (!filtered.length) {
      container.replaceChildren(h('section.card.pl-empty-box',
        h('h3', 'No matching gear items found'),
        h('p.card-sub', 'Try clearing your search query or adjusting the Source / Location / Contested filters.'),
      ));
      return;
    }

    if (state.masterGroupMode === 'location') {
      renderMasterGroupedByLocation(container, filtered);
    } else {
      renderMasterFlatTable(container, filtered);
    }
  }

  function renderMasterItemRow(row) {
    const { item, entries } = row;
    const srcMeta = SOURCE_TYPES[item.sourceType] || SOURCE_TYPES.dungeon;
    const distinctChars = new Set(entries.map((e) => e.char.id));
    const isContested = distinctChars.size > 1;
    const allCollected = entries.every((e) => e.collected);
    const youNeeds = entries.some((e) => e.char.isYou && !e.collected);

    const enchantMap = new Map();
    for (const e of entries) {
      if (e.enchant) {
        if (!enchantMap.has(e.enchant.id)) enchantMap.set(e.enchant.id, { enchant: e.enchant, chars: [] });
        enchantMap.get(e.enchant.id).chars.push(e.char.name);
      }
    }
    const enchantsList = Array.from(enchantMap.values());
    const first = entries[0];

    const trCls = `${allCollected ? '.pl-collected' : ''}${youNeeds ? '.pl-you-need' : ''}`;
    return h(`tr${trCls}`,
      h('td.pl-item-cell',
        h('div.pl-item-top',
          h(`button.pl-item-link.g-name.q-${item.quality}`, {
            type: 'button',
            title: `Inspect alternatives for ${first.char.name}`,
            onclick: () => openAlternativesDrawer(first.char.id, first.slotId),
          }, item.name),
          h('span.pl-swap-tag', first.slotLabel),
          isContested ? h('span.pl-contested', `⚡ ${distinctChars.size}× Contested`) : null,
        ),
        renderStatLine(item.stats),
      ),
      h('td', h('div.pl-need-wrap', entries.map((e) => {
        const { cls, spec } = getClassSpec(e.char.classId, e.char.specId);
        const dirty = isSlotDirty(e.char.slug, e.slotId);
        return h(`button.pl-need-chip${e.collected ? '.done' : ''}${e.char.isYou ? '.you' : ''}${dirty ? '.pl-dirty' : ''}`, {
          type: 'button',
          style: { '--class': cls.color },
          title: `Toggle collected for ${e.char.name} (${spec.name} ${cls.name} — ${e.slotLabel})${dirty ? ' · Unsaved' : ''}`,
          onclick: () => {
            const nextVal = !e.char.collected[e.slotId];
            e.char.collected[e.slotId] = nextVal;
            if (e.char.slug) {
              const eq = analyzeCharacterEquipment(e.char.classId, e.char.specId, e.char.equipped, e.char.seenEquipment, activeFactionFor(e.char), e.char.overrides);
              setTrackedSlotCollected(e.char.slug, e.slotId, nextVal, eq.autoCollected);
            }
            renderAll();
          },
        },
          h('span.pl-chk-ind', e.collected ? '✓' : '○'),
          e.char.isYou ? h('span.pl-star', { 'aria-hidden': 'true' }, '★') : null,
          h('span', { style: { color: cls.color } }, e.char.name),
          h('span.pl-chip-spec', spec.name),
        );
      }))),
      h('td.pl-src-cell',
        h('div.pl-src-top', h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`)),
        h('div.pl-src-loc', item.location),
      ),
      h('td',
        h('div.pl-src-loc', item.droppedBy),
        item.note ? h('div.pl-src-drop', item.note) : null,
      ),
      h('td.pl-ench-cell', enchantsList.length ? enchantsList.map(({ enchant, chars }) =>
        h('div.pl-ench-item',
          h('div.pl-ench-name', h('span', enchant.name), enchant.foreverNew ? h('span.pl-forever-tag', 'Forever') : null),
          h('div.pl-ench-stats', enchant.stats, enchantsList.length > 1 ? h('em', ` — ${chars.join(', ')}`) : null),
        ),
      ) : h('span.muted', '—')),
    );
  }

  function renderMasterFlatTable(container, rows) {
    const arrow = (k) => (state.masterSort.key !== k ? ' ↕' : state.masterSort.dir === 'asc' ? ' ↑' : ' ↓');
    const sortHeader = (label, k) => h('th.pl-sort-th', {
      onclick: () => {
        if (state.masterSort.key === k) state.masterSort.dir = state.masterSort.dir === 'asc' ? 'desc' : 'asc';
        else { state.masterSort.key = k; state.masterSort.dir = k === 'needCount' ? 'desc' : 'asc'; }
        renderMasterView(buildMasterCollectionMap());
      },
    }, `${label}${arrow(k)}`);

    container.replaceChildren(h('section.card.pl-table-card',
      h('div.pl-table-scroll',
        h('table.pl-table',
          h('thead', h('tr',
            sortHeader('Gear Item', 'name'),
            sortHeader('Who Needs It (Click to check off)', 'needCount'),
            sortHeader('Where to Get It', 'location'),
            sortHeader('Dropped By (Boss / Source)', 'droppedBy'),
            h('th', 'Best Enchant(s)'),
          )),
          h('tbody', rows.map(renderMasterItemRow)),
        ),
      ),
    ));
  }

  function renderMasterGroupedByLocation(container, rows) {
    const groups = new Map();
    for (const r of rows) {
      const loc = r.item.location;
      if (!groups.has(loc)) groups.set(loc, { location: loc, sourceType: r.item.sourceType, rows: [] });
      groups.get(loc).rows.push(r);
    }
    const sorted = Array.from(groups.values()).sort((a, b) => {
      const ad = a.sourceType === 'dungeon' ? 0 : 1;
      const bd = b.sourceType === 'dungeon' ? 0 : 1;
      return ad - bd || b.rows.length - a.rows.length || a.location.localeCompare(b.location);
    });

    container.replaceChildren(h('div.pl-stack', sorted.map((g) => {
      const srcMeta = SOURCE_TYPES[g.sourceType] || SOURCE_TYPES.dungeon;
      const totalNeeds = g.rows.reduce((sum, r) => sum + r.entries.length, 0);
      return h('section.card.pl-table-card',
        h('div.pl-loc-head',
          h('div.pl-loc-title',
            h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`),
            h('h3', g.location),
          ),
          h('div.pl-prog-pill',
            h('span', `${g.rows.length} unique item${g.rows.length === 1 ? '' : 's'}`),
            h('span.muted', ' · '),
            h('b.pl-gold', `${totalNeeds} group need${totalNeeds === 1 ? '' : 's'}`),
          ),
        ),
        h('div.pl-table-scroll',
          h('table.pl-table',
            h('thead', h('tr',
              h('th', 'Gear Item'),
              h('th', 'Who Needs It (Click to check off)'),
              h('th', 'Source Type'),
              h('th', 'Dropped By (Boss / Source)'),
              h('th', 'Best Enchant(s)'),
            )),
            h('tbody', g.rows.map(renderMasterItemRow)),
          ),
        ),
      );
    })));
  }

  // =========================================================================
  // RENDERING — SUB-TAB 3: ENCHANTS SHOPPING LIST
  // =========================================================================
  function renderEnchantsView() {
    $('pl-enchant-my-only').checked = state.enchantMyOnly;
    $('pl-enchant-hide-collected').checked = state.enchantHideCollected;
    const list = buildEnchantsAggregation();
    const box = $('pl-enchants-table');

    if (!list.length) {
      box.replaceChildren(h('div.pl-empty-box',
        h('h3', 'No enchants remaining'),
        h('p.card-sub', 'Try unchecking "My Enchants Only" or "Hide Slots Already Collected".'),
      ));
      return;
    }

    box.replaceChildren(h('div.pl-table-scroll',
      h('table.pl-table',
        h('thead', h('tr',
          h('th', 'Enchant'),
          h('th', 'Stat Bonus'),
          h('th', 'Qty'),
          h('th', 'Who Needs It & Slot'),
          h('th', 'Where to Obtain / Profession'),
        )),
        h('tbody', list.map(({ enchant, entries }) => {
          const youNeeds = entries.some((e) => e.char.isYou && !e.collected);
          return h(`tr${youNeeds ? '.pl-you-need' : ''}`,
            h('td', h('div.pl-ench-name', h('span', enchant.name), enchant.foreverNew ? h('span.pl-forever-tag', 'Forever') : null)),
            h('td', enchant.stats),
            h('td', h('span.pl-qty-badge', `${entries.length}×`)),
            h('td', h('div.pl-need-wrap', entries.map((e) => {
              const { cls } = getClassSpec(e.char.classId, e.char.specId);
              return h(`span.pl-need-chip.static${e.collected ? '.done' : ''}${e.char.isYou ? '.you' : ''}`, { style: { '--class': cls.color } },
                e.char.isYou ? h('span.pl-star', { 'aria-hidden': 'true' }, '★') : null,
                h('span', { style: { color: cls.color } }, e.char.name),
                h('span.pl-chip-spec', `(${e.slotLabel})`),
              );
            }))),
            h('td.pl-src-drop', enchant.source),
          );
        })),
      ),
    ));
  }

  // =========================================================================
  // RENDERING — SUB-TAB 4: GUILD & PARTY BUILDER (LIVE TRACKER POWERED)
  // =========================================================================
  function renderPartyLootSection(partyMembers) {
    if (!partyMembers.length) {
      return h('section.card.pl-empty-box',
        h('h3', 'Select guild members above to build your farming party'),
        h('p.card-sub', 'Click your party members above to see the best dungeons to run and a unified loot table of what everyone still needs.'),
      );
    }

    const lootMap = buildPartyLootMap(partyMembers);
    const allRows = Array.from(lootMap.values());

    // Best Dungeons / Farming Spots
    const locStats = new Map();
    for (const row of allRows) {
      const uncollected = row.entries.filter((e) => !e.collected);
      if (!uncollected.length) continue;
      const loc = row.item.location;
      if (!locStats.has(loc)) {
        locStats.set(loc, { location: loc, sourceType: row.item.sourceType, uniqueItems: 0, totalUpgrades: 0, players: new Set() });
      }
      const st = locStats.get(loc);
      st.uniqueItems++;
      st.totalUpgrades += uncollected.length;
      for (const e of uncollected) st.players.add(e.member.id);
    }
    const topLocations = Array.from(locStats.values())
      .sort((a, b) => (a.sourceType === 'dungeon' ? 0 : 1) - (b.sourceType === 'dungeon' ? 0 : 1) || b.totalUpgrades - a.totalUpgrades || b.players.size - a.players.size)
      .slice(0, 6);

    const srcCounts = { all: allRows.length };
    for (const k of Object.keys(SOURCE_TYPES)) srcCounts[k] = 0;
    for (const r of allRows) srcCounts[r.item.sourceType] = (srcCounts[r.item.sourceType] || 0) + 1;

    const locationsList = Array.from(new Set(allRows.map((r) => r.item.location))).sort();
    if (gState.farmLocation !== 'all' && !locationsList.includes(gState.farmLocation)) gState.farmLocation = 'all';

    const q = gState.farmSearch.trim().toLowerCase();
    const filtered = allRows.filter((row) => {
      const { item, entries } = row;
      if (gState.farmSourceType !== 'all' && item.sourceType !== gState.farmSourceType) return false;
      if (gState.farmLocation !== 'all' && item.location !== gState.farmLocation) return false;
      const uncollected = entries.filter((e) => !e.collected);
      if (gState.farmHideCollected && !uncollected.length) return false;
      if (gState.farmContestedOnly) {
        const pool = gState.farmHideCollected ? uncollected : entries;
        if (new Set(pool.map((e) => e.member.id)).size < 2) return false;
      }
      if (q) {
        const hay = [
          item.name, item.stats, item.location, item.droppedBy,
          ...entries.map((e) => `${e.member.name} ${e.slotLabel} ${e.enchant ? e.enchant.name : ''}`),
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const ca = new Set(a.entries.filter((e) => !e.collected).map((e) => e.member.id)).size;
      const cb = new Set(b.entries.filter((e) => !e.collected).map((e) => e.member.id)).size;
      return cb - ca || a.item.location.localeCompare(b.item.location) || a.item.name.localeCompare(b.item.name);
    });

    const renderFarmRow = (row) => {
      const { item, entries } = row;
      const srcMeta = SOURCE_TYPES[item.sourceType] || SOURCE_TYPES.dungeon;
      const uncollected = entries.filter((e) => !e.collected);
      const distinctNeeded = new Set(uncollected.map((e) => e.member.id));
      const isContested = distinctNeeded.size > 1;
      const allDone = uncollected.length === 0;

      const enchantMap = new Map();
      for (const e of entries) {
        if (e.enchant) {
          if (!enchantMap.has(e.enchant.id)) enchantMap.set(e.enchant.id, { enchant: e.enchant, names: [] });
          enchantMap.get(e.enchant.id).names.push(e.member.name);
        }
      }
      const enchantsList = Array.from(enchantMap.values());

      return h(`tr${allDone ? '.pl-collected' : ''}`,
        h('td.pl-item-cell',
          h('div.pl-item-top',
            h(`span.pl-item-name.g-name.q-${item.quality}`, item.name),
            h('span.pl-swap-tag', entries[0].slotLabel),
            isContested ? h('span.pl-contested', `⚡ ${distinctNeeded.size}× Contested`) : null,
          ),
          renderStatLine(item.stats),
        ),
        h('td', h('div.pl-need-wrap', entries.map((e) => {
          const { cls, spec } = getClassSpec(e.member.classId, e.member.specId);
          const mi = e.matchInfo;
          let tag = null;
          let tip = e.collected ? 'Equipped / Collected (click to mark needed)' : 'Click to mark collected';

          if (e.collected && mi?.status === 'bis_equipped') {
            tip = `Currently wearing BiS: ${mi.matchedItem.name} (click to mark needed)`;
          } else if (e.collected && mi?.status === 'bis_seen') {
            tag = h('span.pl-chip-seen', 'seen');
            const cur = mi.currentSlotEntry?.name ? ` (currently wearing ${mi.currentSlotEntry.name})` : '';
            tip = `Previously seen wearing BiS: ${mi.matchedItem.name}${cur} (click to mark needed)`;
          } else if (!e.collected && mi && (mi.status === 'alt_equipped' || mi.status === 'alt_seen')) {
            const delta = extractShortDelta(mi.matchedOption?.note);
            const verb = mi.status === 'alt_equipped' ? 'Wearing' : 'Seen';
            tag = h('span.pl-chip-alt', `${mi.status === 'alt_seen' ? 'Seen ' : ''}Alt #${mi.altRank}${delta ? ` ${delta}` : ''}`);
            const vs = delta && /BiS/i.test(delta) ? delta : (delta ? `${delta} vs BiS` : '');
            tip = `${verb} Alt #${mi.altRank}: ${mi.matchedItem.name}${vs ? ` (${vs})` : ''} — click to mark collected`;
          } else if (!e.collected && mi?.status === 'other_equipped' && mi.currentSlotEntry?.name) {
            tip = `Currently wearing: ${mi.currentSlotEntry.name} — click to mark collected`;
          }

          const dirty = isSlotDirty(e.member.slug, e.slotId);
          return h(`button.pl-need-chip${e.collected ? '.done' : ''}${dirty ? '.pl-dirty' : ''}`, {
            type: 'button',
            style: { '--class': cls.color },
            title: `${tip}${e.isSwapped ? ' · Custom target swap' : ''}${dirty ? ' · Unsaved' : ''}`,
            onclick: () => {
              const cur = isSlotCollectedForMember(e.member, e.slotId);
              const nextVal = !cur;
              e.member.collected[e.slotId] = nextVal;
              setTrackedSlotCollected(e.member.slug, e.slotId, nextVal, e.member.autoCollected);
              renderAll();
            },
          },
            h('span.pl-chk-ind', e.collected ? '✓' : '○'),
            h('span', { style: { color: cls.color } }, e.member.name),
            h('span.pl-chip-spec', spec.name),
            e.isSwapped ? h('span.pl-chip-custom', 'Custom') : null,
            tag,
          );
        }))),
        h('td.pl-src-cell',
          h('div.pl-src-top', h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`)),
          h('div.pl-src-loc', item.location),
        ),
        h('td',
          h('div.pl-src-loc', item.droppedBy),
          item.note ? h('div.pl-src-drop', item.note) : null,
        ),
        h('td.pl-ench-cell', enchantsList.length ? enchantsList.map(({ enchant, names }) =>
          h('div.pl-ench-item',
            h('div.pl-ench-name', h('span', enchant.name), enchant.foreverNew ? h('span.pl-forever-tag', 'Forever') : null),
            h('div.pl-ench-stats', enchant.stats, enchantsList.length > 1 ? h('em', ` — ${names.join(', ')}`) : null),
          ),
        ) : h('span.muted', '—')),
      );
    };

    // Controls
    const searchInput = h('input.pl-search', {
      type: 'search',
      id: 'pl-farm-search',
      value: gState.farmSearch,
      placeholder: 'Search party drops, bosses, dungeons, members, or enchants…',
      autocomplete: 'off',
      oninput: (e) => {
        gState.farmSearch = e.target.value;
        renderGuildView();
        const el = $('pl-farm-search');
        if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      },
    });

    const locSel = h('select.pl-select', {
      'aria-label': 'Filter party drops by location',
      onchange: (e) => { gState.farmLocation = e.target.value; renderGuildView(); },
    }, [
      h('option', { value: 'all' }, `All Locations (${locationsList.length})`),
      ...locationsList.map((l) => h('option', { value: l }, l)),
    ]);
    locSel.value = gState.farmLocation;

    let tableEl;
    if (!filtered.length) {
      tableEl = h('section.card.pl-empty-box',
        h('h3', 'No matching party drops'),
        h('p.card-sub', 'Adjust your filters or uncheck "Hide Equipped / Collected" to inspect completed BiS items.'),
      );
    } else if (gState.farmGroupMode === 'location') {
      const grouped = new Map();
      for (const r of filtered) {
        const loc = r.item.location;
        if (!grouped.has(loc)) grouped.set(loc, { location: loc, sourceType: r.item.sourceType, rows: [] });
        grouped.get(loc).rows.push(r);
      }
      const sorted = Array.from(grouped.values()).sort((a, b) =>
        (a.sourceType === 'dungeon' ? 0 : 1) - (b.sourceType === 'dungeon' ? 0 : 1) || b.rows.length - a.rows.length || a.location.localeCompare(b.location),
      );
      tableEl = h('div.pl-stack', sorted.map((g) => {
        const srcMeta = SOURCE_TYPES[g.sourceType] || SOURCE_TYPES.dungeon;
        const upgrades = g.rows.reduce((s, r) => s + r.entries.filter((e) => !e.collected).length, 0);
        return h('section.card.pl-table-card',
          h('div.pl-loc-head',
            h('div.pl-loc-title',
              h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`),
              h('h3', g.location),
            ),
            h('div.pl-prog-pill',
              h('span', `${g.rows.length} item${g.rows.length === 1 ? '' : 's'}`),
              h('span.muted', ' · '),
              h('b.pl-gold', `${upgrades} uncollected upgrade${upgrades === 1 ? '' : 's'}`),
            ),
          ),
          h('div.pl-table-scroll',
            h('table.pl-table',
              h('thead', h('tr', h('th', 'Gear Item'), h('th', 'Who Needs It'), h('th', 'Where to Get It'), h('th', 'Dropped By (Boss / Source)'), h('th', 'Best Enchant(s)'))),
              h('tbody', g.rows.map(renderFarmRow)),
            ),
          ),
        );
      }));
    } else {
      tableEl = h('section.card.pl-table-card',
        h('div.pl-table-scroll',
          h('table.pl-table',
            h('thead', h('tr', h('th', 'Gear Item'), h('th', 'Who Needs It'), h('th', 'Where to Get It'), h('th', 'Dropped By (Boss / Source)'), h('th', 'Best Enchant(s)'))),
            h('tbody', filtered.map(renderFarmRow)),
          ),
        ),
      );
    }

    return h('div.pl-stack',
      topLocations.length ? h('div.pl-spots-wrap',
        h('div.pl-mini-head',
          h('h3', 'Best Dungeons & Farming Spots for This Party'),
          h('span.card-sub', 'Click any spot to filter the farming table below'),
        ),
        h('div.pl-spots-grid', topLocations.map((loc) => {
          const srcMeta = SOURCE_TYPES[loc.sourceType] || SOURCE_TYPES.dungeon;
          const isSelected = gState.farmLocation === loc.location;
          return h(`button.card.pl-spot${isSelected ? '.active' : ''}`, {
            type: 'button',
            onclick: () => { gState.farmLocation = gState.farmLocation === loc.location ? 'all' : loc.location; renderGuildView(); },
          },
            h('div.pl-spot-top',
              h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`),
              h('span.pl-spot-cnt', `${loc.totalUpgrades} upgrade${loc.totalUpgrades === 1 ? '' : 's'}`),
            ),
            h('div.pl-spot-name', loc.location),
            h('div.pl-spot-meta', `${loc.uniqueItems} unique drop${loc.uniqueItems === 1 ? '' : 's'} · helps ${loc.players.size}/${partyMembers.length} party members`),
          );
        })),
      ) : null,

      h('section.card.pl-controls',
        h('div.pl-ctrl-row',
          searchInput,
          h('div.pl-seg', { role: 'group', 'aria-label': 'Party Farm Table Grouping' },
            h(`button.pl-seg-btn${gState.farmGroupMode === 'location' ? '.active' : ''}`, {
              type: 'button',
              onclick: () => { gState.farmGroupMode = 'location'; saveGuildState(); renderGuildView(); },
            }, 'Group by Location'),
            h(`button.pl-seg-btn${gState.farmGroupMode === 'flat' ? '.active' : ''}`, {
              type: 'button',
              onclick: () => { gState.farmGroupMode = 'flat'; saveGuildState(); renderGuildView(); },
            }, 'Master Table'),
          ),
          locSel,
        ),
        h('div.pl-ctrl-row.pl-ctrl-secondary',
          h('div.pl-pills',
            h(`button.pl-pill${gState.farmSourceType === 'all' ? '.active' : ''}`, {
              type: 'button',
              onclick: () => { gState.farmSourceType = 'all'; renderGuildView(); },
            }, `All (${srcCounts.all})`),
            ...Object.entries(SOURCE_TYPES).map(([k, meta]) =>
              h(`button.pl-pill${gState.farmSourceType === k ? '.active' : ''}`, {
                type: 'button',
                onclick: () => { gState.farmSourceType = k; renderGuildView(); },
              }, `${meta.icon} ${meta.label} (${srcCounts[k] || 0})`),
            ),
          ),
          h('div.pl-toggles',
            h('label.pl-toggle',
              h('input', {
                type: 'checkbox',
                checked: gState.farmContestedOnly,
                onchange: (e) => { gState.farmContestedOnly = e.target.checked; renderGuildView(); },
              }),
              h('span', 'Contested Only (2+)'),
            ),
            h('label.pl-toggle',
              h('input', {
                type: 'checkbox',
                checked: gState.farmHideCollected,
                onchange: (e) => { gState.farmHideCollected = e.target.checked; saveGuildState(); renderGuildView(); },
              }),
              h('span', 'Hide Equipped / Collected'),
            ),
          ),
        ),
      ),

      tableEl,
    );
  }

  function renderGuildView() {
    const root = $('pl-view-guild');
    if (!root) return;

    const partyMembers = gState.partyIds.map((id) => gState.members.find((m) => m.id === id)).filter(Boolean);
    const roleCounts = { tank: 0, healer: 0, dps: 0 };
    for (const pm of partyMembers) {
      const { spec } = getClassSpec(pm.classId, pm.specId);
      if (spec.role === 'tank') roleCounts.tank++;
      else if (spec.role === 'healer') roleCounts.healer++;
      else roleCounts.dps++;
    }

    const rSearch = gState.rosterSearch.trim().toLowerCase();
    const filteredRoster = gState.members.filter((m) => {
      const { cls, spec } = getClassSpec(m.classId, m.specId);
      if (gState.rosterRoleFilter !== 'all' && spec.role !== gState.rosterRoleFilter) return false;
      if (gState.rosterClassFilter !== 'all' && m.classId !== gState.rosterClassFilter) return false;
      if (gState.rosterInPartyOnly && !gState.partyIds.includes(m.id)) return false;
      if (rSearch) {
        const hay = `${m.name} ${m.nickname || ''} ${cls.name} ${spec.name} ${m.rankName || ''}`.toLowerCase();
        if (!hay.includes(rSearch)) return false;
      }
      return true;
    });

    const minLvlSel = h('select.pl-select', {
      'aria-label': 'Minimum level',
      onchange: (e) => {
        gState.minLevel = e.target.value;
        applyLiveMinLevelFilter();
        saveGuildState();
        renderAll();
      },
    }, [
      h('option', { value: '60' }, 'Level 60 Only'),
      h('option', { value: '55' }, 'Level 55+'),
      h('option', { value: '50' }, 'Level 50+'),
      h('option', { value: '10' }, 'All Levels (10+)'),
    ]);
    minLvlSel.value = gState.minLevel;

    const gInfo = gState.guildInfo;
    const metaBits = gInfo ? [
      gInfo.region ? gInfo.region.toUpperCase() : null,
      gInfo.faction || null,
      gInfo.ruleset || null,
      `${gState.members.length} shown`,
      gInfo.syncedCount != null ? `${gInfo.syncedCount} with synced gear` : null,
      gState.lastRefreshedAt ? `Updated ${ago(gState.lastRefreshedAt)}` : null,
    ].filter(Boolean) : [];

    const topCard = h('section.card.pl-guild-bar',
      h('div.pl-guild-top',
        h('div',
          h('h3', 'Party Builder'),
          h('p.card-sub', 'Powered directly by this site’s live guild roster & worn gear data. Pick guildies to plan dungeon runs or load them into the BiS Planner.'),
        ),
        h('div.pl-guild-tools',
          minLvlSel,
          h('button.btn.small', { type: 'button', disabled: gState.loading, onclick: () => refreshTrackerData({ toast: true }) }, gState.loading ? 'Refreshing…' : '↻ Refresh'),
        ),
      ),
      gState.error ? h('p.msg', { 'data-kind': 'error' }, gState.error) : null,
      gInfo ? h('div.pl-guild-meta',
        h('div.pl-guild-meta-left',
          h('span.pl-guild-pill', gInfo.name),
          h('span.muted', metaBits.join(' · ')),
        ),
        h('span.muted.pl-guild-note', 'Worn & previously seen BiS pieces auto-check from tracker gear data.'),
      ) : null,
    );

    if (!gState.members.length) {
      root.replaceChildren(topCard, h('section.card.pl-empty-box',
        h('h3', gState.loading ? 'Loading guild roster…' : 'No guild members at this level filter'),
        h('p.card-sub', gState.allLiveMembers.length
          ? `There are ${gState.allLiveMembers.length} tracked characters total — lower the Min Level filter above to see them.`
          : 'No characters are tracked on this server yet. Configure a guild in Admin to populate the Party Builder.'),
      ));
      return;
    }

    const rosterSearchEl = h('input.pl-search.pl-search-sm', {
      type: 'search',
      id: 'pl-guild-search',
      value: gState.rosterSearch,
      placeholder: 'Filter guild members…',
      autocomplete: 'off',
      oninput: (e) => {
        gState.rosterSearch = e.target.value;
        renderGuildView();
        const el = $('pl-guild-search');
        if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      },
    });

    const classFilterSel = h('select.pl-select', {
      'aria-label': 'Filter guild by class',
      onchange: (e) => { gState.rosterClassFilter = e.target.value; renderGuildView(); },
    }, [
      h('option', { value: 'all' }, 'All Classes'),
      ...getAllowedClasses(gState.rosterClassFilter !== 'all' ? gState.rosterClassFilter : null).map((c) => h('option', { value: c.id }, c.name)),
    ]);
    classFilterSel.value = gState.rosterClassFilter;

    const loadIntoPlanner = () => {
      if (!partyMembers.length) return;
      const mySlugs = new Set(authState.characters || []);
      const hasMine = partyMembers.some((m) => m.slug && mySlugs.has(m.slug));
      const payload = partyMembers.map((m, idx) => ({
        name: m.name,
        slug: m.slug || null,
        nickname: m.nickname || '',
        faction: m.faction || null,
        classId: m.classId,
        specId: m.specId,
        isYou: hasMine ? Boolean(m.slug && mySlugs.has(m.slug)) : idx === 0,
        overrides: { ...(m.overrides || {}) },
        enchantOverrides: { ...(m.enchantOverrides || {}) },
        collected: { ...(m.autoCollected || {}), ...(m.collected || {}) },
        equipped: m.equipped || {},
        seenEquipment: m.seenEquipment || [],
      }));
      state.roster = normalizeYou(payload);
      state.selectedCharFilter = 'all';
      state.subtab = 'characters';
      showToast(`Loaded ${state.roster.length} guild members into BiS Planner!`);
      renderAll();
    };

    const rosterPanel = h('section.card.pl-guild-roster',
      h('div.pl-roster-head',
        h('div',
          h('h3', `1. Select Guild Members for Your Farm Party (${partyMembers.length} selected)`),
          h('p.card-sub', 'Click any guildie to add or remove them from your party. Adjust dual-spec characters inline anytime.'),
        ),
        h('div.pl-guild-tools',
          h('button.btn.small.ghost', {
            type: 'button',
            disabled: !partyMembers.length,
            onclick: () => { gState.partyIds = []; saveGuildState(); renderAll(); },
          }, 'Clear Party'),
          h('button.btn.small.primary', {
            type: 'button',
            disabled: !partyMembers.length,
            onclick: loadIntoPlanner,
          }, 'Load Party into BiS Planner →'),
        ),
      ),

      // Selected Party Tray
      h('div.pl-party-tray',
        h('div.pl-party-comp',
          h('span.pl-party-lbl', 'Active Farm Party:'),
          ...(partyMembers.length ? [
            h('span.pl-role', { style: { color: 'var(--gold)' } }, `${partyMembers.length} Players`),
            h('span.pl-role', { style: { color: ROLES.tank.color } }, `🛡️ ${roleCounts.tank} Tank`),
            h('span.pl-role', { style: { color: ROLES.healer.color } }, `✚ ${roleCounts.healer} Healer`),
            h('span.pl-role', { style: { color: ROLES.melee.color } }, `⚔️ ${roleCounts.dps} DPS`),
          ] : [h('span.muted', 'None selected yet — click guild members below')]),
        ),
        partyMembers.length ? h('div.pl-need-wrap', partyMembers.map((pm) => {
          const { cls, spec } = getClassSpec(pm.classId, pm.specId);
          return h('button.pl-need-chip.you', {
            type: 'button',
            style: { '--class': cls.color },
            title: `Remove ${pm.name} from party`,
            onclick: () => {
              gState.partyIds = gState.partyIds.filter((id) => id !== pm.id);
              saveGuildState();
              renderAll();
            },
          },
            h('span', { style: { color: cls.color } }, pm.name),
            h('span.pl-chip-spec', spec.name),
            h('span.muted', ' ×'),
          );
        })) : null,
      ),

      // Roster Filters
      h('div.pl-guild-filters',
        rosterSearchEl,
        h('div.pl-pills',
          h(`button.pl-pill${gState.rosterRoleFilter === 'all' ? '.active' : ''}`, {
            type: 'button',
            onclick: () => { gState.rosterRoleFilter = 'all'; renderGuildView(); },
          }, 'All Roles'),
          ...Object.entries(ROLES).map(([rKey, rMeta]) =>
            h(`button.pl-pill${gState.rosterRoleFilter === rKey ? '.active' : ''}`, {
              type: 'button',
              onclick: () => { gState.rosterRoleFilter = rKey; renderGuildView(); },
            }, `${rMeta.icon} ${rMeta.label}`),
          ),
        ),
        classFilterSel,
        h('label.pl-toggle',
          h('input', {
            type: 'checkbox',
            checked: gState.rosterInPartyOnly,
            onchange: (e) => { gState.rosterInPartyOnly = e.target.checked; renderGuildView(); },
          }),
          h('span', 'In Party Only'),
        ),
      ),

      // Guild Member Cards
      h('div.pl-member-grid', filteredRoster.length ? filteredRoster.map((m) => {
        const { cls, spec } = getClassSpec(m.classId, m.specId);
        const role = ROLES[spec.role];
        const inParty = gState.partyIds.includes(m.id);
        const prog = getMemberProgress(m);

        const specSel = h('select.pl-select.pl-spec-sel', {
          'aria-label': `Spec for ${m.name}`,
          onclick: (e) => e.stopPropagation(),
          onchange: (e) => {
            e.stopPropagation();
            m.specId = e.target.value;
            gState.specOverrides[m.id] = m.specId;
            refreshMemberEquipmentAnalysis(m);
            saveGuildState();
            renderGuildView();
          },
        }, Object.values(cls.specs).map((sp) => h('option', { value: sp.id }, sp.name)));
        specSel.value = m.specId;

        const toggleMember = () => {
          if (gState.partyIds.includes(m.id)) gState.partyIds = gState.partyIds.filter((id) => id !== m.id);
          else gState.partyIds = [...gState.partyIds, m.id];
          saveGuildState();
          renderAll();
        };

        return h(`div.pl-member-card${inParty ? '.in-party' : ''}`, {
          style: { '--class': cls.color },
          onclick: (e) => { if (!e.target.closest('select, a')) toggleMember(); },
        },
          h('div.pl-member-top',
            h('input.pl-check', { type: 'checkbox', checked: inParty, tabindex: '-1', 'aria-label': `Include ${m.name} in farm party` }),
            h('span.pl-member-name', { style: { color: cls.color }, title: m.nickname ? `${m.name} (${m.nickname})` : m.name }, m.name),
            m.slug ? h('a.pl-profile-link', { href: `#c/${encodeURIComponent(m.slug)}`, title: `Open ${m.name}'s character sheet`, onclick: (e) => e.stopPropagation() }, '↗') : null,
            h('span.pl-lvl-pill', `Lv ${m.level || '—'}`),
          ),
          h('div.pl-member-mid',
            h('span.pl-role', { style: { color: role.color } }, `${role.icon} ${cls.name}`),
            specSel,
          ),
          h('div.pl-member-foot',
            h('span.muted', m.equipmentSynced ? 'BiS Equipped/Owned:' : 'No gear synced (<50)'),
            h('div.pl-mini-prog',
              h('div.pl-mini-bar', h('div.pl-mini-fill', { style: { width: `${prog.pct}%` } })),
              h('span', `${prog.done}/${prog.total}`),
            ),
          ),
        );
      }) : [h('div.pl-empty-box.pl-grid-span', 'No guild members match those filters.')]),
    );

    const farmSection = h('div.pl-farm-sec',
      h('div.pl-mini-head',
        h('h3', '2. Farm Party Gear & Drop Locations'),
        h('span.card-sub', 'Shows what your selected party still needs and where to farm it'),
      ),
      renderPartyLootSection(partyMembers),
    );

    root.replaceChildren(topCard, rosterPanel, farmSection);
  }

  // =========================================================================
  // RENDERING — SLIDE-OVER ALTERNATIVES & ENCHANT DRAWER
  // =========================================================================
  function openAlternativesDrawer(charId, slotId) {
    state.drawer = { charId, slotId };
    renderDrawer();
    $('pl-drawer-backdrop').hidden = false;
    $('pl-drawer').hidden = false;
    document.body.classList.add('cp-open');
  }

  function closeAlternativesDrawer() {
    state.drawer = null;
    $('pl-drawer-backdrop').hidden = true;
    $('pl-drawer').hidden = true;
    document.body.classList.remove('cp-open');
  }

  function renderDrawer() {
    if (!state.drawer) return;
    const { charId, slotId } = state.drawer;
    const char = state.roster.find((c) => c.id === charId);
    if (!char) { closeAlternativesDrawer(); return; }

    const resolved = resolveCharSlot(char, slotId);
    if (!resolved || resolved.twoHanded) { closeAlternativesDrawer(); return; }

    const { cls, spec } = getClassSpec(char.classId, char.specId);
    const slotLabel = getSlotLabelForChar(slotId, char.classId);
    const masterMap = buildMasterCollectionMap();

    $('pl-drawer-eyebrow').textContent = `${char.name} · ${spec.name} ${cls.name}`;
    $('pl-drawer-title').textContent = `${slotLabel} — BiS & Alternatives`;

    const { slotDef, selectedOpt, enchant } = resolved;
    const equipAnalysis = analyzeCharacterEquipment(char.classId, char.specId, char.equipped, char.seenEquipment, activeFactionFor(char), char.overrides);
    const slotMatch = equipAnalysis.slotInfo[slotId];
    const canSave = canSaveOverridesFor(char.slug);

    const nodes = [];

    if (canSave) {
      nodes.push(h('div.pl-drawer-scope.can-save',
        '✓ Your character — item & enchant swaps save to the server for the whole guild (including the Gear & Roster tabs).',
      ));
    } else if (char.slug) {
      nodes.push(h('div.pl-drawer-scope',
        authState.authenticated && authState.via === 'bnet'
          ? 'Local preview only — you can only save gear swaps for your own Battle.net characters.'
          : 'Local preview only — sign in with Battle.net to save gear swaps for your own characters.',
      ));
    } else {
      nodes.push(h('div.pl-drawer-scope',
        'Local plan character — swaps are kept in this browser only.',
      ));
    }

    if (slotMatch?.currentSlotEntry?.name) {
      const wornStats = slotMatch.matchedItem?.stats || getWornStats(slotMatch.currentSlotEntry);
      nodes.push(h('div.pl-drawer-eq',
        h('div.pl-drawer-eq-top',
          h('span', '⚔ Currently Equipped In-Game: '),
          h(`strong.g-name.q-${slotMatch.currentSlotEntry.quality || 'rare'}`, slotMatch.currentSlotEntry.name),
          slotMatch.status === 'bis_equipped' ? h('span.pl-eq-badge.pl-eq-wear', 'BiS') : null,
          slotMatch.status === 'alt_equipped' ? h('span.pl-eq-badge.pl-eq-alt', `Alt #${slotMatch.altRank}`) : null,
        ),
        wornStats ? renderStatLine(wornStats) : null,
      ));
    }

    const selectItem = (itemId) => {
      const bis = getSpecBis(char);
      const defaultId = bis[slotId]?.options?.[0]?.itemId;
      const nextOverride = itemId === defaultId ? null : itemId;
      if (nextOverride) char.overrides[slotId] = nextOverride;
      else delete char.overrides[slotId];
      const itemName = ITEMS[itemId]?.name || itemId;

      if (canSave) {
        if (localPreviewOverrides[char.slug]) delete localPreviewOverrides[char.slug][slotId];
        renderAll();
        saveOverridesToServer(
          char.slug,
          { overrides: { [slotId]: nextOverride } },
          nextOverride
            ? `Saved ${char.name}'s ${slotLabel} target: ${itemName}`
            : `Reset ${char.name}'s ${slotLabel} target back to default BiS`,
        );
      } else {
        if (char.slug) {
          if (!localPreviewOverrides[char.slug]) localPreviewOverrides[char.slug] = {};
          localPreviewOverrides[char.slug][slotId] = nextOverride;
          syncLiveEquipmentIntoPlannerRoster();
        }
        showToast(`Previewed ${char.name}'s ${slotLabel} as ${itemName} (local preview only)`);
        renderAll();
      }
    };

    const altCards = slotDef.options.map((opt) => {
      const item = ITEMS[opt.itemId];
      if (!item) return null;
      const isSelected = opt.itemId === selectedOpt.itemId;
      const isWorn = equipAnalysis.equippedBisItemIds.has(item.id);
      const isSeen = !isWorn && equipAnalysis.seenBisItemIds.has(item.id);
      const tierMeta = TIER_META[opt.tier] || TIER_META.bis;
      const srcMeta = SOURCE_TYPES[item.sourceType] || SOURCE_TYPES.dungeon;

      const demand = masterMap.get(item.id);
      const others = demand
        ? Array.from(new Map(demand.entries.filter((e) => e.char.id !== char.id).map((e) => [e.char.id, e.char])).values())
        : [];

      return h(`div.pl-alt-card${isSelected ? '.selected' : ''}`, {
        role: 'button',
        tabindex: '0',
        onclick: () => selectItem(item.id),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectItem(item.id); } },
      },
        h('div.pl-alt-top',
          h('div.pl-alt-title',
            h(`span.pl-item-name.g-name.q-${item.quality}`, item.name),
            h(`span.pl-tier.pl-tier-${opt.tier}`, { title: tierMeta.desc }, tierMeta.label),
            isPvpOption(item, opt) ? h('span.pl-pvp-tag', { title: 'PvP / Battleground optional alternative' }, 'PvP') : null,
            isWorn ? h('span.pl-eq-badge.pl-eq-wear', '⚔ Wearing In-Game') : null,
            isSeen ? h('span.pl-eq-badge.pl-eq-seen', '✓ Seen Before') : null,
          ),
          isSelected ? h('span.pl-sel-pill', '✓ Planned') : h('span.pl-sel-out', 'Select'),
        ),
        renderStatLine(item.stats),
        h('div.pl-alt-meta',
          h('div',
            h('span.pl-src-badge', { style: { color: srcMeta.color } }, `${srcMeta.icon} ${srcMeta.label}`),
            ' ',
            h('strong', item.location),
          ),
          h('div', 'Dropped by / Source: ', h('span.pl-alt-src', item.droppedBy)),
        ),
        opt.note ? h('div.pl-alt-note', opt.note) : null,
        others.length ? h('div.pl-alt-cont', '⚡ Contested in your group — also needed by: ', h('strong', others.map((o) => o.name).join(', '))) : null,
      );
    }).filter(Boolean);

    nodes.push(h('div.pl-drawer-sec',
      h('div.pl-drawer-sec-head', h('span', `Gear Options (${slotDef.options.length}) — BiS → Sidegrade → Pre-BiS → Easy`)),
      h('div.pl-alt-list', altCards),
    ));

    // Enchants section
    const allEnchantIds = [slotDef.enchantId, ...(slotDef.altEnchantIds || [])].filter(Boolean);
    const selectEnchant = (encId) => {
      const bis = getSpecBis(char);
      const defaultEnc = bis[slotId]?.enchantId;
      const nextEnc = encId === defaultEnc ? null : encId;
      if (nextEnc) char.enchantOverrides[slotId] = nextEnc;
      else delete char.enchantOverrides[slotId];
      const encName = ENCHANTS[encId]?.name || encId;

      if (canSave) {
        if (localPreviewEnchants[char.slug]) delete localPreviewEnchants[char.slug][slotId];
        renderAll();
        saveOverridesToServer(
          char.slug,
          { enchantOverrides: { [slotId]: nextEnc } },
          nextEnc
            ? `Saved ${char.name}'s ${slotLabel} enchant: ${encName}`
            : `Reset ${char.name}'s ${slotLabel} enchant back to default`,
        );
      } else {
        if (char.slug) {
          if (!localPreviewEnchants[char.slug]) localPreviewEnchants[char.slug] = {};
          localPreviewEnchants[char.slug][slotId] = nextEnc;
        }
        showToast(`Previewed enchant ${encName} (local preview only)`);
        renderAll();
      }
    };

    if (allEnchantIds.length) {
      nodes.push(h('div.pl-drawer-sec',
        h('div.pl-drawer-sec-head',
          h('span', `Best & Alternative Enchants for ${slotLabel}`),
          h('span', 'Click to apply'),
        ),
        h('div.pl-alt-list', allEnchantIds.map((encId, idx) => {
          const enc = ENCHANTS[encId];
          if (!enc) return null;
          const isSelected = enchant && enchant.id === enc.id;
          return h(`div.pl-alt-card${isSelected ? '.selected' : ''}`, {
            role: 'button',
            tabindex: '0',
            onclick: () => selectEnchant(enc.id),
            onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectEnchant(enc.id); } },
          },
            h('div.pl-alt-top',
              h('div.pl-alt-title',
                h('span.pl-ench-name', enc.name),
                h(`span.pl-tier.${idx === 0 ? 'pl-tier-bis' : 'pl-tier-sidegrade'}`, idx === 0 ? 'Best Enchant' : 'Alternative'),
                enc.foreverNew ? h('span.pl-forever-tag', 'Forever New') : null,
              ),
              isSelected ? h('span.pl-sel-pill', '✓ Active') : h('span.pl-sel-out', 'Use'),
            ),
            h('div.pl-item-stats', enc.stats),
            h('div.pl-alt-meta', `Source: ${enc.source}`),
          );
        }).filter(Boolean)),
      ));
    } else {
      nodes.push(h('div.pl-drawer-sec',
        h('div.pl-drawer-sec-head', h('span', 'Slot Enchant')),
        h('div.pl-alt-card.disabled', h('div.pl-item-stats', `No enchant applies to ${slotLabel} in WoW Forever Phase 1.`)),
      ));
    }

    $('pl-drawer-body').replaceChildren(...nodes);
  }

  // =========================================================================
  // FULL RENDER ORCHESTRATOR
  // =========================================================================
  function renderAll() {
    if (!catalogLoaded) return;
    const masterMap = buildMasterCollectionMap();
    renderHeaderAndBadges(masterMap);
    if (state.subtab !== 'guild') {
      renderRoster();
    }
    if (state.subtab === 'characters') renderCharacterTables(masterMap);
    else if (state.subtab === 'master') renderMasterView(masterMap);
    else if (state.subtab === 'enchants') renderEnchantsView();
    else if (state.subtab === 'guild') renderGuildView();
    if (state.drawer) renderDrawer();
    saveState();
  }

  // =========================================================================
  // EVENTS & BOOTSTRAP
  // =========================================================================
  function bindStaticEvents() {
    for (const btn of document.querySelectorAll('.pl-subtab')) {
      btn.addEventListener('click', () => {
        state.subtab = btn.dataset.plTab;
        renderAll();
      });
    }

    $('pl-save').addEventListener('click', savePendingChangesToServer);
    $('pl-discard').addEventListener('click', discardPendingChanges);
    $('pl-share').addEventListener('click', copyShareLink);

    $('pl-reset').addEventListener('click', () => {
      state.roster = [];
      localPreviewOverrides = {};
      localPreviewEnchants = {};
      state.selectedCharFilter = 'all';
      state.masterSearch = '';
      state.masterSourceType = 'all';
      state.masterLocation = 'all';
      state.masterChar = 'all';
      state.masterMyGearOnly = false;
      state.masterContestedWithMe = false;
      state.masterContestedOnly = false;
      state.masterHideCollected = false;
      state.enchantMyOnly = false;
      state.enchantHideCollected = false;
      $('pl-master-search').value = '';
      history.replaceState(null, '', '#planning');
      lastAppliedPlanHash = null;
      showToast('Cleared planner roster and filters');
      renderAll();
    });

    $('pl-pick-guild').addEventListener('click', () => {
      state.subtab = 'guild';
      renderAll();
    });

    $('pl-add-member').addEventListener('click', () => {
      const classKeys = getAllowedClasses().map((c) => c.id);
      const used = new Set(state.roster.map((c) => c.classId));
      const nextClass = classKeys.find((k) => !used.has(k)) || classKeys[state.roster.length % classKeys.length];
      const nextSpec = Object.keys(CLASSES[nextClass].specs)[0];
      state.roster.push(createCharacter({
        name: state.roster.length === 0 ? 'You' : `Member ${state.roster.length + 1}`,
        faction: getGuildFaction(),
        classId: nextClass,
        specId: nextSpec,
        isYou: state.roster.length === 0,
      }));
      showToast(`Added ${CLASSES[nextClass].name} to your group`);
      renderAll();
    });

    $('pl-hide-collected-chars').addEventListener('change', (e) => {
      state.hideCollectedChars = e.target.checked;
      renderAll();
    });

    $('pl-reset-swaps').addEventListener('click', async () => {
      const ownedResets = [];
      for (const c of state.roster) {
        if (canSaveOverridesFor(c.slug)) {
          const sp = serverPlanning[c.slug];
          const clearItems = {};
          const clearEnchants = {};
          for (const slotId of Object.keys({ ...(sp?.overrides || {}), ...(c.overrides || {}) })) clearItems[slotId] = null;
          for (const slotId of Object.keys({ ...(sp?.enchantOverrides || {}), ...(c.enchantOverrides || {}) })) clearEnchants[slotId] = null;
          if (Object.keys(clearItems).length || Object.keys(clearEnchants).length) {
            ownedResets.push({ slug: c.slug, overrides: clearItems, enchantOverrides: clearEnchants });
          }
          c.overrides = {};
          c.enchantOverrides = {};
          delete localPreviewOverrides[c.slug];
          delete localPreviewEnchants[c.slug];
        } else if (c.slug) {
          delete localPreviewOverrides[c.slug];
          delete localPreviewEnchants[c.slug];
          c.overrides = effectiveOverridesFor(c.slug, 'overrides');
          c.enchantOverrides = effectiveOverridesFor(c.slug, 'enchantOverrides');
        } else {
          c.overrides = {};
          c.enchantOverrides = {};
        }
      }
      renderAll();
      if (ownedResets.length) {
        for (const r of ownedResets) {
          await saveOverridesToServer(r.slug, { overrides: r.overrides, enchantOverrides: r.enchantOverrides }, null);
        }
        showToast('Reset your saved swaps & local previews back to default BiS');
      } else {
        showToast('Cleared local preview swaps');
      }
    });

    $('pl-master-search').addEventListener('input', (e) => {
      state.masterSearch = e.target.value;
      renderMasterView(buildMasterCollectionMap());
    });

    $('pl-mode-flat').addEventListener('click', () => { state.masterGroupMode = 'flat'; renderAll(); });
    $('pl-mode-location').addEventListener('click', () => { state.masterGroupMode = 'location'; renderAll(); });
    $('pl-master-location').addEventListener('change', (e) => { state.masterLocation = e.target.value; renderMasterView(buildMasterCollectionMap()); });
    $('pl-master-char').addEventListener('change', (e) => { state.masterChar = e.target.value; renderMasterView(buildMasterCollectionMap()); });
    $('pl-master-my-only').addEventListener('change', (e) => { state.masterMyGearOnly = e.target.checked; renderMasterView(buildMasterCollectionMap()); });
    $('pl-master-contested-me').addEventListener('change', (e) => { state.masterContestedWithMe = e.target.checked; renderMasterView(buildMasterCollectionMap()); });
    $('pl-master-contested-only').addEventListener('change', (e) => { state.masterContestedOnly = e.target.checked; renderMasterView(buildMasterCollectionMap()); });
    $('pl-master-hide-collected').addEventListener('change', (e) => { state.masterHideCollected = e.target.checked; renderMasterView(buildMasterCollectionMap()); });

    $('pl-enchant-my-only').addEventListener('change', (e) => { state.enchantMyOnly = e.target.checked; renderEnchantsView(); });
    $('pl-enchant-hide-collected').addEventListener('change', (e) => { state.enchantHideCollected = e.target.checked; renderEnchantsView(); });

    $('pl-drawer-close').addEventListener('click', closeAlternativesDrawer);
    $('pl-drawer-backdrop').addEventListener('click', closeAlternativesDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.drawer) closeAlternativesDrawer();
    });

    window.addEventListener('hashchange', () => {
      if (catalogLoaded && applySharedPlanFromHash()) {
        if (state.subtab === 'guild') state.subtab = 'characters';
        renderAll();
      }
    });
  }

  async function loadCatalog() {
    if (catalogLoaded) return;
    if (!catalogPromise) {
      catalogPromise = api('/planner-data.json').then((d) => {
        ITEMS = d.items || {};
        ITEMS_BY_WOWID = {};
        for (const it of Object.values(ITEMS)) {
          if (it?.wowId && !ITEMS_BY_WOWID[it.wowId]) ITEMS_BY_WOWID[it.wowId] = it;
        }
        ENCHANTS = d.enchants || {};
        BIS_LISTS = d.bisLists || {};
        BIS_META = d.meta || null;
        catalogLoaded = true;
      });
    }
    return catalogPromise;
  }

  async function activate() {
    if (!initialized) {
      $('pl-loading').hidden = false;
      $('pl-body').hidden = true;
      try {
        await loadCatalog();
        loadGuildPrefs();
        loadPendingChanges();
        loadInitialState();
        bindStaticEvents();
        initialized = true;
        $('pl-loading').hidden = true;
        $('pl-body').hidden = false;
        handleAuthReturnParam();
        renderAll();
        // Pull live auth + guild roster + gear + server-saved check-offs
        Promise.all([loadAuthState(), refreshTrackerData()]).then(() => { if (active) renderAll(); });
      } catch (err) {
        $('pl-loading').textContent = `Couldn't load planner data (${err.message}).`;
      }
    } else {
      handleAuthReturnParam();
      if (applySharedPlanFromHash() && state.subtab === 'guild') state.subtab = 'characters';
      renderAll();
      Promise.all([loadAuthState(), refreshTrackerData()]).then(() => { if (active) renderAll(); });
    }
  }

  document.addEventListener('wf:view', (e) => {
    active = e.detail === 'planning';
    clearInterval(timer);
    if (active) {
      activate();
      timer = setInterval(() => { if (!document.hidden && active) refreshTrackerData({ fresh: true }); }, 120_000);
    } else if (state.drawer) {
      closeAlternativesDrawer();
    }
  });

  // Opened straight on #planning or #planning?plan=...
  if (location.hash.slice(1).split('?')[0] === 'planning') {
    document.dispatchEvent(new CustomEvent('wf:view', { detail: 'planning' }));
  }
})();
