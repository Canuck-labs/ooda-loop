// Checks: the Grob (CT-102B Astra II) flown round its lap, its overhead from the initial, in calm
//   air and in 15 kt from either side of the runway, lands on 29L, rolls out of its final turn on the 3° path wherever
//   that roll-out falls, and never banks past its stall line at its speed (plan Step 5e item 3; TR-169, TR-171, TR-174).
// Requirement: TR-R36 (the Grob's pattern lands on 29L), with the rule book's physical limit (the stall line always holds).
// Expected values: the runway is the owner's measured 29L (src/airfields/cymj-runways.js: threshold, departure end, 150 ft
//   wide, at the field's 1,892 ft); the 3° path ends at the base of the numbers at the runway's height (SMM 4.7 para 12;
//   the owner, TR-93); ±100 ft is the shared margin for height, used across the centreline too; the stall line is standard
//   aerodynamics, a level turn's G = 1 ÷ cos(bank) and the most the wing gives = (KIAS ÷ 1 G stall speed)², with the
//   Grob's stall speed from its performance set (src/core/ct102b-performance.js, 68 KIAS, an estimate, TR-161). The
//   window (the Harvard's 3/4 NM since ticket 21, TR-180) and every bank the pattern flies are not checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildAstraRoute } from '../../../src/modules/traffic/astra-circuit.js';
import { placeAstraPoints } from '../../../src/modules/traffic/astra-design.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, NUMBER_BASE_PAST_THRESHOLD_FT, RUNWAY_WIDTH_FT, THRESHOLD_DATA_ELEV_FT } from '../../../src/modules/traffic/airfield.js';
import { CT102B_LIMITS } from '../../../src/core/ct102b-performance.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const mooseJaw = JSON.parse(readFileSync(resolve(process.cwd(), 'src/modules/traffic/data/moose-jaw.json'), 'utf8'));
const RUNWAY_FT = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
const GLIDE_DEG = 3; // SMM 4.7 para 12; to the base of the numbers (TR-93)
const HEIGHT_MARGIN_FT = 100; // the shared margin
const ON_THE_GROUND_FT = 1; // down at the runway's height: the touchdown point is on it, to the rounding of a recorded height
const ROUNDING_DEG = 0.5; // recorded banks are to 0.1° and speeds to 0.1 kt; the stall line is a physical limit, so no wider margin
// Calm, and 15 kt across from the pattern's side (209°, south-west) and from the far side (029°, north-east).
const WINDS = [['calm', 360, 0], ['15 kt from 209°', 209, 15], ['15 kt from 029°', 29, 15]];

/** Along 29L from the threshold and across its centreline, ft. */
const frame = (p) => legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p);
/** The 3° path's height at a point on the approach: the runway's height plus tan 3° times the distance to the base of the numbers. */
const glideAltFt = (p) => THRESHOLD_DATA_ELEV_FT + Math.tan(GLIDE_DEG * Math.PI / 180) * (NUMBER_BASE_PAST_THRESHOLD_FT - frame(p).alongFt);
/** The steepest level-turn bank the wing can hold at `kias`, degrees (none at or below the 1 G stall). */
const stallBankDeg = (kias) => {
  const g = (kias / CT102B_LIMITS.stallKias) ** 2;
  return g > 1 ? Math.acos(1 / g) * 180 / Math.PI : 0;
};

test('a Grob flown round its lap lands on 29L, rolls out of its final turn on the 3° path and never banks past its stall line', () => {
  const routes = structuredClone([...mooseJaw.routes, ...mooseJaw.routesForOtherTypes]);
  placeAstraPoints(routes);
  const route = routes.find((r) => r.id === 'PAT_ASTRA');
  assert.ok(route, 'the Grob route is in the Moose Jaw data');

  for (const [wind, fromDeg, kt] of WINDS) {
    const built = buildAstraRoute(route, fromDeg, kt);
    assert.equal(built.problem, undefined, `${wind}: the Grob's pattern is offered`);
    // One way back since TR-176 (the Harvard's 90-45, on the lap): the Grob's own 45 to initial is gone.
    for (const [name, path] of [['lap', built.track], ['overhead from the initial', built.fromInitial]]) {
      const where = `${wind}, ${name}`;

      // Lands on 29L: it ends between the threshold and the departure end, on the runway's width, down at its height.
      const end = path.at(-1);
      const { alongFt, crossFt } = frame(end);
      assert.ok(alongFt >= 0 && alongFt <= RUNWAY_FT, `${where}: lands on 29L between its ends (${Math.round(alongFt)} ft past the threshold)`);
      assert.ok(Math.abs(crossFt) <= RUNWAY_WIDTH_FT['29L'] / 2, `${where}: lands on the runway's width (${Math.round(crossFt)} ft off the centreline)`);
      assert.ok(end.alt <= THRESHOLD_DATA_ELEV_FT + ON_THE_GROUND_FT, `${where}: down at the runway's height (${end.alt} ft)`);

      // Rolls out of its final turn on the 3° path, wherever that is: the first point flown on final after the turn.
      const turnEnds = path.findIndex((q, i) => i > 0 && q.phase === 'final' && path[i - 1].phase === 'final_turn');
      assert.ok(turnEnds > 0, `${where}: turns final and rolls out`);
      const rollout = path[turnEnds];
      const off = frame(rollout);
      assert.ok(off.alongFt < 0, `${where}: rolls out before the threshold (${Math.round(-off.alongFt)} ft out)`);
      assert.ok(Math.abs(off.crossFt) <= HEIGHT_MARGIN_FT, `${where}: rolls out on the extended centreline (${Math.round(off.crossFt)} ft off it)`);
      const want = glideAltFt(rollout);
      assert.ok(Math.abs(rollout.alt - want) <= HEIGHT_MARGIN_FT, `${where}: rolls out at ${Math.round(rollout.alt)} ft, the 3° path there is ${Math.round(want)} ft`);

      // Never past its stall line at its speed, anywhere round the pattern.
      for (const q of path) {
        const bank = Math.abs(q.bankDeg ?? 0), most = stallBankDeg(q.kt);
        assert.ok(bank <= most + ROUNDING_DEG, `${where}: ${bank}° of bank at ${q.kt} KIAS is past the stall line (${most.toFixed(1)}°)`);
      }
    }
  }
});
