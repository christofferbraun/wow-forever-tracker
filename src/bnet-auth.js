'use strict';

/**
 * Battle.net OAuth 2.0 login for guild members (Planning tab).
 *
 * Uses the existing BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET with `openid wow.profile`
 * to fetch the user's BattleTag and WoW: Forever characters
 * (`GET /profile/user/wow?namespace=profile-forever-{region}`), then verifies at least one
 * character belongs to the tracked guild before issuing an HMAC-signed HttpOnly session cookie.
 */

const crypto = require('node:crypto');

const COOKIE = 'wft_bnet';
const STATE_COOKIE = 'wft_bnet_state';
const STATE_TTL_MS = 10 * 60 * 1000;

function createBnetAuth({ config, store, isAdmin, inGuildFn }) {
  const hmac = (value) => crypto.createHmac('sha256', config.sessionSecret).update(value).digest('base64url');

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
      if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
  }

  function redirectUriFor(req) {
    if (config.bnetRedirectUri) return config.bnetRedirectUri;
    const proto = req.protocol || 'http';
    const host = req.get('host');
    return `${proto}://${host}/api/auth/bnet/callback`;
  }

  function activeRegion() {
    return store.meta.guild?.region || config.defaultRegion;
  }

  /** Visible tracked characters eligible for guild membership verification. */
  function eligiblePlayers() {
    const g = store.meta.guild;
    return store.list().filter((p) => !p.hidden && (!g || inGuildFn(p, g)));
  }

  /** Parses the signed session cookie and re-checks that at least one owned character is still in the guild. */
  function getSession(req) {
    const data = verify(readCookie(req, COOKIE));
    if (!data || !Array.isArray(data.chars) || !data.chars.length) return null;
    const allowed = new Set(eligiblePlayers().map((p) => p.slug));
    const currentChars = data.chars.filter((slug) => allowed.has(slug));
    if (!currentChars.length) return null;
    return {
      uid: data.uid,
      battletag: data.battletag || 'Guild Member',
      characters: currentChars,
      region: data.region || activeRegion(),
    };
  }

  function canEdit(req) {
    if (isAdmin(req)) return { ok: true, via: 'admin', actor: 'Admin', characters: [] };
    const sess = getSession(req);
    if (sess) return { ok: true, via: 'bnet', actor: sess.battletag, characters: sess.characters };
    return { ok: false, via: null, actor: null, characters: [] };
  }

  function requireEditor(req, res, next) {
    if (req.method !== 'GET' && req.get('x-requested-with') !== 'fetch') {
      return res.status(403).json({ error: 'Missing request header' });
    }
    const authz = canEdit(req);
    if (!authz.ok) {
      return res.status(401).json({ error: 'Sign in with Battle.net (as a guild member) to save changes.' });
    }
    req.plannerAuth = authz;
    next();
  }

  function configured() {
    return Boolean(config.clientId && config.clientSecret);
  }

  function login(req, res) {
    if (!configured()) {
      return res.redirect('/#planning?auth=unconfigured');
    }
    const state = crypto.randomBytes(20).toString('base64url');
    const redirectUri = redirectUriFor(req);
    res.cookie(STATE_COOKIE, sign({ s: state, r: redirectUri, exp: Date.now() + STATE_TTL_MS }), {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: STATE_TTL_MS,
      path: '/',
    });
    const url = new URL(config.oauthAuthorizeUrl);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid wow.profile');
    url.searchParams.set('state', state);
    res.redirect(url.toString());
  }

  async function callback(req, res) {
    res.clearCookie(STATE_COOKIE, { path: '/' });
    if (req.query.error) {
      return res.redirect('/#planning?auth=denied');
    }
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const stateData = verify(readCookie(req, STATE_COOKIE));
    if (!code || !state || !stateData || stateData.s !== state) {
      return res.redirect('/#planning?auth=error');
    }
    const redirectUri = stateData.r || redirectUriFor(req);

    try {
      // 1. Exchange authorization code for user access token
      const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
      const tokenRes = await fetch(config.oauthUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!tokenRes.ok) {
        const txt = await tokenRes.text().catch(() => '');
        console.error(`[bnet-auth] token exchange failed (${tokenRes.status}): ${txt.slice(0, 200)}`);
        return res.redirect('/#planning?auth=error');
      }
      const tokenJson = await tokenRes.json();
      const accessToken = tokenJson?.access_token;
      if (!accessToken) return res.redirect('/#planning?auth=error');

      const authHeaders = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
      const region = activeRegion();
      const apiHost = config.apiHostTemplate.replace('{region}', region);
      const profileUrl = new URL('/profile/user/wow', apiHost);
      profileUrl.searchParams.set('namespace', `profile-forever-${region}`);
      profileUrl.searchParams.set('locale', config.localeFor(region));

      // 2. Fetch userinfo (BattleTag) and WoW: Forever character list in parallel
      const [userRes, profRes] = await Promise.all([
        fetch(config.oauthUserinfoUrl, { headers: authHeaders, signal: AbortSignal.timeout(15_000) }).catch(() => null),
        fetch(profileUrl, { headers: authHeaders, signal: AbortSignal.timeout(15_000) }),
      ]);

      let uid = null;
      let battletag = null;
      if (userRes && userRes.ok) {
        const u = await userRes.json().catch(() => null);
        uid = u?.id ?? u?.sub ?? null;
        battletag = u?.battletag || null;
      }

      if (!profRes.ok) {
        if (profRes.status === 404) {
          res.clearCookie(COOKIE, { path: '/' });
          return res.redirect('/#planning?auth=not_in_guild');
        }
        console.error(`[bnet-auth] /profile/user/wow failed (${profRes.status})`);
        return res.redirect('/#planning?auth=error');
      }

      const prof = await profRes.json();
      if (!uid && prof?.id) uid = prof.id;

      // 3. Collect all Forever characters on the user's Battle.net account
      const acctIds = new Set();
      const acctSlugs = new Set();
      for (const acc of Array.isArray(prof?.wow_accounts) ? prof.wow_accounts : []) {
        for (const c of Array.isArray(acc?.characters) ? acc.characters : []) {
          if (c?.id != null) acctIds.add(Number(c.id));
          if (c?.name && c?.surname) {
            acctSlugs.add(`${c.name}-${c.surname}`.toLowerCase());
          }
          const href = c?.character?.href || '';
          const m = /\/profile\/wow\/character\/([^/?#]+)/i.exec(href);
          if (m) {
            try { acctSlugs.add(decodeURIComponent(m[1]).toLowerCase()); } catch { /* ignore */ }
          }
        }
      }

      // 4. Intersect with tracked guild roster
      const matched = eligiblePlayers().filter((p) => {
        const charId = p.data?.id ?? p.roster?.id ?? null;
        return (charId != null && acctIds.has(Number(charId))) || acctSlugs.has(p.slug);
      });

      if (!matched.length) {
        res.clearCookie(COOKIE, { path: '/' });
        return res.redirect('/#planning?auth=not_in_guild');
      }

      const token = sign({
        uid,
        battletag: battletag || matched[0].firstName,
        chars: matched.map((p) => p.slug),
        region,
        exp: Date.now() + config.sessionTtlMs,
      });

      res.cookie(COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure,
        maxAge: config.sessionTtlMs,
        path: '/',
      });
      res.redirect('/#planning?auth=ok');
    } catch (err) {
      console.error(`[bnet-auth] callback error: ${err.message}`);
      res.redirect('/#planning?auth=error');
    }
  }

  function logout(req, res) {
    if (req.get('x-requested-with') !== 'fetch') {
      return res.status(403).json({ error: 'Missing request header' });
    }
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  }

  function me(req, res) {
    const bnet = getSession(req);
    const admin = isAdmin(req);
    res.set('Cache-Control', 'no-store');
    res.json({
      configured: configured(),
      authenticated: Boolean(bnet || admin),
      canEdit: Boolean(bnet || admin),
      via: bnet ? 'bnet' : admin ? 'admin' : null,
      battletag: bnet ? bnet.battletag : admin ? 'Admin' : null,
      characters: bnet ? bnet.characters : [],
    });
  }

  return { login, callback, logout, me, canEdit, requireEditor, getSession };
}

module.exports = createBnetAuth;
