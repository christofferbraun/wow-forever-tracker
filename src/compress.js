'use strict';

/**
 * Response compression without extra dependencies. Cloudflare asks the origin for gzip, so
 * this cuts the bytes the server uploads through the tunnel; visitors get the same content
 * (Cloudflare re-encodes for them as before).
 *
 *  - gzipResponses(): gzips text responses sent with res.send / res.json (API JSON, pages)
 *    once they are over 1 KB.
 *  - staticGzip(dir, cacheControl): gzips the text files in public/ once at start-up and
 *    serves those bytes to clients that accept gzip; anything else falls through to
 *    express.static.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const MIN_BYTES = 1024;
const TEXT_TYPE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/i;
const STATIC_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

function addVary(res) {
  const vary = res.get('Vary');
  if (!vary) res.set('Vary', 'Accept-Encoding');
  else if (!/accept-encoding/i.test(vary)) res.set('Vary', `${vary}, Accept-Encoding`);
}

function gzipResponses() {
  return (req, res, next) => {
    const send = res.send;
    res.send = function sendMaybeGzipped(body) {
      if ((typeof body === 'string' || Buffer.isBuffer(body)) && !res.get('Content-Encoding')
        && TEXT_TYPE.test(res.get('Content-Type') || '') && res.statusCode !== 204 && res.statusCode !== 304) {
        const size = typeof body === 'string' ? Buffer.byteLength(body) : body.length;
        if (size >= MIN_BYTES) {
          addVary(res);
          if (req.acceptsEncodings('gzip', 'identity') === 'gzip') {
            res.set('Content-Encoding', 'gzip');
            // Level 4: within ~12% of level 6's size for about two thirds of the CPU.
            return send.call(this, zlib.gzipSync(body, { level: 4 }));
          }
        }
      }
      return send.call(this, body);
    };
    next();
  };
}

function staticGzip(dir, cacheControl) {
  const files = new Map();
  for (const name of fs.readdirSync(dir)) {
    const type = STATIC_TYPES[path.extname(name).toLowerCase()];
    if (!type) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size < MIN_BYTES) continue;
    const raw = fs.readFileSync(full);
    const gz = zlib.gzipSync(raw, { level: 9 });
    const hash = crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16);
    files.set(`/${name}`, { gz, type, etag: `W/"${hash}-gz"`, lastModified: stat.mtime.toUTCString() });
  }
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const f = files.get(req.path);
    if (!f) return next();
    addVary(res);
    if (req.acceptsEncodings('gzip', 'identity') !== 'gzip') return next();
    res.set({
      'Cache-Control': cacheControl(req),
      'Content-Type': f.type,
      'Content-Encoding': 'gzip',
      ETag: f.etag,
      'Last-Modified': f.lastModified,
    });
    if (req.fresh) return res.status(304).end();
    res.set('Content-Length', String(f.gz.length));
    return req.method === 'HEAD' ? res.end() : res.end(f.gz);
  };
}

module.exports = { gzipResponses, staticGzip };
