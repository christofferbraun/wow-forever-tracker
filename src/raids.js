'use strict';

/**
 * Raid openings and the weekly reset for the header countdown.
 * Opening times are ISO 8601 UTC, per region. Edit and redeploy when Blizzard announces changes.
 * Before the last opening the card counts down to it; after that it stays up and counts down
 * to the weekly reset, then rolls to the next week.
 *
 * Reset instants are fixed UTC times so daylight saving cannot move them. Blizzard,
 * "World of Warcraft: Forever Raids Now Live!" (2026-12-09):
 *   us  Tuesday    15:00 UTC   North America/LatAm, 7:00 AM PST
 *   eu  Wednesday  04:00 UTC   5:00 AM CET
 *   kr  Wednesday  23:00 UTC   Thursday 8:00 AM KST (UTC+9, no DST)
 *   tw  Wednesday  23:00 UTC   Thursday 7:00 AM CST (Asia/Taipei, UTC+8, no DST)
 */
// Blizzard confirmed December 9, 2026 for all three (news posts of 2026-09-12, 2026-10-20, 2026-11-04)
// but not the hour. 23:00 UTC (3 PM PST, midnight CET) is Wowhead's "Forever Global Raid Launch" timer
// and matches the game's global launch time, so it's marked unconfirmed.
const TIME_NOTE = 'Date confirmed by Blizzard; time not announced yet (3 PM PST per Wowhead, like the launch).';
const DEC9 = '2026-12-09T23:00:00Z';
const RAIDS = [
  { name: 'The Barrow Deeps', size: 10, opens: { us: DEC9, eu: DEC9 }, note: TIME_NOTE },
  { name: 'Hyjal Summit', size: 20, opens: { us: DEC9, eu: DEC9 }, note: TIME_NOTE },
  { name: "Onyxia's Lair", size: 40, opens: { us: DEC9, eu: DEC9 }, note: TIME_NOTE },
];

/** [{ name, size, at }] for a region (falls back to the US time if a region has none). */
function raidsFor(region) {
  return RAIDS.map((r) => {
    const iso = r.opens[region] || r.opens.us;
    const at = Date.parse(iso);
    return Number.isFinite(at) ? { name: r.name, size: r.size, at, note: r.note || null } : null;
  }).filter(Boolean).sort((a, b) => a.at - b.at);
}

const WEEK_MS = 7 * 24 * 3600 * 1000;
// weekday: 0 Sunday … 6 Saturday, UTC. Korea and Taiwan share one UTC instant.
const RESETS = {
  us: { weekday: 2, hour: 15, minute: 0 },
  eu: { weekday: 3, hour: 4, minute: 0 },
  kr: { weekday: 3, hour: 23, minute: 0 },
  tw: { weekday: 3, hour: 23, minute: 0 },
};

/**
 * The next weekly reset after `now` for a region (unknown regions use the US reset).
 * Always strictly after `now`, so a page loaded on the reset instant rolls to the following week.
 */
function nextWeeklyReset(region, now) {
  const spec = RESETS[region] || RESETS.us;
  const t = Number.isFinite(now) ? now : Date.now();
  const d = new Date(t);
  const daysAhead = (spec.weekday - d.getUTCDay() + 7) % 7;
  let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysAhead, spec.hour, spec.minute, 0, 0);
  if (at <= t) at += WEEK_MS;
  return at;
}

module.exports = { RAIDS, raidsFor, nextWeeklyReset, RESETS, WEEK_MS };
