/**
 * Roadside details derived from the road network and building footprints:
 *  - guard rails along the median of dual carriageways,
 *  - garden plots of detached houses, whose borders become fences.
 *
 * Pure geometry on {x, z} points, so it runs the same in the tile worker and in Node tests.
 */

import { tunable } from "./tuning.js";

/** game.json "roadside": road classes whose one-way carriageways may form a dual carriageway (guard rails). */
const ROADSIDE = tunable("roadside", {
  dualCarriagewayTypes: new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]),
});
const MAJOR_TYPES = ROADSIDE.dualCarriagewayTypes;

function normalize(x, z) {
  const length = Math.hypot(x, z);
  return length > 1e-9 ? { x: x / length, z: z / length } : { x: 0, z: 0 };
}

const isMultiLane = (way) => (way.lanes ?? 1) >= 2 || (way.width ?? 0) >= 6.5;

/** A carriageway that is one half of a dual carriageway road. */
export function isDualCarriagewayCandidate(way) {
  return Boolean(way?.oneway) && MAJOR_TYPES.has(way.type) && !way.tunnel;
}

/**
 * Guard-rail lines along the medians of dual carriageways. For every carriageway sample
 * (every `spacing` m along the way) the median is found by marching through the road field
 * to the left (towards oncoming traffic): out of this carriageway, across the median and into
 * the opposite one. The rail runs along the median centre where the median is at least
 * `minMedian` wide; it stops where the median ends (junctions, U-turn gaps).
 *
 * @param network road network (distance, sample, inJunction)
 * @param ways    full ways with local points: [{ way, points: [{x, z}] }]
 * @param directionOf (way, x, z) → unit direction of `way` near (x, z), or null
 * @returns runs: [{ points: [{x, z}], lengths: [...] }] (each made by one carriageway only)
 */
export function findMedianRails(network, ways, directionOf, { spacing = 2, minMedian = 1.2, maxMedian = 20 } = {}) {
  const runs = [];
  for (const { way, points } of ways) {
    if (!isDualCarriagewayCandidate(way)) continue;
    let run = null;
    const flush = () => {
      if (run && run.points.length >= 3) runs.push(run);
      run = null;
    };
    let carried = 0;
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      if (length < 1e-3) continue;
      const dir = { x: (b.x - a.x) / length, z: (b.z - a.z) / length };
      // Oncoming traffic (right-hand traffic) is on the left; z points south, so left is (dz, -dx).
      const left = { x: dir.z, z: -dir.x };
      for (let along = carried; along < length; along += spacing) {
        const p = { x: a.x + dir.x * along, z: a.z + dir.z * along };
        const rail = medianAt(network, way, p, left, dir, directionOf, minMedian, maxMedian);
        if (!rail) {
          flush();
          continue;
        }
        if (run && Math.hypot(rail.x - run.points.at(-1).x, rail.z - run.points.at(-1).z) > spacing * 2.5) flush();
        run ??= { points: [] };
        run.points.push(rail);
      }
      carried = ((carried - length) % spacing + spacing) % spacing;
    }
    flush();
  }
  for (const run of runs) {
    run.lengths = [0];
    for (let index = 1; index < run.points.length; index++) {
      const a = run.points[index - 1];
      const b = run.points[index];
      run.lengths.push(run.lengths[index - 1] + Math.hypot(b.x - a.x, b.z - a.z));
    }
  }
  return runs;
}

function medianAt(network, way, p, left, dir, directionOf, minMedian, maxMedian) {
  if (network.inJunction(p.x, p.z, way)) return null;
  // Out of this carriageway (sphere tracing: the field is a true distance near the edge).
  let s = 0;
  let d = network.distance(p.x, p.z);
  if (d >= 0) return null;
  while (d < 0) {
    s += Math.max(-d, 0.03);
    if (s > 15) return null;
    d = network.distance(p.x + left.x * s, p.z + left.z * s);
  }
  const exit = s;
  while (d >= 0) {
    s += Math.max(d, 0.03);
    if (s - exit > maxMedian) return null;
    d = network.distance(p.x + left.x * s, p.z + left.z * s);
  }
  const width = s - exit;
  if (width < minMedian) return null;
  const probe = { x: p.x + left.x * (s + 0.3), z: p.z + left.z * (s + 0.3) };
  const other = network.sample(probe.x, probe.z).way;
  if (!other || other === way || (other.id ?? other) === (way.id ?? way) || !isDualCarriagewayCandidate(other)) return null;
  const otherDir = directionOf(other, probe.x, probe.z);
  if (!otherDir || otherDir.x * dir.x + otherDir.z * dir.z > -0.7) return null;
  // A dual carriageway with (at least on one side) two lanes per direction.
  if (!isMultiLane(way) && !isMultiLane(other)) return null;
  // Each median is built by one of its two carriageways only.
  if ((other.id ?? 0) < (way.id ?? 0)) return null;
  const middle = exit + width / 2;
  return { x: p.x + left.x * middle, z: p.z + left.z * middle, width };
}

// ---------------------------------------------------------------------------------------------
// Garden plots

export function polygonArea(points) {
  let sum = 0;
  for (let index = 0; index < points.length; index++) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    sum += a.x * b.z - b.x * a.z;
  }
  return sum / 2;
}

function pointInPolygon(x, z, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

function closestOnSegment(p, a, b) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lengthSquared = dx * dx + dz * dz;
  let t = lengthSquared > 0 ? ((p.x - a.x) * dx + (p.z - a.z) * dz) / lengthSquared : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return { x: a.x + dx * t, z: a.z + dz * t, t };
}

/** Closest pair of points between two polygons: { a (on first), b (on second), distance }. */
export function closestPoints(first, second) {
  let best = null;
  const test = (polygon, points, swap) => {
    for (const p of points) {
      for (let index = 0; index < polygon.length; index++) {
        const q = closestOnSegment(p, polygon[index], polygon[(index + 1) % polygon.length]);
        const distance = Math.hypot(p.x - q.x, p.z - q.z);
        if (!best || distance < best.distance) {
          best = swap ? { a: q, b: p, distance } : { a: p, b: q, distance };
        }
      }
    }
  };
  test(second, first, false);
  test(first, second, true);
  return best;
}

/** Oriented frame of a footprint along its longest edge. */
function footprintFrame(points) {
  let axis = null;
  let longest = 0;
  for (let index = 0; index < points.length; index++) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length > longest) {
      longest = length;
      axis = { x: (b.x - a.x) / length, z: (b.z - a.z) / length };
    }
  }
  const across = { x: -axis.z, z: axis.x };
  const us = points.map((point) => point.x * axis.x + point.z * axis.z);
  const vs = points.map((point) => point.x * across.x + point.z * across.z);
  return { axis, across, minU: Math.min(...us), maxU: Math.max(...us), minV: Math.min(...vs), maxV: Math.max(...vs) };
}

/** Keeps the part of a convex polygon where dot(p, n) ≥ c; new edges get `tag`. */
function clipHalfPlane(polygon, n, c, tag) {
  const out = [];
  for (let index = 0; index < polygon.length; index++) {
    const current = polygon[index];
    const next = polygon[(index + 1) % polygon.length];
    const fc = current.x * n.x + current.z * n.z - c;
    const fn = next.x * n.x + next.z * n.z - c;
    if (fc >= 0) out.push(current);
    if ((fc >= 0) !== (fn >= 0)) {
      const t = fc / (fc - fn);
      out.push({
        x: current.x + (next.x - current.x) * t,
        z: current.z + (next.z - current.z) * t,
        tag: fc >= 0 ? tag : current.tag,
      });
    }
  }
  return out;
}

/** Which of two houses draws the fence they share (stable in every tile). */
const drawsFirst = (a, b) => (a.cx !== b.cx ? a.cx < b.cx : a.cz < b.cz);

/**
 * Garden plots of detached houses and the fences around them.
 *
 * A plot starts as the house's oriented bounding box grown by `margin`; it is cut by the
 * perpendicular bisector towards every neighbouring house (closest points of the footprints)
 * and by a line `setback` m behind the kerb of every road in front of it (never through the
 * house: a house standing at the street gets its front fence in line with the façade).
 *
 * @param footprints [{ points: [{x, z}] }] all buildings around (local, any order)
 * @param options.isPlotArea (x, z) → whether gardens with fences belong there (land use)
 * @param options.roadsNear (x, z, radius) → road segments [{ a, b, width }] the plot faces
 * @returns { houses, fences: [{ a, b, front, house }] } (shared borders listed once)
 */
export function buildPlots(footprints, {
  isPlotArea = () => true,
  roadsNear = () => [],
  margin = 16,
  setback = 2,
  minArea = 35,
  maxArea = 400,
} = {}) {
  const items = footprints.map((footprint) => {
    let points = footprint.points;
    if (points.length > 3 && points[0].x === points.at(-1).x && points[0].z === points.at(-1).z) points = points.slice(0, -1);
    const area = Math.abs(polygonArea(points));
    let cx = 0;
    let cz = 0;
    for (const point of points) {
      cx += point.x;
      cz += point.z;
    }
    return { points, area, cx: cx / points.length, cz: cz / points.length, source: footprint };
  }).filter((item) => item.points.length >= 3);

  // Neighbour lookup.
  const cell = 32;
  const grid = new Map();
  for (const item of items) {
    const key = `${Math.floor(item.cx / cell)}:${Math.floor(item.cz / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(item);
  }
  const near = (item, radius) => {
    const found = [];
    const span = Math.ceil(radius / cell);
    const gx = Math.floor(item.cx / cell);
    const gz = Math.floor(item.cz / cell);
    for (let x = gx - span; x <= gx + span; x++) {
      for (let z = gz - span; z <= gz + span; z++) {
        for (const other of grid.get(`${x}:${z}`) ?? []) {
          if (other !== item && Math.hypot(other.cx - item.cx, other.cz - item.cz) < radius) found.push(other);
        }
      }
    }
    return found;
  };

  // Houses: detached residential-sized buildings where gardens belong.
  const houses = items.filter((item) => item.area >= minArea && item.area <= maxArea && isPlotArea(item.cx, item.cz));
  const houseSet = new Set(houses);
  for (const house of houses) {
    house.neighbours = [];
    for (const other of near(house, 60)) {
      if (other.area < minArea) continue;
      const pair = closestPoints(house.points, other.points);
      if (pair.distance < 1) house.attached = true;
      if (pair.distance < margin * 2 + 2) house.neighbours.push({ other, pair });
    }
  }
  const plotted = houses.filter((house) => !house.attached);

  for (const house of plotted) {
    const frame = footprintFrame(house.points);
    const corner = (u, v) => ({
      x: frame.axis.x * u + frame.across.x * v,
      z: frame.axis.z * u + frame.across.z * v,
      tag: "extent",
    });
    let polygon = [
      corner(frame.minU - margin, frame.minV - margin),
      corner(frame.maxU + margin, frame.minV - margin),
      corner(frame.maxU + margin, frame.maxV + margin),
      corner(frame.minU - margin, frame.maxV + margin),
    ];
    if (polygonArea(polygon) < 0) polygon.reverse();
    // Roads in front: keep the side of the house, `setback` behind the kerb.
    for (const road of roadsNear(house.cx, house.cz, 30)) {
      const centre = { x: house.cx, z: house.cz };
      const foot = closestOnSegment(centre, road.a, road.b);
      if (foot.t <= 0.001 || foot.t >= 0.999) continue;
      const n = normalize(centre.x - foot.x, centre.z - foot.z);
      if (n.x === 0 && n.z === 0) continue;
      const base = road.a.x * n.x + road.a.z * n.z;
      const houseNear = Math.min(...house.points.map((point) => point.x * n.x + point.z * n.z)) - base;
      const halfWidth = road.width / 2;
      if (houseNear < halfWidth + 0.8) continue;
      const offset = Math.max(halfWidth + 0.6, Math.min(halfWidth + setback, houseNear - 0.3));
      polygon = clipHalfPlane(polygon, n, base + offset, "road");
      if (polygon.length < 3) break;
    }
    // Neighbours: the perpendicular bisector of the gap between the two footprints.
    for (const { other, pair } of house.neighbours) {
      if (polygon.length < 3) break;
      const u = normalize(pair.b.x - pair.a.x, pair.b.z - pair.a.z);
      const mid = { x: (pair.a.x + pair.b.x) / 2, z: (pair.a.z + pair.b.z) / 2 };
      polygon = clipHalfPlane(polygon, { x: -u.x, z: -u.z }, -(mid.x * u.x + mid.z * u.z), houseSet.has(other) && !other.attached ? other : "extent");
    }
    house.plot = polygon.length >= 3 &&
      house.points.every((point) => pointInPolygon(point.x, point.z, polygon) || polygon.length < 3) &&
      Math.abs(polygonArea(polygon)) > house.area * 1.3
      ? polygon
      : null;
  }

  const fences = [];
  const edgesOf = (house) => (house.plot ?? []).map((point, index, plot) => ({ a: point, b: plot[(index + 1) % plot.length], tag: point.tag }));
  for (const house of plotted) {
    if (!house.plot) continue;
    for (const edge of edgesOf(house)) {
      const length = Math.hypot(edge.b.x - edge.a.x, edge.b.z - edge.a.z);
      if (length < 0.3) continue;
      const tag = edge.tag;
      if (tag && typeof tag === "object" && tag.plot) {
        if (drawsFirst(house, tag)) {
          fences.push({ a: edge.a, b: edge.b, front: false, house: house.source });
          continue;
        }
        // The neighbour draws the shared border; only what its border does not cover is left.
        const dir = { x: (edge.b.x - edge.a.x) / length, z: (edge.b.z - edge.a.z) / length };
        const covered = edgesOf(tag)
          .filter((other) => other.tag === house)
          .map((other) => [other.a, other.b].map((p) => (p.x - edge.a.x) * dir.x + (p.z - edge.a.z) * dir.z).sort((p, q) => p - q));
        let pieces = [[0, length]];
        for (const [from, to] of covered) {
          pieces = pieces.flatMap(([start, end]) => [[start, Math.min(end, from)], [Math.max(start, to), end]])
            .filter(([start, end]) => end - start > 0.3);
        }
        for (const [start, end] of pieces) {
          fences.push({
            a: { x: edge.a.x + dir.x * start, z: edge.a.z + dir.z * start },
            b: { x: edge.a.x + dir.x * end, z: edge.a.z + dir.z * end },
            front: false,
            house: house.source,
          });
        }
        continue;
      }
      fences.push({ a: edge.a, b: edge.b, front: tag === "road", house: house.source });
    }
  }
  return { houses: plotted, fences };
}

/**
 * Where the driveway gate goes on a front fence: beside the house (towards the longer free
 * end), or in the middle when the fence is short. Returns the gate interval along a → b.
 */
export function gateInterval(fence, housePoints, width = 3.2) {
  const length = Math.hypot(fence.b.x - fence.a.x, fence.b.z - fence.a.z);
  if (length < width + 2) return null;
  const dir = { x: (fence.b.x - fence.a.x) / length, z: (fence.b.z - fence.a.z) / length };
  const along = housePoints.map((point) => (point.x - fence.a.x) * dir.x + (point.z - fence.a.z) * dir.z);
  const from = Math.min(...along);
  const to = Math.max(...along);
  const after = to + 1 + width / 2;
  const before = from - 1 - width / 2;
  let centre = length / 2;
  if (length - to >= from && after + width / 2 + 0.8 <= length) centre = after;
  else if (before - width / 2 - 0.8 >= 0) centre = before;
  else if (after + width / 2 + 0.8 <= length) centre = after;
  return [centre - width / 2, centre + width / 2];
}

// ---------------------------------------------------------------------------------------------
// Plot layout: front door, garden path and the zones that decide where grass grows

function distanceToRing(x, z, points) {
  let best = Infinity;
  for (let index = 0; index < points.length; index++) {
    const point = closestOnSegment({ x, z }, points[index], points[(index + 1) % points.length]);
    best = Math.min(best, Math.hypot(point.x - x, point.z - z));
  }
  return best;
}

/**
 * Front door of a house as the building code places it: in the middle of the longest wall.
 * Returns { x, z, out: outward unit normal, along: unit wall direction, length } or null.
 */
export function houseDoor(points) {
  let best = null;
  for (let index = 0; index < points.length; index++) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (!best || length > best.length) best = { a, b, length };
  }
  if (!best || best.length < 1e-6) return null;
  const winding = Math.sign(polygonArea(points)) || 1;
  const along = { x: (best.b.x - best.a.x) / best.length, z: (best.b.z - best.a.z) / best.length };
  return {
    x: (best.a.x + best.b.x) / 2,
    z: (best.a.z + best.b.z) / 2,
    out: { x: winding * along.z, z: winding * -along.x },
    along,
    length: best.length,
  };
}

/**
 * Garden path from the front door to the driveway: a polyline of one or two legs, kept clear
 * of the house, or null when the door opens straight onto the driveway or faces away from it.
 *
 * @param door houseDoor(…) result
 * @param driveway { start, end } centreline of the driveway (gate → beside the house), halfWidth
 * @param housePoints footprint of the house
 * @param landing how far in front of the door the path starts (the landing covers the rest)
 */
export function gardenPath(door, driveway, housePoints, { landing = 1.2, clearance = 0.45 } = {}) {
  const start = { x: door.x + door.out.x * landing, z: door.z + door.out.z * landing };
  const foot = closestOnSegment(start, driveway.start, driveway.end);
  const toFoot = { x: foot.x - start.x, z: foot.z - start.z };
  const gap = Math.hypot(toFoot.x, toFoot.z);
  if (gap < driveway.halfWidth + 0.4) return null;
  // The driveway lies behind the door's wall: no path round the house.
  if (toFoot.x * door.out.x + toFoot.z * door.out.z < -1) return null;
  // Ends on the driveway's edge (it is drawn over the path's end).
  const endAt = (from) => {
    const dx = foot.x - from.x;
    const dz = foot.z - from.z;
    const length = Math.hypot(dx, dz);
    const keep = Math.max(0, length - driveway.halfWidth + 0.3) / length;
    return { x: from.x + dx * keep, z: from.z + dz * keep };
  };
  const clear = (polyline) => {
    for (let index = 1; index < polyline.length; index++) {
      const a = polyline[index - 1];
      const b = polyline[index];
      const steps = Math.max(2, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.5));
      for (let step = 0; step <= steps; step++) {
        const x = a.x + ((b.x - a.x) * step) / steps;
        const z = a.z + ((b.z - a.z) * step) / steps;
        if (pointInPolygon(x, z, housePoints) || distanceToRing(x, z, housePoints) < clearance) return false;
      }
    }
    return true;
  };
  const straight = [start, endAt(start)];
  if (clear(straight)) return straight;
  // Two legs: out from the door until level with the driveway's foot, then across to it.
  const out = Math.max(0.5, toFoot.x * door.out.x + toFoot.z * door.out.z);
  const corner = { x: start.x + door.out.x * out, z: start.z + door.out.z * out };
  const bent = [start, corner, endAt(corner)];
  return clear(bent) ? bent : null;
}

/**
 * Lookup of garden plots for grass growth (main thread). Each zone:
 * { plot: [{x, z}], house: [{x, z}], apron: m of bare strip round the house, bare: [[{x, z}…]] }
 * where `bare` are paved or planted polygons (driveway, path, landing, beds).
 */
export function createPlotZoneIndex(cellSize = 32) {
  const byKey = new Map();
  const grid = new Map();
  const cellsOf = (box) => {
    const keys = [];
    for (let x = Math.floor(box.minX / cellSize); x <= Math.floor(box.maxX / cellSize); x++) {
      for (let z = Math.floor(box.minZ / cellSize); z <= Math.floor(box.maxZ / cellSize); z++) keys.push(`${x}:${z}`);
    }
    return keys;
  };
  const boxOf = (points) => {
    const box = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const p of points) {
      box.minX = Math.min(box.minX, p.x);
      box.maxX = Math.max(box.maxX, p.x);
      box.minZ = Math.min(box.minZ, p.z);
      box.maxZ = Math.max(box.maxZ, p.z);
    }
    return box;
  };
  return {
    /** Replaces the zones registered under `key` (null removes them). Returns the changed box. */
    set(key, zones) {
      let changed = null;
      const grow = (box) => {
        changed = changed
          ? { minX: Math.min(changed.minX, box.minX), maxX: Math.max(changed.maxX, box.maxX), minZ: Math.min(changed.minZ, box.minZ), maxZ: Math.max(changed.maxZ, box.maxZ) }
          : { ...box };
      };
      for (const entry of byKey.get(key) ?? []) {
        grow(entry.box);
        for (const cell of entry.cells) {
          const list = grid.get(cell);
          const at = list?.indexOf(entry) ?? -1;
          if (at >= 0) list.splice(at, 1);
          if (list && !list.length) grid.delete(cell);
        }
      }
      byKey.delete(key);
      if (zones?.length) {
        const entries = zones.map((zone) => {
          const entry = { ...zone, box: boxOf(zone.plot), bareBoxes: (zone.bare ?? []).map(boxOf) };
          entry.cells = cellsOf(entry.box);
          for (const cell of entry.cells) {
            if (!grid.has(cell)) grid.set(cell, []);
            grid.get(cell).push(entry);
          }
          grow(entry.box);
          return entry;
        });
        byKey.set(key, entries);
      }
      return changed;
    },
    /**
     * What grows at (x, z) in a garden: null outside every plot, "bare" (house, apron round
     * it, paving, beds), "edge" (an unmown strip along the plot border) or "lawn" (mown).
     */
    at(x, z, edgeWidth = 0.7) {
      for (const entry of grid.get(`${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`) ?? []) {
        const { box } = entry;
        if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) continue;
        if (!pointInPolygon(x, z, entry.plot)) continue;
        if (pointInPolygon(x, z, entry.house) || distanceToRing(x, z, entry.house) < entry.apron + 0.1) return "bare";
        for (let index = 0; index < entry.bare.length; index++) {
          const b = entry.bareBoxes[index];
          if (x < b.minX - 0.2 || x > b.maxX + 0.2 || z < b.minZ - 0.2 || z > b.maxZ + 0.2) continue;
          if (pointInPolygon(x, z, entry.bare[index]) || distanceToRing(x, z, entry.bare[index]) < 0.15) return "bare";
        }
        return distanceToRing(x, z, entry.plot) < edgeWidth ? "edge" : "lawn";
      }
      return null;
    },
  };
}
