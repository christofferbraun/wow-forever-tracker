# WoW Forever Roster

A small website that shows a public roster of **World of Warcraft: Forever** characters. The admin can
track a **whole guild** (members sync automatically) and/or add individual players on `/admin`. The server
keeps everything up to date from the Blizzard API: level, class, race, faction, guild rank, ruleset, item
level, last login, and avatar.

- **Public page (`/`):** sortable, searchable roster with the guild banner, class colours, class-mix
  chips, level and rank filters, "+N levels today", a Pre-BiS column, and "Ding / Onyxia Att" (last
  level-up under 60, Onyxia attunement at 60). It refreshes itself every 30 seconds.
- **Character panel:** click any name (roster, activity feed, shame list…) to see that character's gear
  with item icons and in-game style tooltips, character sheet, talents, professions, reputations and fun
  stats (deaths, quests, flight paths…). Each panel has its own link, e.g. `/#c/anduin-wrynn`.
- **Admin page (`/admin`):** password login. Pick the guild to track and name its ranks. Add players outside
  the guild one at a time or in bulk, set a public note per player, and hide guild members you don't want
  shown (alts, say). Force refreshes and see poll and API status. See who visits the site (below).
- **Stack:** Node.js 22 + Express. The data lives in one JSON file (`data/players.json`) and the frontend is
  vanilla JS with no build step.

---

## How the Blizzard API works for Forever (read this)

Blizzard hasn't **documented** a Forever API yet. Players found it on launch day (Nov 4, 2026), and it may change:

| | |
|---|---|
| Namespace | `profile-forever-{region}` (`us`, `eu`, `kr`, `tw`) |
| Character | `GET https://{region}.api.blizzard.com/profile/wow/character/{first}-{surname}?namespace=profile-forever-{region}` |
| Slug | First name + surname, lowercased, joined by `-` (e.g. `Anduin Wrynn` → `anduin-wrynn`). No realm, because Forever is realmless. |
| Avatar | `…/character/{slug}/character-media` (renders can lag the profile by several hours) |
| Guild | `GET …/data/wow/guild/{guild-slug}` and `…/roster` in the same `profile-forever-{region}` namespace. Also realmless. |
| Class/race names | `static-forever-{region}` (`/data/wow/playable-class/index`, `/playable-race/index`) |

Things to know:

- **A character shows up only once it's level 10 *and* has logged out at least once.** Before that the API
  returns 404, and the site shows "Not visible yet".
- **Profiles update when a character logs out.** Polling every 5 minutes is plenty, and faster polling won't
  show anything new.
- **Rate limits:** Blizzard allows 36,000 requests/hour and 100/second per API client. The poller spaces its
  calls 100 ms apart and sends `If-Modified-Since` for profiles. See the budget table under Guild mode.
- If Blizzard renames the namespace or paths, change them in `src/blizzard.js`.

---

## Guild mode

In `/admin`, under **Guild**, enter the guild name and region and click **Track guild**. The site checks that
the guild exists and then syncs it.

What each poll does (every `POLL_INTERVAL_SECONDS`, default 5 min):

1. **Fetches the guild roster** (one request). New members are added, and members who left are removed
   30 minutes after they drop off the roster, so a brief API glitch can't wipe your list. The roster gives
   every member's level, class, race, faction and rank number, **including characters under level 10** that
   have no profile yet.
2. **Fetches full profiles** for the item level, last login and avatar:
   - level-10+ guild members every `GUILD_PROFILE_INTERVAL_SECONDS` (default 30 min)
   - players you added by hand every poll

Notes:

- **Rank names:** Blizzard only sends rank numbers (0 = Guild Master). Name them in the **Rank names** box.
- **Hidden members:** guild members can't be deleted, because they'd come back on the next sync. Use
  **Hide** to keep someone off the public page instead.
- **Players you add by hand** stay on the list if they leave the guild. If you add a guild member by hand,
  they're switched to the faster polling for players you added.
- **Guild slug:** Blizzard hasn't documented the guild slug format. The site assumes the guild name
  lowercased with spaces turned into hyphens and apostrophes removed (`Kael's Chosen` → `kaels-chosen`). If
  the lookup says "not found" and the name is right, try a different slug in the **Slug** box.
- **Switching guilds or stopping:** this removes the old guild's members. Players you added by hand are kept.
- **Roster size:** the roster caps at 1,000 members.

**API budget** (36,000 requests/hour allowed):

| Guild size (level 10+) | Requests/hour at the defaults |
|---|---|
| 100 | ~12 roster + ~200 profiles ≈ **220** |
| 500 | ~12 + ~1,000 ≈ **1,000** |
| 1,000 | ~12 + ~2,000 ≈ **2,000** |

Even with `GUILD_PROFILE_INTERVAL_SECONDS=300`, a 1,000-member guild uses about 12,000 requests/hour, a
third of the limit.

---

## Character panel

Opened with `/#c/<first-surname>`. The server fetches 7 Blizzard endpoints for the character (equipment,
statistics, specializations, professions, reputations, achievements, achievement statistics) plus one icon
per item it hasn't seen before, trims them down, and keeps the result in `data/characters.json`. Blizzard
only updates these when a character logs out, so the copy is reused until the poller sees a newer last
login (or 6 hours pass). Opening a panel is free most of the time. Item icons never change and are kept for
good in `data/item-icons.json`.

On Forever the item lookup (`/data/wow/item/{id}`) returns 404 for most items, but the equipment response
already carries everything a tooltip needs, so it isn't used. The admin **API probe** panel shows the raw
responses for any character if you want to check what Blizzard sends.

Talent trees are drawn from Blizzard's static talent data, kept for a day (Blizzard changes talents with
server-side hotfixes, like the Balance tree on Nov 25, 2026). Until a tree is refetched, the character's own
profile supplies the name and text of the talents they have. Ranks Blizzard left behind as repeats of the
top rank (Improved Starfire, cut from 5 to 2) are dropped.

## Item level

Since the Forever client update of Nov 24, 2026 Blizzard's API no longer sends `average_item_level`,
`equipped_item_level` or per-item levels. `/equipment` still lists every equipped item id live (it updates on
logout), so the site computes item level itself:

- **Gear:** each level-10+ character's `/equipment` is fetched in the background, again only after they log
  out (1 call per play session, or none if their panel was opened since).
- **Item levels:** looked up once per item id and kept for good in `data/item-levels.json`, since an item's
  level never changes. Only ids not seen before are looked up (2 at a time, throttled); a failed lookup is
  retried after 6 hours. After the first fill this is a handful of lookups a day.
- **Source:** Wowhead's Forever tooltip data
  (`https://nether.wowhead.com/forever/tooltip/item/{id}?locale=0`, the number after `<!--ilvl-->`). It's
  free and needs no key, but it's **unofficial and undocumented** (it's what Wowhead's hover tooltips use),
  so it can change without notice. Blizzard's own item data (`static-forever`) knows only about a quarter
  of the items players wear, and Classic item data has different values, so neither is used.
- **Formula** (matches Blizzard's own value on every character that still had one): the sum of the item
  levels of all equipped slots except shirt, tabard and the ranged/relic slot, with a two-hander counted twice
  when there's no off hand, divided by 16 (empty slots count as 0). The site shows it with 2 decimals (the game
  rounds down; different values always differ by at least 1/16, so 2 decimals never hide a difference). If any counted item's level is unknown it shows `—` rather than a partial value.
  If Blizzard still sends an item level for a character, that one is used.

Level 60s are ordered by item level on the roster's default sort, labelled **Level › ilvl**; the item level of
the 60s is highlighted and the Item Level column header shows a ▾ while that sort is on. Two 60s with exactly
the same item level are ordered by epic items worn, then rare items worn (shirt and tabard aside), from the same
`/equipment` fetch, so no extra API calls.

## Roles (Tank / Healer / DPS)

From level 30 each character's talent split is fetched in the background (1 call each, and again only after
they log out) and turned into a role guess, shown as a roster column and a Roles card you can click to filter.
The guess looks at **both talent specs** when a character has dual specialization (`/specializations` already
returns both; the active one is preferred), at worn gear (healing power, mp5, defense, a shield, bonus armor,
spell damage, attack power and weapon type — all present on the same `/equipment` fetch item level already
uses), and at how well that gear matches each role's BiS list on the Gear tab. A Restoration Druid who logged
out in Balance talents but is wearing healing gear is therefore a healer (with DPS as the other half). Two
talent specs that mean different roles show up as a hybrid, e.g. "Healer/DPS" or "DPS/Tank". Feral is one tree
for both bear and cat, so gear (and the BiS-list match) decides tank vs DPS.

An admin can set the role on the character's row in `/admin` (stored as `roleOverride` in `players.json`);
that always wins. A Gear-tab spec override implies a role when no role override is set (Restoration → healer,
Protection or Feral (Bear) → tank, anything else → DPS). The guess lives in `src/roles.js`.

## Guild leaderboards

The Stats tab ranks characters on their in-game statistics: deaths, falling deaths, creatures and critters
killed, quests done and abandoned, dungeons, drinks, flight paths, need/greed rolls and more, plus guild
totals and "Untouchables" (fewest deaths per 10 levels, 30+). The statistics come from
`/achievements/statistics`, fetched in the background for every level 10+ character after each logout
(1 call per play session) and whenever someone opens their character panel. Boards and titles are in
`src/leaderboards.js`; the background job is `src/refresh.js`.

"Bookworms" ranks library books handed in (of 40). Each book is its own turn-in quest, so the count is
how many of the 40 book quest IDs (`src/library.js`) appear in `/quests/completed`, fetched the same way
(1 more call per play session).

## Raid attunement

Of the three raids opening on December 9 only Onyxia's Lair needs an attunement: every raider carries the
Drakefire Amulet. The Barrow Deeps and Hyjal Summit have none. The Horde chain is 15 quests, from
"Blood and Thunder" (added in Forever) through "Blood of the Black Dragon Champion", and each step is a
completed quest, so progress is how many of those quest IDs (`src/attunement.js`) appear in
`/quests/completed`. That is the same fetch as the library books, so it costs no extra calls.

The Stats tab has an attunement card: everyone level 55+ (the chain starts at 55) or with a step done, with
steps done of 15 and the next quest, and how many level 60s are attuned. The character panel header shows
"Onyxia 7/15" or "Onyxia Attuned". Progress shows up after the character logs out, like everything else.
Only the Horde chain is listed; characters of the other faction are left out.

## Gear tab (BiS lists)

The Gear tab checks every level 50+ character's worn gear against the PvE-focused pre-raid BiS list for their spec:
a 17-slot bar per character (BiS worn, BiS owned, a ranked alternative, or not on the list), a slot-by-slot
breakdown with worn item levels, inline item stats and hover tooltips, the "% vs BiS" of each ranked alternative
and where to get the BiS piece, **Most wanted** (missing BiS pieces by how many characters need them), and
**Where to get them** (missing pieces by source; pick one to filter Most wanted).

It's a port of the [gear collection tracker](https://github.com/goramu-deadhand/gear-collection-tracker)
(MIT licensed, notice under [Credits](#credits)) into this app. Its PvE-focused BiS lists (all 30 specs, merged
from [wowtbc.gg](https://wowtbc.gg/warcraftforever/bis-list/), [Wowhead Forever](https://www.wowhead.com/forever/guides/classes),
and Swing Timer stat weights, with PvP/Battleground gear kept below PvE BiS as optional alternatives) ship as
synchronized snapshots in `src/bis-lists.json` and `public/planner-data.json`; refresh both with
`python3 scripts/update-bis-data.py --changed-only` (or `--force` for a full rebuild). Everything else is data
this app already keeps, so the tab adds **no API calls**:

- **Worn gear:** the item ids from the background `/equipment` fetch (one call per play session, the same one
  item level uses). Every item id ever seen worn is remembered, so a BiS piece in the bags still counts as owned.
- **Spec:** the talent tree with the most points. Where one tree fits two lists (Feral: cat or bear; Holy and
  Retribution can also be Shockadin; Survival: ranged or melee) the list that matches more worn gear wins.
- Rings, trinkets and one-handers match in either slot of their pair, and quest rewards of the other faction
  (for example the Alliance Soulforge set for a Horde Paladin) are skipped.
- **Spec override:** if talents point to the wrong list (say a Restoration Druid leveling with Balance
  talents), pick the spec in the "Spec" menu on the character's row in `/admin`. It's stored with the player in
  `players.json`, wins over the talents, and the Gear tab marks that character "set". "Spec: Auto" goes back to talents.
  A role override (with Spec still on Auto) limits the list to that role, for example Healer → Restoration.
- **Roster Pre-BiS column:** the same match, shown as a percentage of slots wearing the list's BiS piece
  or a ranked alternative (tooltip: `9/17 slots BiS or listed alternative, 4 BiS`). A dash for characters
  under 50 or with no list. No extra API calls.
- **Custom target overrides:** if a character's owner has swapped a slot's target item in the Planning tab,
  the Gear tab (including **Most wanted**, **Where to get them**, and the **Roster Pre-BiS** column) uses
  that swapped item as their target BiS and labels the slot with a `Custom` badge (hovering shows the default BiS).

## Planning tab (BiS & Group Loot Planner)

The Planning tab brings the full interactive planner from the [gear collection tracker](https://github.com/goramu-deadhand/gear-collection-tracker)
directly into this site, wired to the live guild roster and gear data:

- **Party Builder (default view):** pick guild members to form a 5-man or raid farming party, adjust dual-spec
  characters inline, see the **Best Dungeons & Farming Spots** ranked by uncollected upgrades, inspect the party's
  loot table, and click **Load Party into BiS Planner →** to open their full slot-by-slot tables.
- **Character BiS Tables:** PvE-focused slot-by-slot BiS lists with stat priorities, structured color-coded item stats,
  worn-gear stats and badges (`⚔ Wearing`, `✓ Seen Equipped`, `⚔ Wearing Alt #N`), contention warnings, and a
  **Slide-Over Alternatives & Enchant Drawer** to compare BiS, Sidegrade, Pre-BiS, Easy, and optional `PvP` gear
  or swap enchants.
- **Master Collection & Enchants List:** deduplicated group loot table (flat or **Group by Location**, with KPI
  tiles, **★ My Needed Gear**, **⚡ Contested With Me**, and source/location filters) plus an aggregated enchant
  shopping list (including WoW Forever Neck and Chest formulas). Plans can be shared via `#planning?plan=...` links.
- **Saved check-offs:** anyone can toggle checkboxes locally, and any guild member signed in with Battle.net
  (see [Battle.net sign-in](#battlenet-sign-in)) or an active `/admin` session can click **Save Changes** to
  persist check-offs for the whole guild. Signed in, Party Builder starts with your main selected and
  **Load Party** pins your character as `★ YOU`.
- **Persistent gear & enchant swaps (owner-only):** clicking a gear or enchant option in the Slide-Over Drawer
  for one of your own claimed Battle.net characters saves it immediately to the server (`POST /api/planning/overrides`),
  so the whole guild sees what you're targeting across Party Builder, BiS Planner, the **Gear** tab, and the
  **Roster Pre-BiS** column. Swapping slots on another player's character (or while signed out) stays a local
  preview only — the server enforces strict ownership (`403` for any character not claimed by your account).
- **Server persistence (`data/planning.json`):** whenever the background gear refresher records a logout or
  `/api/planning` runs, every worn and previously seen item id (`seenIds`) and matched BiS slot (`autoSlots`) is
  permanently saved on disk so collected gear stays tracked even if a character later logs out in PvP or off-spec
  gear. Manual check-offs (`manual`) and owner-saved target swaps (`overrides` and `enchantOverrides`) are stored
  alongside them with `updatedBy` / `updatedAt`.
- **Catalog snapshot:** the full normalized item stats, PvE-first ranked alternatives, and enchant formulas ship in
  `public/planner-data.json` (lazy-loaded when the Planning tab opens or a Gear row is expanded). Regenerate both
  `public/planner-data.json` and `src/bis-lists.json` together with `python3 scripts/update-bis-data.py --changed-only`
  (or `--force` for a full re-merge).

## Battle.net sign-in

Guild members can sign in with Battle.net from the button beside "Updated …" at the top of the page.

- **Automatic claiming:** signing in reads the account's Forever characters (`openid wow.profile`,
  `GET /profile/user/wow?namespace=profile-forever-{region}`) and links the ones on the guild roster to the
  account. They are matched by character id (from the profile or the roster) and by `first-surname`. A character
  that later shows up on another account goes to the newest sign-in. New characters appear after level 10 and
  a logout; **Refresh characters** on the profile signs in again to pick them up.
- **Profile** (`#profile`, from the button once signed in): your claimed characters with their **nickname**,
  **role** and **BiS list**, and which one is your **main** (the others show as alts). These are the same
  fields the admin page sets, so the roster, Gear and Planning tabs use them as they are.
- **Who wins, admin or player:** an admin always wins. A value an admin set (or one set before sign-in
  existed, including bulk nicknames) is locked on the player's profile until an admin clears it; the player
  can then set it again. Values the player set can be changed by an admin at any time, which locks them.
  The admin page shows which values the player set (tooltip) and a **Claimed** pill on claimed characters.
- **Roster:** your own characters are highlighted with a **You** tag; characters claimed by other players
  get a ✓ (and **Alt** for alts). No BattleTag or account detail is ever sent to the public page.
- **Planning tab:** signed-in members (with a character on the roster) can save check-offs and persist custom
  target gear/enchant swaps for their own claimed characters (`POST /api/planning/overrides`); the tab follows
  the header sign-in.
- **Admin page:** the Visitors panel shows sign-ins over time, unique and new accounts, how much of the
  guild roster is claimed, signed-in visitors, and recent sign-ins (including cancelled or failed ones).
  Visitor rows show the BattleTag of visitors who were signed in.
- **What is kept:** `data/accounts.json` holds each account's id, BattleTag, claimed characters, main, and
  the current month of the sign-in log. Closed months are written once to `data/accounts/YYYY-MM.json` and
  kept indefinitely (the admin range picker can load them). The Battle.net access token is used once during
  sign-in and never stored; the site never sees passwords or emails. The session is an HMAC-signed HttpOnly,
  SameSite=Lax cookie (7 days); sign-in uses a signed `state` cookie against CSRF, and every write needs the
  `X-Requested-With` header.
- **Server cost:** one token exchange and two Blizzard calls per sign-in, nothing between sign-ins.

**Setup:** add `https://<your-domain>/api/auth/bnet/callback` under **Redirect URLs** on your client at
<https://develop.battle.net/access/clients> (the same client as `BLIZZARD_CLIENT_ID`), and set the same URL as
`BNET_REDIRECT_URI` in `.env`. Blizzard rejects the sign-in after the login page when the redirect URL isn't
listed exactly. `npm run test:signin` runs the sign-in checks against a mocked Battle.net (`tests/mock-bnet.js`).

## Raid countdown

The header card counts down to the raid openings listed in `src/raids.js` (UTC times per region; the page
shows them in each visitor's local time and uses the guild's region). Once those raids have opened, the
card stays up and counts down to the weekly reset instead, then rolls to the next week. The reset is a
fixed UTC instant so daylight saving doesn't move it: North America/LatAm Tuesday 15:00 UTC, Europe
Wednesday 04:00 UTC, Korea and Taiwan Wednesday 23:00 UTC (Thursday morning there). Edit the opening
list and push to change it.

## Visitor stats (admin only)

The **Visitors** panel on `/admin` shows whether the site is being used: who is on it right now, page
views and unique visitors over 24 hours, 7 / 30 / 90 days, a year, all time, or any one month, returning
visitors, time on page, which tabs people open, and breakdowns by country, device, browser, system,
referring site, and bots or link previews (for example, someone pasting the link in Discord). Each IP can
be given a name so you recognise it next time.

How it works, and what it doesn't do:

- **No cookies or browser storage for visitors.** Each load of the public page is logged on the server with
  the IP, the country Cloudflare reports (`CF-IPCountry`), the user agent and the referring site. Time on
  page comes from the page's own 30-second refresh, which only runs while the tab is visible.
- **Your own visits** are recognised from your admin sign-in cookie and hidden unless you tick
  "Include my own visits".
- **Kept indefinitely.** The current UTC month lives in `data/visits.json` (rewritten on a timer). Closed
  months are written once to `data/visits/YYYY-MM.json` and never rewritten, so the live file stays small.
  On first start, an existing `visits.json` is split into those monthly files without dropping anything.
  The admin page opens on the last 7 days and can load a longer range or a specific month. **Clear visitor
  log** deletes the live file and the archives (IP names are kept).
- **Countries:** Cloudflare adds the country header when **IP Geolocation** is on for the zone
  (Network settings in the dashboard). It is on by default.
- IP addresses count as personal data under laws like the GDPR, even without cookies. For a small guild
  site this is usually fine, but don't share the log.
- **Battle.net sign-ins** are shown under the visitor tables (see [Battle.net sign-in](#battlenet-sign-in)).

---

## 1. Get Blizzard API credentials

1. Go to <https://develop.battle.net/access/clients>. Your Battle.net account needs an authenticator attached.
2. **Create Client**. Give it any name. For **Battle.net sign-in**, add `https://<your-domain>/api/auth/bnet/callback`
   under **Redirect URLs** and set the same URL as `BNET_REDIRECT_URI` in `.env` (without sign-in, `https://localhost`
   is fine). Turn off "Service URL". An existing client works: edit it and add the redirect URL.
3. Copy the **Client ID** and **Client Secret**.

---

## 2. Host it with Docker + Cloudflare Tunnel (recommended)

The compose file runs two containers: the app and `cloudflared`. The app **publishes no ports on your
server**. cloudflared reaches it over the private Docker network, and visitors reach cloudflared through
Cloudflare. You need a domain whose DNS is managed by Cloudflare (the free plan is fine).

### 2a. Install Docker on Ubuntu (skip if you have it)

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER   # then log out and back in
docker compose version          # should print v2.x
```

### 2b. Create the tunnel in Cloudflare

1. Open <https://one.dash.cloudflare.com> and go to **Networks → Tunnels → Create a tunnel → Cloudflared**.
2. Name it (e.g. `wow-forever`). On the "Install connector" screen, choose **Docker** and copy the long token
   after `--token`. **Don't run the command.** The token goes in `.env` instead.
3. Click **Next**, then on **Public Hostname** add:
   - Subdomain: `roster` (or whatever you like), Domain: your domain
   - Service type: **HTTP**, URL: **`app:3000`**
4. Save. Cloudflare creates the DNS record for you.

### 2c. Configure and start

```bash
git clone https://github.com/christofferbraun/wow-forever-tracker.git wow-forever-tracker
cd wow-forever-tracker
cp .env.example .env
chmod 600 .env
nano .env     # set BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET, ADMIN_PASSWORD, TUNNEL_TOKEN, DEFAULT_REGION
docker compose up -d --build
docker compose logs -f app   # Ctrl+C to stop following
```

Open `https://roster.yourdomain.com`, go to `/admin`, sign in, and add players.

### Day-to-day commands

```bash
docker compose ps                         # both containers should be "running"/"healthy"
docker compose logs -f app                # app logs
docker compose logs -f cloudflared        # tunnel logs
git pull && docker compose up -d --build  # update the app
docker compose pull cloudflared && docker compose up -d   # update cloudflared
docker compose down                       # stop (data is kept in the volume)
```

### Deploy automatically when you push to GitHub

A systemd timer can check GitHub every 2 minutes and redeploy whenever `main` has new commits. It needs no
open ports, webhook or GitHub setup. Install it once, from the checkout, with your normal account (it must
own the checkout and be in the `docker` group):

```bash
cd ~/wow-forever-tracker
git pull
sudo bash deploy/install-auto-update.sh          # or: ... install-auto-update.sh 5min
```

The first run rebuilds once. After that, each check does a `git fetch`; if `main` moved, it fast-forwards
and runs `docker compose up -d --build`, then waits for the app to report healthy. Commits that only touch
`README.md`, `LICENSE` or `deploy/` don't trigger a rebuild. If a build fails, the old container keeps
running and that commit isn't retried; push a fix, or run `FORCE=1 deploy/auto-update.sh`. If files were edited
on the server, it refuses to pull and says so in the log.

```bash
journalctl -u wow-forever-update -f              # watch deploys
systemctl list-timers wow-forever-update         # when the next check runs
sudo systemctl start wow-forever-update          # check right now
sudo bash deploy/install-auto-update.sh --uninstall
```

**Back up the roster:**

```bash
docker compose cp app:/app/data/players.json ./players-backup.json
```

**Restore:** `docker compose cp ./players-backup.json app:/app/data/players.json && docker compose restart app`

---

## 3. Alternative: host without Docker (systemd + cloudflared service)

```bash
# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# App
sudo useradd --system --home /opt/wow-forever-tracker --shell /usr/sbin/nologin wowtracker
sudo git clone https://github.com/christofferbraun/wow-forever-tracker.git /opt/wow-forever-tracker
cd /opt/wow-forever-tracker
sudo npm install --omit=dev
sudo cp .env.example .env && sudo nano .env       # HOST=127.0.0.1, PORT=3000
sudo mkdir -p data && sudo chown -R wowtracker:wowtracker data .env && sudo chmod 600 .env
sudo cp deploy/wow-forever-tracker.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now wow-forever-tracker
curl -s http://127.0.0.1:3000/healthz            # {"ok":true}
```

**cloudflared as a system service:**

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install -y cloudflared
```

Create the tunnel in the dashboard as in step 2b, but choose **Debian** and **run** the
`sudo cloudflared service install <token>` command it shows. For the public hostname, set the service to
**HTTP → `localhost:3000`**.

Logs: `journalctl -u wow-forever-tracker -f` and `journalctl -u cloudflared -f`.

---

## 4. Optional: extra lock on `/admin` with Cloudflare Access

The admin page has its own password, login rate limiting, and a signed HttpOnly cookie. You can add a second
layer at Cloudflare's edge:

Zero Trust → **Access → Applications → Add → Self-hosted**. Set the domain to `roster.yourdomain.com` with path
`admin`, then add a second destination with path `api/admin`. Add a policy that **allows** only your email.
Cloudflare will then ask for a one-time email code before anyone even sees the admin login.

---

## Configuration (`.env`)

| Variable | Default | Notes |
|---|---|---|
| `BLIZZARD_CLIENT_ID` / `BLIZZARD_CLIENT_SECRET` | — | Required for polling and Battle.net sign-in |
| `BNET_REDIRECT_URI` | auto | Battle.net sign-in callback, e.g. `https://roster.yourdomain.com/api/auth/bnet/callback`. Must match a Redirect URL on the Blizzard client exactly. Derived from the request host if blank; set it to be sure |
| `ADMIN_PASSWORD` | — | Required, at least 12 characters |
| `DEFAULT_REGION` | `us` | `us`, `eu`, `kr`, `tw`. Can also be set per player. |
| `POLL_INTERVAL_SECONDS` | `300` | Roster sync and players added by hand. Minimum 60. |
| `GUILD_PROFILE_INTERVAL_SECONDS` | `1800` | Full-profile refresh for guild members (can't be lower than the poll interval) |
| `SITE_TITLE` / `SITE_SUBTITLE` | | Shown in the page header |
| `TUNNEL_TOKEN` | — | Docker setup only |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bare-metal only. Compose sets `0.0.0.0:3000` inside the container. |
| `DATA_DIR` | `./data` | Where `players.json`, `planning.json`, `accounts.json`, `visits.json`, monthly archives under `visits/` and `accounts/`, caches, and the session secret live |
| `LOCALE` | region default | Language for class/race names, e.g. `de_DE` |
| `TRUST_PROXY` | `loopback, uniquelocal` | Who may set `X-Forwarded-*` (cloudflared on localhost or the Docker network) |
| `SESSION_SECRET` | auto | Generated into `data/.session-secret` if unset |

## Health checks

`GET /api/health` returns the site's own self-check as compact JSON, read from memory (the report is rebuilt
after every poll cycle, so it costs nothing to call):

```json
{ "status": "ok", "lastCheckedAt": "2026-12-02T02:15:56.978Z", "failing": [] }
```

`status` is `ok`, `warn` or `fail`. Each `failing` entry has a short `name`, a `level`, the endpoint or source
(`source`, paths only) and the `value` seen. It holds counts, paths and field names only, never player names,
hostnames or secrets. The checks (`src/health.js`) watch the responses the poller and panel already fetch:
failing Blizzard calls and rejected credentials, quota use, new or missing profile and equipment fields,
response shapes (profile, equipment, talents, statistics, quests), the static data build, talent tree changes,
the Wowhead item level source (one tooltip request a day), poll and guild sync age, roster and profile
coverage, leaderboard and attunement sanity, and sudden drops in the guild totals. Changes (a new field, a new
build, a changed talent tree) stay listed for 48 hours and then become the new baseline. State lives in
`data/health.json`. `npm run test:health` runs the unit checks.

## Layout tests

`npm run test:layout` opens every tab in a headless browser at ten window sizes and fails on layout
mistakes, so things like tabs drawn under the header cards, a long race name pushing roster columns out
of line, or a header card (the raid countdown, the sign-in button, the "Updated" pill) going missing,
are caught before a push. It needs Chrome (or Chromium) and `npm install` (the only dev
dependency is `playwright-core`). No browser installed? Set `LAYOUT_BROWSER=/path/to/chrome`, or run
`npx playwright-core install chromium`. Contributors and agents: see [AGENTS.md](AGENTS.md) before
touching the screenshot baselines.

It starts the real server on a free port with synthetic data in a temporary folder (`tests/layout/fixtures.js`):
50+ characters, every class, both factions, names, nicknames, race names and guild ranks at the longest
lengths the site accepts, level 60s with and without Onyxia attunement, and a spread of Pre-BiS values.
The Gear and Planning tabs read the frozen catalogs in `tests/layout/catalog/`, not the live
`src/bis-lists.json` and `public/planner-data.json`, so a BiS data refresh does not move the screenshots.
Polling is switched off (`tests/layout/no-poll.js`), so nothing reaches Blizzard and no secrets are needed.
Your own `data/` folder is never touched.

Window sizes: 390x844, 768x1024, 900x900, 1024x768, 1100x800, 1200x800, 1300x800, 1500x900, 1915x937 and
1920x1080. Pages: Roster, Activity, Stats, Gear, Planning, Shame and Milestones (only where the tab is shown,
since the wide layout turns those two into header cards), the character panel's Talents tab for a two-spec and a
one-spec character (`talents-dual`, `talents-single`; made-up talent trees from the fixtures), the roster and the
Profile view signed in through a mocked Battle.net (`signed-in-roster`, `signed-in-profile`), plus `/admin` through a
test login. The clock is frozen at 2026-12-02 17:00 UTC so the raid countdown and "Updated … ago" stay
still for screenshots. That instant is still before the raids open, so the shots show the opening
countdown; the weekly reset is checked on the same page afterwards and does not change the shots. Checks:

| Check | Fails when |
|---|---|
| `overlap`, `viewport` | the title, banner, tab bar, tabs, header cards, side panels or content cards overlap each other, or stick out of the window |
| `tab-label` | a tab's label wraps onto more than one line (the active tab should stay a single-line pill) |
| `raid-countdown` | the card is not counting down to the opening while raids are still ahead, or (once they have opened) to the weekly reset, including rolling a passed reset forward one week |
| `page-overflow` | the page scrolls sideways (the message names the widest elements) |
| `column-misaligned` | a roster column's left edge (right edge on phones) differs from the usual position by more than 2px in some rows, or in the header row |
| `text-overflow`, `text-clipped` | text spills out of its box, or is cut off without an ellipsis (a scrollable box and the heat map's hour labels are fine) |
| `side-panel-scroll` | the left or right side panel (or a header card) scrolls at 1920x1080 or 1915x937 |
| `talents-panel` | the Talents tab lacks the "Active spec" / "Inactive spec" labels, spec name or point split, draws the wrong number of trees, sticks out of the panel, or (two specs, 1920x1080 and 1915x937) needs scrolling |
| `sign-in` | signed out, there is no "Sign in" button beside the "Updated" pill; signed in, the header still offers it, the wrong roster rows are marked **You**, or the Profile view lists the wrong number of characters |
| `poll-status` | the "Updated" pill changes width, or the sign-in / character button beside it moves, when the timer text changes (just now, minutes, hours, the next-check countdown, "checking Blizzard", and similar) |
| `required` | a key element is missing, hidden, zero-size, or off-screen at a size where it should show (the raid countdown, the "Updated" pill, the sign-in button, the tab bar, the GitHub / Shame / Milestones cards, roster rows and medals, the Planning body, talent trees, the admin Visitors panel, and the rest of the per-tab list in `tests/layout/page-checks.js`) |
| `visual` | the page at 390×844 or 1915×937 no longer matches the committed screenshot in `tests/layout/baseline/` (a pixel whose channels differ by more than 96, and more than 0.45% of pixels do). The message names the page, the size, how many pixels changed, and where the diff image was saved |
| `console-error` | the browser logs an error, a script throws, or a same-site request returns 4xx/5xx |

Failures are listed per page and window size, with a pass/fail table at the end. A screenshot with the
offending elements outlined in red is saved to `tests/layout/failures/` (git-ignored). The exit code is 1 when
anything fails. Useful options (after `--`):

```bash
npm run test:layout -- --widths 1500,390 --tabs roster,gear   # a subset
npm run test:layout -- --no-admin                             # skip /admin
npm run test:layout -- --url http://127.0.0.1:3000            # an already running server (skips fixtures and /admin)
npm run test:layout -- --keep                                 # keep the temporary data folder
npm run test:layout:update-baselines                           # rewrite screenshots in the pinned image
```

Visual baselines are viewport screenshots of each tab at 390×844 and 1915×937, taken against the fixture
data with a frozen clock and `en-US` / `America/New_York`. CI and `npm run test:layout:update-baselines`
both render them in `tests/layout/pinned.sh` (Playwright image `mcr.microsoft.com/playwright:v1.65.2-noble`,
digest pinned in that script, with the vendored Inter and Cinzel files in `tests/layout/fonts/`). Do not
regenerate the PNGs with a local browser. Update them only for an intentional UI change, in the same commit
as that change. A BiS catalog refresh is not a reason to update them. The required-elements check still
fails if something is missing even when a baseline has been updated. Without Docker, run the Layout tests
workflow manually with "Regenerate visual baselines" and download the `layout-baselines` artifact; that job
does not commit.

Inter and Cinzel are the vendored files in `tests/layout/fonts/` (the Google stylesheet is not used),
because the font files change text widths. If they do not load, a host run says so and skips the visual
check (`LAYOUT_FONTS=0` forces the fallback fonts); a pinned run fails that check instead. Character images
are replaced with a 1px picture, so runs work offline. A full run takes about a minute once the image is
local. `.github/workflows/layout-tests.yml` runs the pinned command on every push and pull request (delete
the file to turn that off). `npm run test:history` and `npm run test:signin` stay outside the image.

When you add a tab or a header element, add its selector to `PUBLIC_GROUPS` in `tests/layout/run.js` so the
overlap check covers it, and to the `required` list in `tests/layout/page-checks.js` so a missing or hidden
element fails the run. Then update the visual baselines.

## Project layout

```
server.js            Express app, routes, security headers
src/config.js        .env loading and validation
src/store.js         JSON-file storage (atomic writes)
src/blizzard.js      OAuth + Forever profile/guild/static API client, response mapping
src/poller.js        Polling loop: guild roster sync, profile refresh, level history, avatars
src/auth.js          Admin password login, signed session cookie, rate limiting
src/bnet-auth.js     Battle.net OAuth 2.0 sign-in: state, token exchange, character matching, session cookie
src/accounts.js      Signed-in accounts and their claimed characters (data/accounts.json), sign-in log (data/accounts/YYYY-MM.json)
src/months.js        UTC-month and admin time-range helpers for the visitor and sign-in logs
src/planning.js      Server-side Planning store (data/planning.json): permanent seen gear, auto-collected slots, manual check-offs
src/stats.js         Activity feed and guild analytics
src/visits.js        Cookieless visitor log (data/visits.json for the current month, data/visits/YYYY-MM.json archives)
src/probe.js         Admin API probe: raw Blizzard responses for one character
src/character.js     Character panel data: fetch, trim and cache gear, stats, talents…
src/talents.js       Talent tree layouts and talent icons from Blizzard's static data
src/raids.js         Raid openings and the weekly reset for the header countdown
src/roles.js         Role guess from talents
src/refresh.js       Background refresh of talents, statistics, completed quests and gear after each logout
src/itemlevel.js     Item level: cached per-item levels (Wowhead Forever tooltips) and the equipped formula
src/leaderboards.js  Guild leaderboards from in-game statistics
src/library.js       The 40 library books' quest IDs (Bookworms board)
src/attunement.js    Raid attunement quest chains (Onyxia's Lair) and progress
src/health.js        Self-checks behind GET /api/health
src/gear.js          Gear tab: worn gear vs the spec's PvE BiS list (src/bis-lists.json, scripts/update-bis-data.py)
scripts/             BiS refresh & scoring pipeline (update-bis-data.py, bis_daily.py, compare-wowhead-bis.py)
public/              index.html, admin.html, styles.css, *.js, planner-data.json (scripts/update-bis-data.py)
tests/layout/        Layout tests (npm run test:layout): fixtures, frozen BiS catalogs, pinned browser, baselines
tests/health.js      Unit checks for the health report (npm run test:health)
tests/signin.js      Sign-in checks against a mocked Battle.net (npm run test:signin; tests/mock-bnet.js)
tests/history.js     Visitor and sign-in log archives, migration and retention (npm run test:history)
.github/workflows/   Optional CI: layout tests on push and pull requests
Dockerfile, docker-compose.yml, deploy/  Hosting (deploy/auto-update.sh: redeploy on push)
```

## API endpoints

Public: `GET /api/players`, `GET /api/site`, `GET /api/characters/:slug` (character panel), `GET /api/stats`, `GET /api/activity`,
`GET /api/gear` (Gear tab), `GET /api/planning` (Planning tab), `GET /api/auth/bnet/{login,callback}` (`login?return=<tab>`),
`GET /api/me` (also `/api/auth/bnet/me`: who is signed in), `POST /api/auth/bnet/logout`, `GET /healthz`, `GET /api/health` (self-checks)

Signed in with Battle.net (+ `X-Requested-With: fetch`): `GET /api/me/profile`, `PATCH /api/me/characters/:slug`
(`nickname`, `roleOverride`, `specOverride` for your own characters; 409 when an admin set it), `PUT /api/me/main` (`{ slug }`)

Guild member (Battle.net sign-in or Admin cookie + `X-Requested-With: fetch`): `POST /api/planning/collected` (batch save gear check-offs)

Admin (session cookie + `X-Requested-With: fetch` header on writes): `POST /api/admin/login`, `POST /api/admin/logout`,
`GET /api/admin/status`, `GET|POST /api/admin/players`, `POST /api/admin/players/bulk`,
`PATCH|DELETE /api/admin/players/:id` (PATCH accepts `note`, `nickname`, `region`, `hidden`, `specOverride`, `roleOverride`), `POST /api/admin/players/:id/refresh`,
`POST /api/admin/refresh-all`, `GET|PUT|DELETE /api/admin/guild`, `PATCH /api/admin/guild/ranks`,
`GET|DELETE /api/admin/visits` (`?range=24h|7d|30d|90d|1y|all|YYYY-MM&mine=1&tz=<minutes>`; includes `signins` and `months`), `PUT /api/admin/visits/labels`,
`POST /api/admin/probe` (`{ slug, region }`: raw responses from every character endpoint, plus item data and icons for the equipped gear)

Upgrading from the first version needs no migration: the existing `players.json` is read as is.

## Credits

The Gear and Planning tabs' BiS lists, enchant data, and gear matching come from the
[gear collection tracker](https://github.com/goramu-deadhand/gear-collection-tracker), used under its MIT license:

> Copyright (c) 2026 goramu-deadhand
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation
> the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
> to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions
> of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
> TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
> THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
> CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
> DEALINGS IN THE SOFTWARE.

## Blizzard terms

Data comes from the Blizzard API and is subject to the Blizzard Developer API Terms of Use
(linked from <https://develop.battle.net>).
Don't put API data behind a paywall, and remove a player's data if they ask you to.
