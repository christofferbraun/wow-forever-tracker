'use strict';

/**
 * Tank / Healer / DPS guess from both talent specs (active and off-spec), worn gear, and
 * the Gear tab's BiS-list match. The talent splits and gear are kept current by the
 * background refresher (src/refresh.js); /specializations already returns both specs,
 * and /equipment already includes the item stats used here.
 *
 * Prefer the active talent spec. Gear (and an admin spec override) can flip the primary
 * role, e.g. a Restoration Druid who logged out in Balance talents but is wearing healing
 * gear. A second talent spec with a different role is shown as a hybrid, e.g. "Healer/DPS".
 * An admin role override, if set, always wins.
 */

const { roleFit } = require('./gear');

const MIN_LEVEL = 30;
const ROLE_NAMES = { tank: 'Tank', healer: 'Healer', dps: 'DPS' };
const ROLE_OVERRIDE_OPTIONS = [
  { key: 'tank', label: 'Tank' },
  { key: 'healer', label: 'Healer' },
  { key: 'dps', label: 'DPS' },
  { key: 'tank/healer', label: 'Tank/Healer' },
  { key: 'healer/tank', label: 'Healer/Tank' },
  { key: 'tank/dps', label: 'Tank/DPS' },
  { key: 'dps/tank', label: 'DPS/Tank' },
  { key: 'healer/dps', label: 'Healer/DPS' },
  { key: 'dps/healer', label: 'DPS/Healer' },
];
const CAN = {
  warrior: ['tank', 'dps'], paladin: ['tank', 'healer', 'dps'], hunter: ['dps'], rogue: ['dps'],
  priest: ['healer', 'dps'], shaman: ['healer', 'dps'], mage: ['dps'], warlock: ['dps'],
  druid: ['tank', 'healer', 'dps'],
};

function treeRoles(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('protection')) return { tank: 1 };
  if (n.includes('holy') || n.includes('discipline') || n.includes('restoration')) return { healer: 1 };
  if (n.includes('feral')) return { tank: 0.5, dps: 0.5 };
  return { dps: 1 };
}

function pointsOf(trees) {
  return (trees || []).reduce((s, t) => s + (t.points || 0), 0);
}

/** Dominant role(s) of one talent group. Feral-heavy groups are flagged so gear can pick tank vs DPS. */
function fromTrees(trees, level) {
  if (!Array.isArray(trees) || (level ?? 0) < MIN_LEVEL) return null;
  const spent = trees.filter((t) => t && t.points > 0);
  const total = pointsOf(spent);
  if (total < 5) return null;
  const score = { tank: 0, healer: 0, dps: 0 };
  for (const t of spent) for (const [role, w] of Object.entries(treeRoles(t.name))) score[role] += t.points * w;
  const [first, second] = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const hybrid = second[1] >= 10 && second[1] >= first[1] * 0.5;
  const top = spent.slice().sort((a, b) => b.points - a.points)[0];
  const feral = String(top?.name || '').toLowerCase().includes('feral') && (top.points / total) >= 0.45;
  return {
    primary: first[0],
    secondary: hybrid ? second[0] : null,
    feral,
    score,
  };
}

function splitOf(trees) {
  return (trees || []).filter((t) => t.points > 0)
    .sort((a, b) => b.points - a.points)
    .map((t) => `${t.name} ${t.points}`).join(' / ');
}

/** Compact equipment signals → a role lean, or null when the gear is inconclusive. */
function gearLean(st, fits, className) {
  if (!st) return null;
  const allowed = CAN[String(className || '').toLowerCase()] || ['tank', 'healer', 'dps'];
  const heal = 4 * (st.heal || 0) + 3 * (st.mp5 || 0) + ((st.heal || 0) >= 40 ? 0.3 * (st.spi || 0) : 0);
  const tank = 5 * (st.def || 0) + (st.shield ? 40 : 0) + 0.8 * (st.arm || 0) + 0.15 * (st.sta || 0);
  const dps = 1.2 * (st.melee || 0) + 2 * (st.sd || 0) + ((st.heal || 0) < 60 ? 0.5 * (st.sp || 0) : 0.15 * (st.sp || 0));
  // BiS-list match is a tie-break, not the whole score: a few off-list pieces still leave a signal.
  const bis = fits || { tank: 0, healer: 0, dps: 0 };
  const score = {
    healer: heal + 8 * (bis.healer || 0),
    tank: tank + 8 * (bis.tank || 0),
    dps: dps + 8 * (bis.dps || 0),
  };
  const strong = {
    healer: (st.heal || 0) >= 60 || ((st.heal || 0) >= 40 && (st.heal || 0) > (st.sd || 0)),
    tank: Boolean(st.shield) || (st.def || 0) >= 15 || (st.arm || 0) >= 150,
    dps: (st.melee || 0) >= 80 || (st.sd || 0) >= 40,
  };
  const ranked = allowed.map((r) => [r, score[r]]).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best || best[1] < 30) return { role: null, score, strong };
  const clear = strong[best[0]] && (best[1] >= (second?.[1] || 0) * 1.15 || (strong[best[0]] && !strong[second?.[0]]));
  return { role: clear ? best[0] : null, score, strong, mixed: strong[best[0]] && strong[second?.[0]] };
}

/** Role implied by an admin BiS-spec override ("druid:restoration" → healer). */
function roleOfSpec(key) {
  const spec = String(key || '').split(':')[1] || '';
  if (spec === 'protection' || spec === 'feral_tank') return 'tank';
  if (spec === 'holy' || spec === 'discipline' || spec === 'restoration') return 'healer';
  return spec ? 'dps' : null;
}

function parseOverride(value) {
  const key = String(value || '').toLowerCase();
  return ROLE_OVERRIDE_OPTIONS.some((o) => o.key === key) ? key : null;
}

function result(primary, secondary, split, from) {
  if (!primary) return null;
  if (secondary === primary) secondary = null;
  return {
    primary,
    secondary: secondary || null,
    label: secondary ? `${ROLE_NAMES[primary]}/${ROLE_NAMES[secondary]}` : ROLE_NAMES[primary],
    split,
    from,
  };
}

/**
 * Role guess for a stored player. `data` is the merged profile (level, className).
 * Old call shape guessRole(trees, level) is still accepted for anything that only has the active trees.
 */
function guessRole(p, data) {
  // Back-compat: guessRole(trees, level)
  if (Array.isArray(p)) return guessRole({ talentInfo: { trees: p } }, { level: data });

  const level = data?.level ?? p.data?.level;
  const className = data?.className ?? p.data?.className;
  if ((level ?? 0) < MIN_LEVEL) return null;

  const sets = Array.isArray(p.talentInfo?.sets) && p.talentInfo.sets.length
    ? p.talentInfo.sets
    : (p.talentInfo?.trees ? [{ active: true, trees: p.talentInfo.trees }] : []);
  const active = sets.find((g) => g.active) || sets[0];
  const inactive = sets.find((g) => g !== active && pointsOf(g.trees) >= 5);
  const activeGuess = fromTrees(active?.trees, level);
  const offGuess = fromTrees(inactive?.trees, level);
  const activeSplit = splitOf(active?.trees);
  const offSplit = inactive ? splitOf(inactive.trees) : '';
  const split = offSplit ? `${activeSplit || '—'} (off: ${offSplit})` : (activeSplit || '');

  const over = parseOverride(p.roleOverride);
  if (over) {
    const [primary, secondary] = over.split('/');
    return result(primary, secondary, split, 'admin');
  }

  const implied = roleOfSpec(p.specOverride);
  let fits = null;
  try { fits = roleFit(p); } catch { /* gear lists missing in tests */ }
  const lean = gearLean(p.gearInfo?.st, fits, className);

  const activeRole = activeGuess?.primary || null;
  const offRole = offGuess?.primary && offGuess.primary !== activeRole ? offGuess.primary : null;
  const can = (r) => r && (CAN[String(className || '').toLowerCase()] || []).includes(r);
  const gearRole = can(lean?.role) ? lean.role : null;

  let primary = null;
  let secondary = null;

  if (implied && can(implied)) {
    primary = implied;
    secondary = [gearRole, activeRole, offRole].find((r) => r && r !== primary) || null;
  } else if (activeGuess?.feral && !offRole) {
    // One Feral tree (bear and cat share it): gear, then the BiS-list match, picks tank vs DPS.
    if (gearRole === 'tank' || gearRole === 'dps') primary = gearRole;
    else if (lean?.mixed && (lean.strong.tank || lean.strong.dps)) {
      primary = (fits?.tank || 0) >= (fits?.dps || 0) ? 'tank' : 'dps';
      secondary = primary === 'tank' ? 'dps' : 'tank';
    } else {
      primary = activeRole;
      secondary = activeGuess.secondary && activeGuess.secondary !== primary ? activeGuess.secondary : null;
    }
    if (!secondary && activeGuess.secondary === 'healer' && primary !== 'healer') secondary = 'healer';
  } else if (offRole) {
    // Two talent specs that mean different roles: gear can swap which one is primary.
    if (gearRole === offRole || gearRole === activeRole) primary = gearRole;
    else primary = activeRole;
    secondary = primary === activeRole ? offRole : activeRole;
  } else if (gearRole && gearRole !== activeRole && lean?.strong?.[gearRole] && !lean.strong[activeRole]) {
    // Strong gear in a role the active talents don't advertise (e.g. Resto gear, Balance talents, off-spec not stored yet).
    primary = gearRole;
    secondary = activeRole;
  } else {
    primary = activeRole;
    secondary = activeGuess?.secondary || null;
  }

  if (!primary) return null;
  return result(primary, secondary, split, 'auto');
}

module.exports = { guessRole, MIN_LEVEL, ROLE_OVERRIDE_OPTIONS, roleOfSpec, parseOverride };
