'use strict';

/* Gear tab: each level 50+ character's worn gear against their spec's pre-raid BiS list
   (lists from wowtbc.gg via the gear collection tracker; see src/gear.js). */
(() => {
  const { h, api, nameTag, classColor } = window.WF;
  const $ = (id) => document.getElementById(id);
  const WANTED_SHOWN = 12;
  const SPEC_FROM = { admin: 'Spec set by an admin', role: 'Spec from the role set by an admin', talents: 'Spec from talents', gear: 'Spec guessed from gear (no talent data yet)' };
  const FARM_SHOWN = 8;

  let data = null;
  let active = false;
  let timer = null;
  let open = new Set();      // expanded characters (slug)
  let farmFilter = null;     // location picked under "Where to farm"
  let wantedAll = false;
  let itemStatsById = null;  // wowId -> stats string (lazy-loaded from /planner-data.json)
  let itemStatsLoading = null;

  function ensureItemStats() {
    if (itemStatsById) return Promise.resolve(itemStatsById);
    if (!itemStatsLoading) {
      itemStatsLoading = api('/planner-data.json')
        .then((pd) => {
          const map = {};
          for (const it of Object.values(pd?.items || {})) {
            if (it?.wowId && it.stats) map[it.wowId] = it.stats;
          }
          itemStatsById = map;
          if (active && open.size) renderRows();
          return map;
        })
        .catch(() => null);
    }
    return itemStatsLoading;
  }

  const statsOf = (id) => (id && itemStatsById ? itemStatsById[id] || null : null);

  document.addEventListener('wf:view', (e) => {
    active = e.detail === 'gear';
    clearInterval(timer);
    // Paused while the tab is hidden; coming back re-sends wf:view (insights.js), which reloads.
    if (active) { load(); timer = setInterval(() => { if (!document.hidden) load(true); }, 120_000); }
  });

  async function load(fresh = false) {
    try {
      data = await api('/api/gear', { fresh });
      render();
    } catch (err) {
      $('gear-sub').textContent = `Couldn't load gear (${err.message})`;
    }
  }

  const item = (id) => data.items[id] || null;
  const slotName = (s) => data.slotNames[s.s] || s.s;
  const delta = (d) => (d === '??' ? '??%' : (d ? `${d > 0 ? '+' : '−'}${Math.abs(d)}%` : '±0%'));

  /** Slot state for the progress bar and the badge. */
  function state(s) {
    if (s.rank === 1) return 'bis';
    if (s.has) return 'has';
    if (s.rank > 1) return 'alt';
    return s.rank === 0 ? 'off' : 'empty';
  }
  function badge(s) {
    const st = state(s);
    if (st === 'bis') return h('span.g-badge.g-bis', { title: s.custom ? 'Wearing custom target set by player in Planning' : null }, 'BiS');
    if (s.rank > 1) return h('span.g-badge.g-alt', { title: `Rank ${s.rank} on the list, ${delta(s.d)} vs BiS` }, `#${s.rank} ${delta(s.d)}`);
    if (s.rank === 0) return h('span.g-badge.g-off', 'Not on list');
    return h('span.g-badge.g-off', 'Empty');
  }
  const tipFor = (s) => {
    const bis = item(s.bis)?.n || 'BiS';
    const bisStats = statsOf(s.bis);
    const customTag = s.custom ? ' (custom target)' : '';
    if (s.rank === 1) return `${slotName(s)}: ${bis} (BiS${customTag})${bisStats ? `\n${bisStats}` : ''}`;
    const worn = s.eq ? (item(s.eq.id)?.n || s.eq.n || 'an item not on the list') : 'nothing';
    const wornStats = s.eq ? statsOf(s.eq.id) : null;
    const rank = s.rank > 1 ? ` (#${s.rank}, ${delta(s.d)})` : '';
    return `${slotName(s)}: wearing ${worn}${rank}${wornStats ? `\n  ${wornStats}` : ''}${s.has ? `\nOwns ${bis}${customTag} (seen worn before)` : `\n${s.custom ? 'Target' : 'BiS'}: ${bis}${customTag}`}${bisStats ? `\n  ${bisStats}` : ''}`;
  };

  function wornLine(s) {
    if (!s.eq) return h('span.muted', '—');
    const it = item(s.eq.id);
    const name = it?.n || s.eq.n;
    const st = statsOf(s.eq.id);
    return h('span.g-item',
      name ? h(`span.g-name.q-${s.eq.q || it?.q || 'common'}`, { title: st || null }, name) : h('span.muted', `Item ${s.eq.id}`),
      s.eq.il ? h('span.g-il', ` ilvl ${s.eq.il}`) : null);
  }

  function slotRow(s) {
    const bis = item(s.bis);
    const defBis = s.defaultBis ? item(s.defaultBis) : null;
    const wornStats = s.eq ? statsOf(s.eq.id) : null;
    const bisStats = statsOf(s.bis);
    const customTip = defBis?.n
      ? `Custom target set by player in Planning (default BiS: ${defBis.n})`
      : 'Custom target set by player in Planning';
    const customPill = s.custom ? h('span.g-custom', { title: customTip }, 'Custom') : null;
    return h(`li.g-slot.s-${state(s)}`,
      h('span.g-slotname', slotName(s)),
      h('span.g-worn',
        h('span.g-worn-top', wornLine(s), ' ', badge(s)),
        wornStats ? h('span.g-stats', wornStats) : null),
      h('span.g-target', s.rank === 1
        ? h('span.g-target-top', h('span.muted', 'Done'), customPill ? [' ', customPill] : null)
        : [
          h('span.g-target-top',
            h('span.g-label', s.has ? 'Owned: ' : (s.custom ? 'Target: ' : 'BiS: ')),
            h(`span.g-name.q-${bis?.q || 'common'}`, { title: bisStats || null }, bis?.n || `Item ${s.bis}`),
            customPill ? [' ', customPill] : null,
            bis?.loc ? h('span.g-loc', ` · ${bis.loc}`) : null),
          bisStats ? h('span.g-stats', bisStats) : null,
        ]));
  }

  function charRow(c) {
    const isOpen = open.has(c.slug);
    const color = classColor(c);
    const toggle = () => {
      if (open.has(c.slug)) open.delete(c.slug);
      else { open.add(c.slug); ensureItemStats(); }
      renderRows();
    };
    return h(`div.g-char${isOpen ? '.open' : ''}`, { style: color ? { '--class': color } : null },
      h('div.g-row', { role: 'button', tabindex: '0', 'aria-expanded': String(isOpen), onclick: (e) => { if (!e.target.closest('a')) toggle(); },
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } },
      h('span.g-who', nameTag(c), h('span.g-spec', { title: c.setBySelf ? `${c.specFrom === 'role' ? 'Spec from the role' : 'Spec'} set by its player` : SPEC_FROM[c.specFrom] },
        `${c.level} · ${c.specName} ${c.className}${c.specFrom === 'gear' ? '?' : ''}`, (c.specFrom === 'admin' || c.specFrom === 'role') ? h('span.g-set', ' · set') : null)),
      h('span.g-bar', { 'aria-hidden': 'true' }, c.slots.map((s) => h(`span.g-seg.s-${state(s)}`, { 'data-tip': tipFor(s) }))),
      h('span.g-count', h('b', String(c.collected)), `/${c.of}`),
      h('span.g-chev', { 'aria-hidden': 'true' })),
      isOpen ? h('div.g-detail',
        h('ul.g-slots', c.slots.map(slotRow)),
        h('p.g-foot', h('a', { href: c.listUrl, target: '_blank', rel: 'noopener' }, `${c.specName} ${c.className} BiS list on wowtbc.gg ↗`),
          (c.specFrom === 'admin' || c.specFrom === 'role') ? h('span.g-set', ` · ${c.specFrom === 'role' ? 'Role' : 'Spec'} set by ${c.setBySelf ? 'its player' : 'an admin'}${c.autoSpecName && c.autoSpecName !== c.specName ? ` (talents say ${c.autoSpecName})` : ''}`) : null)) : null);
  }

  function filtered() {
    const q = $('gear-search').value.trim().toLowerCase();
    const rows = data.characters.filter((c) => !q || `${c.name} ${c.nickname} ${c.className} ${c.specName}`.toLowerCase().includes(q));
    const sort = $('gear-sort').value;
    const byName = (a, b) => a.name.localeCompare(b.name);
    const score = (c) => c.slots.reduce((sum, s) => sum + (s.rank === 1 || s.has ? 2 : s.rank > 1 ? 1 : 0), 0);
    if (sort === 'name') rows.sort(byName);
    else if (sort === 'level') rows.sort((a, b) => b.level - a.level || b.collected - a.collected || byName(a, b));
    else rows.sort((a, b) => b.collected - a.collected || score(b) - score(a) || b.level - a.level || byName(a, b));
    return rows;
  }

  function renderRows() {
    const rows = filtered();
    $('gear-rows').replaceChildren(...rows.map(charRow));
    $('gear-empty').hidden = rows.length > 0;
    $('gear-empty').textContent = data.characters.length ? 'No match.' : `No level ${data.minLevel}+ characters with gear data yet.`;
  }

  /** Missing BiS pieces: [{ id, who: [character] }], most needed first. */
  function wanted() {
    const map = new Map();
    for (const c of data.characters) {
      for (const s of c.slots) {
        if (s.rank === 1 || s.has) continue;
        if (!map.has(s.bis)) map.set(s.bis, { id: s.bis, who: [] });
        const w = map.get(s.bis);
        if (!w.who.includes(c)) w.who.push(c);
      }
    }
    return [...map.values()].sort((a, b) => b.who.length - a.who.length || (item(a.id)?.n || '').localeCompare(item(b.id)?.n || ''));
  }

  function renderWanted(list) {
    const shown = farmFilter ? list.filter((w) => item(w.id)?.loc === farmFilter) : list;
    const cut = wantedAll || farmFilter ? shown : shown.slice(0, WANTED_SHOWN);
    $('wanted-sub').textContent = farmFilter ? `From ${farmFilter}` : 'Missing pieces, most needed first';
    $('wanted').replaceChildren(...cut.map((w) => {
      const it = item(w.id);
      return h('li',
        h('div.w-top', h(`span.g-name.q-${it?.q || 'common'}`, it?.n || `Item ${w.id}`), h('span.w-count', { title: `${w.who.length} need it` }, `×${w.who.length}`)),
        h('div.w-loc', [it?.loc, it?.by && it.by !== it.loc ? it.by : null].filter(Boolean).join(' · ')),
        h('div.w-who', w.who.flatMap((c, i) => [i ? ', ' : '', nameTag({ ...c, nickname: '' })])));
    }));
    $('wanted-empty').hidden = cut.length > 0;
    $('wanted-more-wrap').hidden = Boolean(farmFilter) || shown.length <= WANTED_SHOWN;
    $('wanted-more').textContent = wantedAll ? 'Show fewer' : `Show all ${shown.length}`;
  }

  function renderFarm(list) {
    const by = new Map();
    for (const w of list) {
      const loc = item(w.id)?.loc || 'Unknown';
      const f = by.get(loc) || { loc, pieces: 0, needs: 0, who: new Set() };
      f.pieces++; f.needs += w.who.length; w.who.forEach((c) => f.who.add(c.slug));
      by.set(loc, f);
    }
    const rows = [...by.values()].sort((a, b) => b.needs - a.needs || b.who.size - a.who.size).slice(0, FARM_SHOWN);
    const max = rows[0]?.needs || 1;
    $('farm').replaceChildren(...rows.map((f) => h(`li${farmFilter === f.loc ? '.on' : ''}`,
      { role: 'button', tabindex: '0', title: 'Show these pieces under Most wanted', onclick: () => pickFarm(f.loc), onkeydown: (e) => { if (e.key === 'Enter') pickFarm(f.loc); } },
      h('span.f-bar', { style: { width: `${(f.needs / max) * 100}%` }, 'aria-hidden': 'true' }),
      h('span.f-loc', f.loc),
      h('span.f-num', `${f.pieces} piece${f.pieces === 1 ? '' : 's'} · ${f.who.size} player${f.who.size === 1 ? '' : 's'}`))));
    $('farm-clear').hidden = !farmFilter;
  }

  function pickFarm(loc) {
    farmFilter = farmFilter === loc ? null : loc;
    renderSide();
  }

  function renderSide() {
    const list = wanted();
    renderWanted(list);
    renderFarm(list);
  }

  function render() {
    if (!data || !active) return;
    const n = data.characters.length;
    const done = data.characters.reduce((s, c) => s + c.collected, 0);
    const of = data.characters.reduce((s, c) => s + c.of, 0);
    $('gear-sub').textContent = n ? `${n} characters level ${data.minLevel}+ · ${done} of ${of} BiS pieces collected` : '';
    const when = data.scrapedAt ? new Date(data.scrapedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    $('gear-date').textContent = when ? ` (${when})` : '';
    renderRows();
    renderSide();
  }

  $('gear-search').addEventListener('input', () => data && renderRows());
  $('gear-sort').addEventListener('change', () => data && renderRows());
  $('wanted-more').addEventListener('click', () => { wantedAll = !wantedAll; renderSide(); });
  $('farm-clear').addEventListener('click', () => { farmFilter = null; renderSide(); });
  // Opened straight on #gear: insights.js switched views before this script loaded.
  if (location.hash === '#gear') document.dispatchEvent(new CustomEvent('wf:view', { detail: 'gear' }));
})();
