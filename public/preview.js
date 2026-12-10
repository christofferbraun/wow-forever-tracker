'use strict';

/* Raid Sets Preview tab: browse all 280 Epic raid items from the WoW Forever Raid Loot Guide
   organized by class, filterable/sortable by raid tier, and automatically cross-referenced
   against live BiS guides in /planner-data.json. */
(() => {
  const { h, api, classColor } = window.WF;
  const $ = (id) => document.getElementById(id);

  const SLOT_ORDER = [
    'Head', 'Neck', 'Shoulder', 'Back', 'Chest', 'Wrist', 'Hands', 'Waist', 'Legs', 'Feet',
    'Finger', 'Trinket', 'Two-Hand', 'One-Hand / Main-Hand', 'Shield', 'Ranged', 'Relic',
  ];
  const SLOT_INDEX = new Map(SLOT_ORDER.map((s, i) => [s, i]));
  const ARMOR_ORDER = { Plate: 0, Mail: 1, Leather: 2, Cloth: 3 };
  const WEAPON_GROUP_ORDER = {
    'Two-Hand Melee': 0,
    Staves: 1,
    'One-Hand & Main-Hand': 2,
    Shields: 3,
    'Ranged & Thrown': 4,
    'Relics / Totems': 5,
  };

  let data = null;
  let raidTierById = new Map();
  let guideIndex = null;
  let loading = null;
  let active = false;
  let bound = false;

  const state = {
    classId: 'warrior',         // class id or 'all'
    category: 'all',            // 'all' | 'tier' | 'armor' | 'weapons' | 'jewelry'
    specSet: 'all',             // tier set name or 'all' (for multi-set classes)
    raidTier: 'all',            // raid tier id or 'all'
    slot: 'all',
    sort: 'tier-desc',          // 'tier-desc' | 'tier-asc' | 'slot' | 'name' | 'guide'
    armorFilter: 'all',         // used in 'all' classes mode
    includeLowerArmor: false,
    guideOnly: false,           // user's manual setting once touched
    guideOnlyUserTouched: false,
    search: '',
  };

  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

  function prettySpec(specKey) {
    const [, raw = ''] = String(specKey || '').split(':');
    return raw.split('_').filter(Boolean).map((w) => (w === 'dps' ? 'DPS' : w[0].toUpperCase() + w.slice(1))).join(' ');
  }

  function prettySlot(slotId) {
    const map = {
      mainHand: 'Main Hand', offHand: 'Off Hand', ring1: 'Ring 1', ring2: 'Ring 2',
      trinket1: 'Trinket 1', trinket2: 'Trinket 2', shoulders: 'Shoulder', wrists: 'Wrist',
    };
    if (map[slotId]) return map[slotId];
    return slotId ? slotId[0].toUpperCase() + slotId.slice(1) : '';
  }

  function buildGuideIndex(previewData, plannerData) {
    const previewNames = new Set();
    for (const s of previewData.tierSets || []) for (const it of s.items || []) previewNames.add(normName(it.name));
    for (const arr of [previewData.offsetArmor, previewData.weapons, previewData.jewelry]) {
      for (const it of arr || []) previewNames.add(normName(it.name));
    }

    const byName = new Map();
    const seen = new Set();
    const addMatch = (norm, entry) => {
      if (!norm || !previewNames.has(norm)) return;
      const key = `${norm}|${entry.spec}|${entry.slot}|${entry.phase}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (!byName.has(norm)) byName.set(norm, []);
      byName.get(norm).push(entry);
    };

    const meta = plannerData?.meta || {};
    const activePhase = meta.phase || 'pre-raid';
    const items = plannerData?.items || {};

    // 1. Scan active merged bisLists (wowtbc.gg + Wowhead + Endgame Tools)
    for (const [specKey, slots] of Object.entries(plannerData?.bisLists || {})) {
      const classId = specKey.split(':')[0];
      for (const [slotId, sdef] of Object.entries(slots || {})) {
        const opts = sdef?.options || [];
        opts.forEach((opt, idx) => {
          const it = items[opt?.itemId];
          if (!it?.name) return;
          const norm = normName(it.name);
          if (!previewNames.has(norm)) return;
          const src = opt.wowheadBis ? 'Wowhead' : (it.sources?.[0]?.name || 'BiS Guide');
          addMatch(norm, {
            spec: specKey,
            classId,
            specLabel: prettySpec(specKey),
            slot: prettySlot(slotId),
            rank: idx + 1,
            isBis: idx === 0 || opt.tier === 'bis',
            phase: activePhase,
            source: src,
          });
        });
      }
    }

    // 2. Merge any extra raid-phase matches detected by scripts/update-bis-data.py
    const status = meta.raidGuideStatus || null;
    for (const [norm, list] of Object.entries(status?.matches || {})) {
      for (const m of list || []) {
        const classId = String(m.spec || '').split(':')[0];
        addMatch(norm, {
          spec: m.spec,
          classId,
          specLabel: prettySpec(m.spec),
          slot: prettySlot(m.slot),
          rank: m.rank || 1,
          isBis: Boolean(m.isBis),
          phase: m.phase || 'raid',
          source: m.source || 'wowtbc.gg',
        });
      }
    }

    for (const list of byName.values()) {
      list.sort((a, b) => (a.isBis === b.isBis ? 0 : a.isBis ? -1 : 1) || a.rank - b.rank || a.spec.localeCompare(b.spec));
    }

    const phases = new Set();
    for (const p of meta.availablePhases || []) if (p && p !== 'pre-raid') phases.add(p);
    for (const p of status?.detectedPhases || []) if (p && p !== 'pre-raid') phases.add(p);

    return {
      byName,
      detectedPhases: [...phases].sort(),
      totalMatched: byName.size,
      totalCatalog: previewData?.meta?.totalItems || previewNames.size,
      checkedAt: meta.mergedAt || meta.scrapedAt || null,
      loaded: Boolean(plannerData),
    };
  }

  function matchesForItem(itemName, classId = state.classId) {
    if (!guideIndex) return [];
    const list = guideIndex.byName.get(normName(itemName)) || [];
    if (!list.length || classId === 'all') return list;
    return list.filter((m) => m.classId === classId);
  }

  function bestGuideScore(itemName, classId = state.classId) {
    const list = matchesForItem(itemName, classId);
    if (!list.length) return 999;
    return (list[0].isBis ? 0 : 100) + list[0].rank;
  }

  function tierInfo(id) {
    return raidTierById.get(id) || (data?.raidTiers?.[0] || null);
  }

  function tierOrder(id) {
    return tierInfo(id)?.order ?? 0;
  }

  function tierTip(info) {
    if (!info) return null;
    const raids = (info.raids || []).join(', ');
    return `${info.label}${info.patch ? ` (${info.patch})` : ''}${raids ? `\n${raids}` : ''}`;
  }

  function readHashClass() {
    const q = location.hash.split('?')[1];
    if (!q) return null;
    const cls = new URLSearchParams(q).get('class');
    return cls ? cls.toLowerCase() : null;
  }

  document.addEventListener('wf:view', (e) => {
    active = e.detail === 'preview';
    if (!active) return;
    const requested = readHashClass();
    if (requested && data) {
      const valid = requested === 'all' || data.classes.some((c) => c.id === requested);
      if (valid && state.classId !== requested) {
        state.classId = requested;
        state.specSet = 'all';
      }
    }
    ensureLoaded();
  });

  async function ensureLoaded() {
    if (data) {
      render();
      return;
    }
    $('pv-loading').hidden = false;
    $('pv-body').hidden = true;
    if (!loading) {
      loading = Promise.all([
        api('/raid-loot-preview.json'),
        api('/planner-data.json').catch(() => null),
      ])
        .then(([previewJson, plannerJson]) => {
          data = previewJson;
          raidTierById = new Map((data.raidTiers || []).map((t) => [t.id, t]));
          guideIndex = buildGuideIndex(data, plannerJson);
          const requested = readHashClass();
          if (requested && (requested === 'all' || data.classes.some((c) => c.id === requested))) {
            state.classId = requested;
          }
          bindEvents();
          renderRaidTierOptions();
          renderGuideStatusPill();
          renderLegend();
          return data;
        })
        .catch((err) => {
          loading = null;
          $('pv-loading').textContent = `Couldn't load raid sets preview (${err.message}).`;
          throw err;
        });
    }
    try {
      await loading;
      $('pv-loading').hidden = true;
      $('pv-body').hidden = false;
      if (active) render();
    } catch { /* error already shown in #pv-loading */ }
  }

  function bindEvents() {
    if (bound) return;
    bound = true;

    $('pv-search').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderContent();
      updateClearButton();
    });

    $('pv-raid-tier').addEventListener('change', (e) => {
      state.raidTier = e.target.value;
      renderSlotOptions();
      renderCategoryPills();
      renderGuideToggle();
      renderContent();
      updateClearButton();
    });

    $('pv-slot').addEventListener('change', (e) => {
      state.slot = e.target.value;
      renderContent();
      updateClearButton();
    });

    $('pv-sort').addEventListener('change', (e) => {
      state.sort = e.target.value;
      renderContent();
      updateClearButton();
    });

    $('pv-armor-filter').addEventListener('change', (e) => {
      state.armorFilter = e.target.value;
      renderCategoryPills();
      renderGuideToggle();
      renderContent();
      updateClearButton();
    });

    $('pv-lower-armor').addEventListener('change', (e) => {
      state.includeLowerArmor = e.target.checked;
      renderSlotOptions();
      renderCategoryPills();
      renderGuideToggle();
      renderContent();
      updateClearButton();
    });

    $('pv-guide-only').addEventListener('change', (e) => {
      state.guideOnlyUserTouched = true;
      state.guideOnly = e.target.checked;
      renderGuideToggle();
      renderContent();
      updateClearButton();
    });

    $('pv-clear').addEventListener('click', () => {
      state.search = '';
      state.raidTier = 'all';
      state.slot = 'all';
      state.sort = 'tier-desc';
      state.category = 'all';
      state.specSet = 'all';
      state.armorFilter = 'all';
      state.guideOnlyUserTouched = true;
      state.guideOnly = false;
      $('pv-search').value = '';
      $('pv-raid-tier').value = 'all';
      $('pv-slot').value = 'all';
      $('pv-sort').value = 'tier-desc';
      $('pv-armor-filter').value = 'all';
      render();
    });
  }

  function currentClass() {
    if (!data || state.classId === 'all') return null;
    return data.classes.find((c) => c.id === state.classId) || data.classes[0];
  }

  function formatList(items) {
    if (items.length <= 1) return items[0] || '';
    if (items.length === 2) return `${items[0]} & ${items[1]}`;
    return `${items.slice(0, -1).join(', ')} & ${items[items.length - 1]}`;
  }

  /** Returns all items eligible for the current class, raid tier & armor-scope settings (before search/slot/category/guideOnly). */
  function classPool() {
    const cls = currentClass();
    const tierOk = (x) => state.raidTier === 'all' || x.raidTier === state.raidTier;

    const sets = (cls
      ? data.tierSets.filter((s) => s.className === cls.name)
      : data.tierSets.filter((s) => state.armorFilter === 'all' || s.armorType === state.armorFilter)
    ).filter(tierOk);

    let armorTypes;
    if (cls) {
      armorTypes = state.includeLowerArmor ? cls.wearableArmor : [cls.primaryArmor];
    } else if (state.armorFilter !== 'all') {
      armorTypes = [state.armorFilter];
    } else {
      armorTypes = ['Plate', 'Mail', 'Leather', 'Cloth'];
    }
    const allowedArmor = new Set(armorTypes);
    const armor = data.offsetArmor.filter((it) => allowedArmor.has(it.armorType) && tierOk(it));

    const allowedWeapons = cls ? new Set(cls.weapons) : null;
    const weapons = data.weapons.filter((w) => (!allowedWeapons || allowedWeapons.has(w.type)) && tierOk(w));

    const jewelry = data.jewelry.filter(tierOk);

    return { cls, sets, armorTypes, armor, weapons, jewelry };
  }

  function poolGuideCount(pool) {
    const seen = new Set();
    const check = (name) => {
      const n = normName(name);
      if (seen.has(n)) return;
      if (matchesForItem(name).length) seen.add(n);
    };
    for (const s of pool.sets) for (const it of s.items) check(it.name);
    for (const it of pool.armor) check(it.name);
    for (const it of pool.weapons) check(it.name);
    for (const it of pool.jewelry) check(it.name);
    return seen.size;
  }

  function isGuideOnlyActive(pool) {
    const count = poolGuideCount(pool);
    if (count === 0) return false;
    return state.guideOnlyUserTouched ? state.guideOnly : true;
  }

  function compareTier(a, b) {
    if (state.sort === 'tier-desc') return tierOrder(b.raidTier) - tierOrder(a.raidTier);
    if (state.sort === 'tier-asc') return tierOrder(a.raidTier) - tierOrder(b.raidTier);
    return 0;
  }

  function sortItems(list, defaultTiebreak) {
    return list.slice().sort((a, b) => {
      if (state.sort === 'name') return a.name.localeCompare(b.name);
      if (state.sort === 'guide') {
        return bestGuideScore(a.name) - bestGuideScore(b.name) || defaultTiebreak(a, b);
      }
      if (state.sort === 'slot') return defaultTiebreak(a, b);
      return compareTier(a, b) || defaultTiebreak(a, b);
    });
  }

  function sortSets(sets) {
    return sets.slice().sort((a, b) => {
      if (state.sort === 'name') return a.name.localeCompare(b.name);
      if (state.sort === 'guide') {
        const aHits = a.items.filter((it) => matchesForItem(it.name).length > 0).length;
        const bHits = b.items.filter((it) => matchesForItem(it.name).length > 0).length;
        return bHits - aHits || compareTier(a, b) || a.name.localeCompare(b.name);
      }
      return compareTier(a, b);
    });
  }

  function matchesQuery(q, ...fields) {
    if (!q) return true;
    return fields.some((f) => f && String(f).toLowerCase().includes(q));
  }

  function updateClearButton() {
    const dirty = Boolean(
      state.search.trim()
      || state.raidTier !== 'all'
      || state.slot !== 'all'
      || state.sort !== 'tier-desc'
      || state.category !== 'all'
      || state.specSet !== 'all'
      || (state.classId === 'all' && state.armorFilter !== 'all')
      || (state.guideOnlyUserTouched && state.guideOnly),
    );
    $('pv-clear').hidden = !dirty;
  }

  function renderGuideStatusPill() {
    const el = $('pv-guide-status');
    if (!guideIndex || !guideIndex.loaded) {
      el.className = 'pv-guide-pill';
      el.textContent = 'Live guides unavailable';
      el.title = 'Could not load planner-data.json to cross-reference live BiS guides.';
      return;
    }
    const checked = guideIndex.checkedAt ? ` · last guide sync ${guideIndex.checkedAt.slice(0, 10)}` : '';
    if (guideIndex.totalMatched > 0 || guideIndex.detectedPhases.length > 0) {
      const phaseNote = guideIndex.detectedPhases.length ? ` (${guideIndex.detectedPhases.join(', ')})` : '';
      el.className = 'pv-guide-pill live';
      el.textContent = `Guides Live · ${guideIndex.totalMatched}/${guideIndex.totalCatalog} on guides${phaseNote}`;
      el.title = `${guideIndex.totalMatched} of ${guideIndex.totalCatalog} raid items currently appear in live BiS guides${checked}. Auto-toggle is active for classes with guide matches.`;
    } else {
      el.className = 'pv-guide-pill';
      el.textContent = `Guides: Pre-Raid only · 0/${guideIndex.totalCatalog} live`;
      el.title = `Cross-referenced live against wowtbc.gg & Wowhead data in planner-data.json${checked}. Badges and the "On Live Guides" toggle activate automatically once raid items appear on guides.`;
    }
  }

  function renderRaidTierOptions() {
    const tiers = (data?.raidTiers || []).slice().sort((a, b) => b.order - a.order);
    const sel = $('pv-raid-tier');
    sel.replaceChildren(
      h('option', { value: 'all' }, 'All Raid Tiers'),
      ...tiers.map((t) => h('option', { value: t.id }, `${t.label}${t.patch ? ` (${t.patch})` : ''}`)),
    );
    sel.value = state.raidTier;
  }

  function renderGuideToggle() {
    const pool = classPool();
    const count = poolGuideCount(pool);
    const activeAuto = count > 0 && !state.guideOnlyUserTouched;
    const checked = isGuideOnlyActive(pool);

    const wrap = $('pv-guide-only-wrap');
    const input = $('pv-guide-only');
    const label = $('pv-guide-only-label');
    const autoTag = $('pv-guide-auto-tag');

    input.checked = checked;
    input.disabled = count === 0;
    label.textContent = `On Live Guides (${count})`;
    autoTag.hidden = !activeAuto;
    wrap.classList.toggle('pl-toggle-gold', count > 0);
    wrap.classList.toggle('pv-toggle-waiting', count === 0);
    wrap.title = count > 0
      ? (activeAuto
        ? 'Auto-enabled because raid items for this class are live on BiS guides. Uncheck to view all raid loot.'
        : 'Show only raid items that currently appear on live BiS guides.')
      : 'Auto-activates once raid items for this class appear on live BiS guides (wowtbc.gg / Wowhead).';
  }

  function renderClassBar() {
    const setsByClass = new Map();
    for (const s of data.tierSets) {
      setsByClass.set(s.className, (setsByClass.get(s.className) || 0) + 1);
    }

    const selectClass = (id) => {
      if (state.classId === id) return;
      state.classId = id;
      state.specSet = 'all';
      render();
    };

    const buttons = data.classes.map((c) => {
      const color = classColor({ classId: c.classId, className: c.name });
      const activeCls = state.classId === c.id;
      const setCount = setsByClass.get(c.name) || 0;
      const hasLive = guideIndex && [...guideIndex.byName.values()].some((arr) => arr.some((m) => m.classId === c.id));
      return h(activeCls ? 'button.pv-class-tab.active' : 'button.pv-class-tab', {
        type: 'button',
        role: 'tab',
        'aria-selected': activeCls ? 'true' : 'false',
        style: color ? { '--class': color } : null,
        onclick: () => selectClass(c.id),
      },
      h('span.pv-class-dot', { 'aria-hidden': 'true' }),
      h('span.pv-class-name', c.name),
      h('span.pv-class-count', `${setCount}T`),
      hasLive ? h('span.pv-live-dot', { title: 'Has items on live BiS guides', 'aria-label': 'Live on guides' }) : null);
    });

    const allActive = state.classId === 'all';
    buttons.push(h(allActive ? 'button.pv-class-tab.pv-class-all.active' : 'button.pv-class-tab.pv-class-all', {
      type: 'button',
      role: 'tab',
      'aria-selected': allActive ? 'true' : 'false',
      onclick: () => selectClass('all'),
    },
    h('span.pv-class-name', 'All Classes'),
    h('span.pv-class-count', String(data.meta.totalItems))));

    $('pv-classes').replaceChildren(...buttons);
  }

  function renderControlsMeta() {
    const cls = currentClass();
    const armorSel = $('pv-armor-filter');
    const lowerWrap = $('pv-lower-armor-wrap');
    const lowerInput = $('pv-lower-armor');
    const lowerLabel = $('pv-lower-armor-label');

    if (!cls) {
      armorSel.hidden = false;
      armorSel.value = state.armorFilter;
      lowerWrap.hidden = true;
    } else {
      armorSel.hidden = true;
      const lower = cls.wearableArmor.slice(1);
      if (lower.length) {
        lowerWrap.hidden = false;
        lowerInput.checked = state.includeLowerArmor;
        lowerLabel.textContent = `Include ${formatList(lower)}`;
      } else {
        lowerWrap.hidden = true;
      }
    }
  }

  function renderSlotOptions() {
    const pool = classPool();
    const available = new Set();
    for (const s of pool.sets) for (const it of s.items) available.add(it.slot);
    for (const it of pool.armor) available.add(it.slot);
    for (const it of pool.weapons) available.add(it.slot);
    for (const it of pool.jewelry) available.add(it.slot);

    const sorted = [...available].sort((a, b) => (SLOT_INDEX.get(a) ?? 99) - (SLOT_INDEX.get(b) ?? 99));
    if (state.slot !== 'all' && !available.has(state.slot)) state.slot = 'all';

    const sel = $('pv-slot');
    sel.replaceChildren(
      h('option', { value: 'all' }, 'All Slots'),
      ...sorted.map((s) => h('option', { value: s }, s)),
    );
    sel.value = state.slot;
  }

  function renderCategoryPills() {
    const pool = classPool();
    const tierItems = pool.sets.reduce((sum, s) => sum + s.items.length, 0);
    const total = tierItems + pool.armor.length + pool.weapons.length + pool.jewelry.length;
    const cats = [
      ['all', 'All Gear', total],
      ['tier', 'Tier Sets', tierItems],
      ['armor', 'Off-Set Armor', pool.armor.length],
      ['weapons', 'Weapons & Relics', pool.weapons.length],
      ['jewelry', 'Jewelry & Cloaks', pool.jewelry.length],
    ];

    $('pv-cat-pills').replaceChildren(...cats.map(([id, label, count]) => h(state.category === id ? 'button.pl-pill.active' : 'button.pl-pill', {
      type: 'button',
      'aria-pressed': state.category === id ? 'true' : 'false',
      onclick: () => {
        state.category = id;
        renderCategoryPills();
        renderContent();
        updateClearButton();
      },
    }, label, ' ', h('span.pv-pill-n', String(count)))));
  }

  function flagBadges(flags) {
    if (!flags || !flags.length) return [];
    return flags.map((f) => {
      const cls = f === 'BoE' ? 'pv-flag.boe' : f === 'Unique-Equipped' ? 'pv-flag.uniq' : 'pv-flag.lvl';
      return h(`span.${cls}`, f);
    });
  }

  function guideBadge(itemName) {
    const list = matchesForItem(itemName);
    if (!list.length) return null;
    const top = list[0];
    const bisSpecs = [...new Set(list.filter((m) => m.isBis).map((m) => m.specLabel))];
    const allSpecs = [...new Set(list.map((m) => m.specLabel))];
    let text;
    if (bisSpecs.length > 1) text = `★ Guide BiS (${bisSpecs.length} specs)`;
    else if (bisSpecs.length === 1) text = `★ Guide BiS · ${bisSpecs[0]}`;
    else if (allSpecs.length > 1) text = `In Guide (${allSpecs.length} specs)`;
    else text = `In Guide · ${top.specLabel} #${top.rank}`;

    const tipLines = list.map((m) => `${m.specLabel} (${m.slot}): ${m.isBis ? '#1 BiS' : `#${m.rank} Alt`} · ${m.phase} · ${m.source}`);
    return h(top.isBis ? 'span.pv-guide-badge.bis' : 'span.pv-guide-badge.alt', {
      'data-tip': tipLines.join('\n'),
    }, text);
  }

  function raidTierPill(raidTierId, compact = false) {
    const info = tierInfo(raidTierId);
    if (!info) return null;
    return h(compact ? 'span.pv-tier-badge.sm' : 'span.pv-tier-badge', {
      'data-tip': tierTip(info),
    }, info.shortLabel || info.label);
  }

  function showRowTierBadge() {
    return (data?.raidTiers?.length || 0) > 1 || state.sort === 'tier-desc' || state.sort === 'tier-asc';
  }

  function effectContent(text) {
    if (!text) return h('span.muted', '—');
    const lines = text.split('\n').filter(Boolean);
    if (lines.length === 1) return h('span.pv-eff', lines[0]);
    return h('div.pv-eff-lines', ...lines.map((line) => h(line.startsWith('Set —') ? 'div.pv-eff-set' : 'div.pv-eff', line)));
  }

  function renderClassBanner(pool, guideOnly) {
    const { cls, sets, armor, weapons, jewelry } = pool;
    const tierItemCount = sets.reduce((sum, s) => sum + s.items.length, 0);
    const total = tierItemCount + armor.length + weapons.length + jewelry.length;
    const activeTier = state.raidTier === 'all' ? null : tierInfo(state.raidTier);
    const liveCount = poolGuideCount(pool);

    if (!cls) {
      return h('section.card.pv-summary',
        h('div.pv-summary-main',
          h('div.pv-summary-title',
            h('h3', 'All Classes Raid Gear'),
            activeTier ? h('span.pv-tier-badge', { 'data-tip': tierTip(activeTier) }, activeTier.label) : null,
            h('span.pv-tag', `${sets.length} Tier Sets`),
            h('span.pv-tag', `${total} Items`),
            liveCount > 0 ? h('span.pv-guide-badge.bis', `${liveCount} on live guides`) : null,
          ),
          h('p.card-sub', guideOnly
            ? `Auto-filtered to the ${liveCount} raid items currently listed on live BiS guides. Uncheck "On Live Guides" to browse all ${total} items.`
            : 'Full catalog of every Epic tier piece, off-set armor piece, weapon, shield, relic, and jewelry drop from the raid loot guide.'),
        ),
      );
    }

    const color = classColor({ classId: cls.classId, className: cls.name });
    const armorNote = state.includeLowerArmor && cls.wearableArmor.length > 1
      ? `${cls.primaryArmor} + ${formatList(cls.wearableArmor.slice(1))}`
      : cls.primaryArmor;

    const specBar = sets.length > 1 ? h('div.pv-spec-bar',
      h('span.pv-spec-label', 'Tier spec:'),
      h(state.specSet === 'all' ? 'button.pl-pill.active' : 'button.pl-pill', {
        type: 'button',
        'aria-pressed': state.specSet === 'all' ? 'true' : 'false',
        onclick: () => { state.specSet = 'all'; renderContent(); updateClearButton(); },
      }, `All (${sets.length})`),
      ...sets.map((s) => h(state.specSet === s.name ? 'button.pl-pill.active' : 'button.pl-pill', {
        type: 'button',
        'aria-pressed': state.specSet === s.name ? 'true' : 'false',
        onclick: () => { state.specSet = s.name; renderContent(); updateClearButton(); },
      }, s.spec)),
    ) : null;

    return h('section.card.pv-summary', { style: color ? { '--class': color } : null },
      h('div.pv-summary-main',
        h('div.pv-summary-title',
          h('h3', { style: color ? { color } : null }, `${cls.name} Raid Gear`),
          activeTier ? h('span.pv-tier-badge', { 'data-tip': tierTip(activeTier) }, activeTier.label) : null,
          h('span.pv-tag', armorNote),
          h('span.pv-tag', `${sets.length} Tier ${sets.length === 1 ? 'Set' : 'Sets'}`),
          h('span.pv-tag', `${total} Usable Items`),
          liveCount > 0 ? h('span.pv-guide-badge.bis', `${liveCount} on live guides`) : null,
        ),
        h('p.card-sub', guideOnly
          ? `Auto-filtered to the ${liveCount} ${cls.name} raid items currently listed on live BiS guides. Uncheck "On Live Guides" to browse all ${total} items.`
          : `Showing ${cls.name} tier sets, ${armorNote} off-set armor, usable weapons${cls.weapons.includes('Shield') ? '/shields' : ''}${cls.weapons.includes('Totem') ? '/totems' : ''}, and all jewelry & cloaks.`),
      ),
      specBar,
    );
  }

  function renderTierSetCard(set, showClassBadge, q, guideOnly) {
    const cls = data.classes.find((c) => c.name === set.className);
    const color = cls ? classColor({ classId: cls.classId, className: cls.name }) : null;
    const tInfo = tierInfo(set.raidTier);
    const setMatchesText = matchesQuery(
      q,
      set.name,
      set.spec,
      set.className,
      set.armorType,
      tInfo?.label,
      tInfo?.patch,
      ...(tInfo?.raids || []),
      ...set.bonuses.map((b) => b.text),
    );

    const livePieces = set.items.filter((it) => matchesForItem(it.name).length > 0).length;

    let items = set.items.filter((it) => {
      if (state.slot !== 'all' && it.slot !== state.slot) return false;
      if (guideOnly && !matchesForItem(it.name).length) return false;
      if (!q) return true;
      return setMatchesText || matchesQuery(q, it.name, it.slot, it.stats, it.resist, it.effects, ...(it.flags || []));
    });
    if (!items.length) return null;

    items = sortItems(items, (a, b) => (SLOT_INDEX.get(a.slot) ?? 99) - (SLOT_INDEX.get(b.slot) ?? 99));

    return h('section.card.pv-set-card', { style: color ? { '--class': color } : null },
      h('div.pv-set-head',
        h('div.pv-set-title',
          h('h3', set.name),
          h('div.pv-set-badges',
            raidTierPill(set.raidTier),
            showClassBadge ? h('span.pv-class-badge', { style: color ? { color, borderColor: color } : null }, set.className) : null,
            h('span.pv-spec-badge', set.spec),
            h('span.pv-armor-badge', set.armorType),
            h('span.pv-resist-badge', '+51 Nature (6/6)'),
            livePieces > 0 ? h('span.pv-guide-badge.bis', `${livePieces}/${set.items.length} in guides`) : null,
          ),
        ),
      ),
      h('ul.pv-bonuses', ...set.bonuses.map((b) => h('li',
        h('span.pv-bonus-n', `(${b.pieces})`),
        h('span.pv-bonus-text', b.text),
      ))),
      h('div.pv-table.pv-tier-table', { role: 'table', 'aria-label': `${set.name} pieces` },
        h('div.pv-row.pv-head', { role: 'row' },
          h('span', 'Slot'),
          h('span', 'Item'),
          h('span.num', 'Armor'),
          h('span', 'Stats'),
          h('span', 'Resist'),
          h('span', 'Equip Effects'),
        ),
        ...items.map((it) => h('div.pv-row', { role: 'row' },
          h('span.pv-slot', it.slot),
          h('span.pv-item',
            h('span.q-epic.pv-name', it.name),
            guideBadge(it.name),
            ...flagBadges(it.flags),
          ),
          h('span.pv-armor.num', { 'data-label': 'Armor' }, it.armor),
          h('span.pv-stats', { 'data-label': 'Stats' }, it.stats || h('span.muted', '—')),
          h('span.pv-resist', { 'data-label': 'Resist' }, it.resist || h('span.muted', '—')),
          h('span.pv-effects', { 'data-label': 'Effects' }, effectContent(it.effects)),
        )),
      ),
    );
  }

  function renderOffsetArmorSection(pool, q, guideOnly) {
    let items = pool.armor.filter((it) => {
      if (state.slot !== 'all' && it.slot !== state.slot) return false;
      if (guideOnly && !matchesForItem(it.name).length) return false;
      const tInfo = tierInfo(it.raidTier);
      return matchesQuery(q, it.name, it.slot, it.armorType, it.stats, it.effects, tInfo?.label, tInfo?.patch, ...(it.flags || []));
    });
    if (!items.length) return null;

    items = sortItems(items, (a, b) => (SLOT_INDEX.get(a.slot) ?? 99) - (SLOT_INDEX.get(b.slot) ?? 99)
      || (ARMOR_ORDER[a.armorType] ?? 9) - (ARMOR_ORDER[b.armorType] ?? 9)
      || a.name.localeCompare(b.name));

    const showType = pool.armorTypes.length > 1;
    const showTier = showRowTierBadge();
    return h('section.card.pv-section-card',
      h('div.card-head',
        h('h2', 'Off-Set Armor'),
        h('span.card-sub', `${formatList(pool.armorTypes)} · ${items.length} ${items.length === 1 ? 'item' : 'items'}`),
      ),
      h('div.pv-table.pv-armor-table', { role: 'table', 'aria-label': 'Off-set armor' },
        h('div.pv-row.pv-head', { role: 'row' },
          h('span', 'Slot'),
          h('span', 'Item'),
          h('span.num', 'Armor'),
          h('span', 'Stats & Resists'),
          h('span', 'Equip Effects / Notes'),
        ),
        ...items.map((it) => h('div.pv-row', { role: 'row' },
          h('span.pv-slot', it.slot),
          h('span.pv-item',
            h('span.q-epic.pv-name', it.name),
            guideBadge(it.name),
            showTier ? raidTierPill(it.raidTier, true) : null,
            showType ? h('span.pv-armor-badge.sm', it.armorType) : null,
            ...flagBadges(it.flags),
          ),
          h('span.pv-armor.num', { 'data-label': 'Armor' }, it.armor),
          h('span.pv-stats', { 'data-label': 'Stats' }, it.stats || h('span.muted', '—')),
          h('span.pv-effects', { 'data-label': 'Effects' }, effectContent(it.effects)),
        )),
      ),
    );
  }

  function weaponProfile(w) {
    if (w.type === 'Shield') {
      return h('span.pv-wpn-metric',
        h('b', `${w.armor} Armor`),
        h('span.muted', ` · ${w.block} Block`),
      );
    }
    if (w.damage) {
      return h('span.pv-wpn-metric',
        h('b', w.damage),
        h('span.muted', ` · ${w.speed}s · ${w.dps} DPS`),
      );
    }
    return h('span.muted', '—');
  }

  function renderWeaponsSection(pool, q, guideOnly) {
    let items = pool.weapons.filter((w) => {
      if (state.slot !== 'all' && w.slot !== state.slot) return false;
      if (guideOnly && !matchesForItem(w.name).length) return false;
      const tInfo = tierInfo(w.raidTier);
      return matchesQuery(q, w.name, w.type, w.group, w.slot, w.stats, w.effects, tInfo?.label, tInfo?.patch, ...(w.flags || []));
    });
    if (!items.length) return null;

    items = sortItems(items, (a, b) => (WEAPON_GROUP_ORDER[a.group] ?? 99) - (WEAPON_GROUP_ORDER[b.group] ?? 99)
      || a.type.localeCompare(b.type)
      || a.name.localeCompare(b.name));

    const showTier = showRowTierBadge();
    return h('section.card.pv-section-card',
      h('div.card-head',
        h('h2', 'Weapons, Shields, Ranged & Relics'),
        h('span.card-sub', `${items.length} ${items.length === 1 ? 'item' : 'items'}`),
      ),
      h('div.pv-table.pv-weapon-table', { role: 'table', 'aria-label': 'Weapons, shields, ranged and relics' },
        h('div.pv-row.pv-head', { role: 'row' },
          h('span', 'Type'),
          h('span', 'Item'),
          h('span', 'Damage / Block'),
          h('span', 'Stats & Resists'),
          h('span', 'Effects / Notes'),
        ),
        ...items.map((w) => h('div.pv-row', { role: 'row' },
          h('span.pv-slot', w.type),
          h('span.pv-item',
            h('span.q-epic.pv-name', w.name),
            guideBadge(w.name),
            showTier ? raidTierPill(w.raidTier, true) : null,
            ...flagBadges(w.flags),
          ),
          h('span.pv-metric', { 'data-label': 'Profile' }, weaponProfile(w)),
          h('span.pv-stats', { 'data-label': 'Stats' }, w.stats || h('span.muted', '—')),
          h('span.pv-effects', { 'data-label': 'Effects' }, effectContent(w.effects)),
        )),
      ),
    );
  }

  function renderJewelrySection(pool, q, guideOnly) {
    let items = pool.jewelry.filter((it) => {
      if (state.slot !== 'all' && it.slot !== state.slot) return false;
      if (guideOnly && !matchesForItem(it.name).length) return false;
      const tInfo = tierInfo(it.raidTier);
      return matchesQuery(q, it.name, it.slot, it.stats, it.effects, tInfo?.label, tInfo?.patch, ...(it.flags || []));
    });
    if (!items.length) return null;

    items = sortItems(items, (a, b) => (SLOT_INDEX.get(a.slot) ?? 99) - (SLOT_INDEX.get(b.slot) ?? 99)
      || a.name.localeCompare(b.name));

    const showTier = showRowTierBadge();
    return h('section.card.pv-section-card',
      h('div.card-head',
        h('h2', 'Jewelry & Cloaks'),
        h('span.card-sub', `Usable by all classes · ${items.length} ${items.length === 1 ? 'item' : 'items'}`),
      ),
      h('div.pv-table.pv-jewelry-table', { role: 'table', 'aria-label': 'Jewelry and cloaks' },
        h('div.pv-row.pv-head', { role: 'row' },
          h('span', 'Slot'),
          h('span', 'Item'),
          h('span', 'Stats & Resists'),
          h('span', 'Effects / Notes'),
        ),
        ...items.map((it) => h('div.pv-row', { role: 'row' },
          h('span.pv-slot', it.slot),
          h('span.pv-item',
            h('span.q-epic.pv-name', it.name),
            guideBadge(it.name),
            showTier ? raidTierPill(it.raidTier, true) : null,
            it.armor ? h('span.pv-armor-badge.sm', `${it.armor} Armor`) : null,
            ...flagBadges(it.flags),
          ),
          h('span.pv-stats', { 'data-label': 'Stats' }, it.stats || h('span.muted', '—')),
          h('span.pv-effects', { 'data-label': 'Effects' }, effectContent(it.effects)),
        )),
      ),
    );
  }

  function renderContent() {
    const pool = classPool();
    const guideOnly = isGuideOnlyActive(pool);
    const q = state.search.trim().toLowerCase();
    const nodes = [renderClassBanner(pool, guideOnly)];

    let matchCount = 0;

    if (state.category === 'all' || state.category === 'tier') {
      const setsToShow = sortSets(pool.sets.filter((s) => state.specSet === 'all' || s.name === state.specSet));
      const setCards = setsToShow
        .map((s) => renderTierSetCard(s, !pool.cls, q, guideOnly))
        .filter(Boolean);
      if (setCards.length) {
        matchCount += setCards.length;
        nodes.push(h('div.pv-tier-group',
          h('div.pv-group-head',
            h('h2', pool.cls ? `${pool.cls.name} Tier Sets` : 'Class Tier Sets'),
            h('span.card-sub', `${setCards.length} ${setCards.length === 1 ? 'set' : 'sets'} · 6 pieces each · +51 Nature Resist`),
          ),
          ...setCards,
        ));
      }
    }

    if (state.category === 'all' || state.category === 'armor') {
      const card = renderOffsetArmorSection(pool, q, guideOnly);
      if (card) { matchCount++; nodes.push(card); }
    }

    if (state.category === 'all' || state.category === 'weapons') {
      const card = renderWeaponsSection(pool, q, guideOnly);
      if (card) { matchCount++; nodes.push(card); }
    }

    if (state.category === 'all' || state.category === 'jewelry') {
      const card = renderJewelrySection(pool, q, guideOnly);
      if (card) { matchCount++; nodes.push(card); }
    }

    if (!matchCount) {
      nodes.push(h('section.card.pv-empty-card',
        h('p.empty', 'No raid items match your current filters.'),
        h('p.more', h('button.btn.small', {
          type: 'button',
          onclick: () => $('pv-clear').click(),
        }, 'Reset filters')),
      ));
    }

    $('pv-content').replaceChildren(...nodes);
  }

  function renderLegend() {
    if (!data?.meta) return;
    const tierNote = (data.raidTiers || []).map((t) => `${t.label} (${t.patch}): ${(t.raids || []).join(', ')}`).join(' · ');
    $('pv-legend-card').replaceChildren(
      h('div.card-head',
        h('h2', 'Notes & Stat Shorthand'),
        h('span.card-sub', data.meta.defaults),
      ),
      tierNote ? h('p.pv-tier-note', tierNote) : null,
      h('dl.pv-legend-grid', ...data.meta.shorthand.map(([k, v]) => h('div.pv-legend-item',
        h('dt', k),
        h('dd', v),
      ))),
    );
  }

  function render() {
    if (!data) return;
    renderClassBar();
    renderControlsMeta();
    renderSlotOptions();
    renderCategoryPills();
    renderGuideToggle();
    renderContent();
    updateClearButton();
  }

  // Opened straight on #preview (or #preview?class=...): insights.js switched views before this script loaded.
  if (location.hash === '#preview' || location.hash.startsWith('#preview?')) {
    active = true;
    ensureLoaded();
  }
})();
