// The wingmen's numbers: the live fighting wing law (fw-live.js), the live fluid law (fluid-wing-live.js), the close
// formation turns' held poses (formation-turns.js) and the fluid exercise (fluid.js). One of
// the tuning sheet's number files (TS-214): tuning.js re-exports it, and the design notes lists every
// number with its source. Moved unchanged from those files (12.2b); the numbers both laws use are written once
// (WING_LIVE, and handling.js MIN_POSITIVE_G). Numbers with no manual page or ruling are estimates and say so.
//
// This file imports only core and the other number files, so any file can read it without an import loop.
import { T6A_G_ONSET_CEILING_GPS } from '../../../core/t6-performance.js';
import { G_RULE } from './rates.js';
import { IN_POSITION } from './bands.js';
import { HOLD, WING } from './moves.js';
import { FW_BAND, FW4 } from './slots.js';
import { RATE_SETS } from './rates.js';
import { MIN_POSITIVE_G } from './handling.js';
import { LEAD } from './lead-moves.js';

/**
 * What both live laws do the same way (they were copies): power flies his place, 1 kt per 12.5 ft behind it less 0.6 kt
 * per knot he is already closing, and he pulls no more than about 1.5 G over what Lead is pulling (a pilot matches Lead's
 * pull and adds what the picture needs). Estimates.
 */
export const WING_LIVE = Object.freeze({ placeKtPerFt: 0.08, closeKtPerKt: 0.6, overLeadG: 1.5 });

/** The live fighting wing wingmen's numbers (TS-208; moved from fw-live.js, 12.2b). Estimates unless a source is given. */
export const FW_LIVE = Object.freeze({
  settleSec: 30, // his run goes on this long past Lead's plan, long enough to reset in position after a roll-out (estimate)
  maxSec: 300,
  arcFt: FW4.rangeFt, // in a turn he aims 650 ft of arc behind the one ahead (TS-208; the owner's ruling, slots.js FW4)
  floorFt: FW_BAND.bubbleFt, // never closer than 500 ft to the one ahead (the owner's ruling; SMM 16.17 para 44c)
  floorMarginFt: 100, // he starts to give room 100 ft before the floor, at the range he will have in lookSec (estimate)
  lookSec: HOLD.lookSec, // ... in about 2 s at the closure he has (estimate, TS-74)
  floorGain: 2, // each foot short of the floor plus its margin counts as 2 ft too close (estimate)
  // The floor in a turn into him: he looks floorLookSec ahead with the one ahead holding his turn (fw-pursuit.js predict),
  // and if the heading he wants would bring him inside the floor plus its margin he takes the nearest heading on the lag
  // side that keeps him out (searched in floorStepDeg steps up to floorMaxDeg off it); with none, the best one and height
  // (estimates).
  floorLookSec: 6,
  floorStepDeg: 5,
  floorMaxDeg: 20, // ... and never more than 20° off Lead's circle (estimates; measured 12 Oct 2026: 90° stretched #3 to 2,500 ft, 45° to 1,900)
  stackFt: Object.freeze([-100, -50]), // 50 to 100 ft below the one ahead (the owner's ruling)
  stackKeepFt: IN_POSITION.fwStackFt, // a deeper stack he has at the press is kept, up to the cone's 200 ft (TS-80), until Lead is level and he is clear (estimate)
  coneFt: 150, // height in the cone: no more than 150 ft from his stack to keep the floor (TS-96's cone height; estimate)
  // The pilot's hands (estimates): about 1 G of turn per 10° of heading error (a 4-6 s period, the review's audit), his nose
  // put back onto the path over about 4 s of flight, at most 30° across it.
  gPer10Deg: 1,
  pathLookSec: 4,
  maxCutDeg: 30,
  rollDps: 60, // he rolls no faster than about 60°/s in fighting wing (estimate; the T-6A's own limit stays in stepLead) ...
  rollLeadDeg: 6, // ... his ask leading his wings by no more than 6° (estimate)
  lagTurnShare: 0.75, // lagging off the floor he turns at three quarters of Lead's turn ... (estimate; measured 12 Oct 2026: none overshot and stretched #3 and #4 to 1,400 ft, all of it passed closer) ...
  ffSec: 1, // ... eased over about a second (estimate)
  anticipateSec: 0.75, // he rolls with Lead's turn about 0.75 s of flight before he reaches where Lead rolled (estimate)
  // Lead, lag and pure: how far across Lead's circle he goes to close or open the arc (estimates). He wants the arc
  // error gone in about 6 s, at no more than 30 ft/s; the offset that gives is at most 500 ft, full in a turn of 1 G of
  // turning (about 45° of bank) and none straight.
  arcSec: 6,
  arcRateFtps: 30,
  acrossMaxFt: 500,
  turnFullG: 1,
  turnSec: 2, // his picture of the turn (lead, lag and pure against the cone) builds and fades over about 2 s (estimate)
  takeTurn: 0.25, // with Lead level and his own turn under a quarter of full, the cone place is taken (estimate)
  coneFtps: 40, // his place across the cone moves at no more than 40 ft/s (estimate)
  // Height: a gentle loop on his stack and the energy height, never from the pointing error (estimates).
  altFtps: 8, // moved up or down at no more than 8 ft/s (the live wingman's fighting wing rate, estimate)
  altSec: 4,
  climbSec: 1,
  maxClimbG: 0.25,
  floorFtps: 40, // the floor's height is flown at up to 40 ft/s (2,400 ft/min) ...
  floorClimbG: 0.5, // ... the climb or descent started at up to half a G ...
  floorSec: 1, // ... and closed on in about 1 s (estimates)
  energyFt: 100, // speed as height first, up to 100 ft (TS-96, TS-202; estimate)
  placeKtPerFt: WING_LIVE.placeKtPerFt, // power: 1 kt per 12.5 ft of arc behind his place (WING_LIVE) ...
  closeKtPerKt: WING_LIVE.closeKtPerKt, // ... less 0.6 kt per knot he is already closing (WING_LIVE) ...
  overtakeKias: HOLD.overtakeKias, // ... within 15 KIAS of Lead (EFIG p.374's 10-20 KIAS)
  overLeadG: WING_LIVE.overLeadG, // he pulls no more than about 1.5 G over Lead (WING_LIVE), the floor excepted ...
  normalG: G_RULE.normalG, // ... and 5 G, the normal ceiling (SMM 16.17 para 44a; Gen Book p.11), flagged, not a wall
  minG: MIN_POSITIVE_G, // no push below 0.5 G (as Lead, 2 CFFTS Orders B2 ch 8 para 1a; 0.5 an estimate; handling.js)
  // Lead's track, kept for the wingmen to fly: seeded this far behind Lead at the first press, at this spacing (estimates).
  seedFt: 8000,
  seedStepFt: 50,
});

/** The live fluid wingman's numbers (moved from fluid-wing-live.js, 12.2b). Estimates unless a source is given. */
export const LIVE = Object.freeze({
  sideDeg: WING.latDeg, // the side offset: 15° off Lead's tail (the owner's ruling)
  turnInFt: 50, // in a manoeuvre he holds about 50 ft inside the set distance (600 by default, so about 550: the owner's ruling; 50 an estimate)
  capShare: 0.5, // lead or lag moves the aim off Lead, toward the inside of his turn or the outside, by up to half the range (about 27° of nose; estimate)
  biasLag: -0.3, // Lead's cue word sets the default: lag puts the aim 30% of the cap outside his turn ... (estimate)
  biasLead: 0.3, // ... and lead 30% inside (estimate); pure is on him
  loopWords: Object.freeze({ pureDeg: 110, leadDeg: 160, pullOutDeg: 330 }), // the loop, by Lead's angle round it: lag, pure from 110° (near the vertical), lead from 160° (over the top: the owner's ruling), pure from the pull-out (330°, fluid-lead.js). Estimates; the planned wingman keeps his own breaks (155°, 205°)
  overWords: Object.freeze({ pure: 0.3, lead: 0.45, pullOut: 0.9 }), // a wingover or a barrel roll, by how far through it Lead is: the same shape (planned: 0.4, 0.6, 0.9); estimates
  sideSwapDeg: 5, // with Lead level again, #2 takes the side of Lead's tail he is on once more than 5° past it (estimate), and keeps it
  sideFreeTurn: 0.25, // ... only with Lead's turn eased off (below a quarter of the full slide), upright and his nose near the horizon (estimates)
  biasPerSec: 0.15, // a change of cue word slides the default over about 2 s, lead to pure (4 s lag to lead), never in a step (estimate)
  kR: 1, // the range error, as a share of the range wanted, moves the aim ahead (stretched) or behind (tight) one for one (estimate)
  kC: 1, // the closure over lookSec, as a share of the range wanted, moves it behind (closing) or ahead (opening) one for one (estimate)
  lookSec: HOLD.lookSec, // he sets his lag or lead for the gap he will have in about 2 s at the closure he has (estimate, TS-74)
  severityG: 2, // the slide is full with Lead turning at 2 G of acceleration (a 3.5 G loop, a 70° turn), none straight (estimate) ...
  severitySec: 2, // ... and follows his turn over about 2 s, none to full, so a quick roll-in of Lead's moves #2's picture smoothly, never in a step (estimate; smooth hands)
  turnSenseSec: 0.5, // #2's sense of Lead's turn (its direction and size) follows Lead's turning acceleration with about half a second of lag (estimate) ...
  turnHeldG: 0.1, // ... and below 0.1 G of it the last turn's direction and plane are held, so a straight Lead never leaves him a direction from noise (estimate)
  circleSec: 4, // in a turn the side offset in Lead's plane eases away over about 4 s, so #2 settles onto Lead's circle (estimate; the owner's ruling); turning into him it is circleInsideSec
  swapLookSec: 0.25, // his drift across Lead's tail is read over about a quarter second (estimate; the planned cue read it over 0.25 s too)
  circleBackSec: 12, // in Terminate the offset comes back as Lead rolls out over about 12 s, the slot slide's own pace (estimate), so the roll-out never jumps the aim across
  circleInsideSec: 8, // ... but with the offset on the inside of Lead's turn (Lead turning into him) over about 8 s, so Lead's turn brings the circle to him and he rolls in later and shallower instead of rolling away first (estimate; the owner's ruling: he turns away only when the turn would bring him inside 500 ft)
  bubbleShare: -1, // inside the 500 ft bubble the aim goes to full lag (spec section 9; SMM 16.17 para 44c)
  handsFadeSec: 3, // ... and fades out over the first 3 s after the Terminate press (estimate), so it is for the press only
  handsSec: 1, // in Terminate the lift wanted is eased over about a second (estimate; spec section 10.11, "eased over about a second")
  heightShare: 0.8, // how much of the offset eased off Lead's plane comes back as height above him in a turn (estimate; measured about 100 ft at 15° and 650 ft)
  l1Sec: 2.5, // the pursuit gain is 2V over the distance to the aim, or over about 2.5 s of flight if the aim is nearer (estimate): standard L1 guidance, soft enough that a roll-in of Lead's is followed, not snatched at
  overLeadG: WING_LIVE.overLeadG, // he pulls no more than about 1.5 G over what Lead is pulling (estimate: a pilot matches Lead's pull and adds what the picture needs), the bubble excepted
  relevelPerSec: 0.5, // the side frame along Lead's path eases back to level at about 0.5 per second with Lead upright and his nose near the horizon, none inverted or near the vertical (estimate), so his side holds through a loop
  minG: MIN_POSITIVE_G, // never below 0.5 G on the lift he has (as Lead's push, 2 CFFTS Orders B2 ch 8 para 1a; 0.5 an estimate; handling.js)
  normalG: G_RULE.normalG, // SMM 16.17 para 44a; Gen Book p.11 (flagged, the normal ceiling)
  acrossDps: 3, // how fast his place moves across the tail (the entry): 3°/s, 30° in about 10 s (estimate)
  openDeg: 25, // tight with Lead straight his place opens across toward the edge of the fluid cone, 30° off the tail (SMM 16.17 para 42) less the shared 5° margin, so he is judged in position all the way; measured on V2.380 from 500 ft at 55° off the tail: opening to 45° (the middle of the fighting wing cone) keeps him 485 ft at the closest but parks him at 32°, out of the fluid cone; 25° goes through 429 ft (flagged TIGHT) and settles 519 ft at 24°, in position, with the fewest bank reversals (estimate) ...
  topSwapUpZ: 0.7, // the inverted top of a roll: Lead's canopy more than about 135° from upright (estimate) ...
  topSwapRollDps: 20, // ... and still rolling through it, faster than 20°/s (estimate), so a held inverted pass is not a roll ...
  topSwapTurn: 0.5, // ... with Lead pulling at least half the severity, about 1 G of turn (estimate)
  openUpFt: 100, // ... and up to about 100 ft above Lead (estimate: "use the cone as required", the owner's ruling), a longer path with power at MAX
  slotSideDeg: 2, // near Lead's tail Terminate takes the side he is heading for once more than 2° past it (estimate) ...
  slotAcrossDps: 1.5, // in Terminate his place flows across to the fighting wing slot at 1.5°/s (estimate), a gentle slide out while Lead flies straight
  rangeFtps: 60, // how fast his place moves in or out (a new distance, the entry, Terminate): estimate
  altFtps: 20, // how fast his place moves up or down (Terminate's slot height): estimate
  placeKtPerFt: WING_LIVE.placeKtPerFt, // with Lead holding a speed, power flies his place: 1 kt faster per 12.5 ft behind it (WING_LIVE) ...
  closeKtPerKt: WING_LIVE.closeKtPerKt, // ... less 0.6 kt per knot he is already closing on it (WING_LIVE) ...
  overtakeKias: HOLD.overtakeKias, // ... within 15 KIAS of Lead (EFIG p.374's 10-20 KIAS)
  wordShare: Object.freeze({ on: 0.35, off: 0.15 }), // LAG or LEAD shows past 35% of the cap and goes under 15%, so the word doesn't flicker (estimate)
  settleKt: 2, // Terminate ends with him in the fighting wing band and within 2 kt of Lead (spec section 9)
  fwAltFtps: 8, // ... and moved up or down at no more than 8 ft/s, so a change of height is a gentle climb or descent, not a bob (estimate)
  // In fighting wing his aim moves round Lead (in Lead's own frame) no faster than this and builds to it at fwAimAccel, so a
  // press of Lead's never asks him for a snap: from the 4-ship's place (543 ft, 45° off the tail) the aim swept about 400 ft
  // across in 3.6 s at a level turn's press and rolled him to 85° in 2 s (the owner's ruling; his card 10:08Z "Ease the aim"). Estimates.
  fwAimFtps: 100,
  fwAimAccelFtps2: 60,
  fwHeightFt: 100, // in fighting wing (TS-202) his spacing is flown with height first: up to the cone's 150 ft above or below Lead less the 50 ft margin (TS-96, FW_ENERGY; estimates)
});

// ---- the fluid exercise (from fluid.js) ------------------------------------------------------------------------------

/** The fluid manoeuvring numbers (the owner's picks of 19:20Z, fluid-conflicts.md, unless said). */
export const FLUID = Object.freeze({
  rangeFt: Object.freeze({ min: FW_BAND.rangeFt[0], max: FW_BAND.rangeFt[1], def: 600, goodMax: 750 }), // SMM 16.17 para 42; AFM7 p.17, AFM8 p.19; the owner row 3 (min and max: slots.js FW_BAND)
  coneHalfDeg: 30, // 60° in all, 30° either side of Lead's tail (the owner row 2)
  bubbleFt: FW_BAND.bubbleFt, // SMM 16.17 para 44c; Gen Book p.11 (slots.js FW_BAND)
  wingGLimit: 5, // SMM 16.17 para 44a; Gen Book p.11 (flagged, never a wall)
  leadGLimit: 4, // 2 CFFTS Orders B2 ch 8 para 1a; Gen Book p.11 (flagged)
  hardDeckMslFt: 6000, // 3,000 ft AGL, about 6,000 ft MSL in the Moose Jaw areas (SMM 14.6 para 16); FM minimum (Orders B2 ch 8 para 1f; Gen Book p.11)
  aspectHcaFlagDeg: 90, // SMM 16.17 para 44b
  lowLosDps: 5, // "low line of sight": an estimate (design 5.5)
});

// ---- the close formation turns: held poses (from formation-turns.js) --------------------------------------------------

/**
 * The numbers of the close formation turns. Lead's bank: the 2-ship and the 4-ship's finger, box, route and line astern turn
 * at 45° (1.4 G), an estimate inside the close formation limit of 3 G (2 CFFTS Orders B2 ch 8 p.97, para 1a and 1b); the
 * check turn at 30° (gentle, as in fighting wing). The 4-ship's echelon turns at 30°: the Orders normally restrict it to
 * stepped turns away at 30° of bank (para 1b(2)); SMM 16.36 para 101 also has echelon turns normally away from the formation.
 * A turn into a 4-ship echelon is flown and flagged, never refused (the rule book: references, not walls).
 */
export const CLOSE_TURN = Object.freeze({
  bankDeg: 45,
  /** The 2-ship echelon turn: 60° of bank, 2 G (the owner's ruling; TS-78). */
  echelonBankDeg: 60,
  gentleBankDeg: 30,
  fourEchelonBankDeg: 30,
  fourRouteBankDeg: 30, // the 4-ship's route on the live wingman: #4 is about 280 ft from Lead, and at 60° or 45° the speed he needs on the outside of the turn is more than he has (53 and 31 ft off his place in simulation, 8 ft at 30°; estimate)
  /**
   * Lead's roll in a close formation turn: up to 30°/s, building at 20°/s², so 45° of bank takes about 3 s (estimates; no
   * manual gives a roll rate). At the 180°/s every other move may use (the owner's ruling) his wing plane would swing a
   * wingman's place 30 ft (echelon) to 120 ft (route) up or down in half a second, which no wingman can follow.
   */
  leadRoll: RATE_SETS.close.leadRoll,
  /**
   * The 2-ship echelon turn's roll: "very slow and smooth, about 4-5 seconds to get to 60/2 ... Echelon is smooth to allow 2
   * to stay in position in tight formation" (the owner's ruling): up to 30°/s, building at 12°/s², about 4.5 s to 60° (the
   * Formation thread's dry runs, 5 Oct: past about 15°/s² Lead's roll pushes #2 along his lift line faster than #2 can
   * follow at 0.3 G or more). Every other formation and move keeps the aircraft's own roll (tuning.js ROLL).
   */
  echelonRoll: RATE_SETS.close.echelonRoll,
  /**
   * How a close wingman holds his place in Lead's real wing plane through the roll-in, the turn and the roll-out (SMM 12.19
   * paras 41-43, Fig 12.11; 
   * the owner's ruling; holdInPlane below). He rolls with Lead, and:
   *  - pulls or unloads up to followG more or less than Lead's G along Lead's lift line (pitch), so on the outside of a
   *    roll-in he climbs into the plane and on the inside he descends;
   *  - banks off Lead's bank to slide in or out along Lead's wing line, as far as it takes (no limit but physics: the owner's
   *    "no bank limit in formation"), settling across at sidePerSec so a small gap takes a degree or two;
   *  - changes speed up to powerG along Lead's heading (about 2 kt/s);
   *  - builds a change of G at no more than onsetGps, and settles back onto his place at about holdPerSec (critically damped).
   * All estimates. Where Lead's roll moves his place faster than that (route, the 4-ship's outer wingmen) he is briefly out
   * of place and back in a few seconds (para 41: a small climb or descent as the bank changes).
   */
  followG: 0.5,
  /**
   * How fast he settles across Lead's wing line, per second (critically damped; estimate). 
   * the owner's ruling. Until V2.229 his bank was held within 2.5° of
   * Lead's (10° wings level), too little to follow Lead's roll: in finger #4 slid 170 ft wide in a 90° turn. At 1/s a 1 ft
   * gap takes about 1° of bank, so in a steady turn he sits within a degree or two of Lead's bank.
   */
  sidePerSec: 1,
  /** How long after Lead's turn he may take to settle back on his place (estimate; it was 30 s, too short after a 60° roll-out). */
  settleSec: 60,
  powerG: 0.1,
  onsetGps: 4,
  holdPerSec: 2.5,
  /**
   * His roll, rate and onset, is Lead's close-turn roll (closeTurnRoll) times this (estimate; the review's V2.234 flight report,
   * 
   * the owner's ruling). Until V2.245 only the 4 G/s onset limited his path, a lift-vector swing of about
   * 230°/s, so his roll snapped 13 to 31 to 13°/s each time Lead's roll started or stopped.
   */
  rollMargin: 1.5,
  /** The most bank off Lead's he uses to slide across Lead's wing line (estimate), the slide in proportion to the gap below it. */
  sideBankDeg: 15,
  /** The turn ends with every wingman's bank within this of Lead's (estimate; the review's V2.331 flight). */
  endBankDeg: 0.2,
  /** Handed over from the tracker, how long he takes to ease into the hold's G onset and power (estimate). */
  handOverEaseSec: 0.5,
});

/**
 * A close wingman's catch-up roll (estimates): his roll limit (rate and onset) grows smoothly with how far he is behind Lead's
 * bank, to mult times the smooth roll at fullDeg behind (rollFrom).
 */
export const CATCH_UP = Object.freeze({ fullDeg: 15, mult: 3 });

/** How far behind the path's bank his wings may be and still count as having caught it up (degrees; an estimate). */
export const ROLLED_CAUGHT_DEG = 0.1;
/**
 * The longest roll-in that is re-flown at his rolled bank (an estimate). A rejoin's hand-over lags for well under a second
 * (about 0.7 s, probes 12 Oct 2026); a close turn's roll-in can lag for 5 s or more (#4 in a 4-ship echelon hook), and
 * re-flying that drew him out of position, so a longer lag flies the planned path as before.
 */
export const ROLLED_MAX_SEC = 1;
/**
 * How long the path flown at his rolled bank takes to blend back onto the planned path (an estimate). Long enough that the
 * blend adds no more than about a degree of bank past the planned path's: at 2 s it added up to 4° (probes, 12 Oct 2026).
 */
export const ROLLED_BLEND_SEC = 6;

/** How far a wingman may be from his slot at the press and still hold the slot (the classifier's close tolerance, judge.js). */
export const SLOT_TOL_FT = 15;

/** The bank off Lead's that Lead's roll rate leaves his farthest wingman needing to hold his place across Lead's wing line (estimate). */
export const ROLL_WITH_DEG = 5;

// ---- the close-formation wingman (B1, TS-226; spec 7b) ----------------------------------------------------------------

/**
 * What the close-formation wingman sees and how (live/wingman/perception.js; spec 7b.3, 7b.6b, 7b.6d). Estimates unless a
 * source is given.
 */
export const CLOSE_SEE = Object.freeze({
  delaySec: 0.3, // everything he sees reaches his hands about 0.3 s late (TS-211, estimate; Tohidi and Yildiz (2020) measured 0.3 s as a pilot's total delay, decision plus neuromuscular)
  filterSec: 0.1, // the rates he reads (the picture moving, Lead's roll and its build-up, Lead's G) are smoothed over about 0.1 s, as an eye judges motion over a moment: at most 0.1 s, the plane axis has little phase to spare (spec 7b.6d item 7, the review audit)
  aheadSec: 0.3, // he dead-reckons Lead's bank across his own delay: seen bank + rate x 0.3 + half the build-up x 0.3² (spec 7b.6d item 5)
});

/**
 * How the close-formation wingman holds his place (live/wingman/close-formation.js, supervisor.js, shaper.js; spec 7b.4,
 * 7b.6, 7b.6c, 7b.6d). Three loops, one per control, each P and D on what he sees and a weak trim (core pilotAxis): pitch
 * (G) on up and down, roll (bank off Lead's) on in and out, power (torque) on forward and back. Estimates unless a source
 * is given; to be tuned by eye on the plot page and then flown by the owner (spec 7b.6c).
 */
export const CLOSE_WING = Object.freeze({
  // Pitch, on the plane axis: G per foot and per ft/s (spec 7b.6c's starting gains; with the 0.3 s reaction about 2 rad/s
  // and 37° of phase margin, the review audit; fallback 0.03 and 0.06). The trim starts at zero (spec 7b.6c, "added only if
  // an offset remains"): the T2 probe showed a trim of 0.004 G per ft·s overshooting by 1 ft.
  plane: Object.freeze({ kp: 0.04, kd: 0.06, ki: 0, iMax: 0 }),
  // In Lead's wing plane both loops are a cascade (spec 7b.6c "Power is a cascade"): the distance to his place picks one pace
  // straight at it, and roll and power each close the pace he wants on the closure he sees, so on a move along the line bank
  // and power go together and he stays on it ("power and bank together", 7b.3). Near the spot the pace is 0.4 ft/s per foot
  // to go (estimate, for spec 7b.6b's settle of about 4 s: at 0.26-0.3, the audit's gains, a 3 ft correction took 6 s to come
  // within 1 ft with P reading 0.5 ft less, T4 probe).
  kPosPerSec: 0.4,
  // Roll, in and out: degrees of bank off Lead's per ft/s of pace error (spec 7b.6d item 7: 1.7 to 2.1° per ft/s, crossover
  // 1.0 to 1.2 rad/s; estimate), so 0.76° per foot near the spot (the audit's "about 0.5°/ft"). Trim from zero as above.
  side: Object.freeze({ kdDegPerFtps: 1.9, ki: 0, iMax: 0 }),
  // Power, forward and back: about 12% torque per ft/s of pace error (spec 7b.6d item 7: 10 to 13%, estimate), so 4.8% per
  // foot near the spot. Trim from zero as above.
  fore: Object.freeze({ kdPctPerFtps: 12, ki: 0, iMax: 0 }),
  // No threshold (the owner's ruling). Replaces the audit's soft threshold (spec 7b.6d item 11: P less 0.5 ft, D ignoring drift
  // under 0.5 ft/s), which left him coasting 0.85 ft past his place. T4 probe, 3 ft off: within 0.5 ft in 1.55 s (plane)
  // and 3.65-3.95 s (in the plane), overshoot 0.05 and 0.26-0.33 ft. Kept as numbers so a threshold can come back.
  deadFt: 0,
  deadFtps: 0,
  // The pace: at most jogging, 8 ft/s, in B1 (the owner's ruling), tapering as sqrt(2 x braking x distance) so he can always stop on the spot,
  // the braking what the power floor gives (spec 7b.6d item 13: at 20% torque about 1.3 kt/s at 200 KIAS and 8,000 ft), for
  // the part of the move the power must stop (the rest the bank stops), after his reaction and the torque's walk down to
  // the floor at the job's rate (all from the numbers here: standard kinematics, d = v t + v² / 2b).
  paceFtps: 8,
  brakeTorquePct: 20,
  // Below 10% torque he would use the boards before idle (the owner's ruling; TS-61's order).
  // The live step has no boards' drag, so B1 flags it and holds 10%: never needed in a straight-and-level hold.
  boardsBelowPct: 10,
  rollCatchUp: 0.6, // while his bank is behind the bank his lift asks for he rolls this share of the gap past it, so he rolls faster than Lead until caught up (the owner's ruling; estimate, tuned on the probe)
  telegraphTorquePctps: 20, // while he sees Lead rolling his hand moves the throttle at up to 20%/s (spec 7b.6d item 6: about 10%/s on station, 15-20%/s in a telegraph; estimate)
  // The hand-over from a change into echelon (events.js liveHandOver; spec 7b.6d items 2 and 3): he is handed over only
  // closing slowly enough to stop on his place after his reaction, braking at the power floor's rate (spec 7b.6d item 13: at
  // 20% torque about 1.3 kt/s at 200 KIAS and 8,000 ft; the reaction TS-211's 0.3 s, as CLOSE_SEE.delaySec).
  handOverBrakeKtps: 1.3,
  handOverReactSec: 0.3,
  // The pilot's hand (spec 7b.4 and 7b.6d item 6; estimates), by job: the most G off what Lead's motion needs, the most bank
  // off Lead's, the most torque off the holding setting (100: the floor to MAX), and how fast his torque may move (about
  // 10%/s on station; a move's set and catch quicker, 20%/s, the top of 7b.6d's 15-20%/s). On station and small moves the
  // pressures of 7b.4 (about 0.3 G, 5°, 5-10% torque); large moves and out-before-up the old hold's sizes (wing-moves.js
  // CLOSE_TURN followG 0.5 G and sideBankDeg 15°). His bank is never smoothed (the owner's ruling: a wingman's bank may be
  // "very un-smooth ... very quick/small as required"): it moves as fast as the aircraft rolls.
  jobs: Object.freeze({
    onStation: Object.freeze({ gCap: 0.3, bankCapDeg: 5, torqueCapPct: 10, torquePctps: 10 }),
    smallMove: Object.freeze({ gCap: 0.3, bankCapDeg: 5, torqueCapPct: 10, torquePctps: 10 }),
    largeMove: Object.freeze({ gCap: 0.5, bankCapDeg: 15, torqueCapPct: 100, torquePctps: 20 }),
    outBeforeUp: Object.freeze({ gCap: 0.5, bankCapDeg: 15, torqueCapPct: 100, torquePctps: 20 }),
    offStation: Object.freeze({ gCap: 0.5, bankCapDeg: 15, torqueCapPct: 100, torquePctps: 20 }), // B3: a change between close places, a large move's sizes (estimate)
    rejoinIn: Object.freeze({ gCap: 0.4, bankCapDeg: 15, torqueCapPct: 100, torquePctps: 20 }), // B4: close capture from the ~242 ft decision gate (TS-247; estimate)
  }),
  // B3 (spec 7c.3-7c.5, TS-231): a change between the close formations, flown by him as a short list of places in Lead's
  // frame (supervisor.js stationChange), straight at each in turn at a pace, tapering to stop on the last.
  offStation: Object.freeze({
    paceFtps: 8, // at most jogging, 8 ft/s, on every close move for now (the owner's ruling; spec 7c.4)
    intoEchelonFtps: 5, // from the corner forward and up into echelon at about 5 ft/s (spec 7c.3, approved 14 Oct 2026; an estimate beside SMM 12.20 paras 45, 47)
    flowFt: 5, // a place on the way is passed once within 5 ft of it ... (TS-117: corners passed within 5 ft, an estimate)
    flowKt: 5, // ... and no faster against it than 5 kt (TS-117, the owner's ruling)
    doneFt: 1.5, // on the last place the change's own list ends within the small move's 1.5 ft (smallFromFt) ...
    doneFtps: 1.5, // ... moving under a gentle drift (driftBackFtps); he holds it from there as always
  }),
  // B4 (spec 7d, TS-182, TS-234, TS-239, TS-247, TS-249): walking-pace momentum from the decision gate through Route onto
  // the spinner-to-wingtip line (or under Lead's tail on a cross-side TRJ, TS-185), with Hermite wing-plane ease and lift cross-fade.
  rejoin: Object.freeze({
    paceFtps: 24, // entry pace from the ~242 ft gate into Route so 210 KIAS (~17 ft/s) carries in without braking early (TS-182, TS-239; estimate)
    intoEchelonFtps: 9, // walking-pace slide up the spinner-to-wingtip line from Route into Echelon so power and bank stay together on the line (TS-182, TS-239, TS-249; estimate)
    intoCornerFtps: 16, // pace into Corner or cross-side under-tail waypoints from the gate (TS-185, TS-247; estimate)
    routeFlowFt: 10, // along-line flow-through radius at Route once on the spinner-to-wingtip line without stopping (SMM Fig 12.17 pt 3-4, TS-182, TS-249; estimate)
    routeLineFlowFt: 3.5, // cross-line tolerance on the prop-spinner-to-wingtip line before advancing from Route toward Lead (SMM 12.24 para 58, Fig 12.17 pt 3, TS-249; estimate)
    routeFlowKt: 14, // flow-through speed cap at Route onto the spinner-to-wingtip line (TS-182, TS-249; estimate)
    legPaceUpFtps2: 1.5, // on a later leg (Route into Echelon) he keeps the pace he has and builds up to the leg's at 1.5 ft/s², so he flows on instead of stopping and surging (the owner's ruling to flow through Route; estimate)
    legFadeSec: 2.5, // the hand pressures he holds at a new leg fade into the new leg's over 2.5 s, so the change of place is never a step in bank, G or power (estimate)
    powerShare: 0.5, // rejoin capture plans each stop on half his power rollback (and half the push), so the power changes are smaller and come earlier and the walk back to the holding setting is short (the owner's ruling; estimate)
    lineStiffness: 3, // cross-line priority gain in rejoinIn so #2 captures and rides dev.line = 0 up the spinner-to-wingtip line without cutting inward (TS-249; estimate)
    cornerFlowFt: 10, // flow-through radius at astern/corner on cross-side under-tail transition (TS-185; estimate)
    cornerFlowKt: 10, // flow-through speed cap at astern/corner on cross-side under-tail transition (TS-185; estimate)
    planeEaseSec: 4.5, // minimum Hermite wing-plane ease duration on banked TRJ capture (TS-126, TS-182; estimate)
    planeEaseG: 0.22, // peak vertical G cap for Hermite wing-plane ease onto Lead's banked plane (TS-126, TS-182; estimate)
    liftBlendSec: 1.2, // bumpless 3D lift cross-fade time from B06/B13 to close liftFor at capture without carrying steep Phase 1 bank inward (TS-234, TS-249, TS-254; estimate)
    throttleBlendSec: 1.2, // bumpless throttle cross-fade time at Phase 1 -> Phase 2 handover so torque never steps (TS-254; estimate)
  }),
  // B3 deconfliction (spec 7c.3: "never within a wingspan of Lead, never ahead of Lead's 3/9 line, no wings overlapping, under
  // Lead out before up"), each a guard on the place he aims at, with a dead band so it never flickers (estimates):
  deconflict: Object.freeze({
    // no wings overlapping (SMM 12.20 para 44 CAUTION: "never overlap the wing of another aircraft"; para 45: nose at least
    // 10 ft behind Lead's tail, below the prop wash): while his wings overlap Lead's sideways (centres closer than a span, or
    // will be within lookAheadSec at the rate he is moving across), he goes no further in and goes back to line astern's fore
    // and aft once more than noseTailDeadFt ahead of it, until back within half that
    noseTailDeadFt: 2,
    lookAheadSec: 1, // about what stopping from 8 ft/s across takes with 15° of bank and his 0.3 s reaction (standard kinematics)
    spanDeadFt: 2, // never within a wingspan (centre to centre): inside span + 2 ft he aims straight away from Lead to span + 4 ft
    aheadDeadFt: 5, // never ahead of Lead's 3/9 line: further forward than 5 ft behind it he aims 10 ft behind it
  }),
  capsPerSec: Object.freeze({ g: 0.5, bankDeg: 10, torquePct: 30 }), // a new job's pressure sizes are eased in, never stepped (bumpless; estimates)
  // The supervisor's jobs, each with a dead band so it never flickers (spec 7b.6d item 12; estimates): a small move from
  // 1.5 ft off (the 0.5 ft he can see and a margin) back to on station under 1 ft; a large move past 10 ft (the owner's small
  // move is "up to about 10 ft", spec 7b.6) back to small under 8 ft; under Lead (below his wing plane, inside his wingtip)
  // out before up, until 2 ft outside the wingtip or above the plane.
  smallFromFt: 1.5,
  stationFromFt: 1,
  largeFromFt: 10,
  smallBackFt: 8,
  // ... and a large move too while he is moving faster than a gentle drift (spec 7b.6: "a gentle drift for a few feet, up to
  // a jogging pace"), 2 ft/s, back under 1.5 ft/s (estimates): a hand-over still closing brakes with a large move's pressures.
  driftFtps: 2,
  driftBackFtps: 1.5,
  underClearFt: 2,
  // Plane, line, hinge (the owner's ruling): in a large move the line's error is shown to the loops once he is within 2 ft
  // of the plane, and the error along the line once also within 2 ft of the line, each eased in at half its share a second
  // (estimates), so the loops see one or two dimensions at a time and the target never jumps. On station all at once.
  plhBandFt: 2,
  plhPerSec: 0.5,
});

// ---- fighting wing on the live wingman (B5, TS-233; spec 7e) -----------------------------------------------------------

/**
 * What #2 sees in fighting wing (live/wingman/perception.js seeFw; spec 7e.7). Close formation's CLOSE_SEE is its own and
 * untouched (its 0.3 s, TS-211; the delay is per technique, F5). Estimates unless a source is given.
 */
export const FW_SEE = Object.freeze({
  delaySec: 0.4, // he acts 0.4 s after he sees Lead's bank and nose start (the owner's ruling; TS-211's 0.3-0.5 s)
  extraDelaySec: 0, // a further delay he does not know he has (his dead reckoning still carries Lead 0.4 s): the delay sweep's (the review's loop margins), 0 in flying
  losSec: 0.5, // the line of sight's rate, Lead's drift across the windscreen, smoothed over about 0.5 s (spec 7e.7)
  gSec: 0.15, // Lead's seen G (his lift, so his turn circle and G cap, S05b) smoothed over about 0.15 s (spec 7e.4, the review D22; estimate)
  rollSec: 0.2, // Lead's seen roll rate (S04) smoothed over about 0.2 s before carrying his bank across the 0.4 s delay (spec 7e.4, the review D3; estimate)
  bankCarryMaxDeg: 70, // plausible end-bank cap when extrapolating Lead's seen bank across the 0.4 s delay (S03, TS-233 "Lead's roll carried on", the review D3; estimate)
});

/**
 * How #2 flies fighting wing (live/wingman/fighting-wing.js, separation.js, supervisor.js fwJob; spec 7e.7's loop table),
 * grouped by the part that reads it: steering, Lead's turn as he sees it, the turn, swept, the vertical, power, and the
 * separation guard and filter. Estimates unless a source is given (every gain a guess to start from, spec 7e.8). The
 * round-by-round history of each number is in the design notes.
 */
/**
 * The close-formation wingman well out of position (wingman/catch-up.js, step 12.10). Every number is an estimate but the two
 * marked with the owner's rulings.
 */
export const REGAIN = Object.freeze({
  fromFt: 80, // from 80 ft off his place he starts catching up instead of making small corrections ...
  fullFt: 130, // ... and past 130 ft it is all catching up
  slowKtps: 0.75, // planned slow-down as he closes (the owner's ruling, "About half, 0.75 kt/s")
  maxCloseKt: 25, // most closure, from far back (the owner's ruling, the straight-ahead rejoin's 25 KIAS overtake, TS-239)
  turnSec: 2.5, // turns his path onto the one he wants over about 2.5 s
  speedSec: 3, // and his speed over about 3 s
  maxKtps: 3,
  maxG: 3, // most G while catching up, and never past stallShare of what the wing gives at his speed
  stallShare: 0.85,
  minUpG: 0.5, // lift always kept upward, as TS-250
  behindFt: 150, // where the straight way in would pass closer to Lead than his place, he first drops back and low
  belowFt: 20,
  torquePctps: 30, // how fast his hand moves the throttle
});

export const FW_WING = Object.freeze({
  // ---- steering & normal follower (B05, B09; spec 7e §7.6-7.8, TS-233, the review D2, D21) ----
  chiMaxOutDeg: 20, // max outward approach angle toward lag side of Lead's circle or swept line: 20° (the owner's ruling, TS-233 "steer-behind 20°")
  chiMaxInDeg: 12, // max inward approach angle toward lead side of Lead's circle or swept line: 12° (the owner's ruling, TS-233 "steer-ahead 12°")
  keDegPerFt: 0.026, // cross-track approach slope Ke: 0.026°/ft (k ≈ 1/420 ft out, 1/250 ft in; TS-233, the review D2; estimate)
  kChiPerSec: 0.5, // steering loop proportional course gain Kχ: 0.5 /s, crossover ~0.52 rad/s, 48-65° PM (TS-233, the review D2; estimate)
  lineBetaMaxDeg: 10, // most angle off Lead's heading toward the swept line while Lead flies straight: 10° (F6, F9; estimate)
  levelTurnG: 0.2, // normal follower's turn cap while Lead flies straight: 0.20 G of turn (about 12° of bank), so he drifts within the cone without steep banking (F9; estimate)
  lineTechTurnG: 0.58, // turn cap while a technique flies a straight-line path (S-turns, exit-vertical, moving-out): 0.58 G of turn (about 30° of bank) (F7; estimate, for the owner at Checkpoint G)
  maxCircleRadiusFt: 20000, // Lead's seen turn radius clipped near 20,000 ft so the circle becomes the swept line smoothly as ω -> 0 (spec 7e §7.6, the review D21; estimate)
  overLeadG: 1.5, // his G no more than Lead's + 1.5 (spec 7e.7, estimate); the guard may open the cap smoothly inside 550 ft, flagged (the owner's ruling)
  capKneeG: 0.2, // soft knee below the G cap where positive climb demand begins to give way smoothly before level hold and turn (spec 7e.8, the review D20; estimate)
  minG: 0.5, // never under 0.5 G in aircraft seat (bodyUp), so his lift always has a direction and he rolls and pulls positive G instead of pushing negative G (the owner, TS-233, TS-250; estimate)
  tacticalMaxG: 6, // tight turn-in pull-behind and early reversal ceiling: min(6 G, stallLimitG(kias)) (the owner, TS-250)
  onsetMinGps: 1, // ordinary G onset at urgency 0: 1 G/s (the owner's ruling, TS-233 "G onset by urgency")
  onsetMaxGps: T6A_G_ONSET_CEILING_GPS, // urgent G onset at urgency 1: 6 G/s, the T-6A's rapid ceiling (ALL-40, TS-250)
  rollDps: 60, // calm station-keeping roll up to 60°/s (spec 7e.7, estimate); blends up to T6A_ROLL (~131°/s at 200 KIAS) under urgency / large bank reversals (TS-250)
  rollMaxDps: 180, // urgent / reversal roll request ceiling passed to rollLimitAt (capped by T6A_ROLL aerodynamically, ~131°/s at 200 KIAS; TS-250)
  pullWithinDeg: 20, // unload, roll, pull: inside 20° of the wanted lift plane he pulls 100% of his shaped G (estimate)
  pullStartDeg: 62, // unload, roll, pull outer taper: outside 62° he holds minG (0.5 G) along bodyUp while rolling, ramping smoothly in across 62° -> 20° (TS-250; estimate)
  turnPlaneRadps: 0.0175, // steering in Lead's turn plane once Lead turns faster than about 1°/s, else the level plane (estimate)
  blendSec: 1.5, // phase weight blend time 1.5 s (spec 7e §7.5, R11; estimate)
  // Pursuit on Lead in a turn (fighting-wing.js pursuitAim; TS-238, the owner's ruling, replacing the circle follower):
  pursuitMaxSec: 1.5, // the aim spot up to 1.5 s of Lead's travel ahead of him (lead) or behind him (lag), about 500 ft (the owner's ruling; 500 ft an estimate)
  pursuitRangeScaleFt: 200, // lead, lag or pure by range against arcTargetFt (650 ft), blended as tanh(range error / 200 ft): about 1.1 s of lead at 850 ft (estimate)
  pursuitClosureSec: 4, // ... the range taken 4 s ahead at his closure, so he doesn't pull lead while already closing fast (estimate)
  pursuitLagShare: 0.5, // lag puts the spot at most half way back from Lead to his own place along Lead's path, never level with him or behind (estimate)
  pursuitTauRate: 1, // the spot slides along Lead's path at up to 1 s of Lead's travel per second, so the aim never steps (estimate)
  pursuitLookMaxSec: 2, // early capture: the turn feed-forward taken one roll-in time ahead (rollDps, onsetMaxGps), at most 2 s (estimate)
  pursuitComingDps: 3, // capture: he lets the aim line come to his nose only once it swings toward it at 3°/s or more ... (estimate)
  pursuitCaptureBlendSec: 1, // ... starts rolling onto it from 1 s before the capture time is down to his roll-in time ... (estimate)
  pursuitWaitOffDeg: 10, // ... and lets it come only while it is more than 10° off his nose, fully from 20° (nearer, the steering loop just follows it; estimate)
  pursuitMinLineFt: 300, // the aim line's turn rate divides by its length squared, never by less than 300 ft, so a near pass never asks a snap turn (estimate)
  pursuitWingLineFt: 100, // in a turn the range loop counts the slant negative once he is ahead of Lead's wing line, blended over about 100 ft each side (estimate)
  pursuitPureSec: 0.3, // the trace calls the aim pure within ±0.3 s of Lead (trace only; estimate)
  // The normal follower's entry energy intent (fighting-wing.js buildNormalReference; moved out of the code by the B5 review F9, values unchanged):
  stretchedEntryIntent: 0.5, // energy intent in a stretched entry, at the entry weight: +0.5 gain (spec 7e §7.6, §7.8; estimate)
  tightEntryIntent: -0.35, // energy intent in a tight away entry, at the entry weight: -0.35 bleed (spec 7e §7.6, §7.8; estimate)
  // The lift composer's 1 G hold floor (fighting-wing.js liftWithin, B13; B5 review F9):
  holdFloorShare: 0.8, // when the G cap binds, at least 80% of the 1 G hold is kept before the turn gives way ... (estimate; differs from D20 / spec 7e §7.8, which give the hold up before the turn with no floor, for the owner at Checkpoint G)
  holdFloorTopUp: 0.2, // ... rising to all of it (0.8 + 0.2) as he sinks below his height target (estimate; differs from D20, for the owner at Checkpoint G)
  holdFloorBelowFt: 50, // ... starting 50 ft below the target ... (estimate; differs from D20, for the owner at Checkpoint G)
  holdFloorSpanFt: 80, // ... and full 80 ft further down (estimate; differs from D20, for the owner at Checkpoint G)
  // ---- phase & case recognizer (B03; supervisor.js, spec 7e §7.5-7.6, the review D5, D17) ----
  turnStartDeg: 10, // Entry phase starts immediately once Lead's seen extrapolated bank passes 10° with no 1 s hold (spec 7e §7.5, R7; estimate)
  turnEndDeg: 5, // Exit phase starts once Lead's seen bank drops under 5° (spec 7e §7.5; estimate)
  phaseBlendSec: 1.5, // continuous phase weights (level, entry, turning, exit) blended over 1.5 s (spec 7e §7.5, the review D17; estimate)
  sideBlendSec: 6, // case/side choice blended over >= 6 s (3 / ω_c for steering crossover 0.52 rad/s; spec 7e §7.5, the review D5, D17; estimate)
  caseDeadBandFt: 50, // ±50 ft hysteresis dead band around case range boundaries so case label never flickers (the review D17; estimate)
  happyFt: Object.freeze([600, 650]), // the range he is happy at, slant (the owner's ruling)
  stretchedFt: 700, // stretched case past 700 ft (the owner's ruling)
  veryStretchedFt: 1000, // very-stretched case past 1,000 ft, outside the cone's far edge (the owner's ruling, TS-233)
  tightFt: 560, // tight case under 560 ft (spec 7e §7.5; estimate)
  entryCaptureFt: 100, // Entry phase transitions to Turning once within 100 ft of the 650 ft target slant range ... (TS-245, spec 7e §7.5; estimate)
  entryCaptureDeg: 5, // ... and within 5° of the target course ... (spec 7e §7.5; estimate)
  entryMaxSec: 8, // ... or after at most 8 s in Entry (spec 7e §7.5; estimate)
  exitSettleFtps: 10, // Exit phase transitions to Level once in the cone with closure under 10 ft/s ... (spec 7e §7.5; estimate)
  exitSettleSec: 5, // ... held for 5 s (spec 7e §7.5; estimate)
  // ---- range loop (B07; spec 7e §7.7, TS-233, TS-238, TS-245, the review D10, D21) ----
  turnFrameDeg: 5, // (s, d) telemetry in Lead's turn-centre frame; below 5° of his bank their straight-line limits (the review F10, estimate)
  arcTargetFt: 650, // target slant range behind Lead in a turn (the owner's happy 600-650 ft, TS-238, TS-245)
  aimSec: 10, // 10 s range time constant τ_r = 10 s for wings-level range hold and stretched turn overtake (the owner's ruling, TS-233, TS-245, the review D21)
  arcNearBandFt: Object.freeze([200, 400]), // wanted closure soft-limited from 25 ft/s inside 200 ft to 60 ft/s beyond 400 ft (spec 7e §7.7, the review D10; estimate)
  arcNearFtps: 25, // wanted closure cap near target range: 25 ft/s (the review F1, D10; estimate)
  arcFarFtps: 60, // wanted closure cap far from target range: 60 ft/s (the review F1, D10; estimate)
  turnPowerStretchStartFt: 750, // stretched turn-away overtake ramps in past 750 ft so #2 goes full power immediately when stretched (TS-245, TS-254; estimate)
  turnPowerStretchFullFt: 880, // ... ramping smoothly to full range overtake by 880 ft (TS-245, TS-254; estimate)
  // ---- swept line & live side swap (Lead wings level; the owner's ruling, TS-244, spec 7e §7.6) ----
  sweptFt: 625, // 625 ft at 45° (the owner's ruling)
  sweptDeg: 45, // 45° of sweep back from Lead's wing line (the owner's ruling)
  aimMaxFtps: 25, // level range closure cap ±25 ft/s (spec 7e §7.7)
  sTurnClosureFtps: 15, // tight-closing threshold in B03 range classification and turn exit (spec 7e §7.6; estimate)
  sideSwap: Object.freeze({
    minCrossBehindFt: 500, // minimum aft distance behind Lead while approaching 6 o'clock so 3D slant stays ~540+ ft (TS-244; estimate)
    tightStartBehindFt: 390, // aft threshold below which #2 drops back before angling across Lead's six (TS-244; estimate)
    rangeSec: 5.5, // fore-aft range time constant back to 625 ft swept station during side swap (TS-244; estimate)
    keDegPerFt: 0.036, // nearly critically damped lateral slope (against kChi = 0.5 /s) so #2 rolls out on y = +-442 ft without overshoot (TS-244; estimate)
    chiMaxDeg: 26, // maximum crossing course angle off Lead's nose across Lead's wake (TS-244; estimate)
    keepUpShare: 0.95, // cosine forward-speed keep-up share across Lead's wake (TS-244; estimate)
    maxTurnG: 1, // 1.0 G horizontal turn cap (~45° max bank, ~1.41 G load factor) for live side swap (TS-244; estimate)
    doneLatFt: 35, // lateral capture tolerance around y = +-442 ft before handing back to 0.20 G swept-line drift cap (TS-244; estimate)
    doneSlantFt: Object.freeze([515, 950]), // slant range band inside 500-1,000 ft cone to finish side swap (TS-244; estimate)
    doneSweepDeg: Object.freeze([31, 59]), // sweep band inside 30-60° cone to finish side swap (TS-244; estimate)
    doneChiDeg: 5, // course alignment tolerance to finish side swap (TS-244; estimate)
    doneBankDeg: 8, // bank alignment tolerance to finish side swap (TS-244; estimate)
  }),
  // ---- vertical loop (B10; spec 7e §7.8, the review D1, TS-250) ----
  four: Object.freeze({ maxG: 4.5, freeFromFt: 350, freeSpanFt: 100, upG: 0.25, upFromFt: 420 }), // the 4-ship's most G in fighting wing (the owner's 4.5 G target for the moves, TS-205), opening to his full pull from 350 down to 250 ft of the one ahead (estimates); and at least 0.25 G of his lift kept upward outside 520 ft, none needed inside 420 ft (estimates)
  stackFt: -50, // his stack: 50 ft below Lead (the owner's ruling, spec 7e.7 swept)
  heightBandFt: 200, // within 200 ft of Lead's height settle band (TS-80; a reference, not a wall)
  vertGPerFt: 0.005, // 0.005 G per foot of height error (spec 7e §7.8, crossover 0.68 rad/s; estimate)
  vertGPerFtps: 0.02, // 0.02 G per ft/s of (ḣ_T - ḣ) height-rate error including planned profile rate (spec 7e §7.8, the review D1; estimate)
  vertDownGPerFtps: 0.028, // downward rate authority when an active FW manoeuvre pulls nose below the horizon via overbank + positive seat G (TS-250; estimate)
  vertMaxG: 2, // upward vertical loop demand bounded at +2 G so steep overbank pull-through descents arrest promptly (TS-250; estimate)
  vertErrClampFt: 65, // calm station-keeping height error clamp (±65 ft) so small stack trims fly gently upright (F6, F9; estimate)
  vertTacticalErrClampFt: 300, // active FW vertical technique height error bound (±300 ft) so urgent descents drive overbank + positive G (TS-250; estimate)
  vertMinDownG: 0.45, // calm upright station-keeping / close-rejoin downward trim bound (-0.45 G -> +0.55 G upright unload; TS-250; estimate)
  vertMaxDownG: 1.95, // tactical downward acceleration ceiling (-1.95 G earth-vertical -> ~98-120° overbank slice with >88% horizontal pull, never wings-level inverted; the owner, TS-250; estimate)
  vertOverbankMaxRatio: 0.48, // max downward-to-horizontal lift ratio (-hold_up / |turn| <= 0.48, ~115.6° bank) during overbank pull-behind (TS-250; estimate)
  vertOverbankTurnMinG: 1.25, // minimum horizontal turn demand (G) before hold crosses 90° into overbank; below it #2 unloads upright (TS-250; estimate)
  vertDownFadeDepthFt: 220, // depth below Lead (-220 ft) past which tactical downward demand fades smoothly back to upright (TS-250; estimate)
  vertDownFadeSpanFt: 90, // height span (90 ft, -220 -> -310 ft) over which tactical downward demand fades out (TS-250; estimate)
  vertDownFadeRateFtps: 75, // descent rate (-75 ft/s) past which tactical downward demand fades smoothly out (TS-250; estimate)
  vertDownFadeRateSpanFt: 60, // descent-rate span (60 ft/s, -75 -> -135 ft/s) over which tactical downward demand fades out (TS-250; estimate)
  stackReturnSec: 15, // height blend time returning to stack: 15 s (spec 7e §7.8, the review D5; estimate)
  // Continuous drop low inside (D24, TS-233; spec 7e §7.8):
  lowFt: 300, // continuous drop-low-inside cap 300 ft below stack (the owner's ruling, TS-233, the review D24; estimate)
  lowStartKt: 5, // continuous drop-low-inside starts past 5 kt slow inside a turn (the owner's ruling, the review D24; estimate)
  lowFtPerKt: 20, // continuous drop-low-inside slope: 20 ft/kt past 5 kt slow (100 ft low at 10 kt slow, capped at -300 ft at 20 kt slow, blended over 4.3 s; the review D24; estimate)
  insideShareFt: 75, // the speed drop applies as he comes inside Lead's circle: from 75 ft outside it ... (estimate)
  insideShareSpanFt: 100, // ... to all of it 25 ft inside, over 100 ft (estimate)
  stretchDropStartFt: 750, // stretched in an away turn past 750 ft, #2 pitches nose-down Earth-vertical to trade height for speed and lead (TS-254; estimate)
  stretchDropSpanFt: 180, // ... ramped in over 180 ft (750 -> 930 ft; TS-254; estimate)
  stretchDropFt: 150, // ... up to 150 ft below the -50 ft stack (-200 ft Earth-vertical vs Lead; TS-254; estimate)
  lowCountedFt: 100, // the trace's "low": more than 100 ft below the 50 ft stack (TS-233, D24)
  profileDeadFt: 0, // C1 linear-to-sqrt height profile has zero deadband so height rate never steps near target (TS-254; estimate)
  // ---- T4: high yo-yo technique (B06; techniques/yo-yo.js, spec 7e §7.9.4, TS-233, the review D6, 3b §7) ----
  yoyo: Object.freeze({
    minFt: 100, // minimum yo-yo climb height: 100 ft (estimate)
    downEndFt: 50, // return-to-stack threshold: 50 ft (estimate)
    highFt: 100, // "already high": more than 100 ft above Lead, the guard, the miss and lag-abeam escape above instead of below (the owner's ruling, TS-233)
    cueClosureFtps: 15, // closure trigger threshold: 15 ft/s (the review D6; estimate)
    cueDwellSec: 2, // closure dwell time before firing: 2 s (the review D6; estimate)
    topClosureFtps: 5, // closure threshold to top out and descend: 5 ft/s (the review D6; estimate)
    topDwellSec: 5, // dwell time at top of climb: 5 s (the review D6; estimate)
    doneClosureFtps: 10, // closure threshold to complete: 10 ft/s (the review D6; estimate)
    ftPerFtps: 12, // vertical climb height per closing ft/s (physics; estimate)
    maxClimbFt: 450, // maximum planned climb height: 450 ft (estimate)
    maxSlantFt: 1000, // maximum slant range before capping climb: 1,000 ft (TS-233; estimate)
    maxRateFtps: 50, // maximum planned vertical profile rate: 50 ft/s (the review D1; estimate)
    urgency: 0.4, // technique urgency during climb: 0.4 (the review 3b §7; estimate)
    upIntent: -0.5, // bleed energy intent during climb: -0.5 (the review 3b §7; estimate)
    downIntent: 0, // energy intent during descent: 0 (estimate)
    maxRunSec: 20, // longest-run timeout for yo-yo technique: 20 s (estimate)
    cueSlantFt: 600, // cue in turning when tight inside 600 ft (arcTargetFt - 50) ... (TS-245; estimate)
    cuePassFt: 620, // ... and the predicted pass is under 620 ft or ... (estimate)
    cueSweepDeg: 38, // ... gaining ahead toward the 3/9 line with sweep under 38° (TS-245; estimate)
    cueSpanFtps: 15, // cue strength: 0.5 at the closure trigger, rising to 1 over 15 ft/s more (estimate)
    cueBase: 0.5, // ... from 0.5 (estimate)
    minClosureFtps: 10, // the climb is sized for at least 10 ft/s of closure (estimate)
    topSlantMarginFt: 40, // tops out 40 ft short of maxSlantFt ... (estimate)
    topMarginFt: 25, // ... or 25 ft short of the planned climb (estimate)
    profileG: 0.5, // the height profile's acceleration: half a G (fw-reference.js heightRateProfile; estimate)
    profileShare: 0.65, // ... flown at 0.65 of the stopping rate (estimate)
    bleedKt: -5, // while bleeding energy he asks 5 kt under Lead (estimate)
  }),
  // ---- speed & power loop (B11; spec 7e §7.8, TS-233, TS-250, the review D8, D21, D23, D25, R4, R10) ----
  powerBandKias: 15, // speed offset Δv_ref bounded within ±15 KIAS of Lead (the owner's ruling, the review D21)
  rejoinBandKias: Object.freeze([-20, 30]), // speed offset band during live SARJ/TRJ/overshoot: -20 to +30 KIAS (EFIG p. 371 20-30 kt overtake, TS-239, TS-247; -20 kt an estimate)
  speedKvPerSec: 0.3, // proportional speed loop gain Kv = 0.3 /s with no integrator, crossover 0.3 rad/s, PM 89°/82° (the owner's ruling, the review D21, D23; estimate)
  rollInLeadMinDps: 10, // Lead's seen roll rate threshold to ramp in roll-in power lead ahead of his expected end-bank G drag (spec 7e §7.8, the review 3b §1; estimate)
  rollInLeadFullDps: 30, // Lead's seen roll rate for full roll-in power lead (spec 7e §7.8; estimate)
  intentBiasKtps: 2, // full-authority speed-rate bias for energy intent (±1) or guard bleed request (spec 7e §7.8, the review 3b §4; estimate)
  climbFfOwnShare: 0.5, // the climb feed-forward: half his own climb rate ... (estimate)
  climbFfPlannedShare: 0.5, // ... and half the planned one, Lead's plus the profile's (estimate)
  idleBand: 0.05, // idle and max power each hold until the throttle is 5% back inside (C9 hysteresis; estimate)
  bleedMinTorquePct: 20, // minimum torque in fighting wing (~20% TQ, never idle < 5% TQ, so TS-218's 3.5 s prop-feather spool lag never arms; TS-250)
  steepG: 2.2, // steep turn threshold used by miss energy-bleed heuristic (estimate)
  steepBankDeg: 62, // steep bank threshold used by miss energy-bleed heuristic (estimate)
  // ---- shared energy model (Step 12.4; energy.js, the review §C, the owner's ruling Rulings 1-3) ----
  energy: Object.freeze({
    walkingPaceKt: 10, // walking pace: 10 kt true closure on Lead (16.878 ft/s), stop-buffer reference, not a DP wall (the owner's ruling Ruling 3)
    planShare: 0.5, // plan rejoin slow-down on half a smooth 20%-TQ power rollback (~0.76 KIAS/s at 210 KIAS / 8,000 ft / 1 G), keeping the rest in reserve (the owner's ruling Ruling 2)
    guardShare: 0.85, // fraction of 20%-TQ clean rollback up to which the close-pass guard stays quiet and the continuous torque floor holds 20% (~1.29 KIAS/s at 210 KIAS / 8,000 ft / 1 G; estimate, the review §C)
    floorMinTorquePct: 6, // lower end of the continuous rejoin torque floor (> 5% ENGINE.idleTorquePct so TS-218 3.5 s idle lag never arms; estimate, existing fighting-wing.js)
    overshootShare: 0.8, // derated share of real stepLead idle + speed-brake deceleration above which power + brake together cannot reach walking pace by the stop buffer (~3.18 KIAS/s at 210 KIAS / 8,000 ft / 1 G; estimate, the review §C)
    rollbackReactSec: 1.4, // sight delay (0.4 s) + smooth power-rollback ramp (~1.0 s) before full rollback deceleration builds (estimate, the review §C)
    brakeReactSec: 1.15, // sight delay (0.4 s) + engine quick spool (0.25 s) + brake deploy lag (~0.5 s) (estimate, the review §C)
    overshootDwellSec: 0.3, // sustain dwell on moderate energy-threshold overshoot cue (0 dwell on < 1 wingspan, lost canopy, or dAvail <= 0; estimate, the review §C)
    minPlanDecelFtps2: 0.5, // physical floor on planned deceleration at low circuit airspeeds (e.g. Traffic Sim ~150-160 KIAS; estimate)
  }),
  brakes: Object.freeze({
    slowKt: 5, // the speed brake only when he is no more than 5 kt slower than Lead (estimate; differs from D8, for the owner at Checkpoint G)
    boardsFtps: 60, // speed brake out threshold: slant closure > 60 ft/s (the owner's ruling, the review D8; estimate)
    boardsOffFtps: 10, // speed brake retract threshold: slant closure < 10 ft/s (lowered from 20 to 10 ft/s per the review D25 since S0 measured 21.66 ft/s > 20 ft/s p2p ripple; estimate)
    boardsOnSec: 1, // speed brake out dwell: closing > 60 ft/s must hold for 1 s under effective bleed intent <= -0.5 (the review D8; estimate)
    boardsHoldSec: 3, // speed brake minimum hold time once deployed: >= 3 s unless full overtake power is requested (the review D8, TS-250; estimate)
    bleedOnIntent: -0.5, // effective bleed intent threshold <= -0.5 required to deploy speed brake (the review D8, 3b §5; estimate)
    bleedOffIntent: -0.2, // effective bleed intent threshold > -0.2 that retracts speed brake after its hold (the review 3b §5; estimate)
    onNeed: 1, // unified brake arbiter deploy threshold on normalized brake need (estimate, the review §B/§C)
    offNeed: 0.6, // unified brake arbiter retract threshold on normalized brake need (estimate, the review §B/§C)
    arbiterOnSec: 0.3, // unified brake arbiter deploy sustain dwell once need >= onNeed (estimate, the review §B/§C)
    arbiterHoldSec: 2, // unified brake arbiter minimum time held deployed before retracting (estimate, the review §B/§C)
    arbiterOffSec: 2, // unified brake arbiter minimum time held retracted before re-deploying (estimate, the review §B/§C)
  }),
  // ---- separation guard barrier (B12; separation.js, spec 7e §7.8b, TS-233, TS-250, the review D3, D16, R8, R9) ----
  guard: Object.freeze({
    hardFloorFt: 350, // emergency separation floor where guard uses full available authority (spec 7e §7.8b; estimate)
    minFt: 500, // 500 ft bubble boundary where cubic barrier reaches full authority x = 1 (the owner, TS-208, TS-233)
    taperStartFt: 600, // guard is completely silent at >= 600 ft and tapers cubically x = ((600 - p)/100)^3 down to 500 ft (the owner's ruling, TS-233)
    capOpenStartFt: 550, // G cap opens smoothly from Lead G + 1.5 at 550 ft to min(6 G, stallLimitG) at 500 ft (spec 7e §7.8b, TS-250; estimate)
    closeRegime: Object.freeze({
      taperStartFt: 80, // close-pass guard tapers cubically from 80 ft down to 1 wingspan during intentional close transitions (TS-247; estimate)
      minFt: 33.4, // 1 T-6A wingspan emergency collision floor (SMM 12.27 para 65: "< 1 wingspan"; T6A_GEOM.wingspanFt 33.4 ft)
      capOpenStartFt: 55, // G cap opens inside 55 ft during close-pass emergency avoidance (TS-247; estimate)
      wingLineFt: 0, // Lead's 3/9 wing line during close-pass emergency avoidance (SMM 12.27 para 65; TS-247)
      activeClosureKt: 10, // close-pass barrier stays silent at normal walking-pace capture <= 10 kt and arms above 10 kt closure (TS-247; estimate)
    }),
    lookSec: 10, // single forward predictor horizon up to 10 s over the closing part of the pass (spec 7e §7.8b, the review D4; estimate)
    lookStepSec: 0.25, // predictor integration step 0.25 s (search effort)
    tighter: 1.3, // also checks Lead tightening his turn by 1.3x when inside 550 ft (the review F1, F13; estimate)
    wingLineFt: 100, // minimum distance behind Lead's 3/9 line along Lead's path (TS-233, the review F6; estimate)
    filterSteps: 20, // candidate turn steps searched each way (search effort)
    filterRefine: 6, // binary refinements on the least-change clearing turn (search effort)
    urgencyDecaySec: 2, // guard urgency S36 rises at once and decays over ~2 s (spec 7e §7.8b; estimate)
    sideHoldSec: 3, // guard side choice S41 held for at least 3 s so it never flickers left/right (spec 7e §7.8b, the review §2; estimate)
    // The predictor (separation.js leastPass, B5 review F9: moved from the code, values unchanged):
    passArmSec: 1.5, // the closest pass is taken as passed only after 1.5 s of look-ahead ... (estimate)
    passOpenFt: 0.5, // ... once the range opens by more than 0.5 ft in a step (estimate)
    stackSnapFt: 5, // #2's predicted height levels at his height target once he would cross it, unless already within 5 ft (estimate)
    captureAfterSec: 2.5, // in the prediction #2 holds his turn 2.5 s, then flies Lead's turn (SMM 12.29 Fig 12.20; 2.5 s an estimate)
    // When he looks less far ahead:
    levelSweepDeg: 15, // wings level in the cone (swept past 15°, outside 500 ft and staying so for levelHorizonSec at his closure) ... (TS-250; estimate)
    levelHorizonSec: 2.5, // ... he looks 2.5 s ahead, not lookSec (estimate; differs from spec 7e §7.8b / D4's single 10 s predictor, for the owner at Checkpoint G)
    stretchedAwayFt: 680, // stretched past 680 ft in an away turn ... (estimate)
    stretchedHorizonSec: 3.5, // ... he looks 3.5 s ahead (estimate; differs from spec 7e §7.8b / D4's single 10 s predictor, for the owner at Checkpoint G)
    // #2's own vertical demand counted in the predicted slant:
    vertAwayG: 0.05, // only a demand of more than 0.05 G away from Lead (the escape's way) counts ... (estimate)
    vertReachG: 0.12, // ... and past 0.12 G (or once the guard has changed it) it is counted out to vertReachFt (estimate)
    vertReachFt: 220, // ... 220 ft, or his height error if more (estimate)
    // The limits-only barrier's bounds (Step 12.7, the review §D, TS-261):
    collisionBarrierDecelFtps2: 10, // one-wingspan collision barrier allowed-closure deceleration: v_max = sqrt(2 * 10 * max(0, d - 33.4)) (the review §D; estimate)
    powerCapClosureSpanFtps: 20, // excess closure span over which the guard's throttle ceiling tapers from 1.0 down to the torque floor (TS-261; estimate)
    vertBoundFadeFt: 220, // height above/below Lead past which the one-sided pitch-toward-Lead bound releases smoothly (D16, TS-261; estimate)
    vertBoundFadeSpanFt: 70, // smooth vertical bound release span (D16, TS-261; estimate)
    turnBoundFt: 660, // the turn bound acts only inside 660 ft ... (estimate)
    turnBoundPassSec: 2.5, // ... or with the pass under 2.5 s away ... (estimate)
    turnBoundClosureFtps: 15, // ... closing more than 15 ft/s (estimate)
    turnBlendGain: 2, // outside the bubble the turn bound blends in at 2 x the barrier's x^3 (estimate)
    sidePenalty: 1.5, // turning the other way from the held side costs 1.5 x the most turn rate ... (search effort; estimate)
    lagPenalty: 2, // ... and turning inside Lead's turn costs 2 x (prefers the lag side; estimate)
    slewOnRadps2: 0.35, // the guard's turn change slews at 0.35 rad/s each second while it acts ... (estimate)
    slewOffRadps2: 0.25, // ... and goes back at 0.25 rad/s each second (estimate)
    filterFullRadps: 0.08, // a turn change of 0.08 rad/s opens the G cap fully (estimate)
  }),
  // ---- technique picker (B04; supervisor.js, spec 7e §7.10, the review D5, D6) ----
  picker: Object.freeze({
    noRestartSec: 3, // 3 s cooldown after a technique finishes before the same technique can re-fire (spec 7e §7.10, the review D6; estimate)
    entryPathSec: 1.5, // scalar path blend time on calm technique entry (matching phaseBlendSec 1.5 s; estimate)
    urgentEntryPathSec: 0.4, // brisk path blend time on urgent turn-in pull-behind (pass-clear, lag-abeam, behind-39; TS-250; estimate)
    pathBlendSec: 6, // scalar path blend time >= 6 s on hand-back to normal follower (3 / ω_c for steering crossover 0.52 rad/s; the review D5; estimate)
    heightBlendSec: 4.3, // scalar height blend time >= 4.3 s on entry (3 / ω_c for vertical crossover 0.68 rad/s; the review D5; estimate)
    abortPathSec: 0.35, // fast path hand-back when a technique aborts so stale headings never drag for 6 s (TS-250; estimate)
    rollOnsetSec: 0.12, // fighting-wing roll-acceleration build time eliminating 1-frame roll-rate steps while leaving close-wing rollCatchUp untouched (TS-254; estimate)
  }),
  // ---- T1: the miss / pass-clear technique (B06; techniques/miss.js, spec 7e §7.9.1, TS-233, TS-250, TS-254, the review D1, D4, D6, 3b §7) ----
  miss: Object.freeze({
    clearSlantFt: 625, // target 3D pass clearance D = 625 ft so horizontal + vertical clears the 500 ft bubble with margin (spec 7e §7.9.1; estimate)
    cuePassFt: 600, // cue triggers when predicted pass p < 600 ft closing (the owner's ruling, TS-233; estimate)
    cueClosureFtps: 5, // minimum closing rate to trigger the miss cue (the review D6; estimate)
    tPassMinSec: 3, // minimum time-to-pass for the planned vertical profile cue window (the review D4: 3 s <= t_pass <= 10 s; estimate)
    tPassMaxSec: 10, // maximum time-to-pass for the planned vertical profile cue window (the review D4; estimate)
    dwellSteps: 2, // cue must hold for 2 consecutive steps (0.1 s) before firing (the review D6; estimate)
    urgencyStartSec: 8, // urgency u = clip((8 - t_pass) / 5, 0, 1) starts rising below 8 s to pass (the review 3b §7; estimate)
    urgencySpanSec: 5, // urgency reaches 1.0 at t_pass <= 3 s (the review 3b §7; estimate)
    minDepthFt: 75, // least vertical miss depth below Lead (spec 7e §7.9.1; estimate)
    maxDepthFt: 280, // deepest planned vertical miss below Lead so overbank pull-behind stays near -150..-300 ft (spec 7e §7.9.1, TS-250; estimate)
    maxRateFtps: 60, // maximum planned upward vertical profile rate |ḣ_T| (the review D1; estimate)
    downRateFtps: 110, // maximum planned downward vertical rate via overbank + positive seat G on urgent miss (TS-250; estimate)
    downProfileG: 1.65, // downward profile acceleration (G) for urgent overbank pull-behind (TS-250; estimate)
    capBoostG: 2.5, // G cap boost (+2.5 G up to min(6 G, stallLimitG)) during tight turn-in pull-behind and early reversal (the owner, TS-250; estimate)
    pullBehindDeg: 115, // max geometric course angle off Lead's nose toward the point behind & outside Lead's tail on tight turn-in (the owner, TS-250; estimate)
    pullBehindAftFt: 380, // aft target distance behind Lead's tail in Lead's level frame for pull-behind steering (TS-250; estimate)
    pullBehindOutFt: 220, // lag-side lateral target distance outside Lead's tail in Lead's level frame for pull-behind steering (TS-250; estimate)
    reverseLeadSec: 0.9, // lead-pursuit look-ahead on Lead's turn circle during early reversal capture (TS-250; estimate)
    reverseUrgency: 0.92, // urgency held during early reversal and turn-circle capture so roll and G onset stay brisk (TS-250; estimate)
    reversePassFt: 300, // minimum 3D pass clearance (ft) required to trigger early MAX-power reversal behind Lead on steep 3-4 G turn-ins (TS-254; estimate)
    academicReversePassFt: 395, // minimum 3D pass clearance (ft) before reversing on academic 2 G tight turn-ins so #2 clears outside 500 ft cleanly without guard authorship (TS-261; estimate)
    hotBleedSlantFt: 550, // after-roll pass threshold (ft) inside which excess-speed turn-in may deploy speedbrake/bleed (TS-254; estimate)
    hotBleedOverKt: 8, // airspeed excess over Lead (KIAS) required before turn-in deploys speedbrake/bleed (TS-254; estimate)
    climbHorizThreshFt: 310, // max-G 3D behind-tail pass threshold below which tight co-alt turn-in pitches into a steep climbing miss (TS-254; estimate)
    climbHorizSpanFt: 75, // behind-tail pass span (310 -> 235 ft) ramping full oblique climbing escape (TS-254; estimate)
    climbTargetFt: 500, // peak upward height target (+500 ft above Lead) for steep 45-55° climbing turn-in miss (TS-254; estimate)
    climbMinKias: 135, // minimum top-of-climb airspeed floor (135 KIAS) tapering upward climb demand before stall margin (TS-254; estimate)
    climbProfileG: 2.2, // upward height-profile acceleration (G) for steep climbing turn-in miss (TS-254; estimate)
    climbMaxRateFtps: 175, // upward height-profile rate ceiling (ft/s) during steep climbing turn-in miss (TS-254; estimate)
    maxTurnMixRadps: 0.12, // cap on least horizontal turn mix Δω when vertical reach alone is short of 625 ft (the review D4; estimate)
    replanTighterFt: 50, // re-plans depth once if predicted pass tightens by more than 50 ft (spec 7e §7.9.1; estimate)
    donePassFt: 650, // miss hands back once predicted pass > 650 ft (or >= 600 ft past bottom) and opening ... (the review D6, TS-250; estimate)
    doneDwellSec: 0.5, // ... held for 0.5 s so pass-clear hands back promptly once clear (TS-250; estimate)
    maxRunSec: 15, // longest-run timeout for the miss technique (spec 7e §7.9.1; estimate)
    // The cue (B5 review F9: moved from miss.js, values unchanged):
    cueSlantFt: 680, // cue inside 680 ft slant (or tight turn-in inside 720 ft; TS-250; estimate)
    skipSweepDeg: 65, // ... and not when swept past 65° ... (estimate)
    skipSlantFt: 560, // ... outside 560 ft (estimate)
    cueTPassMaxSec: 4.5, // cue only with the pass 4.5 s away or less (estimate; differs from D4's 3-10 s window, which tPassMaxSec keeps for the plan, for the owner at Checkpoint G)
    intoTPassMinSec: 0, // in an into-turn the cue holds all the way to 0 s to pass so tight turn-ins fire immediately (TS-250; estimate)
    cueSpanFt: 100, // cue strength rises over 100 ft inside cuePassFt ... (estimate)
    cueBase: 0.25, // ... from 0.25 (estimate)
    // The plan:
    fallbackTPassSec: 5, // 5 s to the pass when the guard has none (estimate)
    overMarginFt: 50, // over the top: at least 50 ft above his height now (estimate)
    underMarginFt: 30, // under: at least 30 ft below his height now (estimate)
    unloadNp: 0.5, // the seat G he unloads to at no urgency, n_p = 0.5 (1 - u), so the vertical budget is (1 - n_p) G (the review 3b §7, D4; estimate)
    reactSec: 0.6, // the drop's time is the time to the pass less 0.6 s to get going (estimate)
    minTurnMixSec: 2, // the turn mix is sized for at least 2 s to the pass (estimate)
    bleedClosureFtps: 20, // the plan bleeds energy closing faster than 20 ft/s ... (the review 3b §7; estimate)
    bleedArcFt: 600, // ... or with the arc predicted under 600 ft ... (the review 3b §7; estimate)
    gainArcFt: 750, // ... and gains energy with it over 750 ft (the review 3b §7; estimate)
    arcLookSec: 4, // the arc predicted at most 4 s ahead (estimate)
    steepBleedClosureFtps: 50, // in a steep turn (steepG, steepBankDeg) it bleeds only closing faster than 50 ft/s (the review 3b §7; estimate)
    bleedIntent: -0.75, // tactical pre-miss bleed intent (with >= 20% torque floor + boards if closing; TS-250; estimate)
    gainIntent: 1, // post-miss energy gain intent (MAX power; TS-250; estimate)
    // The run:
    bottomFt: 35, // the bottom (or top) reached within 35 ft of the planned height (estimate)
    doneOpeningFtps: 5, // done at once past the bottom when opening faster than 5 ft/s ... (estimate)
    doneSlantFt: 560, // ... outside 560 ft (estimate)
    returnRateFtps: 45, // height rate returning to stack after clearing (estimate)
    profileShare: 0.75, // the height profile flown at 0.75 of the stopping rate (fw-reference.js heightRateProfile; estimate)
    fwdSweepDeg: 60, // the over-the-top lag bias and turn mix act forward of 60° sweep ... (estimate)
    fwdSpanDeg: 30, // ... in full by 30° (estimate)
    dqSpanFt: 120, // the lag bias builds to full with 120 ft of horizontal clearance short (estimate)
    rangeSpanFt: 150, // the bias and turn mix fade out over the last 150 ft before donePassFt (estimate)
    underFfShare: 0.5, // under Lead he takes out half of Lead's turn feed-forward (estimate)
    bleedKt: -8, // while bleeding energy before clearing he asks 8 kt under Lead (never idle; TS-250; estimate)
    afterSlantFt: 520, // once clear / reversing outside 520 ft he asks full overtake energy gain (TS-250; estimate)
    afterUrgency: 0.85, // urgency held after passing bottom during turn-circle capture (TS-250; estimate)
  }),
  // ---- T2: back behind 3/9 line technique (B06; techniques/behind-39.js, spec 7e §7.9.2, TS-233, TS-250, the review D6) ----
  behind39: Object.freeze({
    lookSec: 3, // forward prediction look-ahead horizon: 3 s (estimate)
    maxSlantFt: 1100, // maximum slant range so behind-39 never misfires when stretched far out on rollout (TS-250; estimate)
    sweepCueDeg: 0, // sweep angle threshold ahead of Lead 3/9 line: 0° (spec 7e §7.9.2; estimate)
    doneSweepDeg: 15, // sweep angle threshold behind 3/9 line: 15° (spec 7e §7.9.2; estimate)
    doneDwellSec: 0.6, // dwell time behind 3/9 line to complete: 0.6 s (TS-250; estimate)
    dwellSteps: 2, // cue dwell steps: 2 (the review D6; estimate)
    clearSlantFt: 625, // target 3D pass clearance: 625 ft (spec 7e §7.9.1; estimate)
    minDepthFt: 100, // minimum vertical pass depth below Lead: 100 ft (estimate)
    maxDepthFt: 280, // maximum vertical pass depth below Lead: 280 ft (TS-250; estimate)
    maxRateFtps: 60, // maximum planned upward vertical profile rate: 60 ft/s (the review D1; estimate)
    inCourseDeg: 85, // outward/aft lag course pull cap getting behind Lead's 3/9 line quickly (TS-233, TS-250; estimate)
    urgency: 0.9, // assertive urgency for roll and G onset getting behind 3/9 (TS-250; estimate)
    capBoostG: 2.5, // G cap boost up to min(6 G, stallLimitG) while pulling behind 3/9 (TS-250; estimate)
    energyIntent: -0.6, // energy intent bleed while ahead of 3/9 (never < 20% TQ; TS-250; estimate)
    maxRunSec: 15, // longest-run timeout: 15 s (estimate)
    belowRateFtps: 105, // going under via overbank + positive seat G, downward rate up to 105 ft/s (TS-250; estimate)
    profileG: 1.6, // downward height profile acceleration: 1.6 G (TS-250; estimate)
    profileShare: 0.7, // ... flown at 0.70 of the stopping rate (estimate)
  }),
  // ---- T3: lag pursuit from abeam technique (B06; techniques/lag-abeam.js, spec 7e §7.9.3, TS-233, TS-245, TS-250, the review D6, D18) ----
  lagAbeam: Object.freeze({
    minSweepDeg: 0, // abeam sweep band lower bound behind 3/9 line: 0° (TS-233, spec 7e §7.9.3; estimate)
    maxSweepDeg: 35, // abeam sweep band upper bound (spec 7e §7.9.3): 35° flies today; the T3 card said 20 (estimate, for the owner)
    minSlantFt: 450, // minimum slant range for abeam cue: 450 ft so 500-560 ft abeam has zero gap with pass-clear (spec 7e §7.9.3, TS-250; estimate)
    maxSlantFt: 1100, // maximum slant range for abeam cue: 1,100 ft (TS-250; estimate)
    rollCueDps: 8, // Lead seen roll rate toward #2 to cue lag pursuit early: 8°/s (spec 7e §7.9.3; estimate)
    dwellSteps: 2, // cue dwell steps: 2 (the review D6; estimate)
    tailAimFt: 650, // lag pursuit aim point distance behind Lead along his velocity: 650 ft (TS-245, spec 7e §7.9.3; estimate)
    clearSlantFt: 625, // target 3D pass clearance D = 625 ft (spec 7e §7.9.3; estimate)
    minDepthFt: 120, // minimum vertical pass depth below Lead: 120 ft (estimate)
    maxDepthFt: 265, // maximum vertical pass depth below Lead: 265 ft (TS-250; estimate)
    maxRateFtps: 105, // maximum planned downward vertical profile rate via overbank + positive G: 105 ft/s (TS-250; estimate)
    lagMaxDeg: 115, // maximum geometric lag course angle toward the point behind & outside Lead's tail (TS-250; estimate)
    lagTurnRadps: 0, // base turn-rate feed-forward during lag leg (pullBehindAim adds lag turn rate when close; TS-245, TS-250; estimate)
    crossOffsetFt: 180, // geometric track-crossing lateral threshold behind Lead: 180 ft (the review D18; estimate)
    insideCloseFt: 580, // stay in lag stage while inside 580 ft and still closing on Lead (TS-245; estimate)
    reversalSweepDeg: 25, // sweep angle threshold behind Lead for track-crossing reversal: 25° (the review D18; estimate)
    losRippleDps: 2.5, // steady-turn LOS rate ripple baseline (reversal backup cue >= 2x ripple = 5°/s, S15, the review D18; estimate)
    doneMaxSlantFt: 1050, // nominal cone upper slant reference: 1,050 ft (the owner, TS-233, TS-245)
    doneChiErrDeg: 14, // capture completion course error tolerance: 14° (TS-250; estimate)
    doneSweepDeg: 22, // capture completion minimum sweep behind 3/9 line: 22° (spec 7e §7.9.3, TS-250; estimate)
    doneDwellSec: 0.5, // completion dwell time once aligned on Lead's circle: 0.5 s (TS-250; estimate)
    urgency: 0.92, // assertive urgency for tactical roll and G onset during abeam pull-behind and reversal (TS-250; estimate)
    revUrgency: 0.9, // urgency during early reversal capture onto Lead's turn circle (TS-250; estimate)
    capBoostG: 2.5, // G cap boost (+2.5 G up to min(6 G, stallLimitG)) during abeam pull-behind and early reversal (TS-250; estimate)
    reverseLeadSec: 0.9, // lead-pursuit look-ahead on Lead's turn circle during reversal capture (TS-250; estimate)
    energyIntent: 0, // energy intent keep during lag (or MAX on reversal; TS-250; estimate)
    maxRunSec: 20, // longest-run timeout: 20 s (spec 7e §7.9.3; estimate)
    cueBase: 0.35, // cue strength: 0.35 at maxSweepDeg, rising as the sweep falls toward 0° (estimate)
    passSweepMinDeg: 5, // the horizontal pass is estimated from his sweep, taken as at least 5° (estimate)
    overMarginFt: 40, // over the top: at least 40 ft above his height now (estimate)
    underMarginFt: 30, // under: at least 30 ft below his height now (estimate)
    reverseArcFt: 160, // minimum aft clearance behind Lead's 3/9 line at closest approach on reversal (TS-250; estimate)
    losCueTimes: 2, // the line-of-sight backup cue: 2 x the steady-turn ripple (S15, the review D18; estimate)
    profileBaseG: 1.1, // the height profile's acceleration: 1.1 G ... (TS-250; estimate)
    profileUrgencyG: 0.6, // ... plus 0.6 G x urgency (TS-250; estimate)
    profileShare: 0.7, // ... flown at 0.70 of the stopping rate (estimate)
    upRateFtps: 45, // coming up toward stack after reversal, height rate at most 45 ft/s (estimate)
    aimMinFt: 250, // the lag aim point is never nearer than 250 ft behind Lead (estimate)
  }),
  // ---- T5: cut-across technique (B06; techniques/cut-across.js, spec 7e §7.9.5, TS-233, TS-245, the review D6) ----
  cutAcross: Object.freeze({
    cueSlantFt: 1000, // slant range cue threshold: 1,000 ft (TS-233; estimate)
    cueClosureFtps: 0, // closure cue threshold: not closing <= 0 ft/s (estimate)
    cueDwellSec: 3, // cue dwell time: 3 s (the review D6; estimate)
    doneSlantFt: 900, // completion slant range: <= 900 ft (estimate)
    doneClosureFtps: 30, // completion closure threshold: >= 30 ft/s inside 1,000 ft (estimate)
    chiMaxInDeg: 45, // maximum inward approach angle cap: 45° (spec 7e §7.9.5; estimate)
    targetArcFt: 800, // target range transition reference: 800 ft (estimate)
    inwardCutDeg: 18, // inward lead-pursuit cut bias across the chord beyond 1,000 ft (TS-245; estimate)
    diveFt: -150, // planned dive height below Lead: -150 ft (estimate)
    urgency: 0.2, // technique urgency: 0.2 (estimate)
    energyIntent: 1, // energy intent gain: +1.0 (estimate)
    maxRunSec: 40, // longest-run timeout: 40 s (estimate)
    maxRateFtps: 25, // the dive's height rate at most 25 ft/s (estimate)
    profileG: 0.35, // the height profile's acceleration: 0.35 G (fw-reference.js heightRateProfile; estimate)
    profileShare: 0.65, // ... flown at 0.65 of the stopping rate (estimate)
  }),
  // ---- T6: exit-vertical technique (B06; techniques/exit-vertical.js, spec 7e §7.9.6, TS-233, the review D1, D6) ----
  exitVert: Object.freeze({
    cueArcErrFt: 150, // arc error threshold: 150 ft (TS-233; estimate)
    cueClosureFtps: 20, // closure cue threshold: 20 ft/s (TS-233; estimate)
    cueDwellSteps: 2, // cue dwell steps: 2 (the review D6; estimate)
    rangeSec: 10, // range time constant: 10 s (TS-233, the review D10; estimate)
    ftPerFtps: 12, // vertical height change per ft/s rate: 12 ft/(ft/s) (physics; estimate)
    minConeFt: 500, // minimum cone boundary: 500 ft (the owner, TS-208; estimate)
    maxConeFt: 1000, // maximum cone boundary: 1,000 ft (TS-233; estimate)
    maxHeightFt: 350, // maximum planned vertical displacement: 350 ft (spec 7e §7.9.6; estimate)
    maxRateFtps: 50, // maximum planned vertical profile rate: 50 ft/s (the review D1; estimate)
    doneArcErrFt: 50, // completion arc error threshold: 50 ft (estimate)
    doneClosureFtps: 10, // completion closure threshold: 10 ft/s (estimate)
    doneDwellSec: 5, // completion dwell time: 5 s (the review D6; estimate)
    urgency: 0.4, // technique urgency: 0.4 (estimate)
    diveIntent: 0.5, // energy intent while diving: +0.5 (estimate)
    climbIntent: -0.5, // energy intent while climbing: -0.5 (estimate)
    maxRunSec: 25, // longest-run timeout: 25 s (estimate)
    profileG: 0.5, // the height profile's acceleration: half a G (fw-reference.js heightRateProfile; estimate)
    profileShare: 0.65, // ... flown at 0.65 of the stopping rate (estimate)
  }),
  // ---- T7: s-turns technique (B06; techniques/s-turns.js, spec 7e §7.9.7, TS-233, the review D6) ----
  sTurn: Object.freeze({
    cueSlantFt: 575, // slant range cue threshold: 575 ft (TS-233; estimate)
    cueClosureFtps: 15, // closure cue threshold: 15 ft/s (TS-233; estimate)
    cueDwellSteps: 2, // cue dwell steps: 2 (the review D6; estimate)
    rangeSec: 10, // range time constant: 10 s (TS-233, the review D10; estimate)
    minSwingDeg: 12, // minimum heading swing angle: 12° (estimate)
    maxSwingDeg: 30, // maximum heading swing angle: 30° (estimate)
    legSec: 6, // s-turn leg alternation interval: 6 s (spec 7e §7.9.7; estimate)
    doneSlantFt: 650, // completion slant range: 650 ft (estimate)
    doneClosureFtps: 5, // completion closure threshold: 5 ft/s (estimate)
    doneDwellSec: 5, // completion dwell time: 5 s (the review D6; estimate)
    urgency: 0, // technique urgency: 0 (estimate)
    energyIntent: -0.5, // energy intent bleed: -0.5 (estimate)
    maxRunSec: 30, // longest-run timeout: 30 s (estimate)
  }),
  // ---- T8: expeditious moving out from close formation (B06; techniques/moving-out.js, spec 7e §7.9.8, TS-73, TS-241 amended) ----
  movingOut: Object.freeze({
    cueSlantFt: 380, // fallback slant range cue in level flight when moveOut is not explicitly set: 380 ft (TS-241; estimate)
    dwellSteps: 2, // cue dwell steps when triggered by range alone (the review D6; estimate)
    fallbackTorquePct: 30, // ~30% torque set during fallback with speed brake out, never idle (the owner's ruling, TS-241)
    laneOutFt: 295, // fallback target ~280-300 ft out along the ~36° spinner-to-wingtip line through Route (the owner's ruling, TS-241; estimate)
    laneDoneOutFt: 265, // lateral clearance on target side to transition from spinner-to-wingtip line to straight-back cone entry (estimate)
    climbTargetFt: 110, // ~100-150 ft climb above Lead while falling back so speed trades into altitude (the owner's ruling, TS-241; estimate)
    clearHeightFt: -25, // initial vertical clearance below Lead when clearing aft from cross-side or line astern (TS-241; estimate)
    clearSafeAftFt: 90, // aft clearance behind Lead before angling across Lead's six from cross-side or line astern (estimate)
    clearBehindFt: 140, // aft clearance behind Lead to complete cross-side/astern clear stage (estimate)
    clearOutFt: 100, // lateral distance on target side to complete cross-side/astern clear stage (estimate)
    lineChiMaxDeg: 22, // maximum outward course angle along the spinner-to-wingtip fallback line (estimate)
    crossChiMaxDeg: 28, // maximum crossing course angle across Lead's six during cross-side/astern clear (estimate)
    retractSlantFt: 365, // slant range where speed brake retracts, 30% TQ cap releases, and descent to -50 ft stack begins (estimate)
    retractBehindFt: 250, // aft distance where speed brake retracts, 30% TQ cap releases, and descent to -50 ft stack begins (estimate)
    climbMaxRateFtps: 48, // maximum vertical profile rate during move-out climb and stack capture (estimate)
    profileG: 0.55, // height profile acceleration in G (estimate)
    profileShare: 0.65, // height profile stopping-rate share (estimate)
    urgency: 0.4, // assertive G onset (~2.2 G/s) for crisp bank and capture on unrestricted FW handling (TS-241; estimate)
    bleedIntent: -1, // bleed energy intent while speed brake is extended on fallback (TS-241; estimate)
    settleIntent: 0, // keep energy intent once speed brake retracts and #2 descends onto stack (estimate)
    doneSlantFt: 525, // slant range inside the cone to hand back to normal swept-line follower (estimate)
    doneDwellSec: 0.25, // brief dwell inside the cone before handing back to normal follower (estimate)
    handBackSec: 1.5, // bumpless fade-out time once Stage 3 settle finishes aligned on swept line and stack (estimate)
    maxRunSec: 30, // longest-run timeout for expeditious move-out (estimate)
    settledSlantFt: Object.freeze([515, 950]), // settled in the fighting-wing cone: slant 515-950 ft inside 500-1,000 ft ... (TS-241; estimate)
    settledSweepDeg: Object.freeze([31, 59]), // ... swept 31-59° inside 30-60° ... (TS-241; estimate)
    settledHeightFt: 35, // ... within 35 ft of the -50 ft stack ... (TS-241; estimate)
    settledClosureFtps: 8, // ... closure within 8 ft/s ... (TS-241; estimate)
    settledBankDeg: 6, // ... wings within 6° of level ... (TS-241; estimate)
    settledKt: 6, // ... and within 6 kt of Lead (TS-241; estimate)
  }),
  // ---- T9: straight-ahead rejoin technique (B06; techniques/sarj.js, spec 7d §2, SMM 12.26 paras 62-63, Fig 12.17, TS-239-TS-243, TS-247, TS-249) ----
  sarj: Object.freeze({
    lineDeg: 60, // 60° behind 3/9 = 30° off Lead's tail reference gate angle (~242 ft slant at Route lateral; TS-181, TS-239)
    roomStartSlantFt: 580, // tight start slant threshold below which #2 eases back toward 600 ft on Lead's six before bidding out (TS-240; estimate)
    roomBackFt: 600, // aft room target on Lead's six when starting tight (TS-240; estimate)
    sixOnFt: 10, // lateral tolerance on Lead's six line before bidding out (the owner's ruling, TS-239; estimate)
    sixHeadingDeg: 3, // heading alignment tolerance on Lead's six before bidding out (TS-240; estimate)
    sixSettleSec: 3.2, // cross-track time constant collapsing onto Lead's six from fighting wing without overshooting past the six (TS-239, TS-249; estimate)
    sixStopBankDeg: 18, // conservative stopping bank collapsing onto Lead's six (~0.32 G lateral accounting for 0.4 s sight + roll lag; TS-239, TS-249; estimate)
    sixRollLagSec: 1.8, // roll-out lead time subtracted from six stopping distance so #2 rolls wings-level on Lead's six without overshooting (TS-249; estimate)
    maxTurnG: 0.58, // horizontal turn G cap (~30° bank, matching lineTechTurnG) during SARJ collapse and Route-lane alignment (TS-239; estimate)
    sixSightDeg: 0.3, // stabilizer-on-wingtips sight line depression angle below Lead on the six (the owner's ruling, TS-240; estimate)
    sixSightMinFt: 2, // minimum vertical step-down below Lead on the six sight line (TS-240; estimate)
    overtakeKt: 25, // middle of EFIG p. 371's 20-30 KIAS straight-ahead overtake (the owner's ruling, EFIG p. 371, TS-239)
    gateOverKt: 10, // 10 kt true walking-pace closure target entering Route on the prop-spinner line (the owner's ruling & 13 Dec 2026 Ruling 3, TS-239, TS-247)
    vectorAtFt: 500, // ~500 ft bid-out range from Lead's six toward Route on the prop-spinner line (SMM 12.26 para 63, Fig 12.17 point 2)
    bidLeadSec: 1.5, // closure lead time before 500 ft to roll onto the direct-to-Route vector cut (TS-243, TS-249; estimate)
    bidCutMinDeg: 1.6, // minimum direct-to-Route wings-level world cut angle off Lead's six (~18-22° relative path angle; SMM 12.26 para 63, Fig 12.17, TS-249; estimate)
    bidCutMaxDeg: 4.5, // maximum direct-to-Route wings-level world cut angle off Lead's six (SMM 12.26 para 63, Fig 12.17, TS-249; estimate)
    bidAlignDeg: 0.25, // course alignment tolerance on the vector cut before locking wings level (0° bank) until reaching Route lateral spacing (TS-243, TS-249; estimate)
    bidAlignBankDeg: 2.5, // bank tolerance when locking wings level on the vector cut (TS-243; estimate)
    laneCaptureFt: 8, // lateral capture margin before Route's 120.9 ft lane to level parallel onto Route on the prop-spinner line (SMM Fig 12.17 pt 3, TS-249; estimate)
    laneLeadSec: 1.3, // lateral drift lead time starting the roll-out parallel onto Route's 120.9 ft lane (TS-249; estimate)
    gateBehindFt: 205, // aft range on Route's 120.9 ft lane (~240 ft slant decision gate, ~130 ft behind Route) where Phase 2 takes over into Route (TS-249; estimate)
    gateLatTolFt: 16, // lateral alignment tolerance around Route's 120.9 ft lane at Phase 2 hand-over (TS-249; estimate)
    profileG: 0.25, // smooth vertical profile acceleration along the sight line (estimate)
    profileShare: 0.65, // stopping-rate share for SARJ vertical profile (estimate)
    maxRateFtps: 25, // maximum vertical profile rate during SARJ (estimate)
    urgency: 0.2, // smooth formation G onset (~1.6 G/s) during SARJ (estimate)
    maxRunSec: 180, // longest-run timeout for SARJ from post-break trail (estimate)
  }),
  // ---- T10: turning rejoin technique (B06; techniques/trj.js, spec 7d §3, SMM 12.24 paras 54-59, Fig 12.15, TS-181-TS-187, TS-247, TS-249, TS-253) ----
  trj: Object.freeze({
    lineDeg: 60, // 60° behind 3/9 = 30° off Lead's tail constant-"X" rejoin line in Lead's turning frame (SMM 12.24 paras 56-57, Fig 12.15, TS-181, TS-183)
    lineElevDeg: 4, // Lead held ~4° above #2's horizon on the turning rejoin sight line (SMM 12.24 para 57, the owner's ruling, TS-181)
    routeMinDecisionFt: 145, // minimum slant decision point when stopping in Route (~142 ft from Lead) so #2 never flies past Route (TS-253; estimate)
    slopedMaxFt: 260, // maximum vertical step-down below Lead far back on the 4° sight line from post-break trail (estimate)
    captureFt: 25, // cross-track capture tolerance on the 30° X-line (TS-181, TS-249; estimate)
    xTauSec: 2.2, // cross-line time constant capturing and holding the 30° X-line in Lead's turning frame (TS-249; estimate)
    xStopBankDeg: 22, // conservative cross-line stopping bank (~0.40 G lateral) so forward/wide cone starts roll onto the 30° X-line without overshooting cold (TS-249; estimate)
    xRollLagSec: 1.9, // roll-out lead time subtracted from X-line stopping distance to account for 0.4 s sight + 60°/s roll reversal (TS-249; estimate)
    flareStartFt: 305, // aft wing-plane range where Route-lane flare begins once established near the 30° X-line (SMM Fig 12.15 views 3-4, TS-249; estimate)
    laneRollLagSec: 0.7, // roll-out lead time aligning onto Route's 120.9 ft wing-plane lane from the 30° X-line, so he is on the lane by the decision point (TS-249; estimate)
    laneTauSec: 1.5, // lateral time constant aligning parallel onto Route's 120.9 ft wing-plane lane before hitting the prop-spinner line (TS-249; estimate)
    gateBehindFt: 190, // aft range in Lead's wing plane on Route's 120.9 ft lane (~225 ft slant, ~115 ft behind Route) where Phase 2 takes over aligned (TS-249; estimate)
    gateLatTolFt: 18, // wing-plane lateral tolerance around Route's 120.9 ft lane at Phase 2 hand-over (TS-249; estimate)
    gateDriftMaxFtps: 8, // maximum lateral drift rate across Route's 120.9 ft lane at Phase 2 hand-over so #2 never dips inward after hand-over (TS-249; estimate)
    gateCourseTolDeg: 10, // course alignment tolerance on Route's turn circle at Phase 2 hand-over (TS-249; estimate)
    maxTurnG: 1.732, // horizontal turn G cap (~60° medium bank, tan 60° = 1.732) on TRJ line capture (TS-182; estimate)
    maxTotalG: 4.5, // maximum total G ceiling on 2-ship turning rejoins (the owner's ruling, TS-182)
    awayMinBehindFt: 500, // minimum aft clearance behind Lead when crossing Lead's six on an away turning rejoin (SMM 16.20 para 65b(1), TS-208)
    awayCaptureAlongFt: 580, // capture point along the new inside 30° line after crossing behind Lead's six on an away TRJ (estimate)
    fwMaxOverKt: 25, // distance-scaled overtake ceiling (EFIG p. 371, SMM 12.24 para 56 10-20 KIAS from FW via FW_WING.energy.planShare; TS-247)
    goalSlewKtps: 1.5, // the fighting-wing TRJ's speed goal moves at most 1.5 kt/s, so power changes come smaller and earlier (the owner's ruling; 1.5 kt/s is TS-247's a_slow, estimate)
    // How his aim and his turn build from wings level at the call, so he rolls in once, smoothly, with Lead (the owner's
    // ruling: hand-overs blend; every figure an estimate, picked on the default 2-ship rejoin):
    aimEasePerS: 2, // the aim closes on where it is going at 2 per second ...
    aimRateDegps: 4, // ... at most 4°/s against Lead's course ...
    aimAccelDegps2: 4, // ... building at 4°/s²
    turnRateDegps2: 2.5, // the share of Lead's turn he matches grows at most 2.5°/s each second ...
    turnJerkDegps3: 1.2, // ... building at 1.2°/s³
    gateOverKt: 10, // 10 kt true walking-pace closure target at the decision gate (the owner's ruling & 13 Dec 2026 Ruling 3, TS-182, TS-247)
    routeGateOverKt: 7, // 7 kt true closure at the gate when stopping in Route so geometric closure settles without boards (TS-247; estimate)
    frozenBearingDeg: 30, // frozen windscreen bearing off #2's nose from post-break trail (the owner's ruling, TS-182, TS-187)
    trailSettleFt: 1500, // range travel over which post-break trail eases Lead onto the 30° frozen bearing (the owner's ruling, TS-187; estimate)
    trailFwHandFt: 750, // middle of the 500-1,000 ft FW cone where trail-to-FW hands back to B05 (SMM 12.29 para 69, TS-187)
    trailFwSlowFt: 850, // range span ahead of 750 ft over which trail-to-FW blends course and speed onto the cone (TS-187; estimate)
    trailTurnG: 1.0, // gentle ~45° bank turn cap from post-break trail (the owner's ruling; estimate)
    trailProfileG: 0.15, // gentle vertical acceleration from post-break trail so #2 never bunts to low G (TS-187; estimate)
    fwProfileG: 0.35, // vertical profile acceleration on the 4° sight line from fighting wing (estimate)
    profileShare: 0.65, // stopping-rate share for TRJ vertical profile (estimate)
    maxRateFtps: 32, // maximum vertical profile rate on the 4° sight line (estimate)
    gateMarginFt: 5, // decision-gate along-line capture margin around ~241.8 ft (TS-182, TS-247; estimate)
    fwDoneSlantFt: Object.freeze([525, 880]), // slant range window inside 500-1,000 ft cone to finish trail-to-FW TRJ (SMM 12.29 para 69; estimate)
    fwDoneSweepDeg: Object.freeze([32, 58]), // sweep window inside 30-60° cone to finish trail-to-FW TRJ (SMM 12.29 para 69; estimate)
    fwDoneClosureFtps: 18, // closure tolerance to hand trail-to-FW TRJ smoothly to B05 (estimate)
    highBoardsKt: 12, // excess height-equivalent speed threshold to extend boards when high on the rejoin line (the owner's ruling; estimate)
    urgency: 0.25, // smooth G onset (~1.75 G/s) during TRJ (estimate)
    maxRunSec: 180, // longest-run timeout for TRJ from post-break trail (estimate)
  }),
  // ---- T11: rejoin overshoot & break-off technique (B06; techniques/rejoin-overshoot.js, SMM 12.27 para 65, Fig 12.18, TS-110, TS-247) ----
  overshoot: Object.freeze({
    maxGateClosureKt: 20, // maximum safe closure at the close gate above which #2 overshoots (the owner's ruling, TS-110)
    stopBufferFt: 95, // minimum aft standoff behind Lead where hot closure must already be down to walking pace (SMM 12.27 para 65; estimate)
    threatSlantFt: 440, // close-in range inside which predicted < 1 wingspan collision threat cues immediate overshoot (TS-247; estimate)
    threatClosureKt: 10, // minimum closing speed for close-in < 1 wingspan threat cue (TS-247; estimate)
    canopyMinSlantFt: 250, // inner range of canopy sight check (inside 250 ft Lead transitions to wing-plane sight, TS-182)
    canopyMaxSlantFt: 1200, // outer range of canopy sight check during rejoin (core/canopy.js; estimate)
    canopyArmSec: 1.0, // initial roll-in grace time before lost-canopy-sight triggers break-off (estimate)
    breakTurnG: 0.36, // gentle ~20° bank turn cap while breaking off outside and below Lead (SMM 12.27 para 65: wings near level; estimate)
    breakChiMaxDeg: 28, // outward course angle to step outside Lead's track/turn while bleeding speed (SMM 12.27 para 65, Fig 12.18; estimate)
    laneOutFt: 115, // lateral clearance on the outside lane (> 3 wingspans) during overshoot pass (SMM 12.27 para 65; estimate)
    passDepthFt: -35, // vertical clearance strictly below Lead throughout the overshoot pass (SMM 12.27 para 65: never at or above Lead's height; estimate)
    bleedSpeedKt: -20, // speed offset request (-20 kt) driving idle + speed brake during break-off (SMM 12.27 para 65; estimate)
    clearAftLengths: 2.8, // aft clearance in ship lengths (2.8 x 33.4 ≈ 93.5 ft, > 2 ship lengths) before crossing/re-establishing (SMM 12.27 para 65; estimate)
    clearSpeedTolKt: 3, // airspeed margin above Lead's KIAS once stabilized behind Lead before retracting boards (SMM 12.27 para 65; estimate)
    recoverBehindFt: 195, // aft recovery aim behind Route before handing to close capture (estimate)
    recoverHeightFt: -17, // corner/astern step-down height below Lead's wake during recovery (SMM 12.20 para 45; estimate)
    recoverOverKt: 6, // gentle walking-pace overtake (+6 kt) re-approaching Route/astern after stabilizing (estimate)
    recoverTurnG: 0.58, // ~30° bank turn cap during post-overshoot recovery behind Route (estimate)
    doneBehindFt: Object.freeze([105, 245]), // aft window behind Lead to hand recovered overshoot to Phase 2 close capture (estimate)
    doneLatTolFt: 38, // lateral alignment tolerance around Route/astern to hand to Phase 2 close capture (estimate)
    doneClosureKt: 14, // maximum closure speed to hand recovered overshoot to Phase 2 close capture (estimate)
    profileG: 0.55, // brisk downward profile acceleration so #2 is well below Lead before passing abeam (SMM 12.27 para 65; estimate)
    profileShare: 0.75, // stopping-rate share for overshoot descent profile (estimate)
    maxRateFtps: 48, // maximum descent rate during overshoot break-off (estimate)
    urgency: 0.65, // elevated G onset (~3.0 G/s) so #2 unloads below Lead immediately on break-off (estimate)
    maxRunSec: 90, // longest-run timeout for overshoot & recovery (estimate)
  }),
  // ---- Two-way controller hand-over & smooth hand-back (Step 12.6, TS-260, the owner's ruling Option A; estimates) ----
  handOver: Object.freeze({
    closeToFwSec: 0.5, // Option A crisp lift/throttle cross-fade leaving close formation for fighting wing (the owner's ruling; estimate)
    settleReleaseSec: 1.0, // Option A smooth torque-hold release when moving-out enters settle so PCL never slams 30% -> 99% (the owner's ruling; estimate)
    antiWindupEndU: 0.9, // close-formation integrator anti-windup hold while FW -> Close lift/throttle cross-fade u < 0.9 (estimate)
    dropFullPowerStartFt: 650, // C3 hand-back C1 full-power fade lower slant boundary (estimate)
    dropFullPowerEndFt: 710, // C3 hand-back C1 full-power fade upper slant boundary (estimate)
    dropFullPowerCloFtps: 10, // C3 hand-back closure start for smooth full-power release (estimate)
    dropBleedCloSpanFtps: 6, // C3 hand-back C1 bleed fade span across closure 0..6 ft/s (estimate)
  }),
  // ---- Line abreast station generator & live 7-button tactical turns (Step 12.8, TS-262; SMM 16.18-16.19) ----
  lab: Object.freeze({
    bandPadFt: 150, // inside-band ease margin from the 4,000-6,000 ft SMM edges when correcting back into band (estimate)
    heightHoldMarginFt: 100, // height return inset inside ±2,000 ft LAB vertical band (SMM 16.18 para 49; estimate)
    holdMaxCutDeg: 10, // max wings-level heading cut correcting outside the LAB band or aligning trail (TS-262; estimate)
    holdTurnG: 0.6, // gentle horizontal turn G cap (~31° bank) for LAB band/trail hold corrections (estimate)
    clickMaxCutDeg: 28, // max heading cut for live 3D LAB click-box move (TS-253, TS-262; estimate)
    clickTurnG: 1.4, // crisp horizontal turn G cap (~54° bank) for live 3D LAB click-box move (estimate)
    clickSpeedBandKt: 20, // fore/aft speed offset cap (±20 KIAS) for live 3D LAB click-box move (estimate)
    clickClimbAuth: 0.45, // upright climbAuthority for crisp 400+ ft LAB click-box vertical moves (estimate)
    turnGMin: 2.5, // lower G trim bound during LAB turns for spacing/abeam correction (SMM 16.19 para 52 NOTE, TS-262; estimate)
    turnGMax: 3.5, // upper G trim bound during LAB turns for spacing/abeam correction (SMM 16.19 para 52 NOTE, TS-262; estimate)
    rollOutLeadExtraSec: 0.25, // roll-out lead time cushion on top of |bank|/(2*90) for 0.2 s roll onset + G onset (estimate)
    rollOutDoneDeg: 2.0, // heading tolerance (°) for LAB turn completion (estimate)
    rollOutDoneBankDeg: 5.0, // bank tolerance (°) for LAB turn completion (estimate)
    crossAimOverFt: 20, // the crossing climb is aimed this far above the 300 ft miss: it eases onto its height and was still 14 ft short of it over Lead (Ruling 8, at least 300; estimate)
    crossClimbRateFtps: 78, // planned zoom-climb vertical profile ceiling (ft/s) for Shackle / Cross turn +300 ft miss (TS-42, TS-262; estimate)
    crossClimbG: 0.45, // upright vertical pushover acceleration budget (matching vertMinDownG 0.45 G) for Shackle / Cross turn level-off at +300 ft (estimate)
    crossBubbleFt: 900, // horizontal range inside which closePassWeight fades 0 -> 1 -> 0 for the planned +300 ft crossing pass (TS-262; estimate)
    crossLowStartFt: -50, // starting height threshold below which Ruling 8 low-start climb widens/delays turn-in (TS-262; estimate)
    crossUnderFt: -100, // cross turn: starting lower than this he stays low and crosses 300 ft under Lead (the owner's card, for a start 500 ft low); from 100 ft low he still made 303 ft over, from 150 ft low only 295 (the switch height is an estimate from those runs)
    crossLowClearFt: 280, // minimum projected crossing height (+280 ft toward +300 ft) before turning in from a low start (TS-42, Ruling 8; estimate)
    crossHeightDoneFt: 35, // height return tolerance (±35 ft of Lead) to complete crossing turns cleanly (estimate)
    recoveryTorquePct: 80, // post-turn acceleration torque ceiling (80% TQ; TS-204, LEAD_POWER.maxTorquePct)
    maxRunSec: 90, // longest-run timeout for live LAB tactical turns (estimate)
  }),
  // ---- Live LAB HTRJ / away TRJ entry technique (B06; techniques/htrj.js, SMM 16.20 para 65b, TS-182, TS-205, TS-263) ----
  htrj: Object.freeze({
    pointTurnG: 4.35, // horizontal turn G cap during HTRJ pointing & reversal so total G = hypot(1, 4.35) <= 4.5 G (TS-182, TS-205, TS-263)
    maxTotalG: 4.5, // maximum total G ceiling on HTRJ pointing, reversal, and away turn-in (TS-182, TS-205)
    capBoostG: 3.5, // maximum G-cap headroom boost above Lead G + 1.5 G so 4.5 G ceiling is available when Lead pulls 1.15 G (TS-263; estimate)
    pointAheadDeg: 6, // roll out wings level with Lead ~6° ahead of #2's nose (TS-182, turning-rejoin.js; estimate)
    rollOutExtraSec: 0.25, // roll-out lead cushion on top of |bank|/90 + 90/300 for 0.2 s roll onset + G onset (estimate)
    pointMaxSec: 12, // longest pointing turn before forcing wings-level wait (estimate)
    waitKias: 200, // wings-level LOS wait managed speed so MAX pointing excess energy bleeds smoothly without boards (TS-263; estimate)
    levelBankDeg: 6, // wings-level bank threshold starting the LOS wait dwell timer (TS-182; estimate)
    lookThroughDeg: 6, // Lead LOS crossing past #2's nose before reversing onto the 30° line (SMM 16.20 para 65b(2), TS-182; estimate)
    lookForceDeg: 18, // backup LOS crossing past nose that reverses immediately if Lead sweeps rapidly across (estimate)
    waitMinLevelSec: 0.8, // minimum wings-level dwell watching Lead's LOS move before reversing (TS-182, TS-263; estimate)
    waitMaxSec: 8, // longest wings-level LOS wait before reversing (TS-182; estimate)
    waitMinRangeFt: 1600, // minimum horizontal range during wait before reversing so #2 never closes too tight wings-level (TS-263; estimate)
    reverseTauSec: 2.2, // bearing error capture time constant onto Lead's 30° frozen windscreen bearing (TS-182, turning-rejoin.js; estimate)
    reverseDoneDeg: 6, // frozen-bearing alignment tolerance (°) to hand off bumplessly to trj.js (TS-263; estimate)
    reverseHandRangeFt: 1800, // range threshold behind Lead's 3/9 line to hand off to trj.js (TS-263; estimate)
    reverseMaxSec: 9, // longest reversal stage before handing off to trj.js (estimate)
    slopedMaxFt: 180, // maximum 4° horizon step-down depth during reversal before trj.js takes over (TS-263; estimate)
    awayAimBehindFt: 750, // minimum aft capture target behind Lead's tail on LAB away TRJ (SMM 16.20 para 65b(1); estimate)
    awayTargetKias: 220, // target airspeed during LAB away turn-in behind Lead's circle (TS-263; estimate)
    awayHandBehindFt: 300, // minimum aft clearance behind Lead's 3/9 line before handing LAB away TRJ to trj.js (TS-263; estimate)
    awayHandRangeFt: 2200, // horizontal range behind 3/9 to hand LAB away TRJ to trj.js (TS-263; estimate)
    awayMaxSec: 22, // longest LAB away entry before handing off to trj.js (estimate)
    urgency: 0.75, // assertive G onset (~4.75 G/s) for crisp 4.5 G pointing and reversal turns (TS-182; estimate)
    maxRunSec: 45, // longest-run timeout for HTRJ entry before trj.js takes over (estimate)
  }),
  // ---- Live FW/Close -> LAB open-out technique (B06; techniques/into-lab.js, TS-88, TS-204, TS-263) ----
  intoLab: Object.freeze({
    openMinCutDeg: 15, // minimum outward heading cut opening out to LAB spacing (TS-263; estimate)
    openMaxCutDeg: 35, // maximum outward heading cut opening out to LAB spacing (TS-263; estimate)
    diveFt: -400, // smooth speed-building dive depth below Lead during open-out leg (TS-263; estimate)
    diveRateFtps: 48, // maximum dive vertical profile rate (ft/s) during open-out leg (estimate)
    climbRateFtps: 42, // maximum climb vertical profile rate (ft/s) returning to Lead's height on parallel leg (estimate)
    diveClimbAuth: 0.3, // upright climbAuthority during open-out dive (TS-263; estimate)
    parallelClimbAuth: 0.35, // upright climbAuthority returning smoothly to Lead's height on parallel leg (TS-263; estimate)
    maxTurnG: 1.45, // smooth horizontal turn G cap (~55° bank, total <= 2.4 G, avoiding legacy 4.6 G spike; TS-263; estimate)
    capBoostG: 0, // stay inside normal 2.5 G cap (Lead 1 G + 1.5 G) during smooth open-out / parallel capture (TS-263; estimate)
    stopBankDeg: 35, // C1 roll-lag lateral stopping bank turning back parallel onto target LAB spacing without overshoot (estimate)
    rollLagSec: 1.0, // roll-out lead time subtracted from remaining lateral spacing so #2 rolls parallel on target (estimate)
    latTauSec: 3.0, // small-signal lateral alignment time constant onto target LAB spacing (estimate)
    parallelStartFt: 1100, // remaining lateral spacing where stage switches from openOut dive to parallel climb (TS-263; estimate)
    openMaxKias: 265, // upper airspeed taper ceiling on open-out MAX power leg so wide spacing never overspeeds (estimate)
    doneSpacingTolFt: 250, // lateral tolerance around target LAB spacing to hand off to line-abreast generator (TS-263; estimate)
    doneFwdTolFt: 250, // fore/aft tolerance around abeam to hand off to line-abreast generator (TS-263; estimate)
    doneSweepMaxDeg: 4, // alternative sweep-angle completion window (0-4°) inside LAB band (TS-263; estimate)
    doneHeightTolFt: 40, // height tolerance around Lead's altitude to complete open-out (TS-263; estimate)
    doneBankDeg: 6, // wings-level bank tolerance to complete open-out (TS-263; estimate)
    doneChiDeg: 4, // parallel heading tolerance to complete open-out (TS-263; estimate)
    doneSpeedTolKt: 6, // airspeed tolerance around 220 KIAS to complete open-out safely inside ±10 kt (estimate)
    urgency: 0.4, // crisp smooth G onset (~3 G/s) for open-out and parallel capture (estimate)
    maxRunSec: 90, // longest-run timeout for live FW/Close -> LAB open-out (estimate)
  }),
  // ---- Two-ship training errors as a live pilot bias (Step 12.9, TS-264, Ruling 9; estimates except FIX_LIMITS bankDeg) ----
  bias: Object.freeze({
    fadeSec: 1.5, // C1 ramp time (s) fading cleared axis biases to 0 and releasing Ruling 9 bubble exemption (TS-264; estimate)
    bubbleRestoreSlantFt: 540, // slant range (ft) outside 500 ft bubble before Ruling 9 bubble exemption fades back to normal (TS-264; estimate)
    labBankMinDeg: 50, // minimum bank (°) for Smart-wingman LAB geometry correction (FIX_LIMITS.bankDeg, SMM 16.19 para 52 NOTE)
    labBankMaxDeg: 75, // maximum bank (°) for Smart-wingman LAB geometry correction (FIX_LIMITS.bankDeg, SMM 16.19 para 52 NOTE)
    labFixSpeedBandKt: 20, // fore/aft roll-out speed correction cap (±20 KIAS; FIX_LIMITS.speedKias, estimate)
    labFixClimbAuth: 0.4, // upright climbAuthority returning smoothly to Lead's height on vertical fix (estimate)
    minSpacingFt: 100, // minimum biased lateral offset (ft) in LAB/FW so tight errors can come inside 500 ft clear of 33.4 ft wingspan (Ruling 9; estimate)
    fwMinArcFt: 80, // minimum biased FW turn target slant (ft) under Ruling 9 short of 33.4 ft collision barrier (estimate)
    settleTolFt: 70, // per-axis ticked settle tolerance (hypot(70, 70) = 99 < 100 ft FIXED_WITHIN_FT; estimate)
    settleVertFt: 80, // ticked-axis vertical settle tolerance (±80 ft inside ±100 ft card rule; estimate)
    settleSpeedKt: 4, // ticked-axis airspeed settle tolerance (±4 KIAS; estimate)
  }),
});
