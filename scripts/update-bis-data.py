#!/usr/bin/env python3
"""
Reproducible BiS data pipeline for World of Warcraft: Forever.

Scrapes & combines:
  1. wowtbc.gg (primary source — all 30 specs via Gatsby page-data.json)
  2. wowhead.com/forever (secondary source — 29 specs via BBCode guide markup)
  3. wowhead.com/forever/item=<id>&xml (metadata for Wowhead-patched items absent from wowtbc.gg)

Merge policy (Option 1 — "wowtbc.gg primary + targeted Wowhead gap-patching"):
  - Keeps wowtbc.gg as the primary ranked base (all 30 specs, stats, sources, enchants, % deltas).
  - Enforces Horde/Alliance faction-twin symmetry on dual-faction classes so Horde and Alliance
    guilds see equivalent, complete lists once filtered to their guild's faction.
  - Patches missing Wowhead BiS items (situational/AoE BiS like Deep Jungle Rifle & Bloodseeker,
    plus the WoW: Forever items absent from wowtbc.gg) right after wowtbc.gg's #1 pick while
    skipping stale Classic Era Tier 0.5 IDs and random-suffix world drop greens.
  - Annotates existing wowtbc.gg alternatives that Wowhead considers BiS with wowheadBis=true.
  - Tags every faction-restricted item with "faction": "horde" | "alliance" in
    public/planner-data.json and a 5th tuple element "H" | "A" in src/bis-lists.json.

Outputs:
  - public/planner-data.json  (Planning tab full catalog)
  - src/bis-lists.json        (Gear tab & Roster Pre-BiS slim catalog)

Zero third-party dependencies (Python 3 standard library only).

Usage:
  python3 scripts/update-bis-data.py                          # Full live scrape + merge + write
  python3 scripts/update-bis-data.py --cache-dir /tmp/bis     # Save raw caches while scraping
  python3 scripts/update-bis-data.py --offline /tmp/bis       # Rebuild outputs from saved caches
  python3 scripts/update-bis-data.py --dry-run                # Preview summary without writing
"""

import argparse
import copy
import datetime
import html as html_lib
import importlib.util
import json
import pathlib
import re
import sys
import time
sys.dont_write_bytecode = True
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent
PLANNER_OUT = ROOT / "public" / "planner-data.json"
BIS_LISTS_OUT = ROOT / "src" / "bis-lists.json"
RAID_PREVIEW_PATH = ROOT / "public" / "raid-loot-preview.json"
STATE_PATH = ROOT / "data" / "bis-source-state.json"
USER_AGENT = "Mozilla/5.0 (compatible; WoWForeverBisUpdater/1.0)"
# Distinct status for ` --changed-only` when every checked source is unchanged.
EXIT_UNCHANGED = 3

# Load reusable Wowhead parser from scripts/compare-wowhead-bis.py
_spec = importlib.util.spec_from_file_location("compare_wowhead_bis", SCRIPT_DIR / "compare-wowhead-bis.py")
_wh_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_wh_mod)

import bis_daily
bis_daily.configure(_wh_mod.fetch_conditional)

# All 30 canonical wowtbc.gg WoW: Forever specs: specKey -> (url_slug, display_name)
WOWTBC_SPECS = {
    "druid:balance": ("balance-druid", "Balance"),
    "druid:feral_dps": ("feral-dps-druid", "Feral (Cat)"),
    "druid:feral_tank": ("feral-tank-druid", "Feral (Bear)"),
    "druid:restoration": ("restoration-druid", "Restoration"),
    "hunter:beast_mastery": ("beast-mastery-hunter", "Beast Mastery"),
    "hunter:marksmanship": ("marksmanship-hunter", "Marksmanship"),
    "hunter:survival": ("survival-hunter", "Survival"),
    "hunter:survival_melee": ("survival-melee-hunter", "Survival (Melee)"),
    "mage:arcane": ("arcane-mage", "Arcane"),
    "mage:fire": ("fire-mage", "Fire"),
    "mage:frost": ("frost-mage", "Frost"),
    "paladin:holy": ("holy-paladin", "Holy"),
    "paladin:protection": ("protection-paladin", "Protection"),
    "paladin:retribution": ("retribution-paladin", "Retribution"),
    "paladin:shockadin": ("shockadin-paladin", "Shockadin"),
    "priest:discipline": ("discipline-priest", "Discipline"),
    "priest:holy": ("holy-priest", "Holy"),
    "priest:shadow": ("shadow-priest", "Shadow"),
    "rogue:assassination": ("assassination-rogue", "Assassination"),
    "rogue:combat": ("combat-rogue", "Combat"),
    "rogue:subtlety": ("subtlety-rogue", "Subtlety"),
    "shaman:elemental": ("elemental-shaman", "Elemental"),
    "shaman:enhancement": ("enhancement-shaman", "Enhancement"),
    "shaman:restoration": ("restoration-shaman", "Restoration"),
    "warlock:affliction": ("affliction-warlock", "Affliction"),
    "warlock:demonology": ("demonology-warlock", "Demonology"),
    "warlock:destruction": ("destruction-warlock", "Destruction"),
    "warrior:arms": ("arms-warrior", "Arms"),
    "warrior:fury": ("fury-warrior", "Fury"),
    "warrior:protection": ("protection-warrior", "Protection"),
}

CLASS_FACTION_LOCK = {
    "paladin": "alliance",
    "shaman": "horde",
}

WOWTBC_SLOT_MAP = {
    "head": "head",
    "neck": "neck",
    "shoulder": "shoulders",
    "shoulders": "shoulders",
    "back": "back",
    "chest": "chest",
    "wrist": "wrists",
    "wrists": "wrists",
    "hands": "hands",
    "waist": "waist",
    "legs": "legs",
    "feet": "feet",
    "finger 1": "ring1",
    "finger 2": "ring2",
    "ring 1": "ring1",
    "ring 2": "ring2",
    "ring1": "ring1",
    "ring2": "ring2",
    "trinket 1": "trinket1",
    "trinket 2": "trinket2",
    "trinket1": "trinket1",
    "trinket2": "trinket2",
    "weapon": "mainHand",
    "main hand": "mainHand",
    "mainhand": "mainHand",
    "two-hand": "mainHand",
    "off hand": "offHand",
    "offhand": "offHand",
    "shield": "offHand",
    "ranged": "ranged",
    "relic": "ranged",
    "idol": "ranged",
    "libram": "ranged",
    "totem": "ranged",
    "wand": "ranged",
}

SLOT_ORDER = [
    "head", "neck", "shoulders", "back", "chest", "wrists", "hands",
    "waist", "legs", "feet", "ring1", "ring2", "trinket1", "trinket2",
    "mainHand", "offHand", "ranged",
]

# Verified (Alliance wowId, Horde wowId) faction-twin pairs across Classic & WoW: Forever.
# Used both for authoritative faction tagging AND for mirroring missing twins on dual-faction classes.
FACTION_TWINS = [
    # Classic quest / dungeon faction twins
    (7673, 7888),     # Talvash's Enhancing Necklace <-> Jarkal's Enhancing Necklace
    (12543, 12545),   # Songstone of Ironforge <-> Eye of Orgrimmar
    (12548, 12544),   # Magni's Will <-> Thrall's Resolve
    (17904, 17909),   # Stormpike Insignia Rank 6 <-> Frostwolf Insignia Rank 6
    (270275, 19120),  # Cleansed Vilebranch Medallion <-> Rune of the Guard Captain
    (270276, 270225), # Cleansed Vilebranch Icon <-> Jewel of the Guard Captain
    # Alterac Valley (Stormpike Guard <-> Frostwolf Clan)
    (19086, 19085),   # Stormpike Sage's Cloak <-> Frostwolf Advisor's Cloak
    (19091, 19087),   # Stormpike Plate Girdle <-> Frostwolf Plate Belt
    (19094, 19090),   # Stormpike Cloth Girdle <-> Frostwolf Cloth Belt
    (19097, 19095),   # Stormpike Soldier's Pendant <-> Frostwolf Legionnaire's Pendant
    (19098, 19096),   # Stormpike Sage's Pendant <-> Frostwolf Advisor's Pendant
    (19100, 19099),   # Electrified Dagger <-> Glacial Blade
    (19102, 19101),   # Crackling Staff <-> Whiteout Staff
    (19104, 19103),   # Stormstrike Hammer <-> Frostbite
    # Warsong Gulch (Silverwing Sentinels <-> Warsong Outriders)
    (19514, 19510),   # Protector's Band <-> Legionnaire's Band
    (19522, 19518),   # Lorekeeper's Ring <-> Advisor's Ring
    (19530, 19526),   # Caretaker's Cape <-> Battle Healer's Cloak
    (19538, 19534),   # Sentinel's Medallion <-> Scout's Medallion
    (19546, 19542),   # Sentinel's Blade <-> Scout's Blade
    (19554, 19550),   # Protector's Sword <-> Legionnaire's Sword
    (19562, 19558),   # Outrunner's Bow <-> Outrider's Bow
    (19570, 19566),   # Lorekeeper's Staff <-> Advisor's Gnarled Staff
    (22672, 22651),   # Sentinel's Plate Legguards <-> Outrider's Plate Legguards
    (22748, 22673),   # Sentinel's Chain Leggings <-> Outrider's Chain Leggings
    (22750, 22741),   # Sentinel's Lizardhide Pants <-> Outrider's Lizardhide Pants
    (22752, 22747),   # Sentinel's Silk Leggings <-> Outrider's Silk Leggings
    # Arathi Basin (The League of Arathor <-> The Defilers)
    (20041, 20204),   # Highlander's Plate Girdle <-> Defiler's Plate Girdle
    (20042, 20177),   # Highlander's Lamellar Girdle <-> Defiler's Lamellar Girdle
    (20043, 20150),   # Highlander's Chain Girdle <-> Defiler's Chain Girdle
    (20044, 20195),   # Highlander's Mail Girdle <-> Defiler's Mail Girdle
    (20045, 20190),   # Highlander's Leather Girdle <-> Defiler's Leather Girdle
    (20047, 20163),   # Highlander's Cloth Girdle <-> Defiler's Cloth Girdle
    (20048, 20208),   # Highlander's Plate Greaves <-> Defiler's Plate Greaves
    (20049, 20181),   # Highlander's Lamellar Greaves <-> Defiler's Lamellar Greaves
    (20052, 20186),   # Highlander's Leather Boots <-> Defiler's Leather Boots
    (20054, 20159),   # Highlander's Cloth Boots <-> Defiler's Cloth Boots
    (20056, 20194),   # Highlander's Mail Pauldrons <-> Defiler's Mail Pauldrons
    (20057, 20212),   # Highlander's Plate Spaulders <-> Defiler's Plate Spaulders
    (20058, 20184),   # Highlander's Lamellar Spaulders <-> Defiler's Lamellar Spaulders
    (20059, 20194),   # (kept primary pair below)
    (20061, 20176),   # Highlander's Epaulets <-> Defiler's Epaulets
    (20069, 20220),   # Ironbark Staff (A) <-> Ironbark Staff (H)
    (20070, 20214),   # Sageclaw <-> Mindfang
    (20071, 20072),   # Talisman of Arathor <-> Defiler's Talisman
    (20073, 20068),   # Cloak of the Honor Guard <-> Deathguard's Cloak
    # Classic PvP rank items
    (16482, 16547),   # Marshal's Plate Girdle <-> General's Plate Girdle
    # WoW: Forever Reputation (Theramore Expeditionary Force <-> Darkspear Raiders)
    (271928, 272083), # Clever Expeditionary's Spellblade <-> Darkspear Insurgent's Spellblade
    (271940, 272095), # Theramore Gauntlets <-> Raider Gauntlets
    (271945, 272097), # Theramore Handwraps <-> Raider Handwraps
    (271948, 272099), # Theramore Gloves <-> Raider Gloves
    (271953, 272103), # Theramore Shoulderpads <-> Darkspear Shoulderpads
    (271955, 272105), # Theramore Pauldrons <-> Darkspear Pauldrons
    (271956, 272106), # Theramore Epaulets <-> Darkspear Epaulets
    # WoW: Forever Premier PvP Weapons & Off-hands (Grand Marshal <-> High Warlord)
    (272850, 272603), # Premier Grand Marshal's Stave <-> Premier High Warlord's War Staff
    (272856, 272683), # Premier Grand Marshal's Mageblade <-> Premier High Warlord's Spellblade
    (278158, 272685), # Premier Grand Marshal's Tome of Power <-> Premier High Warlord's Tome of Destruction
    (272841, 272594), # Premier Grand Marshal's Bullseye <-> Premier High Warlord's Recurve
    (272839, 272592), # Premier Grand Marshal's Handaxe <-> Premier High Warlord's Cleaver
    # WoW: Forever Premier Warlock PvP (Dreadweave <-> Felweave)
    (272800, 272548), # Premier Dreadweave Robe <-> Premier Felweave Robe
    (272801, 272549), # Premier Dreadweave Mantle <-> Premier Felweave Shoulders
    (272794, 272552), # Premier Dreadweave Boots <-> Premier Felweave Boots
    (272796, 272553), # Premier Dreadweave Gloves <-> Premier Felweave Gloves
    (272807, 272554), # Premier Knight-Champion's Dreadweave Boots <-> Premier Centurion's Felweave Boots
    (272806, 272555), # Premier Knight-Captain's Dreadweave Cuffs <-> Premier Legionnaire's Felweave Bracers
    (272808, 272556), # Premier Lieutenant Commander's Dreadweave Gloves <-> Premier Champion's Felweave Gloves
    (272809, 272557), # Premier Knight-Captain's Dreadweave Sash <-> Premier Legionnaire's Felweave Belt
    (272804, 272558), # Premier Marshal's Dreadweave Shoulders <-> Premier General's Felweave Mantle
    (272802, 272559), # Premier Field Marshal's Dreadweave Coronal <-> Premier Warlord's Felweave Hood
    (272805, 272560), # Premier Field Marshal's Dreadweave Robe <-> Premier Warlord's Felweave Robe
    (272803, 272561), # Premier Marshal's Dreadweave Leggings <-> Premier General's Felweave Pants
    (272657, 272630), # Premier Dreadweave Legguards <-> Premier Felweave Legguards
    (272671, 272643), # Premier Dreadweave Cowl <-> Premier Felweave Cowl
]

# Remove accidental duplicate 20059 -> 20194; Highlander's Leather Shoulders (20059) <-> Defiler's Leather Shoulders (20175)
FACTION_TWINS = [(a, 20175 if a == 20059 else h) for a, h in FACTION_TWINS]

TWIN_OF = {}
EXPLICIT_FACTION = {}
for _a, _h in FACTION_TWINS:
    TWIN_OF[_a] = _h
    TWIN_OF[_h] = _a
    EXPLICIT_FACTION[_a] = "alliance"
    EXPLICIT_FACTION[_h] = "horde"

# Stale Classic Era Tier 0.5 item IDs occasionally linked by Wowhead/Endgame authors instead of WoW: Forever T0.5 IDs
STALE_CLASSIC_T05_IDS = {
    21995,  # Boots of Heroism (Forever: 226857 Battleboots of Heroism)
    22006,  # Darkmantle Gloves (Forever: 226829)
    22008,  # Darkmantle Spaulders (Forever: 226826)
    22011,  # Beastmaster's Bindings (Forever: 226885)
    22061,  # Beastmaster's Boots (Forever: 226881 Beastmaster's Treads)
    22064,  # Sorcerer's Boots (Forever: 226964)
    22066,  # Sorcerer's Gloves (Forever: 226966)
    22077,  # Deathmist Wraps (Forever: 226911)
    22078,  # Virtuous Belt (Forever: 226948)
    22084,  # Virtuous Sandals (Forever: 226952)
}

# Generic random-suffix BoE greens ("of Shadow Wrath" etc.) whose base IDs have no fixed stats
RANDOM_ENCHANT_GREEN_IDS = {
    10136,  # High Councillor's Bracers
    10141,  # High Councillor's Pants
    10247,  # Master's Boots
    10250,  # Master's Hat
    10252,  # Master's Leggings
    10253,  # Master's Mantle
    10255,  # Master's Belt
    15283,  # Lunar Wand
    15941,  # High Councillor's Scepter
}

QUALITY_MAP = {0: "poor", 1: "common", 2: "uncommon", 3: "rare", 4: "epic", 5: "legendary"}

INV_SLOT_TO_SLOT = {
    "Head": "head",
    "Neck": "neck",
    "Shoulder": "shoulders",
    "Back": "back",
    "Chest": "chest",
    "Wrist": "wrists",
    "Hands": "hands",
    "Waist": "waist",
    "Legs": "legs",
    "Feet": "feet",
    "Finger": "ring1",
    "Trinket": "trinket1",
    "Main Hand": "mainHand",
    "One-Hand": "mainHand",
    "Two-Hand": "mainHand",
    "Held In Off-hand": "offHand",
    "Off Hand": "offHand",
    "Shield": "offHand",
    "Ranged": "ranged",
    "Relic": "ranged",
    "Thrown": "ranged",
}

# Wowhead zone IDs -> canonical location labels matching wowtbc.gg conventions.
WOWHEAD_DUNGEON_ZONES = {
    209: "Shadowfang Keep",
    491: "Razorfen Kraul",
    717: "The Stockade",
    718: "Wailing Caverns",
    719: "Blackfathom Deeps",
    721: "Gnomeregan",
    722: "Razorfen Downs",
    796: "Scarlet Monastery",
    1176: "Zul'Farrak",
    1337: "Uldaman",
    1477: "The Temple of Atal'Hakkar",
    1581: "The Deadmines",
    1583: "Blackrock Spire",
    1584: "Blackrock Depths",
    2017: "Stratholme",
    2057: "Scholomance",
    2100: "Maraudon",
    2437: "Ragefire Chasm",
    2557: "Dire Maul",
    # Forever raids. Wowhead's zone name is "The Barrow Deeps"; the catalog
    # groups those drops as "Barrow Deeps". 2159 is Onyxia's Lair.
    2159: "Onyxia's Lair",
    16554: "Blackmaw Hold",
    16597: "Hyjal Summit",
    16871: "Barrow Deeps",
}

WOWHEAD_WORLD_ZONES = {
    12: "Elwynn Forest",
    14: "Durotar",
    15: "Dustwallow Marsh",
    16: "Azshara",
    17: "The Barrens",
    28: "Western Plaguelands",
    33: "Stranglethorn Vale",
    46: "Burning Steppes",
    47: "The Hinterlands",
    51: "Searing Gorge",
    85: "Tirisfal Glades",
    139: "Eastern Plaguelands",
    148: "Darkshore",
    331: "Ashenvale",
    357: "Feralas",
    361: "Felwood",
    405: "Desolace",
    406: "Stonetalon Mountains",
    440: "Tanaris",
    490: "Un'Goro Crater",
    493: "Moonglade",
    616: "Mount Hyjal",
    618: "Winterspring",
    1377: "Silithus",
    1519: "Stormwind City",
    1537: "Ironforge",
    1637: "Orgrimmar",
    2597: "Alterac Valley",
    3277: "Warsong Gulch",
    3358: "Arathi Basin",
}

WOWHEAD_PROFESSION_SKILLS = {
    164: "Blacksmithing",
    165: "Leatherworking",
    171: "Alchemy",
    197: "Tailoring",
    202: "Engineering",
    333: "Enchanting",
}

# Verified source metadata for items whose Wowhead Forever XML omits source/sourcemore,
# boss/quest name, or Undermine Real vendor cost.
KNOWN_XML_ITEM_SOURCES = {
    10845: ("dungeon", "The Temple of Atal'Hakkar", "Avatar of Hakkar"),
    13962: ("quest", "Quest — Blackrock Spire", "Quest: Maxwell's Mission / Warlord's Command (LBRS)"),
    13966: ("quest", "Quest — Blackrock Spire", "Quest: General Drakkisath's Demise / For The Horde! (UBRS)"),
    20682: ("world", "Silithus", "Prince Skaldrenox (Greater Windstone)"),
    20685: ("world", "Silithus", "Lord Skwol (Greater Windstone)"),
    21178: ("quest", "Quest — Silithus", "Quest: Volunteer's Battlegear (Cenarion Circle - Friendly)"),
    21186: ("quest", "Quest — Silithus", "Quest: Stalwart's Battlegear (Cenarion Circle - Revered)"),
    21187: ("quest", "Quest — Silithus", "Quest: Volunteer's Battlegear (Cenarion Circle - Friendly)"),
    272428: ("vendor", "Pix Xizzix (50 Tarnished Undermine Real)", "Pix Xizzix (Booty Bay)"),
}

T05_NAME_RE = re.compile(
    r"\b(of Heroism|Soulforge|Darkmantle|Beastmaster'?s|Sorcerer'?s|Virtuous|Deathmist|Feralheart|Five Thunders)\b",
    re.I,
)

XML_SCHEMA_VERSION = 2


def _infer_named_forever_source(name: str) -> tuple:
    if T05_NAME_RE.search(name or ""):
        return ("quest", "Quest / T0.5", "Tier 0.5 Quest Chain")
    return ("world", "Unknown Source", "Forever item (no fixed id yet)")


def _needs_source_enrichment(item: dict) -> bool:
    return source_unresolved(item) or _source_rank(item.get("location")) < 2


_PLACEHOLDER_LOCS = {"", "unknown source", "wow: forever"}
_PLACEHOLDER_BY = {"", "see wowhead", "endgame tools", "unknown", "unkown", "unknown boss"}


def _source_rank(location) -> int:
    loc = (location or "").strip().lower()
    if loc in _PLACEHOLDER_LOCS:
        return 0
    if loc == "world drop" or loc.startswith("world drop"):
        return 1
    return 2


def source_unresolved(item: dict) -> bool:
    """True when the source check would reject this item."""
    loc = str(item.get("location") or "").strip()
    by = str(item.get("droppedBy") or "").strip()
    if loc in ("", "WoW: Forever", "Unknown Source"):
        return True
    low = by.lower()
    if "see wowhead" in low or "see wowhead" in loc.lower():
        return True
    if re.match(r"^[,:\s()/-]+$", by) or by in ("Exalted", "Exalted with", "Revered", "Honored"):
        return True
    if low in _PLACEHOLDER_BY or "not confirmed" in low:
        return True
    return False


def _usable_resolved(src: dict) -> bool:
    if not src:
        return False
    loc = str(src.get("location") or "").strip()
    by = str(src.get("droppedBy") or "").strip()
    if loc.lower() in _PLACEHOLDER_LOCS or not by:
        return False
    low = by.lower()
    if low in _PLACEHOLDER_BY or "see wowhead" in low or "not confirmed" in low:
        return False
    if re.match(r"^[,:\s()/-]+$", by):
        return False
    return True


def _apply_better_source(item: dict, src: dict) -> bool:
    """Copy src onto item when it names a more specific place. Never replace a real drop with a placeholder."""
    if not _usable_resolved(src):
        return False
    new_rank = _source_rank(src.get("location"))
    old_rank = _source_rank(item.get("location"))
    if new_rank < old_rank:
        return False
    old_by = str(item.get("droppedBy") or "").strip()
    new_by = str(src.get("droppedBy") or "").strip()
    old_loc = str(item.get("location") or "").strip()
    new_loc = str(src.get("location") or "").strip()
    if old_rank == 2 and new_rank == 2:
        same_by = old_by.lower() == new_by.lower() or old_by.lower() in new_by.lower() or new_by.lower() in old_by.lower()
        if old_by and not same_by:
            return False
        if old_loc.lower() == new_loc.lower() and same_by:
            return False
    if old_rank == new_rank == 1 and old_loc == new_loc and old_by.lower() == new_by.lower():
        return False
    item["location"] = new_loc
    item["sourceType"] = src.get("sourceType") or item.get("sourceType") or "world"
    if old_by.lower() in _PLACEHOLDER_BY or old_rank < 2 or old_by.lower() in new_by.lower() or new_by.lower() in old_by.lower():
        item["droppedBy"] = new_by if len(new_by) >= len(old_by) or old_by.lower() in _PLACEHOLDER_BY else old_by
    return True


def _agree_sources(votes: dict) -> dict:
    """wowId -> source, only when every vote names the same place and dropper."""
    agreed = {}
    skipped = 0
    for wid, opts in votes.items():
        if len(opts) != 1:
            skipped += 1
            continue
        source_type, location, dropped_by = next(iter(opts))
        agreed[wid] = {"sourceType": source_type, "location": location, "droppedBy": dropped_by}
    if skipped:
        print(
            f"Left {skipped} items unchanged: guide or Endgame rows name more than one drop.",
            file=sys.stderr,
        )
    return agreed


def _guide_sources(wowhead_raw: dict):
    votes = {}
    notes = {}
    for spec in (wowhead_raw.get("specs") or {}).values():
        for rows in (spec.get("slots") or {}).values():
            for row in rows or []:
                for raw_id in row.get("itemIds") or []:
                    try:
                        wid = int(raw_id)
                    except (TypeError, ValueError):
                        continue
                    if row.get("sourceType") and row.get("location") and row.get("droppedBy"):
                        votes.setdefault(wid, set()).add((row["sourceType"], row["location"], row["droppedBy"]))
                    elif (row.get("source") or "").strip():
                        notes.setdefault(wid, row["source"].strip())
    return _agree_sources(votes), notes


def _endgame_sources(endgame: dict) -> dict:
    votes = {}
    for slots in (endgame or {}).values():
        for rows in (slots or {}).values():
            for row in rows or []:
                src = row.get("resolvedSource") or {}
                if not row.get("wowId") or not src.get("location") or not src.get("droppedBy"):
                    continue
                votes.setdefault(int(row["wowId"]), set()).add((src.get("sourceType") or "world", src["location"], src["droppedBy"]))
    return _agree_sources(votes)


def _catalog_has_weak_sources(planner: dict) -> bool:
    if not planner:
        return False
    return any(_source_rank(item.get("location")) < 2 or source_unresolved(item) for item in (planner.get("items") or {}).values())


def _endgame_rows_need_source(rows) -> bool:
    if not rows:
        return False
    for slot_rows in rows.values():
        for row in slot_rows or []:
            if "source" not in row:
                return True
    return False


def _backfill_endgame_sources(state: dict, cache, already: set) -> set:
    """Fetch Endgame pages saved before drop lines were kept. Gear changes join `work`; a new source string does not."""
    saved = state.setdefault("parsed", {}).setdefault("endgame", {})
    pending = [
        spec for spec in bis_daily.ENDGAME_SLUG
        if spec not in already and _endgame_rows_need_source(saved.get(spec))
    ]
    if not pending:
        return set()
    print(f"Reading Endgame drop lines for {len(pending)} specs...", file=sys.stderr)
    changed = set()

    def one(spec):
        slug = bis_daily.ENDGAME_SLUG[spec]
        url = f"{bis_daily.ENDGAME_ROOT}/{slug}"
        result = bis_daily._get(url, cache, timeout=40)
        rows = bis_daily.parse_endgame(result["body"]) if result.get("body") else None
        return spec, rows

    with ThreadPoolExecutor(max_workers=6) as ex:
        for spec, rows in ex.map(one, pending):
            prev = saved.get(spec)
            if rows is None:
                continue
            if bis_daily.endgame_gear_signature(rows) != bis_daily.endgame_gear_signature(prev):
                changed.add(spec)
            if rows != prev:
                saved[spec] = rows
    return changed


def slugify(name: str) -> str:
    s = re.sub(r"['’]", "", (name or "").strip().lower())
    s = re.sub(r"[^a-z0-9]+", "_", s).strip("_")
    return s or "item"


def fetch_text(url: str, cache=None, timeout=25) -> str:
    result = _wh_mod.fetch_conditional(url, cache=cache, timeout=timeout)
    if result["status"] != 200 or not result["body"]:
        raise RuntimeError(result.get("error") or f"GET {url} failed ({result['status']})")
    return result["body"]


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)


def utc_day(moment=None):
    return (moment or utc_now()).strftime("%Y-%m-%d")


def load_state(path: pathlib.Path) -> dict:
    if not path.exists():
        return {"version": 1, "urls": {}, "extracts": {"wowtbc": {}, "wowhead": {}}, "sets": {}, "weights": {}, "rotation": {}}
    data = json.loads(path.read_text("utf-8"))
    data.setdefault("version", 1)
    data.setdefault("urls", {})
    data.setdefault("extracts", {})
    data["extracts"].setdefault("wowtbc", {})
    data["extracts"].setdefault("wowhead", {})
    data.setdefault("sets", {})
    data.setdefault("weights", {})
    data.setdefault("rotation", {})
    return data


def rotation_window(state: dict, spec_keys, n: int, day: str) -> list:
    """Stable daily window. Spec i of the day is order[(ordinal * n + i) % len]."""
    order = list(state.get("rotation", {}).get("order") or [])
    if order != list(spec_keys):
        # Keep a saved order once it matches the spec set; otherwise pin sorted keys.
        if sorted(order) != sorted(spec_keys):
            order = sorted(spec_keys)
    state.setdefault("rotation", {})["order"] = order
    state["rotation"]["rule"] = "order[(YYYY-MM-DD ordinal * N + i) % len(order)] for i in 0..N-1, UTC"
    if n <= 0 or not order:
        return []
    ordinal = datetime.date.fromisoformat(day).toordinal()
    start = (ordinal * n) % len(order)
    return [order[(start + i) % len(order)] for i in range(min(n, len(order)))]


# =============================================================================
# 1. WOWTBC.GG LIVE SCRAPER (Gatsby page-data.json)
# =============================================================================

STAT_LABELS = {
    "strength": "Str",
    "agility": "Agi",
    "stamina": "Sta",
    "intellect": "Int",
    "spirit": "Spi",
    "armor": "Armor",
    "bonus_armor": "Bonus Armor",
    "block_value": "Block Value",
    "block": "Block",
    "defense": "Defense",
    "dodge": "Dodge",
    "parry": "Parry",
    "hit": "Hit",
    "crit": "Crit",
    "spell_hit": "Spell Hit",
    "spell_crit": "Spell Crit",
    "spell_power": "Spell Damage",
    "spell_damage": "Spell Damage",
    "healing": "Healing Power",
    "healing_power": "Healing Power",
    "attack_power": "AP",
    "ranged_attack_power": "Ranged AP",
    "feral_attack_power": "Feral AP",
    "mp5": "MP5",
    "hp5": "HP5",
    "expertise": "Expertise",
    "haste": "Haste",
    "spell_haste": "Spell Haste",
    "spell_penetration": "Spell Pen",
    "armor_penetration": "Armor Pen",
    "fire_power": "Fire Damage",
    "frost_power": "Frost Damage",
    "shadow_power": "Shadow Damage",
    "nature_power": "Nature Damage",
    "arcane_power": "Arcane Damage",
    "holy_power": "Holy Damage",
    "fire_res": "Fire Res",
    "frost_res": "Frost Res",
    "shadow_res": "Shadow Res",
    "nature_res": "Nature Res",
    "arcane_res": "Arcane Res",
}


def _signed_num(val) -> str:
    sign = "-" if val < 0 else "+"
    num = abs(val)
    if isinstance(num, float) and num == int(num):
        num = int(num)
    return f"{sign}{num}"


def format_wowtbc_stats(it: dict) -> str:
    parts = []
    sp = it.get("special_stats") or {}
    if sp.get("weapon_damage"):
        spd = sp.get("weapon_speed")
        dps = sp.get("weapon_dps")
        extra = []
        if spd:
            extra.append(f"{spd} Spd")
        if dps:
            extra.append(f"{dps} DPS")
        parts.append(f"{sp['weapon_damage']} ({', '.join(extra)})" if extra else str(sp["weapon_damage"]))
    raw_slot = (it.get("slot") or "").strip().lower()
    sub_type = (it.get("sub_type") or it.get("armor_type") or "").strip().lower()
    if sp.get("armor") and (sub_type == "shield" or raw_slot in ("shield", "offhand", "off-hand", "off hand", "back", "finger", "neck", "trinket") or sp.get("bonus_armor")):
        parts.append(f"{sp['armor']} Armor")
    if sp.get("block"):
        parts.append(f"{sp['block']} Block")
    if sp.get("bonus_armor"):
        parts.append(f"{_signed_num(sp['bonus_armor'])} Bonus Armor")

    prim = it.get("primary_stats") or {}
    for k in ("strength", "agility", "stamina", "intellect", "spirit"):
        if prim.get(k):
            parts.append(f"{_signed_num(prim[k])} {STAT_LABELS[k]}")

    sec = it.get("secondary_stats") or {}
    for k, v in sec.items():
        if v is None or k.endswith("_text"):
            continue
        if k.startswith(("use_", "equip_", "hit_", "proc_")):
            prefix = "Use: " if k.startswith("use_") else ("On Hit: " if k.startswith("hit_") else "")
            txt = str(v).strip()
            if prefix and not txt.lower().startswith(prefix.lower()):
                txt = prefix + txt
            parts.append(txt)
        elif isinstance(v, (int, float)) and v != 0:
            lbl = STAT_LABELS.get(k, k.replace("_", " ").title())
            pct = "%" if k in ("hit", "crit", "spell_hit", "spell_crit", "dodge", "parry", "block", "haste", "spell_haste") else ""
            parts.append(f"{_signed_num(v)}{pct} {lbl}")

    return bis_daily.normalize_stats_text(", ".join(parts))


ENCHANT_STAT_OVERRIDES = {
    "enchant_weapon_insight": "Chance on spell cast to increase Spirit by 100% for 10 sec.",
    "enchant_weapon_revelation": "Chance when a non-periodic spell fails to crit to grant 100% crit chance to your next non-periodic spell.",
    "enchant_weapon_crusader": "Chance on hit to heal for 100 and increase Strength by 100 for 15 sec.",
    "saf_t_ultra_precision_scope": "+2% Ranged Crit",
}


def normalize_enchant_stats(eid: str, raw_text: str) -> str:
    if eid in ENCHANT_STAT_OVERRIDES:
        return ENCHANT_STAT_OVERRIDES[eid]
    txt = re.sub(r"\s+", " ", (raw_text or "").strip())
    if not txt:
        return ""
    # Match compound "Healing and Spell Damage +N" before splitting on " and "
    m_hsd = re.fullmatch(r"Healing and Spell Damage\s+([+-]\d+)", txt, flags=re.I)
    if m_hsd:
        return f"{m_hsd.group(1)} Spell Power"
    # Split compound "X and Y" or "X, Y" enchant strings and standardize to "+N Stat"
    parts = re.split(r"\s+and\s+|,\s*", txt)
    out = []
    for p in parts:
        p = p.strip().rstrip(".")
        if not p:
            continue
        m = re.fullmatch(r"(.+?)\s+([+-]\d+(?:\.\d+)?%?)", p)
        if m:
            lbl, val = m.group(1).strip(), m.group(2).strip()
            low = lbl.lower()
            lbl = {
                "hp": "Health",
                "healing spells": "Healing",
                "damage spells": "Spell Damage",
                "healing and spell damage": "Spell Power",
            }.get(low, lbl)
            out.append(f"{val} {lbl}")
        else:
            out.append(p)
    return ", ".join(out)


def classify_wowtbc_source(it: dict):
    st = (it.get("source_type") or "").strip()
    src = (it.get("source") or "").strip()
    other = it.get("other_stats") or {}
    stl = st.lower()

    if "tarnished undermine real" in stl:
        loc = f"Pix Xizzix ({st})"
        return "vendor", loc, src or "Pix Xizzix (STV)"
    if stl == "honor vendor" or src.lower() == "pvp":
        return "pvp", st or "Honor Vendor", "PvP Honor Vendor"
    if stl == "crafted" or src.lower() in ("leatherworking", "tailoring", "blacksmithing", "enchanting", "engineering", "alchemy"):
        prof = src or "Profession"
        return "crafting", f"Crafting ({prof})", prof
    if stl == "reputation":
        return "reputation", f"Reputation ({src})" if src else "Reputation", src or "Reputation Vendor"
    if stl.startswith("quest"):
        qzone = (other.get("quest_zone") or "").strip()
        qlvl = other.get("quest_level")
        loc = f"{st} — {qzone}" if qzone else st
        by = f"Quest: {src}" if src else "Quest"
        if qlvl:
            by += f" (Lv {qlvl})"
        return "quest", loc, by
    if stl == "vendor":
        return "vendor", st, src or "Vendor"
    if not st or src.lower() == "world drop" or "rare spawn" in stl or stl in (
        "azshara", "duskwood", "westfall", "redridge mountains", "stranglethorn vale",
        "ashenvale", "wetlands", "hillsbrad foothills", "arathi highlands", "badlands",
        "eastern plaguelands", "western plaguelands", "winterspring", "silithus",
        "un'goro crater", "burning steppes", "tanaris", "feralas", "desolace",
        "the hinterlands", "swamp of sorrows", "dustwallow marsh", "stonetalon mountains",
        "the barrens", "fishing",
    ):
        loc = st if st else "World Drop / BoE"
        dc = it.get("drop_chance")
        by = src or "World drop"
        if dc is not None and by.lower() == "world drop":
            by = f"World drop ({int(round(dc * 100))}%)"
        return "world", loc, by
    return "dungeon", st, src or "Dungeon drop"


def normalize_wowtbc_slot(raw_slot: str) -> str:
    s = (raw_slot or "").strip().lower()
    if s in WOWTBC_SLOT_MAP:
        return WOWTBC_SLOT_MAP[s]
    if s == "finger":
        return "ring1"
    if s == "trinket":
        return "trinket1"
    if s in ("one-hand", "two-hand", "main-hand"):
        return "mainHand"
    if s in ("off-hand", "held in off-hand"):
        return "offHand"
    return s


def _wowtbc_spec_from_page(spec_key, slug, display_name, pc):
    bl = pc.get("bisList") or {}
    pre = bl.get("pre-raid") or {}
    gear_map = pre.get("gear") or {}
    ench_map = pre.get("enchants") or {}
    gear = {}
    enchants = {}
    for g in pc.get("gearData") or []:
        if isinstance(g, dict) and g.get("id"):
            gear[int(g["id"])] = g
    for e in pc.get("enchantsData") or []:
        if isinstance(e, dict) and e.get("id"):
            enchants[int(e["id"])] = e
    norm_slots = {}
    for raw_slot, entries in gear_map.items():
        slot_id = normalize_wowtbc_slot(raw_slot)
        if slot_id not in SLOT_ORDER or not isinstance(entries, list):
            continue
        opts = []
        for idx, entry in enumerate(entries):
            if not isinstance(entry, dict) or not entry.get("id"):
                continue
            wid = int(entry["id"])
            delta = entry.get("delta")
            delta_num = float(delta) if delta is not None else 0.0
            if delta_num == int(delta_num):
                delta_num = int(delta_num)
            opts.append({
                "wowId": wid,
                "name": entry.get("name") or "",
                "isBis": (idx == 0 and not entry.get("alternative")),
                "delta": delta_num,
            })
        if opts:
            norm_slots[slot_id] = {"options": opts, "enchantWowId": None}
    for raw_slot, e_obj in ench_map.items():
        slot_id = normalize_wowtbc_slot(raw_slot)
        if slot_id in norm_slots and isinstance(e_obj, dict) and e_obj.get("id"):
            norm_slots[slot_id]["enchantWowId"] = int(e_obj["id"])
    spec = {
        "specKey": spec_key,
        "name": display_name,
        "url": f"https://wowtbc.gg/warcraftforever/bis-list/{slug}/",
        "slots": norm_slots,
    }
    extra_phases = {}
    for pkey, pval in bl.items():
        if pkey == "pre-raid" or not isinstance(pval, dict):
            continue
        pgear = pval.get("gear") or {}
        phase_slots = {}
        for raw_slot, entries in pgear.items():
            slot_id = normalize_wowtbc_slot(raw_slot)
            if slot_id not in SLOT_ORDER or not isinstance(entries, list):
                continue
            p_opts = []
            for idx, entry in enumerate(entries):
                if not isinstance(entry, dict) or not (entry.get("name") or entry.get("id")):
                    continue
                ename = (entry.get("name") or "").strip()
                if not ename and entry.get("id") and int(entry["id"]) in gear:
                    ename = (gear[int(entry["id"])].get("name") or "").strip()
                if ename:
                    p_opts.append({
                        "name": ename,
                        "isBis": (idx == 0 and not entry.get("alternative")),
                        "rank": idx + 1,
                    })
            if p_opts:
                phase_slots[slot_id] = p_opts
        if phase_slots:
            extra_phases[pkey] = phase_slots
    if extra_phases:
        spec["extraPhases"] = extra_phases
    return spec, gear, enchants


def scrape_wowtbc_all(cache=None, extracts=None) -> dict:
    """Fetch all 30 specs from wowtbc.gg Gatsby page-data.json endpoints.

    Unchanged pages (304 or the same body hash) replay `extracts` and do not
    refresh gear rows. A new body is a change only when the parsed slots differ
    from the saved extract. A wrapper, ad, or clock in the JSON must not
    re-merge the spec.
    """
    specs_out = {}
    gear_by_wowid = {}
    enchants_by_wowid = {}
    changed = set()
    saved = extracts if isinstance(extracts, dict) else {}

    def fetch_spec(item):
        spec_key, (slug, display_name) = item
        url = f"https://wowtbc.gg/page-data/warcraftforever/bis-list/{slug}/page-data.json"
        result = _wh_mod.fetch_conditional(url, cache=cache, timeout=40)
        if result["status"] == 200 and result["body"] and (result["changed"] or spec_key not in saved):
            pc = json.loads(result["body"])["result"]["pageContext"]
            spec, gear, enchants = _wowtbc_spec_from_page(spec_key, slug, display_name, pc)
            material = spec_key not in saved or spec != saved.get(spec_key)
            return spec_key, spec, gear, enchants, material
        if result["status"] not in (200, 304) or not result.get("body"):
            prev = saved.get(spec_key)
            if not prev:
                raise RuntimeError(f"wowtbc.gg failed {url}: {result['status']} {result.get('error')}")
            return spec_key, prev, {}, {}, False
        prev = saved.get(spec_key)
        if not prev:
            if not result["body"]:
                raise RuntimeError(f"wowtbc.gg unchanged but no saved extract: {spec_key}")
            pc = json.loads(result["body"])["result"]["pageContext"]
            spec, gear, enchants = _wowtbc_spec_from_page(spec_key, slug, display_name, pc)
            return spec_key, spec, gear, enchants, True
        return spec_key, prev, {}, {}, False

    with ThreadPoolExecutor(max_workers=8) as ex:
        for spec_key, spec, gear, enchants, did_change in ex.map(fetch_spec, WOWTBC_SPECS.items()):
            specs_out[spec_key] = spec
            gear_by_wowid.update(gear)
            enchants_by_wowid.update(enchants)
            if did_change:
                changed.add(spec_key)
                saved[spec_key] = spec

    return {
        "source": "https://wowtbc.gg/warcraftforever/bis-list/",
        "scrapedAt": utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "phase": "pre-raid",
        "specs": dict(sorted(specs_out.items())),
        "gearData": {str(k): v for k, v in sorted(gear_by_wowid.items())},
        "enchantsData": {str(k): v for k, v in sorted(enchants_by_wowid.items())},
        "changedSpecs": sorted(changed),
    }


# =============================================================================
# 2. WOWHEAD ITEM XML FETCHER (for items not present in wowtbc.gg gearData)
# =============================================================================

def _wowhead_json_object(raw: str) -> dict:
    """Wowhead Forever XML currently writes the item object without its outer braces."""
    text = (raw or "").strip()
    if not text:
        return {}
    if text[0] not in "{[":
        text = "{" + text
    if text.startswith("{") and not text.endswith("}"):
        text = text + "}"
    try:
        data = json.loads(text)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def parse_wowhead_item_xml(wid: int, xml_str: str) -> dict:
    root = ET.fromstring(xml_str)
    it = root.find("item")
    if it is None:
        return {}
    name = (it.findtext("name") or f"Item #{wid}").strip()
    ilvl = int(it.findtext("level") or 0) or None
    q_el = it.find("quality")
    q_id = int(q_el.attrib.get("id", "3")) if q_el is not None else 3
    quality = QUALITY_MAP.get(q_id, "rare")
    subclass = (it.findtext("subclass") or "").strip()
    armor_type = re.sub(r"\s+Armor$", "", subclass) if subclass else ""
    inv_slot = (it.findtext("inventorySlot") or "").strip()
    slot = INV_SLOT_TO_SLOT.get(inv_slot, "")
    tip = it.findtext("htmlTooltip") or ""
    js = it.findtext("json") or ""

    bind = ""
    if "Binds when equipped" in tip:
        bind = "boe"
    elif "Binds when picked up" in tip:
        bind = "bop"

    # Extract readable stat lines from htmlTooltip
    stat_parts = []
    # Weapon damage / speed / dps
    dmg_m = re.search(r"<!--dmg-->([^<]+)", tip)
    spd_m = re.search(r"<!--spd-->([^<]+)", tip)
    dps_m = re.search(r"<!--dps-->([^<]+)", tip)
    if dmg_m:
        extra = []
        if spd_m:
            spd_num = re.search(r"(\d+(?:\.\d+)?)", spd_m.group(1))
            extra.append(f"{bis_daily._fmt_num(spd_num.group(1), 2) if spd_num else spd_m.group(1).strip()} Spd")
        if dps_m:
            dps_num = re.search(r"(\d+(?:\.\d+)?)", dps_m.group(1))
            extra.append(f"{bis_daily._fmt_num(dps_num.group(1), 1) if dps_num else dps_m.group(1).strip()} DPS")
        stat_parts.append(f"{dmg_m.group(1).strip()} ({', '.join(extra)})" if extra else dmg_m.group(1).strip())
    amr_m = re.search(r"<!--amr-->(\d+\s+Armor)", tip)
    if amr_m and (armor_type.lower() == "shield" or slot in ("offHand", "back", "ring1", "neck", "trinket1")):
        stat_parts.append(amr_m.group(1))
    for sm in re.finditer(r"<!--stat\d+-->([^<]+)", tip):
        stat_parts.append(html_lib.unescape(sm.group(1).strip()))
    # Forever prints some base stats outside <!--statN-->: hp5 in <!--ebstats-->,
    # and resistances as plain "+20 Nature Resistance" before the requirement line.
    # Set bonuses sit after "Requires Level" and must not be picked up here.
    stat_head = tip.split("Requires Level", 1)[0]
    for block in re.findall(r"<!--ebstats-->(.*?)<!--egstats-->", stat_head, flags=re.S):
        txt = re.sub(r"<[^>]+>", "", block)
        txt = re.sub(r"\s+", " ", html_lib.unescape(txt)).strip()
        if txt and txt not in stat_parts:
            stat_parts.append(txt)
    plain_head = re.sub(r"<[^>]+>", " ", stat_head)
    plain_head = re.sub(r"\s+", " ", html_lib.unescape(plain_head))
    for resist in re.finditer(
        r"\+\s*\d+\s+(?:Nature|Fire|Frost|Shadow|Arcane|All)\s+Resistance",
        plain_head,
    ):
        line = re.sub(r"\+\s+", "+", resist.group(0))
        if line not in stat_parts:
            stat_parts.append(line)
    # Match green Equip / Use / Chance on hit lines (both direct text and nested <a>/<span> tags)
    for eff_m in re.finditer(r'<span[^>]*class="q2"[^>]*>((?:Equip|Use|Chance on hit):.*?)</span>(?=\s*(?:<!--useText:\d+-->)?\s*(?:<br>|<!--itemEffects|<!--pvpEquip|<div))', tip, flags=re.S):
        txt = re.sub(r"<[^>]+>", "", eff_m.group(1))
        txt = re.sub(r"\s+", " ", html_lib.unescape(txt)).strip()
        if txt and txt not in stat_parts:
            stat_parts.append(txt)
    stats_str = bis_daily.normalize_stats_text(", ".join(stat_parts))

    # Extract reputation, class, side, source & sourcemore metadata from Wowhead Forever XML
    rep_m = re.search(
        r"Requires\s+(?:<a[^>]*>)?([^<]+?)(?:</a>)?\s*-\s*(Friendly|Honored|Revered|Exalted)\b",
        tip,
    )
    cls_list = re.findall(r"Classes:[^<]*<a[^>]*>([^<]+)<", tip)
    # Forever XML currently emits the item JSON object without its outer braces.
    meta = _wowhead_json_object(js)
    side = meta.get("side")
    if not isinstance(side, int):
        side_m = re.search(r'"side":(\d+)', js)
        side = int(side_m.group(1)) if side_m else None
    source_codes = []
    raw_source = meta.get("source")
    if isinstance(raw_source, list):
        source_codes = [int(x) for x in raw_source if isinstance(x, (int, float))]
    elif isinstance(raw_source, (int, float)):
        source_codes = [int(raw_source)]
    else:
        src_m = re.search(r'"source":(\[[^\]]*\])', js)
        if src_m:
            try:
                source_codes = [int(x) for x in json.loads(src_m.group(1)) if isinstance(x, (int, float))]
            except Exception:
                pass
    sourcemore = meta.get("sourcemore") if isinstance(meta.get("sourcemore"), list) else []
    if not sourcemore:
        sm_m = re.search(r'"sourcemore":(\[.*?\])', js)
        if sm_m:
            try:
                parsed_more = json.loads(sm_m.group(1))
                if isinstance(parsed_more, list):
                    sourcemore = parsed_more
            except Exception:
                pass
    if not slot:
        slot = bis_daily.slot_from_item_name(name)

    # Infer sourceType / location / droppedBy cleanly (never default unknown items to a fake "WoW: Forever" dungeon)
    source_type, location, dropped_by = _infer_source_from_xml(
        wid, name, bind, rep_m, source_codes, sourcemore
    )

    return {
        "wowId": wid,
        "schemaVersion": XML_SCHEMA_VERSION,
        "name": name,
        "quality": quality,
        "slot": slot,
        "armorType": armor_type,
        "ilvl": ilvl,
        "bind": bind,
        "stats": stats_str,
        "sourceType": source_type,
        "location": location,
        "droppedBy": dropped_by,
        "xmlSide": side,
        "xmlClasses": cls_list,
        "xmlRep": f"{rep_m.group(1).strip()} - {rep_m.group(2).strip()}" if rep_m else None,
        "unique": "Unique" in tip,
    }


def _infer_source_from_xml(wid: int, name: str, bind: str, rep_m, source_codes: list, sourcemore: list) -> tuple:
    if wid in KNOWN_XML_ITEM_SOURCES:
        return KNOWN_XML_ITEM_SOURCES[wid]

    if rep_m:
        rep_name, rep_rank = rep_m.group(1).strip(), rep_m.group(2).strip()
        return ("reputation", f"Reputation ({rep_name} - {rep_rank})", f"{rep_name} - {rep_rank}")

    if (
        any(isinstance(x, dict) and x.get("p") for x in sourcemore)
        or 3 in source_codes
        or name.startswith("Premier ")
        or re.search(r"\b(Marshal's|General's|Warlord's|Grand Marshal|High Warlord)\b", name)
    ):
        return ("pvp", "Honor Vendor", "PvP Honor Vendor")

    first_sm = next((x for x in sourcemore if isinstance(x, dict)), {})
    sm_name = str(first_sm.get("n") or "").strip()
    sm_zone = first_sm.get("z")
    sm_cat = first_sm.get("c")
    sm_skill = first_sm.get("s")
    sm_type = first_sm.get("t")

    # Crafted (source code 1 or spell entity t=6 / profession skill id)
    if 1 in source_codes or sm_type == 6 or sm_skill in WOWHEAD_PROFESSION_SKILLS:
        prof = WOWHEAD_PROFESSION_SKILLS.get(sm_skill) or "Profession"
        return ("crafting", f"Crafting ({prof})", prof)

    # Quest reward (source code 4 or quest entity t=5)
    if 4 in source_codes or sm_type == 5:
        zone_id = sm_zone or sm_cat
        zone = WOWHEAD_DUNGEON_ZONES.get(zone_id) or WOWHEAD_WORLD_ZONES.get(zone_id)
        loc = f"Quest — {zone}" if zone else "Quest"
        by = f"Quest: {sm_name}" if sm_name else (f"Quest ({zone})" if zone else "Quest Reward")
        return ("quest", loc, by)

    # Vendor (source code 5)
    if 5 in source_codes:
        if sm_name == "Pix Xizzix":
            return ("vendor", "Pix Xizzix (Tarnished Undermine Real)", "Pix Xizzix (Booty Bay)")
        zone = WOWHEAD_WORLD_ZONES.get(sm_zone) or WOWHEAD_DUNGEON_ZONES.get(sm_zone)
        loc = f"Vendor — {zone}" if zone else "Vendor"
        return ("vendor", loc, sm_name or "Vendor")

    # Drop (source code 2)
    if 2 in source_codes or sm_zone in WOWHEAD_DUNGEON_ZONES:
        if sm_zone in WOWHEAD_DUNGEON_ZONES:
            dung = WOWHEAD_DUNGEON_ZONES[sm_zone]
            return ("dungeon", dung, sm_name or dung)
        if sm_zone in WOWHEAD_WORLD_ZONES:
            zone = WOWHEAD_WORLD_ZONES[sm_zone]
            return ("world", zone, sm_name or f"{zone} Drop")
        if bind == "boe":
            return ("world", "World Drop / BoE", "World drop / Crafted (BoE)")
        return ("world", "World Drop", sm_name or "World Drop")

    if bind == "boe":
        return ("world", "World Drop / BoE", "World drop / Crafted (BoE)")

    return ("world", "Unknown Source", "See Wowhead")


def fetch_missing_xml_items(wow_ids: list, xml_cache: dict, url_cache=None) -> dict:
    to_fetch = [
        wid for wid in sorted(set(wow_ids))
        if str(wid) not in xml_cache
        or (xml_cache.get(str(wid)) or {}).get("schemaVersion", 0) < XML_SCHEMA_VERSION
    ]
    if not to_fetch:
        return xml_cache

    def fetch_one(wid):
        # Forever tooltip only. A Classic Wowhead page is never a stat source.
        url = f"https://www.wowhead.com/forever/item={wid}&xml"
        try:
            raw = fetch_text(url, cache=url_cache)
            parsed = parse_wowhead_item_xml(wid, raw)
            if parsed:
                parsed["statsSource"] = url
            return wid, parsed
        except Exception as e:
            print(f"  Warning: failed to fetch Wowhead Forever XML for {wid}: {e}", file=sys.stderr)
            return wid, {}

    with ThreadPoolExecutor(max_workers=8) as ex:
        for wid, parsed in ex.map(fetch_one, to_fetch):
            if parsed:
                xml_cache[str(wid)] = parsed
    return xml_cache


# =============================================================================
# 3. AUTHORITATIVE FACTION TAGGING (ZERO FALSE POSITIVES)
# =============================================================================

HORDE_REPS = ("darkspear raiders", "frostwolf clan", "the defilers", "warsong outriders")
ALLIANCE_REPS = ("theramore expeditionary force", "stormpike guard", "the league of arathor", "silverwing sentinels")

ALLIANCE_PVP_RE = re.compile(
    r"\b(grand marshal|field marshal|marshal's|commander's|lieutenant commander|"
    r"knight-captain|knight-champion|knight-lieutenant|knight's|master sergeant|"
    r"sergeant major|luminous|chevalier|dreadweave|highlander's|sentinel's|protector's|lorekeeper's|caretaker's)\b",
    re.I,
)
HORDE_PVP_RE = re.compile(
    r"\b(high warlord|warlord's|general's|champion's|centurion's|legionnaire's|"
    r"blood guard|stone guard|first sergeant|senior sergeant|linkmail|linked|ringmail|"
    r"felweave|dragonhide|mortarplate|shadowhide|magus|satin|defiler's|outrider's|advisor's|scout's|deathguard's)\b",
    re.I,
)


def determine_faction(item: dict, xml_meta: dict = None):
    """Return 'alliance', 'horde', or None (neutral) with strict zero-false-positive rules."""
    wid = int(item.get("wowId") or 0)
    if wid in EXPLICIT_FACTION:
        return EXPLICIT_FACTION[wid]

    name = (item.get("name") or "").strip()
    loc = (item.get("location") or "").strip()
    loc_l = loc.lower()
    note_l = (item.get("note") or "").lower()
    st = (item.get("sourceType") or "").lower()

    # 1. Explicit quest / location faction marker (ignore neutral dual-faction "Horde / Alliance")
    has_h = "(horde)" in loc_l or ", horde)" in loc_l
    has_a = "(alliance)" in loc_l or ", alliance)" in loc_l
    if has_h and not has_a:
        return "horde"
    if has_a and not has_h:
        return "alliance"

    # 2. Single-faction reputation (ignore shared pairs like "Stormpike Guard / Frostwolf Clan")
    rep_h = any(r in loc_l for r in HORDE_REPS)
    rep_a = any(r in loc_l for r in ALLIANCE_REPS)
    if rep_h and not rep_a:
        return "horde"
    if rep_a and not rep_h:
        return "alliance"

    # 3. Wowhead XML authoritative side or single-faction class lock
    if xml_meta:
        if xml_meta.get("xmlSide") == 1:
            return "alliance"
        if xml_meta.get("xmlSide") == 2:
            return "horde"
        cls_list = [c.lower() for c in (xml_meta.get("xmlClasses") or [])]
        if cls_list == ["paladin"]:
            return "alliance"
        if cls_list == ["shaman"]:
            return "horde"

    # 4. PvP Honor Vendor / faction PvP titles & sets (never match neutral "Sergeant's Cloak" 272451)
    if st == "pvp" or name.startswith("Premier "):
        if wid == 272451:
            return None
        name_and_note = f"{name} {note_l}"
        is_a = bool(ALLIANCE_PVP_RE.search(name_and_note))
        is_h = bool(HORDE_PVP_RE.search(name_and_note))
        if "knight-champion" in name.lower():
            is_h = False
        if is_a and not is_h:
            return "alliance"
        if is_h and not is_a:
            return "horde"
        # Remaining Premier Sergeant's Cloak/Cape are neutral (usable by either faction)
        return None

    # 5. Class-exclusive relic slots & T0.5 sets (Paladin = Alliance, Shaman = Horde in WoW: Forever)
    if (item.get("armorType") or "").lower() == "libram" or name.startswith("Libram of ") or "soulforge" in name.lower():
        return "alliance"
    if (item.get("armorType") or "").lower() == "totem" or name.startswith("Totem of ") or "the five thunders" in name.lower():
        return "horde"

    return None


# =============================================================================
# 4. MERGE PIPELINE (Option 1: wowtbc.gg primary + Wowhead gap-patching)
# =============================================================================

def infer_tier(idx: int, delta: float) -> str:
    if idx == 0:
        return "bis"
    if delta >= -1.0:
        return "sidegrade"
    if delta >= -4.0:
        return "pre-bis"
    return "easy"


def build_option_note(idx: int, delta: float, bind: str, set_name: str, is_simmed: bool) -> str:
    parts = []
    if idx == 0:
        parts.append("BiS (wowtbc.gg)")
    elif not is_simmed:
        parts.append(f"Alternative #{idx} (wowtbc.gg)")
    else:
        if delta > 0:
            parts.append(f"+{delta}% vs BiS (alt #{idx})")
        elif delta == 0:
            parts.append("0% vs BiS (sidegrade)")
        else:
            parts.append(f"{delta}% vs BiS")
    if set_name:
        parts.append(f"Set: {set_name}")
    if bind == "boe":
        parts.append("BoE")
    return " · ".join(parts)


def make_item_from_wowtbc(g: dict, unique_ids_by_slug: dict) -> dict:
    wid = int(g["id"])
    name = (g.get("name") or f"Item #{wid}").strip()
    source_type, location, dropped_by = classify_wowtbc_source(g)
    armor_type = (g.get("type") or "").strip().title()
    if not armor_type:
        armor_type = "Item"
    bind = (g.get("bind") or "").strip().lower()
    note_parts = []
    if g.get("set"):
        note_parts.append(f"Part of {g['set']}")
    if bind == "boe":
        note_parts.append("Bind on Equip")
    if g.get("unique"):
        note_parts.append("Unique")

    base_slug = slugify(name)
    item_id = base_slug
    if item_id in unique_ids_by_slug and unique_ids_by_slug[item_id] != wid:
        item_id = f"{base_slug}_{wid}"
    unique_ids_by_slug[item_id] = wid

    obj = {
        "id": item_id,
        "wowId": wid,
        "name": name,
        "quality": (g.get("rarity") or "rare").lower(),
        "slot": normalize_wowtbc_slot(g.get("slot") or ""),
        "armorType": armor_type,
        "ilvl": g.get("ilvl") or None,
        "bind": bind,
        "stats": format_wowtbc_stats(g),
        "sourceType": source_type,
        "location": location,
        "droppedBy": dropped_by,
    }
    if note_parts:
        obj["note"] = " · ".join(note_parts)
    if g.get("set"):
        obj["_set"] = g["set"]
    return obj


def make_item_from_xml(wid: int, xml_meta: dict, wh_item_meta: dict, wh_source_hint: str, unique_ids_by_slug: dict) -> dict:
    name = (xml_meta.get("name") or (wh_item_meta or {}).get("name") or f"Item #{wid}").strip()
    base_slug = slugify(name)
    item_id = base_slug
    if item_id in unique_ids_by_slug and unique_ids_by_slug[item_id] != wid:
        item_id = f"{base_slug}_{wid}"
    unique_ids_by_slug[item_id] = wid

    location = xml_meta.get("location") or "Unknown Source"
    dropped_by = xml_meta.get("droppedBy") or "See Wowhead"
    source_type = xml_meta.get("sourceType") or "world"
    if wh_source_hint and dropped_by == "See Wowhead":
        hint_clean = re.sub(r"^[\s,:;()/\-]+|[\s,:;()/\-]+$", "", wh_source_hint)
        # Ignore broken scrape fragments like ", : Requires Honored, / ( )" or bare "Exalted with"
        noisy_hint = (
            not hint_clean
            or len(hint_clean) < 3
            or hint_clean.lower() in ("exalted", "exalted with", "revered", "revered with", "honored", "honored with", "friendly")
            or hint_clean.count(",") >= 2 and "requires" in hint_clean.lower()
        )
        if not noisy_hint:
            dung_match = next(
                (d for d in WOWHEAD_DUNGEON_ZONES.values() if d.lower() == hint_clean.lower()),
                None,
            )
            if re.fullmatch(r"\d+", hint_clean):
                source_type = "vendor"
                location = f"Pix Xizzix ({hint_clean} Tarnished Undermine Real)"
                dropped_by = "Pix Xizzix (STV)"
            elif dung_match:
                source_type = "dungeon"
                location = dung_match
                dropped_by = dung_match
            elif "leatherworking" in hint_clean.lower() or "tailoring" in hint_clean.lower() or "blacksmithing" in hint_clean.lower():
                source_type = "crafting"
                location = f"Crafting ({hint_clean})"
                dropped_by = hint_clean
            elif "quest" in hint_clean.lower():
                source_type = "quest"
                location = "Quest"
                dropped_by = hint_clean
            else:
                dropped_by = hint_clean

    note_parts = []
    if xml_meta.get("bind") == "boe":
        note_parts.append("Bind on Equip")
    if xml_meta.get("unique"):
        note_parts.append("Unique")

    obj = {
        "id": item_id,
        "wowId": wid,
        "name": name,
        "quality": xml_meta.get("quality") or (wh_item_meta or {}).get("quality") or "rare",
        "slot": xml_meta.get("slot") or "",
        "armorType": xml_meta.get("armorType") or "Item",
        "ilvl": xml_meta.get("ilvl"),
        "bind": xml_meta.get("bind") or "",
        "stats": xml_meta.get("stats") or "",
        "sourceType": source_type,
        "location": location,
        "droppedBy": dropped_by,
    }
    if note_parts:
        obj["note"] = " · ".join(note_parts)
    return obj


def build_combined_dataset(wowtbc_raw: dict, wowhead_raw: dict, xml_cache: dict, fetch_missing_xml: bool = True, previous_items=None, previous_enchants=None, url_cache=None, previous_planner=None):
    """
    Build combined items, enchants, and bisLists from wowtbc.gg (primary) + Wowhead (gap patches).
    Returns (planner_data_dict, bis_lists_dict, stats_summary).
    """
    wt_gear = {int(k): v for k, v in (wowtbc_raw.get("gearData") or {}).items()}
    wt_enchants = {int(k): v for k, v in (wowtbc_raw.get("enchantsData") or {}).items()}
    wh_items_meta = {int(k): v for k, v in (wowhead_raw.get("items") or {}).items()}

    # 1. Identify all item wowIds needed across:
    #    (a) wowtbc.gg base lists
    #    (b) missing opposite-faction twins of items in wowtbc.gg lists
    #    (c) missing Wowhead BiS items (excluding stale Classic T0.5 & random-enchant greens)
    needed_xml_ids = set()
    wh_source_hints = {}

    # Collect Wowhead BiS per (specKey, slot_bucket) -> [(wid, rank_text, source_text)]
    wh_bis_by_spec_bucket = {}
    wh_names_by_spec_bucket = {}
    # Classic Tier 0.5 ids Wowhead still links. Kept by name, never by that id, and never with Classic stats.
    stale_names_by_spec_bucket = {}
    for spec_key, wh_sp in (wowhead_raw.get("specs") or {}).items():
        wh_slots = wh_sp.get("slots") or {}
        for bucket in ("head", "neck", "shoulders", "back", "chest", "wrists", "hands",
                       "waist", "legs", "feet", "rings", "trinkets", "mainHand", "offHand", "ranged"):
            rows = []
            if bucket == "mainHand":
                for k in ("weapons_2h", "weapons_1h", "weapons"):
                    rows.extend(wh_slots.get(k) or [])
            else:
                rows.extend(wh_slots.get(bucket) or [])

            bis_rows = [r for r in rows if r.get("isBis")]
            if not bis_rows and rows:
                bis_rows = [rows[0]]

            entries = []
            name_entries = []
            seen_wids = set()
            for r in bis_rows:
                ids = [int(w) for w in (r.get("itemIds") or [])]
                if not ids:
                    for name in r.get("names") or []:
                        name_entries.append((name, r.get("rank") or "BiS", r.get("source") or ""))
                    continue
                for wid in ids:
                    if wid in seen_wids:
                        continue
                    seen_wids.add(wid)
                    named = ((wh_items_meta.get(wid) or {}).get("name")) or ""
                    entries.append((wid, r.get("rank") or "BiS", r.get("source") or "", named))
                    if r.get("source") and wid not in wh_source_hints:
                        wh_source_hints[wid] = r.get("source")
            if entries:
                wh_bis_by_spec_bucket[(spec_key, bucket)] = entries
            if name_entries:
                wh_names_by_spec_bucket[(spec_key, bucket)] = name_entries

    # Scan what wowIds aren't in wt_gear so we can batch-fetch their Wowhead XML once.
    # Items already in the previous catalog keep their Forever stats; a 304 page must not
    # turn into a Classic-or-XML refetch.
    def already_have(wid: int) -> bool:
        return wid in wt_gear or bool(previous_items and wid in previous_items)

    for spec_key, sp in (wowtbc_raw.get("specs") or {}).items():
        cls = spec_key.split(":")[0]
        for slot_id, sdef in (sp.get("slots") or {}).items():
            for opt in sdef.get("options") or []:
                wid = int(opt["wowId"])
                if not already_have(wid):
                    needed_xml_ids.add(wid)
                if cls not in CLASS_FACTION_LOCK and wid in TWIN_OF:
                    tw = TWIN_OF[wid]
                    if not already_have(tw):
                        needed_xml_ids.add(tw)

    for (spec_key, bucket), entries in wh_bis_by_spec_bucket.items():
        cls = spec_key.split(":")[0]
        locked = CLASS_FACTION_LOCK.get(cls)
        for wid, _, _, _ in entries:
            if wid in STALE_CLASSIC_T05_IDS or wid in RANDOM_ENCHANT_GREEN_IDS:
                continue
            if locked and EXPLICIT_FACTION.get(wid) and EXPLICIT_FACTION[wid] != locked:
                continue
            if not already_have(wid):
                needed_xml_ids.add(wid)
            if not locked and wid in TWIN_OF and not already_have(TWIN_OF[wid]):
                needed_xml_ids.add(TWIN_OF[wid])

    if fetch_missing_xml and needed_xml_ids:
        missing_n = len([w for w in needed_xml_ids if str(w) not in xml_cache])
        print(f"Fetching Wowhead Forever XML metadata for {missing_n} items not in wowtbc.gg...", file=sys.stderr)
        fetch_missing_xml_items(list(needed_xml_ids), xml_cache, url_cache=url_cache)

    # 2. Helper to register any item by wowId into `items_by_id`
    items_by_id = {}
    wowid_to_itemid = {}
    unique_ids_by_slug = {}
    if previous_items:
        for prev_wid, prev_it in previous_items.items():
            if prev_it.get("id"):
                unique_ids_by_slug.setdefault(prev_it["id"], prev_wid)

    def ensure_nameless(name: str, note: str) -> dict:
        """A Forever item kept with no fixed id. Stats stay empty until a Forever source fills them."""
        key = slugify(name)
        for existing in items_by_id.values():
            if existing.get("wowId") is None and existing["name"].strip().lower() == name.strip().lower():
                return existing
            if existing["name"].strip().lower() == name.strip().lower() and existing.get("wowId"):
                return existing
        item_id = key
        if item_id in unique_ids_by_slug:
            item_id = f"{key}_forever"
        unique_ids_by_slug[item_id] = None
        st_f, loc_f, by_f = _infer_named_forever_source(name)
        obj = {
            "id": item_id,
            "wowId": None,
            "name": name.strip(),
            "quality": "rare",
            "slot": "",
            "armorType": "Item",
            "ilvl": None,
            "bind": "",
            "stats": "",
            "sourceType": st_f,
            "location": loc_f,
            "droppedBy": by_f,
            "note": note,
        }
        items_by_id[obj["id"]] = obj
        return obj

    def ensure_item(wid: int) -> dict:
        if wid in wowid_to_itemid:
            return items_by_id[wowid_to_itemid[wid]]
        xm = xml_cache.get(str(wid))
        published = (previous_items or {}).get(wid)
        if wid in wt_gear:
            obj = make_item_from_wowtbc(wt_gear[wid], unique_ids_by_slug)
        elif published:
            obj = copy.deepcopy(published)
            obj.pop("_set", None)
        else:
            obj = make_item_from_xml(wid, xm or {}, wh_items_meta.get(wid), wh_source_hints.get(wid, ""), unique_ids_by_slug)
        fac = determine_faction(obj, xm)
        # Name rules run when this pass did not load Wowhead XML. They must not
        # replace a faction already published from that XML. Paladin-only
        # "Premier Champion's Lamellar Gloves" matches the Horde title
        # "Champion's" and would disappear for Alliance paladins.
        if fac and (xm or wid in EXPLICIT_FACTION or not (published or {}).get("faction")):
            obj["faction"] = fac
        elif (published or {}).get("faction") and not xm and wid not in EXPLICIT_FACTION:
            obj["faction"] = published["faction"]
        items_by_id[obj["id"]] = obj
        wowid_to_itemid[wid] = obj["id"]
        return obj

    # 3. Build enchants dictionary from used enchants
    enchants_by_id = {}
    ench_wowid_to_id = {}
    used_enchant_wids = {
        sdef.get("enchantWowId")
        for sp in (wowtbc_raw.get("specs") or {}).values()
        for sdef in (sp.get("slots") or {}).values()
        if sdef.get("enchantWowId")
    }
    # Pre-count enchant slugs so same-name enchants with different stats (e.g. Lesser Arcanum of Voracity)
    # get distinct IDs and clear stat-suffixed display names instead of colliding.
    enchant_slug_counts = {}
    for ewid in sorted(x for x in used_enchant_wids if x):
        e = wt_enchants.get(ewid)
        if e:
            sl = slugify((e.get("name") or f"Enchant #{ewid}").strip())
            enchant_slug_counts[sl] = enchant_slug_counts.get(sl, 0) + 1

    for ewid in sorted(x for x in used_enchant_wids if x):
        e = wt_enchants.get(ewid)
        if not e:
            reused = None
            for pe in (previous_enchants or {}).values():
                if pe.get("wowId") == ewid:
                    reused = copy.deepcopy(pe)
                    break
            if reused:
                enchants_by_id[reused["id"]] = reused
                ench_wowid_to_id[ewid] = reused["id"]
            continue
        ename = (e.get("name") or f"Enchant #{ewid}").strip()
        base_eid = slugify(ename)
        stats_str = normalize_enchant_stats(base_eid, e.get("text") or "")
        if enchant_slug_counts.get(base_eid, 0) > 1:
            stat_word = slugify(re.sub(r"[+-]?\d+%?\s*", "", stats_str)) or str(ewid)
            eid = f"{base_eid}_{stat_word}"
            if eid in enchants_by_id:
                eid = f"{base_eid}_{ewid}"
            display_name = f"{ename} ({stats_str})" if stats_str else ename
        else:
            eid = base_eid
            display_name = ename
        raw_slots = [normalize_wowtbc_slot(s) for s in (e.get("slots") or [])]
        raw_slots = [s for s in raw_slots if s]
        slot_key = "head_legs" if set(raw_slots) >= {"head", "legs"} else (raw_slots[0] if raw_slots else "")
        src_parts = [p for p in [e.get("source"), e.get("source_type"), e.get("zone")] if p]
        enchants_by_id[eid] = {
            "id": eid,
            "wowId": ewid,
            "name": display_name,
            "slot": slot_key,
            "slots": raw_slots,
            "stats": stats_str,
            "source": " — ".join(src_parts),
            "foreverNew": ewid >= 200000,
        }
        ench_wowid_to_id[ewid] = eid

    # 4. Build merged bisLists for all 30 specs
    bis_lists_planner = {}
    bis_lists_slim = {}
    stats = {
        "twinsAdded": 0,
        "wowheadBisAdded": 0,
        "wowheadBisTaggedExisting": 0,
        "hordeItems": 0,
        "allianceItems": 0,
        "neutralItems": 0,
    }

    for spec_key, sp in sorted((wowtbc_raw.get("specs") or {}).items()):
        cls = spec_key.split(":")[0]
        locked_faction = CLASS_FACTION_LOCK.get(cls)  # 'alliance' for paladin, 'horde' for shaman, else None

        planner_slots = {}
        slim_slots = {}

        for slot_id in SLOT_ORDER:
            sdef = (sp.get("slots") or {}).get(slot_id)
            if not sdef or not sdef.get("options"):
                continue

            raw_opts = sdef["options"]
            is_simmed = any(o.get("delta") not in (None, 0) for o in raw_opts[1:])

            # Base wowtbc.gg options
            slot_entries = []  # list of dicts: {wid, item, tier, delta, note, wowheadBis}
            present_wids = set()

            for idx, o in enumerate(raw_opts):
                wid = int(o["wowId"])
                if wid in present_wids:
                    continue
                it = ensure_item(wid)
                # Drop impossible opposite-faction items on faction-locked classes
                if locked_faction and it.get("faction") and it["faction"] != locked_faction:
                    continue
                delta = o.get("delta", 0)
                tier = infer_tier(len(slot_entries), float(delta))
                note = build_option_note(len(slot_entries), delta, it.get("bind", ""), it.get("_set", ""), is_simmed)
                slot_entries.append({
                    "wid": wid,
                    "item": it,
                    "tier": tier,
                    "delta": delta,
                    "note": note,
                    "wowheadBis": False,
                })
                present_wids.add(wid)

            # A. Mirror missing Horde/Alliance faction twins on dual-faction classes
            if not locked_faction:
                mirrored = []
                for entry in slot_entries:
                    mirrored.append(entry)
                    wid = entry["wid"]
                    if wid and wid in TWIN_OF and TWIN_OF[wid] not in present_wids:
                        tw_id = TWIN_OF[wid]
                        tw_item = ensure_item(tw_id)
                        tw_fac = (tw_item.get("faction") or "").title()
                        # Keep identical tier & delta so Horde and Alliance see the exact same rank!
                        tw_note = entry["note"]
                        if tw_fac:
                            tw_note = f"{tw_note} · {tw_fac} equivalent of {entry['item']['name']}"
                        mirrored.append({
                            "wid": tw_id,
                            "item": tw_item,
                            "tier": entry["tier"],
                            "delta": entry["delta"],
                            "note": tw_note,
                            "wowheadBis": entry["wowheadBis"],
                        })
                        present_wids.add(tw_id)
                        stats["twinsAdded"] += 1
                slot_entries = mirrored

            # B. Patch missing Wowhead BiS items & tag existing Wowhead BiS items
            wh_bucket = (
                "rings" if slot_id in ("ring1", "ring2")
                else "trinkets" if slot_id in ("trinket1", "trinket2")
                else slot_id
            )
            wh_bis_entries = wh_bis_by_spec_bucket.get((spec_key, wh_bucket)) or []
            present_names = {e["item"]["name"].strip().lower() for e in slot_entries}
            existing_by_wid = {e["wid"]: e for e in slot_entries}

            # For paired slots (ring2/trinket2), avoid duplicating the exact #1 of ring1/trinket1 unless needed
            wh_to_insert = []
            for wid, rank_text, _, named in wh_bis_entries:
                if wid in present_wids and wid not in existing_by_wid:
                    # Already added on this pass as the twin of another Wowhead BiS row.
                    continue
                if wid in STALE_CLASSIC_T05_IDS:
                    meta_name = named or (wh_items_meta.get(wid) or {}).get("name")
                    if meta_name:
                        stale_names_by_spec_bucket.setdefault((spec_key, wh_bucket), []).append(
                            (meta_name, rank_text, "classic id skipped")
                        )
                    continue
                if wid in RANDOM_ENCHANT_GREEN_IDS:
                    continue
                if wid in existing_by_wid:
                    e = existing_by_wid[wid]
                    if not e["wowheadBis"]:
                        e["wowheadBis"] = True
                        if e != slot_entries[0] and "Wowhead BiS" not in e["note"]:
                            e["note"] = f"{e['note']} · Wowhead BiS"
                            stats["wowheadBisTaggedExisting"] += 1
                    continue

                it = ensure_item(wid)
                if locked_faction and it.get("faction") and it["faction"] != locked_faction:
                    continue
                if bis_daily.slot_conflict(it, slot_id):
                    continue
                # Skip Classic ID duplicates of an item already present by identical name
                if wid < 24000 and it["name"].strip().lower() in present_names:
                    continue

                # Build crisp Wowhead note (preserving situational labels like "when AoE involved")
                cond_m = re.search(r"\(([^)]+)\)", rank_text or "")
                wh_label = f"Wowhead BiS ({cond_m.group(1).strip()})" if cond_m else "Wowhead BiS"
                if it.get("bind") == "boe":
                    wh_label += " · BoE"

                wh_to_insert.append({
                    "wid": wid,
                    "item": it,
                    "tier": "bis",
                    "delta": 0,
                    "note": wh_label,
                    "wowheadBis": True,
                })
                present_wids.add(wid)
                present_names.add(it["name"].strip().lower())
                stats["wowheadBisAdded"] += 1

                # Mirror opposite-faction twin of any newly added Wowhead BiS item too!
                if not locked_faction and wid and wid in TWIN_OF and TWIN_OF[wid] not in present_wids:
                    tw_id = TWIN_OF[wid]
                    tw_item = ensure_item(tw_id)
                    if bis_daily.slot_conflict(tw_item, slot_id):
                        tw_item = None
                    tw_fac = (tw_item.get("faction") or "").title() if tw_item else ""
                    if tw_item:
                        wh_to_insert.append({
                            "wid": tw_id,
                            "item": tw_item,
                            "tier": "bis",
                            "delta": 0,
                            "note": f"{wh_label} · {tw_fac} equivalent of {it['name']}" if tw_fac else wh_label,
                            "wowheadBis": True,
                        })
                        present_wids.add(tw_id)
                        present_names.add(tw_item["name"].strip().lower())
                        stats["twinsAdded"] += 1

            # Insert patched Wowhead BiS items right after wowtbc.gg's #1 (and any faction twin of #1)
            if wh_to_insert and slot_entries:
                insert_at = 1
                if len(slot_entries) > 1 and slot_entries[0]["wid"] in TWIN_OF and slot_entries[1]["wid"] == TWIN_OF[slot_entries[0]["wid"]]:
                    insert_at = 2
                slot_entries = slot_entries[:insert_at] + wh_to_insert + slot_entries[insert_at:]
            elif wh_to_insert:
                slot_entries = wh_to_insert

            # Forever names with no fixed id, including reworked Tier 0.5 linked by a stale Classic id.
            for name, rank_text, _why in (wh_names_by_spec_bucket.get((spec_key, wh_bucket)) or []) + (
                stale_names_by_spec_bucket.get((spec_key, wh_bucket)) or []
            ):
                if name.strip().lower() in {e["item"]["name"].strip().lower() for e in slot_entries}:
                    continue
                # Re-add a nameless Forever item only where the published catalog
                # already lists that name. A stale Classic id (Boots of Heroism,
                # Beastmaster's Boots) must not become a new empty-slot row.
                if previous_planner is not None:
                    prev_opts = ((previous_planner.get("bisLists") or {}).get(spec_key) or {}).get(slot_id, {}).get("options") or []
                    prev_items = previous_planner.get("items") or {}
                    published = {
                        (prev_items.get(row.get("itemId")) or {}).get("name", "").strip().lower()
                        for row in prev_opts
                    }
                    if name.strip().lower() not in published:
                        continue
                it = ensure_nameless(name, "Forever item; no fixed item id. Stats are not taken from Classic.")
                if bis_daily.slot_conflict(it, slot_id):
                    continue
                cond_m = re.search(r"\(([^)]+)\)", rank_text or "")
                wh_label = f"Wowhead BiS ({cond_m.group(1).strip()})" if cond_m else "Wowhead BiS"
                slot_entries.append({
                    "wid": None,
                    "item": it,
                    "tier": "bis",
                    "delta": 0,
                    "note": wh_label,
                    "wowheadBis": True,
                })
                stats["wowheadBisAdded"] += 1

            ewid = sdef.get("enchantWowId")
            planner_slots[slot_id] = {
                "options": [
                    {
                        k: v for k, v in {
                            "itemId": e["item"]["id"],
                            "tier": e["tier"],
                            "note": e["note"] or None,
                            "wowheadBis": True if e["wowheadBis"] else None,
                        }.items() if v is not None
                    }
                    for e in slot_entries
                ],
                "enchantId": ench_wowid_to_id.get(ewid) if ewid else None,
                "altEnchantIds": [],
            }
            slim_slots[slot_id] = [
                [e["wid"] if e["wid"] else f"n:{e['item']['id']}", e["delta"]] for e in slot_entries
            ]

        bis_lists_planner[spec_key] = planner_slots
        bis_lists_slim[spec_key] = {
            "name": sp["name"],
            "url": sp["url"],
            "slots": slim_slots,
        }

    # Clean internal helper keys from items and count faction coverage
    clean_items_planner = {}
    clean_items_slim = {}
    for iid, it in sorted(items_by_id.items()):
        clean = {k: v for k, v in it.items() if not k.startswith("_")}
        clean_items_planner[iid] = clean
        fac = clean.get("faction")
        if fac == "horde":
            stats["hordeItems"] += 1
        elif fac == "alliance":
            stats["allianceItems"] += 1
        else:
            stats["neutralItems"] += 1

        wid_str = str(clean["wowId"]) if clean.get("wowId") else f"n:{clean['id']}"
        tup = [clean["name"], clean.get("quality") or "common", clean.get("location") or "", clean.get("droppedBy") or ""]
        if fac == "horde":
            tup.append("H")
        elif fac == "alliance":
            tup.append("A")
        clean_items_slim[wid_str] = tup

    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    planner_data = {
        "meta": {
            "source": "https://wowtbc.gg/warcraftforever/bis-list/",
            "secondarySource": "https://www.wowhead.com/forever/guides/classes",
            "scrapedAt": wowtbc_raw.get("scrapedAt") or now_iso,
            "wowheadScrapedAt": wowhead_raw.get("scrapedAt") or now_iso,
            "mergedAt": now_iso,
            "phase": "pre-raid",
            "availablePhases": ["pre-raid"],
            "factionTagged": True,
            "specCount": len(bis_lists_planner),
            "itemCount": len(clean_items_planner),
            "enchantCount": len(enchants_by_id),
        },
        "items": clean_items_planner,
        "enchants": enchants_by_id,
        "bisLists": bis_lists_planner,
    }

    bis_lists_data = {
        "source": "https://wowtbc.gg/warcraftforever/bis-list/",
        "secondarySource": "https://www.wowhead.com/forever/guides/classes",
        "scrapedAt": wowtbc_raw.get("scrapedAt") or now_iso,
        "wowheadScrapedAt": wowhead_raw.get("scrapedAt") or now_iso,
        "phase": "pre-raid",
        "specs": bis_lists_slim,
        "items": dict(sorted(clean_items_slim.items(), key=lambda kv: (0, int(kv[0])) if str(kv[0]).isdigit() else (1, kv[0]))),
    }

    return planner_data, bis_lists_data, stats


def format_bis_lists_json(out: dict) -> str:
    """Format src/bis-lists.json one slot/item per line for readable git diffs."""
    J = json.dumps
    extra = ""
    if out.get("sources"):
        extra += f'  "sources": {J(out["sources"])},\n'
    if out.get("scoring"):
        extra += f'  "scoring": {J(out["scoring"])},\n'
    spec_lines = []
    for key, s in out["specs"].items():
        slot_lines = [f'      {J(slot)}: {J(opts)}' for slot, opts in s["slots"].items()]
        spec_lines.append(
            f'    {J(key)}: {{ "name": {J(s["name"])}, "url": {J(s["url"])}, "slots": {{\n'
            + ",\n".join(slot_lines)
            + "\n    } }"
        )
    item_lines = [f'    {J(wid)}: {J(it)}' for wid, it in out["items"].items()]
    return (
        "{\n"
        f'  "source": {J(out["source"])},\n'
        f'  "secondarySource": {J(out["secondarySource"])},\n'
        f'  "scrapedAt": {J(out["scrapedAt"])},\n'
        f'  "wowheadScrapedAt": {J(out["wowheadScrapedAt"])},\n'
        f'  "phase": {J(out["phase"])},\n'
        f'{extra}'
        '  "specs": {\n' + ",\n".join(spec_lines) + "\n  },\n"
        '  "items": {\n' + ",\n".join(item_lines) + "\n  }\n"
        "}\n"
    )


def _norm_item_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (name or "").lower())


def _load_raid_preview_names() -> set:
    if not RAID_PREVIEW_PATH.exists():
        return set()
    try:
        preview = json.loads(RAID_PREVIEW_PATH.read_text("utf-8"))
    except Exception:
        return set()
    names = set()
    for s in preview.get("tierSets") or []:
        for it in s.get("items") or []:
            n = _norm_item_name(it.get("name"))
            if n:
                names.add(n)
    for key in ("offsetArmor", "weapons", "jewelry"):
        for it in preview.get(key) or []:
            n = _norm_item_name(it.get("name"))
            if n:
                names.add(n)
    return names


def compute_raid_guide_status(planner_data: dict, wowtbc_raw: dict):
    """Detect non-pre-raid wowtbc.gg phases and cross-reference raid preview items against live guides."""
    preview_names = _load_raid_preview_names()
    detected_phases = set()
    matches = {}
    matched_specs = set()
    seen = set()

    def record(norm_name, entry):
        key = (norm_name, entry["spec"], entry["slot"], entry["phase"])
        if key in seen:
            return
        seen.add(key)
        matches.setdefault(norm_name, []).append(entry)
        matched_specs.add(entry["spec"])

    # 1. Scan active merged bisLists (wowtbc.gg + Wowhead + Endgame Tools)
    items = planner_data.get("items") or {}
    active_phase = (planner_data.get("meta") or {}).get("phase") or "pre-raid"
    for spec_key, slots in (planner_data.get("bisLists") or {}).items():
        for slot_id, sdef in slots.items():
            for idx, opt in enumerate(sdef.get("options") or []):
                it = items.get(opt.get("itemId")) or {}
                norm = _norm_item_name(it.get("name"))
                if not norm or norm not in preview_names:
                    continue
                src = "Wowhead" if opt.get("wowheadBis") else (it.get("sources") or [{}])[0].get("name") or "BiS Guide"
                record(norm, {
                    "spec": spec_key,
                    "slot": slot_id,
                    "rank": idx + 1,
                    "isBis": idx == 0 or opt.get("tier") == "bis",
                    "phase": active_phase,
                    "source": src,
                })

    # 2. Scan any extra non-pre-raid phases published on wowtbc.gg
    for spec_key, sdata in (wowtbc_raw.get("specs") or {}).items():
        for pkey, pslots in (sdata.get("extraPhases") or {}).items():
            detected_phases.add(pkey)
            for slot_id, opts in pslots.items():
                for opt in opts:
                    norm = _norm_item_name(opt.get("name"))
                    if not norm or norm not in preview_names:
                        continue
                    record(norm, {
                        "spec": spec_key,
                        "slot": slot_id,
                        "rank": opt.get("rank") or 1,
                        "isBis": bool(opt.get("isBis")),
                        "phase": pkey,
                        "source": "wowtbc.gg",
                    })

    ordered_phases = ["pre-raid"] + sorted(detected_phases)
    if not detected_phases and not matches:
        return ordered_phases, None

    for norm in matches:
        matches[norm].sort(key=lambda e: (0 if e["isBis"] else 1, e["rank"], e["spec"], e["slot"]))

    status = {
        "detectedPhases": sorted(detected_phases),
        "matchedItemCount": len(matches),
        "matchedSpecCount": len(matched_specs),
        "matches": {k: matches[k] for k in sorted(matches)},
    }
    return ordered_phases, status


def _load_json(path):
    if not path.exists():
        return None
    return json.loads(path.read_text("utf-8"))


def _set_names(planner, spec):
    names = set()
    items = planner.get("items") or {}
    for slot in (planner.get("bisLists") or {}).get(spec, {}).values():
        for opt in slot.get("options") or []:
            item = items.get(opt.get("itemId"))
            if not item:
                continue
            name = bis_daily._set_name(item)
            if name:
                names.add(name)
    return names


def _restore_published_stats(planner, prev_planner):
    """Keep a published stat line that is fuller than the one this pass built.

    A partial re-merge recreates items from the specs in today's window, so a
    shorter Endgame line (or an empty nameless rebuild) must not replace
    `+20 Str, +10 Hit Rating, +20 Sta` with the shorter line. Source URLs
    gathered from specs outside the window stay too; this pass only adds.
    """
    if not prev_planner:
        return
    previous = prev_planner.get("items") or {}
    for iid, cur in planner["items"].items():
        prev = previous.get(iid)
        if not prev:
            continue
        cur_stats = bis_daily.normalize_stats_text(cur.get("stats") or "")
        prev_stats = bis_daily.normalize_stats_text(prev.get("stats") or "")
        cur["stats"] = cur_stats
        choice, _conflict = bis_daily.stat_line_choice(cur_stats, prev_stats)
        if choice == "take":
            cur["stats"] = prev_stats
        prev_rows = prev.get("sources") or []
        if not prev_rows:
            continue
        merged = []
        seen = set()
        for row in list(prev_rows) + list(cur.get("sources") or []):
            url = row.get("url")
            if not url or url in seen:
                continue
            seen.add(url)
            merged.append(copy.deepcopy(row))
        cur["sources"] = merged


def _sync_slim_items(planner, bis):
    clean = {}
    for item in planner["items"].values():
        key = str(item["wowId"]) if item.get("wowId") else f"n:{item['id']}"
        tup = [item["name"], item.get("quality") or "common", item.get("location") or "", item.get("droppedBy") or ""]
        if item.get("faction") == "horde":
            tup.append("H")
        elif item.get("faction") == "alliance":
            tup.append("A")
        clean[key] = tup
    bis["items"] = dict(sorted(clean.items(), key=lambda kv: (0, int(kv[0])) if str(kv[0]).isdigit() else (1, kv[0])))


# Timestamps and a source's readable flag are not a catalog change. Icy Veins
# is readable from some networks and blocked from others; that must not rewrite
# the lists or flip back and forth between machines.
_TIME_KEYS = {"mergedAt", "scrapedAt", "wowheadScrapedAt", "readOn", "readable"}
# A re-rank that only moves a printed delta by less than this is rounding, not a new list.
DELTA_NOISE = 0.25
_PCT_PHRASE = re.compile(r"(?:≈)?(?:\?\?|\d+(?:\.\d+)?)% of BiS")


def _strip_times(value):
    if isinstance(value, dict):
        return {k: _strip_times(v) for k, v in value.items() if k not in _TIME_KEYS}
    if isinstance(value, list):
        return [_strip_times(v) for v in value]
    return value


def _fingerprint(planner, bis):
    payload = {
        "meta": planner.get("meta") or {},
        "items": planner["items"],
        "bis": planner["bisLists"],
        "enchants": planner["enchants"],
        "slim": bis["specs"],
        "slimItems": bis["items"],
    }
    return json.dumps(_strip_times(payload), sort_keys=True)


def _delta_close(old, new):
    if old == new:
        return True
    if old == "??" or new == "??":
        return False
    try:
        return abs(float(old) - float(new)) < DELTA_NOISE
    except (TypeError, ValueError):
        return False


def _restore_pct(new_note, old_note):
    old_match = _PCT_PHRASE.search(old_note or "")
    new_match = _PCT_PHRASE.search(new_note or "")
    if not old_match or not new_match or old_match.group(0) == new_match.group(0):
        return new_note
    return new_note[:new_match.start()] + old_match.group(0) + new_note[new_match.end():]


def _stabilize_deltas(planner, bis, prev_planner, prev_bis):
    """Keep the published delta when the option order is unchanged and the number moved by < 0.25.

    The percent phrase in the note and the tier follow that delta, so a 0.1
    rounding change does not rewrite the catalogs.
    """
    if not prev_planner or not prev_bis:
        return
    for spec, slots in (planner.get("bisLists") or {}).items():
        prev_slots = (prev_planner.get("bisLists") or {}).get(spec) or {}
        prev_slim = ((prev_bis.get("specs") or {}).get(spec) or {}).get("slots") or {}
        new_slim = ((bis.get("specs") or {}).get(spec) or {}).get("slots") or {}
        for slot, sdef in slots.items():
            old_opts = (prev_slots.get(slot) or {}).get("options") or []
            new_opts = sdef.get("options") or []
            if [o.get("itemId") for o in old_opts] != [o.get("itemId") for o in new_opts]:
                continue
            old_rows = prev_slim.get(slot) or []
            new_rows = new_slim.get(slot) or []
            if len(old_rows) != len(new_rows) or len(old_rows) != len(new_opts):
                continue
            if any(old_rows[i][0] != new_rows[i][0] or not _delta_close(old_rows[i][1], new_rows[i][1]) for i in range(len(old_rows))):
                continue
            for i, old_row in enumerate(old_rows):
                new_rows[i][1] = old_row[1]
                if "tier" in old_opts[i]:
                    new_opts[i]["tier"] = old_opts[i]["tier"]
                new_opts[i]["note"] = _restore_pct(new_opts[i].get("note") or "", old_opts[i].get("note") or "")


def _restore_published_flags(planner, prev, wowhead_changed, extract_before, extract_after):
    """Keep the published enchant and Wowhead flag unless that source changed.

    The saved wowtbc extract already carries head/legs enchant ids the catalog
    never applied. Re-merging a spec must not fill those in, and must not flip
    `wowheadBis`, unless the parsed enchant id or the Wowhead list changed.
    """
    if not prev:
        return
    wowhead_changed = set(wowhead_changed or [])
    extract_before = extract_before or {}
    extract_after = extract_after or {}
    for spec, slots in (planner.get("bisLists") or {}).items():
        prev_slots = (prev.get("bisLists") or {}).get(spec) or {}
        before_slots = (extract_before.get(spec) or {}).get("slots") or {}
        after_slots = (extract_after.get(spec) or {}).get("slots") or {}
        for slot, sdef in slots.items():
            old = prev_slots.get(slot) or {}
            old_opts = old.get("options") or []
            new_opts = sdef.get("options") or []
            if [o.get("itemId") for o in old_opts] != [o.get("itemId") for o in new_opts]:
                continue
            old_ew = (before_slots.get(slot) or {}).get("enchantWowId")
            new_ew = (after_slots.get(slot) or {}).get("enchantWowId")
            if spec not in extract_before or old_ew == new_ew:
                old_ench = old.get("enchantId")
                if old_ench is None or old_ench in (planner.get("enchants") or {}):
                    sdef["enchantId"] = old_ench
                sdef["altEnchantIds"] = [e for e in (old.get("altEnchantIds") or []) if e in (planner.get("enchants") or {})]
            if spec in wowhead_changed:
                continue
            old_by_id = {o.get("itemId"): o for o in old_opts}
            for opt in new_opts:
                published = old_by_id.get(opt.get("itemId")) or {}
                if published.get("wowheadBis"):
                    opt["wowheadBis"] = True
                else:
                    opt.pop("wowheadBis", None)


def _published_reranks(planner, prev, work, bis=None, prev_bis=None):
    """Slots whose option membership or #1 changed.

    A reorder that keeps the same items and the same first item is not a
    rerank. Membership is the set of option ids and the set of slim wow ids,
    so an in-place swap (Rockfury's slug now pointing at Earthweave's id)
    is reported even when the slug list is unchanged.
    """
    found = []
    prev_lists = (prev or {}).get("bisLists") or {}
    for spec in sorted(work or []):
        prev_slim = ((prev_bis or {}).get("specs") or {}).get(spec, {}).get("slots") or {}
        new_slim = ((bis or {}).get("specs") or {}).get(spec, {}).get("slots") or {}
        for slot, sdef in (planner.get("bisLists") or {}).get(spec, {}).items():
            old_ids = [o.get("itemId") for o in ((prev_lists.get(spec) or {}).get(slot) or {}).get("options") or []]
            new_ids = [o.get("itemId") for o in sdef.get("options") or []]
            old_w = [row[0] for row in prev_slim.get(slot) or []]
            new_w = [row[0] for row in new_slim.get(slot) or []]
            membership = set(old_ids) != set(new_ids) or set(map(str, old_w)) != set(map(str, new_w))
            top = old_ids[:1] != new_ids[:1] or list(map(str, old_w[:1])) != list(map(str, new_w[:1]))
            if membership or top:
                found.append({"spec": spec, "slot": slot})
    return found


def _emit(summary):
    print(json.dumps(summary, ensure_ascii=False))


def _persist_validator_updates(state, urls_before):
    """Save body hashes and validators. A 304 that only flips status is not written.

    Catalogs are not touched. A hash update in the state file is local and is
    not, by itself, a reason to exit 0.
    """
    urls = state.setdefault("urls", {})
    moved = False
    for url, entry in list(urls.items()):
        prev = urls_before.get(url)
        if prev is None:
            moved = True
            continue
        same = (
            entry.get("etag") == prev.get("etag")
            and entry.get("lastModified") == prev.get("lastModified")
            and entry.get("sha256") == prev.get("sha256")
        )
        if same:
            urls[url] = prev
        else:
            moved = True
    if not moved:
        state["urls"] = urls_before
        return False
    text = json.dumps(state, indent=2) + "\n"
    current = STATE_PATH.read_text("utf-8") if STATE_PATH.exists() else None
    if current == text:
        return False
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATE_PATH.write_text(text, "utf-8")
    return True


def main():
    ap = argparse.ArgumentParser(description="Scrape wowtbc.gg + Wowhead Forever BiS lists, merge gaps, tag factions, and update project JSONs.")
    ap.add_argument("--cache-dir", help="Directory to write raw scrape caches (wowtbc.json, wowhead.json, wowhead-xml.json)")
    ap.add_argument("--offline", help="Rebuild outputs offline using caches previously saved in this directory")
    ap.add_argument("--dry-run", action="store_true", help="Run scrape & merge and print summary without writing project files")
    ap.add_argument("--changed-only", action="store_true", help="Re-merge only specs whose sources changed. Exit 3 and write nothing when nothing changed.")
    ap.add_argument("--force", action="store_true", help="Force full re-merge, XML enrichment, stat normalization, and PvE re-ranking across all 30 specs.")
    ap.add_argument("--deep-rotation", type=int, default=4, help="How many specs get the extra sources and a set-bonus recompute today (default 4).")
    args = ap.parse_args()

    started = time.time()
    _wh_mod.reset_http_count()
    day = utc_day()
    state = load_state(STATE_PATH)
    url_cache = state["urls"]
    bis_daily.set_item_cache(url_cache)
    prev_planner = _load_json(PLANNER_OUT)
    prev_bis = _load_json(BIS_LISTS_OUT)

    cache_dir = pathlib.Path(args.offline or args.cache_dir) if (args.offline or args.cache_dir) else None
    if cache_dir:
        cache_dir.mkdir(parents=True, exist_ok=True)
    xml_cache = {}
    if cache_dir and (cache_dir / "wowhead-xml.json").exists():
        xml_cache = json.loads((cache_dir / "wowhead-xml.json").read_text("utf-8"))

    deep = []
    source_rows = []
    weights = {}
    weight_meta = {}
    deep_parsed = {}
    wowtbc_extract_before = copy.deepcopy((state.get("extracts") or {}).get("wowtbc") or {})
    urls_before = copy.deepcopy(state.get("urls") or {})
    if args.offline:
        wowtbc_raw = json.loads((cache_dir / "wowtbc.json").read_text("utf-8"))
        wowhead_raw = json.loads((cache_dir / "wowhead.json").read_text("utf-8"))
        print(f"Loaded offline caches from {cache_dir}", file=sys.stderr)
        work = set(WOWTBC_SPECS)
        saved_weights = state.get("weights") or {}
        if saved_weights.get("builds"):
            weights, _changed, weight_meta, _saved = bis_daily.load_weights(None, saved_weights)
        deep = sorted(work)
        for spec, rows in ((state.get("parsed") or {}).get("endgame") or {}).items():
            deep_parsed.setdefault(spec, {})["endgame"] = rows
    else:
        print("Fetching stat weights...", file=sys.stderr)
        weights, weights_changed, weight_meta, weights_saved = bis_daily.load_weights(url_cache, state.get("weights") or {})
        state["weights"] = weights_saved
        print(f"1/4 wowtbc.gg ({len(WOWTBC_SPECS)} specs)...", file=sys.stderr)
        wt_cache = None if args.force else url_cache
        wowtbc_raw = scrape_wowtbc_all(cache=wt_cache, extracts={} if args.force else state["extracts"]["wowtbc"])
        state["extracts"]["wowtbc"] = wowtbc_raw["specs"]
        print(f"    {len(wowtbc_raw['specs'])} specs, {len(wowtbc_raw.get('changedSpecs') or [])} changed.", file=sys.stderr)
        print("2/4 Wowhead Forever...", file=sys.stderr)
        wowhead_raw = _wh_mod.scrape_all(cache=url_cache, extracts=state["extracts"]["wowhead"])
        state["extracts"]["wowhead"] = wowhead_raw["specs"]
        print(f"    {wowhead_raw['specCount']} specs, {len(wowhead_raw.get('changedSpecs') or [])} changed.", file=sys.stderr)
        deep = rotation_window(state, sorted(WOWTBC_SPECS), args.deep_rotation, day)
        print(f"3/4 Deep rotation ({len(deep)}): {', '.join(deep) if deep else 'none'}", file=sys.stderr)
        deep_parsed, deep_changed, source_rows = bis_daily.fetch_deep(deep, url_cache, state, day)
        deep_changed |= _backfill_endgame_sources(state, url_cache, set(deep))
        # A spec re-merged because its primary page changed still needs the
        # endgame rows from its last deep pass, or those picks disappear.
        for spec, rows in ((state.get("parsed") or {}).get("endgame") or {}).items():
            slot = deep_parsed.setdefault(spec, {})
            slot.setdefault("endgame", rows)
        set_changed = set()
        if prev_planner:
            for spec in deep:
                _bonuses, changed = bis_daily.sets_for_items(prev_planner["items"], _set_names(prev_planner, spec), url_cache, state, day)
                if changed:
                    set_changed.add(spec)
        work = set(wowtbc_raw.get("changedSpecs") or []) | set(wowhead_raw.get("changedSpecs") or []) | set(deep_changed) | set_changed
        if weights_changed or args.force:
            work |= set(WOWTBC_SPECS)
        if not state.get("seeded"):
            work = set(WOWTBC_SPECS)
        if cache_dir:
            (cache_dir / "wowtbc.json").write_text(json.dumps(wowtbc_raw), "utf-8")
            (cache_dir / "wowhead.json").write_text(json.dumps({k: v for k, v in wowhead_raw.items() if k != "changedSpecs"}), "utf-8")
        if args.changed_only and not work and not _catalog_has_weak_sources(prev_planner):
            summary = {
                "changed": False,
                "exit": EXIT_UNCHANGED,
                "specsTouched": [],
                "itemsAdded": [],
                "itemsRemoved": [],
                "reranked": [],
                "unpriceable": [],
                "conflicts": [],
                "validation": None,
                "httpRequests": _wh_mod.http_count(),
                "seconds": round(time.time() - started, 2),
                "deep": deep,
            }
            if _persist_validator_updates(state, urls_before):
                print("No source changed. Catalogs not written. State validators updated.", file=sys.stderr)
            else:
                print("No source changed. Writing nothing.", file=sys.stderr)
            _emit(summary)
            return EXIT_UNCHANGED

    print("4/4 Merging, scoring, and validating...", file=sys.stderr)
    previous_items = {}
    if prev_planner:
        for item in prev_planner.get("items", {}).values():
            if item.get("wowId"):
                previous_items[int(item["wowId"])] = item
    planner_data, bis_lists_data, stats = build_combined_dataset(
        wowtbc_raw, wowhead_raw, xml_cache,
        fetch_missing_xml=not bool(args.offline),
        previous_items=previous_items,
        previous_enchants=(prev_planner or {}).get("enchants"),
        url_cache=None if args.offline else url_cache,
        previous_planner=prev_planner,
    )
    if cache_dir and not args.offline:
        (cache_dir / "wowhead-xml.json").write_text(json.dumps(xml_cache), "utf-8")

    bonuses_by_spec = {}
    if not args.offline:
        for spec in sorted(work):
            bonuses, _changed = bis_daily.sets_for_items(
                planner_data["items"], _set_names(planner_data, spec), url_cache, state, day,
            )
            bonuses_by_spec[spec] = bonuses
    else:
        saved_sets = state.get("sets") or {}
        item_ids = {int(it["wowId"]) for it in planner_data["items"].values() if it.get("wowId")}
        for spec in sorted(work):
            wanted = {}
            for name in _set_names(planner_data, spec):
                best = None
                best_overlap = -1
                for row in saved_sets.values():
                    if row.get("name") != name or not row.get("bonuses"):
                        continue
                    overlap = len(item_ids.intersection(row.get("pieces") or []))
                    if overlap > best_overlap:
                        best_overlap = overlap
                        best = row
                if best:
                    wanted[name] = best["bonuses"]
            bonuses_by_spec[spec] = wanted
    def latest_read(pred, fallback):
        dates = [entry["readOn"] for url, entry in url_cache.items() if entry.get("readOn") and pred(url)]
        return max(dates) if dates else fallback

    wt_read = latest_read(lambda url: "wowtbc.gg" in url, day)
    wh_read = latest_read(lambda url: "wowhead.com/forever" in url, (wowhead_raw.get("scrapedAt") or "")[:10] or day)
    wt_ids = set()
    for sp in (wowtbc_raw.get("specs") or {}).values():
        for sdef in (sp.get("slots") or {}).values():
            for opt in sdef.get("options") or []:
                if opt.get("wowId"):
                    wt_ids.add(int(opt["wowId"]))
    published_items = (prev_planner or {}).get("items") or {}
    for item in planner_data["items"].values():
        if item.get("sources"):
            continue
        # A rebuilt row for an item we already publish keeps those sources
        # instead of gaining a generic Wowhead line.
        if (published_items.get(item.get("id")) or {}).get("sources"):
            continue
        if item.get("wowId") in wt_ids:
            bis_daily._add_source(item, "wowtbc.gg", "https://wowtbc.gg/warcraftforever/bis-list/", wt_read)
        else:
            bis_daily._add_source(item, "Wowhead Forever", "https://www.wowhead.com/forever/guides/classes", wh_read)

    conflicts, unpriceable, _ = bis_daily.apply_deep_and_rank(
        planner_data, bis_lists_data, sorted(work), deep_parsed, weights, bonuses_by_spec,
        STALE_CLASSIC_T05_IDS, TWIN_OF, infer_tier, day, source_rows, previous_items,
    )
    # Guide cells and Endgame data-source name the boss and the raid. Wowhead's
    # item XML often omits both for Forever ids, and a missing zone used to
    # collapse a real boss into "World Drop".
    guide_src, guide_notes = _guide_sources(wowhead_raw)
    endgame_src = _endgame_sources((state.get("parsed") or {}).get("endgame") or {})
    agreed_src = {}
    cross = 0
    for wid in set(guide_src) | set(endgame_src):
        guide = guide_src.get(wid)
        endgame = endgame_src.get(wid)
        if guide and endgame and (
            guide["location"].lower() != endgame["location"].lower()
            or guide["droppedBy"].lower() != endgame["droppedBy"].lower()
        ):
            cross += 1
            continue
        agreed_src[wid] = guide or endgame
    if cross:
        print(
            f"Left {cross} items unchanged: Wowhead and Endgame name different drops.",
            file=sys.stderr,
        )
    enrich_wids = sorted({
        int(it["wowId"])
        for it in planner_data["items"].values()
        if it.get("wowId") and (
            not (it.get("slot") or "").strip()
            or not (it.get("stats") or "").strip()
            or (it.get("armorType") == "Item" and not it.get("ilvl"))
            or _needs_source_enrichment(it)
            or int(it["wowId"]) in KNOWN_XML_ITEM_SOURCES
            or int(it["wowId"]) in agreed_src
        )
    })
    if enrich_wids and not args.offline:
        print(f"Enriching {len(enrich_wids)} Forever items (slots/sources) via Wowhead XML...", file=sys.stderr)
        fetch_missing_xml_items(enrich_wids, xml_cache, url_cache=url_cache)
        if cache_dir:
            (cache_dir / "wowhead-xml.json").write_text(json.dumps(xml_cache), "utf-8")
    enriched_any = False
    for it in planner_data["items"].values():
        wid = it.get("wowId")
        if not wid:
            if not (it.get("slot") or "").strip():
                named = bis_daily.slot_from_item_name(it.get("name"))
                if named:
                    it["slot"] = named
            continue
        wid = int(wid)
        if agreed_src.get(wid) and _apply_better_source(it, agreed_src[wid]):
            enriched_any = True
        if wid not in set(enrich_wids) and not (it.get("slot") or "").strip():
            named = bis_daily.slot_from_item_name(it.get("name"))
            if named:
                it["slot"] = named
            continue
        xm = xml_cache.get(str(wid)) or {}
        if not xm and wid in KNOWN_XML_ITEM_SOURCES:
            st_k, loc_k, by_k = KNOWN_XML_ITEM_SOURCES[wid]
            xm = {"sourceType": st_k, "location": loc_k, "droppedBy": by_k}
        if xm:
            if xm.get("slot") and not (it.get("slot") or "").strip():
                it["slot"] = xm["slot"]
                enriched_any = True
            if not (it.get("slot") or "").strip():
                named = bis_daily.slot_from_item_name(it.get("name") or xm.get("name"))
                if named:
                    it["slot"] = named
                    enriched_any = True
            if xm.get("armorType") and xm.get("armorType") not in ("", "Junk", "Item") and it.get("armorType") in ("Item", "Junk", "", None):
                it["armorType"] = xm["armorType"]
            if xm.get("ilvl") and not it.get("ilvl"):
                it["ilvl"] = xm["ilvl"]
            if xm.get("quality") and it.get("quality") == "rare" and xm.get("quality") != "rare":
                it["quality"] = xm["quality"]
            if xm.get("bind") and not it.get("bind"):
                it["bind"] = xm["bind"]
            # Wowhead's tooltip is the item's stat line. An Endgame summary can
            # create the row first and drop a stat (or use a different number).
            # A published row keeps the stats it already had.
            prev_stats = ((previous_items.get(wid) or {}).get("stats") or "").strip()
            if xm.get("stats") and not prev_stats and (it.get("stats") or "").strip() != xm["stats"]:
                it["stats"] = xm["stats"]
                enriched_any = True
            if _apply_better_source(it, {
                "sourceType": xm.get("sourceType"),
                "location": xm.get("location"),
                "droppedBy": xm.get("droppedBy"),
            }):
                enriched_any = True
            fac = determine_faction(it, xm)
            if fac:
                it["faction"] = fac
        elif not (it.get("slot") or "").strip():
            named = bis_daily.slot_from_item_name(it.get("name"))
            if named:
                it["slot"] = named
                enriched_any = True
    if enriched_any:
        # Re-run ranking with enriched Forever stats so rating->% items score accurately.
        conflicts, unpriceable, _ = bis_daily.apply_deep_and_rank(
            planner_data, bis_lists_data, sorted(work), {}, weights, bonuses_by_spec,
            STALE_CLASSIC_T05_IDS, TWIN_OF, infer_tier, day, source_rows, previous_items,
        )
    # Clean up any id-less Forever items still carrying the old "WoW: Forever" fallback
    for it in planner_data["items"].values():
        if not it.get("wowId") and it.get("location") == "WoW: Forever":
            st_f, loc_f, by_f = _infer_named_forever_source(it.get("name") or "")
            it["sourceType"] = st_f
            it["location"] = loc_f
            it["droppedBy"] = by_f
    # A new item with no boss and no zone stays out of the catalog. One unresolved
    # row must not fail the source check for the whole refresh. Published items
    # that already have a real drop are left alone.
    held_ids = []
    for it in planner_data["items"].values():
        if not source_unresolved(it):
            continue
        wid = it.get("wowId")
        prev = previous_items.get(int(wid)) if wid else None
        if prev and not source_unresolved(prev):
            it["sourceType"] = prev.get("sourceType") or it.get("sourceType")
            it["location"] = prev.get("location") or it.get("location")
            it["droppedBy"] = prev.get("droppedBy") or it.get("droppedBy")
            continue
        note = guide_notes.get(int(wid)) if wid else ""
        detail = f"guide says {note!r}" if note else "no boss and zone in Wowhead or Endgame"
        print(f"Holding out {wid or '—'} {it.get('name')}: no known source yet ({detail}).", file=sys.stderr)
        held_ids.append(it["id"])
    if held_ids:
        held_set = set(held_ids)
        affected = set()
        for spec, slots in planner_data["bisLists"].items():
            for sdef in slots.values():
                before = sdef.get("options") or []
                kept = [opt for opt in before if opt.get("itemId") not in held_set]
                if len(kept) != len(before):
                    sdef["options"] = kept
                    affected.add(spec)
        rerank_specs = sorted(affected & set(work))
        if rerank_specs:
            conflicts, unpriceable, _ = bis_daily.apply_deep_and_rank(
                planner_data, bis_lists_data, rerank_specs, {}, weights, bonuses_by_spec,
                STALE_CLASSIC_T05_IDS, TWIN_OF, infer_tier, day, source_rows, previous_items,
            )
    if prev_planner and work != set(WOWTBC_SPECS):
        for spec in WOWTBC_SPECS:
            if spec in work or spec not in prev_planner.get("bisLists", {}):
                continue
            planner_data["bisLists"][spec] = prev_planner["bisLists"][spec]
            if prev_bis and spec in prev_bis.get("specs", {}):
                bis_lists_data["specs"][spec] = prev_bis["specs"][spec]
            for slot in prev_planner["bisLists"][spec].values():
                for opt in slot.get("options") or []:
                    iid = opt.get("itemId")
                    if iid and iid not in planner_data["items"] and iid in prev_planner["items"]:
                        planner_data["items"][iid] = prev_planner["items"][iid]
    used_ids = {
        opt["itemId"]
        for slots in planner_data["bisLists"].values()
        for sdef in slots.values()
        for opt in (sdef.get("options") or [])
        if opt.get("itemId")
    }
    planner_data["items"] = {iid: item for iid, item in planner_data["items"].items() if iid in used_ids}
    _restore_published_stats(planner_data, prev_planner)
    for item in planner_data["items"].values():
        if item.get("stats"):
            item["stats"] = bis_daily.normalize_stats_text(item["stats"])
    for eid, enc in planner_data["enchants"].items():
        enc["stats"] = normalize_enchant_stats(eid, enc.get("stats") or "")
    _restore_published_flags(
        planner_data,
        prev_planner,
        wowhead_raw.get("changedSpecs") or [],
        wowtbc_extract_before,
        (state.get("extracts") or {}).get("wowtbc") or {},
    )
    _sync_slim_items(planner_data, bis_lists_data)
    _stabilize_deltas(planner_data, bis_lists_data, prev_planner, prev_bis)
    reranked = _published_reranks(planner_data, prev_planner, work, bis_lists_data, prev_bis)

    family = [
        {"name": "wowtbc.gg", "url": "https://wowtbc.gg/warcraftforever/bis-list/", "readOn": wt_read},
        {"name": "Wowhead Forever", "url": "https://www.wowhead.com/forever/guides/classes", "readOn": wh_read},
        {"name": "Swing Timer stat weights", "url": bis_daily.WEIGHTS_URL, "readOn": weight_meta.get("readOn"), "computed": weight_meta.get("computed")},
    ]
    extra_roots = (
        ("Endgame Tools", bis_daily.ENDGAME_ROOT, lambda url: "endgametools.com" in url),
        ("ForeverDB sets", bis_daily.FOREVERDB_SETS, lambda url: "foreverdb.net/set" in url),
        ("ForeverDB news", bis_daily.FOREVERDB_NEWS, lambda url: "foreverdb.net/news" in url or "foreverdb.net/article" in url),
        ("Icy Veins Forever", bis_daily.ICY_ROOT, lambda url: "icy-veins.com" in url),
        ("Warcraft Wiki", bis_daily.WIKI_API, lambda url: "warcraft.wiki" in url),
    )
    for name, url, pred in extra_roots:
        if any(pred(u) for u in url_cache):
            row = {"name": name, "url": url, "readOn": latest_read(pred, day)}
            if name == "Icy Veins Forever":
                # Keep the published flag. A machine that can read the site and
                # one that cannot must not take turns rewriting it.
                published = None
                for prev_row in ((prev_planner or {}).get("meta") or {}).get("sources") or []:
                    if prev_row.get("name") == name and "readable" in prev_row:
                        published = bool(prev_row["readable"])
                if published is None:
                    published = any(
                        entry.get("status") == 200 and "icy-veins.com" in u for u, entry in url_cache.items()
                    )
                row["readable"] = published
            family.append(row)
    planner_data["meta"]["sources"] = family
    planner_data["meta"]["scoring"] = {
        "weightsUrl": bis_daily.WEIGHTS_URL,
        "weightsComputed": weight_meta.get("computed"),
        "assumptions": bis_daily.ASSUMPTIONS,
        "pveFocus": True,
        "note": "PvE-focused pre-raid BiS ranked by published Swing Timer stat weights with partial set bonuses. PvP and Battleground gear is kept below PvE BiS as optional alternatives. ??% of BiS means an effect could not be priced.",
    }
    prior_conflicts = []
    if prev_planner:
        prior_conflicts = [
            row for row in (prev_planner.get("meta") or {}).get("conflicts") or []
            if row.get("spec") not in set(work)
        ]
    planner_data["meta"]["conflicts"] = (prior_conflicts + conflicts)[:40]
    planner_data["meta"]["itemCount"] = len(planner_data["items"])
    planner_data["meta"]["specCount"] = len(planner_data["bisLists"])
    avail_phases, raid_status = compute_raid_guide_status(planner_data, wowtbc_raw)
    planner_data["meta"]["availablePhases"] = avail_phases
    if raid_status:
        planner_data["meta"]["raidGuideStatus"] = raid_status
    else:
        planner_data["meta"].pop("raidGuideStatus", None)
    bis_lists_data["sources"] = family
    bis_lists_data["scoring"] = "PvE-focused stat-weights where published; PvP/BG kept as optional alternatives"
    validation = bis_daily.validate_catalogs(planner_data, bis_lists_data, prev_planner)

    added, removed = [], []
    if prev_planner:
        for spec in sorted(work):
            for slot, sdef in planner_data["bisLists"].get(spec, {}).items():
                old_ids = [o["itemId"] for o in (prev_planner["bisLists"].get(spec, {}).get(slot, {}).get("options") or [])]
                new_ids = [o["itemId"] for o in sdef.get("options") or []]
                for iid in new_ids:
                    if iid not in old_ids:
                        added.append({"spec": spec, "slot": slot, "item": planner_data["items"].get(iid, {}).get("name") or iid})
                for iid in old_ids:
                    if iid not in new_ids:
                        removed.append({"spec": spec, "slot": slot, "item": (prev_planner["items"].get(iid) or {}).get("name") or iid})
    summary = {
        "changed": True,
        "exit": 0 if validation["ok"] else 1,
        "specsTouched": sorted(work),
        "itemsAdded": added[:40],
        "itemsRemoved": removed[:40],
        "reranked": reranked[:40],
        "unpriceable": unpriceable[:40],
        "conflicts": conflicts[:40],
        "validation": validation,
        "httpRequests": _wh_mod.http_count(),
        "seconds": round(time.time() - started, 2),
        "deep": deep,
        "raidPhasesDetected": (raid_status or {}).get("detectedPhases", []),
        "raidPreviewMatches": (raid_status or {}).get("matchedItemCount", 0),
        "weights": {spec: {"variant": row["variant"], "engine": row["engine"], "reference": row["reference"]} for spec, row in weights.items()},
    }
    print(
        f"Specs {planner_data['meta']['specCount']}, items {planner_data['meta']['itemCount']} "
        f"(H {stats['hordeItems']} / A {stats['allianceItems']} / N {stats['neutralItems']}), "
        f"twins {stats['twinsAdded']}, wowhead patched {stats['wowheadBisAdded']}.",
        file=sys.stderr,
    )
    if not validation["ok"]:
        print("Validation failed; catalogs not written.", file=sys.stderr)
        _emit(summary)
        return 1
    unchanged = bool(prev_planner and prev_bis and _fingerprint(planner_data, bis_lists_data) == _fingerprint(prev_planner, prev_bis))
    if unchanged:
        summary["changed"] = False
        summary["exit"] = EXIT_UNCHANGED
        summary["specsTouched"] = []
        summary["reranked"] = []
        if args.changed_only and _persist_validator_updates(state, urls_before):
            print("Catalogs match the current files. Catalogs not written. State validators updated.", file=sys.stderr)
        else:
            print("Catalogs match the current files. Writing nothing.", file=sys.stderr)
        _emit(summary)
        return EXIT_UNCHANGED if args.changed_only else 0
    if args.dry_run:
        print("Dry run: no files written.", file=sys.stderr)
        _emit(summary)
        return 0
    state["seeded"] = True
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATE_PATH.write_text(json.dumps(state, indent=2) + "\n", "utf-8")
    PLANNER_OUT.write_text(json.dumps(planner_data), "utf-8")
    BIS_LISTS_OUT.write_text(format_bis_lists_json(bis_lists_data), "utf-8")
    print(f"Wrote {PLANNER_OUT.name} and {BIS_LISTS_OUT.name}.", file=sys.stderr)
    _emit(summary)
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
