// The runways' and taxiways' paint, drawn as flat shapes over the satellite photo so it stays sharp up close. 29L/11R first
// (the owner's ruling; TR-98); then 29R/11L, 03/21 and the taxiways the same way (the owner's ruling; TR-120).
//
// Every size and place is measured off Esri's true-scale photo (zoom 18, about 1.3 ft a pixel; 6 Oct), to about ±3 ft,
// along the runway from the threshold bar of each end. The photo's own paint shows the same layout at both ends.
// The shapes are plain quadrilaterals in map feet (x east, y north), so they have no pixels to blur.

import { THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_29R, DEPARTURE_END_29R, RUNWAY_03, RUNWAY_21 } from './airfield.js';
import { AIRFIELD_SURFACE, SURFACE_FRAMES } from './airfield-surface.js';
import { holdScreenWidth, trackScreen } from './min-width3d.js';

/** How far the painted centreline sits left of the drawn one (looking down 29L), ft: 3 at the 29L end, 0 at 11R (photo). */
const SHIFT_AT_29L_FT = 3;

/**
 * One end's paint, ft along its own landing direction from its threshold bar's middle, and across from the centreline
 * (left positive, looking down the runway). The same at both ends (photo).
 */
const END_PAINT = Object.freeze({
  bar: Object.freeze({ from: -3, to: 3, halfWidth: 75 }),
  /** 12 piano keys, 6 ft wide, 100 ft long, 6 a side of a centre gap. */
  keys: Object.freeze({ from: 16, to: 116, width: 6, innerCentre: 9.4, pitch: 12.4, perSide: 6 }),
  /** The runway letter, then the number, each 30 ft long, their characters 12 ft wide with a 5 ft space, 3 ft strokes. */
  letterFrom: 153,
  numberFrom: 203,
  glyph: Object.freeze({ long: 30, wide: 12, space: 5, stroke: 3 }),
  /** The aiming point: a 147 ft by 22 ft block each side. */
  aim: Object.freeze({ from: 976, to: 1123, inner: 36, outer: 58 }),
  /** Touchdown zone bars, 74 ft by 11 ft each side. */
  tdz: Object.freeze({ starts: Object.freeze([487, 1467, 1956, 2444]), long: 74, inner: 36, outer: 47 }),
  /** Yellow chevrons on the 206 ft pad before the bar, pointing at the runway: apexes, arm slope (ft across per ft along), 3 ft lines. */
  chevrons: Object.freeze({ apexes: Object.freeze([-182, -83, 15]), padFrom: -206, padTo: -6, slope: 1.25, maxAcross: 64, width: 3 }),
});

/** Each end's threshold bar middle, ft along 29L from its threshold point (photo): 29L 1 ft short of it, 11R 4 ft past its end. */
const BAR_29L_FT = -1;
const BAR_11R_PAST_END_FT = 4;

/** The centreline dashes, 98 ft long and 3 ft wide, by their starts in ft along 29L from its threshold point (photo). */
const CENTRELINE_DASH_FT = 98;
const CENTRELINE_WIDTH_FT = 3;
/**
 * The side stripes along both edges, threshold bar to threshold bar (the owner's ruling):
 * 3 ft wide (the usual edge stripe, standard practice; an estimate here), their middles 78 ft either side of the
 * centreline, just outside the piano keys and on the photo's pavement edge (about ±80 ft, photo).
 */
const EDGE_STRIPE = Object.freeze({ widthFt: 3, centreFt: 78 });
/**
 * The black outline round the piano keys, letters, numbers and centreline dashes, ft (the owner's ruling; 07:29Z: 1.5 ft "too thick"). 6 in, the black border real paint on light concrete gets (FAA AC 150/5340-1, standard
 * practice, not a Canadian source).
 */
const OUTLINE_FT = 0.5;
const CENTRELINE_STARTS_FT = Object.freeze([
  271, 467, 663, 859, 1055, 1251, 1449, 1645, 1840, 2037, 2232, 2429, 2626, 2823, 3019, 3216, 3413, 3609, 3802, 4000,
  4197, 4393, 4589, 4786, 4983, 5178, 5366, 5556, 5747, 5936, 6126, 6316, 6505, 6695, 6884,
]);

/** The characters' centre lines in a 12 ft wide by 30 ft long box (x to the pilot's right, y down the runway), as polylines. */
function glyphLines(ch) {
  const arc = (cx, cy, rx, ry, a0, a1, n = 8) => Array.from({ length: n + 1 }, (_, i) => {
    const a = (a0 + (a1 - a0) * i / n) * Math.PI / 180;
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
  });
  switch (ch) {
    case '1': return [[[6, 0], [6, 30]]];
    case 'L': return [[[1.5, 30], [1.5, 1.5], [12, 1.5]]];
    case 'R': return [[[1.5, 0], [1.5, 28.5], [6, 28.5], ...arc(6, 22.5, 4.5, 6, 90, -90).slice(1), [1.5, 16.5]], [[6, 16.5], [10.5, 0]]];
    case '2': return [[...arc(6, 22.5, 4.5, 6, 180, -30), [1.5, 1.5], [12, 1.5]]];
    case '9': return [arc(6, 21, 4.5, 7.5, 0, 360, 16), [[10.5, 21], [10.5, 7], ...arc(6, 7, 4.5, 5.5, 0, -150).slice(1)]];
    case '0': return [arc(6, 15, 4.5, 13.5, 0, 360, 24)];
    case '3': return [[...arc(6, 22.5, 4.5, 6, 150, -90), ...arc(6, 7.5, 4.5, 6, 90, -150).slice(1)]];
    default: return [];
  }
}

/** 29R's threshold bar 33 ft before its runway point, 11L's 5 ft past the other end (photo); the centreline dashes every 197.4 ft from 273 ft past each bar (photo). */
const BAR_29R_FT = -33;
const BAR_11L_PAST_END_FT = 5;
const DASH_PITCH_FT = 197.4;

/** Starts of evenly spaced centreline dashes from `first` until one would come within `lastGap` of `end`, ft along. */
function dashStarts(first, end, lastGap = 0, pitch = DASH_PITCH_FT, skip = () => false) {
  const out = [];
  for (let s0 = first; s0 + CENTRELINE_DASH_FT <= end - lastGap; s0 += pitch) if (!skip(s0)) out.push(s0);
  return out;
}

/** A frame along a line from a to b: place(s, n) is s ft along it and n ft left of it, shifted `shiftAtA` ft left at a, tapering to 0 at b. */
function frame(a, b, shiftAtA = 0) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
  const nx = -uy, ny = ux;
  const place = (s, n) => {
    const shift = shiftAtA * (1 - s / len);
    return { x: a.x + s * ux + (n + shift) * nx, y: a.y + s * uy + (n + shift) * ny };
  };
  return { len, ux, uy, nx, ny, place };
}

/** Drawing helpers that push onto `shapes`. */
function pens(shapes) {
  const quad = (color, place, s0, s1, n0, n1) => shapes.push({ color, w: Math.min(Math.abs(s1 - s0), Math.abs(n1 - n0)), pts: [place(s0, n0), place(s1, n0), place(s1, n1), place(s0, n1)] });
  /** A straight stroke of width w from (s0, n0) to (s1, n1), as a quadrilateral with square ends. */
  const stroke = (color, place, s0, n0, s1, n1, w) => {
    const l = Math.hypot(s1 - s0, n1 - n0) || 1;
    const ts = (s1 - s0) / l, tn = (n1 - n0) / l, h = w / 2;
    const ps = -tn * h, pn = ts * h; // side
    const es = ts * h, en = tn * h; // square end
    shapes.push({ color, w, pts: [place(s0 - es + ps, n0 - en + pn), place(s1 + es + ps, n1 + en + pn), place(s1 + es - ps, n1 + en - pn), place(s0 - es - ps, n0 - en - pn)] });
  };
  /** A white rectangle with a black outline OUTLINE_FT wide drawn under it. */
  const outlinedQuad = (place, s0, s1, n0, n1) => {
    quad('black', place, s0 - OUTLINE_FT, s1 + OUTLINE_FT, n0 - OUTLINE_FT, n1 + OUTLINE_FT);
    quad('white', place, s0, s1, n0, n1);
  };
  /** Characters centred on the line, bottoms toward s = from, each outlined in black. */
  const text = (place, str, from, G) => {
    const total = str.length * G.wide + (str.length - 1) * G.space;
    [...str].forEach((ch, i) => {
      const left = total / 2 - i * (G.wide + G.space); // n of the character's left edge (x = 0)
      for (const line of glyphLines(ch)) {
        for (let j = 1; j < line.length; j++) {
          const [x0, y0] = line[j - 1], [x1, y1] = line[j];
          stroke('black', place, from + y0, left - x0, from + y1, left - x1, G.stroke + 2 * OUTLINE_FT);
          stroke('white', place, from + y0, left - x0, from + y1, left - x1, G.stroke);
        }
      }
    });
  };
  return { quad, stroke, outlinedQuad, text };
}

/**
 * One full runway's paint (29L/11R's set, TR-98, TR-100, TR-111): the grey runway, both ends' bars, piano keys, letter and number,
 * aiming point, touchdown bars and pad chevrons, the edge stripes and the centreline. barA and barB are the threshold bars'
 * middles in ft along a to b; `ends` the two ends' { letter, number, layout } (A's first).
 */
function paintRunway(shapes, { a, b, shiftAtA = 0, barA, barB, ends, centreline }) {
  const { len, place: at } = frame(a, b, shiftAtA);
  const { quad, stroke, outlinedQuad, text } = pens(shapes);
  const bB = barB(len);
  // The runway surface itself is the textured pavement (airfield-surface.js, TR-136); this draws only its paint.
  const P0 = ends[0].layout;

  const places = [(s, n) => at(barA + s, n), (s, n) => at(bB - s, -n)];
  ends.forEach(({ letter, number, layout: P }, e) => {
    const place = places[e];
    quad('white', place, P.bar.from, P.bar.to, -P.bar.halfWidth, P.bar.halfWidth);
    for (let k = 0; k < P.keys.perSide; k++) {
      const c = P.keys.innerCentre + k * P.keys.pitch;
      for (const side of [-1, 1]) outlinedQuad(place, P.keys.from, P.keys.to, side * c - P.keys.width / 2, side * c + P.keys.width / 2);
    }
    for (const side of [-1, 1]) {
      quad('white', place, P.aim.from, P.aim.to, side * P.aim.inner, side * P.aim.outer);
      for (const s0 of P.tdz.starts) quad('white', place, s0, s0 + P.tdz.long, side * P.tdz.inner, side * P.tdz.outer);
    }
    // The letter, then the number, centred on the centreline, bottoms toward the threshold.
    text(place, letter, P.letterFrom, P.glyph);
    text(place, number, P.numberFrom, P.glyph);
    // Yellow chevrons on the pad before the bar: two arms from each apex, cut to the pad. The pad itself in the runway's grey
    // (TR-128; the owner's ruling).
    const C = P.chevrons;
    for (const apex of C.apexes) {
      const t0 = Math.max(0, apex - C.padTo), t1 = Math.min(apex - C.padFrom, C.maxAcross / C.slope);
      if (t1 <= t0) continue;
      for (const side of [-1, 1]) stroke('yellow', place, apex - t0, side * C.slope * t0, apex - t1, side * C.slope * t1, C.width);
    }
  });
  for (const side of [-1, 1]) {
    const c = side * EDGE_STRIPE.centreFt;
    outlinedQuad(at, barA - P0.bar.to, bB - P0.bar.from, c - EDGE_STRIPE.widthFt / 2, c + EDGE_STRIPE.widthFt / 2);
  }
  for (const s0 of centreline(len, bB)) outlinedQuad(at, s0, s0 + CENTRELINE_DASH_FT, -CENTRELINE_WIDTH_FT / 2, CENTRELINE_WIDTH_FT / 2);
}

/**
 * A runway-holding position (TR-120): four yellow lines across, each 0.5 ft wide with 0.5 ft between them, the two solid
 * ones on the holding side (away from the runway) and the two dashed (3 ft dashes, 3 ft gaps) toward it. The FAA's layout
 * (AC 150/5340-1, standard practice, not a Canadian source); the photo shows four-line yellow bars at these places.
 */
const HOLD = Object.freeze({ line: 0.5, gap: 0.5, dash: 3 });
function holdLine(shapes, place, s, halfWidth, away) {
  const { quad } = pens(shapes);
  for (let k = 0; k < 4; k++) {
    const s0 = s + away * k * (HOLD.line + HOLD.gap); // k 0, 1 dashed (runway side); 2, 3 solid
    const [lo, hi] = away > 0 ? [s0, s0 + HOLD.line] : [s0 - HOLD.line, s0];
    if (k >= 2) quad('yellow', place, lo, hi, -halfWidth, halfWidth);
    else for (let n = -halfWidth; n < halfWidth; n += 2 * HOLD.dash) quad('yellow', place, lo, hi, n, Math.min(halfWidth, n + HOLD.dash));
  }
}

/**
 * Runway 03/21 as the photo shows it (10 Oct): no piano keys or touchdown bars, only "03" and "21", the centreline dashes and
 * the yellow holding positions across it 250 ft from 29L's and 29R's centrelines. Places in ft along 03 to 21 (photo, ±3 ft).
 */
const PAINT_0321 = Object.freeze({
  numberFrom03: 278, // ft along from 03's runway point
  numberFrom21: 133, // ft back from 21's runway point
  holds: Object.freeze([{ s: 305, away: 1 }, { s: 1548, away: -1 }, { s: 2167, away: 1 }]),
  halfWidth: 50,
  dashesFrom: 330,
  dashesTo: 2850,
  crossing29R: 1800, // where 29R crosses (photo); no dashes within 120 ft of it
});

/**
 * The taxiways' centrelines, ft from the ARP, traced off Esri's photo (10 Oct, about ±10 ft), and their widths. The letters
 * are working labels except Echo (the owner's ruling). Echo is open again, narrower and repaved, 50 ft wide (the owner's ruling: card "About 50 ft");
 * like every taxiway it is drawn in the runways' grey (TR-128; it was fresh black, TR-120).
 */
export const TAXIWAYS = Object.freeze([
  // Each centreline fitted to its concrete on Esri's photo (TR-131): the pavement's middle found every 25 ft along it and a
  // straight line fitted per leg (several had been turned a few degrees, up to 50 ft off at one end). widthFt is the pavement's
  // measured width, for the holding positions. The grey is the built surface (airfield-surface.js, TR-130).
  { id: 'A', widthFt: 85, pts: [[-3507, 2882], [-3454, 3076], [-696, 1787]] },
  { id: 'B', widthFt: 88, pts: [[-2560, 2495], [-3523, 714]] },
  { id: 'C', widthFt: 74, pts: [[-696, 1787], [-750, 1725], [-953, 1426]] },
  { id: 'Echo', widthFt: 50, pts: [[-1221, 1450], [246, -1376]] }, // repaved, 50 ft, centred on its old concrete
  { id: 'D', widthFt: 87, pts: [[1592, 1617], [2335, 960]] },
  { id: 'F', widthFt: 90, pts: [[2327, 960], [3554, -144], [3636, -226], [3804, -808], [3575, -1161]] },
  { id: 'F2', widthFt: 86, pts: [[3618, -1187], [2775, -2747]] },
  { id: 'G', widthFt: 150, pts: [[1583, 1835], [1650, 1908], [2250, 2558]] },
]);

/**
 * The ramp's taxilines (TR-131; the owner's ruling, his red flow on an oblique photo: "make all the yellow lines join up"): two lanes
 * along the ramp, fed at the west end from A and C (one lane straight on, the other crossing over), and at the east end both
 * running into the curve from G down to D. Placed by pinning the owner's sketch to Hangars 1 to 4 (about ±20 ft; Esri's photo shows
 * no paint here), then smoothed. Feet from the ARP.
 */
export const RAMP_TAXILINES = Object.freeze([
  [[-696, 1787], [-581, 1803], [-496, 1790], [-327, 1778], [-259, 1810], [-146, 1885], [-67, 1960], [1, 1987], [125, 1982], [307, 1960], [650, 1925], [989, 1895], [1427, 1838], [1570, 1775]],
  [[-696, 1787], [-592, 1885], [-468, 1922], [-395, 1905], [-157, 1887], [23, 1865], [307, 1845], [596, 1825], [706, 1805], [989, 1780], [1228, 1750], [1450, 1728], [1585, 1712]],
  [[1583, 1835], [1570, 1775], [1585, 1712], [1592, 1617]],
]);

/** Corner-cutting smoothing (Chaikin), ends kept: `rounds` passes. */
function smooth(pts, rounds = 3) {
  let p = pts.map(([x, y]) => [x, y]);
  for (let r = 0; r < rounds; r++) {
    const q = [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const [ax, ay] = p[i], [bx, by] = p[i + 1];
      if (i > 0) q.push([0.75 * ax + 0.25 * bx, 0.75 * ay + 0.25 * by]);
      if (i < p.length - 2) q.push([0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by]);
    }
    q.push(p[p.length - 1]);
    p = q;
  }
  return p;
}
/** Taxiway centreline: yellow, 0.5 ft wide (6 in, standard practice; an estimate, as the photo is too faded to show it). */
const TAXI_LINE_FT = 0.5;
/** Holding positions stand 250 ft from the runway centreline (measured on taxiway B, photo). */
const HOLD_FROM_CENTRELINE_FT = 250;

/** The runways the taxiway paint stops at and holds short of: line, half width of pavement, and along-runway extent (bars plus pads). */
function runwayBoxes() {
  const box = (a, b, half, padFt) => {
    const f = frame(a, b);
    return { ...f, a, half, lo: -padFt, hi: f.len + padFt };
  };
  return {
    holdFor: [{ ...box(THRESHOLD_29L, DEPARTURE_END_29L, 80, 250), id: '29L' }, { ...box(THRESHOLD_29R, DEPARTURE_END_29R, 80, 250), id: '29R' }],
    clip: [box(THRESHOLD_29L, DEPARTURE_END_29L, 80, 10), box(THRESHOLD_29R, DEPARTURE_END_29R, 80, 40), box(RUNWAY_03, RUNWAY_21, 52, 0)],
  };
}
const local = (r, x, y) => {
  const dx = x - r.a.x, dy = y - r.a.y;
  return { s: dx * r.ux + dy * r.uy, n: dx * r.nx + dy * r.ny };
};
const onRunway = (boxes, x, y) => boxes.some((r) => {
  const { s, n } = local(r, x, y);
  return s >= r.lo && s <= r.hi && Math.abs(n) <= r.half;
});




/** Paints the taxiways onto `shapes`; each holding position is also pushed onto `holds` (see holdingPositions). */
function paintTaxiways(shapes, holds = []) {
  const { holdFor, clip } = runwayBoxes();
  for (const tw of TAXIWAYS) {
    for (let k = 1; k < tw.pts.length; k++) {
      const [ax, ay] = tw.pts[k - 1], [bx, by] = tw.pts[k];
      const f = frame({ x: ax, y: ay }, { x: bx, y: by });
      const { quad } = pens(shapes);
      // The centreline, left off where it runs on a runway.
      let from = null;
      const STEP = 2;
      for (let t = 0; t <= f.len + 1e-6; t += STEP) {
        const p = f.place(Math.min(t, f.len), 0);
        const off = onRunway(clip, p.x, p.y);
        if (!off && from === null) from = t;
        if ((off || t + STEP > f.len) && from !== null) {
          const to = off ? t - STEP : f.len;
          if (to > from) quad('yellow', f.place, from, to, -TAXI_LINE_FT / 2, TAXI_LINE_FT / 2);
          from = null;
        }
      }
      // Holding positions where the taxiway comes within HOLD_FROM_CENTRELINE_FT of 29L's or 29R's centreline.
      for (const r of holdFor) {
        let prev = null;
        for (let t = 0; t <= f.len; t += 1) {
          const p = f.place(t, 0);
          const { s, n } = local(r, p.x, p.y);
          const inside = s >= r.lo && s <= r.hi && Math.abs(n) < HOLD_FROM_CENTRELINE_FT;
          if (prev !== null && inside !== prev) {
            const at = inside ? t - 1 : t, away = inside ? -1 : 1;
            holdLine(shapes, f.place, at, tw.widthFt / 2, away);
            holds.push({ ...f.place(at, 0), ux: away * f.ux, uy: away * f.uy, halfWidth: tw.widthFt / 2, taxiway: tw.id, runway: r.id });
          }
          prev = inside;
        }
      }
    }
  }
}

/**
 * The paint as filled shapes: [{ color: 'black' | 'white' | 'yellow', pts: [{ x, y }, ...] }], each a convex quadrilateral in map ft.
 */
export function runwayMarkingPolygons() {
  const shapes = [];
  // 29L/11R (TR-98): its own measured centreline dashes.
  paintRunway(shapes, {
    a: THRESHOLD_29L, b: DEPARTURE_END_29L, shiftAtA: SHIFT_AT_29L_FT, barA: BAR_29L_FT, barB: (len) => len + BAR_11R_PAST_END_FT,
    ends: [{ letter: 'L', number: '29', layout: END_PAINT }, { letter: 'R', number: '11', layout: END_PAINT }],
    centreline: () => CENTRELINE_STARTS_FT,
  });
  // 29R/11L (TR-120): the same set as 29L, the aiming point at 1,000 ft (976 ft past the bar) like 29L's (the owner's ruling; TR-131; was 1,308 ft, misread off the photo), dashes evenly spaced from 273 ft past each bar.
  paintRunway(shapes, {
    a: THRESHOLD_29R, b: DEPARTURE_END_29R, barA: BAR_29R_FT, barB: (len) => len + BAR_11L_PAST_END_FT,
    ends: [{ letter: 'R', number: '29', layout: END_PAINT }, { letter: 'L', number: '11', layout: END_PAINT }],
    centreline: (len, barB) => dashStarts(BAR_29R_FT + 273, barB, 273),
  });
  // 03/21 (TR-120): numbers, centreline and holding positions. Its grey, with the ramp's and the taxiways', is the traced surface (TR-129).
  const r = frame(RUNWAY_03, RUNWAY_21);
  const { text, outlinedQuad } = pens(shapes);
  const Q = PAINT_0321;

  text(r.place, '03', Q.numberFrom03, END_PAINT.glyph);
  text((s, n) => r.place(r.len - s, -n), '21', Q.numberFrom21, END_PAINT.glyph);
  for (const s0 of dashStarts(Q.dashesFrom, Q.dashesTo, 0, DASH_PITCH_FT, (s0) => s0 + CENTRELINE_DASH_FT > Q.crossing29R - 120 && s0 < Q.crossing29R + 120)) {
    outlinedQuad(r.place, s0, s0 + CENTRELINE_DASH_FT, -CENTRELINE_WIDTH_FT / 2, CENTRELINE_WIDTH_FT / 2);
  }
  for (const { s, away } of Q.holds) holdLine(shapes, r.place, s, Q.halfWidth, away);
  paintTaxiways(shapes);
  // The ramp's taxilines (TR-131), smoothed, with a square at each joint so the bends have no gaps.
  const { quad: quadR } = pens(shapes);
  for (const line of RAMP_TAXILINES) {
    const pts = smooth(line);
    for (let k = 1; k < pts.length; k++) {
      const f = frame({ x: pts[k - 1][0], y: pts[k - 1][1] }, { x: pts[k][0], y: pts[k][1] });
      quadR('yellow', f.place, -TAXI_LINE_FT / 2, f.len + TAXI_LINE_FT / 2, -TAXI_LINE_FT / 2, TAXI_LINE_FT / 2);
    }
  }
  return shapes;
}

/**
 * Every runway-holding position (TR-141, for the signs): { x, y } on the taxiway's (or 03/21's) centreline, (ux, uy) the unit
 * direction to the holding side (away from the runway), halfWidth of the pavement, taxiway (its label, or '03-21') and runway
 * ('29L' or '29R', the one it holds short of).
 */
export function holdingPositions() {
  const holds = [];
  paintTaxiways([], holds);
  const r = frame(RUNWAY_03, RUNWAY_21);
  const lines = [{ id: '29L', a: THRESHOLD_29L, b: DEPARTURE_END_29L }, { id: '29R', a: THRESHOLD_29R, b: DEPARTURE_END_29R }];
  const offLine = (p, { a, b }) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y);
  for (const { s, away } of PAINT_0321.holds) {
    const p = r.place(s, 0);
    const runway = lines.reduce((best, l) => (offLine(p, l) < offLine(p, best) ? l : best)).id;
    holds.push({ ...p, ux: away * r.ux, uy: away * r.uy, halfWidth: PAINT_0321.halfWidth, taxiway: '03-21', runway });
  }
  return holds;
}

/**
 * Each paved runway's line, its ends' designators and its threshold bars, ft along it from `a` (for the lights, TR-141): barA
 * before or past `a`, barB past `b`. halfWidth is the paint's edge stripe, ft from the centreline.
 */
export const RUNWAY_ENDS = Object.freeze([
  Object.freeze({ ids: Object.freeze(['29L', '11R']), a: THRESHOLD_29L, b: DEPARTURE_END_29L, barA: BAR_29L_FT, barBPast: BAR_11R_PAST_END_FT, edgeFt: EDGE_STRIPE.centreFt }),
  Object.freeze({ ids: Object.freeze(['29R', '11L']), a: THRESHOLD_29R, b: DEPARTURE_END_29R, barA: BAR_29R_FT, barBPast: BAR_11L_PAST_END_FT, edgeFt: EDGE_STRIPE.centreFt }),
]);
/** The aiming point's start, ft past each threshold bar (END_PAINT; the owner's ruling). */
export const AIM_FROM_FT = END_PAINT.aim.from;

/** The paint's colours, bottom first: the outlines' black, white, and the pad chevrons' yellow (photo). */
const PAINT = Object.freeze({ black: '#141414', white: '#f2f2ee', yellow: '#ffd23a' }); // yellow brightened (the owner's ruling; TR-138)
/** Each layer's place in the drawing order: the pavement, the tyre rubber, then the outlines, then the paint. */
const ORDER = Object.freeze({ pavement: -0.62, rubber: -0.58, black: -0.55, white: -0.5, yellow: -0.5 });

/** The pavement textures (tools/airfield/make-textures.py, TR-136), each tiling over its frame's `tile` ft. */
const TEXTURES = Object.freeze({
  cracked: 'media/traffic-textures/cracked.jpg', // continuous concrete, cracked (TR-137)
  blocks: 'media/traffic-textures/blocks.jpg', // square slabs: the runways' threshold zones only
  asphalt: 'media/traffic-textures/asphalt.jpg',
});
/** Each texture's colour before it loads. */
const FLAT = Object.freeze({ cracked: '#c4bfb1', blocks: '#c4bfb1', asphalt: '#6e6e70' });
/** Tyre rubber down each runway's centreline from 300 to 3,000 ft past each threshold, 40 ft wide (estimates, from the photo of 29L). */
const RUBBER = Object.freeze({ from: 300, to: 3000, width: 40, tileAlong: 400, file: 'media/traffic-textures/rubber.png' });

const mediaBase = () => (typeof import.meta !== 'undefined' && /** @type {any} */ (import.meta).env?.BASE_URL) || '/';

/** Loads a texture onto a material when it comes (browser only), then shows it. */
function loadTexture(THREE, file, material, onLoad) {
  if (typeof globalThis.Image === 'undefined') return;
  new THREE.TextureLoader().load(`${mediaBase()}${file}`, (texture) => {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 16; // three.js holds it to what the graphics card does
    material.map = texture;
    onLoad?.(material);
    material.needsUpdate = true;
  });
}

/**
 * The paved surface (TR-136): each area triangulated and laid with its frame's texture, its slab joints running along the frame's
 * line, tinted by the frame; one mesh per material. Until a texture loads the area shows a flat colour close to it.
 */
function surfaceMeshes(THREE, detailUniform) {
  const byMat = Object.fromEntries(Object.keys(TEXTURES).map((k) => [k, { pos: [], uv: [], col: [] }]));
  for (const { f, outer, holes } of AIRFIELD_SURFACE) {
    const F = SURFACE_FRAMES[f];
    const out = byMat[F.mat];
    const c = Math.cos(F.ang), s = Math.sin(F.ang);
    const ring = outer.map(([x, y]) => new THREE.Vector2(x, y));
    const holeRings = holes.map((h) => h.map(([x, y]) => new THREE.Vector2(x, y)));
    const tris = THREE.ShapeUtils.triangulateShape(ring, holeRings); // turns the rings round in place: index them afterwards
    const all = [...ring, ...holeRings.flat()];
    for (const tri of tris) {
      for (const k of tri) {
        const { x, y } = all[k];
        const dx = x - F.ox, dy = y - F.oy;
        out.pos.push(x, y, 0);
        // Each area's pattern shifted along its joints by its own amount, so neighbouring areas don't line up (TR-138).
        out.uv.push((dx * c + dy * s) / F.tile + ((f * 0.618) % 1), (-dx * s + dy * c) / F.tile);
        out.col.push(F.tint, F.tint, F.tint);
      }
    }
  }
  const meshes = [];
  for (const [mat, { pos, uv, col }] of Object.entries(byMat)) {
    if (!pos.length) continue;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    // Marked see-through (fully opaque) so it sorts with the see-through photos and draws after them.
    const material = brighterFarOff(
      new THREE.MeshBasicMaterial({ color: FLAT[mat], vertexColors: true, transparent: true, side: THREE.FrontSide, depthWrite: false, fog: false }),
      mat,
      detailUniform,
    );
    loadTexture(THREE, TEXTURES[mat], material, (m) => m.color.set('#ffffff'));
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `airfield-${mat}`;
    mesh.renderOrder = ORDER.pavement;
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    meshes.push(mesh);
  }
  return meshes;
}

/** Tyre rubber on each runway: a strip from RUBBER.from to RUBBER.to past each threshold, its texture running along the runway. */
function rubberMesh(THREE) {
  const pos = [], uv = [];
  for (const [a, b] of [[THRESHOLD_29L, DEPARTURE_END_29L], [THRESHOLD_29R, DEPARTURE_END_29R]]) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len, nx = -uy, ny = ux;
    const h = RUBBER.width / 2;
    const P = (s, n) => [a.x + ux * s + nx * n, a.y + uy * s + ny * n, 0];
    for (const [s0, s1] of [[RUBBER.from, RUBBER.to], [len - RUBBER.to, len - RUBBER.from]]) {
      const corners = [P(s0, -h), P(s1, -h), P(s1, h), P(s0, h)];
      const cuv = [[s0 / RUBBER.tileAlong, 0], [s1 / RUBBER.tileAlong, 0], [s1 / RUBBER.tileAlong, 1], [s0 / RUBBER.tileAlong, 1]];
      for (const k of [0, 1, 2, 0, 2, 3]) {
        pos.push(...corners[k]);
        uv.push(...cuv[k]);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  const material = new THREE.MeshBasicMaterial({ color: '#1a1a1a', transparent: true, opacity: 0, depthWrite: false, fog: false, side: THREE.FrontSide });
  loadTexture(THREE, RUBBER.file, material, (m) => { m.opacity = 0.4; }); // the texture's alpha is the rubber
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'runway-rubber';
  mesh.renderOrder = ORDER.rubber;
  mesh.updateMatrix();
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/**
 * Seeing the runway at range (TR-146; 
 * the owner's ruling). A screen resolves about a third of what
 * the eye does, so far off a 3 ft stripe covers a fraction of a pixel. Each white and yellow stripe is pushed out across its narrow
 * side just enough to stay PAINT_MIN_PX wide on screen, up to PAINT_GROW_MAX times its real width; up close it is never touched.
 * Past that cap it fades as before (TR-137: 
 * the owner's ruling), so it still never flickers. Each stripe carries its narrow width (stripeW, ft) and, per corner, the way out across it
 * (growDir). PAINT_MIN_PX 0 gives the old look. Both numbers are estimates, set by eye. The shader is min-width3d.js's.
 */
const PAINT_MIN_PX = 1.5;
const PAINT_GROW_MAX = 6;

/**
 * The pavement a little brighter far off (TR-146): from PAVE_BRIGHT.fromFt it brightens to PAVE_BRIGHT.gain more by PAVE_BRIGHT.toFt
 * (about 2 NM), so the runways stand out from the grass at range the way sunlit concrete does. On Graphics: High (uDetailOn > 0.5,
 * TR-246 / TR-248), also adds prime-ratio macro break-up (~173 ft & ~311 ft, ±3.5% est.), overview-aware screen-space Nyquist-safe
 * dual-scale mineral grit + brushed concrete / asphalt pebble relief against the south-west sun (SUN_FROM: 225° az, 30° elev), and
 * grazing-angle Blinn-Phong specular glint boosted on dark tar-sealed cracks and asphalt. In Performance mode (uDetailOn == 0.0),
 * executes only the original far-range brightening.
 */
const PAVE_BRIGHT = Object.freeze({ fromFt: 3000, toFt: 12000, gain: 0.15 });
function brighterFarOff(material, matKind = 'cracked', detailUniform = null) {
  const isAsphalt = matKind === 'asphalt';
  // Runway 29L/29R concrete lane direction (298.6° true = 2.643 rad from east) for subtle brushed concrete anisotropy.
  const medSampleGlsl = isAsphalt
    ? `
      nMed = pvNoiseGrad(vWorldPos.xy * (1.0 / 0.85));
      gradMed = nMed.yz * (1.0 / 0.85);`
    : `
      vec2 laneU = vec2(-0.8784, 0.4779);
      vec2 laneN = vec2(-0.4779, -0.8784);
      vec2 pLane = vec2(dot(vWorldPos.xy, laneU) * (0.65 / 0.85), dot(vWorldPos.xy, laneN) * (1.35 / 0.85));
      nMed = pvNoiseGrad(pLane);
      gradMed = laneU * (nMed.y * (0.65 / 0.85)) + laneN * (nMed.z * (1.35 / 0.85));`;
  const gritAmp = isAsphalt ? '0.145' : '0.115';
  const bumpAmp = isAsphalt ? '0.180' : '0.150';
  const specWeightGlsl = isAsphalt
    ? `(0.060 + 0.090 * tarMask) * (0.55 + 0.45 * fresnel)`
    : `(0.015 + 0.140 * tarMask) * (0.50 + 0.50 * fresnel)`;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDetailOn = detailUniform ?? { value: 1.0 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
varying vec3 vWorldPos;
varying float vCamDist;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vec4 paveWp = modelMatrix * vec4(transformed, 1.0);
vWorldPos = paveWp.xyz;
vCamDist = distance(paveWp.xyz, cameraPosition);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uDetailOn;
varying vec3 vWorldPos;
varying float vCamDist;

float pvHash21(vec2 p) {
  p = mod(p, 4096.0);
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 pvNoiseGrad(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = pvHash21(i);
  float b = pvHash21(i + vec2(1.0, 0.0));
  float c = pvHash21(i + vec2(0.0, 1.0));
  float d = pvHash21(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;
  return vec3(
    a + k1 * u.x + k2 * u.y + k3 * u.x * u.y,
    du.x * (k1 + k3 * u.y),
    du.y * (k2 + k3 * u.x)
  );
}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
diffuseColor.rgb *= 1.0 + ${PAVE_BRIGHT.gain.toFixed(3)} * smoothstep(${PAVE_BRIGHT.fromFt.toFixed(1)}, ${PAVE_BRIGHT.toFt.toFixed(1)}, vCamDist);
if (uDetailOn > 0.5) {
  // Subtle non-repeating prime-ratio macro break-up (~173 ft & ~311 ft, ±3.5% est.) so concrete tiles never repeat from pattern height.
  float m1 = pvNoiseGrad(vWorldPos.xy * (1.0 / 173.0)).x;
  float m2 = pvNoiseGrad(vWorldPos.xy * (1.0 / 311.0) + vec2(19.7, 43.1)).x;
  float macroMod = ((m1 - 0.5) * 0.6 + (m2 - 0.5) * 0.4) * 0.07;
  diffuseColor.rgb *= (1.0 + macroMod);

  float ftPerPx = length(fwidth(vWorldPos.xy));
  float fMed  = 1.0 - smoothstep(0.25, 1.4, ftPerPx);
  float fFine = 1.0 - smoothstep(0.06, 0.28, ftPerPx);
  float nearFade = max(fMed, fFine);
  if (nearFade > 0.001) {
    vec3 baseDisp = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(1.0 / 2.2));
    float baseLuma = dot(baseDisp, vec3(0.299, 0.587, 0.114));

    vec3 nFine = vec3(0.5, 0.0, 0.0);
    vec2 gradFine = vec2(0.0);
    if (fFine > 0.001) {
      nFine = pvNoiseGrad(vWorldPos.xy * (1.0 / 0.18));
      gradFine = nFine.yz * (1.0 / 0.18);
    }
    vec3 nMed = vec3(0.5, 0.0, 0.0);
    vec2 gradMed = vec2(0.0);
    if (fMed > 0.001) {${medSampleGlsl}
    }

    vec2 grad = gradFine * (0.25 * fFine) + gradMed * (0.75 * fMed);
    vec3 N = normalize(vec3(-grad.x * ${bumpAmp}, -grad.y * ${bumpAmp}, 1.0));
    vec3 L = normalize(vec3(-0.6124, -0.6124, 0.5));
    float relief = clamp((dot(N, L) - L.z) * 0.50, -0.10, 0.10);
    float grit = ((nFine.x - 0.5) * (0.58 * fFine) + (nMed.x - 0.5) * (0.42 * fMed)) * ${gritAmp};
    diffuseColor.rgb *= 1.0 + clamp(grit + relief, -0.14, 0.14);

    vec3 V = normalize(cameraPosition - vWorldPos + vec3(0.0, 0.0, 1e-4));
    vec3 H = normalize(L + V + vec3(0.0, 0.0, 1e-5));
    float spec = pow(max(dot(N, H), 0.0), 28.0);
    float fresnel = pow(clamp(1.0 - V.z, 0.0, 1.0), 3.0);
    float tarMask = 1.0 - smoothstep(0.35, 0.55, baseLuma);
    float specWeight = ${specWeightGlsl};
    diffuseColor.rgb += vec3(1.0, 0.97, 0.90) * (spec * specWeight * nearFade);
  }
}`);
  };
  material.customProgramCacheKey = () => `pavement-detail-v2-${matKind}`;
  return material;
}

/**
 * The airfield as a three.js group at height 0 (the 3D view lifts it to just over the photo): the textured pavement, the tyre rubber,
 * and the paint (black outlines, white, yellow). It draws after the ground photos and before everything else.
 */
export function createRunwayMarkings(THREE) {
  const group = new THREE.Group();
  group.name = 'runway-markings';
  const detailUniform = { value: 1.0 };
  group.userData.setDetailEnabled = (on) => {
    detailUniform.value = on ? 1.0 : 0.0;
  };
  for (const m of surfaceMeshes(THREE, detailUniform)) group.add(m);
  group.add(rubberMesh(THREE));
  const shapes = runwayMarkingPolygons();
  for (const color of Object.keys(PAINT)) {
    const mine = shapes.filter((s) => s.color === color);
    const pos = new Float32Array(mine.length * 6 * 3);
    const widths = new Float32Array(mine.length * 6);
    const grow = new Float32Array(mine.length * 6 * 2);
    let i = 0, j = 0, g = 0;
    for (const { pts, w } of mine) {
      // Each corner's way out across the stripe's narrow side: away from the corner across from it.
      const len = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
      const pair = len(pts[1], pts[2]) <= len(pts[0], pts[1]) ? [3, 2, 1, 0] : [1, 0, 3, 2];
      const dir = pts.map((p, k) => {
        const q = pts[pair[k]];
        const l = len(q, p) || 1;
        return [(p.x - q.x) / l, (p.y - q.y) / l];
      });
      // Enforce CCW (+Z) winding so every paint quad is FrontSide when viewed from above (Z3).
      const cross = (pts[1].x - pts[0].x) * (pts[2].y - pts[0].y) - (pts[1].y - pts[0].y) * (pts[2].x - pts[0].x);
      const order = cross >= 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
      for (const k of order) {
        pos[i++] = pts[k].x;
        pos[i++] = pts[k].y;
        pos[i++] = 0;
        widths[j++] = w ?? 10;
        grow[g++] = dir[k][0];
        grow[g++] = dir[k][1];
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geometry.setAttribute('stripeW', new THREE.BufferAttribute(widths, 1));
    geometry.setAttribute('growDir', new THREE.BufferAttribute(grow, 2));
    // Marked see-through (fully opaque) so it sorts with the see-through photos and draws after them.
    const material = new THREE.MeshBasicMaterial({ color: PAINT[color], transparent: true, side: THREE.FrontSide, depthWrite: false, fog: false });
    // The yellow lines stay bright at range (the owner's ruling); white and yellow hold their width far off; the black
    // outlines don't (they would only smudge).
    holdScreenWidth(material, { floor: color === 'yellow' ? 0.8 : 0.15, minPx: color === 'black' ? 0 : PAINT_MIN_PX, maxGrow: PAINT_GROW_MAX });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.onBeforeRender = trackScreen(THREE);
    mesh.renderOrder = ORDER[color];
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
  }
  group.updateMatrix();
  group.matrixAutoUpdate = false;
  return group;
}

/** Frees the paint's geometry and materials. */
export function disposeRunwayMarkings(group) {
  if (!group) return;
  for (const mesh of group.children) {
    mesh.geometry?.dispose?.();
    mesh.material?.map?.dispose?.();
    mesh.material?.dispose?.();
  }
  group.removeFromParent?.();
}
