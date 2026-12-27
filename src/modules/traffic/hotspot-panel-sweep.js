// Quick Browser Sweep native <dialog>, parallel worker-pool execution, and Multi-Run Shelf I/O controller.
// Split from hotspot-panel.js (Step 5k.2, PR 2B). Zero module-level mutable DOM state; safe h()/textContent only.

import { h } from '../../ui-kit/dom.js';
import { createDialog } from '../../ui-kit/dialog.js';
import { trueToMagnetic } from './airfield.js';
import { STANDARD_FIELD_TEMP_C } from './weather.js';
import { createDice } from './dice.js';
import {
  MC_STUDY_WINDS,
  MC_STUDY_TEMPS,
  MC_ERROR_PROFILES,
  MC_WIND_BUCKETS,
  MC_DEFAULTS,
  REALISTIC_CYMJ_DAY_PRESET,
  normalizeFormationShare,
  formationShareIdSuffix,
  buildSingleScenarioSpec,
  drawWindForBucket,
} from './monte-carlo.js';
import {
  HOTSPOT_LIMITS,
  MAX_SHELF_RUNS,
  SWEEP_REGIME_CYCLE,
  CLEAN_BASELINE_PRESET,
  normalizePflMode,
  normalizeArrivalWaves,
} from './hotspot-schema.js';
import { clampNum, fmtHours, fmtInt, plainErrorText, sanitizeDownloadName } from './hotspot-panel-format.js';

const MAX_UPLOAD_BYTES = HOTSPOT_LIMITS.maxInputBytes;

/**
 * Creates the native `<dialog>` Quick Browser Sweep launcher, progress bar, and parallel Web Worker pool.
 * All worker handles and sweep run IDs stay scoped per workspace instance and tear down cleanly in `dispose()`.
 */
export function createSweepController({
  state,
  isDisposed,
  workerRequest,
  getCurrentWind,
  getActiveDesigns,
  datasetDesignsByRunId,
  setError,
  notify,
  syncVisibility,
  syncZoneButtons,
  applyShelfAndMeta,
  setOverlayVisible,
  requestSliceQuery,
}) {
  let sweepWorkers = [];
  let sweepRunning = false;
  let sweepCanceled = false;
  let sweepCounter = 0;
  let sweepRunId = 0;
  let abortActivePool = null;

  function terminateSweepPool() {
    for (const w of sweepWorkers) {
      try { w.terminate(); } catch { /* ignore */ }
    }
    sweepWorkers = [];
  }

  // ---- Sweep Dialog Form Controls ----------------------------------------
  const inpHarvards = h('input', {
    id: 'hs-sweep-h',
    type: 'number',
    min: '0',
    max: '10',
    step: '1',
    value: '4',
    class: 'hs-num-input',
  });
  const inpGrobs = h('input', {
    id: 'hs-sweep-g',
    type: 'number',
    min: '0',
    max: '10',
    step: '1',
    value: '4',
    class: 'hs-num-input',
  });
  const selSweepWind = h(
    'select',
    { id: 'hs-sweep-wind', class: 'hs-select' },
    h('option', { value: 'current' }, 'Current Dial'),
    h('option', { value: 'study3', selected: true }, '3 Study Winds (HW/LXW/RXW)'),
    h('option', { value: 'env5' }, 'All 5 Envelopes'),
  );
  const selSweepHours = h(
    'select',
    { id: 'hs-sweep-hours', class: 'hs-select' },
    h('option', { value: '5', selected: true }, '5 hr/wind (Quick)'),
    h('option', { value: '20' }, '20 hr/wind (Standard)'),
    h('option', { value: '50' }, '50 hr/wind (Deep)'),
  );
  const selSweepPilot = h(
    'select',
    { id: 'hs-sweep-pilot', class: 'hs-select' },
    h('option', { value: 'ideal', selected: true }, 'Ideal [OFF]'),
    h('option', { value: 'phase2_solo' }, 'Phase 2 Solo (P2)'),
    h('option', { value: 'phase3_solo' }, 'Phase 3 Solo (P3)'),
    h('option', { value: 'new_ip' }, 'New IP (IP-N)'),
    h('option', { value: 'exp_ip' }, 'Experienced IP (IP-E)'),
    h('option', { value: 'mixed_wing' }, 'Mixed Wing (25/25/25/25)'),
  );
  const selSweepPflMode = h(
    'select',
    { id: 'hs-sweep-pfl', class: 'hs-select' },
    h('option', { value: 'off', selected: true }, 'Off'),
    h('option', { value: 'realistic' }, 'Realistic (~2.5/hr)'),
    h('option', { value: 'high_tempo' }, 'High Tempo (~5.5/hr)'),
  );
  const selSweepTower = h(
    'select',
    { id: 'hs-sweep-tower', class: 'hs-select' },
    h('option', { value: 'on', selected: true }, 'ON (SI + Fly-Through)'),
    h('option', { value: 'off' }, 'OFF (Procedures Only)'),
    h('option', { value: 'paired' }, 'Paired ON + OFF'),
  );
  const chkBlindCone = h('input', { id: 'hs-sweep-blind', type: 'checkbox', checked: true });
  const chkSweepAnnexJ = h('input', { id: 'hs-sweep-annexj', type: 'checkbox' });
  const chkSweepVhfQueue = h('input', { id: 'hs-sweep-vhfq', type: 'checkbox' });
  const chkSweepGroundDeps = h('input', { id: 'hs-sweep-gdep', type: 'checkbox' });
  chkSweepAnnexJ.addEventListener('change', () => {
    if (!chkSweepAnnexJ.checked) chkSweepVhfQueue.checked = false;
  });
  chkSweepVhfQueue.addEventListener('change', () => {
    if (chkSweepVhfQueue.checked) chkSweepAnnexJ.checked = true;
  });
  const selSweepError = h(
    'select',
    { id: 'hs-sweep-error', class: 'hs-select' },
    h('option', { value: 'none', selected: true }, 'Procedural (Off)'),
    h('option', { value: 'student' }, 'Student Error (est.)'),
    h('option', { value: 'custom' }, 'Custom (est.)'),
  );

  function makeEstSlider(id, label, min, max, step, val, unitFmt) {
    const out = h('span', { class: 'hs-mono hs-slider-val' }, unitFmt(val));
    const input = h('input', { id, type: 'range', min: String(min), max: String(max), step: String(step), value: String(val) });
    input.addEventListener('input', () => { out.textContent = unitFmt(Number(input.value)); });
    const row = h('div', { class: 'hs-slider-row hs-est-row' }, h('label', { for: id, class: 'hs-field-label' }, label), input, out);
    return { input, out, row };
  }

  const slDelay = makeEstSlider('hs-err-delay', 'Delay (est.)', 0, 4, 0.5, 2, (v) => `${v.toFixed(1)} s`);
  const slPerch = makeEstSlider('hs-err-perch', 'Perch (est.)', 0, 30, 1, 15, (v) => `${Math.round(v)}%`);
  const slShortExt = makeEstSlider('hs-err-shortext', 'Short-Ext (est.)', 0, 30, 1, 15, (v) => `${Math.round(v)}%`);
  const slAltWander = makeEstSlider('hs-err-alt', 'Alt-Wander (parked, est.)', 0, 250, 10, 0, (v) => `\u00b1${Math.round(v)} ft`);
  const customErrorBox = h(
    'div',
    { class: 'hs-custom-error', hidden: true },
    slDelay.row,
    slPerch.row,
    slShortExt.row,
    slAltWander.row,
  );

  const selSweepTemp = h(
    'select',
    { id: 'hs-sweep-temp', class: 'hs-select' },
    h('option', { value: 'standard', selected: true }, `Standard (${Math.round(STANDARD_FIELD_TEMP_C)}\u00b0C)`),
    h('option', { value: 'hot' }, 'Hot (+30\u00b0C)'),
    h('option', { value: 'cold' }, 'Cold (\u221230\u00b0C)'),
    h('option', { value: 'all3' }, 'All 3 Temps (Std / Hot / Cold)'),
  );

  const selSweepArrivalWaves = h(
    'select',
    { id: 'hs-sweep-waves', class: 'hs-select' },
    h('option', { value: 'off', selected: true }, 'Off'),
    h('option', { value: 'realistic' }, 'Realistic (8\u201310m)'),
    h('option', { value: 'surge' }, 'Surge (5\u20136m)'),
  );

  const selSweepFormationShare = h(
    'select',
    { id: 'hs-sweep-formation', class: 'hs-select' },
    h('option', { value: '0', selected: true }, '0% (Off)'),
    h('option', { value: '0.1' }, '10%'),
    h('option', { value: '0.2' }, '20%'),
    h('option', { value: '0.3' }, '30%'),
  );

  const sweepMoreDetails = h(
    'details',
    { class: 'hs-more' },
    h('summary', { class: 'hs-more-summary' }, 'More (Tower, Blind Cone, Error, Temp, Waves)'),
    h(
      'div',
      { class: 'hs-more-body' },
      h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-tower', class: 'hs-field-label' }, 'Tower'), selSweepTower),
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-sweep-blind' },
        chkBlindCone,
        h('span', {}, 'Low-Wing Blind Cone (22\u00b0 est.)'),
      ),
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-sweep-annexj' },
        chkSweepAnnexJ,
        h('span', {}, 'CYMJ CH 3 Annex J radio'),
      ),
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-sweep-vhfq' },
        chkSweepVhfQueue,
        h('span', {}, 'Active CH 3 saturation queue (WFO, est.)'),
      ),
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-sweep-gdep' },
        chkSweepGroundDeps,
        h('span', {}, 'Ground departures (Alpha)'),
      ),
      h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-waves', class: 'hs-field-label' }, 'Arrival waves'), selSweepArrivalWaves),
      h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-formation', class: 'hs-field-label' }, '2-ship Harvard share'), selSweepFormationShare),
      h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-error', class: 'hs-field-label' }, 'Student Error'), selSweepError),
      customErrorBox,
      h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-temp', class: 'hs-field-label' }, 'Temperature'), selSweepTemp),
      h('p', { class: 'hs-design-note' }, 'Uses active Grob & Harvard editor designs and appends to Shelf.'),
    ),
  );

  const btnPresetRealisticDay = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-primary hs-btn-compact',
      'data-sweep-preset': 'realistic-day',
      title: 'Load the full Phase A+B+C CYMJ stack (Mixed Wing, Realistic PFL, CH 3 VHF Queue, Alpha Ground Deps, Waves, 20% 2-Ship, 3 Winds x 3 Temps)',
    },
    'Realistic CYMJ Day',
  );
  const btnResetSweepBaseline = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-compact',
      'data-sweep-preset': 'baseline',
      title: 'Reset Quick Browser Sweep settings back to baseline defaults',
    },
    'Reset baseline',
  );

  const btnRunSweep = h('button', { type: 'button', class: 'hs-btn hs-btn-primary' }, '\u25b6 Run Sweep');
  const btnCancelSweepDialog = h('button', { type: 'button', class: 'hs-btn' }, 'Cancel');
  const sweepDialogError = h('p', { class: 'hs-error', role: 'alert', hidden: true });
  const sweepProgLabel = h('span', { class: 'hs-mono hs-prog-label' }, 'Sweep: 0 / 0 hrs \u00b7 0%');
  const btnCancelSweep = h('button', { type: 'button', class: 'hs-btn hs-btn-danger hs-btn-xs' }, '\u2715 Cancel');
  const sweepProgFill = h('div', { class: 'hs-prog-fill' });
  const sweepProgTrack = h(
    'div',
    { class: 'hs-prog-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': 'Browser sweep progress' },
    sweepProgFill,
  );
  const sweepProgressBox = h(
    'div',
    { class: 'hs-progress', hidden: true },
    h('div', { class: 'hs-prog-head' }, sweepProgLabel, btnCancelSweep),
    sweepProgTrack,
  );

  function syncSweepButtonLabel() {
    const grobs = clampNum(Math.round(Number(inpGrobs.value)), 0, 10, 4);
    const hours = clampNum(Math.round(Number(selSweepHours.value)), 1, 50, 5);
    const windMult = selSweepWind.value === 'study3' ? 3 : 1;
    const tempMult = selSweepTemp.value === 'all3' ? 3 : 1;
    const towerMult = (selSweepTower.value === 'paired' && grobs > 0) ? 2 : 1;
    const totalSimHrs = hours * windMult * tempMult * towerMult;
    btnRunSweep.textContent = `\u25b6 Run Sweep (${totalSimHrs} sim-hr)`;
  }

  // Native <dialog> Quick Browser Sweep (TR-276: flattens 5-level nested <details> to max 2 levels + scope banner).
  const sweepDialog = createDialog({
    title: 'Run Quick Browser Sweep',
    scopeBanner: 'Sweep Settings Only \u2014 appends a new campaign card to the Shelf and does not change your live sim setup.',
    className: 'hs-sweep-dialog',
    body: [
      sweepDialogError,
      h('div', { class: 'hs-btn-row' }, btnPresetRealisticDay, btnResetSweepBaseline),
      h(
        'div',
        { class: 'hs-sweep-primary-grid' },
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-h', class: 'hs-field-label' }, 'Harvards'), inpHarvards),
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-g', class: 'hs-field-label' }, 'Grobs'), inpGrobs),
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-wind', class: 'hs-field-label' }, 'Wind'), selSweepWind),
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-hours', class: 'hs-field-label' }, 'Hours'), selSweepHours),
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-pilot', class: 'hs-field-label' }, 'Pilot skill'), selSweepPilot),
        h('div', { class: 'hs-field' }, h('label', { for: 'hs-sweep-pfl', class: 'hs-field-label' }, 'PFL mode'), selSweepPflMode),
      ),
      sweepMoreDetails,
    ],
    footer: [btnCancelSweepDialog, btnRunSweep],
    onOpen: () => {
      sweepDialogError.hidden = true;
      sweepDialogError.textContent = '';
      syncSweepButtonLabel();
    },
    onClose: (rv) => {
      if (rv === 'run' && !sweepProgressBox.hidden) {
        btnCancelSweep.focus?.({ preventScroll: true });
      }
    },
  });
  btnCancelSweepDialog.addEventListener('click', () => sweepDialog.close('cancel'));

  const btnOpenSweepDialog = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-full hs-sweep-launch-btn',
      title: 'Configure and run a quick Monte Carlo sweep in this browser without changing your live sim setup',
      onclick: () => sweepDialog.open(btnOpenSweepDialog),
    },
    '+ Quick Browser Sweep\u2026',
  );

  // ---- Sweep Plan Builder & Worker Pool Execution ------------------------
  function buildBrowserSweepSpecs() {
    const harvards = clampNum(Math.round(Number(inpHarvards.value)), 0, 10, 4);
    const grobs = clampNum(Math.round(Number(inpGrobs.value)), 0, 10, 4);
    inpHarvards.value = String(harvards);
    inpGrobs.value = String(grobs);
    if (harvards === 0 && grobs === 0) {
      throw new Error('Select at least 1 Harvard or 1 Grob to run a sweep.');
    }

    const windChoice = selSweepWind.value;
    const hours = clampNum(Math.round(Number(selSweepHours.value)), 1, 50, 5);
    const pilotProfile = selSweepPilot.value || 'ideal';
    const pilotActive = pilotProfile !== 'ideal';
    const pflMode = normalizePflMode(selSweepPflMode.value || 'off');
    const towerChoice = selSweepTower.value;
    const lowWingBlindSpot = pilotActive ? true : Boolean(chkBlindCone.checked);
    const vhfClearanceQueue = Boolean(chkSweepVhfQueue.checked);
    const annexJRadio = Boolean(chkSweepAnnexJ.checked) || vhfClearanceQueue;
    const groundDepartures = Boolean(chkSweepGroundDeps.checked);
    const arrivalWaves = normalizeArrivalWaves(selSweepArrivalWaves.value);
    const formationShare = normalizeFormationShare(selSweepFormationShare.value);
    const errorChoice = selSweepError.value;
    const tempChoice = selSweepTemp.value;

    const sweepTemps = tempChoice === 'all3'
      ? [MC_STUDY_TEMPS.std, MC_STUDY_TEMPS.hot, MC_STUDY_TEMPS.cold]
      : [tempChoice === 'hot' ? MC_STUDY_TEMPS.hot : tempChoice === 'cold' ? MC_STUDY_TEMPS.cold : MC_STUDY_TEMPS.std];

    const curWind = typeof getCurrentWind === 'function' ? (getCurrentWind() ?? {}) : {};
    const curMag = Number.isFinite(curWind.windFromDeg) ? trueToMagnetic(curWind.windFromDeg) : 289;
    const curKt = clampNum(curWind.windKt, 0, 40, 10);

    const activeDesigns = typeof getActiveDesigns === 'function' ? (getActiveDesigns() ?? {}) : {};
    const astraDesign = activeDesigns.astraDesign ? structuredClone(activeDesigns.astraDesign) : null;
    const harvardDesign = activeDesigns.harvardDesign ? structuredClone(activeDesigns.harvardDesign) : null;
    const policy = activeDesigns.policy ? structuredClone(activeDesigns.policy) : null;

    sweepCounter++;
    const pilotTag = pilotActive ? ` \u00b7 ${pilotProfile}` : '';
    const tempLblTag = tempChoice === 'all3'
      ? ' \u00b7 3 Temps'
      : tempChoice === 'hot'
        ? ' \u00b7 +30\u00b0C'
        : tempChoice === 'cold'
          ? ' \u00b7 \u221230\u00b0C'
          : '';
    const pflTag = pflMode !== 'off' ? ` \u00b7 PFL ${pflMode === 'high_tempo' ? 'high' : 'real'}` : '';
    const vhfTag = vhfClearanceQueue ? ' \u00b7 VHFQ' : (annexJRadio ? ' \u00b7 CH3' : '');
    const gdepTag = groundDepartures ? ' \u00b7 Alpha' : '';
    const waveTag = arrivalWaves !== 'off' ? ` \u00b7 Waves ${arrivalWaves}` : '';
    const formTag = formationShare > 0 ? ` \u00b7 2-Ship ${Math.round(formationShare * 100)}%` : '';
    const designLabel = `Sweep ${sweepCounter} (${harvards}H ${grobs}G${pilotTag}${tempLblTag}${pflTag}${vhfTag}${gdepTag}${waveTag}${formTag})`;
    const idPrefix = `browser_sweep_${sweepCounter}_${harvards}H_${grobs}G`;

    const customErr = errorChoice === 'custom'
      ? {
          reactionDelaySec: clampNum(slDelay.input.value, 0, 4, 2),
          perchAnywayShare: clampNum(slPerch.input.value, 0, 30, 15) / 100,
          shortExtendShare: clampNum(slShortExt.input.value, 0, 30, 15) / 100,
          shortExtendTargetFt: 1000,
          altWanderFt: clampNum(slAltWander.input.value, 0, 250, 0),
          altWanderShare: clampNum(slAltWander.input.value, 0, 250, 0) > 0 ? 0.15 : 0,
        }
      : (MC_ERROR_PROFILES[errorChoice] ?? MC_ERROR_PROFILES.none);

    const towerArms = towerChoice === 'paired'
      ? (grobs > 0 ? [true, false] : [true])
      : [towerChoice !== 'off'];

    // Shared deterministic baseSeed ensures consecutive Browser Sweeps share CRN seeds for Shelf B - A!
    const baseSeed = MC_DEFAULTS.baseSeed + 500_000;
    const specs = [];

    for (let r = 0; r < hours; r++) {
      const seed = baseSeed + r;
      const regime = SWEEP_REGIME_CYCLE[r % SWEEP_REGIME_CYCLE.length];

      let windsForRepeat;
      if (windChoice === 'study3') {
        windsForRepeat = [MC_STUDY_WINDS.hw_10, MC_STUDY_WINDS.lxw_25, MC_STUDY_WINDS.rxw_25].map((w) => ({
          windBucket: w.id,
          windFromMagDeg: w.windFromMagDeg,
          windKt: w.windKt,
        }));
      } else if (windChoice === 'env5') {
        const bucket = MC_WIND_BUCKETS[r % MC_WIND_BUCKETS.length];
        const drawRng = createDice(seed * 7919 + 43);
        const w = drawWindForBucket(bucket.id, drawRng);
        windsForRepeat = [{ windBucket: w.windBucket, windFromMagDeg: w.windFromMagDeg, windKt: w.windKt }];
      } else {
        windsForRepeat = [{ windBucket: 'custom', windFromMagDeg: curMag, windKt: curKt }];
      }

      for (const tempEntry of sweepTemps) {
        const tempIdSuffix = tempEntry.tempTag !== 'standard' ? `_t_${tempEntry.tempTag}` : '';
        const effErrorChoice = pilotActive ? 'none' : errorChoice;
        for (const w of windsForRepeat) {
          for (const towerOn of towerArms) {
            const track = effErrorChoice === 'none'
              ? (towerOn ? 'study_tower_on' : 'study_tower_off')
              : (towerOn ? 'study_error_tower_on' : 'study_error_tower_off');
            const spec = buildSingleScenarioSpec({
              harvards,
              grobs,
              windFromMagDeg: w.windFromMagDeg,
              windKt: w.windKt,
              windBucket: w.windBucket,
              regime,
              durationSec: MC_DEFAULTS.durationSec,
              warmupSec: MC_DEFAULTS.warmupSec,
              seed,
              fieldTempC: tempEntry.fieldTempC,
              deconflict: true,
              proceduresOnly: !towerOn,
              towerCheckOhbForGrobSi: false,
              towerFlyThroughStackedBreak: towerOn,
              lowWingBlindSpot,
              climbOutRuleBankAway: false,
              errorProfile: effErrorChoice,
              perchAnywayShare: customErr.perchAnywayShare,
              reactionDelaySec: customErr.reactionDelaySec,
              shortExtendShare: customErr.shortExtendShare,
              shortExtendTargetFt: customErr.shortExtendTargetFt,
              altWanderShare: customErr.altWanderShare,
              altWanderFt: customErr.altWanderFt,
              pilotProfile,
              flyingDeviations: pilotActive,
              oodaPerception: pilotActive,
              annexJRadio,
              vhfClearanceQueue,
              groundDepartures,
              arrivalWaves,
              formationShare,
              pilotSeed: seed,
              track,
              pflMode,
              astraDesign,
              harvardDesign,
              ...(policy ? { policy } : {}),
              designLabel,
            });
            spec.repeatIdx = r;
            const pIdSuffix = pilotActive ? `_${pilotProfile}` : '';
            const pflIdSuffix = pflMode !== 'off' ? `_pfl_${pflMode}` : '';
            const wavesIdSuffix = arrivalWaves !== 'off' ? `_waves_${arrivalWaves}` : '';
            const formIdSuffix = formationShareIdSuffix(formationShare);
            const radioIdSuffix = `${annexJRadio ? '_radio' : ''}${vhfClearanceQueue ? '_vhfq' : ''}${groundDepartures ? '_gdep' : ''}${wavesIdSuffix}${formIdSuffix}`;
            spec.scenarioId = `${idPrefix}_${w.windBucket}${tempIdSuffix}_t${towerOn ? 'on' : 'off'}_${effErrorChoice}${pIdSuffix}${pflIdSuffix}${radioIdSuffix}_r${r}_s${seed}`;
            specs.push(spec);
          }
        }
      }
    }

    const isRealisticDaySweep = (
      pilotProfile === REALISTIC_CYMJ_DAY_PRESET.pilotProfile
      && pflMode === REALISTIC_CYMJ_DAY_PRESET.pflMode
      && annexJRadio === REALISTIC_CYMJ_DAY_PRESET.annexJRadio
      && vhfClearanceQueue === REALISTIC_CYMJ_DAY_PRESET.vhfClearanceQueue
      && groundDepartures === REALISTIC_CYMJ_DAY_PRESET.groundDepartures
      && arrivalWaves === REALISTIC_CYMJ_DAY_PRESET.arrivalWaves
      && formationShare === REALISTIC_CYMJ_DAY_PRESET.formationShare
    );

    return {
      specs,
      designLabel,
      astraDesign,
      harvardDesign,
      ...(policy ? { policy } : {}),
      preset: isRealisticDaySweep ? 'realistic-day' : null,
    };
  }

  function updateSweepProgress(done, total) {
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    sweepProgLabel.textContent = `Sweep: ${done} / ${total} hrs \u00b7 ${pct}%`;
    sweepProgFill.style.width = `${pct}%`;
    sweepProgTrack.setAttribute('aria-valuenow', String(pct));
  }

  function runPool(specs, myRunId) {
    return new Promise((resolve, reject) => {
      const total = specs.length;
      const poolSize = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1, total));
      const results = new Array(total);
      let nextIdx = 0;
      let completed = 0;
      let settled = false;

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        if (myRunId === sweepRunId) abortActivePool = null;
        if (myRunId === sweepRunId) terminateSweepPool();
        reject(err);
      };

      abortActivePool = () => {
        if (settled) return;
        settled = true;
        abortActivePool = null;
        terminateSweepPool();
        const err = new Error('Sweep canceled.');
        err.canceled = true;
        reject(err);
      };

      const dispatch = (worker) => {
        if (settled || sweepCanceled || isDisposed() || myRunId !== sweepRunId) return;
        if (nextIdx >= total) return;
        const jobIdx = nextIdx++;
        worker._jobIdx = jobIdx;
        worker.postMessage({ id: jobIdx + 1, type: 'runSweepScenario', spec: specs[jobIdx] });
      };

      for (let i = 0; i < poolSize; i++) {
        const w = new Worker(new URL('./hotspot-worker.js', import.meta.url), { type: 'module' });
        sweepWorkers.push(w);
        w.addEventListener('message', (ev) => {
          if (settled || sweepCanceled || isDisposed() || myRunId !== sweepRunId) return;
          const msg = ev.data;
          if (!msg || typeof msg !== 'object' || msg.type === 'progress') return;
          if (msg.ok === false) {
            finishErr(new Error(plainErrorText(msg.error, 'Sweep worker scenario failed.')));
            return;
          }
          results[w._jobIdx] = msg.result;
          completed++;
          updateSweepProgress(completed, total);
          if (completed >= total) {
            settled = true;
            if (myRunId === sweepRunId) abortActivePool = null;
            terminateSweepPool();
            resolve(results);
          } else {
            dispatch(w);
          }
        });
        w.addEventListener('error', (ev) => {
          finishErr(new Error(plainErrorText(ev?.message, 'Sweep worker crashed.')));
        });
        dispatch(w);
      }
    });
  }

  async function handleRunSweep() {
    if (isDisposed() || sweepRunning || state.loadingFile) return;
    setError('');
    sweepDialogError.hidden = true;
    sweepDialogError.textContent = '';
    if (state.shelf.runs.length >= MAX_SHELF_RUNS) {
      const msg = `Shelf is full (${MAX_SHELF_RUNS} runs max). Remove a run before running another sweep.`;
      if (sweepDialog.isOpen) {
        sweepDialogError.textContent = msg;
        sweepDialogError.hidden = false;
      } else {
        setError(msg);
      }
      return;
    }

    let plan;
    try {
      plan = buildBrowserSweepSpecs();
    } catch (err) {
      if (sweepDialog.isOpen) {
        sweepDialogError.textContent = err.message;
        sweepDialogError.hidden = false;
      } else {
        setError(err.message);
      }
      return;
    }

    if (sweepDialog.isOpen) sweepDialog.close('run');

    const myRunId = ++sweepRunId;
    sweepRunning = true;
    sweepCanceled = false;
    sweepProgressBox.hidden = false;
    syncVisibility();
    updateSweepProgress(0, plan.specs.length);

    try {
      const results = await runPool(plan.specs, myRunId);
      if (isDisposed() || sweepCanceled || myRunId !== sweepRunId) return;

      sweepProgLabel.textContent = `Aggregating ${plan.specs.length} runs\u2026`;
      const aggRes = await workerRequest('aggregateSweepToShelf', {
        results,
        label: plan.designLabel,
        makeActive: true,
        meta: {
          designLabel: plan.designLabel,
          ...(plan.preset ? { preset: plan.preset } : {}),
          astraDesign: plan.astraDesign,
          harvardDesign: plan.harvardDesign,
          ...(plan.policy ? { policy: plan.policy } : {}),
          source: 'browser_sweep',
        },
      });
      if (isDisposed() || sweepCanceled || myRunId !== sweepRunId) return;

      if (aggRes.runId) {
        datasetDesignsByRunId.set(aggRes.runId, {
          astraDesign: plan.astraDesign,
          harvardDesign: plan.harvardDesign,
          ...(plan.policy ? { policy: plan.policy } : {}),
        });
      }
      state.filter = {
        fleetMix: 'all',
        wind: 'all',
        towerMode: 'all',
        tempTag: 'all',
        errorProfile: 'all',
        pilotProfile: 'all',
        pairClass: 'all',
        altBand: 'all',
        patternZone: 'all',
      };
      state.mode = 'map';
      state.selectedClusterRank = null;
      state.selectedEvent = null;
      state.selectedExampleIdx = 0;
      syncZoneButtons();

      applyShelfAndMeta(aggRes.shelf, aggRes.meta);
      setOverlayVisible(true);
      await requestSliceQuery();
      notify(`Sweep complete: ${fmtHours(aggRes.meta?.totalMeasuredHours)} \u00b7 ${fmtInt(aggRes.meta?.totalEvents)} events`);
    } catch (err) {
      if (!isDisposed() && !sweepCanceled && !err?.canceled && myRunId === sweepRunId) {
        setError(plainErrorText(err, 'Browser sweep failed.'));
      }
    } finally {
      if (myRunId === sweepRunId) {
        abortActivePool = null;
        terminateSweepPool();
        sweepRunning = false;
        sweepProgressBox.hidden = true;
        syncVisibility();
      }
    }
  }

  function handleCancelSweep() {
    if (!sweepRunning) return;
    sweepCanceled = true;
    sweepRunId++;
    const abort = abortActivePool;
    abortActivePool = null;
    if (abort) abort();
    else terminateSweepPool();
    sweepRunning = false;
    sweepProgressBox.hidden = true;
    syncVisibility();
    notify('Browser sweep canceled.');
  }

  // ---- Event Wiring ------------------------------------------------------
  inpGrobs.addEventListener('input', syncSweepButtonLabel);
  inpGrobs.addEventListener('change', syncSweepButtonLabel);
  selSweepWind.addEventListener('change', syncSweepButtonLabel);
  selSweepTemp.addEventListener('change', syncSweepButtonLabel);
  selSweepHours.addEventListener('change', syncSweepButtonLabel);
  selSweepTower.addEventListener('change', syncSweepButtonLabel);

  selSweepError.addEventListener('change', () => {
    customErrorBox.hidden = selSweepError.value !== 'custom';
  });

  let savedBlindConeChecked = chkBlindCone.checked;
  const syncSweepPilotControls = () => {
    if (selSweepPilot.value !== 'ideal') {
      if (!chkBlindCone.disabled) savedBlindConeChecked = chkBlindCone.checked;
      chkBlindCone.checked = true;
      chkBlindCone.disabled = true;
      selSweepError.value = 'none';
      selSweepError.disabled = true;
      customErrorBox.hidden = true;
    } else {
      chkBlindCone.disabled = false;
      chkBlindCone.checked = savedBlindConeChecked;
      selSweepError.disabled = false;
      customErrorBox.hidden = selSweepError.value !== 'custom';
    }
  };
  selSweepPilot.addEventListener('change', syncSweepPilotControls);

  btnPresetRealisticDay.addEventListener('click', () => {
    selSweepWind.value = 'study3';
    selSweepTemp.value = 'all3';
    selSweepPilot.value = REALISTIC_CYMJ_DAY_PRESET.pilotProfile;
    syncSweepPilotControls();
    selSweepPflMode.value = REALISTIC_CYMJ_DAY_PRESET.pflMode;
    chkSweepAnnexJ.checked = Boolean(REALISTIC_CYMJ_DAY_PRESET.annexJRadio);
    chkSweepVhfQueue.checked = Boolean(REALISTIC_CYMJ_DAY_PRESET.vhfClearanceQueue);
    chkSweepGroundDeps.checked = Boolean(REALISTIC_CYMJ_DAY_PRESET.groundDepartures);
    selSweepArrivalWaves.value = REALISTIC_CYMJ_DAY_PRESET.arrivalWaves;
    selSweepFormationShare.value = String(REALISTIC_CYMJ_DAY_PRESET.formationShare);
    syncSweepButtonLabel();
    notify('Loaded "Realistic CYMJ Day" Sweep preset (Mixed Wing + PFL + CH 3 Queue + Alpha + Waves + 20% 2-Ship)');
  });

  btnResetSweepBaseline.addEventListener('click', () => {
    inpHarvards.value = '4';
    inpGrobs.value = '4';
    selSweepWind.value = 'study3';
    selSweepHours.value = '5';
    selSweepTemp.value = 'standard';
    selSweepTower.value = 'on';
    savedBlindConeChecked = true;
    selSweepPilot.value = 'ideal';
    selSweepError.value = 'none';
    syncSweepPilotControls();
    chkBlindCone.checked = true;
    selSweepPflMode.value = 'off';
    chkSweepAnnexJ.checked = false;
    chkSweepVhfQueue.checked = false;
    chkSweepGroundDeps.checked = false;
    selSweepArrivalWaves.value = 'off';
    selSweepFormationShare.value = '0';
    syncSweepButtonLabel();
    notify('Reset Quick Browser Sweep to baseline defaults');
  });

  btnRunSweep.addEventListener('click', handleRunSweep);
  btnCancelSweep.addEventListener('click', handleCancelSweep);

  syncSweepButtonLabel();

  return {
    dialogElement: sweepDialog.element,
    launchButton: btnOpenSweepDialog,
    progressBox: sweepProgressBox,
    isRunning: () => sweepRunning,
    syncDisabled(disabled) {
      btnOpenSweepDialog.disabled = disabled;
      btnRunSweep.disabled = disabled;
    },
    dispose() {
      sweepCanceled = true;
      sweepRunId++;
      if (abortActivePool) {
        const abort = abortActivePool;
        abortActivePool = null;
        abort();
      } else {
        terminateSweepPool();
      }
      try { sweepDialog.dispose(); } catch { /* ignore */ }
    },
  };
}

/**
 * Creates the Multi-Run Comparison Shelf I/O controller (local `.hotspot.json`/`.gz` uploads,
 * on-demand Clean Baseline fetch, run selection/rename/compare-pair/removal, JSON export, and drop targets).
 */
export function createShelfIoController({
  state,
  timers,
  isDisposed,
  isSweepRunning,
  workerRequest,
  datasetDesignsByRunId,
  extractRunDesigns,
  activeShelfRun,
  hasValidShelfPair,
  invalidateSliceQueries,
  sidebarStatusEl,
  shelfDesignStatusEl,
  btnExportActive,
  setError,
  notify,
  setRightMode,
  setOverlayVisible,
  syncVisibility,
  syncZoneButtons,
  syncSidebarSummary,
  applyShelfAndMeta,
  renderKpiStrip,
  renderActiveTab,
  pushOverlayState,
  requestSliceQuery,
}) {
  let shelfOpSeq = 0;
  let loadingBaseline = false;
  let baselineFetchController = null;

  function findCleanBaselineOnShelf() {
    const targetGz = CLEAN_BASELINE_PRESET.fileName.toLowerCase();
    const targetJson = targetGz.replace(/\.gz$/i, '');
    return state.shelf.runs.find((r) => {
      const fn = String(r.fileName || '').toLowerCase();
      return fn === targetGz || fn === targetJson || r.label === CLEAN_BASELINE_PRESET.label;
    }) ?? null;
  }

  async function handleLoadFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0 || isDisposed() || state.loadingFile || isSweepRunning()) return;
    setError('');

    const remaining = MAX_SHELF_RUNS - state.shelf.runs.length;
    if (remaining <= 0) {
      setError(`Shelf is full (${MAX_SHELF_RUNS} runs max). Remove a run before adding another.`);
      return;
    }
    const toLoad = files.slice(0, remaining);
    if (files.length > remaining) {
      notify(`Loading first ${remaining} file(s); Shelf holds up to ${MAX_SHELF_RUNS} runs.`);
    }

    state.loadingFile = true;
    const myOp = ++shelfOpSeq;
    syncVisibility();

    let lastLoadedMeta = null;
    const loadErrors = [];
    try {
      for (const file of toLoad) {
        if (isDisposed()) return;
        if (file.size === 0) {
          loadErrors.push(`"${file.name}" is empty.`);
          continue;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          loadErrors.push(`"${file.name}" exceeds the 512 MB browser safety limit.`);
          continue;
        }
        try {
          sidebarStatusEl.textContent = `Parsing ${file.name} in worker\u2026`;
          const buffer = await file.arrayBuffer();
          if (isDisposed()) return;
          const res = await workerRequest(
            'loadToShelf',
            { buffer, fileName: file.name, makeActive: true },
            [buffer],
          );
          if (isDisposed()) return;
          const loadedDesigns = extractRunDesigns(res.meta);
          if (res.runId && loadedDesigns) {
            datasetDesignsByRunId.set(res.runId, loadedDesigns);
          }
          lastLoadedMeta = res.meta;
          state.filter = {
            fleetMix: 'all',
            wind: 'all',
            towerMode: 'all',
            tempTag: 'all',
            errorProfile: 'all',
            pilotProfile: 'all',
            pairClass: 'all',
            altBand: 'all',
            patternZone: 'all',
          };
          state.mode = 'map';
          state.selectedClusterRank = null;
          state.selectedEvent = null;
          state.selectedExampleIdx = 0;
          syncZoneButtons();
          applyShelfAndMeta(res.shelf, res.meta);
        } catch (fileErr) {
          if (isDisposed()) return;
          loadErrors.push(`${file.name}: ${plainErrorText(fileErr, 'Invalid .hotspot.json or .gz file.')}`);
        }
      }

      if (lastLoadedMeta && !isDisposed() && myOp === shelfOpSeq) {
        setRightMode?.('hotspot');
        state.inspectorOpen = true;
        setOverlayVisible(true);
        await requestSliceQuery();
        const activeRun = activeShelfRun();
        notify(`Added ${activeRun?.label || lastLoadedMeta.designLabel || 'campaign'} (${fmtInt(lastLoadedMeta.totalEvents)} events) to Shelf`);
      }
      if (loadErrors.length > 0 && !isDisposed()) {
        setError(loadErrors.join(' '));
        syncSidebarSummary();
      }
    } finally {
      state.loadingFile = false;
      syncVisibility();
    }
  }

  async function handleSelectShelfRun(runId) {
    if (isDisposed() || state.loadingFile || isSweepRunning() || !runId || runId === state.shelf.activeId) return;
    setError('');
    const myOp = ++shelfOpSeq;
    try {
      const res = await workerRequest('selectShelfRun', { runId });
      if (isDisposed() || myOp !== shelfOpSeq) return;
      state.selectedClusterRank = null;
      state.selectedEvent = null;
      state.selectedExampleIdx = 0;
      applyShelfAndMeta(res.shelf, res.meta);
      await requestSliceQuery();
    } catch (err) {
      if (!isDisposed() && myOp === shelfOpSeq) setError(plainErrorText(err, 'Could not switch active run.'));
    }
  }

  async function handleLoadCleanBaseline() {
    if (isDisposed() || state.loadingFile || isSweepRunning()) return;
    setError('');

    const existing = findCleanBaselineOnShelf();
    if (existing) {
      try {
        if (!existing.isActive) {
          await handleSelectShelfRun(existing.id);
        }
        if (!isDisposed()) {
          setRightMode?.('hotspot');
          state.inspectorOpen = true;
          setOverlayVisible(true);
          notify(`${existing.label || CLEAN_BASELINE_PRESET.label} is already on Shelf \u2014 selected.`);
        }
      } catch (err) {
        if (!isDisposed()) setError(plainErrorText(err, 'Could not activate Clean Baseline on Shelf.'));
      }
      return;
    }

    if (state.shelf.runs.length >= MAX_SHELF_RUNS) {
      setError(`Shelf is full (${MAX_SHELF_RUNS} runs max). Remove a run before loading Clean Baseline.`);
      return;
    }

    state.loadingFile = true;
    loadingBaseline = true;
    const myOp = ++shelfOpSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    baselineFetchController = controller;
    syncVisibility();
    sidebarStatusEl.textContent = `Downloading ${CLEAN_BASELINE_PRESET.label}\u2026`;

    try {
      let response;
      try {
        response = await fetch(CLEAN_BASELINE_PRESET.url, {
          cache: 'default',
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (netErr) {
        if (isDisposed() || netErr?.name === 'AbortError') return;
        throw new Error('Could not reach Clean Baseline dataset \u2014 check your network connection and try again.');
      }
      if (isDisposed() || myOp !== shelfOpSeq) return;
      if (!response.ok) {
        if (response.status === 404) {
          throw new Error('Clean Baseline dataset is not published on this build yet (404).');
        }
        throw new Error(`Could not download Clean Baseline (HTTP ${response.status}).`);
      }

      const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
      const buffer = await response.arrayBuffer();
      if (isDisposed() || myOp !== shelfOpSeq) return;
      if (buffer.byteLength === 0) {
        throw new Error('Clean Baseline file was empty.');
      }
      if (buffer.byteLength > MAX_UPLOAD_BYTES) {
        throw new Error('Clean Baseline exceeds the 512 MB browser safety limit.');
      }

      const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
      const isGzipBytes = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
      if (!isGzipBytes && contentType.includes('text/html')) {
        throw new Error('Clean Baseline dataset is not published on this build yet.');
      }
      // If a server/CDN transparently decompressed Content-Encoding: gzip, drop the .gz suffix so worker decodes UTF-8 JSON directly.
      const workerFileName = isGzipBytes
        ? CLEAN_BASELINE_PRESET.fileName
        : CLEAN_BASELINE_PRESET.fileName.replace(/\.gz$/i, '');

      sidebarStatusEl.textContent = `Parsing ${CLEAN_BASELINE_PRESET.label} in worker\u2026`;
      const res = await workerRequest(
        'loadToShelf',
        {
          buffer,
          fileName: workerFileName,
          label: CLEAN_BASELINE_PRESET.label,
          makeActive: true,
        },
        [buffer],
      );
      if (isDisposed() || myOp !== shelfOpSeq) return;
      const baseDesigns = extractRunDesigns(res.meta);
      if (res.runId && baseDesigns) {
        datasetDesignsByRunId.set(res.runId, baseDesigns);
      }
      state.filter = {
        fleetMix: 'all',
        wind: 'all',
        towerMode: 'all',
        tempTag: 'all',
        errorProfile: 'all',
        pilotProfile: 'all',
        pairClass: 'all',
        altBand: 'all',
        patternZone: 'all',
      };
      state.mode = 'map';
      state.selectedClusterRank = null;
      state.selectedEvent = null;
      state.selectedExampleIdx = 0;
      syncZoneButtons();
      applyShelfAndMeta(res.shelf, res.meta);
      setRightMode?.('hotspot');
      state.inspectorOpen = true;
      setOverlayVisible(true);
      await requestSliceQuery({ fitAfter: true });
      if (!isDisposed() && myOp === shelfOpSeq) {
        const activeRun = activeShelfRun();
        notify(`Loaded ${activeRun?.label || CLEAN_BASELINE_PRESET.label} (${fmtInt(res.meta?.totalEvents)} events)`);
      }
    } catch (err) {
      if (isDisposed() || err?.name === 'AbortError') return;
      setError(plainErrorText(err, 'Could not load Clean Baseline \u2014 check your connection and try again.'));
      syncSidebarSummary();
    } finally {
      if (baselineFetchController === controller) baselineFetchController = null;
      loadingBaseline = false;
      state.loadingFile = false;
      if (!isDisposed()) syncVisibility();
    }
  }

  async function handleRenameShelfRun(runId, label) {
    if (isDisposed() || state.loadingFile || isSweepRunning() || !runId || !label) return;
    const myOp = ++shelfOpSeq;
    try {
      const res = await workerRequest('renameShelfRun', { runId, label });
      if (isDisposed() || myOp !== shelfOpSeq) return;
      applyShelfAndMeta(res.shelf, state.meta);
      if (state.mode === 'delta' && state.deltaPreset === 'design_b_minus_a') {
        await requestSliceQuery();
      } else {
        pushOverlayState();
      }
    } catch (err) {
      if (!isDisposed() && myOp === shelfOpSeq) setError(plainErrorText(err, 'Could not rename run.'));
    }
  }

  async function handleAssignCompareSlot(runId, slot) {
    if (isDisposed() || state.loadingFile || isSweepRunning() || !runId) return;
    let nextA = state.shelf.compareAId;
    let nextB = state.shelf.compareBId;
    if (slot === 'A') {
      if (nextA === runId) return;
      if (nextB === runId) nextB = nextA;
      nextA = runId;
    } else {
      if (nextB === runId) return;
      if (nextA === runId) nextA = nextB;
      nextB = runId;
    }
    const myOp = ++shelfOpSeq;
    try {
      const res = await workerRequest('setComparePair', { compareAId: nextA, compareBId: nextB });
      if (isDisposed() || myOp !== shelfOpSeq) return;
      applyShelfAndMeta(res.shelf, res.meta ?? state.meta);
      if (state.mode === 'delta' && state.deltaPreset === 'design_b_minus_a' && hasValidShelfPair()) {
        await requestSliceQuery();
      }
    } catch (err) {
      if (!isDisposed() && myOp === shelfOpSeq) setError(plainErrorText(err, 'Could not update comparison pair.'));
    }
  }

  async function handleRemoveShelfRun(runId) {
    if (isDisposed() || state.loadingFile || isSweepRunning() || !runId) return;
    setError('');
    const myOp = ++shelfOpSeq;
    try {
      const res = await workerRequest('removeShelfRun', { runId });
      if (isDisposed() || myOp !== shelfOpSeq) return;
      datasetDesignsByRunId.delete(runId);
      state.selectedClusterRank = null;
      state.selectedEvent = null;
      state.selectedExampleIdx = 0;
      applyShelfAndMeta(res.shelf, res.meta);
      if (!state.meta) {
        invalidateSliceQueries();
        state.slice = null;
        state.overlayVisible = false;
        state.mode = 'map';
        shelfDesignStatusEl.hidden = true;
        shelfDesignStatusEl.textContent = '';
        syncVisibility();
        renderKpiStrip();
        renderActiveTab();
        pushOverlayState();
      } else {
        await requestSliceQuery();
      }
    } catch (err) {
      if (!isDisposed() && myOp === shelfOpSeq) setError(plainErrorText(err, 'Could not remove run from Shelf.'));
    }
  }

  async function handleExportJson() {
    if (isDisposed() || !state.meta) return;
    setError('');
    btnExportActive.disabled = true;
    try {
      const res = await workerRequest('exportShelfRunJson', { runId: state.shelf.activeId || undefined });
      if (isDisposed()) return;
      const blob = new Blob([res.buffer], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const activeRun = activeShelfRun();
      const a = h('a', { href: url, download: sanitizeDownloadName(res.fileName || activeRun?.label || state.meta.designLabel) });
      document.body.appendChild(a);
      a.click();
      a.remove();
      const revoke = () => URL.revokeObjectURL(url);
      if (timers && typeof timers.after === 'function') timers.after(10_000, revoke);
      else setTimeout(revoke, 10_000);
      notify('Exported .hotspot.json');
    } catch (err) {
      if (isDisposed()) return;
      setError(plainErrorText(err, 'Could not export .hotspot.json.'));
    } finally {
      btnExportActive.disabled = !state.meta;
    }
  }

  function bindDropTarget(el) {
    el.addEventListener('dragenter', (e) => {
      e.preventDefault();
      el.classList.add('is-dragover');
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('is-dragover');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('is-dragover');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('is-dragover');
      if (e.dataTransfer?.files?.length) handleLoadFiles(e.dataTransfer.files);
    });
  }

  return {
    isLoadingBaseline: () => loadingBaseline,
    findCleanBaselineOnShelf,
    handleLoadFiles,
    handleLoadCleanBaseline,
    handleSelectShelfRun,
    handleRenameShelfRun,
    handleAssignCompareSlot,
    handleRemoveShelfRun,
    handleExportJson,
    bindDropTarget,
    dispose() {
      if (baselineFetchController) {
        try { baselineFetchController.abort(); } catch { /* ignore */ }
        baselineFetchController = null;
      }
      loadingBaseline = false;
    },
  };
}

