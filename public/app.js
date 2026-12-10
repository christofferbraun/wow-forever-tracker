'use strict';

(() => {
  const { h, ago, itemLevelText, countdown, fullDate, api, classColor, displayName, avatar, levelCell, feedItem, condenseFeed, nameTag, roleBadge, MAX_LEVEL } = window.WF;

  const $ = (id) => document.getElementById(id);
  const PAGE = 150;
  const state = {
    players: [], guild: null, poll: null, serverOffset: 0,
    search: '', sort: 'level', minLevel: 0, rank: '', role: '', limit: PAGE,
  };

  try {
    state.sort = localStorage.getItem('wf-sort') || 'level';
    state.minLevel = Number(localStorage.getItem('wf-min-level')) || 0;
  } catch { /* storage unavailable */ }
  $('min-level').value = String(state.minLevel);

  const now = () => Date.now() + state.serverOffset;
  const rankOf = (p) => (p.rank == null ? 999 : p.rank);
  // The level sort orders level 60s by item level; their item level is tinted to show it.
  const SUBSORT_TIP = 'Level 60s are ordered by item level, then epic and rare count';
  const PREBIS_TIP = "Slots wearing this spec's BiS piece or a ranked alternative on the Gear tab list";
  const DING_ONY_TIP = 'Last level-up for characters under 60; Onyxia attunement for level 60s';

  function byName(a, b) {
    return displayName(a).localeCompare(displayName(b));
  }

  function onyxiaOf(p) {
    return (p.attunements || []).find((a) => a.key === 'onyxia') || null;
  }

  /** Last ding for under-60s; Onyxia attunement yes/no at 60. */
  function dingOrOny(p) {
    if ((p.data?.level ?? 0) >= MAX_LEVEL) {
      const a = onyxiaOf(p);
      if (!a) {
        const why = p.attunements == null
          ? (p.data?.factionType === 'ALLIANCE' ? 'Onyxia attunement is only tracked for Horde' : 'Onyxia attunement not checked yet')
          : 'Onyxia attunement not checked yet';
        return { kind: 'ony', attuned: null, text: '—', title: why };
      }
      if (a.attuned) return { kind: 'ony', attuned: true, text: 'Yes', title: `Attuned for ${a.raid}` };
      const progress = `${a.done} of ${a.of} quests done`;
      return { kind: 'ony', attuned: false, text: 'No', title: a.next ? `Onyxia attunement: ${progress} · next: ${a.next}` : `Onyxia attunement: ${progress}` };
    }
    if (!p.lastDingAt) return { kind: 'ding', attuned: null, text: '—', title: null };
    return { kind: 'ding', attuned: null, text: ago(p.lastDingAt, now()), title: `Last level-up: ${fullDate(p.lastDingAt)}` };
  }

  function prebisTip(v) {
    if (!v) return 'Under 50 or no BiS list for this character';
    return `${v.have}/${v.of} slots BiS or listed alternative, ${v.bis} BiS`;
  }

  function onyScore(p) {
    const a = onyxiaOf(p);
    return a?.attuned ? 2 : a ? 1 : 0;
  }
  const ilvlKey = (p) => state.sort === 'level' && p.data?.level === MAX_LEVEL;
  const ilvlOf = (p) => p.data?.itemLevelExact ?? p.data?.itemLevel ?? -1;

  /**
   * Guild roster medals: gold, silver and bronze for the top item levels.
   *
   * medalMetric(p) is the ranking value. Change only this function if the
   * ranking criterion switches later. Characters
   * outside the guild, and those with no value, are skipped. Equal values
   * share a medal. Places are dense: the next distinct value gets the next
   * medal, so two people tied for first both get gold and the next gets silver.
   */
  function medalMetric(p) {
    const v = p.data?.itemLevelExact ?? p.data?.itemLevel;
    return v == null || Number.isNaN(Number(v)) ? null : Number(v);
  }
  const MEDAL_NAMES = { 1: 'gold', 2: 'silver', 3: 'bronze' };
  function guildRosterMedals(players) {
    const scored = [];
    for (const p of players) {
      if (!p.inGuild) continue;
      const value = medalMetric(p);
      if (value == null) continue;
      scored.push({ id: p.id, value });
    }
    const unique = [...new Set(scored.map((s) => s.value))].sort((a, b) => b - a);
    const placeOf = new Map(unique.slice(0, 3).map((v, i) => [v, i + 1]));
    const out = new Map();
    for (const { id, value } of scored) {
      const place = placeOf.get(value);
      if (place) out.set(id, { place, name: MEDAL_NAMES[place], value });
    }
    return out;
  }
  function portrait(p, medals) {
    const medal = medals.get(p.id);
    const tip = medal ? `#${medal.place} item level in the guild (${itemLevelText({ itemLevelExact: medal.value })})` : null;
    const wrap = h(`div.portrait${medal ? `.medal.medal-${medal.name}` : ''}`, medal ? { title: tip, 'aria-label': tip } : null);
    wrap.append(avatar(p));
    if (medal) wrap.append(h('span.medal-mark', { 'aria-hidden': 'true' }, String(medal.place)));
    return wrap;
  }
  // Equal item levels: more epics, then more rares, first; unknown gear quality sorts last.
  const byQuality = (a, b) => (b.data?.gearQuality?.epic ?? -1) - (a.data?.gearQuality?.epic ?? -1)
    || (b.data?.gearQuality?.rare ?? -1) - (a.data?.gearQuality?.rare ?? -1);

  const sorters = {
    // Level 60s are ordered by item level (unrounded) within the level, then by epic and rare count.
    level: (a, b) => (b.data?.level ?? -1) - (a.data?.level ?? -1)
      || (a.data?.level === MAX_LEVEL ? ilvlOf(b) - ilvlOf(a) || byQuality(a, b) : 0)
      || (b.data?.experience ?? 0) - (a.data?.experience ?? 0) || displayName(a).localeCompare(displayName(b)),
    rank: (a, b) => rankOf(a) - rankOf(b) || sorters.level(a, b),
    name: byName,
    class: (a, b) => (a.data?.className || '~').localeCompare(b.data?.className || '~') || sorters.level(a, b),
    ilvl: (a, b) => ilvlOf(b) - ilvlOf(a),
    login: (a, b) => (b.data?.lastLogin ?? 0) - (a.data?.lastLogin ?? 0),
    prebis: (a, b) => {
      const av = a.prebis?.pct, bv = b.prebis?.pct;
      if (av == null && bv == null) return byName(a, b);
      if (av == null) return 1;
      if (bv == null) return -1;
      return bv - av || b.prebis.bis - a.prebis.bis || b.prebis.have - a.prebis.have || byName(a, b);
    },
    ding: (a, b) => {
      const a60 = (a.data?.level ?? 0) >= MAX_LEVEL;
      const b60 = (b.data?.level ?? 0) >= MAX_LEVEL;
      if (a60 !== b60) return a60 ? -1 : 1;
      if (a60) return onyScore(b) - onyScore(a) || byName(a, b);
      return (b.lastDingAt ?? 0) - (a.lastDingAt ?? 0) || byName(a, b);
    },
    role: (a, b) => (a.role?.label || '~').localeCompare(b.role?.label || '~') || sorters.level(a, b),
  };

  // Role buckets for the Roles card / chips: hybrids are their own bucket.
  const ROLE_BUCKETS = [['tank', 'Tanks'], ['healer', 'Healers'], ['dps', 'DPS'], ['hybrid', 'Hybrids']];
  const roleBucket = (p) => (p.role ? (p.role.secondary ? 'hybrid' : p.role.primary) : null);

  function matches(p, q) {
    if ((p.data?.level ?? 0) < state.minLevel) return false;
    if (state.rank !== '' && String(p.rank) !== state.rank) return false;
    if (state.role && roleBucket(p) !== state.role) return false;
    if (!q) return true;
    const d = p.data || {};
    return [displayName(p), p.nickname, p.note, d.guild, d.className, d.raceName, d.faction, d.ruleset, p.region, p.rankName, p.role?.label]
      .some((v) => v && String(v).toLowerCase().includes(q));
  }

  function renderGuild() {
    const g = state.guild;
    const banner = $('guild-banner');
    banner.hidden = !g;

    // Rank sort + filter only make sense with a guild.
    const sortSel = $('sort');
    const rankOpt = sortSel.querySelector('option[value="rank"]');
    if (g && !rankOpt) sortSel.insertBefore(h('option', { value: 'rank' }, 'Guild rank'), sortSel.options[1]);
    if (!g && rankOpt) rankOpt.remove();
    if (!sorters[state.sort] || (state.sort === 'rank' && !g)) state.sort = 'level';
    sortSel.value = state.sort;

    $('rank-filter-wrap').hidden = !g || !g.ranks.length;
    if (!g) return;

    const sel = $('rank-filter');
    const current = sel.value;
    sel.replaceChildren(h('option', { value: '' }, 'All'), ...g.ranks.map((r) => h('option', { value: String(r.rank) }, r.name)));
    sel.value = g.ranks.some((r) => String(r.rank) === current) ? current : '';
    state.rank = sel.value;

    const t = (g.factionType || g.faction || '').toLowerCase();
    const crest = t.includes('alliance') ? 'alliance' : t.includes('horde') ? 'horde' : 'neutral';
    const bits = [g.faction, g.ruleset, g.region?.toUpperCase(), g.memberCount != null ? `${g.memberCount} members` : null].filter(Boolean);
    banner.replaceChildren(
      h(`span.crest.${crest}`, { 'aria-hidden': 'true' }),
      h('span.guild-name', `<${g.name}>`),
      h('span.guild-meta', bits.join(' · ')),
    );
  }

  function renderStats() {
    const known = state.players.filter((p) => p.data?.level != null);
    const levels = known.map((p) => p.data.level);
    const avg = levels.length ? (levels.reduce((a, b) => a + b, 0) / levels.length).toFixed(1) : '—';
    const capped = levels.filter((l) => l >= MAX_LEVEL).length;
    const top = known.slice().sort(sorters.level)[0];
    const dingsToday = state.players.reduce((s, p) => s + (p.levelsToday || 0), 0);
    // Onyxia's Lair attunement (from completed quests); hidden until any character has been checked.
    const ony = state.players.some((p) => p.attunements) ? state.players.filter((p) => p.attunements?.[0]?.attuned).length : null;

    const stat = (label, value, sub) => h('div.stat', h('span.stat-val', value), h('span.stat-label', label), sub ? h('span.stat-sub', sub) : null);
    $('stats').replaceChildren(...[
      stat(state.guild ? 'Characters' : 'Adventurers', String(state.players.length)),
      stat('Average level', String(avg)),
      stat(`At level ${MAX_LEVEL}`, String(capped)),
      stat('Levels today', String(dingsToday)),
      ony != null ? stat('Attuned for Onyxia', String(ony), `of ${capped} at ${MAX_LEVEL}`) : null,
      stat('Leading', top ? String(top.data.level) : '—', top ? displayName(top) + (top.nickname ? ` (${top.nickname})` : '') : null),
    ].filter(Boolean));

    // Class mix (respects the level filter so "who's at 60" is easy to see).
    const counts = new Map();
    for (const p of state.players) {
      if (!p.data?.className || (p.data.level ?? 0) < state.minLevel) continue;
      const c = counts.get(p.data.className) || { n: 0, color: classColor(p.data) };
      c.n++;
      counts.set(p.data.className, c);
    }
    const chips = [...counts.entries()].sort((a, b) => b[1].n - a[1].n).map(([name, c]) =>
      h('button.chip', { type: 'button', style: c.color ? { '--class': c.color } : null, title: `Show ${name}s`, onclick: () => { $('search').value = name; state.search = name; state.limit = PAGE; renderRows(); } },
        h('span.chip-dot', { 'aria-hidden': 'true' }), name, h('b', String(c.n))));
    $('class-mix').replaceChildren(...chips);
    $('class-mix').hidden = chips.length < 2;

    renderOverview({ known, levels, avg, capped, top, dingsToday, ony });
    renderClassList(counts);
    renderRoles();
  }

  /** Tank / Healer / DPS / Hybrid counts (level filter applies); click to filter the roster. */
  function renderRoles() {
    const shown = state.players.filter((p) => (p.data?.level ?? 0) >= state.minLevel);
    const counts = Object.fromEntries(ROLE_BUCKETS.map(([k]) => [k, 0]));
    const hybrids = new Map();
    for (const p of shown) {
      const b = roleBucket(p);
      if (!b) continue;
      counts[b]++;
      if (b === 'hybrid') hybrids.set(p.role.label, (hybrids.get(p.role.label) || 0) + 1);
    }
    const eligible = shown.filter((p) => (p.data?.level ?? 0) >= 30);
    const unknown = eligible.filter((p) => !p.role).length;
    const low = shown.length - eligible.length;
    const known = ROLE_BUCKETS.reduce((s, [k]) => s + counts[k], 0);

    const toggle = (k) => { state.role = state.role === k ? '' : k; state.limit = PAGE; renderRows(); renderRoles(); };
    const tip = (k, label) => (k === 'hybrid' && hybrids.size
      ? [...hybrids].map(([l, n]) => `${l}: ${n}`).join('\n')
      : `Show only ${label.toLowerCase()}`);
    $('role-tiles').replaceChildren(...ROLE_BUCKETS.map(([k, label]) => h('button.role-tile', {
      type: 'button', 'aria-pressed': state.role === k ? 'true' : 'false', title: state.role === k ? 'Show everyone' : tip(k, label), onclick: () => toggle(k),
    }, h(`span.role-icon.r-${k}`, { 'aria-hidden': 'true' }), h('b', String(counts[k])), h('span', label))));
    const notes = [];
    if (low) notes.push(`${low} under level 30`);
    if (unknown) notes.push(`${unknown} not checked yet`);
    $('role-card-sub').textContent = state.minLevel ? `Level ${state.minLevel}+` : 'From talents';
    $('role-foot').textContent = notes.join(' · ');
    $('role-foot').hidden = !notes.length;

    // Narrow layouts: the same as chips under the class chips.
    $('role-mix').replaceChildren(...ROLE_BUCKETS.filter(([k]) => counts[k] || state.role === k).map(([k, label]) =>
      h('button.chip.role-chip', { type: 'button', 'aria-pressed': state.role === k ? 'true' : 'false', onclick: () => toggle(k) },
        h(`span.role-icon.r-${k}`, { 'aria-hidden': 'true' }), label, h('b', String(counts[k])))));
    $('role-mix').hidden = !known;
  }

  /** Wide layout: guild-wide numbers as a label/value list. */
  function renderOverview({ known, levels, avg, capped, top, dingsToday, ony }) {
    const t = now();
    const sorted = levels.slice().sort((a, b) => a - b);
    const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
    const loggedIn = (ms) => state.players.filter((p) => p.data?.lastLogin && t - p.data.lastLogin <= ms).length;
    const ilvls = state.players.map((p) => p.data?.itemLevelExact ?? p.data?.itemLevel).filter((v) => v != null);
    const avgIlvl = ilvls.length ? (ilvls.reduce((a, b) => a + b, 0) / ilvls.length).toFixed(2) : null;
    // People: characters grouped by the first word of their nickname ("Travis Mage Alt" -> Travis).
    const nicked = state.players.filter((p) => p.nickname);
    const people = new Set(state.players.map((p) => (p.nickname ? `n:${p.nickname.split(/\s+/)[0].replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()}` : `c:${p.id}`)));
    const week = state.guildWeek;

    // Related numbers share a row ("a / b") so the card stays short enough for the
    // whole left column to fit on a 1080p screen without scrolling.
    const weekTip = week
      ? `Today = last 24 hours. Week: ${week.levelers} character${week.levelers === 1 ? '' : 's'} gained levels${week.days > 0 && week.days < 6.5 ? `; tracking began ${Math.max(1, Math.round(week.days))} day${Math.round(week.days) > 1 ? 's' : ''} ago` : ' in the last 7 days'}`
      : 'Levels gained in the last 24 hours';
    const rows = [
      [state.guild ? 'Characters' : 'Adventurers', String(state.players.length)],
      nicked.length ? ['People', String(people.size), 'Characters grouped by the first word of their nickname'] : null,
      median != null ? ['Avg / median level', `${avg} / ${median}`] : ['Average level', String(avg)],
      [`At level ${MAX_LEVEL} / 50+`, `${capped} / ${levels.filter((l) => l >= 50).length}`],
      week ? ['Levels today / week', `${dingsToday} / ${week.levels}`, weekTip] : ['Levels today', String(dingsToday)],
      ['Played today / week', `${loggedIn(24 * 3600e3)} / ${loggedIn(7 * 24 * 3600e3)}`, 'Characters that logged out in the last 24 hours / 7 days'],
      avgIlvl ? ['Avg item level', avgIlvl] : null,
      ony != null ? ['Attuned for Onyxia', h('span', String(ony), h('span.kv-of', ` of ${capped} at ${MAX_LEVEL}`)), 'Drakefire Amulet: the last quest of the attunement chain is done'] : null,
    ].filter(Boolean);
    $('overview-list').replaceChildren(
      ...rows.flatMap(([k, v, tip]) => [h('dt', { title: tip || null }, k), h('dd', v)]),
      ...(top ? [h('dt', 'Leading'), h('dd.kv-lead', h('b', String(top.data.level)), ' ', nameTag({ ...top.data, name: displayName(top), nickname: '', slug: top.slug }))] : []),
    );
  }

  /** Wide layout: class breakdown as a list with a thin bar; click to filter the roster. */
  function renderClassList(counts) {
    const entries = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]));
    const total = entries.reduce((s, [, c]) => s + c.n, 0);
    const max = Math.max(1, ...entries.map(([, c]) => c.n));
    $('class-card-sub').textContent = state.minLevel ? `Level ${state.minLevel}+` : '';
    $('class-list').replaceChildren(...entries.map(([name, c]) => {
      const active = state.search.trim().toLowerCase() === name.toLowerCase();
      return h('li', h('button.class-row', {
        type: 'button', 'aria-pressed': active ? 'true' : 'false', style: c.color ? { '--class': c.color } : null,
        title: active ? 'Show all classes' : `Show only ${name}s`,
        onclick: () => {
          const next = active ? '' : name;
          $('search').value = next; state.search = next; state.limit = PAGE; renderRows(); renderClassList(counts);
        },
      },
      h('span.class-name', name),
      h('span.class-bar', h('span', { style: { width: `${(c.n / max) * 100}%` } })),
      h('span.class-count', String(c.n)),
      h('span.class-pct', total ? `${Math.round((c.n / total) * 100)}%` : '')));
    }));
  }

  // Battle.net sign-in (account.js): your own characters are highlighted; claimed ones get a tag.
  const isMine = (p) => Boolean(window.WF.account?.isMine(p.slug));
  // Simple Icons "battledotnet" (https://simpleicons.org), CC0. Referential use; Blizzard owns the trademark.
  const BNET_MARK = 'M18.94 8.296C15.9 6.892 11.534 6 7.426 6.332c.206-1.36.714-2.308 1.548-2.508 1.148-.275 2.4.48 3.594 1.854.782.102 1.71.28 2.355.429C12.747 2.013 9.828-.282 7.607.565c-1.688.644-2.553 2.97-2.448 6.094-2.2.468-3.915 1.3-5.013 2.495-.056.065-.181.227-.137.305.034.058.146-.008.194-.04 1.274-.89 2.904-1.373 5.027-1.676.303 3.333 1.713 7.56 4.055 10.952-1.28.502-2.356.536-2.946-.087-.812-.856-.784-2.318-.19-4.04a26.764 26.764 0 0 1-.807-2.254c-2.459 3.934-2.986 7.61-1.143 9.11 1.402 1.14 3.847.725 6.502-.926 1.505 1.672 3.083 2.74 4.667 3.094.084.015.287.043.332-.034.034-.06-.08-.124-.131-.149-1.408-.657-2.64-1.828-3.964-3.515 2.735-1.929 5.691-5.263 7.457-8.988 1.076.86 1.64 1.773 1.398 2.595-.336 1.131-1.615 1.84-3.403 2.185a27.697 27.697 0 0 1-1.548 1.826c4.634.16 8.08-1.22 8.458-3.565.286-1.786-1.295-3.696-4.053-5.17.696-2.139.832-4.04.346-5.588-.029-.08-.106-.27-.196-.27-.068 0-.067.13-.063.187.135 1.547-.263 3.2-1.062 5.19zm-8.533 9.869c-1.96-3.145-3.09-6.849-3.082-10.594 3.702-.124 7.474.748 10.714 2.627-1.743 3.269-4.385 6.1-7.633 7.966h.001z';
  function bnetMark() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'bnet-mark');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', BNET_MARK);
    svg.append(path);
    return svg;
  }
  function claimTag(p) {
    if (isMine(p)) return h('span.claim-tag.you', { title: p.alt ? 'Your character (alt)' : 'Your character' }, p.alt ? 'You · alt' : 'You');
    if (!p.claimed) return null;
    // The checkmark stays only as a transparent strut, so the logo keeps its width, height and line-height.
    const slot = h('span.bnet-slot', { 'aria-hidden': 'true' }, '✓', bnetMark());
    return h('span.claim-tag', { title: p.alt ? 'Claimed by its player (an alt)' : 'Claimed by its player through Battle.net sign-in' }, slot, p.alt ? ' Alt' : null);
  }

  function row(p, i, medals) {
    const d = p.data || {};
    const color = classColor(d);

    const charCell = h('div.char',
      portrait(p, medals),
      h('div.char-text',
        h('a.char-name', { href: `#c/${encodeURIComponent(p.slug)}`, style: color ? { color } : null }, displayName(p)),
        h('span.char-sub',
          claimTag(p),
          p.nickname ? h('span.nick', p.nickname) : null,
          p.inGuild ? h('span.rank-name', p.rankName) : d.guild ? h('span.guild', `<${d.guild}>`) : null,
          p.note ? h('span.note', p.note) : null,
          p.hint ? h('span.pending', p.hint) : null,
        ),
      ),
    );

    return h(`div.row${isMine(p) ? '.mine' : ''}`, { role: 'row', dataset: { status: p.status, profile: p.hasProfile ? '1' : '0', slug: p.slug } },
      h('span.rank', String(i + 1)),
      charCell,
      h('span.c-level', { 'data-label': 'Level' }, levelCell(p)),
      h(p.prebis ? 'span.c-prebis' : 'span.c-prebis.none', { 'data-label': 'Pre-BiS', title: prebisTip(p.prebis) },
        p.prebis ? `${p.prebis.pct}%` : '—'),
      h('span.c-class', { 'data-label': 'Class', style: color ? { color } : null }, d.className || '—'),
      h('span.c-role', { 'data-label': 'Role' }, roleBadge(p.role) || h('span.muted', {
        title: (d.level ?? 0) < 30 ? 'Roles are guessed from talents from level 30' : 'Talents not checked yet',
      }, '—')),
      h('span.c-race', { 'data-label': 'Race', title: d.raceName || null }, d.raceName || '—'),
      h(`span.c-ilvl${ilvlKey(p) ? '.ilvl-key' : ''}`, { 'data-label': 'Item Level', title: ilvlKey(p) ? SUBSORT_TIP : null }, itemLevelText(d) ?? '—'),
      h('span.c-login', { 'data-label': 'Last Login', title: fullDate(d.lastLogin) }, ago(d.lastLogin, now())),
      (function () {
        const cell = dingOrOny(p);
        const cls = cell.kind === 'ony'
          ? `span.c-ding.ony${cell.attuned === true ? '.yes' : cell.attuned === false ? '.no' : '.none'}`
          : (p.lastDingAt ? 'span.c-ding' : 'span.c-ding.none');
        return h(cls, { 'data-label': cell.kind === 'ony' ? 'Onyxia Att' : 'Ding', title: cell.title }, cell.text);
      })(),
      // Phone layout only (hidden on desktop): race + class, and one compact info line.
      h('span.m-rc', { title: [d.raceName, d.className].filter(Boolean).join(' ') || null }, d.raceName || '', d.raceName && d.className ? ' ' : '', d.className ? h('span', { style: color ? { color } : null }, d.className) : null),
      h('span.m-meta', ...mobileMeta(p, d)),
    );
  }

  function mobileMeta(p, d) {
    const parts = [];
    if (p.role) parts.push(roleBadge(p.role));
    if (p.prebis) parts.push(h('span', { title: prebisTip(p.prebis) }, 'Pre-BiS ', h('b', `${p.prebis.pct}%`)));
    if (itemLevelText(d)) parts.push(h('span', { title: ilvlKey(p) ? SUBSORT_TIP : null }, 'Item Lvl ', h(`b${ilvlKey(p) ? '.ilvl-key' : ''}`, itemLevelText(d))));
    if (d.lastLogin) parts.push(h('span', 'Login ', h('b', ago(d.lastLogin, now()))));
    (function () {
      if ((p.data?.level ?? 0) >= MAX_LEVEL) {
        const cell = dingOrOny(p);
        parts.push(h(cell.attuned === true ? 'span.m-ony.yes' : 'span.m-ony', { title: cell.title }, 'Onyxia Att ', h('b', cell.text)));
      } else if (p.lastDingAt) {
        parts.push(h('span.m-ding', { title: `Last level-up: ${fullDate(p.lastDingAt)}` }, 'Ding ', h('b', ago(p.lastDingAt, now()))));
      }
    })();
    return parts.flatMap((el, i) => (i ? [' · ', el] : [el]));
  }

  function renderRows() {
    const q = state.search.trim().toLowerCase();
    const head = $('ilvl-head');
    head.classList.toggle('sorted', state.sort === 'level' || state.sort === 'ilvl');
    head.title = state.sort === 'level' ? SUBSORT_TIP : state.sort === 'ilvl' ? 'Sorted by item level' : '';
    const pre = $('prebis-head');
    pre.classList.toggle('sorted', state.sort === 'prebis');
    pre.title = state.sort === 'prebis' ? 'Sorted by Pre-BiS (BiS or listed alternative)' : PREBIS_TIP;
    const dingHead = $('ding-head');
    dingHead.classList.toggle('sorted', state.sort === 'ding');
    dingHead.title = state.sort === 'ding' ? 'Level 60s by Onyxia attunement, others by last ding' : DING_ONY_TIP;
    const medals = guildRosterMedals(state.players);
    const list = state.players.filter((p) => matches(p, q)).sort(sorters[state.sort] || sorters.level);
    $('rows').replaceChildren(...list.slice(0, state.limit).map((p, i) => row(p, i, medals)));
    $('empty').hidden = list.length > 0;
    $('empty').textContent = state.players.length ? 'No players match your filters.' : 'No players on the roster yet.';
    $('more').hidden = list.length <= state.limit;
    $('show-more').textContent = `Show more (${list.length - state.limit} left)`;
  }

  // 8 lines are rendered; narrow layouts show the first 3 (see .recent in styles.css).
  function renderRecent(items) {
    const lines = condenseFeed(items).slice(0, 8);
    $('recent').hidden = !lines.length;
    $('recent-list').replaceChildren(...lines.map((it) => feedItem(it, now())));
  }

  // "XP waste" wall: characters not seen for 2+ days, longest first. Over 14 days counts as
  // abandoned and drops off until the character logs in again; level 60s can't waste XP, so
  // they're left out. Wide layouts show the top 5 beside the title; elsewhere the Shame tab
  // shows everyone.
  const SHAME_MIN = 2 * 24 * 3600e3;
  const ABANDONED = 14 * 24 * 3600e3;
  function offlineFor(ms) {
    const hours = Math.floor(ms / 3600e3);
    const days = Math.floor(hours / 24);
    return days >= 10 ? `${days}d` : `${days}d ${hours % 24}h`;
  }
  function shameRow({ p, ms }) {
    const sev = ms >= 10 * 24 * 3600e3 ? 3 : ms >= 5 * 24 * 3600e3 ? 2 : 1;
    return h('li',
      h('span.shame-name', nameTag({ ...p.data, name: displayName(p), nickname: p.nickname, slug: p.slug })),
      h('span.shame-level', String(p.data.level)),
      h(`span.shame-time.sev-${sev}`, { title: `Last seen ${fullDate(p.data.lastLogin)}` }, offlineFor(ms)));
  }
  function renderShame() {
    const t = now();
    const away = state.players
      .filter((p) => p.data?.lastLogin && (p.data.level ?? 0) < MAX_LEVEL)
      .map((p) => ({ p, ms: t - p.data.lastLogin }))
      .filter((x) => x.ms >= SHAME_MIN)
      .sort((a, b) => b.ms - a.ms);
    const wall = away.filter((x) => x.ms <= ABANDONED);
    const gone = away.filter((x) => x.ms > ABANDONED);
    const emptyText = 'Nobody is slacking. Everyone has played in the last 2 days.';

    // Header card: fixed size, the 5 longest offline, then a count of the rest.
    const more = wall.slice(HEADER_ROWS);
    $('shame-list').replaceChildren(...padRows(wall.slice(0, HEADER_ROWS).map(shameRow), emptyText));
    const foot = [];
    if (more.length) {
      foot.push(h('span', { title: more.map(({ p, ms }) => `${displayName(p)}${p.nickname ? ` (${p.nickname})` : ''} · ${offlineFor(ms)}`).join('\n') },
        `+${more.length} more offline`));
    }
    if (gone.length) foot.push(h('span', { title: 'Offline 14+ days. They come back here once they log in again.' }, `${gone.length} abandoned`));
    $('shame-foot').replaceChildren(...foot.flatMap((el, i) => (i ? [' · ', el] : [el])));

    // Shame tab: everyone.
    $('shame-all').replaceChildren(...(wall.length ? wall.map(shameRow) : [h('li.row-empty', emptyText)]));
    $('shame-all-sub').textContent = wall.length ? `${wall.length} offline 2+ days, longest first` : 'Offline 2+ days';
    $('abandoned-wrap').hidden = !gone.length;
    $('abandoned-all').replaceChildren(...gone.map(shameRow));
  }

  // Both header cards always show HEADER_ROWS lines so they keep the same shape; spare
  // lines are blank placeholders, and an empty list puts its message on the first one.
  const HEADER_ROWS = 5;
  function padRows(items, emptyMessage) {
    const out = items.slice();
    if (!out.length) out.push(h('li.row-empty', emptyMessage));
    while (out.length < HEADER_ROWS) out.push(h('li.row-ph', { 'aria-hidden': 'true' }, ' '));
    return out;
  }

  // Who is closest to their next multiple of 10. Nearest first; ties go to whoever is leveling
  // right now (levels today, then most recent level-up). Skips 60s and abandoned characters,
  // same rules as the hall of shame. Top 5 beside the title on wide layouts, all in the
  // Milestones tab elsewhere.
  function milestoneRow({ p, level, next, toGo }) {
    return h('li',
      h('span.mini-name', nameTag({ ...p.data, name: displayName(p), nickname: p.nickname, slug: p.slug })),
      h('span.ms-step', String(level), h('span.ms-arrow', '→'), h('b', String(next))),
      h(`span.ms-togo${toGo === 1 ? '.ms-close' : ''}`, toGo === 1 ? '1 level' : `${toGo} levels`));
  }
  function renderNextMilestones() {
    const t = now();
    const all = state.players
      .filter((p) => p.data?.level != null && p.data.level < MAX_LEVEL)
      .filter((p) => !p.data.lastLogin || t - p.data.lastLogin <= ABANDONED)
      .map((p) => {
        const level = p.data.level;
        const next = Math.floor(level / 10) * 10 + 10;
        return { p, level, next, toGo: next - level };
      })
      .sort((a, b) => a.toGo - b.toGo || (b.p.levelsToday || 0) - (a.p.levelsToday || 0)
        || (b.p.lastDingAt || 0) - (a.p.lastDingAt || 0) || b.level - a.level);
    const emptyText = state.players.length ? 'Everyone tracked is already level 60.' : 'No players on the roster yet.';
    $('next-ms-list').replaceChildren(...padRows(all.slice(0, HEADER_ROWS).map(milestoneRow), emptyText));
    const oneAway = all.filter((r) => r.toGo === 1).length;
    const summary = oneAway
      ? `${oneAway} character${oneAway === 1 ? ' is' : 's are'} one level from a milestone`
      : all.length ? 'Nobody is one level away right now' : '';
    $('next-ms-foot').textContent = summary;

    $('ms-all').replaceChildren(...(all.length ? all.map(milestoneRow) : [h('li.row-empty', emptyText)]));
    $('ms-all-sub').textContent = summary || 'Closest to the next 10';
  }

  // Wide layout only: this week's top 5 by levels gained.
  function renderTopLevelers(rows) {
    $('top-week').hidden = !rows.length;
    $('top-week-list').replaceChildren(...rows.map((r) => h('li',
      h('span.top-name', nameTag(r)),
      h('span.top-gain', `+${r.gained}`),
      h('span.top-level', String(r.level)))));
  }

  function renderPollStatus() {
    const poll = state.poll;
    if (!poll) return;
    const last = poll.lastPoll?.finishedAt;
    const parts = [];
    parts.push(last ? `Updated ${ago(last, now())}` : 'Waiting for first update');
    if (poll.polling) parts.push('checking Blizzard now…');
    else if (poll.nextPollAt) parts.push(`next check in ${countdown(poll.nextPollAt, now())}`);
    $('poll-text').textContent = parts.join(' · ');
  }

  // fresh: the timed poll always asks the server (other loads may reuse data under 15 s old).
  async function load(fresh = false) {
    try {
      const data = await api('/api/players', { fresh });
      state.serverOffset = data.serverTime - Date.now();
      state.players = data.players;
      state.guild = data.guild;
      state.guildWeek = data.guildWeek || null;
      state.poll = data;
      renderGuild();
      renderStats();
      renderRecent(data.recentActivity || []);
      renderShame();
      renderNextMilestones();
      renderTopLevelers(data.topLevelers || []);
      renderRows();
      renderPollStatus();
    } catch (err) {
      $('poll-text').textContent = `Couldn't reach the server (${err.message}). Retrying…`;
    }
  }

  async function loadSite() {
    try {
      const site = await api('/api/site');
      $('site-title').textContent = site.title;
      document.title = site.title;
      if (window.WFRaids) window.WFRaids.set(site.raids, site.now, site);
      else window.WFRaidsPending = site;
    } catch { /* keep defaults */ }
  }

  const save = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

  $('search').addEventListener('input', (e) => { state.search = e.target.value; state.limit = PAGE; renderRows(); });
  $('sort').addEventListener('change', (e) => { state.sort = e.target.value; save('wf-sort', state.sort); renderRows(); });
  $('min-level').addEventListener('change', (e) => {
    state.minLevel = Number(e.target.value) || 0; state.limit = PAGE; save('wf-min-level', String(state.minLevel));
    renderStats(); renderRows();
  });
  $('rank-filter').addEventListener('change', (e) => { state.rank = e.target.value; state.limit = PAGE; renderRows(); });
  $('show-more').addEventListener('click', () => { state.limit += PAGE; renderRows(); });
  // Clicking anywhere on a roster row opens the character panel (the name itself is a link).
  $('rows').addEventListener('click', (e) => {
    const r = e.target.closest('.row[data-slug]');
    if (!r || e.target.closest('a') || window.getSelection()?.toString()) return;
    location.hash = `c/${encodeURIComponent(r.dataset.slug)}`;
  });

  loadSite();
  load();
  // Signing in or out changes which rows are yours; saving your profile changes nicknames and roles.
  window.WF.account?.onChange(() => { if (state.players.length) renderRows(); });
  document.addEventListener('wf:profile-saved', () => load(true));
  // Poll only while the tab is visible (coming back to it reloads straight away, below).
  setInterval(() => { if (!document.hidden) load(true); }, 30_000);
  setInterval(renderPollStatus, 1_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
