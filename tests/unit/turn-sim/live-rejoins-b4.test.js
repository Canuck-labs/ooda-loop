// Checks 2-ship live straight-ahead rejoin (SARJ), turning rejoin (TRJ), and hot overshoot recovery into echelon (spec.md §7d).
// Serves TS-R1, TS-R4, TS-R11, and Rung B4 (plan.md T22-T25, TS-247).
// Sources: 1 wingspan = 33.4 ft and pass strictly below Lead on overshoot (SMM 12.27 para 65, Fig 12.18); echelon within 5 ft and 5 kt (TS-80); <= 7 G physical limit (TESTING.md §8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { iasToTasKt } from '../../../src/core/t6-performance.js';
import { KT_TO_FTPS } from '../../../src/core/units.js';
import { createFormation } from '../../../src/modules/turn-sim/live/formation.js';
import { judge } from '../../../src/modules/turn-sim/live/judge.js';
import { relativeTo } from '../../../src/modules/turn-sim/live/manoeuvres.js';
import { WINGSPAN_FT } from '../../../src/modules/turn-sim/live/slots.js';

const STEP_SEC = 0.05;
const MAX_SEC = 120; // generous upper bound for a 2-ship FW rejoin or overshoot recovery (TESTING.md §2: no tight time gate)
const ABEAM_WINDOW_FT = 60; // within ~2 ship lengths of Lead's 3/9 line during an overshoot pass (SMM 12.27 para 65)

const slantOf = (lead, two) => Math.hypot(
  two.xFt - lead.xFt,
  two.yFt - lead.yFt,
  (two.altAboveFt ?? 0) - (lead.altAboveFt ?? 0),
);

function flyRejoin(f, changeCall) {
  assert.equal(changeCall(f), 'started');
  let minDistFt = Infinity;
  let maxG = -Infinity;
  let maxAltAbeamFt = -Infinity;
  let maxFwdFt = -Infinity;
  let maxRollDps = 0;
  const maxSteps = Math.round(MAX_SEC / STEP_SEC);
  for (let i = 0; i < maxSteps && f.state.current; i++) {
    const bankBefore = f.state.aircraft[1].bankDeg;
    f.step();
    const [lead, two] = f.state.aircraft;
    maxRollDps = Math.max(maxRollDps, Math.abs(two.bankDeg - bankBefore) / STEP_SEC);
    minDistFt = Math.min(minDistFt, slantOf(lead, two));
    maxG = Math.max(maxG, two.g ?? 1);
    const rel = relativeTo(lead, two);
    maxFwdFt = Math.max(maxFwdFt, rel.fwd);
    if (Math.abs(rel.fwd) <= ABEAM_WINDOW_FT) {
      maxAltAbeamFt = Math.max(maxAltAbeamFt, (two.altAboveFt ?? 0) - (lead.altAboveFt ?? 0));
    }
  }
  assert.equal(f.state.current, null, 'rejoin completed within generous 120 s horizon');
  assert.ok(minDistFt > WINGSPAN_FT, `closest pass ${minDistFt.toFixed(1)} ft stays outside 1 wingspan (${WINGSPAN_FT} ft)`);
  assert.ok(maxG <= 7, `peak load factor ${maxG.toFixed(2)} G stays within T-6A 7 G limit`);
  const [lead, two] = f.state.aircraft;
  const side = Math.sign(relativeTo(lead, two).left) || 1;
  const endJudge = judge(f.state.aircraft, { key: 'echelon', side }, { spacingFt: f.state.spacingFt });
  assert.ok(endJudge.inBand, `ends IN POSITION in echelon (${endJudge.text})`);
  assert.ok(Math.abs((two.kias ?? 0) - (lead.kias ?? 0)) <= 5, 'ends within 5 KIAS of Lead (TS-80)');
  return { minDistFt, maxG, maxAltAbeamFt, maxFwdFt, maxRollDps };
}

test('B4: live 2-ship straight-ahead, turning, and hot-overshoot rejoins clear Lead outside a wingspan and settle in echelon', () => {
  // 1. Default 2-ship fighting wing -> straight-ahead rejoin (SARJ) to echelon
  const fSarj = createFormation({ ships: 2, startIn: 'fw', wingSide: 'left' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) fSarj.step();
  const sarj = flyRejoin(fSarj, (f) => f.change('echelon', { rejoin: 'straight' }));
  assert.ok(sarj.maxFwdFt <= 0, `SARJ stays behind Lead's 3/9 line (max fwd ${sarj.maxFwdFt.toFixed(1)} ft)`);

  // 2. Default 2-ship fighting wing -> into turning rejoin (TRJ) to echelon
  const fTrj = createFormation({ ships: 2, startIn: 'fw', wingSide: 'left' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) fTrj.step();
  const trj = flyRejoin(fTrj, (f) => f.change('echelon', { rejoin: 'into', turn: 'into' }));
  assert.ok(trj.maxFwdFt <= 0, `TRJ stays behind Lead's 3/9 line (max fwd ${trj.maxFwdFt.toFixed(1)} ft)`);

  // 3. Hot 255 KIAS approach 420 ft aft -> breaks off outside and strictly below Lead, bleeds speed, and recovers into echelon
  const fHot = createFormation({ ships: 2, startIn: 'fw', wingSide: 'left' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) fHot.step();
  const [lead, two] = fHot.state.aircraft;
  const nx = Math.cos(lead.headingRad);
  const ny = Math.sin(lead.headingRad);
  two.xFt = lead.xFt - nx * 420 - ny * 15;
  two.yFt = lead.yFt - ny * 420 + nx * 15;
  two.altAboveFt = (lead.altAboveFt ?? 0) - 5;
  two.headingRad = lead.headingRad;
  two.bankDeg = 0;
  two.rollRateDps = 0;
  two.climbFtps = 0;
  two.g = 1;
  two.nz = 1;
  two.kias = 255;
  two.tasFtps = iasToTasKt(255, fHot.options().blockFt + two.altAboveFt) * KT_TO_FTPS;
  fHot.syncFwWing?.();

  const hot = flyRejoin(fHot, (f) => f.change('echelon', { rejoin: 'straight' }));
  if (Number.isFinite(hot.maxAltAbeamFt)) {
    assert.ok(hot.maxAltAbeamFt < 0, `hot overshoot passes strictly below Lead abeam (${hot.maxAltAbeamFt.toFixed(1)} ft, SMM 12.27 para 65)`);
  }
});

test('A turning rejoin into #2 is flown smoothly from the call to echelon, with no roll snaps', () => {
  const f = createFormation({ ships: 2, startIn: 'fw', wingSide: 'left' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) f.step();
  const { maxRollDps } = flyRejoin(f, (s) => s.change('echelon', { rejoin: 'into', turn: 'into' }));
  // 45°/s: well above the 13°/s he needs, well below the 60 to 80°/s snaps the owner saw (estimate).
  assert.ok(maxRollDps <= 45, `#2 never snaps the roll (peak ${maxRollDps.toFixed(0)}°/s)`);
});
