// Esri ground photo tile tiers, incremental GPU patch uploader, High-mode DEM ground heights,
// and Performance-mode core airfield canvas texture for Traffic Sim's 3D view (split out of view3d.js in Step 5k.3).
// Never imports `three` statically (THREE is read from getThree() after dynamic loadThree()).
import { createTileLayer, ESRI_IMAGERY } from '../../ui-kit/map-tiles.js';
import { makeLocalRef } from '../../core/geo.js';
import { photoAlignment, photoView } from './map2d.js';
import { createGroundHeights } from './ground-heights3d.js';
import { AIRFIELD_CORE_BOUNDS_FT, paintCoreAirfieldVector } from './airfield-core-ground.js';
import {
  PHOTO_SPAN_FT, OUTER_PHOTO_SPAN_FT, MID_SPAN_FT, PATTERN_MID_SPAN_FT, PATTERN_MID_CENTER_FT,
  PATTERN_MID_QUADS, TIGHT_SPAN_FT, TIGHT_CENTER_FT, FLAT_GROUND_BOXES,
} from './view3d-scene.js';

/** A drawing pen for imagery.draw that skips tiles this canvas already holds and notes where new ones landed. */
export function tilePen(ctx, drawn, rects) {
  return {
    drawImage(image, x, y, w, h) {
      if (drawn.has(image)) return;
      drawn.add(image);
      ctx.drawImage(image, x, y, w, h);
      rects.push([x, y, w, h]);
    },
  };
}

/**
 * Per-view ground photo tile tiers, incremental GPU patch uploader (TR-72), DEM ground heights (TR-117),
 * and core airfield canvas texture (TR-71, TR-273). Zero module-level mutable state; dispose() frees every
 * tile layer, timer, canvas texture, DEM loader, and scratch patch texture.
 */
export function createTileTiers({ source, timers, win, getThree, getGl, isDisposed, requestDraw }) {
  let coreCanvas = null;
  let coreTexture = null;
  let coreImagery = null;
  let coreDrawn = null; // the tiles the core picture already holds
  let coreDebounce = null;
  let coreAlign = null;

  // Loading without stutter (TR-72): a photo square repaints only the tiles that arrived since its last paint, and sends
  // only those patches to the graphics card, instead of repainting and resending the whole 2,048 to 6,144 px square.
  let patchCanvas = null; // scratch canvas a patch is copied through on its way to the card
  let patchCtx = null;
  let patchTexture = null;
  let patchPos = null;

  /**
   * Sends the changed patches of `canvas` to `texture` on the card. Falls back to resending the whole picture when the
   * card has no copy yet, a full send is already due, or the patches cover much of the picture.
   */
  function sendPatches(texture, canvas, rects) {
    if (!texture || !rects.length) return;
    const renderer = getGl()?.renderer;
    const props = renderer?.properties?.get?.(texture);
    const W = canvas.width;
    const H = canvas.height;
    const area = rects.reduce((sum, [, , w, h]) => sum + Math.abs(w * h), 0);
    if (!renderer?.copyTextureToTexture || !props?.__webglTexture || props.__version !== texture.version || area > 0.4 * W * H) {
      texture.needsUpdate = true;
      return;
    }
    const THREE = getThree();
    if (!patchCanvas) {
      patchCanvas = win.document.createElement('canvas');
      patchCtx = patchCanvas.getContext?.('2d', { willReadFrequently: true }) ?? null;
      patchTexture = new THREE.Texture(patchCanvas);
      patchPos = new THREE.Vector2();
    }
    const pctx = patchCtx;
    if (!pctx) {
      texture.needsUpdate = true;
      return;
    }
    const mipmaps = texture.generateMipmaps;
    rects.forEach(([x, y, w, h], i) => {
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(W, Math.ceil(x + w));
      const y1 = Math.min(H, Math.ceil(y + h));
      if (x1 <= x0 || y1 <= y0) return;
      patchCanvas.width = x1 - x0;
      patchCanvas.height = y1 - y0;
      pctx.drawImage(canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
      texture.generateMipmaps = mipmaps && i === rects.length - 1; // the smaller copies are rebuilt once, after the last patch
      // The picture is sent flipped (flipY), so a patch's row on the card counts up from the bottom.
      renderer.copyTextureToTexture(patchTexture, texture, null, patchPos.set(x0, H - y1));
    });
    texture.generateMipmaps = mipmaps;
  }

  /** The most anisotropic filtering this graphics card does (often 16), or 8 before the renderer is made. */
  function sharpestFiltering() {
    return Math.max(8, getGl()?.renderer?.capabilities?.getMaxAnisotropy?.() ?? 8);
  }

  /**
   * A ground tier: a square canvas of Esri tiles laid on a plane `span` feet across. One tile-layer draw takes at most
   * 64 tiles, so the square is drawn in split-by-split chunks. Same trim and offset as the 2D map's photo, so it lines up.
   * Three tiers stack (far 10+ miles soft, middle sharper, core sharpest) so the ground is sharp where you look.
   */
  function createTier({ span, px, maxZoom, split, cx = 0, cy = 0, debounceMs = 150, maxKept = undefined, transparent = false, zoomBoost = 1 }) {
    const half = span / 2;
    const tier = { canvas: null, texture: null, imagery: null, debounce: null, align: null, drawn: null };
    /** Paints the tiles that arrived since the last paint; `full` starts the picture again (a new square or alignment). */
    function paint(full = false) {
      const { canvas, imagery, align } = tier;
      if (!canvas || !imagery || isDisposed() || !getGl()) return;
      const anchor = source.anchor?.();
      const ctx = canvas.getContext?.('2d');
      if (!anchor || !ctx) return;
      const ref = makeLocalRef(anchor.lat, anchor.lon);
      if (full || !tier.drawn) {
        tier.drawn = new WeakSet();
        ctx.fillStyle = '#243b2f';
        if (transparent) ctx.clearRect(0, 0, px, px); else ctx.fillRect(0, 0, px, px);
        full = true;
      }
      const rects = [];
      const pen = tilePen(ctx, tier.drawn, rects);
      const step = span / split;
      for (let i = 0; i < split; i++) {
        for (let j = 0; j < split; j++) {
          const q = { minX: cx - half + i * step, maxX: cx - half + (i + 1) * step, minY: cy - half + j * step, maxY: cy - half + (j + 1) * step };
          const fake = {
            view: { scale: (px / span) * zoomBoost }, // zoomBoost asks for finer tiles than the canvas needs (drawn shrunk)
            visibleBounds: () => q,
            worldToScreen: (wx, wy) => [((wx - cx + half) / span) * px, ((cy + half - wy) / span) * px],
          };
          imagery.draw(pen, photoView(fake, ref, align));
        }
      }
      if (full) {
        if (tier.texture) tier.texture.needsUpdate = true;
      } else {
        sendPatches(tier.texture, canvas, rects);
      }
      requestDraw();
    }
    tier.ensure = (options) => {
      if (options.layerPhoto === false || !source.anchor?.() || win.document?.createElement === undefined) return null;
      const THREE = getThree();
      const next = photoAlignment(options);
      const changed = tier.align && JSON.stringify(tier.align) !== JSON.stringify(next);
      tier.align = next;
      if (!tier.canvas) {
        tier.canvas = win.document.createElement('canvas');
        tier.canvas.width = px;
        tier.canvas.height = px;
        const ctx = tier.canvas.getContext?.('2d');
        if (ctx) {
          ctx.fillStyle = '#243b2f';
          if (transparent) ctx.clearRect(0, 0, px, px); else ctx.fillRect(0, 0, px, px);
        }
        tier.texture = new THREE.CanvasTexture(tier.canvas);
        tier.texture.anisotropy = sharpestFiltering(); // the photo stays sharp looking along the ground (TR-96)
      }
      if (!tier.imagery) {
        tier.imagery = createTileLayer({
          source: { ...ESRI_IMAGERY, maxZoom }, maxKept,
          timers,
          onChange: () => {
            if (isDisposed() || !getGl()) return;
            tier.debounce?.();
            tier.debounce = timers.after(debounceMs, () => {
              tier.debounce = null;
              paint();
            });
          },
        });
        paint(true);
      } else if (changed) {
        paint(true);
      }
      return tier.texture;
    };
    tier.dispose = () => {
      tier.debounce?.();
      tier.debounce = null;
      tier.imagery?.dispose();
      tier.imagery = null;
      tier.texture?.dispose();
      tier.texture = null;
      tier.canvas = null;
      tier.drawn = null;
    };
    return tier;
  }

  // 30 NM each way, softest. Built from zoom-12 pictures shrunk to fit (TR-126): Esri's zoom 11 here is a different, summer-green
  // photo, while zoom 12 to 18 are the same photo, so the far ring matches the ground nearer in. About 320 pictures, loaded once;
  // the loader keeps 500 so it can finish (at its default 300 it threw pictures away as fast as it drew them).
  const outerTier = createTier({ span: OUTER_PHOTO_SPAN_FT, px: 2048, maxZoom: 12, split: 3, zoomBoost: 2, maxKept: 500 });
  // 10+ miles each way; 2,048 px (about 52 ft a pixel), as it is only seen far off (TR-71: was 4,096, about 65 MB more)
  const farTier = createTier({ span: PHOTO_SPAN_FT, px: 2048, maxZoom: 12, split: 3 });
  const midTier = createTier({ span: MID_SPAN_FT, px: 2048, maxZoom: 15, split: 3 }); // Performance middle square, 2,048 px (TR-273, T2a; High uses patternMidTiers)
  const ensurePhotoTexture = (options) => farTier.ensure(options);
  const ensureOuterTexture = (options) => outerTier.ensure(options);
  const tightTier = createTier({ span: TIGHT_SPAN_FT, px: 6144, maxZoom: 18, split: 4, cx: TIGHT_CENTER_FT.x, cy: TIGHT_CENTER_FT.y, debounceMs: 700, maxKept: 900, transparent: true });
  const ensureMidTexture = (options) => midTier.ensure(options);
  const patternMidTiers = PATTERN_MID_QUADS.map((q) => createTier({ span: PATTERN_MID_SPAN_FT / 2, px: 4096, maxZoom: 15, split: 3, cx: q.x, cy: q.y }));

  /** The real ground's heights under the High pattern squares (TR-117), loaded once with the photo; null with the photo off. */
  let groundHeights = null;
  function ensureGround(options) {
    if (options.layerPhoto === false || win.document?.createElement === undefined) return null;
    const anchor = source.anchor?.();
    if (!anchor) return null;
    if (!groundHeights) {
      groundHeights = createGroundHeights({
        ref: makeLocalRef(anchor.lat, anchor.lon),
        area: { x: PATTERN_MID_CENTER_FT.x, y: PATTERN_MID_CENTER_FT.y, span: PATTERN_MID_SPAN_FT },
        flatBoxes: FLAT_GROUND_BOXES,
        timers,
        doc: win.document,
        onChange: () => {
          if (!isDisposed()) requestDraw();
        },
      });
    }
    return groundHeights;
  }
  function releaseGround() {
    groundHeights?.dispose();
    groundHeights = null;
  }

  /** The middle ground for this quality: High the pattern-wide squares, Performance today's 30,000 ft square. The other one is let go, to free its memory. */
  function ensureMiddle(options, isLow) {
    if (isLow) {
      patternMidTiers.forEach((t) => { if (t.canvas) t.dispose(); });
      releaseGround();
      return { midTex: ensureMidTexture(options), patternMidTextures: null, groundHeights: null };
    }
    if (midTier.canvas) midTier.dispose();
    return { midTex: null, patternMidTextures: patternMidTiers.map((t) => t.ensure(options)), groundHeights: ensureGround(options) };
  }

  const ensureTightTexture = (options) => tightTier.ensure(options);

  function ensureCoreTexture(options) {
    if (options.layerPhoto === false || !source.anchor?.() || win.document?.createElement === undefined) return null;
    const anchor = source.anchor();
    if (!anchor) return null;
    const THREE = getThree();
    const nextAlign = photoAlignment(options);
    const alignChanged = coreAlign && JSON.stringify(coreAlign) !== JSON.stringify(nextAlign);
    coreAlign = nextAlign;

    if (!coreCanvas) {
      coreCanvas = win.document.createElement('canvas');
      coreCanvas.width = 2048;
      coreCanvas.height = 2048;
      const ctx = coreCanvas.getContext?.('2d');
      if (ctx) paintCoreAirfieldVector(ctx, { width: 2048, height: 2048, bounds: AIRFIELD_CORE_BOUNDS_FT });
      coreTexture = new THREE.CanvasTexture(coreCanvas);
      coreTexture.anisotropy = sharpestFiltering();
    }

    function paintCorePhoto(full = false) {
      if (!coreCanvas || isDisposed() || !getGl()) return;
      const ctx = coreCanvas.getContext?.('2d');
      if (!ctx) return;
      // Offline fallback first; satellite tiles paint over it as they arrive (only the new ones after the first paint, TR-72).
      if (full || !coreDrawn) {
        coreDrawn = new WeakSet();
        paintCoreAirfieldVector(ctx, { width: coreCanvas.width, height: coreCanvas.height, bounds: AIRFIELD_CORE_BOUNDS_FT });
        full = true;
      }
      const rects = [];
      const pen = tilePen(ctx, coreDrawn, rects);
      if (coreImagery && anchor) {
        const ref = makeLocalRef(anchor.lat, anchor.lon);
        const B = AIRFIELD_CORE_BOUNDS_FT;
        const cw = coreCanvas.width;
        const ch = coreCanvas.height;
        // Same trim and offset as the 2D map, so the picture lines up with the routes and the runways.
        // Drawn in quarters: the whole box is more than the 64 tiles one draw allows.
        const halfW = B.width / 2;
        const halfH = B.height / 2;
        for (let i = 0; i < 2; i++) {
          for (let j = 0; j < 2; j++) {
            const q = { minX: B.minX + i * halfW, maxX: B.minX + (i + 1) * halfW, minY: B.minY + j * halfH, maxY: B.minY + (j + 1) * halfH };
            const fake = {
              view: { scale: cw / B.width },
              visibleBounds: () => q,
              worldToScreen: (wx, wy) => [((wx - B.minX) / B.width) * cw, ((B.maxY - wy) / B.height) * ch],
            };
            coreImagery.draw(pen, photoView(fake, ref, coreAlign));
          }
        }
      }
      if (full) {
        if (coreTexture) coreTexture.needsUpdate = true;
      } else {
        sendPatches(coreTexture, coreCanvas, rects);
      }
      requestDraw();
    }

    if (!coreImagery) {
      coreImagery = createTileLayer({
        source: { ...ESRI_IMAGERY, maxZoom: 16 },
        timers,
        onChange: () => {
          if (isDisposed() || !getGl()) return;
          coreDebounce?.();
          coreDebounce = timers.after(150, () => {
            coreDebounce = null;
            paintCorePhoto();
          });
        },
      });
      paintCorePhoto(true);
    } else if (alignChanged) {
      paintCorePhoto(true);
    }

    return coreTexture;
  }

  /** Lets the core picture go (High: the sharp square and the pattern squares already cover it), to free its memory. */
  function releaseCore() {
    coreDebounce?.();
    coreDebounce = null;
    coreImagery?.dispose();
    coreImagery = null;
    coreTexture?.dispose();
    coreTexture = null;
    coreCanvas = null;
    coreAlign = null;
    coreDrawn = null;
  }

  function dispose() {
    outerTier.dispose();
    farTier.dispose();
    midTier.dispose();
    patternMidTiers.forEach((t) => t.dispose());
    releaseGround();
    tightTier.dispose();
    releaseCore();
    patchTexture?.dispose();
    patchTexture = null;
    patchCanvas = null;
    patchCtx = null;
    patchPos = null;
  }

  return {
    sendPatches,
    ensurePhotoTexture,
    ensureOuterTexture,
    ensureMidTexture,
    ensureMiddle,
    ensureGround,
    releaseGround,
    ensureTightTexture,
    ensureCoreTexture,
    releaseCore,
    hasCoreCanvas: () => Boolean(coreCanvas),
    dispose,
  };
}
