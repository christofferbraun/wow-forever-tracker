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
 * between sign-ins. The current UTC month of the sign-in log lives in accounts.json;
 * closed months are written once to data/accounts/YYYY-MM.json and kept indefinitely.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  monthOf, monthsOverlapping, parseRange, makeSeries, writeAtomic,
} = require('./months');

const RESULTS = new Set(['ok', 'not_in_guild', 'denied', 'error']);
const MONTH_FILE = /^\d{4}-\d{2}\.json$/;

class Accounts {
  constructor(dataDir, { now } = {}) {
    this.file = path.join(dataDir, 'accounts.json');
    this.dir = path.join(dataDir, 'accounts');
    this.nowFn = now || Date.now;
    // accounts: { [uid]: { bt, first, last, n, chars: [slug], main, total } }
    // log: [{ t, uid, r, c }]  r = result, c = characters claimed (current month)
    this.state = { version: 1, accounts: {}, log: [] };
    this.owners = new Map(); // slug -> uid
    this.monthList = [];
    this.logCache = new Map();
    this.load();
  }

  now() { return this.nowFn(); }
  archivePath(ym) { return path.join(this.dir, `${ym}.json`); }

  listArchiveMonths() {
    const months = [];
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (MONTH_FILE.test(name)) months.push(name.slice(0, 7));
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[accounts] Could not list ${this.dir} (${err.message})`);
    }
    months.sort();
    return months;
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
    this.monthList = this.listArchiveMonths();
    this.reindex();
    if (this.roll()) this.save({ rolled: true });
  }

  reindex() {
    this.owners = new Map();
    for (const [uid, a] of Object.entries(this.state.accounts)) for (const slug of a.chars) this.owners.set(slug, uid);
  }

  /**
   * Move past-month log entries into write-once data/accounts/YYYY-MM.json files.
   * Existing archives are left untouched. Returns whether the live log changed.
   */
  roll() {
    const current = monthOf(this.now());
    const groups = new Map();
    const keep = [];
    for (const e of this.state.log) {
      const ym = monthOf(e.t);
      if (ym >= current) keep.push(e);
      else {
        let g = groups.get(ym);
        if (!g) groups.set(ym, g = []);
        g.push(e);
      }
    }
    if (!groups.size) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    for (const [ym, entries] of groups) {
      const file = this.archivePath(ym);
      if (!fs.existsSync(file)) {
        writeAtomic(file, { version: 1, month: ym, log: entries });
        this.logCache.set(ym, entries);
      }
    }
    this.state.log = keep;
    this.monthList = this.listArchiveMonths();
    return true;
  }

  save({ rolled = false } = {}) {
    if (!rolled) this.roll();
    try {
      writeAtomic(this.file, this.state);
    } catch (err) {
      console.error(`[accounts] Could not save: ${err.message}`);
    }
  }

  get(uid) { return uid != null ? this.state.accounts[String(uid)] || null : null; }
  ownerOf(slug) { return this.owners.get(slug) || null; }
  count() { return Object.keys(this.state.accounts).length; }

  loadLogMonth(ym) {
    if (this.logCache.has(ym)) return this.logCache.get(ym);
    try {
      const raw = JSON.parse(fs.readFileSync(this.archivePath(ym), 'utf8'));
      const log = Array.isArray(raw.log) ? raw.log.filter((e) => e && typeof e.t === 'number') : [];
      this.logCache.set(ym, log);
      return log;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[accounts] Could not read ${this.archivePath(ym)} (${err.message})`);
      return [];
    }
  }

  logsIn(from, to) {
    const current = monthOf(this.now());
    const out = [];
    for (const ym of monthsOverlapping(from, to)) {
      if (ym >= current) continue;
      for (const e of this.loadLogMonth(ym)) if (e.t >= from && e.t < to) out.push(e);
    }
    for (const e of this.state.log) if (e.t >= from && e.t < to) out.push(e);
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  earliest() {
    const firstLive = this.state.log[0]?.t;
    const firstArchived = this.monthList[0] ? this.loadLogMonth(this.monthList[0])[0]?.t : null;
    const t = [firstLive, firstArchived].filter((n) => Number.isFinite(n));
    return t.length ? Math.min(...t) : null;
  }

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
  summary({ range = '7d', tzOffset = 0, now = this.now(), from = null, to = null, rosterSlugs = [], nameOf = (s) => s } = {}) {
    this.roll();
    if (from == null || to == null) {
      const parsed = parseRange(range, now, this.earliest());
      range = parsed.range;
      from = parsed.from;
      to = parsed.to;
    }
    const { bucket, hourly, series, index } = makeSeries(from, Math.min(now, to - 1), tzOffset);
    const inRange = this.logsIn(from, to);
    const ok = inRange.filter((e) => e.r === 'ok');
    for (const e of ok) {
      const s = series[index(e.t)];
      if (s) { s.views++; s.ips.add(e.uid); }
    }
    const roster = new Set(rosterSlugs);
    const claimed = [...roster].filter((s) => this.owners.has(s)).length;
    const accounts = Object.values(this.state.accounts);
    const bt = (uid) => this.state.accounts[uid]?.bt || null;
    return {
      totals: {
        signIns: ok.length,
        accounts: new Set(ok.map((e) => e.uid)).size,
        newAccounts: accounts.filter((a) => a.first >= from && a.first < to).length,
        failed: inRange.length - ok.length,
        allAccounts: accounts.length,
        roster: roster.size,
        claimed,
      },
      series: series.map((s) => ({ t: s.t, views: s.views, visitors: s.ips.size })),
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
