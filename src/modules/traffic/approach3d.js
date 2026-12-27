// Approach marks in the 3D view (the owner's ruling; TR-78), to show what the day's temperature does to the approach:
//  - the window: a gate ¾ NM back from the threshold on the 3° glide path, 2,100 to 2,200 ft MSL at Moose Jaw
//    (SMM 4.7 para 12), drawn as a see-through slice the aircraft fly through. It is
//    fixed at those true heights (TR-79), so aircraft flown on the altimeter pass it high on a hot day and low on a cold one;
//  - the altimeter's window (TR-81): a faint outline where the altimeter reads 2,100-2,200 ft today, red and above
//    the window on a hot day, blue and below it on a cold one, not drawn on a standard day; the gap is the training point;
//  - the 3° intercept point: where the straight-in, level at 2,700 ft on the altimeter, meets the 3° line to the
//    runway, a mark on the ground with a dotted line up to the intercept height (further back on a hot day);
//  - the selected aircraft's aim line: its velocity vector, in pink, out to where it meets the ground (the aim point).
// The window's width is not in the SMM: WINDOW_WIDTH_FT is an estimate for the picture.

import { THRESHOLD_29L, NUMBER_BASE_PAST_THRESHOLD_FT } from './airfield.js';
import { RANDOM } from './randomize.js';
import { trueAltFt, heightFactor, approachLine, interceptOutFt, DEFAULT_WINDOW_NM, DEFAULT_WINDOW_OUT_FT } from './weather.js';
import { KT_TO_FTPS, FT_PER_NM } from '../../core/units.js';
import { harvardFor } from './harvard-design.js';
import MOOSE_JAW from './data/moose-jaw.json' with { type: 'json' };

/** Formats a Window distance in NM cleanly (`0.75 NM`, `1.25 NM`, `0.625 NM`). */
export function formatWindowNm(nm) {
  if (!Number.isFinite(nm)) return `${DEFAULT_WINDOW_NM.toFixed(2)} NM`;
  return `${Math.abs(nm * 100 - Math.round(nm * 100)) < 0.05 ? nm.toFixed(2) : nm.toFixed(3)} NM`;
}

/** The window's true heights, ft MSL (SMM 4.7 para 12; fixed in true height, the owner's ruling). */
export const WINDOW_LOW_FT = 2100;
export const WINDOW_HIGH_FT = 2200;
/** The window's width across the centreline, ft: not in the SMM, an estimate (twice 29L's 150 ft width). */
export const WINDOW_WIDTH_FT = 300;
/** Zoomed out, the window grows with the drawn aircraft, but by no more than this, so its height still reads true-ish. */
const WINDOW_MAX_GROW = 3;
/** The aim line runs to the ground, or this far ahead when the aircraft is level or climbing, ft (an estimate: 2 NM). */
export const AIM_LINE_MAX_FT = 2 * FT_PER_NM;
/** ...and is drawn to the ground only when it meets it within this, ft (an estimate: 5 NM). */
export const AIM_GROUND_MAX_FT = 5 * FT_PER_NM;
const AIM_COLOR = 0xff4fd8;
const WINDOW_COLOR = 0x7dd3fc;
/** Brighter luminous ice-cyan outline & crisp outer edge for the 3D window box (the owner's ruling; TR-278, est.). */
const WINDOW_OUTLINE_COLOR = 0xd8f8ff;
const WINDOW_EDGE_COLOR = 0xf0fcff;
/** Physical width of the window's geometric border ribbon in feet, uniform on all four sides (TR-278, est.). */
const WINDOW_BORDER_FT = 5;
/** Inward edge fade distance as a fraction of window height (~28 ft on each side), leaving the middle clear (TR-278, est.). */
const WINDOW_FADE_BAND = 0.28;
/** Edge-vignette opacity at the outer rim fading inward to a nearly clear middle so Runway 29L reads through it (TR-278, est.). */
const WINDOW_EDGE_ALPHA = 0.48;
const WINDOW_CENTER_ALPHA = 0.025;
const INTERCEPT_COLOR = 0xfde047;
export const HOT_COLOR = 0xef4444;
export const COLD_COLOR = 0x3b82f6;
/** The altimeter's window is drawn only when it is at least this far from the window, ft (a standard day draws none). */
const GHOST_LEAST_SHIFT_FT = 1;

/**
 * Where the marks go today: { window: { x, y, lowFt, highFt, climbFt, outFt, windowNm }, intercept: { x, y, altFt, outFt }, ux, uy },
 * heights true MSL. `pattern` is Pattern 1's route (its point 12 is the window) or null.
 */
export function approachMarks(pattern) {
  const th = THRESHOLD_29L;
  const { ux, uy, windowOutFt: outFt, slope } = approachLine(pattern);
  // The window stays put at its true heights (the owner's ruling; TR-79): the aircraft, flown on the altimeter, pass
  // through it higher on a hot day and lower on a cold one.
  // A Harvard design that moves the window (TR-213) moves its point 12 along the same 3° line, so the box climbs or comes
  // down with it: the published 2,100-2,200 ft band, raised by how much higher point 12 now sits (the co-author's ruling).
  const climbFt = windowClimbFt(pattern?.points?.[12]?.alt);
  const snapped = Math.abs(outFt - DEFAULT_WINDOW_OUT_FT) < 10;
  const windowNm = snapped ? DEFAULT_WINDOW_NM : (outFt + NUMBER_BASE_PAST_THRESHOLD_FT) / FT_PER_NM;
  const win = { x: th.x + ux * outFt, y: th.y + uy * outFt, lowFt: WINDOW_LOW_FT + climbFt, highFt: WINDOW_HIGH_FT + climbFt, climbFt, outFt, windowNm };
  // The 3° line through the threshold (the sim's own: through the window on a standard day), and where it reaches the
  // straight-in's level height, taken at its true height today; the straight-in starts down there (TR-80).
  // The straight-in's level height is the Harvard design's (TR-213), 2,700 ft as built.
  const siAltFt = pattern ? harvardFor(pattern).values.straightInAltFt : RANDOM.straightInAltFt;
  const interceptOut = interceptOutFt(slope, siAltFt);
  const intercept = { x: th.x + ux * interceptOut, y: th.y + uy * interceptOut, altFt: trueAltFt(siAltFt), outFt: interceptOut };
  // Where the altimeter reads the window's heights today (the owner's ruling; TR-81).
  const shiftFt = trueAltFt(win.lowFt) - win.lowFt;
  const altimeter = Math.abs(shiftFt) < GHOST_LEAST_SHIFT_FT ? null
    : { lowFt: trueAltFt(win.lowFt), highFt: trueAltFt(win.highFt), shiftFt, hot: shiftFt > 0 };
  return { window: win, altimeter, intercept, ux, uy };
}

/** Pattern 1's window point as published (moose-jaw.json), the height the 2,100-2,200 ft band is drawn for. */
const PUBLISHED_WINDOW_ALT_FT = MOOSE_JAW.routes.find((r) => r.id === 'PAT1')?.points?.[12]?.alt ?? NaN;
/** How much higher than published a window point at `altFt` sits, ft (0 when either is unknown). */
function windowClimbFt(altFt) {
  return Number.isFinite(altFt) && Number.isFinite(PUBLISHED_WINDOW_ALT_FT) ? altFt - PUBLISHED_WINDOW_ALT_FT : 0;
}
/** A Grob window box closer than this to the Harvard's is not drawn: they are the same window, ft (an engineering choice). */
const SAME_WINDOW_FT = 150;

/**
 * The Grob's own window box (the co-author's ruling): at its design's window point (scene.grobWindow), its band raised as the Harvard's is, or
 * null when it sits on the Harvard's window. Heights on the altimeter, as `approachMarks`'s window.
 */
export function grobWindowMark(point, harvardWindow) {
  if (!point || !Number.isFinite(point.x + point.y)) return null;
  if (harvardWindow && Math.hypot(point.x - harvardWindow.x, point.y - harvardWindow.y) < SAME_WINDOW_FT) return null;
  const th = THRESHOLD_29L;
  const { ux, uy } = approachLine(null);
  const outFt = (point.x - th.x) * ux + (point.y - th.y) * uy;
  const snapped = Math.abs(outFt - DEFAULT_WINDOW_OUT_FT) < 10;
  const windowNm = snapped ? DEFAULT_WINDOW_NM : (outFt + NUMBER_BASE_PAST_THRESHOLD_FT) / FT_PER_NM;
  const climbFt = windowClimbFt(point.alt);
  return { x: point.x, y: point.y, lowFt: WINDOW_LOW_FT + climbFt, highFt: WINDOW_HIGH_FT + climbFt, outFt, windowNm };
}

/**
 * Faint published 0.75 NM baseline ghost Window reference whenever a custom design moves either the Harvard or Grob
 * Window (Branch 3; TR-284). Returns null when both sit on the published 0.75 NM CYMJ baseline.
 */
export function baselineWindowMark(harvardWindow, grobPoint = null) {
  const th = THRESHOLD_29L;
  const { ux, uy } = approachLine(null);
  const bx = th.x + ux * DEFAULT_WINDOW_OUT_FT;
  const by = th.y + uy * DEFAULT_WINDOW_OUT_FT;
  const harvardMoved = Boolean(harvardWindow && Number.isFinite(harvardWindow.x + harvardWindow.y))
    && Math.hypot(harvardWindow.x - bx, harvardWindow.y - by) >= SAME_WINDOW_FT;
  const hasGrob = Boolean(grobPoint && Number.isFinite(grobPoint.x + grobPoint.y));
  const grobMoved = hasGrob && Math.hypot(grobPoint.x - bx, grobPoint.y - by) >= SAME_WINDOW_FT;
  if (!harvardMoved && !grobMoved) return null;
  const occupiedByActive = !harvardMoved || (hasGrob && !grobMoved);
  return {
    x: bx,
    y: by,
    lowFt: WINDOW_LOW_FT,
    highFt: WINDOW_HIGH_FT,
    outFt: DEFAULT_WINDOW_OUT_FT,
    windowNm: DEFAULT_WINDOW_NM,
    harvardMoved,
    grobMoved,
    occupiedByActive,
  };
}

/**
 * Procedural edge-vignette alpha map for the 3D window pane (TR-278): stronger tint hugging all four edges
 * (`WINDOW_EDGE_ALPHA`) smoothly fading inward over `WINDOW_FADE_BAND` (aspect-compensated for the 300×100 ft window)
 * to a nearly clear middle (`WINDOW_CENTER_ALPHA`) so the runway reads cleanly through it. Returns null in headless Node.
 */
function createWindowPaneAlphaMap(THREE, doc = globalThis.document) {
  if (!doc?.createElement) return null;
  const w = 256;
  const h = 128;
  const canvas = doc.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const aspect = WINDOW_WIDTH_FT / (WINDOW_HIGH_FT - WINDOW_LOW_FT);
  for (let py = 0; py < h; py++) {
    const v = (py + 0.5) / h;
    const dy = Math.min(v, 1 - v);
    for (let px = 0; px < w; px++) {
      const u = (px + 0.5) / w;
      const dx = Math.min(u, 1 - u) * aspect;
      const d = Math.min(dx, dy);
      const t = Math.min(1, d / WINDOW_FADE_BAND);
      const s = t * t * (3 - 2 * t);
      const edge = Math.pow(1 - s, 1.8);
      const alpha = WINDOW_CENTER_ALPHA + (WINDOW_EDGE_ALPHA - WINDOW_CENTER_ALPHA) * edge;
      const vByte = Math.round(alpha * 255);
      const idx = (py * w + px) * 4;
      data[idx] = vByte;
      data[idx + 1] = vByte;
      data[idx + 2] = vByte;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Hollow geometric border frame in the X-Z plane (y = 0) with aspect-compensated inset so top/bottom and left/right
 * edges share the same physical width (`WINDOW_BORDER_FT`) when scaled to 300×100 ft (TR-278).
 */
function createWindowFrameGeometry(THREE) {
  const ix = 0.5 - WINDOW_BORDER_FT / WINDOW_WIDTH_FT;
  const iz = 0.5 - WINDOW_BORDER_FT / (WINDOW_HIGH_FT - WINDOW_LOW_FT);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    -0.5, 0, -0.5,  0.5, 0, -0.5,  0.5, 0, 0.5,  -0.5, 0, 0.5,
    -ix,  0, -iz,   ix,  0, -iz,   ix,  0, iz,   -ix,  0, iz,
  ], 3));
  geo.setIndex([
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ]);
  return geo;
}

/** The group of marks for `THREE`; posed by updateApproachMarks. */
export function createApproachMarks(THREE) {
  const root = new THREE.Group();
  root.frustumCulled = false;

  // The window: a unit square, scaled to the window and stood across the centreline.
  const windowTurn = new THREE.Group();
  const alphaMap = createWindowPaneAlphaMap(THREE);
  const pane = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({
      color: WINDOW_COLOR,
      ...(alphaMap ? { alphaMap, opacity: 1.0 } : { opacity: 0.08 }),
      transparent: true,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      depthWrite: false,
      fog: false,
    }),
  );
  pane.rotation.x = Math.PI / 2; // upright, facing along the approach
  pane.userData.windowPart = 'pane';
  const frameQuad = new THREE.Mesh(
    createWindowFrameGeometry(THREE),
    new THREE.MeshBasicMaterial({
      color: WINDOW_OUTLINE_COLOR,
      transparent: true,
      opacity: 0.98,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      depthWrite: false,
      fog: false,
    }),
  );
  frameQuad.userData.windowPart = 'frame';
  const frameGeometry = new THREE.BufferGeometry();
  frameGeometry.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5], 3));
  const frameLine = new THREE.LineLoop(frameGeometry, new THREE.LineBasicMaterial({ color: WINDOW_EDGE_COLOR, transparent: true, opacity: 0.95, fog: false }));
  frameLine.userData.windowPart = 'edge';
  const paneHolder = new THREE.Group();
  paneHolder.add(pane, frameQuad, frameLine);
  windowTurn.add(paneHolder);
  // The altimeter's window: the same frame, coloured hot or cold.
  const ghost = new THREE.LineLoop(frameGeometry, new THREE.LineBasicMaterial({ color: HOT_COLOR, transparent: true, opacity: 0.85, fog: false }));
  windowTurn.add(ghost);

  // The 3° intercept: a ring on the ground and a dotted line up to the intercept height.
  const ringPts = [];
  for (let i = 0; i < 32; i++) { const a = (i / 32) * Math.PI * 2; ringPts.push(Math.cos(a), Math.sin(a), 0); }
  const ringGeometry = new THREE.BufferGeometry();
  ringGeometry.setAttribute('position', new THREE.Float32BufferAttribute(ringPts, 3));
  const interceptRing = new THREE.LineLoop(ringGeometry, new THREE.LineBasicMaterial({ color: INTERCEPT_COLOR, fog: false }));
  interceptRing.scale.set(80, 80, 1);
  const poleGeometry = new THREE.BufferGeometry();
  poleGeometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 1], 3));
  const pole = new THREE.LineSegments(poleGeometry, new THREE.LineDashedMaterial({ color: INTERCEPT_COLOR, dashSize: 40, gapSize: 30, fog: false }));
  const interceptGroup = new THREE.Group();
  interceptGroup.add(interceptRing, pole);

  // The aim line: two points, rewritten each frame, and a ring where it meets the ground.
  const aimGeometry = new THREE.BufferGeometry();
  aimGeometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));
  const aim = new THREE.Line(aimGeometry, new THREE.LineBasicMaterial({ color: AIM_COLOR, fog: false }));
  aim.frustumCulled = false;
  const aimRing = new THREE.LineLoop(ringGeometry, new THREE.LineBasicMaterial({ color: AIM_COLOR, fog: false }));
  aimRing.scale.set(60, 60, 1);

  root.add(windowTurn, interceptGroup, aim, aimRing);
  root.userData = { windowTurn, paneHolder, ghost, interceptGroup, pole, aim, aimRing };
  return root;
}

/**
 * True 3D ground-relative velocity vector & aim point for an aircraft (TR-78; shared with the Cockpit & Chase HUD
 * Flight Path Marker in TR-280). Returns null when position is not finite.
 */
export function aimVectorOf(ac, floorFt) {
  if (!ac || ![ac.x, ac.y, ac.alt].every(Number.isFinite)) return null;
  const gsKt = Number.isFinite(ac.groundSpeedKt) ? ac.groundSpeedKt : (ac.kt ?? 0);
  const gs = Math.max(1, gsKt * KT_TO_FTPS);
  const vz = (Number.isFinite(ac.climbFtps) ? ac.climbFtps : 0) * heightFactor(ac.indicatedAlt ?? ac.alt); // true vertical speed
  const trk = ((Number.isFinite(ac.trackDeg) ? ac.trackDeg : ac.headingDeg) ?? 0) * Math.PI / 180;
  const vx = gs * Math.sin(trk);
  const vy = gs * Math.cos(trk);
  const speed3d = Math.hypot(vx, vy, vz) || 1;
  const ux = vx / speed3d;
  const uy = vy / speed3d;
  const uz = vz / speed3d;
  const fpaDeg = Math.atan2(vz, gs) * (180 / Math.PI);
  // Descending: out to where the line meets the ground, if that is within AIM_GROUND_MAX_FT; otherwise AIM_LINE_MAX_FT ahead.
  const toGroundFt = vz < -0.5 ? ((ac.alt - floorFt) / -vz) * gs : Infinity;
  const hits = toGroundFt <= AIM_GROUND_MAX_FT;
  const reachFt = hits ? toGroundFt : AIM_LINE_MAX_FT;
  const end = { x: ac.x + reachFt * Math.sin(trk), y: ac.y + reachFt * Math.cos(trk), alt: ac.alt + (vz / gs) * reachFt };
  return { gsKt, gs, vz, ux, uy, uz, fpaDeg, hits, reachFt, end };
}

/**
 * Poses the marks for now. `altToZ(ft)` turns a true height into the scene's z; `floorFt` is the ground's height;
 * `pattern` is Pattern 1's route; `selected` is the selected aircraft as the 3D view draws it (alt true, trackDeg,
 * groundSpeedKt, climbFtps on the altimeter) or null. `showMarks` and `showAim` are the two layer switches. `drawScale`
 * is how much bigger than life the aircraft are drawn: the window grows about its middle with it (at most 3 times), so it
 * still shows when zoomed out (true size when zoomed in), and the rings grow with it.
 */
export function updateApproachMarks(group, { altToZ, floorFt, pattern, selected, showMarks, showAim, drawScale = 1 }) {
  const { windowTurn, paneHolder, ghost, interceptGroup, pole, aim, aimRing } = group.userData;
  const marks = approachMarks(pattern);
  windowTurn.visible = showMarks;
  interceptGroup.visible = showMarks;
  if (showMarks) {
    const w = marks.window;
    windowTurn.position.set(w.x, w.y, 0);
    // The pane's local y (its facing) along the approach.
    windowTurn.rotation.z = Math.atan2(-marks.ux, marks.uy);
    const z0 = altToZ(w.lowFt), z1 = altToZ(w.highFt);
    paneHolder.position.z = (z0 + z1) / 2;
    const k = Math.min(WINDOW_MAX_GROW, Math.max(1, drawScale));
    paneHolder.scale.set(WINDOW_WIDTH_FT * k, 1, Math.max(1, (z1 - z0) * k));
    const alt = marks.altimeter;
    ghost.visible = Boolean(alt);
    if (alt) {
      // Grown about the window's middle with it, so the gap between them grows in step.
      const mid = (z0 + z1) / 2, g0 = mid + (altToZ(alt.lowFt) - mid) * k, g1 = mid + (altToZ(alt.highFt) - mid) * k;
      ghost.position.z = (g0 + g1) / 2;
      ghost.scale.set(WINDOW_WIDTH_FT * k, 1, Math.max(1, g1 - g0));
      ghost.material.color.setHex(alt.hot ? HOT_COLOR : COLD_COLOR);
    }
    const i = marks.intercept;
    const ground = altToZ(floorFt) + 2;
    interceptGroup.position.set(i.x, i.y, ground);
    interceptGroup.userData.ring ??= interceptGroup.children[0];
    interceptGroup.userData.ring.scale.set(80 * k, 80 * k, 1);
    pole.scale.set(1, 1, Math.max(1, altToZ(i.altFt) - ground));
    pole.computeLineDistances();
  }
  const s = selected;
  const av = showAim ? aimVectorOf(s, floorFt) : null;
  aim.visible = Boolean(av);
  aimRing.visible = false;
  if (!av) return marks;
  const { end, hits } = av;
  const at = aim.geometry.attributes.position;
  at.setXYZ(0, s.x, s.y, altToZ(s.alt));
  at.setXYZ(1, end.x, end.y, altToZ(end.alt));
  at.needsUpdate = true;
  aim.geometry.computeBoundingSphere();
  if (hits) {
    aimRing.visible = true;
    aimRing.position.set(end.x, end.y, altToZ(floorFt) + 2);
    aimRing.scale.set(60 * Math.max(1, drawScale), 60 * Math.max(1, drawScale), 1);
  }
  return marks;
}

/**
 * Poses a second set of marks as the Grob's window box only (grobWindowMark): the same pane, in the Grob's amber, facing
 * along the approach; its intercept, altimeter frame and aim line stay hidden. Hidden when `mark` is null.
 */
export function updateGrobWindow(group, { altToZ, mark, ux, uy, show, drawScale = 1 }) {
  const { windowTurn, paneHolder, ghost, interceptGroup, aim, aimRing } = group.userData;
  interceptGroup.visible = false;
  aim.visible = false;
  aimRing.visible = false;
  ghost.visible = false;
  windowTurn.visible = Boolean(show && mark);
  if (!windowTurn.visible) return;
  if (!group.userData.amber) {
    for (const child of paneHolder.children) {
      const part = child.userData.windowPart;
      child.material.color.setHex(
        part === 'edge' ? GROB_WINDOW_EDGE_COLOR
          : part === 'frame' ? GROB_WINDOW_OUTLINE_COLOR
            : GROB_WINDOW_COLOR,
      );
    }
    group.userData.amber = true;
  }
  windowTurn.position.set(mark.x, mark.y, 0);
  windowTurn.rotation.z = Math.atan2(-ux, uy);
  const z0 = altToZ(mark.lowFt), z1 = altToZ(mark.highFt);
  paneHolder.position.z = (z0 + z1) / 2;
  const k = Math.min(WINDOW_MAX_GROW, Math.max(1, drawScale));
  paneHolder.scale.set(WINDOW_WIDTH_FT * k, 1, Math.max(1, (z1 - z0) * k));
}
/** The Grob's window box colours: amber pane tint with brighter amber outline and edge (TR-278, est.). */
const GROB_WINDOW_COLOR = 0xe3b341;
const GROB_WINDOW_OUTLINE_COLOR = 0xffe27a;
const GROB_WINDOW_EDGE_COLOR = 0xfff4c2;

/** Faint slate colours for the published 0.75 NM baseline ghost Window when a custom design moves the Window (TR-284, est.). */
const BASELINE_WINDOW_COLOR = 0x94a3b8;
const BASELINE_WINDOW_EDGE_COLOR = 0xcbd5e1;

/**
 * Poses a faint published 0.75 NM baseline ghost Window box when a custom design moves either Window (`baselineWindowMark`,
 * Branch 3; TR-284). Hidden when both active Windows remain on the baseline or when an active Window still sits directly on
 * the 0.75 NM spot (preventing coplanar Z-fighting).
 */
export function updateBaselineWindow(group, { altToZ, mark, ux, uy, show, drawScale = 1 }) {
  const { windowTurn, paneHolder, ghost, interceptGroup, aim, aimRing } = group.userData;
  interceptGroup.visible = false;
  aim.visible = false;
  aimRing.visible = false;
  ghost.visible = false;
  windowTurn.visible = Boolean(show && mark && !mark.occupiedByActive);
  if (!windowTurn.visible) return;
  if (!group.userData.baselineGhost) {
    for (const child of paneHolder.children) {
      const part = child.userData.windowPart;
      if (part === 'pane') {
        child.material.alphaMap?.dispose?.();
        child.material.alphaMap = null;
        child.material.color.setHex(BASELINE_WINDOW_COLOR);
        child.material.opacity = 0.05;
        child.material.needsUpdate = true;
      } else if (part === 'frame') {
        child.material.color.setHex(BASELINE_WINDOW_COLOR);
        child.material.opacity = 0.34;
      } else if (part === 'edge') {
        child.material.color.setHex(BASELINE_WINDOW_EDGE_COLOR);
        child.material.opacity = 0.48;
      }
    }
    group.userData.baselineGhost = true;
  }
  windowTurn.position.set(mark.x, mark.y, 0);
  windowTurn.rotation.z = Math.atan2(-ux, uy);
  const z0 = altToZ(mark.lowFt), z1 = altToZ(mark.highFt);
  paneHolder.position.z = (z0 + z1) / 2;
  const k = Math.min(WINDOW_MAX_GROW, Math.max(1, drawScale));
  paneHolder.scale.set(WINDOW_WIDTH_FT * k, 1, Math.max(1, (z1 - z0) * k));
}

/** Frees the marks' geometries, textures and materials. */
export function disposeApproachMarks(group) {
  group.removeFromParent();
  const seen = new Set();
  const free = (x) => {
    if (!x || seen.has(x)) return;
    seen.add(x);
    x.dispose?.();
  };
  group.traverse((o) => {
    free(o.geometry);
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      free(m.map);
      free(m.alphaMap);
      free(m);
    }
  });
}
