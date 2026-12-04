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
import datetime
import html as html_lib
import importlib.util
import json
import pathlib
import re
import sys
sys.dont_write_bytecode = True
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent
PLANNER_OUT = ROOT / "public" / "planner-data.json"
BIS_LISTS_OUT = ROOT / "src" / "bis-lists.json"
USER_AGENT = "Mozilla/5.0 (compatible; WoWForeverBisUpdater/1.0)"

# Load reusable Wowhead parser from scripts/compare-wowhead-bis.py
_spec = importlib.util.spec_from_file_location("compare_wowhead_bis", SCRIPT_DIR / "compare-wowhead-bis.py")
_wh_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_wh_mod)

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

# Stale Classic Era Tier 0.5 item IDs occasionally linked by Wowhead authors instead of WoW: Forever T0.5 IDs
STALE_CLASSIC_T05_IDS = {
    21995,  # Boots of Heroism (Forever: 226857 Battleboots of Heroism)
    22008,  # Darkmantle Spaulders (Forever: 226826)
    22011,  # Beastmaster's Bindings (Forever: 226885)
    22061,  # Beastmaster's Boots (Forever: 226881 Beastmaster's Treads)
    22077,  # Deathmist Wraps (Forever: 226911)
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


def slugify(name: str) -> str:
    s = re.sub(r"['’]", "", (name or "").strip().lower())
    s = re.sub(r"[^a-z0-9]+", "_", s).strip("_")
    return s or "item"


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return resp.read().decode("utf-8", "replace")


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
    if sp.get("armor") and (it.get("slot") in ("shield", "offhand", "back", "finger", "neck", "trinket") or sp.get("bonus_armor")):
        parts.append(f"{sp['armor']} Armor")
    if sp.get("bonus_armor"):
        parts.append(f"+{sp['bonus_armor']} Bonus Armor")

    prim = it.get("primary_stats") or {}
    for k in ("strength", "agility", "stamina", "intellect", "spirit"):
        if prim.get(k):
            parts.append(f"+{prim[k]} {STAT_LABELS[k]}")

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
            parts.append(f"+{v}{pct} {lbl}")

    return ", ".join(parts)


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


def scrape_wowtbc_all() -> dict:
    """Fetch all 30 specs from wowtbc.gg Gatsby page-data.json endpoints."""
    specs_out = {}
    gear_by_wowid = {}
    enchants_by_wowid = {}

    def fetch_spec(item):
        spec_key, (slug, display_name) = item
        url = f"https://wowtbc.gg/page-data/warcraftforever/bis-list/{slug}/page-data.json"
        data = json.loads(fetch_text(url))
        pc = data["result"]["pageContext"]
        return spec_key, slug, display_name, pc

    with ThreadPoolExecutor(max_workers=8) as ex:
        for spec_key, slug, display_name, pc in ex.map(fetch_spec, WOWTBC_SPECS.items()):
            bl = pc.get("bisList") or {}
            pre = bl.get("pre-raid") or {}
            gear_map = pre.get("gear") or {}
            ench_map = pre.get("enchants") or {}

            for g in pc.get("gearData") or []:
                if isinstance(g, dict) and g.get("id"):
                    gear_by_wowid[int(g["id"])] = g

            for e in pc.get("enchantsData") or []:
                if isinstance(e, dict) and e.get("id"):
                    enchants_by_wowid[int(e["id"])] = e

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
                    norm_slots[slot_id] = {
                        "options": opts,
                        "enchantWowId": None,
                    }

            for raw_slot, e_obj in ench_map.items():
                slot_id = normalize_wowtbc_slot(raw_slot)
                if slot_id in norm_slots and isinstance(e_obj, dict) and e_obj.get("id"):
                    norm_slots[slot_id]["enchantWowId"] = int(e_obj["id"])

            specs_out[spec_key] = {
                "specKey": spec_key,
                "name": display_name,
                "url": f"https://wowtbc.gg/warcraftforever/bis-list/{slug}/",
                "slots": norm_slots,
            }

    return {
        "source": "https://wowtbc.gg/warcraftforever/bis-list/",
        "scrapedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "phase": "pre-raid",
        "specs": dict(sorted(specs_out.items())),
        "gearData": {str(k): v for k, v in sorted(gear_by_wowid.items())},
        "enchantsData": {str(k): v for k, v in sorted(enchants_by_wowid.items())},
    }


# =============================================================================
# 2. WOWHEAD ITEM XML FETCHER (for items not present in wowtbc.gg gearData)
# =============================================================================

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
            extra.append(f"{spd_m.group(1).strip()} Spd")
        if dps_m:
            extra.append(f"{dps_m.group(1).strip()} DPS")
        stat_parts.append(f"{dmg_m.group(1).strip()} ({', '.join(extra)})" if extra else dmg_m.group(1).strip())
    amr_m = re.search(r"<!--amr-->(\d+\s+Armor)", tip)
    if amr_m and slot in ("offHand", "back", "ring1", "neck", "trinket1"):
        stat_parts.append(amr_m.group(1))
    for sm in re.finditer(r"<!--stat\d+-->([^<]+)", tip):
        stat_parts.append(html_lib.unescape(sm.group(1).strip()))
    # Match green Equip / Use / Chance on hit lines (both direct text and nested <a>/<span> tags)
    for eff_m in re.finditer(r'<span[^>]*class="q2"[^>]*>((?:Equip|Use|Chance on hit):.*?)</span>(?=\s*(?:<!--useText:\d+-->)?\s*(?:<br>|<!--itemEffects|<!--pvpEquip|<div))', tip, flags=re.S):
        txt = re.sub(r"<[^>]+>", "", eff_m.group(1))
        txt = re.sub(r"\s+", " ", html_lib.unescape(txt)).strip()
        if txt and txt not in stat_parts:
            stat_parts.append(txt)
    stats_str = ", ".join(stat_parts)

    # Extract reputation, class, side, vendor info
    rep_m = re.search(r"Requires <a[^>]*>([^<]+)</a>\s*-\s*(\w+)", tip)
    cls_list = re.findall(r"Classes:[^<]*<a[^>]*>([^<]+)<", tip)
    side_m = re.search(r'"side":(\d+)', js)
    side = int(side_m.group(1)) if side_m else None
    sm_m = re.search(r'"sourcemore":(\[.*?\])', js)
    sourcemore = []
    if sm_m:
        try:
            sourcemore = json.loads(sm_m.group(1))
        except Exception:
            pass

    # Infer sourceType / location / droppedBy
    source_type = "dungeon"
    location = "WoW: Forever"
    dropped_by = "See Wowhead"
    if rep_m:
        rep_name, rep_rank = rep_m.group(1).strip(), rep_m.group(2).strip()
        source_type = "reputation"
        location = f"Reputation ({rep_name} - {rep_rank})"
        dropped_by = f"{rep_name} - {rep_rank}"
    elif any(isinstance(x, dict) and x.get("p") for x in sourcemore) or name.startswith("Premier ") or re.search(r"\b(Marshal's|General's|Warlord's|Grand Marshal|High Warlord)\b", name):
        source_type = "pvp"
        location = "Honor Vendor"
        dropped_by = "PvP Honor Vendor"
    elif bind == "boe":
        source_type = "world"
        location = "World Drop / BoE"
        dropped_by = "World drop / Crafted (BoE)"

    return {
        "wowId": wid,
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
        "xmlRep": f"{rep_m.group(1)} - {rep_m.group(2)}" if rep_m else None,
        "unique": "Unique" in tip,
    }


def fetch_missing_xml_items(wow_ids: list, xml_cache: dict) -> dict:
    to_fetch = [wid for wid in sorted(set(wow_ids)) if str(wid) not in xml_cache]
    if not to_fetch:
        return xml_cache

    def fetch_one(wid):
        url = f"https://www.wowhead.com/forever/item={wid}&xml"
        try:
            raw = fetch_text(url)
            return wid, parse_wowhead_item_xml(wid, raw)
        except Exception as e:
            print(f"  Warning: failed to fetch Wowhead XML for {wid}: {e}", file=sys.stderr)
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

    location = xml_meta.get("location") or "WoW: Forever"
    dropped_by = xml_meta.get("droppedBy") or "See Wowhead"
    source_type = xml_meta.get("sourceType") or "dungeon"
    if wh_source_hint and dropped_by == "See Wowhead":
        hint_clean = re.sub(r"^[\s:\-()]+|[\s:\-()]+$", "", wh_source_hint)
        if hint_clean and len(hint_clean) >= 3:
            if re.fullmatch(r"\d+", hint_clean):
                source_type = "vendor"
                location = f"Pix Xizzix ({hint_clean} Tarnished Undermine Real)"
                dropped_by = "Pix Xizzix (STV)"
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


def build_combined_dataset(wowtbc_raw: dict, wowhead_raw: dict, xml_cache: dict, fetch_missing_xml: bool = True):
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
            seen_wids = set()
            for r in bis_rows:
                for wid in r.get("itemIds") or []:
                    wid = int(wid)
                    if wid in seen_wids:
                        continue
                    seen_wids.add(wid)
                    entries.append((wid, r.get("rank") or "BiS", r.get("source") or ""))
                    if r.get("source") and wid not in wh_source_hints:
                        wh_source_hints[wid] = r.get("source")
            if entries:
                wh_bis_by_spec_bucket[(spec_key, bucket)] = entries

    # Scan what wowIds aren't in wt_gear so we can batch-fetch their Wowhead XML once
    for spec_key, sp in (wowtbc_raw.get("specs") or {}).items():
        cls = spec_key.split(":")[0]
        for slot_id, sdef in (sp.get("slots") or {}).items():
            for opt in sdef.get("options") or []:
                wid = int(opt["wowId"])
                if wid not in wt_gear:
                    needed_xml_ids.add(wid)
                if cls not in CLASS_FACTION_LOCK and wid in TWIN_OF:
                    tw = TWIN_OF[wid]
                    if tw not in wt_gear:
                        needed_xml_ids.add(tw)

    for (spec_key, bucket), entries in wh_bis_by_spec_bucket.items():
        cls = spec_key.split(":")[0]
        locked = CLASS_FACTION_LOCK.get(cls)
        for wid, _, _ in entries:
            if wid in STALE_CLASSIC_T05_IDS or wid in RANDOM_ENCHANT_GREEN_IDS:
                continue
            if locked and EXPLICIT_FACTION.get(wid) and EXPLICIT_FACTION[wid] != locked:
                continue
            if wid not in wt_gear:
                needed_xml_ids.add(wid)
            if not locked and wid in TWIN_OF and TWIN_OF[wid] not in wt_gear:
                needed_xml_ids.add(TWIN_OF[wid])

    if fetch_missing_xml and needed_xml_ids:
        print(f"Fetching Wowhead XML metadata for {len([w for w in needed_xml_ids if str(w) not in xml_cache])} items not in wowtbc.gg...", file=sys.stderr)
        fetch_missing_xml_items(list(needed_xml_ids), xml_cache)

    # 2. Helper to register any item by wowId into `items_by_id`
    items_by_id = {}
    wowid_to_itemid = {}
    unique_ids_by_slug = {}

    def ensure_item(wid: int) -> dict:
        if wid in wowid_to_itemid:
            return items_by_id[wowid_to_itemid[wid]]
        if wid in wt_gear:
            obj = make_item_from_wowtbc(wt_gear[wid], unique_ids_by_slug)
        else:
            obj = make_item_from_xml(wid, xml_cache.get(str(wid)) or {}, wh_items_meta.get(wid), wh_source_hints.get(wid, ""), unique_ids_by_slug)
        fac = determine_faction(obj, xml_cache.get(str(wid)))
        if fac:
            obj["faction"] = fac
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
    for ewid in sorted(used_enchant_wids):
        e = wt_enchants.get(ewid)
        if not e:
            continue
        ename = (e.get("name") or f"Enchant #{ewid}").strip()
        eid = slugify(ename)
        raw_slots = [normalize_wowtbc_slot(s) for s in (e.get("slots") or [])]
        raw_slots = [s for s in raw_slots if s]
        slot_key = "head_legs" if set(raw_slots) >= {"head", "legs"} else (raw_slots[0] if raw_slots else "")
        src_parts = [p for p in [e.get("source"), e.get("source_type"), e.get("zone")] if p]
        enchants_by_id[eid] = {
            "id": eid,
            "wowId": ewid,
            "name": ename,
            "slot": slot_key,
            "slots": raw_slots,
            "stats": (e.get("text") or "").strip(),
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
                    if wid in TWIN_OF and TWIN_OF[wid] not in present_wids:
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
            for wid, rank_text, _ in wh_bis_entries:
                if wid in STALE_CLASSIC_T05_IDS or wid in RANDOM_ENCHANT_GREEN_IDS:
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
                if not locked_faction and wid in TWIN_OF and TWIN_OF[wid] not in present_wids:
                    tw_id = TWIN_OF[wid]
                    tw_item = ensure_item(tw_id)
                    tw_fac = (tw_item.get("faction") or "").title()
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
            slim_slots[slot_id] = [[e["wid"], e["delta"]] for e in slot_entries]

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

        wid_str = str(clean["wowId"])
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
        "items": dict(sorted(clean_items_slim.items(), key=lambda kv: int(kv[0]))),
    }

    return planner_data, bis_lists_data, stats


def format_bis_lists_json(out: dict) -> str:
    """Format src/bis-lists.json one slot/item per line for readable git diffs."""
    J = json.dumps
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
        '  "specs": {\n' + ",\n".join(spec_lines) + "\n  },\n"
        '  "items": {\n' + ",\n".join(item_lines) + "\n  }\n"
        "}\n"
    )


def main():
    ap = argparse.ArgumentParser(description="Scrape wowtbc.gg + Wowhead Forever BiS lists, merge gaps, tag factions, and update project JSONs.")
    ap.add_argument("--cache-dir", help="Directory to write raw scrape caches (wowtbc.json, wowhead.json, wowhead-xml.json)")
    ap.add_argument("--offline", help="Rebuild outputs offline using caches previously saved in this directory")
    ap.add_argument("--dry-run", action="store_true", help="Run scrape & merge and print summary without writing project files")
    args = ap.parse_args()

    cache_dir = pathlib.Path(args.offline or args.cache_dir) if (args.offline or args.cache_dir) else None
    if cache_dir:
        cache_dir.mkdir(parents=True, exist_ok=True)

    xml_cache = {}
    if cache_dir and (cache_dir / "wowhead-xml.json").exists():
        xml_cache = json.loads((cache_dir / "wowhead-xml.json").read_text("utf-8"))

    if args.offline:
        wowtbc_raw = json.loads((cache_dir / "wowtbc.json").read_text("utf-8"))
        wowhead_raw = json.loads((cache_dir / "wowhead.json").read_text("utf-8"))
        print(f"Loaded offline caches from {cache_dir}", file=sys.stderr)
    else:
        print("1/3 Scraping wowtbc.gg (30 WoW: Forever specs)...", file=sys.stderr)
        wowtbc_raw = scrape_wowtbc_all()
        print(f"    Got {len(wowtbc_raw['specs'])} specs, {len(wowtbc_raw['gearData'])} gear items, {len(wowtbc_raw['enchantsData'])} enchants.", file=sys.stderr)

        print("2/3 Scraping wowhead.com/forever (29 specs)...", file=sys.stderr)
        wowhead_raw = _wh_mod.scrape_all()
        print(f"    Got {wowhead_raw['specCount']} specs, {wowhead_raw['itemCount']} items.", file=sys.stderr)

        if cache_dir:
            (cache_dir / "wowtbc.json").write_text(json.dumps(wowtbc_raw), "utf-8")
            (cache_dir / "wowhead.json").write_text(json.dumps(wowhead_raw), "utf-8")

    print("3/3 Merging gaps, mirroring faction twins, and tagging factions...", file=sys.stderr)
    planner_data, bis_lists_data, stats = build_combined_dataset(
        wowtbc_raw, wowhead_raw, xml_cache, fetch_missing_xml=not bool(args.offline)
    )

    if cache_dir and not args.offline:
        (cache_dir / "wowhead-xml.json").write_text(json.dumps(xml_cache, indent=2), "utf-8")

    print("\nMerge Summary:")
    print(f"  Specs:                         {planner_data['meta']['specCount']}")
    print(f"  Unique items:                  {planner_data['meta']['itemCount']} (Horde: {stats['hordeItems']}, Alliance: {stats['allianceItems']}, Neutral: {stats['neutralItems']})")
    print(f"  Enchants:                      {planner_data['meta']['enchantCount']}")
    print(f"  Faction twins mirrored:        {stats['twinsAdded']} slot entries")
    print(f"  Wowhead BiS patched in:        {stats['wowheadBisAdded']} slot entries")
    print(f"  Existing alts tagged WH BiS:   {stats['wowheadBisTaggedExisting']} slot entries")

    if args.dry_run:
        print("\nDry run complete (no files written).")
        return

    PLANNER_OUT.write_text(json.dumps(planner_data), "utf-8")
    BIS_LISTS_OUT.write_text(format_bis_lists_json(bis_lists_data), "utf-8")
    p_kb = PLANNER_OUT.stat().st_size / 1024
    b_kb = BIS_LISTS_OUT.stat().st_size / 1024
    print(f"\nWrote {PLANNER_OUT} ({p_kb:.1f} KB)")
    print(f"Wrote {BIS_LISTS_OUT} ({b_kb:.1f} KB)")


if __name__ == "__main__":
    main()
