import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { TEXTURE_NAMES } from "./textures.js";
import { buildRoadNetwork } from "./roadNetwork.js";
import { applyMaterialShader } from "./materialShaders.js";

const TREE_MODEL_URLS = {
  oak: new URL("../models/trees/oak.glb", import.meta.url).href,
  pine: new URL("../models/trees/pine.glb", import.meta.url).href,
};

const TREE_URL_SET = new Set(Object.values(TREE_MODEL_URLS));

// Every GLB under models/ is bundled so `poiModels` entries in game.json resolve in production builds.
let BUNDLED_MODEL_URLS = {};
try {
  BUNDLED_MODEL_URLS = import.meta.glob("../models/**/*.glb", { eager: true, query: "?url", import: "default" });
} catch {
  // Outside Vite (unit tests) import.meta.glob does not exist.
}

// Built-in models per POI kind; game.json `poiModels` can override them.
const DEFAULT_POI_MODELS = {
  "amenity:bench": new URL("../models/props/park-bench-dc8b62.glb", import.meta.url).href,
  bus_stop: new URL("../models/props/bus-shelter-f786b4.glb", import.meta.url).href,
  "amenity:waste_basket": new URL("../models/props/wastepaper-bin-8f76b5.glb", import.meta.url).href,
};

const ROAD_STYLES = {
  major: { color: 0x606b72, rank: 6, y: 0.15 },
  arterial: { color: 0x747d81, rank: 5, y: 0.14 },
  local: { color: 0x898a84, rank: 4, y: 0.13 },
  service: { color: 0x92928a, rank: 3, y: 0.12 },
  pedestrian: { color: 0xa5a394, rank: 2, y: 0.11 },
  path: { color: 0xaaa58e, rank: 1, y: 0.10 },
};

const AREA_COLORS = {
  water: 0x568ca5,
  park: 0x72966c,
  forest: 0x4e7554,
  wetland: 0x708c68,
  grass: 0x8ca476,
  cemetery: 0x7d966d,
  playground: 0x9e9a6d,
  recreation: 0x849d70,
  residential: 0x7d916f,
  commercial: 0x9a9279,
  industrial: 0x85877d,
  retail: 0x9b927c,
  education: 0x879879,
  construction: 0x9f9077,
  parking: 0x777b7a,
  farmland: 0xa59f6c,
  orchard: 0x7f9a62,
  allotments: 0x8a9a68,
  farmyard: 0x97907a,
  religious: 0x8c9a7c,
  flowerbed: 0x9a8a6a,
  plaza: 0xa7a395,
};

const GRASSY_AREA_KINDS = new Set([
  "grass", "park", "recreation", "cemetery", "residential", "education", "religious", "orchard", "meadow",
  "village_green", "allotments",
]);

// Tints of the lawn texture per land use (the texture already carries the green).
const LAWN_TINTS = {
  ground: 0xf0f0e2,
  grass: 0xffffff,
  park: 0xeef5e6,
  forest: 0xa9b99e,
  recreation: 0xf6f8ea,
  cemetery: 0xdfe6d4,
  residential: 0xf2efe0,
  education: 0xf4f2e4,
  orchard: 0xe2ebcf,
  allotments: 0xeae8d0,
  religious: 0xe8ecdc,
};

const TEXTURED_AREA_KINDS = new Set([
  "grass", "park", "forest", "recreation", "cemetery", "residential", "education",
  "orchard", "allotments", "religious",
]);

const AREA_RANKS = {
  residential: 1,
  commercial: 1,
  industrial: 1,
  retail: 1,
  education: 1,
  construction: 1,
  farmyard: 1,
  religious: 1,
  farmland: 2,
  orchard: 2,
  allotments: 2,
  grass: 2,
  cemetery: 2,
  wetland: 3,
  park: 4,
  forest: 5,
  recreation: 5,
  playground: 6,
  flowerbed: 6,
  parking: 7,
  plaza: 7,
  water: 8,
};

const WALKWAY_RENDER_ORDER = AREA_RANKS.parking + 2;
const PAVED_SURFACES = new Set([
  "paving_stones", "sett", "concrete:plates", "concrete", "unhewn_cobblestone", "cobblestone", "bricks",
]);
const NO_WINDOW_KINDS = new Set([
  "industrial", "warehouse", "manufacture", "garage", "garages", "shed", "outbuilding", "hut", "roof",
  "silo", "transformer_tower", "ruins",
]);
const RESIDENTIAL_KINDS = new Set(["detached", "house", "residential", "yes", "terrace"]);
const HOUSE_KINDS = new Set([
  "house", "detached", "semidetached_house", "terrace", "bungalow", "farm", "cabin", "villa", "static_caravan",
]);
const SHED_KINDS = new Set([
  "garage", "garages", "shed", "carport", "hut", "outbuilding", "allotment_house", "kiosk", "service", "roof",
]);

/**
 * Everything lying flat on the ground (land use, water, roads, paths, markings) is drawn
 * first, in this fixed order, without depth testing. A few centimetres of height between
 * coplanar layers are far below depth-buffer precision at a distance, so painter's order
 * is the only z-fighting-free option; nothing in the world sits below these layers, so
 * later 3D objects still cover them correctly. The ground plane keeps writing depth so
 * screen-space effects (ambient occlusion) still see the terrain.
 */
export const GROUND_ORDER = {
  ground: -300,
  area: -280, // + area rank
  water: -250,
  railBed: -245,
  railBallast: -244,
  sport: -240,
  road: -230, // + road/path rank
  marking: -200,
};

export function makeGroundLayer(mesh, order) {
  for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
    material.depthTest = false;
    material.depthWrite = false;
    material.polygonOffset = false;
  }
  mesh.renderOrder = order;
  mesh.castShadow = false;
  return mesh;
}
const WORLD_RENDER_CHUNK_SIZE = 512;

const ROAD_SURFACES = {
  cobblestone: 0x8c877d,
  paving_stones: 0x999487,
  sett: 0x88847b,
  gravel: 0x8d897c,
  compacted: 0x918b7b,
  ground: 0x8b8677,
  dirt: 0x827866,
  earth: 0x827866,
  grass: 0x83916e,
  concrete: 0x90938f,
};

const NON_DRIVEABLE_WAY_TYPES = new Set([
  "footway",
  "pedestrian",
  "cycleway",
  "steps",
  "path",
  "track",
  "bridleway",
  "corridor",
  "platform",
]);

// Polish defaults used when a road has no maxspeed tag (only where the default is unambiguous).
const DEFAULT_SPEED_LIMITS = {
  living_street: 20,
  residential: 50,
  motorway: 140,
  motorway_link: 140,
};

const WALKABLE_WAY_TYPES = new Set([
  "footway",
  "pedestrian",
  "cycleway",
  "path",
  "track",
  "bridleway",
  "platform",
]);

const OPEN_LANDSCAPE_AREA_KINDS = new Set([
  "park",
  "parking",
  "forest",
  "grass",
  "wetland",
  "cemetery",
  "playground",
  "recreation",
  "farmland",
  "orchard",
  "allotments",
  "flowerbed",
  "plaza",
]);

function deterministicUnit(seed) {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

function chunkKeyFor(x, z) {
  return `${Math.floor(x / WORLD_RENDER_CHUNK_SIZE)}:${Math.floor(z / WORLD_RENDER_CHUNK_SIZE)}`;
}

function pointsCenter(points) {
  let x = 0;
  let z = 0;
  for (const point of points) {
    x += point.x;
    z += Number.isFinite(point.z) ? point.z : point.y;
  }
  return { x: x / points.length, z: z / points.length };
}

function pointInPolygon(x, z, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if ((a.z > z) !== (b.z > z) &&
      x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** Unit-height (y 0..1) see-through pylon: four tapering legs with horizontal and diagonal bracing. */
function createLatticeTowerGeometry() {
  const parts = [];
  const baseHalf = 1.7;
  const topHalf = 0.35;
  const halfAt = (y) => baseHalf + (topHalf - baseHalf) * y;
  const beam = (from, to, thickness) => {
    const start = new THREE.Vector3(...from);
    const end = new THREE.Vector3(...to);
    const length = start.distanceTo(end);
    const geometry = new THREE.BoxGeometry(thickness, length, thickness);
    geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      end.clone().sub(start).normalize()
    ));
    geometry.translate((start.x + end.x) / 2, (start.y + end.y) / 2, (start.z + end.z) / 2);
    parts.push(geometry);
  };
  const corners = [[1, 1], [1, -1], [-1, -1], [-1, 1]];
  for (const [sx, sz] of corners) {
    beam([sx * baseHalf, 0, sz * baseHalf], [sx * topHalf, 1, sz * topHalf], 0.16);
  }
  const levels = [0, 0.18, 0.36, 0.54, 0.72, 0.9];
  for (let level = 0; level < levels.length; level++) {
    const y = levels[level];
    const half = halfAt(y);
    for (let side = 0; side < 4; side++) {
      const [ax, az] = corners[side];
      const [bx, bz] = corners[(side + 1) % 4];
      if (level > 0) beam([ax * half, y, az * half], [bx * half, y, bz * half], 0.07);
      if (level < levels.length - 1) {
        const nextY = levels[level + 1];
        const nextHalf = halfAt(nextY);
        beam([ax * half, y, az * half], [bx * nextHalf, nextY, bz * nextHalf], 0.05);
      }
    }
  }
  const geometry = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  return geometry;
}

/** Sutherland–Hodgman clip of a (possibly concave) ring against an axis-aligned rectangle. */
export function clipRingToRect(points, rect) {
  const edges = [
    (p) => p.x >= rect.minX, (p) => p.x <= rect.maxX,
    (p) => p.z >= rect.minZ, (p) => p.z <= rect.maxZ,
  ];
  const intersect = [
    (a, b) => { const t = (rect.minX - a.x) / (b.x - a.x); return { x: rect.minX, z: a.z + (b.z - a.z) * t }; },
    (a, b) => { const t = (rect.maxX - a.x) / (b.x - a.x); return { x: rect.maxX, z: a.z + (b.z - a.z) * t }; },
    (a, b) => { const t = (rect.minZ - a.z) / (b.z - a.z); return { x: a.x + (b.x - a.x) * t, z: rect.minZ }; },
    (a, b) => { const t = (rect.maxZ - a.z) / (b.z - a.z); return { x: a.x + (b.x - a.x) * t, z: rect.maxZ }; },
  ];
  let output = points;
  for (let edge = 0; edge < 4 && output.length; edge++) {
    const input = output;
    output = [];
    for (let index = 0; index < input.length; index++) {
      const current = input[index];
      const previous = input[(index + input.length - 1) % input.length];
      const currentInside = edges[edge](current);
      if (currentInside) {
        if (!edges[edge](previous)) output.push(intersect[edge](previous, current));
        output.push(current);
      } else if (edges[edge](previous)) {
        output.push(intersect[edge](previous, current));
      }
    }
  }
  return output.length >= 3 ? output : [];
}

/** Splits a polyline into runs of consecutive segments whose midpoints lie inside the rectangle. */
export function splitPolylineToRect(points, localPoints, rect) {
  const runs = [];
  let run = null;
  for (let index = 1; index < points.length; index++) {
    const a = localPoints[index - 1];
    const b = localPoints[index];
    const midX = (a.x + b.x) / 2;
    const midZ = (a.z + b.z) / 2;
    const inside = midX >= rect.minX && midX < rect.maxX && midZ >= rect.minZ && midZ < rect.maxZ;
    if (inside) {
      if (!run) run = { start: index - 1, points: [points[index - 1]] };
      run.points.push(points[index]);
    } else if (run) {
      runs.push(run);
      run = null;
    }
  }
  if (run) runs.push(run);
  return runs;
}

function signedFootprintArea(points) {
  let sum = 0;
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    const next = points[(index + 1) % points.length];
    sum += point.x * next.z - next.x * point.z;
  }
  return sum / 2;
}

function distanceToSegmentSquared(x, z, a, b) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lengthSquared = dx * dx + dz * dz;
  if (lengthSquared === 0) return (x - a.x) ** 2 + (z - a.z) ** 2;
  const t = THREE.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / lengthSquared, 0, 1);
  const px = a.x + t * dx;
  const pz = a.z + t * dz;
  return (x - px) ** 2 + (z - pz) ** 2;
}

/** Drops vertices on (nearly) straight wall runs and duplicate points of a closed footprint. */
export function simplifyFootprint(footprint, minTurn = 0.2) {
  let points = footprint.slice();
  for (let changed = true; changed && points.length > 3;) {
    changed = false;
    for (let index = 0; index < points.length; index++) {
      const previous = points[(index - 1 + points.length) % points.length];
      const point = points[index];
      const next = points[(index + 1) % points.length];
      const ax = point.x - previous.x;
      const az = point.z - previous.z;
      const bx = next.x - point.x;
      const bz = next.z - point.z;
      const la = Math.hypot(ax, az);
      const lb = Math.hypot(bx, bz);
      const turn = la < 0.3 || lb < 0.3 ? 0 : Math.abs(Math.asin(THREE.MathUtils.clamp((ax * bz - az * bx) / (la * lb), -1, 1)));
      if (turn < minTurn && (ax * bx + az * bz >= 0 || la < 0.3 || lb < 0.3)) {
        points.splice(index, 1);
        changed = true;
        break;
      }
    }
  }
  return points;
}

/**
 * Splits a six-corner footprint with one inner (reflex) corner — an L — into two four-corner
 * parts by extending one wall from the inner corner. Returns the larger part first, or null.
 */
export function splitLShape(points) {
  if (points.length !== 6) return null;
  const winding = Math.sign(signedFootprintArea(points)) || 1;
  const reflex = points.findIndex((point, index) => {
    const previous = points[(index + 5) % 6];
    const next = points[(index + 1) % 6];
    const cross = (point.x - previous.x) * (next.z - point.z) - (point.z - previous.z) * (next.x - point.x);
    return Math.sign(cross) === -winding && Math.abs(cross) > 1e-6;
  });
  if (reflex < 0) return null;
  const at = (offset) => points[(reflex + offset + 6) % 6];
  // Extending the incoming wall hits the wall opposite (indices +2/+3); the outgoing one +3/+4.
  const candidates = [];
  const intersect = (origin, direction, a, b) => {
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const denominator = direction.x * ez - direction.z * ex;
    if (Math.abs(denominator) < 1e-9) return null;
    const t = ((a.x - origin.x) * ez - (a.z - origin.z) * ex) / denominator;
    const s = ((a.x - origin.x) * direction.z - (a.z - origin.z) * direction.x) / denominator;
    if (t <= 0.1 || s < -0.02 || s > 1.02) return null;
    return { x: origin.x + direction.x * t, z: origin.z + direction.z * t };
  };
  const r = at(0);
  const incoming = { x: r.x - at(-1).x, z: r.z - at(-1).z };
  const outgoing = { x: r.x - at(1).x, z: r.z - at(1).z };
  const hitA = intersect(r, incoming, at(2), at(3));
  if (hitA) candidates.push([[r, at(1), at(2), hitA], [hitA, at(3), at(4), at(5)]]);
  const hitB = intersect(r, outgoing, at(3), at(4));
  if (hitB) candidates.push([[r, hitB, at(4), at(5)], [at(1), at(2), at(3), hitB]]);
  if (!candidates.length) return null;
  const score = (parts) => Math.min(...parts.map((part) => Math.abs(signedFootprintArea(part))));
  const best = candidates.sort((a, b) => score(b) - score(a))[0];
  return best.sort((a, b) => Math.abs(signedFootprintArea(b)) - Math.abs(signedFootprintArea(a)));
}

function offsetPolyline(points, offsets, startNeighbour = null, endNeighbour = null) {
  return points.map((point, index) => {
    const offset = Array.isArray(offsets) ? offsets[index] : offsets;
    const previous = index === 0 ? startNeighbour ?? point : points[index - 1];
    const next = index === points.length - 1 ? endNeighbour ?? point : points[index + 1];
    const before = point.clone().sub(previous).normalize();
    const after = next.clone().sub(point).normalize();
    if (before.lengthSq() === 0) before.copy(after);
    if (after.lengthSq() === 0) after.copy(before);
    const beforeNormal = new THREE.Vector2(-before.y, before.x);
    const afterNormal = new THREE.Vector2(-after.y, after.x);
    const miter = beforeNormal.add(afterNormal);
    if (miter.lengthSq() < 1e-6) miter.copy(afterNormal);
    miter.normalize();
    const denominator = Math.max(Math.abs(miter.dot(afterNormal)), 0.35);
    const distance = Math.min(Math.abs(offset) / denominator, Math.abs(offset) * 3);
    const sign = Math.sign(offset) || 1;
    return point.clone().addScaledVector(miter, distance * sign);
  });
}

function appendStrip(positions, indices, a, b, width, y) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.1) return;
  const nx = (-dz / length) * width / 2;
  const nz = (dx / length) * width / 2;
  const start = positions.length / 3;
  positions.push(
    a.x + nx, y, a.z + nz,
    a.x - nx, y, a.z - nz,
    b.x + nx, y, b.z + nz,
    b.x - nx, y, b.z - nz
  );
  indices.push(start, start + 2, start + 1, start + 2, start + 3, start + 1);
}

/** Adds an upward-facing triangle (winding is fixed up so computed normals point to +Y). */
function appendTriangle(positions, indices, a, b, c, y) {
  const start = positions.length / 3;
  positions.push(a.x, y, a.z, b.x, y, b.z, c.x, y, c.z);
  const upward = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z) > 0;
  indices.push(start, upward ? start + 1 : start + 2, upward ? start + 2 : start + 1);
}

/** Point `distance` metres before the end of a polyline, with the travel direction there. */
function pointBeforeEnd(points, distance) {
  let remaining = distance;
  for (let i = points.length - 1; i > 0; i--) {
    const a = points[i - 1];
    const b = points[i];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length < 0.01) continue;
    if (remaining <= length) {
      const t = 1 - remaining / length;
      return {
        x: a.x + (b.x - a.x) * t,
        z: a.z + (b.z - a.z) * t,
        dx: (b.x - a.x) / length,
        dz: (b.z - a.z) / length,
      };
    }
    remaining -= length;
  }
  return null;
}

/**
 * Direction arrow (P-8) painted in a lane. `spec` is one `turn:lanes` entry such as
 * "left;through"; u runs along the travel direction and v to the right.
 */
function appendTurnArrow(positions, indices, center, dx, dz, spec, y) {
  const turns = new Set(String(spec).split(";").map((turn) => turn.trim()));
  const has = (...names) => names.some((name) => turns.has(name));
  const left = has("left", "slight_left", "sharp_left", "merge_to_left");
  const right = has("right", "slight_right", "sharp_right", "merge_to_right");
  const through = turns.has("through");
  if (!left && !right && !through) return;
  const at = (u, v) => ({ x: center.x + dx * u - dz * v, z: center.z + dz * u + dx * v });
  appendStrip(positions, indices, at(-3, 0), at(through ? 0.6 : -0.45, 0), 0.16, y);
  if (through) appendTriangle(positions, indices, at(0.6, -0.32), at(0.6, 0.32), at(1.5, 0), y);
  for (const [enabled, sign] of [[left, -1], [right, 1]]) {
    if (!enabled) continue;
    appendStrip(positions, indices, at(-0.45, 0), at(-0.45, sign * 0.7), 0.16, y);
    appendTriangle(positions, indices, at(-0.8, sign * 0.7), at(-0.1, sign * 0.7), at(-0.45, sign * 1.35), y);
  }
}

function colorizeGeometry(geometry, hexColor) {
  const color = new THREE.Color(hexColor);
  const colors = new Float32Array(geometry.attributes.position.count * 3);
  for (let index = 0; index < geometry.attributes.position.count; index++) {
    const offset = index * 3;
    colors[offset] = color.r;
    colors[offset + 1] = color.g;
    colors[offset + 2] = color.b;
  }
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
}

const modelPartsCache = new Map();

/**
 * Loads a GLB once per thread. Parts are tagged with `userData.sharedRef` so geometry built
 * in the tile worker can reference them instead of shipping (and later disposing) copies.
 */
let modelKtx2Loader = null;

/** KTX2 (Basis Universal) textures in GLB files need a transcoder; set once per thread. */
export function setModelKtx2Loader(loader) {
  modelKtx2Loader = loader;
}

export function loadModelParts(url) {
  if (!modelPartsCache.has(url)) {
    modelPartsCache.set(url, (async () => {
      const loader = new GLTFLoader();
      if (modelKtx2Loader) loader.setKTX2Loader(modelKtx2Loader);
      const gltf = await loader.loadAsync(url);
      gltf.scene.updateMatrixWorld(true);
      const parts = [];
      gltf.scene.traverse((child) => {
        if (!child.isMesh) return;
        const geometry = child.geometry.clone();
        geometry.applyMatrix4(child.matrixWorld);
        child.geometry.dispose();
        const sharedRef = `${url}#${parts.length}`;
        geometry.userData.sharedRef = sharedRef;
        child.material.userData.sharedRef = sharedRef;
        // Both threads load the same GLB, so the shader name is known on either side.
        if (TREE_URL_SET.has(url)) child.material.userData.shader = "treeWind";
        parts.push({ geometry, material: child.material });
      });
      if (parts.length === 0) throw new Error(`Model 3D nie zawiera siatek: ${url}`);
      return parts;
    })());
    modelPartsCache.get(url).catch(() => modelPartsCache.delete(url));
  }
  return modelPartsCache.get(url);
}

/** Per-vertex roof style for the roof shader: 0 tiles, 1 sheet metal, 2 flat. */
function setRoofStyle(geometry, style) {
  const count = geometry.attributes.position.count;
  geometry.setAttribute("roofStyle", new THREE.Float32BufferAttribute(new Float32Array(count).fill(style), 1));
  return geometry;
}

/**
 * Card size of a tree impostor from the GLB parts: width covers the crown from every angle,
 * height spans the model. The impostor baker renders frames with exactly these bounds.
 */
export function impostorBounds(parts) {
  let radius = 0;
  let minY = Infinity;
  let maxY = -Infinity;
  const vertex = new THREE.Vector3();
  for (const { geometry } of parts) {
    const position = geometry.attributes.position;
    for (let index = 0; index < position.count; index++) {
      vertex.fromBufferAttribute(position, index);
      radius = Math.max(radius, Math.hypot(vertex.x, vertex.z));
      minY = Math.min(minY, vertex.y);
      maxY = Math.max(maxY, vertex.y);
    }
  }
  return { width: radius * 2, height: maxY - minY, centerY: (minY + maxY) / 2 };
}

export const TREE_SPECIES_URLS = TREE_MODEL_URLS;

export class GameWorld {
  constructor(scene, physics, gameConfig = {}) {
    this.scene = scene;
    this.physics = physics;
    this.gameConfig = gameConfig;
    this.bounds = null;
  }

  /**
   * Global data shared by the main thread and the tile worker: road network, land use,
   * line features and places. Builds the spatial indices every tile is clipped against.
   */
  initBase(data) {
    this.origin = data.origin;
    this.bounds = data.bounds;
    this.areaSize = data.areaSize;
    this.tileSize = data.tileSize ?? 256;
    this.tiles = data.tiles ?? [];
    this.mapWays = (data.ways ?? []).filter((way) => way.points.length > 1);
    this.mapAreas = data.areas ?? [];
    this.mapWaterways = data.waterways ?? [];
    this.mapRailways = data.railways ?? [];
    this.mapBarriers = data.barriers ?? [];
    this.mapPowerLines = data.powerLines ?? [];
    this.mapPlaces = data.places ?? [];
    this.mapBuildings = data.buildings ?? [];
    this.namedAreaPolygons = this.mapAreas
      .filter((area) => area.name && area.points.length >= 4)
      .map((area) => this.prepareNamedPolygon(area));
    this.namedPlacePolygons = this.mapPlaces
      .filter((place) => place.name && place.points?.length >= 4)
      .map((place) => this.prepareNamedPolygon(place));
    this.namedPlacePoints = this.mapPlaces
      .filter((place) => place.name && Number.isFinite(place.lon) && Number.isFinite(place.lat))
      .map((place) => ({ ...place, ...this.geoToLocal(place.lon, place.lat) }));
    this.buildContextAreaGrid(this.mapAreas);
    this.buildWayGrids(this.mapWays);
    this.buildRoadNetwork(this.mapWays);
    this.wayGridsLocked = true;
    this.localFeatureCache = new WeakMap();
  }

  /** Main thread: global data, shared textures and the ground. Tiles are streamed separately. */
  async load(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Nie udało się pobrać danych świata: ${response.status}`);
    this.initBase(await response.json());
    // The PBR library is created lazily so unit tests (no DOM) never touch it.
    const { createTextureLibrary } = await import("./textures.js");
    // Impostor atlases are added to this same object later (tiles reference it by name).
    this.textures = Object.assign(this.textures ?? {}, createTextureLibrary(), {
      signs: this.createSignTexture(),
      field: this.createFieldTexture(),
    });
    this.bindTextureAliases();

    // UVs in metres, like the area meshes, so the lawn has the same scale everywhere.
    const groundGeometry = new THREE.PlaneGeometry(this.areaSize, this.areaSize);
    const groundUv = groundGeometry.attributes.uv;
    for (let index = 0; index < groundUv.count; index++) {
      groundUv.setXY(index, groundUv.getX(index) * this.areaSize, groundUv.getY(index) * this.areaSize);
    }
    const groundMaterial = new THREE.MeshStandardMaterial({
      color: LAWN_TINTS.ground,
      ...this.textureSet("lawn"),
      roughness: 1,
    });
    groundMaterial.userData.shader = "ground";
    applyMaterialShader(groundMaterial);
    const ground = new THREE.Mesh(groundGeometry, groundMaterial);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    ground.renderOrder = GROUND_ORDER.ground;
    this.scene.add(ground);
    this.physics?.addGround?.(this.areaSize);
  }

  /** Inside the worker textures are only names; the main thread swaps in the real ones. */
  useTextureTokens() {
    const names = [...TEXTURE_NAMES, "signs", "field", "impostor-oak", "impostor-pine"];
    this.textures = Object.fromEntries(names.map((name) => [name, { isTextureToken: true, name }]));
    this.bindTextureAliases();
  }

  bindTextureAliases() {
    this.roadTexture = this.textures.road;
    this.facadeTexture = this.textures.facade;
    this.roofTexture = this.textures.roof;
    this.fieldTexture = this.textures.field;
    this.signTexture = this.textures.signs;
  }

  /** `{ map, normalMap, roughnessMap }` of a PBR set, or nothing when textures are absent. */
  textureSet(name) {
    const map = this.textures?.[name];
    if (!map) return {};
    return {
      map,
      normalMap: this.textures[`${name}Normal`] ?? null,
      roughnessMap: this.textures[`${name}Rough`] ?? null,
    };
  }

  /** Local coordinates and bounding box of a feature, computed once. */
  localFeature(feature) {
    this.localFeatureCache ??= new WeakMap();
    let cached = this.localFeatureCache.get(feature);
    if (!cached) {
      const points = feature.points.map((point) => this.geoToLocal(point.lon, point.lat));
      cached = { points, minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
      for (const point of points) {
        if (point.x < cached.minX) cached.minX = point.x;
        if (point.x > cached.maxX) cached.maxX = point.x;
        if (point.z < cached.minZ) cached.minZ = point.z;
        if (point.z > cached.maxZ) cached.maxZ = point.z;
      }
      this.localFeatureCache.set(feature, cached);
    }
    return cached;
  }

  featuresNear(features, rect, margin = 0) {
    return features.filter((feature) => {
      const box = this.localFeature(feature);
      return box.maxX >= rect.minX - margin && box.minX <= rect.maxX + margin &&
        box.maxZ >= rect.minZ - margin && box.minZ <= rect.maxZ + margin;
    });
  }

  /** Pieces of line features whose segments belong to this tile (by segment midpoint). */
  linesInRect(features, rect) {
    const pieces = [];
    for (const feature of this.featuresNear(features, rect, 1)) {
      for (const run of splitPolylineToRect(feature.points, this.localFeature(feature).points, rect)) {
        pieces.push({ ...feature, points: run.points, pieceStart: run.start });
      }
    }
    return pieces;
  }

  /** Power lines are split per span (support to support) so towers land in exactly one span set. */
  powerLinesInRect(rect) {
    const pieces = [];
    for (const line of this.featuresNear(this.mapPowerLines, rect, 1)) {
      const local = this.localFeature(line).points;
      const supports = line.supports ?? line.points.map((_, index) => index);
      const runs = [];
      let run = null;
      for (let span = 1; span < supports.length; span++) {
        const a = local[supports[span - 1]];
        const b = local[supports[span]];
        const midX = (a.x + b.x) / 2;
        const midZ = (a.z + b.z) / 2;
        if (midX >= rect.minX && midX < rect.maxX && midZ >= rect.minZ && midZ < rect.maxZ) {
          run ??= [supports[span - 1]];
          run.push(supports[span]);
        } else if (run) {
          runs.push(run);
          run = null;
        }
      }
      if (run) runs.push(run);
      for (const indices of runs) {
        const first = indices[0];
        pieces.push({
          ...line,
          points: line.points.slice(first, indices.at(-1) + 1),
          supports: indices.map((index) => index - first),
        });
      }
    }
    return pieces;
  }

  /** Land-use polygons clipped to the tile, so huge fields are drawn by whichever tiles are loaded. */
  areasInRect(rect) {
    const pieces = [];
    for (const area of this.featuresNear(this.mapAreas, rect)) {
      const box = this.localFeature(area);
      const ring = box.points.length > 1 &&
        box.points[0].x === box.points.at(-1).x && box.points[0].z === box.points.at(-1).z
        ? box.points.slice(0, -1)
        : box.points;
      const inside = box.minX >= rect.minX && box.maxX <= rect.maxX && box.minZ >= rect.minZ && box.maxZ <= rect.maxZ;
      const clipped = inside ? ring : clipRingToRect(ring, rect);
      if (clipped.length < 3) continue;
      const centerX = (box.minX + box.maxX) / 2;
      const centerZ = (box.minZ + box.maxZ) / 2;
      const ownsCenter = centerX >= rect.minX && centerX < rect.maxX && centerZ >= rect.minZ && centerZ < rect.maxZ;
      const toGeo = (point) => this.localToGeo(point.x, point.z);
      const holes = (area.holes ?? [])
        .map((hole) => {
          const localHole = hole.map((point) => this.geoToLocal(point.lon, point.lat));
          return (inside ? localHole : clipRingToRect(localHole, rect)).map(toGeo);
        })
        .filter((hole) => hole.length >= 3);
      pieces.push({
        ...area,
        points: [...clipped, clipped[0]].map(toGeo),
        holes,
        // Pitch markings are drawn once, by the tile that owns the pitch centre.
        sport: ownsCenter ? area.sport : null,
      });
    }
    return pieces;
  }

  /**
   * Builds everything that belongs to one tile into `this.scene` (a Group inside the worker).
   * Generated vegetation is restricted to the tile rectangle via `this.tileRect`, with seeds
   * derived from global feature indices so neighbouring tiles join seamlessly.
   */
  async buildTile(tile, tileX, tileZ) {
    const size = this.tileSize;
    const rect = { minX: tileX * size, maxX: (tileX + 1) * size, minZ: tileZ * size, maxZ: (tileZ + 1) * size };
    this.tileRect = rect;
    this.mapBuildings = [...(tile.buildings ?? []), ...(tile.obstacles ?? [])];
    try {
      const ways = this.linesInRect(this.mapWays, rect);
      const pois = tile.pois ?? [];
      this.addAreas(this.areasInRect(rect));
      this.addPaths(ways);
      this.addJunctions();
      this.asDetail(() => this.addRoadCurbs(ways));
      this.asDetail(() => this.addRoadMarkings(ways, pois));
      this.addLineFeatures(
        this.linesInRect(this.mapWaterways, rect),
        this.linesInRect(this.mapRailways, rect),
        this.linesInRect(this.mapBarriers, rect),
        this.powerLinesInRect(rect),
        ways
      );
      this.pendingShopSigns = [];
      this.addBuildings(tile.buildings ?? []);
      this.asDetail(() => this.addShopSigns(this.pendingShopSigns));
      this.addChurchTowers(tile.buildings ?? []);
      this.addCastleTowers(tile.buildings ?? []);
      this.asDetail(() => this.addGrass(this.mapAreas));
      await this.addTrees(tile.trees ?? [], this.mapAreas);
      await this.asDetail(() => this.addPointsOfInterest(pois));
    } finally {
      this.tileRect = null;
      this.pendingShopSigns = null;
    }
  }

  isInTile(x, z) {
    const rect = this.tileRect;
    return !rect || (x >= rect.minX && x < rect.maxX && z >= rect.minZ && z < rect.maxZ);
  }

  /** True when a bounding box (plus margin) overlaps the tile being built, or when not building a tile. */
  boxTouchesTile(minX, maxX, minZ, maxZ, margin = 0) {
    const rect = this.tileRect;
    return !rect || (maxX >= rect.minX - margin && minX <= rect.maxX + margin &&
      maxZ >= rect.minZ - margin && minZ <= rect.maxZ + margin);
  }

  getTexture(name) {
    return this.textures?.[name] ?? null;
  }

  createFieldTexture() {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Nie udało się utworzyć tekstury pola");
    context.fillStyle = "#f3efdc";
    context.fillRect(0, 0, canvas.width, canvas.height);
    // Furrows: alternating darker rows with a little per-row noise.
    for (let row = 0; row < canvas.height; row += 8) {
      context.fillStyle = `rgba(120,104,70,${0.16 + deterministicUnit(row + 5) * 0.08})`;
      context.fillRect(0, row, canvas.width, 3);
    }
    for (let index = 0; index < 900; index++) {
      const seed = index + 1;
      context.fillStyle = deterministicUnit(seed * 11) > 0.5 ? "rgba(140,150,90,.18)" : "rgba(110,95,60,.14)";
      context.fillRect(
        deterministicUnit(seed * 7) * canvas.width,
        deterministicUnit(seed * 13) * canvas.height,
        1 + deterministicUnit(seed * 17) * 2,
        1
      );
    }
    const texture = this.createRepeatingTexture(canvas);
    texture.repeat.set(1 / 9, 1 / 9);
    return texture;
  }

  createRepeatingTexture(canvas) {
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(0.45, 0.45);
    texture.anisotropy = 4;
    return texture;
  }

  geoToLocal(lon, lat) {
    const dx = (lon - this.origin.lon) * 111320 * Math.cos(this.origin.lat * Math.PI / 180);
    const dy = (lat - this.origin.lat) * 111320;
    return { x: dx, z: -dy };
  }

  localToGeo(x, z) {
    return {
      lon: this.origin.lon + x / (111320 * Math.cos(this.origin.lat * Math.PI / 180)),
      lat: this.origin.lat - z / 111320,
    };
  }

  prepareNamedPolygon(feature) {
    const points = feature.points.map((point) => this.geoToLocal(point.lon, point.lat));
    let signedArea = 0;
    for (let index = 0; index < points.length; index++) {
      const current = points[index];
      const next = points[(index + 1) % points.length];
      signedArea += current.x * next.z - next.x * current.z;
    }
    return { name: feature.name, points, area: Math.abs(signedArea) / 2 };
  }

  buildContextAreaGrid(areas) {
    const cellSize = 64;
    const grid = new Map();
    const addToGrid = (key, area) => {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(area);
    };

    for (const area of areas) {
      if (!OPEN_LANDSCAPE_AREA_KINDS.has(area.kind) || area.points.length < 3) continue;
      const points = area.points.map((point) => this.geoToLocal(point.lon, point.lat));
      const bounds = {
        minX: Math.min(...points.map((point) => point.x)),
        maxX: Math.max(...points.map((point) => point.x)),
        minZ: Math.min(...points.map((point) => point.z)),
        maxZ: Math.max(...points.map((point) => point.z)),
      };
      const entry = { kind: area.kind, points, ...bounds };
      const minCellX = Math.floor(bounds.minX / cellSize);
      const maxCellX = Math.floor(bounds.maxX / cellSize);
      const minCellZ = Math.floor(bounds.minZ / cellSize);
      const maxCellZ = Math.floor(bounds.maxZ / cellSize);
      for (let x = minCellX; x <= maxCellX; x++) {
        for (let z = minCellZ; z <= maxCellZ; z++) addToGrid(`${x}:${z}`, entry);
      }
    }

    this.contextAreaGrid = grid;
    this.contextAreaCellSize = cellSize;
  }

  isInsideContextArea(point, kinds = OPEN_LANDSCAPE_AREA_KINDS) {
    const z = Number.isFinite(point.z) ? point.z : point.y;
    const cellX = Math.floor(point.x / this.contextAreaCellSize);
    const cellZ = Math.floor(z / this.contextAreaCellSize);
    for (const area of this.contextAreaGrid.get(`${cellX}:${cellZ}`) ?? []) {
      if (!kinds.has(area.kind) ||
        point.x < area.minX || point.x > area.maxX ||
        z < area.minZ || z > area.maxZ) {
        continue;
      }
      if (pointInPolygon(point.x, z, area.points)) return true;
    }
    return false;
  }

  getNearbySegments(x, z, grid) {
    const cellX = Math.floor(x / this.driveableRoadGridSize);
    const cellZ = Math.floor(z / this.driveableRoadGridSize);
    const segments = new Set();
    for (let gridX = cellX - 1; gridX <= cellX + 1; gridX++) {
      for (let gridZ = cellZ - 1; gridZ <= cellZ + 1; gridZ++) {
        for (const segment of grid.get(`${gridX}:${gridZ}`) ?? []) {
          segments.add(segment);
        }
      }
    }
    return segments;
  }

  getNearbyDriveableRoadSegments(x, z) {
    return this.getNearbySegments(x, z, this.driveableRoadGrid);
  }

  getNearbyWalkableWaySegments(x, z) {
    return this.getNearbySegments(x, z, this.walkableWayGrid);
  }

  getNearestWaySegment(point, walkable, maxDistance) {
    const position = this.geoToLocal(point.lon, point.lat);
    const candidates = walkable
      ? this.getNearbyWalkableWaySegments(position.x, position.z)
      : this.getNearbyDriveableRoadSegments(position.x, position.z);
    const maxDistanceSquared = maxDistance * maxDistance;
    let nearest = null;
    for (const segment of candidates) {
      const dx = segment.b.x - segment.a.x;
      const dz = segment.b.y - segment.a.y;
      const lengthSquared = dx * dx + dz * dz;
      if (lengthSquared < 1e-6) continue;
      const t = THREE.MathUtils.clamp(
        ((position.x - segment.a.x) * dx + (position.z - segment.a.y) * dz) / lengthSquared,
        0,
        1
      );
      const closest = {
        x: segment.a.x + dx * t,
        z: segment.a.y + dz * t,
      };
      const distanceSquared = (position.x - closest.x) ** 2 + (position.z - closest.z) ** 2;
      if (distanceSquared > maxDistanceSquared ||
        (nearest && distanceSquared >= nearest.distanceSquared)) {
        continue;
      }
      const length = Math.sqrt(lengthSquared);
      nearest = {
        direction: new THREE.Vector2(dx / length, dz / length),
        closest,
        distanceSquared,
        width: segment.width,
      };
    }
    return nearest;
  }

  getLampArmAngle(point, nearest, seed) {
    if (!nearest) return deterministicUnit(seed) * Math.PI * 2;
    const position = this.geoToLocal(point.lon, point.lat);
    let towardWayX = nearest.closest.x - position.x;
    let towardWayZ = nearest.closest.z - position.z;
    const distance = Math.hypot(towardWayX, towardWayZ);
    if (distance < 0.25) {
      const side = deterministicUnit(seed) < 0.5 ? -1 : 1;
      towardWayX = -nearest.direction.y * side;
      towardWayZ = nearest.direction.x * side;
    }
    return Math.atan2(-towardWayZ, towardWayX);
  }

  /**
   * Whether dense grass may grow at (x, z): the topmost land use there is green (or there is
   * none, the ground plane being a lawn) and no road, sidewalk or path passes by.
   */
  isGrassAt(x, z, candidateAreas = null) {
    const cell = `${Math.floor(x / this.driveableRoadGridSize)}:${Math.floor(z / this.driveableRoadGridSize)}`;
    const clearOf = (segments, margin) => {
      for (const segment of segments ?? []) {
        const limit = segment.width / 2 + margin;
        if (distanceToSegmentSquared(x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }) < limit * limit) {
          return false;
        }
      }
      return true;
    };
    if (!clearOf(this.driveableRoadGrid?.get(cell), 2.4) || !clearOf(this.walkableWayGrid?.get(cell), 0.5)) return false;
    let top = null;
    const areas = candidateAreas ?? this.featuresNear(this.mapAreas ?? [], { minX: x, maxX: x, minZ: z, maxZ: z });
    for (const area of areas) {
      const rank = AREA_RANKS[area.kind] ?? 0;
      if (top && rank <= top.rank) continue;
      const feature = this.localFeature(area);
      if (x < feature.minX || x > feature.maxX || z < feature.minZ || z > feature.maxZ) continue;
      if (!pointInPolygon(x, z, feature.points)) continue;
      top = { kind: area.kind, rank };
    }
    return !top || GRASSY_AREA_KINDS.has(top.kind);
  }

  pointOverlapsDriveableRoad(point, extraWidth, {
    direction = null,
    ignoreWayId = null,
    ignoreWayIds = null,
    curbMode = false,
    clearance = 0,
  } = {}) {
    // Hot path (called for every 0.5 m of every curb and sidewalk): no allocations.
    const cellX = Math.floor(point.x / this.driveableRoadGridSize);
    const cellZ = Math.floor(point.y / this.driveableRoadGridSize);
    // Segments are registered in every cell they come within (width/2 + 2 m) of, so the own cell suffices
    // for the overlap radii used here (road half width + a few metres at most).
    for (const segment of this.driveableRoadGrid.get(`${cellX}:${cellZ}`) ?? []) {
      if (ignoreWayId !== null && segment.wayId === ignoreWayId) continue;
      if (ignoreWayIds?.includes(segment.wayId)) continue;
      const roadDirection = segment.direction;
      const parallel = direction && Math.abs(direction.x * roadDirection.x + direction.y * roadDirection.y) > 0.85;
      const roadHalfWidth = segment.width / 2;
      const overlapDistance = curbMode && parallel
        ? Math.max(0, roadHalfWidth - extraWidth - clearance)
        : roadHalfWidth + extraWidth + clearance;
      if (overlapDistance <= 0) continue;
      const ax = segment.a.x;
      const az = segment.a.y;
      const dx = segment.b.x - ax;
      const dz = segment.b.y - az;
      const lengthSquared = dx * dx + dz * dz;
      let t = lengthSquared === 0 ? 0 : ((point.x - ax) * dx + (point.y - az) * dz) / lengthSquared;
      // A carriageway ends square at its last node: kerbs only hide beside the segment, so the
      // end of a side road cannot reach across the road it joins (roundabouts, T-junctions).
      if (curbMode && (t < -0.02 || t > 1.02)) continue;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ox = point.x - (ax + t * dx);
      const oz = point.y - (az + t * dz);
      if (ox * ox + oz * oz < overlapDistance * overlapDistance) return true;
    }
    return false;
  }

  clipPolylineToDriveableRoads(points, extraWidth, options = {}) {
    const visiblePaths = [];
    let visiblePath = [];
    const { excludeAreaKinds, skipJunctions = false, ...roadOptions } = options;
    const flush = () => {
      if (visiblePath.length > 1) visiblePaths.push(visiblePath);
      visiblePath = [];
    };

    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const direction = b.clone().sub(a);
      const length = direction.length();
      if (length < 0.01) continue;
      direction.normalize();
      const steps = Math.max(1, Math.ceil(length / 0.5));
      for (let step = 0; step <= steps; step++) {
        const point = a.clone().lerp(b, step / steps);
        if ((excludeAreaKinds && this.isInsideContextArea(point, excludeAreaKinds)) ||
          this.pointOverlapsDriveableRoad(point, extraWidth, { ...roadOptions, direction }) ||
          (!skipJunctions && this.roadNetwork?.junctionAt(point.x, point.y, roadOptions.curbMode ? -0.6 : extraWidth))) {
          flush();
          continue;
        }
        if (visiblePath.length === 0 ||
          visiblePath[visiblePath.length - 1].distanceToSquared(point) > 0.001) {
          visiblePath.push(point);
        }
      }
    }
    flush();
    return visiblePaths;
  }

  /**
   * Spatial index of every road/path segment. With streaming it is built once from the whole
   * network (`initBase`), so geometry of one tile can still be clipped against roads of its neighbours.
   */
  buildWayGrids(ways) {
    const roadGrid = new Map();
    const walkableGrid = new Map();
    const gridSize = 64;
    this.driveableRoadGrid = roadGrid;
    this.walkableWayGrid = walkableGrid;
    this.driveableRoadGridSize = gridSize;
    const addToGrid = (grid, key, segment) => {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(segment);
    };
    for (const way of ways) {
      const isWalkable = WALKABLE_WAY_TYPES.has(way.type);
      if ((!isWalkable && NON_DRIVEABLE_WAY_TYPES.has(way.type)) || way.points.length < 2) continue;
      const points = way.points.map((point) => {
        const local = this.geoToLocal(point.lon, point.lat);
        return new THREE.Vector2(local.x, local.z);
      });
      const radius = (way.width ?? 4) / 2 + 3; // must exceed the largest overlap margin used by pointOverlapsDriveableRoad
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const segment = {
          a,
          b,
          direction: b.clone().sub(a).normalize(),
          width: way.width ?? 4,
          wayId: way.id,
          type: way.type,
          name: way.name ?? null,
          ref: way.ref ?? null,
          maxspeed: way.maxspeed ?? DEFAULT_SPEED_LIMITS[way.type] ?? null,
        };
        const minCellX = Math.floor((Math.min(a.x, b.x) - radius) / gridSize);
        const maxCellX = Math.floor((Math.max(a.x, b.x) + radius) / gridSize);
        const minCellZ = Math.floor((Math.min(a.y, b.y) - radius) / gridSize);
        const maxCellZ = Math.floor((Math.max(a.y, b.y) + radius) / gridSize);
        for (let x = minCellX; x <= maxCellX; x++) {
          for (let z = minCellZ; z <= maxCellZ; z++) {
            addToGrid(isWalkable ? walkableGrid : roadGrid, `${x}:${z}`, segment);
          }
        }
      }
    }
  }

  buildRoadNetwork(ways) {
    this.roadNetwork = buildRoadNetwork(
      ways,
      (lon, lat) => this.geoToLocal(lon, lat),
      (type) => !NON_DRIVEABLE_WAY_TYPES.has(type)
    );
  }

  /**
   * How a driveable piece joins its neighbours: per-point carriageway widths (eased towards the
   * width of the road it continues into) and the points just beyond each end, so the strip's
   * end is mitred like an inner corner instead of being cut square.
   */
  roadJoin(way, points) {
    const network = this.roadNetwork;
    const own = way.width ?? 4;
    if (!network || NON_DRIVEABLE_WAY_TYPES.has(way.type) || points.length < 2) {
      return { widths: new Array(points.length).fill(own), before: null, after: null, continuedBy: [] };
    }
    const continuedBy = [];
    const beyond = (endIndex, innerIndex) => {
      const end = points[endIndex];
      const inner = points[innerIndex];
      const dx = inner.x - end.x;
      const dz = inner.y - end.y;
      const length = Math.hypot(dx, dz);
      if (length < 1e-3) return null;
      const arm = network.continuation(way.points[endIndex], { x: dx / length, z: dz / length });
      if (arm && arm.way.id !== way.id) continuedBy.push(arm.way.id);
      return arm ? new THREE.Vector2(arm.next.x, arm.next.z) : null;
    };
    return {
      widths: network.widthProfile(way, points.length, way.pieceStart ?? 0),
      before: beyond(0, 1),
      after: beyond(points.length - 1, points.length - 2),
      continuedBy,
    };
  }

  addPaths(ways) {
    if (!this.wayGridsLocked) {
      this.buildWayGrids(ways);
      this.buildRoadNetwork(ways);
    }
    const geometries = new Map();

    const offsetSidewalkFromRoad = (points, width, wayId) => points.map((point, index) => {
      const previous = points[Math.max(0, index - 1)];
      const next = points[Math.min(points.length - 1, index + 1)];
      const direction = next.clone().sub(previous).normalize();
      const fallbackSide = deterministicUnit(Number(wayId) || 1) < 0.5 ? -1 : 1;
      let nearest = null;
      for (const segment of this.getNearbyDriveableRoadSegments(point.x, point.y)) {
        const roadDirection = segment.b.clone().sub(segment.a).normalize();
        if (Math.abs(direction.dot(roadDirection)) < 0.82) continue;
        const distanceSquared = distanceToSegmentSquared(
          point.x,
          point.y,
          { x: segment.a.x, z: segment.a.y },
          { x: segment.b.x, z: segment.b.y }
        );
        if (!nearest || distanceSquared < nearest.distanceSquared) {
          const dx = segment.b.x - segment.a.x;
          const dz = segment.b.y - segment.a.y;
          const lengthSquared = dx * dx + dz * dz;
          const t = lengthSquared === 0
            ? 0
            : THREE.MathUtils.clamp(
                ((point.x - segment.a.x) * dx + (point.y - segment.a.y) * dz) / lengthSquared,
                0,
                1
              );
          nearest = {
            segment,
            distanceSquared,
            x: segment.a.x + dx * t,
            z: segment.a.y + dz * t,
            roadDirection,
          };
          }
      }
      if (!nearest) return point;
      const targetDistance = nearest.segment.width / 2 + width / 2 + 0.3;
      const distance = Math.sqrt(nearest.distanceSquared);
      if (distance >= targetDistance) return point;
      let awayX = point.x - nearest.x;
      let awayZ = point.y - nearest.z;
      if (distance < 1e-4) {
        const normal = direction.lengthSq() > 0
          ? new THREE.Vector2(-direction.y, direction.x)
          : new THREE.Vector2(-nearest.roadDirection.y, nearest.roadDirection.x);
        awayX = normal.x * fallbackSide;
        awayZ = normal.y * fallbackSide;
      } else {
        awayX /= distance;
        awayZ /= distance;
      }
      const push = targetDistance - distance;
      return point.clone().add(new THREE.Vector2(awayX, awayZ).multiplyScalar(push));
    });

    for (const way of ways) {
      const points = way.points.filter((point) =>
        Number.isFinite(point.lon) && Number.isFinite(point.lat)
      ).map((point) => {
        const p = this.geoToLocal(point.lon, point.lat);
        return new THREE.Vector2(p.x, p.z);
      });
      if (points.length < 2) continue;
      const style = this.roadStyle(way.type);
      const isWalkable = WALKABLE_WAY_TYPES.has(way.type);
      const isSidewalk = way.type === "footway" || way.type === "pedestrian";
      const surface = String(way.surface ?? "").toLowerCase();
      const surfaceColor = ROAD_SURFACES[surface];
      const color = isWalkable && ["paving_stones", "concrete"].includes(surface)
        ? 0xb6b0a2
        : surfaceColor ?? style.color;
      const textureSet = !isWalkable
        ? "road"
        : isSidewalk || PAVED_SURFACES.has(surface) ? "paving" : null;
      const key = `${style.key}:${isSidewalk ? "sidewalk" : isWalkable ? "walkway" : "road"}:${color}:${textureSet}`;
      const rank = isWalkable ? Math.max(style.rank, WALKWAY_RENDER_ORDER) : style.rank;
      const baseWidth = way.width ?? (isWalkable ? 1.8 : 4);

      const pathRuns = [];
      if (isWalkable) {
        let run = [];
        let runMode = null;
        const flushRun = () => {
          if (run.length > 1) {
            pathRuns.push({
              points: run,
              raised: runMode === "raised",
              inContextArea: runMode === "area",
            });
          }
          run = [];
        };
        for (let index = 1; index < points.length; index++) {
          const a = points[index - 1];
          const b = points[index];
          const length = a.distanceTo(b);
          if (length < 0.01) continue;
          const steps = Math.max(1, Math.ceil(length / 1.5));
          for (let step = 0; step < steps; step++) {
            const start = a.clone().lerp(b, step / steps);
            const end = a.clone().lerp(b, (step + 1) / steps);
            const inContextArea = this.isInsideContextArea(start.clone().lerp(end, 0.5));
            const segmentMode = inContextArea ? "area" : isSidewalk ? "raised" : "ground";
            if (runMode !== null && runMode !== segmentMode) flushRun();
            runMode = segmentMode;
            if (run.length === 0) run.push(start);
            else if (run[run.length - 1].distanceToSquared(start) > 0.001) run.push(start);
            run.push(end);
          }
        }
        flushRun();
      } else {
        pathRuns.push({ points, raised: false, inContextArea: false, join: this.roadJoin(way, points) });
      }

      for (const pathRun of pathRuns) {
        const center = pointsCenter(pathRun.points);
        const geometryKey = `${pathRun.raised ? `${key}:raised` : key}@${chunkKeyFor(center.x, center.z)}`;
        if (!geometries.has(geometryKey)) {
          geometries.set(geometryKey, { color, rank, textureSet, raised: pathRun.raised, parts: [] });
        }
        const pathPoints = pathRun.raised
          ? offsetSidewalkFromRoad(pathRun.points, baseWidth, way.id)
          : pathRun.points;
        const width = pathRun.inContextArea ? Math.max(baseWidth, 2.4) : baseWidth;
        const visiblePaths = isSidewalk
          ? this.clipPolylineToDriveableRoads(pathPoints, width / 2, { clearance: 0.2 })
          : [pathPoints];
        for (const visiblePath of visiblePaths) {
          const geometry = this.makeRoadStrip(
            visiblePath,
            width,
            pathRun.raised ? 0.25 : pathRun.inContextArea ? 0.16 : style.y,
            pathRun.raised ? 0.08 : 0,
            0.6,
            pathRun.join ?? {}
          );
          if (geometry) geometries.get(geometryKey).parts.push(geometry);
        }
      }
    }

    for (const { color, rank, textureSet, raised, parts } of geometries.values()) {
      if (parts.length === 0) continue;
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const material = new THREE.MeshStandardMaterial({
        color,
        ...(textureSet ? this.textureSet(textureSet) : {}),
        roughness: textureSet ? 1 : 0.94,
        side: THREE.DoubleSide,
      });
      material.normalScale.set(0.8, 0.8);
      material.userData.shader = "wet";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      // Raised sidewalks are real 3D slabs with kerb faces; flat strips are ground layers.
      if (!raised) makeGroundLayer(mesh, GROUND_ORDER.road + rank);
      this.scene.add(mesh);
    }
  }

  /**
   * Junction surfaces: each crossing is filled with one polygon in the colour of its most
   * important road, with rounded corners, so the strips of the meeting roads no longer show
   * their square ends, overlaps and colour seams.
   */
  addJunctions() {
    const groups = new Map();
    for (const junction of this.roadNetwork?.junctions ?? []) {
      if (!this.isInTile(junction.x, junction.z)) continue;
      const style = this.roadStyle(junction.top.type);
      const color = ROAD_SURFACES[String(junction.top.surface ?? "").toLowerCase()] ?? style.color;
      const contour = junction.outline.map((point) => new THREE.Vector2(point.x, point.z));
      const triangles = THREE.ShapeUtils.triangulateShape(contour, []);
      if (!triangles.length) continue;
      const positions = [];
      const uvs = [];
      for (const point of contour) {
        positions.push(point.x, style.y, point.y);
        uvs.push(point.x / 5, point.y / 5);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setIndex(triangles.flat());
      geometry.computeVertexNormals();
      const key = `${color}@${chunkKeyFor(junction.x, junction.z)}`;
      if (!groups.has(key)) groups.set(key, { color, parts: [] });
      groups.get(key).parts.push(geometry);
    }
    for (const { color, parts } of groups.values()) {
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const material = new THREE.MeshStandardMaterial({
        color,
        ...this.textureSet("road"),
        roughness: 1,
        side: THREE.DoubleSide,
      });
      material.normalScale.set(0.8, 0.8);
      material.userData.shader = "wet";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      // Above every road strip, below markings.
      makeGroundLayer(mesh, GROUND_ORDER.road + ROAD_STYLES.major.rank + 0.5);
      this.scene.add(mesh);
    }
  }

  addRoadCurbs(ways) {
    const geometries = new Map();
    const curbWidth = 0.14;
    const curbHeight = 0.09;
    for (const way of ways) {
      if (NON_DRIVEABLE_WAY_TYPES.has(way.type) || way.points.length < 2) continue;
      if (["motorway", "motorway_link"].includes(way.type) || (way.width ?? 4) > 18) continue;
      const points = way.points.map((point) => {
        const local = this.geoToLocal(point.lon, point.lat);
        return new THREE.Vector2(local.x, local.z);
      });
      const style = this.roadStyle(way.type);
      const join = this.roadJoin(way, points);
      for (const side of [-1, 1]) {
        const edge = offsetPolyline(
          points,
          join.widths.map((width) => side * (width / 2 + curbWidth / 2)),
          join.before,
          join.after
        );
        const visiblePaths = this.clipPolylineToDriveableRoads(edge, curbWidth / 2, {
          ignoreWayId: way.id,
          // The road this one continues into is the same carriageway (e.g. roundabout pieces).
          ignoreWayIds: join.continuedBy,
          curbMode: true,
          clearance: 0.25,
          excludeAreaKinds: OPEN_LANDSCAPE_AREA_KINDS,
        });
        for (const visiblePath of visiblePaths) {
          const geometry = this.makeRoadStrip(visiblePath, curbWidth, style.y + curbHeight, curbHeight);
          if (!geometry) continue;
          const center = pointsCenter(visiblePath);
          const key = chunkKeyFor(center.x, center.z);
          if (!geometries.has(key)) geometries.set(key, []);
          geometries.get(key).push(geometry);
        }
      }
    }

    // Rounded kerbs around junction corners (the straight road kerbs stop where they begin).
    for (const junction of this.roadNetwork?.junctions ?? []) {
      if (!this.isInTile(junction.x, junction.z)) continue;
      const style = this.roadStyle(junction.top.type);
      for (const curb of junction.curbs) {
        if (curb.ways.some((way) => ["motorway", "motorway_link"].includes(way.type) || (way.width ?? 4) > 18)) continue;
        // A corner whose arc runs over another carriageway (median gaps of dual carriageways,
        // neighbouring junctions) keeps only the parts that are really at the roadside.
        const visiblePaths = this.clipPolylineToDriveableRoads(
          curb.points.map((point) => new THREE.Vector2(point.x, point.z)),
          curbWidth / 2,
          {
            ignoreWayIds: curb.ways.map((way) => way.id),
            clearance: 0.1,
            skipJunctions: true,
            excludeAreaKinds: OPEN_LANDSCAPE_AREA_KINDS,
          }
        );
        for (const visiblePath of visiblePaths) {
          const geometry = this.makeRoadStrip(visiblePath, curbWidth, style.y + curbHeight, curbHeight);
          if (!geometry) continue;
          const key = chunkKeyFor(junction.x, junction.z);
          if (!geometries.has(key)) geometries.set(key, []);
          geometries.get(key).push(geometry);
        }
      }
    }

    for (const parts of geometries.values()) {
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
        color: 0xb6b1a3,
        roughness: 0.92,
        side: THREE.DoubleSide,
      }));
      mesh.receiveShadow = true;
      mesh.renderOrder = 8;
      this.scene.add(mesh);
    }
  }

  addRoadMarkings(ways, pois) {
    const positions = [];
    const indices = [];
    const driveable = ways.filter((way) =>
      way.points.length > 1 &&
      !["footway", "pedestrian", "cycleway", "steps", "path", "track", "bridleway", "corridor"].includes(way.type)
    );
    const footwayTypes = new Set(["footway", "pedestrian"]);

    this.addLaneMarkings(driveable, positions, indices);
    this.addTrafficControlMarkings(pois, positions, indices);

    for (const crossing of pois.filter((poi) => poi.kind === "crossing")) {
      const point = this.geoToLocal(crossing.lon, crossing.lat);
      // Candidate segments come from the spatial grids built in addPaths (±1 cell = 64 m),
      // which covers every distance threshold used below.
      const toLocalSegment = (segment) => ({
        a: { x: segment.a.x, z: segment.a.y },
        b: { x: segment.b.x, z: segment.b.y },
        way: segment,
      });
      const nearbyRoads = [...this.getNearbyDriveableRoadSegments(point.x, point.z)].map(toLocalSegment);
      let nearest = null;
      let nearestFootway = null;
      for (const segment of this.getNearbyWalkableWaySegments(point.x, point.z)) {
        if (!footwayTypes.has(segment.type)) continue;
        const local = toLocalSegment(segment);
        const distanceSquared = distanceToSegmentSquared(point.x, point.z, local.a, local.b);
        if (!nearestFootway || distanceSquared < nearestFootway.distanceSquared) {
          nearestFootway = { ...local, distanceSquared };
        }
      }

      for (const segment of nearbyRoads) {
        const distanceSquared = distanceToSegmentSquared(point.x, point.z, segment.a, segment.b);
        if (!nearest || distanceSquared < nearest.distanceSquared) {
          nearest = { ...segment, distanceSquared };
        }
      }

      if (nearest && nearestFootway && nearestFootway.distanceSquared <= 4) {
        const footDx = nearestFootway.b.x - nearestFootway.a.x;
        const footDz = nearestFootway.b.z - nearestFootway.a.z;
        const footLength = Math.hypot(footDx, footDz);
        const nearestDx = nearest.b.x - nearest.a.x;
        const nearestDz = nearest.b.z - nearest.a.z;
        const nearestLength = Math.hypot(nearestDx, nearestDz);
        const nearestAlignment = nearestLength > 0 && footLength > 0
          ? Math.abs((nearestDx * footDx + nearestDz * footDz) / (nearestLength * footLength))
          : 1;
        if (nearestAlignment >= 0.25 && footLength > 0) {
          let perpendicularRoad = null;
          for (const { a, b, way } of nearbyRoads) {
            const dx = b.x - a.x;
            const dz = b.z - a.z;
            const length = Math.hypot(dx, dz);
            if (length < 0.1 ||
              Math.abs((dx * footDx + dz * footDz) / (length * footLength)) >= 0.25) {
              continue;
            }
            const distanceSquared = distanceToSegmentSquared(point.x, point.z, a, b);
            if (distanceSquared > 100 ||
              (perpendicularRoad && distanceSquared >= perpendicularRoad.distanceSquared)) {
              continue;
            }
            perpendicularRoad = { a, b, way, distanceSquared };
          }
          if (perpendicularRoad) nearest = perpendicularRoad;
        }
      }

      if (!nearest || nearest.distanceSquared > 100) continue;
      const dx = nearest.b.x - nearest.a.x;
      const dz = nearest.b.z - nearest.a.z;
      const length = Math.hypot(dx, dz);
      if (length < 0.1) continue;
      const t = THREE.MathUtils.clamp(
        ((point.x - nearest.a.x) * dx + (point.z - nearest.a.z) * dz) / (length * length),
        0,
        1
      );
      const center = { x: nearest.a.x + dx * t, z: nearest.a.z + dz * t };
      // Zebra (P-10): 0.5 m bars running along the traffic direction, repeated every
      // 1 m across the carriageway; crossing depth 4 m on wide roads, 3 m otherwise.
      const roadWidth = nearest.way.width ?? 4;
      const across = Math.min(Math.max(roadWidth - 0.6, 2.5), 12);
      const halfDepth = roadWidth >= 7 ? 2 : 1.5;
      const y = this.roadStyle(nearest.way.type).y + 0.035;
      const alongX = dx / length;
      const alongZ = dz / length;
      const barCount = Math.max(2, Math.floor((across + 0.5) / 1));
      const firstOffset = -((barCount - 1) * 1) / 2;
      for (let bar = 0; bar < barCount; bar++) {
        const offset = firstOffset + bar;
        const cx = center.x - alongZ * offset;
        const cz = center.z + alongX * offset;
        appendStrip(
          positions,
          indices,
          { x: cx - alongX * halfDepth, z: cz - alongZ * halfDepth },
          { x: cx + alongX * halfDepth, z: cz + alongZ * halfDepth },
          0.5,
          y
        );
      }
    }

    if (!indices.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const markings = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: 0xd8d5c7,
      roughness: 0.9,
      side: THREE.DoubleSide,
    }));
    markings.receiveShadow = true;
    makeGroundLayer(markings, GROUND_ORDER.marking);
    this.scene.add(markings);
  }

  /** True when (x, z) lies on a carriageway other than `wayId`, i.e. inside a junction. */
  onOtherRoad(x, z, wayId, margin = 0.8) {
    for (const segment of this.getNearbyDriveableRoadSegments(x, z)) {
      if (segment.wayId === wayId) continue;
      const radius = (segment.width ?? 4) / 2 + margin;
      const a = { x: segment.a.x, z: segment.a.y };
      const b = { x: segment.b.x, z: segment.b.y };
      if (distanceToSegmentSquared(x, z, a, b) < radius * radius) return true;
    }
    return false;
  }

  /**
   * Lane markings driven by OSM `lanes`: dashed centre line on two-way roads (P-1), dashed
   * lane dividers inside each direction, and turn arrows (P-8) from `turn:lanes*` painted
   * before the end of the way. Dashes are left out inside junctions.
   */
  addLaneMarkings(ways, positions, indices) {
    const majorTypes = new Set([
      "primary", "primary_link", "secondary", "secondary_link", "trunk", "trunk_link", "tertiary",
    ]);
    for (const way of ways) {
      const width = way.width ?? 0;
      const lanes = way.lanes ?? (majorTypes.has(way.type) && width >= 6 ? 2 : 0);
      if (lanes < 2 || width < 5.5 || ["service", "living_street", "track"].includes(way.type)) continue;
      const offsets = [];
      if (way.oneway) {
        for (let lane = 1; lane < lanes; lane++) offsets.push(-width / 2 + (lane * width) / lanes);
      } else {
        offsets.push(0);
        const perSide = Math.floor(lanes / 2);
        for (let lane = 1; lane < perSide; lane++) {
          const offset = (lane * width) / 2 / perSide;
          offsets.push(offset, -offset);
        }
      }
      const points = this.localFeature(way).points;
      const y = this.roadStyle(way.type).y + 0.025;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const length = Math.hypot(dx, dz);
        if (length < 0.5) continue;
        const nx = -dz / length;
        const nz = dx / length;
        for (let start = 1.5; start < length; start += 10) {
          const end = Math.min(start + 4, length);
          const midX = a.x + (dx * (start + end)) / 2 / length;
          const midZ = a.z + (dz * (start + end)) / 2 / length;
          if (this.onOtherRoad(midX, midZ, way.id)) continue;
          for (const offset of offsets) {
            appendStrip(
              positions,
              indices,
              { x: a.x + (dx * start) / length + nx * offset, z: a.z + (dz * start) / length + nz * offset },
              { x: a.x + (dx * end) / length + nx * offset, z: a.z + (dz * end) / length + nz * offset },
              0.12,
              y
            );
          }
        }
      }
    }

    // Arrows need the whole way (tiles only hold pieces), so they come from the global list.
    const fullWays = this.tileRect ? this.featuresNear(this.mapWays ?? [], this.tileRect, 1) : ways;
    for (const way of fullWays) {
      const width = way.width ?? 6;
      const points = this.localFeature(way).points;
      const runs = [];
      if (way.oneway && way.turnLanes) runs.push({ spec: way.turnLanes, points, left: -width / 2, right: width / 2 });
      if (!way.oneway && way.turnLanesForward) {
        runs.push({ spec: way.turnLanesForward, points, left: 0, right: width / 2 });
      }
      if (!way.oneway && way.turnLanesBackward) {
        runs.push({ spec: way.turnLanesBackward, points: [...points].reverse(), left: 0, right: width / 2 });
      }
      const y = this.roadStyle(way.type).y + 0.025;
      for (const run of runs) {
        const lanes = run.spec.split("|");
        const laneWidth = (run.right - run.left) / lanes.length;
        for (const distance of [9, 30]) {
          const at = pointBeforeEnd(run.points, distance);
          if (!at) continue;
          lanes.forEach((spec, lane) => {
            const across = run.left + (lane + 0.5) * laneWidth;
            const x = at.x - at.dz * across;
            const z = at.z + at.dx * across;
            if (this.isInTile(x, z)) appendTurnArrow(positions, indices, { x, z }, at.dx, at.dz, spec, y);
          });
        }
      }
    }
  }

  /** Stop lines (P-12/P-14) and give-way "shark teeth" (P-13) across the approach lanes. */
  addTrafficControlMarkings(pois, positions, indices) {
    for (const poi of pois) {
      if (!poi.approaches) continue;
      const node = this.geoToLocal(poi.lon, poi.lat);
      for (const approach of poi.approaches) {
        const { dx, dz } = approach;
        const width = approach.width ?? 6;
        const cx = node.x - dx * (approach.back + 0.3);
        const cz = node.z - dz * (approach.back + 0.3);
        if (!this.isInTile(cx, cz)) continue;
        const nearest = this.getNearbyDriveableRoadSegments(cx, cz).values().next().value;
        const y = this.roadStyle(nearest?.type ?? "residential").y + 0.03;
        const from = approach.oneway ? -width / 2 + 0.25 : 0.2;
        const to = width / 2 - 0.25;
        const across = (offset) => ({ x: cx - dz * offset, z: cz + dx * offset });
        if (poi.kind === "give_way") {
          for (let offset = from + 0.3; offset <= to - 0.25; offset += 0.85) {
            const tip = across(offset);
            appendTriangle(
              positions,
              indices,
              across(offset - 0.25),
              across(offset + 0.25),
              { x: tip.x - dx * 0.6, z: tip.z - dz * 0.6 },
              y
            );
          }
        } else {
          appendStrip(positions, indices, across(from), across(to), poi.kind === "stop" ? 0.5 : 0.4, y);
        }
      }
    }
  }

  roadStyle(type) {
    if (["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link"].includes(type)) {
      return { key: "major", ...ROAD_STYLES.major };
    }
    if (["secondary", "secondary_link", "tertiary", "tertiary_link"].includes(type)) {
      return { key: "arterial", ...ROAD_STYLES.arterial };
    }
    if (["residential", "living_street", "unclassified", "road"].includes(type)) {
      return { key: "local", ...ROAD_STYLES.local };
    }
    if (["service", "track", "construction"].includes(type)) {
      return { key: "service", ...ROAD_STYLES.service };
    }
    if (type === "pedestrian") return { key: "pedestrian", ...ROAD_STYLES.pedestrian };
    return { key: "path", ...ROAD_STYLES.path };
  }

  /**
   * Flat strip (or a raised slab with side faces when `curbHeight` > 0) along a polyline.
   * `widths` gives a width per input point (tapers), `before`/`after` the points beyond the
   * ends so the end edges are mitred into the neighbouring strip.
   */
  makeRoadStrip(points, width, elevation = 0.1, curbHeight = 0, minWidth = 0.6, { widths = null, before: startNeighbour = null, after: endNeighbour = null } = {}) {
    const kept = [];
    points.forEach((point, index) => {
      if (index === 0 || point.distanceToSquared(points[index - 1]) > 0.01) kept.push(index);
    });
    const clean = kept.map((index) => points[index]);
    if (clean.length < 2) return null;
    const vertices = [];
    const uvs = [];
    const indices = [];
    const vertexStride = curbHeight > 0 ? 4 : 2;
    let distanceAlong = 0;
    for (let i = 0; i < clean.length; i++) {
      const halfWidth = Math.max(widths ? widths[kept[i]] ?? width : width, minWidth) / 2;
      const previous = i === 0 ? startNeighbour ?? clean[0] : clean[i - 1];
      const current = clean[i];
      const next = i === clean.length - 1 ? endNeighbour ?? current : clean[i + 1];
      if (i > 0) distanceAlong += current.distanceTo(previous);
      const before = current.clone().sub(previous);
      const after = next.clone().sub(current);
      if (before.lengthSq() === 0) before.copy(after);
      if (after.lengthSq() === 0) after.copy(before);
      before.normalize();
      after.normalize();

      const beforeNormal = new THREE.Vector2(-before.y, before.x);
      const afterNormal = new THREE.Vector2(-after.y, after.x);
      const miter = beforeNormal.clone().add(afterNormal);
      if (miter.lengthSq() < 1e-6) miter.copy(afterNormal);
      miter.normalize();
      const denominator = Math.max(Math.abs(miter.dot(afterNormal)), 0.35);
      const miterLength = Math.min(halfWidth / denominator, halfWidth * 3);
      const offsetX = miter.x * miterLength;
      const offsetZ = miter.y * miterLength;
      vertices.push(current.x + offsetX, elevation, current.y + offsetZ);
      vertices.push(current.x - offsetX, elevation, current.y - offsetZ);
      const u = distanceAlong / 5;
      const v = (halfWidth * 2) / 5;
      uvs.push(u, 0, u, v);
      if (curbHeight > 0) {
        vertices.push(current.x + offsetX, elevation - curbHeight, current.y + offsetZ);
        vertices.push(current.x - offsetX, elevation - curbHeight, current.y - offsetZ);
        uvs.push(u, 0, u, v);
      }
      if (i > 0) {
        const n = i * vertexStride;
        const previous = n - vertexStride;
        indices.push(previous, n, previous + 1, n, n + 1, previous + 1);
        if (curbHeight > 0) {
          indices.push(
            previous, n, previous + 2,
            n, n + 2, previous + 2,
            previous + 1, previous + 3, n + 1,
            n + 1, previous + 3, n + 3
          );
        }
      }
    }
    if (curbHeight > 0) {
      const last = (clean.length - 1) * vertexStride;
      indices.push(
        0, 1, 2, 1, 3, 2,
        last, last + 2, last + 1,
        last + 1, last + 2, last + 3
      );
    }
    let geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    if (curbHeight > 0) {
      const flatGeometry = geometry.toNonIndexed();
      geometry.dispose();
      geometry = flatGeometry;
    }
    geometry.computeVertexNormals();
    return geometry;
  }

  /** Builds a THREE.Shape from local points, punching out OSM multipolygon inner rings. */
  createShapeWithHoles(points, holes = []) {
    const shape = new THREE.Shape();
    shape.moveTo(points[0].x, points[0].z);
    for (let i = 1; i < points.length; i++) shape.lineTo(points[i].x, points[i].z);
    shape.closePath();
    for (const hole of holes ?? []) {
      if (hole.length < 4) continue;
      const path = new THREE.Path();
      hole.forEach((point, index) => {
        const local = this.geoToLocal(point.lon, point.lat);
        if (index === 0) path.moveTo(local.x, local.z);
        else path.lineTo(local.x, local.z);
      });
      path.closePath();
      shape.holes.push(path);
    }
    return shape;
  }

  addAreas(areas) {
    const geometries = new Map();
    const sportDetails = [];
    for (const area of areas) {
      const color = AREA_COLORS[area.kind];
      if (color === undefined || area.points.length < 4) continue;
      const points = area.points.map((point) => this.geoToLocal(point.lon, point.lat));
      const center = pointsCenter(points);
      const key = `${area.kind}@${chunkKeyFor(center.x, center.z)}`;
      const geometry = new THREE.ShapeGeometry(this.createShapeWithHoles(points, area.holes));
      geometry.rotateX(Math.PI / 2);
      geometry.translate(0, 0.018, 0);
      if (!geometries.has(key)) geometries.set(key, { kind: area.kind, parts: [] });
      geometries.get(key).parts.push(geometry);
      if (area.sport) {
        sportDetails.push({ sport: area.sport.toLowerCase(), points, center, lit: area.lit === "yes" });
      }
    }

    for (const { kind, parts } of geometries.values()) {
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const rank = AREA_RANKS[kind] ?? 1;
      const lawn = TEXTURED_AREA_KINDS.has(kind);
      const material = new THREE.MeshStandardMaterial({
        color: lawn ? LAWN_TINTS[kind] ?? 0xffffff : AREA_COLORS[kind],
        ...(lawn ? this.textureSet("lawn") : { map: kind === "farmland" ? this.fieldTexture : null }),
        roughness: 1,
        side: THREE.DoubleSide,
      });
      if (lawn) material.userData.shader = "ground";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, (kind === "water" ? GROUND_ORDER.water : GROUND_ORDER.area) + rank);
      this.scene.add(mesh);
    }
    this.addSportDetails(sportDetails);
  }

  addSportDetails(sports) {
    const linePositions = [];
    const lineIndices = [];
    for (const sportArea of sports) {
      const points = sportArea.points;
      if (points.length < 3) continue;
      const center = sportArea.center;
      const isTennis = sportArea.sport.includes("tennis");
      const isSoccer = sportArea.sport.includes("soccer") || sportArea.sport.includes("football");
      const isBasketball = sportArea.sport.includes("basketball");
      if (!isTennis && !isSoccer && !isBasketball) continue;

      let a = points[0];
      let b = points[0];
      let longest = 0;
      for (let i = 0; i < points.length; i++) {
        const start = points[i];
        const end = points[(i + 1) % points.length];
        const length = Math.hypot(end.x - start.x, end.z - start.z);
        if (length > longest) {
          longest = length;
          a = start;
          b = end;
        }
      }
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length = Math.hypot(dx, dz);
      if (length < 4) continue;
      const nx = -dz / length;
      const nz = dx / length;
      const color = isSoccer ? 0xf1f1df : 0xf2ead2;
      const stripeWidth = isSoccer ? 0.12 : 0.09;
      const across = isTennis ? 10.5 : isBasketball ? 8 : 2;
      appendStrip(
        linePositions,
        lineIndices,
        { x: center.x - nx * across / 2, z: center.z - nz * across / 2 },
        { x: center.x + nx * across / 2, z: center.z + nz * across / 2 },
        stripeWidth,
        0.075
      );
      if (isTennis) {
        for (const side of [-1, 1]) {
          appendStrip(
            linePositions,
            lineIndices,
            { x: center.x + dx / length * side * longest * 0.42 - nx * across / 2, z: center.z + dz / length * side * longest * 0.42 - nz * across / 2 },
            { x: center.x + dx / length * side * longest * 0.42 + nx * across / 2, z: center.z + dz / length * side * longest * 0.42 + nz * across / 2 },
            0.09,
            0.075
          );
        }
      }
    }
    if (!lineIndices.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(linePositions, 3));
    geometry.setIndex(lineIndices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshStandardMaterial({ color: 0xf2ead2, roughness: 0.88 })
    );
    mesh.receiveShadow = true;
    makeGroundLayer(mesh, GROUND_ORDER.sport);
    this.scene.add(mesh);
  }

  addBuildings(buildings) {
    const chunks = new Map();
    for (const building of buildings) {
      if (building.points.length < 4) continue;
      const footprint = building.points.map((point) => this.geoToLocal(point.lon, point.lat));
      const shape = this.createShapeWithHoles(footprint, building.holes);
      if (footprint.length > 1) {
        const first = footprint[0];
        const last = footprint[footprint.length - 1];
        if (Math.hypot(first.x - last.x, first.z - last.z) < 0.1) footprint.pop();
      }
      if (footprint.length < 3) continue;
      const center = pointsCenter(footprint);
      const chunkKey = chunkKeyFor(center.x, center.z);
      if (!chunks.has(chunkKey)) {
        chunks.set(chunkKey, {
          buildings: [], roofs: [], gables: [], doors: [], chimneys: [], details: [], rooftop: [],
        });
      }
      const chunk = chunks.get(chunkKey);
      const kind = building.kind ?? "yes";
      const color = this.buildingColorVariant(building.color ?? 0xc0a68d, building.id ?? 1);
      const id = building.id ?? 1;
      const massing = this.buildingMassing(building, kind, footprint);
      const geometry = this.buildWallGeometry(footprint, { ...building, parapet: massing.parapet }, color, kind);
      if (!geometry) continue;
      chunk.buildings.push(geometry);

      let doorEdgeIndex = -1;
      if (building.shop) {
        let longestEdge = null;
        for (let edge = 0; edge < footprint.length; edge++) {
          const a = footprint[edge];
          const b = footprint[(edge + 1) % footprint.length];
          const length = Math.hypot(b.x - a.x, b.z - a.z);
          if (!longestEdge || length > longestEdge.length) longestEdge = { a, b, length, edge };
        }
        if (longestEdge && longestEdge.length > 4) {
          const dx = longestEdge.b.x - longestEdge.a.x;
          const dz = longestEdge.b.z - longestEdge.a.z;
          const length = longestEdge.length;
          const outwardX = dz / length;
          const outwardZ = -dx / length;
          const awningColor = {
            supermarket: 0x668a5a,
            bakery: 0xb98b55,
            clothes: 0x7f698d,
            convenience: 0x8d7a58,
            pharmacy: 0x6e9c76,
          }[building.shop] ?? 0x8a8a78;
          const angle = -Math.atan2(dz, dx);
          const midX = (longestEdge.a.x + longestEdge.b.x) / 2;
          const midZ = (longestEdge.a.z + longestEdge.b.z) / 2;
          const frontWidth = Math.min(length * 0.72, 5);
          // Awning, storefront and (for bakeries) a sign — merged into one mesh per chunk.
          chunk.details.push(
            { size: [frontWidth, 0.08, 0.7], position: [midX + outwardX * 0.38, 2.55, midZ + outwardZ * 0.38], angle, color: awningColor },
            { size: [frontWidth, 1.15, 0.09], position: [midX + outwardX * 0.09, 1.62, midZ + outwardZ * 0.09], angle, color: awningColor }
          );
          if (building.name) {
            const signWidth = Math.min(frontWidth, Math.max(1.6, building.name.length * 0.24 + 0.5));
            this.pendingShopSigns?.push({
              text: building.name,
              width: signWidth,
              x: midX + outwardX * 0.2,
              y: 3.12,
              z: midZ + outwardZ * 0.2,
              angle: angle + Math.PI,
              seed: building.id ?? 1,
            });
          }
          if (building.shop === "bakery" && !building.name) {
            chunk.details.push({
              size: [Math.min(length * 0.42, 3.2), 0.32, 0.12],
              position: [midX + outwardX * 0.16, 3.15, midZ + outwardZ * 0.16],
              angle,
              color: 0x6f442f,
            });
          }
        }
      }
      if (RESIDENTIAL_KINDS.has(kind) && building.height >= 4) {
        // Exactly one front door, centred on the longest wall.
        let longestEdgeLength = 0;
        for (let edge = 0; edge < footprint.length; edge++) {
          const a = footprint[edge];
          const b = footprint[(edge + 1) % footprint.length];
          const length = Math.hypot(b.x - a.x, b.z - a.z);
          if (length <= longestEdgeLength) continue;
          longestEdgeLength = length;
          doorEdgeIndex = edge;
        }
        if (doorEdgeIndex >= 0) {
          const winding = Math.sign(signedFootprintArea(footprint)) || 1;
          const a = footprint[doorEdgeIndex];
          const b = footprint[(doorEdgeIndex + 1) % footprint.length];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const outwardX = winding * dz / longestEdgeLength;
          const outwardZ = winding * -dx / longestEdgeLength;
          chunk.doors.push({
            x: (a.x + b.x) / 2 + outwardX * 0.07,
            y: 1.08,
            z: (a.z + b.z) / 2 + outwardZ * 0.07,
            angle: Math.atan2(-dz, dx),
            color: [0x49392e, 0x624633, 0x3e4543][Math.floor(deterministicUnit((building.id ?? 1) + 83) * 3)],
          });
        }
      }
      const roofColor = this.buildingColorVariant(building.roofColor ?? 0x80695b, id + 37);
      const roofMaterial = String(building.roofMaterial ?? "").toLowerCase();
      const metalRoof = ["metal", "tin", "copper", "steel"].includes(roofMaterial);
      const tiledRoof = ["roof_tiles", "tile", "tiles", "clay", "slate"].includes(roofMaterial);
      const pitchedRoof = massing.roofShape !== "flat" && !building.holes?.length
        ? this.createCompoundRoof(footprint, building.height + 0.065, building.roofHeight ?? null, massing.roofShape, {
            overhang: massing.overhang,
            pitch: massing.pitch,
          })
        : null;
      if (pitchedRoof) {
        setRoofStyle(pitchedRoof.roof, metalRoof || (massing.shed && !tiledRoof) ? 1 : 0);
        colorizeGeometry(pitchedRoof.roof, roofColor);
        colorizeGeometry(pitchedRoof.gables, color);
        chunk.roofs.push(pitchedRoof.roof);
        chunk.gables.push(pitchedRoof.gables);
      } else {
        const roof = new THREE.ShapeGeometry(shape);
        roof.rotateX(Math.PI / 2);
        roof.translate(0, building.height + 0.065, 0);
        setRoofStyle(roof, metalRoof ? 1 : tiledRoof ? 0 : 2);
        colorizeGeometry(roof, roofColor);
        chunk.roofs.push(roof);
      }

      if (!pitchedRoof && (roofMaterial === "tar_paper" || massing.parapet > 0)) {
        // Coping on top of the parapet / membrane seams along the edges.
        const seamColor = massing.parapet > 0
          ? this.buildingColorVariant(0xb9b5ab, id + 91)
          : this.buildingColorVariant(building.roofColor ?? 0x756e64, id + 91);
        for (let edge = 0; edge < footprint.length; edge++) {
          const a = footprint[edge];
          const b = footprint[(edge + 1) % footprint.length];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const length = Math.hypot(dx, dz);
          if (length < 1.5) continue;
          chunk.details.push({
            size: [length + 0.12, massing.parapet > 0 ? 0.07 : 0.018, massing.parapet > 0 ? 0.3 : 0.035],
            position: [(a.x + b.x) / 2, building.height + massing.parapet + 0.065, (a.z + b.z) / 2],
            angle: -Math.atan2(dz, dx),
            color: seamColor,
          });
        }
      }
      if (!pitchedRoof) this.addRooftopStructures(chunk.rooftop, footprint, building, massing, color);
      if (massing.balconies) this.addBalconies(chunk.details, footprint, building, kind, color);

      if (RESIDENTIAL_KINDS.has(kind) && building.height >= 4.5 && deterministicUnit(id) > 0.5 &&
        pitchedRoof?.shape !== "skillion") {
        const chimneyHeight = 0.55 + deterministicUnit(id + 41) * 0.55;
        const color = [0x9a5545, 0x795b50, 0xa66c52][Math.floor(deterministicUnit(id + 53) * 3)];
        if (pitchedRoof) {
          // Through the roof next to the ridge, a quarter of the way along it.
          const t = deterministicUnit(id + 59) < 0.5 ? 0.28 : 0.72;
          const [ax, , az] = pitchedRoof.ridge.a;
          const [bx, , bz] = pitchedRoof.ridge.b;
          const total = chimneyHeight + 0.9;
          chunk.chimneys.push({
            x: ax + (bx - ax) * t,
            y: pitchedRoof.ridgeY - 0.9 + total / 2,
            z: az + (bz - az) * t,
            height: total,
            color,
          });
        } else if (pointInPolygon(center.x, center.z, footprint)) {
          chunk.chimneys.push({
            x: center.x,
            y: building.height + massing.parapet + 0.065 + chimneyHeight / 2,
            z: center.z,
            height: chimneyHeight,
            color,
          });
        }
      }
    }

    for (const chunk of chunks.values()) {
      if (chunk.buildings.length) {
        const geometry = mergeGeometries(chunk.buildings, false);
        for (const part of chunk.buildings) part.dispose();
        if (geometry) {
          const positions = geometry.attributes.position.array;
          const index = geometry.index;
          const indices = index
            ? Uint32Array.from(index.array)
            : Uint32Array.from({ length: geometry.attributes.position.count }, (_, i) => i);
          // The physics sink is RAPIER on the main thread and a recorder inside the tile worker.
          this.physics?.addTrimesh?.(new Float32Array(positions), indices, { friction: 0.1, restitution: 0 });

          const material = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            ...this.textureSet("facade"),
            vertexColors: true,
            roughness: 1,
            side: THREE.DoubleSide,
          });
          material.userData.shader = "facade";
          const mesh = new THREE.Mesh(geometry, material);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          this.scene.add(mesh);
        }
      }

      if (chunk.roofs.length) {
        const geometry = mergeGeometries(chunk.roofs, false);
        for (const part of chunk.roofs) part.dispose();
        if (geometry) {
          const material = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            ...this.textureSet("roof"),
            vertexColors: true,
            roughness: 1,
            side: THREE.DoubleSide,
          });
          material.normalScale.set(1.2, 1.2);
          material.userData.shader = "roof";
          const mesh = new THREE.Mesh(geometry, material);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          this.scene.add(mesh);
        }
      }

      if (chunk.gables.length) {
        const geometry = mergeGeometries(chunk.gables, false);
        for (const part of chunk.gables) part.dispose();
        if (geometry) {
          const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
            color: 0xffffff,
            ...this.textureSet("facade"),
            vertexColors: true,
            roughness: 1,
            side: THREE.DoubleSide,
          }));
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          this.scene.add(mesh);
        }
      }

      // Roof housings are large enough to stay visible from afar (not a near-only detail).
      if (chunk.rooftop.length) this.addBuildingDetails(chunk.rooftop);
      this.asDetail(() => {
        if (chunk.doors.length) this.addBuildingDoors(chunk.doors);
        if (chunk.chimneys.length) this.addChimneys(chunk.chimneys);
        if (chunk.details.length) this.addBuildingDetails(chunk.details);
      });
    }
  }

  /**
   * Massing of one building: roof shape (from roof:shape, otherwise a deterministic choice
   * that suits the building type and size), pitch, eave overhang, parapet height on flat roofs
   * and whether the facade gets balconies.
   */
  buildingMassing(building, kind, footprint) {
    const id = building.id ?? 1;
    const rand = (salt) => deterministicUnit(id + salt);
    const tagged = String(building.roofShape ?? "").toLowerCase();
    const height = building.height;
    const area = Math.abs(signedFootprintArea(footprint));
    const house = HOUSE_KINDS.has(kind) || (["yes", "residential"].includes(kind) && height <= 10 && area < 260);
    const shed = SHED_KINDS.has(kind);
    const farm = ["barn", "farm_auxiliary", "stable", "cowshed"].includes(kind);
    const sacral = ["church", "chapel"].includes(kind);
    let roofShape = tagged === "round" || tagged === "dome" || tagged === "onion" ? "flat" : tagged;
    if (!roofShape) {
      const r = rand(67);
      if (house) {
        roofShape = r < 0.38 ? "gabled" : r < 0.64 ? "hipped" : r < 0.76 ? "half-hipped" : r < 0.84 ? "pyramidal" : r < 0.9 ? "saltbox" : "flat";
      } else if (shed) {
        roofShape = r < 0.45 ? "skillion" : r < 0.75 ? "gabled" : "flat";
      } else if (farm || sacral) {
        roofShape = r < 0.8 ? "gabled" : "half-hipped";
      } else if (["school", "kindergarten", "public", "civic", "townhall"].includes(kind) && height <= 13) {
        roofShape = r < 0.45 ? "hipped" : r < 0.7 ? "gabled" : "flat";
      } else if (["retail", "commercial", "supermarket", "warehouse", "industrial"].includes(kind) && r < 0.25) {
        roofShape = "gabled"; // low-pitched hall roof
      } else {
        roofShape = "flat";
      }
    }
    const pitch = house
      ? THREE.MathUtils.degToRad(32 + rand(71) * 14)
      : shed ? THREE.MathUtils.degToRad(12 + rand(71) * 16)
        : farm || sacral ? THREE.MathUtils.degToRad(38 + rand(71) * 10)
          : THREE.MathUtils.degToRad(14 + rand(71) * 14);
    const overhang = house ? 0.35 + rand(73) * 0.3 : shed ? 0.15 + rand(73) * 0.15 : 0.25 + rand(73) * 0.2;
    const parapet = roofShape === "flat" && !house && !shed && height >= 5.5
      ? (height >= 12 ? 0.6 : 0.4) + rand(79) * 0.5
      : 0;
    const balconies = (kind === "apartments" || (["residential", "yes", "dormitory"].includes(kind) && !house)) &&
      height >= 8.5 && rand(201) < 0.7;
    return { roofShape, pitch, overhang, parapet, balconies, house, shed };
  }

  /** Oriented frame of a footprint: axis along the longest wall, box size and centre. */
  footprintFrame(footprint) {
    let axis = null;
    for (let index = 0; index < footprint.length; index++) {
      const a = footprint[index];
      const b = footprint[(index + 1) % footprint.length];
      const edge = new THREE.Vector2(b.x - a.x, b.z - a.z);
      if (!axis || edge.lengthSq() > axis.lengthSq()) axis = edge;
    }
    axis.normalize();
    const across = new THREE.Vector2(-axis.y, axis.x);
    const us = footprint.map((point) => point.x * axis.x + point.z * axis.y);
    const vs = footprint.map((point) => point.x * across.x + point.z * across.y);
    const midU = (Math.min(...us) + Math.max(...us)) / 2;
    const midV = (Math.min(...vs) + Math.max(...vs)) / 2;
    return {
      axis,
      across,
      length: Math.max(...us) - Math.min(...us),
      width: Math.max(...vs) - Math.min(...vs),
      at: (u, v) => ({
        x: axis.x * (midU + u) + across.x * (midV + v),
        z: axis.y * (midU + u) + across.y * (midV + v),
      }),
      angle: -Math.atan2(axis.y, axis.x),
    };
  }

  /** Stair/lift housings, vents and AC units on larger flat roofs. */
  addRooftopStructures(target, footprint, building, massing, facadeColor) {
    const area = Math.abs(signedFootprintArea(footprint));
    if (area < 140 || building.height < 5.5 || massing.shed || massing.house) return;
    const id = building.id ?? 1;
    const rand = (salt) => deterministicUnit(id + salt);
    const frame = this.footprintFrame(footprint);
    const roofY = building.height + 0.065;
    const fits = (point, margin) => [[margin, 0], [-margin, 0], [0, margin], [0, -margin], [0, 0]]
      .every(([du, dv]) => pointInPolygon(
        point.x + frame.axis.x * du + frame.across.x * dv,
        point.z + frame.axis.y * du + frame.across.y * dv,
        footprint
      ));
    // One housing per ~600 m² of roof (stairwells of a block), up to four.
    const housings = Math.min(4, Math.max(building.height >= 9 ? 1 : 0, Math.round(area / 600)));
    for (let index = 0; index < housings; index++) {
      const u = housings === 1
        ? (rand(301) - 0.5) * frame.length * 0.4
        : (index / (housings - 1) - 0.5) * frame.length * 0.7;
      const sizeU = 2.6 + rand(303 + index) * 1.6;
      const sizeV = 2.4 + rand(305 + index) * 1.0;
      const tall = 2.3 + rand(307 + index) * 0.6;
      const position = frame.at(u, (rand(309 + index) - 0.5) * Math.max(0, frame.width - sizeV - 2) * 0.5);
      if (!fits(position, Math.max(sizeU, sizeV) * 0.7)) continue;
      target.push({
        size: [sizeU, tall, sizeV],
        position: [position.x, roofY + tall / 2, position.z],
        angle: frame.angle,
        color: this.buildingColorVariant(facadeColor, id + 311 + index),
      });
    }
    // Vents and AC units.
    const small = 1 + Math.floor(rand(321) * Math.min(6, area / 120));
    for (let index = 0; index < small; index++) {
      const position = frame.at((rand(331 + index) - 0.5) * frame.length * 0.8, (rand(341 + index) - 0.5) * frame.width * 0.7);
      if (!fits(position, 1.2)) continue;
      const ac = rand(351 + index) < 0.5;
      const size = ac ? [1.1, 0.75, 0.8] : [0.6, 0.9 + rand(361 + index) * 0.6, 0.6];
      target.push({
        size,
        position: [position.x, roofY + size[1] / 2, position.z],
        angle: frame.angle + (ac ? 0 : rand(371 + index)),
        color: ac ? 0xb9bcbd : 0x7d8183,
      });
    }
  }

  /**
   * Balconies on the long walls of apartment blocks, one per window column (or every other
   * column) and storey above the ground floor — aligned with the windows the facade shader draws.
   */
  addBalconies(target, footprint, building, kind, facadeColor) {
    const id = building.id ?? 1;
    const rand = (salt) => deterministicUnit(id + salt);
    const winding = Math.sign(signedFootprintArea(footprint)) || 1;
    const spacing = building.windowSpacing ?? (kind === "apartments" || kind === "office" ? 3.2 : 4.4);
    const windowHeight = building.windowHeight ?? 1.1;
    const floors = THREE.MathUtils.clamp(Math.floor(building.height / 3.1), 1, 10);
    const everyOther = rand(211) < 0.45;
    const depth = 0.9 + rand(213) * 0.5;
    const railingColor = [0x4a4f52, this.buildingColorVariant(facadeColor, id + 217), 0xd8d4c9, 0x6f7f86][Math.floor(rand(219) * 4)];
    const slabColor = 0xbab6ac;
    const edges = footprint.map((a, index) => {
      const b = footprint[(index + 1) % footprint.length];
      return { a, b, length: Math.hypot(b.x - a.x, b.z - a.z) };
    }).filter((edge) => edge.length >= 9).sort((x, y) => y.length - x.length).slice(0, rand(223) < 0.5 ? 1 : 2);
    let count = 0;
    for (const { a, b, length } of edges) {
      const dirX = (b.x - a.x) / length;
      const dirZ = (b.z - a.z) / length;
      const outX = winding * dirZ;
      const outZ = winding * -dirX;
      const angle = -Math.atan2(dirZ, dirX);
      const columns = Math.max(1, Math.floor((length - 2) / spacing));
      const step = length / (columns + 1);
      const width = Math.min(step * 0.85, 1.0 + 1.6);
      for (let column = 1; column <= columns; column++) {
        if (everyOther && column % 2 === 0) continue;
        for (let storey = 1; storey < floors; storey++) {
          const middle = 1.65 + storey * 3.1;
          if (middle + windowHeight / 2 >= building.height - 0.25 || count > 80) continue;
          count++;
          const floorY = storey * 3.1 + 0.2;
          const cx = a.x + dirX * column * step;
          const cz = a.z + dirZ * column * step;
          const at = (out) => [cx + outX * out, cz + outZ * out];
          const [sx, sz] = at(depth / 2);
          target.push({ size: [width, 0.16, depth], position: [sx, floorY, sz], angle, color: slabColor });
          const [fx, fz] = at(depth - 0.03);
          target.push({ size: [width, 1.0, 0.06], position: [fx, floorY + 0.58, fz], angle, color: railingColor });
          for (const side of [-1, 1]) {
            const [px, pz] = at(depth / 2);
            target.push({
              size: [0.06, 1.0, depth],
              position: [px + dirX * side * (width / 2 - 0.03), floorY + 0.58, pz + dirZ * side * (width / 2 - 0.03)],
              angle,
              color: railingColor,
            });
          }
        }
      }
    }
  }

  /** Merges small box-shaped facade details (awnings, storefronts, roof seams) into one mesh. */
  addBuildingDetails(details) {
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const unitScale = new THREE.Vector3(1, 1, 1);
    const parts = details.map(({ size, position, angle, color }) => {
      const geometry = new THREE.BoxGeometry(size[0], size[1], size[2]);
      quaternion.setFromAxisAngle(up, angle);
      matrix.compose(new THREE.Vector3(...position), quaternion, unitScale);
      geometry.applyMatrix4(matrix);
      colorizeGeometry(geometry, color);
      return geometry;
    });
    const geometry = mergeGeometries(parts, false);
    for (const part of parts) part.dispose();
    if (!geometry) return;
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.6,
    }));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  /**
   * Pitched roof fitted to the footprint's oriented bounding box (axis along the longest wall).
   * Shapes: gabled, hipped, half-hipped, pyramidal, skillion (mono-pitch), saltbox. `overhang`
   * extends the eaves and verges past the walls. Returns the roof planes, the wall-coloured
   * gable/side walls, the ridge height and the ridge line (for chimneys and dormers), or null
   * when the footprint is not close enough to a rectangle.
   */
  createPitchedRoof(footprint, eaveY, ridgeHeight, roofShape = "gabled", { overhang = 0, pitch = 0.6 } = {}) {
    let longestEdge = null;
    for (let index = 0; index < footprint.length; index++) {
      const start = footprint[index];
      const end = footprint[(index + 1) % footprint.length];
      const edge = new THREE.Vector2(end.x - start.x, end.z - start.z);
      if (!longestEdge || edge.lengthSq() > longestEdge.lengthSq()) longestEdge = edge;
    }
    if (!longestEdge || longestEdge.length() < 4) return null;

    const axisU = longestEdge.normalize();
    const axisV = new THREE.Vector2(-axisU.y, axisU.x);
    const projected = footprint.map((point) => ({
      u: point.x * axisU.x + point.z * axisU.y,
      v: point.x * axisV.x + point.z * axisV.y,
    }));
    let minU = Math.min(...projected.map((point) => point.u));
    let maxU = Math.max(...projected.map((point) => point.u));
    let minV = Math.min(...projected.map((point) => point.v));
    let maxV = Math.max(...projected.map((point) => point.v));
    // The ridge runs along the longer side of the box.
    let swapped = false;
    if (maxV - minV > maxU - minU) {
      swapped = true;
      [minU, maxU, minV, maxV] = [-maxV, -minV, minU, maxU];
    }
    const length = maxU - minU;
    const width = maxV - minV;
    const polygonArea = Math.abs(signedFootprintArea(footprint));
    if (length < 4 || length > 34 || width < 3.5 || width > 18 || polygonArea / (length * width) < 0.72) return null;

    let shape = ["gabled", "hipped", "half-hipped", "pyramidal", "skillion", "saltbox"].includes(roofShape)
      ? roofShape
      : roofShape === "quadruple_saltbox" ? "hipped" : "gabled";
    const toVertex = (u, v, y) => {
      const [pu, pv] = swapped ? [v, -u] : [u, v];
      return [axisU.x * pu + axisV.x * pv, y, axisU.y * pu + axisV.y * pv];
    };
    if (shape === "pyramidal" && length > width * 1.4) shape = "hipped";
    const halfWidth = width / 2;
    const middleV = (minV + maxV) / 2;
    // Without a tagged roof height the pitch decides it (capped, so wide halls stay low).
    const run = shape === "skillion" ? width : halfWidth;
    const height = ridgeHeight ?? THREE.MathUtils.clamp(Math.tan(pitch) * run, 0.6, 6.5);
    const ridgeY = eaveY + height;
    const slope = height / (shape === "skillion" ? width : halfWidth);
    const o = overhang;
    const eaveDrop = o * slope;
    const roofTriangles = [];
    const wallTriangles = [];
    const roofTri = (a, b, c) => roofTriangles.push([a, b, c]);
    const quad = (target, a, b, c, d) => target.push([a, b, c], [a, c, d]);

    // Eave corners (with overhang, slightly lower) and wall corners.
    const e = (u, v) => toVertex(u, v, eaveY - eaveDrop);
    const w = (u, v, y = eaveY) => toVertex(u, v, y);
    const u0 = minU - o;
    const u1 = maxU + o;
    const v0 = minV - o;
    const v1 = maxV + o;
    let ridge;

    if (shape === "skillion") {
      // One plane rising from the minV side to the maxV side.
      const low = toVertex(u0, v0, eaveY - eaveDrop);
      const lowB = toVertex(u1, v0, eaveY - eaveDrop);
      const highB = toVertex(u1, v1, ridgeY + o * slope);
      const high = toVertex(u0, v1, ridgeY + o * slope);
      quad(roofTriangles, low, lowB, highB, high);
      wallTriangles.push([w(minU, minV), w(minU, maxV), w(minU, maxV, ridgeY)]);
      wallTriangles.push([w(maxU, maxV), w(maxU, minV), w(maxU, maxV, ridgeY)]);
      quad(wallTriangles, w(minU, maxV), w(maxU, maxV), w(maxU, maxV, ridgeY), w(minU, maxV, ridgeY));
      ridge = { a: toVertex(minU, maxV, ridgeY), b: toVertex(maxU, maxV, ridgeY) };
    } else if (shape === "gabled" || shape === "saltbox") {
      // Saltbox: the ridge sits off-centre, one long and one short slope.
      const ridgeV = shape === "saltbox" ? minV + width * 0.62 : middleV;
      const r0 = toVertex(u0, ridgeV, ridgeY);
      const r1 = toVertex(u1, ridgeV, ridgeY);
      const dropFront = o * height / (ridgeV - minV);
      const dropBack = o * height / (maxV - ridgeV);
      quad(roofTriangles, toVertex(u0, v0, eaveY - dropFront), toVertex(u1, v0, eaveY - dropFront), r1, r0);
      quad(roofTriangles, r0, r1, toVertex(u1, v1, eaveY - dropBack), toVertex(u0, v1, eaveY - dropBack));
      wallTriangles.push([w(minU, minV), w(minU, ridgeV, ridgeY), w(minU, maxV)]);
      wallTriangles.push([w(maxU, maxV), w(maxU, ridgeV, ridgeY), w(maxU, minV)]);
      ridge = { a: toVertex(minU, ridgeV, ridgeY), b: toVertex(maxU, ridgeV, ridgeY) };
    } else {
      // Hipped family: equal slopes on all sides; pyramidal = ridge shrunk to a point.
      const knee = shape === "half-hipped" ? 0.6 : 0; // share of the height built as a gable
      const hipRun = halfWidth * (1 - knee);
      const inset = shape === "pyramidal" ? length / 2 : Math.min(hipRun, length / 2);
      const pyramidSlope = shape === "pyramidal" ? height / Math.min(length / 2, halfWidth) : slope;
      const r0 = toVertex(minU + inset, middleV, ridgeY);
      const r1 = toVertex(maxU - inset, middleV, ridgeY);
      const drop = o * pyramidSlope;
      const corner = (u, v) => toVertex(u, v, eaveY - drop);
      if (knee > 0) {
        const kneeY = eaveY + height * knee;
        const kv0 = middleV - hipRun;
        const kv1 = middleV + hipRun;
        const ka0 = toVertex(minU, kv0, kneeY);
        const ka1 = toVertex(minU, kv1, kneeY);
        const kb0 = toVertex(maxU, kv0, kneeY);
        const kb1 = toVertex(maxU, kv1, kneeY);
        // Long sides: eave → knee line → ridge.
        quad(roofTriangles, corner(u0, v0), corner(u1, v0), kb0, ka0);
        quad(roofTriangles, ka0, kb0, r1, r0);
        quad(roofTriangles, kb1, corner(u1, v1), corner(u0, v1), ka1);
        quad(roofTriangles, r0, r1, kb1, ka1);
        // Small hips above the gables.
        roofTri(ka1, ka0, r0);
        roofTri(kb0, kb1, r1);
        quad(wallTriangles, w(minU, maxV), w(minU, minV), w(minU, kv0, kneeY), w(minU, kv1, kneeY));
        quad(wallTriangles, w(maxU, minV), w(maxU, maxV), w(maxU, kv1, kneeY), w(maxU, kv0, kneeY));
      } else {
        quad(roofTriangles, corner(u0, v0), corner(u1, v0), r1, r0);
        quad(roofTriangles, r0, r1, corner(u1, v1), corner(u0, v1));
        roofTri(corner(u0, v1), corner(u0, v0), r0);
        roofTri(corner(u1, v0), corner(u1, v1), r1);
      }
      ridge = { a: r0, b: r1 };
    }

    const roof = this.roofGeometry(roofTriangles);
    const gablePositions = wallTriangles.flat(2);
    const gables = new THREE.BufferGeometry();
    gables.setAttribute("position", new THREE.Float32BufferAttribute(gablePositions, 3));
    gables.setAttribute("uv", this.buildingUvAttribute(gablePositions));
    gables.setIndex(Array.from({ length: gablePositions.length / 3 }, (_, index) => index));
    gables.computeVertexNormals();
    return { roof, gables, ridgeY, ridge, shape };
  }

  /**
   * Pitched roof for near-rectangular footprints, and for L-shaped ones two crossing roofs over
   * the two rectangles the footprint splits into at its inner corner (like real cross gables).
   */
  createCompoundRoof(footprint, eaveY, ridgeHeight, roofShape, options) {
    const outline = simplifyFootprint(footprint);
    const area = Math.abs(signedFootprintArea(outline));
    const frame = this.footprintFrame(outline);
    if (outline.length === 4 || area / (frame.length * frame.width) >= 0.86) {
      return this.createPitchedRoof(outline, eaveY, ridgeHeight, roofShape, options);
    }
    const parts = splitLShape(outline);
    if (!parts) return null;
    const roofs = parts.map((part) => this.createPitchedRoof(part, eaveY, ridgeHeight,
      roofShape === "skillion" || roofShape === "saltbox" ? "gabled" : roofShape, options));
    if (roofs.some((roof) => !roof)) return null;
    const main = roofs[0].ridgeY >= roofs[1].ridgeY ? roofs[0] : roofs[1];
    const roof = mergeGeometries(roofs.map((entry) => entry.roof), false);
    const gables = mergeGeometries(roofs.map((entry) => entry.gables), false);
    for (const entry of roofs) {
      entry.roof.dispose();
      entry.gables.dispose();
    }
    return { roof, gables, ridgeY: main.ridgeY, ridge: main.ridge, shape: main.shape };
  }

  /**
   * Roof planes from triangles, wound to face up, with UVs that follow each plane: u along the
   * eave, v down the slope (so tiles and seams run the right way on hips too).
   */
  roofGeometry(triangles) {
    const positions = [];
    const uvs = [];
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const normal = new THREE.Vector3();
    for (const triangle of triangles) {
      a.fromArray(triangle[0]);
      b.fromArray(triangle[1]);
      c.fromArray(triangle[2]);
      normal.subVectors(c, b).cross(new THREE.Vector3().subVectors(a, b)).normalize();
      let ordered = triangle;
      if (normal.y < 0) {
        ordered = [triangle[0], triangle[2], triangle[1]];
        normal.negate();
      }
      const horizontal = Math.hypot(normal.x, normal.z);
      const downX = horizontal > 1e-4 ? normal.x / horizontal : 0;
      const downZ = horizontal > 1e-4 ? normal.z / horizontal : 1;
      const stretch = 1 / Math.max(normal.y, 0.2);
      for (const [x, y, z] of ordered) {
        positions.push(x, y, z);
        uvs.push(-downZ * x + downX * z, (downX * x + downZ * z) * stretch);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(Array.from({ length: positions.length / 3 }, (_, index) => index));
    geometry.computeVertexNormals();
    return geometry;
  }

  buildingUvAttribute(positions) {
    const uvs = new Float32Array((positions.length / 3) * 2);
    for (let index = 0; index < positions.length; index += 3) {
      const uvIndex = (index / 3) * 2;
      uvs[uvIndex] = positions[index];
      uvs[uvIndex + 1] = positions[index + 2];
    }
    return new THREE.Float32BufferAttribute(uvs, 2);
  }

  buildingColorVariant(hex, seed) {
    const color = new THREE.Color(hex);
    const palette = [
      [1.06, 1, 0.93],
      [0.95, 1.02, 1.07],
      [1.02, 1.06, 0.94],
      [0.98, 0.96, 1.06],
    ][Math.floor(deterministicUnit(seed + 31) * 4)];
    const brightness = 0.88 + deterministicUnit(seed + 47) * 0.24;
    color.r = Math.min(1, color.r * palette[0] * brightness);
    color.g = Math.min(1, color.g * palette[1] * brightness);
    color.b = Math.min(1, color.b * palette[2] * brightness);
    return color.getHex();
  }

  addChimneys(chimneys) {
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.58, 1, 0.58),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }),
      chimneys.length
    );
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    chimneys.forEach((chimney, index) => {
      dummy.position.set(chimney.x, chimney.y, chimney.z);
      dummy.scale.set(1, chimney.height, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
      color.setHex(chimney.color);
      mesh.setColorAt(index, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  addBuildingDoors(doors) {
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.9, 2.1, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82 }),
      doors.length
    );
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    doors.forEach((door, index) => {
      dummy.position.set(door.x, door.y, door.z);
      dummy.rotation.y = door.angle;
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
      color.setHex(door.color);
      mesh.setColorAt(index, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  addGrass(areas) {
    const chunks = new Map();
    const buildingGrid = new Map();
    const buildingCellSize = 64;
    for (const building of this.mapBuildings ?? []) {
      const points = building.points.map((point) => this.geoToLocal(point.lon, point.lat));
      if (points.length < 3) continue;
      const minCellX = Math.floor((Math.min(...points.map((point) => point.x)) - 2) / buildingCellSize);
      const maxCellX = Math.floor((Math.max(...points.map((point) => point.x)) + 2) / buildingCellSize);
      const minCellZ = Math.floor((Math.min(...points.map((point) => point.z)) - 2) / buildingCellSize);
      const maxCellZ = Math.floor((Math.max(...points.map((point) => point.z)) + 2) / buildingCellSize);
      const entry = { points };
      for (let x = minCellX; x <= maxCellX; x++) {
        for (let z = minCellZ; z <= maxCellZ; z++) {
          const key = `${x}:${z}`;
          if (!buildingGrid.has(key)) buildingGrid.set(key, []);
          buildingGrid.get(key).push(entry);
        }
      }
    }

    const overlapsBuilding = (x, z) => {
      const cellX = Math.floor(x / buildingCellSize);
      const cellZ = Math.floor(z / buildingCellSize);
      for (const building of buildingGrid.get(`${cellX}:${cellZ}`) ?? []) {
        if (pointInPolygon(x, z, building.points)) return true;
        for (let index = 0; index < building.points.length; index++) {
          const a = building.points[index];
          const b = building.points[(index + 1) % building.points.length];
          if (distanceToSegmentSquared(x, z, a, b) < 1.44) return true;
        }
      }
      return false;
    };

    for (let areaIndex = 0; areaIndex < areas.length; areaIndex++) {
      const area = areas[areaIndex];
      if (!["grass", "park", "recreation", "residential"].includes(area.kind) ||
        area.points.length < 4) continue;
      const { points: polygon, minX, maxX, minZ, maxZ } = this.localFeature(area);
      if (!this.boxTouchesTile(minX, maxX, minZ, maxZ, 2)) continue;
      const spacing = Math.max(4.5, Math.sqrt(((maxX - minX) * (maxZ - minZ)) / 130));
      let row = 0;
      for (let z = minZ + spacing / 2; z < maxZ; z += spacing * 0.866) {
        let column = 0;
        for (let x = minX + spacing / 2 + (row % 2) * spacing / 2; x < maxX; x += spacing) {
          const seed = areaIndex * 100000 + row * 1000 + column;
          if (deterministicUnit(seed + 101) < 0.6) {
            const px = x + (deterministicUnit(seed + 107) - 0.5) * spacing * 0.35;
            const pz = z + (deterministicUnit(seed + 109) - 0.5) * spacing * 0.35;
            if (this.isInTile(px, pz) && pointInPolygon(px, pz, polygon) &&
              !this.pointOverlapsDriveableRoad(new THREE.Vector2(px, pz), 0.12) &&
              !overlapsBuilding(px, pz)) {
              const key = chunkKeyFor(px, pz);
              if (!chunks.has(key)) chunks.set(key, []);
              chunks.get(key).push({
                x: px,
                z: pz,
                scale: 0.8 + deterministicUnit(seed + 113) * 0.8,
                rotation: deterministicUnit(seed + 127) * Math.PI,
                color: [0x63814b, 0x718c50, 0x82985a][Math.floor(deterministicUnit(seed + 131) * 3)],
              });
            }
          }
          column++;
        }
        row++;
      }
    }

    if (chunks.size === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([
      -0.09, 0, 0, 0.09, 0, 0, 0, 0.48, 0,
      0, 0, -0.09, 0, 0, 0.09, 0, 0.48, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 3, 4, 5]);
    geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1,
      side: THREE.DoubleSide,
    });
    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    for (const placements of chunks.values()) {
      const mesh = new THREE.InstancedMesh(geometry, material, placements.length);
      placements.forEach((placement, index) => {
        dummy.position.set(placement.x, 0.025, placement.z);
        dummy.rotation.set(0, placement.rotation, 0);
        dummy.scale.set(placement.scale, placement.scale, placement.scale);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
        tint.setHex(placement.color);
        mesh.setColorAt(index, tint);
      });
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.scene.add(mesh);
    }
  }

  async addTrees(trees, areas) {
    const validTrees = (trees ?? []).filter((tree) => {
      const point = this.geoToLocal(tree.lon, tree.lat);
      return !this.pointOverlapsDriveableRoad(new THREE.Vector2(point.x, point.z), 1.5);
    });
    const mappedTrees = validTrees.map((tree, index) => {
      const point = this.geoToLocal(tree.lon, tree.lat);
      const species = String(tree.species ?? "").toLowerCase();
      const leafType = tree.leafType ??
        (tree.leafCycle === "evergreen" || /pine|spruce|fir|larch/.test(species) ? "needleleaved" : null);
      return { ...point, scale: tree.scale ?? 1, leafType, species, seed: index + 1, detailedModel: true };
    });
    const generatedTrees = this.generateForestTrees(areas, validTrees).map((tree) => ({
      ...tree,
      detailedModel: deterministicUnit(tree.seed + 83) > 0.8,
    }));
    const allTrees = [...mappedTrees, ...generatedTrees];
    if (!allTrees.length) return;

    const [oakParts, pineParts] = await Promise.all([
      loadModelParts(TREE_MODEL_URLS.oak),
      loadModelParts(TREE_MODEL_URLS.pine),
    ]);
    const modelParts = { oak: oakParts, pine: pineParts };
    const impostors = {};
    for (const species of ["oak", "pine"]) {
      const bounds = impostorBounds(modelParts[species]);
      const material = new THREE.MeshStandardMaterial({
        map: this.textures[`impostor-${species}`],
        alphaTest: 0.5,
        roughness: 0.95,
      });
      material.userData.shader = "impostor";
      material.userData.shaderParams = { frames: 8 };
      impostors[species] = {
        geometry: new THREE.PlaneGeometry(bounds.width, bounds.height).translate(0, bounds.centerY, 0),
        material,
      };
    }
    const detailedTrees = new Map();
    const simpleTrees = [];
    const dummy = new THREE.Object3D();
    for (const tree of allTrees) {
      const leafType = String(tree.leafType ?? "").toLowerCase();
      const treeSpecies = /needle|evergreen/.test(leafType) ||
        /pine|spruce|fir|larch/.test(String(tree.species ?? "").toLowerCase()) ||
        (leafType === "" && deterministicUnit(tree.seed) > 0.68)
        ? "pine"
        : "oak";
      if (!tree.detailedModel) {
        simpleTrees.push({ ...tree, treeSpecies });
        continue;
      }

      const key = chunkKeyFor(tree.x, tree.z);
      if (!detailedTrees.has(key)) detailedTrees.set(key, { oak: [], pine: [] });
      const baseScale = (treeSpecies === "pine" ? 2.05 : 1.08) * (tree.scale ?? 1);
      const widthVariation = 0.9 + deterministicUnit(tree.seed + 71) * 0.2;
      dummy.position.set(tree.x, 0, tree.z);
      dummy.rotation.set(0, deterministicUnit(tree.seed + 8) * Math.PI * 2, 0);
      dummy.scale.set(baseScale * widthVariation, baseScale, baseScale * widthVariation);
      dummy.updateMatrix();
      detailedTrees.get(key)[treeSpecies].push({
        matrix: dummy.matrix.clone(),
        tint: new THREE.Color().setScalar(0.92 + deterministicUnit(tree.seed + 3) * 0.12),
        priority: deterministicUnit(tree.seed + 97),
      });
    }

    for (const speciesTrees of detailedTrees.values()) {
      for (const species of ["oak", "pine"]) {
        const placements = speciesTrees[species].sort((a, b) => a.priority - b.priority);
        for (const part of modelParts[species]) {
          if (placements.length === 0) continue;
          const mesh = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
          placements.forEach((placement, index) => {
            mesh.setMatrixAt(index, placement.matrix);
            mesh.setColorAt(index, placement.tint);
          });
          mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          mesh.castShadow = true;
          mesh.receiveShadow = false;
          this.scene.add(mesh);
          this.registerTreeBatch(mesh, { capacity: placements.length, castsShadows: true });
        }
        if (placements.length === 0) continue;
        // Far away the GLB tree dithers out and this card (same instances) dithers in.
        const card = new THREE.InstancedMesh(impostors[species].geometry, impostors[species].material, placements.length);
        placements.forEach((placement, index) => {
          card.setMatrixAt(index, placement.matrix);
          card.setColorAt(index, placement.tint);
        });
        card.instanceMatrix.needsUpdate = true;
        card.castShadow = false;
        card.receiveShadow = false;
        card.computeBoundingSphere();
        this.scene.add(card);
        this.registerTreeBatch(card, { capacity: placements.length, castsShadows: false });
      }
    }

    if (simpleTrees.length === 0) return;
    const simpleTreeChunks = new Map();
    for (const tree of simpleTrees) {
      const key = chunkKeyFor(tree.x, tree.z);
      if (!simpleTreeChunks.has(key)) simpleTreeChunks.set(key, { oak: [], pine: [] });
      simpleTreeChunks.get(key)[tree.treeSpecies].push(tree);
    }

    const tint = new THREE.Color();
    const trunkGeometry = new THREE.CylinderGeometry(0.18, 0.25, 1, 7);
    const crownGeometry = {
      oak: new THREE.SphereGeometry(2.55, 8, 6),
      pine: new THREE.ConeGeometry(2.35, 8.2, 8),
    };
    const trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x66513a, roughness: 1 });
    const crownMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
    crownMaterial.userData.shader = "crownWind";
    for (const speciesTrees of simpleTreeChunks.values()) {
      for (const species of ["oak", "pine"]) {
        const placements = speciesTrees[species].sort((a, b) =>
          deterministicUnit(a.seed + 997) - deterministicUnit(b.seed + 997)
        );
        if (placements.length === 0) continue;
        const isPine = species === "pine";
        const trunk = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, placements.length);
        const crown = new THREE.InstancedMesh(crownGeometry[species], crownMaterial, placements.length);
        placements.forEach((tree, index) => {
          const scale = tree.scale ?? 1;
          dummy.position.set(tree.x, 2.4 * scale, tree.z);
          dummy.scale.set(scale, 4.8 * scale, scale);
          dummy.rotation.set(0, 0, 0);
          dummy.updateMatrix();
          trunk.setMatrixAt(index, dummy.matrix);

          dummy.position.set(tree.x, (isPine ? 7.1 : 7.4) * scale, tree.z);
          dummy.scale.set(isPine ? scale : 1.05 * scale, isPine ? scale : 1.15 * scale, scale);
          dummy.rotation.set(0, deterministicUnit(tree.seed + 8) * Math.PI * 2, 0);
          dummy.updateMatrix();
          crown.setMatrixAt(index, dummy.matrix);
          const colors = isPine
            ? [0x315e3d, 0x3e7045, 0x4b7646]
            : [0x3f7043, 0x4d7b49, 0x5d8050];
          tint.setHex(colors[Math.floor(deterministicUnit(tree.seed + 3) * colors.length)]);
          crown.setColorAt(index, tint);
        });

        for (const mesh of [trunk, crown]) {
          mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          mesh.castShadow = false;
          this.scene.add(mesh);
          this.registerTreeBatch(mesh, { capacity: placements.length, castsShadows: false });
        }
      }
    }
  }

  /**
   * Tree meshes are instanced with the instances sorted by a random priority, so lowering
   * `count` thins every batch evenly. The batch info travels in userData across the worker.
   */
  registerTreeBatch(mesh, batch = mesh.userData.treeBatch) {
    mesh.userData.treeBatch = batch;
    this.treeBatches ??= new Set();
    this.treeBatches.add(mesh);
    this.applyTreeQuality(mesh);
  }

  unregisterTreeBatch(mesh) {
    this.treeBatches?.delete(mesh);
  }

  applyTreeQuality(mesh) {
    const { density = 1, castShadows = true } = this.treeQuality ?? {};
    const batch = mesh.userData.treeBatch;
    mesh.count = Math.floor(batch.capacity * density);
    mesh.visible = mesh.count > 0;
    mesh.castShadow = castShadows && batch.castsShadows;
  }

  setTreeQuality(density, castShadows) {
    this.treeQuality = { density, castShadows };
    for (const mesh of this.treeBatches ?? []) this.applyTreeQuality(mesh);
  }

  generateForestTrees(areas, existingTrees) {
    const cellSize = 24;
    const keyFor = (x, z) => `${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`;
    const roadGrid = new Map();
    const buildingGrid = new Map();
    const existingGrid = new Map();
    const addToGrid = (grid, key, item) => {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(item);
    };

    const nearbyWays = this.tileRect ? this.featuresNear(this.mapWays, this.tileRect, 40) : this.mapWays;
    for (const way of nearbyWays) {
      if (way.points.length < 2) continue;
      const points = this.localFeature(way).points;
      const radius = Math.max(way.width ?? 3, 1.8) / 2 + 3;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const minCellX = Math.floor((Math.min(a.x, b.x) - radius) / cellSize);
        const maxCellX = Math.floor((Math.max(a.x, b.x) + radius) / cellSize);
        const minCellZ = Math.floor((Math.min(a.z, b.z) - radius) / cellSize);
        const maxCellZ = Math.floor((Math.max(a.z, b.z) + radius) / cellSize);
        const segment = { a, b, radiusSquared: radius * radius };
        for (let x = minCellX; x <= maxCellX; x++) {
          for (let z = minCellZ; z <= maxCellZ; z++) {
            addToGrid(roadGrid, `${x}:${z}`, segment);
          }
        }
      }
    }

    for (const building of this.mapBuildings) {
      const points = building.points.map((point) => this.geoToLocal(point.lon, point.lat));
      if (points.length < 3) continue;
      const padding = 3;
      const minCellX = Math.floor((Math.min(...points.map((point) => point.x)) - padding) / cellSize);
      const maxCellX = Math.floor((Math.max(...points.map((point) => point.x)) + padding) / cellSize);
      const minCellZ = Math.floor((Math.min(...points.map((point) => point.z)) - padding) / cellSize);
      const maxCellZ = Math.floor((Math.max(...points.map((point) => point.z)) + padding) / cellSize);
      const buildingEntry = { points, minX: minCellX, maxX: maxCellX, minZ: minCellZ, maxZ: maxCellZ };
      for (let x = minCellX; x <= maxCellX; x++) {
        for (let z = minCellZ; z <= maxCellZ; z++) {
          addToGrid(buildingGrid, `${x}:${z}`, buildingEntry);
        }
      }
    }

    const existing = (existingTrees ?? []).map((tree) => ({
      ...this.geoToLocal(tree.lon, tree.lat),
      scale: tree.scale ?? 1,
      leafType: tree.leafType,
      seed: tree.id ?? tree.lon * 10000 + tree.lat * 10000,
    }));
    for (const tree of existing) addToGrid(existingGrid, keyFor(tree.x, tree.z), tree);

    const isClear = (x, z) => {
      const cellX = Math.floor(x / cellSize);
      const cellZ = Math.floor(z / cellSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const key = `${cellX + ox}:${cellZ + oz}`;
          for (const segment of roadGrid.get(key) ?? []) {
            if (distanceToSegmentSquared(x, z, segment.a, segment.b) < segment.radiusSquared) return false;
          }
          for (const building of buildingGrid.get(key) ?? []) {
            if (pointInPolygon(x, z, building.points)) return false;
            for (let i = 0; i < building.points.length; i++) {
              const a = building.points[i];
              const b = building.points[(i + 1) % building.points.length];
              if (distanceToSegmentSquared(x, z, a, b) < 9) return false;
            }
          }
          for (const tree of existingGrid.get(key) ?? []) {
            if ((x - tree.x) ** 2 + (z - tree.z) ** 2 < 36) return false;
          }
        }
      }
      return true;
    };

    const generated = [];
    (areas ?? []).filter((area) =>
      ["forest", "park", "residential", "orchard"].includes(area.kind) && area.points.length >= 4
    )
      .forEach((area, areaIndex) => {
        // areaIndex comes from the global list, so seeds match no matter which tile is being built.
        const spacing = { forest: 11, park: 16, orchard: 6.5 }[area.kind] ?? 18;
        const { points: polygon, minX, maxX, minZ, maxZ } = this.localFeature(area);
        if (!this.boxTouchesTile(minX, maxX, minZ, maxZ, 3)) return;
        const holes = (area.holes ?? []).map((hole) => hole.map((point) => this.geoToLocal(point.lon, point.lat)));
        let row = 0;
        for (let z = minZ + spacing / 2; z < maxZ; z += spacing * 0.866) {
          const offset = (row % 2) * spacing / 2;
          let column = 0;
          for (let x = minX + spacing / 2 + offset; x < maxX; x += spacing) {
            const seed = areaIndex * 100000 + row * 1000 + column;
            const px = x + (deterministicUnit(seed + 11) - 0.5) * 2.8;
            const pz = z + (deterministicUnit(seed + 23) - 0.5) * 2.8;
            if (this.isInTile(px, pz) && pointInPolygon(px, pz, polygon) &&
              !holes.some((hole) => pointInPolygon(px, pz, hole)) &&
              isClear(px, pz)) {
              const leafType = area.kind === "orchard" ? "broadleaved" : area.leafType ?? (
                area.leafCycle === "evergreen" ||
                deterministicUnit(seed + 31) > (area.kind === "park" ? 0.88 : 0.68)
                  ? "needleleaved"
                  : "broadleaved"
              );
              generated.push({
                x: px,
                z: pz,
                scale: area.kind === "residential" || area.kind === "orchard"
                  ? 0.45 + deterministicUnit(seed + 47) * 0.35
                  : 0.82 + deterministicUnit(seed + 47) * 0.72,
                leafType,
                seed,
              });
              addToGrid(existingGrid, keyFor(px, pz), { x: px, z: pz });
            }
            column++;
          }
          row++;
        }
      });
    for (const way of nearbyWays) {
      if (!["residential", "unclassified", "tertiary", "tertiary_link"].includes(way.type) ||
        way.points.length < 2 || generated.length >= 18000) continue;
      const points = this.localFeature(way).points;
      const offset = (way.width ?? 4) / 2 + 5.5;
      for (let segment = 1; segment < points.length && generated.length < 18000; segment++) {
        const a = points[segment - 1];
        const b = points[segment];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const length = Math.hypot(dx, dz);
        if (length < 20) continue;
        const normalX = -dz / length;
        const normalZ = dx / length;
        for (let distance = 20; distance < length && generated.length < 18000; distance += 36) {
          const centerX = a.x + dx * distance / length;
          const centerZ = a.z + dz * distance / length;
          for (const side of [-1, 1]) {
            const x = centerX + normalX * offset * side;
            const z = centerZ + normalZ * offset * side;
            if (!this.isInTile(x, z) || !isClear(x, z)) continue;
            const seed = Number(way.id) + segment * 100003 + Math.round(distance * 37) + side * 41;
            generated.push({
              x,
              z,
              scale: 0.52 + deterministicUnit(seed + 47) * 0.32,
              leafType: deterministicUnit(seed + 31) > 0.78 ? "needleleaved" : "broadleaved",
              seed,
            });
            addToGrid(existingGrid, keyFor(x, z), { x, z });
            if (generated.length >= 18000) break;
          }
        }
      }
    }
    return generated;
  }

  toLocalPolyline(points) {
    return points.map((point) => {
      const local = this.geoToLocal(point.lon, point.lat);
      return new THREE.Vector2(local.x, local.z);
    });
  }

  /** Merges geometries grouped by `${chunk}|${color}` into one mesh per group. */
  addMergedMeshes(groups, materialOptions = {}, { castShadow = false, groundOrder = null } = {}) {
    for (const [key, parts] of groups) {
      if (!parts.length) continue;
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const color = Number(key.split("|").at(-1));
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
        color,
        roughness: 1,
        side: THREE.DoubleSide,
        ...materialOptions,
      }));
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      if (groundOrder) makeGroundLayer(mesh, groundOrder(color));
      this.scene.add(mesh);
    }
  }

  addLineFeatures(waterways, railways, barriers, powerLines = [], ways = []) {
    const pushGrouped = (groups, points, color, geometry) => {
      if (!geometry) return;
      const center = pointsCenter(points);
      const key = `${chunkKeyFor(center.x, center.z)}|${color}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(geometry);
    };

    // Waterways stay flat ribbons just above the terrain.
    const flat = new Map();
    for (const waterway of waterways) {
      const points = this.toLocalPolyline(waterway.points);
      pushGrouped(flat, points, 0x528aa7, this.makeRoadStrip(points, waterway.width, 0.09));
    }

    // Railways: ballast bed with two raised steel rails.
    const raised = new Map();
    for (const railway of railways) {
      const points = this.toLocalPolyline(railway.points);
      const gauge = railway.type === "narrow_gauge" ? 0.75 : 1.435;
      const bedWidth = railway.service ? 2.6 : 3.1;
      pushGrouped(flat, points, 0x7b756a, this.makeRoadStrip(points, bedWidth, 0.085));
      pushGrouped(flat, points, 0x5d5347, this.makeRoadStrip(points, gauge + 0.9, 0.1));
      for (const side of [-1, 1]) {
        const rail = offsetPolyline(points, side * gauge / 2);
        pushGrouped(raised, rail, 0x8b8e8f, this.makeRoadStrip(rail, 0.08, 0.24, 0.12, 0));
      }
    }

    // Barriers become real vertical walls instead of floating ribbons.
    const barrierStyles = {
      hedge: { width: 0.85, height: 1.3, color: 0x4f7047 },
      fence: { width: 0.06, height: 1.4, color: 0x6f746d },
      wall: { width: 0.3, height: 1.8, color: 0x9a9788 },
      city_wall: { width: 0.9, height: 4, color: 0x9a8670 },
      retaining_wall: { width: 0.4, height: 1, color: 0x8f8c80 },
      guard_rail: { width: 0.1, height: 0.75, color: 0xa3a7a6 },
    };
    const hedges = [];
    const fences = [];
    for (const barrier of barriers) {
      const style = barrierStyles[barrier.type] ?? barrierStyles.fence;
      const height = barrier.height ?? style.height;
      const points = this.toLocalPolyline(barrier.points);
      if (barrier.type === "hedge") hedges.push({ points, height, width: barrier.width ?? style.width });
      else if (barrier.type === "fence" || !barrierStyles[barrier.type]) fences.push({ points, height });
      else pushGrouped(raised, points, style.color, this.makeRoadStrip(points, style.width, height, height, 0));
    }
    this.addHedges(hedges);
    this.addFences(fences);

    // Bridges get parapets along both edges.
    for (const way of ways) {
      if (!way.bridge || way.points.length < 2) continue;
      const points = this.toLocalPolyline(way.points);
      const halfWidth = (way.width ?? 4) / 2 + 0.2;
      for (const side of [-1, 1]) {
        const edge = offsetPolyline(points, side * halfWidth);
        pushGrouped(raised, edge, 0xa9a69c, this.makeRoadStrip(edge, 0.3, 1.1, 1, 0));
      }
    }

    this.addMergedMeshes(flat, {}, {
      groundOrder: (color) => color === 0x7b756a
        ? GROUND_ORDER.railBed
        : color === 0x5d5347 ? GROUND_ORDER.railBallast : GROUND_ORDER.water,
    });
    this.addMergedMeshes(raised, { roughness: 0.9 }, { castShadow: true });
    this.addPowerLines(powerLines);
  }

  /** `barrier=hedge`: rows of overlapping instanced bushes that sway with the wind. */
  addHedges(hedges) {
    const placements = [];
    for (const { points, height, width } of hedges) {
      const spacing = Math.max(0.55, width * 0.8);
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const length = a.distanceTo(b);
        const steps = Math.max(1, Math.round(length / spacing));
        for (let step = 0; step < steps; step++) {
          const t = (step + 0.5) / steps;
          const x = a.x + (b.x - a.x) * t;
          const z = a.y + (b.y - a.y) * t;
          if (!this.isInTile(x, z)) continue;
          placements.push({ x, z, height, width, seed: Math.floor(x * 13.1 + z * 7.7) });
        }
      }
    }
    if (!placements.length) return;
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, flatShading: true });
    material.userData.shader = "crownWind";
    const mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), material, placements.length);
    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    const shades = [0x46683f, 0x4f7047, 0x57794a, 0x3f6139];
    placements.forEach(({ x, z, height, width, seed }, index) => {
      const jitter = 0.85 + deterministicUnit(seed) * 0.3;
      dummy.position.set(x, height * 0.5, z);
      dummy.rotation.set(0, deterministicUnit(seed + 1) * Math.PI * 2, 0);
      dummy.scale.set(width * 0.72 * jitter, height * 0.56 * jitter, width * 0.72 * jitter);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
      mesh.setColorAt(index, tint.setHex(shades[Math.floor(deterministicUnit(seed + 2) * shades.length)]));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.detail = true;
    this.scene.add(mesh);
  }

  /** Fences: alpha-tested chain-link panels between galvanised posts. */
  addFences(fences) {
    const panels = [];
    const posts = [];
    for (const { points, height } of fences) {
      const geometry = this.makeFenceGeometry(points, height);
      if (geometry) panels.push(geometry);
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const steps = Math.max(1, Math.ceil(a.distanceTo(b) / 2.5));
        for (let step = index === 1 ? 0 : 1; step <= steps; step++) {
          const t = step / steps;
          const x = a.x + (b.x - a.x) * t;
          const z = a.y + (b.y - a.y) * t;
          if (this.isInTile(x, z)) posts.push({ x, z, height });
        }
      }
    }
    if (panels.length) {
      const geometry = mergeGeometries(panels, false);
      for (const panel of panels) panel.dispose();
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
        map: this.textures.fence,
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        roughness: 0.45,
        metalness: 0.5,
      }));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.detail = true;
      this.scene.add(mesh);
    }
    if (posts.length) {
      const mesh = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(0.03, 0.03, 1, 6).translate(0, 0.5, 0),
        new THREE.MeshStandardMaterial({ color: 0x8d9290, roughness: 0.4, metalness: 0.6 }),
        posts.length
      );
      const dummy = new THREE.Object3D();
      posts.forEach(({ x, z, height }, index) => {
        dummy.position.set(x, 0, z);
        dummy.scale.set(1, height + 0.05, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      mesh.userData.detail = true;
      this.scene.add(mesh);
    }
  }

  addPowerLines(powerLines) {
    if (!powerLines.length) return;
    const towers = [];
    const poles = [];
    const wirePositions = [];
    const up = new THREE.Vector3(0, 1, 0);

    for (const line of powerLines) {
      const points = this.toLocalPolyline(line.points);
      const indices = line.supports ?? points.map((_, index) => index);
      const isTransmission = line.type === "line";
      const height = isTransmission ? ((line.voltage ?? 0) >= 110000 ? 30 : 22) : 8.5;
      const armHalf = isTransmission ? 5 : 0.8;
      const supports = indices.map((index, order) => {
        const point = points[index];
        const previous = points[indices[Math.max(0, order - 1)]];
        const next = points[indices[Math.min(indices.length - 1, order + 1)]];
        const direction = next.clone().sub(previous);
        if (direction.lengthSq() < 1e-6) direction.set(1, 0);
        direction.normalize();
        // Cross-arm runs perpendicular to the line.
        return { x: point.x, z: point.y, angle: Math.atan2(-direction.x, -direction.y), normal: new THREE.Vector2(-direction.y, direction.x) };
      });
      for (const support of supports) (isTransmission ? towers : poles).push({ ...support, height, armHalf });

      const conductors = isTransmission ? [-armHalf * 0.9, 0, armHalf * 0.9] : [-armHalf * 0.85, armHalf * 0.85];
      for (let index = 1; index < supports.length; index++) {
        const a = supports[index - 1];
        const b = supports[index];
        const span = Math.hypot(b.x - a.x, b.z - a.z);
        if (span < 1 || span > 600) continue;
        const sag = Math.min(span * 0.03, isTransmission ? 6 : 1.2);
        const segments = 8;
        for (const offset of conductors) {
          const y = height - (isTransmission && offset === 0 ? -1.5 : 0.25);
          let previous = null;
          for (let step = 0; step <= segments; step++) {
            const t = step / segments;
            const normalX = a.normal.x + (b.normal.x - a.normal.x) * t;
            const normalZ = a.normal.y + (b.normal.y - a.normal.y) * t;
            const current = [
              a.x + (b.x - a.x) * t + normalX * offset,
              y - sag * 4 * t * (1 - t),
              a.z + (b.z - a.z) * t + normalZ * offset,
            ];
            if (previous) wirePositions.push(...previous, ...current);
            previous = current;
          }
        }
      }
    }

    const dummy = new THREE.Object3D();
    const addInstanced = (items, geometry, material, place) => {
      if (!items.length) return;
      const mesh = new THREE.InstancedMesh(geometry, material, items.length);
      items.forEach((item, index) => {
        place(item, dummy);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    };
    const steel = new THREE.MeshStandardMaterial({ color: 0x8a9092, roughness: 0.6, metalness: 0.4 });
    const wood = new THREE.MeshStandardMaterial({ color: 0x6b5a48, roughness: 0.95 });

    addInstanced(towers, createLatticeTowerGeometry(), steel, (tower, target) => {
      target.position.set(tower.x, 0, tower.z);
      target.quaternion.setFromAxisAngle(up, tower.angle);
      target.scale.set(1, tower.height, 1);
    });
    addInstanced(towers, new THREE.BoxGeometry(1, 0.35, 0.35), steel, (tower, target) => {
      target.position.set(tower.x, tower.height - 0.4, tower.z);
      target.quaternion.setFromAxisAngle(up, tower.angle);
      target.scale.set(tower.armHalf * 2, 1, 1);
    });
    addInstanced(poles, new THREE.CylinderGeometry(0.1, 0.14, 1, 7), wood, (pole, target) => {
      target.position.set(pole.x, pole.height / 2, pole.z);
      target.rotation.set(0, 0, 0);
      target.scale.set(1, pole.height, 1);
    });
    addInstanced(poles, new THREE.BoxGeometry(1, 0.1, 0.1), wood, (pole, target) => {
      target.position.set(pole.x, pole.height - 0.25, pole.z);
      target.quaternion.setFromAxisAngle(up, pole.angle);
      target.scale.set(pole.armHalf * 2 + 0.2, 1, 1);
    });

    if (wirePositions.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(wirePositions, 3));
      const wires = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
        color: 0x2f3335,
        transparent: true,
        opacity: 0.75,
      }));
      this.scene.add(wires);
    }
  }

  /**
   * Places a prop beside the nearest way, facing it. Models face +Z with their long side on X
   * (bench backrest and shelter back wall are on -Z). Props tagged on the way itself are pushed
   * to the right-hand side (Polish right-hand traffic) so they never stand on the carriageway.
   */
  placeFacingWay(point, nearest, clearance, seed) {
    const position = this.geoToLocal(point.lon, point.lat);
    if (!nearest) return { position, angle: deterministicUnit(seed) * Math.PI * 2 };
    const normalX = -nearest.direction.y;
    const normalZ = nearest.direction.x;
    const offsetX = position.x - nearest.closest.x;
    const offsetZ = position.z - nearest.closest.z;
    const sideDot = offsetX * normalX + offsetZ * normalZ;
    const side = Math.abs(sideDot) < 0.05 ? 1 : Math.sign(sideDot);
    const minimumDistance = (nearest.width ?? 0) / 2 + clearance;
    if (Math.hypot(offsetX, offsetZ) < minimumDistance) {
      position.x = nearest.closest.x + normalX * side * minimumDistance;
      position.z = nearest.closest.z + normalZ * side * minimumDistance;
    }
    // Rotation θ maps local +Z onto the way normal; turn around when standing on the normal's side.
    const angle = Math.atan2(-nearest.direction.y, nearest.direction.x) + (side > 0 ? Math.PI : 0);
    return { position, angle };
  }

  getPropPlacement(kind, poi) {
    const seed = poi.lon * 100000 + poi.lat * 100000;
    const nearestPathOrRoad = (distance) =>
      this.getNearestWaySegment(poi, true, distance) ?? this.getNearestWaySegment(poi, false, distance);
    if (kind === "amenity:bench") return this.placeFacingWay(poi, nearestPathOrRoad(20), 0.5, seed);
    if (kind === "bus_stop") return this.placeFacingWay(poi, this.getNearestWaySegment(poi, false, 35), 1.4, seed);
    if (kind === "amenity:waste_basket") {
      return { ...this.placeFacingWay(poi, nearestPathOrRoad(15), 0.35, seed), scale: 1.8 };
    }
    return { position: this.geoToLocal(poi.lon, poi.lat), angle: 0 };
  }

  getPoiModelConfig(kind) {
    const entries = this.gameConfig.poiModels;
    if (!entries || typeof entries !== "object") return null;
    const value = entries[kind];
    if (!value) return null;
    if (typeof value === "string") return { model: value };
    if (typeof value === "object" && typeof value.model === "string") return value;
    return null;
  }

  resolvePoiModelUrl(model) {
    if (/^(https?:|data:|blob:|file:)/i.test(model) || model.startsWith("/")) return model;
    const key = `../${model.replace(/^\.?\//, "")}`;
    // A plain variable (not a template literal) keeps Vite from globbing the project root.
    return BUNDLED_MODEL_URLS[key] ?? new URL(key, import.meta.url).href;
  }

  /** Instances GLB models for POIs, oriented by getPropPlacement and adjusted by the per-kind config. */
  addModelPois(modelPois) {
    const groupedByModel = new Map();
    for (const [kind, { config, pois }] of modelPois) {
      const modelUrl = this.resolvePoiModelUrl(config.model);
      if (!groupedByModel.has(modelUrl)) groupedByModel.set(modelUrl, []);
      groupedByModel.get(modelUrl).push({ kind, pois, config });
    }

    const up = new THREE.Vector3(0, 1, 0);
    return Promise.all([...groupedByModel].map(async ([modelUrl, entries]) => {
      let parts;
      try {
        parts = await loadModelParts(modelUrl);
      } catch (error) {
        console.warn(`Nie udało się wczytać modelu POI ${modelUrl}; używam stylu proceduralnego.`, error);
        return { modelUrl, entries, failed: true };
      }

      const matrices = [];
      const shadows = { cast: false, receive: false };
      for (const { kind, pois, config } of entries) {
        const configScale = Array.isArray(config.scale)
          ? config.scale
          : [config.scale ?? 1, config.scale ?? 1, config.scale ?? 1];
        const offset = Array.isArray(config.offset)
          ? config.offset
          : [config.offsetX ?? 0, config.offsetY ?? 0, config.offsetZ ?? 0];
        shadows.cast ||= config.castShadow !== false;
        shadows.receive ||= config.receiveShadow !== false;
        for (const poi of pois) {
          const placement = this.getPropPlacement(kind, poi);
          const angle = placement.angle + (config.rotationY ?? 0);
          const scale = placement.scale ?? 1;
          // Offsets are expressed in the model's own (rotated) frame.
          const localOffset = new THREE.Vector3(...offset).applyAxisAngle(up, angle);
          matrices.push(new THREE.Matrix4().compose(
            new THREE.Vector3(placement.position.x + localOffset.x, localOffset.y, placement.position.z + localOffset.z),
            new THREE.Quaternion().setFromAxisAngle(up, angle),
            new THREE.Vector3(configScale[0] * scale, configScale[1] * scale, configScale[2] * scale)
          ));
        }
      }
      for (const part of parts) {
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, matrices.length);
        matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        mesh.castShadow = shadows.cast;
        mesh.receiveShadow = shadows.receive;
        this.scene.add(mesh);
      }
      return { modelUrl, entries, failed: false };
    }));
  }

  async addPointsOfInterest(pois) {
    const styles = {
      traffic_signals: { color: 0xd35445, height: 4.5, radius: 0.12 },
      stop: { color: 0xd35445, height: 1.4, radius: 0.18 },
      give_way: { color: 0xe2c65c, height: 1.3, radius: 0.16 },
      street_lamp: { color: 0x6d7172, height: 6, radius: 0.08 },
      bus_stop: { color: 0x4e84ac, height: 2.5, radius: 0.16 },
      "amenity:fountain": { color: 0x559bb4, height: 1.2, radius: 0.45 },
      "amenity:bus_station": { color: 0x4e84ac, height: 2.4, radius: 0.5 },
      "amenity:bicycle_rental": { color: 0x4e84ac, height: 1.4, radius: 0.22 },
      "amenity:parking_entrance": { color: 0x839090, height: 1, radius: 0.35 },
      "tourism:information": { color: 0x5795b2, height: 1.8, radius: 0.2 },
      "tourism:attraction": { color: 0xc29d52, height: 1.3, radius: 0.2 },
      shop: { color: 0xb58257, height: 0.8, radius: 0.14 },
      "amenity:restaurant": { color: 0xb85b45, height: 1.1, radius: 0.22 },
      "amenity:fast_food": { color: 0xd89a45, height: 1.1, radius: 0.22 },
      "amenity:cafe": { color: 0x9f7554, height: 1.1, radius: 0.22 },
      "amenity:bank": { color: 0x718791, height: 1.5, radius: 0.22 },
      "amenity:pharmacy": { color: 0x78a688, height: 1.2, radius: 0.22 },
      "amenity:bicycle_parking": { color: 0x668da3, height: 0.7, radius: 0.18 },
      "amenity:atm": { color: 0x7d878c, height: 1.1, radius: 0.16 },
      "amenity:vending_machine": { color: 0x7d878c, height: 1.3, radius: 0.16 },
    };
    const styleFor = (kind) => {
      if (styles[kind]) return styles[kind];
      if (kind.startsWith("historic:")) {
        return kind === "historic:monument"
          ? { color: 0x9a7958, height: 3.2, radius: 0.32 }
          : { color: 0x9a7958, height: 1.8, radius: 0.22 };
      }
      if (kind.startsWith("shop:")) {
        const shopType = kind.slice(5);
        const shopColors = {
          supermarket: 0x6f9b68,
          convenience: 0x9b8055,
          bakery: 0xc49a62,
          clothes: 0x8a7297,
          car_repair: 0x707a7c,
          bicycle: 0x6e99a7,
          jewelry: 0xb6a36c,
          pharmacy: 0x78a688,
        };
        return {
          color: shopColors[shopType] ?? 0xb58257,
          height: 0.9,
          radius: shopType === "supermarket" ? 0.24 : 0.16,
        };
      }
      return null;
    };
    const grouped = new Map();
    const addProcedural = (kind, poi) => {
      const style = styleFor(kind);
      if (!style) return;
      if (!grouped.has(kind)) grouped.set(kind, { style, points: [] });
      grouped.get(kind).points.push(poi);
    };
    const streetLamps = [];
    const trafficControls = [];
    const monuments = [];
    const shrines = [];
    const bollards = [];
    const hydrants = [];
    const busStops = [];
    const modelPois = new Map();
    for (const poi of pois) {
      if (poi.kind === "barrier:bollard") {
        bollards.push(poi);
        continue;
      }
      if (poi.kind === "emergency:fire_hydrant") {
        hydrants.push(poi);
        continue;
      }
      if (poi.kind === "bus_stop") busStops.push(poi);
      // game.json entries override the built-in models; both go through the same oriented placement.
      const modelConfig = this.getPoiModelConfig(poi.kind) ??
        (DEFAULT_POI_MODELS[poi.kind] ? { model: DEFAULT_POI_MODELS[poi.kind] } : null);
      if (modelConfig?.model) {
        if (!modelPois.has(poi.kind)) modelPois.set(poi.kind, { config: modelConfig, pois: [] });
        modelPois.get(poi.kind).pois.push(poi);
        continue;
      }
      if (poi.approaches?.length) {
        trafficControls.push(poi);
        continue;
      }
      if (poi.kind === "historic:monument") {
        monuments.push(poi);
        continue;
      }
      if (poi.kind === "historic:wayside_shrine" || poi.kind === "historic:wayside_cross") {
        shrines.push(poi);
        continue;
      }
      if (poi.kind === "street_lamp") streetLamps.push(poi);
      addProcedural(poi.kind, poi);
    }

    if (modelPois.size) {
      for (const result of await this.addModelPois(modelPois)) {
        if (!result.failed) continue;
        for (const { kind, pois: failedPois } of result.entries) {
          for (const poi of failedPois) addProcedural(kind, poi);
        }
      }
    }

    for (const { style, points } of grouped.values()) {
      const mesh = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(1, 1, 1, 7),
        new THREE.MeshStandardMaterial({ color: style.color, roughness: 0.8 }),
        points.length
      );
      const dummy = new THREE.Object3D();
      points.forEach((poi, index) => {
        const p = this.geoToLocal(poi.lon, poi.lat);
        dummy.position.set(p.x, style.height / 2, p.z);
        dummy.scale.set(style.radius, style.height, style.radius);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.castShadow = true;
      this.scene.add(mesh);
    }

    this.addStreetLampHeads(streetLamps);
    this.addStreetFurniture({ bollards, hydrants, busStops });
    this.addTrafficControls(trafficControls);
    this.addMonuments(monuments);
    this.addShrines(shrines);
  }

  /**
   * Atlas for traffic signs: top row are the faces (B-20 "STOP", A-7 give way), bottom row
   * the grey silhouettes used for the backs of the plates.
   */
  createSignTexture() {
    const canvas = document.createElement("canvas");
    canvas.width = 384;
    canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Nie udało się utworzyć tekstury znaków");
    const octagon = (cx, cy, radius) => {
      context.beginPath();
      for (let i = 0; i < 8; i++) {
        const angle = Math.PI / 8 + (i * Math.PI) / 4;
        context.lineTo(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
      }
      context.closePath();
    };
    const triangle = (cx, cy, size) => {
      const h = size * Math.sqrt(3) / 2;
      context.beginPath();
      context.moveTo(cx - size / 2, cy - h / 2);
      context.lineTo(cx + size / 2, cy - h / 2);
      context.lineTo(cx, cy + h / 2);
      context.closePath();
    };
    for (const [row, front] of [[0, true], [128, false]]) {
      octagon(64, row + 64, 62);
      context.fillStyle = front ? "#f4f4f0" : "#8a8f92";
      context.fill();
      if (front) {
        octagon(64, row + 64, 56);
        context.fillStyle = "#c4161c";
        context.fill();
        context.fillStyle = "#f4f4f0";
        context.font = "bold 34px Arial, sans-serif";
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText("STOP", 64, row + 66);
      }
      triangle(192, row + 58, 124);
      context.fillStyle = front ? "#c4161c" : "#8a8f92";
      context.fill();
      if (front) {
        triangle(192, row + 56, 88);
        context.fillStyle = "#f6c81f";
        context.fill();
      }
      // D-15 bus stop: blue square, white panel with a bus pictogram.
      context.fillStyle = front ? "#1f5fae" : "#8a8f92";
      context.fillRect(260, row + 4, 120, 120);
      if (front) {
        context.fillStyle = "#f4f4f0";
        context.fillRect(274, row + 18, 92, 92);
        context.fillStyle = "#1d2124";
        context.fillRect(286, row + 40, 68, 42);
        context.fillStyle = "#f4f4f0";
        context.fillRect(292, row + 46, 16, 14);
        context.fillRect(312, row + 46, 16, 14);
        context.fillRect(332, row + 46, 16, 14);
        context.fillStyle = "#1d2124";
        for (const wheel of [300, 340]) {
          context.beginPath();
          context.arc(wheel, row + 84, 7, 0, Math.PI * 2);
          context.fill();
        }
      }
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return texture;
  }

  /**
   * Signals and signs from OSM `highway=traffic_signals/stop/give_way`, one per approach the
   * exporter derived from the node topology. Poles stand on the right of the carriageway and
   * the faces look at oncoming traffic; wide roads get a mast arm with a second signal head.
   */
  addTrafficControls(controls) {
    if (!controls.length) return;
    const parts = new Map();
    const part = (key, geometry, material, castShadow = true) => {
      if (!parts.has(key)) parts.set(key, { geometry, material, castShadow, matrices: [] });
      return parts.get(key);
    };
    const plate = (u0, v0, size, back) => {
      const geometry = new THREE.PlaneGeometry(size, size);
      const uv = geometry.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + uv.getX(i) / 3, v0 + uv.getY(i) * 0.5);
      if (back) geometry.rotateY(Math.PI);
      return geometry;
    };
    const metal = new THREE.MeshStandardMaterial({ color: 0x7c8286, roughness: 0.5, metalness: 0.4 });
    const housing = new THREE.MeshStandardMaterial({ color: 0x1d2124, roughness: 0.6 });
    const signMaterial = new THREE.MeshStandardMaterial({ map: this.signTexture, alphaTest: 0.5, roughness: 0.55 });
    const lamp = (color, emissive = 0x000000, emissiveIntensity = 0) =>
      new THREE.MeshStandardMaterial({ color, emissive, emissiveIntensity, roughness: 0.35 });
    const lampGeometry = () => new THREE.CylinderGeometry(0.1, 0.1, 0.05, 14).rotateX(Math.PI / 2);
    const poleGeometry = new THREE.CylinderGeometry(0.05, 0.06, 1, 8).translate(0, 0.5, 0);
    const armGeometry = new THREE.BoxGeometry(1, 0.1, 0.1);
    const shapes = {
      pole: part("pole", poleGeometry, metal),
      arm: part("arm", armGeometry, metal),
      stop: part("stop", plate(0, 0.5, 0.8, false), signMaterial),
      stopBack: part("stopBack", plate(0, 0, 0.8, true), signMaterial),
      giveWay: part("giveWay", plate(1 / 3, 0.5, 0.9, false), signMaterial),
      giveWayBack: part("giveWayBack", plate(1 / 3, 0, 0.9, true), signMaterial),
      head: part("head", new THREE.BoxGeometry(0.34, 0.98, 0.24), housing),
      board: part("board", new THREE.BoxGeometry(0.56, 1.2, 0.02), housing),
      red: part("red", lampGeometry(), lamp(0xff4a30, 0xff2a10, 2.4), false),
      amber: part("amber", lampGeometry(), lamp(0x3b2b0c), false),
      green: part("green", lampGeometry(), lamp(0x0d2b19), false),
    };

    const base = new THREE.Matrix4();
    const local = new THREE.Matrix4();
    const scale = new THREE.Vector3();
    const offset = new THREE.Vector3();
    const identity = new THREE.Quaternion();
    const add = (shape, x, y, z, sx = 1, sy = 1, sz = 1) => {
      local.compose(offset.set(x, y, z), identity, scale.set(sx, sy, sz));
      shape.matrices.push(base.clone().multiply(local));
    };
    const signalHead = (x, y) => {
      add(shapes.board, x, y, 0.02);
      add(shapes.head, x, y, 0.15);
      add(shapes.red, x, y + 0.3, 0.28);
      add(shapes.amber, x, y, 0.28);
      add(shapes.green, x, y - 0.3, 0.28);
    };

    for (const control of controls) {
      const node = this.geoToLocal(control.lon, control.lat);
      for (const approach of control.approaches) {
        const { dx, dz } = approach;
        const width = approach.width ?? 6;
        const side = width / 2 + 0.7;
        // Right-hand side of the direction of travel is (-dz, dx).
        const x = node.x - dx * approach.back - dz * side;
        const z = node.z - dz * approach.back + dx * side;
        if (!this.isInTile(x, z)) continue;
        // Local +Z faces the approaching drivers, local +X points away from the road.
        base.makeRotationY(Math.atan2(-dx, -dz)).setPosition(x, 0.12, z);
        if (control.kind === "traffic_signals") {
          const mast = width >= 9;
          add(shapes.pole, 0, 0, 0, 1, mast ? 5.9 : 3.7, 1);
          signalHead(0, 2.95);
          if (mast) {
            const reach = Math.min(width / 2 + 0.2, 6);
            add(shapes.arm, -reach / 2, 5.75, 0, reach, 1, 1);
            signalHead(-reach + 0.3, 5.1);
          }
        } else {
          const stop = control.kind === "stop";
          add(shapes.pole, 0, 0, 0, 1, 2.6, 1);
          add(stop ? shapes.stop : shapes.giveWay, 0, 2.2, 0.075);
          add(stop ? shapes.stopBack : shapes.giveWayBack, 0, 2.2, 0.065);
        }
      }
    }

    for (const { geometry, material, castShadow, matrices } of parts.values()) {
      if (!matrices.length) continue;
      const mesh = new THREE.InstancedMesh(geometry, material, matrices.length);
      matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
  }

  /**
   * Bell towers for churches: a square tower at the west end of the main axis (principal
   * component of the outline) with a pyramidal spire, merged into one mesh per tile.
   */
  addChurchTowers(buildings) {
    const churches = buildings.filter((building) =>
      ["church", "cathedral", "chapel"].includes(building.kind) && building.points.length >= 4
    );
    const geometries = [];
    for (const church of churches) {
      const footprint = church.points.map((point) => this.geoToLocal(point.lon, point.lat));
      const center = { x: 0, z: 0 };
      for (const point of footprint) {
        center.x += point.x / footprint.length;
        center.z += point.z / footprint.length;
      }
      let xx = 0;
      let zz = 0;
      let xz = 0;
      for (const point of footprint) {
        const px = point.x - center.x;
        const pz = point.z - center.z;
        xx += px * px;
        zz += pz * pz;
        xz += px * pz;
      }
      const axisAngle = 0.5 * Math.atan2(2 * xz, xx - zz);
      // Point the axis west: the tower traditionally stands at the west front.
      const flip = Math.cos(axisAngle) > 0 ? -1 : 1;
      const axisX = Math.cos(axisAngle) * flip;
      const axisZ = Math.sin(axisAngle) * flip;
      let front = -Infinity;
      let halfWidth = 0;
      for (const point of footprint) {
        const px = point.x - center.x;
        const pz = point.z - center.z;
        front = Math.max(front, px * axisX + pz * axisZ);
        halfWidth = Math.max(halfWidth, Math.abs(-px * axisZ + pz * axisX));
      }
      const size = THREE.MathUtils.clamp(halfWidth * 0.9, 3.5, 8);
      let towerX = center.x + axisX * (front - size / 2 - 0.4);
      let towerZ = center.z + axisZ * (front - size / 2 - 0.4);
      if (!pointInPolygon(towerX, towerZ, footprint)) {
        towerX = center.x;
        towerZ = center.z;
      }
      if (!this.isInTile(towerX, towerZ)) continue;
      const seed = church.id ?? 1;
      const towerHeight = church.height + Math.max(8, church.height * 0.7);
      const spireHeight = size * (1.8 + deterministicUnit(seed + 5) * 0.8);
      const rotation = Math.atan2(-axisZ, axisX);
      const pieces = [];
      const piece = (geometry, color) => {
        colorizeGeometry(geometry, color);
        pieces.push(geometry);
        return geometry;
      };
      const tower = piece(new THREE.BoxGeometry(size, towerHeight, size).translate(0, towerHeight / 2, 0),
        church.color ?? 0xc3b69e);
      piece(new THREE.BoxGeometry(size + 0.5, 0.45, size + 0.5).translate(0, towerHeight, 0), 0x8f8676);
      piece(new THREE.ConeGeometry(size * 0.72, spireHeight, 4, 1)
        .rotateY(Math.PI / 4)
        .translate(0, towerHeight + 0.22 + spireHeight / 2, 0),
      deterministicUnit(seed) > 0.5 ? 0x4f7d6c : 0x4a4644);
      piece(new THREE.BoxGeometry(0.14, 1.6, 0.14).translate(0, towerHeight + spireHeight + 0.9, 0), 0xc9a646);
      piece(new THREE.BoxGeometry(0.8, 0.14, 0.14).translate(0, towerHeight + spireHeight + 1.15, 0), 0xc9a646);
      // Clock faces on all four sides, below the cornice.
      for (let side = 0; side < 4; side++) {
        piece(new THREE.CylinderGeometry(size * 0.22, size * 0.22, 0.08, 20)
          .rotateX(Math.PI / 2)
          .translate(0, towerHeight - size * 0.45, size / 2 + 0.04)
          .rotateY((side * Math.PI) / 2), 0xe9e3d0);
      }
      for (const geometry of pieces) {
        geometry.deleteAttribute("uv");
        geometry.rotateY(rotation).translate(towerX, 0, towerZ);
        geometries.push(geometry.index ? geometry.toNonIndexed() : geometry);
      }
      const collider = tower.toNonIndexed();
      this.physics?.addTrimesh?.(
        new Float32Array(collider.attributes.position.array),
        Uint32Array.from({ length: collider.attributes.position.count }, (_, index) => index),
        { friction: 0.1, restitution: 0 }
      );
    }
    if (!geometries.length) return;
    const merged = mergeGeometries(geometries, false);
    for (const geometry of geometries) geometry.dispose();
    const mesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82 }));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  /**
   * Building walls as one quad per footprint edge (courtyard rings included), with the
   * attributes the facade shader needs: metres along the wall and up (uv), wall length,
   * per-building seed and flags, and window layout parameters.
   */
  buildWallGeometry(footprint, building, color, kind) {
    const holes = (building.holes ?? [])
      .map((hole) => hole.map((point) => this.geoToLocal(point.lon, point.lat)))
      .map((ring) => {
        const last = ring.at(-1);
        return ring.length > 1 && Math.hypot(ring[0].x - last.x, ring[0].z - last.z) < 0.1 ? ring.slice(0, -1) : ring;
      })
      .filter((ring) => ring.length >= 3);
    const rings = [footprint, ...holes];
    const height = building.height;
    const base = 0.03;
    // A parapet raises the walls above the flat roof; windows still follow `height`.
    const top = height + 0.03 + (building.parapet ?? 0);
    const material = String(building.buildingMaterial ?? "").toLowerCase();
    const style = material === "brick"
      ? 1
      : material === "wood"
        ? 2
        : !material && kind === "apartments" && height >= 11 && deterministicUnit((building.id ?? 1) + 5) > 0.35
          ? 3
          : 0;
    const windows = building.windows !== false && !NO_WINDOW_KINDS.has(kind);
    let doorEdge = -1;
    if (RESIDENTIAL_KINDS.has(kind) && height >= 4) {
      let longest = 0;
      footprint.forEach((a, edge) => {
        const b = footprint[(edge + 1) % footprint.length];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        if (length > longest) {
          longest = length;
          doorEdge = edge;
        }
      });
    }
    const seed = Math.floor(deterministicUnit(building.id ?? 1) * 997);
    const spacing = building.windowSpacing ?? (kind === "apartments" || kind === "office" ? 3.2 : 4.4);
    const windowWidth = building.windowWidth ?? 0.95;
    const windowHeight = building.windowHeight ?? 1.1;
    const rgb = new THREE.Color(color);

    const positions = [];
    const normals = [];
    const uvs = [];
    const colors = [];
    const facade = [];
    const windowParams = [];
    rings.forEach((ring, ringIndex) => {
      for (let edge = 0; edge < ring.length; edge++) {
        const a = ring[edge];
        const b = ring[(edge + 1) % ring.length];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const length = Math.hypot(dx, dz);
        if (length < 0.05) continue;
        let nx = dz / length;
        let nz = -dx / length;
        const probeX = (a.x + b.x) / 2 + nx * 0.05;
        const probeZ = (a.z + b.z) / 2 + nz * 0.05;
        const inside = pointInPolygon(probeX, probeZ, footprint) &&
          !holes.some((hole) => pointInPolygon(probeX, probeZ, hole));
        if (inside) {
          nx = -nx;
          nz = -nz;
        }
        const flags = style + (windows ? 4 : 0) + (ringIndex === 0 && edge === doorEdge ? 8 : 0);
        const corners = [
          [a.x, base, a.z, 0],
          [b.x, base, b.z, length],
          [b.x, top, b.z, length],
          [a.x, top, a.z, 0],
        ];
        // Triangle (0, 1, 2) faces (-dz, dx); flip the winding when the outside is the other way.
        const order = (-dz * nx + dx * nz) >= 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
        for (const corner of order) {
          const [x, y, z, t] = corners[corner];
          positions.push(x, y, z);
          normals.push(nx, 0, nz);
          uvs.push(t, y);
          colors.push(rgb.r, rgb.g, rgb.b);
          facade.push(t, length, seed, flags);
          windowParams.push(spacing, windowWidth, windowHeight, height);
        }
      }
    });
    if (!positions.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute("facade", new THREE.Float32BufferAttribute(facade, 4));
    geometry.setAttribute("windowParams", new THREE.Float32BufferAttribute(windowParams, 4));
    return geometry;
  }

  /** Runs `build` and flags every mesh it adds as a near-distance detail (tile LOD). */
  asDetail(build) {
    const before = this.scene.children.length;
    const mark = () => {
      for (const child of this.scene.children.slice(before)) {
        child.traverse((object) => {
          object.userData.detail = true;
        });
      }
    };
    const result = build();
    if (result?.then) return result.then((value) => {
      mark();
      return value;
    });
    mark();
    return result;
  }

  /**
   * Name boards above shop fronts. Text is drawn into a per-tile atlas on an OffscreenCanvas
   * and shipped to the main thread as an ImageBitmap (rows are addressed top-down).
   */
  addShopSigns(signs) {
    if (!signs.length || typeof OffscreenCanvas === "undefined") return;
    const rows = signs.slice(0, 48);
    const width = 1024;
    const rowHeight = 96;
    const canvas = new OffscreenCanvas(width, rows.length * rowHeight);
    const context = canvas.getContext("2d");
    const backgrounds = ["#1f4d3a", "#6b1f2a", "#1d3557", "#3d3d3d", "#7a4b12", "#f2efe6"];
    const parts = [];
    rows.forEach((sign, row) => {
      const regionWidth = Math.min(width, Math.round((sign.width / 0.62) * rowHeight));
      const background = backgrounds[Math.floor(deterministicUnit(sign.seed + 7) * backgrounds.length)];
      const top = row * rowHeight;
      context.fillStyle = background;
      context.fillRect(0, top, regionWidth, rowHeight);
      context.strokeStyle = "rgba(255,255,255,.55)";
      context.lineWidth = 4;
      context.strokeRect(4, top + 4, regionWidth - 8, rowHeight - 8);
      context.fillStyle = background === "#f2efe6" ? "#1f2a33" : "#f7f3e8";
      let size = 58;
      context.font = `bold ${size}px Arial, sans-serif`;
      const measured = context.measureText(sign.text).width;
      if (measured > regionWidth - 40) {
        size = Math.max(20, Math.floor(size * (regionWidth - 40) / measured));
        context.font = `bold ${size}px Arial, sans-serif`;
      }
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(sign.text, regionWidth / 2, top + rowHeight / 2 + 2, regionWidth - 30);

      const board = new THREE.PlaneGeometry(sign.width, 0.62);
      const uv = board.attributes.uv;
      for (let index = 0; index < uv.count; index++) {
        // Plane top vertices have uv.y = 1; the bitmap's first row is v = 0.
        uv.setXY(index, uv.getX(index) * regionWidth / width, (row + 1 - uv.getY(index)) / rows.length);
      }
      board.rotateY(sign.angle);
      board.translate(sign.x, sign.y, sign.z);
      parts.push(board);
    });
    const geometry = mergeGeometries(parts, false);
    for (const part of parts) part.dispose();
    const image = canvas.transferToImageBitmap();
    const token = { isTextureToken: true, name: "tileSigns", image };
    const material = new THREE.MeshStandardMaterial({
      map: token,
      emissive: 0xffffff,
      emissiveMap: token,
      emissiveIntensity: 0.12,
      roughness: 0.55,
    });
    material.userData.shader = "lamp";
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  /**
   * Street furniture from OSM points: bollards (`barrier=bollard`), hydrants
   * (`emergency=fire_hydrant`) and D-15 bus stop signs next to the shelters.
   */
  addStreetFurniture({ bollards, hydrants, busStops }) {
    const dummy = new THREE.Object3D();
    const instanced = (geometry, material, transforms, castShadow = true) => {
      if (!transforms.length) return;
      const mesh = new THREE.InstancedMesh(geometry, material, transforms.length);
      transforms.forEach(({ x, y = 0, z, angle = 0 }, index) => {
        dummy.position.set(x, y, z);
        dummy.rotation.set(0, angle, 0);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    };

    const bollardPoints = bollards.map((poi) => this.geoToLocal(poi.lon, poi.lat)).filter(({ x, z }) => this.isInTile(x, z));
    instanced(
      new THREE.CylinderGeometry(0.065, 0.08, 0.9, 10).translate(0, 0.45, 0),
      new THREE.MeshStandardMaterial({ color: 0x3a3f42, roughness: 0.55, metalness: 0.4 }),
      bollardPoints
    );
    instanced(
      new THREE.CylinderGeometry(0.068, 0.068, 0.08, 10).translate(0, 0.76, 0),
      new THREE.MeshStandardMaterial({ color: 0xe9e6dc, roughness: 0.3 }),
      bollardPoints,
      false
    );

    const hydrantParts = [
      [new THREE.CylinderGeometry(0.11, 0.13, 0.78, 12).translate(0, 0.39, 0), 0xc4211b],
      [new THREE.CylinderGeometry(0.15, 0.15, 0.06, 12).translate(0, 0.62, 0), 0xc4211b],
      [new THREE.SphereGeometry(0.1, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.78, 0), 0xc4211b],
      [new THREE.CylinderGeometry(0.05, 0.05, 0.36, 10).rotateZ(Math.PI / 2).translate(0, 0.5, 0), 0xb9b4a8],
      [new THREE.CylinderGeometry(0.03, 0.03, 0.08, 8).translate(0, 0.9, 0), 0xb9b4a8],
    ].map(([geometry, color]) => {
      colorizeGeometry(geometry, color);
      return geometry.index ? geometry.toNonIndexed() : geometry;
    });
    const hydrantGeometry = mergeGeometries(hydrantParts, false);
    const hydrants3d = hydrants
      .map((poi) => {
        const placement = this.placeFacingWay(poi, this.getNearestWaySegment(poi, false, 10), 0.45, poi.lon + poi.lat);
        return { x: placement.position.x, z: placement.position.z, angle: placement.angle };
      })
      .filter(({ x, z }) => this.isInTile(x, z));
    instanced(hydrantGeometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5 }), hydrants3d);

    // D-15 sign: pole beside the shelter, plate facing along the road (both ways).
    const signs = busStops
      .map((poi) => {
        const { position, angle } = this.getPropPlacement("bus_stop", poi);
        const alongX = Math.cos(angle);
        const alongZ = -Math.sin(angle);
        const towardX = Math.sin(angle);
        const towardZ = Math.cos(angle);
        return {
          x: position.x + alongX * 3.2 + towardX * 0.9,
          z: position.z + alongZ * 3.2 + towardZ * 0.9,
          angle: angle + Math.PI / 2,
        };
      })
      .filter(({ x, z }) => this.isInTile(x, z));
    if (signs.length) {
      const plate = (back) => {
        const geometry = new THREE.PlaneGeometry(0.6, 0.6);
        const uv = geometry.attributes.uv;
        for (let i = 0; i < uv.count; i++) uv.setXY(i, 2 / 3 + uv.getX(i) / 3, 0.5 + uv.getY(i) * 0.5);
        if (back) geometry.rotateY(Math.PI);
        return geometry;
      };
      const signMaterial = new THREE.MeshStandardMaterial({ map: this.signTexture, alphaTest: 0.5, roughness: 0.5 });
      instanced(
        new THREE.CylinderGeometry(0.04, 0.045, 2.7, 8).translate(0, 1.35, 0),
        new THREE.MeshStandardMaterial({ color: 0x7c8286, roughness: 0.5, metalness: 0.4 }),
        signs
      );
      instanced(plate(false).translate(0, 2.35, 0.05), signMaterial, signs);
      instanced(plate(true).translate(0, 2.35, -0.05), signMaterial, signs);
    }
  }

  /**
   * Castle (`historic=castle`): round towers with conical slate roofs on the outermost
   * convex corners of the outline, well apart from each other.
   */
  addCastleTowers(buildings) {
    const parts = [];
    for (const castle of buildings) {
      if (castle.historic !== "castle" && castle.kind !== "castle") continue;
      const footprint = castle.points.map((point) => this.geoToLocal(point.lon, point.lat));
      if (footprint.length > 1 && Math.hypot(footprint[0].x - footprint.at(-1).x, footprint[0].z - footprint.at(-1).z) < 0.1) {
        footprint.pop();
      }
      if (footprint.length < 4) continue;
      const winding = Math.sign(signedFootprintArea(footprint)) || 1;
      const center = pointsCenter(footprint);
      const corners = footprint
        .map((point, index) => {
          const previous = footprint[(index - 1 + footprint.length) % footprint.length];
          const next = footprint[(index + 1) % footprint.length];
          const cross = (point.x - previous.x) * (next.z - point.z) - (point.z - previous.z) * (next.x - point.x);
          return { point, convex: Math.sign(cross) === winding, distance: Math.hypot(point.x - center.x, point.z - center.z) };
        })
        .filter((corner) => corner.convex)
        .sort((a, b) => b.distance - a.distance);
      const chosen = [];
      for (const corner of corners) {
        if (chosen.length >= 4) break;
        if (chosen.every((other) => Math.hypot(other.point.x - corner.point.x, other.point.z - corner.point.z) > 18)) {
          chosen.push(corner);
        }
      }
      const facadeColor = this.buildingColorVariant(castle.color ?? 0xd9cfb8, castle.id ?? 1);
      for (const { point } of chosen) {
        if (!this.isInTile(point.x, point.z)) continue;
        const radius = 2.8;
        const height = castle.height + 5;
        const pieces = [
          [new THREE.CylinderGeometry(radius, radius * 1.05, height, 16).translate(0, height / 2, 0), facadeColor],
          [new THREE.CylinderGeometry(radius + 0.25, radius + 0.25, 0.4, 16).translate(0, height, 0), 0x8f8676],
          [new THREE.ConeGeometry(radius + 0.35, radius * 2.6, 16).translate(0, height + 0.2 + radius * 1.3, 0), 0x46505a],
          [new THREE.SphereGeometry(0.25, 8, 6).translate(0, height + radius * 2.6 + 0.35, 0), 0xc9a646],
        ];
        for (const [geometry, color] of pieces) {
          geometry.deleteAttribute("uv");
          colorizeGeometry(geometry, color);
          geometry.translate(point.x, 0, point.z);
          parts.push(geometry.index ? geometry.toNonIndexed() : geometry);
        }
        const collider = pieces[0][0].index ? pieces[0][0].toNonIndexed() : pieces[0][0];
        this.physics?.addTrimesh?.(
          new Float32Array(collider.attributes.position.array),
          Uint32Array.from({ length: collider.attributes.position.count }, (_, index) => index),
          { friction: 0.1, restitution: 0 }
        );
      }
    }
    if (!parts.length) return;
    const mesh = new THREE.Mesh(mergeGeometries(parts, false), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }));
    for (const part of parts) part.dispose();
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  /** Chain-link fence panel: vertical quads with UVs in metres (u along, v up). */
  makeFenceGeometry(points, height) {
    const positions = [];
    const uvs = [];
    let distance = 0;
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const length = a.distanceTo(b);
      if (length < 0.05) continue;
      const quad = [
        [a.x, 0, a.y, distance, 0], [b.x, 0, b.y, distance + length, 0], [b.x, height, b.y, distance + length, height],
        [a.x, 0, a.y, distance, 0], [b.x, height, b.y, distance + length, height], [a.x, height, a.y, distance, height],
      ];
      for (const [x, y, z, u, v] of quad) {
        positions.push(x, y, z);
        uvs.push(u, v);
      }
      distance += length;
    }
    if (!positions.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.computeVertexNormals();
    return geometry;
  }

  addMonuments(monuments) {
    if (!monuments.length) return;
    const pedestalGeometry = new THREE.BoxGeometry(1.4, 0.18, 1.4);
    const bodyGeometry = new THREE.BoxGeometry(0.72, 2.3, 0.72);
    const capGeometry = new THREE.ConeGeometry(0.62, 0.7, 4);
    const pedestalMaterial = new THREE.MeshStandardMaterial({ color: 0xaeb0a5, roughness: 0.75 });
    const bodyMaterial = new THREE.MeshStandardMaterial({ color: 0x8d9289, roughness: 0.82 });
    const capMaterial = new THREE.MeshStandardMaterial({ color: 0x6f756f, roughness: 0.8 });
    for (const monument of monuments) {
      const point = this.geoToLocal(monument.lon, monument.lat);
      const group = new THREE.Group();
      const pedestal = new THREE.Mesh(pedestalGeometry, pedestalMaterial);
      pedestal.position.y = 0.09;
      const body = new THREE.Mesh(bodyGeometry, bodyMaterial);
      body.position.y = 1.33;
      const cap = new THREE.Mesh(capGeometry, capMaterial);
      cap.position.y = 2.82;
      cap.rotation.y = Math.PI / 4;
      group.add(pedestal, body, cap);
      group.position.set(point.x, 0.08, point.z);
      group.traverse((child) => {
        if (child.isMesh) {
          child.castShadow = true;
          child.receiveShadow = true;
        }
      });
      this.scene.add(group);
    }
  }

  addShrines(shrines) {
    if (!shrines.length) return;
    const stoneMaterial = new THREE.MeshStandardMaterial({ color: 0xa69c86, roughness: 0.9 });
    const crossMaterial = new THREE.MeshStandardMaterial({ color: 0x6c5a48, roughness: 0.88 });
    for (const shrine of shrines) {
      const point = this.geoToLocal(shrine.lon, shrine.lat);
      const group = new THREE.Group();
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.12, 0.58), stoneMaterial);
      base.position.y = 0.06;
      group.add(base);
      if (shrine.kind === "historic:wayside_cross") {
        const vertical = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.45, 0.12), crossMaterial);
        vertical.position.y = 0.78;
        const horizontal = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.12, 0.12), crossMaterial);
        horizontal.position.y = 1.15;
        group.add(vertical, horizontal);
      } else {
        const niche = new THREE.Mesh(new THREE.BoxGeometry(0.48, 1.05, 0.32), stoneMaterial);
        niche.position.y = 0.68;
        const roof = new THREE.Mesh(new THREE.ConeGeometry(0.48, 0.38, 4), stoneMaterial);
        roof.position.y = 1.38;
        roof.rotation.y = Math.PI / 4;
        group.add(niche, roof);
      }
      group.position.set(point.x, 0.08, point.z);
      group.traverse((child) => {
        if (child.isMesh) child.castShadow = true;
      });
      this.scene.add(group);
    }
  }

  addStreetLampHeads(points) {
    if (points.length === 0) return;
    const arm = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.8, 0.08, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x55595a, roughness: 0.7 }),
      points.length
    );
    const lamp = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.3, 0.12, 0.34),
      new THREE.MeshStandardMaterial({
        color: 0xf0d99d,
        emissive: 0xffd77b,
        emissiveIntensity: 0.35,
        roughness: 0.55,
      }),
      points.length
    );
    lamp.material.userData.shader = "lamp";
    const poolMaterial = new THREE.MeshBasicMaterial({
      color: 0xffc98a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: true,
    });
    poolMaterial.userData.shader = "lightPool";
    const pool = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), poolMaterial, points.length);
    pool.renderOrder = 5;
    const dummy = new THREE.Object3D();
    points.forEach((point, index) => {
      const position = this.geoToLocal(point.lon, point.lat);
      const seed = point.lon * 100000 + point.lat * 100000;
      const nearestRoad = this.getNearestWaySegment(point, false, 45);
      const angle = this.getLampArmAngle(point, nearestRoad, seed);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      dummy.rotation.y = angle;
      dummy.position.set(position.x + 0.32 * cos, 5.78, position.z - 0.32 * sin);
      dummy.updateMatrix();
      arm.setMatrixAt(index, dummy.matrix);
      dummy.position.set(position.x + 0.68 * cos, 5.68, position.z - 0.68 * sin);
      dummy.updateMatrix();
      lamp.setMatrixAt(index, dummy.matrix);
      dummy.position.set(position.x + 1.4 * cos, 0.3, position.z - 1.4 * sin);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(15, 1, 15);
      dummy.updateMatrix();
      pool.setMatrixAt(index, dummy.matrix);
      dummy.scale.set(1, 1, 1);
    });

    for (const mesh of [arm, lamp, pool]) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.scene.add(mesh);
    }
  }

  getLocationInfo(x, z) {
    const smallestContainingFeature = (features) => features
      .filter((feature) => pointInPolygon(x, z, feature.points))
      .reduce((smallest, feature) =>
        !smallest || feature.area < smallest.area ? feature : smallest, null);
    const area = smallestContainingFeature(this.namedAreaPolygons ?? []);
    const placeArea = smallestContainingFeature(this.namedPlacePolygons ?? []);

    const placeRadii = {
      neighbourhood: 700,
      suburb: 900,
      hamlet: 1200,
      village: 1800,
      town: 3500,
      city: 6000,
    };
    let nearestPlace = null;
    for (const place of this.namedPlacePoints ?? []) {
      const distance = Math.hypot(place.x - x, place.z - z);
      if (distance > (placeRadii[place.kind] ?? 900) ||
        (nearestPlace && distance >= nearestPlace.distance)) {
        continue;
      }
      nearestPlace = { name: place.name, distance };
    }
    const locality = placeArea?.name ?? nearestPlace?.name ?? null;

    let nearestRoad = null;
    let currentRoad = null;
    for (const segment of this.getNearbyDriveableRoadSegments(x, z)) {
      const roadDistance = Math.sqrt(distanceToSegmentSquared(
        x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }
      ));
      if (roadDistance <= segment.width / 2 + 1.5 &&
        (!currentRoad || roadDistance < currentRoad.distance)) {
        currentRoad = { segment, distance: roadDistance };
      }
      if (!segment.name && !segment.ref) continue;
      const dx = segment.b.x - segment.a.x;
      const dz = segment.b.y - segment.a.y;
      const lengthSquared = dx * dx + dz * dz;
      if (lengthSquared < 1e-6) continue;
      const t = THREE.MathUtils.clamp(
        ((x - segment.a.x) * dx + (z - segment.a.y) * dz) / lengthSquared,
        0,
        1
      );
      const distance = Math.hypot(
        x - (segment.a.x + dx * t),
        z - (segment.a.y + dz * t)
      );
      if (distance > 45 || (nearestRoad && distance >= nearestRoad.distance)) continue;
      nearestRoad = { ...segment, distance };
    }

    const street = nearestRoad?.name
      ? (/^(ul\.|al\.|aleja|plac|pl\.|rynek|rondo|droga|szosa|osiedle)\b/i.test(nearestRoad.name)
          ? nearestRoad.name
          : `ul. ${nearestRoad.name}`)
      : nearestRoad?.ref ?? null;
    return {
      speedLimit: currentRoad?.segment.maxspeed ?? null,
      name: area?.name ?? street ?? locality ?? "Okolice Pszczyny",
      context: area
        ? street ?? locality ?? "Pszczyna"
        : street && locality
          ? locality
          : street
            ? "Najbliższa ulica"
            : locality ?? "Powiat pszczyński",
    };
  }

  getSpawn() {
    const spawn = this.bounds?.spawn ?? this.origin;
    const position = this.geoToLocal(spawn.lon, spawn.lat);
    position.heading = spawn.heading ?? 0;
    return position;
  }

  getNearestDriveablePosition(x, z, maxDistance = 60) {
    let nearest = null;
    const maxDistanceSquared = maxDistance * maxDistance;
    for (const way of this.mapWays ?? []) {
      if (NON_DRIVEABLE_WAY_TYPES.has(way.type) || way.points.length < 2) continue;
      for (let index = 1; index < way.points.length; index++) {
        const a = this.geoToLocal(way.points[index - 1].lon, way.points[index - 1].lat);
        const b = this.geoToLocal(way.points[index].lon, way.points[index].lat);
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSquared = dx * dx + dz * dz;
        const t = lengthSquared === 0
          ? 0
          : THREE.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / lengthSquared, 0, 1);
        const nearestX = a.x + dx * t;
        const nearestZ = a.z + dz * t;
        const distanceSquared = (x - nearestX) ** 2 + (z - nearestZ) ** 2;
        if (distanceSquared > maxDistanceSquared || (nearest && distanceSquared >= nearest.distanceSquared)) {
          continue;
        }
        nearest = {
          x: nearestX,
          z: nearestZ,
          heading: Math.atan2(-dx, -dz),
          distanceSquared,
        };
      }
    }
    if (!nearest) return null;
    return { x: nearest.x, z: nearest.z, heading: nearest.heading, distance: Math.sqrt(nearest.distanceSquared) };
  }

  getMapData() {
    return {
      bounds: this.bounds,
      origin: this.origin,
      ways: this.mapWays ?? [],
      areas: this.mapAreas ?? [],
      buildings: this.mapBuildings ?? [],
      waterways: this.mapWaterways ?? [],
    };
  }
}
