// The Formation Sim's per-move numbers (refactor PR 4, numbers register, TS-95): speeds, the rejoins, the kinematic
// lines, the fighting wing turns, the tracker, fluid's #2, the hold to full power, the opening out and the lag roll. One
// of three number files with rates.js and bands.js (tuning.js only re-exports them); the design notes lists
// every number with its source. Numbers with no manual page or ruling beside them are estimates and say so. Moved
// unchanged from tuning.js, except the retired hot rejoin's (TS-94), which went with it.
import { FW_BAND, LANE } from './slots.js';
import { RATE_SETS, G_RULE_BANK_DEG, NO_BANK_CAP_DEG, CLOSE_BANK_DEG, REJOIN_LINE_KIAS, REJOIN_CLOSURE_KT } from './rates.js';
import { IN_POSITION, STOP_KT } from './bands.js';
import { KT_TO_FTPS } from '../../../core/units.js';
import { ENGINE } from './handling.js';

/**
 * How fast the power answers (the owner's ruling: torque 0 to 100% in about 0.2 s; 03:18Z: the speed brakes are instant;
 * TS-108). torqueSec: the torque's full travel, the engine's quick response (handling.js ENGINE.quickSec, 0.25 s, TS-218: one
 * number; it was 0.2 here until V2.424). jerkKtps2: the most the wingman's hand changes his acceleration per second with the
 * lever slammed (the Rates lever share scales it): the full torque's span (about 4.5 kt/s from throttle 0 to MAX at 150 KIAS,
 * 3.7 at 200; slow-down.js) in about 0.2 s, from the 6 Oct words; the boards' 1-2.5 kt/s then comes in under 0.1 s, as
 * near instant as a 0.05 s step shows (an estimate from those). Since TS-218 the engine (power.js engineStep) also holds a
 * power rise to its own quick rate and its lag from idle, so the slower of his hand and the engine wins.
 */
export const POWER = Object.freeze({ torqueSec: ENGINE.quickSec, jerkKtps2: 25 });
const POWER_JERK_KTPS2 = POWER.jerkKtps2;

// ---- speeds (from transitions.js) ---------------------------------------------------------------------------------

/** The pair flies 200 KIAS outside line abreast (SMM 12.23 para 53; the owner's ruling) and 220 in it (SMM 16.18 para 49). */
export const KIAS_OUTSIDE_LAB_RULED = 200;
/**
 * The speed outside line abreast as flown: the close formations, fighting wing and the rejoins' target (the owner's ruling: close formation speed to play with while flying). KIAS_OUTSIDE_LAB_RULED by default; from 190 to
 * 230 KIAS, read at each press (a live binding: every reader sees it). Measured 14 Oct 2026: at 180 the rejoin into echelon
 * ended WIDE (its numbers were tuned at 200); at 240 Lead's 80% torque tops out about 229 KIAS at 8,000 ft.
 */
export let KIAS_OUTSIDE_LAB = KIAS_OUTSIDE_LAB_RULED;
export const KIAS_OUTSIDE_LAB_RANGE = Object.freeze([190, 230]);
/** Sets the speed outside line abreast, whole knots, clamped to KIAS_OUTSIDE_LAB_RANGE; returns it as set. */
export function setKiasOutsideLab(kias) {
  const k = Math.round(Number(kias));
  if (Number.isFinite(k)) KIAS_OUTSIDE_LAB = Math.max(KIAS_OUTSIDE_LAB_RANGE[0], Math.min(KIAS_OUTSIDE_LAB_RANGE[1], k));
  return KIAS_OUTSIDE_LAB;
}
export const KIAS_LAB = 220;

// ---- rejoins (from transitions.js) --------------------------------------------------------------------------------

/** Defaults for rejoins. */
export const REJOIN = Object.freeze({
  overtakeKias: 15, // the middle of EFIG p.374's 10 to 20 KIAS for a turning rejoin
  bankCapDeg: NO_BANK_CAP_DEG, // #2 in a rejoin: no bank cap, only the aircraft's own limits (the owner's ruling; the G rule, about 78° level, from V2.59 until V2.116, TS-67; 60°, an estimate, until then)
  leadBankDeg: 30, // Lead's turn in a turning rejoin (SMM 12.24 para 54; AFM7 p.21)
  stopStage: /** @type {'boards'} */ ('boards'), // from the decision point the overtake comes off with the torque floor and the boards, planned at CLOSURE.stopShare of what they give, idle only when the room left needs more (the last resort); the decision point is where that stop just fits (the owner's ruling, TS-108; idle from 5 Oct 17:55Z, TS-75, until V2.119; slow-down.js's stages)
  floorTorquePct: 5, // a rejoin keeps at least 5% torque, the boards as needed; idle is a last resort (the owner's ruling, TS-108)
  idealBearingDeg: 45, // Lead at 10:30 or 1:30 (SMM 12.24 para 56)
  hotBearingDeg: 60, // hot and cold are drawn but not numbered in SMM Fig 12.16: 60 and 30 are estimates
  coldBearingDeg: 30,
  turnAnglesDeg: [30, 45, 20, 60], // how far Lead turns into #2; estimates (a gentle turn, AFM8 brief p.19). Since V2.59 the 2-ship's Lead holds his turn until #2 is in (the owner's ruling item 3; lead-turn-in.js leadTurnInto): these are only the 2-ship tracker's fallback, and the 4-ship's (step 3, not yet changed)
});

/**
 * The turning rejoin (V2.59, TS-68; flown as held bank and power since V2.63, TS-69; 
 * the owner's ruling): one rule for every turning rejoin, from line abreast (hot: #2 starts ahead of the
 * line and gets colder to reach it) or fighting wing (cold: he turns hotter to reach it). #2 gets onto the rejoin line, Lead
 * at about his 11 o'clock or 1 o'clock with the fin two-thirds out along Lead's upper wing (TS-181) (the owner's ruling), on his own side, inside Lead's turn and slightly low; comes down it at Lead's speed plus the Rates overtake, taking it
 * out with power for the decision point (where the line reaches route's spacing); then he flows into route and on into the
 * slot in one motion (SMM 12.24 paras 56-58, Figs 12.14-12.15; 16.20 paras 65b-66). He goes behind Lead only in an overshoot.
 * The flying is turning-rejoin.js's; review the design notes.
 */
export const TURNING_REJOIN = Object.freeze({
  lineDeg: 60, // the rejoin line, degrees behind Lead's 3/9 line: 30° off his tail (the owner's ruling; the review: the decision point moves out to about 248 ft and Lead stays inside the canopy bow until there). It was 35° from 00:03Z ("let's start with 35", Lead's fin about two-thirds out along his upper wing, SMM 12.24 para 56, Fig 12.14 frame 3; TS-181), and 45° before that, read from "Lead at 10:30", which put the fin on the wingtip
  lineUpFt: 0, // #2's least depth below Lead on the line: none since TS-182 (the owner's ruling), the 4° alone, about 15 ft below at the decision point; it was 50 ft (the owner's ruling, SMM 12.24 para 58), which lifted Lead up the windscreen inside 700 ft
  lineElevDeg: 4, // on the line he holds Lead this many degrees above his horizon, frozen in the windscreen and growing: about 140 ft below at 2,000 ft, 70 at 1,000, 15 at the decision point (EFIG p.374 "place lead slightly above the horizon"; the owner's ruling, an estimate to tune; TS-181, TS-182)
  frozenBearingDeg: 30, // after the SMM's start he holds Lead frozen in the windscreen at this bearing off his nose, the line's own angle (the review 04:18Z, from the line's picture at the decision point; 35° with the 35° line until V2.263; estimate)...
  frozenSettleFt: 0, // ...coming onto it from where the reversal left him over this much of the way in: none, the reversal ends on it (the owner's ruling; 400 ft in V2.248)...
  frozenTauSec: 3, // ...taking out a bearing error over this long (estimate)
  trailSettleFt: 1500, // from trail after a break, no pointing turn: he eases Lead from his nose onto frozenBearingDeg over this much of the way in, a small, early, gentle bank (the owner's ruling; estimate)
  trailHeightG: 0.15, // ...and his height follows the line's 4° law from the start (about 265 ft below at 3,800 ft) within this many g of level flight, gentler than heightG's 1 g (the owner's ruling; estimate)
  trailFwHandFt: 850, // ...and to fighting wing he holds that bearing in to this range, where the cone's tracker takes over, at a formation roll rate (the review's v2272: a hand-over at 1,000 ft snapped him at 3 G; estimate)
  trailFwSlowFt: 1500, // ...coming off his overtake to Lead's speed over this much of the way before it (estimate)
  frozenKias: 210, // ...at this speed all the way to the decision point, slowing only after it (the owner's ruling; V2.255 took the closure off to about 5 kt there instead)
  aimsFt: [300, 600, 1200], // how sharply #2 captures the line: off it by this much he heads for it at half approachDeg; the one that brings him in soonest is flown (estimates: smaller is a sharper capture, larger a gentler, longer one)
  approachDeg: 80, // far off the line he heads for it at up to this angle across it, in Lead's frame (estimate)
  bankCapDeg: 60, // the bank he uses at most to get onto the line and hold it: past about 60° the drag costs speed and buys nothing (the review's estimate, the design notes). Only when no rejoin at 60° keeps him behind Lead's 3/9 line does he use more, up to the G rule (REJOIN.bankCapDeg)
  // The start from line abreast (TS-182; SMM 16.20 para 65b(2): turn hard to put Lead on the nose, go wings level and watch
  // him, then turn back the other way to capture once he is clearly drawing across the nose;
  // the owner's ruling). Until V2.248 the capture legs were flown at the 5 G flag's 78° and 180°/s.
  pointMaxG: 4.5, // he turns hard to point at Lead, within this G, his bank in proportion to the heading still to turn (the owner's ruling; 5 G stays a flag he stays inside)
  pointGain: 6, // degrees of bank per degree of heading still to turn, so he rolls out as Lead comes onto the nose (estimate)
  pointAheadDeg: 5, // he is rolled out wings level with Lead still this far short of the nose, so the wait is real (the review's V2.249 flight: at -89°/s straight through, Lead crossed the nose with #2 at 42° of bank; estimate)
  pointKias: 200, // he holds Lead's 200 KIAS through the pointing turn and the wait, then full power through the reversal (the owner's ruling) (estimate from the geometry)
  pointRoll: Object.freeze({ maxRateDps: 90, maxAccelDps2: 180 }), // the start's roll: quick but smooth (the owner's ruling), not the 180°/s, 720°/s² of the tactical moves (estimate)
  levelDeg: 3, // wings level is within this (estimate)
  lookThroughDeg: 3, // wings level, he reverses once Lead has come this far through the nose (he is clearly drawing across it)...
  lookMinSec: 1.5, // ...and he has been wings level this long (the review's V2.249 flight: the line of sight rate from the pointing turn ended the wait at once; estimates)...
  lookMaxSec: 20, // ...or after this long, whichever comes first (estimate)
  reverseDoneDeg: 2, // the reversal, at full power and within pointMaxG, turns with Lead's line of sight until Lead is within this of frozenBearingDeg off the nose (estimate)
  reverseRoll: Object.freeze({ maxRateDps: 45, maxAccelDps2: 45 }), // the reversal is the smooth one (the owner's ruling; the review's V2.249 flight: -90°/s; estimate)
  reverseMaxSec: 20, // the reversal ends with Lead at frozenBearingDeg off the nose, so there is no slide onto it after (the review 04:40Z; until V2.250 it ended 15° off Lead's heading, Lead 25° off the nose), or after this long (estimate)
  pointFromFt: 2500, // only from further out than this; closer in the capture alone (estimate)
  formRoll: Object.freeze({ maxRateDps: 30, maxAccelDps2: 20 }), // his roll from the start to the slot: a formation rate, Lead's close-turn roll (rates.js RATE_SETS.close.leadRoll), not the 180°/s of the tactical moves
  // Arriving in the fighting wing cone from a turning rejoin (the owner's ruling; the review's V2.330 flight: he rocked his wings through level four times).
  coneRefJerkFtps3: 10, // the place he flies to in the cone speeds up and slows down this smoothly, with no corner, so his roll-out has no kink (estimate)
  coneAlignSec: 1.5, // settled in the cone, his heading eases onto Lead's over about this long, carrying on from the turn he has, not a step onto Lead's heading (estimate)
  coneAlignDoneDeg: 0.05, // ...until within this of Lead's heading with the turn gone, then he holds Lead's heading (estimate)
  hotFt: 1000, // ahead of the line by this much (hot) he flies his least speed, Lead's 200 KIAS, coming up to lineOverKias above it as he reaches the line (estimate; TS-75)
  laneTolFt: 20, // flowing into the slot he may pass this far ahead of it, never more, toward Lead's 3/9 line (estimate; the owner's ruling)
  decisionArriveRates: 'instructor', // he reaches the decision point closing no faster than this Rates choice's close-in rate (about 15 kt), so AI's quicker close-in starts from a closure under control (estimate; SMM 12.24 para 58)
  fwArriveFtps: 5, // to fighting wing he arrives at its place on the line at about this closure, and the tracker settles him there (estimate)
  hotBanksDeg: [30, 60], // hot (from line abreast) he tries Lead's own 30° and the medium 60° first (the review's estimates, the design notes follow-up 1)
  lagAimFt: 2400, // and, hot, the gentlest capture too: lagging while Lead's turn brings the aspect round (estimate)
  heightG: 1, // a height change is one smooth leg whose push and pull stay within this many g of level flight: no rate cap, only the physics (the G is charged in flight.js) and smoothness (the owner's ruling; TS-140; the 1 g an estimate)
  captureFt: 150, // he is on the line within this many feet of it; only then does he start taking out the overtake for the decision point (estimate)
  lagCutFt: 1500, // to fighting wing, hot and within this far of the place down the line he flies at the place itself, lagging the cut so it ends there (the owner's ruling; the distance an estimate)
  lineTauSec: 4, // his heading comes onto the one the line asks over about this long, so the bank changes smoothly (estimate)
  diveGs: Object.freeze([2, 1]), // line first (the owner's ruling; TS-124): from above, his height comes off over the shortest smooth leg whose push and pull stay within this many g of level flight, the first that costs no more than diveSlackSec (estimates)
  planeEaseSec: 4, // from the move over, #2's height eases into Lead's wing plane over at least this long (TS-126; estimate)
  planeEaseG: 0.3, // ...and longer where the step is big, so the ease asks no more than this many g off level flight (TS-126; estimate)
  diveSlackSec: 8, // a dive that brings him in no more than this much later than the steady descent is flown (estimate)
  heightSec: 10, // #2 settles slightly low on the line over this long, or over his part to the decision point if shorter (estimate)
  captureHeightG: 0.5, // his height down (or up) to the line from where he starts, one smooth leg within this many g of level flight: from 2,000 ft high at 1 g he bunted to 0.1 G at the reversal and pulled out at 4.7 G (the review's v2291 flight; estimate). Starts within a few hundred feet still take heightSec
  climbTurnG: 1.2, // up to the line from below, his climb is timed for full power at frozenKias in a turn of this many g (estimate)
  // The vertical as a candidate (the owner's ruling; TS-82):
  // #2 goes this much higher than he starts early in the rejoin, then comes down onto the line, the climb and descent each one smooth
  // leg within heightG, its pull charged as G (flight.js) and within the G rule. Flown only when it brings him in sooner (estimates).
  verticalUpFt: Object.freeze([500, 1000]),
  undertakeKias: 25, // only when no rejoin at his least speed keeps him behind Lead's 3/9 line (close in and hot) does he slow, at most this far below Lead's 200 KIAS (rejoinTo's, an estimate; TS-75)
  lineOverKias: 10, // hot, he reaches the line at no more than this over his least speed, Lead's 200 KIAS (to fighting wing, its place's own speed) (the owner's ruling; TS-75)
  runInReleaseShare: 0.5, // taking out the overtake, he sets it again once the room left needs less than this share of the slowing that started it (estimate; TS-75)
  runInHoldSec: 2, // within this many seconds of the decision point at the close-in rate, he keeps taking it out (estimate; TS-75)
  crossFlowFt: 150, // crossing Lead's six to the other side, he flows through the crossing point within this many feet (estimate)
  routeFlowFt: 20, // he flows through route without stopping, within this many feet of it, on into the slot (estimate; the owner's ruling)
  // The X law to a close formation (TS-106; design turn-sim-review/sarj-line/turning-rejoin-design.md; 
  // the owner's ruling): Lead held at one spot on #2's canopy on the X until his closure is stable, then he moves over.
  // Each is a window, so it is easy to fly to (the owner's ruling).
  windowFarFt: 250, // he moves out to the line and up it to echelon anywhere from this far from Lead... (the owner's ruling card, 03:34Z)
  windowNearFt: 100, // ...down to this far, the decision point (the owner's ruling); not stable by here, he overshoots, only when nothing else works (03:35Z)
  windowBankDeg: 5, // from the decision point down into route and up into the slot his bank stays matched to Lead's, within this (TS-182: "bank matched to Lead's", SMM 12.24 para 58 "align the fuselage"; an estimate; ±15° until V2.248)
  windowFtps: 15, // ...and out to route he moves at the station-change rate, about 9 kt (the owner's ruling card; TS-181; an estimate, the review's trace C). From route into the slot it is the close moves' own (CLOSE_SHAPING)
  tailMinSec: 3, // the way from the decision point takes at least this long; his closure and his drop into Lead's plane come off evenly from what he brings there (the owner's ruling; estimate)
  tailBlendSec: 2.5, // ...its corners rounded over this either side, twice (estimate; 1.5 s once until V2.255, the owner's ruling)
  tailDropG: 0.2, // ...and the drop into Lead's wing plane is done by route's spacing, adding no more than this many g of push or pull (the owner's ruling; estimate: 0.3 (TS-126's planeEaseG) took #2 to 1.48 G, 0.15 stretched the rejoin 4 s; was tailUpFtps 5, the drop timed over the whole way)
  underExtraFt: 8, // to the other side he passes under Lead's tail this much below the crossover's corner, which the rounding of the way takes back, so he is below the wake there (estimate)
  tailInFt: 3, // ...and he is in his place once within this of the slot...
  tailStillFtps: 1, // ...and moving on it at under this, when Lead may roll out (the owner's ruling; estimates)
  tailPlaneSec: 2.5, // ...in Lead's plane averaged this far either side of now, so through Lead's roll-out he starts the climb as Lead starts rolling and eases off it (the review's V2.262 flight: 0.5 G push; estimate)
  tailPlaneRouteSec: 4, // ...over this long when he ends in route, 124 ft out, with Lead's gentler route roll-out (rates.js routeRoll): G 0.87-1.30, as in echelon (the review's v2272 flight: 0.62 G; estimate)
  tailHold: Object.freeze({ sideBankDeg: 10, followG: 0.5, onsetGps: 2, holdPerSec: 2 }), // ...flown with his bank within this of Lead's, his G within followG of Lead's, changing at no more than onsetGps, settling at holdPerSec (the owner's ruling; his 06:15Z picture: 8 ft below Lead's plane in the roll-out with V2.256's 5°, 0.15 G, 1 G/s, 1.5/s; estimates)
  stableKt: Object.freeze([10, 20]), // his closure, range rate in knots, is stable in this window (the owner's ruling); the slowing aims at its middle, and slower is cold, not unstable
  stableShare: 1.5, // ...and closing at no more than this times the closure that middle overtake gives on the X, about 32 kt, so he is holding the X, not sweeping through it (card 03:15Z "Closure or bearing"; the figure is an estimate)
  xWindowDeg: 10, // Lead is on the X picture within this many degrees of it, 25-45° off his tail (card 03:15Z "Closure or bearing"; the figure is an estimate)
  bearingTauSec: 6, // his bearing off Lead's tail comes onto the X over about this long (estimate, the design)
  hardPullsSec: Object.freeze([2, 4, 6, 8, 10, 12, 14, 16]), // hot, he may first pull this long at his most bank with idle and the boards, then hold the X (the owner's ruling; the times are estimates)
  xFromFt: 1200, // a hot start further out flies onto the rejoin line as before, and holds Lead on the X only from this far down it (the owner's ruling)
  lowEnergyFt: 100, // more than this below Lead, and beyond 1,000 ft, the rejoin is at MAX (the owner's ruling; the 100 ft is an estimate)
  slowFtps2: 3.5, // the slowing curve down to the window's closure: about power back at 200 KIAS, 8,000 ft (slow-down.js; an estimate)
  insideFloorFt: 500, // inside this range his least speed is his place's own speed inside Lead's turn, about 196-198 KIAS (estimate)
  onXDeg: 5, // he is on the X within this many degrees of it (for the card's speed on the line; estimate)
  overshootBankDeg: 15, // the overshoot: wings near level, no more than this bank... (SMM 12.27 para 65; card 03:33Z rule 5; estimate)
  overshootLevelSec: 3, // ...for this long, then he stabilizes on the outside of Lead's turn (estimate)
  // The ride (Step 7, TS draft; design TRJ_geometry_design.md): everything is worked in Lead's frame, where the line stands still
  // (the owner's ruling). #2 closes on the line at a rate that shrinks with his distance off it,
  // so he comes onto it along it, never across it, and moves up it at whatever closure his speed gives.
  rideKias: 210, // on the line he holds this to the decision point (the owner's ruling)
  windowEntryOverKt: 0.5, // a plan counts as on the line only if it enters the window at no more than rideKias + this (the owner's G3: 210.5 KIAS, HANDOVER_REPORT_V2.210_TRJ.md; 5.5 until the clean-up, the owner's ruling, unsourced-numbers.md row 10)
  fwLeastKias: 195, // on the way to fighting wing a plan never below this counts (5 kt under the 200 floor, which TS-169 lets bleed; estimate; row 10)
  fwQuickerBySec: 10, // into fighting wing, a start that misses the line speed above still wins when it is in this much sooner than one that meets it (the owner's ruling: from line abreast the 78° start in 21 s over a 60° one in 34 s that met 210 KIAS; the 10 s is an estimate)
  // The turning rejoin to fighting wing's ride (turning-rejoin.js REJOIN_WAYS.fw), all estimates (the owner's ruling, unsourced-numbers.md row 9)
  fwApproach: Object.freeze({ windowFt: 1200, carrotWindowFt: 250, decisionFt: 1000, coneEaseFarFt: 1500, captureFt: 250,
    // He starts the turn into the cone from 1,700 ft and 7° back of Lead's wing line, not at the cone's edge (1,250 ft, 25°):
    // at the rejoin's 4.5 G (TS-182) the turn from the edge carried him through the cone to 28° off Lead's tail; from here it
    // ends about 825 ft and 37° off the tail, in 19 s (was 21 s) (the owner's ruling;
    // estimates). From 1,800 ft and 5° he ended at 44°, but the Live law's level turn into him from there closed to 473 ft.
    coneEntryFt: 1700, coneEntrySweepDeg: 7 }),
  rideCaptureAlongFt: 1750, // he joins (the middle of the owner's 1,500-2,000 ft, G6) the line no closer to Lead than this, or where he already is if closer (the owner G1: established by 1,500 ft; 8 Oct 20:16 inside 2,000 ft get on it where he is)
  rideLeadFt: 1000, // he aims at the line this far further up it than his own place, so off it he heads across and onto it along it (estimate)
  rideMinLeadFt: 400, // ...and never less than this, so he never heads straight across it (estimate)
  rideStopFtps2: 80, // he closes on the line no faster than he could stop on it at about this, in Lead's frame (a hard turn's worth with margin for the roll; estimate)
  rideAlongTauSec: 8, // until established, he takes out his distance from the capture point along the line over about this long, falling back if hot (estimate)
  rideSettleSec: 2, // close to the line he takes out the last of it over about this long, so he settles on it without chasing it (estimate)
  rideEaseFromFt: 500, // from this far up the line he eases off... (the owner's ruling card: 'Hold 210 to about 500 ft, then ease to about 205')
  rideEaseKias: 205, // ...to this, so he enters the window at about 15 kt (same card)
  highBoardsKt: 5, // high on the line, the boards come out once the height to lose is worth more than this much speed over the line's (the owner's ruling; estimate)
  rideSpeedUpFt: 150, // within this of the line he sets 210 so he is at it when established, not still accelerating with MAX (estimate)
  rideHeadingTauSec: 2, // his heading comes onto the one asked over about this long (estimate)
  rideCrossShare: 0.7, // closing on the line from far off, at most this share of his speed goes across it in Lead's frame (estimate; the owner's ruling, TS-173)
  rideDriftFtps: 10, // established: within captureFt of the line and drifting across it no faster than this (the owner G2, "Lead fixed on the canopy")
});

/**
 * The straight-ahead rejoin, flown the way a pilot flies it (straight-rejoin.js, TS-72; 
 * the owner's ruling;
 * the review's SARJ, the design notes section 3). All estimates unless a source is given.
 */
export const STRAIGHT_REJOIN = Object.freeze({
  lineArriveKt: 8, // he joins the line and flows up it closing at about this, slow enough to stop on the slot with power back, never stopping short of it (estimate)
  lineFlowFt: 20, // he flows on up the line once within this many feet of route (on the line, TS-103), never stopping there (estimate; 40 until V2.232, when route at 3 wingspans, TS-181, left the line to echelon too short and he flowed in 6 ft ahead)
  captureFt: 100, // he is on Lead's six within this many feet of it; until then full power, from then the overtake (estimate)
  stopShare: 0.5, // he closes on Lead's six line no faster than he could stop on it at this share of the sideways pull his 60° bank gives (g tan 60°, about 56 ft/s²), the rest left for the roll and the heading lag (estimate; tried at 80, 40 and 25 ft/s²; refactor step 5, the review's recommendation for the owner's yes)
  overtakeKt: 25, // on Lead's six he sets this much overtake over Lead (TS-239 step 2: the middle of EFIG p.371's 20-30 KIAS, the owner's 14 Oct 2026 ruling, spec 7d 8(c))
  collapseStopBankDeg: 30, // from a close start (fighting wing) he collapses onto the six no faster than he could stop on it at this bank's sideways pull (g tan 30°, about 18.6 ft/s²) (estimate; TS-239 step 1)
  collapseBankCapDeg: 45, // ...banking no more than this (estimate)
  collapseHeadingTauSec: 2, // ...his heading coming onto the one asked over about this long (estimate; the turning rejoin's ride, TURNING_REJOIN.rideHeadingTauSec)
  collapseRoll: Object.freeze({ maxRateDps: 45, maxAccelDps2: 60 }), // ...and his roll through the collapse, the bid out and the capture of the line: a smooth formation roll inside the owner's 60°/s (estimate)
  slowKtps: 1.5, // up the six and through the bid out he holds the overtake until slowing at this rate just brings him to walking pace at the decision point (estimate, gentler than power back gives)
  sixOnFt: 10, // he is on Lead's six, and may bid out, only within this many feet of it, lined up (the owner's ruling; until then 100 ft counted and from fighting wing he bid out about 45 ft short of it; estimate)
  roomBackFt: 600, // too tight in the cone for that, he first makes room: onto the six at Lead's speed, aiming this far behind him, then the overtake (the owner's ruling; estimate)
  sixSettleSec: 1, // ...taking the last of his offset from it out over about this long, so he is on it well back (the turning rejoin's ride takes 2 s, TURNING_REJOIN.rideSettleSec; at 2 s from fighting wing he was only on it 150 ft back; estimate)
  sixSightDeg: 0.3, // on the six and the bid out he sits on Lead's sight line: Lead's horizontal stabilizer in line with his wingtips (the owner's ruling). The CT-156 model's tips ride about 0.17 ft above the stabilizer, 17 ft ahead of it (ct156-model.js), about 0.6° up; Lead's nose sits about 0.3° below his path at 200-210 KIAS (core attitudeDegFromClimb); so about 0.3° below his path, 2-3 ft low at 500 ft back (estimate from the model; was 20 ft low, "just below lead's wake", EFIG p.371)
  sixSightMinFt: 2, // ...never less than this below Lead, so he stays under him (SMM 12.27 para 65; estimate)
  bidCutDeg: 8, // the bid out's cut off Lead's heading toward the rejoin line, held wings level until on the line (TS-243: "wings stay level until on the line"; SMM 12.26 para 63's "small vector"; estimate)
  lineLeadSec: 1.5, // he starts the capture bank onto the line this many seconds of drift before he reaches it, so he is on it as he rolls (estimate, about the roll-in time at 45°/s)
  lineOnFt: 30, // on the rejoin line within this many feet of it before he moves up it toward Lead (TS-242; slightly past it is fine, bank recaptures it; estimate)
  bidLeadSec: 2, // he starts the bid out this many seconds' closure before the bid-out point, so he banks early and arrives on the line lined up (TS-239: "bank before he gets there"; estimate, the heading time above)
});

// ---- the one speed table (clean-up step 5, TS-141; the review's report 6.4 B) -----------------------------------------

/**
 * Every speed the wingmen fly to, in one table, each row marked a limit (physics, the 200 KIAS rejoin floor, the overshoot
 * call: never planned past) or a target (an aim: may be missed, and the card says so; references, not walls, the rule
 * book). The values are read from their one home (the constant named); this table adds what kind each is and its source.
 */
export const SPEEDS = Object.freeze([
  Object.freeze({ name: 'Formation speed outside line abreast', kias: KIAS_OUTSIDE_LAB, kind: 'target', source: 'SMM 12.23 para 53; the owner\'s ruling (KIAS_OUTSIDE_LAB)' }),
  Object.freeze({ name: 'Line abreast speed', kias: KIAS_LAB, kind: 'target', source: 'SMM 16.18 para 49 (KIAS_LAB)' }),
  Object.freeze({ name: 'Rejoin least speed', kias: KIAS_OUTSIDE_LAB, kind: 'limit', source: 'The owner\'s ruling; a brief dip only close in and hot, flagged' }),
  Object.freeze({ name: 'Rejoin line speed by Rates', kias: REJOIN_LINE_KIAS, kind: 'target', source: 'The owner\'s ruling: "targets not requirements"' }),
  Object.freeze({ name: 'Rejoin closure by Rates, kt', kias: REJOIN_CLOSURE_KT, kind: 'target', source: 'The owner\'s ruling; AI an estimate (REJOIN_CLOSURE_KT)' }),
  Object.freeze({ name: 'Closure at the window, kt', kias: TURNING_REJOIN.stableKt, kind: 'target', source: 'The owner\'s ruling' }),
  Object.freeze({ name: 'Overtake on the turning rejoin, KIAS over Lead', kias: REJOIN.overtakeKias, kind: 'target', source: 'EFIG p.374 (REJOIN.overtakeKias)' }),
  Object.freeze({ name: 'Overshoot call: not stable at the decision point', kias: null, kind: 'limit', source: 'SMM 12.27 para 65; the decision point' }),
  Object.freeze({ name: 'Stop speed in the slot, kt', kias: STOP_KT, kind: 'target', source: 'bands.js STOP_KT' }),
  Object.freeze({ name: 'Stall and the stick shaker', kias: null, kind: 'limit', source: 'physics: core t6-performance.js availableG, its 1 G stall speed' }),
]);

// ---- the kinematic moves: close moves and following Lead (from kinematic-moves.js) ---------------------------------

/** The numbers of the kinematic moves. All estimates unless a source is given. */
export const KINEMATIC = Object.freeze({
  // In the frame of Lead, how fast #2 may move:
  lateralFtps: RATE_SETS.close.frame.lateralFtps, // 140 ft/s across Lead's heading: about a 25° heading difference at 200 KIAS (estimate; SMM 16.18 para 51 gives no angle)
  foreAftFtps: RATE_SETS.close.frame.foreAftFtps, // 25 ft/s along it: about 15 KIAS of overtake or undertake, the middle of EFIG p.374's 10-20 KIAS
  verticalFtps: RATE_SETS.close.frame.verticalFtps, // 15 ft/s up or down: 900 ft/min (the 4-ship's stack-change estimate)
  verticalTacticalFtps: 45, // 45 ft/s up or down: 2,700 ft/min tactical altitude adjustment (Task 5)
  nearPerSec: RATE_SETS.close.frame.nearPerSec, // closing slows with range: 10% of the range per second ...
  nearMinFtps: RATE_SETS.close.frame.nearMinFtps, // 8 ft/s ... but never below about 5 kt, the station-change rate (SMM 12.20 para 44 says "controlled")
  // the owner's ruling: echelon to route about 5 s; since step 2 the fore-aft rate is the Rates choice's closure.
  planeLagSec: 3, // a close wingman's place in Lead's wing plane follows Lead's bank over this long (SMM 12.19 para 43: he lags the roll; estimate)
  followLateralG: 0.2, // ... and swings its track at no more than this much sideways G (estimate)
  followAccelKtps: 2.5, // ... or longer, so a wingman following a roll of Lead speeds up or slows at no more than this (estimate; inside the 3 kt/s the smoothness tests allow)
});

/**
 * The owner's 06:16Z rulings on the rejoin's estimates (5 Oct 06:16Z), flown since V2.59 (TS-67) in the numbers above
 * (REJOIN.bankCapDeg) and lead-turn-in.js leadTurnInto (RULED_REJOIN, its table of the rulings, retired in clean-up step 2); the hot rejoin's numbers for items 2, 4 and 5 went with it (TS-94):
 *  1. "Unlimitd bank. they can roll and dive if they want/need to and it ameks sense": no bank cap on #2 in a rejoin
 *     (REJOIN.bankCapDeg); bank follows the G the move needs, inside the G rule, past 90° where the
 *     path needs it.
 *  2. "Unlimited": the reversal may take any bank the G rule allows (the hot rejoin's reversal, retired with it, TS-94).
 *  3. "until 2 is on": Lead holds his 30° turn until #2 is IN POSITION, then rolls out (REJOIN.turnAnglesDeg is now only planGoTo's fallback).
 *  4. "unlimited as it can be controlled?": no fixed descent rate; any smooth descent
 *     inside the G rule, still off Lead's height before 2,000 ft (SMM 12.27 para 65).
 *  5. "Decision point would be when the AI would usually tansition to a rate so clser to 200 feet": about 200 ft
 *     (the window's 250-100 ft since TS-106).
 */

// ---- fighting wing turns (from formation-turns.js) -----------------------------------------------------------------

/** The numbers of the fighting wing turns. Estimates unless a source is given. */
export const FW_TURN = Object.freeze({
  collapseFromDeg: 32, // #2 starts collapsing once Lead's bank passes this ...
  collapseFullDeg: 42, // ... and goes all the way to Lead's six by this
  // ... but only in turns of this size or more: the check turn (20°) keeps #2's side and sweep (AFM7 brief p.14 item 5a).
  // the owner's ruling agreed "the fighting wing collapse tied to turn size, not bank" once every turn flew at 60°;
  // 45° is the thread's pick (an estimate).
  collapseMinTurnDeg: 45,
  band: { minFt: FW_BAND.rangeFt[0], maxFt: FW_BAND.rangeFt[1], minSweepDeg: FW_BAND.sweepDeg[0], maxSweepDeg: FW_BAND.sweepDeg[1] }, // SMM 12.29 para 69, Fig 12.19 (500-1,000 ft, 30-60°: slots.js FW_BAND, the one copy)
  aimInsideFt: 50, // when #2 has to move back into the band, it aims this far inside its edge in range ...
  aimInsideDeg: 5, // ... and in sweep, so it ends clearly in it (the shared ±100 ft and ±5° margins would also pass the edge)
  turnDeg: { check: 20, delayed45: 45, delayed90: 90, inPlace90: 90, hook: 180 }, // each turn button's turn, in fighting wing
});

/**
 * The tracker's settings for a wingman following its goal in a fighting wing turn (estimates; the bank cap is flagged on
 * screen, never a wall). What each does to the flying (tracker.js; the owner's ruling asked for the gains in plain words):
 */
export const FW_FOLLOW = Object.freeze({
  coneAlt: true, // his height is his own anywhere in the cone, and on the power profile he manages energy with it (FW_ENERGY, tracker.js)
  goalTolFt: 3, // the moving goal counts as reached once the target slot is within 3 ft of it (estimate)
  fwdRate: 40, // how fast the target slot slides fore and aft toward the goal, ft/s (estimate)
  latRate: 60, // how fast the target slot slides sideways toward the goal, ft/s (estimate)
  vrel0: 30, // the closing speed on the target slot when near it, ft/s (estimate)
  kcap: 0.05, // how much more closing speed per foot of range beyond d0, ft/s per ft (estimate)
  d0: 100, // the range beyond which the closing speed may grow, ft (estimate)
  vrelMax: 120, // the most closing speed on the target slot, ft/s (estimate)
  decel: 2, // the closure is never more than #2 could stop at this deceleration, ft/s² (estimate)
  bankCapDeg: G_RULE_BANK_DEG, // no cap but the G rule (the owner's ruling item 11; 60°, an estimate, until step 2), flagged, never a wall
  overtakeKias: 15, // power only a little: geometry does the rest (the owner's ruling); the most speed above Lead, KIAS
  undertakeKias: 15, // the most speed below Lead, KIAS (estimate)
  advanceTol: 25, // within this many feet of the goal a leg counts as flown (estimate)
  finalTol: 6, // within this many feet of the last goal, and slow against it, #2 is settled (estimate)
});

/**
 * The pursuit curves #2 flies in a fighting wing turn (fw-pursuit.js, TS-100; SMM 12.29 para 69, 12.30 paras 71-73,
 * Figs 12.20-12.23). Every number is an estimate unless a page is named beside it.
 */
export const FW_PURSUIT = Object.freeze({
  minBankDeg: 5, // Lead banked less than this is not turning: the tracker's band goal flies #2 instead (estimate)
  aimRangeFt: 750, // the range aimed for on the circle: the middle of the cone's 500-1,000 ft (SMM 12.29 para 69, Fig 12.19)
  arcScaleFt: 250, // the arc ahead of or behind the aim point that asks for the full angle off the tangent: the cone's edges, 250 ft either side of the aim (estimate)
  leadMaxDeg: 30, // the most #2's nose points inside the circle when behind the aim point (lead) or outside it when ahead (lag), degrees (estimate)
  lagMaxDeg: 20, // the most his nose points outside the circle when ahead of the aim point and inside it (turned into, tight: the miss, Fig 12.22), degrees (estimate)
  circleScaleFt: 500, // how far outside or inside Lead's circle asks for the full extra lead or lag, ft (estimate)
  circleDeg: 20, // that extra lead (outside the circle) or lag (inside it), degrees (estimate)
  closeKias: 10, // the most speed above or below Lead the arc error asks for; power last, geometry first (the owner's ruling; estimate)
});

/**
 * The fighting wing bubble through a turn (the owner's ruling; TS-132). Built: the outer edge. #2 looks horizonSec ahead (Lead holding his
 * turn, #2 turning at turnRateDegS onto a heading, sampled every stepSec); if his heading would take him within marginFt of
 * 1,000 ft (SMM 12.29 para 69: 500-1,000 ft) he takes the nearest heading, searched in searchStepDeg steps, that keeps him
 * in, with up to closeKias of power. Estimates.
 */
export const FW_BUBBLE = Object.freeze({
  minFt: FW_BAND.bubbleFt, maxFt: FW_BAND.rangeFt[1], marginFt: 60, horizonSec: 3, stepSec: 0.5, turnRateDegS: 15, searchStepDeg: 3, closeKias: 15,
  // The inner edge (the owner's ruling; TS-134): looking tightHorizonSec ahead, if
  // the range across would come inside minFt plus marginFt, #2 rolls and dives to the height below Lead that keeps that
  // slant range, at up to diveFtps (9,000 ft/min), the rate changing at up to pullFtps2 (about 1.9 G), altGain 1/s toward
  // it; no deeper than maxBelowFt. Estimates.
  tightHorizonSec: 8, diveFtps: 150, pullFtps2: 60, altGain: 1.5, maxBelowFt: 500,
});

/**
 * The fighting wing turn exit (formation-turns.js fwExitSide; SMM 12.30, Fig 12.23): when Lead rolls out, #2 picks the side
 * of the cone he flows to from the range he will have a few seconds on. Past the cone (stretched or opening): the inside
 * of the turn, the shortest path. Inside it (tight or closing hard): the outside, the longer path. In between: the side his
 * nose is already carrying him to, so he rolls out with Lead with no reversal ("pick the side you want and regain position").
 */
export const FW_EXIT = Object.freeze({
  lookAheadSec: 5, // the range is judged this far ahead at the present opening or closing (estimate)
  // Back into the cone assertively after the turn (the owner's ruling; TS-134): the tracker's closure law at these, not
  // FW_FOLLOW's gentler ones; the height part is the cone energy at the bubble's rates (tracker.js). Estimates.
  reset: Object.freeze({ vrel0: 150, kcap: 0.3, vrelMax: 300, decel: 20, overtakeKias: 30, undertakeKias: 30 }),
  alignBankDeg: 10, // once in the cone, he eases his heading onto the one flown off's with no more than this bank, not the tracker's 30°, so a few degrees left over come off over a few seconds instead of a 30° flick that the wingmen behind copy (estimate)
});

/**
 * The fighting wing side switch (fw-switch.js, TS-102; 
 * the owner's ruling). An S-turn behind Lead: into the tail line at the switch bank, then the other way until he is parallel to
 * Lead again on the other side of the cone, holding his spacing with geometry first, then power (the owner's ruling). Estimates unless a source is named.
 */
export const FW_SWITCH = Object.freeze({
  bankDeg: 60, // the bank he switches at, both ways: at least 60° (the owner's ruling)
  holdKias: 25, // the most speed above or below Lead he uses to hold his spacing through the switch: geometry first, then power (the owner's ruling; the figure is an estimate)
  holdScaleFt: 150, // the range opened or closed from the press that asks for all of holdKias, ft (estimate)
  aimSweepDeg: 35, // the S-turn aims 35° off Lead's tail line in the far cone: inside the band's 30° edge (SMM 12.29 para 69, Fig 12.19) with the least turn in, since every degree of turn in drops him back (estimate)
  rollOutDeg: 3, // the switch is over once his heading is back within this many degrees of Lead's: the band goal settles him in the far cone from there (estimate)
  reverseSec: 1.2, // about how long the roll from the switch bank one way to the other takes, allowed for when picking the reversal point (estimate from the T-6A roll ceiling, t6-performance.js)
  turnInMaxDeg: 40, // the most he turns in, off Lead's heading: the across he gains per foot dropped back falls off past this (drop-back is across × tan(half the angle)), and the band goal closes the rest (estimate)
  minBehindFt: 300, // the S-turn is flown only while he is at least this far behind Lead: nearer, he drops straight back first, never crossing close behind Lead (estimate; SMM 12.29 para 69 keeps fighting wing 500-1,000 ft back)
});

/**
 * Fighting wing energy with the cone (TS-96; 
 * the owner's ruling): on the power profile in fighting wing (tracker.js), #2 takes a slowing first
 * as a climb and a speeding up as a descent, inside the cone's height, so the throttle moves only for what the height can't
 * give. The horizontal path and the speeds are the tracker's own; only the height and the power change (standard energy:
 * a climb at v ft/s costs g·v / TAS of speed). Estimates, inside IN_POSITION's ±200 ft (the owner's ruling).
 */
export const FW_ENERGY = Object.freeze({
  coneUpFt: IN_POSITION.fwStackFt - 25, // he uses the cone's height up to this far above or below Lead, 25 ft inside the in-position band: the top of the cone (the owner's ruling; the margin an estimate)
  pullFtps2: 8, // the climb rate changes no quicker than this, about a quarter G, charged as G (estimate)
});

// ---- the tracker, the fallback for odd starts (from transitions.js; the owner's ruling) --------------------------------

/**
 * The tracker's own numbers (tracker.js): a small control loop that chases a moving target slot in the frame of the
 * aircraft flown off, flown once at the press and replayed. It stays as the fallback for starts no kinematic-line rule
 * covers (the owner's ruling). All estimates: they shape how
 * smoothly the wingman flies, not where the formations are. `phase` is what every leg starts from; the leg recipes in
 * transitions.js change some of them.
 */
export const TRACKER = Object.freeze({
  /** Control gains. All estimates: they shape how smoothly #2 flies, not where the formations are. */
  gain: Object.freeze({
    position: 0.3, // 1/s: position error to relative velocity
    heading: 1.2, // 1/s: heading error to turn rate (1.5 before #2's roll built its acceleration, TS-196: at 1.5 the roll that builds its acceleration came out of fighting wing to line abreast 17° past the bank it settles on; the review's plan)
    refRate: 0.5, // 1/s: how fast the moving reference closes on its target
    speedLoop: 0.8, // 1/s: speed error to acceleration
    jerkKtps2: POWER_JERK_KTPS2, // kt/s²: the acceleration follows the torque, 0 to 100% in about 0.2 s (the owner's ruling, TS-108; 1.0 until V2.119)
    ffFilter: 0.2, // how much of the commanded heading's own turn rate is fed forward each step (a smoothing share; estimate)
  }),
  refAccelShare: 0.25, // the target slot builds up to its slide rate over 4 s (a quarter of the rate per second; estimate)
  // Named in the sheet from tracker.js (12.2b, TS-214), values unchanged:
  bankLeg: Object.freeze({ refAccelShare: 0.6, refRate: 1.5 }), // a leg with a bank target (targetBankDeg, the close moves of CLOSE_SHAPING) builds the target slot's rate faster, 0.6 of it per second, and closes on it at 1.5/s, in place of refAccelShare and gain.refRate (estimates)
  snapMaxFt: 1.0, // the target slot's snap distance is never more than 1 ft ... (estimate)
  snapTolShare: 0.25, // ... and otherwise a quarter of the leg's advance tolerance (estimate)
  lineOverrunShare: 1.2, // up or down the spinner-wingtip line, he stays on the line's extension up to 20% past its end (estimate)
  snapFt: 0.05, // the target slot snaps onto its place within this many feet (estimate)
  goalTolFt: 2, // a moving goal counts as reached within this many feet, unless the leg says otherwise (estimate)
  settleMinFtps: 1.2, // settled: no faster against the last slot than this, ft/s ...
  settleShare: 0.3, // ... or this share of the leg's final tolerance per second, whichever is more (estimates)
  alignBankDeg: 30, // once settled, #2 turns to Lead's heading with no more than this bank (estimate)
  minSpeedFtps: 1, // a commanded velocity under this gives no heading: #2 takes Lead's (estimate)
  kiasSnap: 0.003, // the last few thousandths of a knot are taken out at once, so the speed has no step
  alignHeadingRad: 1.5e-4, // aligned: within this of Lead's heading (about 0.01°)
  alignDeadbandDeg: 0.05, // a closure phase, or the fighting wing cone (from 12 Oct 2026), lining up commands no bank under this (step 2): at 1.2/s of heading gain it is a heading error of about 0.004°, inside alignHeadingRad
  laneRangeFt: LANE.rangeFt, // the overshoot lane is measured inside this range (slots.js LANE)
  belowRangeFt: LANE.belowRangeFt, // the height under Lead is measured inside this range (slots.js LANE)
  /** Every leg's settings before its recipe changes them, and what each does to the flying. */
  phase: Object.freeze({
    latRate: 8, // how fast the target slot slides sideways, ft/s: station changes close or open at about 5 kt, an estimate (the SMM says only "controlled", 12.20 para 44)
    fwdRate: 8, // how fast the target slot slides fore and aft, ft/s (the same estimate)
    vrel0: 10, // ft/s the closing speed is held to near the slot
    kcap: 0, // ft/s more per foot of range beyond d0
    d0: 100, // the range beyond which the closing speed may grow, ft (estimate)
    vrelMax: 60, // the most closing speed on the slot, ft/s (estimate)
    decel: 1.2, // ft/s²: about half what slowing with the power back gives (about 1.5-2 kt/s, slow-down.js), so the speed loop can stop the closure in time (estimate)
    bankCapDeg: CLOSE_BANK_DEG, // the most bank the wingman uses in a close move: 60° (the owner's ruling; 30° from 06:16Z item 12, 25°, an estimate, until step 3); flagged, never a wall
    overtakeKias: 8, // the most speed above the aircraft flown off, KIAS (estimate)
    undertakeKias: 12, // the most speed below it, KIAS (estimate)
    advanceTol: 3, // within this many feet of a leg's slot the next leg starts (estimate)
    finalTol: 1.5, // within this many feet of the last slot, and slow against it, the wingman is settled (estimate)
  }),
  /** The wingman's height changes (tracker.js height legs). */
  height: Object.freeze({
    minChangeFt: 0.5, // a smaller change is left out
    minSec: 6, // no height change takes less than 6 s (estimate)
    heightG: TURNING_REJOIN.heightG, // nor quicker than one smooth leg within the rejoin's height-change g (TS-140; estimate)
    unknownLegSec: 6, // a leg whose end was never learned is given 6 s (estimate)
    // The pace a height change is planned at when the leg names none: rejoin, tactical, close. A pace, never a cap: the G
    // limits above govern (no height-rate cap, TS-140; the height-rate check retired, TS-178) (estimates; the owner's ruling, unsourced-numbers.md row 4)
    paceFtps: Object.freeze({ rejoin: 120, tactical: 45, close: 15 }),
  }),
  /** Named homes for the tracker's rule numbers (refactor clean-up, the owner's ruling, unsourced-numbers.md rows 1-3, 5, 6, 8, 15). */
  coneEase: Object.freeze({
    overLeadDeg: 5, // arriving along the line at the cone or the decision point his bank eases down to Lead's + this ... (estimate; row 1)
    minDeg: 25, // ... and never under this: the rejoin end's "bank proportional to the correction, bounded, very smooth", not a bank cap on the rejoin (estimate; row 1)
  }),
  turnPower: Object.freeze({
    bankDeg: 15, // in a turn past this bank ... (estimate; row 2)
    behindFt: 200, // ... and more than this far behind Lead ... (estimate; row 2)
    holdShare: 0.7, // ... his power never drops below this share of what holds his speed in the turn: a wingman doesn't idle in a turn behind Lead (estimate; row 2)
  }),
  boards: Object.freeze({
    closureKt: 25, // above this planned closure ... (estimate, below the 30 kt overshoot trigger so the brake comes first; row 3)
    insideFt: 500, // ... and less than this far behind Lead, the speed brake as well as power (estimate; row 3)
  }),
  fwSettle: Object.freeze({
    marginFt: 20, // settled in fighting wing: inside FW_BAND (SMM 12.29 para 69, 500-1,000 ft) widened by this ... (estimate; row 5)
    marginDeg: 2, // ... and its 30-60° sweep widened by this (estimate; row 5)
    aboveFt: 5, // no more than this above Lead ... (estimate; row 5)
    belowFt: 200, // ... nor this far below him (estimate; row 5)
    kt: 12, // speed within this of Lead's (estimate; row 5)
    bankDeg: 15, // bank within this of Lead's (estimate; row 5)
    climbFtps: 5, // climb or descent within this of Lead's, so he isn't still climbing when the rejoin ends (estimate; V2.330)
  }),
  openingFull: Object.freeze({
    ceilingKias: REJOIN_LINE_KIAS.ai, // the opening full power ends at the AI line speed (235 KIAS, TS-133) ... (row 6)
    overLineKt: 15, // ... or the line speed + this, whichever is higher ... (estimate; row 6)
    nearLeadFt: 1500, // ... or within this of Lead (to fighting wing, the band's far edge instead) (estimate; rows 6, 15)
  }),
  wrongSideFt: 50, // more than this past Lead's six is the wrong side; inside the step-down gate (LANE.belowRangeFt, 2,000 ft, TS-151) that drops the ride (about 1.5 wingspans, estimate; row 8)
});

// ---- fluid manoeuvring: #2's timings and numbers ------------------------------------------------------------------

/** #2's numbers. Sources beside each; "estimate" where none. */
export const WING = Object.freeze({
  latDeg: 15, // off Lead's tail, inside the 30° half cone (estimate; cone: the owner's ruling row 2)
  rangeSec: 6, // how long a new distance setting takes to fly (estimate)
  // Entry and terminate: from the fighting wing slot into the cone and back. Since V2.59 the time is what the close-in
  // rate gives over that distance (fluid.js blendSecs; 
  // the owner's ruling); these two are the fallback when no time is given.
  blendInSec: 10, // entry (estimate)
  blendOutSec: 12, // terminate (estimate)
  blendMinSec: 3, // no blend quicker than 3 s, however quick the rate (estimate)
  swapAccelDps2: 2, // how quickly a wingman can stop a drift across the cone, 2°/s² (estimate)
  swapMarginDeg: 2, // the stop must be at least 2° past the tail line before he swaps, so he doesn't flick on a line (estimate)
  swapGuardSec: 4, // no new swap for 4 s after one ends (estimate)
});

// ---- held to full power (from full-power.js) -----------------------------------------------------------------------

/**
 * The numbers of the hold. Estimates unless said.
 *  stretchMinFt, stretchShare: #2 is STRETCHED while he is more than this far behind where the planned line wanted him
 *    (10 ft, or 5% of his range from the aircraft he flies off if more), so a close wingman shows it at a few feet and a
 *    fighting wing one at a few tens.
 *  overtakeKias: closing back up he keeps at most this overtake, the middle of EFIG p.374's 10-20 KIAS.
 *  jerkFtps3: how quickly he changes his acceleration (POWER.jerkKtps2, the torque's 0.2 s; about 1 kt/s² until V2.119).
 *  extraSec: the longest he may take to close up after the planned line ends (a guard only).
 */
export const HOLD = Object.freeze({
  stretchMinFt: 10,
  stretchShare: 0.05,
  overtakeKias: 15,
  jerkFtps3: POWER_JERK_KTPS2 * KT_TO_FTPS,
  extraSec: 120,
  // #2 in fluid manoeuvring (TS-74, V2.69):
  lookSec: 2, // he sets his lag or lead for the gap he will have in about 2 s at the closure he has (estimate)
  bubbleMarginFt: 50, // with Lead at MAX, #2 takes power off only within about 50 ft of the 500 ft bubble (estimate)
});

/**
 * The opening out to line abreast (line-moves.js; 
 * the owner's ruling; card 20:41Z "Me, this PR"; TS-78). SMM 16.18 para 51 says only that
 * #2 moves out while Lead holds straight and level, so the numbers are estimates. Until V2.78 the line
 * opened out at KINEMATIC.lateralFtps (140 ft/s), slowed in proportion to the range left from 1,400 ft out, and handed over
 * 500 ft from the slot to the tracker at the close-in rate: 81 s from fighting wing, 109 s from echelon.
 *  - reserveKtps: #2 opens out at the speed where full power still gives this much acceleration (slow-down.js
 *    fullPowerKtps, standard aerodynamics): about 242 KIAS at 8,000 ft. His heading off Lead's follows from that speed and
 *    Lead's 220 KIAS, about 25°: the turn away is what the speed allows, not a fixed angle;
 *  - nearPerSec, nearMinFtps: the line slows only over the last few hundred feet (the band is ±100 ft).
 */
/**
 * How gently the 4-ship's wingmen steer out to fighting wing and Fluid 4, so nobody chases (the owner's ruling: calm the
 * overcontrolling down). None of it caps the bank. With the tracker's own gains he closed the last feet sideways about as
 * quickly as his heading answered, and the two fought each other: #4 rocked 70° each way. Every number is an estimate.
 */
export const FOUR_CALM = Object.freeze({
  frame: 1, // his place is laid out on Lead's heading, not on the nose of the wingman ahead (tracker.js steadyFrame)
  headingGain: 0.5, // 1/s: heading error to turn rate (TRACKER.gain.heading's 1.2 elsewhere)
  nearGain: 0.1, // 1/s: sideways, the closure per foot of distance (CLOSURE.nearGain's 1 elsewhere), slower than his heading answers
  feedForward: false, // a place that moves in one step gives no kick of the stick
  roll: Object.freeze({ maxRateDps: 45, maxAccelDps2: 40 }), // his roll: brisk, never a snap
});
/** The same, for a wingman whose leader is manoeuvring (#4 on #3 going out to Fluid 4): he reads part of his turn, smoothed, and goes with him. */
export const FOUR_FOLLOW = Object.freeze({
  ...FOUR_CALM,
  feedForward: true,
  ffShare: 0.6, // the share of that turn he matches at once: with none of it #4 passed 420 ft from #3 (estimate)
  ffFilter: 0.05, // smoothed over about 1 s (TRACKER.gain.ffFilter's 0.2 elsewhere, about 0.25 s)
});

/**
 * Going out to fighting wing, the share of his way out to the side each wingman heads for while he is still dropping back (the
 * owner's ruling: a little more sideways movement early; 0 was straight back first). Estimates: #2 goes straight for his
 * place, one bank out and one back (part way, he needs a second small one); at half, #4 moves out about as quickly as he does.
 */
export const FOUR_HEAD_OUT = Object.freeze({ 2: 1, 3: 0.5, 4: 0.5 });

/** The cut across Lead's turn to a place (four-ship/cut-to-place.js), #3 and #4 from Spread 4 to fighting wing. Every number is an estimate. */
export const FOUR_CUT = Object.freeze({
  maxKias: 250, // full power until he has to slow: about what #4 reached on the old way round
  bankDeg: 60, // no steeper than the kick-out
  lookSec: 150, // how far ahead he looks for the place
  farFt: 3800, // beyond this he points at where the place will be
  nearFt: 1800, // inside this he flies with the place, closing on it
  behindFt: 1000, // from far out he points this far behind it, to come up into it from behind
  behindShare: 1, // and close in this much behind it for each foot he still has to go across
  gain: 0.12, // 1/s: closure per foot of gap
  slowFtps2: 2.5, // the slowing he counts on, about 1.3 kt/s
  boardsOverKt: 6, // power back and the speed brake once he is this much faster than he wants
  doneFt: 250, // he is on it: this close,
  doneFtps: 25, // and this near its speed
  settledFt: 20, // and settled on it, with Lead straight again
  settledFtps: 4,
  headingGain: 0.35, // rad/s of turn for each radian he is off the heading he wants
});

/**
 * The 4-ship's opening out (four-open.js: fighting wing or finger to Spread 4, the Fluid 4 split, the offset box spread):
 * each wingman turns away and back at this bank at most. The owner's ruling (it was the
 * G rule alone, about 78° and 5 G at the press: 5 Oct 06:16Z item 12, TS-66 (4)).
 */
export const FOUR_OPEN = Object.freeze({
  bankDeg: 60, // the opening-out bank, held (the owner's ruling)
  offHeadingsDeg: Object.freeze([20, 25, 30, 35, 40, 45]), // how far off Lead's heading each holds on the way out to Spread 4; the one that settles soonest is flown (estimates; open-out.js's search)
});

export const OPEN_OUT = Object.freeze({
  reserveKtps: 0.4, // #2 opens out up to the speed where full power still has this much in hand (estimate)
  gainKtPerSqrtFt: 0.45, // KIAS gained per square root of the range from Lead on the way out: full power plus the dive, about 1 KIAS per second from 200 (estimate fitted to the core T-6 curve, kept under it so the line stays inside full power)
  leadHolds: true, // Lead holds his speed until #2 is out, then speeds up to line abreast speed (estimate needing the owner's yes; false: he speeds up at once)
  // No slowing with range from Lead: leaving his side is not an arrival (the near term of the old kinematic.js relSpeedLimit throttled
  // the first 1,000 ft from echelon to about 25 ft/s); the arrival at the slot is the time law's own slowing to endFtps.
  nearPerSec: RATE_SETS.tactical.frame.nearPerSec, // 10
  nearMinFtps: RATE_SETS.tactical.frame.nearMinFtps, // 20 ft/s
  foreAftFtps: RATE_SETS.tactical.frame.foreAftFtps, // 80 ft/s: falling back in Lead's frame on the way out is geometry (the angle off), not a closure: up to about 47 kt (estimate)
  // How hard the line may accelerate and turn in Lead's frame (RATE_SETS.tactical.law). The owner's ruling: the
  // near-Lead throttle is only for holding close formation; "as soon as a tactical formation is selected, unrestricted
  // attitude changes and power". Full power along, a 45° banked turn's lateral acceleration (1 g across; estimate), a
  // 0.3 g push or pull for the dive and the climb back (estimate).
  law: RATE_SETS.tactical.law,
  // A full power dive to start (the owner's ruling): #2
  // drops this far below Lead on the way out, trading height for speed, and climbs back to Lead's height by the slot, which
  // bleeds the extra speed off again (energy height, standard aerodynamics; full-power.js). Both numbers are estimates.
  diveFt: 400,
  verticalFtps: RATE_SETS.tactical.frame.verticalFtps, // 40 ft/s down or up on the way out: about 2,400 ft/min (estimate)
});

// ---- the lag roll to fighting wing (lag-roll.js; spec section 10.8, TS-71) ------------------------------------------

/**
 * #2's lag roll from fighting wing to the cone on Lead's other side (the owner's ruling). The SMM and EFIG
 * do not name the lag roll; the nearest pages are SMM 12.29 para 69 (the cone, using the vertical), SMM 12.30-12.31
 * para 74 (lag pursuit) and SMM 14.8 paras 18-19, Fig 14.1, Table 14.1 (the barrel roll). Every number here is an
 * estimate unless a page or ruling is named beside it.
 */
export const LAG_ROLL = Object.freeze({
  pullG: Object.freeze([3, 2.5]), // the searched pull: the barrel roll's 3 G entry (SMM Table 14.1; Fig 14.1) and a softer 2.5 (estimate)
  noseUpDeg: Object.freeze([45, 30]), // the searched nose-up: 30-45° (estimate; 45 is the barrel roll's, SMM 14.8 para 19)
  noseUpSlopDeg: 6, // how near the planned path's steepest climb must come to the searched nose-up (estimate)
  topKiasBand: Object.freeze([150, 185]), // a plan slower than the first over the top is not used (estimate); since TS-144 the speed is the energy's, at full power throughout, so the 185 is no longer used
  inBandMarginFt: 50, // the roll may end, or close to, this far inside the band's far range ... (TS-144; estimate)
  inBandMarginDeg: 5, // ... and this far inside its far sweep (estimate)
  pmOffDeg: Object.freeze([12, 15, 18, 21, 24, 27]), // on the point mass (TS-147): how far toward Lead the barrel roll's circle is centred, searched (estimates)
  pmNoseUpDeg: Object.freeze([15, 25, 35, 45]), // ... and its nose-up, searched (estimates; the owner's ruling: flat is fine if physical)
  settleMaxSec: 15, // after the roll, back to Lead's speed wings level within this (estimate)
  powerSlackKtps: 1, // the path may ask up to this many KIAS per second more than full power gives, for the coarse step (estimate)
  topRangeFt: Object.freeze([600, 1400]), // range from Lead passing over his six: 600-1,400 ft, the apex as low and close as the bubble allows with 100 ft to spare (the owner's ruling, TS-146; was 900; estimate)
  closeTopRangeFt: Object.freeze([200, 1400]), // from echelon (TS-78, TS-149): over Lead's six at 200-1,400 ft, allows natural apex from close formation (estimate)
  bubbleFt: FW_BAND.bubbleFt, // a plan that comes inside 500 ft of Lead is refused (slots.js FW_BAND.bubbleFt)
  minG: 0.3, // canopy to canopy means positive G throughout: no plan pushes (estimate)
  rollSec: Object.freeze([8, 30]), // the roll's length searched, in whole seconds (estimate)
  climbFt: Object.freeze([200, 2000]), // how far above the straight line from start to end he goes, searched in 100 ft steps (estimate)
  fallBackFt: Object.freeze([0, 1000]), // how far behind the slot the roll ends, searched in 100 ft steps (estimate)
  searchStepSec: 0.25, // the search's coarse time step (the flown path is planned at the sim's own step)
  coneRangeFt: Object.freeze([400, 1250]), // where the roll may end: the sim's fighting wing region (judge.js classifier, 400-1,300 ft), kept 50 ft inside its far edge (estimate)
  coneSweepDeg: Object.freeze([20, 70]), // the same region's sweep (judge.js classifier; estimate)
  closeOvertakeKias: 20, // closing back up to the slot after the roll: the top of EFIG p.374's 10-20 KIAS overtake (estimate choice)
  rollingAboveDps: 10, // above this roll rate the rolling G limit (core availableG, rolling) is the one checked (estimate)
  setUpSweepInDeg: 2, // from fighting wing he first moves to the front of the cone, this far inside its 30° edge, and to its top (FW_ENERGY.coneUpFt), so the roll ends in position (the owner's ruling, TS-143; the margin an estimate)
  setUpRangeFt: 600, // ... at this range, 100 ft outside the cone's 500 ft inside edge and the bubble, its most forward corner (estimate)
  setUpMinFt: 50, // a set-up shorter than this is skipped (estimate)
  setUpMinSec: 4, // the set-up takes at least this long (estimate) ...
  setUpOvertakeKias: 30, // ... moving at up to this relative to Lead, briskly (estimate)
  fallBackCostFt: 20, // the search's cost per foot of ending behind the slot is 1 per this many feet (was 100; TS-143: end in position; estimate)
  rollMissG: 0.3, // #2's wings roll no faster than the T-6A (TS-85): a path asking more is used only while the lift they don't yet point stays under this (estimate)
});

// ---- each tracker move's closure settings (from recipes.js) -----------------------------------------------------------

/**
 * The settings each of the tracker's moves (recipes.js) lays over TRACKER.phase: how fast the target slot slides (fwdRate,
 * latRate, ft/s), the closing speed near the slot (vrel0, ft/s) and how it grows with range (kcap ft/s per ft beyond d0 ft) up
 * to vrelMax, the deceleration (decel, ft/s²), the bank cap, the speed band against the aircraft flown off (overtakeKias,
 * undertakeKias), the tolerances (advanceTol, finalTol, ft) and the height change's time (altSec). Moved unchanged from
 * recipes.js (12.2b, TS-214); the sources are recipes.js's notes beside each move. All estimates unless said.
 */
export const RECIPES = Object.freeze({
  dropBack: Object.freeze({ vrel0: 12, advanceTol: 15, finalTol: 6 }), // with CLOSE_SHAPING's rates, bank and speed band
  sweepOut: Object.freeze({ fwdRate: Infinity, latRate: Infinity, vrel0: 30, kcap: 0.1, d0: 50, vrelMax: 200, decel: 3, bankCapDeg: 45, overtakeKias: 20, undertakeKias: 20, advanceTol: 25, finalTol: 6, altSec: 6 }), // The owner's ruling, TS-55: 7-15 s to fighting wing
  closeThrough: Object.freeze({ fwdRate: 40, latRate: 40, vrel0: 8, kcap: 0.05, d0: 100, vrelMax: 50, overtakeKias: 20, advanceTol: 6, bankCapDeg: 25 }), // SMM 16.15 para 38; AFM7 p.18
  rejoinTo: Object.freeze({ rejoin: true, fwdRate: Infinity, latRate: Infinity, vrel0: 25, kcap: 0.1, d0: 500, vrelMax: 260, decel: 3, undertakeKias: 25, advanceTol: 40, finalTol: 3, altSec: 10 }), // with REJOIN's bank cap and overtake
  openOut: Object.freeze({ fwdRate: 40, latRate: 150, vrel0: 40, kcap: 0.1, d0: 300, vrelMax: 220, decel: 2, bankCapDeg: 45, overtakeKias: 25, undertakeKias: 15, advanceTol: 30, finalTol: 25 }), // SMM 16.18 para 51
  straightAhead: Object.freeze({
    quick: Object.freeze({ rejoin: true, fwdRate: Infinity, latRate: Infinity, decel: 2, undertakeKias: 15 }), // every leg (the owner's ruling)
    lineUp: Object.freeze({ vrel0: 20, kcap: 0.05, d0: 50, vrelMax: 100, bankCapDeg: 30, overtakeKias: 15, advanceTol: 60 }), // onto the six, 1,000 ft back
    close: Object.freeze({ vrel0: 36, kcap: 0, vrelMax: 50, decel: 3, bankCapDeg: 20, overtakeKias: 30 }), // along the six line, about 21 KIAS overtake (EFIG p.371's 20-30)
    route: Object.freeze({ rejoin: true, overtakeKias: 30, vrel0: 6, kcap: 0.04, decel: 1, advanceTol: 6 }), // into route, slowing (SMM 16.15 para 38)
    routeFinalTol: 1.5, // ... and settled within 1.5 ft when it ends in route
    routeLowFt: 25, // ... else aimed 25 ft below route, closing level or slightly low (SMM 16.15 para 38; 25 ft an estimate)
  }),
  fwSettle: Object.freeze({ advanceTol: 6, finalTol: 6, vrel0: 16 }), // after the side switch he settles where he is in the cone
});

// ---- station picker heights and turning-rejoin decision point (TS-253) -----------------------------------------------

/**
 * Turning-rejoin 3D slant decision distance from Lead (SMM 12.23 para 53, 12.24 para 58, 12.27 paras 64-65; TS-253's
 * control). Default 190 ft (the owner's ruling: a little closer than 200 ft; the figure is an estimate): #2 rides the 30°-off-tail rejoin line,
 * flares onto Route's 120.9 ft lane from about 242 ft (where the line reaches Route's lateral spacing) and hands over where a
 * 190 ft slant meets that lane, about 147 ft behind Lead, then flows continuously through Route onto the 36.4°
 * wingtip-on-prop-spinner line at a controlled walking pace, banking into Lead to turn that momentum into translation up the
 * line without stopping until echelon (the owner's ruling; SMM para 58: the overtake comes off with
 * power as route's lateral spacing comes up). TS-253's 100 ft (near corner) can still be picked on the Decision pt control.
 */
export const TRJ_DECISION_FT_DEFAULT = 190;

/**
 * Adjustable range on the How card for the turning-rejoin decision point, in feet (10 ft steps, default 190 ft above; range an estimate,
 * the owner's ruling, TS-253).
 */
export const TRJ_DECISION_FT_RANGE = Object.freeze([60, 250]);

/**
 * Height picker bounds and steps for click-to-move in the tactical bands (TS-104, the owner's ruling; fighting wing
 * widened from ±200 ft to ±500 ft with a 50 ft dropdown alongside the 10 ft slider in TS-253, the owner's ruling;
 * line abreast ±2,000 ft, SMM 16.18 para 49; slider steps are estimates).
 */
export const PLACE_HEIGHT = Object.freeze({
  fw: Object.freeze({ maxFt: 500, startFt: -60, stepFt: 10, dropdownStepFt: 50 }), // fighting wing ±500 ft, 50 ft dropdown & 10 ft slider (the owner's ruling, TS-253; steps estimates)
  lab: Object.freeze({ maxFt: IN_POSITION.labStackFt, startFt: 0, stepFt: 100, dropdownStepFt: 100 }), // line abreast ±2,000 ft (SMM 16.18 para 49; steps estimates)
});
