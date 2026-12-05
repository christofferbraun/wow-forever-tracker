'use strict';

/**
 * Compare two PNGs for the layout visual check. Playwright screenshots are 8-bit RGB or RGBA.
 */

const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function decodePng(buf) {
  if (buf[0] !== 0x89 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error('not a PNG');
  let pos = 8;
  let w, h, depth, type;
  const parts = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos); pos += 4;
    const typ = buf.toString('ascii', pos, pos + 4); pos += 4;
    const data = buf.subarray(pos, pos + len); pos += len + 4;
    if (typ === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; type = data[9];
    } else if (typ === 'IDAT') parts.push(data);
    else if (typ === 'IEND') break;
  }
  if (depth !== 8 || (type !== 2 && type !== 6)) throw new Error(`unsupported PNG ${type}/${depth}`);
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const bpp = type === 6 ? 4 : 3;
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * 4);
  let src = 0;
  let prev = Buffer.alloc(stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const x = row[i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 255;
      else if (filter === 2) v = (x + b) & 255;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 255;
      else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      cur[i] = v;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const i = x * bpp;
      out[o] = cur[i]; out[o + 1] = cur[i + 1]; out[o + 2] = cur[i + 2];
      out[o + 3] = bpp === 4 ? cur[i + 3] : 255;
    }
    prev = cur;
  }
  return { w, h, data: out };
}

function encodePng(w, h, rgba) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const o = y * (stride + 1) + 1 + x * 3;
      raw[o] = rgba[i]; raw[o + 1] = rgba[i + 1]; raw[o + 2] = rgba[i + 2];
    }
  }
  const chunk = (typ, data) => {
    const body = Buffer.concat([Buffer.from(typ), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * @returns {{ ok: boolean, summary: string }}
 */
function compare(baselinePath, actualPath, { out, tolerance = 96, maxPercent = 0.45 } = {}) {
  const a = decodePng(fs.readFileSync(baselinePath));
  const b = decodePng(fs.readFileSync(actualPath));
  if (a.w !== b.w || a.h !== b.h) {
    return { ok: false, summary: `size changed: baseline ${a.w}x${a.h}, actual ${b.w}x${b.h}` };
  }
  const { w, h } = a;
  const total = w * h;
  let n = 0, maxd = 0;
  const diff = out ? Buffer.alloc(w * h * 4) : null;
  for (let i = 0, px = 0; px < total; px++, i += 4) {
    let d = 0;
    for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(a.data[i + c] - b.data[i + c]));
    if (d > maxd) maxd = d;
    const fail = d > tolerance;
    if (fail) n++;
    if (diff) {
      // faint actual pixel with red on mismatches
      diff[i] = fail ? 255 : (b.data[i] * 0.35) | 0;
      diff[i + 1] = fail ? 40 : (b.data[i + 1] * 0.35) | 0;
      diff[i + 2] = fail ? 40 : (b.data[i + 2] * 0.35) | 0;
      diff[i + 3] = 255;
    }
  }
  const pct = total ? (100 * n) / total : 0;
  const summary = `${n} pixels differ (${pct.toFixed(2)}% of ${w}x${h}), max channel delta ${maxd}`;
  const ok = n <= (maxPercent / 100) * total;
  if (!ok && diff && out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, encodePng(w, h, diff));
  }
  return { ok, summary };
}

module.exports = { compare };
