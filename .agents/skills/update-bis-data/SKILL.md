---
name: update-bis-data
description: >-
  Scrape, merge, faction-tag, and validate World of Warcraft: Forever Pre-Raid BiS
  data from wowtbc.gg (primary) and wowhead.com/forever (secondary) into
  public/planner-data.json and src/bis-lists.json. Use this skill whenever the user
  asks to refresh, update, re-scrape, audit, or troubleshoot BiS gear lists,
  Wowhead vs. wowtbc.gg discrepancies, or Horde/Alliance item faction filtering.
---

# Updating WoW: Forever BiS Data

This project combines two public World of Warcraft: Forever BiS data sources into two synchronized static JSON catalogs using zero third-party Python dependencies (Python 3 standard library only):

- **Output 1:** `public/planner-data.json` — full item stats, locations, faction tags, enchants, and ranked options for the **Planning** tab (`public/planning.js`).
- **Output 2:** `src/bis-lists.json` — slim `[wowId, delta]` slot rankings and `[name, quality, location, droppedBy, factionCode?]` tuples for the **Gear** tab and Roster Pre-BiS column (`src/gear.js`).

## Data Sources & Merge Policy

1. **Primary source — `wowtbc.gg` (30 specs):**
   - Scraped directly from Gatsby JSON endpoints:
     `https://wowtbc.gg/page-data/warcraftforever/bis-list/<slug>/page-data.json`
   - Supplies the primary `#1` BiS ranking, `% vs BiS` sim deltas, structured item stats, drop locations, enchants, and `paladin:shockadin` (which Wowhead lacks).
2. **Secondary source — `wowhead.com/forever` (29 specs):**
   - Scraped via `WH.markup.printHtml(...)` BBCode tables and `WH.Gatherer.addData(3, ...)` metadata from `https://www.wowhead.com/forever/guide/classes/<class>/<spec>/bis-gear` (parsed by `scripts/compare-wowhead-bis.py`).
   - `hunter/survival/bis-gear` splits `[tab name="Melee Weaving"]` -> `hunter:survival` and `[tab name="Full Melee"]` -> `hunter:survival_melee`.
3. **Item metadata & source resolution — Wowhead Forever XML:**
   - Any item patched in from Wowhead or Endgame Tools that is absent from `wowtbc.gg`'s `gearData` (or still missing slot/source metadata via `_needs_source_enrichment()`) is enriched via `https://www.wowhead.com/forever/item=<id>&xml` (extracting ilvl, quality, bind, stats, green `Equip:`/`Use:` lines, reputation requirements, and class/faction restrictions).
   - **Location & drop source resolution (`_infer_source_from_xml`):** parses Wowhead XML's `"source"` codes (`1` crafted, `2` drop, `3` PvP, `4` quest, `5` vendor), `"sourcemore"` zone IDs (`WOWHEAD_DUNGEON_ZONES` / `WOWHEAD_WORLD_ZONES`, including Hyjal Summit, Barrow Deeps, Onyxia's Lair, and Blackmaw Hold), boss/quest/NPC names (`n`), profession skill IDs (`WOWHEAD_PROFESSION_SKILLS`), and both linked and plain-text `Requires <Faction> - <Rank>` tooltip lines. Guide cells are read as `[npc]`/`[zone]`/`[quest]`/`[skill]` tags (Gatherer names on the same page) before the tags are stripped, and Endgame Tools rows contribute their `data-source` boss and place. Guide and Endgame must agree when both name a drop. A specific place replaces "World Drop"; a placeholder never replaces a real drop. An item that still has no boss and no zone is held out of the catalog with a log line instead of being published as "Unknown Source". Items whose Forever XML omits `source`/`sourcemore`, boss/quest names, or Undermine Real costs (e.g. Silithus Greater Windstone bosses, Pix Xizzix relics) are covered by `KNOWN_XML_ITEM_SOURCES`; id-less Tier 0.5 items map to `Quest / T0.5`.
   - **No fake `"WoW: Forever"` dungeon fallback:** unknown sources must never default to `sourceType: "dungeon"` / `location: "WoW: Forever"` (which would pollute **Best Dungeons & Farming Spots** and **Where to get them**). Unresolved items default to `sourceType: "world"` / `location: "Unknown Source"`, and stale XML caches auto-refresh whenever `XML_SCHEMA_VERSION` bumps.
4. **Combine Rules (in `scripts/update-bis-data.py`):**
   - **PvE-focused ranking (`pve_focus=True` in `scripts/bis_daily.py`):** Honor Vendor PvP gear and Battleground reputation/quest rewards (Arathi Basin / League of Arathor / The Defilers, Warsong Gulch / Silverwing Sentinels / Warsong Outriders, Alterac Valley / Stormpike Guard / Frostwolf Clan) are excluded from PvE set-bonus optimization and always ranked below PvE options, tagged `PvP option` (never `bis` tier). `100% of BiS` is anchored to the top PvE option; PvP/BG items remain listed below PvE BiS as optional alternatives.
   - **Distinct paired Ring & Trinket `#1` BiS:** `ring1`/`trinket1` are ranked before `ring2`/`trinket2`, and the first slot's `#1` item (plus its faction twin) is demoted in the second slot so paired slots never duplicate the same Unique ring or trinket at `#1`.
   - **Canonical stat & enchant normalization:**
     - `bis_daily.normalize_stats_text()` normalizes item stats across wowtbc.gg, Wowhead XML, Endgame Tools, and ForeverDB into one concise format (abbreviated primary stats, clean `(Spd, DPS)`, proper negative signs, shield Armor + Block, collapsed identical Spell Damage/Healing → Spell Power, resolved Wowhead spell tokens, and disambiguated flat ratings).
     - Blank-slot Endgame Tools items with a `wowId` are enriched via Wowhead Forever XML (both online and from cached `wowhead-xml.json` on `--offline` runs) so they carry real slots, armor types, item levels, and `%` Forever stats.
     - `normalize_enchant_stats()` standardizes enchant stats to `+N Stat`, fills Forever descriptions for `Enchant Weapon - Insight` and `Enchant Weapon - Revelation`, and disambiguates same-name multi-stat enchants (e.g. all 5 `Lesser Arcanum of Voracity` variants) into distinct IDs and stat-labeled names.
   - **Mirror Horde/Alliance faction twins (`FACTION_TWINS`):** On dual-faction classes (all classes except Paladin and Shaman), whenever a slot includes one side of a verified faction pair (e.g., `Theramore` <-> `Darkspear`/`Raider`, `Sageclaw` <-> `Mindfang`, `Ironbark Staff` `20069` <-> `20220`, `Premier Grand Marshal` <-> `Premier High Warlord`, `Songstone of Ironforge` <-> `Eye of Orgrimmar`), the opposite-faction twin is inserted adjacent at the exact same tier and delta.
   - **Patch missing Wowhead BiS entries:** Items marked BiS on Wowhead that are absent from `wowtbc.gg`'s slot list (e.g., situational/AoE BiS like `Deep Jungle Rifle` on `hunter:marksmanship`, `Bloodseeker` on `hunter:beast_mastery`, plus Forever items absent from `wowtbc.gg` such as `Raider` gloves and `Signet of Brilliance` rings) are inserted immediately after `#1` (and any faction twin of `#1`) with `tier: "bis"`, `delta: 0`, `wowheadBis: true`, and a descriptive note.
   - **Skip known bad/unmatchable Wowhead/Endgame IDs:**
     - `STALE_CLASSIC_T05_IDS`: Classic Era Tier 0.5 item IDs occasionally linked instead of WoW: Forever Tier 0.5 IDs (`21995`, `22006`, `22008`, `22011`, `22061`, `22064`, `22066`, `22077`, `22078`, `22084`).
     - `RANDOM_ENCHANT_GREEN_IDS`: Random-suffix World BoE greens (`Master's ...`, `High Councillor's ...`, `Lunar Wand`) whose base IDs have no fixed stats and cannot be reliably matched against Blizzard's `/equipment` API.
   - **Tag existing alts:** Existing `wowtbc.gg` alternatives that Wowhead considers BiS are tagged `wowheadBis: true` and annotated `· Wowhead BiS`.
   - **Authoritative faction tagging:** Every faction-restricted item receives `"faction": "horde" | "alliance"` in `public/planner-data.json` and `"H" | "A"` as the 5th element of `items[wowId]` in `src/bis-lists.json` (omitted when neutral). Neutral shared-rep items (`Stormpike Guard / Frostwolf Clan`, `Silverwing Sentinels / Warsong Outriders`), neutral world drops (`The Lion Horn of Stormwind`, `Medallion of Grand Marshal Morris`), and dual-faction UBRS quest rewards (`Blackhand's Breadth`, `Eye of the Beast`) remain untagged.

## Step-by-Step Procedure

### 1. Run a Full Live Scrape, Merge, and Export

Run from the repository root (requires outbound HTTPS access to `wowtbc.gg` and `www.wowhead.com`):

```bash
python3 scripts/update-bis-data.py --cache-dir /tmp/wow-forever-bis-cache
```

Useful flags:
- `--dry-run` — run the full scrape and print the merge summary without modifying `public/planner-data.json` or `src/bis-lists.json`.
- `--offline /tmp/wow-forever-bis-cache` — re-run the merge, cached XML enrichment, stat normalization, PvE re-ranking, and export offline after tweaking `FACTION_TWINS`, `STALE_CLASSIC_T05_IDS`, stat formatting, or `determine_faction()` without re-fetching from the web.
- `--changed-only` — re-merge only specs whose sources changed. See **Daily automated refresh**.
- `--force` — bypass conditional 304 checks for `wowtbc.gg` and force a full re-merge, XML enrichment, stat normalization, and PvE re-ranking across all 30 specs.
- `--deep-rotation N` — extra sources and a set-bonus recompute for N specs today (default 4).

Deeper sources (Endgame Tools, ForeverDB, Warcraft Wiki, Icy Veins Forever, and Swing Timer stat weights) are read by the same script. Each source records a read date. Each item records which source it came from. Forever items stay in the list with no item id when a guide names them but has no fixed id. Their stats are never filled from a Classic page. Where a spec has a published Swing Timer weight variant, options are ranked by score and the note shows `% of BiS` (or `??% of BiS` when an effect cannot be priced). Specs with no published variant keep the source ranking and say so. Partial set bonuses count on a deep pass. Icy Veins often answers with a bot check; that is recorded and does not fail the run.

### 2. Optional: Audit Wowhead vs. `wowtbc.gg` Discrepancies

To inspect raw differences between the two sources before or after an update:

```bash
python3 scripts/compare-wowhead-bis.py \
  --out /tmp/wow-forever-bis-cache/wowhead-audit.json \
  --report /tmp/wow-forever-bis-cache/bis-diff.md
```

Limit to a single spec with `--spec hunter:marksmanship`.

### 3. Validate the Generated Data

Always run the `bis_daily` self-check and this validation snippet after updating the catalogs to verify zero empty faction slots, PvE-only `#1` BiS, distinct paired Ring/Trinket `#1`s, zero missed faction tags, and 100% sync between both JSON files:

```bash
python3 scripts/bis_daily.py
python3 - << 'EOF'
import json, re, sys
sys.path.insert(0, "scripts")
import bis_daily

pd = json.load(open("public/planner-data.json"))
bl = json.load(open("src/bis-lists.json"))
items = pd["items"]

# 1. Spec & slot parity between Planning and Gear catalogs
assert set(pd["bisLists"].keys()) == set(bl["specs"].keys()), "Spec keys out of sync!"
for sk in pd["bisLists"]:
    assert set(pd["bisLists"][sk].keys()) == set(bl["specs"][sk]["slots"].keys()), f"Slots differ on {sk}"

# 2. Zero empty slots & PvE-first #1 BiS after Horde or Alliance filtering
for sk, slots in pd["bisLists"].items():
    cls = sk.split(":")[0]
    for a, b in (("ring1", "ring2"), ("trinket1", "trinket2")):
        oa = (slots.get(a) or {}).get("options") or []
        ob = (slots.get(b) or {}).get("options") or []
        assert not (oa and ob and oa[0]["itemId"] == ob[0]["itemId"]), f"Duplicate paired #1 on {sk}:{a}/{b}"
    for fac in ("horde", "alliance"):
        if (cls == "paladin" and fac == "horde") or (cls == "shaman" and fac == "alliance"):
            continue
        for slot, sd in slots.items():
            vis = [o for o in sd["options"] if items[o["itemId"]].get("faction") in (None, fac)]
            assert vis, f"Empty slot after {fac} filtering: {sk}:{slot}"
            if any(not bis_daily.is_pvp_item(items[o["itemId"]]) for o in vis):
                assert not bis_daily.is_pvp_item(items[vis[0]["itemId"]]), f"PvP #1 for {fac}: {sk}:{slot}"

# 3. Zero placeholder "WoW: Forever" / "Unknown Source" / broken droppedBy entries
bad_sources = [
    (k, v.get("wowId"), v.get("name"), v.get("sourceType"), v.get("location"), v.get("droppedBy"))
    for k, v in items.items()
    if (v.get("location") or "").strip() in ("", "WoW: Forever", "Unknown Source")
    or "see wowhead" in str(v.get("droppedBy", "")).lower()
    or "see wowhead" in str(v.get("location", "")).lower()
    or re.match(r"^[,:\s()/-]+", str(v.get("droppedBy", "")))
    or str(v.get("droppedBy", "")).strip() in ("Exalted", "Exalted with", "Revered", "Honored")
]
assert not bad_sources, f"Items missing clean source/location ({len(bad_sources)}): {bad_sources[:5]}"

# 4. Check neutral items for any unexpected faction keywords
kw = re.compile(r"\b(horde|alliance|theramore|darkspear|raider |high warlord|grand marshal|field marshal|warlord's|marshal's|legionnaire|knight-captain|knight-champion|outrider|sentinel's|highlander|defiler|stormpike|frostwolf|ironforge|orgrimmar|stormwind|silverwing|warsong|luminous|linkmail)\b", re.I)
neutral_hits = [
    (it["wowId"], it["name"], it["location"])
    for it in items.values()
    if not it.get("faction") and kw.search(f"{it['name']} | {it['location']} | {it.get('note','')}")
]
print(f"OK: {len(pd['bisLists'])} specs, {len(items)} items synced, 0 empty faction slots, 0 PvP #1 BiS, 0 duplicate paired #1s, 0 unresolved item sources.")
print(f"Neutral items matching faction keywords ({len(neutral_hits)}) — confirm all are shared/neutral:")
for row in neutral_hits:
    print(" ", row)
EOF
```

### 4. Verify Application Faction Filtering & Tests

If Node.js is available in the environment, verify syntax and unit tests:

```bash
node --check src/gear.js public/planning.js
npm run test:health
```

Verify faction filtering manually or via unit script:
- **Backend (`src/gear.js`):** `usableLists(specKey, 'HORDE')` excludes every item with `items[id][4] === 'A'` or `'(Alliance)'`; `usableLists(specKey, 'ALLIANCE')` excludes `'H'` and `'(Horde)'`.
- **Frontend (`public/planning.js`):** `getSpecBis`, `analyzeCharacterEquipment`, `buildPartyLootMap`, `renderDrawer`, and class dropdowns filter by `activeFactionFor(char)` / `gState.guildInfo.factionType`.

## Daily automated refresh

A cheap run checks every spec. It re-downloads a page only when the saved ETag, Last-Modified, or body hash in `data/bis-source-state.json` says the page changed. Unchanged pages are not re-parsed and their specs are not re-merged. A wowtbc.gg body whose parsed slots match the saved extract is not a change either: a wrapper or clock in `page-data.json` must not re-merge the spec. That mismatch is what made a clean checkout rewrite the catalogs for `rogue:subtlety`, `shaman:elemental`, and `shaman:enhancement` while `reranked` stayed empty.

```bash
python3 scripts/update-bis-data.py --changed-only
```

That is the command a daily routine should run. `--deep-rotation` defaults to 4, so about four specs a day also get Endgame Tools, ForeverDB set bonuses, hotfix articles, and an Icy Veins attempt. The rotation is `order[(date ordinal * N + i) % len(order)]` (UTC), stored in the state file, so every spec gets a deep pass about weekly. Seed once with `--changed-only --deep-rotation 30` so the committed catalogs already include a deep pass for every spec.

The script prints one JSON object on stdout and logs on stderr. Read `changed`, `specsTouched`, `itemsAdded`, `itemsRemoved`, `reranked`, `unpriceable`, `conflicts`, `validation`, `httpRequests`, `seconds`, and `deep`.

`reranked` lists a slot when the set of options changed or the #1 option changed. That includes a slim wow id changing under the same slug. A reorder that keeps the same items and the same #1 is not a rerank, and re-scoring a deep-pass spec is not a rerank when membership and #1 stay put.

A printed delta that moves by less than 0.25, and `scrapedAt` / `mergedAt` / `wowheadScrapedAt` / source `readOn` timestamps, are not a change. A source `readable` flag is not a change either: Icy Veins is readable from some networks and blocked from others, and that must not rewrite the catalogs back and forth. Body hashes and ETags live in the state file. They may refresh locally on an unchanged run, and they do not by themselves exit 0 or rewrite the catalogs. The script keeps the published delta (and the `% of BiS` phrase and tier that follow it) and does not rewrite the catalogs for those. A partial re-merge also keeps source URLs already published for other specs, and it does not fill `enchantId` or `wowheadBis` unless the wowtbc.gg or Wowhead parsed list for that spec changed.

Endgame prints the stats that matter for that spec, so the same item can show a shorter line on a physical page than on a caster page. A shorter line must not replace a longer published line, and blank-slot Endgame items with a `wowId` are enriched from Wowhead Forever XML (so `Rockfury Bracers` `21186` carries `slot: wrists` and `+7 Sta, +1% Hit, +27 Spell Power`). Endgame place 0 is not inserted when the item's slot (or, if the record has no slot, an unambiguous word in the name) disagrees with the list slot, so Earthweave Cloak (`21187`) cannot land in wrists. An item with no wow id and no slot is not added to a spec that does not already list it. Boots of Heroism stays on the warrior feet that already publish `n:boots_of_heroism`; validation fails the run if a cloak is in the wrong slot or a new empty-slot item was added.

- Exit `0` — catalogs were written (the state file is written with them). Commit both catalogs and `data/bis-source-state.json`.
- Exit `3` — nothing material changed. Catalogs are not written. The state file may update validators locally; do not commit that alone.
- Exit `1` — validation failed. Catalogs were not written. A person should look at `validation.errors` before the next run.

A person or an agent needs to judge a result only when `conflicts` is non-empty (two Forever sources disagree on a stat number; the script keeps the current stats) or when `unpriceable` lists a new effect that should be priced. Do not invent stat weights for a spec Swing Timer does not publish.

Commit the two catalogs and `data/bis-source-state.json` together when exit is 0. Author and committer are `Christoffer Braun <chrisbraun99@gmail.com>`, with no `Co-authored-by` trailer. Never commit secrets, `.env`, a server hostname, or personal data. Rebase onto the latest `main` before pushing. After a refresh, run the validation snippet above, then `node --check src/gear.js`, `node --check public/planning.js`, and `npm run test:health`.

## Maintaining the Pipeline for Future Updates

- **New WoW: Forever phase or raid tier:** Update `pre-raid` in `scrape_wowtbc_all()` (or add a `--phase` argument if `wowtbc.gg` adds Phase 2 / MC / BWL lists) and update `SPEC_URL_MAP` in `scripts/compare-wowhead-bis.py` if Wowhead adds new guide URLs.
- **New Horde/Alliance faction twins:** Append `(alliance_wow_id, horde_wow_id)` pairs to `FACTION_TWINS` in `scripts/update-bis-data.py` and re-run with `--offline` to verify.
- **New stale Classic IDs linked on Wowhead:** Add the Classic Era item ID to `STALE_CLASSIC_T05_IDS` in `scripts/update-bis-data.py` so it does not duplicate the reworked WoW: Forever item.
- **New WoW: Forever zones or items missing XML `source`/`sourcemore`:** Add new dungeon/zone IDs to `WOWHEAD_DUNGEON_ZONES` / `WOWHEAD_WORLD_ZONES` (keeping canonical `wowtbc.gg` dungeon names so drops group cleanly in Party Builder and Gear), or add curated `(sourceType, location, droppedBy)` entries to `KNOWN_XML_ITEM_SOURCES` in `scripts/update-bis-data.py` when Wowhead's Forever XML omits a boss, quest, or Undermine Real vendor price. Bump `XML_SCHEMA_VERSION` if changing XML parsing logic so cached entries refresh automatically.

## Layout screenshots

Refreshing `public/planner-data.json` and `src/bis-lists.json` does not require new layout screenshots.
The layout tests render from the frozen copies in `tests/layout/catalog/`. Do not regenerate
`tests/layout/baseline/` as part of a BiS update, and do not update those copies unless the Gear or
Planning UI itself changed. See `AGENTS.md`.
