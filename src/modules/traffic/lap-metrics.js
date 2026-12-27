// Pure solo OHB lap-time, estimated turboprop fuel-burn, and outer-pattern anti-kink metrics (TR-283).
// Leaf module (DOM-free, zero optimizer-core import) so both Traffic UI and Stage 0 optimizer share one formula.
import { KT_TO_FTPS, G_FTPS2 } from '../../core/units.js';
import { windVectorFtps } from '../../core/wind.js';
import { T6A_PERFORMANCE } from '../../core/t6-performance.js';
import { CT102B_PERFORMANCE } from '../../core/ct102b-performance.js';
import { iasToTasKt } from './weather.js';

/**
 * Linear-with-idle turboprop shaft-power fuel-flow estimates (lb/hr) for CYMJ pattern scoring & briefings (TR-283).
 * Both models are engineering estimates (`est: true`) calibrated to published PT6A-68 / M250-B17F circuit averages
 * (~380 lb/hr CT-156, ~170 lb/hr CT-102B) until the owner supplies exact local squadron burn numbers.
 */
export const TURBOPROP_FUEL_MODEL = Object.freeze({
  'CT-156': Object.freeze({
    maxFuelPph: 600,
    idleFuelPph: 110,
    est: true,
    note: 'PT6A-68 shaft-power linear estimate (est.)',
  }),
  'CT-102B': Object.freeze({
    maxFuelPph: 270,
    idleFuelPph: 55,
    est: true,
    note: 'RR M250-B17F shaft-power linear estimate (est.)',
  }),
});

const OUTER_KINK_PHASES = new Set(['crosswind', 'outer_downwind', 'initial']);

function perfForType(type) {
  return type === 'CT-102B' ? CT102B_PERFORMANCE : T6A_PERFORMANCE;
}

/**
 * Integrates solo OHB lap duration (seconds) and estimated turboprop fuel burn (lb) directly over a flown
 * circuit track (`PAT1` or `PAT_ASTRA`) using the shared core drag/excess-thrust models.
 * @param {Array<{ x: number, y: number, alt?: number, kt?: number, g?: number, headingDeg?: number }>} points
 * @param {{ type?: 'CT-156' | 'CT-102B', windFromDeg?: number, windKt?: number }} [opts]
 */
export function estimateTrackLapTimeAndFuel(points, { type = 'CT-156', windFromDeg = 260, windKt = 15 } = {}) {
  if (!Array.isArray(points) || points.length < 2) {
    return { lapSec: 0, fuelLb: 0, avgFuelPph: 0, est: true };
  }
  const perf = perfForType(type);
  const fuelCfg = TURBOPROP_FUEL_MODEL[type] ?? TURBOPROP_FUEL_MODEL['CT-156'];
  const w = windVectorFtps(windFromDeg, windKt);

  let sec = 0;
  let fuelLb = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = (b.alt ?? 0) - (a.alt ?? 0);
    const dxy = Math.hypot(dx, dy);
    if (dxy < 1e-3 && Math.abs(dz) < 1e-3) continue;

    const ias = ((a.kt ?? 100) + (b.kt ?? 100)) / 2;
    const alt = ((a.alt ?? 2000) + (b.alt ?? 2000)) / 2;
    const g = Math.max(0.5, ((a.g ?? 1) + (b.g ?? 1)) / 2);
    const tas = iasToTasKt(ias, alt) * KT_TO_FTPS;
    const hdgRad = ((a.headingDeg ?? 0) * Math.PI) / 180;
    const gx = tas * Math.sin(hdgRad) + w.x;
    const gy = tas * Math.cos(hdgRad) + w.y;
    const gs = Math.max(25, Math.hypot(gx, gy));
    const dt = dxy / gs;
    if (!Number.isFinite(dt) || dt <= 0 || dt > 10) continue;

    const tasA = iasToTasKt(a.kt ?? ias, a.alt ?? alt) * KT_TO_FTPS;
    const tasB = iasToTasKt(b.kt ?? ias, b.alt ?? alt) * KT_TO_FTPS;
    const climbFtps = dz / dt;
    const accelFtps2 = (tasB - tasA) / dt;
    const dragW = perf.dragPerWeight(ias, alt, g);
    const maxExW = Math.max(0, perf.excessThrustPerWeight(ias, alt, g));
    const maxThrustW = dragW + maxExW;
    const reqThrustW = dragW + climbFtps / Math.max(30, tas) + accelFtps2 / G_FTPS2;
    const pFrac = Math.max(0, Math.min(1, reqThrustW / Math.max(1e-4, maxThrustW)));
    const pph = fuelCfg.idleFuelPph + pFrac * (fuelCfg.maxFuelPph - fuelCfg.idleFuelPph);

    sec += dt;
    fuelLb += (pph * dt) / 3600;
  }

  return {
    lapSec: Math.round(sec * 10) / 10,
    fuelLb: Math.round(fuelLb * 100) / 100,
    avgFuelPph: sec > 0 ? Math.round(fuelLb / (sec / 3600)) : 0,
    est: true,
  };
}

/**
 * Audits a flown left-hand CYMJ outer circuit track (`crosswind` -> `outer_downwind` -> `90-45` -> `initial`)
 * for unintended right-bank S-turn reversals and verifies that a real square leg was flown when expected (TR-283).
 * @param {Array<{ phase?: string, tag?: string, src?: number, bankDeg?: number }>} points
 * @param {{ expectSquareSrc?: number | null }} [opts]
 */
export function measureOuterTrackKinks(points, { expectSquareSrc = null } = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    return { maxRightBankDeg: 0, maxRightBankPhase: '', hasSquareLeg: expectSquareSrc == null, squarePoints: 0 };
  }
  let maxRightBankDeg = 0;
  let maxRightBankPhase = '';
  let squarePoints = 0;
  for (const p of points) {
    if (expectSquareSrc != null && p.src === expectSquareSrc) squarePoints += 1;
    if (OUTER_KINK_PHASES.has(p.phase)) {
      const bank = p.bankDeg ?? 0;
      if (bank > maxRightBankDeg) {
        maxRightBankDeg = bank;
        maxRightBankPhase = `${p.phase}/${p.tag ?? ''}/src${p.src ?? ''}`;
      }
    }
  }
  return {
    maxRightBankDeg: Math.round(maxRightBankDeg * 10) / 10,
    maxRightBankPhase,
    hasSquareLeg: expectSquareSrc == null || squarePoints >= 3,
    squarePoints,
  };
}
