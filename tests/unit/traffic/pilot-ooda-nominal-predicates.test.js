// Checks: nominal-altitude rule predicates keep planned stacks intact when an aircraft carries vertical bias (480 ft true clearance > 200 ft) while still breaking the stack on true altitude when vertical separation closes <= 200 ft.
// Serves: Traffic Pattern Sim Slice 1 (FPO-S1 / FPO-D3 / TR-252, the owner's ruling ruling 1/7) and BUG-03 (<= 200 ft stack-break safety cutoff).
// Expected values: pattern heights 3,500 ft (CT-156) / 3,000 ft (CT-102B, AIF 26-02), ±50 ft procedural match (DECONFLICT.plannedHeightFt, TR-199), > 300 ft / > 200 ft true crossing clear (TR-241), and <= 200 ft BUG-03 safety cutoff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { freeze, decide, plannedStackInfo } from '../../../src/modules/traffic/deconflict.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { posOnRoute, pointDistFt } from '../../../src/modules/traffic/route.js';
import { ktToFtps } from '../../../src/core/units.js';

const MJ = BUILT_IN[0].profile;
const PAT1 = MJ.routes.find((r) => r.id === 'PAT1');
const PAT_ASTRA = MJ.routes.find((r) => r.id === 'PAT_ASTRA');
const LIMITS = { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 };

const patternOf = (a) => (a.type === 'CT-156' ? PAT1 : PAT_ASTRA);

test('TR-252: nominal-altitude predicates preserve planned stacks under altBias while breaking <= 200 ft true vertical separation', () => {
  // Real PAT1 Initial position ~7,000 ft past Final Entry (3,500 ft nominal, 220 KIAS).
  const initDistFt = pointDistFt(PAT1, 8) + 7000;
  const initPos = posOnRoute(PAT1, initDistFt);
  const crossDistFt = initDistFt + ktToFtps(220) * 3;
  const crossPos = posOnRoute(PAT1, crossDistFt);

  // 1. CT-156 on Initial biased +80 ft (3,580 ft true, 3,500 ft nominal) crossing above CT-102B descending through
  //    final turn (3,100 ft true, 480 ft true clearance > 200 ft): still matches planned stack, zero bogus fly-through.
  const ftAdvanceFt = ktToFtps(90) * 3;
  const descCrossRoute = {
    id: 'TEST_ASTRA_FT',
    name: 'Test Astra Final Turn',
    kind: 'pattern',
    points: [
      { x: crossPos.x, y: crossPos.y - ftAdvanceFt, alt: 3100, kt: 90, phase: 'final_turn' },
      { x: crossPos.x, y: crossPos.y + 1000, alt: 3070, kt: 90, phase: 'final_turn' },
    ],
  };
  const g1Pos = posOnRoute(descCrossRoute, 0);
  const h1Biased = {
    id: 'H1',
    type: 'CT-156',
    active: true,
    x: initPos.x,
    y: initPos.y,
    alt: 3580,
    altBiasCurrentFt: 80,
    climbFtps: 0,
    gsKt: 220,
    trackDeg: initPos.headingDeg,
    headingDeg: initPos.headingDeg,
    phase: 'initial',
    routeId: 'PAT1',
    distFt: initDistFt,
  };
  const g1FinalTurn = {
    id: 'G1',
    type: 'CT-102B',
    active: true,
    x: g1Pos.x,
    y: g1Pos.y,
    alt: 3100,
    climbFtps: -4,
    gsKt: 90,
    trackDeg: g1Pos.headingDeg,
    headingDeg: g1Pos.headingDeg,
    phase: 'final_turn',
    routeId: 'PAT_ASTRA',
    distFt: 0,
  };

  const stackInfo = plannedStackInfo(h1Biased, g1FinalTurn, PAT1, PAT_ASTRA, { includeClimbOutLevel: true });
  assert.equal(stackInfo.planned, true, 'plannedStackInfo recognizes +80 ft biased Initial over descending final_turn as planned stack');
  assert.equal(stackInfo.heightA, 3500, 'CT-156 procedural height resolves to 3,500 ft nominal');

  const routeMap1 = { H1: PAT1, G1: descCrossRoute };
  const frozen1 = freeze(
    [h1Biased, g1FinalTurn],
    (a) => ({ route: routeMap1[a.id] }),
    (a) => routeMap1[a.id],
    patternOf,
  );
  const dec1 = decide(frozen1, LIMITS, { plannedStackNoMove: true, grobInitialMoveOver: true });
  assert.equal(dec1.length, 0, `Biased +80 ft Initial crossing > 200 ft above descending final_turn must draw zero bogus moves (got ${JSON.stringify(dec1)})`);

  // Control: if the CT-156 were genuinely 80 ft off nominal (altBiasCurrentFt = 0), it crosses inside 500 x 500 ft
  // caution and triggers the "past the perch" fly-through, proving the crossing geometry truly engages decide().
  const frozenControl = freeze(
    [{ ...h1Biased, altBiasCurrentFt: 0 }, g1FinalTurn],
    (a) => ({ route: routeMap1[a.id] }),
    (a) => routeMap1[a.id],
    patternOf,
  );
  const decControl = decide(frozenControl, LIMITS, { plannedStackNoMove: true, grobInitialMoveOver: true });
  assert.ok(decControl.some((d) => d.id === 'H1' && /fly_through|move_over_break/.test(d.move) && /past the perch/i.test(d.rule)),
    `Control without altBiasCurrentFt must hit "past the perch" crossing (got ${JSON.stringify(decControl)})`);

  // 2. When true vertical separation closes <= 200 ft (BUG-03: CT-156 biased -150 ft to 3,350 ft over CT-102B
  //    biased +170 ft to 3,170 ft -> 180 ft true sep), safety cutoff STILL breaks the planned stack and issues Layer 1 move.
  const levelCrossRoute = {
    id: 'PAT_ASTRA:OHB',
    name: 'Test Astra OHB Rejoin',
    kind: 'pattern',
    points: [
      { x: crossPos.x, y: crossPos.y - ktToFtps(100) * 3, alt: 3000, kt: 100, phase: 'downwind' },
      { x: crossPos.x, y: crossPos.y + 1000, alt: 3000, kt: 100, phase: 'downwind' },
    ],
  };
  const g2Pos = posOnRoute(levelCrossRoute, 0);
  const h1LowBias = {
    ...h1Biased,
    alt: 3350,
    altBiasCurrentFt: -150,
  };
  const g2HighBias = {
    id: 'G2',
    type: 'CT-102B',
    active: true,
    x: g2Pos.x,
    y: g2Pos.y,
    alt: 3170,
    altBiasCurrentFt: 170,
    climbFtps: 0,
    gsKt: 100,
    trackDeg: g2Pos.headingDeg,
    headingDeg: g2Pos.headingDeg,
    phase: 'downwind',
    routeId: 'PAT_ASTRA:OHB',
    distFt: 0,
  };
  const routeMap2 = { H1: PAT1, G2: levelCrossRoute };
  assert.equal(plannedStackInfo(h1LowBias, g2HighBias, PAT1, PAT_ASTRA, { includeClimbOutLevel: true }).planned, false,
    'plannedStackInfo must break level stack on true vertical separation <= 200 ft (180 ft true sep)');
  const frozen2 = freeze(
    [h1LowBias, g2HighBias],
    (a) => ({ route: routeMap2[a.id] }),
    (a) => routeMap2[a.id],
    patternOf,
  );
  const dec2 = decide(frozen2, LIMITS, { plannedStackNoMove: true, grobInitialMoveOver: true });
  assert.ok(dec2.length >= 1 && dec2.some((d) => d.layer === 'rules'),
    `Closing true vertical separation to 180 ft (<= 200 ft BUG-03) must still break planned stack and issue Layer 1 move (got ${JSON.stringify(dec2)})`);

  // Control: with biases removed (500 ft true separation), the same pair stays exempted by plannedStack.
  const frozen2Nominal = freeze(
    [{ ...h1LowBias, alt: 3500, altBiasCurrentFt: 0 }, { ...g2HighBias, alt: 3000, altBiasCurrentFt: 0 }],
    (a) => ({ route: routeMap2[a.id] }),
    (a) => routeMap2[a.id],
    patternOf,
  );
  assert.equal(decide(frozen2Nominal, LIMITS, { plannedStackNoMove: true, grobInitialMoveOver: true }).length, 0,
    'Nominal 3,500 ft vs 3,000 ft crossing without bias stays exempted as a planned stack');
});
