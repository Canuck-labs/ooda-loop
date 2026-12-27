// Three.js scene kit, terrain/photo/sun constants, shader grading, route/PFL/aircraft/ejection sync,
// lighting, and WebGL software-renderer probe for Traffic Sim's 3D view (split out of view3d.js in Step 5k.3).
// Never imports `three` statically (THREE is passed in; wide lines use dynamic import()).
import { altToZ, createStandInMesh, disposeAircraftMesh, blurProp } from '../../ui-kit/three-aircraft.js';
import {
  createCt156Model, CT156_UNIT_LENGTH, PAINT_DEFAULT, setCt156Crew, setGear, setControls, setSpeedBrake, CT156_GEAR_TRAVEL_S,
} from '../../ui-kit/ct156-model.js';
import { createCt102bModel } from '../../ui-kit/ct102b-model.js';
import { createCt157Model } from '../../ui-kit/ct157-model.js';
import { T6_LENGTH_FT, lengthRatioFor } from './types.js';
import {
  conflictLevels, isFlying, aircraftColor, MIN_RING_PX, pflCircleLayout, pflWindCircleLayout, calculateGlideFootprint, shouldShowGlideFootprint,
} from './map2d.js';
import { createAirfieldScenery, disposeAirfieldScenery, DEFAULT_FLOOR_FT } from './scenery3d.js';
import { createAirfieldFurniture, disposeAirfieldFurniture } from './furniture3d.js';
import { createOsmFeatures, disposeOsmFeatures } from './osm3d.js';
import { createLandmarks, disposeLandmarks, createWindsocks, updateWindsocks, disposeWindsocks } from './landmarks3d.js';
import { createRunwayMarkings, disposeRunwayMarkings } from './runway-markings.js';
import { createBaseBuildings, disposeBaseBuildings, BASE_BOX_FT } from './base-buildings3d.js';
import { SHADOW_PATCHES } from './ground-shadows-data.js';
import { ejectionAt, EJECTION } from './ejection.js';
import { trueAltFt } from './weather.js';
import { createEjectionModel, poseEjectionModel, disposeEjectionModel } from './ejection3d.js';
import {
  createApproachMarks, updateApproachMarks, disposeApproachMarks, grobWindowMark, updateGrobWindow, baselineWindowMark, updateBaselineWindow,
} from './approach3d.js';
import { AIRFIELD_CORE_BOUNDS_FT } from './airfield-core-ground.js';
import {
  ALT_SCALE, CT156_FLAP_TRAVEL_S, finite, hdgRadOf, createAttitude, attitudeForDisplay, applyPose,
  moveToward, mainWheelLiftFt, aircraftDrawZ, flapDegAt, targetConfigFor, planeLengthFt, modelKindFor,
  standInKindFor, isCockpitTarget,
} from './view3d-camera.js';

export const PHOTO_SPAN_FT = 105_600; // ten miles each way
/**
 * The outermost, softest ring: thirty nautical miles each way, out past Old Wives Lake (the owner's ruling; TR-70). One 2,048 px square at
 * Esri zoom 11 (about 178 ft a pixel), so about 16 MB and some 80 tiles, at every quality.
 */
export const OUTER_PHOTO_SPAN_FT = 364_560;
export const MID_SPAN_FT = 30_000;
/**
 * On High the middle tier covers the pattern lines plus a mile (the owner's ruling): a square round the built-in Moose Jaw Pattern 1 points plus 6,076 ft, about 9 x 7 NM
 * in true feet (TR-67). It is four 4,096 px squares (about 6.8 ft a pixel, Esri zoom 15), not one 8,192 px canvas,
 * which some browsers refuse.
 */
export const PATTERN_MID_SPAN_FT = 55_500;
export const PATTERN_MID_CENTER_FT = Object.freeze({ x: -3_500, y: -7_700 });
/** The four squares' centres, west to east then south to north. */
export const PATTERN_MID_QUADS = Object.freeze([-1, 1].flatMap((dy) => [-1, 1].map((dx) => Object.freeze({
  x: PATTERN_MID_CENTER_FT.x + (dx * PATTERN_MID_SPAN_FT) / 4,
  y: PATTERN_MID_CENTER_FT.y + (dy * PATTERN_MID_SPAN_FT) / 4,
}))));
/** The sharpest ground (Esri zoom 18, about 1.3 ft a pixel): a box round both runway ends and the flight line. */
export const TIGHT_SPAN_FT = 7_600;
export const TIGHT_CENTER_FT = Object.freeze({ x: -400, y: -125 }); // divided by 1.2 to true feet (TR-67)
/** Each High pattern square's ground grid, cells a side: about 108 ft a cell, a little coarser than the height data's 80 ft (TR-117). */
export const GROUND_CELLS = 256;
/** Held flat under the real ground (TR-117): the sharp square round the runways and flight line, and the base buildings' box. */
export const FLAT_GROUND_BOXES = Object.freeze([
  Object.freeze({ minX: TIGHT_CENTER_FT.x - TIGHT_SPAN_FT / 2, maxX: TIGHT_CENTER_FT.x + TIGHT_SPAN_FT / 2, minY: TIGHT_CENTER_FT.y - TIGHT_SPAN_FT / 2, maxY: TIGHT_CENTER_FT.y + TIGHT_SPAN_FT / 2 }),
  BASE_BOX_FT,
]);
/**
 * Sun direction for the Traffic scene: a golden late-afternoon raking sun from the south-west, 19° above the horizon
 * (TR-279, est.; was 30°, TR-134), lengthening live shadows (~2.9× height) and sharpening terrain relief.
 */
export const SUN_AZIMUTH_DEG = 225;
export const SUN_ELEVATION_DEG = 19;
/** Towards the sun for the ground's slope shading and projected aircraft shadows, x east, y north, z up. */
const SUN_AZ_RAD = (SUN_AZIMUTH_DEG * Math.PI) / 180;
const SUN_EL_RAD = (SUN_ELEVATION_DEG * Math.PI) / 180;
const SUN_FROM = Object.freeze({
  x: Math.sin(SUN_AZ_RAD) * Math.cos(SUN_EL_RAD),
  y: Math.cos(SUN_AZ_RAD) * Math.cos(SUN_EL_RAD),
  z: Math.sin(SUN_EL_RAD),
});
/** Shading-only terrain slope exaggeration so gentle Saskatchewan river valleys and coulees pop without altering true heights (TR-279, est.). */
const RELIEF_SHADE_GAIN = 2.8;
/** Maximum AGL height for the raking-sun projected aircraft ground shadow in High mode (TR-279, est.; was 45 ft vertical contact shadow). */
const SHADOW_MAX_AGL_FT = 260;

/**
 * The satellite photo's colour grade (TR-146; deeper shadow/midtone contrast tuned in TR-279, the owner's ruling).
 * Esri's photo comes out hazy and flat, so grass and concrete read as near the same grey. Applied to every photo layer
 * in the shader, on the photo's own colours before slope shading and perspective aerial haze. Values are estimates, set
 * by eye on CYMJ; all three at 1 gives the photo as it was.
 */
export const PHOTO_GRADE = Object.freeze({ contrast: 1.28, saturation: 1.38, gamma: 1.04 });

function gradePhoto(material, { detailSplat = false, detailUniform = null, hazeUniform = null } = {}) {
  const { contrast, saturation, gamma } = PHOTO_GRADE;
  const f = (n) => n.toFixed(3);
  const casGlsl = detailSplat ? `
    #ifdef USE_MAP
    if (uDetailOn > 0.5) {
      // High-only 5-tap AMD FidelityFX CAS (TR-248, est. sharpness ~0.72) with anti-shimmer scale gate and transparent-edge clamp.
      vec2 ts = vec2(textureSize(map, 0));
      vec2 px = 1.0 / max(ts, vec2(1.0));
      float texelPerPx = max(length(fwidth(vMapUv * ts)), 0.001);
      float casFade = 1.0 - smoothstep(1.2, 3.0, texelPerPx);
      if (casFade > 0.001 && diffuseColor.a > 0.5) {
        vec4 tN = texture2D(map, vMapUv + vec2(0.0, px.y));
        vec4 tS = texture2D(map, vMapUv - vec2(0.0, px.y));
        vec4 tE = texture2D(map, vMapUv + vec2(px.x, 0.0));
        vec4 tW = texture2D(map, vMapUv - vec2(px.x, 0.0));
        vec3 sC = c;
        vec3 sN = tN.a > 0.5 ? pow(max(tN.rgb, vec3(0.0)), vec3(1.0 / 2.2)) : sC;
        vec3 sS = tS.a > 0.5 ? pow(max(tS.rgb, vec3(0.0)), vec3(1.0 / 2.2)) : sC;
        vec3 sE = tE.a > 0.5 ? pow(max(tE.rgb, vec3(0.0)), vec3(1.0 / 2.2)) : sC;
        vec3 sW = tW.a > 0.5 ? pow(max(tW.rgb, vec3(0.0)), vec3(1.0 / 2.2)) : sC;
        vec3 mn = min(sC, min(min(sN, sS), min(sE, sW)));
        vec3 mx = max(sC, max(max(sN, sS), max(sE, sW)));
        vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
        vec3 wCas = amp * (-0.175 * casFade);
        c = clamp((sC + (sN + sS + sE + sW) * wCas) / (1.0 + 4.0 * wCas), 0.0, 1.0);
      }
    }
    #endif` : '';
  const detailGlsl = detailSplat ? `
    if (uDetailOn > 0.5) {
      // Overview-aware 4-octave Nyquist-safe world-space detail: circuit-altitude quarter-section prairie furrows (48-95 ft, TR-279)
      // plus 14.0 ft, 3.0 ft, and 0.65 ft close-in octaves (TR-248, High only, est.)
      float ftPerPx = length(fwidth(vWorldPos.xy));
      float fMacro  = 1.0 - smoothstep(16.0, 52.0, ftPerPx);
      float fCoarse = 1.0 - smoothstep(3.5, 10.0, ftPerPx);
      float fMed    = 1.0 - smoothstep(0.8, 2.6, ftPerPx);
      float fFine   = 1.0 - smoothstep(0.18, 0.55, ftPerPx);
      float detailAny = max(fMacro, max(fCoarse, max(fMed, fFine)));
      if (detailAny > 0.001) {
        float greenness = smoothstep(0.01, 0.12, c.g - c.r);
        float warmness = smoothstep(0.02, 0.14, c.r - c.b) * (1.0 - greenness * 0.7);
        float neutralness = clamp(1.0 - max(greenness, warmness), 0.0, 1.0);
        float macroPat = 0.0;
        vec2 macroGrad = vec2(0.0);
        if (fMacro > 0.001) {
          // Mask off neutral bright concrete/runways so plowed rows stay strictly on prairie grass & fields.
          float prairieMask = clamp(greenness + warmness * 1.15, 0.0, 1.0) * (1.0 - smoothstep(0.66, 0.86, luma));
          if (prairieMask > 0.01) {
            vec2 qSec = floor(vWorldPos.xy / 2640.0);
            float dirBit = step(0.5, gdHash21(qSec));
            vec2 furrowScale = mix(vec2(1.0 / 48.0, 1.0 / 260.0), vec2(1.0 / 260.0, 1.0 / 48.0), dirBit);
            vec3 nFurrow = gdNoiseGrad(vWorldPos.xy * furrowScale);
            vec3 nPatch  = gdNoiseGrad(vWorldPos.xy * (1.0 / 95.0));
            float mW = fMacro * prairieMask;
            macroPat = ((nFurrow.x - 0.5) * 0.72 + (nPatch.x - 0.5) * 0.45) * mW;
            macroGrad = (nFurrow.yz * furrowScale * 1.35 + nPatch.yz * (0.65 / 95.0)) * mW;
          }
        }
        vec3 n0 = (fCoarse > 0.001) ? gdNoiseGrad(vWorldPos.xy * (1.0 / 14.0)) : vec3(0.5, 0.0, 0.0);
        vec3 n1 = (fMed    > 0.001) ? gdNoiseGrad(vWorldPos.xy * (1.0 / 3.0))  : vec3(0.5, 0.0, 0.0);
        vec3 n2 = (fFine   > 0.001) ? gdNoiseGrad(vWorldPos.xy * (1.0 / 0.65)) : vec3(0.5, 0.0, 0.0);
        float d0 = (n0.x - 0.5) * fCoarse;
        float d1 = (n1.x - 0.5) * fMed;
        float d2 = (n2.x - 0.5) * fFine;
        float grassPat  = d0 * 0.55 + d1 * 0.55 + d2 * 0.45;
        float soilPat   = d0 * 0.60 + d1 * 0.50 + d2 * 0.45;
        float gravelPat = d0 * 0.35 + d1 * 0.40 + d2 * 0.75;
        float pat = greenness * grassPat + warmness * soilPat + neutralness * gravelPat;
        // Analytical noise-gradient directional slope lighting from SUN_FROM (weighted by active octave fades)
        vec2 grad = macroGrad * 6.0 + n0.yz * (1.20 * fCoarse / 14.0) + n1.yz * (0.55 * fMed / 3.0) + n2.yz * (0.45 * fFine / 0.65);
        vec3 sunDir = vec3(${f(SUN_FROM.x)}, ${f(SUN_FROM.y)}, ${f(SUN_FROM.z)});
        float slopeLit = clamp(dot(normalize(vec3(-grad.x * 0.45, -grad.y * 0.45, 1.0)), sunDir) - sunDir.z, -0.32, 0.32);
        float modLuma = clamp(pat * 0.30 + macroPat * 0.28 + slopeLit * 0.32, -0.26, 0.26);
        vec3 tint = clamp(
          vec3(1.0 + modLuma)
            + vec3(-0.020, 0.026, -0.016) * ((pat + macroPat * 0.6) * greenness)
            + vec3(0.022, 0.010, -0.022) * ((pat + macroPat * 0.6) * warmness),
          vec3(0.74),
          vec3(1.26)
        );
        c = clamp(c * tint, 0.0, 1.0);
      }
    }` : '';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uHazeOn = hazeUniform ?? { value: 0.0 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
varying vec3 vWorldPos;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    if (detailSplat) {
      shader.uniforms.uDetailOn = detailUniform ?? { value: 1.0 };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uDetailOn;
uniform float uHazeOn;
varying vec3 vWorldPos;

float gdHash21(vec2 p) {
  p = mod(p, 4096.0);
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 gdNoiseGrad(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = gdHash21(i);
  float b = gdHash21(i + vec2(1.0, 0.0));
  float c = gdHash21(i + vec2(0.0, 1.0));
  float d = gdHash21(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;
  return vec3(
    a + k1 * u.x + k2 * u.y + k3 * u.x * u.y,
    du.x * (k1 + k3 * u.y),
    du.y * (k2 + k3 * u.x)
  );
}`);
    } else {
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uHazeOn;
varying vec3 vWorldPos;`);
    }
    shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
  {
    vec3 c = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(1.0 / 2.2)); // to display tones${casGlsl}
    c = (c - 0.5) * ${f(contrast)} + 0.5;
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, ${f(saturation)});
    c = pow(clamp(c, 0.0, 1.0), vec3(${f(gamma)}));${detailGlsl}
    if (uHazeOn > 0.5) {
      // Aerial-perspective distance haze (perspective views only; 100% crisp inside ~1.8 NM, soft sky blend past 3-25 NM; TR-279, est.)
      float camDist = distance(vWorldPos, cameraPosition);
      float hazeT = max(0.0, camDist - 11000.0);
      float hazeAmt = clamp(1.0 - exp(-hazeT / 48000.0), 0.0, 0.86);
      c = mix(c, vec3(0.788, 0.863, 0.925), hazeAmt);
    }
    diffuseColor.rgb = pow(c, vec3(2.2));
  }`);
  };
  material.customProgramCacheKey = () => (detailSplat ? 'photo-grade-detail-v3' : 'photo-grade-v3');
  return material;
}

// ---------------------------------------------------------------------------
// Routes, in three.js

/** What a route's line looks like, so a changed route is found without comparing every point again (O(1) cached per path array; Z8). */
const routePathSumCache = new WeakMap();
export function routeSignature(route) {
  const path = route.path ?? [];
  let sumStr;
  const len = path.length;
  const p0 = len > 0 ? path[0] : null;
  const pMid = len > 0 ? path[len >> 1] : null;
  const pLast = len > 0 ? path[len - 1] : null;
  const cached = len > 0 ? routePathSumCache.get(path) : null;
  if (
    cached
    && cached.len === len
    && cached.p0 === p0 && cached.x0 === p0.x && cached.y0 === p0.y && cached.a0 === p0.alt
    && cached.pMid === pMid && cached.xm === pMid.x && cached.ym === pMid.y && cached.am === pMid.alt
    && cached.pLast === pLast && cached.xl === pLast.x && cached.yl === pLast.y && cached.al === pLast.alt
  ) {
    sumStr = cached.sumStr;
  } else {
    let sum = 0;
    for (let i = 0; i < len; i++) {
      const p = path[i];
      sum += (i + 1) * (finite(p.x) * 1.3 + finite(p.y) * 1.7 + finite(p.alt) * 2.3);
    }
    sumStr = sum.toFixed(3);
    if (len > 0) {
      routePathSumCache.set(path, {
        len,
        p0, x0: p0.x, y0: p0.y, a0: p0.alt,
        pMid, xm: pMid.x, ym: pMid.y, am: pMid.alt,
        pLast, xl: pLast.x, yl: pLast.y, al: pLast.alt,
        sumStr,
      });
    }
  }
  return `${route.kind}|${route.open ? 'o' : 'c'}|${route.color}|${len}|${sumStr}|${route.lineScale ?? 1}|${route.lineOpacity ?? 1}|${route.onGround ? 'g' : 'h'}`;
}

// A pattern is a closed loop, entries and splits open lines. Entries are dashed and splits dotted, as on the 2D map.
export const DASH_FT = Object.freeze({ entry: [500, 350], split: [120, 380], pfl: [500, 250] });
/**
 * How wide and how solid the routes are drawn in 3D, in pixels and 0-1, with a thin dark edge either side so they
 * stand out on the photo (the owner's ruling: more contrast). The owner's ruling: the first wide lines (3 px with a
 * 2.5 px solid edge) were too thick and opaque, "somewhere in the middle" of those and the old 1 px lines; these
 * are that middle. Plain WebGL lines are always 1 px, so these use three's own wide lines; without them the routes
 * fall back to the thin lines.
 */
const ROUTE_LINE_PX = Object.freeze({ pattern: 2, other: 1.5, edge: 1 });
const ROUTE_LINE_OPACITY = Object.freeze({ line: 0.75, edge: 0.45 });
const ROUTE_EDGE_COLOR = '#0b1620';
/** The PFL circle on the 3D ground (layer "PFL ground circle"), drawn as on the map: pink circle, red spoke to Low Key. */
export const PFL_CIRCLE_COLOR = '#ff9bce';
export const PFL_SPOKE_COLOR = '#ff6b6b';
export const PFL_WIND_COLOR = '#f5c542';
export const GLIDE_RING_COLOR = '#38bdf8';
/** Feet above the ground the PFL lines are drawn, so the photo doesn't hide them. */
export const GROUND_LINE_LIFT_FT = 8;

let fatLinesPromise = null;
/**
 * three's own wide lines (Line2, LineMaterial, LineGeometry from three/addons, part of the three package the 3D view
 * already loads; no new library). Loaded with the 3D view only. Null when they can't load: the thin lines are used.
 */
export function loadFatLines() {
  fatLinesPromise ??= Promise.all([
    import('three/addons/lines/Line2.js'),
    import('three/addons/lines/LineMaterial.js'),
    import('three/addons/lines/LineGeometry.js'),
  ]).then(([a, b, c]) => ({ Line2: a.Line2, LineMaterial: b.LineMaterial, LineGeometry: c.LineGeometry }))
    .catch((err) => {
      fatLinesPromise = null;
      console.warn('Wide 3D lines could not be loaded; drawing thin ones:', err);
      return null;
    });
  return fatLinesPromise;
}

/** How many T-6s flying at once get the full Harvard model (55 draw calls each); later ones get the ui-kit's plain T-6 (about 10). */
/** How strongly the own aircraft's blurred prop disc shows from the seat (TR-152; an estimate by eye, as the Formation sim's). */
export const PROP_DISC_INSIDE_OPACITY = 0.2;
export const MAX_FULL_T6 = 24;
/**
 * The full Harvard model is only worth its draw calls when the aircraft is drawn this many pixels long or more
 * (zoomed right in on it); smaller than that the plain T-6 looks the same. Once full it is kept until it is under
 * FULL_MODEL_KEEP_PX, so a wheel notch across the line does not build it over and over.
 */
export const FULL_MODEL_PX = 120;
export const FULL_MODEL_KEEP_PX = 100;

/** How long an aircraft is drawn on screen, in pixels, at a zoom. */
export const planePx = (zoom) => (planeLengthFt(zoom) * zoom) / 1000;

/** Whether an aircraft drawn `px` long gets the full model, given whether it has it now. */
export const wantsFullModel = (px, wasFull) => px > (wasFull ? FULL_MODEL_KEEP_PX : FULL_MODEL_PX);

/** The caution ring's radius in feet: the caution distance, or MIN_RING_PX on screen (as on the 2D map) if that is smaller. */
export const ringRadiusFt = (cautionLatFt, zoom) => Math.max(cautionLatFt, MIN_RING_PX / (zoom / 1000));

const RING_SEGMENTS = 64;
const RING_COLORS = Object.freeze({ calm: '#9bb8c6', caution: '#f5c542', conflict: '#ff6b6b' });
const GRID_STEP_FT = 2000;
const GRID_CELLS = 100;

const numberOf = (id) => String(id).replace(/\D+/g, '') || String(id);

/** How dark the baked shadows' darkest part is drawn (an estimate). */
const SHADOW_STRENGTH = 0.6;

/**
 * The baked ground shadows (tools/blender/bake-shadows.py; TR-133, TR-135): one see-through dark sheet per patch (the flight line and
 * base, each landmark, the radar), drawn just after the paint and under the buildings. Each sheet is a grid so it can lie on the real
 * ground (applyGround); its picture loads once, and until then the sheet is clear.
 */
function createGroundShadows(THREE, onChange = null) {
  const group = new THREE.Group();
  group.name = 'ground-shadows';
  group.visible = false;
  const base = (typeof import.meta !== 'undefined' && /** @type {any} */ (import.meta).env?.BASE_URL) || '/';
  const canUseRedR8 = typeof createImageBitmap === 'function' && Boolean(THREE?.RedFormat && THREE?.ImageBitmapLoader);
  for (const P of SHADOW_PATCHES) {
    const w = P.x1 - P.x0, h = P.y1 - P.y0;
    const geometry = new THREE.PlaneGeometry(w, h, Math.max(1, Math.min(32, Math.ceil(w / 150))), Math.max(1, Math.min(32, Math.ceil(h / 150))));
    const material = new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0, depthWrite: false, fog: false, side: THREE.FrontSide });
    // Read .r from alphaMap so WebGL2 R8 grayscale shadow sheets work (and fallback RGBA grayscale PNGs have r==g==b; Z4).
    material.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <alphamap_fragment>',
        '#ifdef USE_ALPHAMAP\n\tdiffuseColor.a *= texture2D( alphaMap, vAlphaMapUv ).r;\n#endif',
      );
    };
    material.customProgramCacheKey = () => 'ground-shadow-r8';
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `ground-shadows-${P.name}`;
    mesh.position.set((P.x0 + P.x1) / 2, (P.y0 + P.y1) / 2, 0);
    mesh.renderOrder = -0.45;
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    const url = `${base}media/traffic-shadows/${P.name}.png`;
    if (canUseRedR8) {
      const loader = new THREE.ImageBitmapLoader().setOptions({ imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      loader.loadAsync(url).then((bitmap) => {
        if (group.userData.disposed) {
          bitmap.close?.();
          return;
        }
        const texture = new THREE.Texture(bitmap);
        texture.flipY = false;
        texture.format = THREE.RedFormat;
        texture.internalFormat = 'R8';
        texture.colorSpace = THREE.NoColorSpace;
        texture.needsUpdate = true;
        material.alphaMap = texture;
        material.opacity = SHADOW_STRENGTH;
        material.needsUpdate = true;
        onChange?.();
      }, () => {
        if (group.userData.disposed || typeof globalThis.Image === 'undefined') return;
        new THREE.TextureLoader().load(url, (texture) => {
          if (group.userData.disposed) { texture.dispose(); return; }
          material.alphaMap = texture;
          material.opacity = SHADOW_STRENGTH;
          material.needsUpdate = true;
          onChange?.();
        });
      });
    } else if (typeof globalThis.Image !== 'undefined') {
      new THREE.TextureLoader().load(url, (texture) => {
        if (group.userData.disposed) { texture.dispose(); return; }
        material.alphaMap = texture;
        material.opacity = SHADOW_STRENGTH;
        material.needsUpdate = true;
        onChange?.();
      });
    }
  }
  group.updateMatrix();
  group.matrixAutoUpdate = false;
  return group;
}

/**
 * Soft 64×64 canvas radial-gradient oval for High-only wheel contact shadows (TR-246; ALL-37 compliant: no renderer.shadowMap).
 * Returns null gracefully in headless Node where `document` is absent.
 */
function createContactShadowTexture(THREE) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 30);
  g.addColorStop(0.0, 'rgba(0, 0, 0, 1.0)');
  g.addColorStop(0.28, 'rgba(0, 0, 0, 0.72)');
  g.addColorStop(0.62, 'rgba(0, 0, 0, 0.24)');
  g.addColorStop(0.92, 'rgba(0, 0, 0, 0.03)');
  g.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/**
 * The three.js objects for one scene: the routes (one line each), an aircraft each (made when it first flies), a
 * caution ring round each flying aircraft, a line dropping from each to the ground, and the ground grid. sync() makes
 * what is missing, moves what is there and frees what has gone; dispose() frees the lot. `root` is the group to add
 * to the scene. models: { ct156, ct156Perf, standin }, each (THREE, { color, number, paint }) returning a mesh, for tests.
 */
export function createSceneKit(THREE, { models = null, fatLines = null, initialLow = false, onChange = () => {} } = {}) {
  const planeAnims = new Map(); // aircraft id -> { gearT, flapAt, flapDeg, parked, meshRef, appliedGearT, appliedFlapDeg, appliedParked }
  const markAnimsDirty = () => {
    for (const anim of planeAnims.values()) {
      anim.appliedGearT = NaN;
      anim.appliedFlapDeg = NaN;
      anim.appliedParked = undefined;
    }
    onChange();
  };
  models ??= defaultModels(markAnimsDirty);
  const root = new THREE.Group();
  const routeLines = new Map(); // route id -> { line, sig, edge }
  const resolution = { width: 1, height: 1 }; // the canvas size, which the wide lines need to be drawn in pixels
  const planes = new Map(); // aircraft id -> { mesh, kind, paint }
  let prevSyncTime = null;
  let allowEjectedTarget = false;
  const chutes = new Map(); // ejected aircraft id -> its seat and parachute (ejection3d.js)
  const chuteStates = new Map(); // ejected aircraft id -> { st, since, scale, z, group }
  const approach = createApproachMarks(THREE); // the window, the 3° intercept and the aim line (approach3d.js, TR-78)
  root.add(approach);
  const grobWindow = createApproachMarks(THREE); // the Grob's own window box when its design moves it (the co-author's ruling)
  root.add(grobWindow);
  const baselineWindow = createApproachMarks(THREE); // faint 0.75 NM baseline ghost Window when custom design moves Window (TR-284)
  root.add(baselineWindow);
  const rings = new Map(); // aircraft id -> LineLoop
  const planeAttitudes = new Map(); // aircraft id -> latest attitudeForDisplay() result
  const attitude = createAttitude();
  let disposed = false;

  // The ring is one circle shared by every ring, scaled to the caution distance; three colours shared too.
  const ringPoints = [];
  for (let i = 0; i < RING_SEGMENTS; i++) ringPoints.push(new THREE.Vector3(Math.cos((i / RING_SEGMENTS) * Math.PI * 2), Math.sin((i / RING_SEGMENTS) * Math.PI * 2), 0));
  const ringGeometry = new THREE.BufferGeometry().setFromPoints(ringPoints);
  const ringMaterials = Object.fromEntries(Object.entries(RING_COLORS).map(([level, color]) => [level, new THREE.LineBasicMaterial({ color, transparent: level === 'calm', opacity: level === 'calm' ? 0.45 : 1, fog: false })]));

  // One line-segment object for every drop line, with pre-allocated lineDistance to avoid per-frame computeLineDistances() allocations (Z8).
  const DROP_FLOATS = 6; // two ends of three numbers, per aircraft
  let dropCapacity = 64 * DROP_FLOATS; // room for 64 aircraft to start with
  const newDropGeometry = (floats) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(floats), 3));
    geometry.setAttribute('lineDistance', new THREE.BufferAttribute(new Float32Array(floats / 3), 1));
    geometry.setDrawRange(0, 0);
    return geometry;
  };
  let dropGeometry = newDropGeometry(dropCapacity);
  const dropMaterial = new THREE.LineDashedMaterial({ color: '#8fc4ff', dashSize: 150, gapSize: 100, transparent: true, opacity: 0.85, fog: false });
  const drops = new THREE.LineSegments(dropGeometry, dropMaterial);
  drops.frustumCulled = false;
  drops.updateMatrix();
  drops.matrixAutoUpdate = false;
  root.add(drops);
  let dropCount = 0;
  let targetedId = null;
  let lastScene = null;
  let cachedApproachMarks = null;

  // Batched aircraft ground rings in a single LineSegments draw call (replaces per-aircraft LineLoops; Z8).
  const SHADOW_RING_RADIUS_FT = 120;
  const RING_COS = new Float32Array(RING_SEGMENTS);
  const RING_SIN = new Float32Array(RING_SEGMENTS);
  for (let i = 0; i < RING_SEGMENTS; i++) {
    const a = (i / RING_SEGMENTS) * Math.PI * 2;
    RING_COS[i] = Math.cos(a) * SHADOW_RING_RADIUS_FT;
    RING_SIN[i] = Math.sin(a) * SHADOW_RING_RADIUS_FT;
  }
  const SHADOW_RING_VERTS = RING_SEGMENTS * 2;
  let shadowRingCapacity = 64;
  const newShadowRingGeometry = (maxAircraft) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(maxAircraft * SHADOW_RING_VERTS * 3), 3));
    geometry.setDrawRange(0, 0);
    return geometry;
  };
  let shadowRingGeometry = newShadowRingGeometry(shadowRingCapacity);
  const shadowMaterial = new THREE.LineBasicMaterial({ color: '#58a6ff', transparent: true, opacity: 0.6, fog: false });
  const shadowRings = new THREE.LineSegments(shadowRingGeometry, shadowMaterial);
  shadowRings.frustumCulled = false;
  shadowRings.updateMatrix();
  shadowRings.matrixAutoUpdate = false;
  root.add(shadowRings);
  // High-only procedural ground detail toggle, perspective aerial-haze uniform, and pooled ground shadows (TR-246, TR-279).
  const groundDetailUniform = { value: 1.0 };
  const groundHazeUniform = { value: 0.0 };
  let contactShadowTex = null;
  const contactShadowGeometry = new THREE.PlaneGeometry(1, 1);
  const contactShadows = new Map(); // aircraft id -> Mesh

  // Outermost photo ring (OUTER_PHOTO_SPAN_FT), under everything else (camera always above: FrontSide; Z3).
  const outerGeometry = new THREE.PlaneGeometry(OUTER_PHOTO_SPAN_FT, OUTER_PHOTO_SPAN_FT);
  const outerMaterial = gradePhoto(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.95, depthWrite: false, fog: false, side: THREE.FrontSide }), { hazeUniform: groundHazeUniform });
  const outerMesh = new THREE.Mesh(outerGeometry, outerMaterial);
  outerMesh.renderOrder = -5;
  outerMesh.visible = false;
  outerMesh.updateMatrix();
  outerMesh.matrixAutoUpdate = false;
  root.add(outerMesh);

  // Satellite photo ground plane
  const photoGeometry = new THREE.PlaneGeometry(PHOTO_SPAN_FT, PHOTO_SPAN_FT);
  const photoMaterial = gradePhoto(new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    fog: false,
    side: THREE.FrontSide,
  }), { hazeUniform: groundHazeUniform });
  const photoMesh = new THREE.Mesh(photoGeometry, photoMaterial);
  // The ground photos are see-through, so they draw in a fixed order, coarsest first and sharpest on top;
  // left to sort by distance from the camera they swap, and a coarser one could hide a sharper one (the owner's ruling).
  // Negative, so everything else, the route lines included, still draws over the ground.
  photoMesh.renderOrder = -4;
  photoMesh.visible = false;
  photoMesh.updateMatrix();
  photoMesh.matrixAutoUpdate = false;
  root.add(photoMesh);

  // Middle tier (Performance): sharper imagery for about three miles round the field
  const midGeometry = new THREE.PlaneGeometry(MID_SPAN_FT, MID_SPAN_FT);
  const midMaterial = gradePhoto(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.97, depthWrite: false, fog: false, side: THREE.FrontSide }), { hazeUniform: groundHazeUniform });
  const midMesh = new THREE.Mesh(midGeometry, midMaterial);
  midMesh.renderOrder = -3;
  midMesh.visible = false;
  midMesh.updateMatrix();
  midMesh.matrixAutoUpdate = false;
  root.add(midMesh);
  // High-only: four 256x256 terrain squares (PATTERN_MID_QUADS), lazily built only when High mode is active (Z9).
  let patternMid = null;
  let lastGroundHeights = null;
  let groundVersion = null; // the heights' version the squares and landmarks were last draped with; null: flat
  let prevFloor = NaN;

  function drapePatternMid(heights) {
    if (!patternMid) return;
    const side = GROUND_CELLS + 1;
    const cell = PATTERN_MID_SPAN_FT / 2 / GROUND_CELLS;
    for (const { geometry, q } of patternMid) {
      const pos = geometry.attributes.position;
      const col = geometry.attributes.color;
      for (let k = 0; k < pos.count; k++) pos.setZ(k, heights ? heights.offsetAt(q.x + pos.getX(k), q.y + pos.getY(k)) : 0);
      for (let r = 0; r < side; r++) {
        for (let c = 0; c < side; c++) {
          const k = r * side + c;
          if (heights) {
            // Rows run north to south. Shading-only slope gain (RELIEF_SHADE_GAIN) + subtle warm/cool directional tint
            // lets gentle Saskatchewan valleys and coulees pop without altering true terrain heights (TR-279).
            const rise = (pos.getZ(r * side + Math.min(side - 1, c + 1)) - pos.getZ(r * side + Math.max(0, c - 1))) / (2 * cell);
            const riseN = (pos.getZ(Math.max(0, r - 1) * side + c) - pos.getZ(Math.min(side - 1, r + 1) * side + c)) / (2 * cell);
            const sRise = rise * RELIEF_SHADE_GAIN;
            const sRiseN = riseN * RELIEF_SHADE_GAIN;
            const lambert = (-sRise * SUN_FROM.x - sRiseN * SUN_FROM.y + SUN_FROM.z) / Math.hypot(sRise, sRiseN, 1) / SUN_FROM.z;
            const shade = Math.min(1.30, Math.max(0.55, lambert)) * heights.shadeAt(q.x + pos.getX(k), q.y + pos.getY(k));
            const warm = Math.max(-0.25, Math.min(0.25, lambert - 1));
            col.setXYZ(
              k,
              Math.min(1.34, Math.max(0.50, shade * (1 + warm * 0.14))),
              Math.min(1.32, Math.max(0.52, shade * (1 + warm * 0.04))),
              Math.min(1.30, Math.max(0.54, shade * (1 - warm * 0.18))),
            );
          } else {
            col.setXYZ(k, 1, 1, 1);
          }
        }
      }
      pos.needsUpdate = true;
      col.needsUpdate = true;
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
    }
  }

  function ensurePatternMid() {
    if (patternMid) return patternMid;
    patternMid = PATTERN_MID_QUADS.map((q) => {
      const geometry = new THREE.PlaneGeometry(PATTERN_MID_SPAN_FT / 2, PATTERN_MID_SPAN_FT / 2, GROUND_CELLS, GROUND_CELLS);
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.position.count * 3).fill(1), 3));
      const material = gradePhoto(new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.97, depthWrite: true, fog: false, side: THREE.FrontSide }), { detailSplat: true, detailUniform: groundDetailUniform, hazeUniform: groundHazeUniform });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = 'pattern-ground';
      mesh.renderOrder = -3;
      mesh.visible = false;
      const z = Number.isFinite(prevFloor) ? prevFloor - 1.75 : DEFAULT_FLOOR_FT - 1.75;
      mesh.position.set(q.x, q.y, z);
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      root.add(mesh);
      return { mesh, material, geometry, q };
    });
    if (lastGroundHeights) drapePatternMid(lastGroundHeights);
    return patternMid;
  }

  /** Drapes the pattern squares and stands the landmarks on the ground: heights is ground-heights3d.js's, or null to lay all flat. */
  function applyGround(heights) {
    lastGroundHeights = heights;
    const version = heights ? heights.version : null;
    if (version === groundVersion) return;
    groundVersion = version;
    drapePatternMid(heights);
    if (landmarks.userData.drape) {
      landmarks.userData.drape(heights);
    } else {
      for (const g of landmarks.children) {
        g.position.z = DEFAULT_FLOOR_FT + (heights ? heights.offsetAt(g.position.x, g.position.y) : 0);
        g.updateMatrix();
      }
      landmarks.updateMatrixWorld(true);
    }
    furniture.userData.drape?.(heights); // the approach lights, off the flat airfield
    osmFeatures?.userData.drape?.(heights); // the roads and power lines
    // The shadow sheets lie on the same ground, a hair above it.
    for (const sheet of groundShadows.children) {
      const pos = sheet.geometry.attributes.position;
      for (let k = 0; k < pos.count; k++) pos.setZ(k, heights ? heights.offsetAt(sheet.position.x + pos.getX(k), sheet.position.y + pos.getY(k)) : 0);
      pos.needsUpdate = true;
      sheet.geometry.computeBoundingSphere();
    }
  }

  // Sharpest tier: zoom-18 imagery over the runways and flight line (transparent until tiles arrive)
  const tightGeometry = new THREE.PlaneGeometry(TIGHT_SPAN_FT, TIGHT_SPAN_FT);
  const tightMaterial = gradePhoto(new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, fog: false, side: THREE.FrontSide }), { detailSplat: true, detailUniform: groundDetailUniform, hazeUniform: groundHazeUniform });
  const tightMesh = new THREE.Mesh(tightGeometry, tightMaterial);
  tightMesh.renderOrder = -1;
  tightMesh.visible = false;
  tightMesh.updateMatrix();
  tightMesh.matrixAutoUpdate = false;
  root.add(tightMesh);

  // High-resolution core ground mesh (Runways, taxiways, ramp)
  const coreGeometry = new THREE.PlaneGeometry(AIRFIELD_CORE_BOUNDS_FT.width, AIRFIELD_CORE_BOUNDS_FT.height);
  const coreMaterial = gradePhoto(new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.98,
    depthWrite: false,
    fog: false,
    side: THREE.FrontSide,
  }), { hazeUniform: groundHazeUniform });
  const coreMesh = new THREE.Mesh(coreGeometry, coreMaterial);
  coreMesh.renderOrder = -2;
  coreMesh.visible = false;
  coreMesh.position.set(AIRFIELD_CORE_BOUNDS_FT.centerX, AIRFIELD_CORE_BOUNDS_FT.centerY, 0);
  coreMesh.updateMatrix();
  coreMesh.matrixAutoUpdate = false;
  root.add(coreMesh);
  // Runway 29L/11R's paint as flat shapes over the photo, sharp at any range (TR-98)
  const runwayPaint = createRunwayMarkings(THREE);
  runwayPaint.visible = false;
  root.add(runwayPaint);
  // The buildings' and landmarks' shadows on the ground, baked in Blender from the same sun (TR-133, TR-135).
  const groundShadows = createGroundShadows(THREE, onChange);
  root.add(groundShadows);

  // 3D Airfield Scenery: Control Tower, 4 Arch Hangars, South Apron
  const scenery = createAirfieldScenery(THREE, { onChange });
  root.add(scenery);
  // Lights, PAPIs, signs, the parked Harvards and the ramp vehicles (TR-141); High-only furniture lazy in Performance (Z9).
  const furniture = createAirfieldFurniture(THREE, DEFAULT_FLOOR_FT, { onChange, includeHigh: !initialLow });
  root.add(furniture);
  // Every other base building (PMQs, offices, annexes) as simple boxes: three instanced draw calls (TR-69)
  const baseBuildings = createBaseBuildings(THREE, { floor: DEFAULT_FLOOR_FT });
  root.add(baseBuildings);

  // Circuit landmarks (Window Farm, Sukanen, Fiat Farm, Arrow Trees): always on; shelterbelt trees lazy in Performance (Z9).
  const landmarks = createLandmarks(THREE, { floor: DEFAULT_FLOOR_FT, includeTrees: !initialLow });
  root.add(landmarks);
  const windsocks = createWindsocks(THREE, { floor: DEFAULT_FLOOR_FT });
  root.add(windsocks);
  // Roads and power lines from OpenStreetMap (TR-147, TR-248): High-only, lazily built only when High mode is active (Z9).
  let osmFeatures = null;
  function ensureOsmFeatures() {
    if (osmFeatures) return osmFeatures;
    const z = Number.isFinite(prevFloor) ? prevFloor : DEFAULT_FLOOR_FT;
    osmFeatures = createOsmFeatures(THREE, z, { flatBox: FLAT_GROUND_BOXES[0] });
    if (lastGroundHeights) osmFeatures.userData.drape?.(lastGroundHeights);
    root.add(osmFeatures);
    osmFeatures.updateMatrixWorld(true);
    return osmFeatures;
  }
  if (!initialLow) {
    ensurePatternMid();
    ensureOsmFeatures();
  }
  /**
   * Performance (TR-152, TR-273): no roads, power lines or tree rows, no parked aircraft, ramp vehicles or signs, and no
   * cosmetic farm livestock/cars (cows, pigs, scrapped cars; landmark buildings stay). High shows them all (built lazily on
   * demand when switching from Performance -> High; Z9).
   */
  let treeRows = null;
  let highOnlyCosmetics = null;
  let qualityShown = null;
  const COSMETIC_LANDMARKS = new Set(['south-feedlot-cows', 'fiat-farm-cars', 'window-farm-pigs']);
  function showForQuality(low) {
    if (low === qualityShown) return;
    qualityShown = low;
    groundDetailUniform.value = low ? 0.0 : 1.0;
    runwayPaint.userData.setDetailEnabled?.(!low);
    if (low) {
      for (const cs of contactShadows.values()) cs.visible = false;
    } else {
      if (!contactShadowTex) contactShadowTex = createContactShadowTexture(THREE);
      ensurePatternMid();
      ensureOsmFeatures();
      furniture.userData.ensureHigh?.();
      landmarks.userData.ensureTrees?.();
      treeRows = null; // refresh cache to pick up lazily built trees
      highOnlyCosmetics = null; // refresh cache to pick up lazily built corridor farmyards
    }
    if (osmFeatures) osmFeatures.visible = !low;
    for (const name of ['parked-aircraft', 'ramp-vehicles', 'taxiway-signs']) {
      const part = furniture.getObjectByName(name);
      if (part) part.visible = !low;
    }
    treeRows ??= [];
    if (!treeRows.length) landmarks.traverse((o) => { if (o.isInstancedMesh && /trees/.test(o.name)) treeRows.push(o); });
    for (const t of treeRows) t.visible = !low;
    highOnlyCosmetics ??= [];
    if (!highOnlyCosmetics.length) {
      landmarks.traverse((o) => {
        if ((o.isInstancedMesh && COSMETIC_LANDMARKS.has(o.name)) || o.userData?.highOnly) highOnlyCosmetics.push(o);
      });
    }
    for (const c of highOnlyCosmetics) c.visible = !low;
  }

  const grid = new THREE.GridHelper(GRID_STEP_FT * GRID_CELLS, GRID_CELLS, '#2c5a44', '#1c3a30');
  grid.rotation.x = Math.PI / 2; // GridHelper lies in X-Z; the ground here is X-Y
  grid.material.fog = false;
  grid.updateMatrix();
  grid.matrixAutoUpdate = false;
  root.add(grid);

  function syncRoutes(list, options = {}) {
    const wanted = new Set();
    const showWind = options.layerWindTrack !== false;
    const showSmm = options.layerSmmReference !== false;

    for (const route of list) {
      if (route.visible === false) continue;
      const isPat1 = route.id === 'PAT1';
      const hasCalm = Boolean(route.calmPath);

      if (route.path && route.path.length >= 2 && (!isPat1 || !hasCalm || showWind)) {
        wanted.add(route.id);
        const sig = routeSignature(route);
        const have = routeLines.get(route.id);
        if (!have || have.sig !== sig) {
          if (have) freeRoute(have);
          // On the ground (the Display box's Draw choice, the owner's ruling) the line lies on the field, else at its heights.
          const drawn = route.onGround ? route.path.map((p) => ({ ...p, alt: (options.groundFt ?? 0) + GROUND_LINE_LIFT_FT })) : route.path;
          const scale = Number.isFinite(route.lineScale) && route.lineScale > 0 ? route.lineScale : 1;
          const fade = Number.isFinite(route.lineOpacity) ? Math.min(1, Math.max(0, route.lineOpacity)) : 1;
          const positions = new Float32Array(drawn.length * 3);
          drawn.forEach((p, i) => positions.set([p.x, p.y, altToZ(p.alt, ALT_SCALE)], i * 3));
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
          const dash = DASH_FT[route.kind];
          if (fatLines) {
            geometry.dispose(); // the wide line keeps its own copy of the points
            const closed = route.kind === 'pattern' && !route.open; // Pattern 1 is open over the runway (scene.js)
            const widthPx = (closed ? ROUTE_LINE_PX.pattern : ROUTE_LINE_PX.other) * scale;
            // Both see-through, the edge drawn first (render order goes before three's sorting of see-through lines).
            const seeThrough = (opacity) => ({ transparent: true, opacity, depthWrite: false });
            const edge = wideLine(drawn, closed, { color: ROUTE_EDGE_COLOR, linewidth: widthPx + 2 * ROUTE_LINE_PX.edge, ...seeThrough(ROUTE_LINE_OPACITY.edge * fade) }, 1);
            // Pulled a hair toward the eye, so the colour never flickers with the edge at the same depth.
            const line = wideLine(drawn, closed, { color: route.color, linewidth: widthPx, dash, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, ...seeThrough(ROUTE_LINE_OPACITY.line * fade) }, 2);
            routeLines.set(route.id, { line, sig, edge });
          } else {
            const material = dash
              ? new THREE.LineDashedMaterial({ color: route.color, dashSize: dash[0], gapSize: dash[1], fog: false, transparent: fade < 1, opacity: fade })
              : new THREE.LineBasicMaterial({ color: route.color, fog: false, transparent: fade < 1, opacity: fade });
            const line = route.kind === 'pattern' && !route.open ? new THREE.LineLoop(geometry, material) : new THREE.Line(geometry, material);
            if (dash) line.computeLineDistances();
            line.frustumCulled = false;
            root.add(line);
            routeLines.set(route.id, { line, sig });
          }
        }
      }

      if (isPat1 && hasCalm && showSmm) {
        const calmId = route.id + '_calm';
        wanted.add(calmId);
        const sig = `${routeSignature(route)}_calm`;
        const have = routeLines.get(calmId);
        if (!have || have.sig !== sig) {
          if (have) freeRoute(have);
          const positions = new Float32Array(route.calmPath.length * 3);
          route.calmPath.forEach((p, i) => positions.set([p.x, p.y, altToZ(p.alt, ALT_SCALE)], i * 3));
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
          const material = new THREE.LineDashedMaterial({ color: '#8b949e', dashSize: 400, gapSize: 300, transparent: true, opacity: 0.6, fog: false });
          const line = route.open ? new THREE.Line(geometry, material) : new THREE.LineLoop(geometry, material);
          line.computeLineDistances();
          line.frustumCulled = false;
          root.add(line);
          routeLines.set(calmId, { line, sig });
        }
      }
    }
    for (const [id, have] of routeLines) {
      if (wanted.has(id)) continue;
      freeRoute(have);
      routeLines.delete(id);
    }
  }

  /** A wide line through `points` ({ x, y, alt }), `material` options for three's LineMaterial; drawn after `order` lower. */
  function wideLine(points, closed, { dash = null, ...options }, order) {
    const flat = [];
    for (const p of points) flat.push(p.x, p.y, altToZ(p.alt, ALT_SCALE));
    if (closed && points.length > 2) flat.push(flat[0], flat[1], flat[2]);
    const geometry = new fatLines.LineGeometry();
    geometry.setPositions(flat);
    const material = new fatLines.LineMaterial({ ...options, worldUnits: false, dashed: Boolean(dash), dashSize: dash?.[0] ?? 1, gapSize: dash?.[1] ?? 0, fog: false });
    material.resolution.set(resolution.width, resolution.height);
    const line = new fatLines.Line2(geometry, material);
    if (dash) line.computeLineDistances();
    line.renderOrder = order;
    line.frustumCulled = false;
    root.add(line);
    return line;
  }

  function freeRoute(have) {
    freeLine(have.line);
    if (have.edge) freeLine(have.edge);
  }

  // The PFL circle and its spoke to Low Key, on the ground; built once, moved to the ground's height each sync.
  const pflLayout = pflCircleLayout();
  const PFL_SEGMENTS = 96;
  const pflCirclePoints = [];
  for (let i = 0; i < PFL_SEGMENTS; i++) {
    const a = (i / PFL_SEGMENTS) * Math.PI * 2;
    pflCirclePoints.push(new THREE.Vector3(pflLayout.center.x + pflLayout.radiusFt * Math.cos(a), pflLayout.center.y + pflLayout.radiusFt * Math.sin(a), 0));
  }
  const pflCircleGeometry = new THREE.BufferGeometry().setFromPoints(pflCirclePoints);
  const pflCircleMaterial = new THREE.LineDashedMaterial({ color: PFL_CIRCLE_COLOR, dashSize: 400, gapSize: 280, fog: false });
  const pflCircle = new THREE.LineLoop(pflCircleGeometry, pflCircleMaterial);
  pflCircle.computeLineDistances();
  const pflSpokeGeometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(pflLayout.highKey.x, pflLayout.highKey.y, 0), new THREE.Vector3(pflLayout.lowKey.x, pflLayout.lowKey.y, 0)]);
  const pflSpokeMaterial = new THREE.LineDashedMaterial({ color: PFL_SPOKE_COLOR, dashSize: 250, gapSize: 250, fog: false });
  const pflSpoke = new THREE.Line(pflSpokeGeometry, pflSpokeMaterial);
  pflSpoke.computeLineDistances();
  const pflGround = new THREE.Group();
  pflGround.add(pflCircle, pflSpoke);
  // Wind-shifted PFL loop & HK/LK/FK markers (EFIG p.410, SMM 13.12): rebuilt only when wind or pflKeysIntoWind changes.
  const pflWindGroup = new THREE.Group();
  pflWindGroup.visible = false;
  const pflWindMaterial = new THREE.LineDashedMaterial({ color: PFL_WIND_COLOR, dashSize: 320, gapSize: 220, transparent: true, opacity: 0.78, fog: false });
  const pflWindMarkerMaterial = new THREE.LineBasicMaterial({ color: PFL_WIND_COLOR, transparent: true, opacity: 0.9, fog: false });
  const PFL_WIND_KEY_MARKER_FT = 180;
  const pflWindMarkers = [0, 1, 2].map(() => {
    const marker = new THREE.LineLoop(ringGeometry, pflWindMarkerMaterial);
    marker.scale.set(PFL_WIND_KEY_MARKER_FT, PFL_WIND_KEY_MARKER_FT, 1);
    marker.frustumCulled = false;
    pflWindGroup.add(marker);
    return marker;
  });
  let pflWindLine = null;
  let pflWindSig = null;
  pflGround.add(pflWindGroup);
  pflGround.visible = false;
  root.add(pflGround);

  // Each PFL aircraft's glide ring on the ground (as on the map): the shared unit circle, scaled to the glide distance.
  const glideRings = new Map(); // aircraft id -> LineLoop
  const glideMaterial = new THREE.LineBasicMaterial({ color: GLIDE_RING_COLOR, transparent: true, opacity: 0.8, fog: false });

  function syncPflGround(scene, options = {}) {
    const opt = options ?? {};
    const lift = altToZ((opt.groundFt ?? 0) + GROUND_LINE_LIFT_FT, ALT_SCALE);
    const showPfl = opt.layerPflCircle !== false;
    pflGround.visible = showPfl;
    pflGround.position.z = lift;
    const present = new Set();
    const windFromDeg = opt.windFromDeg ?? scene?.windFromDeg ?? 360;
    const windKt = opt.windKt ?? scene?.windKt ?? 0;
    const windShiftEnabled = opt.pflKeysIntoWind !== false;
    const windSig = showPfl && windShiftEnabled && windKt > 0 ? `${windFromDeg}|${windKt}` : '';
    if (windSig !== pflWindSig) {
      if (pflWindLine) {
        pflWindLine.removeFromParent();
        pflWindLine.geometry.dispose();
        pflWindLine = null;
      }
      pflWindSig = windSig;
      const windLayout = windSig ? pflWindCircleLayout(windFromDeg, windKt, { pflKeysIntoWind: windShiftEnabled }) : null;
      if (windLayout) {
        const pts = windLayout.points.map((pt) => new THREE.Vector3(pt.x, pt.y, 0));
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        pflWindLine = new THREE.Line(geo, pflWindMaterial);
        pflWindLine.computeLineDistances();
        pflWindLine.frustumCulled = false;
        pflWindGroup.add(pflWindLine);
        const keyPts = [windLayout.highKey, windLayout.lowKey, windLayout.finalKey];
        for (let i = 0; i < 3; i++) pflWindMarkers[i].position.set(keyPts[i].x, keyPts[i].y, 0);
        pflWindGroup.visible = true;
      } else {
        pflWindGroup.visible = false;
      }
    }
    for (const ac of scene?.aircraft ?? []) {
      if (opt.layerEngineReach === false || !isFlying(ac) || !shouldShowGlideFootprint(ac, scene?.selectedAircraftId ?? null)) continue; // the Engine-out reach tick, selected aircraft only
      const footprint = calculateGlideFootprint(ac, windFromDeg, windKt);
      if (!(footprint.rGlide > 0)) continue;
      present.add(ac.id);
      let ring = glideRings.get(ac.id);
      if (!ring) {
        ring = new THREE.LineLoop(ringGeometry, glideMaterial);
        ring.frustumCulled = false;
        root.add(ring);
        glideRings.set(ac.id, ring);
      }
      ring.position.set(footprint.cx, footprint.cy, lift);
      ring.scale.set(footprint.rGlide, footprint.rGlide, 1);
    }
    for (const [id, ring] of glideRings) {
      if (present.has(id)) continue;
      ring.removeFromParent();
      glideRings.delete(id);
    }
  }

  function freeLine(line) {
    line.removeFromParent();
    line.geometry.dispose();
    line.material.dispose();
  }

  const isHarvardKind = (kind) => kind === 'ct156' || kind === 'ct156Perf' || kind === 't6plain';

  // `kind` is which builder made the mesh: 'ct156' (the High Harvard model, for the aircraft chased or followed),
  // 'ct156Perf' (the Performance Harvard model, for every other Harvard; TR-204), 'ct102b' or 'ct102bLite' (the Astra II's
  // Blender model, full or light), 'ct157' or 'ct157Lite' (the CT-157's) or 'standin'.
  function planeFor(ac, kind, paint, replaced = null, sharedDecals = false) {
    const have = planes.get(ac.id);
    if (have && have.kind === kind && (!isHarvardKind(kind) || (have.paint === paint && have.sharedDecals === sharedDecals))) return have.mesh; // only the T-6 has paint schemes / shared decals
    if (have) {
      have.mesh.removeFromParent();
      if (replaced) replaced.push(have.mesh); // freed after the new ship is built so a target switch keeps the High kit loaded
      else disposeAircraftMesh(have.mesh);
    }
    const options = { color: aircraftColor(ac), number: numberOf(ac.id), paint, type: ac.type, sharedDecals };
    const mesh = models[kind](THREE, options);
    if (kind === 'ct156' || kind === 'ct156Perf') blurProp(THREE, mesh); // the turning prop as a blurred disc
    mesh.rotation.order = 'ZYX';
    root.add(mesh);
    planes.set(ac.id, { mesh, kind, paint, sharedDecals });
    return mesh;
  }

  /**
   * The ejections (TR-75): each ejected aircraft's seat and parachute, posed for now, and the abandoned aircraft while
   * it is still above the ground, returned as aircraft to draw like the flying ones.
   */
  function syncEjections(scene, options, lengthFt) {
    const tNow = options.time ?? 0;
    const wind = {
      windFromDeg: options.windFromDeg ?? scene?.windFromDeg ?? 360,
      windKt: options.windKt ?? scene?.windKt ?? 0,
    };
    const groundFt = options.groundFt ?? 0;
    const scale = lengthFt / T6_LENGTH_FT;
    const abandoned = [];
    const now = new Set();
    for (const ac of scene.aircraft) {
      const ej = ac.ejectAt;
      if (ac.status !== 'ejected' || !ej || !Number.isFinite(ej.t) || tNow < ej.t) continue;
      const since = tNow - ej.t;
      const st = ejectionAt({ ...ej, alt: trueAltFt(ej.alt) }, since, wind, groundFt); // drawn at true height (TR-77)
      if (st.aircraft) abandoned.push({ ...ac, ...st.aircraft, bankDeg: 0, status: 'flying' });
      let chute = chutes.get(ac.id);
      if (!chute) {
        chute = createEjectionModel(THREE);
        root.add(chute);
        chutes.set(ac.id, chute);
      }
      const z = altToZ(st.person.alt, ALT_SCALE);
      poseEjectionModel(chute, st, z, scale, since, EJECTION.riseSec);
      chuteStates.set(ac.id, { st, since, scale, z, group: chute });
      now.add(ac.id);
    }
    for (const [id, chute] of chutes) {
      if (now.has(id)) continue;
      disposeEjectionModel(chute);
      chutes.delete(id);
      chuteStates.delete(id);
    }
    return abandoned;
  }

  function syncAircraft(scene, options) {
    const levels = conflictLevels(scene.conflicts ?? []);
    // True 1:1 scale (T6_LENGTH_FT = 33.4 ft, ignoring aircraftScale) in all perspective views so #2 formation spacing is physically exact (TR-272).
    const lengthFt = options.perspective ? T6_LENGTH_FT : planeLengthFt(options.zoom, options.aircraftScale);
    const flying = [...scene.aircraft.filter(isFlying), ...syncEjections(scene, options, lengthFt)];
    const present = new Set();
    const wantRings = options.layerCautionRings !== false;
    const wantHeightLines = options.layerHeightLines !== false;
    drops.visible = wantHeightLines;
    shadowRings.visible = wantHeightLines;
    if (wantHeightLines) {
      if (flying.length * DROP_FLOATS > dropCapacity) {
        // A new geometry, not a new attribute on the old one: the old buffer on the graphics card goes with dispose().
        dropCapacity = Math.max(flying.length * DROP_FLOATS, dropCapacity * 2);
        dropGeometry.dispose();
        dropGeometry = newDropGeometry(dropCapacity);
        drops.geometry = dropGeometry;
      }
      if (flying.length > shadowRingCapacity) {
        shadowRingCapacity = Math.max(flying.length, shadowRingCapacity * 2);
        shadowRingGeometry.dispose();
        shadowRingGeometry = newShadowRingGeometry(shadowRingCapacity);
        shadowRings.geometry = shadowRingGeometry;
      }
    }
    const dropAt = dropGeometry.attributes.position;
    const dropDist = dropGeometry.attributes.lineDistance;
    const shadowRingPos = shadowRingGeometry.attributes.position.array;
    const floor = altToZ(options.groundFt ?? 0, ALT_SCALE);
    const floorChanged = floor !== prevFloor;
    let n = 0;
    // High graphics: every non-followed Harvard draws Performance, while the followed ship and its formation partner draw
    // High (TR-204, TR-272). Performance graphics (TR-273, T1/T3a): all ships — including followed & partner — use the
    // Performance CT-156 / lite models so the 315 MB High pack never loads, and distant non-followed/non-partner Harvards
    // share one cached generic RCAF decal set. A test's options.fullModels true still gives every T-6 the High model.
    const isLow = options.graphicsQuality === 'low';
    const fullId = options.followId ?? null;
    const partnerId = fullId ? (flying.find((a) => a.id === fullId)?.formation?.partnerId ?? null) : null;
    const highAllowed = !isLow;
    const perfKind = models.ct156Perf ? 'ct156Perf' : 't6plain';
    const tNow = options.time;
    const dt = Number.isFinite(tNow) && Number.isFinite(prevSyncTime) ? tNow - prevSyncTime : NaN;
    const replaced = [];
    for (const ac of flying) {
      present.add(ac.id);
      const full = options.fullModels === true || (highAllowed && (ac.id === fullId || (Boolean(partnerId) && ac.id === partnerId)));
      // The Astra II and the CT-157 likewise: the High file for the one chased or followed on High, the light file on Performance or for the rest.
      const own = modelKindFor(ac.type);
      const kind = own === 'ct156' ? (full ? 'ct156' : perfKind) : own === 'standin' ? 'standin' : (full ? own : `${own}Lite`);
      const sharedDecals = isLow && kind === 'ct156Perf' && ac.id !== fullId && ac.id !== partnerId;
      const mesh = planeFor(ac, kind, options.paint ?? PAINT_DEFAULT, replaced, sharedDecals);
      mesh.visible = true;
      const target = targetConfigFor(ac);
      let anim = planeAnims.get(ac.id);
      const snap = !anim || !Number.isFinite(dt) || dt < 0 || dt > 10;
      if (snap) {
        anim = {
          gearT: target.gear,
          flapAt: target.flaps,
          flapDeg: target.flapDeg,
          parked: target.parked,
          meshRef: null,
          appliedGearT: NaN,
          appliedFlapDeg: NaN,
          appliedParked: undefined,
          appliedCrew: undefined,
        };
        planeAnims.set(ac.id, anim);
      } else if (dt > 0) {
        anim.gearT = moveToward(anim.gearT, target.gear, dt / CT156_GEAR_TRAVEL_S);
        anim.flapAt = moveToward(anim.flapAt, target.flaps, dt / CT156_FLAP_TRAVEL_S);
        anim.flapDeg = flapDegAt(anim.flapAt);
        anim.parked = target.parked;
      }
      if (kind === 'ct156' || kind === 'ct156Perf') {
        const swapped = anim.meshRef !== mesh;
        const wantCrew = ac.id === fullId ? 'full' : 'lite';
        if (swapped || anim.appliedCrew !== wantCrew) {
          setCt156Crew(mesh, wantCrew);
          anim.appliedCrew = wantCrew;
        }
        if (swapped || anim.appliedGearT !== anim.gearT || anim.appliedParked !== anim.parked) {
          setGear(mesh, anim.gearT, anim.parked);
          anim.appliedGearT = anim.gearT;
          anim.appliedParked = anim.parked;
        }
        if (swapped || anim.appliedFlapDeg !== anim.flapDeg) {
          setControls(mesh, { flaps: anim.flapDeg });
          anim.appliedFlapDeg = anim.flapDeg;
        }
        const boardsVal = ac.formation?.boards ? 1 : 0;
        if (swapped || anim.appliedBoards !== boardsVal) {
          setSpeedBrake(mesh, boardsVal);
          anim.appliedBoards = boardsVal;
        }
      }
      anim.meshRef = mesh;
      const dispAtt = attitudeForDisplay(
        ac,
        attitude.update(ac.id, { t: options.time ?? 0, headingDeg: ac.headingDeg, kt: ac.kt, altFt: ac.alt }),
        options.groundFt ?? DEFAULT_FLOOR_FT,
      );
      planeAttitudes.set(ac.id, dispAtt);
      const { bankRad, pitchRad, headingDeg: drawHdgDeg } = dispAtt;
      // Each type at its own length against the T-6's (types.js lengthFt): the CT-102B Astra II at 27.6 ft against 33.4
      // (plan Step 5c Phase 3; spec 4.19 item 8), its model or, until that file is in, its stand-in in its own colour.
      const acLengthFt = lengthFt * lengthRatioFor(ac.type);
      applyPose(mesh, { x: ac.x, y: ac.y, altFt: ac.alt, headingDeg: drawHdgDeg, bankRad, pitchRad }, acLengthFt);
      const z = altToZ(ac.alt, ALT_SCALE);
      // Smoothly blend wheel-contact lift near the runway (TR-244) so tyres stay visibly airborne during round-out
      // and hold-off, kiss concrete flush at 0 ft AGL, and fly dead on the drawn route line at pattern altitude.
      const liftFt = mainWheelLiftFt(acLengthFt, pitchRad, kind);
      mesh.position.z = aircraftDrawZ(z, floor, liftFt);
      // Raking-sun projected aircraft ground shadow (TR-246, extended to 260 ft AGL & projected along 19° sun ray in TR-279; High only, ALL-37 compliant).
      const hAgl = Math.max(0, z - floor);
      let contactShadow = contactShadows.get(ac.id);
      if (!qualityShown && contactShadowTex && hAgl < SHADOW_MAX_AGL_FT) {
        if (!contactShadow) {
          const mat = new THREE.MeshBasicMaterial({
            map: contactShadowTex,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            fog: false,
          });
          contactShadow = new THREE.Mesh(contactShadowGeometry, mat);
          contactShadow.name = `contact-shadow-${ac.id}`;
          contactShadow.renderOrder = -0.05;
          contactShadow.frustumCulled = false;
          root.add(contactShadow);
          contactShadows.set(ac.id, contactShadow);
        }
        const sx = ac.x - hAgl * (SUN_FROM.x / SUN_FROM.z);
        const sy = ac.y - hAgl * (SUN_FROM.y / SUN_FROM.z);
        const gOff = lastGroundHeights ? lastGroundHeights.offsetAt(sx, sy) : 0;
        const sz = gOff === 0 ? floor - 0.005 : floor + gOff + 0.05;
        const t = Math.min(1, hAgl / SHADOW_MAX_AGL_FT);
        const spread = 1 + 1.35 * t;
        contactShadow.visible = true;
        contactShadow.position.set(sx, sy, sz);
        contactShadow.rotation.z = hdgRadOf(drawHdgDeg);
        contactShadow.scale.set(acLengthFt * 0.95 * spread, acLengthFt * 1.25 * spread, 1);
        contactShadow.material.opacity = 0.50 * Math.pow(1 - t, 1.45);
      } else if (contactShadow) {
        contactShadow.visible = false;
      }
      if (wantHeightLines) {
        const groundZ = Math.min(floor, z);
        dropAt.setXYZ(n * 2, ac.x, ac.y, z);
        dropAt.setXYZ(n * 2 + 1, ac.x, ac.y, groundZ);
        dropDist.setX(n * 2, 0);
        dropDist.setX(n * 2 + 1, Math.abs(z - groundZ));
        let off = n * SHADOW_RING_VERTS * 3;
        for (let s = 0; s < RING_SEGMENTS; s++) {
          const s1 = s + 1 < RING_SEGMENTS ? s + 1 : 0;
          shadowRingPos[off++] = ac.x + RING_COS[s];
          shadowRingPos[off++] = ac.y + RING_SIN[s];
          shadowRingPos[off++] = groundZ;
          shadowRingPos[off++] = ac.x + RING_COS[s1];
          shadowRingPos[off++] = ac.y + RING_SIN[s1];
          shadowRingPos[off++] = groundZ;
        }
        n++;
      }

      let ring = rings.get(ac.id);
      // Round the selected aircraft only (the owner's ruling).
      if (wantRings && ac.id === (scene.selectedAircraftId ?? null)) {
        if (!ring) {
          ring = new THREE.LineLoop(ringGeometry, ringMaterials.calm);
          ring.frustumCulled = false;
          root.add(ring);
          rings.set(ac.id, ring);
        }
        const level = levels.get(ac.id);
        ring.material = ringMaterials[level ?? 'calm'];
        ring.position.set(ac.x, ac.y, z);
        const radiusFt = ringRadiusFt(options.cautionLatFt, options.zoom);
        ring.scale.set(radiusFt, radiusFt, 1);
      } else if (ring) {
        ring.removeFromParent();
        rings.delete(ac.id);
      }
    }
    for (const mesh of replaced) disposeAircraftMesh(mesh);
    if (wantHeightLines) {
      dropAt.needsUpdate = true;
      dropDist.needsUpdate = true;
      dropGeometry.setDrawRange(0, n * 2);
      shadowRingGeometry.attributes.position.needsUpdate = true;
      shadowRingGeometry.setDrawRange(0, n * SHADOW_RING_VERTS);
    }
    dropCount = n;

    for (const [id, cs] of contactShadows) {
      if (present.has(id)) continue;
      cs.removeFromParent();
      cs.material.dispose();
      contactShadows.delete(id);
    }

    const photoOpacity = (Number.isFinite(options.photoOpacityPct) ? options.photoOpacityPct : 100) / 100;
    if (options.outerTexture && options.layerPhoto !== false) {
      outerMesh.visible = true;
      if (outerMaterial.map !== options.outerTexture) {
        outerMaterial.map = options.outerTexture;
        outerMaterial.needsUpdate = true;
      }
      outerMaterial.opacity = photoOpacity * 0.95;
    } else {
      outerMesh.visible = false;
    }

    if (photoMesh) {
      if (options.photoTexture && options.layerPhoto !== false) {
        photoMesh.visible = true;
        if (photoMaterial.map !== options.photoTexture) {
          photoMaterial.map = options.photoTexture;
          photoMaterial.needsUpdate = true;
        }
        photoMaterial.opacity = photoOpacity;
      } else {
        photoMesh.visible = false;
      }
    }

    if (options.midTexture && options.layerPhoto !== false) {
      midMesh.visible = true;
      if (midMaterial.map !== options.midTexture) {
        midMaterial.map = options.midTexture;
        midMaterial.needsUpdate = true;
      }
      midMaterial.opacity = photoOpacity * 0.97;
    } else {
      midMesh.visible = false;
    }
    applyGround(options.groundHeights ?? null);
    if (patternMid) {
      patternMid.forEach(({ mesh, material }, i) => {
        const texture = options.layerPhoto !== false ? options.patternMidTextures?.[i] : null;
        mesh.visible = !!texture;
        if (!texture) return;
        if (material.map !== texture) {
          material.map = texture;
          material.needsUpdate = true;
        }
        material.opacity = photoOpacity * 0.97;
      });
    }

    if (options.tightTexture && options.layerPhoto !== false) {
      tightMesh.visible = true;
      if (tightMaterial.map !== options.tightTexture) {
        tightMaterial.map = options.tightTexture;
        tightMaterial.needsUpdate = true;
      }
      tightMaterial.opacity = photoOpacity;
    } else {
      tightMesh.visible = false;
    }

    if (coreMesh) {
      if (options.coreTexture && options.layerPhoto !== false) {
        coreMesh.visible = true;
        if (coreMaterial.map !== options.coreTexture) {
          coreMaterial.map = options.coreTexture;
          coreMaterial.needsUpdate = true;
        }
        coreMaterial.opacity = photoOpacity;
      } else {
        coreMesh.visible = false;
      }
    }

    // Flush vertical ground stack (TR-246): update static layer positions & matrices ONLY when floor actually changes (Z7).
    runwayPaint.visible = options.layerPhoto !== false;
    groundShadows.visible = options.layerPhoto !== false && options.layerBuildings !== false;
    if (scenery) scenery.visible = options.layerBuildings !== false;
    baseBuildings.visible = options.layerBuildings !== false;
    if (floorChanged) {
      prevFloor = floor;
      outerMesh.position.set(0, 0, floor - 2.25);
      outerMesh.updateMatrix();
      photoMesh.position.set(0, 0, floor - 2.00);
      photoMesh.updateMatrix();
      midMesh.position.set(0, 0, floor - 1.75);
      midMesh.updateMatrix();
      if (patternMid) {
        patternMid.forEach(({ mesh }, i) => {
          mesh.position.set(PATTERN_MID_QUADS[i].x, PATTERN_MID_QUADS[i].y, floor - 1.75);
          mesh.updateMatrix();
        });
      }
      tightMesh.position.set(TIGHT_CENTER_FT.x, TIGHT_CENTER_FT.y, floor - 0.15);
      tightMesh.updateMatrix();
      coreMesh.position.set(AIRFIELD_CORE_BOUNDS_FT.centerX, AIRFIELD_CORE_BOUNDS_FT.centerY, floor - 1.50);
      coreMesh.updateMatrix();
      runwayPaint.position.set(0, 0, floor - 0.02);
      runwayPaint.updateMatrix();
      runwayPaint.updateMatrixWorld(true);
      groundShadows.position.set(0, 0, floor - 0.01);
      groundShadows.updateMatrix();
      groundShadows.updateMatrixWorld(true);
      if (osmFeatures) {
        osmFeatures.position.z = floor;
        osmFeatures.updateMatrix();
        osmFeatures.updateMatrixWorld(true);
      }
      if (scenery) {
        scenery.position.set(0, 0, floor - DEFAULT_FLOOR_FT);
        scenery.updateMatrix();
        scenery.updateMatrixWorld(true);
      }
      baseBuildings.position.set(0, 0, floor);
      baseBuildings.updateMatrix();
      baseBuildings.updateMatrixWorld(true);
      landmarks.position.set(0, 0, floor - DEFAULT_FLOOR_FT);
      landmarks.updateMatrix();
      landmarks.updateMatrixWorld(true);
      furniture.position.z = floor;
      furniture.updateMatrix();
      furniture.updateMatrixWorld(true);
    }

    const listed = new Set(scene.aircraft.map((a) => a.id));
    for (const [id, { mesh }] of planes) {
      if (!present.has(id)) mesh.visible = false;
      if (!listed.has(id)) {
        disposeAircraftMesh(mesh);
        planes.delete(id);
        planeAnims.delete(id);
        planeAttitudes.delete(id);
        attitude.forget(id);
      }
    }
    prevSyncTime = Number.isFinite(tNow) ? tNow : null;
    for (const [id, ring] of rings) {
      if (present.has(id)) continue;
      ring.removeFromParent();
      rings.delete(id);
    }
  }

  return {
    root,
    grid,
    /** Brings the objects in line with `scene` (routes, aircraft, conflicts) and options: { paint, layerCautionRings, cautionLatFt, zoom, groundFt, time }. */
    sync(scene, options = {}) {
      if (disposed) return;
      lastScene = scene;
      allowEjectedTarget = options.allowEjectedTarget ?? false;
      showForQuality(options.graphicsQuality === 'low');
      syncRoutes(scene.routes, options);
      syncAircraft(scene, options);
      syncPflGround(scene, options);
      const drawScaleNow = options.perspective ? 1 : planeLengthFt(options.zoom, options.aircraftScale) / T6_LENGTH_FT;
      const marks = updateApproachMarks(approach, {
        altToZ: (ft) => altToZ(ft, ALT_SCALE),
        floorFt: options.groundFt ?? 0,
        pattern: scene.routes?.find((r) => r.id === 'PAT1') ?? null,
        selected: scene.aircraft.find((a) => a.id === (scene.selectedAircraftId ?? null) && isFlying(a)) ?? null,
        showMarks: options.layerWindow !== false,
        showAim: options.layerAimLine !== false,
        drawScale: drawScaleNow,
      });
      cachedApproachMarks = marks;
      updateGrobWindow(grobWindow, {
        altToZ: (ft) => altToZ(ft, ALT_SCALE), mark: grobWindowMark(scene.grobWindow, marks.window), ux: marks.ux, uy: marks.uy,
        show: options.layerWindow !== false, drawScale: drawScaleNow,
      });
      updateBaselineWindow(baselineWindow, {
        altToZ: (ft) => altToZ(ft, ALT_SCALE), mark: baselineWindowMark(marks.window, scene.grobWindow), ux: marks.ux, uy: marks.uy,
        show: options.layerWindow !== false, drawScale: drawScaleNow,
      });
      updateWindsocks(windsocks, scene.windFromDeg, scene.windKt);
    },
    /** Last approach marks computed during sync(), reused by drawLabels() to avoid duplicate work (Z8). */
    lastApproachMarks: () => cachedApproachMarks,
    /** The canvas size in pixels, which the wide route lines are drawn against. */
    setResolution(width, height) {
      if (resolution.width === width && resolution.height === height) return;
      resolution.width = width;
      resolution.height = height;
      for (const have of routeLines.values()) {
        for (const line of [have.line, have.edge]) if (line?.material?.resolution) line.material.resolution.set(width, height);
      }
    },
    /** Where the glide rings are, for the labels: aircraft id -> { x, y, rFt }. */
    glideRingsNow() {
      return new Map([...glideRings].map(([id, ring]) => [id, { x: ring.position.x, y: ring.position.y, rFt: ring.scale.x }]));
    },
    /** The ground grid follows the view in whole steps, so it looks endless and still. */
    placeGrid(focus, groundFtNow) {
      const gx = Math.round(focus.x / GRID_STEP_FT) * GRID_STEP_FT;
      const gy = Math.round(focus.y / GRID_STEP_FT) * GRID_STEP_FT;
      const gz = altToZ(groundFtNow, ALT_SCALE) - 40; // below the photo (which is at ground - 2), so the photo covers it
      if (grid.position.x !== gx || grid.position.y !== gy || grid.position.z !== gz) {
        grid.position.set(gx, gy, gz);
        grid.updateMatrix();
      }
    },
    aircraftMesh: (id) => planes.get(id)?.mesh ?? null,
    aircraftAnim: (id) => planeAnims.get(id) ?? null,
    aircraftAttitude: (id) => planeAttitudes.get(id) ?? null,
    ringOf: (id) => rings.get(id) ?? null,
    chuteStateOf: (id) => chuteStates.get(id) ?? null,
    target(id) {
      if (id == null) {
        targetedId = null;
        return;
      }
      targetedId = id;
    },
    currentTarget() {
      if (!targetedId) return null;
      if (lastScene?.aircraft) {
        const ac = lastScene.aircraft.find((a) => a.id === targetedId);
        const tCheck = Number.isFinite(prevSyncTime) ? prevSyncTime : (Number.isFinite(lastScene.t) ? lastScene.t : Infinity);
        const keep = allowEjectedTarget ? isCockpitTarget(ac, tCheck) : isFlying(ac);
        if (!ac || !keep) {
          const flying = lastScene.aircraft.filter(isFlying);
          if (flying.length === 0) {
            targetedId = null;
            return null;
          }
          const oldIndex = lastScene.aircraft.findIndex((a) => a.id === targetedId);
          let next = null;
          if (oldIndex !== -1) {
            for (let i = 1; i <= lastScene.aircraft.length; i++) {
              const candidate = lastScene.aircraft[(oldIndex + i) % lastScene.aircraft.length];
              if (isFlying(candidate)) {
                next = candidate;
                break;
              }
            }
          }
          targetedId = next ? next.id : flying[0].id;
        }
      }
      return targetedId;
    },
    nextTarget(direction = +1) {
      const flying = (lastScene?.aircraft ?? []).filter(isFlying);
      if (flying.length === 0) {
        targetedId = null;
        return null;
      }
      const cur = this.currentTarget();
      const idx = cur ? flying.findIndex((a) => a.id === cur) : -1;
      let nextIdx;
      if (idx === -1) {
        nextIdx = direction >= 0 ? 0 : flying.length - 1;
      } else {
        const step = direction >= 0 ? 1 : -1;
        nextIdx = (idx + step + flying.length) % flying.length;
      }
      targetedId = flying[nextIdx].id;
      return targetedId;
    },
    setPerspectiveHaze(on) {
      groundHazeUniform.value = on ? 1.0 : 0.0;
    },
    counts: () => ({
      routes: routeLines.size,
      aircraft: planes.size,
      visibleAircraft: [...planes.values()].filter((p) => p.mesh.visible).length,
      rings: rings.size,
      drops: dropCount,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      targetedId = null;
      lastScene = null;
      for (const have of routeLines.values()) freeRoute(have);
      routeLines.clear();
      for (const ring of glideRings.values()) ring.removeFromParent();
      glideRings.clear();
      glideMaterial.dispose();
      pflCircleGeometry.dispose();
      pflCircleMaterial.dispose();
      pflSpokeGeometry.dispose();
      pflSpokeMaterial.dispose();
      if (pflWindLine) {
        pflWindLine.removeFromParent();
        pflWindLine.geometry.dispose();
        pflWindLine = null;
      }
      pflWindSig = null;
      pflWindMaterial.dispose();
      pflWindMarkerMaterial.dispose();
      for (const { mesh } of planes.values()) disposeAircraftMesh(mesh);
      for (const chute of chutes.values()) disposeEjectionModel(chute);
      disposeApproachMarks(approach);
      disposeApproachMarks(grobWindow);
      disposeApproachMarks(baselineWindow);
      chutes.clear();
      chuteStates.clear();
      planes.clear();
      planeAnims.clear();
      planeAttitudes.clear();
      prevSyncTime = null;
      for (const ring of rings.values()) ring.removeFromParent();
      rings.clear();
      ringGeometry.dispose();
      for (const material of Object.values(ringMaterials)) material.dispose();
      dropGeometry.dispose();
      dropMaterial.dispose();
      dropCount = 0;
      shadowRingGeometry.dispose();
      shadowMaterial.dispose();
      for (const cs of contactShadows.values()) {
        cs.removeFromParent();
        cs.material.dispose();
      }
      contactShadows.clear();
      contactShadowGeometry.dispose();
      contactShadowTex?.dispose();
      contactShadowTex = null;
      coreGeometry.dispose();
      coreMaterial.dispose();
      disposeRunwayMarkings(runwayPaint);
      groundShadows.userData.disposed = true;
      for (const sheet of groundShadows.children) {
        sheet.geometry.dispose();
        sheet.material.alphaMap?.image?.close?.();
        sheet.material.alphaMap?.dispose();
        sheet.material.dispose();
      }
      if (scenery) {
        disposeAirfieldScenery(scenery);
        scenery.removeFromParent();
      }
      disposeBaseBuildings(baseBuildings);
      disposeAirfieldFurniture(furniture);
      if (osmFeatures) {
        disposeOsmFeatures(osmFeatures);
        osmFeatures = null;
      }
      disposeLandmarks(landmarks);
      disposeWindsocks(windsocks);
      photoGeometry.dispose();
      photoMaterial.dispose();
      midGeometry.dispose();
      midMaterial.dispose();
      if (patternMid) {
        patternMid.forEach(({ material, geometry }) => {
          material.dispose();
          geometry.dispose();
        });
        patternMid = null;
      }
      outerGeometry.dispose();
      outerMaterial.dispose();
      tightGeometry.dispose();
      tightMaterial.dispose();
      grid.geometry.dispose();
      grid.material.dispose();
      root.clear();
      root.removeFromParent();
    },
  };
}

/** How many distinct geometries and materials the kit's scene holds, for the tests and the leak check. */
export function threeStats(kit) {
  const geometries = new Set();
  const materials = new Set();
  kit.root.traverse((o) => {
    if (o.geometry) geometries.add(o.geometry);
    for (const m of [].concat(o.material ?? [])) materials.add(m);
  });
  return { geometries: geometries.size, materials: materials.size };
}

// The models the view uses: the shared T-6 (High for the aircraft chased or followed, Performance for every other Harvard;
// TR-204), the Astra II, the CT-157 and the stand-in.
function defaultModels(onReady = null) {
  const astraStandIn = (THREE, color, type) => () => createStandInMesh(THREE, { color, outline: '#0b1620', kind: standInKindFor(type) });
  return {
    ct156: (THREE, { color, number, paint }) => createCt156Model(THREE, { color, number, paint, lengthFt: CT156_UNIT_LENGTH, level: 'high', onReady }),
    ct156Perf: (THREE, { color, number, paint, sharedDecals }) => createCt156Model(THREE, { color, number, paint, lengthFt: CT156_UNIT_LENGTH, level: 'performance', onReady, sharedDecals }),
    ct102b: (THREE, { color, type }) => createCt102bModel(THREE, { detail: 'high', unitLength: CT156_UNIT_LENGTH, fallback: astraStandIn(THREE, color, type), onReady }),
    ct102bLite: (THREE, { color, type }) => createCt102bModel(THREE, { detail: 'lite', unitLength: CT156_UNIT_LENGTH, fallback: astraStandIn(THREE, color, type), onReady }),
    ct157: (THREE, { color, type }) => createCt157Model(THREE, { detail: 'high', unitLength: CT156_UNIT_LENGTH, fallback: astraStandIn(THREE, color, type), onReady }),
    ct157Lite: (THREE, { color, type }) => createCt157Model(THREE, { detail: 'lite', unitLength: CT156_UNIT_LENGTH, fallback: astraStandIn(THREE, color, type), onReady }),
    standin: (THREE, { color, type }) => createStandInMesh(THREE, { color, outline: '#0b1620', kind: standInKindFor(type) }),
  };
}

let software = null;

/**
 * Whether WebGL here is drawn by the CPU (SwiftShader, llvmpipe: a machine or a browser with no graphics
 * acceleration). Smoothing the edges costs a software renderer about twice the time and a real graphics
 * card almost nothing, so the view smooths them only on a card. Asked once, on a spare canvas.
 */
export function softwareRenderer(doc) {
  if (software !== null) return software;
  let gl = null;
  try {
    gl = doc.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    software = Boolean(info) && /swiftshader|llvmpipe|softpipe|software/i.test(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)));
  } catch {
    software = false;
  }
  try {
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // letting it go early is a courtesy
  }
  return software;
}

/** For tests: forget the answer. */
export function resetSoftwareCheck() {
  software = null;
}

/**
 * Traffic's lighting: one warm DirectionalLight (sun at SUN_AZIMUTH_DEG / SUN_ELEVATION_DEG) and one HemisphereLight
 * (sky blue above, prairie brown below). MeshBasicMaterial (the satellite ground) ignores lights; 3D landmarks, hangars,
 * trees, and aircraft take crisp sunlit-vs-shaded contrast (TR-134, TR-279). World frame: X east, Y north, Z up.
 * Returns { hemisphere, sun, dispose() }; dispose() removes both from the scene and frees them.
 */
export function addTrafficLights(THREE, scene) {
  // Stronger golden raking sun with cooler sky fill so sun-side and shade-side of aircraft, buildings, and shelterbelts
  // separate sharply (the owner's ruling & 11 Dec 2026; TR-279).
  const hemisphere = new THREE.HemisphereLight('#a8ccf2', '#5c4d38', 0.40);
  const sun = new THREE.DirectionalLight('#ffe3b8', 3.5);
  sun.castShadow = false;
  const az = SUN_AZIMUTH_DEG * Math.PI / 180, el = SUN_ELEVATION_DEG * Math.PI / 180;
  sun.position.set(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el)).multiplyScalar(1000);
  scene.add(hemisphere, sun, sun.target);
  return {
    hemisphere,
    sun,
    dispose() {
      scene.remove(hemisphere, sun, sun.target);
      hemisphere.dispose?.();
      sun.dispose?.();
    },
  };
}
