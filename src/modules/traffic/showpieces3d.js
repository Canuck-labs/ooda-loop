// The showpiece buildings built in Blender (TR-142; 
// the owner's ruling): Hangars 1 to 3 with their annexes, Hangars 5 and 6,
// the Mess, the Glass Palace and the tower, from tools/blender/build-showpieces.py as one .glb. They load after the view opens; each
// replaces its code-built building (scenery3d.js, flightline-buildings3d.js), whose decals stay (the Snowbirds crest and stripes, the
// "7", the Big 2 patch, the Glass Palace's glass and roof units, labels: marked userData.keep). If the file fails to load, the
// code-built buildings stay, as before.
import { roofMaterial } from './roof-textures3d.js';

const FILE = 'media/traffic-models/showpieces.glb';

/** The four materials the .glb's buildings use; colours come from each face's vertex colour. */
function materials(THREE) {
  const vc = (m) => {
    m.vertexColors = true; // roofMaterial's colour is lifted for its texture's mean; the face colour multiplies it
    return m;
  };
  return {
    plain: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.05 }),
    glass: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.12, metalness: 0.6 }),
    'roof-metal': vc(roofMaterial(THREE, 'metal', '#ffffff', { roughness: 0.5, metalness: 0.3 })),
    'roof-membrane': vc(roofMaterial(THREE, 'membrane', '#ffffff', { roughness: 0.85, metalness: 0.02 })),
  };
}

/**
 * Starts loading the showpieces into `root` (the airfield scenery group) at z = floor; onLoaded() runs once they are in, for a
 * redraw. Does nothing without a browser (tests, the export scripts).
 */
export function loadShowpieces(THREE, root, floor, onLoaded = () => {}) {
  if (typeof document === 'undefined') return;
  const base = (typeof import.meta !== 'undefined' && /** @type {any} */ (import.meta).env?.BASE_URL) || '/';
  // three's model loader and geometry merger (three/examples & three/addons), loaded on demand (house rule: no static three import).
  Promise.all([
    import('three/examples/jsm/loaders/GLTFLoader.js'),
    import('three/addons/utils/BufferGeometryUtils.js').catch(() => null),
  ]).then(([{ GLTFLoader }, utils]) => new GLTFLoader().load(`${base}${FILE}`, (gltf) => {
    const loaded = gltf.scene;
    loaded.updateMatrixWorld(true);
    const freeLoaded = () => loaded.traverse((o) => {
      o.geometry?.dispose();
      for (const m of [].concat(o.material ?? [])) m.dispose();
    });
    if (root.userData.disposed) {
      freeLoaded();
      return;
    }
    const mats = materials(THREE);
    const group = new THREE.Group();
    group.name = 'showpieces';
    group.position.z = floor;
    const mergeGeometries = utils?.mergeGeometries ?? null;
    const buckets = new Map(); // `${matKey}|${attrKey}` -> { matKey, geos: BufferGeometry[] }
    const usedMatKeys = new Set();
    for (const node of loaded.children) {
      node.traverse((o) => {
        if (!o.isMesh || !o.geometry) return;
        const matKey = mats[o.material?.name] ? o.material.name : 'plain';
        usedMatKeys.add(matKey);
        // Baked into world feet, z up (the .glb is y up).
        let geo = o.geometry.clone();
        if (mergeGeometries && geo.index) {
          const nonIdx = geo.toNonIndexed();
          geo.dispose();
          geo = nonIdx;
        }
        geo.applyMatrix4(o.matrixWorld).rotateX(Math.PI / 2);
        if (mergeGeometries) {
          const attrKey = Object.keys(geo.attributes).sort().join(',');
          const bKey = `${matKey}|${attrKey}`;
          let b = buckets.get(bKey);
          if (!b) {
            b = { matKey, geos: [] };
            buckets.set(bKey, b);
          }
          b.geos.push(geo);
        } else {
          const mesh = new THREE.Mesh(geo, mats[matKey]);
          mesh.name = `${node.name}-${matKey}`;
          mesh.updateMatrix();
          mesh.matrixAutoUpdate = false;
          group.add(mesh);
        }
      });
      // Hide the code-built building it replaces, keeping its decals (must stay separate from cross-batching to prevent Z-fighting).
      const old = root.getObjectByName(node.name);
      old?.traverse((o) => {
        if ((o.isMesh || o.isSprite) && !o.userData.keep) o.visible = false;
      });
    }
    if (mergeGeometries) {
      for (const { matKey, geos } of buckets.values()) {
        const merged = geos.length > 1 ? mergeGeometries(geos, false) : geos[0];
        if (merged) {
          if (geos.length > 1) for (const g of geos) g.dispose();
          const mesh = new THREE.Mesh(merged, mats[matKey]);
          mesh.name = `showpieces-${matKey}`;
          mesh.updateMatrix();
          mesh.matrixAutoUpdate = false;
          group.add(mesh);
        } else {
          for (const g of geos) {
            const mesh = new THREE.Mesh(g, mats[matKey]);
            mesh.name = `showpieces-${matKey}`;
            mesh.updateMatrix();
            mesh.matrixAutoUpdate = false;
            group.add(mesh);
          }
        }
      }
    }
    for (const [k, m] of Object.entries(mats)) {
      if (!usedMatKeys.has(k)) {
        m.map?.dispose?.();
        m.dispose();
      }
    }
    group.updateMatrix();
    group.matrixAutoUpdate = false;
    const facades = root.getObjectByName('showpiece-facades');
    if (facades) facades.visible = false;
    freeLoaded();
    root.add(group);
    group.updateMatrixWorld(true);
    onLoaded();
  }, undefined, () => {
    // The code-built buildings stay (data failure: nothing to show but what was there).
  })).catch(() => {
    // The loader itself failed to load: the code-built buildings stay, as above.
  });
}
