'use strict';

/**
 * Battle.net OAuth 2.0 sign-in for guild members.
 *
 * Authorization-code flow with the existing BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET and the
 * `openid wow.profile` scopes:
 *   1. GET /api/auth/bnet/login     signed, short-lived state cookie, then off to oauth.battle.net/authorize
 *   2. GET /api/auth/bnet/callback  checks the state, swaps the code for a user token (used once, never stored),
 *                                   reads the BattleTag (/userinfo) and the account's Forever characters
 *                                   (GET /profile/user/wow?namespace=profile-forever-{region}),
 *                                   links the ones on the guild roster to the account (src/accounts.js),
 *                                   and sets an HMAC-signed HttpOnly session cookie.
 *   3. POST /api/auth/bnet/logout   clears the cookie.
 *
 * The session cookie holds only the account id, BattleTag and expiry. Which characters the account
 * owns is read from the accounts store on each request, so an admin change or a guild leave takes
 * effect straight away.
 *
 * The redirect URI must be listed under "Redirect URLs" on the Blizzard API client
 * (develop.battle.net), exactly as sent: set BNET_REDIRECT_URI to pin it.
 */

const crypto = require('node:crypto');

const COOKIE = 'wft_bnet';
const STATE_COOKIE = 'wft_bnet_state';
const STATE_TTL_MS = 10 * 60 * 1000;
// Where the browser goes after signing in: a tab of the public page (anything else -> roster).
const RETURN_VIEWS = new Set(['roster', 'activity', 'stats', 'gear', 'planning', 'profile']);

const lower = (s) => String(s || '').toLowerCase();

/**
 * Slugs ("first-surname") and ids of the Forever characters in a /profile/user/wow response.
 * Forever characters have no realm; the response's character link, name and surname are all
 * tried, plus the character id (matched against the roster's and profile's ids).
 */
function accountCharacters(prof) {
  const ids = new Set();
  const slugs = new Set();
  let total = 0;
  for (const acc of Array.isArray(prof?.wow_accounts) ? prof.wow_accounts : []) {
    for (const c of Array.isArray(acc?.characters) ? acc.characters : []) {
      if (!c || typeof c !== 'object') continue;
      total++;
      if (c.id != null && Number.isFinite(Number(c.id))) ids.add(Number(c.id));
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      const surname = typeof c.surname === 'string' ? c.surname.trim() : '';
      if (name && surname) slugs.add(lower(`${name}-${surname}`));
      else if (/\s/.test(name)) slugs.add(lower(name.replace(/\s+/g, '-')));
      // .../profile/wow/character/{first-surname}  (or {realm}/{name} on realm games: take the last part)
      const href = c.character?.href || '';
      const m = /\/profile\/wow\/character\/([^?#]+)/i.exec(href);
      if (m) {
        const parts = m[1].split('/').filter(Boolean);
        for (const part of [parts[0], parts[parts.length - 1]]) {
          if (!part) continue;
          try { const s = lower(decodeURIComponent(part)); if (s.includes('-')) slugs.add(s); } catch { /* ignore */ }
        }
      }
    }
  }
  return { ids, slugs, total };
}

/** The roster players a /profile/user/wow response owns. */
function matchCharacters(prof, players) {
  const { ids, slugs, total } = accountCharacters(prof);
  const matched = players.filter((p) => {
    const charIds = [p.data?.id, p.roster?.id].filter((x) => x != null).map(Number);
    return charIds.some((id) => ids.has(id)) || slugs.has(p.slug);
  });
  return { matched, total };
}

function createBnetAuth({ config, store, accounts, isAdmin, inGuildFn, fetchFn = (...a) => fetch(...a) }) {
  const hmac = (value) => crypto.createHmac('sha256', config.sessionSecret).update(`bnet:${value}`).digest('base64url');

  function sign(obj) {
    const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${payload}.${hmac(payload)}`;
  }

  function verify(token) {
    if (!token || typeof token !== 'string') return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = hmac(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (typeof data?.exp !== 'number' || data.exp <= Date.now()) return null;
      return data;
    } catch {
      return null;
    }
  }

  function readCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) {
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
      }
    }
    return null;
  }

  function redirectUriFor(req) {
    if (config.bnetRedirectUri) return config.bnetRedirectUri;
    return `${req.protocol || 'http'}://${req.get('host')}/api/auth/bnet/callback`;
  }

  const activeRegion = () => store.meta.guild?.region || config.defaultRegion;

  /** Visible roster characters that can be claimed: guild members (everyone visible when no guild is set). */
  function eligiblePlayers() {
    const g = store.meta.guild;
    return store.list().filter((p) => !p.hidden && (!g || inGuildFn(p, g)));
  }

  const cookieOpts = (req, maxAge) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge, path: '/' });

  /**
   * The signed-in account, or null. characters = its claimed slugs that are still on the roster
   * (main first when set).
   */
  function getSession(req) {
    const data = verify(readCookie(req, COOKIE));
    if (!data || data.uid == null) return null;
    const account = accounts.get(data.uid);
    if (!account) return null;
    const allowed = new Set(eligiblePlayers().map((p) => p.slug));
    const characters = account.chars.filter((slug) => allowed.has(slug));
    if (account.main && characters.includes(account.main)) characters.sort((a, b) => (b === account.main) - (a === account.main));
    return {
      uid: String(data.uid),
      battletag: account.bt || data.bt || 'Guild member',
      characters,
      main: account.main && characters.includes(account.main) ? account.main : null,
      total: account.total,
    };
  }

  /** Planning check-offs: an admin, or a signed-in account with at least one character on the roster. */
  function canEdit(req) {
    if (isAdmin(req)) return { ok: true, via: 'admin', actor: 'Admin', characters: [] };
    const sess = getSession(req);
    if (sess && sess.characters.length) return { ok: true, via: 'bnet', actor: sess.battletag, characters: sess.characters };
    return { ok: false, via: null, actor: null, characters: [] };
  }

  /** CSRF: writes need the X-Requested-With header the page's api() sends (a cross-site form can't). */
  function requireFetchHeader(req, res) {
    if (req.method !== 'GET' && req.get('x-requested-with') !== 'fetch') {
      res.status(403).json({ error: 'Missing request header' });
      return false;
    }
    return true;
  }

  function requireEditor(req, res, next) {
    if (!requireFetchHeader(req, res)) return;
    const authz = canEdit(req);
    if (!authz.ok) return res.status(401).json({ error: 'Sign in with Battle.net (as a guild member) to save changes.' });
    req.plannerAuth = authz;
    next();
  }

  /** Self-service routes: a signed-in account (admins use the admin page). */
  function requireMember(req, res, next) {
    if (!requireFetchHeader(req, res)) return;
    const sess = getSession(req);
    if (!sess) return res.status(401).json({ error: 'Sign in with Battle.net first.' });
    req.member = sess;
    next();
  }

  const configured = () => Boolean(config.clientId && config.clientSecret);
  const back = (view, status) => `/#${view}?auth=${status}`;

  function login(req, res) {
    const view = RETURN_VIEWS.has(String(req.query.return || '')) ? String(req.query.return) : 'roster';
    if (!configured()) return res.redirect(back(view, 'unconfigured'));
    const state = crypto.randomBytes(20).toString('base64url');
    const redirectUri = redirectUriFor(req);
    res.cookie(STATE_COOKIE, sign({ s: state, r: redirectUri, v: view, exp: Date.now() + STATE_TTL_MS }), cookieOpts(req, STATE_TTL_MS));
    const url = new URL(config.oauthAuthorizeUrl);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid wow.profile');
    url.searchParams.set('state', state);
    res.set('Cache-Control', 'no-store');
    res.redirect(url.toString());
  }

  async function callback(req, res) {
    res.set('Cache-Control', 'no-store');
    const stateData = verify(readCookie(req, STATE_COOKIE));
    res.clearCookie(STATE_COOKIE, { path: '/' });
    const view = RETURN_VIEWS.has(stateData?.v) ? stateData.v : 'roster';
    if (req.query.error) {
      accounts.failed('denied');
      return res.redirect(back(view, 'denied'));
    }
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const sa = Buffer.from(state);
    const sb = Buffer.from(String(stateData?.s || ''));
    if (!code || !state || !stateData || sa.length !== sb.length || !crypto.timingSafeEqual(sa, sb)) {
      accounts.failed('error');
      return res.redirect(back(view, 'error'));
    }

    try {
      // 1. The authorization code -> a user access token (same redirect_uri as the authorize step).
      const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
      const tokenRes = await fetchFn(config.oauthUrl, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: stateData.r || redirectUriFor(req) }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!tokenRes.ok) {
        const j = await tokenRes.json().catch(() => null);
        console.error(`[bnet-auth] token exchange failed (HTTP ${tokenRes.status}${j?.error ? `: ${j.error}` : ''}${j?.error_description ? ` - ${String(j.error_description).slice(0, 120)}` : ''})`);
        accounts.failed('error');
        return res.redirect(back(view, 'error'));
      }
      const accessToken = (await tokenRes.json().catch(() => null))?.access_token;
      if (!accessToken) { accounts.failed('error'); return res.redirect(back(view, 'error')); }

      // 2. BattleTag and the account's Forever characters, in parallel.
      const authHeaders = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
      const region = activeRegion();
      const profileUrl = new URL('/profile/user/wow', config.apiHostTemplate.replace('{region}', region));
      profileUrl.searchParams.set('namespace', `profile-forever-${region}`);
      profileUrl.searchParams.set('locale', config.localeFor(region));
      const [userRes, profRes] = await Promise.all([
        fetchFn(config.oauthUserinfoUrl, { headers: authHeaders, signal: AbortSignal.timeout(15_000) }).catch(() => null),
        fetchFn(profileUrl, { headers: authHeaders, signal: AbortSignal.timeout(15_000) }),
      ]);
      let uid = null;
      let battletag = null;
      if (userRes && userRes.ok) {
        const u = await userRes.json().catch(() => null);
        uid = u?.id ?? u?.sub ?? null;
        battletag = typeof u?.battletag === 'string' ? u.battletag.slice(0, 40) : null;
      }
      // 404: the account has no Forever characters (or none visible yet).
      const prof = profRes.ok ? await profRes.json().catch(() => null) : null;
      if (!profRes.ok && profRes.status !== 404) {
        console.error(`[bnet-auth] /profile/user/wow failed (HTTP ${profRes.status})`);
        accounts.failed('error', { uid });
        return res.redirect(back(view, 'error'));
      }
      if (uid == null && prof?.id != null) uid = prof.id;
      if (uid == null) { accounts.failed('error'); return res.redirect(back(view, 'error')); }

      // 3. Link the account's characters that are on the roster.
      const { matched, total } = matchCharacters(prof, eligiblePlayers());
      if (!matched.length) {
        accounts.failed('not_in_guild', { uid });
        res.clearCookie(COOKIE, { path: '/' });
        return res.redirect(back(view, 'not_in_guild'));
      }
      accounts.signIn({ uid, battletag, slugs: matched.map((p) => p.slug), total });
      res.cookie(COOKIE, sign({ uid: String(uid), bt: battletag, exp: Date.now() + config.sessionTtlMs }), cookieOpts(req, config.sessionTtlMs));
      res.redirect(back(view, 'ok'));
    } catch (err) {
      console.error(`[bnet-auth] callback error: ${err.message}`);
      accounts.failed('error');
      res.redirect(back(view, 'error'));
    }
  }

  function logout(req, res) {
    if (!requireFetchHeader(req, res)) return;
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  }

  /** Who is signed in (never cached). Admin-only sessions keep the Planning tab's "Signed in as Admin". */
  function meBody(req) {
    const bnet = getSession(req);
    const admin = isAdmin(req);
    return {
      configured: configured(),
      authenticated: Boolean(bnet || admin),
      signedIn: Boolean(bnet),
      canEdit: Boolean((bnet && bnet.characters.length) || admin),
      admin,
      via: bnet ? 'bnet' : admin ? 'admin' : null,
      battletag: bnet ? bnet.battletag : admin ? 'Admin' : null,
      characters: bnet ? bnet.characters : [],
      main: bnet ? bnet.main : null,
    };
  }

  function me(req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(meBody(req));
  }

  return { login, callback, logout, me, meBody, canEdit, requireEditor, requireMember, getSession };
}

module.exports = createBnetAuth;
module.exports.matchCharacters = matchCharacters;
module.exports.accountCharacters = accountCharacters;
