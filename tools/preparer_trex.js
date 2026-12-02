#!/usr/bin/env node
// Prépare le T-Rex du jeu à partir du GLB Sketchfab « Animated Tyrannosaurus Rex Dinosaur Running Loop » (LasquetiSpice, CC BY 4.0).
// Usage : node tools/preparer_trex.js source.glb assets/models/voiture_trex.glb       (nécessite `sips`, présent sur macOS)
// Étape suivante, à lancer sur la sortie : node tools/compresser_modeles.js assets/models/voiture_trex.glb ; puis node tools/verifier_modeles.js assets/models/voiture_trex.glb
// dette: le sol est celui de `run` ; `idle` flotte à 7 cm et `roar` à 3 cm | reprise: si le ralenti ou le rugissement paraissent décollés
// Ce que ça fait, sans dépendance (la mesure finale utilise vendor/three, comme verifier_modeles.js) :
//  - KHR_materials_pbrSpecularGlossiness (que le GLTFLoader de three 0.170 ne lit plus) -> métal-rugosité : diffuse = couleur de base,
//    métal = 0, rugosité = 1 - brillance (l'alpha de la texture spéculaire), normal map gardée, occlusion et tangentes jetées ;
//  - textures à 1024 px en JPEG (couleur, normal) et 512 px (rugosité) ; géométrie réduite à ce qu'affiche le jeu (indices 16 bits) ;
//  - unités du modèle (cm, 0,0029 de facteur caché dans trois nœuds) ramenées en mètres, 5 m du museau au bout de la queue, pieds au sol
//    (mesure du sommet le plus bas pendant `run`) ; nœuds renommés sans le suffixe « .N_N » (le loader retirerait le point) ;
//  - animations : on garde `run`, `idle`, `roar` ; rotations en int16 normalisé, instants partagés, pistes constantes réduites à deux clés ;
//  - `run` ne contient aucune translation de la racine vers l'avant (le modèle court sur place) : on vérifie que le pied et le bassin reviennent
//    en place à la fin de la boucle, sinon l'outil s'arrête. Il n'y a pas non plus d'image dupliquée en fin de boucle.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { register } = require('node:module');
const { parsePng, decodePixels, toRgba } = require('./compresser_modeles.js');

const KEEP = ['run', 'idle', 'roar'];
const LENGTH_BIND = 4.9; // m : le modèle en T (pose de liaison) ; en course, museau à queue fait environ 5 m
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const align4 = (n) => (n + 3) & ~3;

function readGlb(file) {
  const b = fs.readFileSync(file);
  const jl = b.readUInt32LE(12);
  return { j: JSON.parse(b.toString('utf8', 20, 20 + jl)), bin: b.subarray(20 + jl + 8) };
}
function accessor({ j, bin }, i) {
  const a = j.accessors[i], bv = j.bufferViews[a.bufferView], n = NCOMP[a.type];
  const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array }[a.componentType];
  const out = new T(a.count * n);
  const dv = new DataView(bin.buffer, bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0));
  const get = { 5126: 'getFloat32', 5125: 'getUint32', 5123: 'getUint16' }[a.componentType];
  const stride = bv.byteStride || n * T.BYTES_PER_ELEMENT;
  for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) out[k * n + c] = dv[get](k * stride + c * T.BYTES_PER_ELEMENT, true);
  return out;
}

// ---------- textures ----------
const png = (src, bufferView) => { const v = src.j.bufferViews[bufferView]; return src.bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength); };
function sips(dir, name, input, size, quality) {
  const file = path.join(dir, `${name}.${input[0] === 0x42 ? 'bmp' : 'png'}`); // sips exige un suffixe connu
  const out = path.join(dir, `${name}.jpg`);
  fs.writeFileSync(file, input);
  execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '-Z', String(size), file, '--out', out], { stdio: 'ignore' });
  return fs.readFileSync(out);
}
// niveaux de gris en BMP 24 bits (sips le convertit en JPEG) : R = G = B, donc la rugosité est dans G comme glTF l'attend et le métal (B) est multiplié par metallicFactor = 0
function grayBmp(w, h, gray) {
  const row = (w * 3 + 3) & ~3, out = Buffer.alloc(54 + row * h);
  out.write('BM'); out.writeUInt32LE(out.length, 2); out.writeUInt32LE(54, 10); out.writeUInt32LE(40, 14);
  out.writeInt32LE(w, 18); out.writeInt32LE(h, 22); out.writeUInt16LE(1, 26); out.writeUInt16LE(24, 28);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.fill(gray[(h - 1 - y) * w + x], 54 + y * row + x * 3, 57 + y * row + x * 3);
  return out;
}

// ---------- assemblage du nouveau GLB ----------
function build(src, textures, scale, dy) {
  const { j } = src;
  const chunks = [];
  let size = 0;
  const bufferViews = [], accessors = [];
  const view = (buf, extra = {}) => {
    size = align4(size);
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: buf.length, ...extra });
    chunks.push([size, buf]);
    size += buf.length;
    return bufferViews.length - 1;
  };
  const acc = (typed, type, componentType, extra = {}) => {
    accessors.push({ bufferView: view(Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength), extra.target ? { target: extra.target } : {}), componentType, count: typed.length / NCOMP[type], type, ...extra.acc });
    return accessors.length - 1;
  };

  // géométrie : on ne garde que ce que le jeu affiche
  const prim = j.meshes[0].primitives[0];
  const p = accessor(src, prim.attributes.POSITION);
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (let i = 0; i < p.length; i++) { lo[i % 3] = Math.min(lo[i % 3], p[i]); hi[i % 3] = Math.max(hi[i % 3], p[i]); }
  const attributes = {
    POSITION: acc(p, 'VEC3', 5126, { target: 34962, acc: { min: lo, max: hi } }),
    NORMAL: acc(accessor(src, prim.attributes.NORMAL), 'VEC3', 5126, { target: 34962 }),
    TEXCOORD_0: acc(accessor(src, prim.attributes.TEXCOORD_0), 'VEC2', 5126, { target: 34962 }),
    JOINTS_0: acc(accessor(src, prim.attributes.JOINTS_0), 'VEC4', 5123, { target: 34962 }),
    WEIGHTS_0: acc(accessor(src, prim.attributes.WEIGHTS_0), 'VEC4', 5126, { target: 34962 }),
  };
  const idx = accessor(src, prim.indices);
  if (idx.some((v) => v > 65535)) throw new Error('indices > 16 bits');
  const indices = acc(Uint16Array.from(idx), 'SCALAR', 5123, { target: 34963 });
  const ibm = acc(accessor(src, j.skins[0].inverseBindMatrices), 'MAT4', 5126);

  // images : couleur, rugosité, normal
  const images = textures.map((t) => ({ bufferView: view(t), mimeType: 'image/jpeg' }));

  // nœuds : mêmes indices, noms sans suffixe, échelle et sol dans le nœud « RootNode.0_0 »
  const names = new Set();
  const nodes = j.nodes.map((n, i) => {
    const o = { ...n, name: n.name.replace(/\.\d+_\d+$/, '') };
    if (names.has(o.name)) throw new Error(`nom en double : ${o.name}`);
    names.add(o.name);
    if (i === 0 || i === 2) delete o.matrix; // deux rotations opposées de 90° : elles s'annulent, il ne reste que le facteur 0,2858 de la racine
    if (i === 3) { delete o.matrix; o.scale = [scale, scale, scale]; o.translation = [0, dy, 0]; }
    return o;
  });
  const nodeId = new Map(nodes.map((n, i) => [n.name, i]));

  // animations
  const animations = [];
  for (const name of KEEP) {
    const clip = j.animations.find((a) => a.name === name);
    if (!clip) throw new Error(`animation absente : ${name}`);
    const inputs = new Map();
    const channels = [], samplers = [];
    for (const ch of clip.channels) {
      const s = clip.samplers[ch.sampler];
      if (s.interpolation && s.interpolation !== 'LINEAR') throw new Error('interpolation non linéaire');
      let t = accessor(src, s.input), v = accessor(src, s.output);
      const w = ch.target.path === 'rotation' ? 4 : 3;
      let constant = true;
      for (let k = w; k < v.length && constant; k++) constant = Math.abs(v[k] - v[k % w]) < 1e-5;
      if (constant) { t = Float32Array.of(t[0], t[t.length - 1]); v = Float32Array.from([...v.slice(0, w), ...v.slice(0, w)]); }
      const key = t.join();
      if (!inputs.has(key)) inputs.set(key, acc(t, 'SCALAR', 5126, { acc: { min: [t[0]], max: [t[t.length - 1]] } }));
      const output = ch.target.path === 'rotation'
        ? acc(Int16Array.from(v, (x) => Math.round(x * 32767)), 'VEC4', 5122, { acc: { normalized: true } })
        : acc(v, 'VEC3', 5126);
      samplers.push({ input: inputs.get(key), output, interpolation: 'LINEAR' });
      channels.push({ sampler: samplers.length - 1, target: { node: ch.target.node, path: ch.target.path } });
    }
    animations.push({ name, channels, samplers });
  }

  const sampler = j.samplers[0];
  const json = {
    asset: { version: '2.0', generator: 'tools/preparer_trex.js', copyright: 'LasquetiSpice, CC BY 4.0' },
    scene: 0, scenes: [{ name: 'trex', nodes: [0] }],
    nodes,
    meshes: [{ name: 'trex', primitives: [{ attributes, indices, material: 0, mode: 4 }] }],
    skins: [{ joints: j.skins[0].joints, skeleton: j.skins[0].skeleton, inverseBindMatrices: ibm }],
    materials: [{ name: 'trex', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1, metallicRoughnessTexture: { index: 1 } }, normalTexture: { index: 2 } }],
    textures: [0, 1, 2].map((source) => ({ sampler: 0, source })),
    images, samplers: [sampler],
    animations, accessors, bufferViews, buffers: [{ byteLength: align4(size) }],
  };
  const body = Buffer.alloc(align4(size));
  for (const [at, buf] of chunks) buf.copy(body, at);
  const js = Buffer.from(JSON.stringify(json));
  const jsonChunk = Buffer.concat([js, Buffer.alloc(align4(js.length) - js.length, 0x20)]);
  const head = Buffer.alloc(12 + 8);
  head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + body.length, 8);
  head.writeUInt32LE(jsonChunk.length, 12); head.write('JSON', 16);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(body.length, 0); binHead.write('BIN\0', 4, 'latin1');
  return Buffer.concat([head, jsonChunk, binHead, body]);
}

// ---------- mesure sur le résultat, par le GLTFLoader de vendor/three ----------
async function measure(buf) {
  globalThis.document = { createElementNS: () => ({ addEventListener(t, f) { if (t === 'load') setTimeout(f); }, removeEventListener() {}, set src(_) {} }) };
  globalThis.self = globalThis;
  globalThis.Image = class { height = 1; set src(_) { setTimeout(() => this.onload && this.onload()); } };
  const root = path.join(__dirname, '..', 'vendor', 'three');
  const three = pathToFileURL(path.join(root, 'build/three.module.js')).href;
  register(`data:text/javascript,export async function resolve(s,c,n){return s==='three'?{url:${JSON.stringify(three)},shortCircuit:true}:n(s,c)}`);
  const THREE = await import(three);
  const { GLTFLoader } = await import(pathToFileURL(path.join(root, 'examples/jsm/loaders/GLTFLoader.js')));
  const gltf = await new Promise((ok, ko) => new GLTFLoader().parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '', ok, ko));
  let mesh;
  gltf.scene.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const bone = (n) => gltf.scene.getObjectByName(n);
  const v = new THREE.Vector3();
  const at = (t, name) => { mixer.setTime(t); gltf.scene.updateMatrixWorld(true); mesh.skeleton.update(); return bone(name).getWorldPosition(new THREE.Vector3()); };
  const stats = {};
  for (const name of KEEP) {
    const clip = gltf.animations.find((a) => a.name === name);
    mixer.stopAllAction();
    mixer.clipAction(clip).play();
    let minY = Infinity, minZ = Infinity, maxZ = -Infinity;
    const n = 30;
    for (let k = 0; k < n; k++) {
      mixer.setTime((clip.duration * k) / n);
      gltf.scene.updateMatrixWorld(true);
      mesh.skeleton.update();
      for (let i = 0; i < mesh.geometry.attributes.position.count; i += 5) {
        mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
        minY = Math.min(minY, v.y); minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
      }
    }
    stats[name] = { minY, length: maxZ - minZ, duration: clip.duration };
    if (name === 'run') {
      // boucle fermée : le pied et le bassin reviennent en place après un tour (pas de course vers l'avant à neutraliser)
      for (const bn of ['bn_LeftFoot', 'bn_Spine']) {
        const drift = at(0, bn).distanceTo(at(clip.duration, bn));
        stats.run[bn] = drift;
        if (drift > 0.05) throw new Error(`run : ${bn} dérive de ${drift.toFixed(2)} m sur la boucle (déplacement de racine à neutraliser)`);
      }
    }
  }
  return stats;
}

async function main([srcFile, outFile]) {
  if (!srcFile || !outFile) { console.error('Usage : node tools/preparer_trex.js source.glb sortie.glb'); process.exit(2); }
  const src = readGlb(srcFile);
  const { j } = src;
  const spec = j.materials[0].extensions.KHR_materials_pbrSpecularGlossiness;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trex-'));
  try {
    const image = (texIndex) => png(src, j.images[j.textures[texIndex].source].bufferView);
    const color = sips(dir, 'color', image(spec.diffuseTexture.index), 1024, 85);
    const normal = sips(dir, 'normal', image(j.materials[0].normalTexture.index), 1024, 70);
    const sg = parsePng(image(spec.specularGlossinessTexture.index));
    if (sg.ctype !== 6) throw new Error('la texture spéculaire n\'a pas d\'alpha (brillance)');
    const rgba = toRgba(decodePixels(sg), sg.ctype);
    const rough = new Uint8Array(sg.w * sg.h);
    let sum = 0;
    for (let i = 0; i < rough.length; i++) { rough[i] = Math.max(80, 255 - rgba[i * 4 + 3]); sum += rough[i]; } // jamais plus brillant que 0,31 : un cuir, pas un miroir
    console.log(`rugosité moyenne ${(sum / rough.length / 255).toFixed(2)} (brillance de la source retournée, plancher 0,31)`);
    const roughness = sips(dir, 'rough', grayBmp(sg.w, sg.h, rough), 512, 80);
    const textures = [color, roughness, normal];
    const scale = LENGTH_BIND / (j.accessors[j.meshes[0].primitives[0].attributes.POSITION].max[2] - j.accessors[j.meshes[0].primitives[0].attributes.POSITION].min[2]);
    const first = await measure(build(src, textures, scale, 0));
    const final = build(src, textures, scale, -first.run.minY);
    fs.writeFileSync(outFile, final);
    const check = await measure(final);
    console.log(`textures : couleur ${color.length >> 10} Ko, rugosité ${roughness.length >> 10} Ko, normal ${normal.length >> 10} Ko`);
    console.log(`${path.basename(outFile)} : ${(final.length / 1e6).toFixed(2)} Mo, échelle ${scale.toExponential(3)}`);
    for (const [k, s] of Object.entries(check)) console.log(`  ${k} : ${s.duration.toFixed(2)} s, sol à ${s.minY.toFixed(3)} m, longueur ${s.length.toFixed(2)} m`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main(process.argv.slice(2)).catch((e) => { console.error('ÉCHEC', e.message); process.exit(1); });
