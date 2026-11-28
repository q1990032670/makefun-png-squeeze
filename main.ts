// png-squeeze: lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Reads /input/<id>/image.png, writes the smallest lossless PNG it can to
// /output/<id>/image.png. Deterministic: no clock, no randomness, no network.
// Strategy: colour-type and palette reduction, per-row filter selection
// (fixed / minimum-sum / fewest-pairs / brute-force by real deflate cost),
// screened by zlib, final stream by the best of Node zlib level 9 and a
// built-in optimal-parsing deflater (see deflateBest below).
//
// Only Node built-ins are used; the program runs as `node /bot/main.ts`.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and PNG chunk writing.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** One PNG file from [type, data] chunks (IHDR, PLTE?, tRNS?, IDAT, IEND). */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding (input is colour type 6, 8-bit, non-interlaced; unfilter is
// implemented generally for that type so any filter choice still reads).
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG file's bytes to {width, height, rgba}. Throws on bad input. */
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG depth/interlace');
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colourType !== 6) throw new Error('input is not colour type 6, got ' + colourType);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census (<=256), transparent key.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  let firstSeen = [];
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) {
          many = true;
          counts.clear();
          firstSeen = [];
        } else {
          counts.set(c, 1);
          firstSeen.push(c);
        }
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours, firstSeen };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms. Entries are ordered transparent-first (by alpha), then by
// the chosen order: count, luminance, first-seen, or a greedy nearest-colour
// walk (consecutive indices close in RGB, which keeps Sub/Up residuals small).
// ---------------------------------------------------------------------------

const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

function orderPalette(colours, order, firstSeen) {
  const list = [...colours];
  if (order === 'walk') {
    // Greedy walk: start at the most common colour, then always the unused
    // colour nearest in RGB to the last one picked (transparent ones first).
    const transparent = list.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaqueList = list.filter((c) => c.rgba[3] === 255);
    const walk = (pool) => {
      const out = [];
      const used = new Set();
      let cur = null;
      for (const c of pool) {
        if (cur === null) {
          // Start from the most common colour of the pool.
          let best = pool[0];
          for (const x of pool) if (x.count > best.count) best = x;
          cur = best;
        } else {
          let best = null;
          let bestD = Infinity;
          for (const x of pool) {
            if (used.has(x.word)) continue;
            const dr = x.rgba[0] - cur.rgba[0];
            const dg = x.rgba[1] - cur.rgba[1];
            const db = x.rgba[2] - cur.rgba[2];
            const dd = dr * dr + dg * dg + db * db;
            if (dd < bestD) {
              bestD = dd;
              best = x;
            }
          }
          cur = best;
        }
        out.push(cur);
        used.add(cur.word);
      }
      return out;
    };
    return [...walk(transparent), ...walk(opaqueList)];
  }
  if (order === 'first') {
    const pos = new Map(firstSeen.map((w, i) => [w, i]));
    list.sort((x, y) => (pos.get(x.word) ?? 0) - (pos.get(y.word) ?? 0));
    return list;
  }
  return list.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order, firstSeen) {
  const entries = orderPalette(colours, order, firstSeen);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** All candidate forms for an image: palette orders, else one channel form. */
function formsOf(rgba) {
  const { opaque, grey, colours, firstSeen } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first', 'walk']) {
      forms.push(paletteForm(rgba, colours, order, firstSeen));
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

/** Bytes a form's PLTE and tRNS chunks add to its file. */
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// PNG row filters, filter-choice heuristics, and screening.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;

/** Fewest-distinct-pairs cost: how many distinct neighbouring byte pairs. */
function pairsOf(row) {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) {
      PAIRS_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * Filtered data for `samples` by `choice`: a fixed filter (0..4) for every
 * row, or 'minsum' / 'pairs' (per-row heuristic) or 'brute' (per-row, the
 * filter whose level-4 deflate after the previous 32 KiB is smallest).
 * All choices are built in one pass over the rows: each row is filtered
 * five times, once, and every choice takes the rows it needs from there.
 */
function filteredAll(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const raws = new Map();
  for (const ch of choices) raws.set(ch, new Uint8Array(height * (stride + 1)));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const adaptive = choices.filter((c) => typeof c !== 'number');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t].subarray(1));
    for (const ch of choices) {
      if (typeof ch === 'number') raws.get(ch).set(trial[ch], at);
    }
    for (const choice of adaptive) {
      const raw = raws.get(choice);
      // The brute trial's dictionary is capped at 8 KiB: zlib re-processes
      // the whole dictionary on every per-row call, so the 32 KiB window
      // dominated runtime while adding little ranking fidelity.
      const before = raw.subarray(Math.max(0, at - 8192), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        let cost;
        if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
        else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
        else {
          cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 8 } : { level: BRUTE_LEVEL, memLevel: 8, dictionary: before }).length;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      raw.set(trial[type], at);
    }
  }
  return raws;
}

/** The brute-force filter trial's deflate level (scale.mjs uses 4). */
const BRUTE_LEVEL = 4;

const FILTER_CHOICES = Object.freeze({
  // Palette indices compress best unfiltered or with cheap heuristics;
  // brute force is tried too (palette rows are short, so it is cheap).
  palette: Object.freeze([0, 'minsum', 'pairs', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

/** Screen a form's filter choices by zlib level 6; return them best-first.
 * Level 6 ranks like level 9 (level 1 does not: it systematically favours
 * brute/minsum over unfiltered rows, which win at level 9), and at ~30 ms
 * a 3.7 MB stream it is cheap enough to run on every candidate. */
function screenForm(form, width, height) {
  const choices = form.colourType === 3 ? FILTER_CHOICES.palette : FILTER_CHOICES.channels;
  const raws = filteredAll(form.samples, width, height, form.bpp, choices);
  const out = [];
  for (const choice of choices) {
    const data = raws.get(choice);
    const bytes = deflateSync(data, { level: 6, memLevel: 8 }).length + chunkBytes(form);
    out.push({ choice, data, bytes });
  }
  out.sort((a, b) => a.bytes - b.bytes);
  return out;
}

// ---------------------------------------------------------------------------
// Final compression: the smallest of several zlib variants (and, when it is
// ready, the built-in optimal-parsing deflater in deflateBest).
// ---------------------------------------------------------------------------

function zlibBest(raw, useByteFreq) {
  let best = null;
  const variants = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: 1 }, // Z_FILTERED
  ];
  for (const opts of variants) {
    const z = deflateSync(raw, opts);
    if (best === null || z.length < best.length) best = z;
  }
  const custom = deflateCustom(raw, useByteFreq);
  if (custom !== null && custom.length < best.length) best = custom;
  return best;
}

/** Assemble the answer PNG for one image. */
function encodePng(rgba, width, height) {
  // Level-6 screening ranks like level 9, so re-screen the best two of
  // each form at level 9 before picking the winner.
  let best = null;
  for (const form of formsOf(rgba)) {
    const screened = screenForm(form, width, height);
    for (const cand of screened.slice(0, 2)) {
      const total = deflateSync(cand.data, { level: 9, memLevel: 9 }).length + chunkBytes(form);
      if (best === null || total < best.total) best = { form, data: cand.data, total, choice: cand.choice };
    }
  }
  const idat = zlibBest(best.data, best.form.bpp >= 2 && best.choice !== 0);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Entry point: /input/<id>/image.png -> /output/<id>/image.png.
// (Kept at the end of the file so every definition above is initialised
// before the run starts.)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Built-in optimal-parsing DEFLATE (zopfli-style, single dynamic block).
//
// Node's zlib level 9 is a good lazy matcher, but an optimal parser with a
// global cost model and an exhaustive-ish match search squeezes a few percent
// more out of filtered PNG data. Everything here is deterministic: fixed
// work budgets, no clock, no randomness.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length symbol index (0..28) for a match length. */
function lenSymOf(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Distance symbol index (0..29) for a match distance. */
function distSymOf(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Lengths where the length-symbol cost can change, plus the length itself. */
const CAND_LENS = (() => {
  const bounds = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const out = new Array(259);
  for (let L = 3; L <= 258; L++) {
    const list = bounds.filter((b) => b <= L);
    if (list[list.length - 1] !== L) list.push(L);
    out[L] = list;
  }
  return out;
})();

/** Length-limited Huffman code lengths from symbol frequencies (max 15). */
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Binary heap of node ids, smallest weight first. Nodes: leaves are the
  // symbols, internal nodes are appended after them.
  const weight = [];
  const left = [];
  const right = [];
  const isLeaf = [];
  for (const s of syms) {
    weight.push(freq[s]);
    left.push(-1);
    right.push(-1);
    isLeaf.push(s);
  }
  const heap = syms.map((_, i) => i);
  const less = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const heapPush = (id) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[i], heap[p])) {
        const t = heap[i];
        heap[i] = heap[p];
        heap[p] = t;
        i = p;
      } else break;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  // Build the heap bottom-up, then combine pairs until one node is left.
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
    // Sift down heap[i].
    let k = i;
    for (;;) {
      const l = k * 2 + 1;
      const r = l + 1;
      let m = k;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === k) break;
      const t = heap[k];
      heap[k] = heap[m];
      heap[m] = t;
      k = m;
    }
  }
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    const id = weight.length;
    weight.push(weight[a] + weight[b]);
    left.push(a);
    right.push(b);
    isLeaf.push(-1);
    heapPush(id);
  }
  const root = heap[0];
  // Depths of the leaves.
  const depth = new Int32Array(weight.length);
  const stack = [root];
  while (stack.length > 0) {
    const id = stack.pop();
    if (isLeaf[id] >= 0) {
      lengths[isLeaf[id]] = depth[id];
    } else {
      depth[left[id]] = depth[id] + 1;
      depth[right[id]] = depth[id] + 1;
      stack.push(left[id]);
      stack.push(right[id]);
    }
  }
  // Length-limit fix (zlib's gen_bitlen overflow handling), then reassign
  // the shortest lengths to the most frequent symbols.
  const blCount = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (const s of syms) {
    const d = lengths[s];
    if (d > maxBits) {
      overflow++;
      blCount[maxBits]++;
    } else {
      blCount[d]++;
    }
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) lengths[syms[idx++]] = bits;
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths. */
function codesFromLengths(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

/** LSB-first bit writer over a growable byte array. */
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.acc = 0;
    this.accBits = 0;
  }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      next.set(this.buf.subarray(0, this.pos));
      this.buf = next;
    }
  }
  /** Append a numeric field, least significant bit first (DEFLATE's rule for header fields and extra bits). */
  write(value, len) {
    this.acc |= value << this.accBits;
    this.accBits += len;
    while (this.accBits >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.accBits -= 8;
    }
  }
  /** Append a Huffman code, most significant bit first (DEFLATE's rule for codes). */
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  /** Flush partial byte; return the bytes written. */
  finish() {
    if (this.accBits > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.accBits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// Match search (hash chains) and the optimal parser.
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 48;
const NICE_LEN = 32;

function hash3(data, i) {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1);
}

/** Distance -> distance symbol, precomputed (avoids a binary search per candidate). */
const DIST_SYM = (() => {
  const t = new Int8Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = distSymOf(d);
  return t;
})();

// Scratch space for findMatches (reused across positions: no allocation).
const FM_LEN = new Int32Array(30);
const FM_DIST = new Int32Array(30);
const FM_USED = new Int32Array(30);

/**
 * Matches at pos: the longest match in each distance-symbol bucket, reduced
 * to the Pareto frontier (a match is kept only when no longer match is at
 * least as close). The single longest match is often far away, while a
 * slightly shorter one nearby is cheaper once distance bits are counted.
 * Writes candidates into the returned array (reused scratch: copy if kept).
 */
function findMatches(data, pos, head, prev, out) {
  const n = data.length;
  const maxLen = Math.min(258, n - pos);
  if (maxLen < 3) return 0;
  let used = 0;
  let cand = head[hash3(data, pos)];
  const limit = pos > 32768 ? pos - 32768 : 0;
  let chain = 0;
  let bestLen = 2;
  let bestDist = 0;
  while (cand >= limit && cand !== -1 && chain < MAX_CHAIN) {
    chain++;
    const dist = pos - cand;
    const ds = DIST_SYM[dist];
    let bl = 2;
    let slot = -1;
    for (let k = 0; k < used; k++) {
      if (FM_USED[k] === ds) {
        slot = k;
        bl = FM_LEN[k];
        break;
      }
    }
    if (data[cand + bl] === data[pos + bl] && data[cand] === data[pos]) {
      let l = 1;
      while (l < maxLen && data[cand + l] === data[pos + l]) l++;
      if (l > bl) {
        if (slot < 0) {
          slot = used;
          FM_USED[used++] = ds;
        }
        FM_LEN[slot] = l;
        FM_DIST[slot] = dist;
        if (l > bestLen) {
          bestLen = l;
          bestDist = dist;
          if (l >= NICE_LEN && dist <= 4096) break;
        }
      }
    }
    // zlib-style good-match reduction: once a decent match is in hand, the
    // remaining chain rarely pays for itself — quarter the walk budget.
    if (bestLen >= 16 && chain >= (MAX_CHAIN >> 2)) break;
    cand = prev[cand];
  }
  if (used === 0) return 0;
  // If the longest match is already close, nearer candidates cannot beat it.
  if (bestDist <= 512) {
    out[0] = bestLen;
    out[1] = bestDist;
    return 1;
  }
  // Pareto filter: longest first, keep a match only when it is closer than
  // every longer match kept so far.
  let count = 0;
  // Simple selection sort by length desc (used <= 30, typically few).
  for (let a = 0; a < used; a++) {
    let m = a;
    for (let b = a + 1; b < used; b++) {
      if (FM_LEN[b] > FM_LEN[m] || (FM_LEN[b] === FM_LEN[m] && FM_DIST[b] < FM_DIST[m])) m = b;
    }
    if (m !== a) {
      const tl = FM_LEN[a];
      const td = FM_DIST[a];
      const tu = FM_USED[a];
      FM_LEN[a] = FM_LEN[m];
      FM_DIST[a] = FM_DIST[m];
      FM_USED[a] = FM_USED[m];
      FM_LEN[m] = tl;
      FM_DIST[m] = td;
      FM_USED[m] = tu;
    }
  }
  let minDist = Infinity;
  for (let k = 0; k < used; k++) {
    if (FM_DIST[k] < minDist) {
      out[count * 2] = FM_LEN[k];
      out[count * 2 + 1] = FM_DIST[k];
      count++;
      minDist = FM_DIST[k];
    }
  }
  return count;
}

/** Fixed-Huffman code lengths (RFC 1951) as the first cost model. */
function fixedLengths() {
  const lit = new Int32Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Int32Array(30).fill(5);
  return { lit, dist };
}

/**
 * Optimal-parse `data` into tokens [{lit} | {len, dist}] using the given
 * literal/length and distance code lengths as the bit-cost model.
 * `byteLen` (optional) replaces the literal costs with Huffman lengths from
 * the raw byte frequencies: fixed costs overvalue literals badly on skewed
 * data (unfiltered colour bytes), which makes the parser chase matches
 * that cost more than the literals they replace.
 */
function optimalParse(data, litLen, distLen, byteLen = null) {
  const n = data.length;
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i];
  if (byteLen !== null) {
    for (let i = 0; i < 256; i++) litCost[i] = byteLen[i];
  }
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymOf(L);
    lenCost[L] = litCost[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSymOf(d);
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchOut = new Int32Array(60);
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) continue;
    // Literal.
    const lc = base + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    // Matches (Pareto-optimal by length and distance).
    const mCount = findMatches(data, i, head, prev, matchOut);
    for (let mi = 0; mi < mCount; mi++) {
      const mLen = matchOut[mi * 2];
      const mDist = matchOut[mi * 2 + 1];
      const dc = distCost[mDist];
      for (const L of CAND_LENS[mLen]) {
        const mc = base + lenCost[L] + dc;
        if (mc < cost[i + L]) {
          cost[i + L] = mc;
          choiceLen[i + L] = L;
          choiceDist[i + L] = mDist;
        }
      }
    }
    // Insert this position into the chains for later positions.
    if (i + 2 < n) {
      const h = hash3(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // Backtrack.
  const tokens = [];
  let i = n;
  while (i > 0) {
    const L = choiceLen[i];
    if (L === 0) {
      tokens.push(data[i - 1]);
      i -= 1;
    } else {
      tokens.push({ len: L, dist: choiceDist[i] });
      i -= L;
    }
  }
  tokens.reverse();
  return tokens;
}

/** Frequencies of the literal/length and distance symbols a token stream uses. */
function tokenFrequencies(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[257 + lenSymOf(t.len)]++;
      distFreq[distSymOf(t.dist)]++;
    }
  }
  litFreq[256] = 1; // End of block.
  return { litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Dynamic-Huffman block emission.
// ---------------------------------------------------------------------------

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE of the combined literal/length + distance code lengths. */
function rleLengths(lengths) {
  const items = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        items.push([18, take - 11]);
        r -= take;
      }
      while (r >= 3) {
        const take = Math.min(r, 10);
        items.push([17, take - 3]);
        r -= take;
      }
      while (r > 0) {
        items.push([0, 0]);
        r--;
      }
    } else {
      items.push([v, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        items.push([16, take - 3]);
        r -= take;
      }
      while (r > 0) {
        items.push([v, 0]);
        r--;
      }
    }
    i += run;
  }
  return items;
}

/** Emit one dynamic-Huffman block holding `tokens` into the shared writer. */
function emitDynamicBlock(tokens, litLen, distLen, final, w) {
  const prep = prepareDynamic(tokens, litLen, distLen);
  const { hlit, hdist, hclen, clenLen, clenCode, litCode, distCode, items } = prep;
  w.write(final ? 1 : 0, 1); // BFINAL
  w.write(2, 2); // BTYPE = dynamic
  w.write(hlit + 1 - 257, 5);
  w.write(hdist, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clenLen[CLEN_ORDER[k]], 3);
  for (const [s, extra] of items) {
    w.writeCode(clenCode[s], clenLen[s]);
    if (s === 16) w.write(extra, 2);
    else if (s === 17) w.write(extra, 3);
    else if (s === 18) w.write(extra, 7);
  }
  writeTokens(tokens, litCode, litLen, distCode, distLen, w);
}

/** Write a token stream with the given Huffman codes into the writer. */
function writeTokens(tokens, litCode, litLen, distCode, distLen, w) {
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeCode(litCode[t], litLen[t]);
    } else {
      const ls = lenSymOf(t.len);
      w.writeCode(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.write(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymOf(t.dist);
      w.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}

/** The dynamic block's header structures, shared by sizing and emission. */
function prepareDynamic(tokens, litLen, distLen) {
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const all = new Int32Array(hlit + 1 + (hdist + 1));
  all.set(litLen.subarray(0, hlit + 1), 0);
  all.set(distLen.subarray(0, hdist + 1), hlit + 1);
  const items = rleLengths(all);
  const clenFreq = new Uint32Array(19);
  for (const [s] of items) clenFreq[s]++;
  const clenLen = huffmanLengths(clenFreq, 7);
  const clenCode = codesFromLengths(clenLen);
  let hclen = 19;
  while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  return { hlit, hdist, hclen, clenLen, clenCode, litCode, distCode, items };
}

/** Bit cost of a token stream under the given code lengths (excl. header). */
function tokenBits(tokens, litLen, distLen) {
  let bits = litLen[256];
  for (const t of tokens) {
    if (typeof t === 'number') bits += litLen[t];
    else {
      const ls = lenSymOf(t.len);
      bits += litLen[257 + ls] + LEN_EXTRA[ls];
      const ds = distSymOf(t.dist);
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  return bits;
}

/** Fixed-Huffman code lengths (RFC 1951). */
const FIXED_LIT_LEN = (() => {
  const l = new Int32Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Int32Array(30).fill(5);
const FIXED_LIT_CODE = codesFromLengths(FIXED_LIT_LEN);
const FIXED_DIST_CODE = codesFromLengths(FIXED_DIST_LEN);

/** Adler-32 of bytes (zlib's checksum). */
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * The built-in deflater: split the stream into blocks (one Huffman table
 * per block keeps the codes fresh across text, gradients and photo patches),
 * optimal-parse each block with fixed costs, rebuild Huffman lengths from
 * the parse, emit a dynamic block per chunk. Returns a whole zlib stream
 * (2-byte header + deflate + Adler-32).
 */
function deflateCustom(raw, useByteFreq) {
  if (raw.length === 0) return null;
  const blockSize = 131072;
  const fixed = fixedLengths();
  // One shared bit writer: deflate blocks are bit-packed, not byte-aligned.
  const w = new BitWriter(raw.length + 4096);
  for (let start = 0; start < raw.length; start += blockSize) {
    const chunk = raw.subarray(start, Math.min(raw.length, start + blockSize));
    // Literal cost model: byte frequencies help on filtered multi-channel
    // streams (residuals have a stable byte distribution) but mislead the
    // parser on unfiltered or single-channel data, where fixed costs win.
    let byteLen = null;
    if (useByteFreq) {
      const byteFreq = new Uint32Array(256);
      for (let i = 0; i < chunk.length; i++) byteFreq[chunk[i]]++;
      byteLen = huffmanLengths(byteFreq, 15);
    }
    const tokens = optimalParse(chunk, fixed.lit, fixed.dist, byteLen);
    const { litFreq, distFreq } = tokenFrequencies(tokens);
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const final = start + blockSize >= raw.length;
    // Dynamic header bits: block header + HLIT/HDIST/HCLEN + clen lengths
    // + the RLE code-length symbols.
    const prep = prepareDynamic(tokens, litLen, distLen);
    let headerBits = 3 + 5 + 5 + 4 + 3 * prep.hclen;
    for (const [s] of prep.items) {
      headerBits += prep.clenLen[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
    }
    const dynBits = headerBits + tokenBits(tokens, litLen, distLen);
    const fixBits = 3 + tokenBits(tokens, FIXED_LIT_LEN, FIXED_DIST_LEN);
    if (fixBits <= dynBits) {
      w.write(final ? 1 : 0, 1);
      w.write(1, 2); // BTYPE = fixed
      writeTokens(tokens, FIXED_LIT_CODE, FIXED_LIT_LEN, FIXED_DIST_CODE, FIXED_DIST_LEN, w);
    } else {
      emitDynamicBlock(tokens, litLen, distLen, final, w);
    }
  }
  const body = w.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(raw));
  return out;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(rgba, width, height));
}
