/**
 * Road network topology built from the OSM ways: which ways meet at which node, how a strip
 * continues across a node (for seamless joins and width transitions), and the shape of every
 * junction — a surface that fills the crossing with rounded kerb corners between the arms.
 *
 * Pure geometry on {x, z} points, so it runs the same in the tile worker and in Node tests.
 */

const TAU = Math.PI * 2;

/** Kerb corner radius (m) by road class; a corner takes the smaller radius of its two roads. */
export function cornerRadius(type) {
  if (/^(motorway|trunk|primary|secondary)/.test(type)) return 9;
  if (/^tertiary/.test(type)) return 7;
  if (["residential", "unclassified", "road", "living_street"].includes(type)) return 5;
  if (type === "service") return 3;
  return 2;
}

const nodeKey = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
const smoothstep = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

function intersectRays(p, d, q, e) {
  // p + t·d = q + s·e
  const det = d.x * e.z - d.z * e.x;
  if (Math.abs(det) < 1e-9) return null;
  const rx = q.x - p.x;
  const rz = q.z - p.z;
  return { t: (rx * e.z - rz * e.x) / det, s: (rx * d.z - rz * d.x) / det };
}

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

function distanceToPolygonEdge(x, z, points) {
  let best = Infinity;
  for (let index = 0; index < points.length; index++) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lengthSquared = dx * dx + dz * dz;
    let t = lengthSquared === 0 ? 0 : ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    best = Math.min(best, Math.hypot(x - a.x - dx * t, z - a.z - dz * t));
  }
  return best;
}

/**
 * Shape of one junction. `arms` are the road directions leaving the node:
 * { dir: {x, z} unit, halfWidth, length (to the next node), radius }.
 * Returns the surface outline (counter-clockwise), the rounded kerb corners and each arm's
 * setback (how far along the arm the junction surface reaches).
 */
export function junctionShape(center, arms) {
  const sorted = arms
    .map((arm) => ({ ...arm, angle: Math.atan2(arm.dir.z, arm.dir.x) }))
    .sort((a, b) => a.angle - b.angle);
  const count = sorted.length;
  const setback = sorted.map((arm) => Math.min(arm.halfWidth, arm.length * 0.9));
  const corners = [];
  for (let index = 0; index < count; index++) {
    const a = sorted[index];
    const b = sorted[(index + 1) % count];
    let theta = b.angle - a.angle;
    if (theta <= 0) theta += TAU;
    const left = { x: -a.dir.z, z: a.dir.x }; // a's left side faces b
    const right = { x: b.dir.z, z: -b.dir.x }; // b's right side faces a
    const corner = { from: index, to: (index + 1) % count, points: [], curb: null };
    corners.push(corner);
    if (theta > Math.PI * 0.89) {
      // Straight through or a reflex gap: the outline follows both road edges to the node, so
      // the surface never spills past the kerb line of a road that simply continues.
      corner.points.push(
        { x: center.x + left.x * a.halfWidth, z: center.z + left.z * a.halfWidth },
        { x: center.x + right.x * b.halfWidth, z: center.z + right.z * b.halfWidth }
      );
      corner.straight = true;
      continue;
    }
    const maxReach = (arm) => Math.min(arm.length * 0.9, 30);
    for (const radius of [Math.min(a.radius, b.radius), Math.min(a.radius, b.radius) / 2, 0]) {
      const p = { x: center.x + left.x * (a.halfWidth + radius), z: center.z + left.z * (a.halfWidth + radius) };
      const q = { x: center.x + right.x * (b.halfWidth + radius), z: center.z + right.z * (b.halfWidth + radius) };
      const hit = intersectRays(p, a.dir, q, b.dir);
      if (!hit || hit.t <= 0 || hit.s <= 0 || hit.t > maxReach(a) || hit.s > maxReach(b)) continue;
      const tangentA = { x: center.x + left.x * a.halfWidth + a.dir.x * hit.t, z: center.z + left.z * a.halfWidth + a.dir.z * hit.t };
      const tangentB = { x: center.x + right.x * b.halfWidth + b.dir.x * hit.s, z: center.z + right.z * b.halfWidth + b.dir.z * hit.s };
      setback[index] = Math.max(setback[index], hit.t);
      setback[corner.to] = Math.max(setback[corner.to], hit.s);
      if (radius === 0) {
        corner.points.push(tangentA);
        break;
      }
      const centre = { x: p.x + a.dir.x * hit.t, z: p.z + a.dir.z * hit.t };
      const start = Math.atan2(tangentA.z - centre.z, tangentA.x - centre.x);
      let sweep = Math.atan2(tangentB.z - centre.z, tangentB.x - centre.x) - start;
      while (sweep > Math.PI) sweep -= TAU;
      while (sweep < -Math.PI) sweep += TAU;
      const steps = Math.max(3, Math.ceil(Math.abs(sweep) / (Math.PI / 14)));
      const arc = [];
      const curb = [];
      for (let step = 0; step <= steps; step++) {
        const angle = start + (sweep * step) / steps;
        arc.push({ x: centre.x + Math.cos(angle) * radius, z: centre.z + Math.sin(angle) * radius });
        curb.push({ x: centre.x + Math.cos(angle) * (radius - 0.07), z: centre.z + Math.sin(angle) * (radius - 0.07) });
      }
      corner.points.push(...arc);
      corner.curb = curb;
      corner.radius = radius;
      corner.reach = [hit.t, hit.s];
      break;
    }
  }

  // Near-straight corners keep a kerb too: along a's edge from its setback to the node and on
  // along b's edge, so the road's own kerb does not stop short at the junction surface.
  // Rounded corners whose arm reaches further (set by the opposite corner) carry on straight
  // along the road edge up to the end of the junction surface.
  corners.forEach((corner, index) => {
    const a = sorted[index];
    const b = sorted[corner.to];
    const inset = (arm, side, offset, along) => ({
      x: center.x + side.x * (arm.halfWidth + offset) + arm.dir.x * along,
      z: center.z + side.z * (arm.halfWidth + offset) + arm.dir.z * along,
    });
    const left = { x: -a.dir.z, z: a.dir.x };
    const right = { x: b.dir.z, z: -b.dir.x };
    if (corner.curb && corner.reach) {
      const [reachA, reachB] = corner.reach;
      if (setback[index] > reachA + 0.05) corner.curb.unshift(inset(a, left, 0.07, setback[index]));
      if (setback[corner.to] > reachB + 0.05) corner.curb.push(inset(b, right, 0.07, setback[corner.to]));
      return;
    }
    if (!corner.straight) return;
    corner.curb = [
      inset(a, left, 0.07, setback[index]),
      inset(a, left, 0.07, 0),
      inset(b, right, 0.07, 0),
      inset(b, right, 0.07, setback[corner.to]),
    ];
  });

  const outline = [];
  sorted.forEach((arm, index) => {
    const left = { x: -arm.dir.z, z: arm.dir.x };
    const reach = setback[index];
    outline.push(
      { x: center.x - left.x * arm.halfWidth + arm.dir.x * reach, z: center.z - left.z * arm.halfWidth + arm.dir.z * reach },
      { x: center.x + left.x * arm.halfWidth + arm.dir.x * reach, z: center.z + left.z * arm.halfWidth + arm.dir.z * reach }
    );
    outline.push(...corners[index].points);
  });
  return { outline, corners, setback, arms: sorted };
}

/**
 * @param ways   OSM ways ({ id, type, width, points: [{lon, lat}] })
 * @param toLocal (lon, lat) → {x, z}
 * @param isDriveable (type) → boolean
 */
export function buildRoadNetwork(ways, toLocal, isDriveable) {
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
    if (!isDriveable(way.type) || way.points.length < 2) continue;
    const local = way.points.map((point) => toLocal(point.lon, point.lat));
    const distances = [0];
    for (let index = 1; index < local.length; index++) {
      distances.push(distances[index - 1] + Math.hypot(local[index].x - local[index - 1].x, local[index].z - local[index - 1].z));
    }
    wayInfo.set(way.id ?? way, { way, local, distances, total: distances.at(-1) });
    way.points.forEach((point, index) => {
      const entry = node(point);
      for (const neighbour of [index - 1, index + 1]) {
        if (neighbour < 0 || neighbour >= local.length) continue;
        const dx = local[neighbour].x - local[index].x;
        const dz = local[neighbour].z - local[index].z;
        const length = Math.hypot(dx, dz);
        if (length < 0.05) continue;
        entry.arms.push({
          way,
          index,
          neighbour,
          next: local[neighbour],
          dir: { x: dx / length, z: dz / length },
          length,
          halfWidth: (way.width ?? 4) / 2,
          radius: cornerRadius(way.type),
        });
      }
    });
  }

  // How far each arm runs straight on (through plain nodes of the same way, at most 30 m and
  // half-way to the next junction): the room a rounded corner has along that road.
  for (const entry of nodes.values()) {
    if (entry.arms.length < 3) continue;
    for (const arm of entry.arms) {
      const info = wayInfo.get(arm.way.id ?? arm.way);
      const step = arm.neighbour > arm.index ? 1 : -1;
      let reach = 0;
      for (let k = arm.index; k + step >= 0 && k + step < info.local.length; k += step) {
        const a = info.local[k];
        const b = info.local[k + step];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        if (length < 1e-3) continue;
        if (((b.x - a.x) * arm.dir.x + (b.z - a.z) * arm.dir.z) / length < 0.94) break;
        const next = nodes.get(nodeKey(arm.way.points[k + step]));
        if (next && next.arms.length >= 3) {
          reach += length / 2;
          break;
        }
        reach += length;
        if (reach >= 30) break;
      }
      arm.length = Math.max(arm.length, Math.min(reach, 30));
    }
  }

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
      const inward = { x: info.local[neighbour].x - info.local[index].x, z: info.local[neighbour].z - info.local[index].z };
      const length = Math.hypot(inward.x, inward.z) || 1;
      const arm = continuation(way.points[index], { x: inward.x / length, z: inward.z / length });
      const other = arm && (arm.way.id ?? arm.way) !== (way.id ?? way) ? arm.way.width ?? 4 : own;
      return Math.abs(other - own) < 0.05 ? own : (own + other) / 2;
    };
    info.startWidth = endWidth(0, 1);
    info.endWidth = endWidth(info.local.length - 1, info.local.length - 2);
  }

  const junctions = [];
  for (const entry of nodes.values()) {
    if (entry.arms.length < 3) continue;
    const shape = junctionShape(entry, entry.arms);
    const area = polygonArea(shape.outline);
    const extent = Math.max(...shape.outline.map((point) => Math.hypot(point.x - entry.x, point.z - entry.z)));
    if (!(area > 1) || extent > 45) continue;
    const top = entry.arms.reduce((best, arm) => (!best || (arm.way.width ?? 4) > (best.way.width ?? 4) ? arm : best), null);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const point of shape.outline) {
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minZ = Math.min(minZ, point.z);
      maxZ = Math.max(maxZ, point.z);
    }
    junctions.push({
      x: entry.x,
      z: entry.z,
      outline: shape.outline,
      curbs: shape.corners.filter((corner) => corner.curb).map((corner) => ({
        points: corner.curb,
        ways: [shape.arms[corner.from].way, shape.arms[corner.to].way],
      })),
      ways: [...new Set(entry.arms.map((arm) => arm.way))],
      top: top.way,
      bounds: { minX, maxX, minZ, maxZ },
    });
  }

  const gridSize = 64;
  const grid = new Map();
  for (const junction of junctions) {
    const { minX, maxX, minZ, maxZ } = junction.bounds;
    for (let x = Math.floor((minX - 2) / gridSize); x <= Math.floor((maxX + 2) / gridSize); x++) {
      for (let z = Math.floor((minZ - 2) / gridSize); z <= Math.floor((maxZ + 2) / gridSize); z++) {
        const key = `${x}:${z}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(junction);
      }
    }
  }

  return {
    nodes,
    junctions,
    continuation,
    /**
     * Junction whose surface contains (x, z), or comes within `margin` of it. A negative
     * margin only counts points at least that deep inside the surface.
     */
    junctionAt(x, z, margin = 0) {
      for (const junction of grid.get(`${Math.floor(x / gridSize)}:${Math.floor(z / gridSize)}`) ?? []) {
        const { minX, maxX, minZ, maxZ } = junction.bounds;
        if (x < minX - margin || x > maxX + margin || z < minZ - margin || z > maxZ + margin) continue;
        if (pointInPolygon(x, z, junction.outline)) {
          if (margin >= 0 || distanceToPolygonEdge(x, z, junction.outline) > -margin) return junction;
          continue;
        }
        if (margin > 0 && distanceToPolygonEdge(x, z, junction.outline) < margin) return junction;
      }
      return null;
    },
    /**
     * Carriageway width at each point of a piece of `way` (pieces start at `startIndex` of the
     * full way): it eases from the shared width at a join to the way's own width over ~20 m.
     */
    widthProfile(way, count, startIndex = 0) {
      const own = way.width ?? 4;
      const info = wayInfo.get(way.id ?? way);
      if (!info) return new Array(count).fill(own);
      const ease = Math.min(20, info.total / 2);
      return Array.from({ length: count }, (_, offset) => {
        const distance = info.distances[startIndex + offset] ?? 0;
        let width = own;
        if (info.startWidth !== own && ease > 0) width += (info.startWidth - own) * (1 - smoothstep(distance / ease));
        if (info.endWidth !== own && ease > 0) width += (info.endWidth - own) * (1 - smoothstep((info.total - distance) / ease));
        return width;
      });
    },
  };
}
