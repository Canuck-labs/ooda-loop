// Checks: on-ground CT-156 defaults to its 2.5 deg three-point stance when no pitch is supplied, and no OSM road sits on Runway 29L's centreline.
// Serves: TR-246 (Traffic 3D flush wheel contact, phantom 29L road removal, and on-ground CT-156 datum pitch).
// Expected values: CT-156 2.5 deg three-point fuselage datum (the owner's ruling / TR-91 / ct156-model.js CT156_DATUM_DEG) and CYMJ Runway 29L Esri-measured thresholds (TR-67 / cymj-runways.js).

import test from 'node:test';
import assert from 'node:assert/strict';

import { attitudeOf } from '../../../src/modules/traffic/view3d.js';
import { OSM_ROADS } from '../../../src/modules/traffic/osm-features.js';
import { THRESHOLD_29L, DEPARTURE_END_29L } from '../../../src/modules/traffic/airfield.js';
import { DEFAULT_FLOOR_FT } from '../../../src/modules/traffic/scenery3d.js';
import { CT156_DATUM_DEG } from '../../../src/ui-kit/ct156-model.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const rad = (d) => (d * Math.PI) / 180;

test('On-ground CT-156 rests at its 2.5 deg three-point stance and Runway 29L centreline has no phantom gravel road', () => {
  const readOff = { bankRad: 0, pitchRad: 0.04 };

  // On-ground CT-156 without explicit pitchDeg defaults to CT156_DATUM_DEG (2.5 deg)
  for (const ac of [
    { type: 'CT-156', onGround: true, pitchDeg: null },
    { type: 'CT-156', phase: 'taxi' },
    { type: 'CT-156', phase: 'parked' },
    { type: 'CT-156', alt: DEFAULT_FLOOR_FT + 0.5, kt: 30, pitchDeg: null },
  ]) {
    const att = attitudeOf(ac, readOff, DEFAULT_FLOOR_FT);
    assert.ok(Math.abs(att.pitchRad - rad(CT156_DATUM_DEG)) < 1e-6, `Expected 2.5 deg datum pitch for ${JSON.stringify(ac)}`);
  }

  // Airborne CT-156 without pitchDeg keeps readOff.pitchRad; explicit pitchDeg always wins
  const airborne = attitudeOf({ type: 'CT-156', alt: 3500, kt: 180, pitchDeg: null }, readOff, DEFAULT_FLOOR_FT);
  assert.ok(Math.abs(airborne.pitchRad - readOff.pitchRad) < 1e-6, 'Airborne CT-156 should keep fallback pitch');
  const flaring = attitudeOf({ type: 'CT-156', onGround: true, pitchDeg: 6.0 }, readOff, DEFAULT_FLOOR_FT);
  assert.ok(Math.abs(flaring.pitchRad - rad(6.0)) < 1e-6, 'Explicit pitchDeg must be respected on ground');

  // Zero OSM roads lie on Runway 29L's centreline pavement
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  for (const road of OSM_ROADS) {
    for (let i = 0; i < road.p.length; i += 2) {
      const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, { x: road.p[i], y: road.p[i + 1] });
      assert.ok(
        !(Math.abs(off.crossFt) < 80 && off.alongFt > 0 && off.alongFt < rwyLen),
        `Phantom OSM road found on Runway 29L: ${JSON.stringify(road)}`,
      );
    }
  }
});
