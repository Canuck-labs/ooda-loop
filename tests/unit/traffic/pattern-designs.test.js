// Checks: all 3 nested TR-277 Pattern Design presets vet cleanly against Grob/Harvard schemas, ship valid
// Briefing Slide metadata and lazy-loaded delta PNGs, and fly 60 s of mixed CT-156 + CT-102B traffic with finite poses.
// Serves: TR-277, TR-282.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PATTERN_DESIGN_PRESETS, isPatternDesignId, patternDesignById } from '../../../src/modules/traffic/pattern-designs.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { vetDesign, GROB_DESIGNS, HARVARD_DESIGNS } from '../../../src/modules/traffic/astra-designs.js';
import { normalizePolicy, isDefaultPolicy } from '../../../src/modules/traffic/manoeuvres.js';
import { isAstraRoute, placeAstraPoints } from '../../../src/modules/traffic/astra-design.js';
import { isHarvardRoute, placeHarvardPoints } from '../../../src/modules/traffic/harvard-design.js';
import { placeStraightInDescent } from '../../../src/modules/traffic/weather.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { routePath, simRouteOptions } from '../../../src/modules/traffic/route.js';
import { measureOuterTrackKinks } from '../../../src/modules/traffic/lap-metrics.js';
import { scenarioAircraft } from '../../../src/modules/traffic/setup-panel.js';

const MOOSE_JAW = BUILT_IN[0].profile;

test('TR-282 pattern design presets: schema-vetted, chart assets present, and flyable mixed CT-156 + CT-102B traffic', () => {
  assert.equal(PATTERN_DESIGN_PRESETS.length, 3);
  assert.equal(isPatternDesignId('busy'), false);
  assert.equal(patternDesignById('busy'), null);

  for (const preset of PATTERN_DESIGN_PRESETS) {
    assert.ok(isPatternDesignId(preset.id), `${preset.id} uses design: prefix`);
    assert.equal(patternDesignById(preset.id), preset);
    assert.ok(preset.tldr.length > 20, `${preset.id} has ADHD TL;DR`);
    assert.equal(preset.kpis.length, 4, `${preset.id} has 4 KPI cards`);
    assert.ok(preset.ohbPerf?.harvard?.lapSec > 300 && preset.ohbPerf?.grob?.lapSec > 300, `${preset.id} has Solo OHB Time & Est. Fuel strip`);
    assert.ok(preset.whyBullets.length >= 3 && preset.whyBullets.length <= 5, `${preset.id} has <= 5 ADHD bullets`);
    assert.ok(preset.diffs.length >= 5, `${preset.id} has pilot config diff table`);

    for (const rel of [preset.charts.planUrl, preset.charts.vertUrl]) {
      const diskPath = resolve('public', rel.replace(/^\.\//, ''));
      assert.ok(existsSync(diskPath), `${preset.id} missing chart ${diskPath}`);
      assert.ok(statSync(diskPath).size > 10_000, `${preset.id} chart ${diskPath} looks empty`);
    }

    const va = vetDesign(preset.astraDesign, preset.shortLabel, GROB_DESIGNS);
    assert.equal(va.ok, true, `${preset.id} Grob design failed vetDesign: ${va.message}`);
    let vh = null;
    if (preset.harvardDesign) {
      vh = vetDesign(preset.harvardDesign, preset.shortLabel, HARVARD_DESIGNS);
      assert.equal(vh.ok, true, `${preset.id} Harvard design failed vetDesign: ${vh.message}`);
    }
    const normPolicy = normalizePolicy(preset.policy);
    assert.equal(isDefaultPolicy(normPolicy), false, `${preset.id} should carry non-default TR-277 policy`);

    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, {
      windFromDeg: 260, windKt: 15, deconflict: true, randomize: false, annexJRadio: false,
      ...normPolicy,
      towerCheckOhbForGrobSi: normPolicy.towerGrobSiPolicy === 'si_plus_ohb_predict',
    });
    const gRoute = setup.routes.find(isAstraRoute);
    const hRoute = setup.routes.find(isHarvardRoute);
    assert.ok(gRoute && hRoute, `${preset.id} expects Grob and Harvard pattern routes`);
    gRoute.design = va.design;
    if (vh) {
      hRoute.design = vh.design;
      placeHarvardPoints(setup.routes);
    }
    placeStraightInDescent(setup.routes);
    placeAstraPoints(setup.routes);

    setup.aircraft = scenarioAircraft('busy', {
      routes: setup.routes.filter((r) => r.kind !== 'split'),
      builtIn: MOOSE_JAW.aircraft,
      seed: 1,
      type: 'CT-156',
      grobs: 4,
    });
    const sim = createSim(setup, { seed: 1, headless: false });
    if (preset.id === 'design:m3-f3') {
      const opt = Object.freeze({ ...simRouteOptions(setup), frozenRoutes: true, skipDrawnAttitude: true });
      const hk = measureOuterTrackKinks(routePath(hRoute, opt).points);
      const gk = measureOuterTrackKinks(routePath(gRoute, opt).built.track);
      assert.ok(hk.maxRightBankDeg <= 3, `M3-F3 Harvard 90-45 must fly without S-turn (got ${hk.maxRightBankDeg} deg)`);
      assert.ok(gk.maxRightBankDeg <= 3, `M3-F3 Grob 90-45 must fly without S-turn (got ${gk.maxRightBankDeg} deg)`);
    }
    sim.stepTo(60);
    const active = sim.state().aircraft.filter((a) => a.active);
    assert.ok(active.some((a) => a.type === 'CT-156'), `${preset.id} flies CT-156`);
    assert.ok(active.some((a) => a.type === 'CT-102B'), `${preset.id} flies CT-102B`);
    for (const ac of active) {
      assert.ok(Number.isFinite(ac.x) && Number.isFinite(ac.y) && Number.isFinite(ac.alt) && Number.isFinite(ac.kt),
        `${preset.id} ${ac.id} non-finite pose at 60 s`);
    }
  }
});
