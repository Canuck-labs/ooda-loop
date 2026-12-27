// 2D overlay labels, pooled 3D radio speech sprites, conformal Cockpit/Chase boresight waterline &
// Flight Path Marker (velocity vector), and bottom-left flight HUD for Traffic Sim's 3D view
// (split out of view3d.js in Step 5k.3; zero static `three` imports, zero module-level mutable state).
import { drawHud, drawVelocityVector, drawWaterline, formatNumber } from '../../ui-kit/hud.js';
import { altToZ } from '../../ui-kit/three-aircraft.js';
import { FT_PER_NM } from '../../core/units.js';
import {
  conflictLevels, isFlying, aircraftColor, heightSpeedText, LEVEL_MARKS, getPflBadge, pflCircleLayout, pflWindCircleLayout,
} from './map2d.js';
import { ejectionAt } from './ejection.js';
import { trueAltFt } from './weather.js';
import { approachMarks, aimVectorOf, grobWindowMark, baselineWindowMark, formatWindowNm } from './approach3d.js';
import { TOWER_FT, TOWER_EYE_AGL_FT } from './camera-views.js';
import {
  ALT_SCALE, planeLengthFt, rad, finite, attitudeForDisplay, cockpitFeedOf, trueToMagneticContinuous,
} from './view3d-camera.js';
import {
  PFL_CIRCLE_COLOR, PFL_SPOKE_COLOR, PFL_WIND_COLOR, GLIDE_RING_COLOR, GROUND_LINE_LIFT_FT,
} from './view3d-scene.js';

const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
/** The dark edge round the 3D words, in pixels (was 3; thicker so they read on the photo). */
const LABEL_EDGE_PX = 4;
/** The ring round each 3D aircraft, in its colour: line width, the gap outside the drawn aircraft, and the smallest radius, in pixels. */
const LOCATOR_PX = 2;
const LOCATOR_GAP_PX = 5;
const LOCATOR_MIN_PX = 14;
const SPEECH_POOL_MAX = 4;

/**
 * Resolves the 3D overlay color for an aircraft's PFL badge.
 * Badges [CRASH SHORT] and [EJECT] use palette.bad; active PFL badges use GLIDE_RING_COLOR.
 */
export function pflBadgeColor(pfl, palette = {}) {
  return pfl === '[CRASH SHORT]' || pfl === '[EJECT]' ? (palette?.bad ?? '#ff4d4f') : GLIDE_RING_COLOR;
}

/** Paints a 3D radio speech bubble onto a sprite canvas (blue for pilots, purple for Tower; TR-259). */
export function paintSpeechCanvas(canvas, ctx, speaker, msg, isTower) {
  const w = canvas.width;
  const hPx = canvas.height;
  ctx.clearRect(0, 0, w, hPx);
  const border = isTower ? '#a78bfa' : '#38bdf8';
  const r = 18;
  const pad = 6;
  const boxH = hPx - 16;
  ctx.beginPath();
  ctx.moveTo(pad + r, pad);
  ctx.lineTo(w - pad - r, pad);
  ctx.quadraticCurveTo(w - pad, pad, w - pad, pad + r);
  ctx.lineTo(w - pad, boxH - r);
  ctx.quadraticCurveTo(w - pad, boxH, w - pad - r, boxH);
  ctx.lineTo(w / 2 + 12, boxH);
  ctx.lineTo(w / 2, hPx - 2);
  ctx.lineTo(w / 2 - 12, boxH);
  ctx.lineTo(pad + r, boxH);
  ctx.quadraticCurveTo(pad, boxH, pad, boxH - r);
  ctx.lineTo(pad, pad + r);
  ctx.quadraticCurveTo(pad, pad, pad + r, pad);
  ctx.closePath();
  ctx.fillStyle = 'rgba(13, 20, 32, 0.92)';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = border;
  ctx.stroke();

  const midY = pad + (boxH - pad) / 2;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = '700 24px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = border;
  const spW = ctx.measureText(speaker).width;
  ctx.fillText(speaker, 22, midY);
  ctx.font = '600 22px system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#e5eefc';
  ctx.fillText(msg, 22 + spW + 14, midY, w - 44 - spW - 14);
}

/**
 * Per-view HUD, 2D label overlay, conformal velocity vector / waterline, and pooled 3D speech sprite controller.
 * Keeps all scratch vectors and PFL layout caches per instance (zero module-level mutable state).
 */
export function createHudOverlay({ win, getThree }) {
  let cachedPflLayout = null;
  let cachedPflWindKey = '';
  let cachedPflWindLayout = null;
  let labelScratchVec = null;
  let fpmWorldVec = null;
  let fpmCamVec = null;
  let wlFwdVec = null;
  let wlWorldVec = null;
  let wlCamVec = null;
  const labelScratchPt = { x: 0, y: 0 };

  /**
   * Lazy pooled 3D radio speech bubble sprites (max 4; zero GPU/texture allocations when OFF, strictly disposed in teardown; TR-259).
   */
  function syncSpeechSprites(gl, data, options, floor, activeCam, shown, isPerspective) {
    const pool = gl?.speechPool;
    if (!pool) return;
    const comms = options.showSpeechBubbles === true && Array.isArray(data.activeComms) ? data.activeComms : null;
    if (!comms || comms.length === 0) {
      for (let i = 0; i < pool.length; i++) pool[i].sprite.visible = false;
      return;
    }
    const THREE = getThree();
    let used = 0;
    for (let i = 0; i < comms.length && used < SPEECH_POOL_MAX; i++) {
      const entry = comms[i];
      if (!entry || entry.steppedOn) continue;
      const isTower = entry.role === 'tower' || entry.speaker === 'TOWER';
      let wx = NaN;
      let wy = NaN;
      let wz = NaN;
      if (isTower) {
        wx = TOWER_FT.x;
        wy = TOWER_FT.y;
        wz = altToZ(floor + TOWER_EYE_AGL_FT + 180, ALT_SCALE);
      } else {
        const ac = (data.aircraft ?? []).find((a) => a.id === entry.speaker && isFlying(a));
        if (!ac || !Number.isFinite(ac.x) || !Number.isFinite(ac.y)) continue;
        wx = ac.x;
        wy = ac.y;
        wz = altToZ(finite(ac.alt) + 150, ALT_SCALE);
      }
      let slot = pool[used];
      if (!slot) {
        const c = win.document.createElement('canvas');
        c.width = 640;
        c.height = 96;
        const cctx = c.getContext('2d', { willReadFrequently: true });
        const tex = new THREE.CanvasTexture(c);
        const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
        const sprite = new THREE.Sprite(mat);
        sprite.renderOrder = 25;
        gl.scene.add(sprite);
        slot = { sprite, canvas: c, ctx: cctx, tex, mat, key: '' };
        pool.push(slot);
      }
      const speaker = isTower ? 'TOWER' : String(entry.speaker || 'PILOT');
      const rawMsg = String(entry.text || '').trim();
      const msg = rawMsg.length > 56 ? `${rawMsg.slice(0, 55)}\u2026` : rawMsg;
      const key = `${isTower ? 'T' : 'P'}|${speaker}|${msg}`;
      if (slot.key !== key) {
        slot.key = key;
        if (slot.ctx) paintSpeechCanvas(slot.canvas, slot.ctx, speaker, msg, isTower);
        slot.tex.needsUpdate = true;
      }
      slot.sprite.position.set(wx, wy, wz);
      let scaleW;
      if (isPerspective && activeCam?.position) {
        const dist = Math.max(400, Math.hypot(wx - activeCam.position.x, wy - activeCam.position.y, wz - activeCam.position.z));
        scaleW = Math.min(2600, Math.max(220, dist * 0.24));
      } else {
        const pxPerKft = Math.max(4, finite(shown?.zoom, 20));
        scaleW = Math.min(3400, Math.max(260, (240 / pxPerKft) * 1000));
      }
      slot.sprite.scale.set(scaleW, scaleW * (96 / 640), 1);
      slot.sprite.visible = true;
      used++;
    }
    for (let i = used; i < pool.length; i++) pool[i].sprite.visible = false;
  }

  /** Frees every pooled speech sprite texture, material, and geometry on teardown (zero GPU leaks). */
  function disposeSpeechSprites(gl) {
    if (!gl?.speechPool?.length) return;
    for (const slot of gl.speechPool) {
      gl.scene.remove(slot.sprite);
      slot.tex.dispose();
      slot.mat.dispose();
      slot.sprite.geometry?.dispose?.();
    }
    gl.speechPool.length = 0;
  }

  // The callsigns and, with the layer on, heights and speeds, written over the picture; a word for a conflict too (colour is never the only signal).
  // A ring in the aircraft's colour round each one, and a thick dark edge on the words, so they stand out on the photo
  // (the owner's ruling). With the PFL layer on, the keys and each PFL aircraft's glide distance are named as on the map.
  function drawLabels(gl, ctx, labelCanvas, size, ratio, data, options, palette, { zoom = 20, floor = 0, skipId = null, noLocator = false } = {}) {
    const THREE = getThree();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    const levels = conflictLevels(data.conflicts ?? []);
    const camera = gl.shownCamera ?? gl.camera;
    ctx.lineJoin = 'round';
    ctx.textBaseline = 'alphabetic';
    const write = (text, x, y, colour, bold = false, px = 12) => {
      ctx.font = `${bold ? '700 ' : ''}${px}px ${FONT}`;
      ctx.lineWidth = LABEL_EDGE_PX;
      ctx.strokeStyle = palette.halo;
      ctx.strokeText(text, x, y);
      ctx.fillStyle = colour;
      ctx.fillText(text, x, y);
    };
    // Single-projection hoisted scratch Vector3 (eliminates 2x projection + Vector3 allocations per label; Z8).
    labelScratchVec ??= new THREE.Vector3();
    const halfW = size.width * 0.5;
    const halfH = size.height * 0.5;
    const screenOf = (x, y, alt, out = labelScratchPt) => {
      labelScratchVec.set(x, y, altToZ(alt, ALT_SCALE)).project(camera);
      if (labelScratchVec.z < -1 || labelScratchVec.z > 1) {
        out.x = NaN;
        out.y = NaN;
        return out;
      }
      out.x = (labelScratchVec.x + 1) * halfW;
      out.y = (1 - labelScratchVec.y) * halfH;
      return out;
    };
    const onScreen = (p, margin = 50) => p.x > -margin && p.y > -margin && p.x < size.width + margin && p.y < size.height + margin;

    // The window and the 3° intercept, named (TR-78). Reuses marks computed in kit.sync() (Z8).
    if (options.layerWindow !== false) {
      const marks = gl.kit.lastApproachMarks?.() ?? approachMarks(data.routes?.find((r) => r.id === 'PAT1') ?? null);
      ctx.textAlign = 'center';
      const gw = grobWindowMark(data.grobWindow, marks.window);
      const base = baselineWindowMark(marks.window, data.grobWindow);
      const w = screenOf(marks.window.x, marks.window.y, marks.window.highFt);
      const hLbl = gw
        ? `HARVARD WINDOW (${formatWindowNm(marks.window.windowNm)})`
        : (base ? `THE WINDOW (${formatWindowNm(marks.window.windowNm)})` : 'THE WINDOW');
      if (onScreen(w)) write(hLbl, w.x, w.y - 8, '#7dd3fc', true, 11);
      if (gw) {
        const g = screenOf(gw.x, gw.y, gw.highFt);
        if (onScreen(g)) write(`GROB WINDOW (${formatWindowNm(gw.windowNm)})`, g.x, g.y - 8, '#e3b341', true, 11);
      }
      if (base && !base.occupiedByActive) {
        const bg = screenOf(base.x, base.y, base.highFt);
        if (onScreen(bg)) write(`BASELINE ${formatWindowNm(base.windowNm)}`, bg.x, bg.y - 8, 'rgba(148, 163, 184, 0.85)', false, 10);
      }
      // The altimeter's window (TR-81): named under the window, with actual lowFt-highFt and how far it sits from it.
      const alt = marks.altimeter;
      if (alt) {
        const b = screenOf(marks.window.x, marks.window.y, marks.window.lowFt);
        const lowLbl = formatNumber(Math.round(marks.window.lowFt));
        const highLbl = formatNumber(Math.round(marks.window.highFt));
        if (onScreen(b)) write(`ALTIMETER ${lowLbl}-${highLbl} (${alt.hot ? '+' : '−'}${Math.round(Math.abs(alt.shiftFt))} FT ${alt.hot ? 'HOT' : 'COLD'})`, b.x, b.y + 16, alt.hot ? '#f87171' : '#60a5fa', true, 11);
      }
      const i = screenOf(marks.intercept.x, marks.intercept.y, marks.intercept.altFt);
      if (onScreen(i)) write(`3° INTERCEPT (${(marks.intercept.outFt / FT_PER_NM).toFixed(1)} NM)`, i.x, i.y - 8, '#fde047', true, 11);
    }

    if (options.layerPflCircle !== false) {
      cachedPflLayout ??= pflCircleLayout();
      const layout = cachedPflLayout;
      const windFromDeg = options.windFromDeg ?? data.windFromDeg ?? 360;
      const windKt = options.windKt ?? data.windKt ?? 0;
      const windShiftOn = options.pflKeysIntoWind !== false;
      const windKey = `${windFromDeg}|${windKt}|${windShiftOn ? 1 : 0}`;
      if (windKey !== cachedPflWindKey) {
        cachedPflWindKey = windKey;
        cachedPflWindLayout = pflWindCircleLayout(windFromDeg, windKt, options);
      }
      const windLayout = cachedPflWindLayout;
      const liftAlt = floor + GROUND_LINE_LIFT_FT;
      ctx.textAlign = 'center';
      let p = screenOf(layout.highKey.x, layout.highKey.y, liftAlt);
      if (onScreen(p)) write("HIGH KEY (5,000' MSL)", p.x, p.y - 6, PFL_CIRCLE_COLOR, true, 11);
      p = screenOf(layout.lowKey.x, layout.lowKey.y, liftAlt);
      if (onScreen(p)) write("LOW KEY (3,700' MSL)", p.x, p.y - 6, PFL_SPOKE_COLOR, true, 11);
      p = screenOf(layout.finalKey.x, layout.finalKey.y, liftAlt);
      if (onScreen(p)) write("FINAL KEY (3,000' MSL)", p.x, p.y - 6, GLIDE_RING_COLOR, true, 11);
      if (windLayout) {
        p = screenOf(windLayout.highKey.x, windLayout.highKey.y, liftAlt);
        if (onScreen(p)) write('HK (wind)', p.x, p.y - 6, PFL_WIND_COLOR, true, 11);
        p = screenOf(windLayout.lowKey.x, windLayout.lowKey.y, liftAlt);
        if (onScreen(p)) write('LK (wind)', p.x, p.y - 6, PFL_WIND_COLOR, true, 11);
        p = screenOf(windLayout.finalKey.x, windLayout.finalKey.y, liftAlt);
        if (onScreen(p)) write('FK (wind)', p.x, p.y - 6, PFL_WIND_COLOR, true, 11);
      }
    }

    if (options.layerEngineReach !== false) {
      ctx.textAlign = 'center';
      for (const [, ring] of gl.kit.glideRingsNow()) {
        const p = screenOf(ring.x, ring.y + ring.rFt, floor + GROUND_LINE_LIFT_FT);
        if (onScreen(p)) write(`PFL GLIDE (${(ring.rFt / FT_PER_NM).toFixed(1)} NM)`, p.x, p.y - 6, GLIDE_RING_COLOR, true, 11);
      }
    }

    const planeRadiusPx = Math.max(LOCATOR_MIN_PX, (planeLengthFt(zoom, options.aircraftScale) * zoom) / 1000 / 2 + LOCATOR_GAP_PX);
    for (const ac of data.aircraft ?? []) {
      if (!isFlying(ac) || ac.id === skipId) continue; // not the one the Cockpit view is sitting in
      const p = screenOf(ac.x, ac.y, ac.alt);
      if (!onScreen(p)) continue;
      const colour = aircraftColor(ac);
      // The locator circle: round the selected aircraft only (the owner's ruling).
      // Not in Cockpit, Chase or Padlock, where the aircraft are drawn true size (the owner's ruling; TR-93).
      if (!noLocator && ac.id === (data.selectedAircraftId ?? null)) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, planeRadiusPx, 0, Math.PI * 2);
        ctx.lineWidth = LOCATOR_PX + 2;
        ctx.strokeStyle = palette.halo;
        ctx.stroke();
        ctx.lineWidth = LOCATOR_PX;
        ctx.strokeStyle = colour;
        ctx.stroke();
      }
      ctx.textAlign = p.x + 160 > size.width ? 'right' : 'left';
      const x = ctx.textAlign === 'left' ? p.x + planeRadiusPx + 4 : p.x - planeRadiusPx - 4;
      write(ac.id, x, p.y - 6, colour, true, 13);
      if (options.layerLabels) write(heightSpeedText(ac), x, p.y + 8, palette.text, false, 12);
      const level = levels.get(ac.id);
      if (level) write(LEVEL_MARKS[level], x, p.y + 22, level === 'conflict' ? palette.bad : palette.caution, true);
      // The PFL tag, its decision and configuration, as on the map (TR-R35).
      const pfl = getPflBadge(ac);
      if (pfl) write(pfl, x, p.y + (level ? 36 : options.layerLabels ? 22 : 8), pfl === '[CRASH SHORT]' || pfl === '[EJECT]' ? palette.bad : GLIDE_RING_COLOR, true, 12);
    }
  }

  /**
   * Conformal fighter-pilot HUD boresight waterline (Cockpit) & Flight Path Marker (Cockpit & Chase; TR-280, TR-281).
   */
  function drawConformalHud(gl, ctx, size, ratio, { pov, povTarget, cockpitOn, floor }) {
    const THREE = getThree();
    const FPM_FAR_FT = 150_000;
    if (cockpitOn) {
      wlFwdVec ??= new THREE.Vector3();
      wlWorldVec ??= new THREE.Vector3();
      wlCamVec ??= new THREE.Vector3();
      const mesh = gl.kit.aircraftMesh(povTarget.id);
      if (mesh) {
        wlFwdVec.set(1, 0, 0).applyQuaternion(mesh.quaternion);
      } else {
        const h = rad(finite(povTarget.headingDeg));
        const pt = rad(finite(povTarget.pitchDeg));
        wlFwdVec.set(Math.sin(h) * Math.cos(pt), Math.cos(h) * Math.cos(pt), Math.sin(pt));
      }
      wlWorldVec.set(
        pov.eye.x + wlFwdVec.x * FPM_FAR_FT,
        pov.eye.y + wlFwdVec.y * FPM_FAR_FT,
        pov.eye.z + wlFwdVec.z * FPM_FAR_FT,
      );
      wlCamVec.copy(wlWorldVec).applyMatrix4(gl.perspective.matrixWorldInverse);
      if (wlCamVec.z < -1) {
        wlWorldVec.project(gl.perspective);
        const wx = (wlWorldVec.x + 1) * size.width * 0.5;
        const wy = (1 - wlWorldVec.y) * size.height * 0.5;
        if (wx > -30 && wx < size.width + 30 && wy > -30 && wy < size.height + 30) {
          ctx.save();
          ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
          drawWaterline(ctx, wx, wy);
          ctx.restore();
        }
      }
    }
    const av = aimVectorOf(povTarget, floor);
    if (av && av.gsKt >= 20) {
      fpmWorldVec ??= new THREE.Vector3();
      fpmCamVec ??= new THREE.Vector3();
      if (cockpitOn) {
        // Collimated HUD ray from the pilot's eye: exact runway aim point & true crosswind crab drift.
        fpmWorldVec.set(
          pov.eye.x + av.ux * FPM_FAR_FT,
          pov.eye.y + av.uy * FPM_FAR_FT,
          pov.eye.z + av.uz * ALT_SCALE * FPM_FAR_FT,
        );
      } else if (av.hits) {
        // Chase descending: project exact 3D ground intersection for zero Chase-camera parallax on final.
        fpmWorldVec.set(av.end.x, av.end.y, altToZ(floor, ALT_SCALE));
      } else {
        // Chase level/climbing: far aircraft trajectory along velocity unit vector.
        fpmWorldVec.set(
          povTarget.x + av.ux * FPM_FAR_FT,
          povTarget.y + av.uy * FPM_FAR_FT,
          altToZ(povTarget.alt + av.uz * FPM_FAR_FT, ALT_SCALE),
        );
      }
      fpmCamVec.copy(fpmWorldVec).applyMatrix4(gl.perspective.matrixWorldInverse);
      if (fpmCamVec.z < -1) {
        fpmWorldVec.project(gl.perspective);
        const sx = (fpmWorldVec.x + 1) * size.width * 0.5;
        const sy = (1 - fpmWorldVec.y) * size.height * 0.5;
        if (sx > -30 && sx < size.width + 30 && sy > -30 && sy < size.height + 30) {
          ctx.save();
          ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
          drawVelocityVector(ctx, sx, sy, { fpaDeg: av.fpaDeg });
          ctx.restore();
        }
      }
    }
  }

  /**
   * Bottom-left HUD (the owner's ruling; ui-kit/hud.js) for the aircraft the camera follows: attitude, height MSL,
   * G, indicated airspeed, and magnetic heading (or parachute state when ejected).
   */
  function drawFollowHud(gl, ctx, size, ratio, { hudAc, data, options, floor, tNow }) {
    ctx.save();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (hudAc.status === 'ejected' && hudAc.ejectAt) {
      const chuteInfo = gl.kit.chuteStateOf?.(hudAc.id);
      const st = chuteInfo?.st ?? ejectionAt(
        { ...hudAc.ejectAt, alt: trueAltFt(hudAc.ejectAt.alt) },
        Math.max(0, tNow - hudAc.ejectAt.t),
        { windFromDeg: options.windFromDeg ?? data.windFromDeg ?? 360, windKt: options.windKt ?? data.windKt ?? 0 },
        floor,
      );
      drawHud(ctx, size, {
        label: `${hudAc.id} [CHUTE]`,
        pitchDeg: 0,
        bankDeg: 0,
        altFt: st.person.alt,
        g: 1.0,
        kias: 0,
        headingDeg: trueToMagneticContinuous(hudAc.ejectAt.headingDeg),
        headingMag: true,
      });
    } else {
      const dispAtt = gl.kit.aircraftAttitude?.(hudAc.id) ?? attitudeForDisplay(hudAc, null, floor);
      const feed = cockpitFeedOf(hudAc, { att: dispAtt, groundFt: floor });
      drawHud(ctx, size, {
        label: hudAc.id,
        pitchDeg: feed.pitchDeg,
        bankDeg: feed.bankDeg,
        altFt: feed.altFt,
        g: feed.g,
        kias: feed.kias,
        headingDeg: feed.headingDeg,
        headingMag: true,
      });
    }
    ctx.restore();
  }

  return {
    syncSpeechSprites,
    disposeSpeechSprites,
    drawLabels,
    drawConformalHud,
    drawFollowHud,
  };
}
