// What every move shares: the pull G, the level-off, the bank toward the other, a bank from the real horizon,
// and the one definition of rolling.
import { KT_TO_FTPS, G_FTPS2 } from '../../../../core/units.js';
import { degToRad, radToDeg } from '../../../../core/angles.js';
import { rollToward, dampedClimbG } from '../../../../core/flight-math.js';
import { TUNING, ROLLING_DEG_PER_SEC } from '../setup.js';
import { dot, len, scale, add, sub, cross, unit, clamp, posOf, velOf, horizonFrame, carriedBankFor } from '../frame.js';

/** The pull G the model asks for while it sets a move up: the set G (4 by default), never past the shaker. The one place every 4 G hold goes through. */
export function pullCmdG(ctx) {
  return Math.min(ctx.p.pullG, ctx.shaker);
}

/**
 * The height a jet loses before its dive bottoms out: rolling the lift up to the horizon first (a jet in a steep or
 * inverted bank must roll before it can pull out, and its nose keeps falling at the rate its lift gives now), then the
 * pull-out circle at `pullOutG` above 1 G (worked out at deckPullOutFactor times the plain circle, for the speed it
 * gains), plus 30 ft. Used by the chase's deck guard and the deck guard of every other move.
 * The bank is the lift's angle from straight up, read from the true horizon even close to the vertical: a jet that has
 * pulled through straight down already has its lift pointing up and has nothing to roll.
 */
export function deckDropFt(ctx, pullOutG) {
  const { ac, p, f } = ctx;
  const vFtps = f.ktas * KT_TO_FTPS;
  const gamma = f.climbRad;
  const bankDeg = liftFromUpDeg(ac);
  const rollOutSec = bankDeg / p.rollRateDegPerSec;
  const gammaRate = (ac.g * Math.cos(degToRad(bankDeg)) - Math.cos(gamma)) * G_FTPS2 / vFtps; // the path's rate in the vertical plane now (rad/s)
  const gammaAfterRoll = gamma + Math.min(gammaRate, 0) * rollOutSec;
  const rollLossFt = vFtps * rollOutSec * Math.max(0, -Math.sin((gamma + gammaAfterRoll) / 2));
  const circleFt = gammaAfterRoll < 0 ? TUNING.deckPullOutFactor * (vFtps * vFtps / (G_FTPS2 * pullOutG)) * (1 - Math.cos(gammaAfterRoll)) : 0;
  return rollLossFt + circleFt + 30;
}

/** The angle between the lift and straight up, square to the path (degrees, 0 to 180): 0 upright, 180 inverted. */
export function liftFromUpDeg(ac) {
  const vHat = unit(velOf(ac.pm));
  const up = { x: -vHat.z * vHat.x, y: -vHat.z * vHat.y, z: 1 - vHat.z * vHat.z };
  const m = len(up);
  if (m < 1e-6) return Math.abs(ac.bankDeg); // exactly straight up or down: no horizon to read
  const lift = add(scale(ac.pm.up, Math.cos(ac.bankRad)), scale(cross(vHat, ac.pm.up), Math.sin(ac.bankRad)));
  return radToDeg(Math.acos(clamp(dot(lift, up) / m, -1, 1)));
}

/**
 * The height an inverted jet with its nose low loses by carrying on through the vertical and out of the bottom, flown in
 * small steps: the G the wing gives at each speed on the way (gAt, a function of KIAS), the speed the dive gains (its
 * height turned into speed; thrust and drag about cancel), and THROUGH_MARGIN on top. Infinity when it is not inverted
 * (the lift within INVERTED_WITHIN_DEG of straight down) or the nose is not low.
 */
export function pullThroughDropFt(ctx, gAt) {
  const { ac, f, kias } = ctx;
  if (!(f.climbRad < 0) || liftFromUpDeg(ac) < 180 - INVERTED_WITHIN_DEG) return Infinity;
  const v0 = f.ktas * KT_TO_FTPS;
  const dt = 0.1;
  let swept = -f.climbRad, drop = 0; // swept: 0 inverted and level, 90° straight down, 180° upright and level
  for (let i = 0; i < 400 && swept < Math.PI; i++) {
    const v = Math.sqrt(v0 * v0 + 2 * G_FTPS2 * drop);
    swept += Math.max(0.01, gAt(kias * v / v0) + Math.cos(swept)) * G_FTPS2 / v * dt;
    drop += v * Math.max(0, Math.sin(swept)) * dt;
  }
  return drop * THROUGH_MARGIN + 30;
}
const THROUGH_MARGIN = 1.1; // model setting (estimate): the G still building, and the speed the engine adds
const INVERTED_WITHIN_DEG = 30; // model setting (estimate): near enough to wings level inverted to pull straight through

/** A level-off's G: the vertical-plane pull that closes on a flight path angle with a first-order lag. */
export function levelOffG(ctx, climbTargetRad) {
  const vFtps = ctx.f.ktas * KT_TO_FTPS;
  const n = dampedClimbG(ctx.f.climbRad, climbTargetRad, vFtps, TUNING.levelOmegaPerSec);
  return clamp(n, 0, ctx.shaker);
}

/**
 * Bank angle in degrees that points the aircraft's lift vector toward the target.
 */
export function bankTowardTargetDeg(ac, other, defaultBankDeg = 60) {
  if (!other || !other.pm) return defaultBankDeg;
  const fr = horizonFrame(ac.pm);
  const toTarget = sub(posOf(other.pm), posOf(ac.pm));
  const dist = len(toTarget);
  if (dist < 1e-3) return defaultBankDeg;
  const los = scale(toTarget, 1 / dist);
  const losPerp = sub(los, scale(fr.vHat, dot(los, fr.vHat)));
  const m = len(losPerp);
  if (m < 1e-4) return defaultBankDeg;
  const losDir = scale(losPerp, 1 / m);
  const dir = ac.turnDir || 1;
  const cosBeta = dot(losDir, fr.upH);
  const sinBeta = dot(losDir, scale(fr.leftH, dir));
  const bankDeg = Math.abs(radToDeg(Math.atan2(sinBeta, cosBeta)));
  return Number.isFinite(bankDeg) ? bankDeg : defaultBankDeg;
}

/**
 * A bank from the real horizon. Near the vertical the horizon gives no reference
 * (a pilot over the top of a pitch back holds the bank he has), so the command
 * holds the current bank until the nose is 15° off the vertical.
 * One exception, the nose low: a held bank past 90° there (the lift pointing below the true horizon) pulls the nose
 * further down, and holding it is a stable dive that never pulls out (a forced slice from a very low speed, high up,
 * verification F1). So with the nose low (and not exactly vertical) the bank is taken from the true horizon, as the
 * move asks for it but at most 90°, and the pull brings the nose up.
 */
export function physicalBankCommand(ctx, bankDeg, g, throttle) {
  const { ac } = ctx;
  const fr = horizonFrame(ac.pm);
  if (fr.nearVertical) {
    if (fr.vHat.z < 0 && Math.abs(fr.vHat.z) < 1 - 1e-12) {
      // The true horizon's up and left, square to the path (the frame gives the carried up here, which turns with the roll).
      const upTrue = unit({ x: -fr.vHat.z * fr.vHat.x, y: -fr.vHat.z * fr.vHat.y, z: 1 - fr.vHat.z * fr.vHat.z });
      const leftTrue = cross(upTrue, fr.vHat);
      const beta = degToRad(Math.min(Math.max(bankDeg, 0), 90));
      const lift = add(scale(upTrue, Math.cos(beta)), scale(leftTrue, Math.sin(beta) * ac.turnDir));
      return { g, bankRad: Math.atan2(dot(lift, fr.rightC), dot(lift, ac.pm.up)), prefer: ac.ctl.prefer, throttle };
    }
    return { g, bankRad: ac.bankRad, prefer: ac.ctl.prefer, throttle };
  }
  const target = carriedBankFor(ac.pm, degToRad(bankDeg), ac.turnDir);
  const inv = ac.pm.up.z < 0;
  return { g, bankRad: target, prefer: inv ? ac.turnDir : -ac.turnDir, throttle };
}

/** The one definition of rolling: the bank changed this step faster than ROLLING_DEG_PER_SEC. */
export const isRolling = (movedRad, d) => radToDeg(movedRad) / d > ROLLING_DEG_PER_SEC;

/** Whether the aircraft will be rolling this step if it is commanded to this bank (the same roll step the aircraft then flies). */
export function willRoll(ctx, bankRad, prefer) {
  const { ac, p, d } = ctx;
  return isRolling(rollToward(ac.bankRad, bankRad, degToRad(p.rollRateDegPerSec) * d, prefer).movedRad, d);
}
