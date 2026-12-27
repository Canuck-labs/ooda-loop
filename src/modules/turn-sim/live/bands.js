// What "in position" and "done" mean for the Formation Sim (refactor PR 4, numbers register, TS-95): the judge's bands
// for a change of formation and the steadiness that ends it. One of three number files with rates.js and moves.js
// (tuning.js only re-exports them); the formations' own places and bands are slots.js's. Moved unchanged from tuning.js.

/**
 * When a 2-ship change of formation counts as done (formation.js inBandAndSteady; 
 * the owner's ruling; TS-78): #2 IN POSITION by the
 * judge's band, moving against his slot at under closureKt, and banked within bankOffDeg of Lead (estimate). The tracker
 * keeps closing on the exact slot underneath.
 */
export const STEADY = Object.freeze({ closureKt: 5, bankOffDeg: 10 });
/**
 * What "in position" means (the owner's ruling, TS-80; fighting wing cone wedge TS-251, the owner's ruling):
 * a tactical formation is in position anywhere in its band: fighting wing in the 500-1,000 ft, 30-60° cone within
 * ±FW_CONE_HEIGHT_RATIO × 3D slant range above or below Lead (fwStackFt = 200 ft remains the 500 ft inner-edge reference);
 * line abreast in the SMM's band, labBandFt lateral and labStackFt vertical (SMM 16.18 para 49: 4,000-6,000 ft, 0-10° sweep,
 * ±2,000 ft). A close formation is in position within closeFt of its place and within STEADY.closureKt (the owner: 5 ft and 5 kt).
 */
export const IN_POSITION = Object.freeze({ closeFt: 5, fwStackFt: 200, labBandFt: Object.freeze([4000, 6000]), labStackFt: 2000 });
/**
 * The fighting-wing cone's vertical half-height per foot of 3D slant range: ±0.4 × slant (~±23.6°, giving ±200 ft at 500 ft,
 * ±300 ft at 750 ft, and ±400 ft at 1,000 ft across 30-60° sweep; SMM 12.29 para 69, Fig 12.19; the owner's ruling, TS-251).
 */
export const FW_CONE_HEIGHT_RATIO = 0.4;
/** Half-height of the fighting-wing in-position elevation wedge (feet) at a 3D slant range (TS-251). */
export function fwConeHalfHeightFt(slantFt) {
  return FW_CONE_HEIGHT_RATIO * slantFt;
}
/** A station change's stop at a corner: "stabilize" is within this many knots against the slot, then the dwell (the owner's ruling; was 1 ft/s). */
export const STOP_KT = 5;
