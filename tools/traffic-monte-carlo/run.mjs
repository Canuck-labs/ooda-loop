// Multi-core CLI orchestrator for the Moose Jaw Traffic Pattern Monte Carlo Hot-Spot Campaign (Rev 3).
// Supports modular presets (`core`, `error-sweep`, `fleet-matrix`, `study-matrix`, `realistic-day`, `all`, `single`, `legacy`),
// incremental JSONL checkpointing & automatic resume (`--fresh` to reset, `--max-wall-sec <N>` to pause cleanly),
// and chunked streaming JSON output for 6,600+ sim-hr / 300k+ event runs (Catch #14).
// Usage:
//   node tools/traffic-monte-carlo/run.mjs --preset realistic-day --study-hours 10 --out tmp/traffic-mc/rday --label realistic_day
//   node tools/traffic-monte-carlo/run.mjs --preset study-matrix --study-hours 100 --include-error-arm --out tmp/traffic-mc/wing-study-100h --label wing_study_100h
//   node tools/traffic-monte-carlo/run.mjs --preset core --seeds 50 --out tmp/traffic-mc/rev2
//   node tools/traffic-monte-carlo/run.mjs --preset single --harvards 6 --grobs 4 --wind-mag 240 --wind-kt 18 --out tmp/traffic-mc/single

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import {
  ARRIVAL_WAVE_MODES, normalizeArrivalWaves,
  normalizeFormationShare, formationShareIdSuffix,
  REALISTIC_CYMJ_DAY_PRESET,
  buildCampaign, buildRev2Campaign, buildStudyMatrixCampaign, buildRealisticDayCampaign, buildSingleScenarioSpec,
  MC_DEFAULTS, MC_MATRIX_AXES, MC_STUDY_AXES, MC_STUDY_WINDS, MC_STUDY_TEMPS, MC_ERROR_PROFILES,
} from '../../src/modules/traffic/monte-carlo.js';
import { PILOT_PROFILE_IDS, isPilotProfileActive } from '../../src/modules/traffic/pilot-profiles.js';
import { designFromText, MAX_FILE_CHARS, GROB_DESIGNS, HARVARD_DESIGNS } from '../../src/modules/traffic/astra-designs.js';
import { normalizePolicy, isDefaultPolicy } from '../../src/modules/traffic/manoeuvres.js';
import { aggregateCampaign } from '../../src/modules/traffic/hotspot-aggregate.js';
import { bakeReplaySnapshotsForDataset } from '../../src/modules/traffic/hotspot-worker.js';
import { buildMarkdownReport } from './render-report.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALID_PRESETS = new Set(['core', 'error-sweep', 'fleet-matrix', 'study-matrix', 'realistic-day', 'all', 'single', 'legacy']);
const VALID_MATRIX_REGIMES = new Set(['mixed_si_closed', 'standard_ohb', 'rejoin_surge', 'all']);
const VALID_STUDY_WINDS = Object.keys(MC_STUDY_WINDS);
const VALID_STUDY_WIND_SET = new Set(VALID_STUDY_WINDS);
const VALID_STUDY_TEMPS = Object.keys(MC_STUDY_TEMPS);
const VALID_STUDY_TEMP_SET = new Set([...VALID_STUDY_TEMPS, 'standard']);
const VALID_PILOT_PROFILES = new Set(PILOT_PROFILE_IDS);
const VALID_ERROR_PROFILES = new Set(Object.keys(MC_ERROR_PROFILES));
const VALID_PFL_MODES = new Set(['off', 'realistic', 'high_tempo']);
const VALID_ARRIVAL_WAVES = new Set(ARRIVAL_WAVE_MODES);

function printUsage() {
  console.log(`Usage: node tools/traffic-monte-carlo/run.mjs [options]
Options:
  --preset <name>           Campaign preset: core | error-sweep | fleet-matrix | study-matrix | realistic-day | all | single | legacy (default core)
                            ("realistic-day" locks PFL realistic, Mixed Wing paired arm, CH 3 VHF queue, Alpha ground deps, waves, 20% 2-ship, 3 winds x 3 temps)
  --seeds <N>               Number of paired seeds for core/legacy (default ${MC_DEFAULTS.seeds})
  --error-seeds <N>         Number of paired seeds for error-sweep (default ${MC_DEFAULTS.errorSeeds})
  --duration-min <M>        Measured duration per run in minutes (default ${MC_DEFAULTS.durationSec / 60})
  --matrix-duration-min M   Measured duration per fleet-matrix cell in minutes (default ${MC_DEFAULTS.matrixDurationSec / 60})
  --matrix-h <csv>          Harvard counts 0..12 CSV (fleet-matrix default ${MC_MATRIX_AXES.harvards.join(',')}; study-matrix default ${MC_STUDY_AXES.harvards.join(',')})
  --matrix-g <csv>          Grob counts 0..12 CSV (fleet-matrix default ${MC_MATRIX_AXES.grobs.join(',')}; study-matrix default ${MC_STUDY_AXES.grobs.join(',')})
  --matrix-repeats <N>      Wind-bucket repeats per fleet-matrix cell, >= 1 (default 1 = 5 runs/cell; 2 = 10 runs/cell)
  --matrix-regime <id>      Fleet-matrix regime: mixed_si_closed | standard_ohb | rejoin_surge | all (default mixed_si_closed)
  --warmup-min <M>          Warm-up duration per run in minutes (default ${MC_DEFAULTS.warmupSec / 60})
  --pfl-runs <N>            Separate PFL bucket runs for legacy preset (default ${MC_DEFAULTS.pflRuns})
  --temp-pairs <N>          Paired Hot/Cold runs for legacy preset (default ${MC_DEFAULTS.tempPairs})
  --base-seed <N>           Base PRNG seed (default ${MC_DEFAULTS.baseSeed})
  --workers <N>             Worker thread count (default CPU count)
  --out <dir>               Output directory (default tmp/traffic-mc/rev2)
  --label <name>            Design label & JSON filename stem (default rev2)
  --max-wall-sec <S>        Gracefully pause & checkpoint after S seconds (0 = unlimited)
  --seed-checkpoint <path>  Seed missing checkpoint.jsonl from a .jsonl or .jsonl.gz file before resuming
  --skip-render             Skip Python PNG and HTML explorer rendering
  --skip-html               Skip single-file HTML explorer (recommended for >= 2,000 hr campaigns; still renders PNG charts)
  --no-compact-gz           Skip writing the lossless browser-ready <label>.hotspot.json.gz alongside full JSON
  --no-bake-snapshots       Skip pre-baking OS/browser-independent root-cause replaySnapshots for collisions & Top-N examples
  --fresh                   Discard existing checkpoint.jsonl and start fresh

Rev 3 Study Matrix, Pilot OODA & Seasonal Temp options:
  --study-hours <N>         Measured repeats per study-matrix cell, >= 0.25 (default 100; values < 1 run 1 repeat at --duration-min)
  --study-winds <csv>       Study-matrix winds CSV: hw_10 | lxw_25 | rxw_25 (default all 3: ${VALID_STUDY_WINDS.join(',')})
  --study-temps <csv>       Seasonal temps CSV: std | hot | cold (default std = 11.3°C ISA; realistic-day default all 3)
  --study-fleets <csv>      Explicit (H,G) pairs for study-matrix, e.g. 10H:10G or 4H:4G,8H:4G,10H:10G
  --pilot-profile <id>      Pilot OODA profile: ${PILOT_PROFILE_IDS.join(' | ')} (default ideal)
  --include-pilot-arm       Pair ideal baseline vs Pilot OODA arm (uses --pilot-profile, or mixed_wing if omitted/ideal)
  --no-pilot-arm            Disable paired Pilot OODA arm (overrides realistic-day preset default)
  --error-profile <id>      Legacy TR-225 Student Error profile: none | student (default none)
  --include-error-arm       Append 12-cell paired Student Error arm (4H x 4G & 8H x 4G); cannot combine with --error-profile student
  --short-extend-pct <0..100>  Override mixed-final short-extension error share (%)
  --alt-wander-pct <0..100>    Override student altitude-hold wander share (%)
  --alt-wander-ft <0..500>     Override student altitude-hold wander magnitude (ft)
  --no-blind-spot              Disable CT-156 low-wing belly blind cone (sets lowWingBlindSpot: false)
  --no-tower-fly-through       Disable Tower stacked Harvard-over-Grob fly-through (sets towerFlyThroughStackedBreak: false)
  --tower-check-ohb            Enable opt-in Tower OHB projection for Grob SI approval (sets towerCheckOhbForGrobSi: true; default false per RULE-07a)
  --annex-j-radio              Enable verbatim WFO AL 6.2 Annex J CH 3 (310.8 MHz) radio & Catch A closed gate (default false)
  --vhf-queue                  Enable active CH 3 priority saturation queue (P0-P3) & WFO consequences (auto-enables --annex-j-radio)
  --pfl-mode <mode>            CT-156 PFL mode: off | realistic | high_tempo (default off)
  --arrival-waves <mode>       10 Mile Lake arrival wave bunching: off | realistic | surge (default off)
  --formation-share <0..0.4>   Opt-in 2-ship CT-156 Harvard recovery share 0..0.4 (default 0)
  --ground-departures          Enable opt-in Alpha hold-short ground departure turnover (default false)
  --astra-design <path>        Vetted Grob CT-102B .design.json override (TR-275)
  --harvard-design <path>      Vetted Harvard CT-156 .design.json override (TR-275)
  --policy-json <path>         Opt-in TR-275 policy.json override (normalized against POLICY_DEFAULTS)

Single-combo options (used with --preset single):
  --harvards <N>            Target airborne Harvards (default 6)
  --grobs <N>               Target airborne Grobs (default 3)
  --wind-mag <deg>          Wind direction in deg M (default 289)
  --wind-kt <kt>            Wind speed in kt (default 10)
  --regime <id>             standard_ohb | mixed_si_closed | rejoin_surge (default mixed_si_closed)
  --error-pct <0..100>      perch_anyway pilot blunder percentage (default 0)
  --delay-sec <S>           Late look-out reaction delay in seconds (default 0)
  --procedures-only         Bypass Tower Grob SI approval & Tower fly-through
  --help                    Show this help message`);
}

export function parseArgs(argv) {
  const opts = {
    preset: 'core',
    seeds: MC_DEFAULTS.seeds,
    errorSeeds: MC_DEFAULTS.errorSeeds,
    studyHours: 100,
    studyWinds: null,
    studyTemps: null,
    studyFleets: null,
    pilotProfile: 'ideal',
    includePilotArm: false,
    errorProfile: 'none',
    pflMode: 'off',
    includeErrorArm: false,
    shortExtendPct: null,
    altWanderPct: null,
    altWanderFt: null,
    lowWingBlindSpot: true,
    towerFlyThroughStackedBreak: true,
    towerCheckOhbForGrobSi: false,
    annexJRadio: false,
    vhfClearanceQueue: false,
    groundDepartures: false,
    arrivalWaves: 'off',
    formationShare: 0,
    astraDesignPath: null,
    harvardDesignPath: null,
    policyJsonPath: null,
    durationMin: MC_DEFAULTS.durationSec / 60,
    matrixDurationMin: MC_DEFAULTS.matrixDurationSec / 60,
    matrixHarvards: [...MC_MATRIX_AXES.harvards],
    matrixGrobs: [...MC_MATRIX_AXES.grobs],
    matrixRepeats: 1,
    matrixRegime: 'mixed_si_closed',
    warmupMin: MC_DEFAULTS.warmupSec / 60,
    pflRuns: MC_DEFAULTS.pflRuns,
    tempPairs: MC_DEFAULTS.tempPairs,
    baseSeed: MC_DEFAULTS.baseSeed,
    workers: Math.max(1, os.cpus().length),
    outDir: 'tmp/traffic-mc/rev2',
    designLabel: 'rev2',
    seedCheckpoint: null,
    skipRender: false,
    skipHtml: false,
    compactGz: true,
    bakeSnapshots: true,
    fresh: false,
    maxWallSec: 0,
    // Single-combo / override options:
    harvards: 6,
    grobs: 3,
    windMag: 289,
    windKt: 10,
    regime: 'mixed_si_closed',
    errorPct: 0,
    delaySec: 0,
    errorPctExplicit: false,
    delaySecExplicit: false,
    proceduresOnly: false,
  };
  let matrixHExplicit = false;
  let matrixGExplicit = false;
  let harvardsExplicit = false;
  let grobsExplicit = false;
  let studyWindsExplicit = false;
  let studyTempsExplicit = false;
  let pilotProfileExplicit = false;
  let includePilotArmExplicit = false;
  let annexJRadioExplicit = false;
  let vhfQueueExplicit = false;
  let groundDepsExplicit = false;
  let arrivalWavesExplicit = false;
  let formationShareExplicit = false;
  let pflModeExplicit = false;
  let labelExplicit = false;

  const takeValue = (flag, idx) => {
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[idx + 1];
  };
  const takeNumber = (flag, idx, min, { integer = false, max = Infinity } = {}) => {
    const raw = takeValue(flag, idx);
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      const range = Number.isFinite(max) ? `in ${min}..${max}` : `>= ${min}`;
      throw new Error(`Invalid value for ${flag}: "${raw}" (expected ${integer ? 'integer' : 'number'} ${range})`);
    }
    return n;
  };
  const takeCsvIntList = (flag, idx, min, max) => {
    const raw = takeValue(flag, idx);
    const parts = raw.split(',').map((s) => s.trim());
    if (!parts.length || parts.some((p) => p === '')) {
      throw new Error(`Invalid value for ${flag}: "${raw}" (expected comma-separated integers in ${min}..${max})`);
    }
    const vals = [];
    for (const p of parts) {
      const n = Number(p);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`Invalid value for ${flag}: "${raw}" (item "${p}" must be an integer in ${min}..${max})`);
      }
      vals.push(n);
    }
    return [...new Set(vals)].sort((a, b) => a - b);
  };
  const takeStudyWindsCsv = (flag, idx) => {
    const raw = takeValue(flag, idx);
    const parts = raw.split(',').map((s) => s.trim());
    if (!parts.length || parts.some((p) => p === '')) {
      throw new Error(`Invalid value for ${flag}: "${raw}" (expected comma-separated wind IDs: ${VALID_STUDY_WINDS.join(', ')})`);
    }
    const picked = new Set();
    for (const p of parts) {
      if (!VALID_STUDY_WIND_SET.has(p)) {
        throw new Error(`Unknown wind ID "${p}" for ${flag}. Valid: ${VALID_STUDY_WINDS.join(', ')}`);
      }
      picked.add(p);
    }
    return VALID_STUDY_WINDS.filter((w) => picked.has(w));
  };
  const takeStudyTempsCsv = (flag, idx) => {
    const raw = takeValue(flag, idx);
    const parts = raw.split(',').map((s) => s.trim().toLowerCase());
    if (!parts.length || parts.some((p) => p === '')) {
      throw new Error(`Invalid value for ${flag}: "${raw}" (expected comma-separated temps: ${VALID_STUDY_TEMPS.join(', ')})`);
    }
    const picked = new Set();
    for (const p of parts) {
      if (!VALID_STUDY_TEMP_SET.has(p)) {
        throw new Error(`Unknown temp "${p}" for ${flag}. Valid: ${VALID_STUDY_TEMPS.join(', ')}`);
      }
      picked.add(p === 'standard' ? 'std' : p);
    }
    return VALID_STUDY_TEMPS.filter((t) => picked.has(t));
  };
  const takeStudyFleetsCsv = (flag, idx) => {
    const raw = takeValue(flag, idx);
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) {
      throw new Error(`Invalid value for ${flag}: "${raw}" (expected e.g. 10H:10G or 4H:4G,8H:4G,10H:10G)`);
    }
    const seen = new Set();
    const out = [];
    for (const part of parts) {
      const m = /^(\d+)\s*h?\s*[:x_]\s*(\d+)\s*g?$/i.exec(part);
      if (!m) {
        throw new Error(`Invalid fleet pair "${part}" for ${flag} (expected e.g. 10H:10G or 4:4)`);
      }
      const h = Number(m[1]);
      const g = Number(m[2]);
      if (!Number.isInteger(h) || h < 0 || h > 12 || !Number.isInteger(g) || g < 0 || g > 12 || (h === 0 && g === 0)) {
        throw new Error(`Fleet pair "${part}" out of bounds for ${flag} (H,G in 0..12, H+G > 0)`);
      }
      const pk = `${h}_${g}`;
      if (!seen.has(pk)) {
        seen.add(pk);
        out.push([h, g]);
      }
    }
    return out;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') { printUsage(); process.exit(0); }
    else if (k === '--preset') {
      opts.preset = takeValue(k, i);
      if (!VALID_PRESETS.has(opts.preset)) throw new Error(`Unknown preset "${opts.preset}". Valid: ${[...VALID_PRESETS].join(', ')}`);
      i++;
    }
    else if (k === '--seeds') { opts.seeds = takeNumber(k, i, 1, { integer: true }); i++; }
    else if (k === '--error-seeds') { opts.errorSeeds = takeNumber(k, i, 1, { integer: true }); i++; }
    else if (k === '--study-hours') { opts.studyHours = takeNumber(k, i, 0.25); i++; }
    else if (k === '--study-winds') { opts.studyWinds = takeStudyWindsCsv(k, i); studyWindsExplicit = true; i++; }
    else if (k === '--study-temps') { opts.studyTemps = takeStudyTempsCsv(k, i); studyTempsExplicit = true; i++; }
    else if (k === '--study-fleets') { opts.studyFleets = takeStudyFleetsCsv(k, i); i++; }
    else if (k === '--pilot-profile') {
      opts.pilotProfile = takeValue(k, i);
      if (!VALID_PILOT_PROFILES.has(opts.pilotProfile)) {
        throw new Error(`Unknown --pilot-profile "${opts.pilotProfile}". Valid: ${PILOT_PROFILE_IDS.join(', ')}`);
      }
      pilotProfileExplicit = true;
      i++;
    }
    else if (k === '--include-pilot-arm') { opts.includePilotArm = true; includePilotArmExplicit = true; }
    else if (k === '--no-pilot-arm') { opts.includePilotArm = false; includePilotArmExplicit = true; }
    else if (k === '--error-profile') {
      opts.errorProfile = takeValue(k, i);
      if (!VALID_ERROR_PROFILES.has(opts.errorProfile)) {
        throw new Error(`Unknown --error-profile "${opts.errorProfile}". Valid: ${[...VALID_ERROR_PROFILES].join(', ')}`);
      }
      i++;
    }
    else if (k === '--include-error-arm') { opts.includeErrorArm = true; }
    else if (k === '--short-extend-pct') { opts.shortExtendPct = takeNumber(k, i, 0, { max: 100 }); i++; }
    else if (k === '--alt-wander-pct') { opts.altWanderPct = takeNumber(k, i, 0, { max: 100 }); i++; }
    else if (k === '--alt-wander-ft') { opts.altWanderFt = takeNumber(k, i, 0, { max: 500 }); i++; }
    else if (k === '--no-blind-spot') { opts.lowWingBlindSpot = false; }
    else if (k === '--no-tower-fly-through') { opts.towerFlyThroughStackedBreak = false; }
    else if (k === '--tower-check-ohb') { opts.towerCheckOhbForGrobSi = true; }
    else if (k === '--annex-j-radio') { opts.annexJRadio = true; annexJRadioExplicit = true; }
    else if (k === '--vhf-queue') { opts.vhfClearanceQueue = true; opts.annexJRadio = true; vhfQueueExplicit = true; annexJRadioExplicit = true; }
    else if (k === '--ground-departures') { opts.groundDepartures = true; groundDepsExplicit = true; }
    else if (k === '--astra-design') { opts.astraDesignPath = takeValue(k, i); i++; }
    else if (k === '--harvard-design') { opts.harvardDesignPath = takeValue(k, i); i++; }
    else if (k === '--policy-json') { opts.policyJsonPath = takeValue(k, i); i++; }
    else if (k === '--arrival-waves') {
      opts.arrivalWaves = String(takeValue(k, i)).trim().toLowerCase();
      if (!VALID_ARRIVAL_WAVES.has(opts.arrivalWaves)) {
        throw new Error(`Unknown --arrival-waves "${opts.arrivalWaves}". Valid: ${[...VALID_ARRIVAL_WAVES].join(', ')}`);
      }
      arrivalWavesExplicit = true;
      i++;
    }
    else if (k === '--formation-share') {
      const raw = String(takeValue(k, i)).trim();
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > 0.4) {
        throw new Error(`Invalid --formation-share "${raw}" (must be between 0 and 0.4).`);
      }
      opts.formationShare = normalizeFormationShare(v);
      formationShareExplicit = true;
      i++;
    }
    else if (k === '--pfl-mode') {
      opts.pflMode = takeValue(k, i);
      if (!VALID_PFL_MODES.has(opts.pflMode)) {
        throw new Error(`Unknown --pfl-mode "${opts.pflMode}". Valid: ${[...VALID_PFL_MODES].join(', ')}`);
      }
      pflModeExplicit = true;
      i++;
    }
    else if (k === '--duration-min') { opts.durationMin = takeNumber(k, i, 0.5); i++; }
    else if (k === '--matrix-duration-min') { opts.matrixDurationMin = takeNumber(k, i, 0.5); i++; }
    else if (k === '--matrix-h') { opts.matrixHarvards = takeCsvIntList(k, i, 0, 12); matrixHExplicit = true; i++; }
    else if (k === '--matrix-g') { opts.matrixGrobs = takeCsvIntList(k, i, 0, 12); matrixGExplicit = true; i++; }
    else if (k === '--matrix-repeats') { opts.matrixRepeats = takeNumber(k, i, 1, { integer: true }); i++; }
    else if (k === '--matrix-regime') {
      opts.matrixRegime = takeValue(k, i);
      if (!VALID_MATRIX_REGIMES.has(opts.matrixRegime)) {
        throw new Error(`Unknown --matrix-regime "${opts.matrixRegime}". Valid: ${[...VALID_MATRIX_REGIMES].join(', ')}`);
      }
      i++;
    }
    else if (k === '--warmup-min') { opts.warmupMin = takeNumber(k, i, 0); i++; }
    else if (k === '--pfl-runs') { opts.pflRuns = takeNumber(k, i, 0, { integer: true }); i++; }
    else if (k === '--temp-pairs') { opts.tempPairs = takeNumber(k, i, 0, { integer: true }); i++; }
    else if (k === '--base-seed') { opts.baseSeed = takeNumber(k, i, 0, { integer: true }); i++; }
    else if (k === '--workers') { opts.workers = takeNumber(k, i, 1, { integer: true }); i++; }
    else if (k === '--out') { opts.outDir = takeValue(k, i); i++; }
    else if (k === '--label') { opts.designLabel = takeValue(k, i); labelExplicit = true; i++; }
    else if (k === '--max-wall-sec') { opts.maxWallSec = takeNumber(k, i, 0); i++; }
    else if (k === '--harvards') { opts.harvards = takeNumber(k, i, 0, { integer: true }); harvardsExplicit = true; i++; }
    else if (k === '--grobs') { opts.grobs = takeNumber(k, i, 0, { integer: true }); grobsExplicit = true; i++; }
    else if (k === '--wind-mag') { opts.windMag = takeNumber(k, i, 0); i++; }
    else if (k === '--wind-kt') { opts.windKt = takeNumber(k, i, 0); i++; }
    else if (k === '--regime') { opts.regime = takeValue(k, i); i++; }
    else if (k === '--error-pct') { opts.errorPct = takeNumber(k, i, 0, { max: 100 }); opts.errorPctExplicit = true; i++; }
    else if (k === '--delay-sec') { opts.delaySec = takeNumber(k, i, 0); opts.delaySecExplicit = true; i++; }
    else if (k === '--procedures-only') { opts.proceduresOnly = true; }
    else if (k === '--seed-checkpoint') { opts.seedCheckpoint = takeValue(k, i); i++; }
    else if (k === '--skip-render') { opts.skipRender = true; }
    else if (k === '--skip-html') { opts.skipHtml = true; }
    else if (k === '--no-compact-gz') { opts.compactGz = false; }
    else if (k === '--no-bake-snapshots') { opts.bakeSnapshots = false; }
    else if (k === '--fresh') { opts.fresh = true; }
    else { throw new Error(`Unknown option: ${k} (run with --help for usage)`); }
  }

  if (opts.preset === 'realistic-day') {
    const legacyErrorRequested = opts.includeErrorArm || opts.errorProfile !== 'none';
    if (!pflModeExplicit) opts.pflMode = REALISTIC_CYMJ_DAY_PRESET.pflMode;
    if (!pilotProfileExplicit) {
      opts.pilotProfile = legacyErrorRequested ? 'ideal' : REALISTIC_CYMJ_DAY_PRESET.pilotProfile;
    }
    if (!includePilotArmExplicit) {
      opts.includePilotArm = legacyErrorRequested ? false : REALISTIC_CYMJ_DAY_PRESET.includePilotArm;
    }
    if (!annexJRadioExplicit) opts.annexJRadio = REALISTIC_CYMJ_DAY_PRESET.annexJRadio;
    if (!vhfQueueExplicit) {
      opts.vhfClearanceQueue = REALISTIC_CYMJ_DAY_PRESET.vhfClearanceQueue;
      opts.annexJRadio = opts.annexJRadio || opts.vhfClearanceQueue;
    }
    if (!groundDepsExplicit) opts.groundDepartures = REALISTIC_CYMJ_DAY_PRESET.groundDepartures;
    if (!arrivalWavesExplicit) opts.arrivalWaves = REALISTIC_CYMJ_DAY_PRESET.arrivalWaves;
    if (!formationShareExplicit) opts.formationShare = REALISTIC_CYMJ_DAY_PRESET.formationShare;
    if (!studyWindsExplicit) opts.studyWinds = [...REALISTIC_CYMJ_DAY_PRESET.studyWinds];
    if (!studyTempsExplicit) opts.studyTemps = [...REALISTIC_CYMJ_DAY_PRESET.studyTemps];
    if (!labelExplicit) opts.designLabel = 'realistic_day';
  }

  if (opts.includeErrorArm && opts.errorProfile !== 'none') {
    throw new Error(`Cannot combine --error-profile ${opts.errorProfile} with --include-error-arm (--include-error-arm already pairs baseline "none" with the "student" error arm)`);
  }
  if (opts.includePilotArm && (opts.includeErrorArm || opts.errorProfile !== 'none')) {
    throw new Error('Cannot combine --include-pilot-arm with --include-error-arm or --error-profile student (Pilot OODA profiles supersede TR-225 student error coins)');
  }
  if (isPilotProfileActive(opts.pilotProfile) && (opts.includeErrorArm || opts.errorProfile !== 'none')) {
    throw new Error(`Cannot combine active --pilot-profile ${opts.pilotProfile} with legacy --error-profile / --include-error-arm (Pilot OODA auto-zeros TR-225 error coins)`);
  }

  if (opts.preset === 'study-matrix' || opts.preset === 'realistic-day') {
    if (!matrixHExplicit) opts.matrixHarvards = [...MC_STUDY_AXES.harvards];
    if (!matrixGExplicit) opts.matrixGrobs = [...MC_STUDY_AXES.grobs];
    if (!opts.studyFleets && !matrixHExplicit && !matrixGExplicit && (harvardsExplicit || grobsExplicit)) {
      if (opts.harvards + opts.grobs <= 0) {
        throw new Error(`Cannot scope ${opts.preset} to 0H x 0G (--harvards + --grobs must be > 0)`);
      }
      opts.studyFleets = [[opts.harvards, opts.grobs]];
    }
  }

  if ((opts.preset === 'fleet-matrix' || opts.preset === 'study-matrix' || opts.preset === 'realistic-day' || opts.preset === 'all')
    && opts.matrixHarvards.every((h) => h === 0)
    && opts.matrixGrobs.every((g) => g === 0)) {
    throw new Error('Matrix axes cannot be solely 0H x 0G (specify at least one non-zero count via --matrix-h or --matrix-g)');
  }
  return opts;
}

function loadCheckpoint(ckptPath, validIds) {
  const byId = new Map();
  let priorWallSec = 0;
  if (!fs.existsSync(ckptPath)) return { byId, priorWallSec };
  const fd = fs.openSync(ckptPath, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  const processLine = (line) => {
    if (!line.trim()) return;
    try {
      const rec = JSON.parse(line);
      if (rec?.scenario?.scenarioId && validIds.has(rec.scenario.scenarioId)) {
        byId.set(rec.scenario.scenarioId, rec.result);
        priorWallSec += (rec.elapsedMs ?? 0) / 1000;
      }
    } catch {
      // Ignore any truncated trailing line from an interrupted run.
    }
  };
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const chunk = leftover + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split('\n');
      leftover = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    leftover += decoder.end();
    if (leftover) processLine(leftover);
  } finally {
    fs.closeSync(fd);
  }
  return { byId, priorWallSec };
}

/**
 * Lightweight resume scan for multi-batch --max-wall-sec runs: reads only completed scenarioIds without retaining
 * full event arrays in RAM until the final batch finishes and aggregates.
 */
function loadCheckpointIds(ckptPath, validIds) {
  const doneIds = new Set();
  if (!fs.existsSync(ckptPath)) return doneIds;
  const fd = fs.openSync(ckptPath, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  const idRe = /^\s*\{"scenario":\{"scenarioId":"([^"]+)"\}/;
  const processLine = (line) => {
    if (!line) return;
    const m = idRe.exec(line);
    if (m && validIds.has(m[1])) {
      // Verify line is complete JSON (ends with '}') so a truncated trailing line is re-run cleanly.
      const trimmed = line.trimEnd();
      if (trimmed.endsWith('}')) doneIds.add(m[1]);
      return;
    }
    try {
      const rec = JSON.parse(line);
      if (rec?.scenario?.scenarioId && validIds.has(rec.scenario.scenarioId)) doneIds.add(rec.scenario.scenarioId);
    } catch {
      // Ignore truncated trailing line.
    }
  };
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const chunk = leftover + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split('\n');
      leftover = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    leftover += decoder.end();
    if (leftover) processLine(leftover);
  } finally {
    fs.closeSync(fd);
  }
  return doneIds;
}

/**
 * Chunked streaming JSON writer for `.hotspot.json` datasets (Catch #14).
 * Streams `scenarios[]` and `events[]` in batches of `chunkSize` (default 2,000) via `fs.writeSync` so
 * 6,600-hr / 300k+ event campaigns never approach V8's maximum string length limit.
 */
export function writeDatasetJsonStreamed(filePath, dataset, chunkSize = 2000) {
  const step = Number.isInteger(chunkSize) && chunkSize >= 1 ? chunkSize : 2000;
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeSync(fd, '{', null, 'utf8');
    let firstKey = true;
    const writeArrayChunked = (arr) => {
      fs.writeSync(fd, '[', null, 'utf8');
      for (let i = 0; i < arr.length; i += step) {
        const end = Math.min(arr.length, i + step);
        const parts = new Array(end - i);
        for (let j = i; j < end; j++) parts[j - i] = JSON.stringify(arr[j]);
        if (i > 0) fs.writeSync(fd, ',', null, 'utf8');
        fs.writeSync(fd, parts.join(','), null, 'utf8');
      }
      fs.writeSync(fd, ']', null, 'utf8');
    };

    for (const key of Object.keys(dataset)) {
      if (key === 'events') continue;
      const val = dataset[key];
      if (val === undefined) continue;
      if (!firstKey) fs.writeSync(fd, ',', null, 'utf8');
      firstKey = false;
      fs.writeSync(fd, `${JSON.stringify(key)}:`, null, 'utf8');
      if (key === 'scenarios' && Array.isArray(val)) writeArrayChunked(val);
      else fs.writeSync(fd, JSON.stringify(val), null, 'utf8');
    }

    const events = Array.isArray(dataset.events) ? dataset.events : [];
    if (!firstKey) fs.writeSync(fd, ',', null, 'utf8');
    fs.writeSync(fd, '"events":', null, 'utf8');
    writeArrayChunked(events);
    fs.writeSync(fd, '}', null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Strips only scenario-derivable fields that `hotspot-worker.js` recomputes identically from `scenarios[ev.sIdx]` +
 * `maxTier`, preserving 100% of events, KPIs, KDEs, Deltas, and click-to-replay fidelity at ~3x smaller JSON size.
 */
function compactEventForWorker(ev) {
  const out = {
    sIdx: ev.sIdx,
    maxTier: ev.maxTier,
    primaryKind: ev.primaryKind,
    idA: ev.idA,
    idB: ev.idB,
    typeA: ev.typeA,
    typeB: ev.typeB,
    phaseA: ev.phaseA,
    phaseB: ev.phaseB,
    t: ev.t,
    tx: ev.tx,
    ty: ev.ty,
    tAlt: ev.tAlt,
    alongFt: ev.alongFt,
    crossFt: ev.crossFt,
  };
  if (ev.cause != null) out.cause = ev.cause;
  if (ev.rule != null) out.rule = ev.rule;
  if (ev.cpaT != null) out.cpaT = ev.cpaT;
  if (ev.cx != null) { out.cx = ev.cx; out.cy = ev.cy; out.cAlt = ev.cAlt; }
  if (ev.latFt != null) out.latFt = ev.latFt;
  if (ev.vertFt != null) out.vertFt = ev.vertFt;
  if (ev.hasTowerHitl) out.hasTowerHitl = true;
  if (Array.isArray(ev.towerHitlKinds) && ev.towerHitlKinds.length) out.towerHitlKinds = ev.towerHitlKinds;
  if (ev.hasRunwayBusy) out.hasRunwayBusy = true;
  if (ev.hasPilotError) out.hasPilotError = true;
  if (ev.nmac) out.nmac = true;
  if (ev.collision) out.collision = true;
  if (Boolean(ev.hasRoutineSpacing) !== (ev.maxTier === 0)) out.hasRoutineSpacing = Boolean(ev.hasRoutineSpacing);
  if (Boolean(ev.hasPilotAbort) !== (ev.maxTier === 1)) out.hasPilotAbort = Boolean(ev.hasPilotAbort);
  return out;
}

/**
 * Streams a 100% lossless browser-ready `.hotspot.json.gz` directly through `zlib.createGzip()` (drops only
 * precomputed KDE grids that `hotspot-worker.js` recomputes live, and scenario-derivable per-event duplicates).
 */
export async function writeCompactBrowserGzStreamed(gzPath, dataset, chunkSize = 2000) {
  const step = Number.isInteger(chunkSize) && chunkSize >= 1 ? chunkSize : 2000;
  const gzip = zlib.createGzip({ level: 9 });
  const out = fs.createWriteStream(gzPath);
  const done = pipeline(gzip, out);
  const write = (str) => new Promise((resolve, reject) => {
    if (gzip.write(str, 'utf8')) resolve();
    else gzip.once('drain', resolve).once('error', reject);
  });

  const events = Array.isArray(dataset.events) ? dataset.events : [];
  const scenarios = Array.isArray(dataset.scenarios) ? dataset.scenarios : [];
  const header = {
    schemaVersion: dataset.schemaVersion,
    generatedAt: dataset.generatedAt,
    meta: {
      ...(dataset.meta ?? {}),
      compactBrowserLossless: true,
      fullEventCount: events.length,
      retainedEventCount: events.length,
    },
  };

  try {
    const headStr = JSON.stringify(header);
    await write(`${headStr.slice(0, -1)},"scenarios":[`);
    for (let i = 0; i < scenarios.length; i += step) {
      const end = Math.min(scenarios.length, i + step);
      const parts = new Array(end - i);
      for (let j = i; j < end; j++) parts[j - i] = JSON.stringify(scenarios[j]);
      await write(`${i > 0 ? ',' : ''}${parts.join(',')}`);
    }
    await write('],"events":[');
    for (let i = 0; i < events.length; i += step) {
      const end = Math.min(events.length, i + step);
      const parts = new Array(end - i);
      for (let j = i; j < end; j++) parts[j - i] = JSON.stringify(compactEventForWorker(events[j]));
      await write(`${i > 0 ? ',' : ''}${parts.join(',')}`);
    }
    const snaps = dataset.replaySnapshots && typeof dataset.replaySnapshots === 'object' ? dataset.replaySnapshots : null;
    const snapKeys = snaps ? Object.keys(snaps) : [];
    if (snapKeys.length > 0) {
      await write('],"replaySnapshots":{');
      for (let i = 0; i < snapKeys.length; i++) {
        const k = snapKeys[i];
        await write(`${i > 0 ? ',' : ''}${JSON.stringify(k)}:${JSON.stringify(snaps[k])}`);
      }
      await write('}}');
    } else {
      await write(']}');
    }
    gzip.end();
    await done;
  } catch (err) {
    gzip.destroy();
    throw err;
  }
}

/**
 * Seeds a missing local `checkpoint.jsonl` from a portable `.jsonl` or `.jsonl.gz` file (pure Node zlib, works
 * identically on Windows, macOS, and Linux). No-ops if `ckptPath` already exists.
 */
async function seedCheckpointIfNeeded(ckptPath, seedPath) {
  if (!seedPath) return;
  const resolvedSeed = path.resolve(seedPath);
  if (!fs.existsSync(resolvedSeed)) {
    throw new Error(`--seed-checkpoint file not found: ${resolvedSeed}`);
  }
  if (fs.existsSync(ckptPath) && fs.statSync(ckptPath).size > 0) {
    console.log(`[MC] Local checkpoint already exists (${ckptPath}); skipping --seed-checkpoint.`);
    return;
  }
  const tmpPath = `${ckptPath}.seeding`;
  console.log(`[MC] Seeding checkpoint from ${resolvedSeed} -> ${ckptPath}...`);
  if (resolvedSeed.toLowerCase().endsWith('.gz')) {
    await pipeline(fs.createReadStream(resolvedSeed), zlib.createGunzip(), fs.createWriteStream(tmpPath));
  } else {
    fs.copyFileSync(resolvedSeed, tmpPath);
  }
  fs.renameSync(tmpPath, ckptPath);
}

async function runPool(pendingItems, totalCount, alreadyDone, numWorkers, ckptPath, maxWallSec) {
  const newlyDone = new Set();
  if (!pendingItems.length) {
    return { newlyDone, pausedForWallCap: false, batchWallSec: 0 };
  }
  let nextIdx = 0;
  let completedThisBatch = 0;
  let simSecThisBatch = 0;
  let inflight = 0;
  let stopping = false;
  let finished = false;
  const startMs = performance.now();
  const workerUrl = new URL('./worker.mjs', import.meta.url);
  const actualWorkers = Math.min(numWorkers, pendingItems.length);

  return new Promise((resolve, reject) => {
    let failed = false;
    const workers = [];

    const fail = (err) => {
      if (failed || finished) return;
      failed = true;
      for (const wk of workers) wk.terminate();
      reject(err);
    };

    const finish = () => {
      if (finished || failed) return;
      finished = true;
      Promise.all(workers.map((wk) => wk.terminate())).then(() => resolve({
        newlyDone,
        pausedForWallCap: stopping && (alreadyDone + completedThisBatch < totalCount),
        batchWallSec: (performance.now() - startMs) / 1000,
      }));
    };

    const dispatch = (w) => {
      if (failed || finished || stopping || nextIdx >= pendingItems.length) return;
      if (maxWallSec > 0 && (performance.now() - startMs) / 1000 >= maxWallSec) {
        stopping = true;
        return;
      }
      const item = pendingItems[nextIdx++];
      inflight++;
      w.postMessage({ type: 'run', index: item.index, spec: item.spec });
    };

    for (let i = 0; i < actualWorkers; i++) {
      const w = new Worker(workerUrl);
      workers.push(w);
      w.on('message', (msg) => {
        if (failed || finished) return;
        if (msg.type === 'error') {
          fail(new Error(`Scenario ${msg.scenarioId} failed:\n${msg.message}`));
          return;
        }
        if (msg.type === 'done') {
          inflight--;
          completedThisBatch++;
          simSecThisBatch += msg.result.scenario.durationSec ?? 0;
          const scenarioId = msg.result.scenario.scenarioId;
          newlyDone.add(scenarioId);
          fs.appendFileSync(ckptPath, JSON.stringify({
            scenario: { scenarioId },
            elapsedMs: msg.elapsedMs,
            result: msg.result,
          }) + '\n', 'utf8');

          const totalDone = alreadyDone + completedThisBatch;
          const elapsedSec = (performance.now() - startMs) / 1000;
          const ratePerSec = completedThisBatch / Math.max(0.001, elapsedSec);
          const etaSec = (totalCount - totalDone) / Math.max(1e-6, ratePerSec);
          const logEvery = totalCount <= 20 ? 1 : Math.max(5, Math.floor(totalCount / 30));
          if (completedThisBatch % logEvery === 0 || totalDone === totalCount || (maxWallSec > 0 && elapsedSec >= maxWallSec)) {
            const aggX = simSecThisBatch / Math.max(0.001, elapsedSec);
            console.log(`[MC] ${totalDone}/${totalCount} runs (${((totalDone / totalCount) * 100).toFixed(0)}%) | batch ${elapsedSec.toFixed(1)}s | ~${aggX.toFixed(0)}x real-time | ETA ${etaSec.toFixed(0)}s`);
          }

          if (maxWallSec > 0 && elapsedSec >= maxWallSec) stopping = true;

          if (!stopping && nextIdx < pendingItems.length) {
            dispatch(w);
          } else if (inflight === 0) {
            finish();
          }
        }
      });
      w.on('error', (err) => fail(err));
      w.on('exit', (code) => {
        if (!finished && !failed) {
          fail(new Error(`Worker exited unexpectedly with code ${code} while ${inflight} scenario(s) were inflight`));
        }
      });
      dispatch(w);
    }
  });
}

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenJsonKey(value, depth = 0) {
  if (depth > 16) return true;
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (hasForbiddenJsonKey(value[i], depth + 1)) return true;
    return false;
  }
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(k) || hasForbiddenJsonKey(value[k], depth + 1)) return true;
  }
  return false;
}

function loadVettedDesign(filePath, kind, flagName) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`${flagName} file not found: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (stat.size > MAX_FILE_CHARS) {
    throw new Error(`Rejected ${flagName} (${resolved}): file exceeds ${MAX_FILE_CHARS} byte safety limit.`);
  }
  const text = fs.readFileSync(resolved, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${flagName} (${resolved}): ${err?.message ?? err}`);
  }
  if (hasForbiddenJsonKey(raw)) {
    throw new Error(`Rejected ${flagName} (${resolved}): contains forbidden property name.`);
  }
  const fallbackName = path.basename(resolved, path.extname(resolved));
  const vetted = designFromText(text, fallbackName, kind);
  if (!vetted.ok) throw new Error(`Invalid ${flagName} (${resolved}): ${vetted.message}`);
  return vetted.design;
}

function loadNormalizedPolicy(filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`--policy-json file not found: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (stat.size > MAX_FILE_CHARS) {
    throw new Error(`Rejected --policy-json (${resolved}): file exceeds ${MAX_FILE_CHARS} byte safety limit.`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in --policy-json (${resolved}): ${err?.message ?? err}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid --policy-json (${resolved}): expected a JSON object.`);
  }
  if (hasForbiddenJsonKey(raw)) {
    throw new Error(`Rejected --policy-json (${resolved}): contains forbidden property name.`);
  }
  const norm = normalizePolicy(raw);
  return isDefaultPolicy(norm) ? null : norm;
}

function buildScenariosForOpts(opts, { astraDesign = null, harvardDesign = null, policy = null } = {}) {
  const durationSec = Math.round(opts.durationMin * 60);
  const matrixDurationSec = Math.round(opts.matrixDurationMin * 60);
  const warmupSec = Math.round(opts.warmupMin * 60);
  if (opts.preset === 'legacy') {
    return buildCampaign({
      seeds: opts.seeds,
      durationSec,
      warmupSec,
      pflRuns: opts.pflRuns,
      tempPairs: opts.tempPairs,
      baseSeed: opts.baseSeed,
      astraDesign,
      harvardDesign,
      policy,
      designLabel: opts.designLabel,
    });
  }
  if (opts.preset === 'study-matrix' || opts.preset === 'realistic-day') {
    const overrides = {
      lowWingBlindSpot: opts.lowWingBlindSpot,
      towerFlyThroughStackedBreak: opts.towerFlyThroughStackedBreak,
      towerCheckOhbForGrobSi: opts.towerCheckOhbForGrobSi,
    };
    if (opts.errorPctExplicit) overrides.perchAnywayShare = Math.min(1, Math.max(0, opts.errorPct / 100));
    if (opts.delaySecExplicit) overrides.reactionDelaySec = opts.delaySec;
    if (opts.shortExtendPct !== null) overrides.shortExtendShare = opts.shortExtendPct / 100;
    if (opts.altWanderPct !== null) overrides.altWanderShare = opts.altWanderPct / 100;
    if (opts.altWanderFt !== null) overrides.altWanderFt = opts.altWanderFt;
    const builder = opts.preset === 'realistic-day' ? buildRealisticDayCampaign : buildStudyMatrixCampaign;
    return builder({
      studyHours: opts.studyHours,
      durationSec,
      warmupSec,
      baseSeed: opts.baseSeed,
      harvards: opts.matrixHarvards,
      grobs: opts.matrixGrobs,
      fleetPairs: opts.studyFleets,
      winds: opts.studyWinds,
      studyTemps: opts.studyTemps,
      errorProfile: opts.errorProfile,
      includeErrorArm: opts.includeErrorArm,
      pilotProfile: opts.pilotProfile,
      includePilotArm: opts.includePilotArm,
      annexJRadio: opts.annexJRadio,
      vhfClearanceQueue: opts.vhfClearanceQueue,
      groundDepartures: opts.groundDepartures,
      arrivalWaves: opts.arrivalWaves,
      formationShare: opts.formationShare,
      overrides,
      pflMode: opts.pflMode,
      astraDesign,
      harvardDesign,
      policy,
      designLabel: opts.designLabel,
    });
  }
  if (opts.preset === 'single') {
    const tempEntries = opts.studyTemps
      ? opts.studyTemps.map((tId) => MC_STUDY_TEMPS[tId])
      : [MC_STUDY_TEMPS.std];
    const windEntries = opts.studyWinds
      ? opts.studyWinds.map((wId) => ({
          windBucket: wId,
          windFromMagDeg: MC_STUDY_WINDS[wId].windFromMagDeg,
          windKt: MC_STUDY_WINDS[wId].windKt,
        }))
      : [{ windBucket: 'custom', windFromMagDeg: opts.windMag, windKt: opts.windKt }];
    const pilotArms = opts.includePilotArm
      ? ['ideal', isPilotProfileActive(opts.pilotProfile) ? opts.pilotProfile : 'mixed_wing']
      : [opts.pilotProfile];
    const isExpanded = opts.includePilotArm || tempEntries.length > 1 || windEntries.length > 1;
    const specs = [];
    for (const tempEntry of tempEntries) {
      for (const windEntry of windEntries) {
        for (let armIdx = 0; armIdx < pilotArms.length; armIdx++) {
          const runPilot = pilotArms[armIdx];
          const pilotActive = isPilotProfileActive(runPilot);
          const track = opts.includePilotArm
            ? (armIdx === 0
              ? (opts.proceduresOnly ? 'study_tower_off' : 'study_tower_on')
              : (opts.proceduresOnly ? 'study_error_tower_off' : 'study_error_tower_on'))
            : 'single';
          const spec = buildSingleScenarioSpec({
            harvards: opts.harvards,
            grobs: opts.grobs,
            windFromMagDeg: windEntry.windFromMagDeg,
            windKt: windEntry.windKt,
            windBucket: windEntry.windBucket,
            regime: opts.regime,
            durationSec,
            warmupSec,
            seed: opts.baseSeed,
            fieldTempC: tempEntry.fieldTempC,
            errorProfile: opts.errorProfile,
            pilotProfile: runPilot,
            flyingDeviations: pilotActive,
            oodaPerception: pilotActive,
            annexJRadio: opts.annexJRadio,
            vhfClearanceQueue: opts.vhfClearanceQueue,
            groundDepartures: opts.groundDepartures,
            arrivalWaves: opts.arrivalWaves,
            formationShare: opts.formationShare,
            pilotSeed: opts.baseSeed,
            track,
            pflMode: opts.pflMode,
            ...(opts.errorPctExplicit ? { perchAnywayShare: Math.min(1, Math.max(0, opts.errorPct / 100)) } : {}),
            ...(opts.delaySecExplicit ? { reactionDelaySec: opts.delaySec } : {}),
            ...(opts.shortExtendPct !== null ? { shortExtendShare: opts.shortExtendPct / 100 } : {}),
            ...(opts.altWanderPct !== null ? { altWanderShare: opts.altWanderPct / 100 } : {}),
            ...(opts.altWanderFt !== null ? { altWanderFt: opts.altWanderFt } : {}),
            ...(opts.lowWingBlindSpot !== null ? { lowWingBlindSpot: opts.lowWingBlindSpot } : {}),
            ...(opts.towerFlyThroughStackedBreak !== null ? { towerFlyThroughStackedBreak: opts.towerFlyThroughStackedBreak } : {}),
            towerCheckOhbForGrobSi: opts.towerCheckOhbForGrobSi && !opts.proceduresOnly,
            proceduresOnly: opts.proceduresOnly,
            astraDesign,
            harvardDesign,
            policy,
            designLabel: opts.designLabel,
          });
          if (isExpanded) {
            spec.repeatIdx = 0;
            if (windEntry.windBucket !== 'custom') {
              const tPart = tempEntry.tempTag !== 'standard' ? `_t_${tempEntry.tempTag}` : '';
              const pPart = pilotActive ? `_${runPilot}_p1_d1o1` : '';
              const pfPart = opts.pflMode !== 'off' ? `_pfl_${opts.pflMode}` : '';
              const wvPart = opts.arrivalWaves && opts.arrivalWaves !== 'off' ? `_waves_${opts.arrivalWaves}` : '';
              const fmPart = formationShareIdSuffix(opts.formationShare);
              const rPart = `${opts.annexJRadio ? '_radio' : ''}${opts.vhfClearanceQueue ? '_vhfq' : ''}${opts.groundDepartures ? '_gdep' : ''}${wvPart}${fmPart}`;
              spec.scenarioId = `${opts.designLabel}_${track}_${opts.harvards}H_${opts.grobs}G_${windEntry.windBucket}${tPart}${pfPart}_s${opts.baseSeed}${pPart}${rPart}`;
            }
          }
          specs.push(spec);
        }
      }
    }
    return specs;
  }
  return buildRev2Campaign({
    preset: opts.preset,
    seeds: opts.seeds,
    errorSeeds: opts.errorSeeds,
    durationSec,
    matrixDurationSec,
    warmupSec,
    baseSeed: opts.baseSeed,
    matrixHarvards: opts.matrixHarvards,
    matrixGrobs: opts.matrixGrobs,
    matrixRepeats: opts.matrixRepeats,
    matrixRegime: opts.matrixRegime,
    pflMode: opts.pflMode,
    groundDepartures: opts.groundDepartures,
    arrivalWaves: opts.arrivalWaves,
    formationShare: opts.formationShare,
    astraDesign,
    harvardDesign,
    policy,
    designLabel: opts.designLabel,
  });
}

function resolvePythonBin() {
  for (const bin of ['python3', 'python']) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' });
      return bin;
    } catch { /* try next */ }
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const ckptPath = path.join(outDir, 'checkpoint.jsonl');
  if (opts.fresh && fs.existsSync(ckptPath)) fs.unlinkSync(ckptPath);
  if (opts.seedCheckpoint) await seedCheckpointIfNeeded(ckptPath, opts.seedCheckpoint);

  const astraDesign = loadVettedDesign(opts.astraDesignPath, GROB_DESIGNS, '--astra-design');
  const harvardDesign = loadVettedDesign(opts.harvardDesignPath, HARVARD_DESIGNS, '--harvard-design');
  const policy = loadNormalizedPolicy(opts.policyJsonPath);

  const scenarios = buildScenariosForOpts(opts, { astraDesign, harvardDesign, policy });
  const validIds = new Set(scenarios.map((s) => s.scenarioId));
  const doneIds = loadCheckpointIds(ckptPath, validIds);
  const pending = [];
  for (let i = 0; i < scenarios.length; i++) {
    if (!doneIds.has(scenarios[i].scenarioId)) pending.push({ index: i, spec: scenarios[i] });
  }

  const totalSimHrs = scenarios.reduce((s, sc) => s + sc.durationSec / 3600, 0);
  if (doneIds.size > 0) {
    console.log(`[MC] Resuming preset="${opts.preset}" (${opts.designLabel}): ${doneIds.size}/${scenarios.length} checkpointed, ${pending.length} remaining across ${opts.workers} worker(s) -> ${outDir}`);
  } else {
    console.log(`[MC] Starting preset="${opts.preset}" (${opts.designLabel}): ${scenarios.length} runs (${totalSimHrs.toFixed(1)} measured sim-hrs, ${opts.warmupMin} min warm-up) across ${opts.workers} worker(s) -> ${outDir}`);
  }

  let pausedForWallCap = false;
  if (pending.length > 0) {
    const out = await runPool(pending, scenarios.length, doneIds.size, opts.workers, ckptPath, opts.maxWallSec);
    for (const id of out.newlyDone.keys()) doneIds.add(id);
    pausedForWallCap = out.pausedForWallCap;
  }

  if (pausedForWallCap || doneIds.size < scenarios.length) {
    console.log(`[MC] Paused cleanly at ${doneIds.size}/${scenarios.length} runs (checkpoint saved to ${ckptPath}). Re-run the same command to resume.`);
    process.exit(0);
  }

  const { byId, priorWallSec } = loadCheckpoint(ckptPath, validIds);
  if (byId.size < scenarios.length) {
    console.log(`[MC] ${byId.size}/${scenarios.length} complete records verified in ${ckptPath}. Re-run to finish remaining ${scenarios.length - byId.size} run(s).`);
    process.exit(0);
  }

  const orderedResults = scenarios.map((sc) => byId.get(sc.scenarioId));
  const totalWallSec = Math.round((priorWallSec / Math.max(1, opts.workers)) * 10) / 10;
  console.log(`[MC] All ${scenarios.length} runs complete (~${totalWallSec}s wall time across ${opts.workers} workers). Aggregating...`);

  const dataset = aggregateCampaign(orderedResults, {
    designLabel: opts.designLabel,
    preset: opts.preset,
    seeds: opts.seeds,
    errorSeeds: opts.errorSeeds,
    ...(opts.preset === 'study-matrix' || opts.preset === 'realistic-day' ? {
      studyHours: opts.studyHours,
      studyWinds: opts.studyWinds ?? [...VALID_STUDY_WINDS],
      studyTemps: opts.studyTemps ?? ['std'],
      ...(opts.studyFleets ? { studyFleets: opts.studyFleets } : {}),
      errorProfile: opts.errorProfile,
      includeErrorArm: opts.includeErrorArm,
      pilotProfile: opts.pilotProfile,
      includePilotArm: opts.includePilotArm,
      lowWingBlindSpot: opts.lowWingBlindSpot,
      towerFlyThroughStackedBreak: opts.towerFlyThroughStackedBreak,
    } : {}),
    ...(opts.preset === 'single' && (isPilotProfileActive(opts.pilotProfile) || opts.includePilotArm) ? {
      pilotProfile: isPilotProfileActive(opts.pilotProfile) ? opts.pilotProfile : 'mixed_wing',
      includePilotArm: Boolean(opts.includePilotArm),
    } : {}),
    durationSec: Math.round(opts.durationMin * 60),
    matrixDurationSec: Math.round(opts.matrixDurationMin * 60),
    matrixHarvards: opts.matrixHarvards,
    matrixGrobs: opts.matrixGrobs,
    matrixRepeats: opts.matrixRepeats,
    matrixRegime: opts.matrixRegime,
    warmupSec: Math.round(opts.warmupMin * 60),
    ...(opts.pflMode && opts.pflMode !== 'off' ? { pflMode: opts.pflMode } : {}),
    ...(opts.annexJRadio || opts.vhfClearanceQueue ? { annexJRadio: true } : {}),
    ...(opts.vhfClearanceQueue ? { vhfClearanceQueue: true } : {}),
    ...(opts.groundDepartures ? { groundDepartures: true } : {}),
    ...(opts.arrivalWaves && opts.arrivalWaves !== 'off' ? { arrivalWaves: opts.arrivalWaves } : {}),
    ...(opts.formationShare > 0 ? { formationShare: opts.formationShare } : {}),
    ...(astraDesign ? { astraDesign } : {}),
    ...(harvardDesign ? { harvardDesign } : {}),
    ...(policy ? { policy } : {}),
    workers: opts.workers,
    wallTimeSec: totalWallSec,
  });

  if (opts.bakeSnapshots) {
    const tBake = performance.now();
    const baked = bakeReplaySnapshotsForDataset(dataset, {
      maxSnapshots: 64,
      includeCollisions: true,
      includeTopN: true,
      maxTopNClusters: 10,
      maxExamplesPerCluster: 1,
    });
    const bakedKeys = Object.keys(baked);
    if (bakedKeys.length > 0) {
      dataset.replaySnapshots = baked;
      const verified = bakedKeys.filter((k) => baked[k]?.verification?.status === 'verified').length;
      console.log(`[MC] Baked ${bakedKeys.length} root-cause replay snapshot(s) (${verified} CPA-verified) in ${((performance.now() - tBake) / 1000).toFixed(1)}s`);
    }
  }

  const jsonName = `${opts.designLabel}.hotspot.json`;
  const jsonPath = path.join(outDir, jsonName);
  writeDatasetJsonStreamed(jsonPath, dataset, 2000);
  console.log(`[MC] Wrote ${jsonPath} (${(fs.statSync(jsonPath).size / 1024 / 1024).toFixed(2)} MB, ${dataset.events.length} post-warmup encounters)`);

  if (opts.compactGz) {
    const gzPath = path.join(outDir, `${opts.designLabel}.hotspot.json.gz`);
    await writeCompactBrowserGzStreamed(gzPath, dataset, 2000);
    console.log(`[MC] Wrote 100% lossless browser dataset ${gzPath} (${(fs.statSync(gzPath).size / 1024 / 1024).toFixed(2)} MB gz, ${dataset.events.length} events)`);
  }

  const reportPath = path.join(outDir, 'report.md');
  const md = buildMarkdownReport(dataset);
  fs.writeFileSync(reportPath, md, 'utf8');
  console.log(`[MC] Wrote ${reportPath}`);

  if (!opts.skipRender) {
    const pyRenderer = path.join(__dirname, 'render-heatmaps.py');
    if (fs.existsSync(pyRenderer)) {
      const pyBin = resolvePythonBin();
      if (pyBin) {
        console.log(`[MC] Rendering PNG heat-map suite (${pyBin})...`);
        execFileSync(pyBin, [pyRenderer, jsonPath, path.join(outDir, 'charts')], { stdio: 'inherit' });
      } else {
        console.warn('[MC] Skipping PNG heat-map suite: neither python3 nor python found on PATH.');
      }
    }
    const htmlRenderer = path.join(__dirname, 'render-html.mjs');
    if (fs.existsSync(htmlRenderer)) {
      if (opts.skipHtml || dataset.events.length > 400_000) {
        console.log(`[MC] Skipping standalone HTML explorer (${opts.skipHtml ? '--skip-html' : `${dataset.events.length} events > 400k`}; load the .hotspot.json.gz in the Traffic Hot-Spot Workspace instead).`);
      } else {
        console.log('[MC] Rendering self-contained interactive HTML explorer...');
        execFileSync('node', [htmlRenderer, jsonPath, path.join(outDir, 'hotspot-explorer.html')], { stdio: 'inherit' });
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
