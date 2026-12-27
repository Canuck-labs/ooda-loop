// Check: a SOF never sees expired airspace, approaches or US runways shown as current: nothing is said on the last day, and from 0901Z on the end date the
//   screens' words say "out of date"; and the end dates belong to the data loaded.
// Expected values: the dates printed by NAV CANADA (DAH: 0901Z 24 Dec 2026 to 0901Z 18 Feb 2027), by the FAA (training routes: the same) and the FAA's 28-day
//   CIFP cycle 2613 (effective 24 Dec 2026, so to 21 Jan 2027). At a new edition, load the data and change src/airfields/editions.js and these together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { airspaceOutOfDate, usDataOutOfDate } from '../../../src/airfields/editions.js';
import { SOURCE as DAH } from '../../../src/airfields/airspace/dah/cymj.js';
import { SOURCE as FAA } from '../../../src/airfields/airspace/faa/cymj.js';
import { CYCLE } from '../../../src/modules/sof/sites/approaches/kdlf.js';

test('stored airspace, approaches and US runways say "out of date" from the moment their edition ends', () => {
  assert.match(DAH, /edition 24 Dec 2026/);
  assert.match(FAA, /0901Z 24 Dec 2026 to 0901Z 18 Feb 2027/);
  assert.equal(CYCLE.effective, '2026-12-24');

  assert.equal(airspaceOutOfDate(new Date('2027-02-18T09:00:00Z')), null);
  assert.match(airspaceOutOfDate(new Date('2027-02-18T09:01:00Z')), /out of date.*18 Feb 2027/);
  assert.equal(usDataOutOfDate(new Date('2027-01-21T09:00:00Z')), null);
  assert.match(usDataOutOfDate(new Date('2027-01-21T09:01:00Z')), /out of date.*21 Jan 2027/);
});
