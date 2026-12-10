'use strict';

/* Header raid card. Before the scheduled openings it counts down to them; once they
   have opened it stays up and counts down to the weekly reset (src/raids.js, via /api/site). */
(() => {
  const $ = (id) => document.getElementById(id);
  const card = $('raid-card');
  if (!card) return;
  const WEEK = 7 * 24 * 3600e3;
  let raids = [];
  let nextReset = null;
  let offset = 0; // server clock minus ours
  let timer = null;

  const two = (n) => String(n).padStart(2, '0');
  function countdown(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400);
    const hh = two(Math.floor((s % 86400) / 3600));
    const mm = two(Math.floor((s % 3600) / 60));
    const ss = two(s % 60);
    return d ? `${d}d ${hh}h ${mm}m ${ss}s` : `${hh}:${mm}:${ss}`;
  }
  const when = (t) => new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const sizes = (list) => {
    const s = list.map((r) => r.size).filter(Boolean).sort((a, b) => a - b);
    return s.length > 1 ? `${s.slice(0, -1).join(', ')} & ${s[s.length - 1]}-man` : s.length ? `${s[0]}-man` : '';
  };
  // A reset timestamp from page load can pass while the tab stays open. Step whole weeks.
  function futureReset(now) {
    let at = nextReset;
    if (!Number.isFinite(at)) return null;
    for (let i = 0; i < 520 && at <= now; i++) at += WEEK;
    return at > now ? at : null;
  }
  function hide() {
    card.hidden = true;
    delete card.dataset.kind;
    delete card.dataset.at;
    clearInterval(timer);
  }

  function render() {
    const now = Date.now() + offset;
    const upcoming = raids.filter((r) => r.at > now);
    if (!raids.length) { hide(); return; }
    card.hidden = false;
    const notes = [...new Set(raids.map((r) => r.note).filter(Boolean))];

    if (upcoming.length) {
      const nextAt = Math.min(...upcoming.map((r) => r.at));
      const batch = upcoming.filter((r) => r.at === nextAt);
      const all = batch.length === raids.length;
      card.dataset.kind = 'opening';
      card.dataset.at = String(nextAt);
      card.title = [...raids.map((r) => `${r.name}${r.size ? ` (${r.size}-man)` : ''}: ${when(r.at)}`), ...notes].join('\n');
      $('raid-label').textContent = all ? 'Raids open in' : batch.length > 1 ? 'Next raids open in' : `${batch[0].name} opens in`;
      $('raid-count').textContent = countdown(nextAt - now);
      $('raid-sub').textContent = `${batch.length > 1 || all ? sizes(batch) : `${batch[0].size}-man`} · ${when(nextAt)}`;
      return;
    }

    const at = futureReset(now);
    if (at == null) { hide(); return; }
    card.dataset.kind = 'reset';
    card.dataset.at = String(at);
    const utc = new Date(at).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
    card.title = [`Weekly raid reset`, when(at), `${utc} UTC`, ...notes].join('\n');
    $('raid-label').textContent = 'Raid reset in';
    $('raid-count').textContent = countdown(at - now);
    $('raid-sub').textContent = when(at);
  }

  window.WFRaids = {
    set(list, serverNow, meta) {
      raids = (Array.isArray(list) ? list : []).filter((r) => Number.isFinite(r.at));
      if (Number.isFinite(serverNow)) offset = serverNow - Date.now();
      const info = meta && typeof meta === 'object' ? meta : {};
      nextReset = Number.isFinite(info.nextReset) ? info.nextReset : null;
      clearInterval(timer);
      render();
      if (!card.hidden) timer = setInterval(() => { if (!document.hidden) render(); }, 1000);
    },
  };
  // If /api/site resolved before this file ran, apply the stashed payload now.
  if (window.WFRaidsPending) {
    const pending = window.WFRaidsPending;
    window.WFRaidsPending = null;
    window.WFRaids.set(pending.raids, pending.now, pending);
  }
})();
