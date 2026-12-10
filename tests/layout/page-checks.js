'use strict';

/**
 * Checks that run inside the page (page.evaluate). Each function is serialised on its own, so it
 * must not use anything from this file's scope: helpers are repeated inside each function.
 * Every check returns [{ check, msg }] and tags the offending elements with data-layout-fail so
 * the failure screenshot can outline them.
 */

/** Two header/tab/card boxes that overlap, or one that sits outside the viewport. */
function overlaps({ groups }) {
  const out = [];
  const desc = (el) => {
    const cls = [...el.classList].slice(0, 2).map((c) => `.${c}`).join('');
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 28);
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}${txt ? ` "${txt}"` : ''}`;
  };
  const visible = (el) => {
    if (el.closest('[hidden]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const items = [];
  for (const [label, sel] of groups) {
    for (const el of document.querySelectorAll(sel)) {
      if (visible(el)) items.push({ label, el, r: el.getBoundingClientRect() });
    }
  }
  const W = document.documentElement.clientWidth;
  for (const it of items) {
    if (it.r.right > W + 1 || it.r.left < -1) {
      it.el.setAttribute('data-layout-fail', '1');
      out.push({ check: 'viewport', msg: `${it.label} (${desc(it.el)}) sticks out of the viewport: left ${Math.round(it.r.left)}, right ${Math.round(it.r.right)}, viewport ${W}` });
    }
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 1 && h > 1) {
        a.el.setAttribute('data-layout-fail', '1');
        b.el.setAttribute('data-layout-fail', '1');
        out.push({ check: 'overlap', msg: `${a.label} (${desc(a.el)}) overlaps ${b.label} (${desc(b.el)}) by ${Math.round(w)}x${Math.round(h)}px` });
      }
    }
  }
  return out;
}

/** The page scrolls sideways. Names the elements that stick out so the cause is visible. */
function horizontalOverflow() {
  const out = [];
  const root = document.documentElement;
  const W = root.clientWidth;
  const sw = Math.max(root.scrollWidth, document.body.scrollWidth);
  if (sw <= W + 1) return out;
  const desc = (el) => {
    const cls = [...el.classList].slice(0, 2).map((c) => `.${c}`).join('');
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}`;
  };
  const culprits = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.right <= W + 1) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') continue;
    // Anything inside a box that scrolls or clips by itself does not widen the page.
    let clipped = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o !== 'visible') { clipped = true; break; }
    }
    if (!clipped) culprits.push({ el, over: r.right - W });
  }
  culprits.sort((a, b) => b.over - a.over);
  for (const c of culprits.slice(0, 3)) c.el.setAttribute('data-layout-fail', '1');
  out.push({
    check: 'page-overflow',
    msg: `page scrolls horizontally: content is ${sw}px wide in a ${W}px viewport`
      + (culprits.length ? `; widest: ${culprits.slice(0, 3).map((c) => `${desc(c.el)} (+${Math.round(c.over)}px)`).join(', ')}` : ''),
  });
  return out;
}

/**
 * Roster cells of one column must start at the same x in every row. Each row is its own grid, so a
 * wide cell in one row can push its columns (and everything after) out of line with the other rows.
 * Compared against the usual (median) position, so one odd row is named rather than all the others.
 */
function rosterAlignment({ tol }) {
  const out = [];
  // Columns in header order. [label, selector, edge]. The phone layout hides the header and most
  // columns, and right-aligns the level and race/class block, so there the right edge is compared.
  const WIDE = [
    ['#', '.rank', 'left'], ['Character', '.char', 'left'], ['Level', '.c-level', 'left'], ['Pre-BiS', '.c-prebis', 'left'],
    ['Class', '.c-class', 'left'], ['Role', '.c-role', 'left'], ['Race', '.c-race', 'left'], ['Item Level', '.c-ilvl', 'left'],
    ['Last Login', '.c-login', 'left'], ['Ding / Onyxia', '.c-ding', 'left'],
  ];
  const PHONE = [['Name', '.char-name', 'left'], ['Level', '.c-level', 'right'], ['Race + class', '.m-rc', 'right'], ['Info line', '.m-meta', 'left']];
  const rows = [...document.querySelectorAll('#rows .row')];
  const head = document.querySelector('.roster .row.head');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  };
  const headVisible = Boolean(box(head));
  const columns = headVisible ? WIDE : PHONE;
  const nameOf = (row) => (row.querySelector('.char-name')?.textContent || row.dataset.slug || '?').trim();
  columns.forEach(([label, sel, edge], c) => {
    const samples = [];
    for (const row of rows) {
      const el = [...row.children].find((k) => k.matches(sel)) || row.querySelector(sel);
      const r = box(el);
      if (r) samples.push({ el, x: edge === 'left' ? r.left : r.right, name: nameOf(row) });
    }
    if (headVisible) {
      const hc = head.children[c];
      const r = box(hc);
      if (r) samples.push({ el: hc, x: r.left, name: 'the header row' });
    }
    if (samples.length < 3) return;
    const sorted = samples.map((s) => s.x).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const bad = samples.filter((s) => Math.abs(s.x - median) > tol).sort((a, b) => Math.abs(b.x - median) - Math.abs(a.x - median));
    if (!bad.length) return;
    for (const s of bad.slice(0, 5)) s.el.setAttribute('data-layout-fail', '1');
    const worst = bad.slice(0, 3).map((s) => `${s.name}${s.el.textContent.trim() ? ` ("${s.el.textContent.trim().slice(0, 30)}")` : ''} ${s.x > median ? '+' : ''}${(s.x - median).toFixed(1)}px`);
    out.push({
      check: 'column-misaligned',
      msg: `"${label}" column: ${bad.length} of ${samples.length} cells have their ${edge} edge more than ${tol}px away from the usual x=${median.toFixed(1)}px; worst: ${worst.join('; ')}`,
    });
  });
  return out;
}

/** Text wider (or taller) than the box it sits in, with no ellipsis, clip-by-design or scroll. */
function textOverflow() {
  const out = [];
  const seen = new Set();
  const W = document.documentElement.clientWidth;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'OPTION', 'SELECT', 'TEXTAREA', 'INPUT', 'NOSCRIPT', 'TITLE', 'HEAD']);
  const desc = (el) => {
    const cls = [...el.classList].slice(0, 2).map((c) => `.${c}`).join('');
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}`;
  };
  // Overflow that is deliberate: the heat map's hour labels sit every 6th cell and spill into the empty cells beside them.
  const ALLOW = '.heat-hour';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const byParent = new Map();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue.trim()) continue;
    const parent = n.parentElement;
    if (!parent || SKIP.has(parent.tagName) || parent.closest(`svg, [hidden], ${ALLOW}`)) continue;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(n);
  }
  for (const [parent, nodes] of byParent) {
    const cs0 = getComputedStyle(parent);
    if (cs0.display === 'none' || cs0.visibility === 'hidden' || Number(cs0.opacity) === 0) continue;
    // Text box: union of the text's line boxes.
    let left = Infinity; let right = -Infinity; let top = Infinity; let bottom = -Infinity;
    for (const n of nodes) {
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 0.5) continue;
        left = Math.min(left, r.left); right = Math.max(right, r.right);
        top = Math.min(top, r.top); bottom = Math.max(bottom, r.bottom);
      }
    }
    if (!Number.isFinite(left)) continue;
    // Container: nearest ancestor that is a real box (inline elements flow in their parent).
    let box = parent;
    while (box.parentElement && getComputedStyle(box).display === 'inline') box = box.parentElement;
    const br = box.getBoundingClientRect();
    if (br.width <= 2 || br.height <= 2) continue; // visually hidden (sr-only) or empty
    if (br.right < 0 || br.left > W) continue;       // off-canvas; the overflow checks cover it
    const csb = getComputedStyle(box);
    const report = (kind, msg) => {
      const key = `${kind}|${desc(box)}|${msg}`;
      if (seen.has(key)) return;
      seen.add(key);
      box.setAttribute('data-layout-fail', '1');
      const txt = nodes.map((n) => n.nodeValue.trim()).join(' ').slice(0, 50);
      out.push({ check: kind, msg: `"${txt}" in ${desc(box)}: ${msg}` });
    };
    const bl = parseFloat(csb.borderLeftWidth) || 0;
    const brw = parseFloat(csb.borderRightWidth) || 0;
    const innerL = br.left + bl;
    const innerR = br.right - brw;
    const overR = right - innerR;
    const overL = innerL - left;
    const overB = bottom - (br.bottom - (parseFloat(csb.borderBottomWidth) || 0));
    const ox = csb.overflowX;
    const oy = csb.overflowY;
    const clampLines = Boolean(csb.webkitLineClamp) && csb.webkitLineClamp !== 'none';
    if (overR > 1 || overL > 1) {
      if (ox === 'auto' || ox === 'scroll') continue;
      if (ox === 'hidden' || ox === 'clip') {
        if (csb.textOverflow !== 'ellipsis') report('text-clipped', `cut off by ${Math.round(Math.max(overR, overL))}px with no ellipsis (box is ${Math.round(br.width)}px, text ${Math.round(right - left)}px)`);
      } else {
        report('text-overflow', `spills ${Math.round(Math.max(overR, overL))}px outside its ${Math.round(br.width)}px box (text ${Math.round(right - left)}px wide)`);
      }
    } else if ((oy === 'hidden' || oy === 'clip') && overB > 1.5 && !clampLines) {
      report('text-clipped', `cut off vertically by ${Math.round(overB)}px (box is ${Math.round(br.height)}px high)`);
    }
    // A clipping ancestor further up (card, table, roster) that cuts the text off.
    for (let a = box.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const csa = getComputedStyle(a);
      if (csa.overflowX === 'auto' || csa.overflowX === 'scroll') break;
      if (csb.overflowX === 'hidden' && csb.textOverflow === 'ellipsis' && overR > 1) break;
      if (csa.overflowX === 'hidden' || csa.overflowX === 'clip') {
        const ar = a.getBoundingClientRect();
        const cutR = right - (ar.right - (parseFloat(csa.borderRightWidth) || 0));
        const cutL = (ar.left + (parseFloat(csa.borderLeftWidth) || 0)) - left;
        if (cutR > 1 || cutL > 1) report('text-clipped', `cut off by ${desc(a)} (${Math.round(Math.max(cutR, cutL))}px of the text is hidden)`);
        break;
      }
    }
  }
  return out;
}

/** The wide layout's side panels and header cards must show everything without their own scrollbar. */
function sidePanelScroll() {
  const out = [];
  const desc = (el) => {
    const cls = [...el.classList].slice(0, 2).map((c) => `.${c}`).join('');
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}`;
  };
  const panels = [['left side panel', '.side-left'], ['right side panel', '.side-right'], ['header left card', '.top-left > .card'], ['header right card', '.top-right > .card']];
  for (const [label, sel] of panels) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || getComputedStyle(el).display === 'contents') continue;
      const extra = el.scrollHeight - el.clientHeight;
      const oy = getComputedStyle(el).overflowY;
      if (extra > 1 && (oy === 'auto' || oy === 'scroll')) {
        el.setAttribute('data-layout-fail', '1');
        out.push({ check: 'side-panel-scroll', msg: `${label} (${desc(el)}) scrolls: content is ${el.scrollHeight}px in a ${el.clientHeight}px box (${extra}px hidden)` });
      } else if (extra > 1) {
        el.setAttribute('data-layout-fail', '1');
        out.push({ check: 'side-panel-scroll', msg: `${label} (${desc(el)}) content is ${extra}px taller than its box` });
      }
    }
  }
  return out;
}

/**
 * The character panel's Talents tab: the active spec first, labelled "Active spec", then (for
 * characters with two specs) the inactive one, labelled "Inactive spec", each with the spec name and a
 * point split such as 32/0/21. The trees must stay inside the panel, and at the wide-layout window
 * sizes the tab must fit without scrolling.
 */
function talentsPanel({ sets, mustFit }) {
  const out = [];
  const fail = (el, msg) => { if (el) el.setAttribute('data-layout-fail', '1'); out.push({ check: 'talents-panel', msg }); };
  const body = document.querySelector('.cp-body');
  if (!body) return [{ check: 'talents-panel', msg: 'the character panel did not open' }];
  const found = [...body.querySelectorAll('.tt-set')];
  if (found.length !== sets.length) { fail(body, `expected ${sets.length} talent set(s), found ${found.length}`); return out; }
  found.forEach((el, i) => {
    const label = el.querySelector('.tt-set-label')?.textContent.trim();
    if (label !== sets[i]) fail(el, `set ${i + 1} is labelled "${label}", expected "${sets[i]}"`);
    const split = el.querySelector('.tt-set-split')?.textContent.trim() || '';
    if (!/^\d+(\/\d+){2}$/.test(split)) fail(el, `set ${i + 1} has no point split like 0/30/21 (found "${split}")`);
    if (!el.querySelector('.tt-set-name')?.textContent.trim()) fail(el, `set ${i + 1} has no spec name`);
    if (el.querySelectorAll('.tt-tree').length !== 3) fail(el, `set ${i + 1} draws ${el.querySelectorAll('.tt-tree').length} trees, expected 3`);
  });
  if (/off spec/i.test(body.textContent)) fail(body, 'the old "Off spec" text line is still shown');
  const ids = [...body.querySelectorAll('marker[id]')].map((m) => m.id);
  if (new Set(ids).size !== ids.length) fail(body, 'two trees share an SVG marker id');
  const panel = document.querySelector('.cp-panel').getBoundingClientRect();
  for (const t of body.querySelectorAll('.tt-tree')) {
    const r = t.getBoundingClientRect();
    if (r.left < panel.left - 1 || r.right > panel.right + 1) fail(t, `a talent tree sticks out of the panel (${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(panel.left)}..${Math.round(panel.right)})`);
  }
  for (const n of body.querySelectorAll('.tt-node')) {
    const r = n.getBoundingClientRect();
    const tr = n.closest('.tt-tree').getBoundingClientRect();
    if (r.left < tr.left - 1 || r.right > tr.right + 1) { fail(n, 'a talent icon sticks out of its tree'); break; }
  }
  if (body.scrollWidth > body.clientWidth + 1) fail(body, `the panel scrolls sideways (${body.scrollWidth}px in ${body.clientWidth}px)`);
  if (mustFit && body.scrollHeight > body.clientHeight + 1) fail(body, `the Talents tab scrolls at this window size: content is ${body.scrollHeight}px in a ${body.clientHeight}px panel`);
  return out;
}

/**
 * Gold / silver / bronze portraits on the roster: ranks come from /api/players
 * (in-guild item level, dense ties, no item level skipped), wrap size is unchanged,
 * and the tooltip / badge match the place.
 */
async function rosterMedals({ requireFixtures } = {}) {
  const out = [];
  const res = await fetch('/api/players');
  if (!res.ok) {
    out.push({ check: 'roster-medals', msg: `/api/players failed (HTTP ${res.status})` });
    return out;
  }
  const data = await res.json();
  const players = data.players || [];
  const metric = (p) => {
    const v = p.data?.itemLevelExact ?? p.data?.itemLevel;
    return v == null || Number.isNaN(Number(v)) ? null : Number(v);
  };
  const scored = [];
  for (const p of players) {
    if (!p.inGuild) continue;
    const value = metric(p);
    if (value == null) continue;
    scored.push({ id: p.id, slug: p.slug, value });
  }
  const unique = [...new Set(scored.map((s) => s.value))].sort((a, b) => b - a);
  const placeOf = new Map(unique.slice(0, 3).map((v, i) => [v, i + 1]));
  const names = { 1: 'gold', 2: 'silver', 3: 'bronze' };
  const expected = new Map();
  for (const s of scored) {
    const place = placeOf.get(s.value);
    if (place) expected.set(s.id, { place, name: names[place], value: s.value, slug: s.slug });
  }
  const fmt = (v) => Number(v).toFixed(2);
  const bySlug = new Map(players.map((p) => [p.slug, p]));
  const rows = [...document.querySelectorAll('#rows .row')];
  const seen = new Set();
  const sizes = [];
  for (const row of rows) {
    const slug = row.dataset.slug;
    const p = bySlug.get(slug);
    const wrap = row.querySelector('.portrait');
    if (!wrap) {
      row.setAttribute('data-layout-fail', '1');
      out.push({ check: 'roster-medals', msg: `row ${slug || '?'} has no .portrait wrap around the avatar` });
      continue;
    }
    const r = wrap.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) sizes.push({ slug, w: r.width, h: r.height, medal: wrap.classList.contains('medal') });
    const exp = p ? expected.get(p.id) : null;
    const got = [...wrap.classList].find((c) => c.startsWith('medal-') && c !== 'medal');
    const mark = wrap.querySelector('.medal-mark');
    if (exp) {
      seen.add(p.id);
      if (!wrap.classList.contains('medal') || got !== `medal-${exp.name}`) {
        wrap.setAttribute('data-layout-fail', '1');
        out.push({ check: 'roster-medals', msg: `${slug} should be ${exp.name} (#${exp.place}) but has class "${[...wrap.classList].join(' ')}"` });
      }
      const tip = wrap.getAttribute('title') || '';
      const want = `#${exp.place} item level in the guild (${fmt(exp.value)})`;
      if (tip !== want) {
        wrap.setAttribute('data-layout-fail', '1');
        out.push({ check: 'roster-medals', msg: `${slug} tooltip is ${JSON.stringify(tip)}, expected ${JSON.stringify(want)}` });
      }
      if (!mark || mark.textContent.trim() !== String(exp.place)) {
        wrap.setAttribute('data-layout-fail', '1');
        out.push({ check: 'roster-medals', msg: `${slug} badge should read ${exp.place}, got ${JSON.stringify(mark && mark.textContent)}` });
      }
    } else if (wrap.classList.contains('medal') || mark || got) {
      wrap.setAttribute('data-layout-fail', '1');
      out.push({ check: 'roster-medals', msg: `${slug} should have no medal, but has class "${[...wrap.classList].join(' ')}"` });
    }
  }
  if (sizes.length >= 2) {
    const baseW = sizes[0].w;
    const baseH = sizes[0].h;
    const bad = sizes.filter((s) => Math.abs(s.w - baseW) > 0.5 || Math.abs(s.h - baseH) > 0.5);
    if (bad.length) {
      out.push({
        check: 'roster-medals',
        msg: `portrait size should be unchanged by medals (usual ${baseW.toFixed(1)}x${baseH.toFixed(1)}px); off: ${bad.slice(0, 4).map((s) => `${s.slug} ${s.w.toFixed(1)}x${s.h.toFixed(1)}${s.medal ? ' (medal)' : ''}`).join(', ')}`,
      });
    }
  }
  const outsiderMedal = players.filter((p) => !p.inGuild && expected.has(p.id));
  if (outsiderMedal.length) {
    out.push({ check: 'roster-medals', msg: `non-guild character received a medal: ${outsiderMedal.map((p) => p.slug).join(', ')}` });
  }
  if (requireFixtures) {
    const byPlace = new Map();
    for (const exp of expected.values()) {
      if (!byPlace.has(exp.place)) byPlace.set(exp.place, []);
      byPlace.get(exp.place).push(exp);
    }
    for (const place of [1, 2, 3]) {
      if (!byPlace.has(place)) out.push({ check: 'roster-medals', msg: `fixture data has no #${place} (${names[place]}) medal` });
    }
    const bronze = byPlace.get(3) || [];
    if (bronze.length < 2) {
      out.push({ check: 'roster-medals', msg: `expected a tied bronze in the fixtures, found ${bronze.length}` });
    }
    const highOut = players.filter((p) => !p.inGuild && metric(p) != null && (unique[0] == null || metric(p) > unique[0]));
    if (!highOut.length) {
      out.push({ check: 'roster-medals', msg: 'fixture data should include a non-guild character with a higher item level than the guild top' });
    }
  }
  return out;
}

/**
 * Battle.net sign-in state. Signed out: a "Sign in" link at the top of the page. Signed in: the
 * account button instead, exactly the owned characters highlighted as yours on the roster, and one
 * profile row per owned character on the Profile view.
 */
function signInState({ signedIn, owned = [], view = 'roster' }) {
  const out = [];
  const visible = (el) => el && el.getBoundingClientRect().width > 0 && !el.closest('[hidden]');
  const hero = document.querySelector('.hero');
  const btn = document.querySelector('#acct .acct-btn');
  if (!visible(btn)) out.push({ check: 'sign-in', msg: 'no sign-in / account button at the top of the page' });
  else {
    const b = btn.getBoundingClientRect(); const hr = hero.getBoundingClientRect();
    if (b.top < hr.top - 1 || b.bottom > hr.bottom + 1 || b.left < hr.left - 1 || b.right > hr.right + 1) out.push({ check: 'sign-in', msg: 'account button sits outside the page header' });
    const status = document.getElementById('poll-status').getBoundingClientRect();
    if (b.top < status.bottom && Math.abs((b.top + b.bottom) / 2 - (status.top + status.bottom) / 2) > 2) out.push({ check: 'sign-in', msg: 'account button is not centred on the "Updated" pill' });
  }
  if (!signedIn) {
    if (btn && !/^\/api\/auth\/bnet\/login/.test(btn.getAttribute('href') || '')) out.push({ check: 'sign-in', msg: 'signed out, but the button is not "Sign in with Battle.net"' });
    if (document.querySelector('#rows .row.mine')) out.push({ check: 'sign-in', msg: 'signed out, but roster rows are marked as yours' });
    return out;
  }
  if (!btn || !btn.classList.contains('signed-in')) out.push({ check: 'sign-in', msg: 'signed in, but the header still offers "Sign in"' });
  if (view === 'roster') {
    const mine = [...document.querySelectorAll('#rows .row.mine')].map((r) => r.dataset.slug).sort();
    const shown = owned.filter((s) => document.querySelector(`#rows .row[data-slug="${s}"]`)).sort();
    if (mine.join() !== shown.join()) out.push({ check: 'sign-in', msg: `rows marked as yours: ${mine.join(', ') || 'none'}; expected ${shown.join(', ') || 'none'}` });
    if (!shown.length) out.push({ check: 'sign-in', msg: 'none of your characters are on the first roster page' });
    for (const r of document.querySelectorAll('#rows .row.mine')) if (!r.querySelector('.claim-tag.you')) out.push({ check: 'sign-in', msg: `${r.dataset.slug}: no "You" tag` });
  } else {
    const rows = document.querySelectorAll('#view-profile:not([hidden]) .pf-row');
    if (rows.length !== owned.length) out.push({ check: 'sign-in', msg: `profile shows ${rows.length} characters, expected ${owned.length}` });
  }
  return out;
}

/**
 * Key UI that must be present and visible on this page at this window size:
 * in the document, not display:none / visibility:hidden / [hidden], non-zero size,
 * and intersecting the viewport. `wide` is the 1500px+ landscape header layout.
 */
function requiredElements({ page, wide }) {
  const out = [];
  const shown = (el) => {
    if (!el || el.closest('[hidden]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const inView = (el) => {
    if (!shown(el)) return false;
    const r = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    return r.bottom > 1 && r.right > 1 && r.top < vh - 1 && r.left < vw - 1;
  };
  const need = (label, sel, { test, viewport } = {}) => {
    const els = [...document.querySelectorAll(sel)];
    const pred = viewport ? inView : shown;
    const ok = els.find((el) => pred(el) && (!test || test(el)));
    if (ok) return;
    const el = els[0];
    if (el) el.setAttribute('data-layout-fail', '1');
    const why = !els.length ? 'is missing from the page'
      : (el.hidden || el.closest('[hidden]')) ? 'is hidden'
        : getComputedStyle(el).display === 'none' ? 'has display:none'
          : getComputedStyle(el).visibility === 'hidden' ? 'has visibility:hidden'
            : viewport && shown(el) ? 'is not in the viewport'
              : 'is not visible (zero size)';
    out.push({ check: 'required', msg: `${label} (${sel}) ${why}` });
  };

  const publicPage = /^(roster|activity|stats|gear|planning|preview|shame|milestones|signed-in-roster|signed-in-profile|talents-dual|talents-single)$/.test(page);
  if (publicPage) {
    need('Updated pill', '#poll-status', { viewport: true });
    need('sign-in button', '#acct .acct-btn', { viewport: true });
    need('tab bar', 'nav.tabs', { viewport: true });
    need('raid countdown', '#raid-card', {
      viewport: true,
      test: (el) => {
        const label = (el.querySelector('#raid-label')?.textContent || '').trim();
        const count = (el.querySelector('#raid-count')?.textContent || '').trim();
        const ticking = /^\d+d \d{2}h \d{2}m \d{2}s$|^\d{2}:\d{2}:\d{2}$/.test(count);
        if (!ticking) return false;
        // Opening countdown while a raid is still in the future; weekly reset once they have opened.
        if (el.dataset.kind === 'reset') return /^raid reset in$/i.test(label);
        if (el.dataset.kind === 'opening') return /^(raids open in|next raids open in|.+ opens in)$/i.test(label);
        return false;
      },
    });
    if (wide) {
      need('GitHub card', '#gh-card', { viewport: true });
      need('hall of shame card', '.top-left > .card', { viewport: true });
      need('milestones card', '.top-right > .card', { viewport: true });
    } else {
      need('Shame tab', 'nav.tabs a[data-view="shame"]', { viewport: true });
      need('Milestones tab', 'nav.tabs a[data-view="milestones"]', { viewport: true });
    }
  }
  if (page === 'roster' || page === 'signed-in-roster') {
    need('roster rows', '#rows .row');
    need('filter bar', '#view-roster .toolbar');
    if (wide) need('guild overview', '#overview');
    else need('summary tiles', '#view-roster #stats');
    if (page === 'roster') need('item-level medals', '.portrait.medal');
  }
  if (page === 'activity') need('activity feed', '#feed');
  if (page === 'stats') {
    need('Race to 60', '#pace-card');
    need('level trend', '#trend-grid');
    need('logout heat map', '#heat-card');
    const boards = document.getElementById('boards-card');
    if (boards && !boards.hidden) need('Need/Greed leaderboards', '#boards-card');
  }
  if (page === 'gear') {
    need('BiS gear list', '#gear-card');
    need('most wanted', '#wanted-card');
  }
  if (page === 'planning') need('Planning tab body', '#pl-body');
  if (page === 'preview') {
    need('Preview class tabs', '#pv-classes .pv-class-tab');
    need('Preview raid gear body', '#pv-body');
    need('Preview tier sets', '#pv-content .pv-set-card');
  }
  if (page === 'signed-in-profile') need('profile characters', '#profile-card .pf-row');
  if (page === 'talents-dual' || page === 'talents-single') need('talent trees', '.cp-body .tt-tree');
  if (page === 'admin') {
    need('admin panel', '#admin-panel');
    need('player list', '#admin-list');
    need('visitor stats', '#visits-panel');
    need('visitor range picker', '#vis-range');
  }
  return out;
}

/**
 * The "Updated …" pill must keep a constant width as the timer text changes, so the
 * sign-in / character button beside it does not move. Cycles through the texts the
 * pill can show (just now, minutes, hours, days, the next-check countdown, checking,
 * waiting, and a fetch error).
 */
function pollStatusStability() {
  const out = [];
  const pill = document.getElementById('poll-status');
  const text = document.getElementById('poll-text');
  const acct = document.querySelector('#acct .acct-btn');
  if (!pill || !text) {
    out.push({ check: 'poll-status', msg: 'the Updated pill (#poll-status / #poll-text) is missing' });
    return out;
  }
  if (!acct) {
    out.push({ check: 'poll-status', msg: 'no sign-in button beside the Updated pill' });
    return out;
  }
  const samples = [
    'Loading…',
    'Waiting for first update',
    'Updated just now · next check in 0:00',
    'Updated just now · next check in 0:09',
    'Updated just now · next check in 5:00',
    'Updated just now · next check in 9:59',
    'Updated just now · next check in 99:59',
    'Updated 1m ago · next check in 4:59',
    'Updated 9m ago · next check in 4:59',
    'Updated 59m ago · next check in 4:59',
    'Updated 1h ago · next check in 4:59',
    'Updated 9h ago · next check in 4:59',
    'Updated 35h ago · next check in 4:59',
    'Updated 2d ago · next check in 4:59',
    'Updated 59d ago · next check in 4:59',
    'Updated 12/31/2026 · next check in 4:59',
    'Updated just now · checking Blizzard now…',
    'Updated 59m ago · checking Blizzard now…',
    "Couldn't reach the server (Failed to fetch). Retrying…",
  ];
  const orig = text.textContent;
  const width0 = pill.getBoundingClientRect().width;
  const x0 = acct.getBoundingClientRect().left;
  for (const sample of samples) {
    text.textContent = sample;
    const width = pill.getBoundingClientRect().width;
    const x = acct.getBoundingClientRect().left;
    if (Math.abs(width - width0) >= 1 || Math.abs(x - x0) >= 1) {
      pill.setAttribute('data-layout-fail', '1');
      acct.setAttribute('data-layout-fail', '1');
      const bits = [];
      if (Math.abs(width - width0) >= 1) bits.push(`pill width ${width.toFixed(1)}px (was ${width0.toFixed(1)}px)`);
      if (Math.abs(x - x0) >= 1) bits.push(`sign-in button x ${x.toFixed(1)} (was ${x0.toFixed(1)})`);
      out.push({ check: 'poll-status', msg: `${bits.join(', ')} for ${JSON.stringify(sample)}` });
    }
  }
  text.textContent = orig;
  return out;
}

/** Tab labels stay on one line, so the active tab keeps its pill shape. */
function tabLabels() {
  const out = [];
  for (const a of document.querySelectorAll('nav.tabs a')) {
    const cs = getComputedStyle(a);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = a.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const parsed = parseFloat(cs.lineHeight);
    const lh = Number.isFinite(parsed) ? parsed : (parseFloat(cs.fontSize) || 14) * 1.2;
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    if (r.height > pad + lh * 1.6) {
      a.setAttribute('data-layout-fail', '1');
      out.push({ check: 'tab-label', msg: `tab "${(a.textContent || '').trim()}" wraps onto more than one line (${Math.round(r.width)}×${Math.round(r.height)}px)` });
    }
  }
  return out;
}

module.exports = { overlaps, horizontalOverflow, rosterAlignment, textOverflow, sidePanelScroll, talentsPanel, rosterMedals, signInState, requiredElements, pollStatusStability, tabLabels };


