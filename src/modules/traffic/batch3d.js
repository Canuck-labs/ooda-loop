// Fewer draw calls for still scenery (TR-127; the owner's ruling, card "Back to fixed layers", which
// went on to batching the buildings). A building made of dozens of boxes costs one draw call per box; merged by colour it costs one
// per colour. Only plain-coloured pieces are merged: a piece with a picture on it (a badge, the glass, the crest), more than one
// material, vertex colours or instancing is left as it is. Nothing moves: each merged piece keeps its place relative to the group.

// three's geometry merger (three/addons, part of the three package), loaded with the 3D view only (house rule: three is never
// imported statically). Until it is in, nothing is merged: the scenery draws the same, with more draw calls.
let mergeGeometries = null;
let mergerPromise = null;
/** Loads the merger; the 3D view awaits it before it builds the scenery. Resolves false when it can't load. */
export function loadBatching() {
  mergerPromise ??= import('three/addons/utils/BufferGeometryUtils.js')
    .then((m) => { mergeGeometries = m.mergeGeometries; return true; })
    .catch((err) => {
      mergerPromise = null;
      console.warn('Scenery batching could not be loaded; drawing the pieces one by one:', err);
      return false;
    });
  return mergerPromise;
}

const keyOf = (m, mapId) => [
  m.type,
  m.color?.getHexString?.(),
  m.emissive?.getHexString?.(),
  m.emissiveIntensity ?? 0,
  m.roughness,
  m.metalness,
  m.transparent,
  m.opacity,
  m.side,
  m.depthWrite,
  m.depthTest,
  m.alphaTest ?? 0,
  m.blending,
  m.forceSinglePass ?? false,
  m.polygonOffset,
  m.polygonOffsetFactor ?? 0,
  m.polygonOffsetUnits ?? 0,
  m.fog,
  mapId,
].join('|');

/**
 * Merges `group`'s static meshes (at any depth) into one mesh per material look (including matching `m.map` textures,
 * preserving UVs; Z9), children of `group`. Skips meshes marked `userData.keep`, hidden meshes, instanced meshes,
 * multi-material meshes, vertex-coloured meshes, or meshes inside any group named in `skipGroupNames`.
 * Returns how many meshes it replaced.
 */
export function batchByMaterial(THREE, group, { skipGroupNames = null } = {}) {
  if (!mergeGeometries) return 0;
  group.updateMatrixWorld(true);
  const toGroup = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const mapIds = new Map();
  const buckets = new Map(); // key -> { material, geometries, meshes }
  const walk = (o) => {
    if (skipGroupNames && o !== group && skipGroupNames.has(o.name)) return;
    if (o.visible === false) return;
    if (o.isMesh && o.children.length === 0) {
      if (o.isInstancedMesh || Array.isArray(o.material) || o.userData.keep) return; // keep: a decal the showpieces leave showing (TR-142)
      const m = o.material;
      if (!m || m.vertexColors || !o.geometry?.attributes?.position) return;
      if (m.map && !o.geometry.attributes.uv) return;
      // Only merge materials with standard texture/colour channels (skip alphaMap/normalMap/roughnessMap/envMap/onBeforeCompile).
      if (m.alphaMap || m.normalMap || m.roughnessMap || m.metalnessMap || m.envMap || Object.hasOwn(m, 'onBeforeCompile')) return;
      let mapId = 0;
      if (m.map) {
        mapId = mapIds.get(m.map);
        if (!mapId) {
          mapId = mapIds.size + 1;
          mapIds.set(m.map, mapId);
        }
      }
      const key = `${keyOf(m, mapId)}|ro:${o.renderOrder}`;
      if (!buckets.has(key)) buckets.set(key, { material: m, geometries: [], meshes: [] });
      const b = buckets.get(key);
      let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
      if (!g.attributes.normal) g.computeVertexNormals();
      for (const name of Object.keys(g.attributes)) {
        if (name === 'position' || name === 'normal') continue;
        if (m.map && name === 'uv') continue;
        g.deleteAttribute(name);
      }
      g.clearGroups();
      rel.multiplyMatrices(toGroup, o.matrixWorld);
      g.applyMatrix4(rel);
      if (rel.determinant() < 0) {
        for (const attr of Object.values(g.attributes)) {
          const s = attr.itemSize;
          const arr = attr.array;
          for (let i = 0; i + 2 < attr.count; i += 3) {
            const i1 = (i + 1) * s;
            const i2 = (i + 2) * s;
            for (let j = 0; j < s; j++) {
              const tmp = arr[i1 + j];
              arr[i1 + j] = arr[i2 + j];
              arr[i2 + j] = tmp;
            }
          }
        }
      }
      b.geometries.push(g);
      b.meshes.push(o);
      return;
    }
    for (const child of o.children) walk(child);
  };
  walk(group);
  let replaced = 0;
  let k = 0;
  for (const b of buckets.values()) {
    if (b.meshes.length < 2) {
      for (const g of b.geometries) g.dispose();
      continue;
    }
    const merged = mergeGeometries(b.geometries, false);
    for (const g of b.geometries) g.dispose();
    if (!merged) continue;
    for (const o of b.meshes) {
      o.removeFromParent();
      o.geometry.dispose();
    }
    const mesh = new THREE.Mesh(merged, b.material);
    mesh.name = `${group.name}-batch-${(k += 1)}`;
    mesh.renderOrder = b.meshes[0].renderOrder;
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    replaced += b.meshes.length;
  }
  return replaced;
}
