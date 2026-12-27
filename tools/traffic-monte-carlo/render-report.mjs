// Generates ranked Top-10 root-cause Markdown report (`report.md`) from a `.hotspot.json` v1 or v2 (Rev 2 / Rev 3) dataset.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FT_PER_NM } from '../../src/core/units.js';
import {
  TIER_LABELS,
  PREFERRED_TRACK_ORDER,
  ENVELOPE_WIND_BUCKETS,
  REGIME_ORDER,
  DENSITY_TIERS,
  formatTempBucketLabel as tempLabel,
  hitlCategoryLabel,
  summarizePhaseCFromTracks,
} from '../../src/modules/traffic/hotspot-schema.js';

const fmtReplayExtras = (ex) => {
  const parts = [];
  if (ex.tempTag && ex.tempTag !== 'standard') parts.push(`temp \`${ex.tempTag}\``);
  else if (Number.isFinite(ex.fieldTempC) && (ex.fieldTempC >= 25 || ex.fieldTempC <= -10)) {
    parts.push(`temp \`${ex.fieldTempC >= 25 ? 'hot' : 'cold'}\``);
  }
  if (ex.pilotProfile && ex.pilotProfile !== 'ideal') parts.push(`pilot \`${ex.pilotProfile}\``);
  if (ex.vhfClearanceQueue) parts.push('radio `vhfq`');
  else if (ex.annexJRadio) parts.push('radio `annexJ`');
  if (ex.pflMode && ex.pflMode !== 'off') parts.push(`pfl \`${ex.pflMode}\``);
  if (ex.groundDepartures) parts.push('alpha `gdep`');
  if (ex.arrivalWaves && ex.arrivalWaves !== 'off') parts.push(`waves \`${ex.arrivalWaves}\``);
  if ((ex.formationShare ?? 0) > 0) parts.push(`2-ship \`${Math.round(ex.formationShare * 100)}%\``);
  return parts.length ? `, ${parts.join(', ')}` : '';
};

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '0.00');
const fmtCI = (ci, d = 2) => (ci ? `${fmt(ci.rate, d)} [${fmt(ci.lo, d)}, ${fmt(ci.hi, d)}]` : '0.00');
const fmtDiffCI = (ci, d = 2) => {
  if (!ci || !ci.n) return 'n/a';
  const sgn = ci.mean > 0 ? '+' : '';
  return `${sgn}${fmt(ci.mean, d)} [${fmt(ci.lo, d)}, ${fmt(ci.hi, d)}] (n=${ci.n})`;
};

function fmtShift(cl) {
  const shiftCount = cl.shiftCount ?? 0;
  const shiftFt = cl.meanShiftFt ?? cl.meanTriggerToCpaFt ?? 0;
  if (!(shiftCount > 0)) return 'trigger-only';
  return `${shiftFt} ft (${fmt(shiftFt / FT_PER_NM, 2)} NM, n=${shiftCount})`;
}

function renderClusterTable(lines, title, list, { showPairRate = true } = {}) {
  lines.push(title);
  lines.push('');
  if (!list || !list.length) {
    lines.push('_No encounters in this slice._');
    lines.push('');
    return;
  }
  if (showPairRate) {
    lines.push('| # | Pilot Location (CYMJ 29L) | Alt Band (ft MSL) | Events (T3 / NMAC / HITL / Col) | Rate / hr (95% CI) | Rate / pair-hr | Dominant Mechanisms |');
    lines.push('|---:|---|---|---:|---:|---:|---|');
  } else {
    lines.push('| # | Pilot Location (CYMJ 29L) | Alt Band (ft MSL) | Events (T3 / NMAC / HITL / Col) | Rate / hr (95% CI) | Dominant Mechanisms |');
    lines.push('|---:|---|---|---:|---:|---|');
  }
  for (const cl of list) {
    const dom = (cl.dominantKinds ?? []).slice(0, 2).map((d) => `\`${d.key}\` (${d.pct}%)`).join(', ');
    const t3 = cl.tierCounts?.[3] ?? cl.redCount ?? 0;
    const nmac = cl.nmacCount ?? 0;
    const hitl = cl.towerHitlCount ?? 0;
    const col = cl.collisionCount ?? 0;
    const ci = `${fmt(cl.ratePerHr)} [${fmt(cl.ratePerHrCI95?.[0])}, ${fmt(cl.ratePerHrCI95?.[1])}]`;
    if (showPairRate) {
      lines.push(`| **#${cl.rank}** | ${cl.location} | ${cl.altRangeFt[0]}–${cl.altRangeFt[1]} | **${cl.count}** (${t3} T3 / ${nmac} NMAC / ${hitl} HITL / ${col}C) | ${ci} | ${fmt(cl.ratePerPairHr, 3)} | ${dom} |`);
    } else {
      lines.push(`| **#${cl.rank}** | ${cl.location} | ${cl.altRangeFt[0]}–${cl.altRangeFt[1]} | **${cl.count}** (${t3} T3 / ${nmac} NMAC / ${hitl} HITL / ${col}C) | ${ci} | ${dom} |`);
    }
  }
  lines.push('');
}

function renderStudyMatrixSection(lines, studyMatrix, clusters, meta = {}, scenarios = []) {
  const windIds = Object.keys(studyMatrix.winds ?? {});
  const windCount = windIds.length;
  const windLabel = (wId) => studyMatrix.winds?.[wId]?.label ?? wId;
  const windCountTag = windCount === 1 ? '1-Wind' : `${windCount || 3}-Wind`;
  const windStressHeading = windCount === 1
    ? `1-Wind (${windLabel(windIds[0])})`
    : `${windCount || 3}-Wind`;
  const hAxis = (studyMatrix.axes?.harvards ?? []).join(', ');
  const gAxis = (studyMatrix.axes?.grobs ?? []).join(', ');
  const tempIds = Array.isArray(studyMatrix.temps) && studyMatrix.temps.length ? studyMatrix.temps : ['standard'];
  const tempAxisStr = tempIds.map((t) => `\`${t}\` (${tempLabel(t)})`).join(' · ');
  const scmp = studyMatrix.comparisons ?? {};
  const pilotProfiles = Array.isArray(studyMatrix.pilotProfiles) && studyMatrix.pilotProfiles.length
    ? studyMatrix.pilotProfiles
    : ['ideal'];
  const activePilots = pilotProfiles.filter((p) => p && p !== 'ideal');
  const pflModes = Array.isArray(studyMatrix.pflModes) && studyMatrix.pflModes.length
    ? studyMatrix.pflModes
    : (meta?.pflMode && meta.pflMode !== 'off' ? [meta.pflMode] : ['off']);
  const activePfls = pflModes.filter((m) => m && m !== 'off');
  const armDesc = studyMatrix.hasErrorArm
    ? (scmp.errorOnMinusOff?.armKind === 'pilot_profile'
      ? `**Paired Pilot OODA Arm:** \`${(scmp.errorOnMinusOff.activePilotProfiles ?? activePilots).join(', ') || 'mixed_wing'}\` vs \`ideal\``
      : '**Paired Student Error Arm:** Included (`4H×4G`, `8H×4G`)')
    : (activePilots.length
      ? `**Pilot OODA Profile:** \`${activePilots.join(', ')}\``
      : '**Paired Student Error Arm:** Not run');
  const pflDesc = activePfls.length ? ` | **PFL:** \`${activePfls.join(', ')}\`` : '';
  const waveModes = Array.isArray(studyMatrix.arrivalWavesModes) && studyMatrix.arrivalWavesModes.length
    ? studyMatrix.arrivalWavesModes
    : (meta?.arrivalWaves && meta.arrivalWaves !== 'off' ? [meta.arrivalWaves] : ['off']);
  const activeWaves = waveModes.filter((m) => m && m !== 'off');
  const waveDesc = activeWaves.length ? ` | **Arrival Waves:** \`${activeWaves.join(', ')}\`` : '';
  const formShares = Array.isArray(studyMatrix.formationShares) && studyMatrix.formationShares.length
    ? studyMatrix.formationShares
    : ((meta?.formationShare ?? 0) > 0 ? [meta.formationShare] : [0]);
  const activeForms = formShares.filter((v) => Number(v) > 0);
  const formDesc = activeForms.length ? ` | **2-Ship CT-156:** \`${activeForms.map((v) => `${Math.round(Number(v) * 100)}%`).join(', ')}\`` : '';
  const hasVhfQueue = Boolean(meta?.vhfClearanceQueue || scenarios?.some((s) => s.vhfClearanceQueue));
  const hasAnnexJ = hasVhfQueue || Boolean(meta?.annexJRadio || scenarios?.some((s) => s.annexJRadio));
  const radioDesc = hasVhfQueue ? ' | **CH 3 Radio:** `annexJ + queue`' : (hasAnnexJ ? ' | **CH 3 Radio:** `annexJ`' : '');
  const hasGroundDeps = Boolean(meta?.groundDepartures || scenarios?.some((s) => s.groundDepartures));
  const groundDesc = hasGroundDeps ? ' | **Ground Deps:** `Alpha FIFO`' : '';

  lines.push(`## Rev 3 Study Matrix Summary (${windCountTag} × Tower ON/OFF Paired Analysis)`);
  lines.push('');
  lines.push(`> **Axes:** Harvards \`[${hAxis}]\` × Grobs \`[${gAxis}]\` | **Winds:** ${windIds.map((w) => `\`${w}\` (${windLabel(w)})`).join(' · ')} | **Temps:** ${tempAxisStr} | ${armDesc}${pflDesc}${radioDesc}${groundDesc}${waveDesc}${formDesc}`);
  lines.push('');

  // A. Wind Stress: Tower ON vs Tower OFF (control-matched mixed fleet G > 0)
  lines.push(`### ${windStressHeading} Stress: \`Tower ON\` vs \`Tower OFF\` (Control-Matched Mixed Fleet \`G > 0\`)`);
  lines.push('');
  lines.push('| Wind | Mode | Runs | Sim Hrs | Landings / hr | Green Routine (Spacing / RwyBusy) / hr | Yellow Breakouts / hr | Purple HITL (2a / 2b) / hr | Red Tier 3 / hr (95% CI) | Aviation NMAC / hr (95% CI) | Collisions |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const wId of windIds) {
    for (const mode of ['on', 'off']) {
      const s = studyMatrix.byWindAndTower?.[`${wId}_${mode}`];
      if (!s || !s.runs) continue;
      const modeTag = mode === 'on' ? 'Tower ON' : 'Tower OFF';
      const greenCell = `${fmt(s.routineSmmPerHr?.rate)} (${fmt(s.routineSpacingPerHr?.rate)} / ${fmt(s.routineRunwayBusyPerHr?.rate)})`;
      const hitl2aRate = s.hours > 0 ? (s.towerHitl2aCount ?? 0) / s.hours : 0;
      const hitl2bRate = s.hours > 0 ? (s.towerHitl2bCount ?? 0) / s.hours : 0;
      const hitlCell = `${fmt(s.towerHitlPerHr?.rate)} (${fmt(hitl2aRate)} / ${fmt(hitl2bRate)})`;
      lines.push(`| ${windLabel(wId)} | **${modeTag}** | ${s.runs} | ${fmt(s.hours, 1)} | ${fmt(s.landingsPerHr, 1)} | ${greenCell} | ${fmt(s.pilotAbortPerHr?.rate)} | ${hitlCell} | ${fmtCI(s.nmacCriticalPerHr)} | ${fmtCI(s.nmacPerHr)} | ${s.collisionCount ?? 0} |`);
    }
  }
  lines.push('');

  // B1. Paired Tower ON - OFF
  if (scmp.towerOnMinusOff?.overall?.pairedSeeds) {
    lines.push('### Paired `Tower ON − Tower OFF` Deltas (95% Student-t CIs, Common Random Numbers)');
    lines.push('');
    lines.push('| Scope | Paired Seeds | Red Tier 3 / hr | Aviation NMAC / hr | Purple HITL / hr | Yellow Breakouts / hr | Green Spacing / hr | Green RwyBusy / hr | Landings / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    const overallLabel = windCount === 1
      ? `**Overall (${windLabel(windIds[0])})**`
      : (windCount === 3 || windCount === 0 ? '**Overall (All 3 Winds)**' : `**Overall (All ${windCount} Winds)**`);
    const rows = windCount === 1
      ? [[overallLabel, scmp.towerOnMinusOff.overall]]
      : [
          [overallLabel, scmp.towerOnMinusOff.overall],
          ...windIds.map((wId) => [windLabel(wId), scmp.towerOnMinusOff.byWind?.[wId]]),
        ];
    for (const [label, d] of rows) {
      if (!d || !d.pairedSeeds) continue;
      lines.push(`| ${label} | ${d.pairedSeeds} | ${fmtDiffCI(d.nmacCriticalPerHr)} | ${fmtDiffCI(d.nmacPerHr)} | ${fmtDiffCI(d.towerHitlPerHr)} | ${fmtDiffCI(d.pilotAbortPerHr)} | ${fmtDiffCI(d.routineSpacingPerHr)} | ${fmtDiffCI(d.routineRunwayBusyPerHr)} | ${fmtDiffCI(d.landingsPerHr)} |`);
    }
    lines.push('');
  }

  // B2. Paired Wind Contrasts (RXW - HW & LXW - HW)
  const hasRxw = Boolean(scmp.rxwMinusHw?.overall?.pairedSeeds);
  const hasLxw = Boolean(scmp.lxwMinusHw?.overall?.pairedSeeds);
  if (hasRxw || hasLxw) {
    const contrastParts = [];
    if (hasRxw) contrastParts.push('`RXW 019°M/25 − HW 289°M/10`');
    if (hasLxw) contrastParts.push('`LXW 199°M/25 − HW 289°M/10`');
    lines.push(`### Paired Crosswind Stress: ${contrastParts.join(' & ')} (95% Student-t CIs)`);
    lines.push('');
    lines.push('| Contrast | Paired Seeds | Red Tier 3 / hr | Aviation NMAC / hr | Purple HITL / hr | Yellow Breakouts / hr | Green Routine / hr | Landings / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    const windRows = [
      ['**RXW − HW (Overall)**', scmp.rxwMinusHw?.overall],
      ['RXW − HW (Tower ON)', scmp.rxwMinusHw?.byTowerMode?.on],
      ['RXW − HW (Tower OFF)', scmp.rxwMinusHw?.byTowerMode?.off],
      ['**LXW − HW (Overall)**', scmp.lxwMinusHw?.overall],
      ['LXW − HW (Tower ON)', scmp.lxwMinusHw?.byTowerMode?.on],
      ['LXW − HW (Tower OFF)', scmp.lxwMinusHw?.byTowerMode?.off],
    ];
    for (const [label, d] of windRows) {
      if (!d || !d.pairedSeeds) continue;
      lines.push(`| ${label} | ${d.pairedSeeds} | ${fmtDiffCI(d.nmacCriticalPerHr)} | ${fmtDiffCI(d.nmacPerHr)} | ${fmtDiffCI(d.towerHitlPerHr)} | ${fmtDiffCI(d.pilotAbortPerHr)} | ${fmtDiffCI(d.routineSmmPerHr)} | ${fmtDiffCI(d.landingsPerHr)} |`);
    }
    lines.push('');
  }

  // B3. Paired Student Error or Pilot OODA ON - OFF
  if (scmp.errorOnMinusOff?.overall?.pairedSeeds) {
    const isPilotArm = scmp.errorOnMinusOff.armKind === 'pilot_profile';
    const armProfiles = (scmp.errorOnMinusOff.activePilotProfiles ?? []).join(', ') || 'mixed_wing';
    const errHeading = isPilotArm
      ? `### Paired Pilot OODA (\`${armProfiles}\` − \`ideal\`, est., 95% Student-t CIs)`
      : '### Paired Student Error (`student` − `none`, est., 95% Student-t CIs)';
    lines.push(errHeading);
    lines.push('');
    lines.push('| Scope | Paired Seeds | Red Tier 3 / hr | Aviation NMAC / hr | Purple HITL / hr | Yellow Breakouts / hr | Green Routine / hr | Landings / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    const errRows = [
      [isPilotArm ? '**Overall (Pilot Arm)**' : '**Overall (Error Arm)**', scmp.errorOnMinusOff.overall],
      ['Tower ON', scmp.errorOnMinusOff.byTowerMode?.on],
      ['Tower OFF', scmp.errorOnMinusOff.byTowerMode?.off],
      ...windIds.map((wId) => [windLabel(wId), scmp.errorOnMinusOff.byWind?.[wId]]),
      ...(tempIds.length > 1 ? tempIds.map((tId) => [tempLabel(tId), scmp.errorOnMinusOff.byTemp?.[tId]]) : []),
    ];
    for (const [label, d] of errRows) {
      if (!d || !d.pairedSeeds) continue;
      lines.push(`| ${label} | ${d.pairedSeeds} | ${fmtDiffCI(d.nmacCriticalPerHr)} | ${fmtDiffCI(d.nmacPerHr)} | ${fmtDiffCI(d.towerHitlPerHr)} | ${fmtDiffCI(d.pilotAbortPerHr)} | ${fmtDiffCI(d.routineSmmPerHr)} | ${fmtDiffCI(d.landingsPerHr)} |`);
    }
    lines.push('');
  }

  // B4. Paired Mixed Fleet minus Harvards-Only control (per mix)
  const mixEntries = Object.entries(scmp.mixedMinusHarvardOnly?.byFleetMix ?? {}).filter(([, d]) => d?.pairedSeeds > 0);
  if (mixEntries.length) {
    lines.push('### Paired Mixed Fleet minus Harvards-Only Control (`H × G` − `H × 0G`, Tower ON, 95% Student-t CIs)');
    lines.push('');
    lines.push('| Fleet Mix vs `H × 0G` | Paired Seeds | Red Tier 3 / hr | Aviation NMAC / hr | Purple HITL / hr | Yellow Breakouts / hr | Landings / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const [mixKey, d] of mixEntries) {
      lines.push(`| \`${mixKey}\` | ${d.pairedSeeds} | ${fmtDiffCI(d.nmacCriticalPerHr)} | ${fmtDiffCI(d.nmacPerHr)} | ${fmtDiffCI(d.towerHitlPerHr)} | ${fmtDiffCI(d.pilotAbortPerHr)} | ${fmtDiffCI(d.landingsPerHr)} |`);
    }
    lines.push('');
  }

  // B5. Seasonal Field Temperature Slices & Paired Contrasts (when Hot/Cold present or multi-temp)
  const hasHotContrast = Boolean(scmp.hotMinusStd?.overall?.pairedSeeds);
  const hasColdContrast = Boolean(scmp.coldMinusStd?.overall?.pairedSeeds);
  if (tempIds.length > 1 || tempIds[0] !== 'standard' || hasHotContrast || hasColdContrast) {
    lines.push('### Seasonal Temperature Stress (`Std 11.3°C` / `Hot +30°C` / `Cold −30°C`)');
    lines.push('');
    if (studyMatrix.byTemp && Object.keys(studyMatrix.byTemp).length) {
      lines.push('| Field Temp | Runs | Sim Hrs | Landings / hr | Green Routine / hr | Yellow Breakouts / hr | Purple HITL / hr | Red Tier 3 / hr (95% CI) | Aviation NMAC / hr (95% CI) | Collisions |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const tId of tempIds) {
        const ts = studyMatrix.byTemp[tId];
        if (!ts || !ts.runs) continue;
        lines.push(`| **${tempLabel(tId)}** | ${ts.runs} | ${fmt(ts.hours, 1)} | ${fmt(ts.landingsPerHr, 1)} | ${fmt(ts.routineSmmPerHr?.rate)} | ${fmt(ts.pilotAbortPerHr?.rate)} | ${fmt(ts.towerHitlPerHr?.rate)} | ${fmtCI(ts.nmacCriticalPerHr)} | ${fmtCI(ts.nmacPerHr)} | ${ts.collisionCount ?? 0} |`);
      }
      lines.push('');
    }
    if (hasHotContrast || hasColdContrast) {
      lines.push('| Paired Temp Contrast (CRN Baseline) | Paired Seeds | Red Tier 3 / hr | Aviation NMAC / hr | Purple HITL / hr | Yellow Breakouts / hr | Landings / hr |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|');
      const tempContrastRows = [
        ['**Hot (+30°C) − Std (Overall)**', scmp.hotMinusStd?.overall],
        ['Hot (+30°C) − Std (Tower ON)', scmp.hotMinusStd?.byTowerMode?.on],
        ['Hot (+30°C) − Std (Tower OFF)', scmp.hotMinusStd?.byTowerMode?.off],
        ['**Cold (−30°C) − Std (Overall)**', scmp.coldMinusStd?.overall],
        ['Cold (−30°C) − Std (Tower ON)', scmp.coldMinusStd?.byTowerMode?.on],
        ['Cold (−30°C) − Std (Tower OFF)', scmp.coldMinusStd?.byTowerMode?.off],
      ];
      for (const [label, d] of tempContrastRows) {
        if (!d || !d.pairedSeeds) continue;
        lines.push(`| ${label} | ${d.pairedSeeds} | ${fmtDiffCI(d.nmacCriticalPerHr)} | ${fmtDiffCI(d.nmacPerHr)} | ${fmtDiffCI(d.towerHitlPerHr)} | ${fmtDiffCI(d.pilotAbortPerHr)} | ${fmtDiffCI(d.landingsPerHr)} |`);
      }
      lines.push('');
    }
  }

  // C. Top-8 study_tower_on_all Hot Spots with Trigger -> CPA Shift Distances & Replay Handles
  const top8 = (clusters?.study_tower_on_all ?? []).slice(0, 8);
  if (top8.length) {
    lines.push('### Top-8 `study_tower_on_all` 3D Hot Spots (Trigger → CPA Migration & Replay Handles)');
    lines.push('');
    lines.push('| # | Pilot Location (CYMJ 29L) | Dominant Tier | Alt Band (ft MSL) | Events (T3 / NMAC / HITL / Col) | Rate / hr (95% CI) | Trigger → CPA Shift | Dominant Mechanisms |');
    lines.push('|---:|---|---|---|---:|---:|---:|---|');
    for (const cl of top8) {
      const dom = (cl.dominantKinds ?? []).slice(0, 2).map((d) => `\`${d.key}\` (${d.pct}%)`).join(', ');
      const t3 = cl.tierCounts?.[3] ?? cl.redCount ?? 0;
      const nmac = cl.nmacCount ?? 0;
      const hitl = cl.towerHitlCount ?? 0;
      const col = cl.collisionCount ?? 0;
      const ci = `${fmt(cl.ratePerHr)} [${fmt(cl.ratePerHrCI95?.[0])}, ${fmt(cl.ratePerHrCI95?.[1])}]`;
      const tierTag = TIER_LABELS[cl.dominantTier ?? 1] ?? 'T1 Yellow';
      lines.push(`| **#${cl.rank}** | ${cl.location} | ${tierTag} | ${cl.altRangeFt[0]}–${cl.altRangeFt[1]} | **${cl.count}** (${t3} T3 / ${nmac} NMAC / ${hitl} HITL / ${col}C) | ${ci} | ${fmtShift(cl)} | ${dom} |`);
    }
    lines.push('');
    lines.push('#### Top-8 Replay Handles (`study_tower_on_all`)');
    lines.push('');
    for (const cl of top8) {
      const ex = cl.replayExamples?.[0];
      if (!ex) continue;
      lines.push(`- **#${cl.rank} (${cl.location}, ${TIER_LABELS[cl.dominantTier ?? 1]}, shift ${fmtShift(cl)}):** \`${ex.scenarioId}\` (seed \`${ex.seed}\`, ${ex.harvards}H × ${ex.grobs}G, \`${ex.regime}\`, wind \`${String(ex.windFromMagDeg ?? 289).padStart(3, '0')}M/${ex.windKt}kt\`, tower \`${ex.towerMode ?? (ex.proceduresOnly ? 'off' : 'on')}\`, error \`${ex.errorProfile ?? 'none'}\`, blindSpot \`${Boolean(ex.lowWingBlindSpot)}\`, flyThru \`${Boolean(ex.towerFlyThroughStackedBreak)}\`${fmtReplayExtras(ex)}) at \`t=${ex.tTriggerSec}s\` — \`${ex.idA} (${ex.typeA})\` vs \`${ex.idB} (${ex.typeB})\` [\`${ex.primaryKind}\`, min \`${ex.minLatFt ?? '?'} ft\` lat / \`${ex.minVertFt ?? '?'} ft\` vert].`);
    }
    lines.push('');
  }
}

export function buildMarkdownReport(data) {
  const { meta, summary, clusters, fleetMatrix, studyMatrix } = data;
  const isV2 = (data.schemaVersion ?? 1) >= 2;
  const lines = [];

  lines.push(`# Moose Jaw (CYMJ) Runway 29L — Traffic Pattern Hot-Spot Analysis (${meta.designLabel ?? 'rev2'})`);
  lines.push('');
  const presetLabel = meta.preset === 'realistic-day'
    ? '**Realistic CYMJ Day** (`realistic-day`)'
    : `\`${meta.preset ?? 'legacy'}\``;
  lines.push(`> **Generated:** ${data.generatedAt} | **Schema:** v${data.schemaVersion ?? 1} | **Preset:** ${presetLabel} | **Total Runs:** ${meta.totalRuns} | **Measured Sim-Hours:** ${fmt(meta.totalMeasuredHours, 1)} hr`);
  if (meta.wallTimeSec) {
    lines.push(`> **Compute:** ${fmt(meta.wallTimeSec, 1)} s wall time (${meta.workers ?? '?'} workers, ~${fmt((meta.totalMeasuredHours * 3600) / Math.max(1, meta.wallTimeSec), 1)}x aggregate real time)`);
  }
  const scHasVhfQueue = Boolean(meta.vhfClearanceQueue || data.scenarios?.some((s) => s.vhfClearanceQueue));
  const scHasAnnexJ = scHasVhfQueue || Boolean(meta.annexJRadio || data.scenarios?.some((s) => s.annexJRadio));
  const scHasGroundDeps = Boolean(meta.groundDepartures || data.scenarios?.some((s) => s.groundDepartures));
  const hasNonDefaultOps = Boolean(
    meta.preset === 'realistic-day'
    || (meta.pilotProfile && meta.pilotProfile !== 'ideal')
    || meta.includePilotArm
    || scHasAnnexJ
    || scHasVhfQueue
    || scHasGroundDeps
    || (meta.arrivalWaves && meta.arrivalWaves !== 'off')
    || (meta.formationShare ?? 0) > 0
    || (meta.pflMode && meta.pflMode !== 'off')
    || (studyMatrix?.temps && (studyMatrix.temps.length > 1 || studyMatrix.temps[0] !== 'standard'))
    || studyMatrix?.pilotProfiles?.some((p) => p && p !== 'ideal')
    || studyMatrix?.arrivalWavesModes?.some((m) => m && m !== 'off')
    || studyMatrix?.formationShares?.some((v) => Number(v) > 0),
  );
  if (hasNonDefaultOps) {
    const opsParts = [];
    const opsPilots = studyMatrix?.pilotProfiles?.length
      ? studyMatrix.pilotProfiles.join(', ')
      : (meta.includePilotArm ? `ideal + ${meta.pilotProfile ?? 'mixed_wing'}` : (meta.pilotProfile ?? 'ideal'));
    opsParts.push(`**Pilot OODA:** \`${opsPilots}\``);
    if (scHasVhfQueue) opsParts.push('**CH 3 Radio:** `annexJ + queue`');
    else if (scHasAnnexJ) opsParts.push('**CH 3 Radio:** `annexJ`');
    const opsTemps = studyMatrix?.temps?.length ? studyMatrix.temps.map(tempLabel).join(', ') : tempLabel('standard');
    opsParts.push(`**Temps:** ${opsTemps}`);
    const opsPfl = studyMatrix?.pflModes?.some((m) => m !== 'off')
      ? studyMatrix.pflModes.filter((m) => m !== 'off').join(', ')
      : (meta.pflMode && meta.pflMode !== 'off' ? meta.pflMode : 'off');
    opsParts.push(`**PFL:** \`${opsPfl}\``);
    if (scHasGroundDeps) opsParts.push('**Ground Deps:** `Alpha FIFO`');
    const opsWaves = studyMatrix?.arrivalWavesModes?.some((m) => m !== 'off')
      ? studyMatrix.arrivalWavesModes.filter((m) => m !== 'off').join(', ')
      : (meta.arrivalWaves && meta.arrivalWaves !== 'off' ? meta.arrivalWaves : null);
    if (opsWaves) opsParts.push(`**Arrival Waves:** \`${opsWaves}\``);
    const opsForms = studyMatrix?.formationShares?.some((v) => Number(v) > 0)
      ? studyMatrix.formationShares.filter((v) => Number(v) > 0).map((v) => `${Math.round(Number(v) * 100)}%`).join(', ')
      : ((meta.formationShare ?? 0) > 0 ? `${Math.round(meta.formationShare * 100)}%` : null);
    if (opsForms) opsParts.push(`**2-Ship CT-156:** \`${opsForms}\``);
    lines.push(`> **Operations:** ${opsParts.join(' | ')}`);
  }

  // Combined Phase C operational KPI header summary (omitted cleanly when all counts/rates are 0/OFF).
  const trackVals = Object.values(summary.byTrack ?? {});
  const pc = summary.phaseC ?? summarizePhaseCFromTracks(trackVals);
  const phaseCKpiParts = [];
  if ((pc.groundDepartureCount ?? 0) > 0) {
    phaseCKpiParts.push(
      `Ground Deps: **${pc.groundDepartureCount}** (${fmt(pc.groundDeparturesPerHr, 1)}/hr · Hold Mean/Max ${fmt(pc.holdShortMeanWaitSec, 1)}/${fmt(pc.holdShortMaxWaitSec, 1)} s · LUAW ${pc.lineUpWaitCount ?? 0})`,
    );
  }
  if ((pc.waveCount ?? 0) > 0) {
    phaseCKpiParts.push(`Waves: **${pc.waveCount}** (${fmt(pc.wavesPerHr, 2)}/hr · ${pc.waveAircraftCount ?? 0} acft)`);
  }
  if ((pc.formationPairCount ?? 0) > 0) {
    phaseCKpiParts.push(`2-Ships: **${pc.formationPairCount}** (${fmt(pc.formationPairsPerHr, 2)}/hr)`);
  }
  if ((pc.commsBusyPct ?? 0) > 0) {
    phaseCKpiParts.push(`CH 3 Busy: **${fmt(pc.commsBusyPct, 1)}%**`);
  }
  if ((pc.pflCount ?? 0) > 0) {
    phaseCKpiParts.push(`PFLs: **${pc.pflCount}** (${fmt(pc.pflPerHr, 2)}/hr)`);
  }
  if (phaseCKpiParts.length > 0) {
    lines.push(`> **Phase C Ops Summary:** ${phaseCKpiParts.join(' | ')}`);
  }
  lines.push('');

  // 1. Track Comparison Table (4-tier + NMAC + Tower HITL + Throughput in v2, backward-compatible with v1)
  lines.push('## 1. Track Comparison (4-Tier Taxonomy, Aviation NMAC & Tower HITL)');
  lines.push('');
  const presentTracks = Object.keys(summary.byTrack ?? {});
  const orderedTracks = [
    ...PREFERRED_TRACK_ORDER.filter((tr) => presentTracks.includes(tr)),
    ...presentTracks.filter((tr) => !PREFERRED_TRACK_ORDER.includes(tr)),
  ];

  if (isV2) {
    lines.push('| Track | Runs | Sim Hrs | Realized H / G | Landings / hr | Tier 0 Routine / hr | Tier 1 Breakouts / hr | Tower HITL (All) / hr (95% CI) | Tier 3 Critical / hr (95% CI) | Aviation NMAC / hr (95% CI) | Collisions |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const tr of orderedTracks) {
      const s = summary.byTrack?.[tr];
      if (!s || !s.runs) continue;
      const tp = s.throughput ?? {};
      const ti = s.tiers ?? {};
      const orth = s.orthogonal ?? {};
      lines.push(`| \`${tr}\` | ${s.runs} | ${fmt(s.hours, 1)} | ${fmt(tp.realizedH, 1)}H / ${fmt(tp.realizedG, 1)}G | ${fmt(tp.landingsPerHr, 1)} | ${fmt(ti.routine_smm?.perHr?.rate)} | ${fmt(ti.pilot_abort?.perHr?.rate)} | ${fmtCI(orth.towerHitl?.perHr)} | ${fmtCI(ti.nmac_critical?.perHr)} | ${fmtCI(orth.nmac?.perHr)} | ${s.all.collisions} |`);
    }
    lines.push('');
    const radioTracks = orderedTracks.filter((tr) => {
      const pc = summary.byTrack?.[tr]?.pilotComms;
      return pc && (pc.commsBusyPct > 0 || pc.steppedOnPerHr > 0 || pc.meanQueueWaitSec > 0 || pc.maxQueueWaitSec > 0 || pc.unseqFlyThroughs > 0 || pc.unclearedGoArounds > 0 || pc.pflDelays > 0);
    });
    if (radioTracks.length) {
      lines.push('### CH 3 VHF Saturation & Queue KPIs');
      lines.push('');
      lines.push('| Track | Busy % | Stepped-on / hr | Mean Wait (s) | Max Wait (s) | Closed Ext / hr | Closed Unable / hr | Unseq F/T | Uncleared G/A | PFL Delays |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const tr of radioTracks) {
        const pc = summary.byTrack[tr].pilotComms;
        lines.push(`| \`${tr}\` | ${fmt(pc.commsBusyPct, 1)}% | ${fmt(pc.steppedOnPerHr)} | ${fmt(pc.meanQueueWaitSec)} | ${fmt(pc.maxQueueWaitSec)} | ${fmt(pc.closedExtendsPerHr)} | ${fmt(pc.closedUnablesPerHr)} | ${pc.unseqFlyThroughs ?? 0} | ${pc.unclearedGoArounds ?? 0} | ${pc.pflDelays ?? 0} |`);
      }
      lines.push('');
    }
    const groundTracks = orderedTracks.filter((tr) => (summary.byTrack?.[tr]?.groundStats?.groundDepartureCount ?? 0) > 0);
    if (groundTracks.length) {
      lines.push('### Hold-Short Alpha Ground Departures');
      lines.push('');
      lines.push('| Track | Ground Deps | Deps / hr | Hold Mean (s) | Hold Max (s) | LUAW |');
      lines.push('|---|---:|---:|---:|---:|---:|');
      for (const tr of groundTracks) {
        const gs = summary.byTrack[tr].groundStats;
        lines.push(`| \`${tr}\` | ${gs.groundDepartureCount ?? 0} | ${fmt(gs.groundDeparturesPerHr)} | ${fmt(gs.holdShortMeanWaitSec)} | ${fmt(gs.holdShortMaxWaitSec)} | ${gs.lineUpWaitCount ?? 0} |`);
      }
      lines.push('');
    }
    const waveTracks = orderedTracks.filter((tr) => (summary.byTrack?.[tr]?.waveStats?.waveCount ?? 0) > 0);
    if (waveTracks.length) {
      lines.push('### 10 Mile Lake Arrival Waves');
      lines.push('');
      lines.push('| Track | Waves | Waves / hr | Wave Acft | Mean Size |');
      lines.push('|---|---:|---:|---:|---:|');
      for (const tr of waveTracks) {
        const ws = summary.byTrack[tr].waveStats;
        const meanSize = (ws.waveCount ?? 0) > 0 ? (ws.waveAircraftCount ?? 0) / ws.waveCount : 0;
        lines.push(`| \`${tr}\` | ${ws.waveCount ?? 0} | ${fmt(ws.wavesPerHr)} | ${ws.waveAircraftCount ?? 0} | ${fmt(meanSize)} |`);
      }
      lines.push('');
    }
    const formationTracks = orderedTracks.filter((tr) => (summary.byTrack?.[tr]?.formationStats?.formationPairCount ?? 0) > 0);
    if (formationTracks.length) {
      lines.push('### 2-Ship CT-156 Recoveries');
      lines.push('');
      lines.push('| Track | 2-Ships | 2-Ships / hr | OHB-Stream | GULAP | GULAP Closed | SI Wing Land |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|');
      for (const tr of formationTracks) {
        const fs = summary.byTrack[tr].formationStats;
        lines.push(`| \`${tr}\` | ${fs.formationPairCount ?? 0} | ${fmt(fs.formationPairsPerHr)} | ${fs.ohbStreamCount ?? 0} | ${fs.gulapCount ?? 0} | ${fs.gulapClosedCount ?? 0} | ${fs.siWingLandCount ?? 0} |`);
      }
      lines.push('');
    }
  } else {
    lines.push('| Track | Runs | Sim Hrs | Pair Hrs (H·G·hr) | G-H Red / hr (95% CI) | G-H Amber / hr (95% CI) | G-H Total / (H·G·hr) | G-H Collisions | All-Traffic Red / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const tr of orderedTracks) {
      const s = summary.byTrack?.[tr];
      if (!s || !s.runs) continue;
      lines.push(`| \`${tr}\` | ${s.runs} | ${fmt(s.hours, 1)} | ${fmt(s.pairHours, 1)} | ${fmtCI(s.grob_harvard.redPerHr)} | ${fmtCI(s.grob_harvard.amberPerHr)} | ${fmtCI(s.grob_harvard.totalPerPairHr, 3)} | ${s.grob_harvard.collisions} | ${fmtCI(s.all.redPerHr)} |`);
    }
    lines.push('');
  }

  // Rev 3 Study Matrix Summary (when studyMatrix is present)
  if (studyMatrix) {
    renderStudyMatrixSection(lines, studyMatrix, clusters, meta, data.scenarios ?? []);
  }

  // 2. Paired Comparisons (Aim 1 vs Aim 3, Tower vs Procedures, Unconfounded Error Sensitivity)
  const cmp = summary.comparisons ?? {};
  if (cmp.mixedMinusHarvardOnly || cmp.towerMinusProcedures || cmp.errorSweep) {
    lines.push('## 2. Paired-Seed Statistical Comparisons (95% Student-t CIs)');
    lines.push('');
    if (cmp.mixedMinusHarvardOnly?.pairedSeeds) {
      const m = cmp.mixedMinusHarvardOnly;
      lines.push(`### Aim 1 vs Aim 3: Mixed Grob+Harvard (\`tower_on\`) minus Harvards-Only (\`harvard_only\`) at Equal Total Traffic N = H + G (${m.pairedSeeds} paired seeds)`);
      lines.push('');
      lines.push('| Metric | Paired Delta (Mixed − Harvards-Only, 95% t-CI) | Mixed Higher / Lower / Tied Seeds |');
      lines.push('|---|---:|---:|');
      for (const [k, label] of [
        ['nmacCriticalPerHr', 'Tier 3 NMAC-Critical / hr'],
        ['nmacCriticalPerAllPairHr', 'Tier 3 NMAC-Critical / all-pair-hr'],
        ['nmacPerHr', 'Aviation NMAC (<500×100 ft) / hr'],
        ['towerHitlPerHr', 'Tower HITL (2a + 2b) / hr'],
        ['pilotAbortPerHr', 'Tier 1 Breakouts / hr'],
        ['routineSmmPerHr', 'Tier 0 Routine SMM Spacing / hr'],
        ['landingsPerHr', 'Runway 29L Throughput (landings / hr)'],
      ]) {
        const d = m[k];
        if (!d) continue;
        lines.push(`| ${label} | **${fmtDiffCI(d, k.includes('Pair') ? 4 : 2)}** | ${d.positiveSeeds} / ${d.negativeSeeds} / ${d.zeroSeeds} |`);
      }
      lines.push('');
    }
    if (cmp.towerMinusProcedures?.pairedSeeds) {
      const m = cmp.towerMinusProcedures;
      lines.push(`### Tower Approval Value: \`tower_on\` minus \`procedures_only\` (${m.pairedSeeds} paired seeds)`);
      lines.push('');
      lines.push(`- **Tier 3 Critical / hr delta:** ${fmtDiffCI(m.nmacCriticalPerHr)} | **Aviation NMAC / hr delta:** ${fmtDiffCI(m.nmacPerHr)}`);
      lines.push(`- **Tower HITL / hr delta:** ${fmtDiffCI(m.towerHitlPerHr)} | **Breakouts / hr delta:** ${fmtDiffCI(m.pilotAbortPerHr)} | **Throughput delta:** ${fmtDiffCI(m.landingsPerHr)} landings/hr`);
      lines.push('');
    }
    if (cmp.errorSweep) {
      lines.push('### Unconfounded Pilot Error Sensitivity Sweep (`0% / 10% / 25%` `perch_anyway` + `2 s` Late Look-Out Delay)');
      lines.push('');
      lines.push('| Arm | Tier 3 Critical / hr (95% CI) | Aviation NMAC / hr (95% CI) | Tower HITL / hr | Delta vs `err_0pct` (Tier 3 / hr, 95% t-CI) | Delta vs `err_0pct` (NMAC / hr, 95% t-CI) |');
      lines.push('|---|---:|---:|---:|---:|---:|');
      const arms = [
        ['err_0pct', null],
        ['err_10pct', cmp.errorSweep.err_10pct_minus_0pct],
        ['err_25pct', cmp.errorSweep.err_25pct_minus_0pct],
        ['err_delay_2s', cmp.errorSweep.err_delay_2s_minus_0pct],
      ];
      for (const [tr, delta] of arms) {
        const s = summary.byTrack?.[tr];
        if (!s || !s.runs) continue;
        lines.push(`| \`${tr}\` | ${fmtCI(s.tiers?.nmac_critical?.perHr)} | ${fmtCI(s.orthogonal?.nmac?.perHr)} | ${fmt(s.orthogonal?.towerHitl?.perHr?.rate)} | ${delta ? fmtDiffCI(delta.nmacCriticalPerHr) : 'baseline'} | ${delta ? fmtDiffCI(delta.nmacPerHr) : 'baseline'} |`);
      }
      lines.push('');
    }
  }

  // 3. Aim 2: Tower HITL Cognitive Load Breakdown & Top Hot Spots
  const twTrack = summary.byTrack?.tower_on ? 'tower_on' : (summary.byTrack?.study_tower_on ? 'study_tower_on' : null);
  const tw = twTrack ? summary.byTrack[twTrack] : null;
  if (tw && isV2) {
    const hitl = tw.orthogonal?.towerHitl ?? {};
    lines.push(`## 3. Aim 2 — Tower HITL Cognitive Load Breakdown (\`${twTrack}\`)`);
    lines.push('');
    lines.push(`- **Total Tower HITL Events (2a + 2b, non-erased orthogonal flag):** **${hitl.count ?? 0}** (${fmtCI(hitl.perHr)} / hr) — **${hitl.active2a ?? 0}** Tier 2a Active Judgements + **${hitl.adHoc2b ?? 0}** Tier 2b Ad-Hoc HITL Demand.`);
    const hitlKinds = Object.entries(hitl.byHitlKind ?? {}).sort((a, b) => b[1] - a[1]);
    if (hitlKinds.length) {
      lines.push('');
      lines.push('| HITL Mechanism | Category | Count | Rate / hr |');
      lines.push('|---|---|---:|---:|');
      for (const [k, n] of hitlKinds) {
        const cat = hitlCategoryLabel(k);
        lines.push(`| \`${k}\` | ${cat} | ${n} | ${fmt(n / Math.max(1e-6, tw.hours), 2)} |`);
      }
      lines.push('');
    }
    renderClusterTable(lines, `### Top-10 Tower HITL Hot Spots (\`${twTrack}\`, \`hasTowerHitl === true\`)`, clusters.tower_hitl ?? clusters.study_tower_on_hitl ?? [], { showPairRate: false });
  }

  // 4. Aim 3: True NMAC & Safety-Critical Hot Spots + Replay Handles
  const primaryLabel = twTrack ?? 'tower_on';
  lines.push(`## 4. Aim 3 — True NMAC & Safety-Critical 3D Hot Spots (\`${primaryLabel}\`)`);
  lines.push('');
  const primaryClusters = (isV2 && clusters.tower_nmac_critical?.length) ? clusters.tower_nmac_critical : (clusters.tower_gh_all ?? []);
  renderClusterTable(lines, isV2 ? `### Top-10 Tier 3 NMAC-Critical Hot Spots (\`${primaryLabel}\`, All Traffic)` : '### Top-10 Grob–Harvard 3D Hot Spots (`tower_on`)', primaryClusters);
  if (isV2 && clusters.tower_nmac_only?.length) {
    renderClusterTable(lines, '### Top-5 Strict Aviation NMAC Hot Spots (`tower_on`, < 500 ft lat AND < 100 ft vert)', clusters.tower_nmac_only.slice(0, 5), { showPairRate: false });
  }
  if (primaryClusters.length) {
    lines.push('### Detailed Root-Cause Breakdown & Reproducible Replay Handles');
    lines.push('');
    for (const cl of primaryClusters.slice(0, 8)) {
      lines.push(`#### #${cl.rank} — ${cl.location}`);
      lines.push(`- **Centroid:** \`x=${cl.centroid.x} ft, y=${cl.centroid.y} ft, alt=${cl.centroid.alt} ft MSL\` (\`along=${cl.centroid.alongFt} ft, cross=${cl.centroid.crossFt} ft\`, ${cl.centroid.distFromThNm} NM from 29L threshold; altitude range ${cl.altRangeFt[0]}–${cl.altRangeFt[1]} ft).`);
      lines.push(`- **Volume & Exposure:** ${cl.count} encounters (${cl.nmacCount ?? 0} NMAC, ${cl.towerHitlCount ?? 0} HITL, ${cl.collisionCount ?? 0} collisions) — **${fmt(cl.ratePerHr)} / hr** (95% CI ${fmt(cl.ratePerHrCI95?.[0])}–${fmt(cl.ratePerHrCI95?.[1])}).`);
      if (cl.dominantKinds?.length) lines.push(`- **Dominant Kinds:** ${cl.dominantKinds.map((d) => `\`${d.key}\` (${d.count}, ${d.pct}%)`).join(' · ')}`);
      if (cl.dominantRules?.length) lines.push(`- **Dominant Rules:** ${cl.dominantRules.map((d) => `"${d.key}" (${d.count})`).join(' · ')}`);
      if (cl.dominantPhases?.length) lines.push(`- **Dominant Phases:** ${cl.dominantPhases.map((d) => `\`${d.key}\` (${d.count})`).join(' · ')}`);
      if (cl.replayExamples?.length) {
        const ex = cl.replayExamples[0];
        lines.push(`- **Replay Handle (worst example):** \`${ex.scenarioId}\` (seed \`${ex.seed}\`, ${ex.harvards}H × ${ex.grobs}G, \`${ex.regime}\`, wind \`${String(ex.windFromMagDeg ?? 289).padStart(3, '0')}M/${ex.windKt}kt\`, error \`${Math.round((ex.perchAnywayShare ?? 0) * 100)}%\`, delay \`${ex.reactionDelaySec ?? 0}s\`${fmtReplayExtras(ex)}) at \`t=${ex.tTriggerSec}s\` — \`${ex.idA} (${ex.typeA})\` vs \`${ex.idB} (${ex.typeB})\` [\`${ex.primaryKind}\`, min \`${ex.minLatFt ?? '?'} ft\` lat / \`${ex.minVertFt ?? '?'} ft\` vert].`);
      }
      lines.push('');
    }
  }

  // 5. Aim 1: Harvards-Only Procedural Baseline Hot Spots
  if (isV2 && summary.byTrack?.harvard_only) {
    lines.push('## 5. Aim 1 — Harvards-Only SMM Procedural Baseline (`harvard_only`)');
    lines.push('');
    const ho = summary.byTrack.harvard_only;
    lines.push(`- **Throughput:** ${fmt(ho.throughput?.landingsPerHr, 1)} landings/hr (avg lap ${ho.throughput?.avgLapSec ? `${ho.throughput.avgLapSec} s` : 'n/a'}, realized ${fmt(ho.throughput?.realizedH, 1)} Harvards airborne).`);
    lines.push(`- **4-Tier Split:** Routine SMM spacing **${fmt(ho.tiers?.routine_smm?.perHr?.rate)} / hr**, Breakouts **${fmt(ho.tiers?.pilot_abort?.perHr?.rate)} / hr**, Tower HITL **${fmt(ho.orthogonal?.towerHitl?.perHr?.rate)} / hr**, Tier 3 Critical **${fmt(ho.tiers?.nmac_critical?.perHr?.rate)} / hr**, Aviation NMAC **${fmt(ho.orthogonal?.nmac?.perHr?.rate)} / hr**.`);
    lines.push('');
    renderClusterTable(lines, '### Top-5 Harvards-Only Tier 3 Hot Spots (`harvard_only`)', (clusters.harvard_only_nmac_critical ?? []).slice(0, 5), { showPairRate: false });
  }

  // 6. Fleet-Mix Risk Matrix
  if (fleetMatrix?.cells?.length) {
    const studyWindIds = Object.keys(studyMatrix?.winds ?? {});
    const studyWindTag = studyWindIds.length === 1
      ? `1 Fixed Wind: ${studyMatrix.winds[studyWindIds[0]]?.label ?? studyWindIds[0]}`
      : `${studyWindIds.length || 3} Fixed Winds`;
    const matrixHeading = studyMatrix
      ? `## 6. Fleet-Mix Risk Matrix (Study Matrix Baseline \`Tower ON\`, ${studyWindTag})`
      : '## 6. Fleet-Mix Risk Matrix (`0–10 H × 0–10 G`, All 5 Wind Envelopes)';
    lines.push(matrixHeading);
    lines.push('');
    lines.push('| Target H × G | Realized H / G | Runs | Sim Hrs | Landings / hr | Tower HITL / hr | Tier 3 Critical / hr | Aviation NMAC / hr | Collisions | Spawn Fails (H/G) |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of fleetMatrix.cells) {
      lines.push(`| **${c.harvards}H × ${c.grobs}G** | ${fmt(c.realizedH, 1)}H / ${fmt(c.realizedG, 1)}G | ${c.runs} | ${fmt(c.hours, 1)} | ${fmt(c.landingsPerHr, 1)} | ${fmt(c.towerHitlPerHr?.rate)} | ${fmt(c.nmacCriticalPerHr?.rate)} | ${fmt(c.nmacPerHr?.rate)} | ${c.collisionCount} | ${c.spawnFailuresH}/${c.spawnFailuresG} |`);
    }
    lines.push('');
  }

  // 7. Sensitivity by Wind, Regime & Density
  lines.push('## 7. Sensitivity: Wind, Operating Regime & Fleet Density');
  lines.push('');
  lines.push('### By Wind Bucket');
  lines.push('| Wind Bucket | Runs | Tier 3 / hr (95% CI) | NMAC / hr (95% CI) | Tower HITL / hr | G-H Red / hr |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const wb of [...ENVELOPE_WIND_BUCKETS, 'hw_10', 'lxw_25', 'rxw_25']) {
    const s = summary.byWind?.[wb];
    if (!s || !s.runs) continue;
    lines.push(`| \`${wb}\` | ${s.runs} | ${fmtCI(s.tiers?.nmac_critical?.perHr ?? s.all.redPerHr)} | ${fmtCI(s.orthogonal?.nmac?.perHr ?? s.all.redPerHr)} | ${fmt(s.orthogonal?.towerHitl?.perHr?.rate ?? 0)} | ${fmt(s.grob_harvard?.redPerHr?.rate)} |`);
  }
  lines.push('');

  lines.push('### By Operating Regime');
  lines.push('| Regime | Runs | Tier 3 / hr (95% CI) | NMAC / hr (95% CI) | Tower HITL / hr | Landings / hr |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const reg of REGIME_ORDER) {
    const s = summary.byRegime?.[reg];
    if (!s || !s.runs) continue;
    lines.push(`| \`${reg}\` | ${s.runs} | ${fmtCI(s.tiers?.nmac_critical?.perHr ?? s.all.redPerHr)} | ${fmtCI(s.orthogonal?.nmac?.perHr ?? s.all.redPerHr)} | ${fmt(s.orthogonal?.towerHitl?.perHr?.rate ?? 0)} | ${fmt(s.throughput?.landingsPerHr ?? 0, 1)} |`);
  }
  lines.push('');

  lines.push('### By Fleet Density Tier');
  lines.push('| Density Tier | Runs | Tier 3 / hr (95% CI) | NMAC / hr (95% CI) | Tower HITL / hr | Landings / hr |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const tier of DENSITY_TIERS) {
    const s = summary.byDensity?.[tier];
    if (!s || !s.runs) continue;
    lines.push(`| \`${tier}\` | ${s.runs} | ${fmtCI(s.tiers?.nmac_critical?.perHr ?? s.all.redPerHr)} | ${fmtCI(s.orthogonal?.nmac?.perHr ?? s.all.redPerHr)} | ${fmt(s.orthogonal?.towerHitl?.perHr?.rate ?? 0)} | ${fmt(s.throughput?.landingsPerHr ?? 0, 1)} |`);
  }
  lines.push('');

  const btp = summary.byTempPaired ?? {};
  if ((btp.standard_paired?.runs ?? 0) > 0 || (btp.hot?.runs ?? 0) > 0 || (btp.cold?.runs ?? 0) > 0) {
    lines.push('### By Field Temperature (CRN Paired)');
    lines.push('| Field Temp | Runs | Sim Hrs | Tier 3 / hr (95% CI) | NMAC / hr (95% CI) | Tower HITL / hr | Landings / hr |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const [k, label] of [
      ['standard_paired', 'Standard (11.3°C, paired)'],
      ['hot', 'Hot (+30°C)'],
      ['cold', 'Cold (−30°C)'],
    ]) {
      const s = btp[k];
      if (!s || !s.runs) continue;
      lines.push(`| **${label}** | ${s.runs} | ${fmt(s.hours, 1)} | ${fmtCI(s.tiers?.nmac_critical?.perHr ?? s.all?.redPerHr)} | ${fmtCI(s.orthogonal?.nmac?.perHr ?? s.all?.redPerHr)} | ${fmt(s.orthogonal?.towerHitl?.perHr?.rate ?? 0)} | ${fmt(s.throughput?.landingsPerHr ?? 0, 1)} |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inPath = process.argv[2];
  if (!inPath) {
    console.error('Usage: node tools/traffic-monte-carlo/render-report.mjs <rev2.hotspot.json> [report.md]');
    process.exit(1);
  }
  const outPath = process.argv[3] || path.join(path.dirname(inPath), 'report.md');
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  const data = JSON.parse(fs.readFileSync(inPath, 'utf8'));
  const md = buildMarkdownReport(data);
  fs.writeFileSync(outPath, md, 'utf8');
  console.log(`Wrote ${outPath} (${md.length} bytes)`);
}
