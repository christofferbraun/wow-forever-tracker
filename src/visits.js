'use strict';

/**
 * Cookieless visitor log for the admin page.
 *
 * Every load of the public page is recorded server-side with the visitor's IP, the
 * country Cloudflare reports, the user agent and the referring site. Nothing is stored
 * in the visitor's browser. The page then polls /api/players every 30 s while its tab
 * is visible; those polls are matched back to the latest page load from the same IP +
 * user agent to measure time on the page, to see which tabs were opened and to count
 * who is online right now.
 *
 * The current UTC month lives in data/visits.json (rewritten on a timer). Closed months
 * are written once to data/visits/YYYY-MM.json and never rewritten. There is no
 * retention limit: history is kept indefinitely. Existing data is split into monthly
 * files on first start.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  MIN, HOUR, DAY, monthOf, monthStart, monthEnd, monthsOverlapping,
  parseRange, makeSeries, writeAtomic,
} = require('./months');

const ONLINE_MS = 2.5 * MIN; // the page polls every 30 s while visible
const ACTIVE_GAP_MS = 90 * 1000; // a gap longer than this means the tab was hidden or closed
const ATTACH_MS = 12 * HOUR; // polls this long after a page load still count toward it
const SAVE_EVERY_MS = MIN;
// Time-on-page updates from the page's 30 s polls only change durations, so they're written
// less often (the admin page reads from memory; shutdown still writes everything).
const PING_SAVE_MS = 5 * MIN;

// Link previews (someone pasted the URL in a chat app) are worth seeing on their own.
const PREVIEWS = [
  [/Discordbot/i, 'Discord'], [/Slackbot|Slack-ImgProxy/i, 'Slack'], [/TelegramBot/i, 'Telegram'],
  [/WhatsApp/i, 'WhatsApp'], [/facebookexternalhit|Facebot|meta-externalagent/i, 'Facebook / iMessage'],
  [/Twitterbot/i, 'X / Twitter'], [/redditbot/i, 'Reddit'], [/SkypeUriPreview/i, 'Skype'],
  [/LinkedInBot/i, 'LinkedIn'], [/Embedly|vkShare|Iframely/i, 'Embed service'],
];
const BOT_RE = /bot\b|bot\/|crawl|spider|slurp|preview|curl|wget|python|httpclient|okhttp|go-http|axios|node-fetch|undici|headless|lighthouse|uptime|monitor|scanner|zgrab|masscan|libwww|java\/|ruby|php\//i;

function botName(ua) {
  if (!ua) return 'No user agent';
  for (const [re, name] of PREVIEWS) if (re.test(ua)) return `${name} link preview`;
  if (!BOT_RE.test(ua) && /Mozilla\/|Opera\//.test(ua)) return null;
  const m = ua.match(/([A-Za-z][\w.-]*(?:bot|crawler|spider))/i) || ua.match(/^([\w.-]+)/);
  return m ? m[1].slice(0, 40) : 'Other bot';
}

function parseUA(ua = '') {
  const os = /Windows/.test(ua) ? 'Windows'
    : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
      : /Android/.test(ua) ? 'Android'
        : /CrOS/.test(ua) ? 'ChromeOS'
          : /Macintosh|Mac OS X/.test(ua) ? 'macOS'
            : /Linux/.test(ua) ? 'Linux' : 'Other';
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
      : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
        : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
          : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari' : 'Other';
  const device = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'Tablet'
    : /Mobi|iPhone|iPod|Android/.test(ua) ? 'Phone' : 'Desktop';
  return { os, browser, device };
}

const cleanIp = (ip) => String(ip || '').replace(/^::ffff:/, '').slice(0, 45) || 'unknown';
const PRIVATE_RE = /^(::ffff:)?(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)|^::1$|^f[cd]/i;

/** The visitor's IP: Cloudflare's CF-Connecting-IP when the request came through cloudflared, else req.ip. */
function clientIp(req) {
  const cf = req.get('cf-connecting-ip');
  return cleanIp(cf && PRIVATE_RE.test(req.socket?.remoteAddress || '') ? cf : req.ip);
}

function referrerHost(req) {
  const ref = req.get('referer');
  if (!ref) return null;
  try {
    const host = new URL(ref).hostname.replace(/^www\./, '');
    return host && host !== req.hostname ? host.slice(0, 80) : null;
  } catch { return null; }
}

function country(req) {
  const c = String(req.get('cf-ipcountry') || '').toUpperCase();
  return /^[A-Z][A-Z0-9]$/.test(c) && c !== 'XX' ? c : null;
}

const MONTH_FILE = /^\d{4}-\d{2}\.json$/;

class Visits {
  constructor(dataDir, { now } = {}) {
    this.file = path.join(dataDir, 'visits.json');
    this.dir = path.join(dataDir, 'visits');
    this.nowFn = now || Date.now;
    // hits: { t, ip, u (index into uas), c, r, a (admin), b (bot name), dur, last, tabs, w (BattleTag when signed in) }
    this.state = { version: 2, hits: [], uas: [], labels: {}, mine: [], trackingSince: null, seen: {} };
    this.uaIndex = new Map();
    this.latest = new Map(); // ip|u -> most recent page-load hit
    this.online = new Map(); // ip|u -> { at, ip, u, admin }
    this.mine = new Set(); // ip|u keys seen with an admin session
    this.seen = new Map(); // ip -> first human visit
    this.monthList = [];
    this.archiveCache = new Map(); // YYYY-MM -> { hits, uas, summary }
    this.dirty = false;
    this.pingDirty = false;
    this.savedAt = Date.now();
    this.load();
    this.timer = setInterval(() => this.save({ timer: true }), SAVE_EVERY_MS);
    this.timer.unref();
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
      if (err.code !== 'ENOENT') console.error(`[visits] Could not list ${this.dir} (${err.message})`);
    }
    months.sort();
    return months;
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = {
        version: 2,
        hits: Array.isArray(raw.hits) ? raw.hits : [],
        uas: Array.isArray(raw.uas) ? raw.uas : [],
        labels: raw.labels && typeof raw.labels === 'object' ? raw.labels : {},
        mine: Array.isArray(raw.mine) ? raw.mine : [],
        trackingSince: Number(raw.trackingSince) || null,
        seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
      };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[visits] Could not read ${this.file} (${err.message}); starting a new log`);
    }
    this.state.uas.forEach((ua, i) => this.uaIndex.set(ua, i));
    for (const hit of this.state.hits) if (!hit.b) this.latest.set(`${hit.ip}|${hit.u}`, hit);
    this.mine = new Set(this.state.mine);
    this.monthList = this.listArchiveMonths();
    this.rebuildSeen();
    if (!this.state.trackingSince) {
      const earliestHit = this.state.hits[0]?.t;
      const earliestMonth = this.monthList[0] ? this.peekArchive(this.monthList[0])?.summary?.first : null;
      const t = [earliestHit, earliestMonth].filter((n) => Number.isFinite(n));
      this.state.trackingSince = t.length ? Math.min(...t) : null;
    }
    if (this.roll()) this.save();
    else this.reindexLive();
  }

  /** Merge first-seen IPs from archives and the live file (once on load, then kept up to date). */
  rebuildSeen() {
    this.seen = new Map();
    const add = (ip, t) => {
      if (!ip || !Number.isFinite(t)) return;
      const prev = this.seen.get(ip);
      if (prev == null || t < prev) this.seen.set(ip, t);
    };
    if (this.state.seen && Object.keys(this.state.seen).length) {
      for (const [ip, t] of Object.entries(this.state.seen)) add(ip, Number(t));
    } else {
      for (const ym of this.monthList) {
        const firstByIp = this.peekArchive(ym)?.summary?.firstByIp;
        if (firstByIp) {
          for (const [ip, t] of Object.entries(firstByIp)) add(ip, Number(t));
        } else {
          const { hits } = this.loadMonth(ym);
          for (const h of hits) if (!h.b) add(h.ip, h.t);
        }
      }
    }
    for (const h of this.state.hits) if (!h.b) add(h.ip, h.t);
    this.state.seen = Object.fromEntries(this.seen);
  }

  peekArchive(ym) {
    if (this.archiveCache.has(ym)) return this.archiveCache.get(ym);
    try {
      const raw = JSON.parse(fs.readFileSync(this.archivePath(ym), 'utf8'));
      const data = {
        month: ym,
        hits: Array.isArray(raw.hits) ? raw.hits : [],
        uas: Array.isArray(raw.uas) ? raw.uas : [],
        summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
      };
      this.archiveCache.set(ym, data);
      return data;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[visits] Could not read ${this.archivePath(ym)} (${err.message})`);
      return null;
    }
  }

  loadMonth(ym) { return this.peekArchive(ym) || { month: ym, hits: [], uas: [], summary: null }; }

  /**
   * Move hits from past UTC months into write-once data/visits/YYYY-MM.json files.
   * An existing archive is left untouched; leftover live hits for that month are dropped
   * (they were copied before the previous write). Returns whether anything changed.
   */
  roll() {
    const current = monthOf(this.now());
    const groups = new Map();
    const keep = [];
    for (const h of this.state.hits) {
      const ym = monthOf(h.t);
      if (ym >= current) keep.push(h);
      else {
        let g = groups.get(ym);
        if (!g) groups.set(ym, g = []);
        g.push(h);
      }
    }
    if (!groups.size) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    for (const [ym, hits] of groups) {
      const file = this.archivePath(ym);
      if (!fs.existsSync(file)) this.writeArchive(ym, hits);
      // If the file already exists, do not rewrite it.
    }
    this.state.hits = keep;
    this.monthList = this.listArchiveMonths();
    this.reindexLive();
    this.dirty = true;
    return true;
  }

  writeArchive(ym, hits) {
    const used = [...new Set(hits.map((h) => h.u))].sort((a, b) => a - b);
    const remap = new Map(used.map((old, i) => [old, i]));
    const uas = used.map((i) => this.state.uas[i]);
    const frozen = hits.map((h) => {
      const out = { ...h, u: remap.get(h.u) };
      if (!out.a && this.mine.has(`${h.ip}|${h.u}`)) out.a = 1;
      return out;
    });
    const summary = monthSummary(frozen);
    writeAtomic(this.archivePath(ym), { version: 1, month: ym, hits: frozen, uas, summary });
    this.archiveCache.set(ym, { month: ym, hits: frozen, uas, summary });
    for (const [ip, t] of Object.entries(summary.firstByIp)) {
      const prev = this.seen.get(ip);
      if (prev == null || t < prev) this.seen.set(ip, t);
    }
    this.state.seen = Object.fromEntries(this.seen);
  }

  reindexLive() {
    const hits = this.state.hits;
    const used = [...new Set(hits.map((h) => h.u))].sort((a, b) => a - b);
    const remap = new Map(used.map((old, i) => [old, i]));
    const uas = used.map((i) => this.state.uas[i]);
    for (const h of hits) h.u = remap.get(h.u);
    const remapKey = (k) => {
      const [ip, u] = k.split('|');
      return remap.has(Number(u)) ? `${ip}|${remap.get(Number(u))}` : null;
    };
    this.state = { ...this.state, hits, uas, mine: [...this.mine].map(remapKey).filter(Boolean), seen: Object.fromEntries(this.seen) };
    this.uaIndex = new Map(uas.map((ua, i) => [ua, i]));
    this.mine = new Set(this.state.mine);
    this.latest = new Map();
    for (const h of hits) if (!h.b) this.latest.set(`${h.ip}|${h.u}`, h);
    const online = new Map();
    for (const [k, o] of this.online) {
      const nk = remapKey(k);
      if (nk) online.set(nk, { ...o, u: remap.get(o.u) });
    }
    this.online = online;
  }

  save({ timer = false } = {}) {
    const pingDue = this.pingDirty && (!timer || Date.now() - this.savedAt >= PING_SAVE_MS);
    if (timer) this.roll();
    if (!this.dirty && !pingDue) return;
    this.roll();
    this.reindexLive();
    try {
      writeAtomic(this.file, this.state);
      this.dirty = false;
      this.pingDirty = false;
      this.savedAt = Date.now();
    } catch (err) {
      console.error(`[visits] Could not save: ${err.message}`);
    }
  }

  close() {
    clearInterval(this.timer);
    this.save();
  }

  uaId(ua) {
    const s = String(ua || '').slice(0, 400);
    let i = this.uaIndex.get(s);
    if (i === undefined) {
      i = this.state.uas.push(s) - 1;
      this.uaIndex.set(s, i);
    }
    return i;
  }

  /** A load of the public page. account: the visitor's BattleTag when signed in with Battle.net. */
  pageView(req, isAdmin, account = null) {
    const now = Date.now();
    const ip = clientIp(req);
    const ua = req.get('user-agent') || '';
    const u = this.uaId(ua);
    const key = `${ip}|${u}`;
    const hit = { t: now, ip, u, c: country(req), r: referrerHost(req), dur: 0, last: now };
    const bot = botName(ua);
    if (bot) hit.b = bot;
    if (isAdmin) { hit.a = 1; this.mine.add(key); }
    if (account) hit.w = String(account).slice(0, 40);
    this.state.hits.push(hit);
    if (!bot) {
      this.latest.set(key, hit);
      if (!this.seen.has(ip)) {
        this.seen.set(ip, now);
        this.state.seen[ip] = now;
      }
    }
    if (!this.state.trackingSince) this.state.trackingSince = now;
    this.dirty = true;
  }

  /** The page's own API calls: extend time on page, note tabs, mark online. */
  ping(req, isAdmin, tab = null, account = null) {
    const now = Date.now();
    const ip = clientIp(req);
    const ua = req.get('user-agent') || '';
    const u = this.uaIndex.get(String(ua).slice(0, 400));
    if (u === undefined) return; // never loaded the page (or a script hitting the API)
    const key = `${ip}|${u}`;
    const hit = this.latest.get(key);
    if (!hit || now - hit.t > ATTACH_MS) return;
    if (isAdmin && !this.mine.has(key)) { this.mine.add(key); this.dirty = true; }
    if (now - hit.last <= ACTIVE_GAP_MS) hit.dur += now - hit.last;
    hit.last = now;
    if (tab && !(hit.tabs || []).includes(tab)) hit.tabs = [...(hit.tabs || []), tab];
    if (account && hit.w !== account) { hit.w = String(account).slice(0, 40); this.dirty = true; } // signed in after the page loaded
    this.online.set(key, { at: now, ip, u, since: this.online.get(key)?.at > now - ONLINE_MS ? this.online.get(key).since : now });
    this.pingDirty = true;
  }

  setLabel(ip, label) {
    const k = cleanIp(ip);
    const v = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (v) this.state.labels[k] = v; else delete this.state.labels[k];
    this.dirty = true;
    this.save();
  }

  clear() {
    for (const ym of this.monthList) {
      try { fs.unlinkSync(this.archivePath(ym)); } catch (err) {
        if (err.code !== 'ENOENT') console.error(`[visits] Could not remove ${this.archivePath(ym)} (${err.message})`);
      }
    }
    try { fs.rmdirSync(this.dir); } catch { /* still has something else, or missing */ }
    this.archiveCache.clear();
    this.monthList = [];
    this.seen = new Map();
    this.state = { version: 2, hits: [], uas: [], labels: this.state.labels, mine: [], trackingSince: null, seen: {} };
    this.uaIndex = new Map(); this.latest = new Map(); this.online = new Map(); this.mine = new Set();
    this.dirty = true;
    this.save();
  }

  months() {
    const set = new Set(this.monthList);
    for (const h of this.state.hits) set.add(monthOf(h.t));
    return [...set].sort();
  }

  /** Hits in [from, to), each with a resolved user-agent string on `_ua`. */
  hitsIn(from, to) {
    const out = [];
    const current = monthOf(this.now());
    for (const ym of monthsOverlapping(from, to)) {
      if (ym >= current) continue;
      const { hits, uas } = this.loadMonth(ym);
      for (const h of hits) if (h.t >= from && h.t < to) out.push({ ...h, _ua: uas[h.u] });
    }
    for (const h of this.state.hits) {
      if (h.t >= from && h.t < to) out.push({ ...h, _ua: this.state.uas[h.u] });
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  /**
   * Aggregates for the admin page.
   * range: '24h' | '7d' | '30d' | '90d' | '1y' | 'all' | 'YYYY-MM';
   * hideMine: skip the admin's own visits;
   * tzOffset: the browser's Date#getTimezoneOffset(), so days split at local midnight.
   */
  summary({ range = '7d', hideMine = true, tzOffset = 0, now = this.now() } = {}) {
    this.roll();
    const since = this.state.trackingSince;
    const parsed = parseRange(range, now, since);
    const { from, to } = parsed;
    range = parsed.range;
    const offset = -Number(tzOffset || 0) * MIN; // local = utc + offset
    const dayOf = (t) => Math.floor((t + offset) / DAY);
    const isMine = (h) => h.a === 1 || this.mine.has(`${h.ip}|${h.u}`);
    const labels = this.state.labels;
    const describe = (h) => parseUA(h._ua);

    const inRange = this.hitsIn(from, to);
    const humans = inRange.filter((h) => !h.b && !(hideMine && isMine(h)));
    const bots = inRange.filter((h) => h.b);

    const { bucket, hourly, series, index } = makeSeries(from, Math.min(now, to - 1), tzOffset);
    for (const h of humans) {
      const s = series[index(h.t)];
      if (s) { s.views++; s.ips.add(h.ip); }
    }

    // Per IP.
    const byIp = new Map();
    for (const h of humans) {
      let v = byIp.get(h.ip);
      if (!v) byIp.set(h.ip, v = { ip: h.ip, label: labels[h.ip] || '', views: 0, days: new Set(), first: h.t, last: h.t, time: 0, country: null, u: h._ua, tabs: new Set(), mine: false, account: null });
      if (h.w) v.account = h.w;
      v.views++;
      v.days.add(dayOf(h.t));
      v.first = Math.min(v.first, h.t);
      if (h.t >= v.last) { v.last = h.t; v.u = h._ua; }
      v.time += h.dur || 0;
      if (h.c) v.country = h.c;
      for (const t of h.tabs || []) v.tabs.add(t);
      if (isMine(h)) v.mine = true;
    }
    // Seen before this range started?
    const visitors = [...byIp.values()].map((v) => ({
      ip: v.ip, label: v.label, views: v.views, days: v.days.size, first: v.first, last: v.last, time: v.time,
      country: v.country, ...parseUA(v.u), tabs: [...v.tabs], mine: v.mine,
      returning: v.days.size > 1 || (this.seen.get(v.ip) ?? v.first) < from, account: v.account,
    })).sort((a, b) => b.views - a.views || b.last - a.last);

    const count = (key) => {
      const m = new Map();
      for (const h of humans) {
        const k = key(h);
        if (k) m.set(k, (m.get(k) || 0) + 1);
      }
      return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
    };
    const durations = humans.map((h) => h.dur || 0).sort((a, b) => a - b);
    const median = durations.length ? durations[Math.floor(durations.length / 2)] : 0;

    const online = [...this.online.values()]
      .filter((o) => now - o.at <= ONLINE_MS && !(hideMine && this.mine.has(`${o.ip}|${o.u}`)))
      .map((o) => ({ ip: o.ip, label: labels[o.ip] || '', since: o.since, ...parseUA(this.state.uas[o.u]) }))
      .sort((a, b) => a.since - b.since);

    return {
      range, from, to, now, hourly, bucket, stepMs: hourly ? HOUR : bucket === 'week' ? 7 * DAY : bucket === 'month' ? null : DAY,
      months: this.months(),
      totals: {
        views: humans.length,
        visitors: byIp.size,
        returning: visitors.filter((v) => v.returning).length,
        medianTime: median,
        totalTime: durations.reduce((s, d) => s + d, 0),
        openedActivity: humans.filter((h) => h.tabs?.includes('activity')).length,
        openedStats: humans.filter((h) => h.tabs?.includes('stats')).length,
        bots: bots.length,
        online: online.length,
        signedIn: visitors.filter((v) => v.account).length,
      },
      online,
      series: series.map((s) => ({ t: s.t, views: s.views, visitors: s.ips.size })),
      visitors: visitors.slice(0, 100),
      recent: humans.slice(-60).reverse().map((h) => ({
        t: h.t, ip: h.ip, label: labels[h.ip] || '', country: h.c || null, referrer: h.r || null,
        dur: h.dur || 0, tabs: h.tabs || [], mine: isMine(h), account: h.w || null, ...describe(h),
      })),
      breakdown: {
        countries: count((h) => h.c),
        devices: count((h) => describe(h).device),
        os: count((h) => describe(h).os),
        browsers: count((h) => describe(h).browser),
        referrers: count((h) => h.r),
        bots: (() => {
          const m = new Map();
          for (const h of bots) m.set(h.b, (m.get(h.b) || 0) + 1);
          return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
        })(),
      },
      trackingSince: since || this.state.hits[0]?.t || (this.monthList[0] ? this.peekArchive(this.monthList[0])?.summary?.first : null) || null,
    };
  }
}

function monthSummary(hits) {
  const firstByIp = {};
  let first = null;
  let last = null;
  let views = 0;
  for (const h of hits) {
    if (first == null || h.t < first) first = h.t;
    if (last == null || h.t > last) last = h.t;
    if (h.b) continue;
    views++;
    if (firstByIp[h.ip] == null || h.t < firstByIp[h.ip]) firstByIp[h.ip] = h.t;
  }
  return { hits: hits.length, views, visitors: Object.keys(firstByIp).length, first, last, firstByIp };
}

module.exports = Visits;
module.exports.parseUA = parseUA;
module.exports.botName = botName;
