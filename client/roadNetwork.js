/**
 * Road network and carriageway surface.
 *
 * Every driveable way becomes a chain of tapered capsules (centre line ± half width, the width
 * eased towards the road it continues into). Wherever two road edges meet at a node — junction
 * arms, a way joining another at an angle, a sharp bend — a circular kerb return (fillet) of the
 * radius typical for the road classes is added between the two edges. The carriageway is the
 * union of all these shapes, described by one signed distance field:
 *
 *   distance(x, z) < 0  inside the carriageway, 0 on the kerb line, > 0 outside.
 *
 * The road surface mesh and the kerbs are both extracted from this one field (marching squares
 * on a global grid), so they always match: junctions of any shape, clusters of junctions
 * (dual carriageways), width changes and tile borders need no special cases.
 *
 * Pure geometry on {x, z} points, so it runs the same in the tile worker and in Node tests.
 */

import { tunable } from "./tuning.js";

const TAU = Math.PI * 2;
/** Distances further than this from the carriageway are only reported as this value. */
export const FIELD_MARGIN = 3;
const INDEX_CELL = 16;
const ARM_SCAN = 45;

/** game.json "roadNetwork": kerb return radii (m) at junctions by road class. */
const ROAD_NETWORK = tunable("roadNetwork", {
  cornerRadius: {
    motorway: 9, trunk: 9, primary: 9, secondary: 9, tertiary: 7,
    residential: 5, unclassified: 5, road: 5, living_street: 5, construction: 5, service: 3,
    other: 2,
  },
});

/** Kerb return radius (m) by road class; a corner takes the smaller radius of its two roads. */
export function cornerRadius(type) {
  const radii = ROAD_NETWORK.cornerRadius;
  // Links (primary_link …) take the radius of their road.
  return radii[type] ?? radii[String(type).replace(/_link$/, "")] ?? radii.other;
}

const nodeKey = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
const smoothstep = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const wayKey = (way) => way.id ?? way;

export function polygonArea(points) {
  let sum = 0;
  for (let index = 0; index < points.length; index++) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    sum += a.x * b.z - b.x * a.z;
  }
  return sum / 2;
}

/** Signed distance to a simple polygon (negative inside). */
function polygonDistance(x, z, points) {
  const first = points[0];
  let best = (x - first.x) ** 2 + (z - first.z) ** 2;
  let sign = 1;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const wx = x - a.x;
    const wz = z - a.z;
    const lengthSquared = ex * ex + ez * ez;
    let t = lengthSquared > 0 ? (wx * ex + wz * ez) / lengthSquared : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const bx = wx - ex * t;
    const bz = wz - ez * t;
    const distance = bx * bx + bz * bz;
    if (distance < best) best = distance;
    const c1 = z >= a.z;
    const c2 = z < b.z;
    const c3 = ex * wz > ez * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign;
  }
  return sign * Math.sqrt(best);
}

/** Distance from (x, z) to a tapered capsule, negative inside. */
function capsuleDistance(x, z, segment) {
  const dx = segment.bx - segment.ax;
  const dz = segment.bz - segment.az;
  const lengthSquared = dx * dx + dz * dz;
  let t = lengthSquared > 0 ? ((x - segment.ax) * dx + (z - segment.az) * dz) / lengthSquared : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(x - segment.ax - dx * t, z - segment.az - dz * t) - (segment.r0 + (segment.r1 - segment.r0) * t);
}

function primitiveDistance(x, z, primitive) {
  if (primitive.kind === 0) return capsuleDistance(x, z, primitive);
  // Kerb return: the corner wedge between the two centre lines, minus the fillet disc.
  return Math.max(polygonDistance(x, z, primitive.polygon), primitive.r - Math.hypot(x - primitive.cx, z - primitive.cz));
}

/** Points of a polyline offset sideways (mitred), `offsets` per point. */
function offsetPath(points, offsets) {
  return points.map((point, index) => {
    const previous = points[Math.max(0, index - 1)];
    const next = points[Math.min(points.length - 1, index + 1)];
    const a = index > 0 ? normalize(point.x - previous.x, point.z - previous.z) : null;
    const b = index < points.length - 1 ? normalize(next.x - point.x, next.z - point.z) : null;
    const d1 = a ?? b;
    const d2 = b ?? a;
    let nx = -d1.z - d2.z;
    let nz = d1.x + d2.x;
    const length = Math.hypot(nx, nz);
    if (length < 1e-6) {
      nx = -d2.z;
      nz = d2.x;
    } else {
      nx /= length;
      nz /= length;
    }
    const scale = Math.min(1 / Math.max(nx * -d2.z + nz * d2.x, 0.4), 2.5);
    return { x: point.x + nx * offsets[index] * scale, z: point.z + nz * offsets[index] * scale };
  });
}

function normalize(x, z) {
  const length = Math.hypot(x, z);
  return length > 1e-9 ? { x: x / length, z: z / length } : { x: 1, z: 0 };
}

/** Closest point of a polyline (with cumulative lengths) to p: { x, z, s }. */
function projectOnPath(path, p) {
  let best = null;
  for (let index = 1; index < path.points.length; index++) {
    const a = path.points[index - 1];
    const b = path.points[index];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lengthSquared = dx * dx + dz * dz;
    let t = lengthSquared > 0 ? ((p.x - a.x) * dx + (p.z - a.z) * dz) / lengthSquared : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const x = a.x + dx * t;
    const z = a.z + dz * t;
    const distance = Math.hypot(p.x - x, p.z - z);
    if (!best || distance < best.distance) {
      best = { x, z, s: path.lengths[index - 1] + Math.sqrt(lengthSquared) * t, distance };
    }
  }
  return best;
}

function intersectSegments(a, b, c, d) {
  const rx = b.x - a.x;
  const rz = b.z - a.z;
  const sx = d.x - c.x;
  const sz = d.z - c.z;
  const det = rx * sz - rz * sx;
  if (Math.abs(det) < 1e-9) return null;
  const qx = c.x - a.x;
  const qz = c.z - a.z;
  const t = (qx * sz - qz * sx) / det;
  const u = (qx * rz - qz * rx) / det;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u, x: a.x + rx * t, z: a.z + rz * t };
}

/**
 * Circular kerb return between arm `a` and the next arm `b` counter-clockwise: a circle of
 * radius r touching a's left edge and b's right edge. Arms carry their centre-line path from
 * the node outwards ({ points, lengths, halfWidths, reach }).
 */
export function solveFillet(center, a, b, radius) {
  for (let r = radius; r >= 0.75; r /= 2) {
    const leftA = offsetPath(a.path.points, a.path.halfWidths.map((hw) => hw + r));
    const rightB = offsetPath(b.path.points, b.path.halfWidths.map((hw) => -(hw + r)));
    let hit = null;
    for (let i = 1; i < leftA.length; i++) {
      for (let j = 1; j < rightB.length; j++) {
        const cross = intersectSegments(leftA[i - 1], leftA[i], rightB[j - 1], rightB[j]);
        if (!cross) continue;
        const sA = a.path.lengths[i - 1] + (a.path.lengths[i] - a.path.lengths[i - 1]) * cross.t;
        const sB = b.path.lengths[j - 1] + (b.path.lengths[j] - b.path.lengths[j - 1]) * cross.u;
        if (!hit || sA + sB < hit.sA + hit.sB) hit = { x: cross.x, z: cross.z, sA, sB };
      }
    }
    if (!hit) continue;
    const footA = projectOnPath(a.path, hit);
    const footB = projectOnPath(b.path, hit);
    if (footA.s > a.path.reach || footB.s > b.path.reach) continue;
    if (footA.s < 0.05 || footB.s < 0.05) continue;
    const polygon = [{ x: hit.x, z: hit.z }, { x: footA.x, z: footA.z }];
    for (let index = a.path.points.length - 1; index >= 0; index--) {
      if (a.path.lengths[index] < footA.s - 1e-6) polygon.push(a.path.points[index]);
    }
    for (let index = 1; index < b.path.points.length; index++) {
      if (b.path.lengths[index] < footB.s - 1e-6) polygon.push(b.path.points[index]);
    }
    polygon.push({ x: footB.x, z: footB.z });
    // The wedge runs clockwise (C → a → node → b); the distance function wants it oriented
    // either way, but a twisted wedge means the arms bend back on themselves: skip it.
    if (polygonArea(polygon) > -0.01) continue;
    return { cx: hit.x, cz: hit.z, r, polygon, reachA: footA.s, reachB: footB.s };
  }
  return null;
}

/**
 * @param ways   OSM ways ({ id, type, width, points: [{lon, lat}] })
 * @param toLocal (lon, lat) → {x, z}
 * @param isDriveable (type) → boolean
 * @param options.rank (way) → number: which road's surface shows where carriageways overlap
 */
export function buildRoadNetwork(ways, toLocal, isDriveable, { rank = () => 0 } = {}) {
  const nodes = new Map();
  const wayInfo = new Map();
  const node = (point) => {
    const key = nodeKey(point);
    let entry = nodes.get(key);
    if (!entry) {
      entry = { key, ...toLocal(point.lon, point.lat), arms: [] };
      nodes.set(key, entry);
    }
    return entry;
  };
  for (const way of ways) {
    if (!isDriveable(way.type) || way.tunnel || way.points.length < 2) continue;
    const local = way.points.map((point) => toLocal(point.lon, point.lat));
    const distances = [0];
    for (let index = 1; index < local.length; index++) {
      distances.push(distances[index - 1] + Math.hypot(local[index].x - local[index - 1].x, local[index].z - local[index - 1].z));
    }
    const info = { way, local, distances, total: distances.at(-1), rank: rank(way), nodes: [] };
    wayInfo.set(wayKey(way), info);
    way.points.forEach((point, index) => {
      const entry = node(point);
      info.nodes.push(entry);
      for (const neighbour of [index - 1, index + 1]) {
        if (neighbour < 0 || neighbour >= local.length) continue;
        const dx = local[neighbour].x - local[index].x;
        const dz = local[neighbour].z - local[index].z;
        const length = Math.hypot(dx, dz);
        if (length < 0.05) continue;
        entry.arms.push({
          way,
          info,
          index,
          step: neighbour - index,
          neighbour,
          next: local[neighbour],
          dir: { x: dx / length, z: dz / length },
          length,
          radius: cornerRadius(way.type),
        });
      }
    });
  }
  const isJunction = (entry) => entry.arms.length >= 3;

  /**
   * The arm a strip continues into at `point`, given the strip's direction pointing away from
   * the node (into the strip): the only other arm of a plain node, or the straightest one.
   */
  function continuation(point, inward) {
    const entry = nodes.get(nodeKey(point));
    if (!entry) return null;
    const others = entry.arms.filter((arm) => arm.dir.x * inward.x + arm.dir.z * inward.z < 0.999);
    if (entry.arms.length === 2) return others[0] ?? null;
    let best = null;
    let bestDot = -0.94;
    for (const arm of others) {
      const dot = arm.dir.x * inward.x + arm.dir.z * inward.z;
      if (dot < bestDot) {
        bestDot = dot;
        best = arm;
      }
    }
    return best;
  }

  // Width at each end of a way: the average with the way it continues into (so the two strips
  // meet at the same width), or its own width at junctions and dead ends.
  for (const info of wayInfo.values()) {
    const way = info.way;
    const own = way.width ?? 4;
    const endWidth = (index, neighbour) => {
      const inward = normalize(info.local[neighbour].x - info.local[index].x, info.local[neighbour].z - info.local[index].z);
      const arm = continuation(way.points[index], inward);
      const other = arm && wayKey(arm.way) !== wayKey(way) ? arm.way.width ?? 4 : own;
      return Math.abs(other - own) < 0.05 ? own : (own + other) / 2;
    };
    info.startWidth = endWidth(0, 1);
    info.endWidth = endWidth(info.local.length - 1, info.local.length - 2);
  }

  /**
   * Carriageway width at each point of a piece of `way` (pieces start at `startIndex` of the
   * full way): it eases from the shared width at a join to the way's own width over ~20 m.
   */
  function widthProfile(way, count, startIndex = 0) {
    const own = way.width ?? 4;
    const info = wayInfo.get(wayKey(way));
    if (!info) return new Array(count).fill(own);
    const ease = Math.min(20, info.total / 2);
    return Array.from({ length: count }, (_, offset) => {
      const distance = info.distances[startIndex + offset] ?? 0;
      let width = own;
      if (info.startWidth !== own && ease > 0) width += (info.startWidth - own) * (1 - smoothstep(distance / ease));
      if (info.endWidth !== own && ease > 0) width += (info.endWidth - own) * (1 - smoothstep((info.total - distance) / ease));
      return width;
    });
  }
  for (const info of wayInfo.values()) {
    info.halfWidths = widthProfile(info.way, info.local.length).map((width) => width / 2);
  }

  /**
   * Centre line of an arm from its node outwards (up to ARM_SCAN m), following plain joins into
   * the next way. `reach` is how far a kerb return may extend along it: half-way to the next
   * junction, so neighbouring junctions share the road between them.
   */
  function armPath(arm, origin) {
    const points = [{ x: origin.x, z: origin.z }];
    const lengths = [0];
    const halfWidths = [arm.info.halfWidths[arm.index]];
    let reach = ARM_SCAN;
    let info = arm.info;
    let index = arm.index;
    let step = arm.step;
    let total = 0;
    const seen = new Set([wayKey(info.way)]);
    while (total < ARM_SCAN) {
      const nextIndex = index + step;
      if (nextIndex < 0 || nextIndex >= info.local.length) {
        // End of the way: continue into the way it joins, if it simply carries on.
        const end = info.local[index];
        const previous = info.local[index - step];
        const inward = normalize(previous.x - end.x, previous.z - end.z);
        const entry = info.nodes[index];
        const next = isJunction(entry) ? null : continuation(info.way.points[index], inward);
        if (!next || seen.has(wayKey(next.way))) break;
        seen.add(wayKey(next.way));
        info = next.info;
        index = next.index;
        step = next.step;
        continue;
      }
      const a = info.local[index];
      const b = info.local[nextIndex];
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      index = nextIndex;
      if (length < 0.05) continue;
      total += length;
      points.push(b);
      lengths.push(total);
      halfWidths.push(info.halfWidths[index]);
      if (isJunction(info.nodes[index])) {
        reach = Math.min(reach, total / 2);
        break;
      }
    }
    if (total < ARM_SCAN) {
      // Dead end or way end: carry the last direction on so a corner can still be solved,
      // but a kerb return may only use the real road.
      const last = points.at(-1);
      const before = points.at(-2);
      const dir = normalize(last.x - before.x, last.z - before.z);
      const extra = ARM_SCAN - total;
      points.push({ x: last.x + dir.x * extra, z: last.z + dir.z * extra });
      lengths.push(ARM_SCAN);
      halfWidths.push(halfWidths.at(-1));
      reach = Math.min(reach, total * 0.9);
    }
    return { points, lengths, halfWidths, reach };
  }

  const primitives = [];
  for (const info of wayInfo.values()) {
    for (let index = 1; index < info.local.length; index++) {
      const a = info.local[index - 1];
      const b = info.local[index];
      const r0 = info.halfWidths[index - 1];
      const r1 = info.halfWidths[index];
      const r = Math.max(r0, r1);
      primitives.push({
        kind: 0,
        ax: a.x, az: a.z, bx: b.x, bz: b.z, r0, r1,
        info,
        minX: Math.min(a.x, b.x) - r, maxX: Math.max(a.x, b.x) + r,
        minZ: Math.min(a.z, b.z) - r, maxZ: Math.max(a.z, b.z) + r,
      });
    }
  }

  // Kerb returns at every node where two road edges meet at an angle.
  const junctions = [];
  for (const entry of nodes.values()) {
    if (entry.arms.length < 2) continue;
    const arms = [];
    for (const arm of entry.arms.map((item) => ({ ...item, angle: Math.atan2(item.dir.z, item.dir.x) })).sort((p, q) => p.angle - q.angle)) {
      // Two ways drawn on top of each other leave the node in the same direction: keep one.
      if (arms.some((other) => other.dir.x * arm.dir.x + other.dir.z * arm.dir.z > 0.9995)) continue;
      arms.push(arm);
    }
    if (arms.length < 2) continue;
    for (const arm of arms) arm.path = armPath(arm, entry);
    const reach = new Map();
    const note = (arm, distance) => {
      const key = wayKey(arm.way);
      reach.set(key, Math.max(reach.get(key) ?? 0, distance));
    };
    for (let index = 0; index < arms.length; index++) {
      const a = arms[index];
      const b = arms[(index + 1) % arms.length];
      if (a === b) continue;
      let theta = b.angle - a.angle;
      if (theta <= 0) theta += TAU;
      if (theta > (165 / 180) * Math.PI || theta < (6 / 180) * Math.PI) continue;
      const fillet = solveFillet(entry, a, b, Math.min(a.radius, b.radius));
      if (!fillet) continue;
      const top = b.info.rank > a.info.rank ? b.info : a.info;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const point of fillet.polygon) {
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minZ = Math.min(minZ, point.z);
        maxZ = Math.max(maxZ, point.z);
      }
      primitives.push({ kind: 1, ...fillet, info: top, minX, maxX, minZ, maxZ });
      note(a, fillet.reachA);
      note(b, fillet.reachB);
    }
    if (arms.length >= 3) {
      const wayList = [...new Set(arms.map((arm) => arm.way))];
      for (const arm of arms) {
        const widest = Math.max(...arms.filter((other) => other.way !== arm.way).map((other) => other.info.halfWidths[other.index]));
        note(arm, widest);
      }
      junctions.push({ x: entry.x, z: entry.z, ways: wayList, reach });
    }
  }

  // Spatial index of primitives (bounding boxes grown by the field margin).
  const index = new Map();
  for (const primitive of primitives) {
    for (let x = Math.floor((primitive.minX - FIELD_MARGIN) / INDEX_CELL); x <= Math.floor((primitive.maxX + FIELD_MARGIN) / INDEX_CELL); x++) {
      for (let z = Math.floor((primitive.minZ - FIELD_MARGIN) / INDEX_CELL); z <= Math.floor((primitive.maxZ + FIELD_MARGIN) / INDEX_CELL); z++) {
        const key = `${x}:${z}`;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(primitive);
      }
    }
  }
  const junctionIndex = new Map();
  for (const junction of junctions) {
    const key = `${Math.floor(junction.x / 64)}:${Math.floor(junction.z / 64)}`;
    if (!junctionIndex.has(key)) junctionIndex.set(key, []);
    junctionIndex.get(key).push(junction);
  }

  /** Field value and the way whose surface shows at (x, z), from a candidate list. */
  function evaluate(x, z, candidates) {
    let distance = FIELD_MARGIN;
    let info = null;
    let insideInfo = null;
    let insideDepth = 0;
    for (const primitive of candidates) {
      if (x < primitive.minX - FIELD_MARGIN || x > primitive.maxX + FIELD_MARGIN ||
        z < primitive.minZ - FIELD_MARGIN || z > primitive.maxZ + FIELD_MARGIN) continue;
      const d = primitiveDistance(x, z, primitive);
      if (d < distance) {
        distance = d;
        info = primitive.info;
      }
      // Where carriageways overlap, the higher-ranked road's surface runs through.
      if (d < 0 && (!insideInfo || primitive.info.rank > insideInfo.rank ||
        (primitive.info.rank === insideInfo.rank && d < insideDepth))) {
        insideInfo = primitive.info;
        insideDepth = d;
      }
    }
    return { distance, way: (insideInfo ?? info)?.way ?? null };
  }
  const candidatesAt = (x, z) => index.get(`${Math.floor(x / INDEX_CELL)}:${Math.floor(z / INDEX_CELL)}`) ?? [];

  return {
    nodes,
    junctions,
    primitives,
    continuation,
    widthProfile,
    /** Signed distance to the carriageway edge (negative inside), capped at FIELD_MARGIN. */
    distance(x, z) {
      return evaluate(x, z, candidatesAt(x, z)).distance;
    },
    /** { distance, way } at (x, z): the way is the road whose surface shows there. */
    sample(x, z) {
      return evaluate(x, z, candidatesAt(x, z));
    },
    /**
     * True inside the junction area of `way`: lane markings stop there. Junctions whose other
     * roads are all service roads (driveways, car parks) do not interrupt a bigger road.
     */
    inJunction(x, z, way) {
      const key = wayKey(way);
      const cellX = Math.floor(x / 64);
      const cellZ = Math.floor(z / 64);
      for (let gx = cellX - 1; gx <= cellX + 1; gx++) {
        for (let gz = cellZ - 1; gz <= cellZ + 1; gz++) {
          for (const junction of junctionIndex.get(`${gx}:${gz}`) ?? []) {
            const reach = junction.reach.get(key);
            if (reach === undefined) continue;
            if (way.type !== "service" && junction.ways.every((other) => other === way || wayKey(other) === key || other.type === "service")) continue;
            if (Math.hypot(x - junction.x, z - junction.z) < reach + 1) return true;
          }
        }
      }
      return false;
    },
    /**
     * Marching squares over the field on the global grid (`step` m) inside `rect`.
     * Returns the carriageway as triangles ({ vertices: [{x, z, way}], triangles: [i, j, k] },
     * counter-clockwise seen from above) and its edges as polylines with the road on their left.
     * Neighbouring rectangles produce identical vertices on their shared border.
     */
    extract(rect, step = 0.5) {
      return extractSurface(rect, step, candidatesAt, evaluate);
    },
  };
}

function extractSurface(rect, step, candidatesAt, evaluate) {
  const i0 = Math.round(rect.minX / step);
  const i1 = Math.round(rect.maxX / step);
  const j0 = Math.round(rect.minZ / step);
  const j1 = Math.round(rect.maxZ / step);
  const nx = i1 - i0 + 1;
  const nz = j1 - j0 + 1;
  const values = new Float64Array(nx * nz);
  const ways = new Array(nx * nz);
  // Sample in blocks so each block filters its candidate primitives once.
  const block = Math.max(1, Math.round(INDEX_CELL / step));
  for (let bi = 0; bi < nx; bi += block) {
    for (let bj = 0; bj < nz; bj += block) {
      const x0 = (i0 + bi) * step;
      const z0 = (j0 + bj) * step;
      const x1 = (i0 + Math.min(bi + block, nx) - 1) * step;
      const z1 = (j0 + Math.min(bj + block, nz) - 1) * step;
      const seen = new Set();
      for (const [cx, cz] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]) {
        for (const primitive of candidatesAt(cx, cz)) seen.add(primitive);
      }
      const candidates = [...seen].filter((primitive) =>
        primitive.maxX + FIELD_MARGIN >= x0 && primitive.minX - FIELD_MARGIN <= x1 &&
        primitive.maxZ + FIELD_MARGIN >= z0 && primitive.minZ - FIELD_MARGIN <= z1);
      for (let i = bi; i < Math.min(bi + block, nx); i++) {
        for (let j = bj; j < Math.min(bj + block, nz); j++) {
          const at = j * nx + i;
          if (!candidates.length) {
            values[at] = FIELD_MARGIN;
            ways[at] = null;
            continue;
          }
          const sample = evaluate((i0 + i) * step, (j0 + j) * step, candidates);
          values[at] = sample.distance;
          ways[at] = sample.way;
        }
      }
    }
  }

  const vertices = [];
  const vertexIds = new Map();
  const corner = (i, j) => {
    const key = `c${i}:${j}`;
    let id = vertexIds.get(key);
    if (id === undefined) {
      id = vertices.length;
      vertices.push({ x: (i0 + i) * step, z: (j0 + j) * step, way: ways[j * nx + i] });
      vertexIds.set(key, id);
    }
    return id;
  };
  // Crossing on the grid edge from corner (i, j) along +x (dir 0) or +z (dir 1). Always
  // interpolated from the lower corner so both tiles of a border compute the same point.
  const crossing = (i, j, dir) => {
    const key = `${dir ? "v" : "h"}${i}:${j}`;
    let id = vertexIds.get(key);
    if (id === undefined) {
      const ia = j * nx + i;
      const ib = dir ? (j + 1) * nx + i : j * nx + i + 1;
      const fa = values[ia];
      const fb = values[ib];
      const t = fa / (fa - fb);
      id = vertices.length;
      vertices.push({
        x: (i0 + i + (dir ? 0 : t)) * step,
        z: (j0 + j + (dir ? t : 0)) * step,
        way: fa < 0 ? ways[ia] : ways[ib],
        edge: true,
      });
      vertexIds.set(key, id);
    }
    return id;
  };

  const triangles = [];
  const fan = (ids) => {
    for (let k = 1; k < ids.length - 1; k++) triangles.push(ids[0], ids[k], ids[k + 1]);
  };
  const segments = [];
  const inside = (i, j) => values[j * nx + i] < 0;

  for (let j = 0; j < nz - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      // Corners counter-clockwise in (x, z): (i,j) (i+1,j) (i+1,j+1) (i,j+1).
      const c = [inside(i, j), inside(i + 1, j), inside(i + 1, j + 1), inside(i, j + 1)];
      const count = c.filter(Boolean).length;
      if (count === 0) continue;
      if (count === 4) {
        // Merge a run of full cells with the same surface into one quad.
        const way = ways[j * nx + i];
        let end = i;
        while (end + 1 < nx - 1 && inside(end + 2, j) && inside(end + 2, j + 1) &&
          ways[j * nx + end + 2] === way && ways[(j + 1) * nx + end + 2] === way &&
          ways[j * nx + end + 1] === way && ways[(j + 1) * nx + end + 1] === way &&
          ways[(j + 1) * nx + i] === way) {
          end++;
        }
        fan([corner(i, j), corner(end + 1, j), corner(end + 1, j + 1), corner(i, j + 1)]);
        i = end;
        continue;
      }
      const corners = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]];
      const edges = [() => crossing(i, j, 0), () => crossing(i + 1, j, 1), () => crossing(i, j + 1, 0), () => crossing(i, j, 1)];
      // Walk the cell boundary counter-clockwise, collecting inside corners and crossings.
      const ring = [];
      const cuts = [];
      for (let k = 0; k < 4; k++) {
        if (c[k]) ring.push(corner(...corners[k]));
        if (c[k] !== c[(k + 1) % 4]) {
          const id = edges[k]();
          ring.push(id);
          cuts.push({ id, exit: c[k] });
        }
      }
      const saddle = count === 2 && c[0] === c[2];
      if (!saddle) {
        fan(ring);
        const exit = cuts.find((cut) => cut.exit);
        const entry = cuts.find((cut) => !cut.exit);
        segments.push([exit.id, entry.id]);
        continue;
      }
      const centre = values[j * nx + i] + values[j * nx + i + 1] + values[(j + 1) * nx + i + 1] + values[(j + 1) * nx + i] < 0;
      if (centre) {
        fan(ring);
        // Outside corners are cut off: each exit joins the next entry.
        for (let k = 0; k < 4; k++) if (cuts[k].exit) segments.push([cuts[k].id, cuts[(k + 1) % 4].id]);
      } else {
        // Inside corners are separate triangles: each exit joins the previous entry.
        for (let k = 0; k < 4; k++) {
          if (!cuts[k].exit) continue;
          const entry = cuts[(k + 3) % 4];
          const position = ring.indexOf(cuts[k].id);
          fan([ring[(position + ring.length - 1) % ring.length], cuts[k].id, entry.id]);
          segments.push([cuts[k].id, entry.id]);
        }
      }
    }
  }

  // Chain the edge segments into polylines (open ones end at the rectangle border).
  const byStart = new Map(segments.map((segment) => [segment[0], segment]));
  const hasPredecessor = new Set(segments.map((segment) => segment[1]));
  const used = new Set();
  const edges = [];
  const follow = (first) => {
    const ids = [first[0]];
    let segment = first;
    while (segment && !used.has(segment)) {
      used.add(segment);
      ids.push(segment[1]);
      segment = byStart.get(segment[1]);
    }
    const closed = ids.length > 2 && ids[0] === ids.at(-1);
    edges.push({ points: ids.map((id) => vertices[id]), closed });
  };
  for (const segment of segments) if (!hasPredecessor.has(segment[0])) follow(segment);
  for (const segment of segments) if (!used.has(segment)) follow(segment);
  return { vertices, triangles, edges };
}

/** Douglas–Peucker simplification that keeps both ends. */
export function simplifyPolyline(points, tolerance) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    const a = points[first];
    const b = points[last];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    let worst = -1;
    let worstDistance = tolerance;
    for (let index = first + 1; index < last; index++) {
      const p = points[index];
      const distance = length > 1e-9
        ? Math.abs((p.x - a.x) * dz - (p.z - a.z) * dx) / length
        : Math.hypot(p.x - a.x, p.z - a.z);
      if (distance > worstDistance) {
        worstDistance = distance;
        worst = index;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([first, worst], [worst, last]);
    }
  }
  return points.filter((_, index) => keep[index]);
}
