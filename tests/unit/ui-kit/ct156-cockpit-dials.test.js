// Checks: from the seat of a moving Harvard, the instrument panel redraws when the bank changes; looking straight up, it doesn't.
// Serves: the front-seat dials froze in Formation and Traffic (the panel was placed where the last frame drew it, so taken as out of view).
// Expected values: none from the code; the ship moves about one slow frame's worth at 220 kt between updates.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

// A stand-in for the browser's document: the panel draws on canvases, which the test doesn't look at.
const noop = () => {};
const ctx = new Proxy({}, { get: (_, k) => (/^create.*Gradient$/.test(String(k)) ? () => ({ addColorStop: noop }) : k === 'measureText' ? () => ({ width: 0 }) : /ImageData$/.test(String(k)) ? (_x, _y, w = 1, h = 1) => ({ data: new Uint8ClampedArray(w * h * 4) }) : noop), set: () => true });
const doc = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
globalThis.document ??= /** @type {any} */ (doc);
globalThis.Path2D ??= /** @type {any} */ (class {});
const { createCt156Cockpit, EYES_FT, CT156_FT_PER_UNIT } = await import('../../../src/ui-kit/ct156-cockpit.js');

test('the front-seat dials follow the bank while the aircraft moves', () => {
  const scene = new THREE.Scene();
  const ship = new THREE.Group();
  ship.scale.setScalar(CT156_FT_PER_UNIT); // true size, in feet
  scene.add(ship);
  const cockpit = createCt156Cockpit(THREE, { doc: /** @type {any} */ (doc) });
  ship.add(cockpit.group);
  const camera = new THREE.PerspectiveCamera(65, 1.5, 0.1, 10000);
  let frame = 0;
  const fly = (bankDeg, look = 'ahead') => {
    frame += 1;
    ship.position.x = frame * 40; // about 0.1 s at 220 kt
    // The eye as Formation places it: it brings the ship's own place up to date, not the cockpit's inside it.
    const eye = ship.localToWorld(new THREE.Vector3().copy(EYES_FT.front).divideScalar(CT156_FT_PER_UNIT));
    camera.position.copy(eye);
    camera.up.set(look === 'up' ? -1 : 0, 0, look === 'up' ? 0 : 1);
    camera.lookAt(eye.x + (look === 'up' ? 0 : 1), eye.y, eye.z + (look === 'up' ? 1 : 0));
    const redrew = cockpit.update({ bankDeg, pitchDeg: 0, altFt: 8000, kias: 220, headingDeg: 0, g: 1 }, frame * 1000, camera);
    scene.updateMatrixWorld(); // as the renderer does when it draws the frame
    return redrew;
  };
  fly(0);
  for (const bank of [10, 20, 30]) assert.equal(fly(bank), true, `the dials redraw at ${bank}° of bank`);
  assert.equal(fly(40, 'up'), false, 'looking straight up, the panel is out of view and is not redrawn');
  assert.equal(fly(40), true, 'looking ahead again, the dials catch up');
  cockpit.dispose();
});
