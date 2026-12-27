// 2-ship CT-156 Harvard recovery formation lifecycle, GULAP split & trail, coupled/rejoin/station-change
// Turn Sim physics bridge, and 2-ship spawning (TR-268, TR-271, TR-272, TR-274, TR-284).
// Per-instance factory (`createSimFormation(ctx)`); holds zero module-level mutable state.
import { ktToFtps, FT_PER_NM, G_FTPS2 } from '../../core/units.js';
import { isClosedRoute, routeLengthFt, pointDistFt, posOnRoute, closestDistFt } from './route.js';
import { startJoin, flownOf, groupOf } from './path-follower.js';
import { buildLaterBreak, CIRCUIT, trackForLine, lineOf, HOLD_RADIUS_FT } from './circuit.js';
import { harvardFor, isHarvardRoute } from './harvard-design.js';
import { clearSpacingPassDraws, advancePilotLap } from './pilot-brain.js';
import { FLOWN_ID } from './manoeuvres.js';
import { buildBreakout, gateLegOf, ENT1_ROUTE, BREAKOUT_NUMBERS } from './breakout.js';
import { CONFIG } from './behaviour.js';
import { PATTERN_ALT_FT, RUNWAY_29L_HDG_DEG, FIELD_ELEV_FT, THRESHOLD_DATA_ELEV_FT, runwayFrameFt } from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';
import { iasToTasKt } from './weather.js';
import { windTriangle, windVectorFtps } from '../../core/wind.js';
import { degToRad, wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import {
  dmeFromThresholdNm,
  formatGulapBreakOffExchange,
  formatFormationRejoinExchange,
  hasUnbrokenInitialTraffic,
  hasPflInsideHighKey,
} from './annex-j-radio.js';
import {
  FORMATION_MODES,
  FORMATION_DEFAULTS,
  allocateFlightCallsigns,
  isWingLandingXwindExceeded,
  isCoupledWingman,
  computeWingLandingBlend,
} from './formation-recovery.js';
import {
  initCoupledLeadPhysics,
  stepCoupledLeadPhysics,
  initCoupledWingmanPhysics,
  stepCoupledWingmanPhysics,
  initRejoinLeadPhysics,
  stepRejoinLeadPhysics,
  stepRejoinWingmanPhysics,
  stepCoupledClimbLeadPhysics,
} from './formation-physics.js';

export function createSimFormation(ctx) {
  const { setup, STEP_SEC, hotSpotLog, NO_ROUTES } = ctx;

  // ── 2-Ship CT-156 Harvard Recovery Formation Lifecycle (TR-268) ─────────────────────────

  const formationPartner = (a) => (a?.formation?.partnerId ? (ctx.aircraft.find((o) => o.id === a.formation.partnerId) ?? null) : null);

  const formationEnv = () => ({
    windFromDeg: setup.windFromDeg ?? 360,
    windKt: setup.windKt ?? 0,
    tempDevC: ctx.expectedTempDevC,
    densityAltitudeFt: ctx.densityAltitudeFt,
  });

  /**
   * Lead, left on his own part way round the rejoin (#2 broke out, or went for High Key), joins the pattern from where he is.
   * His own path is still parked where the rejoin began, on the runway: without the join he jumped miles back to it.
   */
  function joinWhereHeIs(lead) {
    const pat = ctx.patternFor(lead, true) ?? ctx.routeById('PAT1');
    if (!pat || !lead.active || lead.landed || lead.taxi || lead.ground || lead.flown || !Number.isFinite(lead.x) || !Number.isFinite(lead.y)) return;
    const opt = ctx.routeOptions();
    lead.routeId = pat.id;
    const joinFt = closestDistFt(pat, lead, opt, {
      byHeight: true,
      phases: ['climb', 'crosswind', 'outer_downwind'],
      trackDeg: lead.trackDeg ?? lead.headingDeg,
    });
    startJoin(lead, pat, joinFt, ctx.windNow(), opt);
    lead.lastLap = 0;
    lead.phase = posOnRoute(pat, lead.distFt, opt).phase || lead.phase;
  }

  function decoupleFormation(a, { splitAtT = ctx.t, splitCleared = false, keepSplitTime = false, phase = 'split_sequence' } = {}) {
    const members = [];
    if (a?.formation) members.push(a);
    const partner = formationPartner(a);
    if (partner?.formation && partner !== a) members.push(partner);
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const f = m.formation;
      f.coupled = false;
      f.phase = splitCleared ? 'solo' : phase;
      f.wingLandingRollout = false;
      f.pendingSplit = false;
      f.tgDone = false;
      f.gulapExtending = false;
      const leftMidRejoin = m !== a && ['rejoin_lead', 'coupled_climb_lead'].includes(m.formPhys?.kind);
      delete m.formPhys;
      if (leftMidRejoin) joinWhereHeIs(m);
      if (!Number.isFinite(f.decoupledAtT) || f.decoupledAtT < 0) f.decoupledAtT = ctx.t;
      if (splitCleared) f.splitCleared = true;
      if (!keepSplitTime && (!Number.isFinite(f.splitAtT) || f.splitAtT < 0)) f.splitAtT = splitAtT;
      if (f.role === 'lead') {
        f.appliedLeadLatFt = 0;
        f.prevAppliedLeadLatFt = 0;
      }
      if (f.role === 'wing' && ctx.annexJRadioActive()) {
        const wr = groupOf(m, 'radio');
        wr.zoneCalled = 1;
        if (f.mode === 'ohb_stream') wr.initCalled = 1;
        else { wr.siBaseCalled = 1; wr.si3DmeCalled = 1; }
      }
    }
  }

  /**
   * Starts Lead's post-T&G 200 KIAS / 30-40 deg bank circuit rejoin (`stepLead`) after a split
   * formation touch-and-go (GULAP Closed OR OHB-Stream T&G; TR-272).
   */
  function startPostTgFormationRejoin(lead) {
    if (!lead?.formation || lead.formation.role !== 'lead') return false;
    if (lead.formation.coupled || !lead.formation.splitDone) return false;
    if (lead.formPhys?.kind === 'rejoin_lead') return false;
    const partner = formationPartner(lead);
    if (!partner || !partner.active || partner.landed || partner.taxi || partner.status === 'ejected' || partner.engineFailed) return false;
    const rwy = ctx.circuitRunway();
    if (partner.formation?.tgDone && rwy && Number.isFinite(lead.x) && Number.isFinite(lead.y) && Number.isFinite(partner.x) && Number.isFinite(partner.y)) {
      const ux = (rwy.up.x - rwy.th.x) / rwy.len;
      const uy = (rwy.up.y - rwy.th.y) / rwy.len;
      const leadFrame = runwayFrameFt(lead.x, lead.y, rwy.th, ux, uy);
      const wingFrame = runwayFrameFt(partner.x, partner.y, rwy.th, ux, uy);
      const wingAheadOfLead = partner.phase === 'crosswind'
        || partner.phase === 'outer_downwind'
        || wingFrame.alongFt > leadFrame.alongFt + 50;
      if (wingAheadOfLead) {
        decoupleFormation(lead, { splitCleared: true, keepSplitTime: true });
        return false;
      }
    }
    const pat = ctx.patternFor(lead, true) ?? ctx.routeById('PAT1');
    const targetAltFt = pat ? harvardFor(pat).values.patternAltFt : PATTERN_ALT_FT;
    const downwindDistFt = pat ? (harvardFor(pat).values.downwindOutFt ?? 12180) : 12180;
    delete lead.flown;
    delete lead.joinOffset;
    delete lead.sideStep;
    ctx.clearDeconflictTag(lead);
    lead.command = null;
    initRejoinLeadPhysics(lead, rwy, formationEnv(), { targetAltFt, downwindDistFt });
    if (partner.formation) {
      partner.formation.phase = 'rejoining';
      partner.formation.rejoinPhase = 'wing_climb_gate';
      partner.formation.splitCleared = false;
      partner.formation.flight90Done = false;
    }
    lead.formation.flight90Done = false;
    if (ctx.annexJRadioActive()) {
      ctx.resetPerLapRadioFlags(lead);
      ctx.emitAnnexJExchange(formatFormationRejoinExchange({
        id: `${lead.id} flight`,
        proceduresOnly: setup.proceduresOnly === true,
      }), lead);
    }
    return true;
  }

  function isCoupledLeadPhysicsEligible(a) {
    return Boolean(
      a?.formation?.coupled
      && a.formation.role === 'lead'
      && a.active && !a.landed && !a.taxi && !a.ground
      && !a.engineFailed
      && !flownOf(a, 'pfl') && !flownOf(a, 'high_key'),
    );
  }

  function isCoupledLeadPhysicsActive(a) {
    return isCoupledLeadPhysicsEligible(a) && a.formPhys?.kind === 'coupled_lead';
  }

  function snapWingToLeadIfReady(wing) {
    if (!wing?.formation?.coupled || wing.formation.role !== 'wing') return;
    const lead = formationPartner(wing);
    if (!lead || !lead.active || !Number.isFinite(lead.x) || !Number.isFinite(lead.y)) return;
    const rwy = ctx.circuitRunway();
    const fEnv = formationEnv();
    if (isCoupledLeadPhysicsEligible(lead) && !lead.formPhys) {
      initCoupledLeadPhysics(lead, ctx.routeOf(lead), rwy, fEnv, ctx.routeOptions());
    }
    initCoupledWingmanPhysics(lead, wing, rwy, fEnv);
  }

  function snapAllCoupledWingmen() {
    for (let i = 0; i < ctx.aircraft.length; i++) {
      if (isCoupledWingman(ctx.aircraft[i])) snapWingToLeadIfReady(ctx.aircraft[i]);
    }
  }

  function handOffOrphanWingman(wing, lead = null) {
    decoupleFormation(wing, { splitAtT: ctx.t });
    if (!wing || !wing.active || wing.landed || wing.taxi || wing.ground) return;
    if (wing.formation) {
      wing.formation.pendingPullUp = false;
      wing.formation.splitDone = true;
    }
    const wind = ctx.windNow();
    const opt = ctx.routeOptions();
    const rwy = ctx.circuitRunway();
    const mode = wing.formation?.mode;
    if ((mode === 'gulap' || mode === 'gulap_closed') && rwy && (wing.alt ?? FIELD_ELEV_FT) < FIELD_ELEV_FT + 800) {
      ctx.startLowApproach(wing, 0, { levelAltFt: THRESHOLD_DATA_ELEV_FT + FORMATION_DEFAULTS.gulapTargetAglFt, holdKias: FORMATION_DEFAULTS.gulapKias, gulapClean: true });
      return;
    }
    const ent2 = wing.routeId === 'ENT2' ? ctx.routeById('ENT2') : null;
    const ent1 = wing.routeId === 'ENT1' ? ctx.routeById('ENT1') : null;
    const pat1 = ctx.patternFor(wing, true) ?? ctx.routeById('PAT1') ?? setup.routes[0];
    let targetRoute = pat1;
    let joinDist = 0;
    if (ent2) {
      const len2 = routeLengthFt(ent2, opt);
      const d2 = closestDistFt(ent2, wing, opt, { byHeight: true, trackDeg: wing.trackDeg ?? wing.headingDeg });
      if (len2 > 500 && d2 < len2 - 400) { targetRoute = ent2; joinDist = d2; }
    } else if (ent1) {
      const len1 = routeLengthFt(ent1, opt);
      const d1 = closestDistFt(ent1, wing, opt, { byHeight: true, trackDeg: wing.trackDeg ?? wing.headingDeg });
      if (len1 > 500 && d1 < len1 - 400) { targetRoute = ent1; joinDist = d1; }
    }
    if (targetRoute === pat1 && pat1) {
      const preferOuter = lead && (flownOf(lead, 'move')?.route?.id === FLOWN_ID.BREAKOUT || lead.phase === 'go_around' || lead.phase === 'climb');
      joinDist = closestDistFt(pat1, wing, opt, {
        byHeight: true,
        ...(preferOuter ? { phases: ['outer_downwind', 'downwind', 'initial'] } : {}),
        trackDeg: wing.trackDeg ?? wing.headingDeg,
      });
    }
    if (targetRoute && Number.isFinite(wing.x) && Number.isFinite(wing.y)) {
      wing.routeId = targetRoute.id;
      startJoin(wing, targetRoute, joinDist, wind, opt);
      if (targetRoute.kind === 'pattern') wing.lastLap = 0;
      wing.phase = posOnRoute(targetRoute, wing.distFt, opt).phase || wing.phase;
    }
  }

  function triggerOhbStreamSplit(lead, wing) {
    decoupleFormation(lead, { splitAtT: ctx.t });
    if (lead.formation) {
      lead.formation.splitDone = true;
      lead.formation.gulapDone = true;
    }
    if (wing?.formation) {
      wing.formation.splitDone = true;
      wing.formation.gulapDone = true;
    }
    if (lead.active && !lead.landed && !lead.taxi) {
      const activeLeadRoute = lead.flown?.route ?? ctx.routeOf(lead);
      if (activeLeadRoute) {
        const opt = ctx.routeOptions();
        const pLead = posOnRoute(activeLeadRoute, lead.distFt, opt);
        if (Math.hypot((lead.x ?? pLead.x) - pLead.x, (lead.y ?? pLead.y) - pLead.y) > 2) {
          startJoin(lead, activeLeadRoute, lead.distFt, ctx.windNow(), opt);
        }
      }
    }
    if (!wing || !wing.active || wing.landed || wing.taxi) return;
    const pat = ctx.patternFor(wing, true) ?? ctx.routeById('PAT1');
    const built = pat ? ctx.pattern1BuildOf(pat) : null;
    const rwy = ctx.circuitRunway();
    if (pat && built?.perch && rwy) {
      const wind = ctx.windNow();
      const here = legOffsetsFt(rwy.th, rwy.up, wing);
      const gsFtps = ktToFtps(wing.gsKt ?? wing.iasKt ?? CIRCUIT.patternKias);
      const trailFt = gsFtps * (wing.formation?.trailSec ?? FORMATION_DEFAULTS.trailSec);
      const targetBreakAlongFt = Math.max(here.alongFt + trailFt, (built.breakAlongFt ?? 0) + trailFt);
      const pts = buildLaterBreak(pat.points, ctx.stateOf(wing), wind.windFromDeg, wind.windKt, built.perch, targetBreakAlongFt, built.downwindJoin.alongFt, built.numbers);
      if (pts?.length >= 2) {
        ctx.beginManoeuvre(wing, FLOWN_ID.BREAK_LATER, 'OHB stream break', pts, {
          then: 'join',
          joinId: pat.id,
          phase: 'initial',
          joinByHeight: true,
          joinPhases: ['downwind'],
        });
        wing.command = null;
        return;
      }
    }
    handOffOrphanWingman(wing, lead);
  }

  function triggerGulapClosedPullUp(ac, { skipClearedRadio = false } = {}) {
    if (!ac || !ac.active || ac.landed || ac.taxi) return;
    if (ac.formation) ac.formation.gulapClosedGate = true;
    groupOf(ac, 'landing').pendingClosed = true;
    ac.landing.pendingClosedToHighKey = false;
    // WFO:S2.406 / the owner's ruling (TR-271): high-speed GULAP Closed uses a 60° bank high-energy zoom-closed turn.
    ac.closedPatternBankDeg = 60;
    if (ctx.annexJRadioActive()) {
      const cleared = ctx.processClosedPatternGate(ac, { toHighKey: false, skipClearedRadio });
      if (!cleared && ac.landing?.closedExtending && !ac.flown?.extendUpwind) {
        ctx.startClosedExtendUpwind(ac);
      }
    } else {
      ctx.startClosedPattern(ac);
    }
  }

  /**
   * GULAP midfield split (TR-271, TR-284). Catch A is checked BEFORE decoupling (Decision #5a): when Tower has unbroken
   * initial traffic the flight stays coupled and Lead extends upwind with #2 in echelon; `gulapExtendTick` re-checks
   * each tick and splits once cleared (or carries on coupled onto crosswind after Tower's "unable").
   */
  function triggerGulapSplit(lead, wing) {
    const mode = lead.formation?.mode;
    const alreadyCleared = Boolean(lead.formation?.gulapCleared);
    if (mode === 'gulap_closed' && ctx.annexJRadioActive() && setup.proceduresOnly !== true && !lead.formation?.gulapExtending) {
      const { blocked } = hasUnbrokenInitialTraffic(ctx.aircraft, lead.id, ctx.t, (o) => flownOf(o, 'move')?.route?.id ?? null);
      if (blocked) {
        // Coupled: the gate emits the flight's "extend" call and Lead flies the extended upwind; #2 stays on the wing.
        triggerGulapClosedPullUp(lead, { skipClearedRadio: alreadyCleared });
        if (lead.landing?.closedExtending) {
          lead.formation.gulapExtending = true;
        } else {
          endGulapClosedUnable(lead, wing);
        }
        return;
      }
    }
    splitGulapNow(lead, wing, mode, alreadyCleared);
  }

  /** Tower "unable" on a coupled GULAP Closed: the flight stays together and carries on as an OHB-stream recovery. */
  function endGulapClosedUnable(lead, wing) {
    const f = lead.formation;
    if (!f) return;
    f.gulapExtending = false;
    f.gulapDone = true;
    f.mode = 'ohb_stream';
    if (wing?.formation) {
      wing.formation.gulapDone = true;
      wing.formation.mode = 'ohb_stream';
    }
  }

  /** While a coupled GULAP Closed extends upwind (Decision #5a): split once Tower clears it, or "unable" at the limit. */
  function gulapExtendTick(lead, wing) {
    const rwy = ctx.circuitRunway();
    const { blocked } = setup.proceduresOnly === true
      ? { blocked: false }
      : hasUnbrokenInitialTraffic(ctx.aircraft, lead.id, ctx.t, (o) => flownOf(o, 'move')?.route?.id ?? null);
    if (!blocked) {
      lead.formation.gulapExtending = false;
      splitGulapNow(lead, wing, 'gulap_closed', true);
      return;
    }
    const along = rwy && Number.isFinite(lead.x) ? legOffsetsFt(rwy.th, rwy.up, lead).alongFt : Infinity;
    if (along < ctx.closedMaxExtendAlongFt(lead)) return;
    ctx.processClosedPatternGate(lead, { toHighKey: false }); // Tower's "unable": rejoins crosswind / outer downwind
    endGulapClosedUnable(lead, wing);
  }

  function splitGulapNow(lead, wing, mode, alreadyCleared) {
    // The review P1 (TR-284): at the split #2 is still in right echelon. Freeze its own signed line, Lead's speed and its own
    // height so the 3 s trail never steers onto Lead's track, never overtakes a decelerating Lead, never climbs into it.
    const rwy = ctx.circuitRunway();
    if (wing?.formation && rwy?.th && rwy?.up && Number.isFinite(wing.x) && Number.isFinite(wing.y)) {
      wing.formation.trailCrossFt = legOffsetsFt(rwy.th, rwy.up, wing).crossFt;
      wing.formation.trailKias = Math.min(lead.iasKt ?? FORMATION_DEFAULTS.gulapKias, FORMATION_DEFAULTS.gulapKias);
      wing.formation.trailAltFt = wing.alt;
    }
    decoupleFormation(lead, { splitAtT: ctx.t });
    if (lead.formation) {
      lead.formation.splitDone = true;
      lead.formation.gulapDone = true;
    }
    if (wing?.formation) {
      wing.formation.splitDone = true;
      wing.formation.gulapDone = true;
    }
    if (mode === 'gulap_closed') {
      triggerGulapClosedPullUp(lead, { skipClearedRadio: alreadyCleared });
    } else if (lead && lead.active && !lead.landed && !lead.taxi) {
      // D-03: level at the active pattern's own height (4,500 ft on M3·F3), not the Published 3,500 ft.
      const pat = ctx.patternFor(lead, true) ?? ctx.routeById('PAT1');
      const levelAltFt = pat && isHarvardRoute(pat) ? (harvardFor(pat).values.patternAltFt ?? PATTERN_ALT_FT) : PATTERN_ALT_FT;
      ctx.startRunwayPass(lead, FLOWN_ID.LOW_APPROACH, 'GULAP pull-up', { sideFt: 0, levelAltFt, holdKias: null });
      lead.command = null;
    }
    if (wing && wing.active && !wing.landed && !wing.taxi && wing.formation) {
      delete wing.flown;
      wing.command = null;
      wing.formation.pendingPullUp = true;
      wing.formation.pullUpAtT = ctx.t + (wing.formation.trailSec ?? FORMATION_DEFAULTS.trailSec);
    }
  }

  function stepGulapTrailStraight(wing, wind, rwy) {
    if (!rwy?.th || !rwy?.up) return;
    const f = wing.formation ?? {};
    const minAlt = FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt;
    // Own height at the split (never climb into Lead's belly), never below the 300 ft AGL GULAP floor.
    const targetAlt = Math.max(minAlt, Number.isFinite(f.trailAltFt) ? f.trailAltFt : THRESHOLD_DATA_ELEV_FT + FORMATION_DEFAULTS.gulapTargetAglFt);
    // Lead's IAS at the split, capped at 251 KIAS: #2 never accelerates into a Lead that bleeds speed in its zoom.
    const targetKias = Number.isFinite(f.trailKias) ? f.trailKias : FORMATION_DEFAULTS.gulapKias;
    const curIas = wing.iasKt ?? targetKias;
    const iasStep = Math.max(-10 * STEP_SEC, Math.min(10 * STEP_SEC, targetKias - curIas));
    const nextIas = curIas + iasStep;
    const curAlt = Math.max(minAlt, wing.alt ?? targetAlt);
    // Vertical: braking-limited climb toward the target height, changed by no more than 0.5 G per step (TR-281 routine
    // pull), and never above the existing 15 ft/s slew.
    const altErr = targetAlt - curAlt;
    const vMax = Math.min(15, Math.sqrt(2 * 0.4 * G_FTPS2 * Math.abs(altErr)), Math.abs(altErr) / 1.5);
    const wantClimb = Math.sign(altErr) * vMax;
    const prevClimb = Number.isFinite(wing.climbFtps) ? wing.climbFtps : 0;
    const dvMax = 0.5 * G_FTPS2 * STEP_SEC;
    const climb = prevClimb + Math.max(-dvMax, Math.min(dvMax, wantClimb - prevClimb));
    const nextAlt = Math.max(minAlt, curAlt + climb * STEP_SEC);
    const curBank = wing.bankDeg ?? 0;
    const bankStep = Math.max(-30 * STEP_SEC, Math.min(30 * STEP_SEC, -curBank));
    const nextBank = curBank + bankStep;
    // #2's own line: the centreline shifted by its signed cross-track at the split. legOffsetsFt's crossFt = dx*uy - dy*ux
    // (core/geo.js), so the right-hand normal is (uy, -ux). Lead pulls up on the centreline; #2 never steers onto it.
    const ux = (rwy.up.x - rwy.th.x) / rwy.len, uy = (rwy.up.y - rwy.th.y) / rwy.len;
    const c = Number.isFinite(f.trailCrossFt) ? f.trailCrossFt : 0;
    const ownLine = lineOf({ x: rwy.th.x + c * uy, y: rwy.th.y - c * ux }, { x: rwy.up.x + c * uy, y: rwy.up.y - c * ux });
    const desiredTrk = trackForLine(ownLine, wing, HOLD_RADIUS_FT);
    const tasKt = iasToTasKt(nextIas, nextAlt);
    const curHdg = wing.headingDeg ?? desiredTrk;
    const wtGoal = windTriangle(desiredTrk, tasKt, wind.windFromDeg, wind.windKt);
    const hdgErr = wrapDeg180(wtGoal.headingDeg - curHdg);
    const nextHdg = wrapDeg360(curHdg + Math.max(-15 * STEP_SEC, Math.min(15 * STEP_SEC, hdgErr)));
    const hdgRad = degToRad(nextHdg);
    const tasFtps = ktToFtps(tasKt);
    const wv = windVectorFtps(wind.windFromDeg, wind.windKt);
    const rawVx = tasFtps * Math.sin(hdgRad) + wv.x;
    const rawVy = tasFtps * Math.cos(hdgRad) + wv.y;
    const rawGsFtps = Math.hypot(rawVx, rawVy);
    const minGsFtps = ktToFtps(50);
    const gsFtps = Math.max(minGsFtps, rawGsFtps);
    const scale = rawGsFtps > 1e-6 ? gsFtps / rawGsFtps : 0;
    const vx = rawGsFtps > 1e-6 ? rawVx * scale : gsFtps * Math.sin(degToRad(desiredTrk));
    const vy = rawGsFtps > 1e-6 ? rawVy * scale : gsFtps * Math.cos(degToRad(desiredTrk));
    const trkDeg = compassDegFromVector(vx, vy);
    const gsKt = gsFtps / ktToFtps(1);
    wing.x += vx * STEP_SEC;
    wing.y += vy * STEP_SEC;
    wing.alt = nextAlt;
    wing.iasKt = nextIas;
    wing.gsKt = gsKt;
    wing.groundSpeedKt = gsKt;
    wing.headingDeg = nextHdg;
    wing.trackDeg = trkDeg;
    wing.crabDeg = wrapDeg180(nextHdg - trkDeg);
    wing.bankDeg = nextBank;
    wing.climbFtps = (nextAlt - curAlt) / STEP_SEC;
    wing.phase = 'gulap';
    wing.tag = 'gulap';
    wing.config = CONFIG.clean;
  }

  function formationAfterStepTick(wind, preStepLeadMap = null) {
    const rwy = ctx.circuitRunway();
    const ux = rwy ? (rwy.up.x - rwy.th.x) / rwy.len : 0;
    const uy = rwy ? (rwy.up.y - rwy.th.y) / rwy.len : 0;
    const rwyTrack = rwy ? compassDegFromVector(ux, uy) : RUNWAY_29L_HDG_DEG;
    const fEnv = formationEnv();
    const opt = ctx.routeOptions();

    // 0. Advance Lead aircraft driven by Formation Sim stepLead (coupled route/manoeuvre, climb-out, or post-T&G rejoin; TR-272/TR-274).
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (!a.active || ctx.t < a.startsAt) continue;
      if (a.formPhys?.kind === 'coupled_lead' && !isCoupledLeadPhysicsEligible(a)) {
        delete a.formPhys;
        continue;
      }
      if (a.formPhys?.kind === 'coupled_climb_lead') {
        const res = stepCoupledClimbLeadPhysics(a, rwy, fEnv, STEP_SEC);
        ctx.recordTrail(a);
        if (res.done) {
          const prevSt = a.formPhys?.leadSt ?? null;
          const prevShift = a.formPhys?.windShift ?? null;
          const pat = ctx.patternFor(a, true) ?? ctx.routeById('PAT1');
          if (a.formation) a.formation.mode = ctx.onSiPattern(a) ? 'si_wing_landing' : 'ohb_stream';
          const partner = formationPartner(a);
          if (partner?.formation) partner.formation.mode = a.formation?.mode ?? 'ohb_stream';
          if (pat) {
            a.routeId = pat.id;
            const joinFt = closestDistFt(pat, a, opt, {
              byHeight: true,
              phases: ['climb', 'crosswind', 'outer_downwind'],
              trackDeg: a.trackDeg ?? a.headingDeg,
            });
            a.distFt = joinFt;
            a.lastLap = 0;
            a.phase = posOnRoute(pat, joinFt, opt).phase || 'crosswind';
            if (isCoupledLeadPhysicsEligible(a) && prevSt) {
              initCoupledLeadPhysics(a, pat, rwy, fEnv, opt, { leadSt: prevSt, windShift: prevShift });
            } else {
              delete a.formPhys;
              startJoin(a, pat, joinFt, wind, opt);
            }
          } else {
            delete a.formPhys;
          }
        }
        continue;
      }
      if (a.formPhys?.kind === 'rejoin_lead') {
        const partner = formationPartner(a);
        const res = stepRejoinLeadPhysics(a, partner, rwy, fEnv, STEP_SEC);
        ctx.recordTrail(a);
        if (res.done) {
          const prevSt = a.formPhys?.leadSt ?? null;
          const prevShift = a.formPhys?.windShift ?? null;
          const pat = ctx.patternFor(a, true) ?? ctx.routeById('PAT1');
          const nextMode = ctx.onSiPattern(a) ? 'si_wing_landing' : 'ohb_stream';
          if (a.formation) {
            a.formation.mode = nextMode;
            a.formation.splitDone = false;
            a.formation.flight90Done = false;
          }
          if (partner?.formation) {
            partner.formation.mode = nextMode;
            partner.formation.splitDone = false;
            partner.formation.flight90Done = false;
            // TR-284 G-05: if #2 is within 250 ft (est.) finishing station change by the 5 NM cap, finish coupling smoothly;
            // otherwise decouple cleanly and join any off-rail #2 back onto PAT1 so timeout never orphans or snaps #2.
            const wingAlreadyCoupled = Boolean(partner.formation.coupled && partner.formation.phase === 'coupled');
            const wingCloseEnough = Boolean(
              partner.formPhys?.kind === 'rejoin_wing' && partner.formPhys.wing
              && Number.isFinite(partner.x) && Number.isFinite(partner.y)
              && Math.hypot(partner.x - a.x, partner.y - a.y, (partner.alt ?? a.alt) - a.alt) <= 250,
            );
            if (wingCloseEnough) {
              partner.formPhys.kind = 'close';
              partner.formation.coupled = true;
              partner.formation.phase = 'coupled';
              if (a.formation) {
                a.formation.coupled = true;
                a.formation.phase = 'coupled';
              }
            } else if (!wingAlreadyCoupled) {
              const partnerWasOffRail = partner.formPhys?.kind === 'rejoin_wing';
              decoupleFormation(a, { splitCleared: true, keepSplitTime: true });
              if (partnerWasOffRail && partner.active && !partner.landed && !partner.taxi && !partner.ground && pat && Number.isFinite(partner.x) && Number.isFinite(partner.y)) {
                partner.routeId = pat.id;
                const pJoinFt = closestDistFt(pat, partner, opt, {
                  byHeight: true,
                  phases: ['outer_downwind', 'crosswind', 'initial'],
                  trackDeg: partner.trackDeg ?? partner.headingDeg,
                });
                startJoin(partner, pat, pJoinFt, wind, opt);
                partner.lastLap = 0;
                partner.phase = posOnRoute(pat, partner.distFt, opt).phase || 'outer_downwind';
              }
            }
          } else if (a.formation && !a.formation.coupled) {
            decoupleFormation(a, { splitCleared: true, keepSplitTime: true });
          }
          if (pat) {
            a.routeId = pat.id;
            const joinFt = closestDistFt(pat, a, opt, {
              byHeight: true,
              phases: ['outer_downwind', 'initial'],
              trackDeg: a.trackDeg ?? a.headingDeg,
            });
            a.distFt = joinFt;
            a.lastLap = 0;
            a.phase = posOnRoute(pat, joinFt, opt).phase || 'outer_downwind';
            if (isCoupledLeadPhysicsEligible(a) && prevSt) {
              initCoupledLeadPhysics(a, pat, rwy, fEnv, opt, { leadSt: prevSt, windShift: prevShift });
            } else {
              delete a.formPhys;
              startJoin(a, pat, joinFt, wind, opt);
            }
          } else {
            delete a.formPhys;
          }
        }
        continue;
      }
      if (a.formPhys?.kind === 'coupled_lead') {
        const route = ctx.routeOf(a);
        const beforeDist = a.distFt;
        const hadFlown = Boolean(a.flown);
        const prevPhase = a.phase;
        const res = stepCoupledLeadPhysics(a, route, rwy, fEnv, opt, STEP_SEC);
        if (a.pilot?.spacingDrawn && (a.phase === 'break' || (a.phase === 'downwind' && prevPhase !== 'downwind'))) {
          clearSpacingPassDraws(a.pilot);
        }
        if (a.pilot && (a.phase === 'climb' || a.phase === 'climb_out' || a.phase === 'crosswind' || a.phase === 'outer_downwind'
          || a.phase === 'go_around' || a.phase === 'breakout' || a.phase === 'closed_pattern' || a.phase === 'touch_and_go')) {
          advancePilotLap(a.pilot);
        }
        if (res.isFlown && res.reachedEnd) a.goAroundDone = true;
        ctx.flownEnded(a);
        if (a.formPhys?.kind === 'coupled_lead' && a.joinOffset) delete a.joinOffset;
        if (route && !hadFlown && !a.flown && !a.pfl?.endedThisStep) {
          if (route.kind === 'pattern' && a.distFt >= beforeDist) {
            ctx.checkDecisions(a, beforeDist, a.distFt);
          }
          if (a.active && !a.landed && !a.taxi && res.reachedEnd && !isClosedRoute(route)) {
            ctx.handleRouteEnd(a, Math.max(0, a.distFt - res.routeLen));
            if (a.formPhys?.kind === 'coupled_lead' && a.joinOffset) delete a.joinOffset;
          } else if (a.active && !a.landed && !a.taxi) {
            if (ctx.joinWhenAligned(a, route, opt) && a.formPhys?.kind === 'coupled_lead') {
              delete a.joinOffset;
            }
          }
        }
        if (a.pfl) delete a.pfl.endedThisStep;
        ctx.recordTrail(a);
        continue;
      }
    }

    // 1. Evaluate non-splitting coupled Lead recovery transitions (GULAP 10->7 DME break-off / 5 DME offset / dep climb-out, SI wing-landing xwind gate).
    //    Decoupling split triggers (OHB break split & GULAP Closed midfield split) run in Section 2b AFTER #2 steps synchronously to t + dt.
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      const f = a.formation;
      if (!f?.coupled || f.role !== 'lead' || !a.active || ctx.t < a.startsAt) continue;
      const partner = formationPartner(a);
      // A GULAP flight still together and going round the box (a move-over or a breakout took it past its split) is an overhead
      // 2-ship from here on, so it splits at the break. Left as a GULAP, #2 followed Lead round the final turn.
      if ((f.mode === 'gulap' || f.mode === 'gulap_closed') && !f.splitDone && !f.gulapExtending
        && (a.phase === 'crosswind' || a.phase === 'outer_downwind' || a.phase === 'initial')) {
        f.mode = 'ohb_stream';
        if (partner?.formation) partner.formation.mode = 'ohb_stream';
      }
      if ((f.mode === 'gulap' || f.mode === 'gulap_closed') && !f.splitDone && rwy && Number.isFinite(a.x) && Number.isFinite(a.y)) {
        const frame = runwayFrameFt(a.x, a.y, rwy.th, ux, uy);
        const dmeNm = dmeFromThresholdNm(a.x, a.y);

        // WFO:S2.406 para 3 (TR-271): 10->7 DME break-off to coupled ohb_stream via ENT1 when an active PFL is inside High Key.
        if (!f.gulapBrokeOff && !f.gulapCleared && dmeNm >= FORMATION_DEFAULTS.gulapBreakOffMinDmeNm && setup.proceduresOnly !== true) {
          const pflCheck = hasPflInsideHighKey(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'pfl'));
          if (pflCheck.active) {
            f.gulapBrokeOff = true;
            f.mode = 'ohb_stream';
            if (partner?.formation) {
              partner.formation.gulapBrokeOff = true;
              partner.formation.mode = 'ohb_stream';
            }
            const ent1 = ctx.routeById('ENT1');
            const rejoin = ent1 ?? ENT1_ROUTE;
            const pat1 = ctx.routeById('PAT1');
            const hBreakoutAltFt = pat1 && isHarvardRoute(pat1)
              ? (harvardFor(pat1).numbers.breakoutAltFt ?? BREAKOUT_NUMBERS.altFt)
              : BREAKOUT_NUMBERS.altFt;
            const boNums = hBreakoutAltFt !== BREAKOUT_NUMBERS.altFt ? { altFt: hBreakoutAltFt } : undefined;
            const pts = buildBreakout(ctx.stateOf(a), ctx.windNow(), rejoin, gateLegOf(rejoin), ctx.closedBankOf(a), null, boNums);
            ctx.beginManoeuvre(a, FLOWN_ID.BREAKOUT, 'GULAP break-off to OHB', pts, {
              then: ent1 ? 'join' : null,
              joinId: ent1?.id ?? null,
              phase: 'breakout',
              gulapBreakOff: true,
            });
            ctx.setDeconflictTag(a, {
              move: 'breakout',
              layer: 'tower',
              rule: 'tower break off GULAP for PFL traffic',
              with: pflCheck.pfl?.id ?? null,
            });
            if (ctx.annexJRadioActive()) {
              ctx.resetPerLapRadioFlags(a);
              ctx.emitAnnexJExchange(formatGulapBreakOffExchange({
                id: `${a.id} flight`,
                reason: 'PFL traffic',
                proceduresOnly: false,
              }), a);
            }
            hotSpotLog?.onTowerDecision?.(ctx.t, a, pflCheck.pfl, {
              decision: 'tower_gulap_breakoff',
              minGapFt: pflCheck.pfl && Number.isFinite(pflCheck.pfl.x) && Number.isFinite(pflCheck.pfl.y)
                ? Math.round(Math.hypot(a.x - pflCheck.pfl.x, a.y - pflCheck.pfl.y))
                : null,
              conflictSource: 'pfl_inside_high_key',
            });
            continue;
          }
        }

        // Headless/radio-off fallback: mark GULAP cleared at 5 DME so priority & midfield/exit gates stay active.
        if (!f.gulapCleared && !f.gulapBrokeOff && frame.alongFt >= -FORMATION_DEFAULTS.gulapClearDmeNm * FT_PER_NM && frame.alongFt <= 0) {
          f.gulapCleared = true;
        }

        // Apply 5 DME Tower lateral offset (+/-897 ft) once inside 2.0 NM, staying clean at 2,200 ft / 251 KIAS.
        const offSideFt = f.gulapOffsetSideFt ?? 0;
        if (offSideFt !== 0 && !f.gulapLowStarted && !a.flown && !a.taxi
          && frame.alongFt >= -2.0 * FT_PER_NM && frame.alongFt <= 0) {
          f.gulapLowStarted = true;
          a.intent = 'touch_and_go';
          ctx.startMoveOver(a, offSideFt, {
            levelAltFt: THRESHOLD_DATA_ELEV_FT + FORMATION_DEFAULTS.gulapTargetAglFt,
            holdKias: FORMATION_DEFAULTS.gulapKias,
            gulapClean: true,
          });
          a.command = null;
        }

        // Keep clean configuration and >= 300 ft AGL (2,200 ft MSL) floor along runway corridor.
        if (frame.alongFt >= -1500 && frame.alongFt <= rwy.len + 1500) {
          a.alt = Math.max(FIELD_ELEV_FT + FORMATION_DEFAULTS.gulapMinAglFt, a.alt ?? FIELD_ELEV_FT);
          a.config = CONFIG.clean;
        }

        const isCenterlineGulapClosed = f.mode === 'gulap_closed' && offSideFt === 0;
        if (!isCenterlineGulapClosed && !f.gulapDone && frame.alongFt >= rwy.len - 200 && Math.abs(frame.acrossFt) < 1200) {
          // Non-closed GULAP (or offset GULAP): stay COUPLED past departure end, transition to ohb_stream, climb to 3,500 ft / 220 KIAS around PAT1.
          f.mode = 'ohb_stream';
          if (partner?.formation) partner.formation.mode = 'ohb_stream';
          if (!a.flown) {
            ctx.startRunwayPass(a, FLOWN_ID.LOW_APPROACH, 'GULAP climb-out', {
              sideFt: offSideFt,
              levelAltFt: null,
              holdKias: null,
            });
            a.command = null;
          }
          continue;
        }
      } else if (f.mode === 'si_wing_landing' && !a.taxi && !a.landed && rwy && Number.isFinite(a.x) && Number.isFinite(a.y)) {
        // CFFTS Ch 8 para 1c (p. 96) + the owner's ruling (TR-271): > 15 kt dry crosswind -> coupled 200 ft AGL low approach -> ohb_stream.
        const xwindExceeded = isWingLandingXwindExceeded(setup.windFromDeg ?? 360, setup.windKt ?? 0, rwyTrack);
        f.xwindLowApproach = xwindExceeded;
        if (partner?.formation) partner.formation.xwindLowApproach = xwindExceeded;
        const frame = runwayFrameFt(a.x, a.y, rwy.th, ux, uy);
        if (xwindExceeded && !a.flown && !a.taxi
          && frame.alongFt >= -3600 && frame.alongFt <= rwy.len * 0.5
          && (a.alt ?? 9999) <= THRESHOLD_DATA_ELEV_FT + 330) {
          a.intent = 'touch_and_go';
          if (partner) partner.intent = 'touch_and_go';
          ctx.startLowApproach(a, 0, { levelAltFt: THRESHOLD_DATA_ELEV_FT + 200 });
          a.command = null;
          f.mode = 'ohb_stream';
          f.xwindLowApproach = false;
          if (partner?.formation) {
            partner.formation.mode = 'ohb_stream';
            partner.formation.xwindLowApproach = false;
          }
          continue;
        }
        if (a.formPhys?.kind !== 'coupled_lead') {
          const moveId = flownOf(a, 'move')?.route?.id;
          const blend = (moveId === FLOWN_ID.MOVE_OVER || moveId === FLOWN_ID.LOW_APPROACH || moveId === FLOWN_ID.GO_AROUND || xwindExceeded)
            ? { landBlend: 0, leadLatTargetFt: 0, wingLatTargetFt: 0 }
            : computeWingLandingBlend(a, f, rwy);
          const prevLat = Number.isFinite(f.prevAppliedLeadLatFt) ? f.prevAppliedLeadLatFt : (f.appliedLeadLatFt ?? 0);
          const maxDrift = 10 * STEP_SEC;
          const nextLat = prevLat + Math.max(-maxDrift, Math.min(maxDrift, blend.leadLatTargetFt - prevLat));
          const rnx = uy, rny = -ux;
          a.x += rnx * nextLat;
          a.y += rny * nextLat;
          f.appliedLeadLatFt = nextLat;
          f.prevAppliedLeadLatFt = nextLat;
        }
      }
    }

    // 2. Step coupled wingmen + post-T&G rejoining wingmen + orphan guard + 3.0 s GULAP post-split straight trail
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const w = ctx.aircraft[i];
      const f = w.formation;
      if (!f || f.role !== 'wing') continue;
      if (f.coupled && w.active && ctx.t >= w.startsAt) {
        const lead = formationPartner(w);
        // TR-272 (Branch 6): coupled flights manoeuvre as one unit for external-traffic breakouts/go-arounds/fly-throughs;
        // only orphan #2 if Lead is gone, ejected, PFL/engine-failed, or landed on a non-wing-landing mode.
        const leadInvalid = !lead || !lead.active || lead.status === 'ejected' || lead.status === 'done'
          || (lead.landed && f.mode !== 'si_wing_landing')
          || lead.engineFailed || Boolean(flownOf(lead, 'pfl')) || Boolean(flownOf(lead, 'high_key'));
        if (leadInvalid) {
          handOffOrphanWingman(w, lead);
        } else if (w.taxi) {
          if (f.skipTaxiTickOnce) f.skipTaxiTickOnce = false;
          else ctx.taxiTick(w);
          ctx.recordTrail(w);
        } else {
          const res = stepCoupledWingmanPhysics(lead, w, rwy, fEnv, STEP_SEC, preStepLeadMap?.get(lead.id) ?? null);
          if (res.touchedDown) {
            ctx.recordLanding(w, true);
            ctx.landForTheStop(w);
          }
          ctx.recordTrail(w);
        }
      } else if ((f.phase === 'rejoining' || f.phase === 'station_change') && !f.coupled && w.active && !w.landed && !w.taxi && !w.ground && ctx.t >= w.startsAt) {
        const lead = formationPartner(w);
        const leadCanRejoin = Boolean(lead && lead.active && !lead.landed && !lead.taxi && lead.status !== 'ejected' && !lead.engineFailed && !flownOf(lead, 'pfl'));
        if (!leadCanRejoin) {
          decoupleFormation(w, { splitCleared: true });
          continue;
        }
        const wingFrame = rwy && Number.isFinite(w.x) && Number.isFinite(w.y) ? runwayFrameFt(w.x, w.y, rwy.th, ux, uy) : null;
        // Latch tgDone if #2 flew a post-split runway pass / go-around over or past the threshold (>= 15 s est. after split).
        if (!f.tgDone && wingFrame && wingFrame.alongFt >= 0
          && (w.phase === 'go_around' || w.phase === 'climb' || w.phase === 'climb_out')
          && (!Number.isFinite(f.splitAtT) || (ctx.t - f.splitAtT) >= 15)) {
          f.tgDone = true;
        }
        const wingPastTg = Boolean(
          w.formPhys?.kind === 'rejoin_wing'
          || (f.tgDone && (
            w.phase === 'climb'
            || w.phase === 'climb_out'
            || w.phase === 'go_around'
            || w.phase === 'crosswind'
            || w.phase === 'outer_downwind'
            || ((w.alt ?? FIELD_ELEV_FT) - FIELD_ELEV_FT >= FORMATION_DEFAULTS.rejoinWingMinAglFt && (w.climbFtps ?? 0) >= 0 && lead.formPhys?.kind === 'rejoin_lead')
          )),
        );
        if (wingPastTg) {
          const res = stepRejoinWingmanPhysics(lead, w, rwy, fEnv, STEP_SEC, preStepLeadMap?.get(lead.id) ?? null);
          if (res.active) {
            delete w.flown;
            delete w.joinOffset;
            delete w.sideStep;
            ctx.clearDeconflictTag(w);
            w.command = null;
            ctx.recordTrail(w);
          }
        }
      } else if (f.pendingPullUp && !f.coupled && w.active && ctx.t >= w.startsAt) {
        if (ctx.t < (f.pullUpAtT ?? -1)) {
          stepGulapTrailStraight(w, wind, rwy);
          ctx.recordTrail(w);
        } else {
          f.pendingPullUp = false;
          if (f.mode === 'gulap_closed') {
            triggerGulapClosedPullUp(w, { skipClearedRadio: true });
          } else {
            const lead = formationPartner(w);
            ctx.startDepartureLevelHold(w, lead, { holdKias: 112, holdSec: 10 });
            w.command = null;
          }
          ctx.recordTrail(w);
        }
      }

      // 3. Clear stale split_sequence -> 'solo' when the pair can no longer rejoin (full-stop/taxi/ejected/breakout or
      // > 150 s est.), and clear post-split protection once horizontal divergence reaches 1,500 ft or split grace elapses (TR-272, TR-284).
      if (!f.coupled && f.phase === 'split_sequence') {
        const lead = formationPartner(w);
        const pairEnded = !lead || !lead.active || lead.landed || lead.taxi || lead.status === 'ejected' || lead.engineFailed || Boolean(flownOf(lead, 'pfl'))
          || !w.active || w.landed || w.taxi || w.engineFailed || Boolean(flownOf(w, 'pfl'));
        const brokeOut = flownOf(w, 'move')?.route?.id === FLOWN_ID.BREAKOUT || Boolean(lead && flownOf(lead, 'move')?.route?.id === FLOWN_ID.BREAKOUT);
        const staleSplit = Number.isFinite(f.splitAtT) && f.splitAtT >= 0 && (ctx.t - f.splitAtT) > 150;
        if (pairEnded || brokeOut || staleSplit) {
          f.phase = 'solo';
          if (lead?.formation && lead.formation.phase === 'split_sequence') lead.formation.phase = 'solo';
        }
      }
      if (!f.coupled && !f.splitCleared && f.phase !== 'split_sequence' && f.phase !== 'rejoining' && f.phase !== 'station_change' && Number.isFinite(f.splitAtT) && f.splitAtT >= 0) {
        const lead = formationPartner(w);
        const isTaxiSplit = f.mode === 'si_wing_landing' && Boolean(w.taxi || lead?.taxi);
        const graceSec = isTaxiSplit ? 0 : FORMATION_DEFAULTS.splitGraceSec;
        const sep = lead && Number.isFinite(lead.x) && Number.isFinite(w.x) ? Math.hypot(lead.x - w.x, lead.y - w.y) : Infinity;
        if (sep >= FORMATION_DEFAULTS.splitClearLatFt || (ctx.t - f.splitAtT) > graceSec) {
          f.splitCleared = true;
          if (lead?.formation) lead.formation.splitCleared = true;
        }
      }
    }

    // 2b. Execute decoupling split triggers AFTER coupled #2 has stepped synchronously to t + dt (TR-274):
    //     both Lead and #2 are at t + dt, wings level in exact right echelon when OHB break or GULAP midfield split fires.
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      const f = a.formation;
      if (!f?.coupled || f.role !== 'lead' || !a.active || ctx.t < a.startsAt || f.splitDone) continue;
      const partner = formationPartner(a);
      if (f.mode === 'ohb_stream') {
        if (a.phase === 'break' || a.phase === 'downwind') {
          triggerOhbStreamSplit(a, partner);
        }
      } else if (f.mode === 'gulap_closed' && !f.gulapDone && (f.gulapOffsetSideFt ?? 0) === 0 && rwy && Number.isFinite(a.x) && Number.isFinite(a.y)) {
        if (f.gulapExtending) {
          gulapExtendTick(a, partner);
          continue;
        }
        const frame = runwayFrameFt(a.x, a.y, rwy.th, ux, uy);
        const hdgOff = Math.abs(wrapDeg180((a.trackDeg ?? a.headingDeg ?? rwyTrack) - rwyTrack));
        // P3 §3.5 (TR-284): a Lead on a flown move (move-over, breakout) or offset from the centreline never starts the
        // split, so #2's trail line starts from a clean echelon picture. 350 ft is an estimate (frame.acrossFt is absolute).
        if (!a.flown && frame.acrossFt < 350 && frame.alongFt >= FORMATION_DEFAULTS.gulapSplitAlongFt && hdgOff < 45) {
          triggerGulapSplit(a, partner);
        }
      }
    }
  }

  /** True for a formation ship flown off-rail by Formation Sim physics, whose routeId/distFt are not where it is. */
  function isFreeFlyingFormPhys(a) {
    const k = a?.formPhys?.kind;
    return k === 'rejoin_lead' || k === 'coupled_climb_lead' || k === 'rejoin_wing' || Boolean(a?.formation?.pendingPullUp);
  }

  /**
   * Spawns a coupled 2-ship CT-156 Harvard recovery formation (`TR-268`, Spec 4.23):
   * `'ohb_stream'` (SMM 12.33 pp. 220-221), `'gulap'`, `'gulap_closed'` (WFO:S2.406 / Annex J pp. J-4-J-5),
   * or `'si_wing_landing'` (Annex J p. J-6). CT-156 Harvard only (`RangeError` for non-CT-156).
   * Returns `{ leadId, wingId, flightId }`.
   */
  function spawnTwoShip({ mode, milesBack, delaySec = 0, intent, leadId, wingId, type } = {}) {
    ctx.settle();
    if (type !== undefined && type !== 'CT-156') {
      throw new RangeError(`2-ship formation recoveries are flown by the CT-156 Harvard only, not a ${type}`);
    }
    if (!FORMATION_MODES.includes(mode)) {
      throw new RangeError(`unknown 2-ship formation mode ${mode}`);
    }
    if (!Number.isFinite(delaySec) || delaySec < 0) {
      throw new RangeError(`the delay must be a number of seconds from 0, not ${delaySec}`);
    }
    const isGulap = mode === 'gulap' || mode === 'gulap_closed';
    const routeId = mode === 'ohb_stream' ? 'ENT1' : (isGulap ? 'ENT_GULAP' : 'ENT2');
    const route = ctx.routeById(routeId);
    if (!route && !setup.routes.length) throw new RangeError(NO_ROUTES);
    if (!route) throw new RangeError(`unknown route ${routeId}`);
    if (milesBack !== undefined && (!Number.isFinite(milesBack) || milesBack < 0)) {
      throw new RangeError(`the distance back must be a number of miles from 0, not ${milesBack}`);
    }
    const routeLenFt = pointDistFt(route, Math.max(0, route.points.length - 1), ctx.routeOptions());
    const defaultMilesBack = isGulap ? 10 : 5;
    const effMiles = milesBack !== undefined ? milesBack : defaultMilesBack;
    // ENT_GULAP ends at Departure End (+rwyLenFt past threshold), whereas milesBack is DME from RWY 29L threshold.
    const rwyLenFt = isGulap ? (ctx.circuitRunway()?.len ?? 7250) : 0;
    const backFt = Math.min(routeLenFt, Math.max(0, rwyLenFt + effMiles * FT_PER_NM));
    const cleanIntent = (intent === 'full_stop' || intent === 'touch_and_go' || intent === 'go_around')
      ? intent
      : (mode === 'si_wing_landing' ? 'full_stop' : 'touch_and_go');

    const alloc = (leadId === undefined && wingId === undefined) ? allocateFlightCallsigns(ctx.inUse) : null;
    const nextUnusedExcept = (skipId) => {
      let n = 1;
      while ('A' + n === skipId || ctx.inUse('A' + n)) n++;
      return 'A' + n;
    };
    const leadCallsign = leadId !== undefined ? leadId : (alloc ? alloc.leadId : ctx.nextCallsign());
    if (ctx.inUse(leadCallsign)) throw new RangeError(`callsign ${leadCallsign} is in use`);
    const wingCallsign = wingId !== undefined ? wingId : (alloc ? alloc.wingId : nextUnusedExcept(leadCallsign));
    if (wingCallsign === leadCallsign || ctx.inUse(wingCallsign)) throw new RangeError(`callsign ${wingCallsign} is in use`);

    const flightId = `${leadCallsign}-${wingCallsign}@${ctx.steps}`;
    const common = {
      flightId,
      flightCallsign: `${leadCallsign} flight`,
      mode,
      phase: 'coupled',
      rejoinPhase: 'coupled',
      coupled: true,
      side: FORMATION_DEFAULTS.side,
      stationSide: FORMATION_DEFAULTS.side,
      spacingFt: FORMATION_DEFAULTS.spacingFt,
      staggerFt: FORMATION_DEFAULTS.wingLandStaggerFt,
      trailSec: FORMATION_DEFAULTS.trailSec,
      leadLatOffFt: mode === 'si_wing_landing' ? -FORMATION_DEFAULTS.wingLandHalfWidthFt : 0,
      wingLatOffFt: mode === 'si_wing_landing' ? FORMATION_DEFAULTS.wingLandHalfWidthFt : 0,
      splitAtT: -1,
      decoupledAtT: -1,
      pendingSplit: false,
      splitDone: false,
      splitCleared: false,
      wingLandingRollout: false,
      gulap10Called: false,
      gulap5Called: false,
      gulapCleared: false,
      gulapBrokeOff: false,
      gulapOffsetSideFt: 0,
      xwindLowApproach: false,
      flight90Done: false,
      torquePct: null,
      actualG: 1,
      boards: false,
      sep3dFt: FORMATION_DEFAULTS.spacingFt,
    };
    const leadRec = ctx.baseOf(ctx.makeAircraft({
      id: leadCallsign,
      type: 'CT-156',
      routeId: route.id,
      startIndex: 0,
      startsAt: ctx.t + delaySec,
      intent: cleanIntent,
      backFt,
      formation: {
        ...common,
        role: 'lead',
        partnerId: wingCallsign,
        appliedLeadLatFt: 0,
        prevAppliedLeadLatFt: 0,
        gulapLowStarted: false,
      },
    }));
    const wingRec = ctx.baseOf(ctx.makeAircraft({
      id: wingCallsign,
      type: 'CT-156',
      routeId: route.id,
      startIndex: 0,
      startsAt: ctx.t + delaySec,
      intent: cleanIntent,
      backFt,
      formation: {
        ...common,
        role: 'wing',
        partnerId: leadCallsign,
        pendingPullUp: false,
        pullUpAtT: -1,
        curFwdFt: -15.9,
        curLeftFt: -40.2,
        curAltFt: -3,
        velFwdFtps: 0,
        velLeftFtps: 0,
        velAltFtps: 0,
        fwdI: 0,
        latI: 0,
        altI: 0,
      },
    }));
    ctx.formationStats.formationPairCount++;
    if (mode === 'ohb_stream') ctx.formationStats.ohbStreamCount++;
    else if (mode === 'gulap') ctx.formationStats.gulapCount++;
    else if (mode === 'gulap_closed') ctx.formationStats.gulapClosedCount++;
    else if (mode === 'si_wing_landing') ctx.formationStats.siWingLandCount++;
    ctx.happen({ kind: 'spawn', rec: leadRec });
    ctx.happen({ kind: 'spawn', rec: wingRec });
    snapAllCoupledWingmen();
    return { leadId: leadCallsign, wingId: wingCallsign, flightId };
  }

  return {
    formationPartner, formationEnv, decoupleFormation, startPostTgFormationRejoin,
    isCoupledLeadPhysicsEligible, isCoupledLeadPhysicsActive, snapWingToLeadIfReady, snapAllCoupledWingmen,
    handOffOrphanWingman, triggerOhbStreamSplit, triggerGulapClosedPullUp, triggerGulapSplit,
    endGulapClosedUnable, gulapExtendTick, splitGulapNow, stepGulapTrailStraight,
    formationAfterStepTick, isFreeFlyingFormPhys, spawnTwoShip,
  };
}
