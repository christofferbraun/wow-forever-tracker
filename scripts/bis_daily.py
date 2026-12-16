"""Deeper Forever sources, stat-weight scores, and set-bonus ranking.

Used by scripts/update-bis-data.py. Standard library only.
Never reads a Classic item page to fill a Forever item's stats.
"""

import copy
import datetime
import html as html_lib
import json
import re
from urllib.parse import quote

FETCH = None

WEIGHTS_URL = "https://swingtimer.com/data/answers/stat-weights.json"
ENDGAME_ROOT = "https://endgametools.com/en/wow-forever/bis"
FOREVERDB_SETS = "https://foreverdb.net/sets"
FOREVERDB_NEWS = "https://foreverdb.net/news"
WIKI_API = "https://warcraft.wiki.gg/api.php"
ICY_ROOT = "https://www.icy-veins.com/wow-forever"

# One published Swing Timer variant per spec. Side variants are not mixed in.
WEIGHT_VARIANT = {
    "druid:balance": ("druid-balance", "balance"),
    "druid:feral_dps": ("druid-feral-dps", "cat"),
    "druid:feral_tank": ("druid-feral-tank", "bear"),
    "druid:restoration": ("druid-restoration", "resto"),
    "hunter:beast_mastery": ("hunter-beast-mastery", "bm"),
    "hunter:marksmanship": ("hunter-marksmanship", "mm"),
    "hunter:survival": ("hunter-survival", "weave"),
    "hunter:survival_melee": ("hunter-survival", "sv"),
    "mage:arcane": ("mage-arcane", "arcane"),
    "mage:fire": ("mage-fire", "fire"),
    "mage:frost": ("mage-frost", "frost"),
    "paladin:holy": ("paladin-holy", "holy"),
    "paladin:protection": ("paladin-protection", "prot"),
    "paladin:retribution": ("paladin-retribution", "ret"),
    "paladin:shockadin": ("paladin-retribution", "shockadin"),
    "priest:discipline": ("priest-discipline", "disc"),
    "priest:holy": ("priest-holy", "holy"),
    "priest:shadow": ("priest-shadow", "shadow"),
    "rogue:assassination": ("rogue-assassination", "mut"),
    "rogue:combat": ("rogue-combat", "combat"),
    "rogue:subtlety": ("rogue-subtlety", "sub"),
    "shaman:elemental": ("shaman-elemental", "ele"),
    "shaman:enhancement": ("shaman-enhancement", "enh"),
    "shaman:restoration": ("shaman-restoration", "resto"),
    "warlock:affliction": ("warlock-affliction", "aff"),
    "warlock:demonology": ("warlock-demonology", "demo"),
    "warlock:destruction": ("warlock-destruction", "destro"),
    "warrior:arms": ("warrior-arms", "arms"),
    "warrior:fury": ("warrior-fury", "fury"),
    "warrior:protection": ("warrior-protection", "prot"),
}

ENDGAME_SLUG = {
    "druid:balance": "druid-balance",
    "druid:feral_dps": "druid-feral-cat",
    "druid:feral_tank": "druid-feral-tank",
    "druid:restoration": "druid-restoration",
    "hunter:beast_mastery": "hunter-beast-mastery",
    "hunter:marksmanship": "hunter-marksmanship",
    "hunter:survival": "hunter-survival",
    "mage:arcane": "mage-arcane",
    "mage:fire": "mage-fire",
    "mage:frost": "mage-frost",
    "paladin:holy": "paladin-holy",
    "paladin:protection": "paladin-protection",
    "paladin:retribution": "paladin-retribution",
    "priest:discipline": "priest-discipline",
    "priest:holy": "priest-holy",
    "priest:shadow": "priest-shadow",
    "rogue:assassination": "rogue-assassination",
    "rogue:combat": "rogue-combat",
    "rogue:subtlety": "rogue-subtlety",
    "shaman:elemental": "shaman-elemental",
    "shaman:enhancement": "shaman-enhancement",
    "shaman:restoration": "shaman-restoration",
    "warlock:affliction": "warlock-affliction",
    "warlock:demonology": "warlock-demonology",
    "warlock:destruction": "warlock-destruction",
    "warrior:arms": "warrior-arms",
    "warrior:fury": "warrior-fury",
    "warrior:protection": "warrior-protection",
}

# Use-effect averaging. These are fight assumptions, not stat weights, and any
# score that uses them is marked as an estimate.
ASSUMPTIONS = {"fight_seconds": 300, "casts_per_second": 0.5, "proc_chance": 0.02}

ARMOR_SLOTS = ["head", "shoulders", "chest", "wrists", "hands", "waist", "legs", "feet"]
ENDGAME_SLOT = {
    "head": "head", "neck": "neck", "shoulder": "shoulders", "back": "back",
    "chest": "chest", "wrist": "wrists", "hands": "hands", "waist": "waist",
    "legs": "legs", "feet": "feet", "finger": "rings", "trinket": "trinkets",
}

PLAIN_STATS = [
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Strength|\bStr\b)", "str"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Agility|\bAgi\b)", "agi"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Stamina|\bSta\b)", "sta"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Intellect|\bInt\b)", "int"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Spirit|\bSpi\b)", "spi"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Ranged Attack Power|Ranged AP)", "rap"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Feral Attack Power|Feral AP)", "ap"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Attack Power|\bAP\b)", "ap"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Spell Healing|Healing(?: Power)?)", "heal"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Spell Damage|Spell Power)", "sp"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:MP5|mana per 5(?: sec\.?)?)", "mp5"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Spell Crit)", "spellCrit"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Spell Hit)", "spellHit"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Crit)", "crit"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Hit)", "hit"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Haste)", "haste"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Dodge)", "dodge"),
    (r"([+-])(\d+(?:\.\d+)?)%\s*(?:Parry)", "parry"),
    (r"([+-])(\d+(?:\.\d+)?)\s*(?:Defense)", "defense"),
]

PVP_SOURCE_KEYWORDS = (
    "honor vendor",
    "pvp",
    "league of arathor",
    "the defilers",
    "silverwing sentinels",
    "warsong outriders",
    "stormpike guard",
    "frostwolf clan",
    "alterac valley",
    "arathi basin",
    "warsong gulch",
)


def is_pvp_item(item) -> bool:
    """True for Honor Vendor PvP gear and Battleground reputation/quest rewards."""
    if not isinstance(item, dict):
        return False
    if (item.get("sourceType") or "").strip().lower() == "pvp":
        return True
    blob = f"{item.get('location') or ''} {item.get('droppedBy') or ''}".lower()
    return any(kw in blob for kw in PVP_SOURCE_KEYWORDS)


def _fmt_num(raw: str, decimals: int = 1) -> str:
    val = round(float(raw), decimals)
    if val == int(val):
        return str(int(val))
    return f"{val:.{decimals}f}".rstrip("0").rstrip(".")


def _normalize_clause(clause: str) -> list:
    c = re.sub(r"\s+", " ", (clause or "").strip())
    if not c:
        return []
    # Fix double signs like "+-15 Agi" -> "-15 Agi"
    c = re.sub(r"\+-(\d)", r"-\1", c)
    # Fix nested Wowhead XML DPS parens: "(3.40 Spd, (42.06 damage per second) DPS)"
    c = re.sub(
        r"\((\d+(?:\.\d+)?)\s+Spd,\s*\((\d+(?:\.\d+)?)\s+damage per second\)\s*DPS\)",
        lambda m: f"({_fmt_num(m.group(1), 2)} Spd, {_fmt_num(m.group(2), 1)} DPS)",
        c,
        flags=re.I,
    )
    # Clean resolved/known Wowhead spell variable tokens
    c = re.sub(r"\bin a \$a1 yard radius around the caster\b", "around the caster", c, flags=re.I)
    c = re.sub(r"\bRestores \$o1 mana over 30 sec\b", "Restores 2394 mana over 30 sec", c, flags=re.I)
    c = re.sub(r"\bwithin \$r yds\b", "within 15 yds", c, flags=re.I)
    c = re.sub(r"\bwithin \$1300891r yds\b", "within 40 yds", c, flags=re.I)
    c = re.sub(r"\$[0-9]*[a-z][0-9]*", "", c, flags=re.I)
    c = re.sub(r"\s+", " ", c).strip()

    # Convert verbose Wowhead "Equip:" numeric stat sentences into concise tokens
    m = re.fullmatch(
        r"(?:Equip:\s*)?Increases healing done by up to (\d+) and damage done by up to (\d+) for all magical spells and effects\.?",
        c, flags=re.I,
    )
    if m:
        heal, dmg = int(m.group(1)), int(m.group(2))
        if heal == dmg:
            return [f"+{dmg} Spell Power"]
        return [f"+{dmg} Spell Damage", f"+{heal} Spell Healing"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Increases damage and healing done by magical spells and effects by up to (\d+)\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{m.group(1)} Spell Power"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Increases damage done by (Fire|Frost|Shadow|Nature|Arcane|Holy) spells and effects by up to (\d+)\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{m.group(2)} {m.group(1).title()} Damage"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Improves your chance to get a critical strike with spells by (\d+(?:\.\d+)?)%\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Spell Crit"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Improves your chance to get a critical strike by (\d+(?:\.\d+)?)%\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Crit"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Improves your chance to hit with spells by (\d+(?:\.\d+)?)%\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Spell Hit"]
    m = re.fullmatch(
        r"(?:Equip:\s*)?Improves your chance to hit by (\d+(?:\.\d+)?)%\.?",
        c, flags=re.I,
    )
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Hit"]
    m = re.fullmatch(r"(?:Equip:\s*)?\+(\d+)\s+Attack Power\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} AP"]
    m = re.fullmatch(r"(?:Equip:\s*)?\+(\d+)\s+Ranged Attack Power\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} Ranged AP"]
    m = re.fullmatch(r"(?:Equip:\s*)?Restores \+?\s*(\d+) mana per 5 sec\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} MP5"]
    m = re.fullmatch(r"(?:Equip:\s*)?Restores \+?\s*(\d+) health per 5 sec\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} HP5"]
    m = re.fullmatch(r"(?:Equip:\s*)?Your spells pierce (\d+) Magical Resistance\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} Spell Pen"]
    m = re.fullmatch(r"(?:Equip:\s*)?Increased Defense \+(\d+)\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} Defense"]
    m = re.fullmatch(r"(?:Equip:\s*)?Increases your chance to dodge an attack by (\d+(?:\.\d+)?)%\.?", c, flags=re.I)
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Dodge"]
    m = re.fullmatch(r"(?:Equip:\s*)?Increases your chance to parry an attack by (\d+(?:\.\d+)?)%\.?", c, flags=re.I)
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Parry"]
    m = re.fullmatch(r"(?:Equip:\s*)?Increases the block value of your shield by (\d+)\.?", c, flags=re.I)
    if m:
        return [f"+{m.group(1)} Block Value"]
    m = re.fullmatch(r"(?:Equip:\s*)?Increases your chance to block attacks with a shield by (\d+(?:\.\d+)?)%\.?", c, flags=re.I)
    if m:
        return [f"+{_fmt_num(m.group(1), 1)}% Block"]

    # Standalone numeric stat token normalization (avoid mutating prose effects)
    m = re.fullmatch(r"([+-]\d+(?:\.\d+)?)(%)?\s+(.+?)\.?", c)
    if m and not re.match(r"^(?:Equip|Use|Chance|On Hit):", c, flags=re.I) and len(m.group(3)) <= 36:
        val_raw, pct, label = m.group(1), m.group(2) or "", m.group(3).strip()
        if pct:
            sign = val_raw[0]
            val_raw = f"{sign}{_fmt_num(val_raw[1:], 1)}"
        low = label.lower()
        alias = {
            "strength": "Str", "str": "Str",
            "agility": "Agi", "agi": "Agi",
            "stamina": "Sta", "sta": "Sta",
            "intellect": "Int", "int": "Int",
            "spirit": "Spi", "spi": "Spi",
            "attack power": "AP", "ap": "AP",
            "ranged attack power": "Ranged AP",
            "feral attack power": "Feral AP",
            "mana per 5 sec": "MP5", "mana per 5 sec.": "MP5", "mana per 5": "MP5", "mp5": "MP5",
            "health per 5 sec": "HP5", "hp5": "HP5",
            "spell power": "Spell Power", "spell damage": "Spell Damage",
            "spell healing": "Spell Healing", "healing power": "Healing Power",
            "spell penetration": "Spell Pen", "spell pen": "Spell Pen",
            "fire resistance": "Fire Res", "frost resistance": "Frost Res",
            "shadow resistance": "Shadow Res", "nature resistance": "Nature Res",
            "arcane resistance": "Arcane Res",
        }
        # Disambiguate bare rating numbers (no "%") from Endgame Tools
        if not pct and low in ("hit", "dodge", "parry", "critical strike", "crit", "block"):
            rating_map = {
                "hit": "Hit Rating", "dodge": "Dodge Rating", "parry": "Parry Rating",
                "critical strike": "Crit Rating", "crit": "Crit Rating", "block": "Block Rating",
            }
            return [f"{val_raw} {rating_map[low]}"]
        norm_label = alias.get(low, label)
        norm_label = re.sub(r"\bVs\b", "vs", norm_label)
        return [f"{val_raw}{pct} {norm_label}"]

    # Normalize trailing ".0%" and "Vs" inside prose/weapon lines
    c = re.sub(r"\b(\d+)\.0%", r"\1%", c)
    c = re.sub(r"\bVs\b", "vs", c)
    return [c]


def normalize_stats_text(text: str) -> str:
    """Normalize any Forever item stat line into one concise, consistent format."""
    raw = (text or "").strip()
    if not raw:
        return ""
    # Split on ", " outside parentheses, also cleaning "., " and " , "
    raw = re.sub(r"\s*·\s*", ", ", raw)
    raw = re.sub(r"\.,\s+", ", ", raw)
    raw = re.sub(r"\s+,\s*", ", ", raw)
    # Split while keeping commas inside parentheses intact (e.g. "(2.4 Spd, 41.3 DPS)")
    chunks = []
    depth = 0
    start = 0
    for idx, ch in enumerate(raw):
        if ch == "(":
            depth += 1
        elif ch == ")" and depth > 0:
            depth -= 1
        elif ch == "," and depth == 0:
            # Keep commas that belong inside prose sentences (e.g. ", doubled against" or ", increasing")
            tail = raw[idx + 1:].lstrip()
            prev = raw[start:idx].strip()
            if prev and re.match(r"^(?:Equip:|Use:|Chance|On Hit:|Has a chance|When struck|Attacks have|Dealing damage|Killing a|Dying heals|Deals |Improves |Increases )", prev, re.I):
                if not re.match(r"^(?:[+-]?\d|Equip:|Use:|Chance|On Hit:|Has a chance|When struck|Attacks have|Dealing damage|Killing a|Dying heals|Deals |Unable )", tail, re.I):
                    continue
            chunks.append(prev)
            start = idx + 1
    chunks.append(raw[start:].strip())

    out = []
    for chunk in chunks:
        for norm in _normalize_clause(chunk):
            if norm and norm not in out:
                out.append(norm)

    # Collapse identical "+N Spell Damage, +N Spell Healing" into "+N Spell Power"
    joined = ", ".join(out)
    joined = re.sub(
        r"\+(\d+)\s+Spell Damage,\s*\+\1\s+Spell Healing\b",
        r"+\1 Spell Power",
        joined,
    )
    return joined


def configure(fetch):
    global FETCH
    FETCH = fetch


def _get(url, cache, timeout=25):
    if _classic_url(url):
        return {"status": 0, "body": None, "changed": False, "entry": {}, "error": "classic url blocked"}
    return FETCH(url, cache=cache, timeout=timeout)


def _classic_url(url: str) -> bool:
    low = (url or "").lower()
    if "wowhead.com" in low and "/forever" not in low and "forever" not in low:
        return True
    return any(bit in low for bit in ("static-classic", "wowhead.com/classic", "wowhead.com/wotlk", "wowhead.com/tbc"))


def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _today_from(entry, fallback):
    return (entry or {}).get("readOn") or fallback


def load_weights(cache, saved):
    """Published Swing Timer weights. Returns (by_spec, changed, meta, saved_out).

    Pass cache=None to reuse `saved` without a request (offline rebuilds).
    """
    if cache is None:
        result = {"status": 304, "body": None, "changed": False, "entry": {"readOn": saved.get("readOn")}}
    else:
        result = _get(WEIGHTS_URL, cache, timeout=40)
    payload = None
    changed = bool(result.get("changed"))
    if result.get("status") == 200 and result.get("body"):
        payload = json.loads(result["body"])
    elif saved.get("rawBuilt"):
        payload = saved
        changed = False
    else:
        return {}, changed, {"url": WEIGHTS_URL, "readOn": None, "error": result.get("error") or result.get("status")}, saved
    by_spec = {}
    builds = payload.get("builds") or saved.get("builds") or []
    for spec, (spec_id, variant) in WEIGHT_VARIANT.items():
        match = next((b for b in builds if b.get("specId") == spec_id and b.get("variantId") == variant), None)
        if not match or not match.get("weights"):
            continue
        weights = {}
        for row in match["weights"]:
            if row.get("key") and row.get("relative") is not None:
                weights[row["key"]] = _num(row["relative"])
        if not weights:
            continue
        by_spec[spec] = {
            "weights": weights,
            "reference": match.get("reference") or "",
            "engine": match.get("engine") or "",
            "variant": variant,
            "build": match.get("build") or "",
        }
    meta = {
        "url": WEIGHTS_URL,
        "readOn": _today_from(result.get("entry"), saved.get("readOn")),
        "computed": (payload.get("meta") or {}).get("computed") or saved.get("computed"),
        "specCount": len(by_spec),
    }
    saved_out = {
        "rawBuilt": True,
        "readOn": meta["readOn"],
        "computed": meta["computed"],
        "builds": [
            {
                "specId": b.get("specId"),
                "variantId": b.get("variantId"),
                "reference": b.get("reference"),
                "engine": b.get("engine"),
                "build": b.get("build"),
                "weights": b.get("weights"),
            }
            for b in builds
            if (b.get("specId"), b.get("variantId")) in {(s, v) for s, v in WEIGHT_VARIANT.values()}
        ],
    }
    return by_spec, changed, meta, saved_out


def price_line(text, weights, reference, assumptions=None):
    """Price one effect or set-bonus sentence.

    Returns (value, estimate, recognized). recognized is False when the line
    has an effect this model cannot price. Resist, armor, movement, energy
    and rage are recognized and worth 0 — they are not Classic stand-ins.
    """
    assumptions = assumptions or ASSUMPTIONS
    line = re.sub(r"^\(\d+\)\s*", "", (text or "").strip())
    if not line:
        return 0.0, False, True
    low = line.lower()
    if re.search(r"once per|\bcooldown\b", low) and re.search(r"spirit", low):
        return 0.0, False, False
    estimate = False
    value = 0.0
    priced = False

    def add(stat, amount, est=False):
        nonlocal value, priced, estimate
        if stat in weights and amount:
            value += amount * weights[stat]
            priced = True
            estimate = estimate or est

    heal_key = "heal" if "heal" in weights else None
    spell_key = "sp" if "sp" in weights else ("heal" if reference == "heal" and "heal" in weights else None)
    crit_key = "spellCrit" if reference in ("sp", "heal") and "spellCrit" in weights else "crit"
    hit_key = "spellHit" if reference in ("sp", "heal") and "spellHit" in weights else "hit"

    m = re.search(r"(\d+(?:\.\d+)?)%\s*chance\s+on\s+(?:successful\s+)?spell\s*cast\s+to\s+increase\s+(?:your\s+)?spirit\s+by\s+(\d+)\s+for\s+(\d+)\s+sec", line, re.I)
    if m:
        if not (assumptions["casts_per_second"] > 0):
            return 0.0, False, False
        chance = _num(m.group(1)) / 100
        uptime = 1 - pow(2.718281828, -assumptions["casts_per_second"] * chance * _num(m.group(3)))
        add("spi", _num(m.group(2)) * uptime, est=True)
        return value, True, True

    if re.search(r"\bresist", low) or re.search(r"\barmor\b", low) or "movement speed" in low:
        # Still pick up a real stat printed beside it.
        pass_through = True
    else:
        pass_through = False

    if re.match(r"\s*use:", line, re.I):
        estimate = True
        used = False
        fight = assumptions["fight_seconds"] or 300
        casts = assumptions["casts_per_second"] or 0
        for rx, stat, scale in (
            (r"increases spirit by (\d+) for (\d+) sec", "spi", "window"),
            (r"increases attack power by (\d+) for (\d+) sec", "ap", "window"),
            (r"(?:increase|increases) your agility by (\d+) for (\d+) sec", "agi", "window"),
            (r"healing done[^.]*?by up to (\d+) for (\d+) sec", "heal", "window"),
            (r"(?:spell power|spell damage|damage and healing)[^.]*?by (?:up to )?(\d+) for (\d+) sec", spell_key, "window"),
            (r"spell hit chance by (\d+(?:\.\d+)?)% for (\d+) sec", "spellHit", "window"),
            (r"critical strike chance.*?by (\d+(?:\.\d+)?)% for (\d+) sec", crit_key, "window"),
            (r"chance to dodge by (\d+(?:\.\d+)?)% for (\d+) sec", "dodge", "window"),
        ):
            mm = re.search(rx, line, re.I)
            if mm and stat:
                amount = _num(mm.group(1)) * _num(mm.group(2)) / fight
                add(stat, amount, est=True)
                used = True
        mm = re.search(r"restores (\d+) mana every (\d+) sec for (\d+) sec", line, re.I)
        if mm:
            mana = _num(mm.group(1)) * (_num(mm.group(3)) / max(1, _num(mm.group(2))))
            add("mp5", mana / (fight / 5), est=True)
            used = True
        mm = re.search(r"restoring (\d+) mana over", line, re.I)
        if mm:
            add("mp5", _num(mm.group(1)) / (fight / 5), est=True)
            used = True
        if not used and not pass_through:
            return 0.0, True, False
        return value, estimate, True

    if re.search(r"\bchance\b", low) and re.search(r"\bfor \d+ sec\b", low) and "spirit" not in low:
        return 0.0, False, False

    mm = re.search(r"(\d+)\s*mana per 5", line, re.I)
    if mm:
        add("mp5", _num(mm.group(1)))
        priced = True
    mm = re.search(r"critical strike[^.%]*?by (\d+(?:\.\d+)?)%", line, re.I)
    if mm:
        add(crit_key, _num(mm.group(1)))
    mm = re.search(r"\+(\d+(?:\.\d+)?)\s*spirit\b", line, re.I)
    if mm:
        add("spi", _num(mm.group(1)))
    mm = re.search(r"\+(\d+(?:\.\d+)?)\s*intellect\b", line, re.I)
    if mm:
        add("int", _num(mm.group(1)))
    mm = re.search(r"\+(\d+(?:\.\d+)?)\s*attack power\b", line, re.I)
    if mm:
        add("ap", _num(mm.group(1)))
    mm = re.search(r"\+(\d+(?:\.\d+)?)\s*(?:ranged attack power)\b", line, re.I)
    if mm:
        add("rap", _num(mm.group(1)))
    mm = re.search(r"(?:damage and )?healing[^0-9%]*?(?:by up to |\+)(\d+)", line, re.I)
    if mm and "spirit" not in low:
        amount = _num(mm.group(1))
        # "damage and healing ... by up to N" is spell power. Healers price it as healing.
        if reference == "heal" and "heal" in weights:
            add("heal", amount)
        elif "sp" in weights:
            add("sp", amount)
        elif "heal" in weights:
            add("heal", amount)
        priced = True
    mm = re.search(r"spell damage[^0-9]*(\d+)", line, re.I)
    if mm and spell_key:
        add(spell_key, _num(mm.group(1)))
    mm = re.search(r"(\d+(?:\.\d+)?)%\s*(spell )?hit", line, re.I)
    if mm:
        add("spellHit" if mm.group(2) else hit_key, _num(mm.group(1)))
    mm = re.search(r"chance (?:on spell ?cast )?to restore (\d+) mana", line, re.I)
    if mm and "mp5" in weights:
        printed = re.search(r"(\d+(?:\.\d+)?)%\s*chance", line, re.I)
        chance = _num(printed.group(1)) / 100 if printed else assumptions["proc_chance"]
        if chance:
            mana = _num(mm.group(1))
            add("mp5", chance * mana * assumptions["casts_per_second"] * 5, est=not printed)
            estimate = estimate or not printed
    if priced or pass_through or re.search(r"\b(energy|rage)\b", low):
        return value, estimate, True
    if re.search(r"\b(equip|use|chance)\b", low):
        return 0.0, False, False
    # A bonus line we could not read at all.
    if re.search(r"\d", line):
        return 0.0, False, False
    return 0.0, False, True


def score_stats(text, weights, reference, assumptions=None):
    """Return (score or None, estimate, unpriced snippets)."""
    raw = (text or "").strip()
    if not raw:
        return None, False, ["no Forever stats"]
    if reference in ("ap", "rap") and re.search(r"\bDPS\b", raw):
        return None, False, ["weapon damage"]
    effects = re.findall(
        r"(?:Equip|Use|Chance on hit|On Hit):.*?(?=(?:Equip|Use|Chance on hit|On Hit):|$)",
        raw,
    )
    body = raw
    unpriced = []
    estimate = False
    total = 0.0
    for eff in effects:
        body = body.replace(eff, " ")
        val, est, ok = price_line(eff, weights, reference, assumptions)
        if not ok:
            unpriced.append(re.sub(r"\s+", " ", eff).strip())
        else:
            total += val
            estimate = estimate or est
    # Also route unprefixed proc/equip sentences (e.g. "Chance on harmful spellcast...",
    # "Increases spell damage and healing by up to 18...") through price_line().
    prose_rx = re.compile(
        r"(?:^|,\s*)((?:(?:\d+(?:\.\d+)?%\s+)?Chance\b|Has a chance|When struck|Attacks have|Dealing damage|Killing a|Dying heals|Deals \d|Improves |Increases |Restores ).+?)(?=,\s*(?:[+-]?\d|Equip:|Use:|Chance\b|On Hit:|Has a chance|When struck|Unable )|$)",
        re.I,
    )
    for pm in list(prose_rx.finditer(body)):
        eff = pm.group(1).strip()
        if not eff:
            continue
        body = body.replace(eff, " ", 1)
        val, est, ok = price_line(eff, weights, reference, assumptions)
        if not ok:
            unpriced.append(re.sub(r"\s+", " ", eff).strip())
        else:
            total += val
            estimate = estimate or est
    if unpriced:
        return None, estimate, unpriced
    crit_key = "spellCrit" if reference in ("sp", "heal") else "crit"
    hit_key = "spellHit" if reference in ("sp", "heal") else "hit"
    for rx, key in PLAIN_STATS:
        stat_key = {"crit": crit_key, "hit": hit_key}.get(key, key)
        if reference == "heal" and key == "sp" and "heal" in weights and "sp" not in weights:
            stat_key = "heal"
        for m in re.finditer(rx, body, re.I):
            if stat_key in weights:
                sign = -1.0 if m.group(1) == "-" else 1.0
                total += sign * _num(m.group(2)) * weights[stat_key]
    return total, estimate, []


def pct_text(pct, estimate, unpriced):
    if unpriced or pct is None:
        return "??% of BiS"
    number = f"{pct:.1f}".rstrip("0").rstrip(".")
    return f"{'≈' if estimate else ''}{number}% of BiS"


def delta_from_pct(pct, unpriced):
    if unpriced or pct is None:
        return "??"
    value = round(pct - 100, 1)
    if value == int(value):
        return int(value)
    return value


def _set_name(item):
    note = item.get("note") or ""
    m = re.search(r"(?:Part of |Set: )([^·]+)", note)
    if m:
        return m.group(1).strip()
    return item.get("set") or None


def _add_source(item, name, url, read_on):
    if not url or not read_on:
        return
    sources = item.setdefault("sources", [])
    for row in sources:
        if row.get("url") == url:
            row["readOn"] = read_on
            return
    sources.append({"name": name, "url": url, "readOn": read_on})


# Display names Endgame Tools and Wowhead guides use. Raid instances stay
# sourceType "dungeon" so they group with the rest of the catalog. "The Barrow
# Deeps" is stored as "Barrow Deeps" for that same reason. Mount Hyjal (the
# zone) is not the Hyjal Summit raid.
_DUNGEON_PLACES = {
    "shadowfang keep": "Shadowfang Keep",
    "razorfen kraul": "Razorfen Kraul",
    "the stockade": "The Stockade",
    "wailing caverns": "Wailing Caverns",
    "blackfathom deeps": "Blackfathom Deeps",
    "gnomeregan": "Gnomeregan",
    "razorfen downs": "Razorfen Downs",
    "scarlet monastery": "Scarlet Monastery",
    "zul'farrak": "Zul'Farrak",
    "uldaman": "Uldaman",
    "the temple of atal'hakkar": "The Temple of Atal'Hakkar",
    "the deadmines": "The Deadmines",
    "blackrock spire": "Blackrock Spire",
    "blackrock depths": "Blackrock Depths",
    "stratholme": "Stratholme",
    "scholomance": "Scholomance",
    "maraudon": "Maraudon",
    "ragefire chasm": "Ragefire Chasm",
    "dire maul": "Dire Maul",
    "hyjal summit": "Hyjal Summit",
    "barrow deeps": "Barrow Deeps",
    "the barrow deeps": "Barrow Deeps",
    "onyxia's lair": "Onyxia's Lair",
    "blackmaw hold": "Blackmaw Hold",
}
_WORLD_PLACES = {
    "elwynn forest": "Elwynn Forest",
    "durotar": "Durotar",
    "dustwallow marsh": "Dustwallow Marsh",
    "azshara": "Azshara",
    "the barrens": "The Barrens",
    "western plaguelands": "Western Plaguelands",
    "stranglethorn vale": "Stranglethorn Vale",
    "burning steppes": "Burning Steppes",
    "the hinterlands": "The Hinterlands",
    "searing gorge": "Searing Gorge",
    "tirisfal glades": "Tirisfal Glades",
    "eastern plaguelands": "Eastern Plaguelands",
    "darkshore": "Darkshore",
    "ashenvale": "Ashenvale",
    "feralas": "Feralas",
    "felwood": "Felwood",
    "desolace": "Desolace",
    "stonetalon mountains": "Stonetalon Mountains",
    "tanaris": "Tanaris",
    "un'goro crater": "Un'Goro Crater",
    "moonglade": "Moonglade",
    "mount hyjal": "Mount Hyjal",
    "winterspring": "Winterspring",
    "silithus": "Silithus",
    "stormwind city": "Stormwind City",
    "ironforge": "Ironforge",
    "orgrimmar": "Orgrimmar",
    "alterac valley": "Alterac Valley",
    "warsong gulch": "Warsong Gulch",
    "arathi basin": "Arathi Basin",
}
_PROFESSIONS = ("Blacksmithing", "Leatherworking", "Tailoring", "Enchanting", "Engineering", "Alchemy")
_UNCONFIRMED_SOURCE = re.compile(
    r"not confirmed|unknown boss|^unknown$|^unkown$|^raid drop$",
    re.I,
)


def canon_place(name):
    """Return (sourceType, catalog location) for a zone or raid name, or (None, name)."""
    text = re.sub(r"\s+", " ", (name or "").strip())
    key = text.lower()
    if key in _DUNGEON_PLACES:
        return "dungeon", _DUNGEON_PLACES[key]
    if key in _WORLD_PLACES:
        return "world", _WORLD_PLACES[key]
    return None, text


def parse_labeled_source(text):
    """Turn an Endgame `data-source` string, or a guide cell's visible text, into a source.

    Returns None when the text does not name a real drop, quest, or craft.
    "Unknown", "Unknown Boss", and "not confirmed" are not sources.
    """
    text = html_lib.unescape(text or "")
    text = re.sub(r"\s+", " ", text).strip(" .")
    if not text or (_UNCONFIRMED_SOURCE.search(text) and "—" not in text and " - " not in text):
        return None
    if re.search(r"\bt0\.5\b|tier 0\.5", text, re.I):
        return {"sourceType": "quest", "location": "Quest / T0.5", "droppedBy": "Tier 0.5 Quest Chain"}
    if re.search(r"\bpvp\b|honor vendor|rank 14", text, re.I) and "—" not in text:
        return {"sourceType": "pvp", "location": "Honor Vendor", "droppedBy": "PvP Honor Vendor"}
    if re.search(r"world drop", text, re.I) and "—" not in text:
        if re.search(r"bind on equip|\bboe\b", text, re.I):
            return {"sourceType": "world", "location": "World Drop / BoE", "droppedBy": "World drop / Crafted (BoE)"}
        return {"sourceType": "world", "location": "World Drop", "droppedBy": "World drop"}
    head = text.split(":", 1)[0].strip()
    prof = next((p for p in _PROFESSIONS if p.lower() == head.lower()), None)
    if prof and "—" not in text and not text.lower().startswith("quest:"):
        return {"sourceType": "crafting", "location": f"Crafting ({prof})", "droppedBy": prof}
    if text.lower().startswith("quest:"):
        body = text.split(":", 1)[1].strip()
        quest_name = body.split("·", 1)[0].strip()
        zone = ""
        zone_match = re.search(r"[—-]\s*([^·]+)$", body)
        if zone_match:
            zone = zone_match.group(1).strip()
        if zone:
            _kind, place = canon_place(zone)
            location = f"Quest — {place}"
        else:
            location = "Quest"
        return {"sourceType": "quest", "location": location, "droppedBy": f"Quest: {quest_name}"}
    parts = [part.strip() for part in text.split("·") if part.strip()]
    vendor = any(part.lower() == "vendor" for part in parts)
    for part in parts:
        split = re.split(r"\s+[—-]\s+", part, maxsplit=1)
        if len(split) != 2:
            continue
        boss, place_name = split[0].strip(), split[1].strip()
        place_name = re.sub(r"\s+vendor$", "", place_name, flags=re.I).strip()
        if parts[0] is not part and parts[0].lower().startswith(boss.lower()):
            boss = parts[0]
        kind, place = canon_place(place_name)
        if vendor:
            return {"sourceType": "vendor", "location": f"Vendor — {place}", "droppedBy": boss or "Vendor"}
        if not kind:
            kind = "world"
        return {"sourceType": kind, "location": place, "droppedBy": boss}
    if len(parts) == 2:
        kind, place = canon_place(parts[0])
        if kind:
            return {"sourceType": kind, "location": place, "droppedBy": parts[1]}
    return None


def _endgame_source_near(html, pos, forward=False):
    if forward:
        window = html[pos:pos + 900]
        found = re.search(r'data-source="([^"]*)"', window)
        return html_lib.unescape(found.group(1)).strip() if found else ""
    window = html[max(0, pos - 900):pos]
    found = list(re.finditer(r'data-source="([^"]*)"', window))
    if not found:
        return ""
    return html_lib.unescape(found[-1].group(1)).strip()


def _endgame_row(wow_id, name, stats, place, source_text):
    row = {
        "wowId": int(wow_id),
        "name": name,
        "stats": stats,
        "place": place,
        "source": source_text or "",
    }
    resolved = parse_labeled_source(source_text)
    if resolved:
        row["resolvedSource"] = resolved
    return row


def endgame_gear_signature(rows):
    """Item identity of an Endgame slot map. The source string is not part of it."""
    if not rows:
        return None
    signed = {}
    for slot, items in rows.items():
        signed[slot] = [
            (item.get("wowId"), item.get("name"), item.get("stats"), item.get("place"))
            for item in items or []
        ]
    return signed


def parse_endgame(html):
    if not html or 'id="pve"' not in html:
        return {}
    pve = html.split('id="pve"', 1)[1].split('id="pvp"', 1)[0]
    parts = re.split(r'id="p-pve-([^"]+)"', pve)
    out = {}
    for i in range(1, len(parts), 2):
        slot = ENDGAME_SLOT.get(parts[i])
        if not slot:
            continue
        chunk = parts[i + 1]
        rows = []
        pick = re.search(r'href="/en/wow-forever/items/(\d+)"[^>]*data-place="0"', chunk)
        if pick:
            tail = chunk[pick.start():pick.start() + 900]
            name_m = re.search(r'font-semibold[^>]*>([^<]+)', tail)
            stat_m = re.search(r'text-xs">([^<]+)', tail)
            rows.append(_endgame_row(
                pick.group(1),
                html_lib.unescape(name_m.group(1)).strip() if name_m else "",
                normalize_stats_text(stat_m.group(1)) if stat_m else "",
                0,
                _endgame_source_near(chunk, pick.start(), forward=True),
            ))
        for alt in re.finditer(
            r'href="/en/wow-forever/items/(\d+)"[^>]*data-item-name[^>]*>([^<]+)</a>(.{0,400}?)text-chalk[^>]*>([^<]*)',
            chunk,
            re.S,
        ):
            rows.append(_endgame_row(
                alt.group(1),
                html_lib.unescape(alt.group(2)).strip(),
                normalize_stats_text(alt.group(4)),
                len(rows),
                _endgame_source_near(chunk, alt.start(), forward=False),
            ))
        if rows:
            out[slot] = rows
    return out


def parse_set_html(html):
    if not html or "Set bonuses in Forever" not in html:
        return [], []
    head = html.split("Set bonuses in Forever", 1)[0]
    pieces = [int(x) for x in re.findall(r'href="/item/(\d+)', head)]
    block = re.search(r"Set bonuses in Forever</h2>\s*<ul[^>]*>(.*?)</ul>", html, re.S)
    bonuses = []
    if block:
        for li in re.findall(r"<li>(.*?)</li>", block.group(1), re.S):
            text = html_lib.unescape(re.sub(r"<[^>]+>", "", li))
            text = re.sub(r"\s+", " ", text).strip()
            m = re.match(r"\((\d+)\)\s*(.*)", text)
            if m:
                bonuses.append({"count": int(m.group(1)), "text": m.group(2).strip()})
    return pieces, bonuses


def parse_foreverdb_item_stats(html):
    """Stats printed for the Forever client, stopping before the Classic comparison."""
    if not html:
        return ""
    text = re.sub(r"<script[\s\S]*?</script>", " ", html, flags=re.I)
    text = re.sub(r"<[^>]+>", "\n", text)
    text = html_lib.unescape(text)
    low = text.lower()
    start = low.find("item level")
    if start < 0:
        return ""
    stop = len(text)
    for marker in ("changes from classic", "where to get it", "disenchanting"):
        at = low.find(marker, start)
        if at > start:
            stop = min(stop, at)
    block = text[start:stop]
    lines = []
    for line in block.splitlines():
        line = re.sub(r"\s+", " ", line).strip()
        if line.startswith("+") or line.lower().startswith(("equip:", "use:", "chance")):
            lines.append(line)
    return ", ".join(lines)


def parse_hotfix_item_ids(html):
    if not html:
        return []
    ids = [int(x) for x in re.findall(r'href="(?:https://foreverdb.net)?/item/(\d+)', html)]
    return list(dict.fromkeys(ids))


def icy_url(spec):
    cls, name = spec.split(":")
    role = {
        "restoration": "healer", "holy": "healer", "discipline": "healer",
        "protection": "tank", "feral_tank": "tank",
        "survival": "melee-dps", "survival_melee": "melee-dps",
    }.get(name)
    if role is None:
        role = "ranged-dps" if cls in ("mage", "warlock", "hunter", "priest", "druid", "shaman") and name in (
            "arcane", "fire", "frost", "affliction", "demonology", "destruction",
            "beast_mastery", "marksmanship", "shadow", "balance", "elemental",
        ) else "melee-dps"
    return f"{ICY_ROOT}/{name.replace('_', '-')}-{cls}-{role}-pve-gear-best-in-slot"


def _capped(opts):
    priced = [o for o in opts if o.get("score") is not None]
    priced.sort(key=lambda o: -o["score"])
    chosen = []
    seen = set()
    for opt in priced[:8]:
        chosen.append(opt)
        seen.add(opt["key"])
    best_set = {}
    for opt in priced:
        if opt.get("set") and opt["set"] not in best_set:
            best_set[opt["set"]] = opt
    for opt in best_set.values():
        if opt["key"] not in seen:
            chosen.append(opt)
    return chosen


def _combination(choices, bonuses, weights, reference):
    total = 0.0
    estimate = False
    unpriced = False
    counts = {}
    for opt in choices.values():
        if opt.get("score") is None:
            unpriced = True
        else:
            total += opt["score"]
            estimate = estimate or opt.get("estimate")
        if opt.get("set"):
            counts[opt["set"]] = counts.get(opt["set"], 0) + 1
    for name, count in counts.items():
        for bonus in bonuses.get(name) or []:
            if bonus["count"] <= count:
                val, est, ok = price_line(bonus["text"], weights, reference)
                if not ok:
                    unpriced = True
                else:
                    total += val
                    estimate = estimate or est
    return total, estimate, unpriced


def _plan_sets(slot_opts, bonuses, weights, reference):
    names = sorted({o["set"] for opts in slot_opts.values() for o in opts if o.get("set") in bonuses})
    if not names:
        return None
    order = [s for s in ARMOR_SLOTS if any(o.get("set") in bonuses for o in slot_opts.get(s) or [])]
    if not order:
        return None
    index = {name: i for i, name in enumerate(names)}
    start = tuple(0 for _ in names)
    dp = {start: (0.0, False, False, {})}
    for slot in order:
        nxt = {}
        for state, (score, est, unpriced, choices) in dp.items():
            for opt in _capped(slot_opts.get(slot) or []):
                ns = list(state)
                gained = 0.0
                g_est = est or opt.get("estimate")
                g_un = unpriced
                if opt.get("set") in index:
                    i = index[opt["set"]]
                    old = ns[i]
                    ns[i] = old + 1
                    for bonus in bonuses[opt["set"]]:
                        if old < bonus["count"] <= ns[i]:
                            val, est2, ok = price_line(bonus["text"], weights, reference)
                            if not ok:
                                g_un = True
                            else:
                                gained += val
                                g_est = g_est or est2
                nstate = tuple(ns)
                nscore = score + (opt["score"] or 0) + gained
                prev = nxt.get(nstate)
                better = prev is None or ((not g_un) and prev[2]) or (g_un == prev[2] and nscore > prev[0])
                if better:
                    picked = dict(choices)
                    picked[slot] = opt
                    nxt[nstate] = (nscore, g_est, g_un, picked)
        dp = nxt or dp
    if not dp:
        return None
    _state, (score, est, unpriced, choices) = max(dp.items(), key=lambda kv: ((not kv[1][2]), kv[1][0]))
    if unpriced:
        return None
    return {"score": score, "estimate": est, "choices": choices, "slots": order}


def _rebuild_note(entry, label):
    parts = [label]
    note = entry.get("note") or ""
    if is_pvp_item(entry["item"]):
        parts.append("PvP option")
    if entry.get("wowheadBis") or "Wowhead BiS" in note:
        parts.append("Wowhead BiS")
    if "Endgame Tools" in note:
        parts.append("Endgame Tools")
    set_name = _set_name(entry["item"])
    if set_name:
        parts.append(f"Set: {set_name}")
    equiv = re.search(r"((?:Alliance|Horde) equivalent of .+)$", note)
    if equiv:
        parts.append(equiv.group(1).split(" · ")[0])
    if entry["item"].get("bind") == "boe" or "BoE" in note:
        parts.append("BoE")
    return " · ".join(dict.fromkeys(parts))


def _pve_first_groups(groups, pve_focus=True, paired_taken=None):
    """Reorder option groups so distinct PvE options precede duplicates and PvP/BG options."""
    if not pve_focus and not paired_taken:
        return groups
    taken = paired_taken or set()

    def is_taken(pair):
        return any((r.get("key") in taken or r.get("wid") in taken) for r in pair if r)

    pve_fresh = [g for g in groups if not (pve_focus and is_pvp_item(g[0]["item"])) and not is_taken(g)]
    pve_dup = [g for g in groups if not (pve_focus and is_pvp_item(g[0]["item"])) and is_taken(g)]
    pvp = [g for g in groups if (pve_focus and is_pvp_item(g[0]["item"]))]
    if pve_fresh:
        return pve_fresh + pve_dup + pvp
    if pve_dup:
        return pve_dup + pvp
    return groups


def _paired_keys_from_top(ordered, twin_of):
    """Return keys/wowIds of the #1 item (and its faction twin) to avoid duplicating in ring2/trinket2."""
    if not ordered:
        return set()
    first = ordered[0]
    taken = {first["key"]}
    if first.get("wid"):
        taken.add(first["wid"])
        tw = twin_of.get(first["wid"])
        if tw:
            taken.add(tw)
    if len(ordered) > 1 and first.get("wid") and twin_of.get(first["wid"]) == ordered[1].get("wid"):
        taken.add(ordered[1]["key"])
    return taken


_PAIR_SECOND = {"ring1": "ring2", "trinket1": "trinket2"}


def _group_with_twins(entries, twin_of):
    by_wid = {}
    for entry in entries:
        if entry.get("wid"):
            by_wid[entry["wid"]] = entry
    used = set()
    groups = []
    for entry in entries:
        if id(entry) in used:
            continue
        used.add(id(entry))
        twin = None
        other = twin_of.get(entry.get("wid"))
        if other and other in by_wid and id(by_wid[other]) not in used:
            twin = by_wid[other]
            used.add(id(twin))
        groups.append((entry, twin))
    return groups


def rank_spec(planner_slots, items, weight_row, bonuses, twin_of, infer_tier, pve_focus=True):
    """Reorder one spec's slots by score, counting partial set bonuses.

    When `pve_focus` is True, PvE items are always ranked ahead of PvP/BG items
    (and PvP sets are excluded from set-bonus optimization). PvP/BG items remain
    listed below PvE BiS as tagged optional alternatives.
    Returns (slots, slim_slots, unpriceable, ranked).
    """
    unpriceable = []
    ranked = []
    if not weight_row:
        new_slots = {}
        slim = {}
        paired_taken = {}
        for slot, sdef in planner_slots.items():
            rows = []
            for idx, opt in enumerate(sdef.get("options") or []):
                item = items.get(opt["itemId"]) or {}
                rows.append({"key": opt["itemId"], "opt": opt, "item": item, "wid": item.get("wowId"), "index": idx, "note": opt.get("note") or "", "wowheadBis": opt.get("wowheadBis")})
            groups = _pve_first_groups(_group_with_twins(rows, twin_of), pve_focus, paired_taken.get(slot))
            ordered = [r for pair in groups for r in pair if r]
            if slot in _PAIR_SECOND:
                paired_taken[_PAIR_SECOND[slot]] = _paired_keys_from_top(ordered, twin_of)
            out_opts = []
            slim_rows = []
            for pos, r in enumerate(ordered):
                opt = copy.deepcopy(r["opt"])
                note = opt.get("note") or ""
                if is_pvp_item(r["item"]):
                    if opt.get("tier") == "bis":
                        opt["tier"] = "sidegrade"
                    if "PvP option" not in note:
                        note = (note.rstrip(" ·") + " · PvP option").strip(" ·")
                elif pos == 0:
                    opt["tier"] = "bis"
                if "source ranking" not in note:
                    note = (note.rstrip(" ·") + " · source ranking (no stat weights)").strip(" ·")
                opt["note"] = note
                out_opts.append(opt)
                slim_rows.append([r["wid"] if r.get("wid") else f"n:{r['key']}", 0 if pos == 0 else -5])
            new_slots[slot] = {**sdef, "options": out_opts}
            slim[slot] = slim_rows
        return new_slots, slim, unpriceable, ranked

    weights = weight_row["weights"]
    reference = weight_row["reference"]
    prepared = {}
    for slot, sdef in planner_slots.items():
        prepared[slot] = []
        for index, opt in enumerate(sdef.get("options") or []):
            item = items.get(opt["itemId"]) or {}
            score, estimate, why = score_stats(item.get("stats") or "", weights, reference)
            row = {
                "key": opt["itemId"],
                "opt": opt,
                "item": item,
                "wid": item.get("wowId"),
                "score": score,
                "estimate": estimate,
                "why": why,
                "set": _set_name(item),
                "index": index,
                "wowheadBis": opt.get("wowheadBis"),
                "note": opt.get("note") or "",
                "pvp": is_pvp_item(item),
            }
            prepared[slot].append(row)
            if score is None and why:
                unpriceable.append({"slot": slot, "item": item.get("name"), "effect": why[0]})

    # PvE focus: optimize set bonuses across PvE items only so PvP sets do not hijack PvE slots.
    plan_pool = (
        {slot: ([r for r in rows if not r["pvp"]] or rows) for slot, rows in prepared.items()}
        if pve_focus else prepared
    )
    plan = _plan_sets(plan_pool, bonuses, weights, reference)
    plan_score = plan["score"] if plan else None

    new_slots = {}
    slim = {}
    paired_taken = {}
    # Ensure ring1/trinket1 are ranked before ring2/trinket2 so paired slots pick distinct #1 items
    slot_keys = sorted(
        prepared.keys(),
        key=lambda s: (0 if s in ("ring1", "trinket1") else 2 if s in ("ring2", "trinket2") else 1, list(prepared.keys()).index(s)),
    )
    for slot in slot_keys:
        rows = prepared[slot]
        if not rows:
            continue
        deduped = []
        seen_keys = set()
        for row in rows:
            key = row.get("wid") or row["key"]
            if key in seen_keys:
                continue
            seen_keys.add(key)
            deduped.append(row)
        rows = deduped
        has_pve = any(not r["pvp"] for r in rows)
        taken = paired_taken.get(slot) or set()
        has_distinct_pve = any((not r["pvp"]) and r["key"] not in taken and r.get("wid") not in taken for r in rows)

        def is_dup(row, taken=taken):
            return bool(taken and (row["key"] in taken or row.get("wid") in taken))

        def sort_key(row, slot=slot, has_pve=has_pve, has_distinct_pve=has_distinct_pve):
            pvp_rank = 1 if (pve_focus and has_pve and row["pvp"]) else 0
            dup_rank = 1 if (has_distinct_pve and not row["pvp"] and is_dup(row)) else 0
            if row["score"] is None:
                return (pvp_rank, dup_rank, 1, row["index"], 0)
            if plan and slot in plan["slots"] and plan_score and not row["pvp"]:
                choices = dict(plan["choices"])
                choices[slot] = row
                total, _est, unpriced = _combination(choices, bonuses, weights, reference)
                if unpriced:
                    return (pvp_rank, dup_rank, 1, row["index"], 0)
                return (pvp_rank, dup_rank, 0, -total, row["index"])
            return (pvp_rank, dup_rank, 0, -(row["score"] or 0), row["index"])

        groups = _group_with_twins(rows, twin_of)
        groups.sort(key=lambda pair: sort_key(pair[0]))
        ordered = []
        priced_totals = []
        for primary, twin in groups:
            ordered.append(primary)
            if twin:
                ordered.append(twin)
        for row in ordered:
            if row["score"] is None:
                priced_totals.append(None)
                continue
            if plan and slot in plan["slots"] and not row["pvp"]:
                choices = dict(plan["choices"])
                choices[slot] = row
                total, est, unpriced = _combination(choices, bonuses, weights, reference)
                priced_totals.append(None if unpriced else (total, est or row["estimate"]))
            else:
                priced_totals.append((row["score"], row["estimate"]))

        # Baseline 100% is the top distinct PvE item (when any priced PvE item exists).
        best = next(
            (p[0] for r, p in zip(ordered, priced_totals) if p and (not pve_focus or not has_pve or not r["pvp"]) and (not has_distinct_pve or not is_dup(r))),
            None,
        )
        if best is None:
            best = next(
                (p[0] for r, p in zip(ordered, priced_totals) if p and (not pve_focus or not has_pve or not r["pvp"])),
                None,
            )
        if best is None:
            best = next((p[0] for p in priced_totals if p), None)
        if best is None or best <= 0:
            # Source-ranked / unpriced slot (e.g. melee weapons): still keep distinct PvE first!
            src_groups = _pve_first_groups(_group_with_twins(rows, twin_of), pve_focus, taken)
            src_ordered = [r for pair in src_groups for r in pair if r]
            if slot in _PAIR_SECOND:
                paired_taken[_PAIR_SECOND[slot]] = _paired_keys_from_top(src_ordered, twin_of)
            out_opts = []
            slim_rows = []
            for pos, r in enumerate(src_ordered):
                opt = copy.deepcopy(r["opt"])
                note = opt.get("note") or ""
                if r["pvp"]:
                    if opt.get("tier") == "bis":
                        opt["tier"] = "sidegrade"
                    if "PvP option" not in note:
                        note = (note.rstrip(" ·") + " · PvP option").strip(" ·")
                elif pos == 0:
                    opt["tier"] = "bis"
                    note = re.sub(r"^[+-]?\d+(?:\.\d+)?%\s+vs\s+BiS", "PvE BiS", note)
                if "??% of BiS" not in note:
                    note = (note.rstrip(" ·") + " · ??% of BiS · source ranking (effect not priced)").strip(" ·")
                opt["note"] = note
                out_opts.append(opt)
                slim_rows.append([r["wid"] if r.get("wid") else f"n:{r['key']}", "??"])
            new_slots[slot] = {
                "options": out_opts,
                "enchantId": planner_slots[slot].get("enchantId"),
                "altEnchantIds": planner_slots[slot].get("altEnchantIds") or [],
            }
            slim[slot] = slim_rows
            continue
        if slot in _PAIR_SECOND:
            paired_taken[_PAIR_SECOND[slot]] = _paired_keys_from_top(ordered, twin_of)
        source_ids = [r["key"] for r in rows]
        options = []
        slim_rows = []
        changed = False
        previous_row = None
        for pos, (row, priced) in enumerate(zip(ordered, priced_totals)):
            if priced is None:
                label = "??% of BiS"
                delta = "??"
            else:
                pct = 100.0 * priced[0] / best
                label = pct_text(pct, priced[1], False)
                delta = delta_from_pct(pct, False)
            if row["pvp"] and pve_focus and has_pve:
                tier = "sidegrade" if (not isinstance(delta, (int, float)) or delta >= -3.5) else infer_tier(max(pos, 1), float(delta))
            elif pos > 0 and is_dup(row):
                tier = "sidegrade"
            else:
                tier = infer_tier(pos, float(delta) if isinstance(delta, (int, float)) else -5)
            if previous_row and twin_of.get(previous_row.get("wid")) == row.get("wid") and options:
                label = options[-1]["note"].split(" · ")[0]
                delta = slim_rows[-1][1]
                tier = options[-1]["tier"]
            note = _rebuild_note(row, label)
            opt = {"itemId": row["key"], "tier": tier, "note": note}
            if row.get("wowheadBis"):
                opt["wowheadBis"] = True
            options.append(opt)
            key = row["wid"] if row.get("wid") else f"n:{row['key']}"
            slim_rows.append([key, delta])
            previous_row = row
            if pos >= len(source_ids) or row["key"] != source_ids[pos]:
                changed = True
        if [o["itemId"] for o in options] != source_ids:
            changed = True
            ranked.append(slot)
        new_slots[slot] = {
            "options": options,
            "enchantId": planner_slots[slot].get("enchantId"),
            "altEnchantIds": planner_slots[slot].get("altEnchantIds") or [],
        }
        slim[slot] = slim_rows
        if not changed:
            pass
    # Restore original slot key order
    ordered_new = {s: new_slots[s] for s in planner_slots if s in new_slots}
    ordered_slim = {s: slim[s] for s in planner_slots if s in slim}
    return ordered_new, ordered_slim, unpriceable, ranked


def _item_by_wowid(items):
    found = {}
    for item in items.values():
        if item.get("wowId"):
            found[int(item["wowId"])] = item
    return found


# Endgame prints the stats that matter for that spec, so the same item id can
# arrive as "+27 Spell Power, +10 Hit, +7 Stamina" on a caster page and as
# "+10 Hit, +7 Stamina" on a physical page. Those are one item, not two.
_STAT_LABELS = {
    "spell damage": "spell power",
    "spellpower": "spell power",
    "healing power": "healing",
    "spell healing": "healing",
    "stamina": "stamina", "sta": "stamina",
    "intellect": "intellect", "int": "intellect",
    "spirit": "spirit", "spi": "spirit",
    "agility": "agility", "agi": "agility",
    "strength": "strength", "str": "strength",
    "attack power": "attack power", "ap": "attack power",
    "ranged attack power": "ranged attack power",
    "feral attack power": "feral attack power",
    "mana per 5 sec": "mp5",
    "mana per 5": "mp5",
    "mp5": "mp5",
    "hit": "hit",
    "spell hit": "spell hit",
    "crit": "crit",
    "spell crit": "spell crit",
    "haste": "haste",
}


def _stat_clauses(text):
    parts = re.split(r"\s*,\s*|\s+·\s+", text or "")
    out = []
    for part in parts:
        part = re.sub(r"\s+", " ", part).strip(" .")
        if part:
            out.append(part)
    return out


def _stat_identity(clause):
    """Return (key, number) for a stat clause. The key ignores wording aliases."""
    match = re.match(r"^\+?(\d+(?:\.\d+)?)(%)?\s+(.+)$", clause)
    if not match:
        return clause.lower(), None
    number = match.group(1) + (match.group(2) or "")
    label = match.group(3).strip().lower().rstrip(".")
    label = re.sub(r"\s+", " ", label)
    label = _STAT_LABELS.get(label, label)
    return f"{label}|{'%' in number}", number


def _stat_map(text):
    found = {}
    for clause in _stat_clauses(text):
        key, number = _stat_identity(clause)
        found.setdefault(key, number)
    return found


def stat_line_choice(current, incoming):
    """Decide whether a newly read stat line may replace the one we have.

    Returns ('keep'|'take', conflict or None). 'take' means `incoming` is a
    fuller version of the same line. A shorter line never replaces a longer
    one. Extra clauses that are not a superset (a second copy of hit, a
    resistance the other page omitted) are not appended.
    """
    current = (current or "").strip()
    incoming = (incoming or "").strip()
    if not incoming or incoming == current:
        return "keep", None
    if not current:
        return "take", None
    cur = _stat_map(current)
    inc = _stat_map(incoming)
    for key, number in cur.items():
        other = inc.get(key)
        if number is not None and other is not None and number != other:
            return "keep", f"{key.split('|')[0]} {number} vs {other}"
    if set(inc) <= set(cur):
        return "keep", None
    if set(cur) <= set(inc):
        return "take", None
    return "keep", None


def _ensure_listed_item(items, unique, row, source_name, source_url, read_on, stale_ids, previous_by_wid=None, partial_ids=None):
    """Return (item, conflict) for a Forever source row. Classic ids in the stale set stay nameless.

    Stats already published for this item are the starting point, so a later
    spec's shorter Endgame line cannot drop a stat the catalog already has.
    """
    wid = row.get("wowId")
    name = (row.get("name") or "").strip()
    by_id = _item_by_wowid(items)
    if wid and wid not in stale_ids and wid in by_id:
        item = by_id[wid]
    elif wid and wid not in stale_ids and (previous_by_wid or {}).get(wid):
        item = copy.deepcopy(previous_by_wid[wid])
        item.pop("_set", None)
        items[item["id"]] = item
        unique[item["id"]] = wid
    elif wid and wid not in stale_ids:
        slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or f"item_{wid}"
        item_id = slug if slug not in items else f"{slug}_{wid}"
        item = {
            "id": item_id,
            "wowId": wid,
            "name": name or f"Item #{wid}",
            "quality": "rare",
            "slot": "",
            "armorType": "Item",
            "ilvl": None,
            "bind": "",
            "stats": "",
            "sourceType": "world",
            "location": "Unknown Source",
            "droppedBy": source_name,
        }
        items[item_id] = item
        unique[item_id] = wid
    else:
        slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or "forever_item"
        existing = next((it for it in items.values() if it["name"].strip().lower() == name.lower()), None)
        if existing:
            item = existing
        else:
            item_id = slug if slug not in items else f"{slug}_forever"
            item = {
                "id": item_id,
                "wowId": None,
                "name": name or slug,
                "quality": "rare",
                "slot": "",
                "armorType": "Item",
                "ilvl": None,
                "bind": "",
                "stats": "",
                "sourceType": "world",
                "location": "Unknown Source",
                "droppedBy": "Forever item (no fixed id yet)",
                "note": "Forever item; no fixed item id. Stats are not taken from Classic.",
            }
            items[item_id] = item
    # A line learned earlier in this run can grow when a later spec prints the
    # rest of it. A line already published, or parsed from wowtbc.gg, stays.
    partial_ids = partial_ids if partial_ids is not None else set()
    incoming = (row.get("stats") or "").strip()
    choice, conflict = stat_line_choice(item.get("stats") or "", incoming)
    if choice == "take" and (not (item.get("stats") or "").strip() or item.get("id") in partial_ids):
        item["stats"] = incoming
        partial_ids.add(item.get("id"))
    _add_source(item, source_name, source_url, read_on)
    return item, conflict


def _stats_conflict(item, other_stats):
    if not other_stats or not item.get("stats"):
        return None
    ours = score_stats  # noqa: keep linters calm if unused
    del ours
    for label, rx in (("Intellect", r"(\d+)\s*(?:Intellect|\bInt\b)"), ("Spirit", r"(\d+)\s*(?:Spirit|\bSpi\b)"), ("Healing", r"(\d+)\s*Healing")):
        a = re.search(rx, item["stats"], re.I)
        b = re.search(rx, other_stats, re.I)
        if a and b and int(a.group(1)) != int(b.group(1)):
            return f"{label} {a.group(1)} vs {b.group(1)} on {item['name']}"
    return None


def fetch_deep(specs, cache, state, day):
    """Conditional fetches for the deep window. Returns per-spec parsed extras and a changed set."""
    changed = set()
    parsed = {spec: {"endgame": {}, "icy": None, "items": []} for spec in specs}
    sources = []
    if not specs:
        return parsed, changed, sources

    # Set index, once.
    index_result = _get(FOREVERDB_SETS, cache, timeout=40)
    if index_result.get("body"):
        pairs = re.findall(r'href="/set/(\d+)(?:-[^"]*)?"[^>]*>([^<]+)', index_result["body"])
        index = {}
        for sid, name in pairs:
            index.setdefault(html_lib.unescape(name).strip(), []).append(int(sid))
        for name in index:
            index[name] = sorted(set(index[name]))
        if index != (state.get("setIndex") or {}):
            changed.update(specs)
        state["setIndex"] = index
    elif not state.get("setIndex"):
        state["setIndex"] = {}
    sources.append({
        "name": "ForeverDB sets",
        "url": FOREVERDB_SETS,
        "readOn": _today_from(index_result.get("entry"), day if index_result.get("body") else None),
    })

    news = _get(FOREVERDB_NEWS, cache, timeout=40)
    article_urls = []
    if news.get("body"):
        for href in re.findall(r'href="(/article/[^"]+)"', news["body"]):
            if re.search(r"hotfix|class-tuning|set-bonus", href):
                url = "https://foreverdb.net" + href
                if url not in article_urls:
                    article_urls.append(url)
    article_urls = article_urls[:3]
    hotfix_ids = []
    for url in article_urls:
        article = _get(url, cache, timeout=30)
        hotfix_ids.extend(parse_hotfix_item_ids(article.get("body") or ""))
        sources.append({"name": "ForeverDB article", "url": url, "readOn": _today_from(article.get("entry"), day if article.get("body") else None)})
    sources.append({"name": "ForeverDB news", "url": FOREVERDB_NEWS, "readOn": _today_from(news.get("entry"), day if news.get("body") else None)})
    hotfix_ids = sorted(set(hotfix_ids))
    prev_ids = (state.get("parsed") or {}).get("hotfixIds") or []
    if hotfix_ids != prev_ids:
        state.setdefault("parsed", {})["hotfixIds"] = hotfix_ids
        changed.update(specs)

    for spec in specs:
        slug = ENDGAME_SLUG.get(spec)
        if slug:
            url = f"{ENDGAME_ROOT}/{slug}"
            result = _get(url, cache, timeout=40)
            rows = parse_endgame(result["body"]) if result.get("body") else None
            saved_rows = state.setdefault("parsed", {}).setdefault("endgame", {}).get(spec)
            if rows is not None:
                parsed[spec]["endgame"] = rows
                # A newly captured drop string is not a gear change. Re-merging
                # the spec for that would reshuffle lists that did not change.
                if endgame_gear_signature(rows) != endgame_gear_signature(saved_rows):
                    changed.add(spec)
                if rows != saved_rows:
                    state["parsed"]["endgame"][spec] = rows
            sources.append({"name": "Endgame Tools", "url": url, "readOn": _today_from(result.get("entry"), day if result.get("body") else None)})
        icy = icy_url(spec)
        result = _get(icy, cache, timeout=20)
        readable = result.get("status") == 200 and result.get("body") and "Just a moment" not in result["body"][:800]
        parsed[spec]["icy"] = {"url": icy, "readable": bool(readable), "status": result.get("status")}
        # Reachability is not a list change. Icy Veins is readable from some
        # networks and blocked from others, and the page is not parsed into
        # items, so a new body hash must not re-merge the spec.
        sources.append({
            "name": "Icy Veins Forever",
            "url": icy,
            "readOn": _today_from(result.get("entry"), day if readable else None),
            "readable": bool(readable),
        })
        parsed[spec]["hotfixIds"] = hotfix_ids
    return parsed, changed, sources


def sets_for_items(items, names, cache, state, day):
    """Forever set bonuses for the named sets, preferring the page whose pieces overlap these items.

    Returns (bonuses_by_name, changed). changed is True when a set page body changed.
    """
    index = state.get("setIndex") or {}
    saved = state.setdefault("sets", {})
    wanted = {}
    changed = False
    item_ids = {int(it["wowId"]) for it in items.values() if it.get("wowId")}
    for name in names:
        ids = index.get(name) or []
        best = None
        best_overlap = -1
        for sid in ids:
            key = str(sid)
            url = f"https://foreverdb.net/set/{sid}"
            result = _get(url, cache, timeout=30)
            if result.get("body"):
                pieces, bonuses = parse_set_html(result["body"])
                prev = saved.get(key) or {}
                if prev.get("pieces") != pieces or prev.get("bonuses") != bonuses:
                    changed = True
                saved[key] = {
                    "id": sid,
                    "name": name,
                    "url": url,
                    "readOn": _today_from(result.get("entry"), day),
                    "pieces": pieces,
                    "bonuses": bonuses,
                }
            row = saved.get(key)
            if not row or not row.get("bonuses"):
                continue
            overlap = len(item_ids.intersection(row.get("pieces") or []))
            if overlap > best_overlap:
                best_overlap = overlap
                best = row
        if best:
            wanted[name] = best["bonuses"]
        else:
            # Warcraft Wiki only when ForeverDB has no Forever bonus list, and never a Classic-only page.
            url = f"{WIKI_API}?action=parse&page={quote(name.replace(' ', '_'))}&prop=wikitext&format=json"
            result = _get(url, cache, timeout=25)
            wikitext = ""
            if result.get("body"):
                try:
                    wikitext = json.loads(result["body"]).get("parse", {}).get("wikitext", {}).get("*", "")
                except Exception:
                    wikitext = ""
            if wikitext and "Classic only" not in wikitext and re.search(r"forever", wikitext, re.I):
                bonuses = []
                for count, text in re.findall(r"\((\d+)\)\s*Set:\s*([^<\n]+)", wikitext):
                    bonuses.append({"count": int(count), "text": text.strip()})
                if bonuses:
                    wanted[name] = bonuses
                    changed = changed or bool(result.get("changed"))
    return wanted, changed


def apply_deep_and_rank(planner, bis, work, deep_parsed, weights, bonuses_by_spec, stale_ids, twin_of, infer_tier, day, source_rows, previous_items=None):
    """Gap-fill deep sources, then rank work specs. Returns summary pieces."""
    items = planner["items"]
    conflicts = []
    unpriceable = []
    reranked = []
    partial_ids = set()
    for spec in work:
        extra = (deep_parsed or {}).get(spec) or {}
        endgame_url = f"{ENDGAME_ROOT}/{ENDGAME_SLUG[spec]}" if spec in ENDGAME_SLUG else ""
        read_on = day
        for row in source_rows:
            if row.get("url") == endgame_url and row.get("readOn"):
                read_on = row["readOn"]
        slot_alias = {"rings": ("ring1", "ring2"), "trinkets": ("trinket1", "trinket2")}
        for slot, rows in (extra.get("endgame") or {}).items():
            targets = slot_alias.get(slot, (slot,))
            for row in rows:
                if not row.get("name") and not row.get("wowId"):
                    continue
                if row.get("wowId") in stale_ids:
                    row = dict(row)
                    row["wowId"] = None
                item, _stat_conflict = _ensure_listed_item(
                    items, {}, row, "Endgame Tools", endgame_url or ENDGAME_ROOT, read_on, stale_ids,
                    previous_items, partial_ids,
                )
                # A shorter or parallel Endgame line does not change published stats.
                # Record only the same numeric disagreements as before (intellect, spirit, healing).
                conflict = _stats_conflict(item, row.get("stats") or "")
                if conflict:
                    conflicts.append({"spec": spec, "slot": slot, "reason": conflict})
                if row.get("place") != 0:
                    continue
                # A missing wowId is not "already in the slot". Several options
                # can lack one, and treating None as present either blocks every
                # nameless item or, once the id is stripped, lets Boots of
                # Heroism land on a shaman list.
                for target in targets:
                    sdef = planner["bisLists"].get(spec, {}).get(target)
                    if not sdef:
                        continue
                    have = set()
                    names = set()
                    for opt in sdef["options"]:
                        it = items.get(opt["itemId"]) or {}
                        if it.get("wowId"):
                            have.add(it.get("wowId"))
                        names.add((it.get("name") or "").lower())
                    if (item.get("wowId") and item.get("wowId") in have) or item["name"].lower() in names:
                        break
                    # No id and no slot: do not invent a catalog row. Wowhead
                    # re-adds a nameless Forever item only when this spec
                    # already lists that name.
                    if item.get("wowId") is None and not (item.get("slot") or "").strip():
                        continue
                    if slot_conflict(item, target):
                        continue
                    sdef["options"].insert(min(1, len(sdef["options"])), {
                        "itemId": item["id"],
                        "tier": "bis",
                        "note": "Endgame Tools BiS",
                    })
                    break
        # Empty-stat Forever items on this spec: ForeverDB item page, never Classic.
        filled = 0
        seen = set()
        for slot, sdef in (planner["bisLists"].get(spec) or {}).items():
            for opt in sdef.get("options") or []:
                item = items.get(opt["itemId"])
                if not item or not item.get("wowId") or (item.get("stats") or "").strip():
                    continue
                if item["wowId"] in seen:
                    continue
                seen.add(item["wowId"])
                if filled >= 8 and item["wowId"] not in (extra.get("hotfixIds") or []):
                    continue
                url = f"https://foreverdb.net/item/{item['wowId']}"
                # The caller passes cache via FETCH's closure; item pages use the shared cache
                # through a side channel set on the module.
                result = _get(url, ITEM_CACHE, timeout=25)
                stats = parse_foreverdb_item_stats(result.get("body") or "")
                if stats and not (item.get("stats") or "").strip():
                    item["stats"] = stats
                    _add_source(item, "ForeverDB", url, _today_from(result.get("entry"), day))
                    filled += 1
                elif stats:
                    conflict = _stats_conflict(item, stats)
                    if conflict:
                        conflicts.append({"spec": spec, "slot": slot, "reason": conflict})

        bonuses = bonuses_by_spec.get(spec) or {}
        new_slots, slim, ups, _ = rank_spec(
            planner["bisLists"][spec], items, weights.get(spec), bonuses, twin_of, infer_tier,
        )
        if slim is None:
            # Source ranking kept. Still mirror the note onto nothing else.
            pass
        else:
            for slot, sdef in new_slots.items():
                planner["bisLists"][spec][slot] = sdef
                if slot in (slim or {}):
                    bis["specs"][spec]["slots"][slot] = slim[slot]
        for row in ups:
            row["spec"] = spec
            unpriceable.append(row)
    return conflicts, unpriceable, reranked


ITEM_CACHE = None


def set_item_cache(cache):
    global ITEM_CACHE
    ITEM_CACHE = cache


# item.slot / list slot -> one family. ring1 and trinket2 stay distinct list
# slots but share a family with the item record's slot.
_SLOT_FAMILY = {
    "head": "head", "neck": "neck", "shoulders": "shoulders", "back": "back",
    "chest": "chest", "wrists": "wrists", "wrist": "wrists", "hands": "hands",
    "waist": "waist", "legs": "legs", "feet": "feet",
    "ring1": "ring", "ring2": "ring", "rings": "ring", "finger": "ring",
    "trinket1": "trinket", "trinket2": "trinket", "trinkets": "trinket",
    "mainHand": "weapon", "offHand": "weapon", "ranged": "weapon", "thrown": "weapon",
    "weapon": "weapon", "weapons": "weapon", "weapons_1h": "weapon", "weapons_2h": "weapon",
}
# Unambiguous name words, used only when the item record has no slot. "Band",
# "seal", and "shawl" are not here: those words are wrists, trinkets, and
# shoulders in this catalog.
_NAME_SLOT = (
    ("wrists", re.compile(r"\b(bracers?|wristguards?|wristwraps?|bindings|armguards?|vambraces?)\b", re.I)),
    ("back", re.compile(r"\b(cloaks?|capes?|drapes?)\b", re.I)),
    ("feet", re.compile(r"\b(boots|treads|sabatons|footguards|footwraps)\b", re.I)),
    ("neck", re.compile(r"\b(necklaces?|pendants?|amulets?|chokers?)\b", re.I)),
)


def implied_slot(name):
    for slot, pattern in _NAME_SLOT:
        if pattern.search(name or ""):
            return slot
    return ""


# Filled in only when Wowhead's inventory slot is empty. These words are
# unambiguous on Forever item names (Helm, Pauldrons, Chestguard, Gloves,
# Leggings). "Band" stays out: it is also a bracer.
_FILL_SLOT = _NAME_SLOT + (
    ("head", re.compile(r"\b(helms?|helmets?|cowls?|hoods?|crowns?|circlets?|headpieces?|headdresses?)\b", re.I)),
    ("shoulders", re.compile(r"\b(pauldrons?|spaulders?|epaulets?|shoulders?)\b", re.I)),
    ("chest", re.compile(r"\b(chestguards?|breastplates?|chestpieces?|tunics?)\b", re.I)),
    ("hands", re.compile(r"\b(gloves|gauntlets|handguards|handwraps|grips)\b", re.I)),
    ("legs", re.compile(r"\b(leggings|legguards|legplates)\b", re.I)),
    ("waist", re.compile(r"\b(belts?|girdles?|waistguards?)\b", re.I)),
)


def slot_from_item_name(name):
    for slot, pattern in _FILL_SLOT:
        if pattern.search(name or ""):
            return slot
    return ""


def slot_conflict(item, list_slot):
    """Why this item cannot sit in `list_slot`, or '' when it can.

    A recorded slot wins. An empty slot falls back to an unambiguous word in
    the name, so Earthweave Cloak cannot be written into wrists and Boots of
    Heroism cannot be written onto a neck.
    """
    target = _SLOT_FAMILY.get(list_slot or "")
    recorded_raw = (item.get("slot") or "").strip()
    if recorded_raw:
        recorded = _SLOT_FAMILY.get(recorded_raw)
        # An unrecognized slot (nothing in this catalog uses one) is not a guess.
        if target and recorded and recorded != target:
            return f"{item.get('name') or item.get('id')} is {recorded_raw}, not {list_slot}"
        return ""
    named = implied_slot(item.get("name") or "")
    if named and named != target:
        return f"{item.get('name')} does not belong in {list_slot}"
    return ""


def validate_catalogs(planner, bis, previous=None):
    errors = []
    if set(planner["bisLists"]) != set(bis["specs"]):
        errors.append("spec keys differ")
    items = planner["items"]
    for spec, slots in planner["bisLists"].items():
        bis_slots = bis["specs"].get(spec, {}).get("slots") or {}
        if set(slots) != set(bis_slots):
            errors.append(f"slots differ on {spec}")
        cls = spec.split(":")[0]
        for slot, sdef in slots.items():
            prev_ids = [
                row.get("itemId")
                for row in (((previous.get("bisLists") or {}).get(spec) or {}).get(slot) or {}).get("options") or []
            ] if previous is not None else None
            for opt in sdef.get("options") or []:
                item = items.get(opt["itemId"])
                if item is None:
                    errors.append(f"missing item {opt['itemId']} on {spec}:{slot}")
                    continue
                conflict = slot_conflict(item, slot)
                if conflict:
                    errors.append(f"{spec}:{slot}: {conflict}")
                # A new row with no wowId and no slot is not a list entry.
                # Boots of Heroism stays on the warrior feet that already
                # publish it; it cannot appear on a shaman slot.
                if prev_ids is not None and item.get("wowId") is None and not (item.get("slot") or "").strip():
                    if opt["itemId"] not in prev_ids:
                        errors.append(f"{spec}:{slot}: rejected {item.get('name') or item['id']} (no item id, no slot)")
        for faction in ("horde", "alliance"):
            if (cls == "paladin" and faction == "horde") or (cls == "shaman" and faction == "alliance"):
                continue
            for slot, sdef in slots.items():
                visible = []
                for opt in sdef.get("options") or []:
                    item = items.get(opt["itemId"])
                    if item is None:
                        continue
                    if item.get("faction") in (None, faction):
                        visible.append(opt)
                if not visible:
                    errors.append(f"empty slot after {faction} filtering: {spec}:{slot}")
                elif is_pvp_item(items.get(visible[0]["itemId"])) and any(not is_pvp_item(items.get(o["itemId"])) for o in visible):
                    errors.append(f"pvp item ranked #1 for {faction} despite PvE options: {spec}:{slot}")
        for slot, rows in bis_slots.items():
            for row in rows:
                if str(row[0]) not in bis["items"] and not str(row[0]).isdigit():
                    errors.append(f"slim item missing {row[0]}")
                if str(row[0]).isdigit() and str(row[0]) not in bis["items"]:
                    errors.append(f"slim item missing {row[0]}")
    return {
        "ok": not errors,
        "errors": errors[:12],
        "specs": len(planner["bisLists"]),
        "items": len(items),
    }


def self_check():
    weights = {"heal": 1, "spi": 2.94, "int": 2.29, "mp5": 1.09, "spellCrit": 12.8}
    score, est, why = score_stats("+18 Intellect, +14 Spirit, +33 Healing Power", weights, "heal")
    assert why == [], why
    assert not est
    assert abs(score - (18 * 2.29 + 14 * 2.94 + 33)) < 0.01
    val, est, ok = price_line("(3) Restores 8 mana per 5 sec.", weights, "heal")
    assert ok and abs(val - 8 * 1.09) < 0.01
    val, est, ok = price_line("(2) +8 All Resistances.", weights, "heal")
    assert ok and val == 0
    _val, _est, ok = price_line("Equip: You have a chance to dance.", weights, "heal")
    assert not ok
    blocked = score_stats("Use: Something undescribed happens.", weights, "heal")
    assert blocked[0] is None
    weapon = score_stats("12 - 20 (2.00 Spd, 8 DPS), +10 Strength", {"ap": 1, "str": 2}, "ap")
    assert weapon[0] is None and weapon[2] == ["weapon damage"]
    assert _classic_url("https://www.wowhead.com/item=123")
    assert not _classic_url("https://www.wowhead.com/forever/item=123&xml")
    assert pct_text(None, False, True) == "??% of BiS"
    assert pct_text(92.5, True, False) == "≈92.5% of BiS"
    assert slot_conflict({"name": "Earthweave Cloak", "slot": ""}, "wrists")
    assert not slot_conflict({"name": "Earthweave Cloak", "slot": ""}, "back")
    assert slot_conflict({"name": "Boots of Heroism", "slot": "", "wowId": None}, "neck")
    assert not slot_conflict({"name": "Boots of Heroism", "slot": ""}, "feet")
    assert slot_conflict({"name": "Rockfury Bracers", "slot": "back"}, "wrists")
    assert not slot_conflict({"name": "Burial Shawl", "slot": "shoulders"}, "shoulders")
    assert not slot_conflict({"name": "Feralheart Bands", "slot": "wrists"}, "wrists")
    assert normalize_stats_text("+-15 Agi, +5 Int") == "-15 Agi, +5 Int"
    assert normalize_stats_text("27 - 50 Damage (1.40 Spd, (27.50 damage per second) DPS), +8 Stamina, Equip: Increases damage and healing done by magical spells and effects by up to 72.") == "27 - 50 Damage (1.4 Spd, 27.5 DPS), +8 Sta, +72 Spell Power"
    assert normalize_stats_text("+27 Spell Power , +10 Hit , +7 Stamina") == "+27 Spell Power, +10 Hit Rating, +7 Sta"
    assert normalize_stats_text("+18 Sta, +88 Spell Damage, +88 Spell Healing, +2.0% Crit") == "+18 Sta, +88 Spell Power, +2% Crit"
    assert normalize_stats_text("Restores +15 health per 5 sec.") == "+15 HP5"
    assert normalize_stats_text("+20 Nature Resistance") == "+20 Nature Res"
    assert is_pvp_item({"sourceType": "pvp", "location": "Honor Vendor"})
    assert is_pvp_item({"sourceType": "reputation", "location": "Reputation (The League of Arathor - Exalted)"})
    assert not is_pvp_item({"sourceType": "dungeon", "location": "Stratholme"})
    amethrax = parse_labeled_source("Amethrax — The Barrow Deeps")
    assert amethrax == {"sourceType": "dungeon", "location": "Barrow Deeps", "droppedBy": "Amethrax"}, amethrax
    gharalis = parse_labeled_source("Gharalis the Abyssal — Hyjal Summit")
    assert gharalis["location"] == "Hyjal Summit" and gharalis["droppedBy"] == "Gharalis the Abyssal"
    onyxia = parse_labeled_source("Onyxia — Onyxia's Lair")
    assert onyxia == {"sourceType": "dungeon", "location": "Onyxia's Lair", "droppedBy": "Onyxia"}, onyxia
    assert parse_labeled_source("Unknown Boss") is None
    assert parse_labeled_source("Unkown") is None
    assert parse_labeled_source("Raid drop Raid and boss not confirmed yet") is None
    assert parse_labeled_source("Leatherworking")["sourceType"] == "crafting"
    assert parse_labeled_source("T0.5 Questline")["location"] == "Quest / T0.5"
    bandalar = parse_labeled_source("Bandalar, Summit Guardian · Bandalar — Hyjal Summit")
    assert bandalar["droppedBy"] == "Bandalar, Summit Guardian" and bandalar["location"] == "Hyjal Summit", bandalar
    assert slot_from_item_name("Corrupted Helm of the Warden") == "head"
    assert slot_from_item_name("Corrupted Pauldrons of the Warden") == "shoulders"
    assert slot_from_item_name("Corrupted Chestguard of the Warden") == "chest"
    assert slot_from_item_name("Corrupted Gloves of the Warden") == "hands"
    assert slot_from_item_name("Corrupted Leggings of the Warden") == "legs"
    assert slot_from_item_name("Band of Fallen Ambition") == ""
    import importlib.util
    import pathlib
    guide_path = pathlib.Path(__file__).resolve().parent / "compare-wowhead-bis.py"
    spec = importlib.util.spec_from_file_location("compare_wowhead_bis_check", guide_path)
    guide = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guide)
    entities = {
        "npcs": {
            "259913": {"name_enus": "Umbrinoth"},
            "250077": {"name_enus": "Kathris"},
        },
        "zones": {
            "16871": {"name_enus": "The Barrow Deeps"},
            "16597": {"name_enus": "Hyjal Summit"},
        },
        "quests": {},
    }
    umbrinoth = guide.resolve_guide_source("[npc=259913] ([zone=16871])", entities)
    assert umbrinoth["sourceType"] == "dungeon" and umbrinoth["location"] == "Barrow Deeps" and umbrinoth["droppedBy"] == "Umbrinoth", umbrinoth
    kathris = guide.resolve_guide_source("[npc=250077] ([zone=16597])", entities)
    assert kathris["location"] == "Hyjal Summit" and kathris["droppedBy"] == "Kathris", kathris
    assert guide.resolve_guide_source("Unknown") is None
    assert guide.resolve_guide_source("[npc=259912]", {"npcs": {"259912": {"name_enus": "Sonya Darkhallow"}}, "zones": {}}) is None
    updater_path = pathlib.Path(__file__).resolve().parent / "update-bis-data.py"
    updater_spec = importlib.util.spec_from_file_location("update_bis_data_check", updater_path)
    updater = importlib.util.module_from_spec(updater_spec)
    updater_spec.loader.exec_module(updater)
    hyjal = updater._infer_source_from_xml(
        279028, "Corrupted Pauldrons of the Warden", "bop", None, [2],
        [{"n": "Kathris", "ti": 250077, "z": 16597}],
    )
    assert hyjal == ("dungeon", "Hyjal Summit", "Kathris"), hyjal
    missing = updater._infer_source_from_xml(279034, "Corrupted Gloves of the Warden", "", None, [], [])
    assert missing == ("world", "Unknown Source", "See Wowhead"), missing
    print("bis_daily self-check ok")


if __name__ == "__main__":
    self_check()
