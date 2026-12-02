'use strict';

/**
 * Battle.net accounts that signed in, and the roster characters each one claimed
 * (data/accounts.json).
 *
 * A character is claimed automatically when its owner signs in: Blizzard's account
 * profile lists the account's Forever characters, and the ones on the tracked roster
 * are linked to the account. If a character later turns up on a different account
 * (it was moved), the newest sign-in wins. Nothing else is stored about the account:
 * no access token, no email, only the BattleTag and the account id Blizzard sends.
 *
 * Written only when someone signs in or changes their main, so it costs nothing
 * between sign-ins. The sign-in log (for the admin page) is kept for 90 days.
 */

const fs = require('node:fs');
const path = require('node:path');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const KEEP_MS = 90 * DAY;
const MAX_LOG = 5000;
const RANGES = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY };
const RESULTS = new Set(['ok', 'not_in_guild', 'denied', 'error']);

class Accounts {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'accounts.json');
    // accounts: { [uid]: { bt, first, last, n, chars: [slug], main, total } }
    // log: [{ t, uid, r, c }]  r = result, c = characters claimed
    this.state = { version: 1, accounts: {}, log: [] };
    this.owners = new Map(); // slug -> uid
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const accounts = {};
      for (const [uid, a] of Object.entries(raw?.accounts || {})) {
        if (!a || typeof a !== 'object') continue;
        accounts[uid] = {
          bt: typeof a.bt === 'string' ? a.bt : null,
          first: Number(a.first) || Date.now(),
          last: Number(a.last) || Date.now(),
          n: Number(a.n) || 0,
          chars: Array.isArray(a.chars) ? a.chars.filter((s) => typeof s === 'string') : [],
          main: typeof a.main === 'string' ? a.main : null,
          total: Number(a.total) || 0,
        };
      }
      this.state = { version: 1, accounts, log: Array.isArray(raw?.log) ? raw.log.filter((e) => e && typeof e.t === 'number') : [] };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[accounts] Could not read ${this.file} (${err.message}); starting fresh`);
    }
    this.reindex();
  }

  reindex() {
    this.owners = new Map();
    for (const [uid, a] of Object.entries(this.state.accounts)) for (const slug of a.chars) this.owners.set(slug, uid);
  }

  save() {
    const cutoff = Date.now() - KEEP_MS;
    let log = this.state.log.filter((e) => e.t >= cutoff);
    if (log.length > MAX_LOG) log = log.slice(log.length - MAX_LOG);
    this.state.log = log;
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[accounts] Could not save: ${err.message}`);
    }
  }

  get(uid) { return uid != null ? this.state.accounts[String(uid)] || null : null; }
  ownerOf(slug) { return this.owners.get(slug) || null; }
  count() { return Object.keys(this.state.accounts).length; }

  /**
   * A successful sign-in: links `slugs` (the account's characters on the roster) to the account.
   * total = how many Forever characters the account has in all (for the profile page).
   */
  signIn({ uid, battletag = null, slugs = [], total = 0, now = Date.now() }) {
    const key = String(uid);
    const prev = this.state.accounts[key];
    const chars = [...new Set(slugs)];
    // A character can belong to one account only: the newest sign-in wins.
    for (const slug of chars) {
      const other = this.owners.get(slug);
      if (other && other !== key) {
        const o = this.state.accounts[other];
        o.chars = o.chars.filter((s) => s !== slug);
        if (o.main === slug) o.main = null;
      }
    }
    const main = prev?.main && chars.includes(prev.main) ? prev.main : null;
    this.state.accounts[key] = {
      bt: battletag || prev?.bt || null,
      first: prev?.first || now,
      last: now,
      n: (prev?.n || 0) + 1,
      chars,
      main,
      total: Number(total) || chars.length,
    };
    this.state.log.push({ t: now, uid: key, r: 'ok', c: chars.length });
    this.reindex();
    this.save();
    return this.state.accounts[key];
  }

  /** A sign-in that didn't link anything (cancelled, failed, or no character on the roster). */
  failed(result, { uid = null, now = Date.now() } = {}) {
    this.state.log.push({ t: now, uid: uid != null ? String(uid) : null, r: RESULTS.has(result) ? result : 'error', c: 0 });
    this.save();
  }

  /** Marks one of the account's characters as its main ('' or null clears it). */
  setMain(uid, slug) {
    const a = this.get(uid);
    if (!a) return { error: 'Not signed in', status: 401 };
    if (slug && !a.chars.includes(slug)) return { error: 'That character is not linked to your account', status: 403 };
    a.main = slug || null;
    this.save();
    return { ok: true };
  }

  /** Character slug -> { main: boolean } for public flags (no account details). */
  claimFlags(slug) {
    const uid = this.owners.get(slug);
    if (!uid) return null;
    const a = this.state.accounts[uid];
    return { main: a.main ? a.main === slug : null };
  }

  /**
   * Admin page numbers.
   * roster: { slugs: [slug] } the guild members that can be claimed; nameOf(slug) -> display name.
   */
  summary({ range = '7d', tzOffset = 0, now = Date.now(), rosterSlugs = [], nameOf = (s) => s } = {}) {
    const span = RANGES[range] || RANGES['7d'];
    const from = now - span;
    const offset = -Number(tzOffset || 0) * MIN;
    const hourly = span <= DAY;
    const bucketOf = hourly ? (t) => Math.floor(t / HOUR) : (t) => Math.floor((t + offset) / DAY);
    const firstBucket = bucketOf(from + (hourly ? HOUR : 0));
    const lastBucket = bucketOf(now);
    const series = [];
    for (let b = firstBucket; b <= lastBucket; b++) series.push({ t: hourly ? b * HOUR : b * DAY - offset, n: 0, uids: new Set() });
    const inRange = this.state.log.filter((e) => e.t >= from);
    const ok = inRange.filter((e) => e.r === 'ok');
    for (const e of ok) {
      const s = series[bucketOf(e.t) - firstBucket];
      if (s) { s.n++; s.uids.add(e.uid); }
    }
    const roster = new Set(rosterSlugs);
    const claimed = [...roster].filter((s) => this.owners.has(s)).length;
    const accounts = Object.values(this.state.accounts);
    const bt = (uid) => this.state.accounts[uid]?.bt || null;
    return {
      totals: {
        signIns: ok.length,
        accounts: new Set(ok.map((e) => e.uid)).size,
        newAccounts: accounts.filter((a) => a.first >= from).length,
        failed: inRange.length - ok.length,
        allAccounts: accounts.length,
        roster: roster.size,
        claimed,
      },
      series: series.map((s) => ({ t: s.t, views: s.n, visitors: s.uids.size })),
      recent: inRange.slice(-30).reverse().map((e) => ({
        t: e.t, battletag: e.uid ? bt(e.uid) : null, result: e.r, claimed: e.c,
        characters: e.r === 'ok' && e.uid ? (this.state.accounts[e.uid]?.chars || []).map(nameOf) : [],
      })),
      accounts: Object.entries(this.state.accounts)
        .map(([, a]) => ({ battletag: a.bt, last: a.last, signIns: a.n, characters: a.chars.map(nameOf), main: a.main ? nameOf(a.main) : null }))
        .sort((a, b) => b.last - a.last)
        .slice(0, 100),
    };
  }
}

module.exports = { Accounts };
