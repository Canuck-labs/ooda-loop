// Shared pure hot-spot aggregation, KDE grid generation, two-corridor vertical profiling,
// 3D clustering, Poisson & paired-t CIs, fleet-mix & Rev 3 study matrix aggregation, and portable .hotspot.json (v2)
// builder (Rev 3, the owner's ruling). DOM-free and Node-free: shared between CLI pipeline, PR B UI, and Phase 2 optimizer.

import { FT_PER_NM } from '../../core/units.js';
import { legOffsetsFt } from '../../core/geo.js';
import {
  THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_29R, DEPARTURE_END_29R, RUNWAY_03, RUNWAY_21,
  RUNWAY_WIDTH_FT,
} from './airfield.js';
import { createSim } from './sim.js';
import { routePath, simRouteOptions } from './route.js';
import { buildScenarioSetup, MC_STUDY_WINDS, normalizeFormationShare } from './monte-carlo.js';
import { isPilotProfileActive } from './pilot-profiles.js';
import {
  HOTSPOT_SCHEMA_VERSION,
  FULL_GRID_SPEC,
  ZOOM_GRID_SPEC,
  VERTICAL_GRID_SPEC,
  VERTICAL_CIRCUIT_NORTH_FT,
  VERTICAL_CIRCUIT_SOUTH_FT,
  ALTITUDE_BANDS,
  ACTIVE_2A_KINDS,
  ADHOC_2B_KINDS,
  HOTSPOT_KIND_LABELS,
  TIER_NAMES,
  TEMP_TAG_SORT_ORDER,
  ENVELOPE_WIND_BUCKETS,
  REGIME_ORDER,
  DENSITY_TIERS,
  STUDY_PAIR_METRICS,
  tCrit95,
  normalizePflMode,
  normalizeTempTag,
  normalizeArrivalWaves,
  normalizeOptionalPolicy,
  scenarioOpsKey,
  extractScenarioReplayOpsFlags,
} from './hotspot-schema.js';

export {
  HOTSPOT_SCHEMA_VERSION,
  FULL_GRID_SPEC,
  ZOOM_GRID_SPEC,
  VERTICAL_GRID_SPEC,
  VERTICAL_CIRCUIT_NORTH_FT,
  VERTICAL_CIRCUIT_SOUTH_FT,
  ALTITUDE_BANDS,
  HOTSPOT_KIND_LABELS,
};

const SQ_FT_PER_SQ_NM = FT_PER_NM * FT_PER_NM;
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);

/** Converts map (x, y) feet to Runway 29L frame `{ alongFt, crossFt }` (crossFt < 0 is pattern/south side). */
export function toRunway29LFrame(x, y) {
  return legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, { x, y });
}

/**
 * 95% Poisson confidence interval for `count / denom` using Byar's approximation (exact zero upper bound 3.6889).
 * Returns `{ rate, lo, hi }` (all 0 when denom <= 0).
 */
export function poissonRateCI95(count, denom) {
  if (!(denom > 0) || !Number.isFinite(count) || count < 0) return { rate: 0, lo: 0, hi: 0 };
  const rate = count / denom;
  if (count === 0) return { rate: 0, lo: 0, hi: r3(3.688879 / denom) };
  const z = 1.959964;
  const loN = count * Math.pow(1 - 1 / (9 * count) - z / (3 * Math.sqrt(count)), 3);
  const hiN = (count + 1) * Math.pow(1 - 1 / (9 * (count + 1)) + z / (3 * Math.sqrt(count + 1)), 3);
  return { rate: r3(rate), lo: r3(Math.max(0, loN) / denom), hi: r3(hiN / denom) };
}

/**
 * Paired-seed difference 95% Student-t confidence interval (Cold-Audit Trap 3 fix: validly handles positive,
 * negative, or zero deltas across paired Monte Carlo seeds without ever misapplying Poisson CIs to differences).
 */
export function pairedDiffCI95(deltas) {
  const vals = deltas.filter(Number.isFinite);
  const n = vals.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0, se: 0, lo: 0, hi: 0, positiveSeeds: 0, negativeSeeds: 0, zeroSeeds: 0 };
  let sum = 0, pos = 0, neg = 0, zero = 0;
  for (const v of vals) {
    sum += v;
    if (v > 1e-9) pos++;
    else if (v < -1e-9) neg++;
    else zero++;
  }
  const mean = sum / n;
  if (n === 1) return { n: 1, mean: r3(mean), sd: 0, se: 0, lo: r3(mean), hi: r3(mean), positiveSeeds: pos, negativeSeeds: neg, zeroSeeds: zero };
  let ss = 0;
  for (const v of vals) ss += (v - mean) * (v - mean);
  const sd = Math.sqrt(ss / (n - 1));
  const se = sd / Math.sqrt(n);
  const half = tCrit95(n - 1) * se;
  return {
    n,
    mean: r3(mean),
    sd: r3(sd),
    se: r3(se),
    lo: r3(mean - half),
    hi: r3(mean + half),
    positiveSeeds: pos,
    negativeSeeds: neg,
    zeroSeeds: zero,
  };
}

/** Builds a normalized 1D Gaussian kernel of half-width `radius`. */
function gaussianKernel1D(sigmaCells) {
  const radius = Math.max(1, Math.ceil(sigmaCells * 3));
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-0.5 * (i * i) / (sigmaCells * sigmaCells));
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  return { kernel, radius };
}

/**
 * Separable 2D Gaussian KDE on a rectangular grid.
 * Output cell value is calibrated spatial density: `events / denom / NM^2` (or custom `areaDivisor`).
 */
export function computeKde2D(points, { xMin, xMax, yMin, yMax, cellFt, sigmaFt }, denom, { cellXFt = cellFt, cellYFt = cellFt, sigmaXFt = sigmaFt, sigmaYFt = sigmaFt, areaDivisor = SQ_FT_PER_SQ_NM } = {}) {
  const nx = Math.round((xMax - xMin) / cellXFt);
  const ny = Math.round((yMax - yMin) / cellYFt);
  const raw = new Float64Array(nx * ny);
  let inDomain = 0;

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const gx = Math.floor((pt.x - xMin) / cellXFt);
    const gy = Math.floor((pt.y - yMin) / cellYFt);
    if (gx < 0 || gx >= nx || gy < 0 || gy >= ny) continue;
    raw[gy * nx + gx] += pt.w ?? 1;
    inDomain++;
  }

  const kx = gaussianKernel1D(sigmaXFt / cellXFt);
  const ky = gaussianKernel1D(sigmaYFt / cellYFt);
  const tmp = new Float64Array(nx * ny);
  const out = new Float64Array(nx * ny);

  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    for (let x = 0; x < nx; x++) {
      let acc = 0;
      const kMin = Math.max(-kx.radius, -x);
      const kMax = Math.min(kx.radius, nx - 1 - x);
      for (let k = kMin; k <= kMax; k++) {
        acc += raw[row + x + k] * kx.kernel[k + kx.radius];
      }
      tmp[row + x] = acc;
    }
  }

  const cellAreaUnits = (cellXFt * cellYFt) / areaDivisor;
  const scale = denom > 0 && cellAreaUnits > 0 ? 1 / (denom * cellAreaUnits) : 0;
  let maxVal = 0;
  for (let y = 0; y < ny; y++) {
    const kMin = Math.max(-ky.radius, -y);
    const kMax = Math.min(ky.radius, ny - 1 - y);
    const row = y * nx;
    for (let x = 0; x < nx; x++) {
      let acc = 0;
      for (let k = kMin; k <= kMax; k++) {
        acc += tmp[(y + k) * nx + x] * ky.kernel[k + ky.radius];
      }
      const val = acc * scale;
      out[row + x] = val;
      if (val > maxVal) maxVal = val;
    }
  }

  const q = new Array(nx * ny);
  const inv = maxVal > 0 ? 65535 / maxVal : 0;
  for (let i = 0; i < out.length; i++) q[i] = maxVal > 0 ? Math.round(out[i] * inv) : 0;

  return {
    nx, ny, xMin, xMax, yMin, yMax, cellXFt, cellYFt, sigmaXFt, sigmaYFt,
    count: inDomain,
    denom: r3(denom),
    maxVal: Math.round(maxVal * 1e6) / 1e6,
    valuesQ16: q,
  };
}

/**
 * Computes two-corridor vertical KDE profiles:
 *   - `runwayCorridor` ("Runway & Circuit"): `-6,500 <= crossFt <= +2,000 ft` (runway, initial, departures, inner circuit downwind & perch)
 *   - `downwindCorridor` ("South Pattern & Breakouts"): `crossFt < -6,500 ft` (outer downwind, SI base, breakouts & rejoins)
 * Exported for PR 2 browser UI and Phase 2 optimizer (Trap 5).
 */
export function computeVerticalProfile(flatEvents, hours) {
  const vertOpts = {
    xMin: VERTICAL_GRID_SPEC.alongMin, xMax: VERTICAL_GRID_SPEC.alongMax,
    yMin: VERTICAL_GRID_SPEC.altMin, yMax: VERTICAL_GRID_SPEC.altMax,
    cellXFt: VERTICAL_GRID_SPEC.cellAlongFt, cellYFt: VERTICAL_GRID_SPEC.cellAltFt,
    sigmaXFt: VERTICAL_GRID_SPEC.sigmaAlongFt, sigmaYFt: VERTICAL_GRID_SPEC.sigmaAltFt,
    areaDivisor: FT_PER_NM * 1000, // units: events / sim-hr / (NM * 1,000 ft)
  };
  const runwayPts = [];
  const downwindPts = [];
  let northCount = 0;
  for (let i = 0; i < flatEvents.length; i++) {
    const e = flatEvents[i];
    if (e.crossFt >= VERTICAL_CIRCUIT_SOUTH_FT && e.crossFt <= VERTICAL_CIRCUIT_NORTH_FT) {
      runwayPts.push({ x: e.alongFt, y: e.cAlt ?? e.tAlt });
    } else if (e.crossFt < VERTICAL_CIRCUIT_SOUTH_FT) {
      downwindPts.push({ x: e.alongFt, y: e.cAlt ?? e.tAlt });
    } else if (e.crossFt > VERTICAL_CIRCUIT_NORTH_FT) {
      northCount++;
    }
  }
  return {
    runwayCorridor: { ...computeKde2D(runwayPts, vertOpts, hours, vertOpts), corridorCount: runwayPts.length },
    downwindCorridor: { ...computeKde2D(downwindPts, vertOpts, hours, vertOpts), corridorCount: downwindPts.length },
    northCount,
    totalCount: flatEvents.length,
    hours: r3(hours),
  };
}

/** Human-readable Moose Jaw 29L pilot location label from Runway 29L frame + altitude. */
export function pilotLocationLabel(alongFt, crossFt, altFt) {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const altStr = `${Math.round(altFt / 50) * 50} ft`;
  const alongNm = (alongFt / FT_PER_NM).toFixed(1);
  const crossNm = (Math.abs(crossFt) / FT_PER_NM).toFixed(1);

  if (Math.abs(crossFt) <= 2000) {
    if (alongFt >= -1500 && alongFt <= rwyLen + 1500) {
      if (altFt >= 3250) return `29L Overhead Initial / Break (${altStr})`;
      if (altFt >= 2850) return `29L Grob Initial / Break (${altStr})`;
      if (altFt >= 2300) return `29L Departure / Go-Around Corridor (${altStr})`;
      return `29L Threshold / Runway Final (${altStr})`;
    }
    if (alongFt > rwyLen + 1500) return `29L Upwind / Climb-Out (${alongNm} NM past th, ${altStr})`;
    if (alongFt >= -8000) {
      if (altFt >= 2850) return `29L Short-Final / Initial Overlap (${Math.abs(Number(alongNm)).toFixed(1)} NM final, ${altStr})`;
      return `29L Window / Short Final (${Math.abs(Number(alongNm)).toFixed(1)} NM final, ${altStr})`;
    }
    if (alongFt >= -18500) {
      if (altFt >= 2850) return `29L Initial Run-In / Final Roll-Out (${Math.abs(Number(alongNm)).toFixed(1)} NM SE, ${altStr})`;
      return `29L Straight-In Final / 3° Intercept (${Math.abs(Number(alongNm)).toFixed(1)} NM final, ${altStr})`;
    }
    return `Extended 29L Final / SI Gate (${Math.abs(Number(alongNm)).toFixed(1)} NM final, ${altStr})`;
  }

  if (crossFt < -2000) {
    if (crossFt >= -7500 && alongFt >= -10000 && alongFt <= 7000) {
      if (alongFt <= -2500) return `Circuit Downwind / Perch & Final Turn (${crossNm} NM S, ${altStr})`;
      return `Circuit Downwind / Break Roll-Out (${crossNm} NM S, ${altStr})`;
    }
    if (alongFt < -14000 && crossFt < -7500) {
      if (altFt <= 2850) return `SI Base Leg / SI Rejoin Turn (${crossNm} NM S, ${altStr})`;
      return `OHB Rejoin / Square & 45° Merge (${crossNm} NM S, ${altStr})`;
    }
    if (alongFt >= -14000 && alongFt <= 9000 && crossFt < -7500) {
      if (altFt >= 3800) return `Breakout Climb / Rejoin Corridor (${crossNm} NM S, ${altStr})`;
      return `Outer / Pattern Downwind (${crossNm} NM S, ${altStr})`;
    }
    if (alongFt > 9000) return `Crosswind / Upwind Turn (${crossNm} NM S, ${altStr})`;
    return `South Pattern / Base Corridor (${crossNm} NM S, ${altStr})`;
  }

  return `Between 29L & 29R / Move-Over Corridor (${crossNm} NM N, ${altStr})`;
}

/** Counts top frequencies of string keys and returns `[{ key, count, pct }]`. */
function topCounts(list, limit = 3) {
  const map = new Map();
  for (const k of list) {
    if (!k) continue;
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  const total = list.length || 1;
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count, pct: Math.round((count / total) * 1000) / 10 }));
}

/**
 * 3D Hot-Spot Clustering (lateral <= 1,500 ft AND vertical <= 400 ft) so vertically stacked hot spots
 * stay separate. Persists full deterministic replay knobs in `replayExamples[]` for PR B "Replay in 3D" (Trap 5 / Rev 3).
 */
export function clusterHotSpots3D(
  flatEvents,
  scenariosByIdx,
  { lateralFt = 1500, verticalFt = 400, topN = 10, denomHours = 1, denomPairHours = 1, coordMode = 'cpa_or_trigger' } = {},
) {
  const pts = flatEvents.map((ev, idx) => {
    const useCpa = coordMode === 'cpa_or_trigger' && ev.cx !== null && ev.cy !== null && ev.cAlt !== null;
    const x = useCpa ? ev.cx : ev.tx;
    const y = useCpa ? ev.cy : ev.ty;
    const alt = useCpa ? ev.cAlt : ev.tAlt;
    const w = ev.maxTier === 3 || ev.severity === 'red' ? 3 : ev.hasTowerHitl ? 2 : 1;
    return { idx, ev, x, y, alt, w };
  }).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.alt));

  if (!pts.length) return [];

  const assigned = new Uint8Array(pts.length);
  const clusters = [];
  const latSq = lateralFt * lateralFt;
  const binXY = Math.max(50, lateralFt / 10);
  const binZ = Math.max(25, verticalFt / 8);

  const pickSeedIndex = () => {
    let unassignedCount = 0;
    for (let i = 0; i < pts.length; i++) if (!assigned[i]) unassignedCount++;
    if (unassignedCount === 0) return -1;

    if (unassignedCount <= 2500) {
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i < pts.length; i++) {
        if (assigned[i]) continue;
        const a = pts[i];
        let score = 0;
        for (let j = 0; j < pts.length; j++) {
          if (assigned[j]) continue;
          const b = pts[j];
          if (Math.abs(a.alt - b.alt) > verticalFt) continue;
          const dx = a.x - b.x, dy = a.y - b.y;
          if (dx * dx + dy * dy <= latSq) score += b.w;
        }
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
      return bestScore > 0 ? bestIdx : -1;
    }

    // Large-N voxel-accelerated density peak finder using packed integer keys (avoids millions of string allocs).
    const packKey = (ix, iy, iz) => ((ix + 65536) * 131072 + (iy + 65536)) * 4096 + (iz + 2048);
    const voxelMap = new Map();
    for (let i = 0; i < pts.length; i++) {
      if (assigned[i]) continue;
      const p = pts[i];
      const vx = Math.floor(p.x / binXY);
      const vy = Math.floor(p.y / binXY);
      const vz = Math.floor(p.alt / binZ);
      const key = packKey(vx, vy, vz);
      let v = voxelMap.get(key);
      if (!v) {
        v = { sumX: 0, sumY: 0, sumZ: 0, totalW: 0, indices: [] };
        voxelMap.set(key, v);
      }
      v.sumX += p.x * p.w;
      v.sumY += p.y * p.w;
      v.sumZ += p.alt * p.w;
      v.totalW += p.w;
      v.indices.push(i);
    }
    const voxels = [];
    for (const v of voxelMap.values()) {
      v.cx = v.sumX / v.totalW;
      v.cy = v.sumY / v.totalW;
      v.cz = v.sumZ / v.totalW;
      voxels.push(v);
    }
    // Index voxels in coarse cells of size (lateralFt, lateralFt, verticalFt) so every neighbor within
    // (lateralFt, verticalFt) is guaranteed to reside in the 3x3x3 adjacent cells (O(V) instead of O(V^2)).
    const coarse = new Map();
    for (let i = 0; i < voxels.length; i++) {
      const v = voxels[i];
      v.gx = Math.floor(v.cx / lateralFt);
      v.gy = Math.floor(v.cy / lateralFt);
      v.gz = Math.floor(v.cz / verticalFt);
      const ck = packKey(v.gx, v.gy, v.gz);
      let bucket = coarse.get(ck);
      if (!bucket) coarse.set(ck, bucket = []);
      bucket.push(v);
    }
    let bestV = null;
    let bestScore = -1;
    for (let i = 0; i < voxels.length; i++) {
      const va = voxels[i];
      let score = 0;
      for (let dz = -1; dz <= 1; dz++) {
        const nz = va.gz + dz;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = va.gy + dy;
          for (let dxC = -1; dxC <= 1; dxC++) {
            const bucket = coarse.get(packKey(va.gx + dxC, ny, nz));
            if (!bucket) continue;
            for (let j = 0; j < bucket.length; j++) {
              const vb = bucket[j];
              if (Math.abs(va.cz - vb.cz) > verticalFt) continue;
              const dx = va.cx - vb.cx, dy2 = va.cy - vb.cy;
              if (dx * dx + dy2 * dy2 <= latSq) score += vb.totalW;
            }
          }
        }
      }
      if (score > bestScore) { bestScore = score; bestV = va; }
    }
    if (!bestV || bestScore <= 0) return -1;
    let bestIdx = bestV.indices[0];
    let bestDistSq = Infinity;
    for (const idx of bestV.indices) {
      const p = pts[idx];
      const dSq = (p.x - bestV.cx) ** 2 + (p.y - bestV.cy) ** 2 + (p.alt - bestV.cz) ** 2;
      if (dSq < bestDistSq) { bestDistSq = dSq; bestIdx = idx; }
    }
    return bestIdx;
  };

  for (let c = 0; c < topN; c++) {
    const bestIdx = pickSeedIndex();
    if (bestIdx < 0) break;

    const seedPt = pts[bestIdx];
    const members = [];
    for (let j = 0; j < pts.length; j++) {
      if (assigned[j]) continue;
      const b = pts[j];
      if (Math.abs(seedPt.alt - b.alt) > verticalFt) continue;
      if (Math.hypot(seedPt.x - b.x, seedPt.y - b.y) <= lateralFt) {
        assigned[j] = 1;
        members.push(b);
      }
    }
    if (!members.length) break;

    let sx = 0, sy = 0, sa = 0, minAlt = Infinity, maxAlt = -Infinity;
    let redCount = 0, amberCount = 0, collisionCount = 0, nmacCount = 0, towerHitlCount = 0;
    const tierCounts = [0, 0, 0, 0];
    let txAllSum = 0, tyAllSum = 0, tAltAllSum = 0, txAllCount = 0, tAltAllCount = 0;
    let cxSum = 0, cySum = 0, cAltSum = 0, cAltCount = 0, vecSum = 0, vecCount = 0;
    const kinds = [], rules = [], phases = [];

    for (const m of members) {
      const e = m.ev;
      sx += m.x; sy += m.y; sa += m.alt;
      if (m.alt < minAlt) minAlt = m.alt;
      if (m.alt > maxAlt) maxAlt = m.alt;
      const mt = Number.isFinite(e.maxTier) ? e.maxTier : (e.severity === 'red' ? 3 : 1);
      tierCounts[Math.max(0, Math.min(3, mt))]++;
      if (e.severity === 'red') redCount++; else amberCount++;
      if (e.collision) collisionCount++;
      if (e.nmac) nmacCount++;
      if (e.hasTowerHitl) towerHitlCount++;
      kinds.push(e.primaryKind);
      if (e.rule) rules.push(e.rule);
      phases.push(`${e.typeA}:${e.phaseA} vs ${e.typeB}:${e.phaseB}`);
      if (Number.isFinite(e.tx) && Number.isFinite(e.ty)) {
        txAllSum += e.tx;
        tyAllSum += e.ty;
        txAllCount++;
        if (Number.isFinite(e.tAlt)) {
          tAltAllSum += e.tAlt;
          tAltAllCount++;
        }
      }
      if (Number.isFinite(e.cx) && Number.isFinite(e.cy) && Number.isFinite(e.tx) && Number.isFinite(e.ty)) {
        cxSum += e.cx;
        cySum += e.cy;
        if (Number.isFinite(e.cAlt)) {
          cAltSum += e.cAlt;
          cAltCount++;
        }
        vecSum += Math.hypot(e.cx - e.tx, e.cy - e.ty);
        vecCount++;
      }
    }

    let dominantTier = 0;
    let dominantTierCount = -1;
    for (let tIdx = 0; tIdx <= 3; tIdx++) {
      // Break ties toward higher severity (0 < 1 < 2 < 3).
      if (tierCounts[tIdx] >= dominantTierCount) {
        dominantTierCount = tierCounts[tIdx];
        dominantTier = tIdx;
      }
    }

    const n = members.length;
    const cx = sx / n, cy = sy / n, cAlt = sa / n;
    const frame = toRunway29LFrame(cx, cy);
    const rateHr = poissonRateCI95(n, denomHours);
    const ratePair = poissonRateCI95(n, denomPairHours);
    const meanShiftFt = vecCount > 0 ? Math.round(vecSum / vecCount) : 0;

    const examples = members
      .slice()
      .sort((a, b) =>
        (Number(b.ev.collision) - Number(a.ev.collision))
        || (Number(b.ev.nmac) - Number(a.ev.nmac))
        || ((b.ev.maxTier ?? 0) - (a.ev.maxTier ?? 0))
        || ((a.ev.latFt ?? 99999) - (b.ev.latFt ?? 99999)))
      .slice(0, 3)
      .map((m) => {
        const sc = scenariosByIdx[m.ev.sIdx] ?? {};
        return {
          scenarioId: sc.scenarioId,
          seed: sc.seed,
          track: sc.track,
          regime: sc.regime,
          harvards: sc.harvards,
          grobs: sc.grobs,
          windFromMagDeg: sc.windFromMagDeg,
          windKt: sc.windKt,
          fieldTempC: sc.fieldTempC,
          tempTag: normalizeTempTag(sc.tempTag, sc.fieldTempC),
          ...(sc.designLabel ? { designLabel: sc.designLabel } : {}),
          // Full replay knobs (Trap 5 + Rev 3 TR-222/TR-225/TR-226):
          deconflict: sc.deconflict,
          proceduresOnly: sc.proceduresOnly,
          towerMode: sc.towerMode ?? (sc.proceduresOnly ? 'off' : 'on'),
          towerCheckOhbForGrobSi: sc.towerCheckOhbForGrobSi,
          towerFlyThroughStackedBreak: Boolean(sc.towerFlyThroughStackedBreak),
          lowWingBlindSpot: Boolean(sc.lowWingBlindSpot),
          climbOutRuleBankAway: sc.climbOutRuleBankAway,
          errorProfile: sc.errorProfile ?? 'none',
          perchAnywayShare: sc.perchAnywayShare,
          reactionDelaySec: sc.reactionDelaySec,
          shortExtendShare: sc.shortExtendShare ?? 0,
          shortExtendTargetFt: sc.shortExtendTargetFt ?? 2000,
          altWanderShare: sc.altWanderShare ?? 0,
          altWanderFt: sc.altWanderFt ?? 0,
          repeatIdx: Number.isFinite(sc.repeatIdx) ? sc.repeatIdx : null,
          siCatchUpLowApproach: sc.siCatchUpLowApproach,
          noRunwayBusy: sc.noRunwayBusy,
          noEjectOnCollision: sc.noEjectOnCollision,
          ...extractScenarioReplayOpsFlags(sc, { omitDefaults: true }),
          tTriggerSec: m.ev.t,
          ...(Number.isFinite(m.ev.cpaT) ? { tCpaSec: m.ev.cpaT, cpaT: m.ev.cpaT } : {}),
          idA: m.ev.idA,
          idB: m.ev.idB,
          typeA: m.ev.typeA,
          typeB: m.ev.typeB,
          severity: m.ev.severity,
          maxTier: m.ev.maxTier,
          tier: m.ev.tier,
          nmac: m.ev.nmac,
          hasTowerHitl: m.ev.hasTowerHitl,
          hasPilotError: Boolean(m.ev.hasPilotError),
          towerHitlKinds: m.ev.towerHitlKinds,
          primaryKind: m.ev.primaryKind,
          rule: m.ev.rule,
          minLatFt: m.ev.latFt,
          minVertFt: m.ev.vertFt,
        };
      });

    clusters.push({
      rank: clusters.length + 1,
      location: pilotLocationLabel(frame.alongFt, frame.crossFt, cAlt),
      centroid: {
        x: r1(cx), y: r1(cy), alt: Math.round(cAlt),
        alongFt: Math.round(frame.alongFt), crossFt: Math.round(frame.crossFt),
        distFromThNm: r1(Math.hypot(cx - THRESHOLD_29L.x, cy - THRESHOLD_29L.y) / FT_PER_NM),
      },
      altRangeFt: [Math.round(minAlt), Math.round(maxAlt)],
      count: n,
      redCount,
      amberCount,
      collisionCount,
      nmacCount,
      towerHitlCount,
      tierCounts,
      dominantTier,
      ratePerHr: rateHr.rate,
      ratePerHrCI95: [rateHr.lo, rateHr.hi],
      ratePerPairHr: ratePair.rate,
      ratePerPairHrCI95: [ratePair.lo, ratePair.hi],
      dominantKinds: topCounts(kinds, 4),
      dominantRules: topCounts(rules, 3),
      dominantPhases: topCounts(phases, 3),
      meanTriggerToCpaFt: meanShiftFt,
      meanShiftFt,
      shiftCount: vecCount,
      meanTrigger: txAllCount > 0 ? {
        x: r1(txAllSum / txAllCount),
        y: r1(tyAllSum / txAllCount),
        alt: tAltAllCount > 0 ? r1(tAltAllSum / tAltAllCount) : null,
      } : null,
      meanCpa: vecCount > 0 ? {
        x: r1(cxSum / vecCount),
        y: r1(cySum / vecCount),
        alt: cAltCount > 0 ? r1(cAltSum / cAltCount) : null,
      } : null,
      replayExamples: examples,
    });
  }

  clusters.sort((a, b) => (b.redCount * 2 + b.towerHitlCount + b.amberCount) - (a.redCount * 2 + a.towerHitlCount + a.amberCount) || b.count - a.count);
  clusters.forEach((cl, i) => { cl.rank = i + 1; });
  return clusters;
}

/** Extracts calm-day true-scale CYMJ runways, flown pattern/rejoin polylines, and key waypoints for chart renderers. */
export function extractReferenceGeometry({ astraDesign = null, harvardDesign = null } = {}) {
  const setup = buildScenarioSetup({
    scenarioId: 'ref_geom',
    seed: 1,
    track: 'tower_on',
    regime: 'standard_ohb',
    windFromDeg: 298,
    windKt: 0,
    fieldTempC: 11.3,
    deconflict: true,
    proceduresOnly: false,
    astraDesign,
    harvardDesign,
  });
  const sim = createSim(setup, { seed: 1, headless: true });
  const opt = Object.freeze({ ...simRouteOptions(setup), frozenRoutes: true, skipDrawnAttitude: true });

  const samplePolyline = (route, step = 4) => {
    if (!route) return [];
    const path = routePath(route, opt);
    const pts = path.points ?? route.points;
    const out = [];
    for (let i = 0; i < pts.length; i += step) out.push([r1(pts[i].x), r1(pts[i].y), Math.round(pts[i].alt ?? 0)]);
    const last = pts[pts.length - 1];
    if (last && (pts.length - 1) % step !== 0) out.push([r1(last.x), r1(last.y), Math.round(last.alt ?? 0)]);
    return out;
  };

  const pat1 = setup.routes.find((r) => r.id === 'PAT1');
  const patAstra = setup.routes.find((r) => r.id === 'PAT_ASTRA');
  const ent1 = setup.routes.find((r) => r.id === 'ENT1');
  const ent2 = setup.routes.find((r) => r.id === 'ENT2');
  const astraOhb = sim.astraOhbRejoinRoute('PAT_ASTRA');
  const astraSi = sim.astraStraightInRoute('PAT_ASTRA');

  const wp = (label, p) => (p ? { label, x: r1(p.x), y: r1(p.y), alt: Math.round(p.alt ?? 0) } : null);
  const waypoints = [
    wp('29L Threshold', THRESHOLD_29L),
    wp('29L Dep End', DEPARTURE_END_29L),
    wp('Window', pat1?.points?.[12]),
    wp('Harvard Perch', pat1?.points?.[11]),
    wp('Grob Perch', patAstra?.points?.[3]),
    wp('Initial', pat1?.points?.[8]),
    wp('Break', pat1?.points?.[9]),
    wp('45° Leg', pat1?.points?.[7]),
    wp('Entry Gate (OHB)', ent1?.points?.[2]),
    wp('SI Base (Mid)', ent2?.points?.[1]),
    wp('SI Gate', ent2?.points?.[2]),
    wp('SI 3° Glide', ent2?.points?.[4]),
  ].filter(Boolean);

  return {
    runways: {
      rwy29L: { a: [THRESHOLD_29L.x, THRESHOLD_29L.y], b: [DEPARTURE_END_29L.x, DEPARTURE_END_29L.y], widthFt: RUNWAY_WIDTH_FT['29L'] },
      rwy29R: { a: [THRESHOLD_29R.x, THRESHOLD_29R.y], b: [DEPARTURE_END_29R.x, DEPARTURE_END_29R.y], widthFt: RUNWAY_WIDTH_FT['29R'] },
      rwy03_21: { a: [RUNWAY_03.x, RUNWAY_03.y], b: [RUNWAY_21.x, RUNWAY_21.y], widthFt: RUNWAY_WIDTH_FT['03/21'] },
    },
    routes: {
      PAT1: samplePolyline(pat1, 4),
      PAT_ASTRA: samplePolyline(patAstra, 4),
      ENT1: samplePolyline(ent1, 1),
      ENT2: samplePolyline(ent2, 2),
      ASTRA_OHB: samplePolyline(astraOhb, 1),
      ASTRA_SI: samplePolyline(astraSi, 2),
    },
    waypoints,
  };
}

/** Summarizes event counts, 4-tier rollups, orthogonal HITL/NMAC/runway-busy metrics, pair-exposure rates, and throughput. */
function summarizeSlice(flatEvents, exp) {
  const { hours, ghPairHours, hhPairHours, ggPairHours, allPairHours } = exp;
  let red = 0, amber = 0, collisions = 0;
  let t0 = 0, t0Spacing = 0, t0RunwayBusy = 0, t1 = 0, t2 = 0, t3 = 0;
  let hitlTotal = 0, hitl2a = 0, hitl2b = 0, nmacTotal = 0, immRiskTotal = 0, runwayBusyTotal = 0;
  let ghTotal = 0, ghRed = 0, ghAmber = 0, ghCol = 0, ghNmac = 0, ghHitl = 0;
  let hhTotal = 0, hhRed = 0, hhNmac = 0, hhHitl = 0;
  let ggTotal = 0, ggRed = 0, ggNmac = 0, ggHitl = 0;
  const byKind = {};
  const byCause = {};
  const byHitlKind = {};

  for (let i = 0; i < flatEvents.length; i++) {
    const e = flatEvents[i];
    const isRed = e.severity === 'red';
    const mt = Number.isFinite(e.maxTier) ? e.maxTier : (isRed ? 3 : 1);
    if (mt === 0) {
      t0++;
      if (e.hasRunwayBusy && e.primaryKind === 'go_around') t0RunwayBusy++;
      else t0Spacing++;
    } else if (mt === 1) t1++;
    else if (mt === 2) t2++;
    else t3++;
    if (isRed) red++; else amber++;
    if (e.collision) collisions++;
    if (e.nmac) nmacTotal++;
    if (e.hasImmediateRisk) immRiskTotal++;
    if (e.hasRunwayBusy) runwayBusyTotal++;
    if (e.hasTowerHitl) {
      hitlTotal++;
      const hks = Array.isArray(e.towerHitlKinds) && e.towerHitlKinds.length ? e.towerHitlKinds : [e.primaryKind];
      let has2a = false, has2b = false;
      for (const hk of hks) {
        byHitlKind[hk] = (byHitlKind[hk] ?? 0) + 1;
        if (ACTIVE_2A_KINDS.has(hk)) has2a = true;
        if (ADHOC_2B_KINDS.has(hk)) has2b = true;
      }
      if (has2a) hitl2a++;
      if (has2b) hitl2b++;
    }
    byKind[e.primaryKind] = (byKind[e.primaryKind] ?? 0) + 1;
    if (e.cause) byCause[e.cause] = (byCause[e.cause] ?? 0) + 1;

    if (e.pairClass === 'grob_harvard') {
      ghTotal++;
      if (isRed) ghRed++; else ghAmber++;
      if (e.collision) ghCol++;
      if (e.nmac) ghNmac++;
      if (e.hasTowerHitl) ghHitl++;
    } else if (e.pairClass === 'harvard_harvard') {
      hhTotal++;
      if (isRed) hhRed++;
      if (e.nmac) hhNmac++;
      if (e.hasTowerHitl) hhHitl++;
    } else {
      ggTotal++;
      if (isRed) ggRed++;
      if (e.nmac) ggNmac++;
      if (e.hasTowerHitl) ggHitl++;
    }
  }

  const unstableGoArounds = exp.unstableGoArounds ?? 0;
  const altRmsFt = (exp.altRmsWeight ?? 0) > 0 ? r1(Math.sqrt((exp.altRmsSqWeighted ?? 0) / exp.altRmsWeight)) : 0;
  const perchSpreadFt = (exp.perchSpreadWeight ?? 0) > 0 ? r1(Math.sqrt((exp.perchSpreadSqWeighted ?? 0) / exp.perchSpreadWeight)) : 0;
  const steppedOnCount = exp.steppedOnCount ?? 0;
  const commsBusyPct = hours > 0 && (exp.commsBusyWeighted ?? 0) > 0 ? r1(exp.commsBusyWeighted / hours) : 0;
  const towerTrafficCalls = Math.max(exp.towerTrafficCalls ?? 0, byHitlKind.tower_traffic_call ?? 0);
  const closedExtends = Math.max(exp.closedExtends ?? 0, byHitlKind.tower_closed_extend ?? 0);
  const closedUnables = Math.max(exp.closedUnables ?? 0, byHitlKind.tower_closed_unable ?? 0);
  const queueWaitSumSec = exp.queueWaitSumSec ?? 0;
  const queueWaitCount = exp.queueWaitCount ?? 0;
  const meanQueueWaitSec = queueWaitCount > 0 ? r2(queueWaitSumSec / queueWaitCount) : 0;
  const maxQueueWaitSec = r2(exp.maxQueueWaitSec ?? 0);
  const unseqFlyThroughs = exp.unseqFlyThroughs ?? 0;
  const unclearedGoArounds = exp.unclearedGoArounds ?? 0;
  const pflDelays = exp.pflDelays ?? 0;
  const hasPilotComms = unstableGoArounds > 0 || altRmsFt > 0 || perchSpreadFt > 0 || commsBusyPct > 0 || steppedOnCount > 0 || towerTrafficCalls > 0 || closedExtends > 0 || closedUnables > 0 || queueWaitCount > 0 || maxQueueWaitSec > 0 || unseqFlyThroughs > 0 || unclearedGoArounds > 0 || pflDelays > 0;
  const pflCount = exp.pflCount ?? 0;
  const pflLanded = exp.pflLanded ?? 0;
  const pflGoAround = exp.pflGoAround ?? 0;
  const pflEjected = exp.pflEjected ?? 0;
  const hasPflStats = pflCount > 0 || pflLanded > 0 || pflGoAround > 0 || pflEjected > 0;
  const groundDepartureCount = exp.groundDepartureCount ?? 0;
  const holdShortWaitSumSec = exp.holdShortWaitSumSec ?? 0;
  const holdShortWaitSamples = exp.holdShortWaitSamples ?? 0;
  const holdShortMeanWaitSec = holdShortWaitSamples > 0 ? r2(holdShortWaitSumSec / holdShortWaitSamples) : 0;
  const holdShortMaxWaitSec = r2(exp.holdShortMaxWaitSec ?? 0);
  const lineUpWaitCount = exp.lineUpWaitCount ?? 0;
  const hasGroundStats = groundDepartureCount > 0 || holdShortWaitSamples > 0 || lineUpWaitCount > 0;
  const waveCount = exp.waveCount ?? 0;
  const waveAircraftCount = exp.waveAircraftCount ?? 0;
  const hasWaveStats = waveCount > 0 || waveAircraftCount > 0;
  const formationPairCount = exp.formationPairCount ?? 0;
  const ohbStreamCount = exp.ohbStreamCount ?? 0;
  const gulapCount = exp.gulapCount ?? 0;
  const gulapClosedCount = exp.gulapClosedCount ?? 0;
  const siWingLandCount = exp.siWingLandCount ?? 0;
  const hasFormationStats = formationPairCount > 0;

  return {
    hours: r3(hours),
    ...(hasPilotComms ? {
      pilotComms: {
        unstableGoAroundsPerHr: hours > 0 ? r3(unstableGoArounds / hours) : 0,
        altRmsFt,
        perchSpreadFt,
        commsBusyPct,
        steppedOnPerHr: hours > 0 ? r3(steppedOnCount / hours) : 0,
        towerTrafficCallsPerHr: hours > 0 ? r3(towerTrafficCalls / hours) : 0,
        ...(closedExtends > 0 ? { closedExtendsPerHr: hours > 0 ? r3(closedExtends / hours) : 0 } : {}),
        ...(closedUnables > 0 ? { closedUnablesPerHr: hours > 0 ? r3(closedUnables / hours) : 0 } : {}),
        ...(queueWaitCount > 0 || maxQueueWaitSec > 0 ? { meanQueueWaitSec, maxQueueWaitSec, queueWaitCount, queueWaitSumSec: r2(queueWaitSumSec) } : {}),
        ...(unseqFlyThroughs > 0 ? { unseqFlyThroughs, unseqFlyThroughsPerHr: hours > 0 ? r3(unseqFlyThroughs / hours) : 0 } : {}),
        ...(unclearedGoArounds > 0 ? { unclearedGoArounds, unclearedGoAroundsPerHr: hours > 0 ? r3(unclearedGoArounds / hours) : 0 } : {}),
        ...(pflDelays > 0 ? { pflDelays, pflDelaysPerHr: hours > 0 ? r3(pflDelays / hours) : 0 } : {}),
      },
    } : {}),
    ...(hasPflStats ? {
      pflStats: {
        pflCount,
        pflLanded,
        pflGoAround,
        pflEjected,
        pflPerHr: hours > 0 ? r3(pflCount / hours) : 0,
      },
    } : {}),
    ...(hasGroundStats ? {
      groundStats: {
        groundDepartureCount,
        groundDeparturesPerHr: hours > 0 ? r3(groundDepartureCount / hours) : 0,
        holdShortMeanWaitSec,
        holdShortMaxWaitSec,
        holdShortWaitSumSec: r2(holdShortWaitSumSec),
        holdShortWaitSamples,
        lineUpWaitCount,
      },
    } : {}),
    ...(hasWaveStats ? {
      waveStats: {
        waveCount,
        waveAircraftCount,
        wavesPerHr: hours > 0 ? r3(waveCount / hours) : 0,
      },
    } : {}),
    ...(hasFormationStats ? {
      formationStats: {
        formationPairCount,
        ohbStreamCount,
        gulapCount,
        gulapClosedCount,
        siWingLandCount,
        formationPairsPerHr: hours > 0 ? r3(formationPairCount / hours) : 0,
      },
    } : {}),
    pairHours: r3(ghPairHours), // v1 alias
    pairExposure: {
      gh: r3(ghPairHours),
      hh: r3(hhPairHours),
      gg: r3(ggPairHours),
      all: r3(allPairHours),
    },
    throughput: {
      landingsPerHr: hours > 0 ? r3(exp.totalLandings / hours) : 0,
      touchAndGos: exp.touchAndGos,
      fullStops: exp.fullStops,
      totalLandings: exp.totalLandings,
      avgLapSec: exp.completedLaps > 0 ? r1(exp.lapDurationSumSec / exp.completedLaps) : null,
      realizedH: exp.runs > 0 ? r1(exp.realizedHSum / exp.runs) : 0,
      realizedG: exp.runs > 0 ? r1(exp.realizedGSum / exp.runs) : 0,
      spawnFailuresH: exp.spawnFailuresH,
      spawnFailuresG: exp.spawnFailuresG,
    },
    // Mutually exclusive 4-tier rollup by maxTier (sums exactly to all.total; zero double-counting):
    tiers: {
      routine_smm: {
        count: t0,
        spacingCount: t0Spacing,
        runwayBusyCount: t0RunwayBusy,
        perHr: poissonRateCI95(t0, hours),
        spacingPerHr: poissonRateCI95(t0Spacing, hours),
        runwayBusyPerHr: poissonRateCI95(t0RunwayBusy, hours),
        perAllPairHr: poissonRateCI95(t0, allPairHours),
      },
      pilot_abort: { count: t1, perHr: poissonRateCI95(t1, hours), perAllPairHr: poissonRateCI95(t1, allPairHours) },
      tower_hitl: { count: t2, perHr: poissonRateCI95(t2, hours), perAllPairHr: poissonRateCI95(t2, allPairHours) },
      nmac_critical: { count: t3, perHr: poissonRateCI95(t3, hours), perAllPairHr: poissonRateCI95(t3, allPairHours) },
    },
    // Orthogonal non-erased Aim 2 & Aim 3 metrics (Trap 1A / Rev 3 TR-224):
    orthogonal: {
      towerHitl: {
        count: hitlTotal,
        active2a: hitl2a,
        adHoc2b: hitl2b,
        perHr: poissonRateCI95(hitlTotal, hours),
        perAllPairHr: poissonRateCI95(hitlTotal, allPairHours),
        byHitlKind,
      },
      nmac: {
        count: nmacTotal,
        perHr: poissonRateCI95(nmacTotal, hours),
        perAllPairHr: poissonRateCI95(nmacTotal, allPairHours),
      },
      immediateRisk: {
        count: immRiskTotal,
        perHr: poissonRateCI95(immRiskTotal, hours),
        perAllPairHr: poissonRateCI95(immRiskTotal, allPairHours),
      },
      runwayBusy: {
        count: runwayBusyTotal,
        perHr: poissonRateCI95(runwayBusyTotal, hours),
      },
      collisions: {
        count: collisions,
        perHr: poissonRateCI95(collisions, hours),
      },
    },
    all: {
      total: flatEvents.length, red, amber, collisions, nmac: nmacTotal, towerHitl: hitlTotal,
      totalPerHr: poissonRateCI95(flatEvents.length, hours),
      redPerHr: poissonRateCI95(red, hours),
      amberPerHr: poissonRateCI95(amber, hours),
      colPerHr: poissonRateCI95(collisions, hours),
      nmacPerHr: poissonRateCI95(nmacTotal, hours),
      towerHitlPerHr: poissonRateCI95(hitlTotal, hours),
      totalPerPairHr: poissonRateCI95(flatEvents.length, allPairHours),
      redPerPairHr: poissonRateCI95(red, allPairHours),
      nmacPerPairHr: poissonRateCI95(nmacTotal, allPairHours),
    },
    grob_harvard: {
      total: ghTotal, red: ghRed, amber: ghAmber, collisions: ghCol, nmac: ghNmac, towerHitl: ghHitl,
      totalPerHr: poissonRateCI95(ghTotal, hours),
      redPerHr: poissonRateCI95(ghRed, hours),
      amberPerHr: poissonRateCI95(ghAmber, hours),
      colPerHr: poissonRateCI95(ghCol, hours),
      nmacPerHr: poissonRateCI95(ghNmac, hours),
      totalPerPairHr: poissonRateCI95(ghTotal, ghPairHours),
      redPerPairHr: poissonRateCI95(ghRed, ghPairHours),
      amberPerPairHr: poissonRateCI95(ghAmber, ghPairHours),
      nmacPerPairHr: poissonRateCI95(ghNmac, ghPairHours),
    },
    harvard_harvard: {
      total: hhTotal, red: hhRed, nmac: hhNmac, towerHitl: hhHitl,
      totalPerHr: poissonRateCI95(hhTotal, hours),
      redPerHr: poissonRateCI95(hhRed, hours),
      nmacPerHr: poissonRateCI95(hhNmac, hours),
      totalPerPairHr: poissonRateCI95(hhTotal, hhPairHours),
      redPerPairHr: poissonRateCI95(hhRed, hhPairHours),
      nmacPerPairHr: poissonRateCI95(hhNmac, hhPairHours),
    },
    grob_grob: {
      total: ggTotal, red: ggRed, nmac: ggNmac, towerHitl: ggHitl,
      totalPerHr: poissonRateCI95(ggTotal, hours),
      redPerHr: poissonRateCI95(ggRed, hours),
      nmacPerHr: poissonRateCI95(ggNmac, hours),
      totalPerPairHr: poissonRateCI95(ggTotal, ggPairHours),
      redPerPairHr: poissonRateCI95(ggRed, ggPairHours),
      nmacPerPairHr: poissonRateCI95(ggNmac, ggPairHours),
    },
    byKind,
    byCause,
  };
}

/**
 * Computes paired-seed difference statistics (`trackA` minus `trackB` across identical seeds) using Student-t 95% CIs
 * (Cold-Audit Trap 3 fix: fair All-Traffic comparison at equal total N = H + G).
 */
function pairedTrackComparison(scenarios, flatEvents, rawExposure, trackA, trackB) {
  const bySeedA = new Map();
  const bySeedB = new Map();
  for (let i = 0; i < scenarios.length; i++) {
    if (scenarios[i].track === trackA) bySeedA.set(scenarios[i].seed, i);
    else if (scenarios[i].track === trackB) bySeedB.set(scenarios[i].seed, i);
  }
  const eventsBySIdx = new Map();
  for (let i = 0; i < flatEvents.length; i++) {
    const e = flatEvents[i];
    let arr = eventsBySIdx.get(e.sIdx);
    if (!arr) { arr = []; eventsBySIdx.set(e.sIdx, arr); }
    arr.push(e);
  }

  const metricsOf = (sIdx) => {
    const sc = scenarios[sIdx];
    const ex = rawExposure[sIdx];
    const hrs = ex.durationHours > 0 ? ex.durationHours : 1;
    const allPH = ex.allPairExpHours > 0 ? ex.allPairExpHours : 0;
    const evs = eventsBySIdx.get(sIdx) ?? [];
    let t0 = 0, t1 = 0, t3 = 0, hitl = 0, nmac = 0, col = 0;
    for (const e of evs) {
      if (e.maxTier === 0) t0++;
      else if (e.maxTier === 1) t1++;
      else if (e.maxTier === 3) t3++;
      if (e.hasTowerHitl) hitl++;
      if (e.nmac) nmac++;
      if (e.collision) col++;
    }
    return {
      nmacCriticalPerHr: t3 / hrs,
      nmacCriticalPerAllPairHr: allPH > 0 ? t3 / allPH : NaN,
      nmacPerHr: nmac / hrs,
      nmacPerAllPairHr: allPH > 0 ? nmac / allPH : NaN,
      towerHitlPerHr: hitl / hrs,
      pilotAbortPerHr: t1 / hrs,
      routineSmmPerHr: t0 / hrs,
      collisionsPerHr: col / hrs,
      landingsPerHr: sc.landingsPerHr ?? 0,
    };
  };

  const keys = [
    'nmacCriticalPerHr', 'nmacCriticalPerAllPairHr', 'nmacPerHr', 'nmacPerAllPairHr',
    'towerHitlPerHr', 'pilotAbortPerHr', 'routineSmmPerHr', 'collisionsPerHr', 'landingsPerHr',
  ];
  const buckets = Object.fromEntries(keys.map((k) => [k, []]));
  let pairedSeeds = 0;
  for (const [seed, idxA] of bySeedA.entries()) {
    const idxB = bySeedB.get(seed);
    if (idxB === undefined) continue;
    pairedSeeds++;
    const mA = metricsOf(idxA), mB = metricsOf(idxB);
    for (const k of keys) {
      if (Number.isFinite(mA[k]) && Number.isFinite(mB[k])) buckets[k].push(mA[k] - mB[k]);
    }
  }
  const out = { trackA, trackB, pairedSeeds };
  for (const k of keys) out[k] = pairedDiffCI95(buckets[k]);
  return out;
}

/**
 * Aggregates the Fleet-Mix Risk Matrix (overall + stratified by wind bucket), reporting both target
 * `(H, G)` and realized `(realizedH, realizedG)` plus spawn failures (Trap 2 & Trap 5).
 * When no `'fleet_matrix'` track exists, falls back to baseline `'study_tower_on'` (`errorProfile === 'none'`).
 * Exported for PR B UI.
 */
export function aggregateFleetMatrix(scenarios, flatEvents, rawExposure) {
  let sourceTrack = 'fleet_matrix';
  let matrixScenarios = scenarios.filter((s) => s.track === 'fleet_matrix');
  if (!matrixScenarios.length) {
    sourceTrack = 'study_tower_on';
    matrixScenarios = scenarios.filter(
      (s) => s.track === 'study_tower_on' && (s.errorProfile ?? 'none') === 'none',
    );
  }
  if (!matrixScenarios.length) {
    return { axes: { harvards: [], grobs: [] }, cells: [] };
  }
  const validSIdx = new Set(matrixScenarios.map((s) => s.sIdx));
  const hSet = new Set(), gSet = new Set();
  const byCell = new Map();
  const eventsBySIdx = new Map();
  for (const e of flatEvents) {
    if (e.track !== sourceTrack || !validSIdx.has(e.sIdx)) continue;
    let arr = eventsBySIdx.get(e.sIdx);
    if (!arr) { arr = []; eventsBySIdx.set(e.sIdx, arr); }
    arr.push(e);
  }

  for (const sc of matrixScenarios) {
    hSet.add(sc.harvards);
    gSet.add(sc.grobs);
    const key = `${sc.harvards}_${sc.grobs}`;
    let grp = byCell.get(key);
    if (!grp) { grp = { harvards: sc.harvards, grobs: sc.grobs, items: [] }; byCell.set(key, grp); }
    grp.items.push(sc);
  }

  const aggList = (items) => {
    let hours = 0, ghPairHours = 0, allPairHours = 0, realizedHSum = 0, realizedGSum = 0;
    let totalLandings = 0, completedLaps = 0, lapDurationSumSec = 0, spawnFailuresH = 0, spawnFailuresG = 0;
    let t0 = 0, t0Spacing = 0, t0RunwayBusy = 0, t1 = 0, t2 = 0, t3 = 0, hitl = 0, nmac = 0, col = 0;
    for (const sc of items) {
      const ex = rawExposure?.[sc.sIdx] ?? { durationHours: sc.durationHours ?? 0, ghPairExpHours: sc.ghPairExpHours ?? 0, allPairExpHours: sc.allPairExpHours ?? 0 };
      hours += ex.durationHours;
      ghPairHours += ex.ghPairExpHours;
      allPairHours += ex.allPairExpHours;
      realizedHSum += ex.realizedH ?? sc.realizedH ?? sc.avgHarvardsAirborne ?? 0;
      realizedGSum += ex.realizedG ?? sc.realizedG ?? sc.avgGrobsAirborne ?? 0;
      totalLandings += ex.totalLandings ?? sc.totalLandings ?? 0;
      completedLaps += ex.completedLaps ?? sc.completedLaps ?? 0;
      lapDurationSumSec += ex.lapDurationSumSec ?? sc.lapDurationSumSec ?? 0;
      spawnFailuresH += ex.spawnFailuresH ?? sc.spawnFailures?.harvard ?? 0;
      spawnFailuresG += ex.spawnFailuresG ?? sc.spawnFailures?.grob ?? 0;
      const evs = eventsBySIdx.get(sc.sIdx) ?? [];
      for (const e of evs) {
        if (e.maxTier === 0) {
          t0++;
          if (e.hasRunwayBusy && e.primaryKind === 'go_around') t0RunwayBusy++;
          else t0Spacing++;
        } else if (e.maxTier === 1) t1++;
        else if (e.maxTier === 2) t2++;
        else t3++;
        if (e.hasTowerHitl) hitl++;
        if (e.nmac) nmac++;
        if (e.collision) col++;
      }
    }
    const runs = items.length;
    return {
      runs,
      hours: r3(hours),
      allPairExpHours: r3(allPairHours),
      ghPairExpHours: r3(ghPairHours),
      realizedH: runs > 0 ? r1(realizedHSum / runs) : 0,
      realizedG: runs > 0 ? r1(realizedGSum / runs) : 0,
      spawnFailuresH,
      spawnFailuresG,
      tierCounts: [t0, t1, t2, t3],
      routineSpacingCount: t0Spacing,
      routineRunwayBusyCount: t0RunwayBusy,
      towerHitlCount: hitl,
      nmacCount: nmac,
      collisionCount: col,
      routineSmmPerHr: poissonRateCI95(t0, hours),
      routineSpacingPerHr: poissonRateCI95(t0Spacing, hours),
      routineRunwayBusyPerHr: poissonRateCI95(t0RunwayBusy, hours),
      towerHitlPerHr: poissonRateCI95(hitl, hours),
      nmacCriticalPerHr: poissonRateCI95(t3, hours),
      nmacPerHr: poissonRateCI95(nmac, hours),
      pilotAbortPerHr: poissonRateCI95(t1, hours),
      landingsPerHr: hours > 0 ? r3(totalLandings / hours) : 0,
      avgLapSec: completedLaps > 0 ? r1(lapDurationSumSec / completedLaps) : null,
    };
  };

  const windOrder = [...ENVELOPE_WIND_BUCKETS, ...Object.keys(MC_STUDY_WINDS)];
  const cells = [];
  for (const grp of byCell.values()) {
    const byWind = {};
    for (const wb of windOrder) {
      const sub = grp.items.filter((s) => s.windBucket === wb);
      if (sub.length) byWind[wb] = aggList(sub);
    }
    cells.push({
      harvards: grp.harvards,
      grobs: grp.grobs,
      ...aggList(grp.items),
      byWind,
    });
  }
  cells.sort((a, b) => a.harvards - b.harvards || a.grobs - b.grobs);
  return {
    axes: {
      harvards: [...hSet].sort((a, b) => a - b),
      grobs: [...gSet].sort((a, b) => a - b),
    },
    cells,
  };
}

/**
 * Aggregates the Rev 3 Study Matrix (`study_tower_on`, `study_tower_off`, `study_error_tower_on`, `study_error_tower_off`)
 * across 3 fixed Runway 29L winds (`hw_10`, `lxw_25`, `rxw_25`), fleet mixes, Tower ON/OFF, and optional Student Error arm,
 * with composite-key paired Student-t 95% CIs (TR-226, Catch #12). Returns `null` if no `study_*` tracks exist.
 */
export function aggregateStudyMatrix(scenarios, flatEvents, rawExposure) {
  const indexed = [];
  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    if (typeof sc?.track !== 'string' || !sc.track.startsWith('study_')) continue;
    const sIdx = Number.isInteger(sc.sIdx) ? sc.sIdx : i;
    indexed.push({ sc, sIdx });
  }
  if (!indexed.length) return null;

  const towerOf = (sc) => sc.towerMode ?? (sc.proceduresOnly ? 'off' : 'on');
  const errOf = (sc) => sc.errorProfile
    ?? ((sc.track === 'study_error_tower_on' || sc.track === 'study_error_tower_off') ? 'student' : 'none');
  const pilotOf = (sc) => (typeof sc.pilotProfile === 'string' && sc.pilotProfile ? sc.pilotProfile : 'ideal');
  const tempTagOf = (sc) => normalizeTempTag(sc.tempTag, sc.fieldTempC);
  const pflOf = (sc) => normalizePflMode(sc.pflMode);
  const vhfOf = (sc) => (sc.vhfClearanceQueue ? 1 : 0);
  const radioOf = (sc) => (sc.annexJRadio || sc.vhfClearanceQueue ? 1 : 0);
  const gdepOf = (sc) => (sc.groundDepartures ? 1 : 0);
  const wavesOf = (sc) => normalizeArrivalWaves(sc.arrivalWaves);
  const formOf = (sc) => normalizeFormationShare(sc.formationShare);
  const isErrOn = (sc) => errOf(sc) === 'student' || isPilotProfileActive(pilotOf(sc));
  const repOf = (sc) => (Number.isFinite(sc.repeatIdx) ? sc.repeatIdx : sc.seed);

  const studySIdxSet = new Set(indexed.map((it) => it.sIdx));
  const eventsBySIdx = new Map();
  for (let i = 0; i < flatEvents.length; i++) {
    const e = flatEvents[i];
    if (!studySIdxSet.has(e.sIdx)) continue;
    let arr = eventsBySIdx.get(e.sIdx);
    if (!arr) { arr = []; eventsBySIdx.set(e.sIdx, arr); }
    arr.push(e);
  }

  const presentStudyWinds = new Set(indexed.map(({ sc }) => sc.windBucket));
  const canonicalStudyWindIds = Object.keys(MC_STUDY_WINDS);
  const matchedStudyWindIds = canonicalStudyWindIds.filter((wId) => presentStudyWinds.has(wId));
  const studyWindIds = matchedStudyWindIds.length ? matchedStudyWindIds : canonicalStudyWindIds;
  const winds = {};
  for (const wId of studyWindIds) winds[wId] = { ...MC_STUDY_WINDS[wId] };

  const hSet = new Set();
  const gSet = new Set();
  const tempSet = new Set();
  const pilotSet = new Set();
  const pflSet = new Set();
  const waveSet = new Set();
  const formSet = new Set();
  const hasOffArm = indexed.some(({ sc }) => !isErrOn(sc));
  const hasOnArm = indexed.some(({ sc }) => isErrOn(sc));
  const hasErrorArm = hasOffArm && hasOnArm;

  const byCell = new Map();
  for (const item of indexed) {
    const { sc } = item;
    hSet.add(sc.harvards);
    gSet.add(sc.grobs);
    const tMode = towerOf(sc);
    const eProf = errOf(sc);
    const pProf = pilotOf(sc);
    const tTag = tempTagOf(sc);
    const pfl = pflOf(sc);
    const wMode = wavesOf(sc);
    const fShare = formOf(sc);
    tempSet.add(tTag);
    pilotSet.add(pProf);
    pflSet.add(pfl);
    waveSet.add(wMode);
    formSet.add(fShare);
    const key = `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${tMode}_${eProf}_${scenarioOpsKey(sc)}`;
    let grp = byCell.get(key);
    if (!grp) {
      grp = {
        harvards: sc.harvards,
        grobs: sc.grobs,
        windBucket: sc.windBucket,
        towerMode: tMode,
        errorProfile: eProf,
        pilotProfile: pProf,
        tempTag: tTag,
        pflMode: pfl,
        annexJRadio: Boolean(radioOf(sc)),
        vhfClearanceQueue: Boolean(vhfOf(sc)),
        groundDepartures: Boolean(gdepOf(sc)),
        arrivalWaves: wMode,
        formationShare: fShare,
        items: [],
      };
      byCell.set(key, grp);
    }
    grp.items.push(item);
  }

  const aggStudyItems = (items) => {
    let hours = 0, ghPairHours = 0, allPairHours = 0, realizedHSum = 0, realizedGSum = 0;
    let totalLandings = 0, completedLaps = 0, lapDurationSumSec = 0, spawnFailuresH = 0, spawnFailuresG = 0;
    let t0 = 0, t0Spacing = 0, t0RunwayBusy = 0, t1 = 0, t2 = 0, t3 = 0;
    let hitl = 0, hitl2a = 0, hitl2b = 0, nmac = 0, col = 0, runwayBusyTotal = 0, pilotErrorTotal = 0;
    let groundDepartureCount = 0, holdShortWaitSumSec = 0, holdShortWaitSamples = 0, holdShortMaxWaitSec = 0, lineUpWaitCount = 0;
    let waveCount = 0, waveAircraftCount = 0;
    let formationPairCount = 0, ohbStreamCount = 0, gulapCount = 0, gulapClosedCount = 0, siWingLandCount = 0;
    const byHitlKind = {};

    for (const { sc, sIdx } of items) {
      const ex = rawExposure?.[sIdx] ?? {
        durationHours: sc.durationHours ?? 0,
        ghPairExpHours: sc.ghPairExpHours ?? 0,
        allPairExpHours: sc.allPairExpHours ?? 0,
      };
      hours += ex.durationHours ?? 0;
      ghPairHours += ex.ghPairExpHours ?? 0;
      allPairHours += ex.allPairExpHours ?? 0;
      realizedHSum += ex.realizedH ?? sc.realizedH ?? sc.avgHarvardsAirborne ?? 0;
      realizedGSum += ex.realizedG ?? sc.realizedG ?? sc.avgGrobsAirborne ?? 0;
      totalLandings += ex.totalLandings ?? sc.totalLandings ?? 0;
      completedLaps += ex.completedLaps ?? sc.completedLaps ?? 0;
      lapDurationSumSec += ex.lapDurationSumSec ?? sc.lapDurationSumSec ?? 0;
      spawnFailuresH += ex.spawnFailuresH ?? sc.spawnFailures?.harvard ?? 0;
      spawnFailuresG += ex.spawnFailuresG ?? sc.spawnFailures?.grob ?? 0;
      const scGround = sc.groundStats ?? null;
      const gDep = Math.max(0, Math.round(ex.groundDepartureCount ?? scGround?.groundDepartureCount ?? 0));
      const gWaitSamples = Math.max(0, Math.round(ex.holdShortWaitSamples ?? scGround?.holdShortWaitSamples ?? (gDep > 0 && Number.isFinite(scGround?.holdShortMeanWaitSec) ? gDep : 0)));
      const gWaitSum = Math.max(0, Number.isFinite(ex.holdShortWaitSumSec) ? ex.holdShortWaitSumSec : (Number.isFinite(scGround?.holdShortWaitSumSec) ? scGround.holdShortWaitSumSec : (scGround?.holdShortMeanWaitSec ?? 0) * gWaitSamples));
      const gWaitMax = Math.max(0, Number(ex.holdShortMaxWaitSec ?? scGround?.holdShortMaxWaitSec ?? 0) || 0);
      const gLuaw = Math.max(0, Math.round(ex.lineUpWaitCount ?? scGround?.lineUpWaitCount ?? 0));
      groundDepartureCount += gDep;
      holdShortWaitSumSec += gWaitSum;
      holdShortWaitSamples += gWaitSamples;
      holdShortMaxWaitSec = Math.max(holdShortMaxWaitSec, gWaitMax);
      lineUpWaitCount += gLuaw;
      const scWaves = sc.waveStats ?? null;
      waveCount += Math.max(0, Math.round(ex.waveCount ?? scWaves?.waveCount ?? sc.waveCount ?? 0));
      waveAircraftCount += Math.max(0, Math.round(ex.waveAircraftCount ?? scWaves?.waveAircraftCount ?? sc.waveAircraftCount ?? 0));
      const scForm = sc.formationStats ?? null;
      formationPairCount += Math.max(0, Math.round(ex.formationPairCount ?? scForm?.formationPairCount ?? 0));
      ohbStreamCount += Math.max(0, Math.round(ex.ohbStreamCount ?? scForm?.ohbStreamCount ?? 0));
      gulapCount += Math.max(0, Math.round(ex.gulapCount ?? scForm?.gulapCount ?? 0));
      gulapClosedCount += Math.max(0, Math.round(ex.gulapClosedCount ?? scForm?.gulapClosedCount ?? 0));
      siWingLandCount += Math.max(0, Math.round(ex.siWingLandCount ?? scForm?.siWingLandCount ?? 0));

      const evs = eventsBySIdx.get(sIdx) ?? [];
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        const mt = Number.isFinite(e.maxTier) ? e.maxTier : (e.severity === 'red' ? 3 : 1);
        if (mt === 0) {
          t0++;
          if (e.hasRunwayBusy && (e.primaryKind === 'go_around' || e.primaryKind === 'runway_busy')) t0RunwayBusy++;
          else t0Spacing++;
        } else if (mt === 1) t1++;
        else if (mt === 2) t2++;
        else t3++;
        if (e.hasRunwayBusy) runwayBusyTotal++;
        if (e.hasPilotError) pilotErrorTotal++;
        if (e.hasTowerHitl) {
          hitl++;
          const hks = Array.isArray(e.towerHitlKinds) && e.towerHitlKinds.length ? e.towerHitlKinds : [e.primaryKind];
          let has2a = false, has2b = false;
          for (const hk of hks) {
            byHitlKind[hk] = (byHitlKind[hk] ?? 0) + 1;
            if (ACTIVE_2A_KINDS.has(hk)) has2a = true;
            if (ADHOC_2B_KINDS.has(hk)) has2b = true;
          }
          if (has2a) hitl2a++;
          if (has2b) hitl2b++;
        }
        if (e.nmac) nmac++;
        if (e.collision) col++;
      }
    }

    const runs = items.length;
    const hasGroundStats = groundDepartureCount > 0 || holdShortWaitSamples > 0 || lineUpWaitCount > 0;
    const hasWaveStats = waveCount > 0 || waveAircraftCount > 0;
    const hasFormationStats = formationPairCount > 0;
    return {
      runs,
      hours: r3(hours),
      allPairExpHours: r3(allPairHours),
      ghPairExpHours: r3(ghPairHours),
      realizedH: runs > 0 ? r1(realizedHSum / runs) : 0,
      realizedG: runs > 0 ? r1(realizedGSum / runs) : 0,
      spawnFailuresH,
      spawnFailuresG,
      landingsPerHr: hours > 0 ? r3(totalLandings / hours) : 0,
      avgLapSec: completedLaps > 0 ? r1(lapDurationSumSec / completedLaps) : null,
      ...(hasGroundStats ? {
        groundStats: {
          groundDepartureCount,
          groundDeparturesPerHr: hours > 0 ? r3(groundDepartureCount / hours) : 0,
          holdShortMeanWaitSec: holdShortWaitSamples > 0 ? r2(holdShortWaitSumSec / holdShortWaitSamples) : 0,
          holdShortMaxWaitSec: r2(holdShortMaxWaitSec),
          holdShortWaitSumSec: r2(holdShortWaitSumSec),
          holdShortWaitSamples,
          lineUpWaitCount,
        },
      } : {}),
      ...(hasWaveStats ? {
        waveStats: {
          waveCount,
          waveAircraftCount,
          wavesPerHr: hours > 0 ? r3(waveCount / hours) : 0,
        },
      } : {}),
      ...(hasFormationStats ? {
        formationStats: {
          formationPairCount,
          ohbStreamCount,
          gulapCount,
          gulapClosedCount,
          siWingLandCount,
          formationPairsPerHr: hours > 0 ? r3(formationPairCount / hours) : 0,
        },
      } : {}),
      tierCounts: [t0, t1, t2, t3],
      routineSpacingCount: t0Spacing,
      routineRunwayBusyCount: t0RunwayBusy,
      runwayBusyTotalCount: runwayBusyTotal,
      pilotErrorCount: pilotErrorTotal,
      towerHitlCount: hitl,
      towerHitl2aCount: hitl2a,
      towerHitl2bCount: hitl2b,
      byHitlKind,
      nmacCount: nmac,
      collisionCount: col,
      routineSmmPerHr: poissonRateCI95(t0, hours),
      routineSpacingPerHr: poissonRateCI95(t0Spacing, hours),
      routineRunwayBusyPerHr: poissonRateCI95(t0RunwayBusy, hours),
      pilotAbortPerHr: poissonRateCI95(t1, hours),
      towerHitlPerHr: poissonRateCI95(hitl, hours),
      towerHitl2aPerHr: poissonRateCI95(hitl2a, hours),
      towerHitl2bPerHr: poissonRateCI95(hitl2b, hours),
      nmacCriticalPerHr: poissonRateCI95(t3, hours),
      nmacPerHr: poissonRateCI95(nmac, hours),
      collisionsPerHr: poissonRateCI95(col, hours),
    };
  };

  const windRank = (w) => {
    const idx = studyWindIds.indexOf(w);
    return idx >= 0 ? idx : 99;
  };
  const tempRank = (t) => {
    const idx = TEMP_TAG_SORT_ORDER.indexOf(t);
    return idx >= 0 ? idx : 9;
  };
  const orderedTemps = TEMP_TAG_SORT_ORDER.filter((t) => tempSet.has(t));
  const cells = [];
  for (const grp of byCell.values()) {
    cells.push({
      harvards: grp.harvards,
      grobs: grp.grobs,
      windBucket: grp.windBucket,
      towerMode: grp.towerMode,
      errorProfile: grp.errorProfile,
      pilotProfile: grp.pilotProfile,
      tempTag: grp.tempTag,
      pflMode: grp.pflMode,
      ...(grp.groundDepartures ? { groundDepartures: true } : {}),
      ...(grp.arrivalWaves && grp.arrivalWaves !== 'off' ? { arrivalWaves: grp.arrivalWaves } : {}),
      ...(grp.formationShare > 0 ? { formationShare: grp.formationShare } : {}),
      ...aggStudyItems(grp.items),
    });
  }
  cells.sort((a, b) =>
    ((a.errorProfile === 'none' && !isPilotProfileActive(a.pilotProfile) ? 0 : 1)
      - (b.errorProfile === 'none' && !isPilotProfileActive(b.pilotProfile) ? 0 : 1))
    || ((a.pilotProfile ?? 'ideal').localeCompare(b.pilotProfile ?? 'ideal'))
    || (tempRank(a.tempTag) - tempRank(b.tempTag))
    || ((a.pflMode ?? 'off').localeCompare(b.pflMode ?? 'off'))
    || ((a.arrivalWaves ?? 'off').localeCompare(b.arrivalWaves ?? 'off'))
    || (normalizeFormationShare(a.formationShare) - normalizeFormationShare(b.formationShare))
    || ((a.towerMode === 'on' ? 0 : 1) - (b.towerMode === 'on' ? 0 : 1))
    || (windRank(a.windBucket) - windRank(b.windBucket))
    || (a.harvards - b.harvards)
    || (a.grobs - b.grobs));

  // Wind x Tower summaries over baseline mixed cells (grobs > 0) so Tower ON vs OFF compare identical fleet mixes:
  const byWindAndTower = {};
  const byWindAllOn = {};
  const isBaselineArm = (sc) => !hasOffArm || !isErrOn(sc);
  for (const wId of studyWindIds) {
    const onMixed = indexed.filter(({ sc }) => sc.windBucket === wId && towerOf(sc) === 'on' && isBaselineArm(sc) && sc.grobs > 0);
    const offMixed = indexed.filter(({ sc }) => sc.windBucket === wId && towerOf(sc) === 'off' && isBaselineArm(sc) && sc.grobs > 0);
    const onAll = indexed.filter(({ sc }) => sc.windBucket === wId && towerOf(sc) === 'on' && isBaselineArm(sc));
    byWindAndTower[`${wId}_on`] = { windBucket: wId, towerMode: 'on', ...aggStudyItems(onMixed) };
    byWindAndTower[`${wId}_off`] = { windBucket: wId, towerMode: 'off', ...aggStudyItems(offMixed) };
    byWindAllOn[wId] = { windBucket: wId, towerMode: 'on', ...aggStudyItems(onAll) };
  }

  // Per-scenario metrics & composite-key paired Student-t 95% CIs (Catch #12):
  const metricsOf = ({ sc, sIdx }) => {
    const ex = rawExposure?.[sIdx];
    const hrs = ex?.durationHours > 0 ? ex.durationHours : (sc.durationHours > 0 ? sc.durationHours : 1);
    const evs = eventsBySIdx.get(sIdx) ?? [];
    let t0 = 0, t0Spacing = 0, t0RunwayBusy = 0, t1 = 0, t3 = 0, hitl = 0, nmac = 0, col = 0;
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      const mt = Number.isFinite(e.maxTier) ? e.maxTier : (e.severity === 'red' ? 3 : 1);
      if (mt === 0) {
        t0++;
        if (e.hasRunwayBusy && (e.primaryKind === 'go_around' || e.primaryKind === 'runway_busy')) t0RunwayBusy++;
        else t0Spacing++;
      } else if (mt === 1) t1++;
      else if (mt === 3) t3++;
      if (e.hasTowerHitl) hitl++;
      if (e.nmac) nmac++;
      if (e.collision) col++;
    }
    const landingsPerHr = ex ? (hrs > 0 ? (ex.totalLandings ?? 0) / hrs : 0) : (sc.landingsPerHr ?? 0);
    return {
      nmacCriticalPerHr: t3 / hrs,
      nmacPerHr: nmac / hrs,
      towerHitlPerHr: hitl / hrs,
      pilotAbortPerHr: t1 / hrs,
      routineSmmPerHr: t0 / hrs,
      routineSpacingPerHr: t0Spacing / hrs,
      routineRunwayBusyPerHr: t0RunwayBusy / hrs,
      collisionsPerHr: col / hrs,
      landingsPerHr,
    };
  };

  const pairedComposite = (listA, listB, keyFn) => {
    const mapA = new Map();
    const mapB = new Map();
    for (const item of listA) mapA.set(keyFn(item.sc), item);
    for (const item of listB) mapB.set(keyFn(item.sc), item);
    const buckets = Object.fromEntries(STUDY_PAIR_METRICS.map((k) => [k, []]));
    let pairedSeeds = 0;
    for (const [key, itemA] of mapA.entries()) {
      const itemB = mapB.get(key);
      if (!itemB) continue;
      pairedSeeds++;
      const mA = metricsOf(itemA);
      const mB = metricsOf(itemB);
      for (const k of STUDY_PAIR_METRICS) {
        if (Number.isFinite(mA[k]) && Number.isFinite(mB[k])) buckets[k].push(mA[k] - mB[k]);
      }
    }
    const out = { pairedSeeds };
    for (const k of STUDY_PAIR_METRICS) out[k] = pairedDiffCI95(buckets[k]);
    return out;
  };

  const sortedH = [...hSet].sort((a, b) => a - b);
  const sortedG = [...gSet].sort((a, b) => a - b);
  const baseAll = indexed.filter(({ sc }) => isBaselineArm(sc));
  const baseOn = baseAll.filter(({ sc }) => towerOf(sc) === 'on');
  const baseOff = baseAll.filter(({ sc }) => towerOf(sc) === 'off');

  const byTemp = {};
  for (const tTag of orderedTemps) {
    byTemp[tTag] = { tempTag: tTag, ...aggStudyItems(baseAll.filter(({ sc }) => tempTagOf(sc) === tTag)) };
  }

  // 1. Tower ON minus Tower OFF (paired across all operational dimensions + repeatIdx):
  const keyTower = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${errOf(sc)}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  const towerByWind = {};
  for (const wId of studyWindIds) {
    towerByWind[wId] = pairedComposite(
      baseOn.filter(({ sc }) => sc.windBucket === wId),
      baseOff.filter(({ sc }) => sc.windBucket === wId),
      keyTower,
    );
  }
  const towerByFleetMix = {};
  for (const h of sortedH) {
    for (const g of sortedG) {
      if (!(g > 0)) continue;
      const subOn = baseOn.filter(({ sc }) => sc.harvards === h && sc.grobs === g);
      const subOff = baseOff.filter(({ sc }) => sc.harvards === h && sc.grobs === g);
      if (subOn.length || subOff.length) {
        towerByFleetMix[`${h}H_${g}G`] = pairedComposite(subOn, subOff, keyTower);
      }
    }
  }
  const towerOnMinusOff = {
    overall: pairedComposite(baseOn, baseOff, keyTower),
    byWind: towerByWind,
    byFleetMix: towerByFleetMix,
  };

  // 2. RXW minus HW & LXW minus HW (paired across all operational dimensions + repeatIdx):
  const keyWind = (sc) => `${sc.harvards}_${sc.grobs}_${towerOf(sc)}_${errOf(sc)}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  const hasStudyWind = (wId) => studyWindIds.includes(wId);
  const buildWindContrast = (targetWind) => {
    if (!hasStudyWind(targetWind) || !hasStudyWind('hw_10')) return null;
    const listA = baseAll.filter(({ sc }) => sc.windBucket === targetWind);
    const listB = baseAll.filter(({ sc }) => sc.windBucket === 'hw_10');
    if (!listA.length || !listB.length) return null;
    return {
      overall: pairedComposite(listA, listB, keyWind),
      byTowerMode: {
        on: pairedComposite(
          listA.filter(({ sc }) => towerOf(sc) === 'on'),
          listB.filter(({ sc }) => towerOf(sc) === 'on'),
          keyWind,
        ),
        off: pairedComposite(
          listA.filter(({ sc }) => towerOf(sc) === 'off'),
          listB.filter(({ sc }) => towerOf(sc) === 'off'),
          keyWind,
        ),
      },
    };
  };
  const rxwMinusHw = buildWindContrast('rxw_25');
  const lxwMinusHw = buildWindContrast('lxw_25');

  // 3. Student Error or Pilot OODA ON minus OFF (paired across all non-pilot operational dimensions + repeatIdx; null when !hasErrorArm):
  let errorOnMinusOff = null;
  if (hasErrorArm) {
    const keyErr = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${towerOf(sc)}_${scenarioOpsKey(sc, { exclude: ['pilotProfile'] })}_${repOf(sc)}`;
    const errOn = indexed.filter(({ sc }) => isErrOn(sc));
    const errOff = indexed.filter(({ sc }) => !isErrOn(sc));
    const activePilots = [...new Set(errOn.map(({ sc }) => pilotOf(sc)).filter((p) => isPilotProfileActive(p)))];
    const errByWind = {};
    for (const wId of studyWindIds) {
      errByWind[wId] = pairedComposite(
        errOn.filter(({ sc }) => sc.windBucket === wId),
        errOff.filter(({ sc }) => sc.windBucket === wId),
        keyErr,
      );
    }
    const errByTemp = {};
    for (const tTag of orderedTemps) {
      errByTemp[tTag] = pairedComposite(
        errOn.filter(({ sc }) => tempTagOf(sc) === tTag),
        errOff.filter(({ sc }) => tempTagOf(sc) === tTag),
        keyErr,
      );
    }
    errorOnMinusOff = {
      armKind: activePilots.length ? 'pilot_profile' : 'student_error',
      activePilotProfiles: activePilots,
      overall: pairedComposite(errOn, errOff, keyErr),
      byTowerMode: {
        on: pairedComposite(
          errOn.filter(({ sc }) => towerOf(sc) === 'on'),
          errOff.filter(({ sc }) => towerOf(sc) === 'on'),
          keyErr,
        ),
        off: pairedComposite(
          errOn.filter(({ sc }) => towerOf(sc) === 'off'),
          errOff.filter(({ sc }) => towerOf(sc) === 'off'),
          keyErr,
        ),
      },
      byWind: errByWind,
      byTemp: errByTemp,
    };
  }

  // 4. Mixed Fleet minus Harvards-Only control (per mix, paired across all operational dimensions + repeatIdx):
  const keyMixed = (sc) => `${sc.harvards}_${sc.windBucket}_${scenarioOpsKey(sc)}_${repOf(sc)}`;
  const mixedByFleetMix = {};
  for (const h of sortedH) {
    const ctrl = baseOn.filter(({ sc }) => sc.harvards === h && sc.grobs === 0);
    for (const g of sortedG) {
      if (!(g > 0)) continue;
      const mixed = baseOn.filter(({ sc }) => sc.harvards === h && sc.grobs === g);
      if (mixed.length || ctrl.length) {
        mixedByFleetMix[`${h}H_${g}G`] = pairedComposite(mixed, ctrl, keyMixed);
      }
    }
  }
  const mixedMinusHarvardOnly = { byFleetMix: mixedByFleetMix };

  // 5. Seasonal Temp Contrasts (Hot +30C minus Std, Cold -30C minus Std; paired across all non-temp operational dimensions + repeatIdx):
  const keyTemp = (sc) => `${sc.harvards}_${sc.grobs}_${sc.windBucket}_${towerOf(sc)}_${errOf(sc)}_${scenarioOpsKey(sc, { exclude: ['tempTag'] })}_${repOf(sc)}`;
  const buildTempContrast = (targetTemp) => {
    if (!tempSet.has(targetTemp) || !tempSet.has('standard')) return null;
    const listA = baseAll.filter(({ sc }) => tempTagOf(sc) === targetTemp);
    const listB = baseAll.filter(({ sc }) => tempTagOf(sc) === 'standard');
    if (!listA.length || !listB.length) return null;
    const byWindTemp = {};
    for (const wId of studyWindIds) {
      byWindTemp[wId] = pairedComposite(
        listA.filter(({ sc }) => sc.windBucket === wId),
        listB.filter(({ sc }) => sc.windBucket === wId),
        keyTemp,
      );
    }
    return {
      overall: pairedComposite(listA, listB, keyTemp),
      byTowerMode: {
        on: pairedComposite(
          listA.filter(({ sc }) => towerOf(sc) === 'on'),
          listB.filter(({ sc }) => towerOf(sc) === 'on'),
          keyTemp,
        ),
        off: pairedComposite(
          listA.filter(({ sc }) => towerOf(sc) === 'off'),
          listB.filter(({ sc }) => towerOf(sc) === 'off'),
          keyTemp,
        ),
      },
      byWind: byWindTemp,
    };
  };
  const hotMinusStd = buildTempContrast('hot');
  const coldMinusStd = buildTempContrast('cold');

  return {
    winds,
    temps: orderedTemps,
    pilotProfiles: [...pilotSet],
    pflModes: [...pflSet],
    arrivalWavesModes: [...waveSet],
    formationShares: [...formSet].sort((a, b) => a - b),
    axes: {
      harvards: sortedH,
      grobs: sortedG,
    },
    hasErrorArm,
    hasPilotArm: indexed.some(({ sc }) => isPilotProfileActive(pilotOf(sc))),
    cells,
    byWindAndTower,
    byWindAllOn,
    byTemp,
    comparisons: {
      towerOnMinusOff,
      rxwMinusHw,
      lxwMinusHw,
      errorOnMinusOff,
      mixedMinusHarvardOnly,
      hotMinusStd,
      coldMinusStd,
    },
  };
}

/**
 * Aggregates all completed scenario runs into the portable `.hotspot.json` (schemaVersion: 2) dataset.
 */
export function aggregateCampaign(results, meta = {}) {
  const scenarios = [];
  const rawExposure = [];
  const flatEvents = [];

  for (let sIdx = 0; sIdx < results.length; sIdx++) {
    const { scenario, metrics, events } = results[sIdx];
    const ghPH = metrics.ghPairExpHours ?? metrics.pairExposureHours ?? 0;
    const hhPH = metrics.hhPairExpHours ?? 0;
    const ggPH = metrics.ggPairExpHours ?? 0;
    const allPH = metrics.allPairExpHours ?? (ghPH + hhPH + ggPH);
    const pStats = metrics.pilotStats ?? null;
    const rStats = metrics.radioStats ?? null;
    const pfStats = metrics.pflStats ?? null;
    const gStats = metrics.groundStats ?? null;
    const wStats = metrics.waveStats ?? null;
    const fStats = metrics.formationStats ?? null;
    const unstableGoArounds = Math.max(0, Math.round(pStats?.unstableGoArounds ?? 0));
    const altRmsFt = Number.isFinite(pStats?.altRmsFt) ? r1(pStats.altRmsFt) : 0;
    const perchSpreadFt = Number.isFinite(pStats?.perchSpreadFt) ? r1(pStats.perchSpreadFt) : 0;
    const commsBusyPct = Number.isFinite(rStats?.commsBusyPct) ? r1(rStats.commsBusyPct) : 0;
    const callCount = Math.max(0, Math.round(rStats?.callCount ?? 0));
    const steppedOnCount = Math.max(0, Math.round(rStats?.steppedOnCount ?? 0));
    const towerTrafficCalls = Math.max(0, Math.round(rStats?.towerTrafficCalls ?? 0));
    const closedExtends = Math.max(0, Math.round(rStats?.closedExtends ?? 0));
    const closedUnables = Math.max(0, Math.round(rStats?.closedUnables ?? 0));
    const queueWaitSumSec = Number.isFinite(rStats?.queueWaitSumSec) ? Math.max(0, rStats.queueWaitSumSec) : 0;
    const queueWaitCount = Math.max(0, Math.round(rStats?.queueWaitCount ?? 0));
    const meanQueueWaitSec = Number.isFinite(rStats?.meanQueueWaitSec)
      ? r2(rStats.meanQueueWaitSec)
      : (queueWaitCount > 0 ? r2(queueWaitSumSec / queueWaitCount) : 0);
    const maxQueueWaitSec = Number.isFinite(rStats?.maxQueueWaitSec) ? r2(rStats.maxQueueWaitSec) : 0;
    const unseqFlyThroughs = Math.max(0, Math.round(rStats?.unseqFlyThroughs ?? 0));
    const unclearedGoArounds = Math.max(0, Math.round(rStats?.unclearedGoArounds ?? 0));
    const pflDelays = Math.max(0, Math.round(rStats?.pflDelays ?? 0));
    const pflCount = Math.max(0, Math.round(pfStats?.pflCount ?? 0));
    const pflLanded = Math.max(0, Math.round(pfStats?.pflLanded ?? 0));
    const pflGoAround = Math.max(0, Math.round(pfStats?.pflGoAround ?? 0));
    const pflEjected = Math.max(0, Math.round(pfStats?.pflEjected ?? 0));
    const groundDepartureCount = Math.max(0, Math.round(gStats?.groundDepartureCount ?? 0));
    const rawWaitSamples = Math.max(0, Math.round(gStats?.holdShortWaitSamples ?? 0));
    const holdShortMaxWaitSec = Number.isFinite(gStats?.holdShortMaxWaitSec) ? Math.max(0, gStats.holdShortMaxWaitSec) : 0;
    const rawMeanWaitSec = Number.isFinite(gStats?.holdShortMeanWaitSec) ? Math.max(0, gStats.holdShortMeanWaitSec) : 0;
    const holdShortWaitSamples = rawWaitSamples > 0 ? rawWaitSamples : (rawMeanWaitSec > 0 ? Math.max(1, groundDepartureCount) : 0);
    const holdShortWaitSumSec = Number.isFinite(gStats?.holdShortWaitSumSec)
      ? Math.max(0, gStats.holdShortWaitSumSec)
      : rawMeanWaitSec * holdShortWaitSamples;
    const lineUpWaitCount = Math.max(0, Math.round(gStats?.lineUpWaitCount ?? 0));
    const waveCount = Math.max(0, Math.round(wStats?.waveCount ?? 0));
    const waveAircraftCount = Math.max(0, Math.round(wStats?.waveAircraftCount ?? 0));
    const formationPairCount = Math.max(0, Math.round(fStats?.formationPairCount ?? 0));
    const ohbStreamCount = Math.max(0, Math.round(fStats?.ohbStreamCount ?? 0));
    const gulapCount = Math.max(0, Math.round(fStats?.gulapCount ?? 0));
    const gulapClosedCount = Math.max(0, Math.round(fStats?.gulapClosedCount ?? 0));
    const siWingLandCount = Math.max(0, Math.round(fStats?.siWingLandCount ?? 0));
    const rmsW = (metrics.durationHours ?? 0) > 0 ? metrics.durationHours : 1;
    rawExposure.push({
      durationHours: metrics.durationHours ?? 0,
      ghPairExpHours: ghPH,
      hhPairExpHours: hhPH,
      ggPairExpHours: ggPH,
      allPairExpHours: allPH,
      touchAndGos: metrics.touchAndGos ?? 0,
      fullStops: metrics.fullStops ?? 0,
      totalLandings: metrics.totalLandings ?? 0,
      completedLaps: metrics.completedLaps ?? 0,
      lapDurationSumSec: metrics.lapDurationSumSec ?? 0,
      realizedH: metrics.realizedH ?? metrics.avgHarvardsAirborne ?? 0,
      realizedG: metrics.realizedG ?? metrics.avgGrobsAirborne ?? 0,
      spawnFailuresH: metrics.spawnFailures?.harvard ?? 0,
      spawnFailuresG: metrics.spawnFailures?.grob ?? 0,
      unstableGoArounds,
      altRmsSqWeighted: altRmsFt > 0 ? rmsW * altRmsFt * altRmsFt : 0,
      altRmsWeight: altRmsFt > 0 ? rmsW : 0,
      perchSpreadSqWeighted: perchSpreadFt > 0 ? rmsW * perchSpreadFt * perchSpreadFt : 0,
      perchSpreadWeight: perchSpreadFt > 0 ? rmsW : 0,
      commsBusyWeighted: commsBusyPct * (metrics.durationHours ?? 0),
      steppedOnCount,
      towerTrafficCalls,
      closedExtends,
      closedUnables,
      queueWaitSumSec,
      queueWaitCount,
      maxQueueWaitSec,
      unseqFlyThroughs,
      unclearedGoArounds,
      pflDelays,
      pflCount,
      pflLanded,
      pflGoAround,
      pflEjected,
      groundDepartureCount,
      holdShortWaitSumSec,
      holdShortWaitSamples,
      holdShortMaxWaitSec,
      lineUpWaitCount,
      waveCount,
      waveAircraftCount,
      formationPairCount,
      ohbStreamCount,
      gulapCount,
      gulapClosedCount,
      siWingLandCount,
    });
    scenarios.push({
      sIdx,
      ...scenario,
      arrivalWaves: normalizeArrivalWaves(scenario.arrivalWaves),
      formationShare: normalizeFormationShare(scenario.formationShare),
      durationHours: r3(metrics.durationHours),
      pairExposureHours: r3(ghPH),
      ghPairExpHours: r3(ghPH),
      hhPairExpHours: r3(hhPH),
      ggPairExpHours: r3(ggPH),
      allPairExpHours: r3(allPH),
      avgHarvardsAirborne: r1(metrics.avgHarvardsAirborne),
      avgGrobsAirborne: r1(metrics.avgGrobsAirborne),
      realizedH: r1(metrics.realizedH ?? metrics.avgHarvardsAirborne),
      realizedG: r1(metrics.realizedG ?? metrics.avgGrobsAirborne),
      totalSpawns: metrics.totalSpawns,
      spawns: metrics.spawns,
      spawnFailures: metrics.spawnFailures ?? { harvard: 0, grob: 0 },
      touchAndGos: metrics.touchAndGos ?? 0,
      fullStops: metrics.fullStops ?? 0,
      totalLandings: metrics.totalLandings ?? 0,
      landingsPerHr: r3(metrics.landingsPerHr ?? 0),
      completedLaps: metrics.completedLaps ?? 0,
      lapDurationSumSec: r1(metrics.lapDurationSumSec ?? 0),
      avgLapSec: r1(metrics.avgLapSec),
      tally: metrics.tally,
      eventCount: events.length,
      ...(unstableGoArounds > 0 || altRmsFt > 0 || perchSpreadFt > 0 ? {
        pilotStats: {
          unstableGoArounds,
          altRmsFt,
          perchSpreadFt,
          unstableGoAroundsPerHr: (metrics.durationHours ?? 0) > 0 ? r3(unstableGoArounds / metrics.durationHours) : 0,
        },
      } : {}),
      ...(commsBusyPct > 0 || callCount > 0 || steppedOnCount > 0 || towerTrafficCalls > 0 || closedExtends > 0 || closedUnables > 0 || queueWaitCount > 0 || maxQueueWaitSec > 0 || unseqFlyThroughs > 0 || unclearedGoArounds > 0 || pflDelays > 0 ? {
        radioStats: {
          commsBusyPct,
          callCount,
          steppedOnCount,
          steppedOnPerHr: (metrics.durationHours ?? 0) > 0 ? r3(steppedOnCount / metrics.durationHours) : 0,
          towerTrafficCalls,
          ...(closedExtends > 0 ? { closedExtends } : {}),
          ...(closedUnables > 0 ? { closedUnables } : {}),
          ...(Boolean(scenario.vhfClearanceQueue) || queueWaitCount > 0 || maxQueueWaitSec > 0 ? {
            meanQueueWaitSec,
            maxQueueWaitSec,
            queueWaitSumSec: r2(queueWaitSumSec),
            queueWaitCount,
          } : {}),
          ...(unseqFlyThroughs > 0 ? { unseqFlyThroughs } : {}),
          ...(unclearedGoArounds > 0 ? { unclearedGoArounds } : {}),
          ...(pflDelays > 0 ? { pflDelays } : {}),
        },
      } : {}),
      ...(pflCount > 0 || pflLanded > 0 || pflGoAround > 0 || pflEjected > 0 ? {
        pflStats: {
          pflCount,
          pflLanded,
          pflGoAround,
          pflEjected,
          pflPerHr: (metrics.durationHours ?? 0) > 0 ? r3(pflCount / metrics.durationHours) : 0,
        },
      } : {}),
      ...(groundDepartureCount > 0 || holdShortWaitSamples > 0 || lineUpWaitCount > 0 ? {
        groundStats: {
          groundDepartureCount,
          groundDeparturesPerHr: (metrics.durationHours ?? 0) > 0 ? r3(groundDepartureCount / metrics.durationHours) : 0,
          holdShortMeanWaitSec: holdShortWaitSamples > 0 ? r2(holdShortWaitSumSec / holdShortWaitSamples) : 0,
          holdShortMaxWaitSec: r2(holdShortMaxWaitSec),
          holdShortWaitSumSec: r2(holdShortWaitSumSec),
          holdShortWaitSamples,
          lineUpWaitCount,
        },
      } : {}),
      ...(waveCount > 0 || waveAircraftCount > 0 ? {
        waveStats: {
          waveCount,
          waveAircraftCount,
          wavesPerHr: (metrics.durationHours ?? 0) > 0 ? r3(waveCount / metrics.durationHours) : 0,
        },
      } : {}),
      ...(formationPairCount > 0 ? {
        formationStats: {
          formationPairCount,
          ohbStreamCount,
          gulapCount,
          gulapClosedCount,
          siWingLandCount,
          formationPairsPerHr: (metrics.durationHours ?? 0) > 0 ? r3(formationPairCount / metrics.durationHours) : 0,
        },
      } : {}),
    });
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const usePt = ev.cpa ?? ev.trigger;
      const frame = toRunway29LFrame(usePt.x, usePt.y);
      const maxTier = Number.isFinite(ev.maxTier) ? ev.maxTier : (ev.severity === 'red' ? 3 : 1);
      flatEvents.push({
        sIdx,
        track: scenario.track,
        windBucket: scenario.windBucket,
        regime: scenario.regime,
        densityTier: scenario.densityTier,
        tempTag: scenario.tempTag,
        towerMode: scenario.towerMode ?? (scenario.proceduresOnly ? 'off' : 'on'),
        errorProfile: scenario.errorProfile ?? 'none',
        repeatIdx: Number.isFinite(scenario.repeatIdx) ? scenario.repeatIdx : null,
        pairClass: ev.pairClass,
        severity: ev.severity,
        maxTier,
        tier: ev.tier ?? TIER_NAMES[maxTier] ?? 'nmac_critical',
        hasRoutineSpacing: Boolean(ev.hasRoutineSpacing),
        hasPilotAbort: Boolean(ev.hasPilotAbort),
        hasTowerHitl: Boolean(ev.hasTowerHitl),
        towerHitlKinds: Array.isArray(ev.towerHitlKinds) ? ev.towerHitlKinds : [],
        hasImmediateRisk: ev.hasImmediateRisk != null ? Boolean(ev.hasImmediateRisk) : (ev.severity === 'red'),
        hasRunwayBusy: Boolean(ev.hasRunwayBusy || ev.cause === 'runway_busy'),
        hasPilotError: Boolean(ev.hasPilotError || ev.primaryKind === 'perch_anyway' || ev.primaryKind === 'short_extend' || ev.cause === 'short_extend'),
        nmac: Boolean(ev.nmac || ev.collision),
        primaryKind: ev.primaryKind,
        cause: ev.cause,
        collision: ev.collision,
        rule: ev.rule,
        moves: ev.moves,
        idA: ev.idA,
        idB: ev.idB,
        typeA: ev.typeA,
        typeB: ev.typeB,
        // BUG-27: preserve trigger phase on Tier 0-2 events (CPA phase applies only to Tier 3 NMAC/critical).
        phaseA: maxTier === 3 ? (ev.cpa?.phaseA ?? ev.trigger.phaseA) : ev.trigger.phaseA,
        phaseB: maxTier === 3 ? (ev.cpa?.phaseB ?? ev.trigger.phaseB) : ev.trigger.phaseB,
        t: ev.trigger.t,
        cpaT: ev.cpa ? ev.cpa.t : null,
        tx: ev.trigger.x,
        ty: ev.trigger.y,
        tAlt: ev.trigger.alt,
        cx: ev.cpa ? ev.cpa.x : null,
        cy: ev.cpa ? ev.cpa.y : null,
        cAlt: ev.cpa ? ev.cpa.alt : null,
        latFt: ev.cpa ? ev.cpa.latFt : ev.trigger.latFt,
        vertFt: ev.cpa ? ev.cpa.vertFt : ev.trigger.vertFt,
        alongFt: Math.round(frame.alongFt),
        crossFt: Math.round(frame.crossFt),
      });
    }
  }

  /** Sums unrounded exposure, pair-exposure, and throughput stats for scenarios matching `pred`. */
  const exposureFor = (pred) => {
    const acc = {
      hours: 0, ghPairHours: 0, hhPairHours: 0, ggPairHours: 0, allPairHours: 0,
      touchAndGos: 0, fullStops: 0, totalLandings: 0, completedLaps: 0, lapDurationSumSec: 0,
      realizedHSum: 0, realizedGSum: 0, spawnFailuresH: 0, spawnFailuresG: 0,
      unstableGoArounds: 0, altRmsSqWeighted: 0, altRmsWeight: 0, perchSpreadSqWeighted: 0, perchSpreadWeight: 0,
      commsBusyWeighted: 0, steppedOnCount: 0, towerTrafficCalls: 0, closedExtends: 0, closedUnables: 0,
      queueWaitSumSec: 0, queueWaitCount: 0, maxQueueWaitSec: 0,
      unseqFlyThroughs: 0, unclearedGoArounds: 0, pflDelays: 0,
      pflCount: 0, pflLanded: 0, pflGoAround: 0, pflEjected: 0,
      groundDepartureCount: 0, holdShortWaitSumSec: 0, holdShortWaitSamples: 0, holdShortMaxWaitSec: 0, lineUpWaitCount: 0,
      waveCount: 0, waveAircraftCount: 0,
      formationPairCount: 0, ohbStreamCount: 0, gulapCount: 0, gulapClosedCount: 0, siWingLandCount: 0,
      runs: 0,
    };
    for (let i = 0; i < scenarios.length; i++) {
      if (!pred(scenarios[i])) continue;
      const ex = rawExposure[i];
      acc.hours += ex.durationHours;
      acc.ghPairHours += ex.ghPairExpHours;
      acc.hhPairHours += ex.hhPairExpHours;
      acc.ggPairHours += ex.ggPairExpHours;
      acc.allPairHours += ex.allPairExpHours;
      acc.touchAndGos += ex.touchAndGos;
      acc.fullStops += ex.fullStops;
      acc.totalLandings += ex.totalLandings;
      acc.completedLaps += ex.completedLaps;
      acc.lapDurationSumSec += ex.lapDurationSumSec;
      acc.realizedHSum += ex.realizedH;
      acc.realizedGSum += ex.realizedG;
      acc.spawnFailuresH += ex.spawnFailuresH;
      acc.spawnFailuresG += ex.spawnFailuresG;
      acc.unstableGoArounds += ex.unstableGoArounds ?? 0;
      acc.altRmsSqWeighted += ex.altRmsSqWeighted ?? 0;
      acc.altRmsWeight += ex.altRmsWeight ?? 0;
      acc.perchSpreadSqWeighted += ex.perchSpreadSqWeighted ?? 0;
      acc.perchSpreadWeight += ex.perchSpreadWeight ?? 0;
      acc.commsBusyWeighted += ex.commsBusyWeighted ?? 0;
      acc.steppedOnCount += ex.steppedOnCount ?? 0;
      acc.towerTrafficCalls += ex.towerTrafficCalls ?? 0;
      acc.closedExtends += ex.closedExtends ?? 0;
      acc.closedUnables += ex.closedUnables ?? 0;
      acc.queueWaitSumSec += ex.queueWaitSumSec ?? 0;
      acc.queueWaitCount += ex.queueWaitCount ?? 0;
      acc.maxQueueWaitSec = Math.max(acc.maxQueueWaitSec, ex.maxQueueWaitSec ?? 0);
      acc.unseqFlyThroughs += ex.unseqFlyThroughs ?? 0;
      acc.unclearedGoArounds += ex.unclearedGoArounds ?? 0;
      acc.pflDelays += ex.pflDelays ?? 0;
      acc.pflCount += ex.pflCount ?? 0;
      acc.pflLanded += ex.pflLanded ?? 0;
      acc.pflGoAround += ex.pflGoAround ?? 0;
      acc.pflEjected += ex.pflEjected ?? 0;
      acc.groundDepartureCount += ex.groundDepartureCount ?? 0;
      acc.holdShortWaitSumSec += ex.holdShortWaitSumSec ?? 0;
      acc.holdShortWaitSamples += ex.holdShortWaitSamples ?? 0;
      acc.holdShortMaxWaitSec = Math.max(acc.holdShortMaxWaitSec, ex.holdShortMaxWaitSec ?? 0);
      acc.lineUpWaitCount += ex.lineUpWaitCount ?? 0;
      acc.waveCount += ex.waveCount ?? 0;
      acc.waveAircraftCount += ex.waveAircraftCount ?? 0;
      acc.formationPairCount += ex.formationPairCount ?? 0;
      acc.ohbStreamCount += ex.ohbStreamCount ?? 0;
      acc.gulapCount += ex.gulapCount ?? 0;
      acc.gulapClosedCount += ex.gulapClosedCount ?? 0;
      acc.siWingLandCount += ex.siWingLandCount ?? 0;
      acc.runs++;
    }
    return acc;
  };

  const tracksPresent = [...new Set(scenarios.map((s) => s.track))];
  const byTrack = {};
  for (const tr of tracksPresent) {
    const exp = exposureFor((s) => s.track === tr);
    byTrack[tr] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => e.track === tr), exp) };
  }

  const primaryTrack = tracksPresent.includes('tower_on')
    ? 'tower_on'
    : tracksPresent.includes('study_tower_on')
      ? 'study_tower_on'
      : tracksPresent[0];

  const windBuckets = [...ENVELOPE_WIND_BUCKETS];
  for (const sw of Object.keys(MC_STUDY_WINDS)) {
    if (scenarios.some((s) => s.windBucket === sw)) windBuckets.push(sw);
  }
  const byWind = {};
  for (const wb of windBuckets) {
    const exp = exposureFor((s) => s.track === primaryTrack && s.windBucket === wb);
    byWind[wb] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => e.track === primaryTrack && e.windBucket === wb), exp) };
  }

  const byRegime = {};
  for (const reg of REGIME_ORDER) {
    const exp = exposureFor((s) => s.track === primaryTrack && s.regime === reg);
    byRegime[reg] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => e.track === primaryTrack && e.regime === reg), exp) };
  }

  const byDensity = {};
  for (const tier of DENSITY_TIERS) {
    const exp = exposureFor((s) => s.track === primaryTrack && s.densityTier === tier);
    byDensity[tier] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => e.track === primaryTrack && e.densityTier === tier), exp) };
  }

  const byTempPaired = {};
  const hasLegacyTemps = scenarios.some((s) => s.track === 'temp_hot' || s.track === 'temp_cold');
  if (hasLegacyTemps) {
    const tempSeeds = new Set(scenarios.filter((s) => s.track === 'temp_hot').map((s) => s.seed));
    for (const [tag, pred] of [
      ['standard_paired', (s) => s.track === 'tower_on' && tempSeeds.has(s.seed)],
      ['hot', (s) => s.track === 'temp_hot'],
      ['cold', (s) => s.track === 'temp_cold'],
    ]) {
      const exp = exposureFor(pred);
      const idSet = new Set(scenarios.filter(pred).map((s) => s.sIdx));
      byTempPaired[tag] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => idSet.has(e.sIdx)), exp) };
    }
  } else {
    const studySc = scenarios.filter((s) => typeof s.track === 'string' && s.track.startsWith('study_'));
    const tempPairKey = (s) => `${s.harvards}_${s.grobs}_${s.windBucket}_${s.towerMode ?? (s.proceduresOnly ? 'off' : 'on')}_${s.errorProfile ?? 'none'}_${scenarioOpsKey(s, { exclude: ['tempTag'] })}_${Number.isFinite(s.repeatIdx) ? s.repeatIdx : s.seed}`;
    const stdKeys = new Set();
    const hotKeys = new Set();
    const coldKeys = new Set();
    for (const s of studySc) {
      const tTag = normalizeTempTag(s.tempTag, s.fieldTempC);
      const k = tempPairKey(s);
      if (tTag === 'standard') stdKeys.add(k);
      else if (tTag === 'hot') hotKeys.add(k);
      else if (tTag === 'cold') coldKeys.add(k);
    }
    const pairedNonStdKeys = new Set([...hotKeys, ...coldKeys]);
    const isStudyPairedPred = (tag) => (s) => {
      if (typeof s.track !== 'string' || !s.track.startsWith('study_')) return false;
      const tTag = normalizeTempTag(s.tempTag, s.fieldTempC);
      const k = tempPairKey(s);
      if (tag === 'standard_paired') return tTag === 'standard' && pairedNonStdKeys.has(k);
      if (tag === 'hot') return tTag === 'hot' && (stdKeys.size === 0 || stdKeys.has(k));
      if (tag === 'cold') return tTag === 'cold' && (stdKeys.size === 0 || stdKeys.has(k));
      return false;
    };
    for (const tag of ['standard_paired', 'hot', 'cold']) {
      const pred = isStudyPairedPred(tag);
      const exp = exposureFor(pred);
      const idSet = new Set(scenarios.filter(pred).map((s) => s.sIdx));
      byTempPaired[tag] = { runs: exp.runs, ...summarizeSlice(flatEvents.filter((e) => idSet.has(e.sIdx)), exp) };
    }
  }

  // Paired statistical comparisons (Traps 3 & 4 — Student-t 95% CIs on paired seed deltas):
  const comparisons = {};
  if (tracksPresent.includes('tower_on') && tracksPresent.includes('harvard_only')) {
    comparisons.mixedMinusHarvardOnly = pairedTrackComparison(scenarios, flatEvents, rawExposure, 'tower_on', 'harvard_only');
  }
  if (tracksPresent.includes('tower_on') && tracksPresent.includes('procedures_only')) {
    comparisons.towerMinusProcedures = pairedTrackComparison(scenarios, flatEvents, rawExposure, 'tower_on', 'procedures_only');
  }
  if (tracksPresent.includes('err_0pct')) {
    comparisons.errorSweep = {
      err_10pct_minus_0pct: tracksPresent.includes('err_10pct') ? pairedTrackComparison(scenarios, flatEvents, rawExposure, 'err_10pct', 'err_0pct') : null,
      err_25pct_minus_0pct: tracksPresent.includes('err_25pct') ? pairedTrackComparison(scenarios, flatEvents, rawExposure, 'err_25pct', 'err_0pct') : null,
      err_delay_2s_minus_0pct: tracksPresent.includes('err_delay_2s') ? pairedTrackComparison(scenarios, flatEvents, rawExposure, 'err_delay_2s', 'err_0pct') : null,
    };
  }

  const pts2D = (evs, useTrigger = false) => evs.map((e) => ({
    x: useTrigger || e.cx === null ? e.tx : e.cx,
    y: useTrigger || e.cy === null ? e.ty : e.cy,
  }));

  const towerExp = exposureFor((s) => s.track === 'tower_on');
  const hOnlyExp = exposureFor((s) => s.track === 'harvard_only');
  const procExp = exposureFor((s) => s.track === 'procedures_only');
  const geoPureExp = exposureFor((s) => s.track === 'geo_off_pure');
  const geoEjectExp = exposureFor((s) => s.track === 'geo_off_eject');
  const pflExp = exposureFor((s) => s.track === 'pfl_bucket');

  const towerAll = flatEvents.filter((e) => e.track === 'tower_on');
  const towerGhAll = towerAll.filter((e) => e.pairClass === 'grob_harvard');
  const towerGhRed = towerGhAll.filter((e) => e.severity === 'red');
  const towerGhAmber = towerGhAll.filter((e) => e.severity === 'amber');
  const towerNmacCrit = towerAll.filter((e) => e.maxTier === 3);
  const towerNmacOnly = towerAll.filter((e) => e.nmac);
  const towerGhNmacCrit = towerGhAll.filter((e) => e.maxTier === 3);
  const towerPilotAbort = towerAll.filter((e) => e.maxTier === 1);
  const towerHitlAll = towerAll.filter((e) => e.hasTowerHitl);
  const towerHitl2a = towerHitlAll.filter((e) => e.towerHitlKinds.some((k) => ACTIVE_2A_KINDS.has(k)));
  const towerHitl2b = towerHitlAll.filter((e) => e.towerHitlKinds.some((k) => ADHOC_2B_KINDS.has(k)));

  const hOnlyAll = flatEvents.filter((e) => e.track === 'harvard_only');
  const hOnlyNmacCrit = hOnlyAll.filter((e) => e.maxTier === 3);
  const hOnlyPilotAbort = hOnlyAll.filter((e) => e.maxTier === 1);

  const procAll = flatEvents.filter((e) => e.track === 'procedures_only');
  const procGhAll = procAll.filter((e) => e.pairClass === 'grob_harvard');
  const procGhRed = procGhAll.filter((e) => e.severity === 'red');
  const procNmacCrit = procAll.filter((e) => e.maxTier === 3);
  const procNmacOnly = procAll.filter((e) => e.nmac);

  const geoPureGhAll = flatEvents.filter((e) => e.track === 'geo_off_pure' && e.pairClass === 'grob_harvard');
  const geoPureGhRed = geoPureGhAll.filter((e) => e.severity === 'red');
  const geoEjectGhAll = flatEvents.filter((e) => e.track === 'geo_off_eject' && e.pairClass === 'grob_harvard');
  const geoEjectGhRed = geoEjectGhAll.filter((e) => e.severity === 'red');
  const pflAll = flatEvents.filter((e) => e.track === 'pfl_bucket');
  const pflGh = pflAll.filter((e) => e.pairClass === 'grob_harvard');

  const grids = {
    full: {
      // v1 backward-compatible grids:
      tower_gh_red: computeKde2D(pts2D(towerGhRed), FULL_GRID_SPEC, towerExp.hours),
      tower_gh_amber: computeKde2D(pts2D(towerGhAmber), FULL_GRID_SPEC, towerExp.hours),
      tower_gh_all: computeKde2D(pts2D(towerGhAll), FULL_GRID_SPEC, towerExp.hours),
      tower_gh_all_norm: computeKde2D(pts2D(towerGhAll), FULL_GRID_SPEC, towerExp.ghPairHours),
      tower_all_traffic: computeKde2D(pts2D(towerAll), FULL_GRID_SPEC, towerExp.hours),
      proc_gh_red: computeKde2D(pts2D(procGhRed), FULL_GRID_SPEC, procExp.hours),
      proc_gh_all: computeKde2D(pts2D(procGhAll), FULL_GRID_SPEC, procExp.hours),
      geo_pure_gh_all: computeKde2D(pts2D(geoPureGhAll), FULL_GRID_SPEC, geoPureExp.hours),
      geo_pure_gh_red: computeKde2D(pts2D(geoPureGhRed), FULL_GRID_SPEC, geoPureExp.hours),
      geo_eject_gh_all: computeKde2D(pts2D(geoEjectGhAll), FULL_GRID_SPEC, geoEjectExp.hours),
      geo_eject_gh_red: computeKde2D(pts2D(geoEjectGhRed), FULL_GRID_SPEC, geoEjectExp.hours),
      pfl_all: computeKde2D(pts2D(pflAll), FULL_GRID_SPEC, pflExp.hours),
      pfl_gh: computeKde2D(pts2D(pflGh), FULL_GRID_SPEC, pflExp.hours),
      // Rev 2 Aims 1-3 dedicated grids:
      harvard_only_all: computeKde2D(pts2D(hOnlyAll), FULL_GRID_SPEC, hOnlyExp.hours),
      harvard_only_nmac_critical: computeKde2D(pts2D(hOnlyNmacCrit), FULL_GRID_SPEC, hOnlyExp.hours),
      harvard_only_pilot_abort: computeKde2D(pts2D(hOnlyPilotAbort), FULL_GRID_SPEC, hOnlyExp.hours),
      tower_hitl_all: computeKde2D(pts2D(towerHitlAll), FULL_GRID_SPEC, towerExp.hours),
      tower_hitl_2a: computeKde2D(pts2D(towerHitl2a, true), FULL_GRID_SPEC, towerExp.hours),
      tower_hitl_2b: computeKde2D(pts2D(towerHitl2b), FULL_GRID_SPEC, towerExp.hours),
      tower_nmac_critical: computeKde2D(pts2D(towerNmacCrit), FULL_GRID_SPEC, towerExp.hours),
      tower_nmac_only: computeKde2D(pts2D(towerNmacOnly), FULL_GRID_SPEC, towerExp.hours),
      tower_gh_nmac_critical: computeKde2D(pts2D(towerGhNmacCrit), FULL_GRID_SPEC, towerExp.hours),
      tower_pilot_abort: computeKde2D(pts2D(towerPilotAbort), FULL_GRID_SPEC, towerExp.hours),
      proc_nmac_critical: computeKde2D(pts2D(procNmacCrit), FULL_GRID_SPEC, procExp.hours),
      proc_nmac_only: computeKde2D(pts2D(procNmacOnly), FULL_GRID_SPEC, procExp.hours),
    },
    zoom: {
      tower_gh_red: computeKde2D(pts2D(towerGhRed), ZOOM_GRID_SPEC, towerExp.hours),
      tower_gh_amber: computeKde2D(pts2D(towerGhAmber), ZOOM_GRID_SPEC, towerExp.hours),
      tower_gh_all: computeKde2D(pts2D(towerGhAll), ZOOM_GRID_SPEC, towerExp.hours),
      geo_pure_gh_all: computeKde2D(pts2D(geoPureGhAll), ZOOM_GRID_SPEC, geoPureExp.hours),
      harvard_only_nmac_critical: computeKde2D(pts2D(hOnlyNmacCrit), ZOOM_GRID_SPEC, hOnlyExp.hours),
      tower_hitl_all: computeKde2D(pts2D(towerHitlAll), ZOOM_GRID_SPEC, towerExp.hours),
      tower_hitl_2a: computeKde2D(pts2D(towerHitl2a, true), ZOOM_GRID_SPEC, towerExp.hours),
      tower_hitl_2b: computeKde2D(pts2D(towerHitl2b), ZOOM_GRID_SPEC, towerExp.hours),
      tower_nmac_critical: computeKde2D(pts2D(towerNmacCrit), ZOOM_GRID_SPEC, towerExp.hours),
      tower_nmac_only: computeKde2D(pts2D(towerNmacOnly), ZOOM_GRID_SPEC, towerExp.hours),
    },
    windZoom: {},
    altBands: {},
    vertical: computeVerticalProfile(towerGhAll, towerExp.hours),
    verticalNmac: computeVerticalProfile(towerNmacCrit, towerExp.hours),
  };

  for (const wb of ENVELOPE_WIND_BUCKETS) {
    const exp = exposureFor((s) => s.track === 'tower_on' && s.windBucket === wb);
    const evs = towerGhAll.filter((e) => e.windBucket === wb);
    grids.windZoom[wb] = computeKde2D(pts2D(evs), ZOOM_GRID_SPEC, exp.hours);
  }

  for (const band of ALTITUDE_BANDS) {
    const evs = towerGhAll.filter((e) => {
      const z = e.cAlt ?? e.tAlt;
      return z >= band.minFt && z < band.maxFt;
    });
    grids.altBands[band.id] = computeKde2D(pts2D(evs), ZOOM_GRID_SPEC, towerExp.hours);
  }

  const clusters = {
    tower_gh_all: clusterHotSpots3D(towerGhAll, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.ghPairHours }),
    tower_gh_red: clusterHotSpots3D(towerGhRed, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.ghPairHours }),
    proc_gh_all: clusterHotSpots3D(procGhAll, scenarios, { denomHours: procExp.hours, denomPairHours: procExp.ghPairHours }),
    geo_pure_gh_all: clusterHotSpots3D(geoPureGhAll, scenarios, { denomHours: geoPureExp.hours, denomPairHours: geoPureExp.ghPairHours }),
    tower_all_traffic: clusterHotSpots3D(towerAll, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.allPairHours }),
    pfl_all: clusterHotSpots3D(pflAll, scenarios, { denomHours: pflExp.hours, denomPairHours: pflExp.allPairHours }),
    // Rev 2 Aim 1, Aim 2, Aim 3 clusters:
    harvard_only_all: clusterHotSpots3D(hOnlyAll, scenarios, { denomHours: hOnlyExp.hours, denomPairHours: hOnlyExp.allPairHours }),
    harvard_only_nmac_critical: clusterHotSpots3D(hOnlyNmacCrit, scenarios, { denomHours: hOnlyExp.hours, denomPairHours: hOnlyExp.allPairHours }),
    tower_hitl: clusterHotSpots3D(towerHitlAll, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.allPairHours }),
    tower_nmac_critical: clusterHotSpots3D(towerNmacCrit, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.allPairHours }),
    tower_nmac_only: clusterHotSpots3D(towerNmacOnly, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.allPairHours }),
    tower_gh_nmac_critical: clusterHotSpots3D(towerGhNmacCrit, scenarios, { denomHours: towerExp.hours, denomPairHours: towerExp.ghPairHours }),
  };

  // Rev 3 Study Matrix clusters (Catch #13: smart coordMode — CPA for all/nmac, Trigger for hitl/aborts):
  if (tracksPresent.includes('study_tower_on')) {
    const studyOnExp = exposureFor((s) => s.track === 'study_tower_on');
    const studyOnAll = flatEvents.filter((e) => e.track === 'study_tower_on');
    const studyOnNmac = studyOnAll.filter((e) => e.maxTier === 3);
    const studyOnHitl = studyOnAll.filter((e) => e.hasTowerHitl);
    const studyOnAborts = studyOnAll.filter((e) => e.maxTier === 1);
    clusters.study_tower_on_all = clusterHotSpots3D(studyOnAll, scenarios, {
      denomHours: studyOnExp.hours, denomPairHours: studyOnExp.allPairHours, coordMode: 'cpa_or_trigger',
    });
    clusters.study_tower_on_nmac = clusterHotSpots3D(studyOnNmac, scenarios, {
      denomHours: studyOnExp.hours, denomPairHours: studyOnExp.allPairHours, coordMode: 'cpa_or_trigger',
    });
    clusters.study_tower_on_hitl = clusterHotSpots3D(studyOnHitl, scenarios, {
      denomHours: studyOnExp.hours, denomPairHours: studyOnExp.allPairHours, coordMode: 'trigger',
    });
    clusters.study_tower_on_aborts = clusterHotSpots3D(studyOnAborts, scenarios, {
      denomHours: studyOnExp.hours, denomPairHours: studyOnExp.allPairHours, coordMode: 'trigger',
    });
    if (!tracksPresent.includes('tower_on')) {
      clusters.tower_all_traffic = clusters.study_tower_on_all;
      clusters.tower_nmac_critical = clusters.study_tower_on_nmac;
      clusters.tower_hitl = clusters.study_tower_on_hitl;
    }
  }
  if (tracksPresent.includes('study_tower_off')) {
    const studyOffExp = exposureFor((s) => s.track === 'study_tower_off');
    const studyOffAll = flatEvents.filter((e) => e.track === 'study_tower_off');
    const studyOffNmac = studyOffAll.filter((e) => e.maxTier === 3);
    clusters.study_tower_off_all = clusterHotSpots3D(studyOffAll, scenarios, {
      denomHours: studyOffExp.hours, denomPairHours: studyOffExp.allPairHours, coordMode: 'cpa_or_trigger',
    });
    clusters.study_tower_off_nmac = clusterHotSpots3D(studyOffNmac, scenarios, {
      denomHours: studyOffExp.hours, denomPairHours: studyOffExp.allPairHours, coordMode: 'cpa_or_trigger',
    });
  }

  const fleetMatrix = aggregateFleetMatrix(scenarios, flatEvents, rawExposure);
  const studyMatrix = aggregateStudyMatrix(scenarios, flatEvents, rawExposure);
  const allOpsExp = exposureFor(() => true);
  const opsHours = allOpsExp.hours ?? 0;
  const opsCommsBusyPct = opsHours > 0 ? r1(allOpsExp.commsBusyWeighted / opsHours) : 0;
  const hasOpsSummary = (
    allOpsExp.groundDepartureCount > 0
    || allOpsExp.holdShortWaitSamples > 0
    || allOpsExp.lineUpWaitCount > 0
    || allOpsExp.waveCount > 0
    || allOpsExp.formationPairCount > 0
    || allOpsExp.pflCount > 0
    || opsCommsBusyPct > 0
    || meta.preset === 'realistic-day'
  );
  const phaseC = hasOpsSummary ? {
    hours: r3(opsHours),
    groundDepartureCount: allOpsExp.groundDepartureCount,
    groundDeparturesPerHr: opsHours > 0 ? r3(allOpsExp.groundDepartureCount / opsHours) : 0,
    holdShortMeanWaitSec: allOpsExp.holdShortWaitSamples > 0 ? r2(allOpsExp.holdShortWaitSumSec / allOpsExp.holdShortWaitSamples) : 0,
    holdShortMaxWaitSec: r2(allOpsExp.holdShortMaxWaitSec),
    holdShortWaitSamples: allOpsExp.holdShortWaitSamples,
    lineUpWaitCount: allOpsExp.lineUpWaitCount,
    waveCount: allOpsExp.waveCount,
    waveAircraftCount: allOpsExp.waveAircraftCount,
    wavesPerHr: opsHours > 0 ? r3(allOpsExp.waveCount / opsHours) : 0,
    formationPairCount: allOpsExp.formationPairCount,
    ohbStreamCount: allOpsExp.ohbStreamCount,
    gulapCount: allOpsExp.gulapCount,
    gulapClosedCount: allOpsExp.gulapClosedCount,
    siWingLandCount: allOpsExp.siWingLandCount,
    formationPairsPerHr: opsHours > 0 ? r3(allOpsExp.formationPairCount / opsHours) : 0,
    commsBusyPct: opsCommsBusyPct,
    maxQueueWaitSec: r2(allOpsExp.maxQueueWaitSec),
    meanQueueWaitSec: allOpsExp.queueWaitCount > 0 ? r2(allOpsExp.queueWaitSumSec / allOpsExp.queueWaitCount) : 0,
    pflCount: allOpsExp.pflCount,
    pflPerHr: opsHours > 0 ? r3(allOpsExp.pflCount / opsHours) : 0,
  } : null;
  const summary = {
    byTrack,
    byWind,
    byRegime,
    byDensity,
    byTempPaired,
    comparisons,
    ...(studyMatrix ? { studyComparisons: studyMatrix.comparisons } : {}),
    ...(phaseC ? { phaseC } : {}),
  };

  const cleanMetaPolicy = normalizeOptionalPolicy(meta?.policy);
  const { policy: _ignoredRawPolicy, ...restMeta } = meta ?? {};
  return {
    schemaVersion: HOTSPOT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    meta: {
      designLabel: meta.designLabel ?? 'rev2',
      totalRuns: scenarios.length,
      totalMeasuredHours: r3(scenarios.reduce((s, r) => s + r.durationHours, 0)),
      ...restMeta,
      ...(cleanMetaPolicy ? { policy: cleanMetaPolicy } : {}),
    },
    geometry: extractReferenceGeometry({ astraDesign: meta.astraDesign ?? null, harvardDesign: meta.harvardDesign ?? null }),
    summary,
    fleetMatrix,
    studyMatrix,
    clusters,
    grids,
    scenarios,
    events: flatEvents,
  };
}
