// B5's one test (plan T31, spec 7e): from in position, with the live fighting wing, Lead's 30 s level turn into #2 and then
// wings level. What a pilot would recognise, numbers from their sources (SMM 12.29 para 69, Fig 12.19; TS-233):
//  - #2 never comes inside 500 ft slant of Lead, bar a brief kiss while he corrects firmly (here: under 450 ft never, and
//    under 500 ft for at most 3 s; both estimates for "brief");
//  - 30 s after wings level he is in the cone's range: 500 to 1,000 ft slant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormation } from '../../../src/modules/turn-sim/live/formation.js';

const STEP_SEC = 0.05;
const KISS_SEC = 3;
const slantOf = (lead, two) => Math.hypot(two.xFt - lead.xFt, two.yFt - lead.yFt, (two.altAboveFt ?? 0) - (lead.altAboveFt ?? 0));

function fly(f, sec, onStep = () => {}) {
  for (let i = 0; i < Math.round(sec / STEP_SEC); i++) {
    f.step();
    onStep(f.state.aircraft);
  }
}

test('B5: a level turn into #2 from in position never goes inside 500 ft for long and ends in the cone', () => {
  const f = createFormation({ ships: 2, closeWing: 'held', fwWing: 'live' });
  assert.equal(f.change('fw'), 'started');
  for (let i = 0; i < Math.round(300 / STEP_SEC) && f.state.current; i++) f.step();
  fly(f, 5);
  assert.equal(f.pressFw('levelTurn', -1), 'started');
  let min = Infinity;
  let inside500 = 0;
  const watch = ([lead, two]) => {
    const s = slantOf(lead, two);
    min = Math.min(min, s);
    if (s < 500) inside500 += STEP_SEC;
  };
  fly(f, 30, watch);
  assert.equal(f.pressFw('wingsLevel'), 'started');
  fly(f, 30, watch);
  assert.ok(min >= 450, `least slant ${Math.round(min)} ft`);
  assert.ok(inside500 <= KISS_SEC, `${inside500.toFixed(1)} s inside 500 ft`);
  const [lead, two] = f.state.aircraft;
  const end = slantOf(lead, two);
  assert.ok(end >= 500 && end <= 1000, `ends ${Math.round(end)} ft away`);
});

// The owner's ruling: calm the wingmen's overcontrolling from finger to Fluid 4 and on to the offset box. A bank reversal is a swing back of more than
// 10° (estimate: what shows from outside). Before, #3 and #4 went back and forth 13 to 17 times on the way to Fluid 4, and #2 18 times into the box.
test('4-ship: from finger to fighting wing to Fluid 4 to the offset box no wingman rocks from side to side, and nobody passes close', () => {
  const f = createFormation({ ships: 4 });
  assert.equal(f.change('finger'), 'started');
  for (let i = 0; i < Math.round(300 / STEP_SEC) && f.state.current; i++) f.step();
  for (const to of ['fw', 'fluid4', 'offsetBox']) {
    fly(f, 5);
    const swing = new Map(f.state.aircraft.map((a, k) => [k, { peak: a.bankDeg, way: 0, reversals: 0 }]));
    let min = Infinity;
    assert.equal(f.change(to), 'started');
    for (let i = 0; i < Math.round(150 / STEP_SEC) && f.state.current; i++) {
      f.step();
      f.state.aircraft.forEach((a, k) => {
        const w = swing.get(k);
        const from = a.bankDeg - w.peak;
        if (w.way !== 0 && from * w.way > 0) w.peak = a.bankDeg;
        else if (Math.abs(from) > 10) {
          if (w.way !== 0) w.reversals += 1;
          w.way = Math.sign(from);
          w.peak = a.bankDeg;
        }
        for (const b of f.state.aircraft.slice(0, k)) min = Math.min(min, slantOf(b, a));
      });
    }
    assert.ok(!f.state.current, `${to}: everyone is in`);
    // Out, back and level again is two reversals; one more is a small correction. The box has an in-place 90 first, one more.
    for (const [k, w] of swing) assert.ok(w.reversals <= (to === 'offsetBox' ? 4 : 3), `${to}: #${k + 1} reversed his bank ${w.reversals} times`);
    if (to !== 'fw') assert.ok(min >= 450, `${to}: least distance ${Math.round(min)} ft`);
  }
});
