// The Traffic Sim's 3D view (specs/SPEC-traffic.md: 3D view; SPEC-ui-kit "3D aircraft (three.js, D138)" and
// "2D/3D switch (D141)"): thin orchestrator and public export facade backed by four focused sub-modules:
//   view3d-camera.js   pure camera, POV, attitude, cockpit-feed, pose, wheel-lift, flap/config, orbit/zoom/pan math
//   view3d-scene.js    Three.js scene kit, terrain/photo/sun constants, shader grading, lighting, software-renderer probe
//   view3d-tiles.js    Esri ground photo tile tiers, incremental GPU patch uploader, DEM ground heights, core texture
//   view3d-hud.js      2D overlay labels, pooled 3D radio speech sprites, conformal waterline/FPM & bottom-left HUD
//
// three.js is loaded (a dynamic import, the ui-kit's loadThree) only when 3D is switched on, and everything it
// builds is freed when the person switches back to 2D and when the module closes. The renderer's canvas is made
// new each time 3D opens, because a canvas whose WebGL context has been let go can't be given another.
import {
  loadThree, webglSupported, matchProjection, altToZ, addSky, disposeAircraftMesh, blurProp,
} from '../../ui-kit/three-aircraft.js';
import { createCt156Model, PAINT_DEFAULT, setCockpitView, CT156_REFERENCE_POINTS } from '../../ui-kit/ct156-model.js';
import { setCt156Level } from '../../ui-kit/ct156-blender.js';
import {
  createCt156Cockpit, cockpitFovDeg, createCockpitZoomKey, createCockpitFovSlider, createEyeLean, EYES_FT, CT156_FT_PER_UNIT,
} from '../../ui-kit/ct156-cockpit.js';
import { paletteFrom, isFlying } from './map2d.js';
import { ejectionAt } from './ejection.js';
import { trueAltFt } from './weather.js';
import {
  fieldCamera, topDownCamera, RWY_29L_THRESHOLD,
  towerFree, freeAim, freeLookVector, freeStepFt, moveFree, turnFree, FREE_MIN_AGL_FT,
  DEFAULT_CAMERA_STATE, stateFromLegacy,
} from './camera-views.js';
import { createCameraBar } from './camera-bar.js';
import { addSkyAndClouds, SKY_COLOURS } from '../../ui-kit/sky-clouds.js';
import { loadBatching } from './batch3d.js';
import { createAircraftShadows } from '../../ui-kit/aircraft-shadows.js';
import {
  POV_VIEWS, FREE_VIEWS, FREE_MOVE_KEYS, CHASE_LERP, ORBIT_DEG_PER_PX, KEY_ORBIT_PX,
  rad, clamp, wrapDeg, finite, swingTo,
  isCockpitTarget, povCamera, ALT_SCALE, CAMERA_LIMITS, PRESET_PITCH_DEG,
  T6_LENGTH_FT, CLOSE_UP_DRAW_FT, MIN_PLANE_PX,
  hdgRadOf, turnRateRadPerS, bankRadFromTurn, createAttitude, trueToMagneticContinuous,
  attitudeForDisplay, attitudeOf, estimateSoloTorquePct, cockpitFeedOf, applyPose,
  wheelLiftFt, mainWheelLiftFt, aircraftDrawZ, flapDegAt, targetConfigFor,
  planeLengthFt, MODEL_KINDS, modelKindFor, standInKindFor, groundFt, sceneBox,
  fitCamera, cameraFor, chaseCamera,
  PERSPECTIVE, COCKPIT_EYE, PERSPECTIVE_VIEWS, CHASE_PITCH_DEG, CHASE_MIN_AGL_FT, HEAD_LOOK_DEG,
  perspectiveFovDeg, chaseDistanceFt, chaseEye, orbit, zoomBy, panCamera,
} from './view3d-camera.js';
import {
  PHOTO_SPAN_FT, OUTER_PHOTO_SPAN_FT, MID_SPAN_FT, PATTERN_MID_SPAN_FT, PATTERN_MID_CENTER_FT,
  PATTERN_MID_QUADS, TIGHT_SPAN_FT, TIGHT_CENTER_FT, GROUND_CELLS, FLAT_GROUND_BOXES,
  SUN_AZIMUTH_DEG, SUN_ELEVATION_DEG, PHOTO_GRADE,
  routeSignature, DASH_FT, GLIDE_RING_COLOR, GROUND_LINE_LIFT_FT, loadFatLines,
  PROP_DISC_INSIDE_OPACITY, MAX_FULL_T6, FULL_MODEL_PX, FULL_MODEL_KEEP_PX,
  planePx, wantsFullModel, ringRadiusFt,
  createSceneKit, threeStats, softwareRenderer, resetSoftwareCheck, addTrafficLights,
} from './view3d-scene.js';
import { createTileTiers } from './view3d-tiles.js';
import { pflBadgeColor, createHudOverlay } from './view3d-hud.js';

export {
  blurProp,
  isCockpitTarget, povCamera, ALT_SCALE,
  PHOTO_SPAN_FT, OUTER_PHOTO_SPAN_FT, MID_SPAN_FT,
  PATTERN_MID_SPAN_FT, PATTERN_MID_CENTER_FT, PATTERN_MID_QUADS,
  TIGHT_SPAN_FT, TIGHT_CENTER_FT, GROUND_CELLS, FLAT_GROUND_BOXES,
  SUN_AZIMUTH_DEG, SUN_ELEVATION_DEG,
  CAMERA_LIMITS, PRESET_PITCH_DEG, T6_LENGTH_FT, CLOSE_UP_DRAW_FT, MIN_PLANE_PX,
  hdgRadOf, turnRateRadPerS, bankRadFromTurn, createAttitude, trueToMagneticContinuous,
  attitudeForDisplay, attitudeOf, estimateSoloTorquePct, cockpitFeedOf, applyPose,
  wheelLiftFt, mainWheelLiftFt, aircraftDrawZ, flapDegAt, targetConfigFor,
  PHOTO_GRADE, planeLengthFt, MODEL_KINDS, modelKindFor, standInKindFor,
  groundFt, sceneBox, fitCamera, cameraFor, chaseCamera,
  PERSPECTIVE, COCKPIT_EYE, PERSPECTIVE_VIEWS, CHASE_PITCH_DEG, CHASE_MIN_AGL_FT, HEAD_LOOK_DEG,
  perspectiveFovDeg, chaseDistanceFt, chaseEye, orbit, zoomBy, panCamera,
  routeSignature, DASH_FT, GLIDE_RING_COLOR, GROUND_LINE_LIFT_FT, pflBadgeColor,
  loadFatLines, MAX_FULL_T6, FULL_MODEL_PX, FULL_MODEL_KEEP_PX,
  planePx, wantsFullModel, ringRadiusFt,
  createSceneKit, threeStats, softwareRenderer, resetSoftwareCheck, addTrafficLights,
};

/** Reference points on Lead that #2's canopy-bounded seat lean keeps clear of canopy bows (ALL-49; matches turn-sim/view3d.js). */
const LEAN_POINTS = Object.freeze([['spinnerTip', 3], ['leftExhaust', 3], ['rightExhaust', 3], ['leftLight', 2], ['rightLight', 2], [null, 1], ['finTop', 1]]);

/**
 * host: the element the view puts its canvases in (a box the size of the map). timers: the module's scheduler scope
 * (frame). source: { scene(): the scene map2d draws (routes with path, aircraft, conflicts), settings(): the Traffic
 * settings (paint, layers, caution distance), time(): the sim time in seconds }. onLost(): the graphics context was
 * lost, so 3D has been put away. onFacing(yawDeg, tiltDeg): the bearing up the picture or the camera's tilt from
 * straight down changed (the owner's ruling: the wind dial is drawn as the view shows the ground). win: for tests.
 * Returns { show, hide, requestDraw, camera, isChasing, stats, dispose }.
 */
export function createView3d({ host, timers, source, onLost = () => {}, onFacing = () => {}, win = globalThis }) {
  let THREE = null;
  let fatLines = null; // three's wide lines, loaded with three (loadFatLines); null draws thin lines
  let gl = null; // { canvas, labels, ctx, renderer, scene, camera, sky, kit, palette }
  let visible = false;
  let disposed = false;
  let loading = null;
  let token = 0; // counts shows and hides, so a late three.js load can't undo a later choice
  let pendingFrame = null;
  let resizer = null;
  let dragging = null;
  let drawn = 0;
  let lastFacing = null; // { yawDeg, tiltDeg } last reported to onFacing, whole degrees
  let averageMs = 0;
  let slowestMs = 0;
  let view = /** @type {{ center: { x: number, y: number, z: number }, cam: { yawDeg: number, pitchDeg: number, zoom: number, altScale: number } }} */ ({ center: { x: 0, y: 0, z: 0 }, cam: { yawDeg: 0, pitchDeg: PRESET_PITCH_DEG.fit, zoom: 20, altScale: ALT_SCALE } });
  let fitted = false; // the camera has been framed on the routes since 3D was first shown
  let wantPreset = null; // a camera button pressed before there was something to frame
  let wantCameraState = null; // a 2-tier camera change requested
  /** @type {{ mount: string, preset?: string, aim?: string, seat?: string }} */
  let currentCameraState = { ...DEFAULT_CAMERA_STATE };
  let lastNonPadlockAim = 'boresight';
  let follow = null; // { id, autoYaw }: the chase camera
  let chasePending = false; // Low chase was asked for with nothing flying: it starts on the first aircraft that does
  let viewMode = 'field'; // the Camera menu's choice: field (Over the field), fit, high, top, tower, free, low (Chase), cockpit or padlock
  let freeCam = null; // the free camera, { x, y, z, yawDeg, elevDeg, track } (camera-views.js), in Tower and Free camera
  let headLook = { yawDeg: 0, pitchDeg: 0 }; // Cockpit: where the pilot's head is turned from the nose
  const zoomKey = createCockpitZoomKey(win, () => requestDraw()); // hold Shift to zoom from the seat (COCKPIT_ZOOM)
  // The seat view's angle: a slider at the top of the camera bar (camera-bar.js), above its buttons.
  const fovSlider = createCockpitFovSlider(win.document, () => cameraBar?.element, { onChange: () => requestDraw() });
  let padlockFrom = 'cockpit'; // Padlock keeps the eye of the view it was picked from: cockpit or low (Chase)
  let noteText = ''; // a short word in the 3D bar, such as why Cockpit fell back to Fit
  let cameraBar = null; // the 3D bar (camera-bar.js), made with the canvas and freed with it

  const tiles = createTileTiers({
    source,
    timers,
    win,
    getThree: () => THREE,
    getGl: () => gl,
    isDisposed: () => disposed,
    requestDraw,
  });
  const hud = createHudOverlay({
    win,
    getThree: () => THREE,
  });

  // Cache canvas size via ResizeObserver to eliminate synchronous clientWidth/clientHeight forced reflows every frame (Z8).
  let cachedSize = null;
  let lastDataset = null;
  let lastCt156Low = null;
  const measureCanvas = (canvas) => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    cachedSize = { width: Math.max(1, w), height: Math.max(1, h), rawW: w, rawH: h };
    return cachedSize;
  };
  const sizeOf = (canvas) => {
    if (cachedSize && resizer && cachedSize.rawW >= 2 && cachedSize.rawH >= 2) return cachedSize;
    return measureCanvas(canvas);
  };

  function build() {
    const canvas = win.document.createElement('canvas');
    canvas.className = 'traffic-map3d';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '3D view of the traffic. Drag or press the arrow keys to turn it, scroll or press + and − to zoom, or use the camera buttons.');
    const labels = win.document.createElement('canvas');
    labels.className = 'traffic-labels3d';
    labels.setAttribute('aria-hidden', 'true');
    host.append(canvas, labels);
    let renderer;
    const initialLow = source.settings?.().graphicsQuality === 'low';
    try {
      // A logarithmic depth buffer, so the perspective views can draw from a foot away (the cockpit on the runway) without the
      // stacked photo squares flickering far off (TR-96).
      // Performance draws without edge smoothing (TR-152); a switch reloads the page, as the canvas keeps its first setting.
      // High uses High models/cockpit for followed + partner (TR-204, TR-272); Performance keeps CT-156 models & cockpit
      // strictly on the Performance pack (TR-273, T1) so the 315 MB High pack never loads in Performance mode.
      setCt156Level(initialLow ? 'performance' : 'high');
      lastCt156Low = initialLow;
      renderer = new THREE.WebGLRenderer({ canvas, antialias: !softwareRenderer(win.document) && !initialLow, logarithmicDepthBuffer: true });
    } catch (err) {
      canvas.remove();
      labels.remove();
      throw err;
    }
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 2);
    const perspective = new THREE.PerspectiveCamera(50, 1, PERSPECTIVE.nearFt, PERSPECTIVE.farFt); // Cockpit and Chase
    const lights = addTrafficLights(THREE, scene);
    // Real-time sun shadows on the aircraft being looked at (the owner's ruling; ui-kit).
    const aircraftShadows = createAircraftShadows(THREE, renderer, lights.sun);
    const sky = addSky(THREE, scene);
    // A light blue sky with clouds above the pattern (the owner's ruling; ui-kit/sky-clouds.js).
    const skyClouds = addSkyAndClouds(THREE, scene);
    scene.fog?.color.set(SKY_COLOURS.horizon);
    const flatHaze = scene.fog ? { near: scene.fog.near, far: scene.fog.far } : null;
    const kit = createSceneKit(THREE, { fatLines, initialLow, onChange: () => requestDraw() });
    scene.add(kit.root);
    const style = win.getComputedStyle?.(canvas);
    const palette = paletteFrom((name) => style?.getPropertyValue(name).trim() ?? '');
    gl = { canvas, labels, ctx: labels.getContext('2d'), renderer, scene, camera, perspective, flatHaze, shownCamera: camera, sky, skyClouds, lights, aircraftShadows, kit, palette, cockpit: null, speechPool: [] };
    if (win.__traffic3dLeakCheck) probeMemory(renderer, camera);
    for (const [type, fn] of hands) canvas.addEventListener(type, fn, type === 'wheel' ? { passive: false } : undefined);
    canvas.addEventListener('webglcontextlost', contextLost);
    cameraBar = createCameraBar({
      onCamera: (cam) => api.setCamera(cam),
      onView: (id) => api.preset(id),
      onFollow: (id) => setTarget(id),
      onQuality: setGraphicsQuality,
      initialCamera: currentCameraState,
    });
    host.append(cameraBar.element);
  }

  /**
   * The CT-156 cockpit in the aircraft the Cockpit or Padlock camera sits in (`root`, or null for none),
   * seen from `seat` ('front' or 'rear'): built on first need, attached to the ship's root, and detached
   * when switching away to Chase or flat views.
   */
  /** The blurred prop disc (blurProp) is faint from the own seat, as through the windscreen, and full from outside (TR-152). */
  function propDiscOpacity(ship, opacity) {
    const m = ship?.userData?.ct156?.disc?.material;
    if (m) m.opacity = opacity;
  }

  function syncCockpit(root, seat = 'front') {
    const ct156Root = root?.userData?.ct156 ? root : null;
    const pit = gl?.cockpit;
    if (pit?.root && pit.root !== ct156Root) {
      setCockpitView(pit.root, { seat: null });
      propDiscOpacity(pit.root, 1);
      pit.part.group.removeFromParent();
      pit.root = null;
    }
    if (!ct156Root || !gl) return;
    gl.cockpit ??= { part: createCt156Cockpit(THREE, { doc: gl.canvas?.ownerDocument ?? win.document, onTextureReady: () => requestDraw() }), root: null, seat: null };
    const s = seat === 'rear' ? 'rear' : 'front';
    if (gl.cockpit.root !== ct156Root || gl.cockpit.seat !== s) {
      ct156Root.add(gl.cockpit.part.group);
      setCockpitView(ct156Root, { seat: s });
      propDiscOpacity(ct156Root, PROP_DISC_INSIDE_OPACITY);
      gl.cockpit.root = ct156Root;
      gl.cockpit.seat = s;
    }
  }

  /**
   * The bar's High | Performance switch writes the graphicsQuality setting through source.setSettings (the Traffic
   * screen gives it). Without it, it falls back to a Graphics box on the page, if there is one.
   */
  function setGraphicsQuality(quality) {
    if (source.setSettings) source.setSettings({ graphicsQuality: quality });
    else {
      const doc = win.document;
      const label = [...(doc?.querySelectorAll?.('label') ?? [])].find((l) => l.textContent.trim() === 'Graphics' && l.getAttribute('for'));
      const box = /** @type {HTMLSelectElement | null} */ (label ? doc.getElementById(label.getAttribute('for')) : null);
      if (box) {
        const index = [...box.options].findIndex((o) => (quality === 'low' ? /^Performance/ : /^High/).test(o.textContent.trim()));
        if (index !== -1) {
          box.value = String(box.options[index].value);
          box.dispatchEvent(new win.Event('change'));
        }
      }
    }
    requestDraw();
  }

  // For the leak check (tests only, set from a test page): draws one Harvard on its own and disposes it, then notes what the
  // renderer counts (data-gpu-base). teardown() writes the count again after the view has freed everything it made; the two must
  // be the same. Whatever three.js keeps for itself once it has drawn such a material is in both, so nothing is hard-coded.
  function probeMemory(renderer, camera) {
    const probeScene = new THREE.Scene();
    const probe = createCt156Model(THREE, { color: '#7ee787', number: '1', paint: PAINT_DEFAULT, lengthFt: T6_LENGTH_FT });
    probe.traverse((o) => { o.frustumCulled = false; }); // drawn even though the camera is elsewhere
    probeScene.add(probe);
    // A picture as the background, like the sky's: three.js makes itself a plane to draw it on, and keeps that plane until the renderer goes.
    const backdrop = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    backdrop.needsUpdate = true;
    probeScene.background = backdrop;
    renderer.render(probeScene, camera);
    probeScene.background = null;
    backdrop.dispose();
    probeScene.remove(probe);
    disposeAircraftMesh(probe);
    const { memory } = renderer.info;
    host.dataset.gpuBase = `${memory.geometries},${memory.textures}`;
  }

  function contextLost(e) {
    e.preventDefault();
    teardown({ lost: true });
    onLost();
  }

  // `lost`: the browser has already lost the graphics context, so it is not asked to lose it again (that logs a warning).
  function teardown({ lost = false } = {}) {
    win.removeEventListener?.('keydown', onWindowKeydown);
    zoomKey.stop();
    fovSlider.setShown(false);
    stopFrame();
    visible = false;
    resizer?.disconnect();
    resizer = null;
    cachedSize = null;
    lastDataset = null;
    lastCt156Low = null;
    dragging = null;
    if (!gl) return;
    const { canvas, labels, renderer, kit, sky, skyClouds, lights, aircraftShadows } = gl;
    syncCockpit(null);
    gl.cockpit?.part.dispose();
    hud.disposeSpeechSprites(gl);
    for (const [type, fn] of hands) canvas.removeEventListener(type, fn);
    canvas.removeEventListener('webglcontextlost', contextLost);
    cameraBar?.dispose();
    cameraBar = null;
    gl = null;
    kit.dispose();
    sky.dispose();
    skyClouds.dispose();
    aircraftShadows.dispose();
    lights.dispose();
    tiles.dispose();
    setCt156Level(source.settings?.().graphicsQuality === 'low' ? 'performance' : 'high'); // on close the files stay at this view's Graphics setting, so modules with no switch inherit it (the owner's ruling: back to High on close, unless the app is in Performance)
    // What three.js still counts on the graphics card, for the leak check (data-gpu; see probeMemory): the ui-kit's T-6 frees
    // everything it made and so does the view, so this is what three.js keeps for itself, the same as after one Harvard.
    const { memory } = renderer.info;
    host.dataset.gpu = `${memory.geometries},${memory.textures}`;
    renderer.dispose();
    if (!lost) renderer.forceContextLoss?.();
    canvas.remove();
    labels.remove();
    host.dataset.gl = 'closed';
  }

  function isCockpitMount() {
    return currentCameraState.mount === 'cockpit' || (POV_VIEWS.has(viewMode) && padlockFrom !== 'low');
  }

  function frame() {
    if (!gl || !visible || disposed) return;
    const started = win.performance?.now() ?? 0;
    const { canvas, labels, ctx, renderer, scene: threeScene, camera, kit, palette } = gl;
    const size = sizeOf(canvas);
    if (size.rawW < 2 || size.rawH < 2) return; // hidden: the observer draws when it has a size
    const data = source.scene();
    const options = source.settings();
    const tNow = source.time?.() ?? data.t ?? 0;
    const isLow = options.graphicsQuality === 'low';

    // Sizes are set only when they change: writing a canvas's width, even to the same number, clears it and
    // rebuilds its drawing buffer. Floor, as three.js does.
    const maxRatio = isLow ? 1 : 2;
    const ratio = Math.min(win.devicePixelRatio || 1, maxRatio);
    if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
    const [w, h] = [Math.floor(size.width * ratio), Math.floor(size.height * ratio)];
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(size.width, size.height, false);
    if (labels.width !== w || labels.height !== h) {
      labels.width = w;
      labels.height = h;
    }

    const floor = groundFt(data.routes);
    const box = sceneBox(data.routes, data.aircraft);

    if (box && (!fitted || wantCameraState || wantPreset)) {
      if (wantCameraState) {
        currentCameraState = { ...currentCameraState, ...wantCameraState };
        wantCameraState = null;
        wantPreset = null;
      } else if (wantPreset) {
        currentCameraState = { ...currentCameraState, ...stateFromLegacy(wantPreset, follow?.id) };
        wantPreset = null;
      }
      fitted = true;
      chasePending = false;
      const was = viewMode;
      noteText = '';

      if (currentCameraState.mount === 'overview') {
        const name = currentCameraState.preset || 'field';
        viewMode = name;
        follow = null;
        freeCam = null;
        if (name === 'field') view = fieldCamera(size);
        else if (name === 'top') view = topDownCamera(box, size);
        else view = cameraFor(name, box, size);
      } else if (currentCameraState.mount === 'tower') {
        viewMode = 'tower';
        const target = follow ? (data.aircraft.find((a) => a.id === follow.id && isFlying(a)) ?? null) : null;
        if (!freeCam || was !== 'tower') {
          freeCam = towerFree(floor, target);
        }
        if (currentCameraState.aim === 'padlock') {
          const aim = freeAim(freeCam, { x: RWY_29L_THRESHOLD.x, y: RWY_29L_THRESHOLD.y, z: RWY_29L_THRESHOLD.alt });
          freeCam = { ...freeCam, yawDeg: aim.yawDeg, elevDeg: aim.elevDeg, track: false };
        } else if (currentCameraState.aim === 'track') {
          freeCam.track = Boolean(target);
          if (target) {
            const at = { x: finite(target.x), y: finite(target.y), z: altToZ(finite(target.alt), ALT_SCALE) };
            const aim = freeAim(freeCam, at);
            freeCam = { ...freeCam, yawDeg: aim.yawDeg, elevDeg: aim.elevDeg };
          }
        } else {
          freeCam.track = false;
        }
      } else if (currentCameraState.mount === 'free') {
        viewMode = 'free';
        if (!freeCam || was !== 'free') {
          freeCam = freeFromView(was, size, floor);
        }
        if (currentCameraState.aim === 'padlock') {
          const aim = freeAim(freeCam, { x: RWY_29L_THRESHOLD.x, y: RWY_29L_THRESHOLD.y, z: RWY_29L_THRESHOLD.alt });
          freeCam = { ...freeCam, yawDeg: aim.yawDeg, elevDeg: aim.elevDeg, track: false };
        } else if (currentCameraState.aim === 'track') {
          const target = follow ? (data.aircraft.find((a) => a.id === follow.id && isFlying(a)) ?? null) : null;
          freeCam.track = Boolean(target);
          if (target) {
            const at = { x: finite(target.x), y: finite(target.y), z: altToZ(finite(target.alt), ALT_SCALE) };
            const aim = freeAim(freeCam, at);
            freeCam = { ...freeCam, yawDeg: aim.yawDeg, elevDeg: aim.elevDeg };
          }
        } else {
          freeCam.track = false;
        }
      } else if (currentCameraState.mount === 'chase') {
        if (!follow) startChase(data, box, size);
        const chaseTarget = follow ? data.aircraft.find((a) => a.id === follow.id && isFlying(a)) : null;
        if (chaseTarget && was !== 'low' && currentCameraState.aim !== 'padlock') {
          view = chaseCamera(chaseTarget, size);
          gl?.kit?.target?.(chaseTarget.id);
        }
        if (currentCameraState.aim === 'padlock') {
          viewMode = 'padlock';
          padlockFrom = 'low';
          if (chaseTarget) {
            const chaseZoom = was === 'low' ? view.cam.zoom : chaseCamera(chaseTarget, size).cam.zoom;
            view = povCamera('padlock', chaseTarget, size, floor);
            view = { ...view, cam: { ...view.cam, zoom: chaseZoom } };
          }
        } else {
          viewMode = 'low';
          if (currentCameraState.aim === 'boresight' && follow) {
            follow.autoYaw = true;
            view = { ...view, cam: { ...view.cam, pitchDeg: PRESET_PITCH_DEG.low } };
          }
        }
      } else if (currentCameraState.mount === 'cockpit') {
        const target = (follow && data.aircraft.find((a) => a.id === follow.id && isCockpitTarget(a, tNow))) || data.aircraft.find(isFlying);
        if (!target) {
          viewMode = 'fit';
          follow = null;
          view = cameraFor('fit', box, size);
          noteText = 'Cockpit needs an aircraft: choose one in Follow, or press ].';
        } else {
          follow = { id: target.id, autoYaw: false };
          if (currentCameraState.aim === 'padlock' || currentCameraState.aim === 'padlock_lead') {
            viewMode = 'padlock';
            padlockFrom = 'cockpit';
            view = povCamera('padlock', target, size, floor);
          } else {
            viewMode = 'cockpit';
            if (currentCameraState.aim === 'boresight') {
              headLook = { yawDeg: 0, pitchDeg: 0 };
            }
            view = povCamera('cockpit', target, size, floor);
          }
        }
      }
    }
    if (chasePending && !follow) {
      const target = data.aircraft.find(isFlying);
      if (target) {
        follow = { id: target.id, autoYaw: true };
        view = chaseCamera(target, size);
        chasePending = false;
      }
    }
    const cockpitLocked = isCockpitMount();
    if (follow && POV_VIEWS.has(viewMode)) {
      const target = data.aircraft.find((a) => a.id === follow.id && (cockpitLocked ? isCockpitTarget(a, tNow) : isFlying(a))) ?? fallbackTarget(data);
      if (target) {
        const next = povCamera(viewMode, target, size, floor);
        // The person's zoom is kept; the look follows the aircraft unless they are turning the view by hand.
        view = { center: next.center, cam: dragging ? view.cam : { ...next.cam, zoom: view.cam.zoom } };
      }
    } else if (follow) followAircraft(data);
    const barFlying = data.aircraft
      .filter((a) => isFlying(a) || (cockpitLocked && follow?.id === a.id && isCockpitTarget(a, tNow)))
      .map((a) => a.id);
    const followAc = follow ? data.aircraft.find((a) => a.id === follow.id) : null;
    const hasPartner = Boolean(
      followAc?.formation?.partnerId
      && data.aircraft.some((a) => a.id === followAc.formation.partnerId && isFlying(a)),
    );
    if (!hasPartner && currentCameraState.aim === 'padlock_lead') {
      currentCameraState = { ...currentCameraState, aim: 'boresight' };
      if (viewMode === 'padlock' && padlockFrom !== 'low') viewMode = 'cockpit';
    }
    cameraBar?.setCamera(currentCameraState);
    cameraBar?.update({ flying: barFlying, followId: follow?.id ?? null, quality: options.graphicsQuality, hasPartner });
    cameraBar?.setNote(noteText);
    const shown = dragging?.isPan ? view.cam : (dragging?.cam ?? view.cam);
    const focus = dragging?.isPan ? dragging.center : view.center;
    // Cockpit and Chase on an aircraft are drawn in perspective; everything else is flat.
    const povTarget = follow && PERSPECTIVE_VIEWS.has(viewMode)
      ? (data.aircraft.find((a) => a.id === follow.id && (cockpitLocked ? isCockpitTarget(a, tNow) : isFlying(a))) ?? null)
      : null;
    const freeOn = FREE_VIEWS.has(viewMode) && freeCam !== null;

    const photoTex = tiles.ensurePhotoTexture(options);
    const outerTex = tiles.ensureOuterTexture(options);
    const { midTex, patternMidTextures, groundHeights: ground } = tiles.ensureMiddle(options, isLow);
    const tightTex = isLow ? null : tiles.ensureTightTexture(options);
    // The core airfield picture (2,048 px; TR-273 T2a) only on Performance: on High the sharp square (zoom 18) covers the
    // field and the pattern squares (zoom 15) the rest of the core box (TR-71).
    if (!isLow && tiles.hasCoreCanvas()) tiles.releaseCore();
    const coreTex = isLow ? tiles.ensureCoreTexture(options) : null;
    // On live High <-> Performance switches, detach the cockpit before kit.sync swaps the ship mesh and flip the shared CT-156 level (TR-273, T1).
    if (lastCt156Low !== isLow) {
      if (gl.cockpit?.root) syncCockpit(null);
      setCt156Level(isLow ? 'performance' : 'high');
      lastCt156Low = isLow;
    }
    // Detach the cockpit before kit.sync swaps a previously followed High Harvard back to Performance.
    const cockpitOn = Boolean(povTarget) && povTarget.status !== 'ejected' && !freeOn && !dragging?.isPan && (viewMode === 'cockpit' || (viewMode === 'padlock' && padlockFrom === 'cockpit'));
    // In Cockpit (first person) and Chase views, replace the 3D pink aim line with a conformal fighter-pilot HUD velocity vector (TR-280).
    const hudFpmMode = Boolean(povTarget && povTarget.status !== 'ejected' && !freeOn && !dragging?.isPan && PERSPECTIVE_VIEWS.has(viewMode));
    if (gl.cockpit?.root && (!cockpitOn || gl.cockpit.root !== kit.aircraftMesh(povTarget.id))) syncCockpit(null);
    kit.sync(data, {
      paint: options.paint,
      graphicsQuality: options.graphicsQuality,
      layerCautionRings: options.layerCautionRings,
      cautionLatFt: options.cautionLatFt,
      aircraftScale: options.aircraftScale,
      perspective: Boolean(povTarget || freeOn),
      zoom: povTarget || freeOn ? CAMERA_LIMITS.zoom[1] : shown.zoom, groundFt: floor, time: tNow, // in perspective, true 1:1 size (TR-272)
      allowEjectedTarget: cockpitLocked,
      fullModels: options.fullModels, // true only from a test; otherwise the followed aircraft alone gets the full model (TR-152)
      followId: follow?.id ?? null,
      layerHeightLines: options.layerHeightLines !== false,
      layerEngineReach: options.layerEngineReach,
      layerWindTrack: options.layerWindTrack,
      layerSmmReference: options.layerSmmReference,
      layerPflCircle: options.layerPflCircle,
      pflKeysIntoWind: options.pflKeysIntoWind,
      windFromDeg: options.windFromDeg,
      windKt: options.windKt,
      layerWindow: options.layerWindow,
      layerAimLine: options.layerAimLine !== false && !hudFpmMode,
      layerPhoto: options.layerPhoto,
      photoTexture: photoTex,
      outerTexture: outerTex,
      midTexture: midTex,
      patternMidTextures,
      groundHeights: ground,
      tightTexture: tightTex,
      coreTexture: coreTex,
      photoOpacityPct: options.photoOpacityPct,
    });
    kit.setResolution(size.width, size.height);
    const pov = freeOn ? aimFree(data, size, floor) : povTarget && !dragging?.isPan ? aimPerspective(povTarget, shown, size, floor, data, tNow, options) : null;
    fovSlider.setShown(Boolean(pov) && !freeOn && (viewMode === 'cockpit' || (viewMode === 'padlock' && padlockFrom !== 'low')));
    kit.placeGrid(pov ? pov.eye : focus, floor);
    kit.grid.visible = false; // hidden (the owner's ruling)
    // The flat views never look above level, whatever a perspective view left in the camera.
    if (!pov) {
      syncCockpit(null);
      matchProjection(THREE, camera, focus, { ...shown, pitchDeg: Math.min(shown.pitchDeg, CAMERA_LIMITS.pitch[1]) }, size, 1);
    }
    kit.setPerspectiveHaze(Boolean(pov));
    if (threeScene.fog && gl.flatHaze) {
      threeScene.fog.near = pov ? PERSPECTIVE.hazeFromFt : gl.flatHaze.near;
      threeScene.fog.far = pov ? PERSPECTIVE.hazeToFt : gl.flatHaze.far;
    }
    gl.shownCamera = pov ? gl.perspective : camera;
    if (gl.cockpit?.root && povTarget) {
      const anim = kit.aircraftAnim?.(povTarget.id) ?? targetConfigFor(povTarget);
      const dispAtt = kit.aircraftAttitude?.(povTarget.id) ?? attitudeForDisplay(povTarget, null, floor);
      gl.cockpit.part.update(
        cockpitFeedOf(povTarget, { att: dispAtt, anim, groundFt: floor }),
        started || (win.performance?.now?.() ?? Date.now()),
        gl.shownCamera,
      );
    }
    // Clouds at 8,000 ft MSL (an estimate; CLOUD_LAYER.aboveFt over 5,500 ft), fully shown in Cockpit and Chase and faded
    // out as a flat view turns toward straight down, so they never cover the pattern from above.
    const skyAt = pov?.eye ?? focus;
    gl.skyClouds.update({ x: skyAt.x, y: skyAt.y, z: altToZ(5500, ALT_SCALE) }, pov ? 1 : (shown.pitchDeg - 55) / 20);
    const facing = freeOn
      ? { yawDeg: Math.round(finite(freeCam.yawDeg)), tiltDeg: Math.round(90 + finite(freeCam.elevDeg)) }
      : { yawDeg: Math.round(finite(shown.yawDeg)), tiltDeg: Math.round(finite(shown.pitchDeg)) };
    if (facing.yawDeg !== lastFacing?.yawDeg || facing.tiltDeg !== lastFacing?.tiltDeg) { lastFacing = facing; onFacing(facing.yawDeg, facing.tiltDeg); }
    // The sun's shadow box goes round one aircraft: the one the camera rides or follows, else the one nearest the middle.
    const shadowed = (povTarget && povTarget.status !== 'ejected' ? povTarget : null)
      ?? (follow ? data.aircraft.find((a) => a.id === follow.id && isFlying(a)) : null)
      ?? data.aircraft.filter(isFlying).reduce((best, a) => (!best || Math.hypot(a.x - focus.x, a.y - focus.y) < Math.hypot(best.x - focus.x, best.y - focus.y) ? a : best), null);
    gl.aircraftShadows.follow(shadowed ? kit.aircraftMesh(shadowed.id) : null);
    hud.syncSpeechSprites(gl, data, options, floor, gl.shownCamera, shown, Boolean(pov || freeOn));
    try {
      renderer.render(threeScene, gl.shownCamera);
    } finally {
      if (pov?.hidden) pov.hidden.visible = true;
      if (pov?.hiddenParts) {
        for (const { obj, was } of pov.hiddenParts) obj.visible = was;
      }
    }
    hud.drawLabels(gl, ctx, labels, size, ratio, data, options, palette, { zoom: pov ? pov.labelZoom : shown.zoom, floor, skipId: pov?.hidden ? povTarget.id : null, noLocator: Boolean(pov) && PERSPECTIVE_VIEWS.has(viewMode) });
    if (hudFpmMode && pov && options.layerAimLine !== false && povTarget.status !== 'ejected') {
      hud.drawConformalHud(gl, ctx, size, ratio, { pov, povTarget, cockpitOn, floor });
    }
    const hudAc = follow ? data.aircraft.find((a) => a.id === follow.id && (cockpitLocked ? isCockpitTarget(a, tNow) : isFlying(a))) : null;
    if (hudAc) {
      hud.drawFollowHud(gl, ctx, size, ratio, { hudAc, data, options, floor, tNow });
    }

    drawn++;
    const ms = (win.performance?.now() ?? 0) - started;
    averageMs += (ms - averageMs) * 0.1;
    slowestMs = Math.max(slowestMs * 0.98, ms);
    const ds = (lastDataset ??= {});
    const setDs = (k, v) => {
      if (ds[k] !== v) {
        ds[k] = v;
        canvas.dataset[k] = v;
      }
    };
    setDs('draws', String(drawn));
    setDs('drawMs', averageMs.toFixed(2));
    setDs('calls', String(renderer.info.render.calls)); // draw calls and triangles of the last frame, for finding what a slow frame costs
    setDs('triangles', String(renderer.info.render.triangles));
    setDs('geometries', String(renderer.info.memory.geometries));
    setDs('textures', String(renderer.info.memory.textures));
    setDs('planePx', String(Math.round(planePx(shown.zoom)))); // how long an aircraft is drawn; over FULL_MODEL_PX the T-6s are the full Harvard model
  }

  /** Sets the perspective camera's field of view for the canvas; returns pixels to 1,000 ft at `distFt` from the eye. */
  function shapePerspective(size) {
    const p = gl.perspective;
    p.fov = perspectiveFovDeg(size);
    p.aspect = Math.max(size.width, 1) / Math.max(size.height, 1);
    return (distFt) => ((Math.max(size.height, 1) / 2) / Math.tan(rad(p.fov / 2)) / Math.max(distFt, 1)) * 1000;
  }

  function finishPerspective() {
    gl.perspective.updateProjectionMatrix();
    gl.perspective.updateMatrixWorld(true);
  }

  /**
   * Points the perspective camera for Cockpit, Chase or Padlock on `target` and returns { eye, hidden, labelZoom }.
   * Cockpit sits at the aircraft looking along its nose (turned by the pilot's head, headLook), banked with it, and
   * hides its own model for the frame (`hidden`, shown again after drawing); Chase sits behind it along the look, at
   * chaseDistanceFt. Padlock keeps the eye of the view it came from and looks at the 29L threshold: from the cockpit
   * banked with the aircraft, from Chase over the aircraft's shoulder. labelZoom is the pixels to 1,000 ft at the
   * followed aircraft, for the label sizes.
   */
  function aimPerspective(target, cam, size, floor, data = null, tNow = 0, options = null) {
    const p = gl.perspective;
    const pxPerKft = shapePerspective(size);
    const at = { x: finite(target.x), y: finite(target.y), z: altToZ(finite(target.alt), ALT_SCALE) };
    const threshold = new THREE.Vector3(RWY_29L_THRESHOLD.x, RWY_29L_THRESHOLD.y, altToZ(RWY_29L_THRESHOLD.alt, ALT_SCALE));
    let eye, hidden = null, hiddenParts = null, labelZoom;
    if (target.status === 'ejected' && target.ejectAt && (viewMode === 'cockpit' || (viewMode === 'padlock' && padlockFrom !== 'low'))) {
      syncCockpit(null);
      const chuteInfo = gl.kit.chuteStateOf?.(target.id);
      const since = chuteInfo ? chuteInfo.since : Math.max(0, tNow - target.ejectAt.t);
      const st = chuteInfo?.st ?? ejectionAt(
        { ...target.ejectAt, alt: trueAltFt(target.ejectAt.alt) },
        since,
        { windFromDeg: options?.windFromDeg ?? data?.windFromDeg ?? 360, windKt: options?.windKt ?? data?.windKt ?? 0 },
        floor,
      );
      const scale = chuteInfo ? chuteInfo.scale : 1;
      eye = st.down
        ? { x: st.person.x, y: st.person.y, z: Math.max(floor + 5 * scale, altToZ(st.person.alt, ALT_SCALE) + 5 * scale) }
        : { x: st.person.x, y: st.person.y, z: Math.max(floor + 5 * scale, altToZ(st.person.alt, ALT_SCALE) - 0.8 * scale) };
      if (chuteInfo?.group?.userData) {
        hiddenParts = [];
        for (const obj of [chuteInfo.group.userData.pilot, chuteInfo.group.userData.seat]) {
          if (obj) {
            hiddenParts.push({ obj, was: obj.visible });
            obj.visible = false;
          }
        }
      }
      const swayRad = !st.down && st.chuteOpen > 0.5 ? Math.sin(since * 1.4) * rad(3) : 0; // gentle pendulum sway under canopy (est.)
      const hdg = finite(target.ejectAt.headingDeg, finite(target.headingDeg));
      const turn = new THREE.Quaternion().setFromEuler(new THREE.Euler(swayRad, 0, hdgRadOf(hdg), 'ZYX'));
      const up = new THREE.Vector3(0, 0, 1).applyQuaternion(turn);
      p.fov = cockpitFovDeg(size.width, size.height, zoomKey.held());
      p.near = PERSPECTIVE.nearInsideFt;
      p.updateProjectionMatrix();
      p.position.set(eye.x, eye.y, eye.z);
      p.up.copy(up);
      if (viewMode === 'padlock') p.lookAt(threshold);
      else {
        const yaw = rad(-headLook.yawDeg);
        const pitch = rad(headLook.pitchDeg);
        const look = new THREE.Vector3(Math.cos(yaw) * Math.cos(pitch), Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch)).applyQuaternion(turn);
        p.lookAt(eye.x + look.x * 1000, eye.y + look.y * 1000, eye.z + look.z * 1000);
      }
      labelZoom = CAMERA_LIMITS.zoom[1];
      finishPerspective();
      return { eye, hidden, hiddenParts, labelZoom };
    }
    if (viewMode === 'cockpit' || (viewMode === 'padlock' && padlockFrom !== 'low')) {
      const mesh = gl.kit.aircraftMesh(target.id);
      const turn = new THREE.Quaternion();
      const seatChoice = currentCameraState.seat === 'rear' ? 'rear' : 'front';
      if (mesh) {
        mesh.updateWorldMatrix(true, false);
        // The model's nose is +X and its top +Z (applyPose), so its turn gives the pilot's look and the bank.
        turn.copy(mesh.quaternion);
        syncCockpit(mesh, seatChoice);
      } else turn.setFromAxisAngle(new THREE.Vector3(0, 0, 1), rad(90 - finite(target.headingDeg)));
      const up = new THREE.Vector3(0, 0, 1).applyQuaternion(turn);
      const interior = Boolean(mesh && gl.cockpit?.root === mesh);
      const seatEye = interior ? (EYES_FT[seatChoice] ?? EYES_FT.front) : null;
      const partnerId = currentCameraState.aim === 'padlock_lead' ? (target.formation?.partnerId ?? null) : null;
      const partnerMesh = partnerId ? gl.kit.aircraftMesh(partnerId) : null;
      if (partnerMesh) partnerMesh.updateWorldMatrix(true, false);
      if (interior) {
        // 3D canopy-bounded pilot head lean (ALL-49; matches turn-sim/view3d.js): active in Padlock Lead, eases to neutral otherwise.
        const leanBase = (gl._leanBase ??= { x: 0, y: 0, z: 0 });
        leanBase.x = seatEye.x; leanBase.y = seatEye.y; leanBase.z = seatEye.z;
        const leanOn = Boolean(partnerMesh && viewMode === 'padlock');
        let leanTargets = null;
        if (leanOn) {
          const qVec = (gl._leanQ ??= new THREE.Vector3());
          leanTargets = (gl._leanTargets ??= LEAN_POINTS.map(([, w]) => ({ x: 0, y: 0, z: 0, w })));
          for (let i = 0; i < LEAN_POINTS.length; i++) {
            const name = LEAN_POINTS[i][0];
            if (name) {
              const ref = CT156_REFERENCE_POINTS[name];
              qVec.set(ref[0], ref[1], ref[2]);
            } else {
              qVec.set(0, 0, 0);
            }
            mesh.worldToLocal(partnerMesh.localToWorld(qVec)).multiplyScalar(CT156_FT_PER_UNIT);
            const slot = leanTargets[i];
            slot.x = qVec.x; slot.y = qVec.y; slot.z = qVec.z;
          }
        }
        gl.eyeLean ??= createEyeLean();
        const lean = gl.eyeLean.update((win.performance?.now?.() ?? 0) / 1000, leanBase, leanTargets, seatChoice, leanOn);
        const eyeVec = (gl._eyeV ??= new THREE.Vector3());
        eye = mesh.localToWorld(eyeVec.set(leanBase.x + lean.dx, leanBase.y + lean.dy, leanBase.z + lean.dz).divideScalar(CT156_FT_PER_UNIT));
      } else {
        eye = {
          x: (mesh ? mesh.position.x : at.x) + up.x * COCKPIT_EYE.aboveModelFt,
          y: (mesh ? mesh.position.y : at.y) + up.y * COCKPIT_EYE.aboveModelFt,
          z: Math.max((mesh ? mesh.position.z : at.z) + up.z * COCKPIT_EYE.aboveModelFt, floor + COCKPIT_EYE.leastAglFt),
        };
      }
      p.fov = cockpitFovDeg(size.width, size.height, zoomKey.held()); // from the seat, set by its height so a wide screen adds sides (the owner's ruling)
      p.near = interior ? PERSPECTIVE.nearInsideFt : PERSPECTIVE.nearFt;
      p.updateProjectionMatrix();
      if (!interior && mesh) {
        mesh.visible = false;
        hidden = mesh;
      }
      p.position.set(eye.x, eye.y, eye.z);
      p.up.copy(up);
      if (viewMode === 'padlock') p.lookAt(partnerMesh ? partnerMesh.position : threshold);
      else {
        // The head turns left-right about the aircraft's top (positive to the right), then up-down.
        const yaw = rad(-headLook.yawDeg);
        const pitch = rad(headLook.pitchDeg);
        const look = new THREE.Vector3(Math.cos(yaw) * Math.cos(pitch), Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch)).applyQuaternion(turn);
        p.lookAt(eye.x + look.x * 1000, eye.y + look.y * 1000, eye.z + look.z * 1000);
      }
      labelZoom = CAMERA_LIMITS.zoom[1];
    } else {
      syncCockpit(null);
      p.near = PERSPECTIVE.nearFt;
      p.updateProjectionMatrix();
      if (viewMode === 'padlock') {
        // Over the shoulder: behind the aircraft on the line from the threshold, a little above, looking at the threshold.
        const distanceFt = chaseDistanceFt(cam, size);
        const toward = new THREE.Vector3(threshold.x - at.x, threshold.y - at.y, 0);
        if (toward.lengthSq() < 1) toward.set(Math.sin(rad(finite(target.headingDeg))), Math.cos(rad(finite(target.headingDeg))), 0);
        toward.normalize();
        eye = { x: at.x - toward.x * distanceFt, y: at.y - toward.y * distanceFt, z: Math.max(at.z + distanceFt * 0.3, floor + CHASE_MIN_AGL_FT) };
        p.position.set(eye.x, eye.y, eye.z);
        p.up.set(0, 0, 1);
        p.lookAt(threshold);
        labelZoom = pxPerKft(distanceFt);
      } else {
        const distanceFt = chaseDistanceFt(cam, size);
        const look = chaseEye(target, cam, distanceFt);
        eye = { ...look.eye, z: Math.max(look.eye.z, floor + CHASE_MIN_AGL_FT) };
        p.position.set(eye.x, eye.y, eye.z);
        p.up.set(0, 0, 1);
        p.lookAt(look.at.x, look.at.y, look.at.z);
        labelZoom = pxPerKft(distanceFt);
      }
    }
    finishPerspective();
    return { eye, hidden, labelZoom };
  }

  /**
   * Points the perspective camera from the free camera (Tower or Free camera). While it tracks, it looks at the
   * followed aircraft and its bearing and look angle follow, so turning it by hand starts from what was shown.
   */
  function aimFree(data, size, floor) {
    const p = gl.perspective;
    const pxPerKft = shapePerspective(size);
    freeCam = { ...freeCam, z: Math.max(freeCam.z, floor + FREE_MIN_AGL_FT) };
    const eye = { x: freeCam.x, y: freeCam.y, z: freeCam.z };
    const target = freeCam.track && follow ? data.aircraft.find((a) => a.id === follow.id && isFlying(a)) : null;
    let distFt = 3000; // labels sized as if 3,000 ft away when nothing is tracked (an estimate)
    if (currentCameraState.aim === 'padlock') {
      const at = { x: RWY_29L_THRESHOLD.x, y: RWY_29L_THRESHOLD.y, z: altToZ(RWY_29L_THRESHOLD.alt, ALT_SCALE) };
      freeCam = { ...freeCam, ...freeAim(eye, at) };
      distFt = Math.hypot(at.x - eye.x, at.y - eye.y, at.z - eye.z);
    } else if (target) {
      const at = { x: finite(target.x), y: finite(target.y), z: altToZ(finite(target.alt), ALT_SCALE) };
      freeCam = { ...freeCam, ...freeAim(eye, at) };
      distFt = Math.hypot(at.x - eye.x, at.y - eye.y, at.z - eye.z);
    }
    const f = freeLookVector(freeCam.yawDeg, freeCam.elevDeg);
    p.position.set(eye.x, eye.y, eye.z);
    p.up.set(0, 0, 1);
    p.lookAt(eye.x + f.x * 1000, eye.y + f.y * 1000, eye.z + f.z * 1000);
    finishPerspective();
    return { eye, hidden: null, labelZoom: pxPerKft(distFt) };
  }

  /**
   * The free camera starting from the view `was`: from the perspective camera's own eye and look when that view was in
   * perspective, else from a point back along the flat view's look, as far as about the ground across the screen.
   */
  function freeFromView(was, size, floor) {
    if ((PERSPECTIVE_VIEWS.has(was) || FREE_VIEWS.has(was)) && gl?.perspective && gl.shownCamera === gl.perspective) {
      const p = gl.perspective;
      const dir = new THREE.Vector3();
      p.getWorldDirection(dir);
      const eye = { x: p.position.x, y: p.position.y, z: p.position.z };
      return { ...eye, ...freeAim(eye, { x: eye.x + dir.x, y: eye.y + dir.y, z: eye.z + dir.z }), track: false };
    }
    const cam = view.cam;
    const acrossFt = (Math.max(size.width, 1) / Math.max(finite(cam.zoom, 1), 1e-3)) * 1000;
    const elevDeg = Math.min(finite(cam.pitchDeg, 90), 89) - 90;
    const f = freeLookVector(cam.yawDeg, elevDeg);
    const c = view.center;
    return { x: c.x - f.x * acrossFt, y: c.y - f.y * acrossFt, z: Math.max(c.z - f.z * acrossFt, floor + FREE_MIN_AGL_FT), yawDeg: wrapDeg(finite(cam.yawDeg)), elevDeg, track: false };
  }

  function startChase(data, box, size) {
    // The followed aircraft stays chosen (Cockpit or Padlock back to Chase); else the first one flying.
    const target = (follow && data.aircraft.find((a) => a.id === follow.id && isFlying(a))) || data.aircraft.find(isFlying);
    if (!target) {
      follow = null;
      chasePending = true;
      view = fitCamera(box, size, { yawDeg: 0, pitchDeg: PRESET_PITCH_DEG.low });
      return;
    }
    follow = { id: target.id, autoYaw: true };
    view = chaseCamera(target, size);
  }

  function fallbackTarget(data) {
    if (!follow) return null;
    const flying = (data.aircraft ?? []).filter(isFlying);
    if (flying.length === 0) {
      follow = null;
      chasePending = false;
      return null;
    }
    const oldIndex = (data.aircraft ?? []).findIndex((a) => a.id === follow.id);
    let next = null;
    if (oldIndex !== -1 && data.aircraft.length > 0) {
      for (let i = 1; i <= data.aircraft.length; i++) {
        const candidate = data.aircraft[(oldIndex + i) % data.aircraft.length];
        if (isFlying(candidate)) {
          next = candidate;
          break;
        }
      }
    }
    if (!next) next = flying[0];
    follow.id = next.id;
    return next;
  }

  // The chase camera stays on its aircraft; when that one lands or is gone it moves to the next one flying, or lets go.
  function followAircraft(data) {
    let target = data.aircraft.find((a) => a.id === follow.id && isFlying(a));
    if (!target) {
      target = fallbackTarget(data);
      if (!target) return;
    }
    view.center = { x: target.x, y: target.y, z: finite(target.alt) };
    if (follow.autoYaw) view.cam = { ...view.cam, yawDeg: swingTo(view.cam.yawDeg, wrapDeg(target.headingDeg), CHASE_LERP) };
  }

  function setTarget(id) {
    if (id == null) {
      follow = null;
      chasePending = false;
      gl?.kit?.target?.(null);
      requestDraw();
      return;
    }
    follow = { id, autoYaw: true };
    chasePending = false;
    gl?.kit?.target?.(id);
    const data = source.scene?.() ?? { routes: [], aircraft: [] };
    const tNow = source.time?.() ?? data.t ?? 0;
    const cockpitLocked = isCockpitMount();
    const ac = data.aircraft?.find((a) => a.id === id && (cockpitLocked ? isCockpitTarget(a, tNow) : isFlying(a)));
    if (ac) {
      const size = gl?.canvas ? sizeOf(gl.canvas) : { width: 900, height: 600 };
      if (FREE_VIEWS.has(viewMode) && freeCam) {
        freeCam = { ...freeCam, track: true }; // Tower and the free camera watch the aircraft from where they are
      } else if (POV_VIEWS.has(viewMode)) {
        follow.autoYaw = false;
        view = povCamera(viewMode, ac, size, groundFt(data.routes ?? []));
      } else {
        viewMode = 'low';
        view = chaseCamera(ac, size);
      }
      noteText = '';
    }
    requestDraw();
  }

  function currentTarget() {
    if (!follow) return null;
    const data = source.scene?.();
    if (data?.aircraft) {
      const tNow = source.time?.() ?? data.t ?? 0;
      const cockpitLocked = isCockpitMount();
      const ac = data.aircraft.find((a) => a.id === follow.id);
      if (!ac || !(cockpitLocked ? isCockpitTarget(ac, tNow) : isFlying(ac))) {
        fallbackTarget(data);
      }
    }
    return follow?.id ?? null;
  }

  function nextTarget(direction = +1) {
    const data = source.scene?.() ?? { routes: [], aircraft: [] };
    const flying = (data.aircraft ?? []).filter(isFlying);
    if (flying.length === 0) {
      const tNow = source.time?.() ?? data.t ?? 0;
      const curAc = follow ? data.aircraft?.find((a) => a.id === follow.id) : null;
      if (isCockpitMount() && curAc && isCockpitTarget(curAc, tNow)) return curAc.id;
      setTarget(null);
      return null;
    }
    const currentId = currentTarget();
    const currentIndex = currentId ? flying.findIndex((a) => a.id === currentId) : -1;
    let nextIndex;
    if (currentIndex === -1) {
      nextIndex = direction >= 0 ? 0 : flying.length - 1;
    } else {
      const step = direction >= 0 ? 1 : -1;
      nextIndex = (currentIndex + step + flying.length) % flying.length;
    }
    const nextAc = flying[nextIndex];
    setTarget(nextAc.id);
    return nextAc.id;
  }

  function requestDraw() {
    if (disposed || !visible || !gl || pendingFrame) return;
    if (timers.draw) {
      pendingFrame = timers.draw(() => {
        pendingFrame = null;
        frame();
      });
    } else {
      pendingFrame = timers.frame(() => {
        const done = pendingFrame;
        pendingFrame = null; // first, so a frame that throws doesn't leave the view thinking one is still coming
        done?.();
        frame();
      });
    }
  }

  function stopFrame() {
    pendingFrame?.();
    pendingFrame = null;
  }

  // ---- the person's hands: drag to turn and tilt, wheel or + and - to zoom, pan with right/middle/shift-drag ----
  const endDrag = (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    if (dragging.isPan) {
      view = { ...view, center: dragging.center };
    } else {
      view = { ...view, cam: dragging.cam };
    }
    dragging = null;
    gl?.canvas.classList.remove('is-dragging', 'is-panning');
  };
  const zoomTo = (deltaY) => {
    if (FREE_VIEWS.has(viewMode) && freeCam) moveFreeBy({ forward: deltaY < 0 ? 3 : -3 });
    else view = { ...view, cam: zoomBy(view.cam, deltaY) };
    requestDraw();
  };
  const floorNow = () => groundFt(source.scene?.()?.routes ?? []);
  /** Moves the free camera by steps of freeStepFt ({ forward, right, up }). */
  function moveFreeBy(steps) {
    const floor = floorNow();
    const step = freeStepFt(freeCam, floor);
    freeCam = moveFree(freeCam, { forward: (steps.forward ?? 0) * step, right: (steps.right ?? 0) * step, up: (steps.up ?? 0) * step }, floor);
  }
  /** Chase may look up; the flat views stop at CAMERA_LIMITS.pitch. */
  const pitchLimits = () => (viewMode === 'low' && follow ? CHASE_PITCH_DEG : CAMERA_LIMITS.pitch);
  /**
   * Turns the view by a drag or arrow key of (dx, dy) pixels: the free camera's look, the pilot's head in Cockpit, or
   * the orbit round the middle (or the aircraft) in every other view. Returns the orbited camera, or null when the
   * free camera or the head was turned instead.
   */
  function turnBy(cam, dx, dy) {
    if (FREE_VIEWS.has(viewMode) && freeCam) {
      freeCam = turnFree(freeCam, dx * ORBIT_DEG_PER_PX.yaw, -dy * ORBIT_DEG_PER_PX.pitch);
      if (currentCameraState.aim !== 'freelook') {
        currentCameraState.aim = 'freelook';
        cameraBar?.setCamera(currentCameraState);
      }
      return null;
    }
    if (viewMode === 'cockpit' && follow) {
      headLook = {
        yawDeg: clamp(headLook.yawDeg + dx * ORBIT_DEG_PER_PX.yaw, HEAD_LOOK_DEG.yaw),
        pitchDeg: clamp(headLook.pitchDeg - dy * ORBIT_DEG_PER_PX.pitch, HEAD_LOOK_DEG.pitch),
      };
      if (currentCameraState.aim !== 'freelook') {
        currentCameraState.aim = 'freelook';
        cameraBar?.setCamera(currentCameraState);
      }
      return null;
    }
    if (follow) {
      follow.autoYaw = false; // turned by hand: the chase camera stops swinging behind
      if (currentCameraState.aim !== 'freelook') {
        currentCameraState.aim = 'freelook';
        cameraBar?.setCamera(currentCameraState);
      }
    }
    return orbit(cam, dx, dy, pitchLimits());
  }
  /** P: Padlock on the runway. C: look back to nose (Cockpit), tail (Chase), or track aircraft (Tower/Free). */
  function cameraLetter(key) {
    if (key === 'p') {
      if (currentCameraState.aim === 'padlock') {
        currentCameraState.aim = lastNonPadlockAim || (currentCameraState.mount === 'cockpit' || currentCameraState.mount === 'chase' ? 'boresight' : 'freelook');
      } else {
        lastNonPadlockAim = currentCameraState.aim;
        currentCameraState.aim = 'padlock';
      }
      if (viewMode === 'cockpit' || viewMode === 'low') padlockFrom = viewMode;
      cameraBar?.setCamera(currentCameraState);
      api.setCamera(currentCameraState);
      return true;
    }
    if (key === 'c') {
      if (currentCameraState.mount === 'cockpit') {
        headLook = { yawDeg: 0, pitchDeg: 0 };
        currentCameraState.aim = 'boresight';
      } else if (currentCameraState.mount === 'chase' && follow) {
        follow.autoYaw = true;
        currentCameraState.aim = 'boresight';
        view = { ...view, cam: { ...view.cam, pitchDeg: PRESET_PITCH_DEG.low } };
      } else if (currentCameraState.mount === 'tower') {
        currentCameraState.aim = follow ? 'track' : 'freelook';
        if (freeCam) freeCam.track = Boolean(follow);
      } else if (currentCameraState.mount === 'free') {
        currentCameraState.aim = follow ? 'track' : 'freelook';
        if (freeCam) freeCam.track = Boolean(follow);
      } else {
        return false;
      }
      cameraBar?.setCamera(currentCameraState);
      requestDraw();
      return true;
    }
    const move = FREE_MOVE_KEYS[key];
    if (move && FREE_VIEWS.has(viewMode) && freeCam) {
      moveFreeBy(move);
      requestDraw();
      return true;
    }
    return false;
  }
  function onWindowKeydown(e) {
    if (!visible || !gl || disposed) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === '[') {
      e.preventDefault();
      nextTarget(-1);
    } else if (e.key === ']') {
      e.preventDefault();
      nextTarget(1);
    } else if (typeof e.key === 'string' && e.key.length === 1) {
      const key = e.key.toLowerCase();
      // Shift moves the free camera four times as far.
      const times = e.shiftKey && FREE_MOVE_KEYS[key] ? 4 : 1;
      let used = false;
      for (let i = 0; i < times; i++) used = cameraLetter(key) || used;
      if (used) e.preventDefault();
    }
  }

  const hands = /** @type {[string, (e: any) => void][]} */ ([
    ['pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
      const inSeat = viewMode === 'cockpit' || (viewMode === 'padlock' && padlockFrom !== 'low'); // Shift-drag turns the head while zoomed
      const isPan = e.button === 1 || e.button === 2 || (e.shiftKey && !inSeat);
      dragging = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        cam: view.cam,
        center: { ...view.center },
        isPan,
      };
      gl.canvas.setPointerCapture?.(e.pointerId);
      gl.canvas.classList.add(isPan ? 'is-panning' : 'is-dragging');
    }],
    ['pointermove', (e) => {
      if (!dragging || e.pointerId !== dragging.id) return;
      const dx = e.clientX - dragging.x;
      const dy = e.clientY - dragging.y;
      if (dragging.isPan && FREE_VIEWS.has(viewMode) && freeCam) {
        // The free camera slides sideways and up with the ground under the pointer.
        const floor = floorNow();
        const ftPerPx = freeStepFt(freeCam, floor) / 40;
        freeCam = moveFree(freeCam, { right: -dx * ftPerPx, up: dy * ftPerPx }, floor);
      } else if (dragging.isPan) {
        if (follow) follow = null; // user panned: detach chase
        dragging.center = panCamera(dragging.center, view.cam, dx, dy);
        view.center = dragging.center;
      } else {
        dragging.cam = turnBy(dragging.cam, dx, dy) ?? dragging.cam;
      }
      dragging.x = e.clientX;
      dragging.y = e.clientY;
      requestDraw();
    }],
    ['pointerup', endDrag],
    ['pointercancel', endDrag],
    ['contextmenu', (e) => {
      e.preventDefault();
    }],
    ['wheel', (e) => {
      e.preventDefault();
      if (e.deltaY) zoomTo(e.deltaY);
    }],
    ['keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === '[') {
        e.preventDefault();
        nextTarget(-1);
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        nextTarget(1);
        return;
      }
      const turn = KEY_ORBIT_PX[e.key];
      if (turn) {
        e.preventDefault();
        if (e.shiftKey && FREE_VIEWS.has(viewMode) && freeCam) {
          moveFreeBy({ right: Math.sign(turn[0]), up: -Math.sign(turn[1]) });
        } else if (e.shiftKey) {
          if (follow) follow = null;
          view = { ...view, center: panCamera(view.center, view.cam, -turn[0], -turn[1]) };
        } else if (FREE_VIEWS.has(viewMode) && freeCam) {
          turnBy(view.cam, turn[0], turn[1]);
        } else {
          view = { ...view, cam: turnBy(view.cam, turn[0], turn[1]) ?? view.cam };
        }
        requestDraw();
        return;
      }
      const deltaY = e.key === '+' || e.key === '=' ? -1 : e.key === '-' || e.key === '_' ? 1 : 0;
      if (!deltaY) return;
      e.preventDefault();
      zoomTo(deltaY);
    }],
  ]);

  const api = {
    /**
     * Shows the 3D view, loading three.js the first time. Resolves { ok: true }, or { ok: false, reason }: 'gl' when
     * the browser has no WebGL (checked before anything is built), 'load' when three.js could not be fetched (offline
     * the first time), 'closed' or 'cancelled' when the module closed or 3D was switched off while it loaded. A later call tries again.
     */
    async show() {
      if (disposed) return { ok: false, reason: 'closed' };
      const mine = ++token;
      if (!gl) {
        if (!webglSupported({ document: win.document })) return { ok: false, reason: 'gl' };
        loading ??= (async () => {
          try {
            THREE = await loadThree();
            fatLines = await loadFatLines();
            await loadBatching();
          } catch (err) {
            console.warn('three.js could not be loaded:', err);
            return { ok: false, reason: 'load' };
          }
          return { ok: true };
        })();
        const result = await loading;
        loading = null;
        if (!result.ok) return result;
        if (disposed) return { ok: false, reason: 'closed' };
        if (mine !== token) return { ok: false, reason: 'cancelled' };
        if (!gl) {
          try {
            build();
          } catch (err) {
            console.warn('WebGL could not start:', err);
            return { ok: false, reason: 'gl' };
          }
        }
      }
      visible = true;
      host.dataset.gl = 'open';
      if (win.addEventListener) {
        win.removeEventListener('keydown', onWindowKeydown);
        win.addEventListener('keydown', onWindowKeydown);
        zoomKey.start();
      }
      if (win.ResizeObserver && !resizer) {
        resizer = new win.ResizeObserver(() => {
          if (gl?.canvas) measureCanvas(gl.canvas);
          requestDraw();
        });
        resizer.observe(host);
      }
      if (gl?.canvas) measureCanvas(gl.canvas);
      requestDraw();
      return { ok: true };
    },
    /** Switching back to 2D: stops drawing and frees everything, the renderer too. The camera is kept for the next time. */
    hide() {
      token++;
      teardown();
    },
    requestDraw,
    /** 2-tier camera setter */
    setCamera(nextState) {
      wantCameraState = { ...currentCameraState, ...nextState };
      wantPreset = null;
      requestDraw();
    },
    /** Current 2-tier camera state */
    getCamera: () => ({ ...currentCameraState }),
    /** Programmatic camera view setter { center, cam } */
    setView: (next) => {
      view = { ...view, ...next, cam: { ...view?.cam, ...(next?.cam || {}) } };
      requestDraw();
    },
    getView: () => view,
    /** A camera view by id ('fit', 'high', 'low', … as camera-views.js lists them). Done at the next frame, when the size is known. */
    preset(name) {
      wantPreset = name;
      wantCameraState = null;
      requestDraw();
    },
    isChasing: () => follow !== null,
    /** The Camera menu's current view id (fit, high, top, tower, low, cockpit, padlock) and any note beside it. */
    cameraView: () => ({ view: viewMode, note: noteText, cameraState: { ...currentCameraState } }),
    /** The bearing up the picture and the camera's tilt at the last frame, whole degrees ({ 0, 0 } before any). */
    facing: () => lastFacing ?? { yawDeg: 0, tiltDeg: 0 },
    target: setTarget,
    currentTarget,
    nextTarget,
    stats: () => ({
      loaded: gl !== null, visible, drawn, pending: pendingFrame !== null, averageMs, slowestMs,
      geometries: gl?.renderer.info.memory.geometries ?? 0, textures: gl?.renderer.info.memory.textures ?? 0,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      win.removeEventListener?.('keydown', onWindowKeydown);
      token++;
      teardown();
    },
  };
  return api;
}
