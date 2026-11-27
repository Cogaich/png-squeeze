// png-squeeze — a pure-Node lossless PNG re-encoder.
//
// Entry for make.fun's "Squeeze screenshots into the smallest PNG" bounty.
// Reads each 1280x720 RGBA screenshot from /input/<id>/image.png and writes the
// same pixels back as the smallest PNG it can, losslessly, to
// /output/<id>/image.png. Node 22 built-ins only: no installs, no network.
//
// How it works, in three passes over each image:
//   1. Shape: count the colours. At most 256 distinct colours -> a palette
//      form (colour type 3, transparent entries first so tRNS stays short),
//      tried in count order and in luminance order. A fully grey image ->
//      colour type 0 (or 4 with alpha). Otherwise RGB or RGBA, with a tRNS
//      key when every transparent pixel shares one colour no opaque pixel
//      uses. A palette is a third of the bytes of RGB or less, so when a
//      palette exists and the image is not grey, the channel form is skipped.
//   2. Filter: every row gets its own filter. Candidates are the five fixed
//      filters, the minimum-absolute-sum heuristic from the PNG spec, the
//      fewest-distinct-byte-pairs heuristic, and brute force (each filter
//      compressed by zlib after the 32 KiB already written, smallest wins).
//   3. Deflate: every candidate is screened by one zlib run at level 6; the
//      winner is re-encoded at level 9 over a small strategy sweep.
// Everything is deterministic: first candidate wins on a tie, no clock, no
// randomness, so two runs write byte-identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as Z, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC32 and PNG chunk assembly
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth, always 8
  data[9] = colourType;
  data[10] = 0; // compression: deflate
  data[11] = 0; // filter: adaptive per row
  data[12] = 0; // interlace: none
  return data;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const pieces = [chunk('IHDR', ihdrData(width, height, colourType))];
  if (plte !== null) pieces.push(chunk('PLTE', plte));
  if (trns !== null) pieces.push(chunk('tRNS', trns));
  pieces.push(chunk('IDAT', idat));
  pieces.push(chunk('IEND', new Uint8Array(0)));
  let total = 8;
  for (const p of pieces) total += p.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding (input is a stored RGBA PNG, but the decoder is general)
// ---------------------------------------------------------------------------

const BYTES_PER_PIXEL = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left, up, upLeft) {
  const guess = left + up - upLeft;
  const da = Math.abs(guess - left);
  const db = Math.abs(guess - up);
  const dc = Math.abs(guess - upLeft);
  if (da <= db && da <= dc) return left;
  if (db <= dc) return up;
  return upLeft;
}

// Reverse one filtered row. `row` is the filtered bytes, `prev` the previous
// row's unfiltered bytes (null for the first row). Returns fresh bytes.
function unfilterRow(type, row, prev, bpp) {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
    let predict = 0;
    if (type === 1) predict = left;
    else if (type === 2) predict = up;
    else if (type === 3) predict = (left + up) >> 1;
    else if (type === 4) predict = paethPredictor(left, up, upLeft);
    out[i] = (row[i] + predict) & 0xff;
  }
  return out;
}

function decodePng(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== signature[i]) throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idatParts = [];
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      const head = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = head.getUint32(0);
      height = head.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (bitDepth !== 8) throw new Error('PNG bit depth is not 8');
  if (interlace !== 0) throw new Error('interlaced PNG');
  const bpp = BYTES_PER_PIXEL[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  let zipped = 0;
  for (const part of idatParts) zipped += part.length;
  const stream = new Uint8Array(zipped);
  let filled = 0;
  for (const part of idatParts) {
    stream.set(part, filled);
    filled += part.length;
  }
  const raw = inflateSync(stream);
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const plain = unfilterRow(filter, row, prev, bpp);
    const base = y * width * 4;
    if (colourType === 6) {
      rgba.set(plain, base);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = base + x * 4;
        rgba[d] = plain[s];
        rgba[d + 1] = plain[s + 1];
        rgba[d + 2] = plain[s + 2];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const d = base + x * 4;
        rgba[d] = plain[x];
        rgba[d + 1] = plain[x];
        rgba[d + 2] = plain[x];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const d = base + x * 4;
        rgba[d] = plain[s];
        rgba[d + 1] = plain[s];
        rgba[d + 2] = plain[s];
        rgba[d + 3] = plain[s + 1];
      }
    } else {
      // colour type 3: palette indices
      for (let x = 0; x < width; x++) {
        const index = plain[x];
        const d = base + x * 4;
        rgba[d] = plte[index * 3];
        rgba[d + 1] = plte[index * 3 + 1];
        rgba[d + 2] = plte[index * 3 + 2];
        rgba[d + 3] = trns !== null && index < trns.length ? trns[index] : 255;
      }
    }
    prev = plain;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG filtering (forward direction)
// ---------------------------------------------------------------------------

// Write one filtered row into `out` (same length as `cur`).
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
    let predict;
    if (type === 1) predict = left;
    else if (type === 2) predict = up;
    else if (type === 3) predict = (left + up) >> 1;
    else predict = paethPredictor(left, up, upLeft);
    out[i] = (cur[i] - predict) & 0xff;
  }
}

// Sum of the absolute values of the signed bytes (the PNG spec's
// minimum-sum heuristic, section 12.8).
function absoluteSum(bytes) {
  let total = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i];
    total += v < 128 ? v : 256 - v;
  }
  return total;
}

// How many distinct neighbouring byte pairs a row holds (a cheap proxy for
// how compressible it is: fewer distinct pairs, better matches for zlib).
function distinctPairs(row, seen, stamp) {
  let count = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      count++;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census
// ---------------------------------------------------------------------------

function analyseImage(rgba) {
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const found = counts.get(word);
      if (found === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, found + 1);
      }
    }
  }
  let colours = null;
  if (!tooMany) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        word,
        count,
        r: (word >>> 24) & 255,
        g: (word >>> 16) & 255,
        b: (word >>> 8) & 255,
        a: word & 255,
      });
    }
  }
  return { opaque, grey, colours };
}

// The one fully transparent colour the image may key by tRNS instead of an
// alpha channel: every pixel is opaque or that exact colour at alpha 0, and
// no opaque pixel has that colour. Returns -1 when there is none.
function transparentKey(rgba, grey) {
  const pixels = rgba.length >>> 2;
  let key = -1;
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const value = grey
      ? rgba[d]
      : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = value;
    else if (key !== value) return -1;
  }
  if (key === -1) return -1;
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) continue;
    const value = grey
      ? rgba[d]
      : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (value === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Colour forms: palette and channel samples
// ---------------------------------------------------------------------------

function buildPalette(rgba, colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    // Transparent entries first (by alpha), so tRNS stays short; then the
    // order the trial asks for.
    const transparentX = x.a === 255 ? 1 : 0;
    const transparentY = y.a === 255 ? 1 : 0;
    if (transparentX !== transparentY) return transparentX - transparentY;
    if (transparentX === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const indices = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    const word =
      ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { plte, trns, indices };
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function toSamples(rgba, ct) {
  const pixels = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const channels = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * channels);
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    const s = i * channels;
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

// All the lossless forms one image can be written in, each with the filter
// choices worth screening for it.
function candidateForms(rgba) {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms = [];
  if (colours !== null) {
    const byCount = buildPalette(rgba, colours, 'count');
    forms.push({
      colourType: 3,
      bpp: 1,
      samples: byCount.indices,
      plte: byCount.plte,
      trns: byCount.trns,
      choices: [0],
    });
    const byLuminance = buildPalette(rgba, colours, 'luminance');
    forms.push({
      colourType: 3,
      bpp: 1,
      samples: byLuminance.indices,
      plte: byLuminance.plte,
      trns: byLuminance.trns,
      choices: [0, 'minsum', 'brute'],
    });
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) {
      trns = Uint8Array.of(
        0,
        (key >>> 16) & 255,
        0,
        (key >>> 8) & 255,
        0,
        key & 255,
      );
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: toSamples(rgba, colourType),
    plte: null,
    trns,
    choices: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

function chunkOverhead(form) {
  return (
    (form.plte === null ? 0 : 12 + form.plte.length) +
    (form.trns === null ? 0 : 12 + form.trns.length)
  );
}

// ---------------------------------------------------------------------------
// Filtering: one filter per row, by the choice a trial names
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8, strategy: Z.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The filtered scanlines of `samples` (height rows of width x bpp), each row
// behind its filter byte. `choice` is one fixed filter (0-4) for every row,
// or 'minsum' / 'pairs' / 'brute' for a per-row pick; the lowest filter
// type wins a tie.
function filterScanlines(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    // The bytes already written, for brute force's dictionary window.
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let pick = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = absoluteSum(trials[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = distinctPairs(trials[t].subarray(1), seen, ++stamp);
      } else {
        const options =
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
        cost = deflateSync(trials[t], options).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        pick = t;
      }
    }
    raw.set(trials[pick], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screen and final encode
// ---------------------------------------------------------------------------

const FINAL_OPTIONS = [
  { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: Z.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: Z.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: Z.Z_RLE },
];

function finalEncode(data) {
  let best = null;
  for (const options of FINAL_OPTIONS) {
    const zipped = deflateSync(data, options);
    if (best === null || zipped.length < best.length) best = zipped;
  }
  return best;
}

// The smallest lossless PNG of an image: screen every form and filter
// choice once at level 6, then write the winner's scanlines at level 9.
//
// One refinement: the level-6 screen winner is not always the level-9
// winner, so the two best screen candidates are both re-encoded at level 9
// and the smaller finished file wins. The extra level-9 sweep costs about
// a second a set and can only help, never hurt.
function squeeze(rgba, width, height) {
  let best = null;
  let second = null;
  for (const form of candidateForms(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.choices) {
      const data = filterScanlines(form.samples, width, height, form.bpp, choice);
      const zipped = deflateSync(data, SCREEN);
      const total = zipped.length + overhead;
      if (best === null || total < best.total) {
        second = best;
        best = { form, data, total };
      } else if (second === null || total < second.total) {
        second = { form, data, total };
      }
    }
  }
  const finalBest = finalEncode(best.data);
  let winner = {
    form: best.form,
    idat: finalBest,
    total: finalBest.length + chunkOverhead(best.form),
  };
  if (second !== null) {
    const finalSecond = finalEncode(second.data);
    const secondTotal = finalSecond.length + chunkOverhead(second.form);
    if (secondTotal < winner.total) {
      winner = { form: second.form, idat: finalSecond, total: secondTotal };
    }
  }
  return assemblePng(
    width,
    height,
    winner.form.colourType,
    winner.form.plte,
    winner.form.trns,
    winner.idat,
  );
}

// ---------------------------------------------------------------------------
// Driver: one instance per directory under the input dir
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const image = decodePng(bytes);
  const png = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
