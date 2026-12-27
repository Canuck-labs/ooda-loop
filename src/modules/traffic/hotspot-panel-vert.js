// Two-Corridor Vertical Profile Canvas 2D renderer & interactive Vert Tab controller for Hot-Spot Workspace.
// Split from hotspot-panel.js (Step 5k.2, PR 2B). Zero module-level mutable DOM/cache state;
// preserves Window SSOT (`windowOf` + 0.75 NM baseline ghost + split Harvard/Grob Window markers).

import { h, clear } from '../../ui-kit/dom.js';
import { FT_PER_NM } from '../../core/units.js';
import { FIELD_ELEV_FT, THRESHOLD_29L, DEPARTURE_END_29L, NUMBER_BASE_PAST_THRESHOLD_FT } from './airfield.js';
import { windowOf, DEFAULT_WINDOW_OUT_FT, DEFAULT_WINDOW_NM } from './weather.js';
import { pilotLocationLabel, toRunway29LFrame } from './hotspot-aggregate.js';
import {
  UI_TIERS,
  VERTICAL_GRID_SPEC,
  VERTICAL_CIRCUIT_NORTH_FT,
  VERTICAL_CIRCUIT_SOUTH_FT,
} from './hotspot-schema.js';
import {
  fmtInt,
  fmtRate,
  fmtSigned,
  fmtAlong29L,
  safeKindLabel,
  tierInfoFor,
  tierColorHex,
} from './hotspot-panel-format.js';

/** Exact Runway 29L length, 3° glidepath, and PAT1 South Pattern reference stations (airfield.js, data/moose-jaw.json, TR-67). */
const RWY_29L_LEN_FT = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
const TAN_3_DEG = Math.tan((3 * Math.PI) / 180);
const PERCH_ALONG_FT = -5770;
const SQUARE_LEG_ALONG_FT = -19550;

/** Moose Jaw Runway 29L vertical profile reference altitudes (ft MSL; sources: airfield.js, TR-24, TR-R4, TR-176/186). */
const VERTICAL_REF_LINES = Object.freeze([
  Object.freeze({ altFt: FIELD_ELEV_FT, label: "1,892' Field", color: '#94a3b8' }),
  Object.freeze({ altFt: 2500, label: "2,500' Climb", color: '#38bdf8' }),
  Object.freeze({ altFt: 2700, label: "2,700' SI", color: '#fbbf24' }),
  Object.freeze({ altFt: 3000, label: "3,000' Grob", color: '#34d399' }),
  Object.freeze({ altFt: 3500, label: "3,500' Harvard", color: '#a78bfa' }),
]);

/** Moose Jaw South Pattern & Downwind reference altitudes including breakout shelves (AIF 26-02 Amdt 2 para 3i, TR-182, TR-241). */
const VERTICAL_DOWNWIND_REF_LINES = Object.freeze([
  Object.freeze({ altFt: FIELD_ELEV_FT, label: "1,892' Field", color: '#94a3b8' }),
  Object.freeze({ altFt: 2700, label: "2,700' SI", color: '#fbbf24' }),
  Object.freeze({ altFt: 3000, label: "3,000' Grob", color: '#34d399' }),
  Object.freeze({ altFt: 3500, label: "3,500' Harvard", color: '#a78bfa' }),
  Object.freeze({ altFt: 4000, label: "4,000' Grob BO", color: '#6ee7b7' }),
  Object.freeze({ altFt: 4500, label: "4,500' Hvd BO", color: '#c4b5fd' }),
]);

function buildColorLut(stops) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1e-6, s1[0] - s0[0]);
    const u = Math.max(0, Math.min(1, (t - s0[0]) / span));
    const idx = i * 4;
    lut[idx] = Math.round(s0[1] + (s1[1] - s0[1]) * u);
    lut[idx + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * u);
    lut[idx + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * u);
    lut[idx + 3] = Math.round(s0[4] + (s1[4] - s0[4]) * u);
  }
  return lut;
}

const VERT_LUTS = Object.freeze({
  multi: buildColorLut([
    [0.0, 20, 28, 52, 0],
    [0.08, 76, 29, 149, 110],
    [0.35, 192, 38, 118, 195],
    [0.68, 245, 124, 24, 232],
    [1.0, 254, 240, 138, 250],
  ]),
  red: buildColorLut([
    [0.0, 127, 29, 29, 0],
    [0.10, 185, 28, 28, 125],
    [0.50, 239, 68, 68, 215],
    [0.85, 251, 146, 60, 240],
    [1.0, 254, 226, 175, 252],
  ]),
  purple: buildColorLut([
    [0.0, 76, 29, 149, 0],
    [0.10, 109, 40, 217, 125],
    [0.55, 167, 139, 250, 215],
    [1.0, 237, 233, 254, 250],
  ]),
  yellow: buildColorLut([
    [0.0, 120, 53, 15, 0],
    [0.10, 180, 83, 9, 125],
    [0.55, 245, 158, 11, 215],
    [1.0, 254, 243, 199, 250],
  ]),
  green: buildColorLut([
    [0.0, 6, 78, 59, 0],
    [0.10, 5, 150, 105, 125],
    [0.55, 52, 211, 153, 215],
    [1.0, 209, 250, 229, 250],
  ]),
  deltaPos: buildColorLut([
    [0.0, 185, 28, 28, 0],
    [0.12, 220, 38, 38, 130],
    [0.60, 239, 68, 68, 220],
    [1.0, 254, 202, 202, 250],
  ]),
  deltaNeg: buildColorLut([
    [0.0, 12, 74, 110, 0],
    [0.12, 2, 132, 199, 130],
    [0.60, 56, 189, 248, 220],
    [1.0, 224, 242, 254, 250],
  ]),
});

/** Resolves or builds an offscreen KDE canvas for fast 60 fps vertical hover redraws (per-instance cache). */
function getCachedVerticalKdeCanvas(kdeCache, targetCanvas, grid, { isDelta, singleTierId }) {
  const nx = grid?.nx | 0;
  const ny = grid?.ny | 0;
  const rawSigned = isDelta && (grid?.values || grid?.deltaValues);
  const signedMax = Number(grid?.maxAbsVal) || Number(grid?.maxAbs) || Number(grid?.maxVal) || 0;
  const valsQ16 = grid?.valuesQ16;
  const hasData = nx > 0 && ny > 0 && ((rawSigned && signedMax > 0) || (valsQ16 && grid?.maxVal > 0));
  if (!hasData) return null;

  const bufRef = rawSigned ? (grid.values || grid.deltaValues) : valsQ16;
  const prev = kdeCache.get(targetCanvas);
  if (
    prev
    && prev.gridRef === grid
    && prev.bufRef === bufRef
    && prev.isDelta === isDelta
    && prev.singleTierId === singleTierId
    && prev.nx === nx
    && prev.ny === ny
  ) {
    return prev.offCanvas;
  }

  const off = document.createElement('canvas');
  off.width = nx;
  off.height = ny;
  const octx = off.getContext('2d');
  if (!octx) return null;

  const img = octx.createImageData(nx, ny);
  const px = img.data;
  if (rawSigned) {
    const arr = grid.values || grid.deltaValues;
    const maxAbs = signedMax || 1;
    for (let gy = 0; gy < ny; gy++) {
      const dstRow = (ny - 1 - gy) * nx;
      const srcRow = gy * nx;
      for (let gx = 0; gx < nx; gx++) {
        const v = Number(arr[srcRow + gx]) || 0;
        if (Math.abs(v) < maxAbs * 0.03) continue;
        const norm = Math.pow(Math.min(1, Math.abs(v) / maxAbs), 0.65);
        const lutIdx = Math.min(255, Math.round(norm * 255)) * 4;
        const lut = v >= 0 ? VERT_LUTS.deltaPos : VERT_LUTS.deltaNeg;
        // Left -> Right orientation: alongMin (-4 NM Final) on LEFT, alongMax (+3 NM Departures/Upwind) on RIGHT.
        const p = (dstRow + gx) * 4;
        px[p] = lut[lutIdx];
        px[p + 1] = lut[lutIdx + 1];
        px[p + 2] = lut[lutIdx + 2];
        px[p + 3] = lut[lutIdx + 3];
      }
    }
  } else {
    const lut = (singleTierId && VERT_LUTS[singleTierId]) ? VERT_LUTS[singleTierId] : VERT_LUTS.multi;
    for (let gy = 0; gy < ny; gy++) {
      const dstRow = (ny - 1 - gy) * nx;
      const srcRow = gy * nx;
      for (let gx = 0; gx < nx; gx++) {
        const q = valsQ16[srcRow + gx] || 0;
        if (q < 650) continue;
        const norm = Math.pow(Math.min(1, q / 65535), 0.60);
        const lutIdx = Math.min(255, Math.round(norm * 255)) * 4;
        const p = (dstRow + gx) * 4;
        px[p] = lut[lutIdx];
        px[p + 1] = lut[lutIdx + 1];
        px[p + 2] = lut[lutIdx + 2];
        px[p + 3] = lut[lutIdx + 3];
      }
    }
  }
  octx.putImageData(img, 0, 0);
  kdeCache.set(targetCanvas, { gridRef: grid, bufRef, isDelta, singleTierId, nx, ny, offCanvas: off });
  return off;
}

/** Reads the KDE density (or signed delta density) at `(alongFt, altFt)` for live hover readouts. */
function sampleVerticalGridAt(grid, alongFt, altFt, isDelta) {
  if (!grid || !(grid.nx > 0) || !(grid.ny > 0)) return 0;
  const xMin = Number.isFinite(grid.xMin) ? grid.xMin : VERTICAL_GRID_SPEC.alongMin;
  const xMax = Number.isFinite(grid.xMax) ? grid.xMax : VERTICAL_GRID_SPEC.alongMax;
  const yMin = Number.isFinite(grid.yMin) ? grid.yMin : VERTICAL_GRID_SPEC.altMin;
  const yMax = Number.isFinite(grid.yMax) ? grid.yMax : VERTICAL_GRID_SPEC.altMax;
  const gx = Math.max(0, Math.min(grid.nx - 1, Math.floor(((alongFt - xMin) / Math.max(1, xMax - xMin)) * grid.nx)));
  const gy = Math.max(0, Math.min(grid.ny - 1, Math.floor(((altFt - yMin) / Math.max(1, yMax - yMin)) * grid.ny)));
  const idx = gy * grid.nx + gx;
  if (isDelta && (grid.values || grid.deltaValues)) {
    const arr = grid.values || grid.deltaValues;
    return Number(arr[idx]) || 0;
  }
  if (grid.valuesQ16 && grid.maxVal > 0) {
    return ((grid.valuesQ16[idx] || 0) / 65535) * grid.maxVal;
  }
  return 0;
}

/** Renders a Left -> Right two-corridor vertical KDE profile with CYMJ landmarks, Window SSOT, cluster pins, and interactive crosshair. */
export function drawVerticalCorridor(canvas, grid, {
  kdeCache,
  corridorId = 'runway',
  isDelta = false,
  singleTierId = null,
  emptyMessage = 'No events in this corridor for active slice',
  clusters = [],
  collisions = [],
  selectedClusterRank = null,
  selectedEvent = null,
  hover = null,
  pinned = null,
  designs = null,
} = {}) {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(220, Math.round(rect.width) || 320);
  const cssH = Math.max(150, Math.round(rect.height) || 196);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const cs = getComputedStyle(canvas);
  const colBg = cs.getPropertyValue('--bg-sunken').trim() || '#03080d';
  const colText = cs.getPropertyValue('--text').trim() || '#e3eef5';
  const colMuted = cs.getPropertyValue('--text-muted').trim() || '#9bb8c6';
  const colBorder = cs.getPropertyValue('--border').trim() || '#17384a';
  const colAccent = cs.getPropertyValue('--accent').trim() || '#42bfe9';

  const isLarge = cssW >= 440 || cssH >= 245;
  const pad = isLarge
    ? { left: 40, right: 102, top: 22, bottom: 30 }
    : { left: 32, right: 80, top: 18, bottom: 26 };
  const plotW = Math.max(60, cssW - pad.left - pad.right);
  const plotH = Math.max(40, cssH - pad.top - pad.bottom);

  const alongMin = Number.isFinite(grid?.xMin) ? grid.xMin : VERTICAL_GRID_SPEC.alongMin;
  const alongMax = Number.isFinite(grid?.xMax) ? grid.xMax : VERTICAL_GRID_SPEC.alongMax;
  const altMin = Number.isFinite(grid?.yMin) ? grid.yMin : VERTICAL_GRID_SPEC.altMin;
  const altMax = Number.isFinite(grid?.yMax) ? grid.yMax : VERTICAL_GRID_SPEC.altMax;
  const alongSpan = Math.max(1, alongMax - alongMin);
  const altSpan = Math.max(1, altMax - altMin);

  // Left -> Right orientation (the owner's ruling): -4 NM Final on LEFT, RWY 29L TH -> DER middle, +3 NM Departures/Upwind on RIGHT.
  const xOfAlong = (ft) => pad.left + ((ft - alongMin) / alongSpan) * plotW;
  const yOfAlt = (ft) => pad.top + (1 - (ft - altMin) / altSpan) * plotH;
  const xTh = xOfAlong(0);
  const xDer = xOfAlong(RWY_29L_LEN_FT);
  const yField = yOfAlt(FIELD_ELEV_FT);

  ctx.fillStyle = colBg;
  ctx.fillRect(pad.left, pad.top, plotW, plotH);

  // Top directional zone captions above the plot box (clean 2-anchor layout so labels never collide on narrow drawers)
  ctx.font = isLarge
    ? '600 11px system-ui, -apple-system, sans-serif'
    : '600 9.5px system-ui, -apple-system, sans-serif';
  ctx.fillStyle = colMuted;
  ctx.textBaseline = 'bottom';
  if (corridorId === 'runway') {
    ctx.textAlign = 'left';
    ctx.fillText('Final / Initial \u2192', pad.left + 2, pad.top - 4);
    ctx.textAlign = 'right';
    ctx.fillText('Departures / Upwind \u2192', pad.left + plotW - 2, pad.top - 4);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText('\u2190 Rejoin / SI', pad.left + 2, pad.top - 4);
    ctx.textAlign = 'right';
    ctx.fillText('\u2190 Outer DW / BO', pad.left + plotW - 2, pad.top - 4);
  }

  // Vertical NM gridlines (-4 on left -> TH -> +3 on right)
  ctx.lineWidth = 1;
  ctx.font = isLarge
    ? '10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    : '9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let nm = -4; nm <= 3; nm++) {
    const ft = nm * FT_PER_NM;
    if (ft < alongMin - 500 || ft > alongMax + 500) continue;
    const x = xOfAlong(ft);
    if (x < pad.left - 1 || x > pad.left + plotW + 1) continue;
    ctx.strokeStyle = nm === 0 ? colAccent : colBorder;
    ctx.globalAlpha = nm === 0 ? 0.65 : 0.4;
    ctx.setLineDash(nm === 0 ? [4, 3] : []);
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + plotH);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.fillStyle = nm === 0 ? colAccent : colMuted;
    ctx.fillText(nm === 0 ? 'TH' : `${nm > 0 ? '+' : '\u2212'}${Math.abs(nm)}`, x, pad.top + plotH + 3);
  }

  // Subtle vertical DER alignment tick at +1.19 NM (7,250 ft) on both stacked corridors
  if (xDer >= pad.left && xDer <= pad.left + plotW) {
    ctx.strokeStyle = colMuted;
    ctx.globalAlpha = 0.32;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(xDer, pad.top);
    ctx.lineTo(xDer, pad.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // Horizontal altitude gridlines (2k..5k)
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let alt = 2000; alt <= 5000; alt += 1000) {
    if (alt < altMin || alt > altMax) continue;
    const y = yOfAlt(alt);
    ctx.strokeStyle = colBorder;
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = colMuted;
    ctx.fillText(`${(alt / 1000).toFixed(0)}k`, pad.left - 5, y);
  }

  // Cached colorized KDE raster (natural Left -> Right alignment)
  const offKde = kdeCache ? getCachedVerticalKdeCanvas(kdeCache, canvas, grid, { isDelta, singleTierId }) : null;
  const hasData = Boolean(offKde);
  if (offKde) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, plotH);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(offKde, pad.left, pad.top, plotW, plotH);
    ctx.restore();
  }

  // CYMJ reference altitude lines + right-side labels (South Pattern includes 4,000' Grob & 4,500' Harvard breakout shelves)
  const refLines = corridorId === 'downwind' ? VERTICAL_DOWNWIND_REF_LINES : VERTICAL_REF_LINES;
  ctx.font = isLarge
    ? '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    : '600 9px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const ref of refLines) {
    if (ref.altFt < altMin || ref.altFt > altMax) continue;
    const y = yOfAlt(ref.altFt);
    ctx.strokeStyle = ref.color;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = ref.color;
    ctx.fillText(ref.label, pad.left + plotW + 5, y);
  }
  ctx.globalAlpha = 1;

  // Airfield & South Pattern landmarks clipped inside plot area
  const markFont = isLarge
    ? '700 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    : '700 8.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const rwyHalfH = isLarge ? 3.5 : 2.5;
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.left, pad.top, plotW, plotH);
  ctx.clip();

  if (corridorId === 'runway') {
    const hWin = windowOf(designs?.harvardDesign ? { design: designs.harvardDesign } : null);
    const gWin = windowOf(designs?.astraDesign ? { design: designs.astraDesign } : null);
    const siAltFt = Number.isFinite(designs?.harvardDesign?.inputs?.straightInAltFt?.value)
      ? designs.harvardDesign.inputs.straightInAltFt.value
      : 2700;
    const fmtWinNm = (nm) => (Math.abs(nm * 100 - Math.round(nm * 100)) < 0.05 ? nm.toFixed(2) : nm.toFixed(3));

    // 3° glidepath sloping down-right from SI intercept through the active Window(s) to the numbers
    const siAlongFt = -((siAltFt - FIELD_ELEV_FT) / TAN_3_DEG - NUMBER_BASE_PAST_THRESHOLD_FT);
    const extAlongFt = Math.max(alongMin, -((3100 - FIELD_ELEV_FT) / TAN_3_DEG - NUMBER_BASE_PAST_THRESHOLD_FT));
    const extAltFt = FIELD_ELEV_FT + (-extAlongFt + NUMBER_BASE_PAST_THRESHOLD_FT) * TAN_3_DEG;

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = isLarge ? 1.8 : 1.4;
    ctx.globalAlpha = 0.82;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    ctx.moveTo(xOfAlong(siAlongFt), yOfAlt(siAltFt));
    ctx.lineTo(xTh, yField);
    ctx.stroke();

    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    ctx.moveTo(xOfAlong(extAlongFt), yOfAlt(extAltFt));
    ctx.lineTo(xOfAlong(siAlongFt), yOfAlt(siAltFt));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Faint 0.75 NM baseline ghost marker whenever either fleet Window moved off published CYMJ (TR-284)
    const hMoved = Math.abs(hWin.outFt - DEFAULT_WINDOW_OUT_FT) >= 150;
    const gMoved = Math.abs(gWin.outFt - DEFAULT_WINDOW_OUT_FT) >= 150;
    const splitWins = Math.abs(hWin.outFt - gWin.outFt) >= 150;
    if ((hMoved || gMoved) && hMoved && (!splitWins || gMoved)) {
      const bx = xOfAlong(-DEFAULT_WINDOW_OUT_FT);
      const by = yOfAlt(FIELD_ELEV_FT + (DEFAULT_WINDOW_OUT_FT + NUMBER_BASE_PAST_THRESHOLD_FT) * TAN_3_DEG);
      ctx.save();
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.arc(bx, by, isLarge ? 3.8 : 2.8, 0, Math.PI * 2);
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.font = markFont;
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${DEFAULT_WINDOW_NM.toFixed(2)}`, bx, by + 4);
      ctx.restore();
    }

    // Active Harvard (or shared) Window marker
    const xWin = xOfAlong(-hWin.outFt);
    const yWin = yOfAlt(hWin.altFt);
    ctx.beginPath();
    ctx.arc(xWin, yWin, isLarge ? 4.2 : 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(2, 10, 16, 0.9)';
    ctx.stroke();

    ctx.font = markFont;
    ctx.fillStyle = '#7dd3fc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const hLbl = splitWins
      ? `H Win ${fmtWinNm(hWin.windowNm)}`
      : (hMoved ? `Win ${fmtWinNm(hWin.windowNm)}` : 'Win');
    ctx.fillText(hLbl, xWin + (isLarge ? 6 : 4), yWin - 3);

    // Separate Grob Window marker when a custom design splits the two Windows (e.g. M3·F1)
    if (splitWins) {
      const gxWin = xOfAlong(-gWin.outFt);
      const gyWin = yOfAlt(gWin.altFt);
      ctx.beginPath();
      ctx.arc(gxWin, gyWin, isLarge ? 4.0 : 3.0, 0, Math.PI * 2);
      ctx.fillStyle = '#e3b341';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.9)';
      ctx.stroke();

      ctx.font = markFont;
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(`G Win ${fmtWinNm(gWin.windowNm)}`, gxWin + (isLarge ? 6 : 4), gyWin + 3);
    }

    // Solid Runway 29L pavement bar from TH (0 NM) -> DER (+1.19 NM) at 1,892' MSL
    const rwyX = Math.min(xTh, xDer);
    const rwyW = Math.max(6, Math.abs(xDer - xTh));
    ctx.fillStyle = 'rgba(2, 10, 16, 0.85)';
    ctx.fillRect(rwyX - 1, yField - rwyHalfH - 1, rwyW + 2, rwyHalfH * 2 + 2);
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(rwyX, yField - rwyHalfH, rwyW, rwyHalfH * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(xTh - 0.5, yField - rwyHalfH - 0.5, isLarge ? 3 : 2.5, rwyHalfH * 2 + 1);

    ctx.font = markFont;
    ctx.fillStyle = colMuted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('DER', xDer + (isLarge ? 5 : 3), yField - rwyHalfH - 2);

    // Circuit Perch (-0.95 NM, PAT1) + subtle inner-downwind bands at 3,000' Grob & 3,500' Harvard
    const xPerch = xOfAlong(PERCH_ALONG_FT);
    if (xPerch >= pad.left && xPerch <= pad.left + plotW) {
      ctx.strokeStyle = '#34d399';
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(xPerch, pad.top);
      ctx.lineTo(xPerch, pad.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      const y3000 = yOfAlt(3000);
      const y3500 = yOfAlt(3500);
      ctx.lineWidth = isLarge ? 2.2 : 1.8;
      ctx.globalAlpha = 0.28;
      ctx.strokeStyle = '#34d399';
      ctx.beginPath();
      ctx.moveTo(xPerch, y3000);
      ctx.lineTo(xDer, y3000);
      ctx.stroke();
      ctx.strokeStyle = '#a78bfa';
      ctx.beginPath();
      ctx.moveTo(xPerch, y3500);
      ctx.lineTo(xDer, y3500);
      ctx.stroke();

      ctx.globalAlpha = 0.9;
      for (const [yDot, dotCol] of [[y3000, '#34d399'], [y3500, '#a78bfa']]) {
        ctx.beginPath();
        ctx.arc(xPerch, yDot, isLarge ? 3.5 : 2.6, 0, Math.PI * 2);
        ctx.fillStyle = dotCol;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = 'rgba(2, 10, 16, 0.9)';
        ctx.stroke();
      }

      // Label placed right above the 3,500' perch turn (clear of Win at 2,131' and Field at 1,892')
      ctx.font = markFont;
      ctx.fillStyle = '#6ee7b7';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText('Perch', xPerch - (isLarge ? 5 : 4), y3500 - 4);
      ctx.globalAlpha = 1;
    }
  } else {
    // South Pattern & Breakouts operational references (PAT1 Sq -3.22 NM, ghosted Abeam 29L 0..+1.19 NM)
    const xSq = xOfAlong(SQUARE_LEG_ALONG_FT);

    // Square leg / OHB rejoin merge line (-3.22 NM)
    if (xSq >= pad.left && xSq <= pad.left + plotW) {
      ctx.strokeStyle = '#94a3b8';
      ctx.globalAlpha = 0.42;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(xSq, pad.top);
      ctx.lineTo(xSq, pad.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.9;
      ctx.font = markFont;
      ctx.fillStyle = colMuted;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('Sq', xSq + (isLarge ? 5 : 3), yField - rwyHalfH - 2);
    }

    // Ghosted Abeam Runway 29L reference bar at 1,892' Field (TH 0 -> DER +1.19 NM)
    const rwyX = Math.min(xTh, xDer);
    const rwyW = Math.max(6, Math.abs(xDer - xTh));
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(148, 163, 184, 0.26)';
    ctx.fillRect(rwyX, yField - rwyHalfH, rwyW, rwyHalfH * 2);
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.65)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    ctx.strokeRect(rwyX + 0.5, yField - rwyHalfH, rwyW - 1, rwyHalfH * 2);
    ctx.setLineDash([]);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(xTh - 0.5, yField - rwyHalfH - 0.5, isLarge ? 2.5 : 2, rwyHalfH * 2 + 1);

    ctx.font = isLarge
      ? '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      : '700 8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = colMuted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Abeam 29L', (xTh + xDer) * 0.5, yField - rwyHalfH - 3);
  }

  // Corridor filter helper (-6,500..+2,000 ft Runway & Circuit vs < -6,500 ft South Pattern & Breakouts)
  const inCorridor = (crossFt) => (
    corridorId === 'runway'
      ? (crossFt >= VERTICAL_CIRCUIT_SOUTH_FT && crossFt <= VERTICAL_CIRCUIT_NORTH_FT)
      : crossFt < VERTICAL_CIRCUIT_SOUTH_FT
  );

  // Numbered Top-N cluster badges (#1..#10) belonging to this corridor (drawn back-to-front so #1 stays on top)
  const clusterPins = [];
  if (Array.isArray(clusters) && clusters.length > 0) {
    for (let i = clusters.length - 1; i >= 0; i--) {
      const cl = clusters[i];
      const c = cl?.centroid;
      if (!c || !Number.isFinite(c.alongFt) || !Number.isFinite(c.crossFt) || !Number.isFinite(c.alt)) continue;
      if (!inCorridor(c.crossFt)) continue;
      if (c.alongFt < alongMin || c.alongFt > alongMax || c.alt < altMin || c.alt > altMax) continue;
      const px = xOfAlong(c.alongFt);
      const py = yOfAlt(c.alt);
      const rank = cl.rank ?? (i + 1);
      const isSel = selectedClusterRank != null && rank === selectedClusterRank;
      const accent = tierColorHex(cl.dominantTier ?? (cl.redCount > 0 ? 3 : cl.towerHitlCount > 0 ? 2 : 1));
      const r = isLarge ? (isSel ? 11 : 9.5) : (isSel ? 8.5 : 7.2);

      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.lineWidth = isSel ? 2.4 : 1.6;
      ctx.strokeStyle = isSel ? '#fef08a' : 'rgba(2, 10, 16, 0.92)';
      ctx.stroke();

      ctx.font = isLarge
        ? '800 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
        : '800 8.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.fillStyle = (cl.dominantTier === 1 || cl.dominantTier === 'yellow') ? '#09111f' : '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(rank), px, py + 0.5);

      clusterPins.push({ cluster: cl, rank, x: px, y: py, r });
    }
  }

  // Collision X marks in this corridor
  if (Array.isArray(collisions) && collisions.length > 0) {
    for (let i = 0; i < collisions.length; i++) {
      const ev = collisions[i];
      if (!ev || !Number.isFinite(ev.alongFt) || !Number.isFinite(ev.crossFt)) continue;
      if (!inCorridor(ev.crossFt)) continue;
      const alt = ev.cAlt ?? ev.tAlt ?? ev.alt;
      if (!Number.isFinite(alt) || ev.alongFt < alongMin || ev.alongFt > alongMax || alt < altMin || alt > altMax) continue;
      const px = xOfAlong(ev.alongFt);
      const py = yOfAlt(alt);
      const arm = isLarge ? 6.2 : 4.6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(px - arm, py - arm);
      ctx.lineTo(px + arm, py + arm);
      ctx.moveTo(px + arm, py - arm);
      ctx.lineTo(px - arm, py + arm);
      ctx.lineWidth = isLarge ? 4.6 : 3.8;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.92)';
      ctx.stroke();
      ctx.lineWidth = isLarge ? 2.4 : 1.9;
      ctx.strokeStyle = '#ff3b3b';
      ctx.stroke();
    }
  }

  // Highlight ring for currently selected encounter if in this corridor
  if (selectedEvent && Number.isFinite(selectedEvent.alongFt) && Number.isFinite(selectedEvent.crossFt) && inCorridor(selectedEvent.crossFt)) {
    const alt = selectedEvent.cAlt ?? selectedEvent.tAlt ?? selectedEvent.alt;
    if (Number.isFinite(alt) && selectedEvent.alongFt >= alongMin && selectedEvent.alongFt <= alongMax && alt >= altMin && alt <= altMax) {
      const px = xOfAlong(selectedEvent.alongFt);
      const py = yOfAlt(alt);
      ctx.beginPath();
      ctx.arc(px, py, isLarge ? 9.5 : 7.5, 0, Math.PI * 2);
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(2, 10, 16, 0.85)';
      ctx.stroke();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#fef08a';
      ctx.stroke();
    }
  }

  // Pinned click marker ring
  if (pinned && pinned.corridor === corridorId && Number.isFinite(pinned.alongFt) && Number.isFinite(pinned.altFt)) {
    const px = xOfAlong(pinned.alongFt);
    const py = yOfAlt(pinned.altFt);
    ctx.beginPath();
    ctx.arc(px, py, isLarge ? 7 : 5.5, 0, Math.PI * 2);
    ctx.lineWidth = 2.8;
    ctx.strokeStyle = 'rgba(2, 10, 16, 0.8)';
    ctx.stroke();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = corridorId === 'runway' ? '#38bdf8' : '#34d399';
    ctx.stroke();
  }

  // Live hover crosshair
  if (hover && hover.corridor === corridorId && Number.isFinite(hover.alongFt) && Number.isFinite(hover.altFt)) {
    const px = xOfAlong(hover.alongFt);
    const py = yOfAlt(hover.altFt);
    const hCol = corridorId === 'runway' ? '#7dd3fc' : '#6ee7b7';
    ctx.strokeStyle = hCol;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, py);
    ctx.lineTo(pad.left + plotW, py);
    ctx.moveTo(px, pad.top);
    ctx.lineTo(px, pad.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    ctx.beginPath();
    ctx.arc(px, py, isLarge ? 5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(2, 10, 16, 0.75)';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = hCol;
    ctx.stroke();
  }

  ctx.restore(); // end plot clip

  // Plot border
  ctx.strokeStyle = colBorder;
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.left + 0.5, pad.top + 0.5, plotW - 1, plotH - 1);

  // Bottom axis caption
  ctx.fillStyle = colMuted;
  ctx.font = '9px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillText('NM from 29L TH', pad.left + plotW, cssH - 1);

  if (!hasData) {
    ctx.fillStyle = colMuted;
    ctx.font = '11px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(emptyMessage, pad.left + plotW / 2, pad.top + plotH / 2);
  } else if (isDelta) {
    ctx.fillStyle = colText;
    ctx.globalAlpha = 0.82;
    ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('Blue \u2212 fewer \u00b7 Red + more', pad.left + 5, pad.top + 4);
    ctx.globalAlpha = 1;
  }

  ctx.restore();
  return { pad, plotW, plotH, alongMin, alongMax, altMin, altMax, clusterPins };
}

/**
 * Creates the Vert Tab DOM, per-instance KDE canvas cache, ResizeObserver, hover crosshair,
 * click pocket lookup, and 50/50 Expand / Solo layout controller inside `panelVertical`.
 */
export function createVerticalTabController({
  panelVertical,
  state,
  timers,
  overlay,
  isDisposed,
  setHotSpotWide,
  requestMapDraw,
  getActiveDesigns,
  datasetDesignsByRunId,
  hasValidShelfPair,
  hasActiveReplay,
  activeSliceClusters,
  activeSliceCollisions,
  buildEncounterDetailNodes,
  getReplayProgBox,
  pushOverlayState,
}) {
  const kdeCache = new WeakMap();
  let vertHover = null; // { corridor: 'runway' | 'downwind', alongFt, altFt, localVal }
  let vertPick = null; // { corridor: 'runway' | 'downwind', alongFt, altFt, clusterRank, matches, idx }
  let vertExpanded = false; // 50/50 split screen beside top-down 2D heat map
  let vertSolo = null; // null | 'runway' | 'downwind'
  const vertGeomByCorridor = { runway: null, downwind: null };

  // ---- Persistent Vertical Tab Canvases ----------------------------------
  const vertHintEl = h(
    'p',
    { class: 'hs-vert-hint' },
    'Final left \u2192 Departures right \u00b7 Hover \u00b7 Click to replay',
  );
  const btnVertShowBoth = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-xs',
      hidden: true,
      title: 'Show both Runway & Circuit and South Pattern & Breakouts profiles',
    },
    'Show Both',
  );
  const btnVertExpand = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-xs',
      'aria-pressed': 'false',
      title: 'Expand side profiles to 50/50 split beside the top-down 2D heat map',
    },
    '\u2922 Expand',
  );
  const vertToolbar = h(
    'div',
    { class: 'hs-vert-toolbar' },
    vertHintEl,
    h('div', { class: 'hs-vert-toolbar-actions' }, btnVertShowBoth, btnVertExpand),
  );
  const vertRunwayStatEl = h('span', { class: 'hs-vert-stat hs-mono' }, '\u2014');
  const vertDownwindStatEl = h('span', { class: 'hs-vert-stat hs-mono' }, '\u2014');
  const btnSoloRunway = h(
    'button',
    {
      type: 'button',
      class: 'hs-icon-btn hs-vert-solo-btn',
      'aria-pressed': 'false',
      'aria-label': 'Solo Runway & Circuit full height beside 2D map',
      title: 'Solo Runway & Circuit full height beside 2D map',
    },
    '\u2922',
  );
  const btnSoloDownwind = h(
    'button',
    {
      type: 'button',
      class: 'hs-icon-btn hs-vert-solo-btn',
      'aria-pressed': 'false',
      'aria-label': 'Solo South Pattern & Breakouts full height beside 2D map',
      title: 'Solo South Pattern & Breakouts full height beside 2D map',
    },
    '\u2922',
  );
  const canvasVertRunway = h('canvas', {
    class: 'hs-vert-canvas',
    role: 'img',
    'aria-label': 'Runway and Circuit vertical profile, from 2,000 feet north to 6,500 feet south of 29L',
  });
  const canvasVertDownwind = h('canvas', {
    class: 'hs-vert-canvas',
    role: 'img',
    'aria-label': 'South Pattern and Breakouts vertical profile, more than 6,500 feet south of 29L',
  });
  const vertRunwayCard = h(
    'figure',
    { class: 'hs-vert-card' },
    h(
      'figcaption',
      {
        class: 'hs-vert-head',
        title: 'Runway 29L, initial/break, departures, and inner circuit downwind/perch (+0.3 NM N to 1.1 NM S of 29L).',
      },
      h(
        'span',
        { class: 'hs-vert-title-wrap' },
        h('span', { class: 'hs-vert-swatch is-runway', 'aria-hidden': 'true' }),
        h('span', { class: 'hs-vert-title' }, 'Runway & Circuit'),
      ),
      h('span', { class: 'hs-vert-head-right' }, vertRunwayStatEl, btnSoloRunway),
    ),
    canvasVertRunway,
  );
  const vertDownwindCard = h(
    'figure',
    { class: 'hs-vert-card' },
    h(
      'figcaption',
      {
        class: 'hs-vert-head',
        title: 'Outer south pattern (1.5 NM Grob / 2.0 NM Harvard downwind), SI base, breakouts (4,000\'/4,500\') & rejoins (> 1.1 NM S of 29L).',
      },
      h(
        'span',
        { class: 'hs-vert-title-wrap' },
        h('span', { class: 'hs-vert-swatch is-downwind', 'aria-hidden': 'true' }),
        h('span', { class: 'hs-vert-title' }, 'South Pattern & Breakouts'),
      ),
      h('span', { class: 'hs-vert-head-right' }, vertDownwindStatEl, btnSoloDownwind),
    ),
    canvasVertDownwind,
  );
  const vertReadoutEl = h(
    'div',
    { class: 'hs-vert-readout', 'aria-live': 'polite' },
    'Hover either profile for altitude & zone, or click a hot spot to inspect & replay.',
  );
  const vertPocketWrap = h('div', { class: 'hs-vert-pocket', hidden: true });

  panelVertical.append(
    vertToolbar,
    h('div', { class: 'hs-vert-grid' }, vertRunwayCard, vertDownwindCard),
    vertReadoutEl,
    vertPocketWrap,
  );

  // ---- Layout & Guide Sync -----------------------------------------------
  function syncLayout() {
    const onVert = state.inspectorOpen && state.activeTab === 'vertical';
    const wide = Boolean(vertExpanded && onVert);
    const solo = onVert ? vertSolo : null;
    panelVertical.classList.toggle('is-vert-expanded', wide);
    panelVertical.classList.toggle('is-vert-solo', Boolean(solo));
    vertRunwayCard.hidden = solo === 'downwind';
    vertDownwindCard.hidden = solo === 'runway';

    btnVertExpand.textContent = wide ? '\u2921 Compact' : '\u2922 Expand';
    btnVertExpand.setAttribute('aria-pressed', String(wide));
    btnVertExpand.classList.toggle('hs-btn-primary', wide);
    btnVertShowBoth.hidden = !solo;

    const updateSoloBtn = (btn, id, name) => {
      const active = solo === id;
      btn.textContent = active ? '\u2921' : '\u2922';
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('is-active', active);
      btn.title = active ? 'Show both vertical profiles' : `Solo ${name} full height beside 2D map`;
      btn.setAttribute('aria-label', btn.title);
    };
    updateSoloBtn(btnSoloRunway, 'runway', 'Runway & Circuit');
    updateSoloBtn(btnSoloDownwind, 'downwind', 'South Pattern & Breakouts');

    setHotSpotWide?.(wide);
    if (onVert) {
      timers?.after?.(0, () => {
        if (!isDisposed() && state.inspectorOpen && state.activeTab === 'vertical') {
          renderCanvases();
        }
      });
    }
  }

  function buildGuidePayload() {
    const active = Boolean(
      state.overlayVisible
      && state.viewMode === '2d'
      && state.inspectorOpen
      && state.activeTab === 'vertical'
      && state.meta
      && !hasActiveReplay(),
    );
    if (!active) return null;
    return {
      active: true,
      alongMin: vertGeomByCorridor.runway?.alongMin ?? VERTICAL_GRID_SPEC.alongMin,
      alongMax: vertGeomByCorridor.runway?.alongMax ?? VERTICAL_GRID_SPEC.alongMax,
      hoveredCorridor: vertHover?.corridor ?? null,
      hoveredAlongFt: vertHover?.alongFt ?? null,
      hoveredAltFt: vertHover?.altFt ?? null,
      pinnedCorridor: vertPick?.corridor ?? null,
      pinnedAlongFt: vertPick?.alongFt ?? null,
    };
  }

  function syncGuideOnly() {
    overlay.setVerticalGuide?.(buildGuidePayload());
    requestMapDraw?.();
  }

  // ---- Stats, Readout & Pocket Lookup ------------------------------------
  function formatCorridorHeaderStat(vert, corridorId, isDelta) {
    if (!state.meta || !vert) return '\u2014';
    const corr = corridorId === 'runway' ? vert.runwayCorridor : vert.downwindCorridor;
    if (!corr) return '\u2014';
    if (isDelta) {
      const dRate = Number.isFinite(corr.deltaRate)
        ? corr.deltaRate
        : (Number.isFinite(corr.rateA) && Number.isFinite(corr.rateB) ? corr.rateA - corr.rateB : null);
      if (Number.isFinite(dRate)) {
        return `\u0394 ${fmtSigned(dRate)}/hr`;
      }
      return '\u0394 active';
    }
    const count = Number.isFinite(corr.corridorCount) ? corr.corridorCount : (corr.count ?? 0);
    const hours = Number.isFinite(vert.hours) && vert.hours > 0
      ? vert.hours
      : (Number.isFinite(corr.denom) && corr.denom > 0 ? corr.denom : (state.slice?.kpis?.hours ?? 0));
    const total = Number.isFinite(vert.totalCount) && vert.totalCount > 0
      ? vert.totalCount
      : ((vert.runwayCorridor?.corridorCount ?? vert.runwayCorridor?.count ?? 0)
        + (vert.downwindCorridor?.corridorCount ?? vert.downwindCorridor?.count ?? 0)
        + (vert.northCount ?? 0));
    const rate = hours > 0 ? count / hours : 0;
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
    return `${fmtRate(rate)}/hr \u00b7 ${pct}%`;
  }

  function renderReadout() {
    clear(vertReadoutEl);
    const vert = state.slice?.vertical ?? null;
    if (!state.meta || !vert) {
      vertReadoutEl.textContent = 'Load a campaign to inspect altitude profiles.';
      return;
    }
    const isDelta = state.mode === 'delta';
    if (!vertHover) {
      const northN = isDelta ? (vert.northCountA ?? 0) : (vert.northCount ?? 0);
      const base = 'Hover either profile for altitude & zone, or click a hot spot to inspect & replay.';
      vertReadoutEl.textContent = northN > 0
        ? `${base} (${fmtInt(northN)} north of 29L not shown)`
        : base;
      return;
    }

    const altRounded = Math.round(vertHover.altFt / 10) * 10;
    const distStr = fmtAlong29L(vertHover.alongFt);
    const sampleCross = vertHover.corridor === 'runway' ? 0 : -10500;
    const rawZone = pilotLocationLabel(vertHover.alongFt, sampleCross, altRounded);
    const zoneShort = rawZone.replace(/\s*\([^)]*\)\s*$/, '');
    const corr = vertHover.corridor === 'runway' ? vert.runwayCorridor : vert.downwindCorridor;
    let densityCue = '';
    if (isDelta && Number.isFinite(vertHover.localVal)) {
      const peak = Number(corr?.maxAbsVal) || 0;
      if (peak > 0 && Math.abs(vertHover.localVal) >= peak * 0.03) {
        densityCue = vertHover.localVal < 0 ? 'Reduced (\u2212\u0394)' : 'Increased (+\u0394)';
      } else {
        densityCue = 'Near-zero \u0394';
      }
    } else if (Number.isFinite(vertHover.localVal) && (corr?.maxVal ?? 0) > 0) {
      const rel = vertHover.localVal / corr.maxVal;
      if (rel >= 0.55) densityCue = 'Hot core';
      else if (rel >= 0.18) densityCue = 'Active pocket';
      else if (rel >= 0.03) densityCue = 'Light activity';
      else densityCue = 'Clear';
    }

    vertReadoutEl.append(
      h('strong', { class: 'hs-mono' }, `${fmtInt(altRounded)}' MSL \u00b7 ${distStr}`),
      document.createTextNode(` \u00b7 ${zoneShort}`),
      densityCue ? h('span', { class: 'hs-vert-readout-cue' }, ` \u00b7 ${densityCue}`) : '',
    );
  }

  function eventRunwayFrameAndAlt(ev) {
    if (!ev) return null;
    let alongFt = ev.alongFt;
    let crossFt = ev.crossFt;
    if (!Number.isFinite(alongFt) || !Number.isFinite(crossFt)) {
      const x = Number.isFinite(ev.cx) ? ev.cx : (Number.isFinite(ev.x) ? ev.x : ev.tx);
      const y = Number.isFinite(ev.cy) ? ev.cy : (Number.isFinite(ev.y) ? ev.y : ev.ty);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const f = toRunway29LFrame(x, y);
        alongFt = f.alongFt;
        crossFt = f.crossFt;
      }
    }
    const altFt = ev.cAlt ?? ev.tAlt ?? ev.alt;
    if (!Number.isFinite(alongFt) || !Number.isFinite(crossFt) || !Number.isFinite(altFt)) return null;
    return { alongFt, crossFt, altFt };
  }

  function severityWeightOf(ev) {
    if (!ev) return 0;
    if (ev.collision || ev.primaryKind === 'collision') return 5;
    if (ev.nmac || ev.maxTier === 3 || ev.severity === 'red') return 4;
    if (ev.hasTowerHitl || ev.maxTier === 2) return 3;
    if (ev.maxTier === 1) return 2;
    return 1;
  }

  function findVerticalPocketMatches(corridor, clickAlongFt, clickAltFt, clickPxX, clickPxY) {
    const s = state.slice;
    if (!s) return { clusterRank: null, matches: [] };
    const inCorridor = (crossFt) => (
      corridor === 'runway'
        ? (crossFt >= VERTICAL_CIRCUIT_SOUTH_FT && crossFt <= VERTICAL_CIRCUIT_NORTH_FT)
        : crossFt < VERTICAL_CIRCUIT_SOUTH_FT
    );

    // 1. Check if user clicked directly on a numbered #1..#10 cluster pin on the Vert canvas.
    const geom = vertGeomByCorridor[corridor];
    let hitCluster = null;
    if (geom?.clusterPins?.length && Number.isFinite(clickPxX) && Number.isFinite(clickPxY)) {
      let bestD = 12;
      for (const pin of geom.clusterPins) {
        const d = Math.hypot(pin.x - clickPxX, pin.y - clickPxY);
        if (d <= bestD) {
          bestD = d;
          hitCluster = pin.cluster;
        }
      }
    }
    if (hitCluster && Array.isArray(hitCluster.replayExamples) && hitCluster.replayExamples.length > 0) {
      const normalized = hitCluster.replayExamples.slice(0, 3).map((ex) => {
        const f = eventRunwayFrameAndAlt(ex);
        return f ? { ...ex, alongFt: f.alongFt, crossFt: f.crossFt, cAlt: ex.cAlt ?? f.altFt } : ex;
      });
      return { clusterRank: hitCluster.rank ?? null, matches: normalized };
    }

    // 2. Otherwise search collisions + sampled events + cluster replayExamples in this corridor.
    const pool = [];
    const seen = new Set();
    const pushCandidate = (ev) => {
      if (!ev) return;
      const f = eventRunwayFrameAndAlt(ev);
      if (!f || !inCorridor(f.crossFt)) return;
      const key = `${ev.sIdx ?? ''}:${Math.round(Number(ev.t ?? ev.tTriggerSec ?? 0) * 10)}:${ev.idA ?? ''}:${ev.idB ?? ''}:${ev.primaryKind ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      const dNorm = Math.hypot((f.alongFt - clickAlongFt) / 1200, (f.altFt - clickAltFt) / 200);
      pool.push({
        ev: { ...ev, alongFt: f.alongFt, crossFt: f.crossFt, cAlt: ev.cAlt ?? f.altFt },
        dNorm,
        sev: severityWeightOf(ev),
      });
    };

    for (const ev of activeSliceCollisions()) pushCandidate(ev);
    const samples = state.mode === 'delta' ? (s.sampleEventsA ?? []) : (s.sampleEvents ?? []);
    for (const ev of samples) pushCandidate(ev);
    for (const cl of activeSliceClusters()) {
      if (!Array.isArray(cl?.replayExamples)) continue;
      for (const ex of cl.replayExamples) pushCandidate(ex);
    }

    let nearby = pool.filter((p) => p.dNorm <= 3.5);
    if (nearby.length === 0) {
      nearby = pool.filter((p) => p.dNorm <= 5.5);
    }
    nearby.sort((a, b) => {
      if (Math.abs(a.dNorm - b.dNorm) <= 0.35 && a.sev !== b.sev) return b.sev - a.sev;
      return a.dNorm - b.dNorm;
    });
    return { clusterRank: null, matches: nearby.slice(0, 3).map((p) => p.ev) };
  }

  function renderPocketCard() {
    clear(vertPocketWrap);
    if (!vertPick || state.activeTab !== 'vertical') {
      vertPocketWrap.hidden = true;
      return;
    }
    vertPocketWrap.hidden = false;

    const dismissBtn = h(
      'button',
      {
        type: 'button',
        class: 'hs-icon-btn',
        'aria-label': 'Dismiss selected vertical pocket',
        title: 'Dismiss pocket inspector',
        onclick: () => {
          vertPick = null;
          state.selectedEvent = null;
          renderPocketCard();
          renderCanvases();
          pushOverlayState();
        },
      },
      '\u2715',
    );

    if (!vertPick.matches.length) {
      const altRounded = Math.round(vertPick.altFt / 10) * 10;
      vertPocketWrap.appendChild(
        h(
          'section',
          { class: 'hs-event-pinned', 'aria-label': 'Vertical pocket lookup note' },
          h(
            'div',
            { class: 'hs-insp-head' },
            h('strong', { class: 'hs-insp-title' }, 'No sampled events right there'),
            dismissBtn,
          ),
          h(
            'p',
            { class: 'hs-vert-pocket-empty' },
            `Nothing sampled near ${fmtInt(altRounded)}' MSL (${fmtAlong29L(vertPick.alongFt)}). Click a shaded hot spot or numbered cluster.`,
          ),
        ),
      );
      return;
    }

    const safeIdx = Math.min(Math.max(0, vertPick.idx), vertPick.matches.length - 1);
    vertPick.idx = safeIdx;
    const ev = vertPick.matches[safeIdx];
    const tierInfo = tierInfoFor(ev.maxTier ?? (ev.severity === 'red' ? 3 : ev.hasTowerHitl ? 2 : 1));
    const { kv, replayRow } = buildEncounterDetailNodes(ev, null);
    const evAlt = Math.round((ev.cAlt ?? ev.tAlt ?? ev.alt ?? vertPick.altFt) / 10) * 10;
    const evAlong = Number.isFinite(ev.alongFt) ? ev.alongFt : vertPick.alongFt;
    const evCross = Number.isFinite(ev.crossFt) ? ev.crossFt : (vertPick.corridor === 'runway' ? 0 : -10500);
    const evZone = pilotLocationLabel(evAlong, evCross, evAlt).replace(/\s*\([^)]*\)\s*$/, '');
    const titlePrefix = vertPick.clusterRank ? `Cluster #${vertPick.clusterRank}` : 'Pocket Event';

    const card = h(
      'section',
      { class: 'hs-event-pinned', 'aria-label': 'Selected vertical pocket encounter inspector' },
      h(
        'div',
        { class: 'hs-insp-head' },
        h('strong', { class: 'hs-insp-title' }, `${titlePrefix} \u00b7 ${safeKindLabel(ev.primaryKind)}`),
        h(
          'div',
          { class: 'hs-run-actions' },
          ...(ev.hasPilotError === true ? [h('span', { class: 'hs-pilot-error-badge' }, 'Pilot error')] : []),
          h('span', { class: `hs-tier-badge ${tierInfo.cls}` }, h('span', { class: 'hs-dot', 'aria-hidden': 'true' }), tierInfo.shortLabel),
          dismissBtn,
        ),
      ),
      h('p', { class: 'hs-vert-pocket-loc hs-mono' }, `${fmtInt(evAlt)}' MSL \u00b7 ${fmtAlong29L(evAlong)} \u00b7 ${evZone}`),
    );

    if (vertPick.matches.length > 1) {
      const exRow = h('div', { class: 'hs-ex-switcher', role: 'group', 'aria-label': 'Nearby pocket encounter examples' });
      vertPick.matches.forEach((_m, i) => {
        exRow.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: `hs-btn hs-btn-xs${i === safeIdx ? ' hs-btn-primary' : ''}`,
              'aria-pressed': String(i === safeIdx),
              onclick: () => {
                vertPick.idx = i;
                state.selectedEvent = vertPick.matches[i];
                renderPocketCard();
                renderCanvases();
                pushOverlayState();
              },
            },
            `Ex ${i + 1}`,
          ),
        );
      });
      card.appendChild(exRow);
    }

    card.append(kv, replayRow, getReplayProgBox());
    vertPocketWrap.appendChild(card);
  }

  function renderCanvases() {
    const vert = state.slice?.vertical ?? null;
    const activeIds = UI_TIERS.filter((t) => state.activeTiers[t.id]).map((t) => t.id);
    const singleTierId = activeIds.length === 1 ? activeIds[0] : null;
    const isDelta = state.mode === 'delta';
    const emptyMessage = !state.meta
      ? 'Load a campaign to view vertical corridor profiles'
      : (isDelta && !vert
        ? 'Switch to Map mode to view vertical corridor profiles'
        : 'No events in this corridor for active slice');
    const clusters = activeSliceClusters();
    const collisions = activeSliceCollisions();

    vertRunwayStatEl.textContent = formatCorridorHeaderStat(vert, 'runway', isDelta);
    vertDownwindStatEl.textContent = formatCorridorHeaderStat(vert, 'downwind', isDelta);

    const designRunId = (state.mode === 'delta' && state.deltaPreset === 'design_b_minus_a' && hasValidShelfPair())
      ? state.shelf.compareBId
      : state.shelf.activeId;
    const hasDatasetDesigns = Boolean(designRunId && datasetDesignsByRunId.has(designRunId));
    const designs = hasDatasetDesigns
      ? (datasetDesignsByRunId.get(designRunId) ?? null)
      : (state.meta?.designs ?? (typeof getActiveDesigns === 'function' ? getActiveDesigns() : null));

    vertGeomByCorridor.runway = drawVerticalCorridor(canvasVertRunway, vert?.runwayCorridor ?? null, {
      kdeCache,
      corridorId: 'runway',
      isDelta,
      singleTierId,
      emptyMessage,
      clusters,
      collisions,
      selectedClusterRank: state.selectedClusterRank,
      selectedEvent: state.selectedEvent,
      hover: vertHover,
      pinned: vertPick,
      designs,
    });
    vertGeomByCorridor.downwind = drawVerticalCorridor(canvasVertDownwind, vert?.downwindCorridor ?? null, {
      kdeCache,
      corridorId: 'downwind',
      isDelta,
      singleTierId,
      emptyMessage,
      clusters,
      collisions,
      selectedClusterRank: state.selectedClusterRank,
      selectedEvent: state.selectedEvent,
      hover: vertHover,
      pinned: vertPick,
      designs,
    });
    renderReadout();
    renderPocketCard();
  }

  function bindVerticalCanvasEvents(canvas, corridorId) {
    const pointerToVert = (ev) => {
      const geom = vertGeomByCorridor[corridorId];
      if (!geom) return null;
      const rect = canvas.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      const { pad, plotW, plotH, alongMin, alongMax, altMin, altMax } = geom;
      if (px < pad.left || px > pad.left + plotW || py < pad.top || py > pad.top + plotH) return null;
      const alongFt = alongMin + ((px - pad.left) / plotW) * (alongMax - alongMin);
      const altFt = altMin + (1 - (py - pad.top) / plotH) * (altMax - altMin);
      return { px, py, alongFt, altFt };
    };

    canvas.addEventListener('pointermove', (ev) => {
      if (isDisposed() || !state.meta || !state.slice?.vertical) return;
      const hit = pointerToVert(ev);
      if (!hit) {
        if (vertHover) {
          vertHover = null;
          renderCanvases();
          syncGuideOnly();
        }
        return;
      }
      const grid = corridorId === 'runway'
        ? state.slice.vertical.runwayCorridor
        : state.slice.vertical.downwindCorridor;
      const localVal = sampleVerticalGridAt(grid, hit.alongFt, hit.altFt, state.mode === 'delta');
      vertHover = { corridor: corridorId, alongFt: hit.alongFt, altFt: hit.altFt, localVal };
      renderCanvases();
      syncGuideOnly();
    });

    canvas.addEventListener('pointerleave', () => {
      if (!vertHover) return;
      vertHover = null;
      renderCanvases();
      syncGuideOnly();
    });

    canvas.addEventListener('click', (ev) => {
      if (isDisposed() || !state.meta || !state.slice?.vertical) return;
      const hit = pointerToVert(ev);
      if (!hit) return;
      const { clusterRank, matches } = findVerticalPocketMatches(corridorId, hit.alongFt, hit.altFt, hit.px, hit.py);
      vertPick = {
        corridor: corridorId,
        alongFt: hit.alongFt,
        altFt: hit.altFt,
        clusterRank,
        matches,
        idx: 0,
      };
      state.selectedClusterRank = clusterRank;
      state.selectedEvent = matches[0] ?? null;
      renderCanvases();
      pushOverlayState();
    });
  }

  bindVerticalCanvasEvents(canvasVertRunway, 'runway');
  bindVerticalCanvasEvents(canvasVertDownwind, 'downwind');

  btnVertExpand.addEventListener('click', () => {
    vertExpanded = !vertExpanded;
    if (!vertExpanded) vertSolo = null;
    syncLayout();
  });
  btnVertShowBoth.addEventListener('click', () => {
    vertSolo = null;
    syncLayout();
  });
  btnSoloRunway.addEventListener('click', () => {
    if (vertSolo === 'runway') {
      vertSolo = null;
    } else {
      vertSolo = 'runway';
      vertExpanded = true;
    }
    syncLayout();
  });
  btnSoloDownwind.addEventListener('click', () => {
    if (vertSolo === 'downwind') {
      vertSolo = null;
    } else {
      vertSolo = 'downwind';
      vertExpanded = true;
    }
    syncLayout();
  });

  let vertResizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    vertResizeObserver = new ResizeObserver(() => {
      if (!isDisposed() && state.inspectorOpen && state.activeTab === 'vertical' && state.meta) {
        renderCanvases();
      }
    });
    vertResizeObserver.observe(panelVertical);
  }

  return {
    syncLayout,
    buildGuidePayload,
    renderCanvases,
    renderPocketCard,
    resetOnSlice() {
      vertHover = null;
      vertPick = null;
    },
    resetOnTabChange(tabId) {
      vertHover = null;
      if (tabId !== 'vertical' && (vertExpanded || vertSolo)) {
        vertExpanded = false;
        vertSolo = null;
      }
    },
    resetOnClose() {
      vertHover = null;
      vertExpanded = false;
      vertSolo = null;
    },
    clearExpandedForReplay() {
      if (vertExpanded || vertSolo) {
        vertExpanded = false;
        vertSolo = null;
        syncLayout();
      }
    },
    handleEscape() {
      if (state.inspectorOpen && state.activeTab === 'vertical' && (vertSolo || vertExpanded)) {
        if (vertSolo) vertSolo = null;
        else vertExpanded = false;
        syncLayout();
        return true;
      }
      return false;
    },
    dispose() {
      try { vertResizeObserver?.disconnect(); } catch { /* ignore */ }
      vertResizeObserver = null;
      vertHover = null;
      vertPick = null;
      vertExpanded = false;
      vertSolo = null;
    },
  };
}
