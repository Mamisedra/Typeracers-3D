#!/usr/bin/env node
// Allège des .glb sur place, sans dépendance : PNG réencodés sans perte,
// attributs de sommet quantifiés (KHR_mesh_quantization), données orphelines retirées.
// Usage : node tools/compresser_modeles.js assets/models/*.glb
// POSITION n'est jamais quantifiée : les nœuds skinnés ignorent la transformation de nœud.
const fs = require('node:fs');
const zlib = require('node:zlib');

const SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const align4 = (n) => (n + 3) & ~3;

// ---------- PNG ----------
function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function parsePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const chunks = [];
  for (let p = 8; p < buf.length; ) {
    const len = buf.readUInt32BE(p);
    chunks.push({ type: buf.toString('latin1', p + 4, p + 8), data: buf.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
  }
  const ihdr = chunks[0].data;
  return { chunks, w: ihdr.readUInt32BE(0), h: ihdr.readUInt32BE(4), depth: ihdr[8], ctype: ihdr[9], interlace: ihdr[12] };
}
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
// Décode en pixels bruts (w*h*channels), défiltrage inclus.
function decodePixels(png) {
  const ch = CHANNELS[png.ctype];
  const raw = zlib.inflateSync(Buffer.concat(png.chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)));
  const stride = png.w * ch;
  const out = Buffer.alloc(stride * png.h);
  for (let y = 0; y < png.h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[dst + x - ch] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= ch && y > 0 ? out[dst - stride + x - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + x] = v & 255;
    }
  }
  return out;
}
function toRgba(px, ctype) {
  const n = px.length / CHANNELS[ctype];
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    let r, g, b, a = 255;
    if (ctype === 0) r = g = b = px[i];
    else if (ctype === 4) { r = g = b = px[2 * i]; a = px[2 * i + 1]; }
    else { r = px[i * CHANNELS[ctype]]; g = px[i * CHANNELS[ctype] + 1]; b = px[i * CHANNELS[ctype] + 2]; if (ctype === 6) a = px[i * 4 + 3]; }
    out[4 * i] = r; out[4 * i + 1] = g; out[4 * i + 2] = b; out[4 * i + 3] = a;
  }
  return out;
}
function encodePng(png, px, ctype, extraChunks) {
  const ch = CHANNELS[ctype];
  const stride = png.w * ch;
  const rows = [];
  for (let y = 0; y < png.h; y++) {
    const cur = px.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
    let best = null, bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const line = Buffer.alloc(stride + 1);
      line[0] = f;
      let score = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= ch ? cur[x - ch] : 0;
        const b = prev ? prev[x] : 0;
        const c = x >= ch && prev ? prev[x - ch] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        const v = (cur[x] - pred) & 255;
        line[x + 1] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) { bestScore = score; best = line; }
    }
    rows.push(best);
  }
  const raw = Buffer.concat(rows);
  // ponytail: deux stratégies deflate essayées, pas de recherche de type zopfli (hors stdlib).
  const cands = [zlib.constants.Z_DEFAULT_STRATEGY, zlib.constants.Z_FILTERED].map((strategy) =>
    zlib.deflateSync(raw, { level: 9, memLevel: 9, strategy }));
  const idat = cands.reduce((a, b) => (b.length < a.length ? b : a));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(png.w, 0); ihdr.writeUInt32BE(png.h, 4);
  ihdr[8] = 8; ihdr[9] = ctype;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), ...extraChunks.map((c) => chunk(c.type, c.data)), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
// Retourne { buf, ok, note } : buf = meilleure version (jamais plus grosse), ok = pixels vérifiés identiques.
function recompressPng(buf) {
  const png = parsePng(buf);
  if (!png || png.depth !== 8 || png.interlace !== 0 || !(png.ctype in CHANNELS)) return { buf, ok: true, note: 'laissé (format non géré)' };
  const types = png.chunks.map((c) => c.type);
  if (types.includes('tRNS') || types.includes('PLTE')) return { buf, ok: true, note: 'laissé (tRNS/PLTE)' };
  const px = decodePixels(png);
  const rgba = toRgba(px, png.ctype);
  let alphaOpaque = true, gray = true;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] !== 255) alphaOpaque = false;
    if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) gray = false;
  }
  const n = rgba.length / 4;
  const ctype = gray ? (alphaOpaque ? 0 : 4) : (alphaOpaque ? 2 : 6);
  const out = Buffer.alloc(n * CHANNELS[ctype]);
  for (let i = 0; i < n; i++) {
    if (ctype === 0) out[i] = rgba[4 * i];
    else if (ctype === 4) { out[2 * i] = rgba[4 * i]; out[2 * i + 1] = rgba[4 * i + 3]; }
    else if (ctype === 2) { out[3 * i] = rgba[4 * i]; out[3 * i + 1] = rgba[4 * i + 1]; out[3 * i + 2] = rgba[4 * i + 2]; }
    else rgba.copy(out, 4 * i, 4 * i, 4 * i + 4);
  }
  const extra = png.chunks.filter((c) => !['IHDR', 'IDAT', 'IEND'].includes(c.type));
  const re = encodePng(png, out, ctype, extra);
  const check = parsePng(re);
  const same = toRgba(decodePixels(check), check.ctype).equals(rgba);
  if (!same) return { buf, ok: false, note: 'pixels différents, version originale gardée' };
  return re.length < buf.length ? { buf: re, ok: true, note: `ctype ${png.ctype}->${ctype}` } : { buf, ok: true, note: 'original déjà plus petit' };
}

// ---------- GLB ----------
function readGlb(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('pas un GLB');
  const jl = b.readUInt32LE(12);
  const json = JSON.parse(b.toString('utf8', 20, 20 + jl));
  const bl = b.readUInt32LE(20 + jl);
  const bin = b.subarray(28 + jl, 28 + jl + bl);
  return { json, bin };
}
function writeGlb(file, json, bin) {
  let js = Buffer.from(JSON.stringify(json), 'utf8');
  js = Buffer.concat([js, Buffer.alloc(align4(js.length) - js.length, 0x20)]);
  const bn = Buffer.concat([bin, Buffer.alloc(align4(bin.length) - bin.length)]);
  const head = Buffer.alloc(12 + 8);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + js.length + 8 + bn.length, 8);
  head.writeUInt32LE(js.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bn.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  fs.writeFileSync(file, Buffer.concat([head, js, bh, bn]));
}

const READ = { 5120: 'readInt8', 5121: 'readUInt8', 5122: 'readInt16LE', 5123: 'readUInt16LE', 5125: 'readUInt32LE', 5126: 'readFloatLE' };
function readAccessor(json, bin, acc) {
  const n = NCOMP[acc.type], cs = SIZE[acc.componentType];
  const bv = json.bufferViews[acc.bufferView];
  const stride = bv.byteStride || n * cs;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Float64Array(acc.count * n);
  for (let i = 0; i < acc.count; i++) for (let k = 0; k < n; k++) out[i * n + k] = bin[READ[acc.componentType]](base + i * stride + k * cs);
  return out;
}
// Copie brute d'un accessor, sans interprétation (données inchangées).
function rawAccessor(json, bin, acc) {
  const es = NCOMP[acc.type] * SIZE[acc.componentType];
  const bv = json.bufferViews[acc.bufferView];
  const stride = bv.byteStride || es;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = Buffer.alloc(acc.count * es);
  for (let i = 0; i < acc.count; i++) bin.copy(out, i * es, base + i * stride, base + i * stride + es);
  return out;
}

const stats = {}; // erreur max par attribut, cumulée sur tous les fichiers
const noteErr = (key, e) => { stats[key] = Math.max(stats[key] || 0, e); };

function quantize(sem, vals, n) {
  // Retourne { componentType, data (Float64 entiers) } ou null si non quantifiable.
  if (sem === 'NORMAL' || sem === 'TANGENT') {
    const q = vals.map((v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
    // la composante w de TANGENT (±1) reste exacte ; xyz mesurées ci-dessous
    let e = 0;
    vals.forEach((v, i) => { e = Math.max(e, Math.abs(q[i] / 32767 - v)); });
    noteErr(sem, e);
    return { componentType: 5122, q, normalized: true };
  }
  if (/^TEXCOORD_\d+$/.test(sem)) {
    for (const v of vals) if (!(v >= 0 && v <= 1)) return null;
    const q = vals.map((v) => Math.round(v * 65535));
    let e = 0;
    vals.forEach((v, i) => { e = Math.max(e, Math.abs(q[i] / 65535 - v)); });
    noteErr(sem.replace(/\d+$/, 'n'), e);
    return { componentType: 5123, q, normalized: true };
  }
  if (/^WEIGHTS_\d+$/.test(sem)) {
    const q = new Float64Array(vals.length);
    for (let i = 0; i < vals.length; i += n) {
      let sum = 0, big = 0;
      for (let k = 0; k < n; k++) { q[i + k] = Math.round(vals[i + k] * 65535); sum += q[i + k]; if (vals[i + k] > vals[i + big]) big = k; }
      const target = Math.round(vals.slice(i, i + n).reduce((a, b) => a + b, 0) * 65535);
      q[i + big] += target - sum; // somme exacte à 65535 (=1)
    }
    let e = 0;
    vals.forEach((v, i) => { e = Math.max(e, Math.abs(q[i] / 65535 - v)); });
    noteErr('WEIGHTS', e);
    return { componentType: 5123, q, normalized: true };
  }
  return null;
}

function encodeAccessor(q, n, componentType, padTo4) {
  const cs = SIZE[componentType];
  const es = n * cs;
  const stride = padTo4 ? align4(es) : es;
  const out = Buffer.alloc(q.length / n * stride);
  const w = { 5122: 'writeInt16LE', 5123: 'writeUInt16LE' }[componentType];
  for (let i = 0; i < q.length / n; i++) for (let k = 0; k < n; k++) out[w](q[i * n + k], i * stride + k * cs);
  return { data: out, stride: stride !== es ? stride : 0 };
}

function processGlb(file) {
  const { json, bin } = readGlb(file);
  const bad = (json.extensionsUsed || []).filter((e) => /meshopt|draco|gpu_instancing/i.test(e));
  if (bad.length) throw new Error(`extension non gérée : ${bad}`);

  // usage de chaque accessor : attributs de sommet (sémantique) ou autre
  const usage = new Map();
  const mark = (i, s) => usage.set(i, (usage.get(i) || new Set()).add(s));
  for (const m of json.meshes || []) for (const p of m.primitives) {
    for (const [sem, i] of Object.entries(p.attributes)) mark(i, sem);
    if (p.indices !== undefined) mark(p.indices, 'INDICES');
    for (const t of p.targets || []) for (const i of Object.values(t)) mark(i, 'TARGET');
  }
  for (const s of json.skins || []) if (s.inverseBindMatrices !== undefined) mark(s.inverseBindMatrices, 'IBM');
  for (const a of json.animations || []) for (const s of a.samplers) { mark(s.input, 'ANIM'); mark(s.output, 'ANIM'); }

  const newViews = [];
  const parts = [];
  let offset = 0;
  const addView = (data, extra) => {
    const pad = align4(offset) - offset;
    if (pad) { parts.push(Buffer.alloc(pad)); offset += pad; }
    newViews.push({ buffer: 0, byteOffset: offset, byteLength: data.length, ...extra });
    parts.push(data); offset += data.length;
    return newViews.length - 1;
  };

  let quantized = false, pngIn = 0, pngOut = 0, pngTotal = 0, pngFail = 0;
  const accView = new Map(); // accessor -> nouvelle bufferView
  json.accessors.forEach((acc, idx) => {
    if (acc.bufferView === undefined) return; // accessor sans données (ou sparse seul) : on ne touche pas
    if (acc.sparse) throw new Error('sparse non géré');
    const u = usage.get(idx);
    const sems = u ? [...u] : [];
    const isVertexAttr = sems.length > 0 && sems.every((s) => s !== 'INDICES' && s !== 'ANIM' && s !== 'IBM' && s !== 'TARGET');
    const n = NCOMP[acc.type];
    // seul le flottant d'un attribut de sommet à sémantique unique est quantifié
    const sem = sems.length === 1 ? sems[0] : null;
    let q = null;
    if (isVertexAttr && sem && acc.componentType === 5126 && sem !== 'POSITION') {
      q = quantize(sem, readAccessor(json, bin, acc), n);
    }
    if (q) {
      const { data, stride } = encodeAccessor(q.q, n, q.componentType, true);
      const v = addView(data, { target: 34962, ...(stride ? { byteStride: stride } : {}) });
      acc.bufferView = v; acc.byteOffset = 0; acc.componentType = q.componentType; acc.normalized = true;
      delete acc.min; delete acc.max;
      if (sem === 'NORMAL' || sem === 'TANGENT') quantized = true;
      accView.set(idx, v);
    } else {
      const es = n * SIZE[acc.componentType];
      const pad = isVertexAttr && es % 4 !== 0;
      const raw = rawAccessor(json, bin, acc);
      let data = raw, stride = 0;
      if (pad) {
        const ps = align4(es);
        data = Buffer.alloc(acc.count * ps);
        for (let i = 0; i < acc.count; i++) raw.copy(data, i * ps, i * es, (i + 1) * es);
        stride = ps;
      }
      const target = isVertexAttr ? 34962 : sems.includes('INDICES') ? 34963 : undefined;
      const v = addView(data, { ...(target ? { target } : {}), ...(stride ? { byteStride: stride } : {}) });
      acc.bufferView = v; acc.byteOffset = 0;
      accView.set(idx, v);
    }
  });

  // images : PNG réencodés, autres copiées telles quelles
  for (const img of json.images || []) {
    if (img.bufferView === undefined) continue;
    const bv = json.bufferViews[img.bufferView];
    let data = Buffer.from(bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength));
    if (img.mimeType === 'image/png') {
      const r = recompressPng(data);
      pngTotal++; pngIn += data.length; pngOut += r.buf.length;
      if (!r.ok) pngFail++;
      data = r.buf;
    }
    img.bufferView = addView(data, {});
  }
  // les bufferViews d'origine non référencées disparaissent avec le BIN d'origine
  json.bufferViews = newViews;
  const newBin = Buffer.concat(parts);
  json.buffers = [{ byteLength: newBin.length }];
  if (quantized) {
    for (const k of ['extensionsUsed', 'extensionsRequired']) {
      json[k] = [...new Set([...(json[k] || []), 'KHR_mesh_quantization'])];
    }
  }
  return { json, newBin, pngIn, pngOut, pngTotal, pngFail };
}

const KB = (n) => (n / 1024).toFixed(1).padStart(8);
function main(files) {
  const rows = [];
  let tin = 0, tout = 0, tgzIn = 0, tgzOut = 0, failed = 0;
  for (const file of files) {
    const before = fs.readFileSync(file);
    const r = processGlb(file);
    const tmp = file + '.tmp';
    writeGlb(tmp, r.json, r.newBin);
    const after = fs.readFileSync(tmp);
    if (after.length < before.length) fs.renameSync(tmp, file); else fs.unlinkSync(tmp);
    const out = after.length < before.length ? after : before;
    const gzI = zlib.gzipSync(before, { level: 6 }).length, gzO = zlib.gzipSync(out, { level: 6 }).length;
    rows.push(`${file.split('/').pop().padEnd(26)}${KB(before.length)}${KB(out.length)}  gzip ${KB(gzI)}${KB(gzO)}  PNG ${r.pngTotal ? `${KB(r.pngIn)}->${KB(r.pngOut)} (${r.pngTotal}, ${r.pngFail} échec)` : '-'}`);
    tin += before.length; tout += out.length; tgzIn += gzI; tgzOut += gzO; failed += r.pngFail;
    console.log(`PNG ${file}: ${r.pngTotal} réencodés, pixels identiques : ${r.pngFail === 0 ? 'oui' : `NON (${r.pngFail} originaux gardés)`}`);
  }
  console.log('fichier                      avant Ko  après Ko   gzip avant  gzip après');
  rows.forEach((l) => console.log(l));
  console.log(`TOTAL${KB(tin).padStart(29)}${KB(tout)}  gzip ${KB(tgzIn)}${KB(tgzOut)}`);
  console.log('erreur max de quantification :', Object.entries(stats).map(([k, v]) => `${k}=${v.toExponential(2)}`).join('  '));
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  if (process.argv.length < 3) { console.error('usage: node tools/compresser_modeles.js a.glb [b.glb…]'); process.exit(2); }
  main(process.argv.slice(2));
}
module.exports = { recompressPng, decodePixels, parsePng, toRgba };
