#!/usr/bin/env python3
"""
Scrape World of Warcraft: Forever Pre-Raid BiS tables from Wowhead and compare
them against this tracker's wowtbc.gg BiS data (public/planner-data.json).

Zero third-party dependencies (Python 3 standard library only).

Usage:
  python3 scripts/compare-wowhead-bis.py                          # Scrape + compare all specs
  python3 scripts/compare-wowhead-bis.py --spec hunter:marksmanship
  python3 scripts/compare-wowhead-bis.py --out /tmp/wowhead-bis.json --report /tmp/bis-diff.md
  python3 scripts/compare-wowhead-bis.py --from-cache /tmp/wowhead-bis.json
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import re
import sys
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import bis_daily

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLANNER_DATA_PATH = ROOT / "public" / "planner-data.json"
INDEX_URL = "https://www.wowhead.com/forever/guides/classes"
USER_AGENT = "Mozilla/5.0 (compatible; WoWForeverBisCompare/1.0)"

# Bump when guide source cells are parsed differently. A saved extract older
# than this is re-read so [npc=] / [zone=] tags are not left stripped.
GUIDE_PARSER_VERSION = 3

# Wowhead profession skill ids used in guide source cells ([skill=165]).
_PROFESSION_SKILLS = {
    164: "Blacksmithing",
    165: "Leatherworking",
    171: "Alchemy",
    197: "Tailoring",
    202: "Engineering",
    333: "Enchanting",
}

# Map Wowhead guide path -> our tracker spec key(s)
# Survival Hunter has two per-slot tabs: "Melee Weaving" -> hunter:survival, "Full Melee" -> hunter:survival_melee
SPEC_URL_MAP = {
    "druid/balance/bis-gear": [("druid:balance", None)],
    "druid/feral/bis-gear-dps": [("druid:feral_dps", None)],
    "druid/feral/bis-gear-tank": [("druid:feral_tank", None)],
    "druid/restoration/bis-gear": [("druid:restoration", None)],
    "hunter/beast-mastery/bis-gear": [("hunter:beast_mastery", None)],
    "hunter/marksmanship/bis-gear": [("hunter:marksmanship", None)],
    "hunter/survival/bis-gear": [
        ("hunter:survival", "Melee Weaving"),
        ("hunter:survival_melee", "Full Melee"),
    ],
    "mage/arcane/bis-gear": [("mage:arcane", None)],
    "mage/fire/bis-gear": [("mage:fire", None)],
    "mage/frost/bis-gear": [("mage:frost", None)],
    "paladin/holy/bis-gear": [("paladin:holy", None)],
    "paladin/protection/bis-gear": [("paladin:protection", None)],
    "paladin/retribution/bis-gear": [("paladin:retribution", None)],
    "priest/discipline/bis-gear": [("priest:discipline", None)],
    "priest/holy/bis-gear": [("priest:holy", None)],
    "priest/shadow/bis-gear": [("priest:shadow", None)],
    "rogue/assassination/bis-gear": [("rogue:assassination", None)],
    "rogue/combat/bis-gear": [("rogue:combat", None)],
    "rogue/subtlety/bis-gear": [("rogue:subtlety", None)],
    "shaman/elemental/bis-gear": [("shaman:elemental", None)],
    "shaman/enhancement/bis-gear": [("shaman:enhancement", None)],
    "shaman/restoration/bis-gear": [("shaman:restoration", None)],
    "warlock/affliction/bis-gear": [("warlock:affliction", None)],
    "warlock/demonology/bis-gear": [("warlock:demonology", None)],
    "warlock/destruction/bis-gear": [("warlock:destruction", None)],
    "warrior/arms/bis-gear": [("warrior:arms", None)],
    "warrior/fury/bis-gear": [("warrior:fury", None)],
    "warrior/protection/bis-gear": [("warrior:protection", None)],
}

QUALITY_NUM_TO_NAME = {
    0: "poor",
    1: "common",
    2: "uncommon",
    3: "rare",
    4: "epic",
    5: "legendary",
}

SLOT_ORDER = [
    "head", "neck", "shoulders", "back", "chest", "wrists", "hands",
    "waist", "legs", "feet", "rings", "trinkets", "weapons_1h",
    "weapons_2h", "weapons", "offHand", "ranged",
]

SLOT_LABELS = {
    "head": "Head", "neck": "Neck", "shoulders": "Shoulders", "back": "Back",
    "chest": "Chest", "wrists": "Wrists", "hands": "Hands", "waist": "Waist",
    "legs": "Legs", "feet": "Feet", "rings": "Rings", "trinkets": "Trinkets",
    "weapons_1h": "1H Weapons", "weapons_2h": "2H Weapons", "weapons": "Weapons",
    "offHand": "Off Hand / Shield", "ranged": "Ranged / Relic",
}


_HTTP_LOCK = threading.Lock()
HTTP_REQUESTS = 0


def reset_http_count():
    global HTTP_REQUESTS
    with _HTTP_LOCK:
        HTTP_REQUESTS = 0


def http_count():
    with _HTTP_LOCK:
        return HTTP_REQUESTS


def fetch_conditional(url: str, cache=None, timeout=25, accept=None) -> dict:
    """GET with ETag / Last-Modified. `cache` maps URL -> validator entry.

    Returns {status, body, changed, entry, error}. body is None on 304.
    changed is False when the body hash matches the cached entry (or on 304).
    A missing cache still returns the body and changed=True.
    """
    global HTTP_REQUESTS
    entry = {}
    if cache is not None:
        with _HTTP_LOCK:
            entry = dict(cache.get(url) or {})
    headers = {"User-Agent": USER_AGENT, "Accept": accept or "*/*"}
    if entry.get("etag"):
        headers["If-None-Match"] = entry["etag"]
    if entry.get("lastModified"):
        headers["If-Modified-Since"] = entry["lastModified"]
    req = urllib.request.Request(url, headers=headers)
    with _HTTP_LOCK:
        HTTP_REQUESTS += 1
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            status = getattr(resp, "status", 200) or 200
            etag = resp.headers.get("ETag")
            last_mod = resp.headers.get("Last-Modified")
    except urllib.error.HTTPError as err:
        status = err.code
        if status == 304:
            kept = dict(entry)
            kept["status"] = 304
            if cache is not None:
                with _HTTP_LOCK:
                    cache[url] = kept
            return {"status": 304, "body": None, "changed": False, "entry": kept, "error": None}
        detail = ""
        try:
            detail = err.read(180).decode("utf-8", "replace")
        except Exception:
            detail = ""
        kept = dict(entry)
        kept["status"] = status
        if cache is not None and status:
            with _HTTP_LOCK:
                cache[url] = kept
        return {"status": status, "body": None, "changed": False, "entry": kept, "error": detail or str(err)}
    except Exception as err:
        return {"status": 0, "body": None, "changed": False, "entry": entry, "error": str(err)}

    # 202/204 and empty bodies are not a new version of the page. Keep the
    # previous validator so a rate-limit response cannot replace a real hash.
    if status != 200 or not raw:
        return {"status": status, "body": None, "changed": False, "entry": entry, "error": f"HTTP {status} with no body"}

    digest = hashlib.sha256(raw).hexdigest()
    changed = digest != entry.get("sha256")
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    new_entry = {
        "etag": etag or entry.get("etag"),
        "lastModified": last_mod or entry.get("lastModified"),
        "sha256": digest,
        "readOn": today if changed or not entry.get("readOn") else entry.get("readOn"),
        "status": status,
    }
    if cache is not None:
        with _HTTP_LOCK:
            cache[url] = new_entry
    body = raw.decode("utf-8", "replace")
    return {"status": status, "body": body, "changed": changed, "entry": new_entry, "error": None}


def fetch_text(url: str) -> str:
    result = fetch_conditional(url, cache=None, timeout=20)
    if result["status"] != 200 or result["body"] is None:
        raise RuntimeError(result["error"] or f"GET {url} failed ({result['status']})")
    return result["body"]


def strip_bbcode(s: str) -> str:
    s = re.sub(r"\[/?[^\]]+\]", " ", s or "")
    return re.sub(r"\s+", " ", s).strip()


def _gatherer_objects(html: str, type_id: int) -> dict:
    """WH.Gatherer.addData(type, ...) objects on a guide page, keyed by id string."""
    found = {}
    for match in re.finditer(rf"WH\.Gatherer\.addData\({type_id},\s*\d+,\s*", html or ""):
        start = match.end()
        if start >= len(html) or html[start] != "{":
            continue
        depth = 0
        end = None
        for index, ch in enumerate(html[start:], start):
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end = index + 1
                    break
        if end is None:
            continue
        try:
            blob = json.loads(html[start:end])
        except Exception:
            continue
        if isinstance(blob, dict):
            found.update(blob)
    return found


def guide_entities(html: str) -> dict:
    return {
        "npcs": _gatherer_objects(html, 1),
        "quests": _gatherer_objects(html, 5),
        "spells": _gatherer_objects(html, 6),
        "zones": _gatherer_objects(html, 7),
    }


def _entity_name(table: dict, key: str) -> str:
    info = table.get(str(key)) or table.get(key) or {}
    if not isinstance(info, dict):
        return ""
    return (info.get("name_enus") or info.get("name") or "").strip()


def resolve_guide_source(cell: str, entities=None) -> dict:
    """Read a Wowhead guide source cell, including [npc=] and [zone=] tags.

    strip_bbcode() deletes those tags and leaves "()" or nothing. Returns
    None when the cell does not name a drop, quest, or craft. A boss with no
    zone is not enough: the catalog needs a location too.
    """
    entities = entities or {}
    cell = cell or ""
    npc_ids = re.findall(r"\[npc=(\d+)", cell)
    zone_ids = re.findall(r"\[zone=(\d+)", cell)
    quest_ids = re.findall(r"\[quest=(\d+)", cell)
    skill_ids = re.findall(r"\[skill=(\d+)", cell)
    npcs = entities.get("npcs") or {}
    zones = entities.get("zones") or {}
    quests = entities.get("quests") or {}

    def zone_name(zone_id):
        named = _entity_name(zones, zone_id)
        return named

    def npc_name(npc_id):
        return _entity_name(npcs, npc_id)

    if npc_ids and zone_ids:
        place_raw = zone_name(zone_ids[0])
        if not place_raw:
            return None
        kind, place = bis_daily.canon_place(place_raw)
        if not kind:
            kind = "world"
        names = [npc_name(npc_id) for npc_id in npc_ids]
        names = [name for name in names if name]
        dropped = ", ".join(dict.fromkeys(names)) or place
        if "[money" in cell:
            return {"sourceType": "vendor", "location": f"Vendor — {place}", "droppedBy": dropped}
        return {"sourceType": kind, "location": place, "droppedBy": dropped}

    if quest_ids and not npc_ids:
        names = [_entity_name(quests, quest_id) or f"Quest {quest_id}" for quest_id in quest_ids]
        location = "Quest"
        if zone_ids and zone_name(zone_ids[0]):
            _kind, place = bis_daily.canon_place(zone_name(zone_ids[0]))
            location = f"Quest — {place}"
        return {"sourceType": "quest", "location": location, "droppedBy": "Quest: " + " / ".join(dict.fromkeys(names))}

    if skill_ids and not npc_ids and not quest_ids:
        try:
            prof = _PROFESSION_SKILLS.get(int(skill_ids[0]), "Profession")
        except ValueError:
            prof = "Profession"
        return {"sourceType": "crafting", "location": f"Crafting ({prof})", "droppedBy": prof}

    # No structured tag. Visible words such as "Leatherworking" or "Unknown".
    if not npc_ids and not zone_ids and not quest_ids:
        return bis_daily.parse_labeled_source(strip_bbcode(cell))
    return None


def guide_signature(spec: dict):
    """Gear identity of a parsed guide. Source tags are not part of it."""
    if not spec:
        return None
    slots = {}
    for slot, rows in (spec.get("slots") or {}).items():
        slots[slot] = [
            (
                row.get("rank"),
                bool(row.get("isBis")),
                bool(row.get("fromOtherToggle")),
                tuple(row.get("itemIds") or []),
                tuple(row.get("names") or []),
            )
            for row in rows or []
        ]
    return (spec.get("tab"), tuple(sorted(slots.items())))


def _looks_like_item_name(name: str) -> bool:
    """A gear-table cell with no item id, kept only when it reads as an item name."""
    text = (name or "").strip()
    if not text or len(text) > 60 or len(text) < 3:
        return False
    low = text.lower()
    if any(word in low for word in ("enchant", "http", "drop", "boss", "quest", "source", "rank", "bis", "greens")):
        return False
    if '"' in text or re.search(r"\blevel\s+\d", low):
        return False
    words = text.split()
    if not 1 <= len(words) <= 8:
        return False
    return bool(re.search(r"[A-Za-z]", text))


def classify_slot(heading_text: str):
    """Map a Wowhead heading / toc label to a normalized slot bucket, or None if not a gear slot."""
    t = heading_text.strip().lower()
    if not t:
        return None
    # Skip non-slot sections
    if any(skip in t for skip in ("tier set", "tier 0.5", "dungeon set", "quest chain", "reals vendor", "rating", "item sets", "best in slot gear", "unsealed wrath", "overview")):
        if not any(slot_w in t for slot_w in ("head", "shoulder", "back", "chest", "wrist", "hand", "waist", "leg", "feet", "neck", "ring", "trinket", "weapon", "offhand", "off-hand", "shield", "ranged", "wand", "idol", "libram", "totem", "relic")):
            return None
    if t in ("sets", "rating", "best in slot", "best in slot gear", "best in slot gear in phase 1", "pre-raid best in slot gear"):
        return None

    # Weapons & off-hands first (specific before generic)
    if any(w in t for w in ("offhand", "off-hand", "off hand", "shield")):
        return "offHand"
    if any(w in t for w in ("two-hand", "two hand", "2h weapon", "2h ")):
        return "weapons_2h"
    if any(w in t for w in ("one-hand", "one hand", "1h weapon", "1h slow", "1h dagger", "1h ")):
        return "weapons_1h"
    if any(w in t for w in ("ranged", "wand", "idol", "libram", "totem", "relic")):
        return "ranged"
    if "weapon" in t:
        return "weapons"

    # Armor & jewelry
    for key, words in [
        ("head", ("head", "helm")),
        ("neck", ("neck",)),
        ("shoulders", ("shoulder",)),
        ("back", ("back", "cloak")),
        ("chest", ("chest",)),
        ("wrists", ("wrist", "bracer")),
        ("hands", ("hands", "hand ", "glove")),
        ("waist", ("waist", "belt")),
        ("legs", ("legs", "leg ")),
        ("feet", ("feet", "boot")),
        ("rings", ("ring",)),
        ("trinkets", ("trinket",)),
    ]:
        if any(w in t for w in words):
            return key
    return None


def extract_gatherer_items(html: str) -> dict:
    """Extract WH.Gatherer.addData(3, ...) item metadata {wowId: {name, quality, icon}}."""
    items = {}
    for m in re.finditer(r"WH\.Gatherer\.addData\(3,\s*\d+,\s*(\{.*?\})\);", html):
        try:
            blob = json.loads(m.group(1))
        except Exception:
            continue
        for raw_id, info in blob.items():
            try:
                wid = int(raw_id)
            except ValueError:
                continue
            if not isinstance(info, dict):
                continue
            name = info.get("name_enus") or info.get("name") or ""
            if not name:
                continue
            q_num = info.get("quality")
            items[wid] = {
                "wowId": wid,
                "name": name,
                "quality": QUALITY_NUM_TO_NAME.get(q_num, "rare"),
                "icon": info.get("icon") or "",
            }
    return items


def extract_markup(html: str) -> str:
    m = re.search(r'WH\.markup\.printHtml\(("(?:[^"\\]|\\.)*")', html)
    if not m:
        return ""
    return json.loads(m.group(1))


def is_bis_rank(rank_text: str) -> bool:
    r = (rank_text or "").strip().lower()
    if not r:
        return False
    if r.startswith("bis") or "best in slot" in r or r in ("#1", "1", "1st"):
        return True
    # Avoid "pre-bis" or "non-bis" false positives
    if "pre-bis" in r or "pre bis" in r:
        return False
    return bool(re.search(r"\bbis\b", r))


def parse_tables_in_block(block: str, default_slot: str, entities=None) -> dict:
    """
    Parse all gear tables inside a slot section (handling optional [h4] sub-headings
    such as Two-Handed / One-Handed / Offhands inside Survival Hunter's Weapons section).
    Returns {slot_key: [ {rank, isBis, itemIds, subLabel, rawItem, rawSource} ]}.
    """
    out = {}

    # Split by [h4...] if present so sub-sections like 2H / 1H / Offhands get their own slot bucket
    parts = re.split(r"(\[h4[^\]]*\].*?\[/h4\])", block, flags=re.S | re.I)
    current_slot = default_slot
    for part in parts:
        h4 = re.match(r"\[h4([^\]]*)\](.*?)\[/h4\]", part, flags=re.S | re.I)
        if h4:
            sub_slot = classify_slot(strip_bbcode(h4.group(2)))
            if sub_slot:
                current_slot = sub_slot
            continue

        # Track whether a table is inside [toggler name="Other options"]
        # Split on togglers so we label them accurately
        sub_chunks = re.split(r"(\[toggler[^\]]*\].*?\[/toggler\])", part, flags=re.S | re.I)
        for chunk in sub_chunks:
            in_toggler = chunk.lstrip().lower().startswith("[toggler")
            for tm in re.finditer(r"\[table[^\]]*\](.*?)(?:\[/table\]|(?=\[table\b)|$)", chunk, flags=re.S | re.I):
                table_body = tm.group(1)
                rows = re.findall(r"\[tr[^\]]*\](.*?)\[/tr\]", table_body, flags=re.S | re.I)
                if len(rows) < 2:
                    continue
                hdr_cells = [strip_bbcode(c).lower() for c in re.findall(r"\[td[^\]]*\](.*?)\[/td\]", rows[0], flags=re.S | re.I)]
                if not hdr_cells:
                    continue

                # Determine column indices
                rank_idx = None
                item_idx = None
                src_idx = None
                for idx, col in enumerate(hdr_cells):
                    if "rank" in col or "tier" in col or "rating" in col:
                        rank_idx = idx
                    elif col in ("item", "name", "gear", "weapon", "item name") or "item" in col:
                        if item_idx is None:
                            item_idx = idx
                    elif "source" in col or "drop" in col or "location" in col:
                        src_idx = idx

                # Ignore non-gear tables (enchants, set bonuses, reals summary)
                if item_idx is None:
                    continue
                if any("enchant" in c or "bonus" in c or "reals" in c for c in hdr_cells):
                    continue
                if "slot" in hdr_cells and rank_idx is None:
                    # Top summary table (Slot | Name | Source) — skip inside per-slot parser
                    continue

                entries = out.setdefault(current_slot, [])
                for row in rows[1:]:
                    cells = re.findall(r"\[td[^\]]*\](.*?)\[/td\]", row, flags=re.S | re.I)
                    if item_idx >= len(cells):
                        continue
                    item_cell = cells[item_idx]
                    item_ids = [int(x) for x in re.findall(r"\[item=(\d+)", item_cell)]
                    # Preserve order while deduplicating within a single cell
                    item_ids = list(dict.fromkeys(item_ids))
                    # A Forever piece sometimes has no fixed id. Keep the printed name;
                    # never look that name up on a Classic page to invent stats.
                    names = []
                    if not item_ids:
                        named = strip_bbcode(item_cell)
                        if _looks_like_item_name(named):
                            names = [named]
                        else:
                            continue
                    rank_text = strip_bbcode(cells[rank_idx]) if (rank_idx is not None and rank_idx < len(cells)) else ("Other" if in_toggler else "Option")
                    src_raw = cells[src_idx] if (src_idx is not None and src_idx < len(cells)) else ""
                    src_text = strip_bbcode(src_raw)
                    entry = {
                        "rank": rank_text,
                        "isBis": (not in_toggler) and is_bis_rank(rank_text),
                        "fromOtherToggle": in_toggler,
                        "itemIds": item_ids,
                        "names": names,
                        "source": src_text,
                    }
                    resolved = resolve_guide_source(src_raw, entities)
                    if resolved:
                        entry["sourceType"] = resolved["sourceType"]
                        entry["location"] = resolved["location"]
                        entry["droppedBy"] = resolved["droppedBy"]
                    elif not src_text:
                        # A boss tag with no zone is not a source, but the name
                        # belongs in the hold-out log instead of an empty cell.
                        npc_ids = re.findall(r"\[npc=(\d+)", src_raw)
                        names = [_entity_name((entities or {}).get("npcs") or {}, npc_id) for npc_id in npc_ids]
                        names = [name for name in names if name]
                        if names:
                            entry["source"] = ", ".join(dict.fromkeys(names)) + " (no zone)"
                    entries.append(entry)
    return out


def parse_guide_markup(markup: str, tab_filter=None, entities=None) -> dict:
    """Extract {slot_key: entries[]} from a Wowhead guide's BBCode markup."""
    # Find all [h2] / [h3] headings
    heading_re = re.compile(r"\[h([23])([^\]]*)\](.*?)\[/h\1\]", flags=re.S | re.I)
    matches = list(heading_re.finditer(markup))
    slots = {}

    for i, m in enumerate(matches):
        attr = m.group(2)
        title = strip_bbcode(m.group(3))
        toc_m = re.search(r'toc="([^"]+)"', attr)
        label = toc_m.group(1) if toc_m else title
        title_slot = classify_slot(title)
        toc_slot = classify_slot(label)
        if title_slot == "weapons" and toc_slot in ("weapons_1h", "weapons_2h", "offHand", "ranged"):
            slot_key = toc_slot
        else:
            slot_key = title_slot or toc_slot
        if not slot_key:
            continue

        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(markup)
        section = markup[start:end]

        # If a specific tab variant was requested (e.g. Survival Hunter "Melee Weaving" vs "Full Melee"),
        # extract only that [tab name="..."] block when tabs exist in this section.
        if tab_filter:
            tab_m = re.search(
                r'\[tab\s+name="' + re.escape(tab_filter) + r'"[^\]]*\](.*?)\[/tab\]',
                section,
                flags=re.S | re.I,
            )
            if tab_m:
                section = tab_m.group(1)

        parsed = parse_tables_in_block(section, slot_key, entities)
        for sk, rows in parsed.items():
            slots.setdefault(sk, []).extend(rows)

    return slots


def scrape_all(spec_filter=None, cache=None, extracts=None) -> dict:
    """Scrape all Wowhead Forever BiS guides (or a single spec) in parallel.

    `cache` is the conditional-GET map (URL -> etag/hash). `extracts` is the
    last parsed spec payload, reused when a guide is unchanged so the body
    is not parsed again. Unchanged guides set changed=False.
    """
    jobs = []
    for rel_path, spec_defs in SPEC_URL_MAP.items():
        if spec_filter:
            matched = [sd for sd in spec_defs if sd[0] == spec_filter]
            if not matched:
                continue
            spec_defs = matched
        url = f"https://www.wowhead.com/forever/guide/classes/{rel_path}"
        jobs.append((url, spec_defs))

    all_items = {}
    specs_out = {}
    changed_specs = set()
    saved = extracts if isinstance(extracts, dict) else {}

    def parsed_from_html(url, spec_defs, html):
        items = extract_gatherer_items(html)
        markup = extract_markup(html)
        entities = guide_entities(html)
        parsed_specs = {}
        changed = set()
        for spec_key, tab_filter in spec_defs:
            slots = parse_guide_markup(markup, tab_filter=tab_filter, entities=entities)
            parsed_specs[spec_key] = {
                "specKey": spec_key,
                "url": url,
                "tab": tab_filter,
                "parserVersion": GUIDE_PARSER_VERSION,
                "slots": slots,
            }
            # Ads and clocks in the page are not a gear change. Neither is
            # learning how to read a source cell the previous parse stripped.
            if guide_signature(parsed_specs[spec_key]) != guide_signature(saved.get(spec_key) or {}):
                changed.add(spec_key)
        return items, parsed_specs, changed

    def fetch_one(job):
        url, spec_defs = job
        stale = False
        if cache is not None:
            for spec_key, _tab in spec_defs:
                if (saved.get(spec_key) or {}).get("parserVersion", 0) < GUIDE_PARSER_VERSION:
                    stale = True
                    break
            if stale:
                # Drop validators so a 304 cannot hide the body we need to re-parse.
                entry = dict(cache.get(url) or {})
                entry.pop("etag", None)
                entry.pop("lastModified", None)
                entry.pop("sha256", None)
                cache[url] = entry
        result = fetch_conditional(url, cache=cache, timeout=25)
        if result["status"] == 200 and result["body"] and (result["changed"] or stale):
            return parsed_from_html(url, spec_defs, result["body"])
        if result["status"] not in (200, 304) or not result.get("body"):
            if not any(saved.get(spec_key) for spec_key, _tab in spec_defs):
                raise RuntimeError(f"Wowhead guide failed {url}: {result['status']} {result.get('error')}")
            result = {"status": 304, "body": None, "changed": False, "entry": result.get("entry")}
        # Unchanged (304 or same hash). Replay the saved extract. A same-hash
        # 200 still has a body; prefer the saved extract so we don't reparse.
        parsed_specs = {}
        items = {}
        if result["status"] == 200 and result["body"] and not saved:
            return parsed_from_html(url, spec_defs, result["body"])
        for spec_key, tab_filter in spec_defs:
            prev = saved.get(spec_key)
            if not prev:
                if result["body"]:
                    return parsed_from_html(url, spec_defs, result["body"])
                raise RuntimeError(f"Wowhead guide unchanged but no saved extract: {spec_key}")
            parsed_specs[spec_key] = prev
        return items, parsed_specs, set()

    with ThreadPoolExecutor(max_workers=8) as ex:
        for items, parsed_specs, changed in ex.map(fetch_one, jobs):
            all_items.update(items)
            specs_out.update(parsed_specs)
            changed_specs |= changed

    return {
        "source": "https://www.wowhead.com/forever/guides/classes",
        "scrapedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "specCount": len(specs_out),
        "itemCount": len(all_items),
        "items": {str(k): v for k, v in sorted(all_items.items())},
        "specs": dict(sorted(specs_out.items())),
        "changedSpecs": sorted(changed_specs),
    }


def compare_sources(wowhead_data: dict, planner_data: dict) -> dict:
    """
    Compare Wowhead's BiS tables against wowtbc.gg (public/planner-data.json).
    Returns structured summary & per-spec slot discrepancies.
    """
    wh_items = wowhead_data.get("items", {})
    wt_items_by_id = planner_data.get("items", {})
    wt_items_by_wowid = {}
    for it in wt_items_by_id.values():
        wid = it.get("wowId")
        if wid:
            wt_items_by_wowid[int(wid)] = it

    def item_name(wid: int) -> str:
        wi = wh_items.get(str(wid))
        if wi and wi.get("name"):
            return wi["name"]
        ti = wt_items_by_wowid.get(wid)
        if ti and ti.get("name"):
            return ti["name"]
        return f"Item #{wid}"

    # Map wowtbc slots into comparison buckets that align cleanly with Wowhead's tables
    def get_wowtbc_slot_bucket(wt_spec: dict, bucket: str):
        """Return (bis_wowids_set, all_ranked_list_of_(wowId, rank_1based, delta_note))."""
        if bucket == "rings":
            src_slots = ["ring1", "ring2"]
        elif bucket == "trinkets":
            src_slots = ["trinket1", "trinket2"]
        elif bucket == "mainHand":
            src_slots = ["mainHand"]
        elif bucket == "offHand":
            src_slots = ["offHand"]
        else:
            src_slots = [bucket]

        bis_ids = []
        ranked = {}  # wowId -> best (rank, slot, note)
        for s in src_slots:
            sdef = wt_spec.get(s)
            if not sdef:
                continue
            opts = sdef.get("options") or []
            for idx, opt in enumerate(opts, start=1):
                it = wt_items_by_id.get(opt.get("itemId"))
                if not it or not it.get("wowId"):
                    continue
                wid = int(it["wowId"])
                if idx == 1 and wid not in bis_ids:
                    bis_ids.append(wid)
                if wid not in ranked or idx < ranked[wid][0]:
                    ranked[wid] = (idx, s, opt.get("note") or "")
        return bis_ids, ranked

    def get_wowhead_bucket(wh_slots: dict, bucket: str):
        """Return (bis_ids_list, all_ids_list, raw_rows) for a comparison bucket."""
        if bucket == "mainHand":
            # Combine 1H, 2H, and generic Weapons tables
            raw_rows = []
            for k in ("weapons_2h", "weapons_1h", "weapons"):
                for r in wh_slots.get(k, []):
                    raw_rows.append({**r, "_bucket": k})
        else:
            raw_rows = [{**r, "_bucket": bucket} for r in wh_slots.get(bucket, [])]

        bis_ids = []
        all_ids = []
        for r in raw_rows:
            for wid in r["itemIds"]:
                if wid not in all_ids:
                    all_ids.append(wid)
                if r["isBis"] and wid not in bis_ids:
                    bis_ids.append(wid)
        # Fallback: if no row explicitly says "BiS", take the first non-toggler row
        if not bis_ids and raw_rows:
            for wid in raw_rows[0]["itemIds"]:
                if wid not in bis_ids:
                    bis_ids.append(wid)
        return bis_ids, all_ids, raw_rows

    def norm_name(wid: int) -> str:
        return item_name(wid).strip().lower()

    COMPARE_BUCKETS = [
        "head", "neck", "shoulders", "back", "chest", "wrists", "hands",
        "waist", "legs", "feet", "rings", "trinkets", "mainHand", "offHand", "ranged",
    ]

    report = {
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "wowheadScrapedAt": wowhead_data.get("scrapedAt"),
        "wowtbcScrapedAt": planner_data.get("meta", {}).get("scrapedAt"),
        "totals": {
            "specsCompared": 0,
            "slotsCompared": 0,
            "bisExactOrOverlap": 0,
            "bisIdSplitOnly": 0,
            "bisMismatch": 0,
            "whBisMissingFromWowtbcList": 0,
            "wtBisMissingFromWowheadList": 0,
            "idSplitItems": 0,
        },
        "specs": {},
    }

    for spec_key, wh_spec in wowhead_data.get("specs", {}).items():
        wt_spec = planner_data.get("bisLists", {}).get(spec_key)
        if not wt_spec:
            continue
        report["totals"]["specsCompared"] += 1
        wh_slots = wh_spec.get("slots", {})
        spec_diffs = []
        spec_matches = 0
        spec_id_splits = 0
        spec_compared = 0

        for bucket in COMPARE_BUCKETS:
            wh_bis, wh_all, wh_rows = get_wowhead_bucket(wh_slots, bucket)
            wt_bis, wt_ranked = get_wowtbc_slot_bucket(wt_spec, bucket)
            if not wh_bis and not wt_bis:
                continue
            spec_compared += 1
            report["totals"]["slotsCompared"] += 1

            wt_by_name = {}
            for wid, info in wt_ranked.items():
                nm = norm_name(wid)
                if nm not in wt_by_name or info[0] < wt_by_name[nm][1]:
                    wt_by_name[nm] = (wid, info[0], info[1], info[2])
            wt_bis_by_name = {norm_name(wid): wid for wid in wt_bis}
            wh_all_by_name = {norm_name(wid): wid for wid in wh_all}

            id_overlap = [wid for wid in wh_bis if wid in wt_bis]
            name_overlap = [
                wid for wid in wh_bis
                if wid not in wt_bis and norm_name(wid) in wt_bis_by_name
            ]
            wh_matched_names = {norm_name(wid) for wid in wh_bis if wid in wt_bis or norm_name(wid) in wt_bis_by_name}
            wh_unmatched = [wid for wid in wh_bis if norm_name(wid) not in wh_matched_names]
            wt_unmatched = [wid for wid in wt_bis if norm_name(wid) not in wh_matched_names]

            if id_overlap and not name_overlap and not wh_unmatched and not wt_unmatched:
                status = "exact_match"
                spec_matches += 1
                report["totals"]["bisExactOrOverlap"] += 1
            elif (id_overlap or name_overlap) and not wh_unmatched and not wt_unmatched:
                status = "id_split_match"
                spec_matches += 1
                spec_id_splits += 1
                report["totals"]["bisExactOrOverlap"] += 1
                report["totals"]["bisIdSplitOnly"] += 1
            elif id_overlap or name_overlap:
                status = "partial_overlap"
                spec_matches += 1
                report["totals"]["bisExactOrOverlap"] += 1
            else:
                status = "mismatch"
                report["totals"]["bisMismatch"] += 1

            wh_bis_not_in_wt = [wid for wid in wh_bis if wid not in wt_ranked and norm_name(wid) not in wt_by_name]
            wt_bis_not_in_wh = [wid for wid in wt_bis if wid not in wh_all and norm_name(wid) not in wh_all_by_name]
            slot_id_splits = [wid for wid in wh_bis if wid not in wt_ranked and norm_name(wid) in wt_by_name]
            report["totals"]["whBisMissingFromWowtbcList"] += len(wh_bis_not_in_wt)
            report["totals"]["wtBisMissingFromWowheadList"] += len(wt_bis_not_in_wh)
            report["totals"]["idSplitItems"] += len(slot_id_splits)

            if status != "exact_match":
                wh_bis_entries = []
                for wid in wh_bis:
                    if wid in wt_ranked:
                        wh_bis_entries.append({
                            "wowId": wid,
                            "name": item_name(wid),
                            "wowtbcRank": wt_ranked[wid][0],
                            "wowtbcNote": wt_ranked[wid][2],
                            "idSplitWowtbcId": None,
                        })
                    elif norm_name(wid) in wt_by_name:
                        alt_wid, alt_rank, _, alt_note = wt_by_name[norm_name(wid)]
                        wh_bis_entries.append({
                            "wowId": wid,
                            "name": item_name(wid),
                            "wowtbcRank": alt_rank,
                            "wowtbcNote": alt_note,
                            "idSplitWowtbcId": alt_wid,
                        })
                    else:
                        wh_bis_entries.append({
                            "wowId": wid,
                            "name": item_name(wid),
                            "wowtbcRank": None,
                            "wowtbcNote": "NOT ON WOWTBC LIST",
                            "idSplitWowtbcId": None,
                        })

                wt_bis_entries = []
                for wid in wt_bis:
                    alt_wh = wh_all_by_name.get(norm_name(wid)) if wid not in wh_all else None
                    wt_bis_entries.append({
                        "wowId": wid,
                        "name": item_name(wid),
                        "isWowheadBis": wid in wh_bis,
                        "inWowheadList": wid in wh_all,
                        "idSplitWowheadId": alt_wh,
                    })

                spec_diffs.append({
                    "slot": bucket,
                    "status": status,
                    "wowheadBis": wh_bis_entries,
                    "wowtbcBis": wt_bis_entries,
                })

        report["specs"][spec_key] = {
            "url": wh_spec.get("url"),
            "tab": wh_spec.get("tab"),
            "slotsCompared": spec_compared,
            "bisMatches": spec_matches,
            "idSplitMatches": spec_id_splits,
            "mismatches": sum(1 for d in spec_diffs if d["status"] == "mismatch"),
            "partialOverlaps": sum(1 for d in spec_diffs if d["status"] == "partial_overlap"),
            "diffs": spec_diffs,
        }

    return report


def render_markdown_report(comp: dict) -> str:
    t = comp["totals"]
    lines = [
        "# Wowhead vs. wowtbc.gg — WoW: Forever Pre-Raid BiS Comparison",
        "",
        f"- **Generated:** `{comp['generatedAt']}`",
        f"- **Wowhead scraped:** `{comp['wowheadScrapedAt']}`",
        f"- **wowtbc.gg snapshot:** `{comp['wowtbcScrapedAt']}`",
        "",
        "## Summary",
        "",
        "| Metric | Count |",
        "|---|---:|",
        f"| Specs compared | {t['specsCompared']} |",
        f"| Slots compared | {t['slotsCompared']} |",
        f"| Slots where BiS matches or overlaps (by ID or same item name) | {t['bisExactOrOverlap']} ({(t['bisExactOrOverlap'] / max(1, t['slotsCompared']) * 100):.1f}%) |",
        f"| — of which exact same item name, different Classic vs. Forever ID only | {t['bisIdSplitOnly']} |",
        f"| Slots with **different #1 BiS** (no overlap) | **{t['bisMismatch']}** |",
        f"| Wowhead BiS items **completely missing** from wowtbc.gg's slot list | **{t['whBisMissingFromWowtbcList']}** |",
        f"| wowtbc.gg BiS items **completely missing** from Wowhead's slot list | **{t['wtBisMissingFromWowheadList']}** |",
        f"| Wowhead BiS items with Classic vs. Forever item ID split | {t['idSplitItems']} |",
        "",
        "## Spec-by-Spec Discrepancy Overview",
        "",
        "| Spec | Slots | BiS Match / Overlap | Full BiS Mismatches | Partial Overlaps | ID-Split Only |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for spec_key, sp in comp["specs"].items():
        lines.append(
            f"| `{spec_key}` | {sp['slotsCompared']} | {sp['bisMatches']} | {sp['mismatches']} | {sp['partialOverlaps']} | {sp['idSplitMatches']} |"
        )

    lines.append("")
    lines.append("## Detailed Discrepancies by Spec")
    lines.append("")
    for spec_key, sp in comp["specs"].items():
        if not sp["diffs"]:
            continue
        tab_note = f" ({sp['tab']})" if sp.get("tab") else ""
        lines.append(f"### `{spec_key}`{tab_note}")
        lines.append(f"Source: {sp['url']}")
        lines.append("")
        lines.append("| Slot | Status | Wowhead BiS (and rank on wowtbc.gg) | wowtbc.gg BiS (on Wowhead?) |")
        lines.append("|---|---|---|---|")
        for d in sp["diffs"]:
            def fmt_wh(x):
                if x.get("idSplitWowtbcId"):
                    note = f" ({x['wowtbcNote']})" if x["wowtbcNote"] else ""
                    return f"**{x['name']}** (`{x['wowId']}`) — same name as wowtbc #{x['wowtbcRank']} (`{x['idSplitWowtbcId']}`){note}"
                if x["wowtbcRank"]:
                    note = f" ({x['wowtbcNote']})" if x["wowtbcNote"] else ""
                    return f"**{x['name']}** (`{x['wowId']}`) — wowtbc #{x['wowtbcRank']}{note}"
                return f"**{x['name']}** (`{x['wowId']}`) — **NOT on wowtbc list**"

            def fmt_wt(x):
                if x.get("isWowheadBis"):
                    return f"**{x['name']}** (`{x['wowId']}`) — also Wowhead BiS"
                if x.get("idSplitWowheadId"):
                    return f"**{x['name']}** (`{x['wowId']}`) — same name on Wowhead (`{x['idSplitWowheadId']}`)"
                if x["inWowheadList"]:
                    return f"**{x['name']}** (`{x['wowId']}`) — in Wowhead alts"
                return f"**{x['name']}** (`{x['wowId']}`) — **NOT on Wowhead list**"

            wh_str = "<br>".join(fmt_wh(x) for x in d["wowheadBis"])
            wt_str = "<br>".join(fmt_wt(x) for x in d["wowtbcBis"])
            status_map = {
                "mismatch": "Mismatch",
                "partial_overlap": "Partial overlap",
                "id_split_match": "ID split (same item)",
            }
            status_lbl = status_map.get(d["status"], d["status"])
            lines.append(f"| `{d['slot']}` | {status_lbl} | {wh_str} | {wt_str} |")
        lines.append("")

    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description="Scrape Wowhead Forever BiS tables and compare against wowtbc.gg")
    ap.add_argument("--spec", help="Limit to one spec key (e.g. hunter:marksmanship)")
    ap.add_argument("--out", help="Write scraped Wowhead JSON to this path")
    ap.add_argument("--from-cache", help="Load previously scraped Wowhead JSON instead of fetching")
    ap.add_argument("--compare-json", help="Write structured comparison JSON to this path")
    ap.add_argument("--report", help="Write Markdown comparison report to this path")
    args = ap.parse_args()

    if args.from_cache:
        wowhead_data = json.loads(pathlib.Path(args.from_cache).read_text("utf-8"))
    else:
        print(f"Scraping Wowhead Forever BiS guides{' (' + args.spec + ')' if args.spec else ' (all 29 specs)'}...", file=sys.stderr)
        wowhead_data = scrape_all(spec_filter=args.spec)
        print(f"Scraped {wowhead_data['specCount']} specs and {wowhead_data['itemCount']} unique items.", file=sys.stderr)
        if args.out:
            pathlib.Path(args.out).write_text(json.dumps(wowhead_data, indent=2), "utf-8")
            print(f"Wrote Wowhead data to {args.out}", file=sys.stderr)

    planner_data = json.loads(PLANNER_DATA_PATH.read_text("utf-8"))
    comp = compare_sources(wowhead_data, planner_data)

    if args.compare_json:
        pathlib.Path(args.compare_json).write_text(json.dumps(comp, indent=2), "utf-8")
    if args.report:
        pathlib.Path(args.report).write_text(render_markdown_report(comp), "utf-8")

    t = comp["totals"]
    print(f"\nCompared {t['specsCompared']} specs ({t['slotsCompared']} slots):")
    print(f"  BiS matches / overlaps:          {t['bisExactOrOverlap']} ({t['bisExactOrOverlap'] / max(1, t['slotsCompared']) * 100:.1f}%)")
    print(f"    (same item, Classic/Forever ID split only: {t['bisIdSplitOnly']})")
    print(f"  Full BiS mismatches:             {t['bisMismatch']}")
    print(f"  Wowhead BiS missing on wowtbc:   {t['whBisMissingFromWowtbcList']}")
    print(f"  wowtbc BiS missing on Wowhead:   {t['wtBisMissingFromWowheadList']}")
    print(f"  Classic/Forever ID-split items:  {t['idSplitItems']}")


if __name__ == "__main__":
    main()
