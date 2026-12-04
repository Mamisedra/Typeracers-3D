#!/usr/bin/env node
// Compare deux versions d'un .glb par le GLTFLoader de vendor/three : sommets, triangles, erreur max par attribut.
// Usage : node tools/verifier_modeles.js ancien.glb nouveau.glb   (textures ignorées : pas de DOM)
//         node tools/verifier_modeles.js modele.glb               (un seul fichier : il se charge, ses animations sont listées, il tient sous 2 Mo)
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { register } = require('node:module');

// Faux DOM minimal : le loader n'a besoin que de créer des <img> qu'il croit chargées.
globalThis.document = { createElementNS: () => ({ addEventListener(t, f) { if (t === 'load') setTimeout(f); }, removeEventListener() {}, set src(_) {} }) };
globalThis.self = globalThis;
// détection de support WebP du loader
globalThis.Image = class { height = 1; set src(_) { setTimeout(() => this.onload && this.onload()); } };
globalThis.createImageBitmap = undefined;

async function load(file, GLTFLoader) {
  const b = fs.readFileSync(file);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return new Promise((ok, ko) => new GLTFLoader().parse(ab, '', ok, ko));
}

async function main([oldFile, newFile]) {
  const root = path.join(__dirname, '..', 'vendor', 'three');
  // l'import map du navigateur n'existe pas dans Node : 'three' pointe vers la copie vendue
  const three = pathToFileURL(path.join(root, 'build/three.module.js')).href;
  register(`data:text/javascript,export async function resolve(s,c,n){return s==='three'?{url:${JSON.stringify(three)},shortCircuit:true}:n(s,c)}`);
  const { GLTFLoader } = await import(pathToFileURL(path.join(root, 'examples/jsm/loaders/GLTFLoader.js')));
  if (!newFile) {
    const g = await load(oldFile, GLTFLoader);
    const size = fs.statSync(oldFile).size;
    let tris = 0, skinned = 0;
    g.scene.traverse((o) => { if (o.geometry) tris += (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3; if (o.isSkinnedMesh) skinned++; });
    if (size > 2e6) throw new Error(`${(size / 1e6).toFixed(2)} Mo : au-dessus du budget de 2 Mo`);
    console.log(`${path.basename(oldFile)}: OK ${(size / 1e6).toFixed(2)} Mo, ${tris} triangles, ${skinned} maillage(s) skinné(s), animations ${g.animations.map((a) => `${a.name} ${a.duration.toFixed(2)} s`).join(', ') || 'aucune'}`);
    return;
  }
  const [a, b] = await Promise.all([load(oldFile, GLTFLoader), load(newFile, GLTFLoader)]);
  const meshes = (g) => { const l = []; g.scene.traverse((o) => o.geometry && l.push(o.geometry)); return l; };
  const ga = meshes(a), gb = meshes(b);
  if (ga.length !== gb.length) throw new Error('nombre de maillages différent');
  const err = {};
  let verts = 0, tris = 0;
  ga.forEach((x, i) => {
    const y = gb[i];
    const tx = x.index ? x.index.count / 3 : x.attributes.position.count / 3;
    const ty = y.index ? y.index.count / 3 : y.attributes.position.count / 3;
    if (x.attributes.position.count !== y.attributes.position.count || tx !== ty) throw new Error(`maillage ${i} : sommets/triangles différents`);
    verts += x.attributes.position.count; tris += tx;
    for (const name of Object.keys(x.attributes)) {
      const p = x.attributes[name], q = y.attributes[name];
      if (!q) throw new Error(`attribut ${name} absent`);
      let e = 0;
      for (let v = 0; v < p.count; v++) for (let k = 0; k < p.itemSize; k++) e = Math.max(e, Math.abs(p.getComponent(v, k) - q.getComponent(v, k)));
      err[name] = Math.max(err[name] || 0, e);
    }
    if (x.index && (x.index.array.length !== y.index.array.length || x.index.array.some((v, j) => v !== y.index.array[j]))) throw new Error('indices différents');
  });
  // animations : mêmes pistes, mêmes valeurs
  if (a.animations.length !== b.animations.length) throw new Error('animations différentes');
  a.animations.forEach((an, i) => an.tracks.forEach((t, j) => { if (t.values.some((v, k) => v !== b.animations[i].tracks[j].values[k])) throw new Error('piste modifiée'); }));
  console.log(`${path.basename(newFile)}: OK ${verts} sommets, ${tris} triangles, erreur max`, Object.entries(err).map(([k, v]) => `${k}=${v.toExponential(1)}`).join(' '));
}
main(process.argv.slice(2)).catch((e) => { console.error('ÉCHEC', e.message); process.exit(1); });
