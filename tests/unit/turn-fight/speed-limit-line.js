// The T-6A's airspeed and Mach limit line, worked out for the tests from the type certificate's two limits
// (EASA.IM.A.636: VMO 316 KIAS, MMO 0.67), not from core's or the engine's limit function. Not a test file (the runner
// only picks up *.test.js).
//
// VMO up to about 18,880 ft, then MMO turned into KIAS by the standard compressible pitot formula on a standard day: about
// 309 at 20,000 ft, 279 at 25,000 ft and 245 at 31,000 ft. The Energy engine does not compare the model's IAS
// with it: the model's IAS has no compressibility, so it flies the model's own Mach 0.67 limit (energyTopKias, about 9 kt
// lower up high). Core's maxKiasT6A follows this line, and the tests use it to pin core and to show the gap.
export const REF_LIMIT = Object.freeze({ vmoKias: 316, mmo: 0.67 });

const SEA_LEVEL_SOUND_KT = 661.47;

/** The limit at altFt (below 36,000 ft), KIAS: the lower of VMO and MMO. */
export function refTopKias(altFt) {
  const pressureRatio = (1 - 6.8756e-6 * altFt) ** 5.2559;
  const impactRatio = pressureRatio * ((1 + 0.2 * REF_LIMIT.mmo ** 2) ** 3.5 - 1);
  const mmoKias = SEA_LEVEL_SOUND_KT * Math.sqrt(5 * ((impactRatio + 1) ** (2 / 7) - 1));
  return Math.min(REF_LIMIT.vmoKias, mmoKias);
}

/** How closely core has to follow the line: 2 KIAS. */
export const REF_READ_KIAS = 2;
