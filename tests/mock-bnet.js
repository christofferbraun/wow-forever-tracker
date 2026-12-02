'use strict';

/**
 * A stand-in for Battle.net OAuth and the account profile API, for tests and screenshots.
 * Nothing here talks to Blizzard.
 *
 *   const mock = await startMockBnet({ account: { id: 7, battletag: 'Tester#1234', characters: [...] } });
 *   // point the server at it: BLIZZARD_OAUTH_AUTHORIZE_URL=`${mock.base}/authorize`,
 *   // BLIZZARD_OAUTH_URL=`${mock.base}/token`, BLIZZARD_OAUTH_USERINFO_URL=`${mock.base}/userinfo`,
 *   // BLIZZARD_API_HOST_TEMPLATE=mock.base
 *
 * /authorize sends the browser straight back with a code (or ?error= when mock.deny is set),
 * /token checks the client credentials, the code and that redirect_uri matches the authorize step,
 * /userinfo returns the account id and BattleTag, /profile/user/wow its Forever characters.
 */

const http = require('node:http');

/** A /profile/user/wow character entry the way Blizzard sends one (Forever: no realm). */
function bnetCharacter(base, { id, name, surname, level = 60, classId = 11 }, { withSurname = true, withHref = true } = {}) {
  const slug = `${name}-${surname}`.toLowerCase();
  return {
    ...(withHref ? { character: { href: `${base}/profile/wow/character/${encodeURIComponent(slug)}?namespace=profile-forever-us` } } : {}),
    protected_character: { href: `${base}/profile/user/wow/protected-character/1-${id}?namespace=profile-forever-us` },
    name, ...(withSurname ? { surname } : {}), id, level,
    playable_class: { id: classId }, playable_race: { id: 6 }, gender: { type: 'FEMALE' }, faction: { type: 'HORDE' },
  };
}

function startMockBnet({ clientId = 'x', clientSecret = 'y', account = null } = {}) {
  const state = { account, deny: false, codes: new Map(), calls: [], profileStatus: 200 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    state.calls.push(`${req.method} ${url.pathname}`);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const bearer = () => /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];

    if (url.pathname === '/authorize') {
      const redirect = new URL(url.searchParams.get('redirect_uri'));
      if (url.searchParams.get('client_id') !== clientId) return json(400, { error: 'invalid_client' });
      if (state.deny) redirect.searchParams.set('error', 'access_denied');
      else {
        const code = `code-${Math.random().toString(36).slice(2)}`;
        state.codes.set(code, { redirectUri: url.searchParams.get('redirect_uri'), scope: url.searchParams.get('scope') });
        redirect.searchParams.set('code', code);
      }
      redirect.searchParams.set('state', url.searchParams.get('state') || '');
      res.writeHead(302, { Location: redirect.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const form = new URLSearchParams(body);
        const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
        if (req.headers.authorization !== `Basic ${basic}`) return json(401, { error: 'invalid_client' });
        if (form.get('grant_type') === 'client_credentials') return json(200, { access_token: 'app-token', expires_in: 86399 });
        const c = state.codes.get(form.get('code'));
        if (form.get('grant_type') !== 'authorization_code' || !c) return json(400, { error: 'invalid_grant' });
        if (c.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant', error_description: 'Redirect URI mismatch' });
        state.codes.delete(form.get('code'));
        return json(200, { access_token: 'user-token', token_type: 'bearer', expires_in: 86399, scope: c.scope });
      });
      return undefined;
    }
    if (url.pathname === '/userinfo') {
      if (bearer() !== 'user-token' || !state.account) return json(401, { error: 'unauthorized' });
      return json(200, { sub: String(state.account.id), id: state.account.id, battletag: state.account.battletag });
    }
    if (url.pathname === '/profile/user/wow') {
      if (bearer() !== 'user-token' || !state.account) return json(401, { error: 'unauthorized' });
      if (url.searchParams.get('namespace') !== 'profile-forever-us') return json(404, { code: 404 });
      if (state.profileStatus !== 200) return json(state.profileStatus, { code: state.profileStatus });
      return json(200, { id: state.account.id, wow_accounts: [{ id: 1, characters: state.account.characters || [] }] });
    }
    return json(404, { code: 404, detail: 'Not Found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base, state,
        env: {
          BLIZZARD_CLIENT_ID: clientId, BLIZZARD_CLIENT_SECRET: clientSecret,
          BLIZZARD_OAUTH_AUTHORIZE_URL: `${base}/authorize`, BLIZZARD_OAUTH_URL: `${base}/token`,
          BLIZZARD_OAUTH_USERINFO_URL: `${base}/userinfo`, BLIZZARD_API_HOST_TEMPLATE: base,
        },
        character: (c, opts) => bnetCharacter(base, c, opts),
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

module.exports = { startMockBnet, bnetCharacter };
