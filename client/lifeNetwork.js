/**
 * Graphs of the OSM ways for the world's inhabitants: a road network for traffic and a
 * walking network for pedestrians, plus a path follower that drives an agent along them with
 * rounded corners at junctions. Pure geometry (no Three.js), so it runs in unit tests.
 *
 * Ways in base.json are not split at junctions: a way runs through every node it shares
 * with others. The graph splits each way at its shared nodes, so an edge is the stretch of a
 * way between two junctions (or a junction and a dead end).
 */

import { tunable } from "./tuning.js";

/** game.json "lifeNetwork": road and walking classes used by traffic and pedestrians. */
const NETWORK = tunable("lifeNetwork", {
  /** Speed (km/h) for an OSM maxspeed given as a zone, and when nothing matches. */
  maxspeedZones: { zone30: 30, urban: 50, rural: 90, living: 20, fallback: 40 },
  /** Traffic per road class: typical speed (km/h, when OSM has no maxspeed) and how busy it is. */
  driveClasses: {
    motorway: { speed: 130, weight: 8, rank: 9 },
    trunk: { speed: 100, weight: 7, rank: 8 },
    primary: { speed: 70, weight: 6, rank: 7 },
    secondary: { speed: 60, weight: 4, rank: 6 },
    tertiary: { speed: 50, weight: 3, rank: 5 },
    motorway_link: { speed: 60, weight: 3, rank: 8 },
    trunk_link: { speed: 50, weight: 2.5, rank: 7 },
    primary_link: { speed: 45, weight: 2.5, rank: 6 },
    secondary_link: { speed: 40, weight: 2, rank: 5 },
    tertiary_link: { speed: 35, weight: 1.5, rank: 4 },
    unclassified: { speed: 50, weight: 1.5, rank: 3 },
    residential: { speed: 40, weight: 1.2, rank: 2 },
    living_street: { speed: 15, weight: 0.3, rank: 1 },
    service: { speed: 20, weight: 0.12, rank: 0 },
  },
  /** Where people walk: footpaths first, the pavements of streets, a few on tracks and cycleways. */
  walkClasses: {
    pedestrian: { weight: 6, sidewalk: false },
    footway: { weight: 3, sidewalk: false },
    living_street: { weight: 2.5, sidewalk: false },
    steps: { weight: 1, sidewalk: false },
    platform: { weight: 2, sidewalk: false },
    path: { weight: 0.8, sidewalk: false },
    residential: { weight: 1.2, sidewalk: true },
    tertiary: { weight: 1.2, sidewalk: true },
    secondary: { weight: 1, sidewalk: true },
    primary: { weight: 0.8, sidewalk: true },
    unclassified: { weight: 0.3, sidewalk: true },
    cycleway: { weight: 0.3, sidewalk: false },
    track: { weight: 0.15, sidewalk: false },
  },
});

/** Traffic per road class: typical speed (km/h, when OSM has no maxspeed) and how busy it is. */
export const DRIVE_CLASSES = NETWORK.driveClasses;
/** Where people walk. */
export const WALK_CLASSES = NETWORK.walkClasses;

/** km/h → m/s from an OSM maxspeed (a number, "50", "PL:urban" …) or the class default. */
export function speedLimit(way) {
  const value = way.maxspeed;
  let kmh = Number(value);
  if (!Number.isFinite(kmh) || kmh <= 0) {
    const text = String(value ?? "").toLowerCase();
    const zones = NETWORK.maxspeedZones;
    if (text.includes("zone30") || text.includes("zone:30")) kmh = zones.zone30;
    else if (text.includes("urban")) kmh = zones.urban;
    else if (text.includes("rural")) kmh = zones.rural;
    else if (text.includes("living")) kmh = zones.living;
    else kmh = DRIVE_CLASSES[way.type]?.speed ?? zones.fallback;
  }
  return kmh / 3.6;
}

/** 1: only along the way's direction, -1: only against it, 0: both. */
export function onewayOf(way) {
  const value = way.oneway;
  if (value === true || value === "yes" || value === "true" || value === "1" || value === 1) return 1;
  if (value === "-1" || value === -1 || value === "reverse") return -1;
  if (way.type === "motorway" || way.type === "motorway_link") return 1;
  return 0;
}

const nodeKey = (point) => `${point.lon},${point.lat}`;

/**
 * Builds a graph from the ways `accept` keeps (it returns per-way props or null).
 * `toLocal(lon, lat)` → { x, z }. Returns { nodes, edges, near(x, z, radius) }.
 * Edge: { id, way, props, from, to, points: [{x, z}], cum: [metres], length, oneway }.
 * Node: { id, x, z, links: [{ edge, forward }] } (forward: leaving along the edge's points).
 */
export function buildNetwork(ways, toLocal, accept, { cellSize = 128 } = {}) {
  const usage = new Map();
  const kept = [];
  for (const way of ways) {
    if (!way.points || way.points.length < 2) continue;
    const props = accept(way);
    if (!props) continue;
    kept.push({ way, props });
    for (const point of way.points) {
      const key = nodeKey(point);
      usage.set(key, (usage.get(key) ?? 0) + 1);
    }
  }

  const nodes = new Map();
  const nodeFor = (point) => {
    const key = nodeKey(point);
    let node = nodes.get(key);
    if (!node) {
      const local = toLocal(point.lon, point.lat);
      node = { id: nodes.size, x: local.x, z: local.z, links: [] };
      nodes.set(key, node);
    }
    return node;
  };

  const edges = [];
  for (const { way, props } of kept) {
    const local = way.points.map((point) => toLocal(point.lon, point.lat));
    const oneway = onewayOf(way);
    let start = 0;
    for (let index = 1; index < way.points.length; index++) {
      const last = index === way.points.length - 1;
      if (!last && (usage.get(nodeKey(way.points[index])) ?? 0) < 2) continue;
      const points = [];
      for (let k = start; k <= index; k++) {
        const point = local[k];
        const previous = points.at(-1);
        if (!previous || Math.hypot(point.x - previous.x, point.z - previous.z) > 0.05) points.push({ x: point.x, z: point.z });
      }
      if (points.length >= 2) {
        const cum = [0];
        for (let k = 1; k < points.length; k++) {
          cum.push(cum[k - 1] + Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z));
        }
        const from = nodeFor(way.points[start]);
        const to = nodeFor(way.points[index]);
        const edge = { id: edges.length, way, props, from, to, points, cum, length: cum.at(-1), oneway };
        edges.push(edge);
        from.links.push({ edge, forward: true });
        to.links.push({ edge, forward: false });
      }
      start = index;
    }
  }

  // Spatial index: each edge in every cell its bounding box touches.
  const grid = new Map();
  for (const edge of edges) {
    let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
    for (const point of edge.points) {
      minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
      minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
    }
    for (let cx = Math.floor(minX / cellSize); cx <= Math.floor(maxX / cellSize); cx++) {
      for (let cz = Math.floor(minZ / cellSize); cz <= Math.floor(maxZ / cellSize); cz++) {
        const key = `${cx}:${cz}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(edge);
      }
    }
  }

  return {
    nodes: [...nodes.values()],
    edges,
    /** Edges with a part in the square of `radius` around (x, z), each once. */
    near(x, z, radius) {
      const found = new Set();
      for (let cx = Math.floor((x - radius) / cellSize); cx <= Math.floor((x + radius) / cellSize); cx++) {
        for (let cz = Math.floor((z - radius) / cellSize); cz <= Math.floor((z + radius) / cellSize); cz++) {
          for (const edge of grid.get(`${cx}:${cz}`) ?? []) found.add(edge);
        }
      }
      return [...found];
    },
  };
}

/** Whether an edge may be travelled in that direction (one-way streets). */
export function canTravel(edge, forward) {
  return edge.oneway === 0 || (edge.oneway === 1) === forward;
}

/**
 * Point and unit direction on an edge at `along` metres from its first point
 * (clamped), written into `out` = { x, z, dx, dz }.
 */
export function sampleEdge(edge, along, out = {}) {
  const { points, cum } = edge;
  const distance = Math.min(Math.max(along, 0), edge.length);
  let low = 0;
  let high = cum.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (cum[middle] <= distance) low = middle;
    else high = middle;
  }
  const a = points[low];
  const b = points[high];
  const span = cum[high] - cum[low] || 1;
  const t = (distance - cum[low]) / span;
  out.x = a.x + (b.x - a.x) * t;
  out.z = a.z + (b.z - a.z) * t;
  out.dx = (b.x - a.x) / span;
  out.dz = (b.z - a.z) / span;
  return out;
}

/** Pose at `s` metres travelled along an edge in a direction: { x, z, dx, dz }. */
export function sampleTravel(edge, forward, s, out = {}) {
  sampleEdge(edge, forward ? s : edge.length - s, out);
  if (!forward) {
    out.dx = -out.dx;
    out.dz = -out.dz;
  }
  return out;
}

/** Angle (radians, 0 straight on … π a U-turn) between leaving `a` and entering `b`. */
export function turnAngle(a, aForward, b, bForward) {
  const end = sampleTravel(a, aForward, a.length);
  const start = sampleTravel(b, bForward, 0);
  return Math.acos(Math.max(-1, Math.min(1, end.dx * start.dx + end.dz * start.dz)));
}

/**
 * Ways out of the node an agent reaches at the end of `edge`: every other edge it may
 * travel, each with its turn angle. A U-turn back along `edge` is listed only at a dead end.
 */
export function exitsAt(edge, forward) {
  const node = forward ? edge.to : edge.from;
  const exits = [];
  for (const link of node.links) {
    if (link.edge === edge) continue;
    if (!canTravel(link.edge, link.forward)) continue;
    exits.push({ edge: link.edge, forward: link.forward, angle: turnAngle(edge, forward, link.edge, link.forward) });
  }
  if (!exits.length && canTravel(edge, !forward)) exits.push({ edge, forward: !forward, angle: Math.PI });
  return exits;
}

/** Picks an exit at random, weighted by `weight(exit)`; `random` returns [0, 1). */
export function pickExit(exits, random, weight = () => 1) {
  let total = 0;
  const weights = exits.map((exit) => {
    const value = Math.max(0, weight(exit));
    total += value;
    return value;
  });
  if (total <= 0) return exits[0] ?? null;
  let roll = random() * total;
  for (let index = 0; index < exits.length; index++) {
    roll -= weights[index];
    if (roll < 0) return exits[index];
  }
  return exits.at(-1) ?? null;
}

const scratchA = {};
const scratchB = {};

/**
 * Moves an agent along a network: on an edge, then round a corner (a quadratic Bézier between
 * the offset lines of both edges) into the next one. `offsetFor(edge, forward)` is the
 * sideways offset (metres, + to the right: the lane or the pavement); `chooseNext(edge,
 * forward)` returns { edge, forward } or null (the agent stops at the end).
 */
export class PathFollower {
  constructor({ offsetFor = () => 0, chooseNext, cornerRadius = 6 } = {}) {
    this.offsetFor = offsetFor;
    this.chooseNext = chooseNext;
    this.cornerRadius = cornerRadius;
    this.edge = null;
    this.forward = true;
    this.s = 0;
    this.next = undefined;
    this.curve = null;
    this.x = 0;
    this.z = 0;
    this.dx = 0;
    this.dz = -1;
    /** False once it has stopped at the end of a way with nowhere to go. */
    this.alive = true;
  }

  place(edge, forward, s) {
    this.edge = edge;
    this.forward = forward;
    this.s = Math.min(Math.max(s, 0), edge.length);
    this.next = undefined;
    this.curve = null;
    this.alive = true;
    this.updatePose();
    return this;
  }

  /** The exit taken at the end of this edge (chosen once, on first need). */
  peekNext() {
    if (this.next === undefined) this.next = this.chooseNext?.(this.edge, this.forward) ?? null;
    return this.next;
  }

  cornerCut(next) {
    if (!next) return 0;
    return Math.min(this.cornerRadius, this.edge.length * 0.45, next.edge.length * 0.45);
  }

  /** Metres left on the current edge (corner included) before the next node. */
  distanceToNode() {
    if (this.curve) return (1 - this.curve.t) * this.curve.length * 0.5;
    return this.edge.length - this.s;
  }

  advance(distance) {
    let left = Math.max(0, distance);
    let guard = 0;
    while (left > 1e-6 && this.alive && guard++ < 16) {
      if (this.curve) {
        const curve = this.curve;
        const remaining = (1 - curve.t) * curve.length;
        if (left < remaining) {
          curve.t += left / curve.length;
          left = 0;
        } else {
          left -= remaining;
          this.edge = curve.edge;
          this.forward = curve.forward;
          this.s = curve.startS;
          this.curve = null;
          this.next = undefined;
        }
        continue;
      }
      const next = this.peekNext();
      const cut = this.cornerCut(next);
      const end = this.edge.length - cut;
      if (this.s + left < end) {
        this.s += left;
        left = 0;
      } else {
        left -= Math.max(0, end - this.s);
        this.s = end;
        if (!next) {
          this.alive = false;
          break;
        }
        this.curve = this.buildCurve(next, cut);
      }
    }
    this.updatePose();
    return this.alive;
  }

  buildCurve(next, cut) {
    const offsetA = this.offsetFor(this.edge, this.forward);
    const offsetB = this.offsetFor(next.edge, next.forward);
    const a = sampleTravel(this.edge, this.forward, this.edge.length - cut, scratchA);
    const p0 = { x: a.x - a.dz * offsetA, z: a.z + a.dx * offsetA };
    const endA = sampleTravel(this.edge, this.forward, this.edge.length, {});
    const startB = sampleTravel(next.edge, next.forward, 0, {});
    const b = sampleTravel(next.edge, next.forward, cut, scratchB);
    const p2 = { x: b.x - b.dz * offsetB, z: b.z + b.dx * offsetB };
    // The corner of the two offset lines: the node pushed out along the mitre of both sides.
    const rightAX = -endA.dz; const rightAZ = endA.dx;
    const rightBX = -startB.dz; const rightBZ = startB.dx;
    const denominator = Math.max(0.3, 1 + rightAX * rightBX + rightAZ * rightBZ);
    const offset = (offsetA + offsetB) / 2;
    const p1 = {
      x: endA.x + (rightAX + rightBX) * offset / denominator,
      z: endA.z + (rightAZ + rightBZ) * offset / denominator,
    };
    const chord = Math.hypot(p2.x - p0.x, p2.z - p0.z);
    const polygon = Math.hypot(p1.x - p0.x, p1.z - p0.z) + Math.hypot(p2.x - p1.x, p2.z - p1.z);
    return { p0, p1, p2, length: Math.max(0.05, (chord + polygon) / 2), t: 0, edge: next.edge, forward: next.forward, startS: cut };
  }

  updatePose() {
    if (this.curve) {
      const { p0, p1, p2, t } = this.curve;
      const u = 1 - t;
      this.x = u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x;
      this.z = u * u * p0.z + 2 * u * t * p1.z + t * t * p2.z;
      let dx = 2 * u * (p1.x - p0.x) + 2 * t * (p2.x - p1.x);
      let dz = 2 * u * (p1.z - p0.z) + 2 * t * (p2.z - p1.z);
      const length = Math.hypot(dx, dz);
      if (length > 1e-6) {
        dx /= length;
        dz /= length;
        this.dx = dx;
        this.dz = dz;
      }
      return;
    }
    const pose = sampleTravel(this.edge, this.forward, this.s, scratchA);
    const offset = this.offsetFor(this.edge, this.forward);
    this.x = pose.x - pose.dz * offset;
    this.z = pose.z + pose.dx * offset;
    this.dx = pose.dx;
    this.dz = pose.dz;
  }
}

/** Small deterministic PRNG (mulberry32): the same seed gives the same sequence. */
export function createRandom(seed = 1) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hash of integers → [0, 1), for placing things deterministically per cell or object. */
export function hash01(...values) {
  let h = 2166136261;
  for (const value of values) {
    h ^= Math.floor(value) | 0;
    h = Math.imul(h, 16777619);
    h ^= h >>> 13;
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

/** Point-in-polygon test for rings of { x, z }. */
export function insidePolygon(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Spatial index of OSM areas of some kinds (with their inner rings: islands, courtyards).
 * `contains(x, z)` tells whether a point lies in one of them; `areas` lists them with their
 * local rings and bounds.
 */
export function createAreaIndex(areas, kinds, toLocal, cellSize = 64) {
  const grid = new Map();
  const list = [];
  for (const area of areas ?? []) {
    if (!kinds.has(area.kind) || !area.points || area.points.length < 4) continue;
    const ring = area.points.map((point) => toLocal(point.lon, point.lat));
    const holes = (area.holes ?? []).filter((hole) => hole.length >= 4).map((hole) => hole.map((point) => toLocal(point.lon, point.lat)));
    let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
    for (const point of ring) {
      minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
      minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
    }
    const entry = { area, index: list.length, ring, holes, minX, maxX, minZ, maxZ };
    list.push(entry);
    for (let cx = Math.floor(minX / cellSize); cx <= Math.floor(maxX / cellSize); cx++) {
      for (let cz = Math.floor(minZ / cellSize); cz <= Math.floor(maxZ / cellSize); cz++) {
        const key = `${cx}:${cz}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(entry);
      }
    }
  }
  const inEntry = (entry, x, z) => x >= entry.minX && x <= entry.maxX && z >= entry.minZ && z <= entry.maxZ &&
    insidePolygon(x, z, entry.ring) && !entry.holes.some((hole) => insidePolygon(x, z, hole));
  return {
    areas: list,
    /** Whether (x, z) lies inside `entry` (its outer ring, not in a hole). */
    inside: inEntry,
    contains(x, z) {
      for (const entry of grid.get(`${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`) ?? []) {
        if (inEntry(entry, x, z)) return true;
      }
      return false;
    },
  };
}
