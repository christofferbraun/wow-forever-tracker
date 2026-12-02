'use strict';

/* Battle.net sign-in: the button beside "Updated …" at the top of the page, the Profile view
   (#profile: your claimed characters, nickname, role, BiS list, main), and WF.account for the
   other scripts (roster highlight, Planning tab). */
(() => {
  const { h, api, avatar, classColor, displayName, roleBadge } = window.WF;
  const $ = (id) => document.getElementById(id);
  const RETURNABLE = new Set(['roster', 'activity', 'stats', 'gear', 'planning', 'profile']);

  let me = { configured: false, signedIn: false, characters: [], main: null };
  let profile = null;
  let profileError = '';
  let active = false;
  const listeners = new Set();

  const currentView = () => {
    const v = location.hash.slice(1).split('?')[0];
    return RETURNABLE.has(v) ? v : 'roster';
  };
  const loginHref = (view = currentView()) => `/api/auth/bnet/login?return=${encodeURIComponent(view)}`;
  const mine = new Set();

  // --- toast (shared with the Planning tab's) ----------------------------------
  let toastTimer = null;
  function toast(msg) {
    const el = $('pl-toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  // Back from Battle.net: #<view>?auth=ok|denied|not_in_guild|error|unconfigured
  const authResult = (() => {
    const m = /^#([a-z]+)\?(?:.*&)?auth=([a-z_]+)/.exec(location.hash);
    if (!m) return null;
    history.replaceState(null, '', `#${m[1]}`);
    return m[2];
  })();

  async function load() {
    try {
      me = await api('/api/me');
    } catch { /* keep signed out */ }
    mine.clear();
    for (const s of me.characters || []) mine.add(s);
    renderButton();
    for (const fn of listeners) { try { fn(me); } catch { /* ignore */ } }
    if (active) loadProfile();
    return me;
  }

  // --- header button -------------------------------------------------------------

  const personIcon = () => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '15'); svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z']) {
      const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); svg.append(p);
    }
    return svg;
  };

  function renderButton() {
    const slot = $('acct');
    if (!slot) return;
    if (me.signedIn) {
      const c = me.character;
      const name = c ? (c.data?.name || c.firstName) : (me.battletag || '').split('#')[0];
      slot.replaceChildren(h('a.acct-btn.signed-in', { href: '#profile', title: `Signed in as ${me.battletag} · your characters` },
        c ? avatar(c, 'xs') : personIcon(), h('span.acct-name', name || 'Profile')));
    } else if (me.configured) {
      const a = h('a.acct-btn', { href: loginHref(), title: 'Sign in with Battle.net to claim your characters' },
        personIcon(), h('span.acct-name', h('span.acct-long', 'Sign in with Battle.net'), h('span.acct-short', 'Sign in')));
      a.addEventListener('click', () => { a.href = loginHref(); });
      slot.replaceChildren(a);
    } else {
      slot.replaceChildren();
    }
  }

  // --- profile view --------------------------------------------------------------

  async function loadProfile() {
    if (!me.signedIn) { profile = null; renderProfile(); return; }
    try {
      profile = await api('/api/me/profile');
      profileError = '';
    } catch (err) {
      profileError = err.message;
      if (err.status === 401) { profile = null; me = { ...me, signedIn: false }; renderButton(); }
    }
    renderProfile();
  }

  async function signOut() {
    try {
      await api('/api/auth/bnet/logout', { method: 'POST' });
      toast('Signed out');
    } catch (err) { toast(err.message); }
    await load();
    renderProfile();
  }

  async function patch(c, body, ctl) {
    ctl.disabled = true;
    try {
      const r = await api(`/api/me/characters/${encodeURIComponent(c.slug)}`, { method: 'PATCH', body });
      Object.assign(c, r.character);
      toast('Saved. The roster shows it on its next refresh.');
      document.dispatchEvent(new CustomEvent('wf:profile-saved'));
    } catch (err) {
      toast(err.message);
    }
    renderProfile();
  }

  async function setMain(slug) {
    try {
      await api('/api/me/main', { method: 'PUT', body: { slug } });
      await load();
      await loadProfile();
      document.dispatchEvent(new CustomEvent('wf:profile-saved'));
    } catch (err) { toast(err.message); }
  }

  const lockTip = 'Set by an admin. Ask an admin to change it.';

  function charRow(c) {
    const color = classColor(c.data);
    const d = c.data || {};
    const nick = h('input.pf-nick', { value: c.nickname, maxlength: 32, placeholder: 'Nickname', 'aria-label': `Nickname for ${displayName(c)}`, disabled: c.locked.nickname, title: c.locked.nickname ? lockTip : 'Shown next to the name on the roster' });
    nick.addEventListener('change', () => patch(c, { nickname: nick.value }, nick));
    nick.addEventListener('keydown', (e) => { if (e.key === 'Enter') nick.blur(); });

    const auto = c.role && c.role.from !== 'admin' ? ` (${c.role.label})` : '';
    const role = h('select.pf-role', { 'aria-label': `Role for ${displayName(c)}`, disabled: c.locked.roleOverride, title: c.locked.roleOverride ? lockTip : 'Role on the roster (Auto = from talents and gear)' },
      h('option', { value: '' }, `Role: Auto${auto}`),
      c.roleOptions.map((o) => h('option', { value: o.key, selected: o.key === c.roleOverride ? true : null }, `Role: ${o.label}`)));
    role.addEventListener('change', () => patch(c, { roleOverride: role.value }, role));

    let spec = null;
    if (c.specOptions?.length) {
      spec = h('select.pf-spec', { 'aria-label': `BiS list for ${displayName(c)}`, disabled: c.locked.specOverride, title: c.locked.specOverride ? lockTip : 'BiS list on the Gear and Planning tabs (Auto = from talents)' },
        h('option', { value: '' }, 'BiS list: Auto'),
        c.specOptions.map((o) => h('option', { value: o.key, selected: o.key === c.specOverride ? true : null }, `BiS list: ${o.name}`)));
      spec.addEventListener('change', () => patch(c, { specOverride: spec.value }, spec));
    }

    const mainBtn = h(`button.btn.small.pf-main${c.main ? '.on' : '.ghost'}`, {
      type: 'button', 'aria-pressed': String(c.main),
      title: c.main ? 'Your main. Click to clear.' : 'Mark as your main; your other characters show as alts',
      onclick: () => setMain(c.main ? '' : c.slug),
    }, c.main ? '★ Main' : 'Set as main');

    return h(`div.pf-row${c.main ? '.is-main' : ''}`,
      avatar(c),
      h('div.pf-who',
        h('a.char-name', { href: `#c/${encodeURIComponent(c.slug)}`, style: color ? { color } : null }, displayName(c)),
        h('span.char-sub',
          d.level != null ? h('span', `${d.level} ${d.className || ''}`.trim()) : null,
          c.rankName ? h('span.rank-name', c.rankName) : null,
          c.prebis ? h('span', `Pre-BiS ${c.prebis.pct}%`) : null,
          c.role ? roleBadge(c.role) : null)),
      h('div.pf-controls', mainBtn, nick, role, spec),
    );
  }

  function renderProfile() {
    const card = $('profile-card');
    if (!card) return;
    if (!me.signedIn) {
      card.replaceChildren(
        h('div.card-head', h('h2', 'Your characters')),
        h('p.pf-lead', 'Sign in with Battle.net and your characters in the guild are linked to you automatically. Then you can set their nickname, role and BiS list, and pick your main.'),
        me.configured
          ? h('a.btn.primary', { href: loginHref('profile') }, 'Sign in with Battle.net')
          : h('p.muted', 'Battle.net sign-in is not set up on this server yet.'),
        h('p.pf-foot', 'Only your BattleTag and which characters are yours are kept. Battle.net never shares your password or email with this site.'),
      );
      return;
    }
    if (!profile) {
      card.replaceChildren(h('div.card-head', h('h2', 'Your characters')), h('p.muted', profileError || 'Loading…'));
      return;
    }
    const n = profile.characters.length;
    card.replaceChildren(
      h('div.card-head.pf-head',
        h('div', h('h2', 'Your characters'),
          h('span.card-sub', `${profile.battletag} · ${n} on the roster${profile.accountCharacters > n ? ` of ${profile.accountCharacters} on your account` : ''}`)),
        h('div.pf-actions',
          h('a.btn.small', { href: loginHref('profile'), title: 'Sign in again to pick up characters that joined the guild since' }, 'Refresh characters'),
          h('button.btn.small.ghost', { type: 'button', onclick: signOut }, 'Sign out'))),
      n ? h('div.pf-list', ...profile.characters.map(charRow))
        : h('p.muted', 'None of your characters are on the roster right now. New characters show up after level 10 and a logout; then use Refresh characters.'),
      h('p.pf-foot', 'Nickname, role and BiS list show on the roster, Gear and Planning tabs for everyone. Settings an admin made are locked here. Your main is starred; your other characters show as alts.'),
    );
  }

  document.addEventListener('wf:view', (e) => {
    active = e.detail === 'profile';
    if (active) { renderProfile(); loadProfile(); }
  });

  const RESULT_TEXT = {
    denied: 'Battle.net sign-in was cancelled.',
    not_in_guild: 'Signed in, but none of your Battle.net characters are on the guild roster yet.',
    unconfigured: 'Battle.net sign-in is not set up on this server yet.',
    error: 'Battle.net sign-in failed. Please try again.',
  };

  window.WF.account = {
    get state() { return me; },
    isMine: (slug) => mine.has(slug),
    onChange(fn) { listeners.add(fn); },
    loginHref,
    toast,
    ready: load().then((m) => {
      if (authResult === 'ok') toast(m.signedIn ? `Signed in as ${m.battletag} · ${m.characters.length} character${m.characters.length === 1 ? '' : 's'} linked` : RESULT_TEXT.error);
      else if (authResult) toast(RESULT_TEXT[authResult] || RESULT_TEXT.error);
      return m;
    }),
  };
})();
